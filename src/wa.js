import makeWASocket, {
  ALL_WA_PATCH_NAMES,
  Browsers,
  BufferJSON,
  downloadMediaMessage,
  DisconnectReason,
  fetchLatestBaileysVersion,
  getContentType,
  isJidGroup,
  jidNormalizedUser,
  normalizeMessageContent,
  useSqliteAuthState,
} from '@whiskeysockets/baileys';
import fs from 'node:fs';
import path from 'node:path';
import pino from 'pino';
import { config } from './config.js';
import {
  addAlias, applyListLabels, applyUnreadDelta, getSetting, setSetting, canonical, db, deleteMessage, displayName, ensureChat, insertMessage,
  insertMessages, lastSendTs, logSend, normalize, nowSec, sendsLast24h, upsertChat, upsertContact,
} from './db.js';

const logger = pino({ level: process.env.LOG_LEVEL || 'warn' });
const authPath = path.join(config.dataDir, 'auth.db');

export const state = {
  status: 'iniciando', // iniciando | aguardando_qr | conectando | conectado | desconectado | deslogado
  qr: null,
  pairingCode: null,
  me: null, // número (@s.whatsapp.net)
  meLid: null,
  lastError: null,
  connectedAt: null,
  historySyncing: false,
};

let sock = null;
let authClose = null;
let reconnectDelay = 2000;
let reconnectTimer = null;

// ---------- Conversão das mensagens ----------
const toNum = (v) => (v == null ? 0 : typeof v === 'number' ? v : Number(v.toString()));

function contentText(type, c) {
  const v = c?.[type];
  switch (type) {
    case 'conversation': return c.conversation;
    case 'extendedTextMessage': return v?.text;
    case 'imageMessage': return `[imagem]${v?.caption ? ' ' + v.caption : ''}`;
    case 'videoMessage': return `[vídeo]${v?.caption ? ' ' + v.caption : ''}`;
    case 'audioMessage': return `[áudio${v?.seconds ? ' ' + v.seconds + 's' : ''}]`;
    case 'documentMessage': return `[documento: ${v?.fileName || v?.title || 'arquivo'}]${v?.caption ? ' ' + v.caption : ''}`;
    case 'documentWithCaptionMessage': {
      const d = v?.message?.documentMessage;
      return `[documento: ${d?.fileName || 'arquivo'}]${d?.caption ? ' ' + d.caption : ''}`;
    }
    case 'stickerMessage': return '[figurinha]';
    case 'locationMessage': return `[localização${v?.name ? ': ' + v.name : ''}]`;
    case 'liveLocationMessage': return '[localização em tempo real]';
    case 'contactMessage': return `[contato: ${v?.displayName || ''}]`;
    case 'contactsArrayMessage': return '[contatos]';
    case 'pollCreationMessage':
    case 'pollCreationMessageV2':
    case 'pollCreationMessageV3': return `[enquete] ${v?.name || ''} — opções: ${(v?.options || []).map((o) => o.optionName).join(' / ')}`;
    case 'eventMessage': return `[evento] ${v?.name || ''}`;
    case 'buttonsResponseMessage': return v?.selectedDisplayText;
    case 'listResponseMessage': return v?.title;
    case 'templateButtonReplyMessage': return v?.selectedDisplayText;
    default: return null;
  }
}

const IGNORED_TYPES = new Set([
  'senderKeyDistributionMessage', 'reactionMessage', 'pollUpdateMessage', 'messageContextInfo',
  'keepInChatMessage', 'pinInChatMessage', 'encReactionMessage',
]);

function isMe(jid) {
  if (!jid) return false;
  const n = jidNormalizedUser(jid);
  return n === state.me || n === state.meLid || canonical(n) === state.me;
}

