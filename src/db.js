import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';

fs.mkdirSync(config.dataDir, { recursive: true });
export const db = new Database(path.join(config.dataDir, 'zap.db'));
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
CREATE TABLE IF NOT EXISTS chats (
  jid TEXT PRIMARY KEY,
  name TEXT,
  is_group INTEGER DEFAULT 0,
  unread INTEGER DEFAULT 0,
  last_ts INTEGER DEFAULT 0,
  archived INTEGER DEFAULT 0,
  muted INTEGER DEFAULT 0,
  label TEXT,
  note TEXT
);
CREATE TABLE IF NOT EXISTS contacts (
  jid TEXT PRIMARY KEY,
  name TEXT,
  notify TEXT
);
CREATE TABLE IF NOT EXISTS aliases (
  lid TEXT PRIMARY KEY,
  pn TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS messages (
  chat_jid TEXT NOT NULL,
  id TEXT NOT NULL,
  from_me INTEGER DEFAULT 0,
  sender_jid TEXT,
  sender_name TEXT,
  ts INTEGER NOT NULL,
  type TEXT,
  text TEXT,
  text_norm TEXT,
  quoted_id TEXT,
  quoted_text TEXT,
  mentions_me INTEGER DEFAULT 0,
  PRIMARY KEY (chat_jid, id)
);
CREATE INDEX IF NOT EXISTS idx_messages_ts ON messages (ts);
CREATE INDEX IF NOT EXISTS idx_messages_chat_ts ON messages (chat_jid, ts);
CREATE TABLE IF NOT EXISTS scheduled (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_jid TEXT NOT NULL,
  text TEXT NOT NULL,
  send_at INTEGER NOT NULL,
  status TEXT DEFAULT 'pendente',
  created_at INTEGER NOT NULL,
  sent_at INTEGER,
  error TEXT
);
CREATE TABLE IF NOT EXISTS reminders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  text TEXT NOT NULL,
  remind_at INTEGER NOT NULL,
  chat_jid TEXT,
  status TEXT DEFAULT 'pendente',
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sent_log (
  ts INTEGER NOT NULL,
  chat_jid TEXT,
  kind TEXT
);
`);

// ---------- Migrações (v2) ----------
function addColumn(table, col, def) {
  try { db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`); } catch (e) {
    if (!String(e.message).includes('duplicate column')) throw e;
  }
}
addColumn('chats', 'alert', 'INTEGER'); // NULL = automático pela etiqueta; 1 = sempre; 0 = nunca
addColumn('chats', 'ignored', 'INTEGER'); // NULL = automático pelo nome; 1 = ignorar; 0 = nunca ignorar
addColumn('messages', 'media_json', 'TEXT');
addColumn('chats', 'display_name', 'TEXT'); // nome escolhido pelo usuário (vale mais que o da agenda)
addColumn('messages', 'transcript', 'TEXT');
db.exec(`
CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  text TEXT NOT NULL,
  chat_jid TEXT,
  message_id TEXT,
  due_at INTEGER,
  status TEXT DEFAULT 'aberta',
  note TEXT,
  created_at INTEGER NOT NULL,
  done_at INTEGER
);
CREATE TABLE IF NOT EXISTS wa_lists (
  id TEXT PRIMARY KEY,
  name TEXT,
  deleted INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS wa_list_chats (
  list_id TEXT NOT NULL,
  chat_jid TEXT NOT NULL,
  PRIMARY KEY (list_id, chat_jid)
);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT
);
`);

export function getSetting(key, def = null) {
  const r = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return r ? r.value : def;
}
export function setSetting(key, value) {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, String(value));
}

// Prioridade por etiqueta (menor = mais importante)
export const LABEL_PRIORITY = { esposa: 1, filha: 2, familia: 3, chefe: 4, cgna: 5 };
export const ALERT_LABELS = ['esposa', 'filha', 'familia', 'chefe'];
export const PRIORITY_SQL = `(CASE WHEN label IS NULL THEN 99 ${Object.entries(LABEL_PRIORITY).map(([k, v]) => `WHEN label = '${k}' THEN ${v}`).join(' ')} ELSE 50 END)`;

// Grupos de promoção/ofertas detectados pelo nome
const PROMO_RE = /promo|oferta|achad|descont|cupom|cupon|brech[oó]|barato|deals?\b|black ?friday|imports|compra e venda|rifas?\b|liquida|outlet|shopee|mercado ?livre|aliexpress/i;
export function isIgnoredChat(chat) {
  if (!chat) return false;
  if (chat.ignored === 1) return true;
  if (chat.ignored === 0) return false;
  return PROMO_RE.test(chat.name || '');
}

// Correntes / spam de encaminhamento
const CHAIN_RE = /mensagem surpresa|abra isto|abra isso|repasse (para|pra)|envie para \d+|compartilhe com \d+|n[aã]o quebre a corrente|ai-style\.co|clique no link e veja|voc[eê] foi sorteado/i;
export const isChain = (text) => CHAIN_RE.test(text || '');

