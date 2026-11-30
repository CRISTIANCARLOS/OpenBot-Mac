# OpenBot macOS (`v1.7.0`) — Custom Zero-Telemetry, 100% Local SQLite, Native macOS Media Engine (`openbot-mac-media` Vision OCR 196ms + Speech `pt-BR` + PDFKit), WhatsApp Self-Chat Remote Control (`#17`), Hybrid Gemma 4 Router, Per-Agent MCP Firewall & `⌘K`/`⌘⇧L` Control Center (`arm64`)

Este repositório contém o fork customizado do **OpenBot Desktop (`v1.7.0`)** para macOS Apple Silicon (`darwin-arm64`), configurado para operar com **Zero Telemetria**, **Persistência 100% SQLite Local**, **Motor Nativo de Mídia Local (`openbot-mac-media` — Apple `Vision.framework` OCR em `~190ms`, `Speech.framework` `pt-BR` + `ffmpeg` e `PDFKit.framework` em `<50ms` sem `HTTP 429`)**, **Controle Remoto do Mac via Self-Chat no WhatsApp v2 (`#17` — `/status`, `/supabase`, `/foco`, `/agendar`, `/enviar`, `/ask`, `/agentes`, `/pendente`, `/1 /2 /3 /skip`, `/regra`, `/memoria`, `/ocr`, `/resumir`, `/backup`, `/ajuda` + Comandos por Voz PTT & Mensagens Citadas)**, **Roteador Híbrido Gemma 4 Local (`TurboFieldfare` `127.0.0.1:8080` + LGPD Mod-11 CPF/CNPJ Redaction)**, **Firewall de MCP por Agente & Fast-Copilot (`isFastWhatsAppCopilotWorkspace` — 0 MCPs externos no WhatsApp Copilot)**, **WhatsApp Super-Copilot 2.4 (Persistência em Disco de Mensagens Agendadas e Modo Foco/Digest, Trava de Timer 32-bit, Regras Customizadas por Contato, Envio 0ms, Reações Rápidas `❤️/👍`)**, **Central Local Visual (`⌘⇧L` / `⌘K`) Conectada ao Vivo (`openbot-app://` Origin Lock)**, **Gatilhos Nativos de WhatsApp Conectados ao Motor de Workflows (`receiveWhatsApp`)**, **Dynamic Island 2.2 (Detecção Multi-Monitor do Notch via `NSScreen.screens` + Menu Bar Permanente)**, **Barramento de Memória Compartilhada FTS5 Sob Demanda (`0 tokens` fixos no prompt)**, **Conector Híbrido LinkedIn (`linkedin-cli` + MCP)**, **Backup Diário Cifrado (`AES-256-GCM` + `VACUUM INTO`)** e **Super CLI (`openbot-cli`) Always-On**.

---

## 1. Localização dos Arquivos

