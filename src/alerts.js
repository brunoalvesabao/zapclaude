import crypto from 'node:crypto';
import { ALERT_LABELS, db, displayName, getSetting, isChain, setSetting } from './db.js';
import { localHour } from './time.js';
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

// Alertas críticos: prioridade máxima (5) do ntfy. Com "Critical alerts" ligado no app,
// tocam mesmo no silencioso e com Foco ativo; por isso têm lista de pessoas e horário.
export const criticalLabels = () => getSetting('critical_labels', 'esposa,filha').split(',').filter(Boolean);
export const criticalHours = () => ({ from: +getSetting('critical_from', '7'), to: +getSetting('critical_to', '22') });
export function inCriticalHours(hour = localHour()) {
  const { from, to } = criticalHours();
  if (from === to) return true; // dia inteiro
  return from < to ? hour >= from && hour < to : hour >= from || hour < to;
}
const isCritical = (label) => criticalLabels().includes(label) && inCriticalHours();

export async function push(title, message, { priority = 3, tags = '' } = {}) {
  const res = await fetch(NTFY_SERVER, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ topic: ntfyTopic(), title, message, priority, tags: tags ? tags.split(',') : [] }),
  });
  if (!res.ok) throw new Error(`ntfy respondeu ${res.status}`);
}

/** Decide se uma mensagem recebida merece alerta imediato. Devolve { text, label } ou null. */
function alertReason(m) {
  if (isChain(m.text)) return null;
  const chat = db.prepare('SELECT * FROM chats WHERE jid = ?').get(m.chat_jid) || {};
  if (chat.alert === 0) return null;
  if (chat.alert === 1) return { text: 'alerta ligado', label: chat.label };
  const isGroup = m.chat_jid.endsWith('@g.us');
  if (!isGroup && ALERT_LABELS.includes(chat.label)) return { text: chat.label, label: chat.label };
  if (isGroup) {
    // Em grupos: quando te marcam em grupo importante, ou quando um chefe/esposa escreve
    const sender = db.prepare('SELECT label FROM chats WHERE jid = ?').get(m.sender_jid);
    if (sender && ['chefe', 'esposa'].includes(sender.label)) return { text: `${sender.label} no grupo`, label: sender.label };
    if (m.mentions_me && ['cgna', 'familia'].includes(chat.label)) return { text: 'te marcaram', label: chat.label };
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
  push(title, body, { priority: p.critical ? 5 : 4, tags: 'speech_balloon' }).catch((e) => console.error('[alerta]', e.message));
}

export function handleIncoming(m, windowMs = WINDOW_MS) {
  if (!alertsEnabled() || m.chat_jid === state.me) return;
  const why = alertReason(m);
  if (!why) return;
  const p = pending.get(m.chat_jid) || { count: 0, reason: why.text, critical: false, timer: setTimeout(() => flush(m.chat_jid), windowMs) };
  p.count += 1;
  if (isCritical(why.label)) p.critical = true; // basta uma mensagem crítica no lote
  p.lastText = m.transcript || m.text;
  p.lastSender = m.sender_name || displayName(m.sender_jid);
  pending.set(m.chat_jid, p);
}

export function startAlerts() {
  ntfyTopic();
  onIncoming((m) => handleIncoming(m));
}
