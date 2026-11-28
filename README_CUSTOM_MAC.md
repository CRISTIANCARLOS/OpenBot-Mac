# OpenBot macOS (`v1.2.0`) — Custom Zero-Telemetry, 100% Local SQLite, Hybrid Gemma 4 Router, WhatsApp Super-Copilot 2.0 & LinkedIn Connector (`arm64`)

Este repositório contém o fork customizado do **OpenBot Desktop (`v1.2.0`)** para macOS Apple Silicon (`darwin-arm64`), configurado para operar com **Zero Telemetria**, **Persistência 100% SQLite Local**, **Roteador Híbrido Gemma 4 Local (`TurboFieldfare` `127.0.0.1:8080` + LGPD Redaction)**, **WhatsApp Super-Copilot 2.0 (Envio 0ms, 3 Quick-Replies, Memória por Contato, Áudio/Foto/PDF/Sticker)**, **Dynamic Island 2.0 (Atalhos `1/2/3` & `Esc`, Lazy Helper Surface & Haptics Nativos via `koffi`)**, **Arquitetura Lazy On-Demand Skill Loading (-65.000 tokens/turno + Cache BM25 em RAM `< 1ms`)**, **Conector LinkedIn Híbrido Playwright + API-Anything Voyager (Sessão AES-256-GCM)** e **Super CLI (`openbot-cli`) Always-On com Controle Administrativo Total**.

---

## 1. Localização dos Arquivos

| Item | Caminho |
| :--- | :--- |
| **Repositório / Código-Fonte** | `~/openbot` |
| **Aplicativo Instalado (macOS)** | `/Applications/OpenBot.app` |
| **Super CLI (`openbot-cli`) no PATH** | `/opt/homebrew/bin/openbot-cli` & `~/.bun/bin/openbot-cli` |
| **LinkedIn Hybrid CLI & MCP (`linkedin-cli`) no PATH** | `/opt/homebrew/bin/linkedin-cli` & `~/.bun/bin/linkedin-cli` |
| **Código-Fonte do Super CLI** | `resources/cli/openbot-cli.mjs` |
| **Código-Fonte do LinkedIn CLI / MCP** | `resources/cli/linkedin-cli.mjs` |
| **Catálogo de Skills Sob Demanda (450+ skills)** | `~/.agents/skills-library/index.json` |
| **Skills Leves de Índice Ativas (<= 3 skills)** | `~/.agents/skills/` (`on-demand-skills`, `linkedin-connector`) |
| **Servidor Local de Automação (`Always-On`)** | `~/Library/Application Support/OpenBot/automation/` |
| **Diretório de Dados Locais (macOS)** | `~/Library/Application Support/OpenBot/` |
| **Banco Principal SQLite (WAL)** | `~/Library/Application Support/OpenBot/openbot.db` *(apenas local, nunca enviado ao Git)* |
| **Identidades & Instruções Locais de Agentes** | `~/OpenBot/Agents/<agent-id>/AGENTS.md` *(apenas local, nunca enviado ao Git)* |
| **Banco de Dados Compartilhado de Agentes** | `~/OpenBot/Shared/Data/agent-data.db` *(apenas local, nunca enviado ao Git)* |
| **Script de Build & Empacotamento** | `./build_openbot_mac.sh` |
| **Cache de Binários Nativos Extraídos** | `.harvested-app/` *(ignorado pelo Git)* |
| **Suíte de Testes Zero-Telemetria** | `src/main/zero-telemetry.test.ts` |
| **Suíte de Testes SQLite Local & Auth** | `src/main/local-sqlite-auth.test.ts` |
| **Suíte de Testes Super CLI & Admin API** | `src/main/automation-cli-admin.test.ts` |
| **Suíte de Testes WhatsApp Copilot Anti-Loop** | `src/backend/messaging/whatsapp/whatsapp-copilot-antiloop.test.ts` |
| **Suíte de Testes Lazy Skills & LinkedIn Connector** | `src/main/lazy-skills-and-linkedin.test.ts` |

