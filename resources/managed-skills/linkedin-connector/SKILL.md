---
name: linkedin-connector
description: Conector híbrido do LinkedIn para o OpenBot (Playwright + API-Anything Voyager REST API + MCP Server). Use sempre que o usuário pedir para acessar o LinkedIn, verificar sessão, ler feed, consultar perfis, pesquisar pessoas/vagas/posts, ler mensagens da inbox, publicar posts ou enviar mensagens diretas (DMs).
---

# LinkedIn Connector (`linkedin-cli` + MCP `linkedin`)

O OpenBot possui um conector híbrido nativo para o LinkedIn que combina:
1. **API-Anything (LinkedIn Voyager REST API)**: chamadas diretas, rápidas e estruturadas aos endpoints internos `https://www.linkedin.com/voyager/api/...` utilizando os cookies `li_at` e `JSESSIONID` (`csrf-token`).
2. **Playwright com Perfil Persistente**: automação real de navegador Chromium/Chrome usando o perfil persistente em `~/Library/Application Support/OpenBot/linkedin-playwright-profile`, servindo tanto para login interativo quanto como fallback automático para extração de dados e ações na página.
3. **Armazenamento Seguro**: os cookies `li_at` e `JSESSIONID` ficam sincronizados em `~/Library/Application Support/OpenBot/linkedin-session.json` (`chmod 0600`) e no **macOS Keychain** (`app.openbot.linkedin`).

---

## Regra de Ouro: Leitura Direta vs. Escrita com Confirmação (`openbot.ask_ui`)

1. **Operações de Leitura (`status`, `me`, `profile`, `feed`, `search`, `messages`, `playwright`)**:
   - Execute **diretamente** sem pedir permissão prévia ao usuário.
   - Se `linkedin_status` indicar `authenticated: false`, oriente o usuário ou inicie `linkedin-cli login` (que abre a janela do navegador para o usuário autenticar e salva os cookies automaticamente) ou `linkedin-cli set-cookies --li-at <cookie>`.

2. **Operações de Escrita (`post`, `dm` / `linkedin_create_post`, `linkedin_send_message`)**:
   - **NUNCA** publique um post ou envie uma DM diretamente sem confirmação explícita do usuário na rodada atual.
   - **Passo 1**: Mostre o rascunho completo do post (ou destinatário + texto da DM) ao usuário.
   - **Passo 2**: Chame `openbot.ask_ui` (ou `ask_ui`) com botões de aprovação (ex.: `"Publicar no LinkedIn"` / `"Cancelar"`).
   - **Passo 3**: Somente após o usuário confirmar, execute `linkedin-cli post ... --confirm` ou a tool MCP `linkedin_create_post` / `linkedin_send_message` com `confirm: true`.

---

## Ferramentas MCP (`linkedin` Server)

Quando o servidor MCP `linkedin` estiver ativo, você pode chamar diretamente:

| Ferramenta MCP | Tipo | Descrição |
|---|---|---|
| `linkedin_status` | Leitura | Verifica se há cookies `li_at` + `JSESSIONID` válidos ou perfil Playwright e testa `GET /voyager/api/me`. |
| `linkedin_login` | Auth | Abre o Chrome/Chromium via Playwright em `https://www.linkedin.com/login`, aguarda o login e salva `li_at` + `JSESSIONID` no Keychain e em `linkedin-session.json`. |
| `linkedin_set_cookies` | Auth | Salva manualmente `li_at` e `jsessionid` no Keychain e em `linkedin-session.json`. |
| `linkedin_me` | Leitura | Retorna os dados do perfil logado via `/voyager/api/me` (com fallback Playwright). |
| `linkedin_get_profile` | Leitura | Busca nome, headline, resumo (about), localização e experiências de um perfil (`vanityNameOrUrl`). |
| `linkedin_read_feed` | Leitura | Lista posts recentes do feed do LinkedIn (`limit`, padrão 10). |
| `linkedin_search` | Leitura | Pesquisa `people`, `jobs` ou `posts` no LinkedIn por palavra-chave (`query`, `type`, `limit`). |
| `linkedin_read_messages` | Leitura | Lista conversas recentes da inbox do LinkedIn (`/voyager/api/messaging/conversations`). |
| `linkedin_create_post` | **Escrita** | Publica um post no LinkedIn (`text`, `visibility: "PUBLIC" \| "CONNECTIONS"`, `confirm: true`). **Exige confirmação prévia via `ask_ui`!** |
| `linkedin_send_message` | **Escrita** | Envia DM para um perfil (`to`, `text`, `confirm: true`). **Exige confirmação prévia via `ask_ui`!** |
| `linkedin_browser_scrape` | Leitura | Abre qualquer URL do LinkedIn via Playwright autenticado, extrai texto estruturado e opcionalmente salva screenshot. |

---

## Comandos da CLI (`linkedin-cli`)

Disponível globalmente no PATH (`/opt/homebrew/bin/linkedin-cli` e `~/.bun/bin/linkedin-cli`):

```bash
# 1. Verificar status da sessão e testar Voyager API (/voyager/api/me)
linkedin-cli status --json

# 2. Login interativo no navegador (Playwright captura li_at + JSESSIONID automaticamente)
linkedin-cli login --json

# 3. Configurar cookies manualmente (salva em linkedin-session.json 0600 + macOS Keychain)
linkedin-cli set-cookies --li-at "<LI_AT_COOKIE>" [--jsessionid "ajax:123456789"] --json

# 4. Dados do perfil autenticado
linkedin-cli me --json

# 5. Consultar perfil completo (vanity name ou URL)
linkedin-cli profile satyanadella --json
linkedin-cli profile "https://www.linkedin.com/in/satyanadella/" --json

# 6. Ler posts recentes do feed
linkedin-cli feed --limit 10 --json

# 7. Pesquisar pessoas, vagas ou posts
linkedin-cli search "AI Engineer" --type people --limit 10 --json
linkedin-cli search "TypeScript Remote" --type jobs --limit 10 --json
linkedin-cli search "OpenBot" --type posts --limit 10 --json

# 8. Listar mensagens recentes da inbox
linkedin-cli messages --limit 10 --json

# 9. Publicar post no LinkedIn (SOMENTE após confirmação explícita do usuário via ask_ui)
linkedin-cli post --text "Conteúdo do post..." --visibility PUBLIC --confirm --json

# 10. Enviar DM no LinkedIn (SOMENTE após confirmação explícita do usuário via ask_ui)
linkedin-cli dm --to "vanity-ou-url" --text "Olá!" --confirm --json

# 11. Automação/scrape Playwright em qualquer URL do LinkedIn
linkedin-cli playwright --url "https://www.linkedin.com/notifications/" --extract-text --screenshot /tmp/linkedin-notif.png --json
```
