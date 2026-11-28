#!/usr/bin/env node
/**
 * TurboFieldfare (Gemma 4 26B-A4B IT · Apple Silicon Metal 4 · ~2 GB RAM)
 * CLI & MCP Server for OpenBot
 */
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const REPO_DIR = process.env.TURBO_FIELDFARE_REPO_DIR || path.join(os.homedir(), "turbo-fieldfare");
const RELEASE_DIR = path.join(REPO_DIR, ".build", "release");
const SERVER_BIN = path.join(RELEASE_DIR, "TurboFieldfareServer");
const REPACK_BIN = path.join(RELEASE_DIR, "TurboFieldfareRepack");
const CLI_BIN = path.join(RELEASE_DIR, "TurboFieldfareCLI");
const APP_BUNDLE = path.join(os.homedir(), "Applications", "TurboFieldfare.app");
const DEFAULT_MODEL_PATH = path.join(REPO_DIR, "scratch", "gemma4.gturbo");
const REPACK_LOG_PATH = path.join(REPO_DIR, "scratch", "repack.log");
const SERVER_LOG_PATH = path.join(REPO_DIR, "scratch", "server.log");
const SERVER_PID_FILE = path.join(REPO_DIR, "scratch", "server.pid");
const DEFAULT_PORT = 8080;
const DEFAULT_MODEL_ID = "gemma-4-26b-a4b-it";

function checkModelOwners() {
  try {
    const out = execFileSync(
      "/usr/bin/pgrep",
      ["-fl", "TurboFieldfareServer|TurboFieldfareMac|TurboFieldfareDecodeService|TurboFieldfareCLI|TurboFieldfareRepack"],
      { encoding: "utf8" },
    ).trim();
    return out ? out.split("\n").filter(Boolean) : [];
  } catch {
    return [];
  }
}

function findModelPath() {
  const candidates = [
    process.env.TURBO_FIELDFARE_MODEL_PATH,
    DEFAULT_MODEL_PATH,
    path.join(os.homedir(), "Library/Application Support/TurboFieldfare/gemma4.gturbo"),
    path.join(os.homedir(), "Library/Application Support/TurboFieldfare/Models/gemma4.gturbo"),
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return DEFAULT_MODEL_PATH;
}

function httpGetJson(url, timeoutMs = 2500) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { timeout: timeoutMs }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        try {
          resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
        } catch (e) {
          resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8") });
        }
      });
    });
    req.on("timeout", () => {
      req.destroy();
      reject(new Error("timeout"));
    });
    req.on("error", reject);
  });
}

function httpPostJson(url, payload, timeoutMs = 120_000) {
  const data = JSON.stringify(payload);
  return new Promise((resolve, reject) => {
    const req = http.request(
      url,
      {
        method: "POST",
        timeout: timeoutMs,
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(data),
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          try {
            resolve({ status: res.statusCode, body: JSON.parse(text) });
          } catch {
            resolve({ status: res.statusCode, body: text });
          }
        });
      },
    );
    req.on("timeout", () => {
      req.destroy();
      reject(new Error("timeout"));
    });
    req.on("error", reject);
    req.write(data);
    req.end();
  });
}

async function getStatus() {
  const modelPath = findModelPath();
  const modelExists = fs.existsSync(modelPath);
  let modelSizeGb = 0;
  if (modelExists) {
    try {
      const du = execFileSync("/usr/bin/du", ["-sk", modelPath], { encoding: "utf8" }).trim();
      const kb = Number.parseInt(du.split(/\s+/)[0] || "0", 10);
      modelSizeGb = Number((kb / (1024 * 1024)).toFixed(2));
    } catch {}
  }
  const activeProcesses = checkModelOwners();
  let serverOnline = false;
  let serverModels = null;
  try {
    const res = await httpGetJson(`http://127.0.0.1:${DEFAULT_PORT}/v1/models`, 1500);
    if (res.status === 200) {
      serverOnline = true;
      serverModels = res.body;
    }
  } catch {}

  let repackProgress = null;
  if (fs.existsSync(REPACK_LOG_PATH)) {
    try {
      const lines = fs.readFileSync(REPACK_LOG_PATH, "utf8").trim().split("\n");
      repackProgress = lines.slice(-5).join("\n");
    } catch {}
  }

  return {
    ok: true,
    repoDir: REPO_DIR,
    appBundle: APP_BUNDLE,
    binariesReady: fs.existsSync(SERVER_BIN) && fs.existsSync(REPACK_BIN) && fs.existsSync(CLI_BIN),
    modelPath,
    modelExists,
    modelSizeGb,
    serverUrl: `http://127.0.0.1:${DEFAULT_PORT}/v1`,
    serverOnline,
    serverModels,
    activeProcesses,
    repackProgress,
    recommendedFlags: [
      "--port",
      "8080",
      "--max-context",
      "16384",
      "--expert-cache-slots",
      "32",
      "--early-expert-read",
      "router",
      "--prefill-chunk-tokens",
      "256",
    ],
  };
}