| Item | Caminho |
| :--- | :--- |
| **Repositório / Código-Fonte** | `~/openbot` |
| **Aplicativo Instalado (macOS)** | `/Applications/OpenBot.app` |
| **Super CLI (`openbot-cli`) no PATH** | `/opt/homebrew/bin/openbot-cli` & `~/.bun/bin/openbot-cli` |
| **Motor Nativo macOS de Mídia (`openbot-mac-media`)** | `/opt/homebrew/bin/openbot-mac-media` & `resources/bin/openbot-mac-media.swift` |
| **LinkedIn Hybrid CLI/MCP (`linkedin-cli`)** | `/opt/homebrew/bin/linkedin-cli` & `resources/cli/linkedin-cli.mjs` |
| **Código-Fonte do Super CLI** | `resources/cli/openbot-cli.mjs` |
| **Catálogo de Skills Sob Demanda (450+ skills)** | `~/.agents/skills-library/index.json` |
| **Skill Leve de Índice Ativa** | `~/.agents/skills/` (`on-demand-skills`) |
| **Servidor Local de Automação (`Always-On`)** | `~/Library/Application Support/OpenBot/automation/` |
| **Diretório de Dados Locais (macOS)** | `~/Library/Application Support/OpenBot/` |
| **Banco Principal SQLite (WAL)** | `~/Library/Application Support/OpenBot/openbot.db` *(apenas local, nunca enviado ao Git)* |
| **Identidades & Instruções Locais de Agentes** | `~/OpenBot/Agents/<agent-id>/AGENTS.md` *(apenas local, nunca enviado ao Git)* |
| **Banco de Dados Compartilhado de Agentes** | `~/OpenBot/Shared/Data/agent-data.db` *(apenas local, nunca enviado ao Git)* |
| **Script de Build & Empacotamento** | `./build_openbot_mac.sh` |
| **Cache de Binários Nativos Extraídos** | `.harvested-app/` *(ignorado pelo Git)* |
| **Suíte de Testes Zero-Telemetria** | `src/main/zero-telemetry.test.ts` |
| **Suíte de Testes SQLite Local & Auth** | `src/main/local-sqlite-auth.test.ts` |
| **Suíte de Testes Super CLI, Memória & Webhooks** | `src/main/automation-cli-admin.test.ts` |
| **Suíte de Testes WhatsApp Copilot 2.1 & Modo Foco** | `src/backend/messaging/whatsapp/whatsapp-copilot-antiloop.test.ts` |
| **Suíte de Testes Roteador Gemma 4 & Segurança** | `src/backend/agent/hybrid-gemma-router.test.ts` |
| **Suíte de Testes Lazy Skills** | `src/main/lazy-skills-and-linkedin.test.ts` |

---

## 2. Isolamento de Privacidade: Agentes e Identidade de Chat 100% Locais

Nenhuma configuração pessoal de chat, histórico de mensagens, números de telefone ou perfis de agentes do usuário é versionada no Git:
- **Perfis e Conversas de Agentes**: Ficam exclusivamente no banco SQLite local `~/Library/Application Support/OpenBot/openbot.db`.
- **Identidade Linguística e Instruções Customizadas (`AGENTS.md`)**: Carregadas dinamicamente em tempo de execução a partir de `~/OpenBot/Agents/<agent-id>/AGENTS.md` pelo `developerInstructions` (`src/backend/agent/developer-instructions.ts`), mantendo o repositório público 100% limpo e genérico.
- **Memória por Contato do WhatsApp (`.whatsapp-contact-memory.json`)**: Armazenada exclusivamente no workspace local do agente (`~/OpenBot/Agents/<agent-id>/.whatsapp-contact-memory.json`, ignorada pelo `.gitignore`).

---

## 3. Arquitetura Lazy On-Demand Skill Loading (-65.000 Tokens/Turno + Cache BM25 `< 1ms`)

1. **Biblioteca Indexada Fora do Prefill Automático (`~/.agents/skills-library/`)**
   - As **450+ skills especializadas** ficam em `~/.agents/skills-library/` e são indexadas em `~/.agents/skills-library/index.json` com cache em memória validado por `mtimeMs` e ranking **BM25** em `src/main/automation-server.ts`.
   - O diretório ativo `~/.agents/skills/` mantém apenas a skill leve `on-demand-skills`, reduzindo drasticamente a latência e o consumo de contexto em todos os modelos.

2. **Comandos de Busca e Leitura Sob Demanda**
   ```bash
   openbot-cli skill search <termo> [--json]
   openbot-cli skill read <skill-id> [--json]
   ```

---

## 4. Novidades da Versão `v1.3.0`

