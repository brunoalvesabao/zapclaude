# ZapClaude

Conector pessoal do WhatsApp para o Claude, rodando no **seu** servidor.
Funciona como o Perisclaw: o Claude (inclusive no iPad e no iPhone) lê suas conversas, faz o resumo do dia, mostra o que falta responder, busca mensagens, cria lembretes, agenda mensagens e responde com a sua confirmação.

> ⚠️ **Risco de banimento.** O ZapClaude se conecta como "aparelho conectado" (igual ao WhatsApp Web) usando a biblioteca open source Baileys, que **não é oficial**. Isso vai contra os Termos do WhatsApp. O risco é menor com uso pessoal, pouco envio e nada de mensagem em massa, mas não é zero. As proteções abaixo já vêm ligadas.

## O que o Claude consegue fazer

| Ferramenta | O que faz |
|---|---|
| `daily_brief` | Resumo do dia: não lidas, o que aguarda resposta, lembretes e agendamentos |
| `get_unread` | Conversas não lidas com o conteúdo |
| `needs_reply` | Conversas em que você ainda não respondeu (em grupos, só quando te marcam) |
| `read_chat` / `list_chats` | Ler uma conversa / listar conversas |
| `search_messages` / `find_contact` | Buscar mensagens (sem ligar para acentos) / achar contato |
| `set_chat_label` | Etiquetar conversas (ex.: `chefe`, `família`) — elas vêm primeiro no resumo |
| `send_message` / `react_to_message` | Enviar e reagir (o Claude sempre pede sua confirmação antes) |
| `mark_as_read` | Marcar como lida no WhatsApp |
| `schedule_message` / `list_scheduled` / `cancel_scheduled` | Mensagens agendadas |
| `create_reminder` / `list_reminders` / `cancel_reminder` | Lembretes que chegam no seu próprio WhatsApp |
| `whatsapp_status` | Status da conexão e dos limites |

Ler pelo Claude **não** marca nada como lido no celular, e você não aparece "online".

## Instalação (dá para fazer tudo pelo iPad)

### 1. Alugar o servidor
Qualquer VPS com **Ubuntu 24.04**, 1 vCPU e 1 GB de RAM (2 GB é mais folgado). Ex.: Hetzner, DigitalOcean, Hostinger, Contabo.
Não precisa comprar domínio: o instalador usa um endereço gratuito do tipo `IP.sslip.io` com HTTPS automático.

### 2. Abrir o terminal do servidor
Pelo console web do próprio provedor, ou pelo app **Termius** no iPad (SSH).

### 3. Instalar
```bash
git clone https://github.com/brunoalvesabao/zapclaude.git
cd zapclaude
sudo bash install.sh
```
No fim aparecem o **endereço do painel**, o **usuário/senha** e o **endereço do conector**. Guarde no app Senhas.

### 4. Conectar o WhatsApp
Abra o painel no Safari do iPad e, no celular, vá em **WhatsApp › Configurações › Aparelhos conectados › Conectar um aparelho** e aponte a câmera para o QR code.
Sem câmera? Use a opção "Conectar com código" do painel.
Na primeira conexão o WhatsApp manda o histórico recente aos poucos — espere alguns minutos.

### 5. Ligar ao Claude
No **claude.ai pelo navegador**, nas configurações de **Conectores**, adicione um **conector personalizado** e cole o endereço do conector (`https://…/mcp/…`). Depois ele aparece também no app do iPad e do iPhone.

### 6. Resumo automático da manhã
Peça ao Claude: *"Crie uma tarefa agendada de segunda a sexta às 6h30 que use o daily_brief do ZapClaude e me mande o resumo"*.

## Proteções contra banimento (arquivo `.env`)

| Variável | Padrão | Para quê |
|---|---|---|
| `SEND_MIN_INTERVAL_SEC` | 8 | Intervalo mínimo entre envios (+ "digitando…" antes) |
| `SEND_MAX_PER_DAY` | 60 | Limite de envios em 24h |
| `ALLOW_NEW_NUMBERS` | false | Só envia para quem já te mandou mensagem |
| `READ_ONLY` | false | `true` = o Claude só lê, não envia nada |

Depois de mudar o `.env`: `docker compose up -d`.

## Segurança
- O endereço do conector tem um token secreto: **quem tiver o endereço lê seu WhatsApp**. Não compartilhe.
- O painel tem usuário e senha. As conversas ficam só no seu servidor (`data/zap.db`); quando o Claude lê, o conteúdo passa pela Anthropic.
- Para cortar tudo na hora: botão **Desconectar** no painel, ou remova o aparelho em **Aparelhos conectados** no celular.
- Trocar o token: edite `MCP_TOKEN` no `.env`, rode `docker compose up -d` e atualize o conector no Claude.

## Manutenção
```bash
cd ~/zapclaude
sudo bash update.sh                 # atualizar
docker compose logs -f app          # ver o que está acontecendo
docker compose down                 # desligar
```
Backup: copie a pasta `data/` (tem a sessão do WhatsApp e as mensagens — guarde com cuidado).