---

## 2. Isolamento de Privacidade: Agentes e Identidade de Chat 100% Locais

Nenhuma configuração pessoal de chat, histórico de mensagens, números de telefone ou perfis de agentes do usuário é versionada no Git:
- **Perfis e Conversas de Agentes**: Ficam exclusivamente no banco SQLite local `~/Library/Application Support/OpenBot/openbot.db`.
- **Identidade Linguística e Instruções Customizadas (`AGENTS.md`)**: Carregadas dinamicamente em tempo de execução a partir de `~/OpenBot/Agents/<agent-id>/AGENTS.md` pelo `developerInstructions` (`src/backend/agent/developer-instructions.ts`), mantendo o repositório público 100% limpo e genérico.
- **Fast-Path de Baixa Latência para Copiloto WhatsApp**: Quando um agente atua como orquestrador do WhatsApp (`allowAutomation: false`), o OpenBot aplica automaticamente um prompt enxuto com schema `openbot.ask_ui` pré-validado e lê o `AGENTS.md` local do workspace do agente em `<local_agent_identity>`, garantindo respostas em ~1.9s com proteção anti-loop determinística (`fromMe` + `WhatsAppLoopGuard`).

---

## 3. Arquitetura Lazy On-Demand Skill Loading (-65.000 Tokens por Turno)

Para eliminar o prefill massivo de ~65.000 tokens causado pela injeção automática de centenas de skills no prompt inicial de cada turno:

1. **Biblioteca Indexada Fora do Prefill Automático (`~/.agents/skills-library/`)**
   - As **450+ skills especializadas** ficam em `~/.agents/skills-library/` e são indexadas em `~/.agents/skills-library/index.json`.
   - O diretório ativo `~/.agents/skills/` mantém no máximo **2 skills leves de roteamento** (`on-demand-skills` e `linkedin-connector`), reduzindo drasticamente a latência e o consumo de contexto em todos os modelos.

2. **Bloqueio de Carregamento Automático de Skills Externas (`src/backend/provider-drivers.ts` & `src/backend/opencode-agent-defaults.ts`)**
   - `provider-drivers.ts` define `OPENCODE_DISABLE_EXTERNAL_SKILLS=1`, `OPENCODE_DISABLE_CLAUDE_CODE_SKILLS=1`, `OPENCODE_DISABLE_CLAUDE_CODE=1` e `OPENCODE_DISABLE_CLAUDE_CODE_PROMPT=1`.
   - `opencode-agent-defaults.ts` define `skill: "deny"` em `OPENCODE_AGENT_DEFAULTS` e `OPENCODE_SKILL_DEFAULTS`.

3. **Protocolo Obrigatório de Carregamento Sob Demanda (`src/backend/agent/developer-instructions.ts` & `openbot-cli skill`)**
   - Todos os agentes recebem em `developer-instructions.ts` o **MANDATORY ON-DEMAND SKILL PROTOCOL**, instruindo-os a buscar e ler apenas a skill necessária para a tarefa em execução:
     ```bash
     # Buscar skills por palavra-chave no índice (~/.agents/skills-library/index.json)
     openbot-cli skill search <termo> [--json]

     # Ler o conteúdo completo (SKILL.md) de uma skill específica sob demanda
     openbot-cli skill read <skill-id> [--json]
     ```

---

## 4. Conector Híbrido LinkedIn (`Playwright` + `API-Anything Voyager` + Servidor `MCP`)

O OpenBot inclui o conector nativo `resources/cli/linkedin-cli.mjs` (instalado globalmente em `/opt/homebrew/bin/linkedin-cli` e registrado como servidor MCP `linkedin`):