/** Converte uma mensagem do Baileys no formato do banco. Retorna null se for para ignorar. */
function parseMessage(msg) {
  const key = msg.key || {};
  let remote = key.remoteJid;
  if (!remote || remote === 'status@broadcast' || remote.endsWith('@newsletter') || remote.endsWith('@broadcast')) return null;
  remote = jidNormalizedUser(remote);
  if (key.remoteJidAlt) {
    const alt = jidNormalizedUser(key.remoteJidAlt);
    if (remote.endsWith('@lid')) addAlias(remote, alt);
    else if (alt.endsWith('@lid')) addAlias(alt, remote);
  }
  const chatJid = canonical(remote);

  const content = normalizeMessageContent(msg.message);
  if (!content) return null;
  const type = getContentType(content);
  if (!type || IGNORED_TYPES.has(type)) return null;

  // Mensagem apagada ou editada
  if (type === 'protocolMessage') {
    const pm = content.protocolMessage;
    const targetId = pm?.key?.id;
    if (!targetId) return null;
    if (pm.type === 0) deleteMessage(chatJid, targetId);
    if (pm.type === 14 && pm.editedMessage) {
      const ec = normalizeMessageContent(pm.editedMessage);
      const et = getContentType(ec);
      const text = contentText(et, ec);
      if (text) {
        db.prepare('UPDATE messages SET text = ?, text_norm = ? WHERE chat_jid = ? AND id = ?')
          .run(text + ' (editada)', normalize(text), chatJid, targetId);
      }
    }
    return null;
  }

  let text = contentText(type, content);
  if (text == null) text = `[${type.replace(/Message$/, '')}]`;

  const fromMe = !!key.fromMe;
  let sender;
  if (isJidGroup(chatJid)) {
    sender = key.participant ? jidNormalizedUser(key.participant) : null;
    if (key.participant && key.participantAlt) {
      const alt = jidNormalizedUser(key.participantAlt);
      if (sender?.endsWith('@lid')) addAlias(sender, alt);
      else if (alt.endsWith('@lid')) addAlias(alt, sender);
    }
    sender = canonical(sender);
  } else {
    sender = fromMe ? state.me : chatJid;
  }
  if (fromMe) sender = state.me;

  const ctx = content[type]?.contextInfo || null;
  let quotedText = null;
  if (ctx?.quotedMessage) {
    const qc = normalizeMessageContent(ctx.quotedMessage);
    quotedText = contentText(getContentType(qc), qc);
  }
  const mentionsMe = !fromMe && (
    (ctx?.mentionedJid || []).some(isMe) || (ctx?.participant && isMe(ctx.participant))
  );

  if (msg.pushName && sender && !fromMe) upsertContact({ jid: sender, notify: msg.pushName });

  const MEDIA_TYPES = ['audioMessage', 'imageMessage', 'documentMessage', 'documentWithCaptionMessage'];
  const mediaJson = MEDIA_TYPES.includes(type)
    ? JSON.stringify({ key: { remoteJid: key.remoteJid, id: key.id, fromMe: key.fromMe, participant: key.participant }, message: msg.message }, BufferJSON.replacer)
    : null;

  return {
    media_json: mediaJson,
    chat_jid: chatJid,
    id: key.id,
    from_me: fromMe ? 1 : 0,
    sender_jid: sender,
    sender_name: fromMe ? 'Eu' : msg.pushName || null,
    ts: toNum(msg.messageTimestamp) || nowSec(),
    type: type.replace(/Message$/, ''),
    text,
    quoted_id: ctx?.stanzaId || null,
    quoted_text: quotedText ? quotedText.slice(0, 300) : null,
    mentions_me: mentionsMe ? 1 : 0,
  };
}

// ---------- Eventos ----------
function chatIdOf(id) {
  if (!id) return null;
  const n = jidNormalizedUser(id);
  if (n === 'status@broadcast' || n.endsWith('@newsletter') || n.endsWith('@broadcast')) return null;
  return canonical(n);
}

function handleHistory({ chats = [], contacts = [], messages = [], lidPnMappings = [], progress }) {
  state.historySyncing = progress != null && progress < 100;
  for (const m of lidPnMappings || []) addAlias(jidNormalizedUser(m.lid), jidNormalizedUser(m.pn));
  for (const c of contacts) {
    if (c.lid && c.phoneNumber) addAlias(jidNormalizedUser(c.lid), jidNormalizedUser(c.phoneNumber));
    const jid = chatIdOf(c.phoneNumber || c.id);
    if (jid) upsertContact({ jid, name: c.name, notify: c.notify });
  }
  for (const c of chats) {
    const jid = chatIdOf(c.id);
    if (!jid) continue;
    upsertChat({
      jid,
      name: c.name || undefined,
      unread: typeof c.unreadCount === 'number' ? c.unreadCount : undefined,
      lastTs: toNum(c.conversationTimestamp) || undefined,
      archived: typeof c.archived === 'boolean' ? c.archived : undefined,
      muted: c.muteEndTime ? toNum(c.muteEndTime) * (toNum(c.muteEndTime) > 1e12 ? 0.001 : 1) > nowSec() : undefined,
    });
  }
  const parsed = [];
  for (const m of messages) {
    try { const p = parseMessage(m); if (p) parsed.push(p); } catch (e) { logger.debug(e); }
  }
  // No histórico, mensagens minhas não devem zerar o contador vindo do WhatsApp
  const unreadBefore = new Map(db.prepare('SELECT jid, unread FROM chats').all().map((r) => [r.jid, r.unread]));
  insertMessages(parsed);
  const restore = db.prepare('UPDATE chats SET unread = ? WHERE jid = ?');
  for (const [jid, u] of unreadBefore) if (u > 0) restore.run(u, jid);
}

