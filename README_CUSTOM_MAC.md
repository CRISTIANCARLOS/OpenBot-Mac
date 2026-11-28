# OpenBot macOS — Custom Zero-Telemetry & 100% Local SQLite Fork (`arm64`)

Este repositório contém o fork customizado do **OpenBot Desktop** para macOS Apple Silicon (`darwin-arm64`), configurado para operar com **Zero Telemetria**, **Persistência 100% SQLite Local**, **Inicialização Direta sem Login/Keychain** e **Super CLI (`openbot-cli`) Always-On com Controle Administrativo Total**, mantendo **100% das funcionalidades originais, binários nativos e integrações**.

---

## 1. Localização dos Arquivos

| Item | Caminho |
| :--- | :--- |
| **Repositório / Código-Fonte** | `/Users/cristiancarlos/openbot` |
| **Aplicativo Instalado (macOS)** | `/Applications/OpenBot.app` |
| **Super CLI (`openbot-cli`) no PATH** | `/opt/homebrew/bin/openbot-cli` & `~/.bun/bin/openbot-cli` |
| **Código-Fonte do Super CLI** | `/Users/cristiancarlos/openbot/resources/cli/openbot-cli.mjs` |
| **Servidor Local de Automação (`Always-On`)** | `/Users/cristiancarlos/Library/Application Support/OpenBot/automation/` |
| **Diretório de Dados Locais (macOS)** | `/Users/cristiancarlos/Library/Application Support/OpenBot/` |
| **Banco Principal SQLite (WAL)** | `/Users/cristiancarlos/Library/Application Support/OpenBot/openbot.db` |
| **Banco de Dados Compartilhado de Agentes** | `/Users/cristiancarlos/OpenBot/Shared/Data/agent-data.db` |
| **Script de Build & Empacotamento** | `/Users/cristiancarlos/openbot/build_openbot_mac.sh` |
| **Cache de Binários Nativos Extraídos** | `/Users/cristiancarlos/openbot/.harvested-app/` *(ignorado pelo Git)* |
| **Suíte de Testes Zero-Telemetria** | `/Users/cristiancarlos/openbot/src/main/zero-telemetry.test.ts` |
| **Suíte de Testes SQLite Local & Auth** | `/Users/cristiancarlos/openbot/src/main/local-sqlite-auth.test.ts` |
| **Suíte de Testes Super CLI & Admin API** | `/Users/cristiancarlos/openbot/src/main/automation-cli-admin.test.ts` |
| **Suíte de Testes WhatsApp Copilot Anti-Loop** | `/Users/cristiancarlos/openbot/src/backend/messaging/whatsapp/whatsapp-copilot-antiloop.test.ts` |

---

## 2. Arquitetura Final dos Agentes Especialistas (Esquadrão Local-First)

O OpenBot macOS vem provisionado com **7 agentes especialistas** sem duplicidades, distribuídos estrategicamente entre **Gemini 4 Argon (`high`)**, **Gemini 3.8 Flash (`low`/`medium`)** e **Ollama Local (`mimo-v2.6:latest`)**:

| Agente | Modelo & Effort | Papel & Arquitetura |
| :--- | :--- | :--- |
| **Copiloto WhatsApp** | `gemini/gemini-3.8-flash` (`low`) | Respostas simples, curtas e instantâneas para WhatsApp com **confirmação humana em 1 clique** (*Enviar agora*, *Editar*, *Ignorar*) e **proteção anti-loop determinística (`fromMe` + `WhatsAppLoopGuard` + bloqueio de `selfChat`/`fromSelf` + supressão de auto-reply/echo)**. |
| **Arquiteto Fullstack** | `gemini/gemini-4-argon` (`high`) | Engenharia fullstack, refatoração arquitetural profunda, TypeScript/SolidJS/Electron e revisão estrutural de código. |
| **FinPoint Quant** | `gemini/gemini-4-argon` (`high`) | Modelagem quantitativa, análise financeira, backtesting, risco e estruturação de carteiras. |
| **Auditor REA & Bugs** | `gemini/gemini-4-argon` (`high`) | Diagnóstico profundo de bugs, auditoria de suítes de testes/CI e verificação de evidências determinísticas. |
| **Piloto Web & Mac** | `gemini/gemini-3.8-flash` (`medium`) | Automação rápida de navegador, controle nativo do macOS (Computer Use) e execução de fluxos operacionais. |
| **DocSync & Pesquisa** | `gemini/gemini-3.8-flash` (`medium`) | Sincronização de documentação técnica (Obsidian/Notion), curadoria de contexto e pesquisa primária rápida. |
| **Hacker ARTEX** | `ollama/mimo-v2.6:latest` | Segurança ofensiva autorizada, reconhecimento e análise com **arquitetura Dual-Graph ARTEX** persistida em **8 tabelas SQLite dedicadas** (`artex_assets`, `artex_exploration_anchors`, `artex_exploration_edges`, `artex_exploration_nodes`, `artex_findings`, `artex_scope_rules`, `artex_traffic_evidence`, `artex_worker_traces`) em `agent-data.db`. |