### A. Dynamic Island 2.1: Hotkeys Globais (`⌥1`, `⌥2`, `⌥3`, `⌥Esc`) & Detecção Nativa do Notch via `koffi`
- **Hotkeys Globais Temporárias (`src/main/dynamic-island-window.ts`)**: Quando um card de pergunta ou aprovação está expandido na Dynamic Island, o OpenBot registra temporariamente `Alt+1`, `Alt+2`, `Alt+3` e `Alt+Escape` no macOS. Pressionar **`⌥1`**, **`⌥2`** ou **`⌥3`** envia imediatamente a opção correspondente em `0ms` sem tirar o foco da sua IDE ou navegador atual, e desregistra os atalhos assim que o card fecha.
- **Geometria Nativa do Notch (`NSScreen.safeAreaInsets`)**: Consulta `[[NSScreen mainScreen] safeAreaInsets].top` via `koffi` (`libobjc.A.dylib`) para detectar o notch físico do MacBook em qualquer resolução escalonada.
- **Haptics Nativos em Objective-C (`src/main/mac-haptic-feedback.ts`)**: Aciona `NSHapticFeedbackManager` diretamente via `koffi` sem subprocessos `osascript`.

### B. WhatsApp Super-Copilot 2.1: Modo Foco / Reunião (Filtro VIP) & Reações Rápidas (`❤️`/`👍`)
- **Modo Foco com Bypass VIP (`src/backend/messaging/messaging-service.ts`)**:
  - Quando ativado (`openbot-cli focus on`), contatos VIP passam imediatamente para o card interativo na Dynamic Island;
  - Contatos não-VIP são agrupados silenciosamente em um `digest` (sem interromper sua tela) e podem receber um aviso único configurável (`--auto-reply`).
- **Reações Rápidas (`react_heart` / `react_thumbsup`)**: Suporte a reagir diretamente à última mensagem recebida com `❤️` ou `👍` via `addEmoji`.
- **Mídia Completa & Memória por Contato**: Transcrição de áudio PTT, descrição de fotos, resumo de PDFs de até 10 MB, suporte a figurinhas (`sticker.webp`) e aprendizado contínuo de estilo por contato (`.whatsapp-contact-memory.json`).

### C. Barramento de Memória Compartilhada Entre Agentes (`/v1/memories/shared`) & Webhooks Locais (`/v1/webhooks/:routeId`)
- **Shared Cross-Agent Memory Bus (`src/main/automation-server.ts`)**: Permite que todos os agentes locais compartilhem fatos, decisões e contexto na tabela `shared_agent_memories` do `openbot.db`:
  ```bash
  openbot-cli memory add "Reunião de arquitetura sexta às 15h" --tags agenda,arquitetura [--json]
  openbot-cli memory list [--query arquitetura] [--json]
  openbot-cli memory search "reunião" [--json]
  ```
- **Local Webhooks Ingress (`POST /v1/webhooks/:routeId`)**: Permite que **Apple Shortcuts**, **GitHub**, **Power Automate** ou scripts locais disparem qualquer agente com filtros JSON-Pointer (`src/backend/webhook-trigger.ts`):
  ```bash
  openbot-cli webhook trigger "<agent-name-or-id>" "deploy.completed" --instruction "Verifique o status" --data '{"env":"prod"}' [--json]
  ```
- **Controle de Modo Foco via CLI**:
  ```bash
  openbot-cli focus status [--json]
  openbot-cli focus on --vip "Amor" [--auto-reply "Estou em reunião, já retorno"] [--json]
  openbot-cli focus off --clear-digest [--json]
  ```

### D. Roteador Híbrido `Gemma 4 Local` (`TurboFieldfare`), Emagrecimento do Bundle & Build Incremental
- **Hybrid Local Gemma 4 Router (`src/backend/agent/hybrid-gemma-router.ts`)**: Roteia tarefas rápidas (`title`, `compaction`, `triage`) e fallback offline/rate-limit (`429`) para `http://127.0.0.1:8080/v1` (`turbofieldfare/gemma-4-26b-a4b-it`) com anonimização automática LGPD.
- **Bundle Slimming & Build Incremental (`build_openbot_mac.sh`)**: Remove tarballs de código-fonte desnecessários e licenças duplicadas no `.app`, mantém cache incremental em `/tmp/openbot-asar-cache` e assina com `build/entitlements.adhoc.mac.plist` (`allow-jit` + TCC).