function handleChats(list) {
  for (const c of list) {
    const jid = chatIdOf(c.id);
    if (!jid) continue;
    ensureChat(jid);
    if (c.name) upsertChat({ jid, name: c.name });
    if (typeof c.archived === 'boolean') upsertChat({ jid, archived: c.archived });
    if (c.muteEndTime !== undefined) {
      const t = toNum(c.muteEndTime);
      upsertChat({ jid, muted: t > 0 && (t > 1e12 ? t / 1000 : t) > nowSec() });
    }
    if (typeof c.unreadCount === 'number') applyUnreadDelta(jid, c.unreadCount);
  }
}

async function loadGroups() {
  try {
    const groups = await sock.groupFetchAllParticipating();
    for (const g of Object.values(groups)) upsertChat({ jid: g.id, name: g.subject });
  } catch (e) {
    logger.warn({ err: e?.message }, 'falha ao carregar grupos');
  }
}

// ---------- Ganchos para mensagens novas (alertas, transcrição) ----------
const incomingHandlers = [];
export function onIncoming(fn) { incomingHandlers.push(fn); }

/** Baixa a mídia (áudio, imagem, documento) de uma mensagem salva. */
export async function downloadMedia(row) {
  if (!row?.media_json) throw new Error('Essa mensagem não tem mídia salva (só mensagens recebidas depois da versão 2 ou do histórico recente).');
  if (!sock || state.status !== 'conectado') throw new Error('WhatsApp não está conectado.');
  const msg = JSON.parse(row.media_json, BufferJSON.reviver);
  return downloadMediaMessage(msg, 'buffer', {}, { logger, reuploadRequest: sock.updateMediaMessage });
}