---

## 3. Arquitetura 100% SQLite Local & Inicialização Sem Senha/Login

Toda a persistência de dados, histórico de agentes, tabelas compartilhadas, credenciais e estado de autenticação/onboarding opera localmente no macOS sem depender da nuvem `api.openbot.run` e sem popups de senha do Keychain:

1. **Banco Principal `openbot.db` (`src/backend/openbot-database.ts` & `src/backend/database/database-core.ts`)**
   - Utiliza o motor nativo `DatabaseSync` (`node:sqlite`) configurado em modo **WAL (`PRAGMA journal_mode = WAL`)**, `foreign_keys = ON`, `synchronous = NORMAL`, `busy_timeout = 5000` e funções determinísticas customizadas.
   - Armazena 100% localmente em `/Users/cristiancarlos/Library/Application Support/OpenBot/openbot.db`:
     - Agentes e perfis (`projection_agents`);
     - Threads, mensagens, histórico de turnos, anexos e busca full-text (`projection_threads`, `projection_thread_messages`, `projection_turns`, `agent_memory_search`);
     - Canais, mensagens diretas, memórias de agentes, rotinas agendadas, workflows e CRM (`workflows`, `projection_agent_routines`, `crm_*`);
     - Event sourcing local (`orchestration_events` e `orchestration_command_receipts`).

2. **Banco de Tabelas Compartilhadas de Agentes `agent-data.db` (`src/backend/agent-data/agent-tables.ts` & `agent-database-host.ts`)**
   - Provisionado sob demanda em `~/OpenBot/Shared/Data/agent-data.db` via `DatabaseSync` (`node:sqlite`) isolado por processo (`AgentDatabaseSupervisor`) com `setAuthorizer` do SQLite.
   - Garante controle de propriedade por agente (`openbot_metadata`), suporte a FTS5/R-Tree e bloqueio de extensões externas.

3. **Autenticação Local Persistente & Zero Popups do macOS Keychain (`src/main/secret-storage-cipher.ts`, `src/main/central-auth-manager.ts`, `src/main/start.ts`)**
   - **Sem Popups do Keychain**: O Chromium é inicializado com `--use-mock-keychain` e `--password-store=basic` (`src/main/start.ts`), e o cofre de segredos (`src/main/secret-storage-cipher.ts`) utiliza criptografia autenticada **AES-256-GCM (`obk1`)** com chave local persistida em `/Users/cristiancarlos/Library/Application Support/OpenBot/secret-storage.key` (permissão `0600`), eliminando qualquer chamada ao `safeStorage` do Keychain do macOS.
   - **Sessão & Conta Local sem Nuvem (`api.openbot.run`)**: A conta/perfil local é autenticada e mantida localmente sem exigir envio de código de login por e-mail para `api.openbot.run`.
   - **Abertura Direta no Workspace (`src/renderer/src/AppView.tsx`, `account-context.tsx`, `onboarding-context.tsx` & `openbot-setup-v2.json`)**: O estado de setup inicial (`openbot-setup-v2.json`) e o gate de acesso do renderer garantem que o servidor local (`LOCAL_SERVER_ID`) abra diretamente no Workspace principal todas as vezes, sem bloquear em telas de login ou wizards de onboarding.

---

## 4. Super CLI (`openbot-cli`) — Controle Administrativo Total via Terminal

O `openbot-cli` está instalado globalmente no `PATH` (`/opt/homebrew/bin/openbot-cli` e `~/.bun/bin/openbot-cli`) e permite **criar, alterar, executar e configurar tudo no OpenBot via linha de comando**, sem precisar clicar em nada na interface gráfica:

- **Servidor `AutomationServer` Always-On**: Sobe automaticamente no boot do `OpenBot.app` (mesmo quando existem `0` agentes criados e sem exigir ativação manual de *"Local scripts"* na UI).
- **Auto-Start Inteligente no macOS**: Se o `/Applications/OpenBot.app` estiver fechado quando você rodar `openbot-cli`, o CLI inicia automaticamente o `OpenBot.app` em background (`open -g -a /Applications/OpenBot.app`) e aguarda a API local ficar pronta.
- **Acesso SQLite Direto (Online & Offline)**: Os subcomandos `openbot-cli db ...` funcionam tanto via API HTTP quanto abrindo diretamente o SQLite local (`node:sqlite` `DatabaseSync` em modo WAL) mesmo com o aplicativo fechado.

### Referência Completa de Comandos (`openbot-cli`)

#### A. Execução e Status de Agentes (Comandos Originais + Gestão Completa)
```bash
# Listar todos os agentes
openbot-cli list [--json]
openbot-cli agent list [--json]

# Criar um novo agente do zero via CLI
openbot-cli agent create "Arquiteto IA" \
  --provider claude \
  --model claude/claude-sonnet-4-5 \
  --effort high \
  --title "Arquiteto Principal" \
  --description "Especialista em arquitetura local-first" \
  --instructions "Responda sempre em português com código limpo." \
  --access full \
  --computer-use on \
  [--task "Analise o repositório atual"] [--json]

# Consultar detalhes completos de um agente (incluindo instruções e rotinas)
openbot-cli agent get "Arquiteto IA" [--json]

# Atualizar qualquer configuração de um agente existente
openbot-cli agent update "Arquiteto IA" \
  [--name "Novo Nome"] [--title "Novo Título"] [--description "Nova descrição"] \
  [--provider claude] [--model claude/claude-opus-4-6] [--effort max] \
  [--account default] [--access full|workspace|ask] [--computer-use on|off] \
  [--instructions "Novas instruções"] [--json]

# Alterar rapidamente modelo, conta ou iniciar novo chat
openbot-cli agent set-model "Arquiteto IA" claude/claude-opus-4-6 [--effort high] [--provider claude] [--json]
openbot-cli agent set-account "Arquiteto IA" default [--json]
openbot-cli agent new-chat "Arquiteto IA" [--json]

# Enviar tarefa para um agente (com --wait opcional para aguardar a resposta final)
openbot-cli run "Arquiteto IA" "Liste os arquivos do projeto" --wait [--timeout 30m] [--json]

# Consultar status de uma entrega específica
openbot-cli status "Arquiteto IA" <deliveryId> [--json]

# Remover um agente
openbot-cli agent delete "Arquiteto IA" [--json]
```

#### B. Modelos, Defaults Globais e Provedores Customizados (Ollama, OpenRouter, etc.)
```bash
# Listar modelos disponíveis e status dos provedores
openbot-cli models [--provider claude] [--json]

# Configurar padrões globais de agentes e automação
openbot-cli defaults set [--provider claude] [--model claude/claude-sonnet-4-5] \
  [--effort high] [--access full] [--allow-automation on] [--runs-per-hour 120] [--json]

# Gerenciar provedores OpenAI-compatible customizados (ex.: Ollama local, vLLM, OpenRouter)
openbot-cli provider list [--json]
openbot-cli provider add "Ollama Local" "http://127.0.0.1:11434/v1" \
  --models "llama3.3,qwen2.5-coder" [--id ollama-local] [--api-key opcional] [--json]
openbot-cli provider remove ollama-local [--json]
```

#### C. Rotinas Agendadas (`Routines`)
```bash
# Listar rotinas de um agente
openbot-cli routine list "Arquiteto IA" [--json]

# Criar rotina agendada (suporta intervalos como 15m, 2h, 1d, daily, hourly ou expressão cron)
openbot-cli routine create "Arquiteto IA" "Auditoria Diária" \
  --prompt "Verifique o status dos testes e gere um resumo." \
  --every "1h" --active true [--json]

# Disparar rotina imediatamente via CLI
openbot-cli routine run "Arquiteto IA" "Auditoria Diária" [--payload "Contexto extra"] [--wait] [--json]

# Excluir rotina
openbot-cli routine delete "Arquiteto IA" "Auditoria Diária" [--json]
```

#### D. Canais Multi-Agente (`Channels`)
```bash
# Listar canais multi-agente
openbot-cli channel list [--json]

# Criar canal com múltiplos agentes e líder definido
openbot-cli channel create "Esquadrão Core" \
  --members "Arquiteto IA" --lead "Arquiteto IA" \
  --instructions "Coordene revisões de código e deploy." [--json]

# Enviar mensagem/tarefa no canal
openbot-cli channel send "Esquadrão Core" "Iniciem a revisão do módulo principal." [--json]
```