### E. Novidades da Versão `v1.4.0`: FTS5 Memory (`0 tokens`), Envio/Agendamento WhatsApp, Workflows, Browser CLI & Backups AES-256-GCM
- **Memória Compartilhada FTS5 100% Sob Demanda (`0 tokens` no prompt)**: Tabela virtual `shared_agent_memories_fts` (`bm25`) sincronizada em `openbot.db`, permitindo busca full-text instantânea sem adicionar 1 único token fixo ao prompt inicial dos agentes.
- **Aprendizado Prioritário por Correção Manual (`_text`) no WhatsApp Copilot**: Quando você digita uma resposta manual no card em vez de clicar nas 3 opções sugeridas, o bot grava `corrected: true` e `rejectedOptions` em `.whatsapp-contact-memory.json` com destaque `[Correção manual prioritária]`.
- **Envio Ativo & Agendamento de Mensagens no WhatsApp (`openbot-cli whatsapp`)**:
  ```bash
  openbot-cli whatsapp send "Amor" "Já saí da reunião" [--json]
  openbot-cli whatsapp schedule "Amor" "Chego em 15 min" --in 15m [--json]
  openbot-cli whatsapp scheduled [--json]
  openbot-cli whatsapp cancel <scheduleId> [--json]
  ```
- **Gatilhos Nativos do WhatsApp em Workflows (`src/backend/workflows/whatsapp-matching.ts`)**: Filtra eventos de WhatsApp por contato/JID, palavras-chave/regex, tipo de anexo (`pdf`, `audio`, `image`, `sticker`) e chat direto vs grupo.
- **Controle do Browser Embutido via CLI (`openbot-cli browser`)**:
  ```bash
  openbot-cli browser tabs [--json]
  openbot-cli browser open "https://example.com" [--json]
  openbot-cli browser snapshot --url "https://example.com" [--json]
  ```
- **Backup Atômico Cifrado (`VACUUM INTO` + `PRAGMA optimize` + `AES-256-GCM`) (`openbot-cli backup`)**:
  ```bash
  openbot-cli backup create [--json]
  openbot-cli backup list [--json]
  openbot-cli backup restore <backupId> [--json]
  ```

### F. Novidades da Versão `v1.5.0`: Central Local Visual (`⌘⇧L`), Super `⌘K`, Menu Bar Control Center, Saúde/RAM & Bundle Slimming
- **Central Local Visual (`LocalControlCenterModal.tsx` — `⌘⇧L` ou via `⌘K`)**: Painel nativo dentro do `OpenBot.app` para operar em 1 clique o **Modo Foco/VIP e Digest do WhatsApp**, **Editor de Memória de Estilo por Contato**, **Saúde do Sistema Local (SQLite WAL, Gemma 4 Metal `127.0.0.1:8080`, Backups AES-256-GCM)** e **Liberação de Memória RAM Ociosa**.
- **Super Command Bar no `⌘K` (`GlobalSearch.tsx`)**: Ações instantâneas injetadas na busca global (`⌘K`) para alternar Modo Foco, abrir o Digest/Memórias do WhatsApp, criar Backup Cifrado, liberar RAM e verificar o Gemma 4 Local.
- **macOS Menu Bar Control Center (`src/main/background-tray.ts`)**: O ícone da barra de menus do macOS agora inclui atalhos diretos para alternar o Modo Foco WhatsApp, criar Backup Cifrado e liberar RAM de processos ociosos.
- **Limpeza de Abas Cloud SaaS Mortas nas Configurações (`settings-tabs.ts` & `SettingsGeneralTab.tsx`)**: Ocultadas as abas sem uso local (`Billing`, `Referral`, `Updates`, `Mobile Connect`, `Hosted Servers`) e removido o toggle morto de telemetria.
- **Poda de `~1 MB` de JS no Renderer (`src/renderer/src/analytics.ts` & `electron.vite.config.ts`)**: Substituição das tabelas mortas de sanitização por stubs no-op leves (`< 3 KB`) e unificação do chunk `katex`.
- **Novos Comandos de Saúde, RAM e Memória de Contato no `openbot-cli` + Conector Híbrido LinkedIn (`linkedin-cli`)**:
  ```bash
  openbot-cli health [--free-ram] [--json]
  openbot-cli whatsapp memory list [--contact "Amor"] [--json]
  openbot-cli whatsapp memory delete --contact "Amor" --index 0 [--json]
  linkedin-cli status [--json]
  linkedin-cli feed --limit 10 [--json]
  linkedin-cli profile <vanity-ou-url> [--json]
  linkedin-cli messages [--limit 10] [--json]
  linkedin-cli post --text "Texto" --confirm
  linkedin-cli dm --to <vanity> --text "Olá" --confirm
  ```