// ---------- Conexão ----------
export async function connect() {
  clearTimeout(reconnectTimer);
  const { state: authState, saveCreds, close } = await useSqliteAuthState({ dbPath: authPath });
  authClose = close;
  let version;
  try { ({ version } = await fetchLatestBaileysVersion()); } catch { /* usa a padrão */ }

  sock = makeWASocket({
    auth: authState,
    version,
    logger,
    browser: Browsers.macOS('Chrome'),
    markOnlineOnConnect: false, // não aparece "online" e o celular continua recebendo notificações
    syncFullHistory: false,
    generateHighQualityLinkPreview: false,
    getMessage: async () => undefined,
  });
  state.status = 'conectando';

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (u) => {
    if (u.qr) {
      state.qr = u.qr;
      state.status = 'aguardando_qr';
    }
    if (u.connection === 'open') {
      state.status = 'conectado';
      state.qr = null;
      state.pairingCode = null;
      state.lastError = null;
      state.connectedAt = new Date();
      reconnectDelay = 2000;
      state.me = jidNormalizedUser(sock.user?.id);
      state.meLid = sock.user?.lid ? jidNormalizedUser(sock.user.lid) : null;
      if (state.meLid && state.me) addAlias(state.meLid, state.me);
      upsertChat({ jid: state.me, name: 'Eu (minhas notas)' });
      loadGroups();
      console.log('[whatsapp] conectado como', state.me);
      // Uma vez: baixa de novo o "estado do app" para pegar as listas (abas) do WhatsApp
      if (getSetting('lists_synced') !== '1') {
        setTimeout(() => {
          sock.resyncAppState(ALL_WA_PATCH_NAMES, true)
            .then(() => { setSetting('lists_synced', '1'); console.log('[listas] sincronizadas;', applyListLabels(), 'etiquetas aplicadas'); })
            .catch((e) => console.error('[listas] falha ao sincronizar', e.message));
        }, 20000);
      }
    }
    if (u.connection === 'close') {
      const code = u.lastDisconnect?.error?.output?.statusCode;
      state.lastError = u.lastDisconnect?.error?.message || String(code || '');
      try { authClose?.(); } catch { /* ignora */ }
      if (code === DisconnectReason.loggedOut) {
        console.log('[whatsapp] sessão encerrada pelo celular; é preciso conectar de novo');
        state.status = 'deslogado';
        state.me = null;
        fs.rmSync(authPath, { force: true });
        fs.rmSync(authPath + '-wal', { force: true });
        fs.rmSync(authPath + '-shm', { force: true });
        reconnectTimer = setTimeout(connect, 3000); // gera um QR novo
        return;
      }
      state.status = 'desconectado';
      console.log(`[whatsapp] conexão caiu (${state.lastError}); reconectando em ${reconnectDelay / 1000}s`);
      reconnectTimer = setTimeout(connect, reconnectDelay);
      reconnectDelay = Math.min(reconnectDelay * 2, 5 * 60 * 1000);
    }
  });

  sock.ev.on('messaging-history.set', handleHistory);

  sock.ev.on('messages.upsert', ({ messages, type }) => {
    for (const m of messages) {
      try {
        const p = parseMessage(m);
        if (p) {
          insertMessage(p);
          if (type === 'notify' && !p.from_me) for (const h of incomingHandlers) h(p);
        }
      } catch (e) {
        logger.warn({ err: e?.message }, 'falha ao salvar mensagem');
      }
    }
  });

  sock.ev.on('chats.upsert', handleChats);
  sock.ev.on('chats.update', handleChats);
  sock.ev.on('contacts.upsert', (list) => {
    for (const c of list) {
      if (c.lid && c.phoneNumber) addAlias(jidNormalizedUser(c.lid), jidNormalizedUser(c.phoneNumber));
      const jid = chatIdOf(c.phoneNumber || c.id);
      if (jid) upsertContact({ jid, name: c.name, notify: c.notify });
    }
  });
  sock.ev.on('contacts.update', (list) => {
    for (const c of list) {
      const jid = chatIdOf(c.id);
      if (jid && (c.name || c.notify)) upsertContact({ jid, name: c.name, notify: c.notify });
    }
  });
  sock.ev.on('lid-mapping.update', (m) => {
    if (m?.lid && m?.pn) addAlias(jidNormalizedUser(m.lid), jidNormalizedUser(m.pn));
  });
  sock.ev.on('labels.edit', (l) => {
    if (!l?.id) return;
    db.prepare(`INSERT INTO wa_lists (id, name, deleted) VALUES (?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET name = excluded.name, deleted = excluded.deleted`).run(String(l.id), l.name || '', l.deleted ? 1 : 0);
    applyListLabels();
  });
  sock.ev.on('labels.association', ({ association, type }) => {
    if (!association || association.type !== 'label_jid') return;
    const jid = jidNormalizedUser(association.chatId);
    if (type === 'add') db.prepare('INSERT OR IGNORE INTO wa_list_chats (list_id, chat_jid) VALUES (?, ?)').run(String(association.labelId), jid);
    else db.prepare('DELETE FROM wa_list_chats WHERE list_id = ? AND chat_jid = ?').run(String(association.labelId), jid);
    applyListLabels();
  });
  sock.ev.on('groups.update', (list) => {
    for (const g of list) if (g.id && g.subject) upsertChat({ jid: g.id, name: g.subject });
  });
  sock.ev.on('groups.upsert', (list) => {
    for (const g of list) if (g.id && g.subject) upsertChat({ jid: g.id, name: g.subject });
  });
}

/** Gera um código de 8 caracteres para conectar sem QR (Aparelhos conectados > Conectar com número). */
export async function requestPairingCode(phoneDigits) {
  if (!sock) throw new Error('WhatsApp ainda não iniciou');
  if (state.status === 'conectado') throw new Error('Já está conectado');
  const code = await sock.requestPairingCode(phoneDigits.replace(/\D/g, ''));
  state.pairingCode = code;
  return code;
}

export async function logout() {
  if (sock && state.status === 'conectado') {
    await sock.logout('Desconectado pelo painel');
  } else {
    try { authClose?.(); } catch { /* ignora */ }
    fs.rmSync(authPath, { force: true });
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(connect, 1000);
  }
}