async function startRepack(resume = true) {
  const active = checkModelOwners().filter((p) => p.includes("TurboFieldfareRepack"));
  if (active.length > 0) {
    return {
      ok: true,
      alreadyRunning: true,
      activeProcesses: active,
      logPath: REPACK_LOG_PATH,
      message: "TurboFieldfareRepack já está em execução em background.",
    };
  }
  fs.mkdirSync(path.dirname(DEFAULT_MODEL_PATH), { recursive: true });
  const hasResumeState = fs.existsSync(`${DEFAULT_MODEL_PATH}.resume.json`);
  const args = ["--output", DEFAULT_MODEL_PATH, ...(resume && hasResumeState ? ["--resume"] : [])];
  const outFd = fs.openSync(REPACK_LOG_PATH, "a");
  const child = spawn(REPACK_BIN, args, {
    cwd: REPO_DIR,
    detached: true,
    stdio: ["ignore", outFd, outFd],
  });
  child.unref();
  return {
    ok: true,
    started: true,
    pid: child.pid,
    modelPath: DEFAULT_MODEL_PATH,
    logPath: REPACK_LOG_PATH,
    command: `${REPACK_BIN} ${args.join(" ")}`,
  };
}

async function startServer(options = {}) {
  const status = await getStatus();
  if (status.serverOnline) {
    return { ok: true, alreadyOnline: true, serverUrl: status.serverUrl, models: status.serverModels };
  }
  if (!status.modelExists) {
    return {
      ok: false,
      error: `Checkpoint .gturbo ainda não encontrado em ${status.modelPath}. Execute 'turbofieldfare-cli repack' (ou 'turbofieldfare_repack_model') para baixar/empacotar o modelo (~15 GB com --resume).`,
    };
  }
  if (status.activeProcesses.length > 0) {
    return {
      ok: false,
      error: `Regra de processo único do TurboFieldfare: já existe processo ativo (${status.activeProcesses.join("; ")}). Não inicie uma segunda instância concorrente.`,
    };
  }
  fs.mkdirSync(path.dirname(SERVER_LOG_PATH), { recursive: true });
  const port = String(options.port || DEFAULT_PORT);
  const maxContext = String(options.maxContext || 16384);
  const cacheSlots = String(options.expertCacheSlots || 32);
  const earlyRead = String(options.earlyExpertRead || "router");
  const prefillChunk = String(options.prefillChunkTokens || 256);
  const args = [
    "--model",
    status.modelPath,
    "--port",
    port,
    "--max-context",
    maxContext,
    "--expert-cache-slots",
    cacheSlots,
    "--early-expert-read",
    earlyRead,
    "--prefill-chunk-tokens",
    prefillChunk,
  ];
  const outFd = fs.openSync(SERVER_LOG_PATH, "a");
  const child = spawn(SERVER_BIN, args, {
    cwd: REPO_DIR,
    detached: true,
    stdio: ["ignore", outFd, outFd],
  });
  child.unref();
  fs.writeFileSync(SERVER_PID_FILE, `${child.pid}\n`, "utf8");
  return {
    ok: true,
    started: true,
    pid: child.pid,
    serverUrl: `http://127.0.0.1:${port}/v1`,
    logPath: SERVER_LOG_PATH,
    args,
  };
}

async function stopServer() {
  if (!fs.existsSync(SERVER_PID_FILE)) {
    return { ok: false, error: "Nenhum PID salvo pelo turbofieldfare-cli em scratch/server.pid." };
  }
  const pid = Number.parseInt(fs.readFileSync(SERVER_PID_FILE, "utf8").trim(), 10);
  try {
    process.kill(pid, "SIGTERM");
  } catch {}
  fs.rmSync(SERVER_PID_FILE, { force: true });
  return { ok: true, stoppedPid: pid };
}

async function askModel(prompt, system = "Você é o coprocessador local Gemma 4 do OpenBot para estudos técnicos e laboratórios locais.", maxTokens = 512) {
  const status = await getStatus();
  if (!status.serverOnline) {
    return {
      ok: false,
      serverOnline: false,
      modelExists: status.modelExists,
      message: status.modelExists
        ? "TurboFieldfareServer não está rodando na porta 8080. Inicie-o com 'turbofieldfare-cli server-start'."
        : "O checkpoint 'scratch/gemma4.gturbo' ainda não foi baixado. Inicie o download em streaming com 'turbofieldfare-cli repack'.",
    };
  }
  const res = await httpPostJson(`http://127.0.0.1:${DEFAULT_PORT}/v1/chat/completions`, {
    model: DEFAULT_MODEL_ID,
    messages: [
      { role: "system", content: system },
      { role: "user", content: prompt },
    ],
    temperature: 0.2,
    max_completion_tokens: maxTokens,
  });
  return {
    ok: res.status === 200,
    status: res.status,
    answer: res.body?.choices?.[0]?.message?.content ?? null,
    raw: res.body,
  };
}