### G. Novidades da Versão `v1.6.0`: Correção de Vazamento MCP (`-85%` Tokens WhatsApp), Persistência de Agendamentos/Modo Foco, Segurança `openbot-app://`, Workflows WhatsApp & Lazy Boot (`-2,2 MB` JS)
- **Bug #1 — `isFastWhatsAppCopilotWorkspace` & Escopo de MCP por Agente (`src/backend/acp-client.ts` & `src/main/mcp-access-store.ts`)**: Detecta workspaces do WhatsApp Copilot via `.whatsapp-context.txt` / `.whatsapp-contact-memory.json` (além do nome), bloqueando o carregamento desnecessário de servidores MCP externos em respostas rápidas do WhatsApp e aplicando isolamento por agente em `openbot-mcp-access-v1.json`.
- **Bug #2 — Ponte Ao Vivo na Central Local (`⌘⇧L`) + Hardening de Autenticação (`LocalControlCenterModal.tsx`, `GlobalSearch.tsx`, `automation-server.ts`)**: O painel `⌘⇧L` agora sincroniza ao vivo com o `automation-server` e `getMachineMetrics`, elimina toasts repetitivos por tecla digitada, deduplica ações no `⌘K`, indexa detalhes de canais na busca global, aplica cache de 30s em `listRoutines` e bloqueia origens web externas (`http/https`) exigindo Bearer Token ou esquema interno `openbot-app://`.
- **Bug #3 — Persistência em Disco do Modo Foco, Digest & Mensagens Agendadas do WhatsApp (`src/backend/messaging/messaging-service.ts`)**: Mensagens agendadas (`whatsapp schedule`) e o estado/digest do Modo Foco agora sobrevivem a reinícios e atualizações do app (`whatsapp-copilot-state.json`), com trava contra overflow de 32 bits em `setTimeout` (>24,8 dias) e suporte a `customRules` em `POST /v1/whatsapp/contact-memory`.
- **Bug #4 — Validação Mod-11 CPF/CNPJ no Roteador Gemma 4 + `receiveWhatsApp` nos Workflows (`hybrid-gemma-router.ts`, `finish-check.ts`, `workflows.ts`)**: O redator LGPD agora valida dígitos verificadores Mod-11 (impedindo que JIDs de 11 dígitos como `11999990000@s.whatsapp.net` sejam mascarados por engano), mascara tokens `sbp_`/`ntn_`/`ghp_`, aplica cache TTL no healthcheck do Gemma 4, conecta fallback local em `finish-check.ts` e ativa `receiveWhatsApp` no motor de Workflows.
- **Bug #5 — Lazy Loading Real no Startup (`-2,2 MB` JS Inicial) & Polimento Nativo macOS (`WorkspaceOverlays.tsx`, `WorkspaceOverlayViews.tsx`, `index.tsx`, `dynamic-island-window.ts`, `background-tray.ts`)**: `SettingsModal` (428 KB), `ServerSettingsModal` (770 KB) e `katex` (989 KB) deixam de ser carregados/montados no boot inicial; `hasNativeMacNotch()` inspeciona `[NSScreen screens]` (funcionando mesmo com monitor externo em foco); e o ícone do Menu Bar permanece sempre visível no macOS.