- **Modo Híbrido Duplo**:
  1. **API-Anything (`Voyager REST API`)**: Reutiliza os cookies autenticados `li_at` e `JSESSIONID` (`csrf-token`) armazenados com permissão `0600` em `~/Library/Application Support/OpenBot/linkedin-session.json` e no **macOS Keychain** (`app.openbot.linkedin`) para chamadas ultrarrápidas a `/voyager/api/me`, `/voyager/api/identity/dash/profiles`, `/voyager/api/feed/updatesV2`, `/voyager/api/graphql` e `/voyager/api/messaging/conversations`.
  2. **Playwright Persistente**: Mantém perfil Chromium dedicado em `~/Library/Application Support/OpenBot/linkedin-playwright-profile` para login interativo (`linkedin-cli login`), sincronização automática de cookies e fallback completo de scraping/navegação.
- **Trava de Segurança para Escrita (`--confirm` / `confirm: true`)**: Publicações no feed (`post` / `linkedin_create_post`) e mensagens diretas (`dm` / `linkedin_send_message`) exigem aprovação prévia explícita do usuário via `openbot.ask_ui`.

### Comandos do `linkedin-cli` e Ferramentas MCP (`linkedin`)

```bash
# Verificar status da sessão LinkedIn (cookies + perfil Playwright + Voyager API)
linkedin-cli status [--json]

# Iniciar login interativo via Playwright (salva li_at + JSESSIONID automaticamente)
linkedin-cli login [--timeout 300] [--json]

# Configurar cookies manualmente
linkedin-cli set-cookies --li-at "<LI_AT>" [--jsessionid "<JSESSIONID>"] [--json]

# Consultar próprio perfil, perfil de terceiros, feed, busca e inbox
linkedin-cli me [--json]
linkedin-cli profile <vanityNameOrUrl> [--json]
linkedin-cli feed [--limit 10] [--json]
linkedin-cli search "<query>" [--type people|jobs|posts] [--limit 10] [--json]
linkedin-cli messages [--limit 10] [--json]

# Publicar post ou enviar DM (exige --confirm após aprovação do usuário)
linkedin-cli post --text "<conteudo>" [--visibility PUBLIC|CONNECTIONS] --confirm [--json]
linkedin-cli dm --to "<profileUrnOrUrl>" --text "<mensagem>" --confirm [--json]

# Scraping autenticado via Playwright
linkedin-cli playwright --url "<url>" [--screenshot <path>] [--extract-text] [--json]

# Iniciar servidor MCP stdio (8+ ferramentas: linkedin_status, linkedin_get_profile,
# linkedin_read_feed, linkedin_search, linkedin_read_messages, linkedin_create_post,
# linkedin_send_message, linkedin_browser_scrape)
linkedin-cli mcp
```

---

## 5. Arquitetura 100% SQLite Local & Inicialização Sem Senha/Login

Toda a persistência de dados, histórico de agentes, tabelas compartilhadas, credenciais e estado de autenticação/onboarding opera localmente no macOS sem depender da nuvem `api.openbot.run` e sem popups de senha do Keychain:

1. **Banco Principal `openbot.db` (`src/backend/openbot-database.ts` & `src/backend/database/database-core.ts`)**
   - Utiliza o motor nativo `DatabaseSync` (`node:sqlite`) configurado em modo **WAL (`PRAGMA journal_mode = WAL`)**, `foreign_keys = ON`, `synchronous = NORMAL`, `busy_timeout = 5000` e funções determinísticas customizadas.
   - Armazena 100% localmente em `~/Library/Application Support/OpenBot/openbot.db`:
     - Agentes e perfis (`projection_agents`);
     - Threads, mensagens, histórico de turnos, anexos e busca full-text (`projection_threads`, `projection_thread_messages`, `projection_turns`, `agent_memory_search`);
     - Canais, mensagens diretas, memórias de agentes, rotinas agendadas, workflows e CRM (`workflows`, `projection_agent_routines`, `crm_*`);
     - Event sourcing local (`orchestration_events` e `orchestration_command_receipts`).

