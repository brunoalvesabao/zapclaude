import { db, displayName, nowSec } from './db.js';
import { fmt } from './time.js';
import { sendText, state } from './wa.js';

let running = false;

async function tick() {
  if (running || state.status !== 'conectado') return;
  running = true;
  try {
    const now = nowSec();

    // Mensagens agendadas
    const due = db.prepare("SELECT * FROM scheduled WHERE status = 'pendente' AND send_at <= ? ORDER BY send_at").all(now);
    for (const s of due) {
      // Não envia algo muito atrasado (ex.: servidor ficou fora do ar por horas)
      if (now - s.send_at > 6 * 3600) {
        db.prepare("UPDATE scheduled SET status = 'expirada', error = 'passou mais de 6h do horário' WHERE id = ?").run(s.id);
        continue;
      }
      try {
        await sendText(s.chat_jid, s.text, { kind: 'agendada' });
        db.prepare("UPDATE scheduled SET status = 'enviada', sent_at = ? WHERE id = ?").run(nowSec(), s.id);
      } catch (e) {
        db.prepare("UPDATE scheduled SET status = 'erro', error = ? WHERE id = ?").run(String(e.message || e), s.id);
      }
    }

    // Lembretes: chegam como mensagem para você mesmo ("Eu" / conversa com seu próprio número)
    const rem = db.prepare("SELECT * FROM reminders WHERE status = 'pendente' AND remind_at <= ? ORDER BY remind_at").all(now);
    for (const r of rem) {
      try {
        const about = r.chat_jid ? `\n(conversa: ${displayName(r.chat_jid)})` : '';
        await sendText(state.me, `⏰ Lembrete (${fmt(r.remind_at)}): ${r.text}${about}`, { toSelf: true, kind: 'lembrete' });
        db.prepare("UPDATE reminders SET status = 'enviado' WHERE id = ?").run(r.id);
      } catch (e) {
        console.error('[lembrete] falhou', r.id, e.message);
      }
    }
  } finally {
    running = false;
  }
}

export function startScheduler() {
  setInterval(() => tick().catch((e) => console.error('[agendador]', e)), 30 * 1000);
}