### H. Novidades da Versão `v1.7.0`: Motor Nativo macOS de Mídia Local (`#24` — `openbot-mac-media`) & Controle Remoto via Self-Chat no WhatsApp (`#17`)

#### 1. `#24` Native macOS Local Media Engine (`openbot-mac-media`)
Para eliminar bloqueios de cota (`HTTP 429 Resource Exhausted`) em APIs Cloud ao receber fotos de comprovantes, áudios longos (PTT) ou PDFs no WhatsApp, o OpenBot `v1.7.0` introduz o binário nativo Apple Silicon **`openbot-mac-media`** (`Vision.framework`, `Speech.framework` e `PDFKit.framework`):
- **OCR Instantâneo de Fotos, Recibos e Boletos (`Vision.framework` em `~190ms`)**:
  - Executa `VNRecognizeTextRequest` (`recognitionLevel = .accurate`, `recognitionLanguages = ["pt-BR", "en-US"]`) localmente na Neural Engine/GPU do Mac em `~196ms` antes de acionar LLMs de visão, injetando o texto extraído e códigos de barras/PIX diretamente no contexto do Copiloto.
- **Transcrição Local de Áudio PTT (`ffmpeg` + `Speech.framework` `pt-BR`) & Fallback Multi-Modelo**:
  - Converte notas de voz OGG/Opus do WhatsApp via `ffmpeg` local e transcreve 100% no dispositivo com `SFSpeechRecognizer(locale: Locale(identifier: "pt-BR"))` (`SFSpeechURLRecognitionRequest`), mantendo rotação inteligente de múltiplos modelos Gemini (`gemini-2.5-flash` -> `gemini-2.5-flash-lite` -> `gemini-2.0-flash`) e resumo local via `Gemma 4 Metal 4` para erradicar erros `HTTP 429` do Free Tier.
- **Extração Instantânea de PDF (`<50ms` via `PDFKit.framework` + Resumo `Gemma 4 Metal 4`)**:
  - Extrai todas as páginas de contratos, faturas e relatórios localmente em `<50ms` via `PDFDocument` e gera o resumo executivo através do servidor local `Gemma 4 Metal 4` (`127.0.0.1:8080`).

#### 2. `#17` Controle Remoto do Mac via Self-Chat no WhatsApp v2 ("Comandos Self-Chat", Voice Notes & Quoted Messages)
Agora você pode controlar o seu Mac, gerenciar o Modo Foco e lista VIP, agendar mensagens, aprovar sugestões pendentes do Copiloto, ensinar regras de estilo por contato, extrair OCR/resumos de mídias, disparar qualquer agente especializado e forçar heartbeats do Supabase enviando comandos (por texto, **áudio Voice Note** ou **arrastando mensagem citada**) diretamente para o **seu próprio número no WhatsApp (conversa "Você")** pelo celular:

