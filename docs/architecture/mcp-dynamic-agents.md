# OpenBot MCP Control Plane & Criação Dinâmica de Agentes (Zero-Recompile)

A partir da versão **1.8.0**, o OpenBot expõe um plano de controle completo via **Model Context Protocol (MCP)** — tanto por **Stdio** (`openbot-cli mcp serve`) quanto por **HTTP JSON-RPC 2.0** (`POST /v1/mcp/rpc` no `AutomationServer`) — permitindo criar agentes, registrar modelos ACP, configurar rotas de domínio (webhooks, scripts locais Python/Node/PowerShell ou Gemma 4 local) e atualizar configurações sem precisar recompilar ou reinstalar o aplicativo.

---

## 1. Arquitetura Zero-Recompile

1. **Servidor MCP Dual-Transport (`resources/cli/openbot-cli.mjs` & `src/main/automation-server.ts`)**:
   - Suporta framing `Content-Length` (padrão LSP/MCP) e JSONL (uma mensagem JSON-RPC por linha).
   - Opera conectado ao `AutomationServer` em execução (sincronizando imediatamente a interface gráfica do OpenBot) ou em modo direto sobre `%APPDATA%\OpenBot\openbot.db` e `%APPDATA%\OpenBot\vibra-config.json`.
2. **Catálogo Dinâmico de Modelos ACP (`scripts/vibra-opencode-acp.mjs` & `scripts/vibra_standard_agent.py`)**:
   - O roteador ACP (`vibra-opencode-acp.mjs`) e a bridge Python (`127.0.0.1:18789/v1/models`) leem dinamicamente `getDynamicStandardModels()` a cada sessão e turno, mesclando os 9 modelos canônicos com `customModels` de `%APPDATA%\OpenBot\vibra-config.json` e `openbot-custom-providers-v1.json`.
3. **Roteador Dinâmico de Domínio (`scripts/vibra-acp/domain-bots.mjs` & `scripts/vibra-acp/vibra-bridge.mjs`)**:
   - Avalia em tempo real as regras de `domainRoutes` e `agentConfigs` salvas em `%APPDATA%\OpenBot\vibra-config.json`.
   - Suporta quatro tipos de execução sem recompilar:
     - `standard_agent`: encaminha para qualquer schema do Copilot Studio / Dataverse (`new_...`) com injeção automática de `systemPrompt` e `webhookUrl` customizado opcional.
     - `webhook`: dispara `POST` JSON com certificado corporativo Netskope para qualquer URL HTTP/HTTPS.
     - `script`: executa scripts locais (`.py`, `.mjs`, `.js`, `.ps1`) de forma oculta (`windowsHide: true`) passando o prompt do usuário.
     - `local_gemma`: executa inferência local na GPU via Gemma 4 E2B (`127.0.0.1:11435`) com `systemPrompt` dedicado.

---

## 2. Instalação Rápida nos Clientes MCP (Codex / Claude Code)

Para registrar automaticamente o servidor MCP `openbot` no Codex (`~/.codex/config.toml`) e no Claude Code (`~/.claude.json`):

```powershell
node D:\OpenBot-Mac\resources\cli\openbot-cli.mjs mcp install-client --json
```

Configuração gerada em `~/.codex/config.toml`:

```toml
[mcp_servers.openbot]
command = "C:\\Program Files\\nodejs\\node.exe"
args = ["C:\\Users\\CE9X\\AppData\\Local\\Programs\\OpenBot\\resources\\cli\\openbot-cli.mjs", "mcp", "serve"]
enabled = true
```

---

## 3. Catálogo de Ferramentas MCP (`openbot-mcp`)