/** Corrige contadores de não lidas exagerados: no máximo, o que chegou depois da sua última mensagem. */
export function fixUnread() {
  db.exec(`UPDATE chats SET unread = MIN(unread, (
    SELECT COUNT(*) FROM messages m WHERE m.chat_jid = chats.jid AND m.from_me = 0
      AND m.ts > COALESCE((SELECT MAX(x.ts) FROM messages x WHERE x.chat_jid = chats.jid AND x.from_me = 1), 0)
  )) WHERE unread > 0`);
}

/**
 * Listas do WhatsApp (abas como "CGNA", "Família"): conversas de uma lista cujo nome
 * bate com uma etiqueta recebem essa etiqueta (sem trocar uma etiqueta já posta à mão).
 */
export function applyListLabels() {
  const lists = db.prepare('SELECT * FROM wa_lists WHERE deleted = 0').all();
  let n = 0;
  for (const l of lists) {
    const ln = normalize(l.name);
    const label = Object.keys(LABEL_PRIORITY).find((k) => ln === k || ln.includes(k));
    if (!label) continue;
    const rows = db.prepare('SELECT chat_jid FROM wa_list_chats WHERE list_id = ?').all(l.id);
    for (const r of rows) {
      const jid = canonical(r.chat_jid);
      ensureChat(jid);
      n += db.prepare('UPDATE chats SET label = ? WHERE jid = ? AND label IS NULL').run(label, jid).changes;
    }
  }
  return n;
}

export const nowSec = () => Math.floor(Date.now() / 1000);