2. **Banco de Tabelas Compartilhadas de Agentes `agent-data.db` (`src/backend/agent-data/agent-tables.ts` & `agent-database-host.ts`)**
   - Provisionado sob demanda em `~/OpenBot/Shared/Data/agent-data.db` via `DatabaseSync` (`node:sqlite`) isolado por processo (`AgentDatabaseSupervisor`) com `setAuthorizer` do SQLite.
   - Garante controle de propriedade por agente (`openbot_metadata`), suporte a FTS5/R-Tree e bloqueio de extensões externas.

3. **Autenticação Local Persistente & Zero Popups do macOS Keychain (`src/main/secret-storage-cipher.ts`, `src/main/central-auth-manager.ts`, `src/main/start.ts`)**
   - **Sem Popups do Keychain**: O Chromium é inicializado com `--use-mock-keychain` e `--password-store=basic` (`src/main/start.ts`), e o cofre de segredos (`src/main/secret-storage-cipher.ts`) utiliza criptografia autenticada **AES-256-GCM (`obk1`)** com chave local persistida em `~/Library/Application Support/OpenBot/secret-storage.key` (permissão `0600`), eliminando qualquer chamada ao `safeStorage` do Keychain do macOS.
   - **Sessão & Conta Local sem Nuvem (`api.openbot.run`)**: A conta/perfil local é autenticada e mantida localmente sem exigir envio de código de login por e-mail para `api.openbot.run`.
   - **Abertura Direta no Workspace (`src/renderer/src/AppView.tsx`, `account-context.tsx`, `onboarding-context.tsx` & `openbot-setup-v2.json`)**: O estado de setup inicial (`openbot-setup-v2.json`) e o gate de acesso do renderer garantem que o servidor local (`LOCAL_SERVER_ID`) abra diretamente no Workspace principal todas as vezes, sem bloquear em telas de login ou wizards de onboarding.

---

## 6. Super CLI (`openbot-cli`) — Controle Administrativo Total via Terminal

O `openbot-cli` está instalado globalmente no `PATH` (`/opt/homebrew/bin/openbot-cli` e `~/.bun/bin/openbot-cli`) e permite **criar, alterar, executar e configurar tudo no OpenBot via linha de comando**, sem precisar clicar em nada na interface gráfica:

- **Servidor `AutomationServer` Always-On**: Sobe automaticamente no boot do `OpenBot.app` (mesmo quando existem `0` agentes criados e sem exigir ativação manual de *"Local scripts"* na UI).
- **Auto-Start Inteligente no macOS**: Se o `/Applications/OpenBot.app` estiver fechado quando você rodar `openbot-cli`, o CLI inicia automaticamente o `OpenBot.app` em background (`open -g -a /Applications/OpenBot.app`) e aguarda a API local ficar pronta.
- **Acesso SQLite Direto (Online & Offline)**: Os subcomandos `openbot-cli db ...` funcionam tanto via API HTTP quanto abrindo diretamente o SQLite local (`node:sqlite` `DatabaseSync` em modo WAL) mesmo com o aplicativo fechado.

### Referência Completa de Comandos (`openbot-cli`)

#### A. Execução e Status de Agentes
```bash
# Listar todos os agentes
openbot-cli list [--json]
openbot-cli agent list [--json]

# Consultar detalhes completos de um agente (incluindo instruções e rotinas)
openbot-cli agent get "<agent-name-or-id>" [--json]

# Alterar rapidamente modelo, conta ou iniciar novo chat
openbot-cli agent set-model "<agent-name-or-id>" gemini-3.8-flash --effort high --provider antigravity [--json]
openbot-cli agent new-chat "<agent-name-or-id>" [--json]

# Enviar tarefa para um agente (com --wait opcional para aguardar a resposta final)
openbot-cli run "<agent-name-or-id>" "Sua instrução aqui" --wait [--timeout 30m] [--json]
```

