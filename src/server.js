import express from 'express';
import crypto from 'node:crypto';
import QRCode from 'qrcode';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { checkConfig, config } from './config.js';
import { db, sendsLast24h } from './db.js';
import { startScheduler } from './scheduler.js';
import { fmt } from './time.js';
import { buildServer } from './tools.js';
import { connect, logout, requestPairingCode, state } from './wa.js';
import { alertsEnabled, ntfyTopic, ntfyUrl, startAlerts } from './alerts.js';
import { startAutoTranscribe, whisperAvailable } from './media.js';
import { fixUnread } from './db.js';

const problems = checkConfig();
if (problems.length) {
  console.error('Configuração incompleta:\n - ' + problems.join('\n - '));
  process.exit(1);
}

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

const safeEqual = (a, b) => {
  const x = Buffer.from(String(a)); const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

// ---------- Conector MCP (Claude) ----------
app.all('/mcp/:token', express.json({ limit: '4mb' }), async (req, res) => {
  if (!safeEqual(req.params.token, config.mcpToken)) {
    await new Promise((r) => setTimeout(r, 1000));
    return res.status(404).end();
  }
  if (req.method !== 'POST') {
    return res.status(405).set('Allow', 'POST').json({ jsonrpc: '2.0', error: { code: -32000, message: 'Use POST' }, id: null });
  }
  try {
    const server = buildServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => { transport.close(); server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (e) {
    console.error('[mcp]', e);
    if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Erro interno' }, id: null });
  }
});

// ---------- Painel ----------
function panelAuth(req, res, next) {
  const h = req.headers.authorization || '';
  const [user, pass] = Buffer.from(h.replace(/^Basic /, ''), 'base64').toString().split(/:(.*)/s);
  if (h.startsWith('Basic ') && safeEqual(user, config.panelUser) && safeEqual(pass || '', config.panelPassword)) return next();
  setTimeout(() => res.set('WWW-Authenticate', 'Basic realm="ZapClaude"').status(401).send('Acesso negado'), 1000);
}

// Bloqueia envios de formulário vindos de outros sites
function sameOrigin(req, res, next) {
  const origin = req.headers.origin || req.headers.referer || '';
  try {
    if (new URL(origin).host === req.headers.host) return next();
  } catch { /* cai no erro abaixo */ }
  res.status(403).send('Origem inválida');
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const STATUS_PT = {
  iniciando: 'Iniciando…', aguardando_qr: 'Aguardando conexão', conectando: 'Conectando…',
  conectado: 'Conectado', desconectado: 'Reconectando…', deslogado: 'Desconectado — conecte de novo',
};

app.get('/', (req, res) => res.redirect('/painel'));

app.get('/painel', panelAuth, async (req, res) => {
  const base = config.publicUrl || `${req.protocol}://${req.headers.host}`;
  const mcpUrl = `${base}/mcp/${config.mcpToken}`;
  const qr = state.qr ? await QRCode.toDataURL(state.qr, { margin: 1, width: 300 }) : null;
  const counts = db.prepare('SELECT (SELECT COUNT(*) FROM chats) AS c, (SELECT COUNT(*) FROM messages) AS m').get();
  const connected = state.status === 'conectado';
  res.set('Cache-Control', 'no-store').send(`<!doctype html>
<html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>ZapClaude</title>
${connected ? '' : '<meta http-equiv="refresh" content="8">'}
<style>
  body{font-family:-apple-system,system-ui,sans-serif;max-width:640px;margin:0 auto;padding:20px;background:#f4f5f2;color:#1d2420}
  .card{background:#fff;border-radius:14px;padding:18px 20px;margin:14px 0;box-shadow:0 1px 3px rgba(0,0,0,.08)}
  h1{font-size:22px;margin:4px 0} h2{font-size:16px;margin:0 0 10px}
  .st{display:inline-block;padding:4px 10px;border-radius:99px;font-weight:600;font-size:14px}
  .ok{background:#d9f2e1;color:#16643a}.wait{background:#fff1cc;color:#7a5a00}
  code{display:block;word-break:break-all;background:#f0f1ee;padding:10px;border-radius:8px;font-size:13px}
  button,input{font-size:16px;padding:10px 14px;border-radius:10px;border:1px solid #c9cdc6}
  button{background:#1d2420;color:#fff;border:0;cursor:pointer} .danger{background:#b3261e}
  .muted{color:#5f6862;font-size:14px} img{display:block;margin:10px auto}
</style></head><body>
<h1>ZapClaude</h1>
<div class="card">
  <span class="st ${connected ? 'ok' : 'wait'}">${esc(STATUS_PT[state.status] || state.status)}</span>
  ${state.me ? `<p>Número: <b>+${esc(state.me.split('@')[0])}</b> · conectado desde ${esc(fmt(Math.floor(state.connectedAt / 1000)))}</p>` : ''}
  <p class="muted">${counts.c} conversas · ${counts.m} mensagens salvas · ${sendsLast24h()}/${config.sendMaxPerDay} envios em 24h · ${config.readOnly ? 'modo SÓ LEITURA' : 'leitura e envio'}${state.historySyncing ? ' · sincronizando histórico…' : ''}</p>
  ${state.lastError && !connected ? `<p class="muted">Último erro: ${esc(state.lastError)}</p>` : ''}
</div>
${!connected && qr ? `
<div class="card">
  <h2>Conectar com QR code</h2>
  <p class="muted">No celular: WhatsApp › Configurações › Aparelhos conectados › Conectar um aparelho, e aponte para o código. A página atualiza sozinha.</p>
  <img src="${qr}" alt="QR code" width="300" height="300">
</div>
<div class="card">
  <h2>Ou conectar com código (sem câmera)</h2>
  ${state.pairingCode ? `<p>Seu código: <b style="font-size:26px;letter-spacing:3px">${esc(state.pairingCode)}</b></p><p class="muted">No celular: Aparelhos conectados › Conectar um aparelho › Conectar com número de telefone, e digite o código.</p>` : ''}
  <form method="post" action="/painel/pairing">
    <input name="phone" placeholder="5521999998888" inputmode="numeric" required>
    <button>Gerar código</button>
  </form>
</div>` : ''}
<div class="card">
  <h2>Endereço do conector (para o Claude)</h2>
  <p class="muted">Guarde em segredo: quem tiver este endereço lê seu WhatsApp.</p>
  <code>${esc(mcpUrl)}</code>
</div>
<div class="card">
  <h2>Alertas no celular / iPad</h2>
  <p class="muted">Instale o app gratuito <b>ntfy</b> (App Store / Play Store), toque em "+", e assine o tópico abaixo (servidor padrão ntfy.sh). Guarde em segredo: quem souber o tópico recebe seus alertas.</p>
  <code>${esc(ntfyTopic())}</code>
  <p class="muted">Endereço completo: ${esc(ntfyUrl())} · alertas ${alertsEnabled() ? 'ligados' : 'desligados'} · transcrição de áudio ${whisperAvailable() ? 'instalada' : 'indisponível'}</p>
</div>
<div class="card">
  <h2>Desconectar</h2>
  <p class="muted">Encerra a sessão no WhatsApp. Também dá para remover pelo celular em Aparelhos conectados.</p>
  <form method="post" action="/painel/logout" onsubmit="return confirm('Desconectar o WhatsApp deste servidor?')">
    <button class="danger">Desconectar WhatsApp</button>
  </form>
</div>
</body></html>`);
});

app.post('/painel/pairing', panelAuth, sameOrigin, express.urlencoded({ extended: false }), async (req, res) => {
  try { await requestPairingCode(String(req.body.phone || '')); } catch (e) { state.lastError = e.message; }
  res.redirect('/painel');
});

app.post('/painel/logout', panelAuth, sameOrigin, async (req, res) => {
  try { await logout(); } catch (e) { state.lastError = e.message; }
  res.redirect('/painel');
});

app.get('/health', (req, res) => res.json({ ok: true, whatsapp: state.status }));

app.listen(config.port, () => {
  console.log(`[zapclaude] ouvindo na porta ${config.port}`);
  connect().catch((e) => { console.error('[whatsapp] falha ao iniciar', e); state.lastError = e.message; });
  startScheduler();
  startAlerts();
  startAutoTranscribe();
  fixUnread();
  setInterval(() => { try { fixUnread(); } catch (e) { console.error('[unread]', e.message); } }, 10 * 60 * 1000);
});
