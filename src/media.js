import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { ALERT_LABELS, db, normalize } from './db.js';
import { downloadMedia, onIncoming } from './wa.js';

const run = promisify(execFile);
const WHISPER_BIN = process.env.WHISPER_BIN || '/opt/whisper/whisper-cli';
const WHISPER_MODEL = process.env.WHISPER_MODEL || '/opt/whisper/ggml-base.bin';
const AUTO_MAX_SECONDS = Number(process.env.AUTO_TRANSCRIBE_MAX_SEC || 180);

export const whisperAvailable = () => fs.existsSync(WHISPER_BIN) && fs.existsSync(WHISPER_MODEL);

function getRow(chatJid, id) {
  const row = db.prepare('SELECT * FROM messages WHERE chat_jid = ? AND id = ?').get(chatJid, id);
  if (!row) throw new Error(`Mensagem ${id} não encontrada nessa conversa.`);
  return row;
}

// Uma transcrição por vez (o servidor é pequeno)
let chain = Promise.resolve();
function serial(fn) {
  const p = chain.then(fn);
  chain = p.catch(() => {});
  return p;
}

export function transcribe(chatJid, id) {
  return serial(async () => {
    const row = getRow(chatJid, id);
    if (row.transcript) return row.transcript;
    if (row.type !== 'audio') throw new Error('Essa mensagem não é um áudio.');
    if (!whisperAvailable()) throw new Error('Transcrição não instalada neste servidor.');
    const buf = await downloadMedia(row);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zap-'));
    try {
      const inFile = path.join(dir, 'in.ogg');
      const wav = path.join(dir, 'a.wav');
      fs.writeFileSync(inFile, buf);
      await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-i', inFile, '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', wav], { timeout: 120000 });
      const { stdout } = await run(WHISPER_BIN, ['-m', WHISPER_MODEL, '-l', 'pt', '-t', String(Math.max(1, os.cpus().length)), '-nt', '-np', '-f', wav], { timeout: 600000, maxBuffer: 10 * 1024 * 1024 });
      const text = stdout.replace(/\s+/g, ' ').trim() || '(sem fala reconhecida)';
      db.prepare('UPDATE messages SET transcript = ?, text_norm = ? WHERE chat_jid = ? AND id = ?')
        .run(text, normalize(`${row.text} ${text}`), chatJid, id);
      return text;
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

export async function getImage(chatJid, id) {
  const row = getRow(chatJid, id);
  if (row.type !== 'image') throw new Error('Essa mensagem não é uma imagem.');
  const buf = await downloadMedia(row);
  return buf.toString('base64');
}

export async function getDocumentText(chatJid, id) {
  const row = getRow(chatJid, id);
  if (!['document', 'documentWithCaption'].includes(row.type)) throw new Error('Essa mensagem não é um documento.');
  const buf = await downloadMedia(row);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zap-'));
  try {
    const f = path.join(dir, 'doc');
    fs.writeFileSync(f, buf);
    const isPdf = buf.subarray(0, 4).toString() === '%PDF';
    if (isPdf) {
      const { stdout } = await run('pdftotext', ['-layout', '-l', '30', f, '-'], { timeout: 60000, maxBuffer: 20 * 1024 * 1024 });
      return stdout.trim() || '(PDF sem texto selecionável — provavelmente é imagem escaneada)';
    }
    const txt = buf.toString('utf8');
    if (/^[\x09\x0a\x0d\x20-\x7e\u00a0-\uffff]*$/.test(txt.slice(0, 2000))) return txt;
    throw new Error('Só consigo ler PDFs e arquivos de texto por enquanto.');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Transcreve sozinho os áudios curtos das conversas prioritárias
export function startAutoTranscribe() {
  if (!whisperAvailable()) return;
  onIncoming((m) => {
    if (m.type !== 'audio') return;
    const secs = Number((m.text || '').match(/(\d+)s/)?.[1] || 0);
    if (secs > AUTO_MAX_SECONDS) return;
    const chat = db.prepare('SELECT label FROM chats WHERE jid = ?').get(m.chat_jid);
    if (!chat || !ALERT_LABELS.includes(chat.label)) return;
    transcribe(m.chat_jid, m.id).catch((e) => console.error('[transcrição]', e.message));
  });
}