#### E. Servidores MCP & Skills Locais
```bash
# Listar, adicionar e remover servidores MCP (stdio ou http)
openbot-cli mcp list [--json]
openbot-cli mcp add "filesystem" \
  --command "npx" --args "-y,@modelcontextprotocol/server-filesystem,/Users/cristiancarlos" \
  [--env "NODE_ENV=production"] [--json]
openbot-cli mcp remove "filesystem" [--json]

# Listar skills instaladas
openbot-cli skill list [--json]
```

#### F. Banco de Dados SQLite Local (`agent-data.db` e `--main` para `openbot.db`)
```bash
# Listar tabelas do banco compartilhado de agentes (ou do openbot.db principal com --main)
openbot-cli db tables [--main] [--json]

# Executar queries SELECT / PRAGMA
openbot-cli db query "SELECT id, name, provider, model FROM projection_agents" --main [--json]

# Executar DDL / DML (CREATE TABLE, INSERT, UPDATE, DELETE)
openbot-cli db exec "CREATE TABLE IF NOT EXISTS notas (id INTEGER PRIMARY KEY, texto TEXT)" [--main] [--json]
openbot-cli db exec "INSERT INTO notas (texto) VALUES ('Criado via openbot-cli')" [--main] [--json]
```

---

## 5. Camadas de Telemetria Desativadas / Removidas

Todas as vias de coleta de métricas, envio de eventos de uso, rastreamento de atividade de conta e relatórios de falha foram neutralizadas em nível de código e política de segurança:

1. **`HostAnalytics` (`src/main/analytics.ts`)**
   - O cliente OpenPanel do processo principal (`#client`) é permanentemente inicializado como `null` e `#trackingEnabled = false`.
   - Métodos como `handleAgentEvent`, `handleStartup`, `handleMainLoopProfile`, `handleRemoteConnect`, `handleFailure`, `handleToolUsage`, `handleWorkflowRun`, `handleCreditMedia`, `handleWebhookDelivery`, `handleSiteVisit`, `flushPending` e `setTrackingEnabled` nunca instanciam ou disparam chamadas para `https://analytics.openbot.run/api`.

2. **`DesktopAnalytics` (`src/renderer/src/analytics.ts` & `src/renderer/src/error-reports.ts`)**
   - `shouldEnableDesktopAnalytics()` retorna sempre `false`.
   - `DesktopAnalytics` nasce com `#disabled = true` e `#trackingEnabled = false`, descartando qualquer evento de UI/renderer (`desktop_app_opened`, `message_send`, `agent_action`, `workflow_action`, etc.) sem jamais instanciar `OpenPanelBase`.
   - A fila de relatórios de erro do renderer (`error-reports.ts`) permanece permanentemente desativada.

3. **`HostAccountActivity` (`src/main/account-activity-reporter.ts`)**
   - `HostAccountActivity` mantém `#analyticsOn = false` de forma imutável (inclusive ignorando chamadas a `setAnalyticsOn(true)`).
   - Nenhuma requisição HTTP é enviada para o endpoint `/v1/me/activity` (`ACCOUNT_ACTIVITY_PATH`) ao iniciar turnos (`turnStarted`) ou utilizar membros (`memberUsed`).

4. **`@openbot/telemetry` Transport & Region (`packages/telemetry/src/transport.ts` & `analytics-region.ts`)**
   - `openPanelTransport` / `createHttpTelemetryTransport` foram convertidos em *no-op* puro: nunca invocam `fetch`/`send` e retornam sucesso imediato (`{ status: "delivered" }` / `Effect.succeed(true)`).
   - `analyticsOnByDefault` retorna sempre `false` independentemente de país ou fuso horário.

5. **Content Security Policy — CSP (`src/main/content-security-policy.ts`)**
   - O domínio `https://analytics.openbot.run` foi removido da diretiva `connect-src` do Electron, bloqueando na camada do Chromium qualquer tentativa de conexão de rede para servidores de analytics.

---

## 6. Como Recompilar e Atualizar o `/Applications/OpenBot.app`

Sempre que desejar recompilar o código-fonte do repositório e atualizar o aplicativo instalado em `/Applications/OpenBot.app` (incluindo o `openbot-cli` e os symlinks no `PATH`), basta executar:

```bash
cd /Users/cristiancarlos/openbot
./build_openbot_mac.sh
```

### Executando as Suítes de Testes Automatizados

```bash
cd /Users/cristiancarlos/openbot
bun run test
```