#### B. Servidores MCP & Skills Sob Demanda (`Lazy Skill Loading`)
```bash
# Listar, adicionar e remover servidores MCP (stdio ou http)
openbot-cli mcp list [--json]
openbot-cli mcp add linkedin --command /opt/homebrew/bin/linkedin-cli --args mcp [--json]
openbot-cli mcp remove linkedin [--json]

# Listar, buscar e ler skills sob demanda no catálogo ~/.agents/skills-library/index.json
openbot-cli skill list [--query <termo>] [--json]
openbot-cli skill search <termo> [--json]
openbot-cli skill read <skill-id> [--json]
```

#### C. Banco de Dados SQLite Local (`agent-data.db` e `--main` para `openbot.db`)
```bash
# Listar tabelas do banco compartilhado de agentes (ou do openbot.db principal com --main)
openbot-cli db tables [--main] [--json]

# Executar queries SELECT / PRAGMA
openbot-cli db query "SELECT agent_id, model FROM projection_agents" --main [--json]

# Executar DDL / DML (CREATE TABLE, INSERT, UPDATE, DELETE)
openbot-cli db exec "CREATE TABLE IF NOT EXISTS notas (id INTEGER PRIMARY KEY, texto TEXT)" [--main] [--json]
```

---

## 7. Camadas de Telemetria Desativadas / Removidas

Todas as vias de coleta de métricas, envio de eventos de uso, rastreamento de atividade de conta e relatórios de falha permanecem 100% neutralizadas em nível de código e política de segurança (`src/main/analytics.ts`, `src/renderer/src/analytics.ts`, `src/renderer/src/error-reports.ts`, `src/main/account-activity-reporter.ts`, `packages/telemetry/src/transport.ts` e `src/main/content-security-policy.ts`).

---

## 8. Novidades da Versão `v1.2.0` (Pacotes 1, 2 e 3)

### Pacote 1 — Performance Extrema, Boot Instantâneo, `koffi` Haptics & Build Incremental (`~4s`)
- **Lazy Boot (`src/main/start.ts` & `electron.vite.config.ts`)**: Carregamento sob demanda de `@openbot/i18n` (`lazyLanguageCatalogs()` também no processo `main`), eliminando o parse síncrono de `14,89 MB` na inicialização.
- **Helper & Dynamic Island Code-Splitting (`src/renderer/src/helper.tsx`)**: Carregamento via `lazy()` por superfície (`dynamic-island`, `agent-dock`, `browser-dock`, etc.), reduzindo ~55% do consumo de RAM da janela overlay.
- **Haptics Nativos em Objective-C via `koffi` (`src/main/mac-haptic-feedback.ts`)**: Invoca `NSHapticFeedbackManager` diretamente via `libobjc.A.dylib` em memória sem manter subprocesso `/usr/bin/osascript` em loop.
- **Isolamento de MCPs Ociosos no `antigravity acp` (`src/backend/acp-flavor-antigravity.ts`)**: Evita a criação desnecessária de dezenas de proxies MCP em segundo plano quando ocioso.
- **Build Incremental de `app.asar` + Entitlements Ad-Hoc JIT (`build_openbot_mac.sh` & `build/entitlements.adhoc.mac.plist`)**: Cache persistente em `.openbot-build/asar-base-cache` e assinatura com `allow-jit` + permissões TCC.

