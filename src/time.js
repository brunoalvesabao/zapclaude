import { config } from './config.js';

const tz = () => config.timezone;

/** Formata um timestamp (segundos) como "seg 21/12/2026 08:05" no fuso configurado. */
export function fmt(ts) {
  if (!ts) return '';
  const d = new Date(ts * 1000);
  const s = new Intl.DateTimeFormat('pt-BR', {
    timeZone: tz(), weekday: 'short', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit',
  }).format(d);
  return s.replace(/\.,?/g, '').replace(',', '');
}

function zoneOffsetMinutes(date) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: tz(), hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
    }).formatToParts(date).map((p) => [p.type, p.value]),
  );
  const asUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
  return Math.round((asUtc - date.getTime()) / 60000);
}

/**
 * Converte "2026-12-21T08:00", "2026-12-21 08:00", "21/12/2026 08:00" ou ISO com fuso
 * para timestamp em segundos. Sem fuso, usa o horário local configurado (TZ).
 */
export function parseWhen(input) {
  const s = String(input).trim();
  if (/[zZ]$|[+-]\d{2}:?\d{2}$/.test(s)) {
    const t = Date.parse(s);
    if (Number.isNaN(t)) throw new Error(`Data inválida: ${input}`);
    return Math.floor(t / 1000);
  }
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  let y, mo, d, h, mi, se;
  if (m) [, y, mo, d, h, mi, se] = m;
  else {
    m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})[ T](\d{1,2}):(\d{2})$/);
    if (!m) throw new Error(`Data inválida: "${input}". Use AAAA-MM-DDTHH:MM (horário de Brasília).`);
    [, d, mo, y, h, mi] = m;
  }
  const guess = Date.UTC(+y, +mo - 1, +d, +h, +mi, +(se || 0));
  const off = zoneOffsetMinutes(new Date(guess));
  return Math.floor((guess - off * 60000) / 1000);
}

/** Hora atual (0 a 23) no fuso configurado. */
export function localHour(date = new Date()) {
  return +new Intl.DateTimeFormat('en-US', { timeZone: tz(), hourCycle: 'h23', hour: '2-digit' }).format(date);
}

export function nowLocalString() {
  return fmt(Math.floor(Date.now() / 1000));
}
