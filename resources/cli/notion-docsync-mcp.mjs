#!/usr/bin/env node
/**
 * Notion + DocSync MCP Server & CLI for OpenBot
 * Connects Obsidian Vault (~/Documents/Obsidian Vault) <-> Notion API (2022-06-28)
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import https from "node:https";
import os from "node:os";
import path from "node:path";

const DOCSYNC_DIR = path.join(os.homedir(), "DocSync-Agent");
const DOCSYNC_CONFIG_PATH = path.join(DOCSYNC_DIR, "config.json");
const DOCSYNC_SCRIPT = path.join(DOCSYNC_DIR, "docsync.py");
const NOTION_TOKEN_FILE = path.join(os.homedir(), ".config", "notion", "token");
const DEFAULT_DB_ID = process.env.NOTION_DATABASE_ID || "";

function loadConfig() {
  let cfg = {
    notion_token: process.env.NOTION_TOKEN || "",
    obsidian_vault_path: path.join(os.homedir(), "Documents", "Obsidian Vault"),
    notion_database_id: DEFAULT_DB_ID,
    sync_state_file: path.join(DOCSYNC_DIR, ".sync_state.json"),
  };
  try {
    if (fs.existsSync(DOCSYNC_CONFIG_PATH)) {
      cfg = { ...cfg, ...JSON.parse(fs.readFileSync(DOCSYNC_CONFIG_PATH, "utf8")) };
    }
  } catch {}
  if (!cfg.notion_token && fs.existsSync(NOTION_TOKEN_FILE)) {
    try {
      cfg.notion_token = fs.readFileSync(NOTION_TOKEN_FILE, "utf8").trim();
    } catch {}
  }
  return cfg;
}

function notionRequest(endpoint, method = "GET", payload = null) {
  const cfg = loadConfig();
  if (!cfg.notion_token) {
    return Promise.reject(new Error("NOTION_TOKEN ausente em ~/DocSync-Agent/config.json ou ~/.config/notion/token"));
  }
  const cleanEndpoint = endpoint.replace(/^\/+/, "");
  const body = payload ? JSON.stringify(payload) : null;
  return new Promise((resolve, reject) => {
    const req = https.request(
      `https://api.notion.com/v1/${cleanEndpoint}`,
      {
        method,
        headers: {
          Authorization: `Bearer ${cfg.notion_token}`,
          "Notion-Version": "2022-06-28",
          "Content-Type": "application/json",
          ...(body ? { "Content-Length": Buffer.byteLength(body) } : {}),
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let parsed = {};
          try {
            parsed = text ? JSON.parse(text) : {};
          } catch {
            parsed = { raw: text };
          }
          if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
            resolve(parsed);
          } else {
            reject(new Error(`Notion API [${res.statusCode}]: ${text.slice(0, 500)}`));
          }
        });
      },
    );
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

function runDocSync(args) {
  const output = execFileSync("/usr/bin/python3", [DOCSYNC_SCRIPT, ...args], {
    encoding: "utf8",
    timeout: 120_000,
    maxBuffer: 10 * 1024 * 1024,
  });
  return output.trim();
}

function markdownToBlocks(markdown) {
  const lines = String(markdown || "").split(/\r?\n/);
  const blocks = [];
  for (const rawLine of lines) {
    const line = rawLine.trimEnd();
    if (!line.trim()) continue;
    if (line.startsWith("### ")) {
      blocks.push({
        object: "block",
        type: "heading_3",
        heading_3: { rich_text: [{ type: "text", text: { content: line.slice(4).slice(0, 1900) } }] },
      });
    } else if (line.startsWith("## ")) {
      blocks.push({
        object: "block",
        type: "heading_2",
        heading_2: { rich_text: [{ type: "text", text: { content: line.slice(3).slice(0, 1900) } }] },
      });
    } else if (line.startsWith("# ")) {
      blocks.push({
        object: "block",
        type: "heading_1",
        heading_1: { rich_text: [{ type: "text", text: { content: line.slice(2).slice(0, 1900) } }] },
      });
    } else if (line.startsWith("- [ ] ") || line.startsWith("- [x] ") || line.startsWith("- [X] ")) {
      const checked = line[3].toLowerCase() === "x";
      blocks.push({
        object: "block",
        type: "to_do",
        to_do: {
          checked,
          rich_text: [{ type: "text", text: { content: line.slice(6).slice(0, 1900) } }],
        },
      });
    } else if (line.startsWith("- ") || line.startsWith("* ")) {
      blocks.push({
        object: "block",
        type: "bulleted_list_item",
        bulleted_list_item: { rich_text: [{ type: "text", text: { content: line.slice(2).slice(0, 1900) } }] },
      });
    } else {
      blocks.push({
        object: "block",
        type: "paragraph",
        paragraph: { rich_text: [{ type: "text", text: { content: line.slice(0, 1900) } }] },
      });
    }
  }
  return blocks.slice(0, 95);
}

const TOOLS = [
  {
    name: "notion_docsync_status",
    description:
      "Verifica o status da conexão com o Notion e o estado de sincronização incremental entre o Obsidian Vault e o banco Central de Aplicativos & Projetos do Notion.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "notion_docsync_push_note",
    description:
      "Publica ou atualiza uma nota específica do Obsidian Vault (ex: '31 - Trouble Skill 10', '18 - Troubleshooting') diretamente no banco Central de Aplicativos & Projetos do Notion via DocSync.",
    inputSchema: {
      type: "object",
      properties: {
        noteName: { type: "string", description: "Nome ou trecho do nome da nota no Obsidian Vault." },
      },
      required: ["noteName"],
      additionalProperties: false,
    },
  },
  {
    name: "notion_docsync_sync_all",
    description:
      "Executa a sincronização bidirecional incremental completa (ou forçada) de todas as notas prioritárias do Obsidian Vault para o Notion.",
    inputSchema: {
      type: "object",
      properties: {
        force: { type: "boolean", description: "Se true, força re-envio mesmo sem mudança de hash SHA-256." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "notion_search",
    description: "Pesquisa páginas ou bancos de dados no workspace do Notion.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Texto para buscar no Notion." },
        pageSize: { type: "number", description: "Limite de resultados (padrão 10)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "notion_query_database",
    description:
      "Consulta páginas e projetos no banco configurado em ~/DocSync-Agent/config.json do Notion.",
    inputSchema: {
      type: "object",
      properties: {
        databaseId: { type: "string", description: "ID do database Notion (opcional, usa o database configurado em ~/DocSync-Agent/config.json por padrão)." },
        pageSize: { type: "number", description: "Limite de registros (padrão 20)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "notion_get_page",
    description: "Lê os metadados e os blocos de conteúdo de uma página do Notion pelo pageId.",
    inputSchema: {
      type: "object",
      properties: {
        pageId: { type: "string", description: "ID da página do Notion." },
      },
      required: ["pageId"],
      additionalProperties: false,
    },
  },
  {
    name: "notion_create_or_update_doc",
    description:
      "Cria uma nova página de documentação/projeto ou atualiza uma existente no banco 'Central de Aplicativos & Projetos' do Notion a partir de título, categoria e conteúdo Markdown.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Título da página/documento no Notion." },
        markdown: { type: "string", description: "Conteúdo completo em Markdown para converter em blocos do Notion." },
        databaseId: { type: "string", description: "ID do database (opcional, padrão Central de Aplicativos & Projetos)." },
      },
      required: ["title", "markdown"],
      additionalProperties: false,
    },
  },
  {
    name: "notion_append_blocks",
    description: "Adiciona novos blocos (convertidos de Markdown) ao final de uma página existente do Notion.",
    inputSchema: {
      type: "object",
      properties: {
        pageId: { type: "string", description: "ID da página do Notion." },
        markdown: { type: "string", description: "Texto em Markdown a ser anexado." },
      },
      required: ["pageId", "markdown"],
      additionalProperties: false,
    },
  },
];

async function executeTool(name, args = {}) {
  const cfg = loadConfig();
  switch (name) {
    case "notion_docsync_status": {
      const me = await notionRequest("users/me", "GET");
      const statusText = runDocSync(["--status"]);
      return {
        ok: true,
        botUser: me?.name || me?.id || "Notion Integration",
        databaseId: cfg.notion_database_id,
        obsidianVaultPath: cfg.obsidian_vault_path,
        docSyncStatus: statusText,
      };
    }
    case "notion_docsync_push_note": {
      const output = runDocSync(["--push", String(args.noteName || "")]);
      return { ok: true, noteName: args.noteName, output };
    }
    case "notion_docsync_sync_all": {
      const flags = args.force ? ["--sync-all", "--force"] : ["--sync-all"];
      const output = runDocSync(flags);
      return { ok: true, force: Boolean(args.force), output };
    }
    case "notion_search": {
      const res = await notionRequest("search", "POST", {
        ...(args.query ? { query: String(args.query) } : {}),
        page_size: Number(args.pageSize || 10),
      });
      const items = (res.results || []).map((r) => ({
        id: r.id,
        object: r.object,
        url: r.url,
        last_edited_time: r.last_edited_time,
        title:
          r.properties?.Nome?.title?.[0]?.plain_text ||
          r.properties?.Name?.title?.[0]?.plain_text ||
          r.properties?.title?.title?.[0]?.plain_text ||
          r.title?.[0]?.plain_text ||
          "(Sem título)",
      }));
      return { ok: true, count: items.length, results: items };
    }
    case "notion_query_database": {
      const dbId = args.databaseId || cfg.notion_database_id || DEFAULT_DB_ID;
      const res = await notionRequest(`databases/${dbId}/query`, "POST", {
        page_size: Number(args.pageSize || 20),
      });
      const rows = (res.results || []).map((r) => {
        const titleProp = Object.values(r.properties || {}).find((p) => p?.type === "title");
        return {
          id: r.id,
          url: r.url,
          last_edited_time: r.last_edited_time,
          title: titleProp?.title?.map((t) => t.plain_text).join("") || "(Sem título)",
        };
      });
      return { ok: true, databaseId: dbId, count: rows.length, rows };
    }
    case "notion_get_page": {
      const pageId = String(args.pageId);
      const [page, blocks] = await Promise.all([
        notionRequest(`pages/${pageId}`, "GET"),
        notionRequest(`blocks/${pageId}/children?page_size=100`, "GET"),
      ]);
      return { ok: true, pageId, url: page.url, properties: page.properties, blocks: blocks.results || [] };
    }
    case "notion_create_or_update_doc": {
      const dbId = args.databaseId || cfg.notion_database_id || DEFAULT_DB_ID;
      const dbInfo = await notionRequest(`databases/${dbId}`, "GET");
      const titleKey =
        Object.entries(dbInfo.properties || {}).find(([, v]) => v?.type === "title")?.[0] || "Nome";
      const children = markdownToBlocks(args.markdown || "");
      const created = await notionRequest("pages", "POST", {
        parent: { database_id: dbId },
        properties: {
          [titleKey]: {
            title: [{ type: "text", text: { content: String(args.title) } }],
          },
        },
        children,
      });
      return { ok: true, id: created.id, url: created.url, title: args.title, blocksWritten: children.length };
    }
    case "notion_append_blocks": {
      const pageId = String(args.pageId);
      const children = markdownToBlocks(args.markdown || "");
      const res = await notionRequest(`blocks/${pageId}/children`, "PATCH", { children });
      return { ok: true, pageId, blocksAppended: (res.results || []).length };
    }
    default:
      throw new Error(`Ferramenta desconhecida: ${name}`);
  }
}

function startMcpServer() {
  let buffer = Buffer.alloc(0);
  let useContentLength = false;

  function sendMessage(msg) {
    const json = JSON.stringify(msg);
    if (useContentLength) {
      process.stdout.write(`Content-Length: ${Buffer.byteLength(json, "utf8")}\r\n\r\n${json}`);
    } else {
      process.stdout.write(`${json}\n`);
    }
  }

  async function handleMessage(msg) {
    if (!msg || typeof msg !== "object") return;
    const { id, method, params } = msg;
    if (method === "notifications/initialized" || id === undefined) return;
    try {
      if (method === "initialize") {
        return sendMessage({
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: params?.protocolVersion || "2024-11-05",
            capabilities: { tools: {} },
            serverInfo: { name: "notion-docsync", version: "1.1.0" },
          },
        });
      }
      if (method === "ping") {
        return sendMessage({ jsonrpc: "2.0", id, result: {} });
      }
      if (method === "tools/list") {
        return sendMessage({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
      }
      if (method === "tools/call") {
        const toolName = params?.name;
        const toolArgs = params?.arguments || {};
        const data = await executeTool(toolName, toolArgs);
        return sendMessage({
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
            isError: false,
          },
        });
      }
      sendMessage({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
    } catch (error) {
      sendMessage({
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify({ ok: false, error: String(error?.message || error) }) }],
          isError: true,
        },
      });
    }
  }

  process.stdin.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length > 0) {
      const headerMatch = buffer.toString("utf8", 0, Math.min(buffer.length, 200)).match(/^Content-Length:\s*(\d+)\r\n\r\n/i);
      if (headerMatch) {
        useContentLength = true;
        const headerLen = Buffer.byteLength(headerMatch[0], "utf8");
        const bodyLen = Number(headerMatch[1]);
        if (buffer.length < headerLen + bodyLen) break;
        const body = buffer.subarray(headerLen, headerLen + bodyLen).toString("utf8");
        buffer = buffer.subarray(headerLen + bodyLen);
        try {
          handleMessage(JSON.parse(body));
        } catch {}
        continue;
      }
      const newlineIdx = buffer.indexOf(0x0a);
      if (newlineIdx === -1) break;
      const line = buffer.subarray(0, newlineIdx).toString("utf8").trim();
      buffer = buffer.subarray(newlineIdx + 1);
      if (!line) continue;
      try {
        handleMessage(JSON.parse(line));
      } catch {}
    }
  });
}

async function main() {
  const [cmd = "status", ...rest] = process.argv.slice(2);
  if (cmd === "mcp") {
    startMcpServer();
    return;
  }
  if (cmd === "status") {
    console.log(JSON.stringify(await executeTool("notion_docsync_status", {}), null, 2));
  } else if (cmd === "sync-all") {
    console.log(JSON.stringify(await executeTool("notion_docsync_sync_all", { force: rest.includes("--force") }), null, 2));
  } else if (cmd === "push") {
    console.log(JSON.stringify(await executeTool("notion_docsync_push_note", { noteName: rest[0] || "" }), null, 2));
  } else if (cmd === "search") {
    console.log(JSON.stringify(await executeTool("notion_search", { query: rest[0] || "" }), null, 2));
  } else if (cmd === "query-db") {
    console.log(JSON.stringify(await executeTool("notion_query_database", {}), null, 2));
  } else {
    console.log("Usage: notion-docsync-mcp <mcp|status|sync-all|push <note>|search <q>|query-db>");
  }
}

main().catch((err) => {
  console.error(err?.message || err);
  process.exit(1);
});
