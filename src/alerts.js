import crypto from 'node:crypto';
import { ALERT_LABELS, db, displayName, getSetting, isChain, setSetting } from './db.js';
import { onIncoming, state } from './wa.js';

// Alertas na hora via ntfy (app gratuito para iPhone, iPad e Android)
const NTFY_SERVER = (process.env.NTFY_SERVER || 'https://ntfy.sh').replace(/\/$/, '');

export function ntfyTopic() {
  let t = getSetting('ntfy_topic');
  if (!t) {
    t = 'zap-' + crypto.randomBytes(12).toString('hex');
    setSetting('ntfy_topic', t);
  }
  return t;
}
export const ntfyUrl = () => `${NTFY_SERVER}/${ntfyTopic()}`;

export const alertsEnabled = () => getSetting('alerts_enabled', '1') === '1';
export const alertPreview = () => getSetting('alert_preview', '0') === '1';

export async function push(title, message, { priority = 3, tags = '' } = {}) {
  const res = await fetch(NTFY_SERVER, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ topic: ntfyTopic(), title, message, priority, tags: tags ? tags.split(',') : [] }),
  });
  if (!res.ok) throw new Error(`ntfy respondeu ${res.status}`);
}

/** Decide se uma mensagem recebida merece alerta imediato. Devolve o motivo ou null. */
function alertReason(m) {
  if (isChain(m.text)) return null;
  const chat = db.prepare('SELECT * FROM chats WHERE jid = ?').get(m.chat_jid) || {};
  if (chat.alert === 0) return null;
  if (chat.alert === 1) return 'alerta ligado';
  const isGroup = m.chat_jid.endsWith('@g.us');
  if (!isGroup && ALERT_LABELS.includes(chat.label)) return chat.label;
  if (isGroup) {
    // Em grupos: quando te marcam em grupo importante, ou quando um chefe/esposa escreve
    const sender = db.prepare('SELECT label FROM chats WHERE jid = ?').get(m.sender_jid);
    if (sender && ['chefe', 'esposa'].includes(sender.label)) return `${sender.label} no grupo`;
    if (m.mentions_me && ['cgna', 'familia'].includes(chat.label)) return 'te marcaram';
  }
  return null;
}

// Junta várias mensagens seguidas da mesma conversa num alerta só
const pending = new Map();
const WINDOW_MS = 45 * 1000;

function flush(chatJid) {
  const p = pending.get(chatJid);
  pending.delete(chatJid);
  if (!p) return;
  const isGroup = chatJid.endsWith('@g.us');
  const who = isGroup ? `${p.lastSender} em ${displayName(chatJid)}` : displayName(chatJid);
  const title = `${who}${p.count > 1 ? ` (${p.count} msgs)` : ''}`;
  const body = alertPreview()
    ? (p.lastText || '').slice(0, 300)
    : `Nova mensagem (${p.reason}). Abra o Claude para ver.`;
  push(title, body, { priority: 4, tags: 'speech_balloon' }).catch((e) => console.error('[alerta]', e.message));
}

export function startAlerts() {
  ntfyTopic();
  onIncoming((m) => {
    if (!alertsEnabled() || m.chat_jid === state.me) return;
    const reason = alertReason(m);
    if (!reason) return;
    const p = pending.get(m.chat_jid) || { count: 0, reason, timer: setTimeout(() => flush(m.chat_jid), WINDOW_MS) };
    p.count += 1;
    p.lastText = m.transcript || m.text;
    p.lastSender = m.sender_name || displayName(m.sender_jid);
    pending.set(m.chat_jid, p);
  });
}