| Comando Self-Chat | Descrição / Ação Executada no Mac |
| :--- | :--- |
| `/status` | Saúde do Mac, RAM, `Gemma 4 Metal 4`, Modo Foco e **13 projetos Supabase**. |
| `/supabase [run\|status]` | Força heartbeat/restore nos **13 projetos Supabase** (7 contas no Keychain) ou consulta o último relatório. |
| `/foco on \| off \| vip` | Liga/desliga Modo Foco, configura contatos VIP (`/foco vip Amor, Mãe`) e recebe o **Digest** no celular. |
| `/agendar <contato> <hora> <texto>` | Agenda envio pelo celular (`/agendados`, `/cancelar <id>`), persistido em `whatsapp-copilot-state.json`. |
| `/enviar <contato> <texto>` | Envia imediatamente uma mensagem ativa para qualquer contato ou grupo a partir do celular. |
| `/ask <agente> <pedido>` | Aciona qualquer agente (aceita **foto/PDF/áudio** ou **mensagem citada**!) e recebe a resposta no WhatsApp (`/agentes`). |
| `/pendente` e `/1 /2 /3 /skip` | Vê e aprova/ignora remotamente sugestões pendentes do Copiloto (Dynamic Island) pelo celular. |
| `/regra <contato> <regra>` e `/memoria <contato>` | Ensina regra de estilo permanente por contato pelo celular ou inspeciona `.whatsapp-contact-memory.json`. |
| `/ocr` ou `/resumir` | Extrai texto (`Vision` 196ms / `PDFKit` / `Speech pt-BR`) e resume foto, PDF ou áudio encaminhado/citado no Self-Chat. |
| `/backup` | Cria snapshot SQLite criptografado **`AES-256-GCM` (`.obenc1`)** via `VACUUM INTO`. |
| `/ajuda` (ou `/help`) | Lista o guia rápido de todos os comandos remotos disponíveis no Self-Chat. |

- **Arquitetura v2 e Anti-Loop do Self-Chat (`#17`)**:
  1. **Interceptador Expandido & Anti-Loop**: O interceptador em `src/backend/messaging/messaging-service.ts` avalia estritamente `isSelfChat && fromMe` para comandos remotos (`/status`, `/supabase`, `/foco`, `/agendar`, `/agendados`, `/cancelar`, `/enviar`, `/ask`, `/agentes`, `/pendente`, `/1`, `/2`, `/3`, `/skip`, `/regra`, `/memoria`, `/ocr`, `/resumir`, `/backup`, `/ajuda`, `/help`). Todas as respostas automáticas são prefixadas com **`🤖 *OpenBot Remote*:`** e registradas em `sentMessageIds`, garantindo **zero loop infinito**.
  2. **Voice Notes (Comandos por Voz PTT no Self-Chat)**: Enviar um áudio no Self-Chat falando *"comando status"*, *"modo foco on"*, *"pergunta pro FinPoint..."*, etc., aciona a transcrição local via `openbot-mac-media` (`Speech.framework` `pt-BR`) e converte a fala natural em comando `/...` automaticamente.
  3. **Mensagens Citadas (`Quoted messages`) & Mídia Anexada**: Arrastar qualquer mensagem (ou foto/PDF/áudio encaminhado ao Self-Chat) para responder com `/ask`, `/ocr` ou `/resumir` injeta automaticamente o contexto citado e a extração nativa (`Vision 196ms` / `PDFKit` / `Speech pt-BR`) na execução.
  4. **Central de Controle Local (`⌘⇧L`)**: Exibe o badge de status do `openbot-mac-media` (`#24`) e o cartão atualizado **"⌨ Controle Remoto via Self-Chat (WhatsApp)"** (`SELF_CHAT_REMOTE_COMMANDS`) com indicação de suporte a **Voice Notes** e **Quoted messages**.

---

## 5. Como Recompilar e Executar as Suítes de Testes

```bash
cd ~/openbot

# Executar as suítes principais de verificação
~/.bun/bin/bunx vitest run \
  src/renderer/src/features/local-control/LocalControlCenterModal.test.tsx \
  src/backend/agent/hybrid-gemma-router.test.ts \
  src/main/mac-haptic-feedback.test.ts \
  src/main/local-servers/local-servers-redaction.test.ts \
  src/backend/messaging/whatsapp/whatsapp-copilot-antiloop.test.ts \
  src/main/lazy-skills-and-linkedin.test.ts \
  src/main/automation-cli-admin.test.ts \
  src/main/zero-telemetry.test.ts \
  src/main/local-sqlite-auth.test.ts

# Recompilar, assinar e instalar /Applications/OpenBot.app + symlinks CLI
./build_openbot_mac.sh
```