| Categoria | Ferramenta MCP | Descrição |
| :--- | :--- | :--- |
| **Agentes** | `openbot_agent_list` | Lista todos os agentes locais do OpenBot com modelo, provedor, status e rotinas. |
| **Agentes** | `openbot_agent_get` | Retorna detalhes completos, instruções, rotinas e `dynamicConfig` de um agente. |
| **Agentes** | `openbot_agent_create` | Cria um agente e registra automaticamente seu modelo ACP, webhook, script ou rota dinâmica sem recompilar. |
| **Agentes** | `openbot_agent_update` | Atualiza nome, modelo, instruções, webhook, script ou palavras-chave de um agente existente. |
| **Agentes** | `openbot_agent_delete` | Remove um agente do OpenBot. |
| **Agentes** | `openbot_agent_run` | Envia uma tarefa/prompt para um agente executar (com opção `wait`). |
| **Agentes** | `openbot_agent_clear_context` | Limpa o contexto de conversa e inicia novo chat no agente. |
| **Modelos ACP** | `openbot_acp_model_list` | Lista modelos ACP customizados registrados em `vibra-config.json`. |
| **Modelos ACP** | `openbot_acp_model_upsert` | Registra ou atualiza um modelo ACP dinâmico (`id`, `name`, `webhookUrl`, `systemPrompt`, `targetSchema`). |
| **Modelos ACP** | `openbot_acp_model_remove` | Remove um modelo ACP dinâmico. |
| **Rotas Dinâmicas** | `openbot_domain_route_list` | Lista rotas dinâmicas de domínio (`domainRoutes`). |
| **Rotas Dinâmicas** | `openbot_domain_route_upsert` | Cria/atualiza rota dinâmica (`webhook`, `script`, `standard_agent`, `local_gemma`) por `keywords` ou `modelMatch`. |
| **Rotas Dinâmicas** | `openbot_domain_route_remove` | Remove uma rota dinâmica pelo `id`. |
| **Configuração** | `openbot_config_get` | Lê `vibra-config.json`, preferências visuais (`appearance`, `dynamicIsland`) e `defaults`. |
| **Configuração** | `openbot_config_set` | Atualiza `vibra-config.json`, `glassmorphism`, `theme` e `defaults` em tempo real. |
| **Defaults & Providers** | `openbot_defaults_get` / `openbot_defaults_set` | Lê ou altera configurações padrão globais de agentes. |
| **Defaults & Providers** | `openbot_provider_list` / `add` / `remove` | Gerencia provedores OpenAI-compatible customizados. |
| **Rotinas & Webhooks** | `openbot_routine_list` / `create` / `run` / `delete` | Gerencia rotinas agendadas dos agentes. |
| **Rotinas & Webhooks** | `openbot_webhook_trigger` | Dispara eventos de webhook locais em agentes. |
| **Servidores MCP** | `openbot_mcp_server_list` / `add` / `remove` | Conecta ou remove servidores MCP externos dentro do próprio OpenBot. |
| **WhatsApp & Memória** | `openbot_whatsapp_action` | Envia/agenda mensagens WhatsApp e controla o Modo Foco (`focus_on`, `focus_off`, `focus_status`). |
| **WhatsApp & Memória** | `openbot_memory_action` | Pesquisa, adiciona, lista ou remove memórias compartilhadas FTS5. |
| **Banco & Sistema** | `openbot_db_query` / `openbot_health` | Executa queries SQL em `openbot.db` / `agent-data.db` e verifica saúde/RAM. |
| **Dataverse Vibra** | `vibra_standard_agent_list` / `provision` / `invoke` | Lista, provisiona (`PvaPublish` + auto-registro no OpenBot) e invoca bots Standard em `org165415fc`. |

---

## 4. Exemplos Práticos (CLI & MCP)

### Criar um Agente com Modelo Novo e Webhook Dedicado (Sem Recompilar)

```powershell
node ./resources/cli/openbot-cli.mjs agent create "Auditor Contratos SSMA" `
  --provider vibra-standard `
  --model new_AuditorContratosSSMA `
  --description "Analisa minutas e anexos de SSMA" `
  --instructions "Verifique cláusulas de NR-10, NR-35 e multas de SLA." `
  --keywords "[AUDITOR_CONTRATO],auditar contrato" `
  --json
```

### Criar uma Rota Dinâmica Baseada em Script Local (Python / Node / PowerShell)

```powershell
node ./resources/cli/openbot-cli.mjs config route-add route-sap-check "Validador SAP" `
  --keywords "[SAP_CHECK],validar pedido sap" `
  --type script `
  --script "D:\OpenBot-Mac\scripts\meu_validador_sap.py" `
  --runtime python `
  --json
```

### Alterar Configurações do App e do Cofre `vibra-config.json` em Tempo Real

```powershell
node ./resources/cli/openbot-cli.mjs config set `
  sharepoint_folder_path="/sites/SSMA/Documentos Compartilhados/ASOs_2027" `
  --glassmorphism on `
  --json
```