const TOOLS = [
  {
    name: "turbofieldfare_status",
    description:
      "Verifica o status completo do runtime TurboFieldfare (Gemma 4 26B-A4B Metal 4 em ~2 GB RAM): binários compilados, presença e tamanho do checkpoint scratch/gemma4.gturbo, processos ativos, progresso do download e status do servidor OpenAI local em 127.0.0.1:8080.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "turbofieldfare_repack_model",
    description:
      "Inicia ou retoma (--resume) o download em streaming e empacotamento SHA-256 do modelo Gemma 4 26B-A4B para ~/turbo-fieldfare/scratch/gemma4.gturbo em background.",
    inputSchema: {
      type: "object",
      properties: {
        resume: { type: "boolean", description: "Retomar download existente (padrão true)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "turbofieldfare_start_server",
    description:
      "Inicia o servidor local TurboFieldfareServer em 127.0.0.1:8080 compatível com OpenAI Chat Completions API usando as flags otimizadas (--expert-cache-slots 32 --early-expert-read router --prefill-chunk-tokens 256), respeitando a trava de processo único.",
    inputSchema: {
      type: "object",
      properties: {
        port: { type: "number", description: "Porta loopback (padrão 8080)." },
        maxContext: { type: "number", description: "Janela de contexto (padrão 16384)." },
        expertCacheSlots: { type: "number", description: "Slots de cache de especialistas MoE: 8, 16, 24 ou 32 (padrão 32)." },
        earlyExpertRead: { type: "string", enum: ["off", "router"], description: "Prefetch de especialistas pelo roteador (padrão 'router')." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "turbofieldfare_stop_server",
    description: "Encerra de forma limpa o TurboFieldfareServer iniciado pelo OpenBot.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "turbofieldfare_chat",
    description:
      "Envia um prompt técnico ou exercício de Red/Blue Team para o modelo local Gemma 4 26B-A4B IT rodando no TurboFieldfareServer (http://127.0.0.1:8080/v1/chat/completions).",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "Pergunta, código ou cenário de laboratório para o Gemma 4 local." },
        system: { type: "string", description: "System prompt opcional." },
        maxTokens: { type: "number", description: "Máximo de tokens gerados (padrão 512)." },
      },
      required: ["prompt"],
      additionalProperties: false,
    },
  },
];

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
            serverInfo: { name: "turbofieldfare", version: "1.0.0" },
          },
        });
      }
      if (method === "ping") return sendMessage({ jsonrpc: "2.0", id, result: {} });
      if (method === "tools/list") return sendMessage({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
      if (method === "tools/call") {
        const name = params?.name;
        const args = params?.arguments || {};
        let data;
        if (name === "turbofieldfare_status") data = await getStatus();
        else if (name === "turbofieldfare_repack_model") data = await startRepack(args.resume !== false);
        else if (name === "turbofieldfare_start_server") data = await startServer(args);
        else if (name === "turbofieldfare_stop_server") data = await stopServer();
        else if (name === "turbofieldfare_chat") data = await askModel(args.prompt, args.system, args.maxTokens);
        else throw new Error(`Unknown tool: ${name}`);
        return sendMessage({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: JSON.stringify(data, null, 2) }], isError: false },
        });
      }
      sendMessage({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
    } catch (err) {
      sendMessage({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: JSON.stringify({ ok: false, error: String(err?.message || err) }) }], isError: true },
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
  if (cmd === "mcp") return startMcpServer();
  if (cmd === "status") console.log(JSON.stringify(await getStatus(), null, 2));
  else if (cmd === "repack") console.log(JSON.stringify(await startRepack(!rest.includes("--fresh")), null, 2));
  else if (cmd === "server-start") console.log(JSON.stringify(await startServer({}), null, 2));
  else if (cmd === "server-stop") console.log(JSON.stringify(await stopServer(), null, 2));
  else if (cmd === "ask") console.log(JSON.stringify(await askModel(rest.join(" ")), null, 2));
  else console.log("Usage: turbofieldfare-cli <mcp|status|repack|server-start|server-stop|ask <prompt>>");
}

main().catch((err) => {
  console.error(err?.message || err);
  process.exit(1);
});