### Pacote 2 — WhatsApp Super-Copilot 2.0, Dynamic Island (`1/2/3` & `Esc`), Anti-Colisão & Streaming 120Hz
- **Envio Instantâneo `0ms` + 3 Opções Rápidas (`quick_replies`)**: Ao clicar em uma opção ou digitar resposta no card `openbot.ask_ui`, o `MessagingService` envia a mensagem diretamente ao WhatsApp em `0ms` (sem precisar de 2º turno da LLM), vinculado de forma imutável ao `blockId` do contato.
- **Memória Automática de Respostas por Contato (`.whatsapp-contact-memory.json`)**: Aprende automaticamente como você responde para cada pessoa (tanto pelo clique no card quanto pelas mensagens enviadas direto do celular) e injeta o estilo/apelidos específicos daquela pessoa em `.whatsapp-context.txt`.
- **Transcrição de Áudio (PTT), Descrição de Fotos, Resumo de PDFs e Suporte a Stickers (`messaging-service.ts` & `whatsapp-events.ts`)**: Processa notas de voz, imagens, documentos PDF (até 10 MB) e figurinhas (`sticker.webp`) via Gemini 2.5 Flash antes de montar o card.
- **Atalhos `1`, `2`, `3` e `Escape` na Dynamic Island (`OpenBotDynamicIsland.tsx` & `DynamicIslandSurface.tsx`)**: Permite disparar a resposta sugerida `1`, `2` ou `3` direto pelo teclado e auto-colapsa a Dynamic Island e o Agent Dock assim que o prompt é respondido.
- **Streaming $O(1)$ a 120Hz & Cache `WeakMap` no Preload (`conversation-context.tsx`, `ConversationTimeline.tsx`, `src/preload/index.ts`)**: Elimina re-execução de regex pesada a cada frame e evita decodificação triplicada de snapshots IPC no preload.

### Pacote 3 — Roteador Híbrido `Gemma 4 Local`, CRM Nativo, Busca BM25 (`454 Skills`), Seatbelt & Super-CLI
- **Hybrid Local Gemma 4 Router (`src/backend/agent/hybrid-gemma-router.ts`)**: Conecta o OpenBot ao `TurboFieldfareServer` (`http://127.0.0.1:8080/v1`, modelo `turbofieldfare/gemma-4-26b-a4b-it`) com anonimização automática LGPD (`CPF`, `CNPJ`, `Telefone`, `E-mail`, `Bearer/API keys`), roteando tarefas rápidas (`title`, `compaction`, `triage`) e fallback offline/rate-limit (`429`) para a GPU Metal local.
- **Cache em Memória (`mtimeMs`) + Ranking BM25 para 454 Skills (`src/main/automation-server.ts` & `local-skill-library.ts`)**: Busca instantânea `< 1ms`, validação de contenção `realpath` e descompactação única (`single-unzip`).
- **Expurgo Automático do Event Store (`src/backend/database/agent-usage.ts`)**: Poda periódica de `orchestration_events` (`aggregate_type = 'agent-usage'`) e `orchestration_command_receipts`.
- **Proteção Seatbelt do Cofre & Sessão LinkedIn AES-256-GCM (`src/backend/process-confinement.ts` & `resources/cli/linkedin-cli.mjs`)**: Bloqueia leitura de `secret-storage.key` e `automation/token` por subprocessos restritos ao workspace e cifra `linkedin-session.json` em repouso com AES-256-GCM.
- **Novos Comandos no `openbot-cli` (`resources/cli/openbot-cli.mjs`)**:
  ```bash
  openbot-cli pending [agent] [--json]
  openbot-cli answer <agent> <requestId> <actionId> [--text "..."] [--json]
  openbot-cli approve <agent> <requestId> [accept|decline] [--json]
  openbot-cli gemma "<prompt>" [--system "..."] [--json]
  openbot-cli crm add "<nome>" [--phone "..."] [--email "..."] [--notes "..."] [--json]
  ```

---

## 9. Como Recompilar e Executar as Suítes de Testes

```bash
cd ~/openbot

# Executar as 6 suítes principais de verificação
~/.bun/bin/bunx vitest run \
  src/backend/agent/hybrid-gemma-router.test.ts \
  src/main/lazy-skills-and-linkedin.test.ts \
  src/backend/messaging/whatsapp/whatsapp-copilot-antiloop.test.ts \
  src/main/zero-telemetry.test.ts \
  src/main/local-sqlite-auth.test.ts \
  src/main/automation-cli-admin.test.ts

# Recompilar, assinar e instalar /Applications/OpenBot.app + symlinks CLI
./build_openbot_mac.sh
```
