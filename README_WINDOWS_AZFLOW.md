<div align="center">

# ⚡ OpenBot AzFlow Windows (`v1.1.0-azflow`)

**Agente Único Open-Source para Criação, Validação em Grafo SQLite e Publicação de Fluxos no Azure & Power Platform (Windows 10 22H2+ / Windows 11 x64)**

[![License: Apache 2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](./LICENSE)
[![Windows x64](https://img.shields.io/badge/Windows-10_22H2%2B_%7C_11_x64-0078D6?logo=windows)](https://github.com/CRIZANTE1/openbot-azflow-windows/releases/tag/v1.1.0-azflow)
[![Local AI: Ollama](https://img.shields.io/badge/Modelo_Local-Ollama_127.0.0.1:11434-10b981)](https://ollama.com)
[![SQLite Flow Graph](https://img.shields.io/badge/SQLite_Graph-40_Fluxos_%7C_995_N%C3%B3s_%7C_982_Arestas-3b82f6)](./resources/flow-scripts/az-flows-graph-catalog.json)
[![Skills: Lazy + Re-Trigger](https://img.shields.io/badge/Skills_Sob_Demanda-0_no_Boot_%7C_18_Indexadas-8b5cf6)](./resources/flow-skills/index.json)
[![LGPD Compliant](https://img.shields.io/badge/LGPD-Lei_13.709%2F2018_%7C_100%25_Local-10b981)](./src/backend/flow-bot/flow-lgpd-and-setup.ts)

[**📥 Baixar Instalador Windows (`.exe`)**](https://github.com/CRIZANTE1/openbot-azflow-windows/releases/tag/v1.1.0-azflow) • [**📘 Arquitetura Detalhada**](./README_WINDOWS_AZFLOW.md) • [**📜 Licença Apache 2.0**](./LICENSE)

</div>

---

## 🎯 O que é o OpenBot AzFlow Windows?

O **OpenBot AzFlow Windows** é uma distribuição desktop e CLI open-source (**Apache License 2.0**) projetada especificamente para engenheiros, analistas e equipes de automação que precisam **criar, inspecionar diagramas e publicar fluxos no Microsoft Power Automate e Azure Logic Apps** com **custo zero de inferência local**, **privacidade total (LGPD)** e **zero risco de estourar a janela de contexto**.

Diferente de assistentes genéricos, o **OpenBot AzFlow** opera sob **6 pilares arquiteturais rígidos**:

1. **🟢 Pré-Configurado Nativamente como Modelo Local (`ollama-local`):**
   - Já nasce pré-configurado para rodar localmente no Windows via **Ollama (`http://127.0.0.1:11434/v1`)** com modelos ultra-leves (`qwen2.5-coder:1.5b` / `gemma2:2b`).
   - Se o usuário não tiver o Ollama instalado no Windows, o instalador **exibe feedback visual passo a passo**, instala o Ollama automaticamente e baixa o modelo local para a pessoa.
   - O topo do painel exibe um **Badge Permanente** deixando explícito que o processamento está ocorrendo em **Modo Modelo Local**.
2. **🔒 Painel Kiosk Single-Agent Sem Login (100% SQLite Local):**
   - Abre diretamente na conversa com o **Agente Único (`Arquiteto de Fluxos Azure`)**, sem exigir conta na nuvem nem login para abrir o painel.
   - Bloqueia deterministamente a criação de outros agentes, conexão de novos servidores MCP, plugins externos ou conversas fora do domínio de fluxos.
   - A autenticação Microsoft (`az login` / Entra ID SSO) só é solicitada quando o usuário **confirma o diagrama** e clica para publicar os fluxos no seu ambiente Azure/Power Platform.
3. **⚡ Zero Skills Carregadas no Acionamento + Re-Acionamento Automático (`Locate ➔ Execute ➔ Re-Trigger`):**
   - Quando o bot é acionado, **nenhuma skill** está carregada na memória (`bootLoadedSkillsCount = 0`).
   - Quando o bot precisa de uma das **18 skills de criação de fluxos**, ele localiza onde ela está no índice SQLite (`azflow-cli skill locate`), executa a ação fora do prompt (`azflow-cli skill execute --retrigger`), descarrega a skill da memória e **é reacionado automaticamente** com o resultado para continuar o atendimento.
4. **🗄️ Decomposição de Fluxos em Grafo no SQLite (`SQL Flow Graph`):**
   - Fluxos reais do Power Automate possuem centenas de ações e milhares de linhas de JSON WDL. Para jamais estourar o contexto do modelo local, **40 fluxos reais** estão particionados em **995 nós (`az_flow_nodes`)** e **982 arestas direcionadas (`az_flow_edges`)** no SQLite local.
   - Mesmo um fluxo gigante de **107 nós** é inspecionado pelo agente local consumindo **menos de 400 tokens**.
   - **Regra de Porte:** O modelo local cria sozinho **fluxos pequenos (`≤ 8 nós`)** combinando blocos pré-validados de **E-mail, Teams, Avisos, Agentes IA e Planner**. Para criar do zero **fluxos inéditos grandes (`> 8 nós`)**, o sistema habilita sob demanda a **Opção de API Externa**, que grava os nós particionados no SQLite e devolve o controle ao modelo local.
5. **📐 Confirmação Obrigatória do Diagrama Mermaid & Compilação Determinística:**
   - O agente sempre apresenta o **Diagrama Mermaid** do fluxo e aguarda a confirmação do usuário.
   - O JSON WDL final e os `connectionReferences` são compilados deterministamente a partir das tabelas SQLite (`compileGraphToPowerAutomateWdl`), eliminando qualquer alucinação de sintaxe JSON pelo LLM.
6. **🛡️ Conformidade Nativa com a LGPD (Lei nº 13.709/2018):**
   - **Privacy by Design:** Processamento 100% local por padrão e Zero Telemetria.
   - **Mascaramento Automático de PII (`redactLgpdPersonalData`):** Anonimiza automaticamente CPF, CNPJ, e-mails, telefones e tokens (`Bearer` / `sk-...`) antes de qualquer chamada de API externa (`> 8 nós`) ou log.
   - **Direito à Eliminação (Art. 18 da LGPD):** Limpeza instantânea do histórico local de deploys e fluxos customizados (`purgeUserLocalDataLgpd`).

---

## 📥 Download Direto — GitHub Releases (`v1.1.0-azflow`)

Baixe os binários prontos para **Windows 10 (Versão 22H2 / Build 19045+) e Windows 11 (64-bit)** na página oficial de Releases:

👉 **[https://github.com/CRIZANTE1/openbot-azflow-windows/releases/tag/v1.1.0-azflow](https://github.com/CRIZANTE1/openbot-azflow-windows/releases/tag/v1.1.0-azflow)**

| Arquivo | Tamanho | Descrição |
| :--- | :--- | :--- |
| **[`OpenBot-AzFlow-Windows-Setup-x64.exe`](https://github.com/CRIZANTE1/openbot-azflow-windows/releases/download/v1.1.0-azflow/OpenBot-AzFlow-Windows-Setup-x64.exe)** | `112 MB` | **Instalador Executável Windows x64:** Apresenta o termo LGPD, barra de progresso visual (Etapas 1 a 6), instala automaticamente o Ollama para Windows, baixa o modelo `qwen2.5-coder:1.5b` e provisiona o banco SQLite local. |
| **[`azflow-cli-win-x64.exe`](https://github.com/CRIZANTE1/openbot-azflow-windows/releases/download/v1.1.0-azflow/azflow-cli-win-x64.exe)** | `112 MB` | **CLI & Servidor MCP Standalone Windows x64:** Binário único contendo os 40 fluxos em grafo, 18 skills sob demanda, 8 blocos modulares, Guardrails e filtro LGPD. |
| **[`OpenBot-AzFlow-Windows-Portable-x64.zip`](https://github.com/CRIZANTE1/openbot-azflow-windows/releases/download/v1.1.0-azflow/OpenBot-AzFlow-Windows-Portable-x64.zip)** | `1.2 MB` | **Pacote Portátil Completo:** Código-fonte, scripts PowerShell, catálogo dos 40 fluxos, 18 skills e banco SQLite pré-populado. |
| **[`az-flow-graph.db`](https://github.com/CRIZANTE1/openbot-azflow-windows/releases/download/v1.1.0-azflow/az-flow-graph.db)** | `1.8 MB` | **Banco SQLite 3 (WAL):** Pré-populado com as 6 tabelas do Grafo (`40 fluxos`, `995 nós`, `982 arestas`, `18 skills`, `8 blocos`). |
| **[`SHA256SUMS.txt`](https://github.com/CRIZANTE1/openbot-azflow-windows/releases/download/v1.1.0-azflow/SHA256SUMS.txt)** | `380 B` | Checksums SHA-256 para validação criptográfica dos artefatos. |

---

## 🏗️ Arquitetura do Sistema & Ciclo de Skills com Re-Trigger

```mermaid
flowchart TD
    subgraph WINDOWS_UI ["🖥️ Painel Windows Single-Agent (Sem Login • 100% SQLite Local)"]
        B0["🟢 Badge Fixo: MODELO LOCAL PRÉ-CONFIGURADO (Ollama 127.0.0.1:11434)"]
        U1["Chat Único: Arquiteto de Fluxos Azure"] --> G1["FlowGuardrailEngine (Filtro Determinístico)"]
        U2["Visualizador Mermaid + Botão 'Confirmar Diagrama & Publicar'"]
        U3["🛡️ Central LGPD: Consentimento + Anonimizador PII + Art. 18 Exclusão"]
    end

    subgraph LOCAL_AI ["🧠 Motor Local & Regra de Porte (<= 8 Nós vs > 8 Nós)"]
        G1 -->|"Assunto = Fluxos Azure"| R1{"Porte do Fluxo?"}
        G1 -.->|"Criar Agente / Conectar MCP / Fora de Escopo"| X1["🚫 Bloqueio Imediato"]
        R1 -->|"Consulta de Grafo ou Fluxo Pequeno (<= 8 nós)"| L1["Ollama Windows Local (qwen2.5-coder:1.5b / gemma2:2b)"]
        R1 -->|"Novo Fluxo Grande (> 8 nós)"| A1["⚡ Opção de API Externa (Com Filtro PII LGPD)"]
    end

    subgraph LAZY_SKILLS ["⚡ Ciclo de 18 Skills Sob Demanda (0 Skills no Boot + Re-Trigger)"]
        L1 -->|"1. Localiza onde está a skill"| S1["az_flow_skills (locateFlowSkill)"]
        S1 -->|"2. Carrega e executa fora do prompt"| S2["FlowSkillRunner (executeFlowSkillAndRetrigger)"]
        S2 -->|"3. Descarrega da memória (0 ativas) e Reaciona"| L1
    end

    subgraph SQLITE_GRAPH ["🗄️ Banco SQLite Local (az-flow-graph.db — 40 Fluxos, 995 Nós, 982 Arestas)"]
        S2 <-->|"Topologia Compacta (< 400 tokens)"| T1[("az_flows & az_flow_blocks")]
        A1 -->|"Grava Nós Particionados"| T2[("az_flow_nodes (995 nós)")]
        T1 --- T2
        T2 --- T3[("az_flow_edges (982 arestas runAfter)")]
    end

    subgraph AZURE_DEPLOY ["☁️ Compilador WDL Determinístico & Deploy Azure"]
        U2 -->|"1. Usuário Confirma Diagrama"| C1["compileGraphToPowerAutomateWdl()"]
        C1 -->|"2. Solicita Login Sob Demanda"| AZ1["Microsoft Entra ID (az login)"]
        AZ1 -->|"3. Provisiona e Ativa (Started)"| AZ2["Power Automate / Azure Logic Apps"]
    end
```

---

## 🧩 Blocos Modulares Combináveis (`az_flow_blocks`) — Fluxos Comuns

O bot já sabe criar e combinar instantaneamente fluxos comuns do dia a dia (**E-mail, Teams, Avisos, Agentes IA e Planner**) utilizando os **8 blocos canônicos** gravados no SQLite:

| Block ID | Tipo | Categoria | Conector / Operação | O que o Bloco Faz |
| :--- | :--- | :--- | :--- | :--- |
| `trigger-outlook-new-email` | `trigger` | **📧 E-mail** | `shared_office365::OnNewEmailV3` | Dispara quando um novo e-mail chega na caixa de entrada do Office 365 Outlook. |
| `trigger-recurrence-schedule` | `trigger` | **⏰ Avisos** | `builtin_recurrence::Recurrence` | Executa o fluxo periodicamente (Diário às 08h, Semanal ou Horário). |
| `trigger-http-webhook` | `trigger` | **🤖 Agentes** | `builtin_request::Request` | Recebe chamadas HTTP JSON de sistemas externos ou Agentes IA. |
| `trigger-dataverse-or-sp-item` | `trigger` | **🗄️ Dados** | `shared_sharepointonline::OnUpdatedItem` | Dispara quando um item ou registro é criado ou modificado. |
| `action-send-email-html` | `action` | **📨 E-mail** | `shared_office365::SendEmailV2` | Envia e-mail corporativo formatado em HTML com destinatários e importância. |
| `action-teams-post-card` | `action` | **💬 Teams** | `shared_teams::PostCardToConversation` | Publica aviso imediato com **Adaptive Card** em chat ou canal do Microsoft Teams. |
| `action-invoke-copilot-agent` | `agent_node` | **🤖 Agente IA** | `shared_agentnode::InvokeAgent` | Invoca um Agente do Copilot Studio para análise, resumo ou geração de plano de ação. |
| `action-planner-create-task` | `action` | **📋 Planner** | `shared_planner::CreateTask_V3` | Cria tarefa rastreável com prazo e responsável no Microsoft Planner. |

---

## 📚 As 18 Skills de Criação de Fluxos (`0` no Boot + Re-Trigger Pós-Execução)

Todas as **18 skills e referências técnicas** abaixo estão indexadas em `az_flow_skills` (`resources/flow-skills/`):

| # | Skill ID | Categoria | Função Executada Sob Demanda |
| :--- | :--- | :--- | :--- |
| 1 | `build-flow` | `authoring` | Construção autônoma ponta a ponta de fluxos (`scaffold`, `validate`, `preflight`, `create_flow`). |
| 2 | `create-flow` | `authoring` | Criação guiada de fluxos com mapeamento de conexões e parâmetros. |
| 3 | `setup` | `auth` | Autenticação Azure CLI / MSAL (`whoami`, `doctor`, `reconnect`, `switch_account`). |
| 4 | `route-environments` | `environments` | Descoberta e roteamento de ambientes Power Platform (`list_environments`, `set_current_env`). |
| 5 | `browse-flows` | `discovery` | Inspeção de fluxos existentes, conectores e operações (`list_flows`, `get_flow`, `search_operations`). |
| 6 | `manage-flows` | `lifecycle` | Atualização cirúrgica, publicação, ativação, cópia e restauração de backups (`update_flow`, `publish_flow`). |
| 7 | `manage-desktop-flows` | `rpa` | Gestão e disparo de Desktop Flows (Power Automate Desktop) e grupos de máquinas. |
| 8 | `debug-flow` | `debugging` | Execução de testes (`run_flow`, `smoke_test`) e inspeção de histórico de execuções. |
| 9 | `diagnose-flow` | `diagnostics` | Diagnóstico automático de falhas (`diagnose_run`) e validação de expressões WDL. |
| 10 | `power-automate-engineering-blueprint` | `blueprint` | Engenharia defensiva: prevenção de Case Sensitivity OData, upserts idempotentes e aprovações. |
| 11 | `copilot-studio-agent-blueprint` | `blueprint` | Orquestração de Agentes Copilot Studio Standard (`InvokeAgent`), AI Builder OCR e alertas no Teams. |
| 12 | `definition-reference` | `reference` | Referência completa do schema WDL (`triggers`, `actions`, `scopes`, `loops`, `runAfter`). |
| 13 | `connection-patterns` | `reference` | Padrões de injeção de `$connections`, `$authentication` e `connectionReferences`. |
| 14 | `error-troubleshooting` | `reference` | Catálogo de resolução de erros de API, permissões, OData e throttling. |
| 15 | `cli-reference` | `reference` | Referência de operações CLI e chamadas ao motor FlowAgent. |
| 16 | `telemetry` | `observability` | Análise de performance e métricas de execução de fluxos. |
| 17 | `telemetry-reference` | `reference` | Especificação de auditoria local sem telemetria externa. |
| 18 | `report-issue` | `support` | Diagnóstico estruturado de conectores e dependências. |

---

## 🚀 Como Usar via CLI ou Compilar do Código-Fonte

### 1. Executando o Instalador ou CLI no Windows (PowerShell)

```powershell
# Opção A: Executar o instalador oficial baixado da Release
.\OpenBot-AzFlow-Windows-Setup-x64.exe

# Opção B: Consultar status, fluxos em grafo, skills e guardrails via CLI Windows
.\azflow-cli-win-x64.exe status
.\azflow-cli-win-x64.exe flows list
.\azflow-cli-win-x64.exe skill locate build-flow
.\azflow-cli-win-x64.exe skill execute build-flow
.\azflow-cli-win-x64.exe blocks
.\azflow-cli-win-x64.exe lgpd-redact "Cliente CPF 123.456.789-00 email notificacoes@empresa.com.br"
```

### 2. Executando via Node.js / Bun e Rodando a Suíte de Testes (Vitest)

```bash
# Consultar status do motor e Grafo SQLite
node ./resources/cli/azflow-cli.mjs status

# Executar uma skill sob demanda com re-acionamento automático
node ./resources/cli/azflow-cli.mjs skill execute build-flow

# Executar os testes automatizados (Grafo SQLite, Guardrails, Lazy Skills, White-Label & LGPD)
bunx vitest run src/backend/flow-bot/flow-bot-graph-and-guardrails.test.ts
```

---

---

## 🛠️ Melhorias Recentes de Engenharia (Windows & Multiagentes Vibra)

A versão mais recente do OpenBot para Windows incorpora as seguintes melhorias de resiliência, latência e segurança:

1. **Reconhecimento de Voz Nativo no Windows (Áudios WhatsApp)**:
   - Suporte a mensagens de voz nos formatos .ogg, .opus e .m4a, convertidas dinamicamente para WAV PCM 16 kHz mono via ffmpeg.
   - Consulta ultrarrápida à ponte local (POST /v1/local-media/speech em 127.0.0.1:18789), com fallback para System.Speech.Recognition.SpeechRecognitionEngine (pt-BR / OneCore tokens) e cache em memória speechMemoryCache.

2. **OCR Rápido com Upscale Condicional (Fotos WhatsApp & Documentos)**:
   - Passe inicial 1x no WinRT OCR. Se a quantidade de caracteres for >= 15, o retorno é imediato. O upscale 2x fica restrito a carimbos ou textos ilegíveis.
   - Endpoint /v1/local-media/ocr exposto na bridge Python para reuso de memória.

3. **Deduplicação Inteligente no Flow Watchdog ("Médico de Flows")**:
   - Rastreamento de falhas notificadas em %APPDATA%\OpenBot\flow-watchdog-state.json.
   - Na rotina agendada de 1 em 1 hora ([FLOW_WATCHDOG_CHECK]), se todas as falhas detectadas já tiverem sido notificadas anteriormente (new_failed_count == 0), o bot reporta operação normal sem reabrir alertas repetitivos nem solicitar confirmação de resubmit.

4. **Resiliência de Rotinas (RHHealth ASO & Catch-Up)**:
   - Política missed_policy: catch_up configurada no SQLite local (openbot.db).
   - Verificação automática não bloqueante no boot do ACP: se rhhealth-last-check.json tiver mais de 24 horas, dispara uma checagem em background imediatamente.

5. **Cofre Local de Credenciais & Varredura Paralela (RHHealth ASO)**:
   - Credenciais e URLs SAS isoladas em %APPDATA%\OpenBot\vibra-config.json e acessadas via vibra_common.get_vibra_config(), sem segredos no Git.
   - Login único no Selenium Headless com reaproveitamento de cookies (requests.Session) e varredura concorrente dos 30 colaboradores via ThreadPoolExecutor(max_workers=4).

6. **Suspensão de Memória e GPU no Popup Flutuante do WhatsApp**:
   - A janela Electron (BrowserWindow) não é instanciada no boot da aplicação, nascendo sob demanda apenas na primeira mensagem recebida.
   - Destruição automática da janela após 5 minutos de ociosidade, liberando buffers de GPU e processos de renderização do Chromium.
   - Modo backgroundThrottling: true ativado enquanto oculta.

7. **Plano de Controle MCP Zero-Recompile (v1.8.0)**:
   - Servidor MCP completo via Stdio (`node resources/cli/openbot-cli.mjs mcp serve`) e HTTP JSON-RPC 2.0 (`POST /v1/mcp/rpc`) com 28 ferramentas para criar/atualizar agentes, registrar novos modelos ACP, criar rotas dinâmicas de domínio (webhooks, scripts Python/Node/PowerShell, Gemma 4 local ou Agentes Standard do Dataverse) e alterar configurações (`%APPDATA%\OpenBot\vibra-config.json`, aparência, defaults e provedores) em tempo real sem recompilar o aplicativo.
   - Auto-instalação nos clientes MCP locais (Codex CLI e Claude Code) com `node resources/cli/openbot-cli.mjs mcp install-client`.
   - Consulte a documentação detalhada em [`docs/architecture/mcp-dynamic-agents.md`](./docs/architecture/mcp-dynamic-agents.md).

## 📜 Licença Open Source

Este projeto é distribuído sob a licença **Apache License, Version 2.0**. Consulte o arquivo [`LICENSE`](./LICENSE) para o texto legal completo.
