// Configuração lida das variáveis de ambiente (arquivo .env no servidor)
const num = (v, d) => (v === undefined || v === '' ? d : Number(v));

export const config = {
  port: num(process.env.PORT, 3000),
  dataDir: process.env.DATA_DIR || './data',
  // Token secreto que faz parte do endereço do conector: /mcp/<MCP_TOKEN>
  mcpToken: process.env.MCP_TOKEN || '',
  // Usuário e senha do painel web (QR code, status, desconectar)
  panelUser: process.env.PANEL_USER || 'admin',
  panelPassword: process.env.PANEL_PASSWORD || '',
  publicUrl: (process.env.PUBLIC_URL || '').replace(/\/$/, ''),
  timezone: process.env.TZ || 'America/Sao_Paulo',

  // Proteções contra banimento
  sendMinIntervalSec: num(process.env.SEND_MIN_INTERVAL_SEC, 8),
  sendMaxPerDay: num(process.env.SEND_MAX_PER_DAY, 60),
  // false = só envia para conversas que já existem e onde a pessoa já te mandou mensagem
  allowNewNumbers: process.env.ALLOW_NEW_NUMBERS === 'true',
  // Modo só leitura: desliga envio, reações, agendamentos e "marcar como lida"
  readOnly: process.env.READ_ONLY === 'true',
};

export function checkConfig() {
  const problems = [];
  if (!config.mcpToken || config.mcpToken.length < 24) problems.push('MCP_TOKEN ausente ou curto (mínimo 24 caracteres)');
  if (!config.panelPassword || config.panelPassword.length < 10) problems.push('PANEL_PASSWORD ausente ou curta (mínimo 10 caracteres)');
  return problems;
}