export function normalize(s) {
  return (s || '')
    .toString()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

// ---------- Aliases LID <-> número ----------
const stmtAliasGet = db.prepare('SELECT pn FROM aliases WHERE lid = ?');
const stmtAliasSet = db.prepare('INSERT INTO aliases (lid, pn) VALUES (?, ?) ON CONFLICT(lid) DO UPDATE SET pn = excluded.pn');

/** Converte um JID @lid para o JID de número (@s.whatsapp.net) quando conhecido. */
export function canonical(jid) {
  if (!jid) return jid;
  if (jid.endsWith('@lid')) {
    const row = stmtAliasGet.get(jid);
    if (row) return row.pn;
  }
  return jid;
}

/** Registra que um @lid corresponde a um número e junta os dados duplicados. */
export const addAlias = db.transaction((lid, pn) => {
  if (!lid || !pn || !lid.endsWith('@lid') || !pn.endsWith('@s.whatsapp.net')) return;
  const existing = stmtAliasGet.get(lid);
  if (existing && existing.pn === pn) return;
  stmtAliasSet.run(lid, pn);
  // Junta conversa duplicada (@lid -> número)
  const lidChat = db.prepare('SELECT * FROM chats WHERE jid = ?').get(lid);
  if (lidChat) {
    db.prepare(`INSERT INTO chats (jid, name, is_group, unread, last_ts, archived, muted, label, note)
      VALUES (@pn, @name, 0, @unread, @last_ts, @archived, @muted, @label, @note)
      ON CONFLICT(jid) DO UPDATE SET
        name = COALESCE(chats.name, excluded.name),
        unread = MAX(chats.unread, excluded.unread),
        last_ts = MAX(chats.last_ts, excluded.last_ts),
        label = COALESCE(chats.label, excluded.label),
        note = COALESCE(chats.note, excluded.note)`).run({ ...lidChat, pn });
    db.prepare('DELETE FROM chats WHERE jid = ?').run(lid);
  }
  db.prepare('UPDATE OR IGNORE messages SET chat_jid = ? WHERE chat_jid = ?').run(pn, lid);
  db.prepare('DELETE FROM messages WHERE chat_jid = ?').run(lid);
  db.prepare('UPDATE messages SET sender_jid = ? WHERE sender_jid = ?').run(pn, lid);
  db.prepare('UPDATE scheduled SET chat_jid = ? WHERE chat_jid = ?').run(pn, lid);
  db.prepare('UPDATE reminders SET chat_jid = ? WHERE chat_jid = ?').run(pn, lid);
  const lidContact = db.prepare('SELECT * FROM contacts WHERE jid = ?').get(lid);
  if (lidContact) {
    upsertContact({ jid: pn, name: lidContact.name, notify: lidContact.notify });
    db.prepare('DELETE FROM contacts WHERE jid = ?').run(lid);
  }
});

// ---------- Conversas ----------
const stmtChatEnsure = db.prepare(`INSERT INTO chats (jid, is_group) VALUES (?, ?) ON CONFLICT(jid) DO NOTHING`);

export function ensureChat(jid) {
  stmtChatEnsure.run(jid, jid.endsWith('@g.us') ? 1 : 0);
}

export function upsertChat({ jid, name, unread, lastTs, archived, muted }) {
  ensureChat(jid);
  const sets = [];
  const p = { jid };
  if (name) { sets.push('name = @name'); p.name = name; }
  if (typeof unread === 'number') { sets.push('unread = @unread'); p.unread = Math.max(0, unread); }
  if (lastTs) { sets.push('last_ts = MAX(last_ts, @lastTs)'); p.lastTs = lastTs; }
  if (typeof archived === 'boolean') { sets.push('archived = @archived'); p.archived = archived ? 1 : 0; }
  if (typeof muted === 'boolean') { sets.push('muted = @muted'); p.muted = muted ? 1 : 0; }
  if (sets.length) db.prepare(`UPDATE chats SET ${sets.join(', ')} WHERE jid = @jid`).run(p);
}

/** Atualização "ao vivo": >0 soma, 0 zera (lida), -1 marcada como não lida. */
export function applyUnreadDelta(jid, delta) {
  ensureChat(jid);
  if (delta > 0) db.prepare('UPDATE chats SET unread = unread + ? WHERE jid = ?').run(delta, jid);
  else if (delta === 0) db.prepare('UPDATE chats SET unread = 0 WHERE jid = ?').run(jid);
  else if (delta < 0) db.prepare('UPDATE chats SET unread = MAX(unread, 1) WHERE jid = ?').run(jid);
}

export function setChatMeta(jid, { label, note, name }) {
  ensureChat(jid);
  if (name !== undefined) db.prepare('UPDATE chats SET display_name = ? WHERE jid = ?').run(name || null, jid);
  if (label !== undefined) db.prepare('UPDATE chats SET label = ? WHERE jid = ?').run(label || null, jid);
  if (note !== undefined) db.prepare('UPDATE chats SET note = ? WHERE jid = ?').run(note || null, jid);
}

// ---------- Contatos ----------
export function upsertContact({ jid, name, notify }) {
  if (!jid) return;
  db.prepare(`INSERT INTO contacts (jid, name, notify) VALUES (@jid, @name, @notify)
    ON CONFLICT(jid) DO UPDATE SET
      name = COALESCE(excluded.name, contacts.name),
      notify = COALESCE(excluded.notify, contacts.notify)`).run({ jid, name: name || null, notify: notify || null });
}

// ---------- Mensagens ----------
const stmtMsgInsert = db.prepare(`INSERT INTO messages
  (chat_jid, id, from_me, sender_jid, sender_name, ts, type, text, text_norm, quoted_id, quoted_text, mentions_me, media_json)
  VALUES (@chat_jid, @id, @from_me, @sender_jid, @sender_name, @ts, @type, @text, @text_norm, @quoted_id, @quoted_text, @mentions_me, @media_json)
  ON CONFLICT(chat_jid, id) DO UPDATE SET
    text = COALESCE(excluded.text, messages.text),
    text_norm = COALESCE(excluded.text_norm, messages.text_norm),
    type = COALESCE(excluded.type, messages.type),
    media_json = COALESCE(excluded.media_json, messages.media_json)`);

export function insertMessage(m) {
  ensureChat(m.chat_jid);
  stmtMsgInsert.run({ media_json: null, ...m, text_norm: normalize(m.text) });
  db.prepare('UPDATE chats SET last_ts = MAX(last_ts, ?) WHERE jid = ?').run(m.ts, m.chat_jid);
  if (m.from_me) db.prepare('UPDATE chats SET unread = 0 WHERE jid = ?').run(m.chat_jid);
}

export const insertMessages = db.transaction((list) => { for (const m of list) insertMessage(m); });

export function deleteMessage(chatJid, id) {
  db.prepare("UPDATE messages SET text = '[mensagem apagada]', text_norm = '', type = 'revoked' WHERE chat_jid = ? AND id = ?").run(chatJid, id);
}

// ---------- Registro de envios (limites anti-ban) ----------
export function logSend(chatJid, kind) {
  db.prepare('INSERT INTO sent_log (ts, chat_jid, kind) VALUES (?, ?, ?)').run(nowSec(), chatJid, kind);
}
export function sendsLast24h() {
  return db.prepare('SELECT COUNT(*) AS n FROM sent_log WHERE ts > ?').get(nowSec() - 86400).n;
}
export function lastSendTs() {
  return db.prepare('SELECT MAX(ts) AS t FROM sent_log').get().t || 0;
}

// ---------- Nomes ----------
export function displayName(jid) {
  if (!jid) return '';
  const chat = db.prepare('SELECT name, display_name, note FROM chats WHERE jid = ?').get(jid);
  const contact = db.prepare('SELECT name, notify FROM contacts WHERE jid = ?').get(jid);
  const clean = (v) => (v && !v.includes('∙') ? v : null); // ignora nomes mascarados (+55∙∙∙)
  const fromNote = chat?.note ? chat.note.split(/[,(]/)[0].trim() : null; // "Moh, esposa" -> "Moh"
  const name = chat?.display_name || clean(contact?.name) || clean(chat?.name) || clean(contact?.notify)
    || (fromNote && fromNote.length <= 30 ? fromNote : null);
  if (name) return name;
  const user = jid.split('@')[0].split(':')[0];
  return jid.endsWith('@s.whatsapp.net') ? '+' + user : user;
}