// ---------- Envio (com proteções anti-ban) ----------
let sendChain = Promise.resolve();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function assertCanSend(chatJid, { toSelf = false } = {}) {
  if (config.readOnly) throw new Error('O conector está em modo só leitura (READ_ONLY=true).');
  if (state.status !== 'conectado' || !sock) throw new Error(`WhatsApp não está conectado (status: ${state.status}).`);
  if (!toSelf && sendsLast24h() >= config.sendMaxPerDay) {
    throw new Error(`Limite de ${config.sendMaxPerDay} envios em 24h atingido (proteção contra banimento).`);
  }
  if (!toSelf && !config.allowNewNumbers) {
    const known = db.prepare('SELECT 1 FROM messages WHERE chat_jid = ? AND from_me = 0 LIMIT 1').get(chatJid);
    if (!known) {
      throw new Error(`Por segurança, só envio para conversas em que ${displayName(chatJid)} já te mandou mensagem (ALLOW_NEW_NUMBERS=false).`);
    }
  }
}

function enqueue(fn) {
  const run = sendChain.then(async () => {
    const wait = lastSendTs() + config.sendMinIntervalSec - nowSec();
    if (wait > 0) await sleep(wait * 1000);
    return fn();
  });
  sendChain = run.catch(() => {});
  return run;
}

function quotedFor(chatJid, quotedId) {
  if (!quotedId) return undefined;
  const q = db.prepare('SELECT * FROM messages WHERE chat_jid = ? AND id = ?').get(chatJid, quotedId);
  if (!q) throw new Error(`Mensagem ${quotedId} não encontrada nessa conversa.`);
  return {
    key: { remoteJid: chatJid, id: q.id, fromMe: !!q.from_me, participant: isJidGroup(chatJid) ? q.sender_jid : undefined },
    message: { conversation: q.text || '' },
  };
}

export async function sendText(chatJid, text, { quotedId, toSelf = false, kind = 'mensagem' } = {}) {
  assertCanSend(chatJid, { toSelf });
  const quoted = quotedFor(chatJid, quotedId);
  return enqueue(async () => {
    if (!toSelf) {
      // "digitando..." por alguns segundos, como uma pessoa
      try {
        await sock.sendPresenceUpdate('composing', chatJid);
        await sleep(Math.min(1500 + text.length * 40, 6000));
        await sock.sendPresenceUpdate('paused', chatJid);
      } catch { /* não é essencial */ }
    }
    const sent = await sock.sendMessage(chatJid, { text }, quoted ? { quoted } : undefined);
    logSend(chatJid, kind);
    if (sent) {
      const p = parseMessage(sent);
      if (p) insertMessage(p);
    }
    return sent?.key?.id;
  });
}

export async function react(chatJid, messageId, emoji) {
  assertCanSend(chatJid);
  const q = db.prepare('SELECT * FROM messages WHERE chat_jid = ? AND id = ?').get(chatJid, messageId);
  if (!q) throw new Error(`Mensagem ${messageId} não encontrada nessa conversa.`);
  return enqueue(async () => {
    await sock.sendMessage(chatJid, {
      react: { text: emoji, key: { remoteJid: chatJid, id: q.id, fromMe: !!q.from_me, participant: isJidGroup(chatJid) ? q.sender_jid : undefined } },
    });
    logSend(chatJid, 'reacao');
  });
}

export async function markRead(chatJid) {
  if (config.readOnly) throw new Error('O conector está em modo só leitura (READ_ONLY=true).');
  if (state.status !== 'conectado') throw new Error(`WhatsApp não está conectado (status: ${state.status}).`);
  const since = db.prepare('SELECT unread FROM chats WHERE jid = ?').get(chatJid)?.unread || 0;
  const rows = db.prepare('SELECT id, sender_jid FROM messages WHERE chat_jid = ? AND from_me = 0 ORDER BY ts DESC LIMIT ?')
    .all(chatJid, Math.max(since, 1));
  if (rows.length) {
    await sock.readMessages(rows.map((r) => ({
      remoteJid: chatJid, id: r.id, fromMe: false, participant: isJidGroup(chatJid) ? r.sender_jid : undefined,
    })));
  }
  db.prepare('UPDATE chats SET unread = 0 WHERE jid = ?').run(chatJid);
  return rows.length;
}
