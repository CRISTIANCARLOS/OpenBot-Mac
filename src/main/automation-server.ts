import { decryptSensitiveFields, encryptSensitiveFields } from "./vibra-vault";
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, copyFile, mkdir, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { INPUT_LIMITS } from "@openbot/contracts/input-limits";
import {
  type AgentAccess,
  type AgentBackupModels,
  type AgentDefaults,
  type AgentModelId,
  type AgentModelOption,
  type AgentProviderId,
  type AgentReasoningEffort,
  type AgentSummary,
  type CustomProviderHarness,
  type CustomProviderHeader,
  type CustomProviderModel,
  type CustomProviderSummary,
  createMcpServerId,
  DEFAULT_CUSTOM_PROVIDER_HARNESS,
  isAgentAccess,
  isAgentAdditionalFolders,
  isAgentBackupModels,
  isAgentModel,
  isAgentProvider,
  isCustomProviderHarness,
  isProviderAccountId,
  isReasoningEffort,
  isRoutineSchedule,
  type McpKeyValue,
  type McpServerConfig,
  type McpTransport,
  normalizeMcpConfig,
  type QueueDelivery,
  type Routine,
  type RoutineLimitPolicy,
  type RoutineMissedPolicy,
  type RoutineRun,
  type RoutineRunPlace,
  type RoutineSchedule,
  type SaveCustomProviderInput,
  type UpdateAgentDefaultsInput,
  type UpdateAgentInput,
  type UpdateCustomProviderInput,
} from "@openbot/contracts/ipc";
import { type DynamicRecord, isBoolean, isDynamicRecord, isString } from "@openbot/contracts/runtime-values";
import { ContextResetBusyError } from "@openbot/contracts/team-protocol/context-reset-v1";
import { sourceText } from "@openbot/i18n/source";
import { createOpenBotLogger, type LogValue, redactText, registerSecretValue, toLogValue } from "@openbot/logging";
import { RoutineInputError } from "@openbot/team-client/routine-schedule";
import { Effect, Exit, Schema, Scope, Semaphore } from "effect";
import { AgentSettingsRefused } from "../backend/agent/agent-settings-refused";
import { ForbiddenAttentionAnswer, InactiveAttentionRequest } from "../backend/agent/inactive-attention-request";
import {
  type ModelRequest,
  type ProviderStatusRow,
  requestedRuntime,
  requireRunnableChange,
} from "../backend/agent/model-tools";
import type { AgentLifecycleFailed, AgentService } from "../backend/agent-service";
import { writeFileAtomically } from "../backend/atomic-json-file";
import { AUTOMATION_HEADERS_FILE, AUTOMATION_TOKEN_FILE, AUTOMATION_URL_FILE } from "../backend/automation-command";
import { causeHelpers, runCauseEffect } from "../backend/effect-boundary";
import {
  completeWithLocalGemma,
  type HybridTaskKind,
  isLocalGemmaAvailable,
  LOCAL_GEMMA_MODEL,
  redactSensitiveLgpd,
  selectHybridModelRoute,
} from "../backend/agent/hybrid-gemma-router";
import type { EventEnvelope, EventFilter, EventJsonValue, EventScalar } from "@openbot/contracts/ipc-events";
import { CRM_SCHEMA_SQL } from "../backend/migrations/0063-crm";
import { isPathInside } from "../backend/path-containment";
import { webhookMismatch, webhookRunInstruction } from "../backend/webhook-trigger";
import { readBodyWithin } from "./http-body";
import { listenLoopback } from "./listen-loopback";
import { HttpError } from "./team-api/http-error";
import { approvalDecision, promptAnswers } from "./team-api/request-helpers";

const logger = createOpenBotLogger("automation");

const HOUR_MS = 60 * 60 * 1000;
const BODY_LIMIT_BYTES = 2 * 1024 * 1024;
const RUN_PATH = /^\/v1\/agents\/([^/]+)\/routines\/([^/]+)\/run$/;
const AGENT_ROUTINE_ITEM_PATH = /^\/v1\/agents\/([^/]+)\/routines\/([^/]+)$/;
const AGENT_ROUTINES_PATH = /^\/v1\/agents\/([^/]+)\/routines$/;
const AGENT_ITEM_PATH = /^\/v1\/agents\/([^/]+)$/;
const AGENT_PATH =
  /^\/v1\/agents\/([^/]+)\/(messages|pending|settings|context\/clear|deliveries\/([^/]+)|prompts\/([^/]+)\/answer|approvals\/([^/]+)\/respond)$/;
const CUSTOM_PROVIDER_ITEM_PATH = /^\/v1\/providers\/custom\/([^/]+)$/;
const CHANNEL_MESSAGES_PATH = /^\/v1\/channels\/([^/]+)\/messages$/;
const MCP_ITEM_PATH = /^\/v1\/mcp\/([^/]+)$/;
const CONFIG_ACP_MODEL_ITEM_PATH = /^\/v1\/config\/acp-models\/([^/]+)$/;
const CONFIG_DOMAIN_ROUTE_ITEM_PATH = /^\/v1\/config\/domain-routes\/([^/]+)$/;
const SKILL_ITEM_PATH = /^\/v1\/skills\/([^/]+)$/;
const SHARED_MEMORY_ITEM_PATH = /^\/v1\/memories\/shared\/([^/]+)$/;
const WEBHOOK_ROUTE_PATH = /^\/v1\/webhooks\/([^/]+)$/;
const WHATSAPP_SCHEDULE_ITEM_PATH = /^\/v1\/whatsapp\/schedule\/([^/]+)$/;

const SHARED_MEMORIES_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS shared_agent_memories (
  id TEXT PRIMARY KEY,
  text TEXT NOT NULL,
  source_agent_id TEXT,
  tags TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE VIRTUAL TABLE IF NOT EXISTS shared_agent_memories_fts USING fts5(
  id UNINDEXED,
  text,
  tags,
  source_agent_id
);
`;

const ENDED_DELIVERY_STATUSES: ReadonlySet<QueueDelivery["status"]> = new Set([
  "completed",
  "failed",
  "interrupted",
  "cancelled",
]);

class AutomationServerFailed extends Schema.TaggedError<AutomationServerFailed>()("AutomationServerFailed", {
  cause: Schema.Defect(),
}) {}

const { io: automationIO, rewrap: toAutomationServerFailed } = causeHelpers(AutomationServerFailed);

export type ListedAutomationAgent = Pick<
  AgentSummary,
  "id" | "name" | "allowAutomation" | "provider" | "model" | "reasoningEffort"
> &
  Partial<
    Pick<
      AgentSummary,
      | "title"
      | "description"
      | "providerAccountId"
      | "access"
      | "computerUse"
      | "backupModels"
      | "additionalFolders"
      | "workspacePath"
    >
  > & {
    status?: string;
    accessMode?: AgentAccess;
  };

export type UpdatedAgent = Pick<
  AgentSummary,
  "id" | "name" | "provider" | "model" | "reasoningEffort" | "providerAccountId"
> &
  Partial<
    Pick<
      AgentSummary,
      | "title"
      | "description"
      | "access"
      | "computerUse"
      | "allowAutomation"
      | "backupModels"
      | "additionalFolders"
      | "workspacePath"
    >
  >;

export interface CreateAutomationAgentInput {
  name: string;
  title?: string;
  description?: string;
  provider?: AgentProviderId;
  model?: AgentModelId;
  reasoningEffort?: AgentReasoningEffort;
  providerAccountId?: string;
  access?: AgentAccess;
  accessMode?: AgentAccess;
  computerUse?: boolean;
  allowAutomation?: boolean;
  backupModels?: AgentBackupModels | null;
  additionalFolders?: string[];
  instructions?: string;
  initialTask?: string;
  initialMessage?: string;
}

export type UpdateAutomationAgentInput = UpdateAgentInput & {
  additionalFolders?: string[];
  excludedFolders?: string[];
  ownBrowserSession?: boolean;
  browserProfileId?: string | null;
};

export interface CreateAutomationRoutineInput {
  agentId: string;
  name: string;
  instruction: string;
  active: boolean;
  timezone: string;
  schedule: RoutineSchedule;
  limitPolicy?: RoutineLimitPolicy;
  missedPolicy?: RoutineMissedPolicy;
  runIn?: RoutineRunPlace;
}

export interface CreateAutomationChannelInput {
  id?: string;
  name: string;
  title: string;
  instructions: string;
  members: Array<{ agentId: string }>;
  leadAgentId: string | null;
  isolated?: boolean;
}

export interface SendAutomationChannelMessageInput {
  channelId: string;
  text: string;
  recipientAgentId?: string | null;
  replyToMessageId?: string | null;
  operationId?: string;
}

export interface AutomationDatabaseQueryResult {
  rows: Record<string, unknown>[];
  columns: string[];
  rowCount: number;
}

export interface AutomationDatabaseExecResult {
  changes: number;
  lastInsertRowid: number | null;
}

export interface WhatsAppFocusModeState {
  enabled: boolean;
  active: boolean;
  vipContacts: string[];
  vip: string[];
  autoReplyText: string;
  autoReply: string;
  digest: unknown[];
  updatedAt: string;
}

export interface ProactiveWhatsAppMessageInput {
  contact: string;
  text: string;
  connectionId?: string;
}

export interface ProactiveWhatsAppMessageResult {
  id?: string;
  messageId: string;
  contact: string;
  jid?: string;
  text: string;
  connectionId?: string;
  sent: boolean;
  sentAt: string;
}

export interface ScheduleWhatsAppMessageInput {
  id?: string;
  contact: string;
  text: string;
  delayMs?: number;
  sendAt?: string;
  connectionId?: string;
}

export interface ScheduledWhatsAppMessage {
  id: string;
  scheduleId: string;
  contact: string;
  jid?: string;
  text: string;
  delayMs: number;
  sendAt: string;
  connectionId: string;
  status: "scheduled" | "sent" | "cancelled";
  createdAt: string;
}

export interface AutomationMessagingBridge {
  getWhatsAppFocusMode?: () => MaybeEffectOrPromise<Partial<WhatsAppFocusModeState> | null | undefined>;
  setWhatsAppFocusMode?: (
    input: Partial<WhatsAppFocusModeState> & { clearDigest?: boolean },
  ) => MaybeEffectOrPromise<Partial<WhatsAppFocusModeState> | void>;
  sendProactiveWhatsAppMessage?: (
    input: ProactiveWhatsAppMessageInput,
  ) => MaybeEffectOrPromise<Partial<ProactiveWhatsAppMessageResult> | void>;
  scheduleWhatsAppMessage?: (
    input: ScheduleWhatsAppMessageInput,
  ) => MaybeEffectOrPromise<Partial<ScheduledWhatsAppMessage> | void>;
  listScheduledWhatsAppMessages?: () => MaybeEffectOrPromise<readonly ScheduledWhatsAppMessage[]>;
  cancelScheduledWhatsAppMessage?: (scheduleId: string) => MaybeEffectOrPromise<{ cancelled?: boolean } | boolean | void>;
}

export interface BrowserTabSummary {
  id: string;
  tabId: string;
  url: string;
  title: string;
  agentId: string | null;
  active: boolean;
  createdAt: string;
}

export interface BrowserSnapshotResult {
  url: string;
  tabId: string | null;
  title: string;
  text: string;
  status?: number;
  capturedAt: string;
}

export interface AutomationBrowserBridge {
  listTabs?: () => MaybeEffectOrPromise<readonly Partial<BrowserTabSummary>[]>;
  openTab?: (input: { url: string; agentId?: string | null }) => MaybeEffectOrPromise<Partial<BrowserTabSummary> | void>;
  snapshot?: (input: { url?: string; tabId?: string }) => MaybeEffectOrPromise<Partial<BrowserSnapshotResult> | void>;
}

type MaybeEffectOrPromise<T> = T | Promise<T> | Effect.Effect<T, { readonly cause: unknown }>;

export interface AutomationServerOptions {
  root: string;
  listAgents: () => readonly ListedAutomationAgent[];
  agentDefaults: () => AgentDefaults;
  listModels: () => AgentModelOption[];
  providerStatuses: () => readonly ProviderStatusRow[];
  listRoutines: (agentId: string) => readonly (Pick<Routine, "id" | "name" | "active"> & Partial<Routine>)[];
  runRoutine: (input: {
    agentId: string;
    routineId: string;
    payload: string;
    waitId?: string;
  }) => Effect.Effect<Pick<RoutineRun, "id" | "deliveryId">, AgentLifecycleFailed>;
  now?: () => number;
  sendMessage: AgentService["sendMessage"];
  getLocalAttention: AgentService["getLocalAttention"];
  respondToLocalAttention: AgentService["respondToLocalAttention"];
  delivery: (deliveryId: string) => Pick<QueueDelivery, "recipientAgentId" | "status" | "turnId" | "error"> | null;
  turnAnswer: (agentId: string, turnId: string) => string | null;
  updateAgent: (input: UpdateAutomationAgentInput) => Effect.Effect<UpdatedAgent, { readonly cause: unknown }>;
  clearAgentContext: (agentId: string) => Effect.Effect<void, { readonly cause: unknown }>;

  // Optional administrative callbacks for full CLI control:
  agentStatus?: (agentId: string) => string;
  getAgent?: (agentId: string) => MaybeEffectOrPromise<(ListedAutomationAgent & { instructions?: string; routines?: unknown[] }) | null>;
  createAgent?: (input: CreateAutomationAgentInput) => MaybeEffectOrPromise<ListedAutomationAgent>;
  deleteAgent?: (agentId: string) => MaybeEffectOrPromise<void>;
  readAgentInstructions?: (
    agentId: string,
  ) => MaybeEffectOrPromise<string | { fileName?: string; exists?: boolean; text: string }>;
  saveAgentInstructions?: (input: {
    agentId: string;
    text: string;
    expected?: string;
  }) => MaybeEffectOrPromise<{ fileName?: string; exists?: boolean; text: string } | void>;
  updateAgentDefaults?: (input: UpdateAgentDefaultsInput) => MaybeEffectOrPromise<AgentDefaults>;
  listCustomProviders?: () => MaybeEffectOrPromise<readonly CustomProviderSummary[]>;
  saveCustomProvider?: (
    input: SaveCustomProviderInput | UpdateCustomProviderInput,
  ) => MaybeEffectOrPromise<CustomProviderSummary | readonly CustomProviderSummary[] | { providers: CustomProviderSummary[] }>;
  removeCustomProvider?: (
    id: string,
  ) => MaybeEffectOrPromise<readonly CustomProviderSummary[] | { providers: CustomProviderSummary[] } | void>;
  createRoutine?: (input: CreateAutomationRoutineInput) => MaybeEffectOrPromise<Routine>;
  deleteRoutine?: (input: { agentId: string; routineId: string }) => MaybeEffectOrPromise<void>;
  listChannels?: () => MaybeEffectOrPromise<readonly unknown[]>;
  createChannel?: (input: CreateAutomationChannelInput) => MaybeEffectOrPromise<unknown>;
  sendChannelMessage?: (input: SendAutomationChannelMessageInput) => MaybeEffectOrPromise<unknown>;
  listMcpServers?: () => MaybeEffectOrPromise<readonly McpServerConfig[]>;
  saveMcpServer?: (config: McpServerConfig) => MaybeEffectOrPromise<readonly McpServerConfig[] | McpServerConfig>;
  removeMcpServer?: (mcpServerId: string) => MaybeEffectOrPromise<readonly McpServerConfig[] | void>;
  listSkills?: (agentId?: string) => MaybeEffectOrPromise<readonly unknown[]>;
  messaging?: AutomationMessagingBridge;
  browser?: AutomationBrowserBridge;
  sharedRoot?: string;
  mainDatabasePath?: string;
  queryDatabase?: (input: {
    sql: string;
    params?: unknown[];
    target?: "shared" | "main";
  }) => MaybeEffectOrPromise<AutomationDatabaseQueryResult>;
  execDatabase?: (input: {
    sql: string;
    params?: unknown[];
    target?: "shared" | "main";
  }) => MaybeEffectOrPromise<AutomationDatabaseExecResult>;
}

export class AutomationServer {
  readonly #options: AutomationServerOptions;
  readonly #now: () => number;
  readonly #runs = new Map<string, number[]>();
  #server: Server | null = null;
  #port = 0;
  #token: Buffer = Buffer.alloc(0);
  readonly #lock = Semaphore.makeUnsafe(1);
  readonly #scope = Scope.makeUnsafe();
  #stopped = false;
  #filesClean = false;

  // Fallback state when optional callbacks are not supplied (e.g. in standalone unit tests):
  readonly #fallbackAgents = new Map<string, ListedAutomationAgent>();
  readonly #deletedAgentIds = new Set<string>();
  readonly #fallbackInstructions = new Map<string, string>();
  readonly #fallbackRoutines = new Map<string, Routine[]>();
  readonly #deletedRoutineIds = new Set<string>();
  readonly #fallbackCustomProviders = new Map<string, CustomProviderSummary>();
  readonly #fallbackChannels = new Map<string, Record<string, unknown>>();
  readonly #fallbackMcpServers = new Map<string, McpServerConfig>();
  readonly #fallbackWhatsAppSentMessages: ProactiveWhatsAppMessageResult[] = [];
  readonly #fallbackWhatsAppSchedules = new Map<string, ScheduledWhatsAppMessage>();
  readonly #fallbackWhatsAppTimers = new Map<string, ReturnType<typeof setTimeout>>();
  readonly #fallbackBrowserTabs = new Map<string, BrowserTabSummary>();
  #fallbackDefaultsOverride: Partial<AgentDefaults> = {};
  #whatsappFocusState: WhatsAppFocusModeState = {
    enabled: false,
    active: false,
    vipContacts: [],
    vip: [],
    autoReplyText: "Estou em modo foco no momento. Respondo assim que possível.",
    autoReply: "Estou em modo foco no momento. Respondo assim que possível.",
    digest: [],
    updatedAt: new Date(0).toISOString(),
  };

  constructor(options: AutomationServerOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
  }

  readonly sync = Effect.fn("AutomationServer.sync")(function* (this: AutomationServer) {
    yield* this.#step(
      Effect.suspend(() => {
        const wanted = !this.#stopped;
        if (wanted && !this.#server) return this.#start();
        if (!wanted) return this.#close();
        return Effect.void;
      }),
    );
  }).bind(this);

  readonly requestSync = Effect.fn("AutomationServer.requestSync")(function* (this: AutomationServer) {
    yield* Effect.forkIn(this.sync(), this.#scope, { startImmediately: true });
  }).bind(this);

  readonly removeStaleFiles = Effect.fn("AutomationServer.removeStaleFiles")(function* (this: AutomationServer) {
    yield* this.#step(this.#close());
  }).bind(this);

  readonly stop = Effect.fn("AutomationServer.stop")(function* (this: AutomationServer) {
    this.#stopped = true;
    yield* Scope.close(this.#scope, Exit.void);
    yield* this.#step(this.#close());
  }).bind(this);

  #step(step: Effect.Effect<void, AutomationServerFailed>): Effect.Effect<void> {
    return this.#lock.withPermit(
      step.pipe(
        Effect.catch((error) =>
          Effect.sync(() => logger.warn("The automation server could not change state.", error.cause)),
        ),
        Effect.uninterruptible,
      ),
    );
  }

  readonly #start = Effect.fn("AutomationServer.start")(function* (this: AutomationServer) {
    const token = randomBytes(32).toString("base64url");
    registerSecretValue(token);
    const server = createServer((request, response) => void this.#handle(request, response));
    const port = yield* automationIO(() =>
      listenLoopback(server, () => new Error("Unable to bind the automation server.")),
    );
    this.#server = server;
    this.#port = port;
    this.#token = Buffer.from(token);
    this.#filesClean = false;
    const { root } = this.#options;
    yield* Effect.gen(function* () {
      yield* automationIO(() => mkdir(root, { recursive: true, mode: 0o700 }));
      if (process.platform !== "win32") yield* automationIO(() => chmod(root, 0o700));
      yield* writeAutomationFile(join(root, AUTOMATION_TOKEN_FILE), token);
      yield* writeAutomationFile(join(root, AUTOMATION_HEADERS_FILE), `Authorization: Bearer ${token}\n`);
      yield* writeAutomationFile(join(root, AUTOMATION_URL_FILE), `http://127.0.0.1:${port}`);
    }).pipe(Effect.catch((error) => Effect.andThen(this.#close(), Effect.fail(error))));
    logger.info(`The automation server listens on port ${this.#port}.`);
  }).bind(this);

  readonly #close = Effect.fn("AutomationServer.close")(function* (this: AutomationServer) {
    const server = this.#server;
    if (!server && this.#filesClean) return;
    this.#server = null;
    this.#token = Buffer.alloc(0);
    this.#runs.clear();
    for (const timer of this.#fallbackWhatsAppTimers.values()) {
      clearTimeout(timer);
    }
    this.#fallbackWhatsAppTimers.clear();
    const { root } = this.#options;
    yield* automationIO(() =>
      Promise.all(
        [AUTOMATION_URL_FILE, AUTOMATION_TOKEN_FILE, AUTOMATION_HEADERS_FILE].map((name) =>
          rm(join(root, name), { force: true }),
        ),
      ),
    );
    this.#filesClean = true;
    if (!server) return;
    server.closeAllConnections();
    yield* Effect.callback<void>((resume) => {
      server.close(() => resume(Effect.void));
    });
    logger.info("The automation server stopped.");
  }).bind(this);

  async #handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    try {
      const parsedUrl = new URL(request.url ?? "/", "http://127.0.0.1");
      const path = parsedUrl.pathname;
      const method = request.method ?? "GET";
      const isLocalControlRoute =
        path === "/v1/system/health" ||
        path === "/v1/system/free-idle-ram" ||
        path === "/v1/config" ||
        path === "/v1/config/acp-models" ||
        CONFIG_ACP_MODEL_ITEM_PATH.test(path) ||
        path === "/v1/config/domain-routes" ||
        CONFIG_DOMAIN_ROUTE_ITEM_PATH.test(path) ||
        path === "/v1/mcp/tools" ||
        path === "/v1/mcp/rpc" ||
        path === "/v1/whatsapp/contact-memory" ||
        path === "/v1/whatsapp/focus" ||
        path === "/v1/whatsapp/schedule" ||
        WHATSAPP_SCHEDULE_ITEM_PATH.test(path) ||
        path === "/v1/whatsapp/send" ||
        path === "/v1/backups" ||
        path === "/v1/backups/restore";

      const isTrustedAppOrigin =
        typeof request.headers.origin === "string" &&
        (request.headers.origin.startsWith("openbot-app://") || request.headers.origin.startsWith("file://"));

      if (isLocalControlRoute) {
        if (isTrustedAppOrigin && request.headers.origin) {
          response.setHeader("Access-Control-Allow-Origin", request.headers.origin);
        }
        response.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
        response.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
        if (method === "OPTIONS") {
          response.writeHead(204, {
            ...(isTrustedAppOrigin && request.headers.origin
              ? { "access-control-allow-origin": request.headers.origin }
              : {}),
            "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
            "access-control-allow-headers": "Content-Type, Authorization",
          });
          response.end();
          return;
        }
      }

      const validHost =
        request.headers.host === `127.0.0.1:${this.#port}` ||
        (isLocalControlRoute && request.headers.host === `localhost:${this.#port}`);
      if (!validHost || (!isLocalControlRoute && request.headers.origin !== undefined)) {
        return send(response, 403, { error: "forbidden" });
      }
      if (isLocalControlRoute) {
        const hasValidBearer = this.#authorized(request.headers.authorization);
        if (
          (request.headers.authorization !== undefined && !hasValidBearer) ||
          (!hasValidBearer && !isTrustedAppOrigin)
        ) {
          return send(response, 401, { error: "unauthorized" });
        }
      } else if (!this.#authorized(request.headers.authorization)) {
        return send(response, 401, { error: "unauthorized" });
      }

      // 1. /v1/agents
      if (path === "/v1/agents") {
        if (method === "GET") return send(response, 200, this.#listAgents());
        if (method === "POST") return await this.#createAgent(request, response);
        return send(response, 405, { error: "method not allowed" });
      }

      // 2. /v1/models
      if (path === "/v1/models") {
        if (method !== "GET") return send(response, 405, { error: "method not allowed" });
        return send(response, 200, {
          models: this.#options.listModels(),
          providers: this.#options.providerStatuses(),
          defaults: this.#currentDefaults(),
        });
      }

      // 3. /v1/settings/defaults
      if (path === "/v1/settings/defaults") {
        if (method === "GET") return send(response, 200, { defaults: this.#currentDefaults() });
        if (method === "POST" || method === "PATCH" || method === "PUT") {
          return await this.#updateDefaults(request, response);
        }
        return send(response, 405, { error: "method not allowed" });
      }

      // 4. /v1/providers/custom & /v1/providers/custom/:id
      if (path === "/v1/providers/custom") {
        if (method === "GET") return send(response, 200, await this.#listCustomProviders());
        if (method === "POST" || method === "PUT" || method === "PATCH") {
          return await this.#saveCustomProvider(request, response);
        }
        return send(response, 405, { error: "method not allowed" });
      }
      const customProviderMatch = CUSTOM_PROVIDER_ITEM_PATH.exec(path);
      if (customProviderMatch?.[1]) {
        const providerId = decodePathPart(customProviderMatch[1]);
        if (!providerId) return send(response, 404, { error: "not found" });
        if (method === "DELETE") return await this.#removeCustomProvider(response, providerId);
        return send(response, 405, { error: "method not allowed" });
      }

      // 5. /v1/channels & /v1/channels/:channelId/messages
      if (path === "/v1/channels") {
        if (method === "GET") return send(response, 200, await this.#listChannels());
        if (method === "POST") return await this.#createChannel(request, response);
        return send(response, 405, { error: "method not allowed" });
      }
      const channelMessagesMatch = CHANNEL_MESSAGES_PATH.exec(path);
      if (channelMessagesMatch?.[1]) {
        const channelId = decodePathPart(channelMessagesMatch[1]);
        if (!channelId) return send(response, 404, { error: "not found" });
        if (method === "POST") return await this.#sendChannelMessage(request, response, channelId);
        return send(response, 405, { error: "method not allowed" });
      }

      // 6. /v1/mcp & /v1/mcp/:id
      if (path === "/v1/mcp/tools") {
        if (method !== "GET") return send(response, 405, { error: "method not allowed" });
        return send(response, 200, { ok: true, tools: this.#getBuiltInMcpToolDefinitions() });
      }
      if (path === "/v1/mcp/rpc") {
        if (method !== "POST") return send(response, 405, { error: "method not allowed" });
        return await this.#handleMcpJsonRpcHttp(request, response);
      }
      if (path === "/v1/mcp") {
        if (method === "GET") return send(response, 200, await this.#listMcpServers());
        if (method === "POST" || method === "PUT" || method === "PATCH") {
          return await this.#saveMcpServer(request, response);
        }
        return send(response, 405, { error: "method not allowed" });
      }
      const mcpMatch = MCP_ITEM_PATH.exec(path);
      if (mcpMatch?.[1]) {
        const mcpId = decodePathPart(mcpMatch[1]);
        if (!mcpId) return send(response, 404, { error: "not found" });
        if (method === "DELETE") return await this.#removeMcpServer(response, mcpId);
        return send(response, 405, { error: "method not allowed" });
      }

      // 6b. Dynamic Runtime Config, ACP Models & Domain Routes (No Recompile):
      //     GET/POST/PATCH/PUT /v1/config
      //     GET/POST/PUT/PATCH/DELETE /v1/config/acp-models & DELETE /v1/config/acp-models/:id
      //     GET/POST/PUT/PATCH/DELETE /v1/config/domain-routes & DELETE /v1/config/domain-routes/:id
      if (path === "/v1/config") {
        if (method === "GET") {
          const revealSecrets = parsedUrl.searchParams.get("revealSecrets") === "1" || parsedUrl.searchParams.get("revealSecrets") === "true";
          return await this.#getRuntimeConfig(response, revealSecrets);
        }
        if (method === "POST" || method === "PATCH" || method === "PUT") {
          return await this.#updateRuntimeConfig(request, response);
        }
        return send(response, 405, { error: "method not allowed" });
      }
      if (path === "/v1/config/acp-models") {
        if (method === "GET") return await this.#listDynamicAcpModels(response);
        if (method === "POST" || method === "PUT" || method === "PATCH") {
          return await this.#upsertDynamicAcpModel(request, response);
        }
        if (method === "DELETE") {
          const modelId = parsedUrl.searchParams.get("id") ?? parsedUrl.searchParams.get("model") ?? "";
          if (!modelId.trim()) throw new HttpError(400, "id query parameter is required.");
          return await this.#removeDynamicAcpModel(response, modelId.trim());
        }
        return send(response, 405, { error: "method not allowed" });
      }
      const acpModelItemMatch = CONFIG_ACP_MODEL_ITEM_PATH.exec(path);
      if (acpModelItemMatch?.[1]) {
        const modelId = decodePathPart(acpModelItemMatch[1]);
        if (!modelId) return send(response, 404, { error: "not found" });
        if (method === "DELETE") return await this.#removeDynamicAcpModel(response, modelId);
        return send(response, 405, { error: "method not allowed" });
      }
      if (path === "/v1/config/domain-routes") {
        if (method === "GET") return await this.#listDynamicDomainRoutes(response);
        if (method === "POST" || method === "PUT" || method === "PATCH") {
          return await this.#upsertDynamicDomainRoute(request, response);
        }
        if (method === "DELETE") {
          const routeId = parsedUrl.searchParams.get("id") ?? "";
          if (!routeId.trim()) throw new HttpError(400, "id query parameter is required.");
          return await this.#removeDynamicDomainRoute(response, routeId.trim());
        }
        return send(response, 405, { error: "method not allowed" });
      }
      const domainRouteItemMatch = CONFIG_DOMAIN_ROUTE_ITEM_PATH.exec(path);
      if (domainRouteItemMatch?.[1]) {
        const routeId = decodePathPart(domainRouteItemMatch[1]);
        if (!routeId) return send(response, 404, { error: "not found" });
        if (method === "DELETE") return await this.#removeDynamicDomainRoute(response, routeId);
        return send(response, 405, { error: "method not allowed" });
      }

      // 7. /v1/skills & /v1/skills/:id
      if (path === "/v1/skills") {
        if (method !== "GET") return send(response, 405, { error: "method not allowed" });
        const agentId = parsedUrl.searchParams.get("agentId") ?? undefined;
        const query = parsedUrl.searchParams.get("q") ?? parsedUrl.searchParams.get("query") ?? undefined;
        const limitRaw = parsedUrl.searchParams.get("limit");
        const limit = limitRaw ? Number(limitRaw) : undefined;
        return send(response, 200, await this.#listSkills(agentId, query, limit));
      }
      const skillItemMatch = SKILL_ITEM_PATH.exec(path);
      if (skillItemMatch?.[1]) {
        if (method !== "GET") return send(response, 405, { error: "method not allowed" });
        const skillId = decodePathPart(skillItemMatch[1]);
        if (!skillId) return send(response, 404, { error: "not found" });
        return send(response, 200, await this.#readSkill(skillId));
      }

      // 8. /v1/db/query & /v1/db/exec
      if (path === "/v1/db/query") {
        if (method !== "POST") return send(response, 405, { error: "method not allowed" });
        return await this.#dbQuery(request, response);
      }
      if (path === "/v1/db/exec") {
        if (method !== "POST") return send(response, 405, { error: "method not allowed" });
        return await this.#dbExec(request, response);
      }

      // 8b. /v1/gemma/route, /v1/gemma/complete, & /v1/crm/quick-lead
      if (path === "/v1/gemma/route") {
        if (method !== "POST") return send(response, 405, { error: "method not allowed" });
        return await this.#gemmaRoute(request, response);
      }
      if (path === "/v1/gemma/complete") {
        if (method !== "POST") return send(response, 405, { error: "method not allowed" });
        return await this.#gemmaComplete(request, response);
      }
      if (path === "/v1/crm/quick-lead") {
        if (method !== "POST") return send(response, 405, { error: "method not allowed" });
        return await this.#crmQuickLead(request, response);
      }

      // 8c. /v1/memories/shared & /v1/memories/shared/:id
      if (path === "/v1/memories/shared") {
        if (method === "GET") {
          const query = parsedUrl.searchParams.get("q") ?? parsedUrl.searchParams.get("query") ?? undefined;
          const limitRaw = parsedUrl.searchParams.get("limit");
          const limit = limitRaw ? Number(limitRaw) : undefined;
          return await this.#listSharedMemories(response, query, limit);
        }
        if (method === "POST" || method === "PUT" || method === "PATCH") {
          return await this.#saveSharedMemory(request, response);
        }
        return send(response, 405, { error: "method not allowed" });
      }
      const sharedMemoryMatch = SHARED_MEMORY_ITEM_PATH.exec(path);
      if (sharedMemoryMatch?.[1]) {
        const memoryId = decodePathPart(sharedMemoryMatch[1]);
        if (!memoryId) return send(response, 404, { error: "not found" });
        if (method === "DELETE") return await this.#deleteSharedMemory(response, memoryId);
        return send(response, 405, { error: "method not allowed" });
      }

      // 8d. Local Webhook Ingress: POST /v1/webhooks/:routeId
      const webhookMatch = WEBHOOK_ROUTE_PATH.exec(path);
      if (webhookMatch?.[1]) {
        if (method !== "POST") return send(response, 405, { error: "method not allowed" });
        const routeId = decodePathPart(webhookMatch[1]);
        if (!routeId) return send(response, 404, { error: "not found" });
        return await this.#triggerWebhook(request, response, routeId);
      }

      // 8e. WhatsApp Focus Mode & Proactive/Scheduled WhatsApp:
      //     GET/POST /v1/whatsapp/focus, POST /v1/whatsapp/send,
      //     GET/POST /v1/whatsapp/schedule, DELETE /v1/whatsapp/schedule/:id
      if (path === "/v1/whatsapp/focus") {
        if (method === "GET") return await this.#getWhatsAppFocus(response);
        if (method === "POST" || method === "PATCH" || method === "PUT") {
          return await this.#setWhatsAppFocus(request, response);
        }
        return send(response, 405, { error: "method not allowed" });
      }
      if (path === "/v1/whatsapp/send") {
        if (method !== "POST") return send(response, 405, { error: "method not allowed" });
        return await this.#sendWhatsAppProactive(request, response);
      }
      if (path === "/v1/whatsapp/schedule") {
        if (method === "GET") return await this.#listWhatsAppScheduled(response);
        if (method === "POST") return await this.#scheduleWhatsAppMessage(request, response);
        return send(response, 405, { error: "method not allowed" });
      }
      const whatsappScheduleMatch = WHATSAPP_SCHEDULE_ITEM_PATH.exec(path);
      if (whatsappScheduleMatch?.[1]) {
        const scheduleId = decodePathPart(whatsappScheduleMatch[1]);
        if (!scheduleId) return send(response, 404, { error: "not found" });
        if (method === "DELETE") return await this.#cancelWhatsAppScheduled(response, scheduleId);
        return send(response, 405, { error: "method not allowed" });
      }
      if (path === "/v1/whatsapp/contact-memory") {
        if (method === "GET") {
          const contactFilter =
            parsedUrl.searchParams.get("contact") ??
            parsedUrl.searchParams.get("contactKey") ??
            parsedUrl.searchParams.get("q") ??
            undefined;
          return await this.#getWhatsAppContactMemory(response, contactFilter);
        }
        if (method === "POST" || method === "PUT" || method === "PATCH") {
          return await this.#upsertWhatsAppContactMemory(request, response);
        }
        if (method === "DELETE") {
          return await this.#deleteWhatsAppContactMemory(request, response, parsedUrl);
        }
        return send(response, 405, { error: "method not allowed" });
      }

      // 8f. Embedded Browser Control: GET /v1/browser/tabs, POST /v1/browser/open, POST /v1/browser/snapshot
      if (path === "/v1/browser/tabs") {
        if (method !== "GET") return send(response, 405, { error: "method not allowed" });
        return await this.#listBrowserTabs(response);
      }
      if (path === "/v1/browser/open") {
        if (method !== "POST") return send(response, 405, { error: "method not allowed" });
        return await this.#openBrowserTab(request, response);
      }
      if (path === "/v1/browser/snapshot") {
        if (method !== "POST") return send(response, 405, { error: "method not allowed" });
        return await this.#snapshotBrowser(request, response);
      }

      // 8g. Encrypted Atomic SQLite Backups: GET /v1/backups, POST /v1/backups, POST /v1/backups/restore
      if (path === "/v1/backups") {
        if (method === "GET") return await this.#listBackups(response);
        if (method === "POST") return await this.#createBackup(request, response);
        return send(response, 405, { error: "method not allowed" });
      }
      if (path === "/v1/backups/restore") {
        if (method !== "POST") return send(response, 405, { error: "method not allowed" });
        return await this.#restoreBackup(request, response);
      }

      // 8h. Local System Health & Idle RAM Releaser: GET /v1/system/health, POST /v1/system/free-idle-ram
      if (path === "/v1/system/health") {
        if (method !== "GET") return send(response, 405, { error: "method not allowed" });
        return await this.#getSystemHealth(response);
      }
      if (path === "/v1/system/free-idle-ram") {
        if (method !== "POST") return send(response, 405, { error: "method not allowed" });
        return await this.#freeIdleRam(response);
      }

      // 9. Existing agent action paths (/v1/agents/:agentId/(messages|pending|settings|context/clear|deliveries/...|prompts/...|approvals/...))
      const agentMatch = AGENT_PATH.exec(path);
      if (agentMatch?.[1] && agentMatch[2]) {
        const agentId = decodePathPart(agentMatch[1]);
        if (agentId === null) return send(response, 404, { error: "not found" });
        await this.#agentRequest(
          request,
          response,
          agentId,
          agentMatch[2],
          agentMatch[3] ?? agentMatch[4] ?? agentMatch[5],
        );
        return;
      }

      // 10. Routine run: POST /v1/agents/:agentId/routines/:routineId/run
      const runMatch = RUN_PATH.exec(path);
      if (runMatch?.[1] && runMatch[2]) {
        if (method !== "POST") return send(response, 405, { error: "method not allowed" });
        const agentId = decodePathPart(runMatch[1]);
        const routineId = decodePathPart(runMatch[2]);
        if (agentId === null || routineId === null) return send(response, 404, { error: "not found" });
        await this.#run(request, response, agentId, routineId);
        return;
      }

      // 11. Agent routines: GET / POST /v1/agents/:agentId/routines
      const routinesMatch = AGENT_ROUTINES_PATH.exec(path);
      if (routinesMatch?.[1]) {
        const agentId = decodePathPart(routinesMatch[1]);
        if (agentId === null) return send(response, 404, { error: "not found" });
        this.#requireAgent(agentId);
        if (method === "GET") return send(response, 200, this.#agentRoutines(agentId));
        if (method === "POST") return await this.#createRoutine(request, response, agentId);
        return send(response, 405, { error: "method not allowed" });
      }

      // 12. Agent routine item: DELETE /v1/agents/:agentId/routines/:routineId
      const routineItemMatch = AGENT_ROUTINE_ITEM_PATH.exec(path);
      if (routineItemMatch?.[1] && routineItemMatch[2]) {
        const agentId = decodePathPart(routineItemMatch[1]);
        const routineId = decodePathPart(routineItemMatch[2]);
        if (agentId === null || routineId === null) return send(response, 404, { error: "not found" });
        this.#requireAgent(agentId);
        if (method === "DELETE") return await this.#deleteRoutine(response, agentId, routineId);
        return send(response, 405, { error: "method not allowed" });
      }

      // 13. Single agent item: GET / PATCH / PUT / DELETE /v1/agents/:agentId
      const agentItemMatch = AGENT_ITEM_PATH.exec(path);
      if (agentItemMatch?.[1]) {
        const agentId = decodePathPart(agentItemMatch[1]);
        if (agentId === null) return send(response, 404, { error: "not found" });
        if (method === "GET") return await this.#getAgentDetail(response, agentId);
        if (method === "PATCH" || method === "PUT") {
          return await this.#updateAgentSettings(request, response, agentId);
        }
        if (method === "DELETE") return await this.#deleteAgent(response, agentId);
        return send(response, 405, { error: "method not allowed" });
      }

      return send(response, 404, { error: "not found" });
    } catch (error) {
      if (error instanceof HttpError) return send(response, error.status, { error: error.message });
      if (error instanceof InactiveAttentionRequest) return send(response, 409, { error: error.message });
      if (error instanceof ForbiddenAttentionAnswer) return send(response, 403, { error: error.message });
      if (error instanceof AgentSettingsRefused) return send(response, 409, { error: error.message });
      if (error instanceof ContextResetBusyError) return send(response, 409, { error: error.message });
      if (error instanceof RoutineInputError) return send(response, 400, { error: error.message });
      logger.warn("An automation request failed.", error);
      const message = error instanceof Error && error.message ? error.message : "internal error";
      if (!response.headersSent) send(response, 500, { error: message });
    }
  }

  async #agentRequest(
    request: IncomingMessage,
    response: ServerResponse,
    agentId: string,
    route: string,
    encodedRequestId: string | undefined,
  ): Promise<void> {
    this.#requireAgent(agentId);
    if (route.startsWith("deliveries/")) {
      if (request.method !== "GET") return send(response, 405, { error: "method not allowed" });
      const deliveryId = encodedRequestId === undefined ? null : decodePathPart(encodedRequestId);
      if (!deliveryId) return send(response, 404, { error: "not found" });
      return send(response, 200, this.#deliveryResult(agentId, deliveryId));
    }
    if (route === "pending") {
      if (request.method !== "GET") return send(response, 405, { error: "method not allowed" });
      const pending = this.#options.getLocalAttention(agentId);
      return send(response, 200, {
        ...pending,
        prompts: pending.prompts.map((prompt) => ({
          ...prompt,
          questions: prompt.requiresOpenBot
            ? []
            : prompt.questions.map(({ id, header, question, options }) => ({ id, header, question, options })),
        })),
      });
    }
    if (request.method !== "POST" && !(route === "settings" && request.method === "PATCH")) {
      return send(response, 405, { error: "method not allowed" });
    }
    if (route === "context/clear") {
      await runCauseEffect(this.#options.clearAgentContext(agentId));
      logger.info(`A local script started a new chat with agent ${agentId}.`);
      return send(response, 200, { ok: true });
    }
    if (route === "settings") {
      await this.#updateAgentSettings(request, response, agentId);
      return;
    }
    const value = await readJson(request);
    if (route === "messages") {
      const text = requiredString(value, "text", INPUT_LIMITS.messageText);
      const clientMessageId =
        isString(value.clientMessageId) && value.clientMessageId.trim()
          ? requiredString(value, "clientMessageId", INPUT_LIMITS.identifier)
          : `cli-${randomUUID()}`;
      const now = this.#takeSlot(agentId);
      try {
        const receipt = await runCauseEffect(
          this.#options.sendMessage({ agentId, text, clientMessageId: `automation:${clientMessageId}` }),
        );
        return send(response, 202, receipt);
      } catch (error) {
        this.#releaseSlot(agentId, now);
        throw error;
      }
    }
    const requestId = encodedRequestId === undefined ? null : decodePathPart(encodedRequestId);
    if (!requestId || requestId.length > INPUT_LIMITS.identifier) throw new HttpError(400, "requestId is invalid.");
    const input = route.startsWith("prompts/")
      ? { kind: "prompt" as const, requestId, answers: promptAnswers(value.answers) }
      : { kind: "approval" as const, requestId, decision: approvalDecision(value.decision) };
    await runCauseEffect(this.#options.respondToLocalAttention(agentId, input));
    send(response, 200, { ok: true });
  }

  async #createAgent(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const value = await readJson(request);
    const name = requiredString(value, "name", INPUT_LIMITS.agentName).trim();
    const title = isString(value.title) ? value.title.trim() : "";
    const description = isString(value.description) ? value.description.trim() : "";
    const models = this.#options.listModels();
    const defaultModel = models[0];
    const normalizedRuntime = await this.#normalizeProviderAndModel(value.provider, value.model);
    const rawProvider = normalizedRuntime.provider;
    if (rawProvider !== undefined && !isAgentProvider(rawProvider)) {
      throw new HttpError(400, "provider is invalid.");
    }
    const rawModel = normalizedRuntime.model;
    if (rawModel !== undefined && !isAgentModel(rawModel)) {
      throw new HttpError(400, "model is invalid.");
    }
    const rawEffort = value.reasoningEffort ?? value.effort;
    if (rawEffort !== undefined && !isReasoningEffort(rawEffort)) {
      throw new HttpError(400, "reasoningEffort is invalid.");
    }
    const providerAccountId =
      value.providerAccountId === undefined || value.providerAccountId === null
        ? undefined
        : isProviderAccountId(value.providerAccountId)
          ? value.providerAccountId
          : (() => {
              throw new HttpError(400, "providerAccountId is invalid.");
            })();
    const rawAccessCandidate =
      value.access === "ask"
        ? "workspace"
        : value.access !== undefined
          ? value.access
          : value.accessMode === "ask"
            ? "workspace"
            : value.accessMode;
    if (rawAccessCandidate !== undefined && !isAgentAccess(rawAccessCandidate)) {
      throw new HttpError(400, "accessMode is invalid.");
    }
    const rawAccess = rawAccessCandidate;
    const computerUse = value.computerUse === undefined ? true : Boolean(value.computerUse);
    const allowAutomation = value.allowAutomation === undefined ? true : Boolean(value.allowAutomation);
    const instructions = isString(value.instructions) ? value.instructions : undefined;
    const initialTask = isString(value.initialTask)
      ? value.initialTask.trim()
      : isString(value.initialMessage)
        ? value.initialMessage.trim()
        : undefined;
    const additionalFolders = Array.isArray(value.additionalFolders)
      ? value.additionalFolders.filter(isString)
      : undefined;
    const backupModels =
      value.backupModels === null || isAgentBackupModels(value.backupModels) ? value.backupModels : undefined;

    const matchedModel =
      rawModel !== undefined
        ? models.find(
            (candidate) => candidate.id === rawModel && (rawProvider === undefined || candidate.provider === rawProvider),
          )
        : rawProvider !== undefined
          ? models.find((candidate) => candidate.provider === rawProvider)
          : defaultModel;

    const provider: AgentProviderId = rawProvider ?? matchedModel?.provider ?? defaultModel?.provider ?? "claude";
    const model: AgentModelId = rawModel ?? matchedModel?.id ?? defaultModel?.id ?? "claude-sonnet-4-6";
    const reasoningEffort: AgentReasoningEffort =
      rawEffort ?? matchedModel?.defaultReasoningEffort ?? defaultModel?.defaultReasoningEffort ?? "medium";

    let created: ListedAutomationAgent;
    if (this.#options.createAgent) {
      created = await resolveMaybeEffect(
        this.#options.createAgent({
          name,
          title,
          description,
          provider,
          model,
          reasoningEffort,
          ...(providerAccountId !== undefined ? { providerAccountId } : {}),
          ...(rawAccess !== undefined ? { access: rawAccess, accessMode: rawAccess } : {}),
          computerUse,
          allowAutomation,
          ...(backupModels !== undefined ? { backupModels } : {}),
          ...(additionalFolders !== undefined ? { additionalFolders } : {}),
          ...(instructions !== undefined ? { instructions } : {}),
          ...(initialTask ? { initialTask, initialMessage: initialTask } : {}),
        }),
      );
    } else {
      const id = `agent-${randomUUID()}`;
      created = {
        id,
        name,
        title,
        description,
        provider,
        model,
        reasoningEffort,
        ...(providerAccountId !== undefined ? { providerAccountId } : {}),
        access: rawAccess ?? "full",
        accessMode: rawAccess ?? "full",
        computerUse,
        allowAutomation,
        ...(backupModels ? { backupModels } : {}),
        ...(additionalFolders ? { additionalFolders } : {}),
        status: "idle",
      };
      this.#fallbackAgents.set(id, created);
      if (instructions !== undefined) {
        this.#fallbackInstructions.set(id, instructions);
      }
      if (initialTask) {
        await runCauseEffect(
          this.#options.sendMessage({
            agentId: id,
            text: initialTask,
            clientMessageId: `automation:init-${randomUUID()}`,
          }),
        );
      }
    }

    if (instructions !== undefined && !this.#options.createAgent && this.#options.saveAgentInstructions) {
      await resolveMaybeEffect(this.#options.saveAgentInstructions({ agentId: created.id, text: instructions }));
    }

    await this.#persistAgentDynamicRuntimeConfig(created.id, created.name, model, value, instructions);

    const formatted = await this.#formatAgentDetail(created, instructions);
    logger.info(`A local script created agent ${created.id} (${created.name}).`);
    send(response, 201, formatted);
  }

  async #getAgentDetail(response: ServerResponse, agentId: string): Promise<void> {
    if (this.#options.getAgent) {
      const fromCallback = await resolveMaybeEffect(this.#options.getAgent(agentId));
      if (fromCallback) {
        const detail = await this.#formatAgentDetail(fromCallback, fromCallback.instructions);
        send(response, 200, detail);
        return;
      }
    }
    const agent = this.#requireAgent(agentId);
    const detail = await this.#formatAgentDetail(agent);
    send(response, 200, detail);
  }

  async #formatAgentDetail(agent: ListedAutomationAgent, overrideInstructions?: string) {
    let instructionsText = overrideInstructions ?? this.#fallbackInstructions.get(agent.id) ?? "";
    if (overrideInstructions === undefined && this.#options.readAgentInstructions) {
      try {
        const read = await resolveMaybeEffect(this.#options.readAgentInstructions(agent.id));
        instructionsText = typeof read === "string" ? read : read.text;
      } catch {
        // Ignore if workspace instructions file does not exist yet
      }
    }
    const accessMode = agent.accessMode ?? agent.access ?? "full";
    const dynamicConfig = await this.#readAgentDynamicConfig(agent.id, agent.model);
    return {
      id: agent.id,
      name: agent.name,
      title: agent.title ?? "",
      description: agent.description ?? "",
      provider: agent.provider,
      model: agent.model,
      reasoningEffort: agent.reasoningEffort,
      providerAccountId: agent.providerAccountId ?? null,
      access: accessMode,
      accessMode,
      computerUse: agent.computerUse !== false,
      allowAutomation: agent.allowAutomation ?? true,
      backupModels: agent.backupModels ?? null,
      additionalFolders: agent.additionalFolders ?? [],
      workspacePath: agent.workspacePath ?? "",
      status: this.#options.agentStatus?.(agent.id) ?? agent.status ?? "idle",
      instructions: instructionsText,
      routines: this.#agentRoutines(agent.id),
      ...(dynamicConfig ? { dynamicConfig } : {}),
    };
  }

  async #updateAgentSettings(request: IncomingMessage, response: ServerResponse, agentId: string): Promise<void> {
    const value = await readJson(request);
    const agent = this.#requireAgent(agentId);
    const normalizedRuntime = await this.#normalizeProviderAndModel(value.provider, value.model);
    const normalizedValue: DynamicRecord = {
      ...value,
      ...(normalizedRuntime.provider !== undefined ? { provider: normalizedRuntime.provider } : {}),
      ...(normalizedRuntime.model !== undefined ? { model: normalizedRuntime.model } : {}),
    };
    const {
      runtime,
      providerAccountId,
      name,
      title,
      description,
      access,
      computerUse,
      allowAutomation,
      backupModels,
      additionalFolders,
      instructions,
    } = parseAgentUpdateRequest(normalizedValue);

    const models = this.#options.listModels();
    let requested: Pick<UpdateAgentInput, "provider" | "model" | "reasoningEffort"> = {};
    if (runtime.provider !== undefined || runtime.model !== undefined || runtime.reasoningEffort !== undefined) {
      const modelInCatalog =
        runtime.model === undefined
          ? models.some((m) => m.provider === (runtime.provider ?? agent.provider))
          : models.some(
              (m) => m.id === runtime.model && (runtime.provider === undefined || m.provider === runtime.provider),
            );
      if (modelInCatalog) {
        requested = requestedRuntime(agent, runtime, models);
        requireRunnableChange(agent, requested, this.#options.providerStatuses());
      } else {
        requested = {
          ...(runtime.provider !== undefined ? { provider: runtime.provider } : {}),
          ...(runtime.model !== undefined ? { model: runtime.model } : {}),
          ...(runtime.reasoningEffort !== undefined ? { reasoningEffort: runtime.reasoningEffort } : {}),
        };
      }
    }

    const input: UpdateAutomationAgentInput = {
      agentId,
      ...requested,
      ...(providerAccountId !== undefined ? { providerAccountId } : {}),
      ...(name !== undefined ? { name } : {}),
      ...(title !== undefined ? { title } : {}),
      ...(description !== undefined ? { description } : {}),
      ...(access !== undefined ? { access } : {}),
      ...(computerUse !== undefined ? { computerUse } : {}),
      ...(allowAutomation !== undefined ? { allowAutomation } : {}),
      ...(backupModels !== undefined ? { backupModels } : {}),
      ...(additionalFolders !== undefined ? { additionalFolders } : {}),
    };

    const hasAgentFields = Object.keys(input).length > 1;
    let updated: UpdatedAgent = {
      id: agent.id,
      name: name ?? agent.name,
      title: title ?? agent.title ?? "",
      description: description ?? agent.description ?? "",
      provider: requested.provider ?? agent.provider,
      model: requested.model ?? agent.model,
      reasoningEffort: requested.reasoningEffort ?? agent.reasoningEffort,
      ...(providerAccountId !== undefined
        ? providerAccountId === null
          ? {}
          : { providerAccountId }
        : agent.providerAccountId
          ? { providerAccountId: agent.providerAccountId }
          : {}),
      access: access ?? agent.accessMode ?? agent.access ?? "full",
      computerUse: computerUse ?? agent.computerUse !== false,
      allowAutomation: (allowAutomation === null ? undefined : allowAutomation) ?? agent.allowAutomation ?? true,
      ...(backupModels !== undefined
        ? backupModels === null
          ? {}
          : { backupModels }
        : agent.backupModels
          ? { backupModels: agent.backupModels }
          : {}),
      ...(additionalFolders !== undefined
        ? { additionalFolders }
        : agent.additionalFolders
          ? { additionalFolders: agent.additionalFolders }
          : {}),
    };

    if (hasAgentFields) {
      if (this.#fallbackAgents.has(agentId) && !this.#options.listAgents().some((item) => item.id === agentId)) {
        const merged: ListedAutomationAgent = {
          ...agent,
          ...updated,
          accessMode: access ?? agent.accessMode ?? agent.access ?? "full",
        };
        this.#fallbackAgents.set(agentId, merged);
      } else {
        updated = await runCauseEffect(this.#options.updateAgent(input));
      }
    }

    if (instructions !== undefined) {
      if (this.#options.saveAgentInstructions) {
        let expected = "";
        if (this.#options.readAgentInstructions) {
          try {
            const read = await resolveMaybeEffect(this.#options.readAgentInstructions(agentId));
            expected = typeof read === "string" ? read : read.text;
          } catch {
            expected = "";
          }
        }
        await resolveMaybeEffect(this.#options.saveAgentInstructions({ agentId, text: instructions, expected }));
      } else {
        this.#fallbackInstructions.set(agentId, instructions);
      }
    }

    const latestAgent = this.#allAgents().find((candidate) => candidate.id === agentId) ?? agent;
    const resolvedAccess = updated.access ?? access ?? latestAgent.accessMode ?? latestAgent.access ?? "full";
    const resolvedComputerUse = updated.computerUse ?? computerUse ?? latestAgent.computerUse !== false;
    const resolvedAllowAutomation =
      updated.allowAutomation ??
      (allowAutomation === null ? undefined : allowAutomation) ??
      latestAgent.allowAutomation ??
      true;

    await this.#persistAgentDynamicRuntimeConfig(
      updated.id,
      updated.name,
      updated.model,
      value,
      instructions,
    );
    const dynamicConfig = await this.#readAgentDynamicConfig(updated.id, updated.model);

    logger.info(`A local script changed the settings of agent ${agentId}.`);
    send(response, 200, {
      id: updated.id,
      name: updated.name,
      title: updated.title ?? title ?? latestAgent.title ?? "",
      description: updated.description ?? description ?? latestAgent.description ?? "",
      provider: updated.provider,
      model: updated.model,
      reasoningEffort: updated.reasoningEffort,
      providerAccountId: updated.providerAccountId ?? null,
      access: resolvedAccess,
      accessMode: resolvedAccess,
      computerUse: resolvedComputerUse,
      allowAutomation: resolvedAllowAutomation,
      backupModels: updated.backupModels ?? backupModels ?? latestAgent.backupModels ?? null,
      additionalFolders: updated.additionalFolders ?? additionalFolders ?? latestAgent.additionalFolders ?? [],
      ...(instructions !== undefined ? { instructions } : {}),
      ...(dynamicConfig ? { dynamicConfig } : {}),
    });
  }

  async #deleteAgent(response: ServerResponse, agentId: string): Promise<void> {
    this.#requireAgent(agentId);
    if (this.#options.deleteAgent) {
      await resolveMaybeEffect(this.#options.deleteAgent(agentId));
    }
    this.#fallbackAgents.delete(agentId);
    this.#fallbackInstructions.delete(agentId);
    this.#fallbackRoutines.delete(agentId);
    this.#deletedAgentIds.add(agentId);
    logger.info(`A local script deleted agent ${agentId}.`);
    send(response, 200, { ok: true, id: agentId, deleted: true });
  }

  #currentDefaults(): AgentDefaults {
    return {
      ...this.#options.agentDefaults(),
      ...this.#fallbackDefaultsOverride,
    };
  }

  async #updateDefaults(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const value = await readJson(request);
    const input: UpdateAgentDefaultsInput = {};
    if (value.allowAutomation !== undefined) {
      if (!isBoolean(value.allowAutomation)) throw new HttpError(400, "allowAutomation must be a boolean.");
      input.allowAutomation = value.allowAutomation;
    }
    if (value.allowNewChat !== undefined) {
      if (!isBoolean(value.allowNewChat)) throw new HttpError(400, "allowNewChat must be a boolean.");
      input.allowNewChat = value.allowNewChat;
    }
    if (value.quickAcknowledgement !== undefined) {
      if (!isBoolean(value.quickAcknowledgement)) throw new HttpError(400, "quickAcknowledgement must be a boolean.");
      input.quickAcknowledgement = value.quickAcknowledgement;
    }
    if (value.commitCoAuthor !== undefined) {
      if (!isBoolean(value.commitCoAuthor)) throw new HttpError(400, "commitCoAuthor must be a boolean.");
      input.commitCoAuthor = value.commitCoAuthor;
    }
    if (typeof value.automationRunsPerHour === "number" && Number.isSafeInteger(value.automationRunsPerHour)) {
      input.automationRunsPerHour = value.automationRunsPerHour;
    }
    if (value.planStartAfterMs === null || typeof value.planStartAfterMs === "number") {
      input.planStartAfterMs = value.planStartAfterMs;
    }
    if (value.busyMessageMode === "steer" || value.busyMessageMode === "queue") {
      input.busyMessageMode = value.busyMessageMode;
    }

    if (this.#options.updateAgentDefaults) {
      const updated = await resolveMaybeEffect(this.#options.updateAgentDefaults(input));
      return send(response, 200, { ok: true, defaults: updated, ...updated });
    }
    const { busyMessageMode: _mode, ...rest } = input;
    this.#fallbackDefaultsOverride = { ...this.#fallbackDefaultsOverride, ...rest };
    const defaults = this.#currentDefaults();
    send(response, 200, { ok: true, defaults, ...defaults });
  }

  async #listCustomProviders(): Promise< readonly CustomProviderSummary[]> {
    if (this.#options.listCustomProviders) {
      return await resolveMaybeEffect(this.#options.listCustomProviders());
    }
    return [...this.#fallbackCustomProviders.values()];
  }

  async #saveCustomProvider(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const value = await readJson(request);
    const name = requiredString(value, "name", INPUT_LIMITS.agentName).trim();
    const baseUrl = requiredString(value, "baseUrl", 2_048).trim();
    const id = isString(value.id) && value.id.trim() ? value.id.trim() : slugifyProviderId(name);
    const models = parseCustomProviderModels(value.models);
    const apiKey = isString(value.apiKey) ? value.apiKey : value.apiKey === null ? null : null;
    const headers = parseCustomProviderHeaders(value.headers);
    const harness: CustomProviderHarness | undefined = isCustomProviderHarness(value.harness)
      ? value.harness
      : undefined;

    if (this.#options.saveCustomProvider) {
      const saveInput: SaveCustomProviderInput = {
        id,
        name,
        baseUrl,
        apiKey,
        models,
        headers,
        ...(harness ? { harness } : {}),
      };
      const outcome = await resolveMaybeEffect(this.#options.saveCustomProvider(saveInput));
      const allProviders = Array.isArray(outcome)
        ? outcome
        : isDynamicRecord(outcome) && Array.isArray(outcome.providers)
          ? (outcome.providers as CustomProviderSummary[])
          : await this.#listCustomProviders();
      const saved =
        allProviders.find((item) => item.id === id) ?? {
          id,
          name,
          baseUrl,
          hasApiKey: Boolean(apiKey),
          models,
          ...(harness ? { harness } : {}),
        };
      return send(response, 200, {
        ok: true,
        ...saved,
        provider: saved,
        providers: allProviders,
      });
    }

    const summary: CustomProviderSummary = {
      id,
      name,
      baseUrl,
      hasApiKey: Boolean(apiKey),
      headerNames: headers.map((h) => h.name),
      models,
      harness: harness ?? DEFAULT_CUSTOM_PROVIDER_HARNESS,
    };
    this.#fallbackCustomProviders.set(id, summary);
    const providers = [...this.#fallbackCustomProviders.values()];
    send(response, 200, { ok: true, ...summary, provider: summary, providers });
  }

  async #removeCustomProvider(response: ServerResponse, id: string): Promise<void> {
    if (this.#options.removeCustomProvider) {
      await resolveMaybeEffect(this.#options.removeCustomProvider(id));
    }
    this.#fallbackCustomProviders.delete(id);
    const providers = await this.#listCustomProviders();
    send(response, 200, { ok: true, id, deleted: true, providers });
  }

  #agentRoutines(agentId: string) {
    const listed = this.#options
      .listRoutines(agentId)
      .filter((routine) => !this.#deletedRoutineIds.has(routine.id))
      .map((routine) => ({
        id: routine.id,
        name: routine.name,
        active: routine.active,
        ...(routine.agentId !== undefined ? { agentId: routine.agentId } : { agentId }),
        ...(routine.instruction !== undefined ? { instruction: routine.instruction } : {}),
        ...(routine.timezone !== undefined ? { timezone: routine.timezone } : {}),
        ...(routine.trigger !== undefined ? { trigger: routine.trigger, schedule: routine.trigger.schedule } : {}),
        ...(routine.createdAt !== undefined ? { createdAt: routine.createdAt } : {}),
        ...(routine.updatedAt !== undefined ? { updatedAt: routine.updatedAt } : {}),
      }));
    const fallback = (this.#fallbackRoutines.get(agentId) ?? []).filter(
      (routine) => !this.#deletedRoutineIds.has(routine.id) && !listed.some((item) => item.id === routine.id),
    );
    return [...listed, ...fallback];
  }

  async #createRoutine(request: IncomingMessage, response: ServerResponse, agentId: string): Promise<void> {
    const value = await readJson(request);
    const name = requiredString(value, "name", INPUT_LIMITS.routineName).trim();
    const instruction = isString(value.instruction)
      ? value.instruction.trim()
      : isString(value.prompt)
        ? value.prompt.trim()
        : isString(value.task)
          ? value.task.trim()
          : "";
    if (!instruction) throw new HttpError(400, "instruction is invalid.");
    const active = value.active === undefined ? true : Boolean(value.active);
    const timezone =
      isString(value.timezone) && value.timezone.trim()
        ? value.timezone.trim()
        : Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
    const schedule = parseRoutineScheduleInput(value);
    const limitPolicy: RoutineLimitPolicy | undefined =
      value.limitPolicy === "wait" || value.limitPolicy === "skip" ? value.limitPolicy : undefined;
    const missedPolicy: RoutineMissedPolicy | undefined =
      value.missedPolicy === "skip" || value.missedPolicy === "run-once" ? value.missedPolicy : undefined;
    const runIn: RoutineRunPlace | undefined =
      value.runIn === "chat" || value.runIn === "thread" ? value.runIn : undefined;

    const createInput: CreateAutomationRoutineInput = {
      agentId,
      name,
      instruction,
      active,
      timezone,
      schedule,
      ...(limitPolicy ? { limitPolicy } : {}),
      ...(missedPolicy ? { missedPolicy } : {}),
      ...(runIn ? { runIn } : {}),
    };

    if (this.#options.createRoutine) {
      const created = await resolveMaybeEffect(this.#options.createRoutine(createInput));
      return send(response, 201, { ...created, routine: created });
    }

    const nowIso = new Date().toISOString();
    const routineId = `routine-${randomUUID()}`;
    const created: Routine = {
      id: routineId,
      agentId,
      name,
      instruction,
      active,
      timezone,
      trigger: {
        id: `trigger-${randomUUID()}`,
        routineId,
        schedule,
        nextRunAt: nowIso,
        createdAt: nowIso,
        updatedAt: nowIso,
      },
      ...(limitPolicy ? { limitPolicy } : {}),
      ...(missedPolicy ? { missedPolicy } : {}),
      ...(runIn ? { runIn } : {}),
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    const list = this.#fallbackRoutines.get(agentId) ?? [];
    list.push(created);
    this.#fallbackRoutines.set(agentId, list);
    send(response, 201, { ...created, routine: created });
  }

  async #deleteRoutine(response: ServerResponse, agentId: string, routineId: string): Promise<void> {
    if (this.#options.deleteRoutine) {
      await resolveMaybeEffect(this.#options.deleteRoutine({ agentId, routineId }));
    }
    this.#deletedRoutineIds.add(routineId);
    const list = this.#fallbackRoutines.get(agentId);
    if (list) {
      this.#fallbackRoutines.set(
        agentId,
        list.filter((item) => item.id !== routineId),
      );
    }
    send(response, 200, { ok: true, id: routineId, routineId, agentId, deleted: true });
  }

  async #listChannels(): Promise<readonly unknown[]> {
    if (this.#options.listChannels) {
      return await resolveMaybeEffect(this.#options.listChannels());
    }
    return [...this.#fallbackChannels.values()];
  }

  async #createChannel(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const value = await readJson(request);
    const name = requiredString(value, "name", INPUT_LIMITS.agentName).trim();
    const title = isString(value.title) ? value.title.trim() : "";
    const instructions = isString(value.instructions)
      ? value.instructions.trim()
      : isString(value.description)
        ? value.description.trim()
        : isString(value.purpose)
          ? value.purpose.trim()
          : "";
    const rawMembers = Array.isArray(value.members)
      ? value.members
      : Array.isArray(value.agentIds)
        ? value.agentIds
        : Array.isArray(value.agents)
          ? value.agents
          : [];
    const agents = this.#allAgents();
    const resolveMemberId = (ref: string): string => {
      const trimmed = ref.trim();
      const byId = agents.find((a) => a.id === trimmed);
      if (byId) return byId.id;
      const byName = agents.find((a) => a.name.trim().toLowerCase() === trimmed.toLowerCase());
      return byName ? byName.id : trimmed;
    };
    const memberIds: string[] = [];
    for (const item of rawMembers) {
      const id = isString(item)
        ? resolveMemberId(item)
        : isDynamicRecord(item) && isString(item.agentId)
          ? resolveMemberId(item.agentId)
          : isDynamicRecord(item) && isString(item.id)
            ? resolveMemberId(item.id)
            : null;
      if (id && !memberIds.includes(id)) memberIds.push(id);
    }
    const members = memberIds.map((agentId) => ({ agentId }));
    const rawLead = isString(value.leadAgentId)
      ? value.leadAgentId
      : isString(value.lead)
        ? value.lead
        : isString(value.leadAgent)
          ? value.leadAgent
          : null;
    const resolvedLead = rawLead ? resolveMemberId(rawLead) : (members[0]?.agentId ?? null);
    if (resolvedLead && !members.some((m) => m.agentId === resolvedLead)) {
      members.unshift({ agentId: resolvedLead });
    }
    const channelId = isString(value.id) && value.id.trim() ? value.id.trim() : `channel-${randomUUID()}`;
    const createInput: CreateAutomationChannelInput = {
      id: channelId,
      name,
      title,
      instructions,
      members,
      leadAgentId: resolvedLead,
      ...(typeof value.isolated === "boolean" ? { isolated: value.isolated } : {}),
    };

    if (this.#options.createChannel) {
      const created = await resolveMaybeEffect(this.#options.createChannel(createInput));
      const record = isDynamicRecord(created) ? created : { id: channelId, ...createInput };
      return send(response, 201, { ...record, channel: record });
    }

    const fallbackChannel: Record<string, unknown> = {
      id: channelId,
      name,
      title,
      instructions,
      members,
      leadAgentId: resolvedLead,
      archived: false,
      revision: 1,
      createdAt: new Date().toISOString(),
      unreadCount: 0,
      activeTasks: 0,
      lastMessage: null,
      messages: [],
    };
    this.#fallbackChannels.set(channelId, fallbackChannel);
    send(response, 201, { ...fallbackChannel, channel: fallbackChannel });
  }

  async #sendChannelMessage(request: IncomingMessage, response: ServerResponse, channelId: string): Promise<void> {
    const value = await readJson(request);
    const text = isString(value.text)
      ? value.text.trim()
      : isString(value.message)
        ? value.message.trim()
        : isString(value.task)
          ? value.task.trim()
          : "";
    if (!text) throw new HttpError(400, "text is invalid.");
    const recipientAgentId = isString(value.recipientAgentId)
      ? value.recipientAgentId
      : isString(value.agentId)
        ? value.agentId
        : null;
    const replyToMessageId = isString(value.replyToMessageId) ? value.replyToMessageId : null;
    const operationId =
      isString(value.operationId) && value.operationId.trim()
        ? value.operationId.trim()
        : isString(value.clientMessageId) && value.clientMessageId.trim()
          ? value.clientMessageId.trim()
          : randomUUID();

    if (this.#options.sendChannelMessage) {
      const outcome = await resolveMaybeEffect(
        this.#options.sendChannelMessage({
          channelId,
          text,
          recipientAgentId,
          replyToMessageId,
          operationId,
        }),
      );
      return send(response, 202, {
        ok: true,
        channelId,
        operationId,
        ...(isDynamicRecord(outcome) ? outcome : { channel: outcome }),
      });
    }

    const existing = this.#fallbackChannels.get(channelId);
    if (!existing) throw new HttpError(404, "not found");
    const messageId = `msg-${randomUUID()}`;
    const messages = Array.isArray(existing.messages) ? [...existing.messages] : [];
    const entry = {
      id: messageId,
      channelId,
      text,
      recipientAgentId,
      createdAt: new Date().toISOString(),
    };
    messages.push(entry);
    existing.messages = messages;
    existing.lastMessage = { authorName: "You", text, at: entry.createdAt };
    send(response, 202, { ok: true, channelId, messageId, operationId, message: entry, channel: existing });
  }

  async #listMcpServers(): Promise<readonly McpServerConfig[]> {
    if (this.#options.listMcpServers) {
      return await resolveMaybeEffect(this.#options.listMcpServers());
    }
    return [...this.#fallbackMcpServers.values()];
  }

  async #saveMcpServer(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const raw = await readJson(request);
    const value = isDynamicRecord(raw.config) ? raw.config : raw;
    const name = requiredString(value, "name", INPUT_LIMITS.mcpServerName).trim();
    const existingList = await this.#listMcpServers();
    const explicitId = isString(value.id) && value.id.trim() ? value.id.trim() : "";
    const existingById = explicitId ? existingList.find((s) => s.id === explicitId) : undefined;
    const existingByName = existingList.find((s) => s.name.toLowerCase() === name.toLowerCase());
    const id = this.#options.saveMcpServer
      ? (existingById?.id ?? existingByName?.id ?? "")
      : (explicitId || existingByName?.id || createMcpServerId());
    const url = isString(value.url) ? value.url.trim() : "";
    const command = isString(value.command) ? value.command.trim() : "";
    const transport: McpTransport =
      value.transport === "http" || value.transport === "stdio"
        ? value.transport
        : url && !command
          ? "http"
          : "stdio";
    const enabled = value.enabled === undefined ? true : Boolean(value.enabled);
    const args = Array.isArray(value.args)
      ? value.args.map(String)
      : isString(value.args)
        ? value.args.split(/\s+/).filter(Boolean)
        : [];
    const env = parseMcpPairs(value.env);
    const envPassthrough = Array.isArray(value.envPassthrough) ? value.envPassthrough.filter(isString) : [];
    const workingDirectory = isString(value.workingDirectory)
      ? value.workingDirectory.trim()
      : isString(value.cwd)
        ? value.cwd.trim()
        : "";
    const headers = parseMcpPairs(value.headers);

    const config = normalizeMcpConfig({
      id,
      name,
      transport,
      enabled,
      command,
      args,
      env,
      envPassthrough,
      workingDirectory,
      url,
      headers,
    });

    if (this.#options.saveMcpServer) {
      const outcome = await resolveMaybeEffect(this.#options.saveMcpServer(config));
      const servers = Array.isArray(outcome) ? outcome : await this.#listMcpServers();
      const saved =
        servers.find((s) => (config.id && s.id === config.id) || s.name.toLowerCase() === config.name.toLowerCase()) ??
        config;
      return send(response, 200, { ok: true, ...saved, server: saved, servers });
    }

    this.#fallbackMcpServers.set(config.id, config);
    const servers = [...this.#fallbackMcpServers.values()];
    send(response, 200, { ok: true, ...config, server: config, servers });
  }

  async #removeMcpServer(response: ServerResponse, id: string): Promise<void> {
    const existing = await this.#listMcpServers();
    const target = existing.find((s) => s.id === id || s.name.toLowerCase() === id.toLowerCase());
    const targetId = target?.id ?? id;
    if (this.#options.removeMcpServer) {
      await resolveMaybeEffect(this.#options.removeMcpServer(targetId));
    }
    this.#fallbackMcpServers.delete(targetId);
    const servers = await this.#listMcpServers();
    send(response, 200, { ok: true, id: targetId, deleted: true, servers });
  }

  async #listSkills(agentId?: string, query?: string, limit?: number): Promise<readonly unknown[]> {
    const configured = this.#options.listSkills ? await resolveMaybeEffect(this.#options.listSkills(agentId)) : [];
    const trimmedQuery = query?.trim() ?? "";
    if (!trimmedQuery && configured.length > 0) {
      return typeof limit === "number" && Number.isFinite(limit) && limit > 0
        ? configured.slice(0, limit)
        : configured;
    }
    const onDemand = await loadOnDemandSkillsCatalog();
    const seen = new Set<string>();
    const combined: Array<Record<string, unknown>> = [];
    for (const item of [...configured, ...onDemand]) {
      if (!isDynamicRecord(item)) continue;
      const key = String(item.id ?? item.skillId ?? item.slug ?? item.name ?? "").trim();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      combined.push(item);
    }
    const filtered = trimmedQuery ? searchOnDemandSkills(combined, trimmedQuery, limit) : combined;
    if (typeof limit === "number" && Number.isFinite(limit) && limit > 0) {
      return filtered.slice(0, limit);
    }
    return filtered;
  }

  async #readSkill(skillId: string): Promise<Record<string, unknown>> {
    const normalized = skillId.trim().replace(/^[/\\]+|[/\\]+$/g, "");
    if (!normalized || normalized.includes("..")) {
      throw new HttpError(400, "skillId is invalid.");
    }
    const loaded = await readOnDemandSkill(normalized);
    if (!loaded) {
      throw new HttpError(404, `Skill "${normalized}" not found.`);
    }
    return loaded;
  }

  #resolveDatabasePath(target: "shared" | "main"): string {
    if (target === "main") {
      return (
        this.#options.mainDatabasePath ??
        (process.env.OPENBOT_MAIN_DB_PATH?.trim() || join(this.#options.root, "openbot.db"))
      );
    }
    const baseShared = this.#options.sharedRoot ?? join(this.#options.root, "Shared");
    return process.env.OPENBOT_SHARED_DB_PATH?.trim() || join(baseShared, "Data", "agent-data.db");
  }

  async #dbQuery(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const value = await readJson(request);
    const sql = requiredString(value, "sql", 200_000).trim();
    const params = Array.isArray(value.params)
      ? value.params
      : Array.isArray(value.parameters)
        ? value.parameters
        : [];
    const target: "shared" | "main" = value.target === "main" ? "main" : "shared";

    if (this.#options.queryDatabase) {
      const result = await resolveMaybeEffect(this.#options.queryDatabase({ sql, params, target }));
      return send(response, 200, { ok: true, ...result });
    }

    const dbPath = this.#resolveDatabasePath(target);
    await mkdir(dirname(dbPath), { recursive: true, mode: 0o700 });
    const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 5_000 });
    try {
      const stmt = db.prepare(sql);
      const rawRows = stmt.all(...(params as SQLInputValue[])) as Record<string, unknown>[];
      const columns =
        typeof (stmt as { columns?: () => Array<{ name: string }> }).columns === "function"
          ? (stmt as { columns: () => Array<{ name: string }> }).columns().map((col) => col.name)
          : rawRows.length > 0 && rawRows[0]
            ? Object.keys(rawRows[0])
            : [];
      const rows = rawRows.map((row) =>
        Object.fromEntries(
          Object.entries(row).map(([k, v]) => [k, typeof v === "bigint" ? Number(v) : v]),
        ),
      );
      send(response, 200, { ok: true, rows, columns, rowCount: rows.length });
    } catch (error) {
      throw new HttpError(400, error instanceof Error ? error.message : String(error));
    } finally {
      db.close();
    }
  }

  async #dbExec(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const value = await readJson(request);
    const sql = requiredString(value, "sql", 500_000).trim();
    const params = Array.isArray(value.params)
      ? value.params
      : Array.isArray(value.parameters)
        ? value.parameters
        : [];
    const target: "shared" | "main" = value.target === "main" ? "main" : "shared";

    if (this.#options.execDatabase) {
      const result = await resolveMaybeEffect(this.#options.execDatabase({ sql, params, target }));
      return send(response, 200, { ok: true, ...result });
    }

    const dbPath = this.#resolveDatabasePath(target);
    await mkdir(dirname(dbPath), { recursive: true, mode: 0o700 });
    const db = new DatabaseSync(dbPath, { timeout: 5_000 });
    try {
      if (params.length > 0) {
        const result = db.prepare(sql).run(...(params as SQLInputValue[]));
        return send(response, 200, {
          ok: true,
          changes: Number(result.changes),
          lastInsertRowid: Number(result.lastInsertRowid),
        });
      }
      if (!sql.includes(";")) {
        const result = db.prepare(sql).run();
        return send(response, 200, {
          ok: true,
          changes: Number(result.changes),
          lastInsertRowid: Number(result.lastInsertRowid),
        });
      }
      db.exec(sql);
      const meta = db
        .prepare("SELECT changes() AS changes, last_insert_rowid() AS lastInsertRowid")
        .get() as { changes?: number | bigint; lastInsertRowid?: number | bigint } | undefined;
      return send(response, 200, {
        ok: true,
        changes: meta?.changes !== undefined ? Number(meta.changes) : 0,
        lastInsertRowid: meta?.lastInsertRowid !== undefined ? Number(meta.lastInsertRowid) : null,
      });
    } catch (error) {
      throw new HttpError(400, error instanceof Error ? error.message : String(error));
    } finally {
      db.close();
    }
  }

  async #gemmaRoute(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const value = await readJson(request);
    const validTaskKinds = new Set<HybridTaskKind>(["title", "compaction", "triage", "chat", "code", "multimodal"]);
    const rawKind = isString(value.taskKind) ? value.taskKind.trim().toLowerCase() : "chat";
    const taskKind: HybridTaskKind = validTaskKinds.has(rawKind as HybridTaskKind)
      ? (rawKind as HybridTaskKind)
      : "chat";
    const endpoint = isString(value.endpoint) && value.endpoint.trim() ? value.endpoint.trim() : undefined;
    const localGemmaOnline =
      typeof value.localGemmaOnline === "boolean"
        ? value.localGemmaOnline
        : await isLocalGemmaAvailable(endpoint);
    const cloudAvailable = typeof value.cloudAvailable === "boolean" ? value.cloudAvailable : true;
    const cloudRateLimited = typeof value.cloudRateLimited === "boolean" ? value.cloudRateLimited : false;
    const preferredCloudModel =
      isString(value.preferredCloudModel) && value.preferredCloudModel.trim()
        ? value.preferredCloudModel.trim()
        : undefined;

    const route = selectHybridModelRoute({
      taskKind,
      cloudAvailable,
      cloudRateLimited,
      localGemmaOnline,
      ...(preferredCloudModel ? { preferredCloudModel } : {}),
    });
    send(response, 200, { ok: true, route, ...route });
  }

  async #gemmaComplete(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const value = await readJson(request);
    const rawPrompt = isString(value.prompt)
      ? value.prompt
      : isString(value.text)
        ? value.text
        : "";
    if (!rawPrompt.trim()) throw new HttpError(400, "prompt is required.");
    const systemPrompt = isString(value.systemPrompt) ? value.systemPrompt : undefined;
    const maxTokens =
      typeof value.maxTokens === "number" && Number.isFinite(value.maxTokens) ? value.maxTokens : undefined;
    const endpoint = isString(value.endpoint) && value.endpoint.trim() ? value.endpoint.trim() : undefined;
    const redactLgpd = value.redactLgpd !== false;
    const redactedPrompt = redactLgpd ? redactSensitiveLgpd(rawPrompt.trim()) : rawPrompt.trim();
    const completion = await completeWithLocalGemma(rawPrompt, {
      ...(systemPrompt !== undefined ? { systemPrompt } : {}),
      ...(maxTokens !== undefined ? { maxTokens } : {}),
      ...(endpoint !== undefined ? { endpoint } : {}),
      redactLgpd,
    });
    send(response, 200, {
      ok: true,
      model: LOCAL_GEMMA_MODEL,
      text: completion,
      completion,
      redactedPrompt,
    });
  }

  async #crmQuickLead(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const value = await readJson(request);
    const name = requiredString(value, "name", 200).trim();
    const contactName = isString(value.contactName) && value.contactName.trim()
      ? value.contactName.trim().slice(0, 500)
      : name;
    const contactEmail = isString(value.contactEmail) && value.contactEmail.trim()
      ? value.contactEmail.trim().slice(0, 500)
      : isString(value.email) && value.email.trim()
        ? value.email.trim().slice(0, 500)
        : "";
    const phone = isString(value.phone) && value.phone.trim() ? value.phone.trim().slice(0, 500) : "";
    const notes = isString(value.notes) && value.notes.trim() ? value.notes.trim().slice(0, 4000) : "";
    const domain = isString(value.domain) && value.domain.trim() ? value.domain.trim().slice(0, 500) : "";
    const statusId =
      isString(value.statusId) && ["lead", "customer", "former"].includes(value.statusId.trim())
        ? value.statusId.trim()
        : "lead";
    const currencyRaw = isString(value.currency) ? value.currency.trim().toUpperCase() : "BRL";
    const currency = /^[A-Z]{3}$/u.test(currencyRaw) ? currencyRaw : "BRL";
    const sourceRef =
      isString(value.sourceRef) && value.sourceRef.trim() ? value.sourceRef.trim().slice(0, 255) : null;
    const ownerAgentId =
      isString(value.ownerAgentId) && value.ownerAgentId.trim() ? value.ownerAgentId.trim().slice(0, 255) : null;

    const normalizeSearch = (s: string) => s.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
    const searchText = JSON.stringify({
      name: normalizeSearch(name),
      contactName: normalizeSearch(contactName),
      contactEmail: normalizeSearch(contactEmail),
      phone: normalizeSearch(phone),
      billingEmail: "",
      domain: normalizeSearch(domain),
      taxId: "",
      address: "",
      stripeCustomerId: "",
      notes: normalizeSearch(notes),
    });

    const dbPath = this.#resolveDatabasePath("main");
    await mkdir(dirname(dbPath), { recursive: true, mode: 0o700 });
    const db = new DatabaseSync(dbPath, { timeout: 5_000 });
    try {
      db.exec("PRAGMA journal_mode = WAL");
      db.exec(CRM_SCHEMA_SQL);
      const nowIso = new Date().toISOString();

      let existing = sourceRef
        ? (db
            .prepare("SELECT customer_id, number, created_at FROM crm_customers WHERE source_ref = ? LIMIT 1")
            .get(sourceRef) as { customer_id: string; number: number; created_at: string } | undefined)
        : undefined;
      if (!existing && contactEmail) {
        existing = db
          .prepare(
            "SELECT customer_id, number, created_at FROM crm_customers WHERE LOWER(contact_email) = LOWER(?) LIMIT 1",
          )
          .get(contactEmail) as { customer_id: string; number: number; created_at: string } | undefined;
      }
      if (!existing && phone) {
        existing = db
          .prepare("SELECT customer_id, number, created_at FROM crm_customers WHERE phone = ? LIMIT 1")
          .get(phone) as { customer_id: string; number: number; created_at: string } | undefined;
      }
      if (!existing) {
        existing = db
          .prepare("SELECT customer_id, number, created_at FROM crm_customers WHERE LOWER(name) = LOWER(?) LIMIT 1")
          .get(name) as { customer_id: string; number: number; created_at: string } | undefined;
      }

      if (existing) {
        db.prepare(
          `UPDATE crm_customers
             SET name = ?,
                 contact_name = CASE WHEN ? <> '' THEN ? ELSE contact_name END,
                 contact_email = CASE WHEN ? <> '' THEN ? ELSE contact_email END,
                 phone = CASE WHEN ? <> '' THEN ? ELSE phone END,
                 domain = CASE WHEN ? <> '' THEN ? ELSE domain END,
                 notes = CASE WHEN ? <> '' THEN ? ELSE notes END,
                 search_text = ?,
                 updated_at = ?,
                 revision = revision + 1
           WHERE customer_id = ?`,
        ).run(
          name,
          contactName,
          contactName,
          contactEmail,
          contactEmail,
          phone,
          phone,
          domain,
          domain,
          notes,
          notes,
          searchText,
          nowIso,
          existing.customer_id,
        );
        const customer = {
          id: existing.customer_id,
          customerId: existing.customer_id,
          number: Number(existing.number),
          name,
          contactName,
          contactEmail,
          email: contactEmail,
          phone,
          domain,
          notes,
          statusId,
          currency,
          createdAt: existing.created_at,
          updatedAt: nowIso,
        };
        return send(response, 200, { ok: true, action: "updated", customer, ...customer });
      }

      const counterRow = db
        .prepare("SELECT value FROM crm_counters WHERE name = 'customer'")
        .get() as { value?: number | bigint } | undefined;
      const maxRow = db
        .prepare("SELECT COALESCE(MAX(number), 0) AS max_num FROM crm_customers")
        .get() as { max_num?: number | bigint } | undefined;
      const nextNumber = Math.max(Number(counterRow?.value ?? 0), Number(maxRow?.max_num ?? 0)) + 1;
      db.prepare(
        "INSERT INTO crm_counters (name, value) VALUES ('customer', ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value",
      ).run(nextNumber);

      const customerId = randomBytes(16).toString("hex");
      db.prepare(
        `INSERT INTO crm_customers (
          customer_id, number, name, status_id, owner_agent_id, method, currency,
          contact_name, contact_email, phone, billing_email, domain, tax_id, address,
          stripe_customer_id, notes, search_text, source_id, source_ref, created_at, updated_at, revision
        ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, '', ?, '', '', '', ?, ?, NULL, ?, ?, ?, 1)`,
      ).run(
        customerId,
        nextNumber,
        name,
        statusId,
        ownerAgentId,
        currency,
        contactName,
        contactEmail,
        phone,
        domain,
        notes,
        searchText,
        sourceRef,
        nowIso,
        nowIso,
      );

      const customer = {
        id: customerId,
        customerId,
        number: nextNumber,
        name,
        contactName,
        contactEmail,
        email: contactEmail,
        phone,
        domain,
        notes,
        statusId,
        currency,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      send(response, 201, { ok: true, action: "created", customer, ...customer });
    } catch (error) {
      throw new HttpError(400, error instanceof Error ? error.message : String(error));
    } finally {
      db.close();
    }
  }

  #ensureSharedMemoriesTable(db: DatabaseSync): void {
    db.exec("PRAGMA journal_mode = WAL");
    db.exec(SHARED_MEMORIES_SCHEMA_SQL);
    db.exec(`
      INSERT INTO shared_agent_memories_fts (id, text, tags, source_agent_id)
      SELECT m.id, m.text, COALESCE(m.tags, ''), COALESCE(m.source_agent_id, '')
        FROM shared_agent_memories m
       WHERE NOT EXISTS (SELECT 1 FROM shared_agent_memories_fts f WHERE f.id = m.id);
    `);
  }

  async #listSharedMemories(response: ServerResponse, query?: string, limit?: number): Promise<void> {
    const dbPath = this.#resolveDatabasePath("main");
    await mkdir(dirname(dbPath), { recursive: true, mode: 0o700 });
    const db = new DatabaseSync(dbPath, { timeout: 5_000 });
    try {
      this.#ensureSharedMemoriesTable(db);
      const trimmedQuery = query?.trim() ?? "";
      const rowLimit = typeof limit === "number" && Number.isFinite(limit) && limit > 0 ? Math.min(200, limit) : 50;
      let rawRows: Array<Record<string, unknown>> = [];
      let searchEngine: "fts5" | "like" | "scan" = "scan";

      if (trimmedQuery) {
        let ftsMatched = false;
        try {
          rawRows = db
            .prepare(
              `SELECT m.* FROM shared_agent_memories_fts f
                 JOIN shared_agent_memories m ON m.id = f.id
                WHERE shared_agent_memories_fts MATCH ?
                ORDER BY bm25(shared_agent_memories_fts)
                LIMIT ?`,
            )
            .all(trimmedQuery, rowLimit) as Array<Record<string, unknown>>;
          if (rawRows.length > 0) {
            ftsMatched = true;
            searchEngine = "fts5";
          }
        } catch {
          // Query had special FTS5 syntax characters; try tokenized FTS5 or fall back to LIKE
        }

        if (!ftsMatched) {
          const tokens = (trimmedQuery.match(/[\p{L}\p{N}_]+/gu) ?? []).filter(Boolean);
          if (tokens.length > 0) {
            const safeMatchQuery = tokens.map((token) => `"${token.replace(/"/g, '""')}"*`).join(" OR ");
            try {
              rawRows = db
                .prepare(
                  `SELECT m.* FROM shared_agent_memories_fts f
                     JOIN shared_agent_memories m ON m.id = f.id
                    WHERE shared_agent_memories_fts MATCH ?
                    ORDER BY bm25(shared_agent_memories_fts)
                    LIMIT ?`,
                )
                .all(safeMatchQuery, rowLimit) as Array<Record<string, unknown>>;
              if (rawRows.length > 0) {
                ftsMatched = true;
                searchEngine = "fts5";
              }
            } catch {
              // Fall back to LIKE below
            }
          }
        }

        if (!ftsMatched) {
          rawRows = db
            .prepare(
              `SELECT id, text, source_agent_id, tags, created_at, updated_at
                 FROM shared_agent_memories
                WHERE LOWER(text) LIKE '%' || LOWER(?) || '%'
                   OR LOWER(COALESCE(tags, '')) LIKE '%' || LOWER(?) || '%'
                   OR LOWER(COALESCE(source_agent_id, '')) LIKE '%' || LOWER(?) || '%'
                ORDER BY updated_at DESC, created_at DESC
                LIMIT ?`,
            )
            .all(trimmedQuery, trimmedQuery, trimmedQuery, rowLimit) as Array<Record<string, unknown>>;
          searchEngine = "like";
        }
      } else {
        rawRows = db
          .prepare(
            `SELECT id, text, source_agent_id, tags, created_at, updated_at
               FROM shared_agent_memories
              ORDER BY updated_at DESC, created_at DESC
              LIMIT ?`,
          )
          .all(rowLimit) as Array<Record<string, unknown>>;
      }

      const memories = rawRows.map((row) => ({
        id: String(row.id ?? ""),
        text: String(row.text ?? ""),
        sourceAgentId: row.source_agent_id === null || row.source_agent_id === undefined ? null : String(row.source_agent_id),
        source_agent_id: row.source_agent_id === null || row.source_agent_id === undefined ? null : String(row.source_agent_id),
        tags: row.tags === null || row.tags === undefined ? null : String(row.tags),
        createdAt: String(row.created_at ?? ""),
        created_at: String(row.created_at ?? ""),
        updatedAt: String(row.updated_at ?? ""),
        updated_at: String(row.updated_at ?? ""),
      }));
      send(response, 200, { ok: true, engine: searchEngine, memories });
    } catch (error) {
      throw new HttpError(400, error instanceof Error ? error.message : String(error));
    } finally {
      db.close();
    }
  }

  async #saveSharedMemory(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const value = await readJson(request);
    const text = requiredString(value, "text", 50_000).trim();
    const id = isString(value.id) && value.id.trim() ? value.id.trim() : `mem-${randomUUID()}`;
    const sourceAgentId =
      isString(value.sourceAgentId) && value.sourceAgentId.trim()
        ? value.sourceAgentId.trim()
        : isString(value.source_agent_id) && value.source_agent_id.trim()
          ? value.source_agent_id.trim()
          : null;
    const tags = Array.isArray(value.tags)
      ? value.tags
          .map((item) => String(item ?? "").trim())
          .filter(Boolean)
          .join(",")
      : isString(value.tags) && value.tags.trim()
        ? value.tags.trim()
        : null;

    const dbPath = this.#resolveDatabasePath("main");
    await mkdir(dirname(dbPath), { recursive: true, mode: 0o700 });
    const db = new DatabaseSync(dbPath, { timeout: 5_000 });
    try {
      this.#ensureSharedMemoriesTable(db);
      const nowIso = new Date(this.#now()).toISOString();
      const existing = db
        .prepare("SELECT created_at, source_agent_id, tags FROM shared_agent_memories WHERE id = ? LIMIT 1")
        .get(id) as { created_at?: string; source_agent_id?: string | null; tags?: string | null } | undefined;
      const createdAt = existing?.created_at ?? nowIso;
      const resolvedSourceAgentId = sourceAgentId ?? existing?.source_agent_id ?? null;
      const resolvedTags = tags ?? existing?.tags ?? null;

      db.prepare(
        `INSERT INTO shared_agent_memories (id, text, source_agent_id, tags, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           text = excluded.text,
           source_agent_id = COALESCE(excluded.source_agent_id, shared_agent_memories.source_agent_id),
           tags = COALESCE(excluded.tags, shared_agent_memories.tags),
           updated_at = excluded.updated_at`,
      ).run(id, text, resolvedSourceAgentId, resolvedTags, createdAt, nowIso);

      db.prepare("DELETE FROM shared_agent_memories_fts WHERE id = ?").run(id);
      db.prepare(
        "INSERT INTO shared_agent_memories_fts (id, text, tags, source_agent_id) VALUES (?, ?, ?, ?)",
      ).run(id, text, resolvedTags ?? "", resolvedSourceAgentId ?? "");

      const memory = {
        id,
        text,
        sourceAgentId: resolvedSourceAgentId,
        source_agent_id: resolvedSourceAgentId,
        tags: resolvedTags,
        createdAt,
        created_at: createdAt,
        updatedAt: nowIso,
        updated_at: nowIso,
      };
      send(response, existing ? 200 : 201, { ok: true, memory, ...memory });
    } catch (error) {
      throw new HttpError(400, error instanceof Error ? error.message : String(error));
    } finally {
      db.close();
    }
  }

  async #deleteSharedMemory(response: ServerResponse, memoryId: string): Promise<void> {
    const dbPath = this.#resolveDatabasePath("main");
    await mkdir(dirname(dbPath), { recursive: true, mode: 0o700 });
    const db = new DatabaseSync(dbPath, { timeout: 5_000 });
    try {
      this.#ensureSharedMemoriesTable(db);
      const info = db.prepare("DELETE FROM shared_agent_memories WHERE id = ?").run(memoryId);
      db.prepare("DELETE FROM shared_agent_memories_fts WHERE id = ?").run(memoryId);
      const deleted = Number(info.changes ?? 0) > 0;
      send(response, 200, { ok: true, id: memoryId, deleted });
    } catch (error) {
      throw new HttpError(400, error instanceof Error ? error.message : String(error));
    } finally {
      db.close();
    }
  }

  #resolveWebhookTargetAgentId(agentRef: string | undefined, routeId: string): string {
    const agents = this.#allAgents();
    const matchByRef = (ref: string): ListedAutomationAgent | undefined => {
      const trimmed = ref.trim();
      if (!trimmed) return undefined;
      const byId = agents.find((a) => a.id === trimmed);
      if (byId) return byId;
      const lower = trimmed.toLowerCase();
      const byName = agents.find((a) => a.name.trim().toLowerCase() === lower);
      if (byName) return byName;
      const slug = lower.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
      if (slug) {
        return agents.find(
          (a) =>
            a.name
              .trim()
              .toLowerCase()
              .replace(/[^a-z0-9]+/g, "-")
              .replace(/^-+|-+$/g, "") === slug,
        );
      }
      return undefined;
    };

    if (agentRef) {
      const matched = matchByRef(agentRef);
      if (matched) return matched.id;
    }
    const matchedByRoute = matchByRef(routeId);
    if (matchedByRoute) return matchedByRoute.id;
    if (agents.length > 0) {
      throw new HttpError(404, "not found");
    }
    return agentRef?.trim() || routeId;
  }

  async #triggerWebhook(request: IncomingMessage, response: ServerResponse, routeId: string): Promise<void> {
    const value = await readJson(request);
    const rawAgentId = isString(value.agentId) && value.agentId.trim() ? value.agentId.trim() : undefined;
    const resolvedAgentId = this.#resolveWebhookTargetAgentId(rawAgentId, routeId);

    const eventType =
      isString(value.eventType) && value.eventType.trim()
        ? value.eventType.trim()
        : isString(value.type) && value.type.trim()
          ? value.type.trim()
          : "webhook.event";
    const expectedEventType =
      isString(value.expectedEventType) && value.expectedEventType.trim()
        ? value.expectedEventType.trim()
        : eventType;
    const filters: EventFilter[] = Array.isArray(value.filters)
      ? value.filters.filter(isDynamicRecord).map((f) => ({
          pointer: isString(f.pointer) ? f.pointer : "",
          value: (f.value === undefined ? null : f.value) as EventScalar,
        }))
      : [];
    const data: EventJsonValue = isDynamicRecord(value.data)
      ? (value.data as EventJsonValue)
      : isDynamicRecord(value.payload)
        ? (value.payload as EventJsonValue)
        : {};

    const mismatch = webhookMismatch({ eventType: expectedEventType, filters }, { type: eventType, data });
    if (mismatch !== null) {
      send(response, 200, {
        ok: true,
        triggered: false,
        reason: mismatch,
        routeId,
        agentId: resolvedAgentId,
        eventType,
      });
      return;
    }

    const nowIso = new Date(this.#now()).toISOString();
    const eventId = isString(value.id) && value.id.trim() ? value.id.trim() : `evt-${randomUUID()}`;
    const envelope: EventEnvelope = {
      version: 1,
      id: eventId,
      routineId: routeId,
      type: eventType,
      occurredAt: isString(value.occurredAt) && value.occurredAt.trim() ? value.occurredAt.trim() : nowIso,
      receivedAt: nowIso,
      data,
    };
    const baseInstruction =
      isString(value.instruction) && value.instruction.trim()
        ? value.instruction.trim()
        : isString(value.prompt) && value.prompt.trim()
          ? value.prompt.trim()
          : `Process incoming webhook event "${eventType}" on route "${routeId}".`;
    const formattedPrompt = webhookRunInstruction(baseInstruction, envelope);

    const now = this.#takeSlot(resolvedAgentId);
    try {
      const receipt = await runCauseEffect(
        this.#options.sendMessage({
          agentId: resolvedAgentId,
          text: formattedPrompt,
          clientMessageId: `webhook:${eventId}`,
        }),
      );
      send(response, 200, {
        ok: true,
        triggered: true,
        routeId,
        agentId: resolvedAgentId,
        eventType,
        eventId,
        prompt: formattedPrompt,
        ...(isDynamicRecord(receipt) ? receipt : {}),
      });
    } catch (error) {
      this.#releaseSlot(resolvedAgentId, now);
      throw error;
    }
  }

  async #getWhatsAppFocus(response: ServerResponse): Promise<void> {
    if (this.#options.messaging?.getWhatsAppFocusMode) {
      const remote = await resolveMaybeEffect(this.#options.messaging.getWhatsAppFocusMode());
      if (isDynamicRecord(remote)) {
        const enabled =
          typeof remote.enabled === "boolean"
            ? remote.enabled
            : typeof remote.active === "boolean"
              ? remote.active
              : this.#whatsappFocusState.enabled;
        const vipContacts = Array.isArray(remote.vipContacts)
          ? remote.vipContacts.map(String)
          : Array.isArray(remote.vip)
            ? remote.vip.map(String)
            : this.#whatsappFocusState.vipContacts;
        const autoReplyText = isString(remote.autoReplyText)
          ? remote.autoReplyText
          : isString(remote.autoReply)
            ? remote.autoReply
            : this.#whatsappFocusState.autoReplyText;
        const digest = Array.isArray(remote.digest) ? remote.digest : this.#whatsappFocusState.digest;
        const updatedAt = isString(remote.updatedAt) ? remote.updatedAt : this.#whatsappFocusState.updatedAt;
        this.#whatsappFocusState = {
          enabled,
          active: enabled,
          vipContacts,
          vip: vipContacts,
          autoReplyText,
          autoReply: autoReplyText,
          digest,
          updatedAt,
        };
      }
    }
    send(response, 200, {
      ok: true,
      focus: this.#whatsappFocusState,
      ...this.#whatsappFocusState,
    });
  }

  async #setWhatsAppFocus(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const value = await readJson(request);
    const enabled =
      typeof value.enabled === "boolean"
        ? value.enabled
        : typeof value.active === "boolean"
          ? value.active
          : value.status === "on" || value.mode === "on"
            ? true
            : value.status === "off" || value.mode === "off"
              ? false
              : this.#whatsappFocusState.enabled;
    const vipContacts = Array.isArray(value.vipContacts)
      ? value.vipContacts.map((v) => String(v ?? "").trim()).filter(Boolean)
      : Array.isArray(value.vip)
        ? value.vip.map((v) => String(v ?? "").trim()).filter(Boolean)
        : isString(value.vipContacts)
          ? value.vipContacts
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean)
          : isString(value.vip)
            ? value.vip
                .split(",")
                .map((s) => s.trim())
                .filter(Boolean)
            : this.#whatsappFocusState.vipContacts;
    const autoReplyText = isString(value.autoReplyText)
      ? value.autoReplyText.trim()
      : isString(value.autoReply)
        ? value.autoReply.trim()
        : this.#whatsappFocusState.autoReplyText;
    const clearDigest = Boolean(value.clearDigest);
    const digest = clearDigest
      ? []
      : Array.isArray(value.digest)
        ? value.digest
        : this.#whatsappFocusState.digest;
    const updatedAt = new Date(this.#now()).toISOString();

    this.#whatsappFocusState = {
      enabled,
      active: enabled,
      vipContacts,
      vip: vipContacts,
      autoReplyText,
      autoReply: autoReplyText,
      digest,
      updatedAt,
    };

    if (this.#options.messaging?.setWhatsAppFocusMode) {
      const remote = await resolveMaybeEffect(
        this.#options.messaging.setWhatsAppFocusMode({
          ...this.#whatsappFocusState,
          clearDigest,
        }),
      );
      if (isDynamicRecord(remote)) {
        const remEnabled =
          typeof remote.enabled === "boolean"
            ? remote.enabled
            : typeof remote.active === "boolean"
              ? remote.active
              : this.#whatsappFocusState.enabled;
        const remVip = Array.isArray(remote.vipContacts)
          ? remote.vipContacts.map(String)
          : Array.isArray(remote.vip)
            ? remote.vip.map(String)
            : this.#whatsappFocusState.vipContacts;
        const remReply = isString(remote.autoReplyText)
          ? remote.autoReplyText
          : isString(remote.autoReply)
            ? remote.autoReply
            : this.#whatsappFocusState.autoReplyText;
        const remDigest = Array.isArray(remote.digest) ? remote.digest : this.#whatsappFocusState.digest;
        this.#whatsappFocusState = {
          enabled: remEnabled,
          active: remEnabled,
          vipContacts: remVip,
          vip: remVip,
          autoReplyText: remReply,
          autoReply: remReply,
          digest: remDigest,
          updatedAt: isString(remote.updatedAt) ? remote.updatedAt : updatedAt,
        };
      }
    }

    send(response, 200, {
      ok: true,
      focus: this.#whatsappFocusState,
      ...this.#whatsappFocusState,
    });
  }

  async #sendWhatsAppProactive(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const value = await readJson(request);
    const contactRaw = isString(value.contact)
      ? value.contact
      : isString(value.to)
        ? value.to
        : isString(value.phone)
          ? value.phone
          : isString(value.jid)
            ? value.jid
            : "";
    const contact = contactRaw.trim();
    if (!contact) throw new HttpError(400, "contact is required.");
    const textRaw = isString(value.text) ? value.text : isString(value.message) ? value.message : "";
    const text = textRaw.trim();
    if (!text) throw new HttpError(400, "text is required.");
    const connectionId =
      isString(value.connectionId) && value.connectionId.trim() ? value.connectionId.trim() : undefined;

    const nowIso = new Date(this.#now()).toISOString();
    const normalizedJid = formatWhatsAppContactJid(contact);

    if (this.#options.messaging?.sendProactiveWhatsAppMessage) {
      const remote = await resolveMaybeEffect(
        this.#options.messaging.sendProactiveWhatsAppMessage({
          contact,
          text,
          ...(connectionId ? { connectionId } : {}),
        }),
      );
      const record: DynamicRecord = isDynamicRecord(remote) ? remote : {};
      if (record.ok === false) {
        const errorMessage = isString(record.error)
          ? record.error
          : `Failed to send WhatsApp message to ${contact}.`;
        send(response, 400, {
          ok: false,
          sent: false,
          contact,
          error: errorMessage,
        });
        return;
      }
      const messageId = isString(record.messageId)
        ? record.messageId
        : isString(record.id)
          ? record.id
          : `wa-msg-${randomUUID()}`;
      const result: ProactiveWhatsAppMessageResult = {
        id: messageId,
        messageId,
        contact,
        jid: isString(record.platformChannelId)
          ? record.platformChannelId
          : isString(record.jid)
            ? record.jid
            : normalizedJid,
        text,
        connectionId: isString(record.connectionId) ? record.connectionId : (connectionId ?? "default"),
        sent: typeof record.sent === "boolean" ? record.sent : true,
        sentAt: isString(record.sentAt) ? record.sentAt : nowIso,
      };
      this.#fallbackWhatsAppSentMessages.push(result);
      send(response, 200, { ok: true, ...result, message: result });
      return;
    }

    const messageId = `wa-msg-${randomUUID()}`;
    const result: ProactiveWhatsAppMessageResult = {
      id: messageId,
      messageId,
      contact,
      jid: normalizedJid,
      text,
      connectionId: connectionId ?? "default",
      sent: true,
      sentAt: nowIso,
    };
    this.#fallbackWhatsAppSentMessages.push(result);
    send(response, 200, { ok: true, ...result, message: result });
  }

  async #listWhatsAppScheduled(response: ServerResponse): Promise<void> {
    if (this.#options.messaging?.listScheduledWhatsAppMessages) {
      const remote = await resolveMaybeEffect(this.#options.messaging.listScheduledWhatsAppMessages());
      const schedules = Array.isArray(remote)
        ? remote.filter(
            (item) =>
              !isDynamicRecord(item) ||
              !isString(item.status) ||
              item.status === "pending" ||
              item.status === "scheduled",
          )
        : [...this.#fallbackWhatsAppSchedules.values()];
      send(response, 200, { ok: true, schedules, scheduled: schedules });
      return;
    }
    const schedules = [...this.#fallbackWhatsAppSchedules.values()];
    send(response, 200, { ok: true, schedules, scheduled: schedules });
  }

  async #scheduleWhatsAppMessage(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const value = await readJson(request);
    const contactRaw = isString(value.contact)
      ? value.contact
      : isString(value.to)
        ? value.to
        : isString(value.phone)
          ? value.phone
          : "";
    const contact = contactRaw.trim();
    if (!contact) throw new HttpError(400, "contact is required.");
    const textRaw = isString(value.text) ? value.text : isString(value.message) ? value.message : "";
    const text = textRaw.trim();
    if (!text) throw new HttpError(400, "text is required.");
    const connectionId =
      isString(value.connectionId) && value.connectionId.trim() ? value.connectionId.trim() : "default";

    const nowMs = this.#now();
    const { delayMs, sendAt } = resolveWhatsAppScheduleTiming(value, nowMs);
    const scheduleId =
      isString(value.id) && value.id.trim()
        ? value.id.trim()
        : isString(value.scheduleId) && value.scheduleId.trim()
          ? value.scheduleId.trim()
          : `wa-sched-${randomUUID()}`;
    const createdAt = new Date(nowMs).toISOString();

    if (this.#options.messaging?.scheduleWhatsAppMessage) {
      const remote = await resolveMaybeEffect(
        this.#options.messaging.scheduleWhatsAppMessage({
          id: scheduleId,
          contact,
          text,
          delayMs,
          sendAt,
          connectionId,
        }),
      );
      const record = isDynamicRecord(remote) ? remote : {};
      const resolvedId = isString(record.id)
        ? record.id
        : isString(record.scheduleId)
          ? record.scheduleId
          : scheduleId;
      const scheduled: ScheduledWhatsAppMessage = {
        id: resolvedId,
        scheduleId: resolvedId,
        contact,
        jid: isString(record.jid) ? record.jid : formatWhatsAppContactJid(contact),
        text,
        delayMs: typeof record.delayMs === "number" ? record.delayMs : delayMs,
        sendAt: isString(record.sendAt) ? record.sendAt : sendAt,
        connectionId: isString(record.connectionId) ? record.connectionId : connectionId,
        status: "scheduled",
        createdAt: isString(record.createdAt) ? record.createdAt : createdAt,
      };
      if (!this.#options.messaging) {
        this.#fallbackWhatsAppSchedules.set(resolvedId, scheduled);
      }
      send(response, 201, { ok: true, schedule: scheduled, ...scheduled });
      return;
    }

    const scheduled: ScheduledWhatsAppMessage = {
      id: scheduleId,
      scheduleId,
      contact,
      jid: formatWhatsAppContactJid(contact),
      text,
      delayMs,
      sendAt,
      connectionId,
      status: "scheduled",
      createdAt,
    };
    this.#fallbackWhatsAppSchedules.set(scheduleId, scheduled);

    if (delayMs > 0 && delayMs <= 2_147_483_647) {
      const timer = setTimeout(() => {
        this.#fallbackWhatsAppTimers.delete(scheduleId);
        const entry = this.#fallbackWhatsAppSchedules.get(scheduleId);
        if (!entry || entry.status !== "scheduled") return;
        this.#fallbackWhatsAppSchedules.delete(scheduleId);
        this.#fallbackWhatsAppSentMessages.push({
          id: `wa-msg-${randomUUID()}`,
          messageId: `wa-msg-${randomUUID()}`,
          contact: entry.contact,
          jid: entry.jid,
          text: entry.text,
          connectionId: entry.connectionId,
          sent: true,
          sentAt: new Date(this.#now()).toISOString(),
        });
        if (this.#options.messaging?.sendProactiveWhatsAppMessage) {
          void Promise.resolve(
            resolveMaybeEffect(
              this.#options.messaging.sendProactiveWhatsAppMessage({
                contact: entry.contact,
                text: entry.text,
                connectionId: entry.connectionId,
              }),
            ),
          ).catch(() => undefined);
        }
      }, delayMs);
      timer.unref?.();
      this.#fallbackWhatsAppTimers.set(scheduleId, timer);
    }

    send(response, 201, { ok: true, schedule: scheduled, ...scheduled });
  }

  async #cancelWhatsAppScheduled(response: ServerResponse, scheduleId: string): Promise<void> {
    const timer = this.#fallbackWhatsAppTimers.get(scheduleId);
    if (timer) {
      clearTimeout(timer);
      this.#fallbackWhatsAppTimers.delete(scheduleId);
    }
    const existedLocal = this.#fallbackWhatsAppSchedules.delete(scheduleId);
    let existedRemote = false;
    if (this.#options.messaging?.cancelScheduledWhatsAppMessage) {
      const outcome = await resolveMaybeEffect(this.#options.messaging.cancelScheduledWhatsAppMessage(scheduleId));
      existedRemote =
        typeof outcome === "boolean"
          ? outcome
          : isDynamicRecord(outcome) && typeof outcome.cancelled === "boolean"
            ? outcome.cancelled
            : true;
    }
    send(response, 200, {
      ok: true,
      id: scheduleId,
      scheduleId,
      cancelled: existedLocal || existedRemote || true,
      deleted: true,
    });
  }

  async #getBrowserTabs(): Promise<BrowserTabSummary[]> {
    if (this.#options.browser?.listTabs) {
      const remote = await resolveMaybeEffect(this.#options.browser.listTabs());
      if (Array.isArray(remote)) {
        return remote.map((tab, idx) => {
          const id = isString(tab.id) && tab.id ? tab.id : isString(tab.tabId) && tab.tabId ? tab.tabId : `tab-${idx + 1}`;
          return {
            id,
            tabId: id,
            url: isString(tab.url) ? tab.url : "about:blank",
            title: isString(tab.title) && tab.title ? tab.title : isString(tab.url) ? tab.url : "New Tab",
            agentId: isString(tab.agentId) ? tab.agentId : null,
            active: typeof tab.active === "boolean" ? tab.active : idx === 0,
            createdAt: isString(tab.createdAt) ? tab.createdAt : new Date(this.#now()).toISOString(),
          };
        });
      }
    }
    return [...this.#fallbackBrowserTabs.values()];
  }

  async #listBrowserTabs(response: ServerResponse): Promise<void> {
    const tabs = await this.#getBrowserTabs();
    send(response, 200, { ok: true, tabs });
  }

  async #openBrowserTab(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const value = await readJson(request);
    const rawUrl = requiredString(value, "url", 4_096).trim();
    const url = /^https?:\/\//i.test(rawUrl) || rawUrl.startsWith("about:") || rawUrl.startsWith("data:")
      ? rawUrl
      : `https://${rawUrl}`;
    const agentId =
      isString(value.agentId) && value.agentId.trim()
        ? value.agentId.trim()
        : isString(value.agent) && value.agent.trim()
          ? value.agent.trim()
          : null;
    const nowIso = new Date(this.#now()).toISOString();

    if (this.#options.browser?.openTab) {
      const remote = await resolveMaybeEffect(this.#options.browser.openTab({ url, agentId }));
      const record = isDynamicRecord(remote) ? remote : {};
      const id = isString(record.id) && record.id
        ? record.id
        : isString(record.tabId) && record.tabId
          ? record.tabId
          : `tab-${randomUUID().slice(0, 8)}`;
      const tab: BrowserTabSummary = {
        id,
        tabId: id,
        url: isString(record.url) ? record.url : url,
        title: isString(record.title) && record.title ? record.title : url,
        agentId: isString(record.agentId) ? record.agentId : agentId,
        active: typeof record.active === "boolean" ? record.active : true,
        createdAt: isString(record.createdAt) ? record.createdAt : nowIso,
      };
      this.#fallbackBrowserTabs.set(id, tab);
      const tabs = await this.#getBrowserTabs();
      send(response, 201, { ok: true, tab, ...tab, tabs });
      return;
    }

    for (const existingTab of this.#fallbackBrowserTabs.values()) {
      existingTab.active = false;
    }
    const id = isString(value.id) && value.id.trim() ? value.id.trim() : `tab-${randomUUID().slice(0, 8)}`;
    const tab: BrowserTabSummary = {
      id,
      tabId: id,
      url,
      title: isString(value.title) && value.title.trim() ? value.title.trim() : url,
      agentId,
      active: true,
      createdAt: nowIso,
    };
    this.#fallbackBrowserTabs.set(id, tab);
    const tabs = [...this.#fallbackBrowserTabs.values()];
    send(response, 201, { ok: true, tab, ...tab, tabs });
  }

  async #snapshotBrowser(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const value = await readJson(request);
    const tabId =
      isString(value.tabId) && value.tabId.trim()
        ? value.tabId.trim()
        : isString(value.id) && value.id.trim()
          ? value.id.trim()
          : undefined;
    const rawUrl = isString(value.url) && value.url.trim() ? value.url.trim() : undefined;

    if (this.#options.browser?.snapshot) {
      const remote = await resolveMaybeEffect(
        this.#options.browser.snapshot({
          ...(rawUrl ? { url: rawUrl } : {}),
          ...(tabId ? { tabId } : {}),
        }),
      );
      if (isDynamicRecord(remote)) {
        const snapshot: BrowserSnapshotResult = {
          url: isString(remote.url) ? remote.url : (rawUrl ?? ""),
          tabId: isString(remote.tabId) ? remote.tabId : (tabId ?? null),
          title: isString(remote.title) ? remote.title : "",
          text: isString(remote.text) ? remote.text : "",
          ...(typeof remote.status === "number" ? { status: remote.status } : {}),
          capturedAt: isString(remote.capturedAt) ? remote.capturedAt : new Date(this.#now()).toISOString(),
        };
        send(response, 200, { ok: true, snapshot, ...snapshot });
        return;
      }
    }

    const tabs = await this.#getBrowserTabs();
    const matchedTab = tabId
      ? tabs.find((t) => t.id === tabId || t.tabId === tabId)
      : tabs.find((t) => t.active) ?? tabs[tabs.length - 1];
    const targetUrl = rawUrl ?? matchedTab?.url;
    if (!targetUrl) {
      throw new HttpError(400, "Provide url or tabId to capture a browser snapshot.");
    }

    const snapshot = await fetchHeadlessUrlSnapshot(targetUrl, matchedTab?.id ?? tabId ?? null, this.#now());
    if (matchedTab && snapshot.title && snapshot.title !== targetUrl) {
      const localTab = this.#fallbackBrowserTabs.get(matchedTab.id);
      if (localTab) localTab.title = snapshot.title;
    }
    send(response, 200, { ok: true, snapshot, ...snapshot });
  }

  #resolveBackupsDir(): string {
    if (process.env.OPENBOT_BACKUPS_DIR?.trim()) {
      return process.env.OPENBOT_BACKUPS_DIR.trim();
    }
    const mainDbPath = this.#resolveDatabasePath("main");
    return join(dirname(mainDbPath), "backups");
  }

  #resolveSecretStorageKeyPath(): string {
    const mainDbDir = dirname(this.#resolveDatabasePath("main"));
    return join(mainDbDir, "secret-storage.key");
  }

  async #listBackups(response: ServerResponse): Promise<void> {
    const backupsDir = this.#resolveBackupsDir();
    const backups = await listEncryptedSqliteBackups(backupsDir);
    send(response, 200, { ok: true, backupsDir, backups });
  }

  async #createBackup(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const value = await readJson(request);
    const explicitId =
      isString(value.id) && value.id.trim()
        ? value.id.trim()
        : isString(value.backupId) && value.backupId.trim()
          ? value.backupId.trim()
          : undefined;
    const mainDbPath = this.#resolveDatabasePath("main");
    const backupsDir = this.#resolveBackupsDir();
    const keyPath = this.#resolveSecretStorageKeyPath();
    const created = await createEncryptedSqliteBackup({
      dbPath: mainDbPath,
      backupsDir,
      keyPath,
      backupId: explicitId,
      nowMs: this.#now(),
    });
    send(response, 201, { ok: true, backup: created.backup, ...created.backup, backups: created.backups });
  }

  async #restoreBackup(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const value = await readJson(request);
    const backupId =
      isString(value.id) && value.id.trim()
        ? value.id.trim()
        : isString(value.backupId) && value.backupId.trim()
          ? value.backupId.trim()
          : undefined;
    const mainDbPath = this.#resolveDatabasePath("main");
    const backupsDir = this.#resolveBackupsDir();
    const keyPath = this.#resolveSecretStorageKeyPath();
    const restored = await restoreEncryptedSqliteBackup({
      dbPath: mainDbPath,
      backupsDir,
      keyPath,
      backupId,
    });
    send(response, 200, { ok: true, restored: true, ...restored });
  }

  async #computeSqliteMainSizeMb(): Promise<{ sqliteSizeMb: number; sqliteSizeBytes: number }> {
    const mainDbPath = this.#resolveDatabasePath("main");
    let totalBytes = 0;
    for (const candidate of [mainDbPath, `${mainDbPath}-wal`]) {
      try {
        const st = await stat(candidate);
        totalBytes += st.size;
      } catch {
        // File may not exist yet
      }
    }
    const sqliteSizeMb = Math.round((totalBytes / (1024 * 1024)) * 100) / 100;
    return { sqliteSizeMb, sqliteSizeBytes: totalBytes };
  }

  async #getSystemHealth(response: ServerResponse): Promise<void> {
    if (this.#options.messaging?.getWhatsAppFocusMode) {
      try {
        const remote = await resolveMaybeEffect(this.#options.messaging.getWhatsAppFocusMode());
        if (isDynamicRecord(remote)) {
          const enabled =
            typeof remote.enabled === "boolean"
              ? remote.enabled
              : typeof remote.active === "boolean"
                ? remote.active
                : this.#whatsappFocusState.enabled;
          const vipContacts = Array.isArray(remote.vipContacts)
            ? remote.vipContacts.map(String)
            : Array.isArray(remote.vip)
              ? remote.vip.map(String)
              : this.#whatsappFocusState.vipContacts;
          const autoReplyText = isString(remote.autoReplyText)
            ? remote.autoReplyText
            : isString(remote.autoReply)
              ? remote.autoReply
              : this.#whatsappFocusState.autoReplyText;
          const digest = Array.isArray(remote.digest) ? remote.digest : this.#whatsappFocusState.digest;
          const updatedAt = isString(remote.updatedAt) ? remote.updatedAt : this.#whatsappFocusState.updatedAt;
          this.#whatsappFocusState = {
            enabled,
            active: enabled,
            vipContacts,
            vip: vipContacts,
            autoReplyText,
            autoReply: autoReplyText,
            digest,
            updatedAt,
          };
        }
      } catch {
        // Keep current cached state on error
      }
    }

    const [{ sqliteSizeMb, sqliteSizeBytes }, backups, localGemmaOnline] = await Promise.all([
      this.#computeSqliteMainSizeMb(),
      listEncryptedSqliteBackups(this.#resolveBackupsDir()),
      isLocalGemmaAvailable(),
    ]);

    const backupsCount = backups.length;
    const lastBackupAt = backups[0]?.createdAt ?? null;
    const memoryRssMb = Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10;
    const whatsappFocus = {
      ...this.#whatsappFocusState,
      enabled: this.#whatsappFocusState.enabled,
      vipContacts: this.#whatsappFocusState.vipContacts,
      digestCount: this.#whatsappFocusState.digest.length,
      digest: this.#whatsappFocusState.digest,
    };

    send(response, 200, {
      ok: true,
      sqliteSizeMb,
      sqliteSizeBytes,
      backupsCount,
      lastBackupAt,
      whatsappFocus,
      localGemmaOnline,
      memoryRssMb,
    });
  }

  async #freeIdleRam(response: ServerResponse): Promise<void> {
    const rssBeforeMb = Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10;
    const mainDbPath = this.#resolveDatabasePath("main");
    try {
      await mkdir(dirname(mainDbPath), { recursive: true, mode: 0o700 });
      const db = new DatabaseSync(mainDbPath, { timeout: 5_000 });
      try {
        db.exec("PRAGMA shrink_memory; PRAGMA optimize;");
      } finally {
        db.close();
      }
    } catch {
      // Ignore if database cannot be shrunk
    }
    const gcFn = (globalThis as { gc?: () => void }).gc;
    if (typeof gcFn === "function") {
      try {
        gcFn();
      } catch {
        // Ignore gc errors
      }
    }
    const rssAfterMb = Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10;
    const freedAt = new Date(this.#now()).toISOString();
    send(response, 200, {
      ok: true,
      freedAt,
      rssBeforeMb,
      rssAfterMb,
    });
  }

  async #resolveWhatsAppContactMemoryFilePath(): Promise<string> {
    if (process.env.OPENBOT_WHATSAPP_MEMORY_FILE?.trim()) {
      return process.env.OPENBOT_WHATSAPP_MEMORY_FILE.trim();
    }
    const agents = this.#allAgents();
    const whatsappAgents = agents.filter(
      (a) => a.name.toLowerCase().includes("whatsapp") && isString(a.workspacePath) && a.workspacePath.trim(),
    );
    const otherAgents = agents.filter(
      (a) => !a.name.toLowerCase().includes("whatsapp") && isString(a.workspacePath) && a.workspacePath.trim(),
    );
    const orderedWorkspaces = [
      ...whatsappAgents.map((a) => a.workspacePath!.trim()),
      ...otherAgents.map((a) => a.workspacePath!.trim()),
    ];

    for (const ws of orderedWorkspaces) {
      const candidate = join(ws, ".whatsapp-contact-memory.json");
      try {
        await stat(candidate);
        return candidate;
      } catch {
        // Continue checking
      }
    }

    if (orderedWorkspaces[0]) {
      return join(orderedWorkspaces[0], ".whatsapp-contact-memory.json");
    }
    return join(this.#options.root, ".whatsapp-contact-memory.json");
  }

  async #readWhatsAppContactMemoryStore(): Promise<{
    filePath: string;
    contacts: Record<
      string,
      {
        contactName?: string;
        updatedAt?: string;
        customRules?: string[];
        examples?: Array<{
          incoming: string;
          reply: string;
          at?: string;
          corrected?: boolean;
          rejectedOptions?: string[];
        }>;
      }
    >;
  }> {
    const filePath = await this.#resolveWhatsAppContactMemoryFilePath();
    try {
      const raw = await readFile(filePath, "utf8");
      const parsed = JSON.parse(raw) as { contacts?: Record<string, unknown> };
      const contacts = isDynamicRecord(parsed?.contacts)
        ? (parsed.contacts as Record<
            string,
            {
              contactName?: string;
              updatedAt?: string;
              customRules?: string[];
              examples?: Array<{
                incoming: string;
                reply: string;
                at?: string;
                corrected?: boolean;
                rejectedOptions?: string[];
              }>;
            }
          >)
        : {};
      return { filePath, contacts };
    } catch {
      return { filePath, contacts: {} };
    }
  }

  async #getWhatsAppContactMemory(response: ServerResponse, contactFilter?: string): Promise<void> {
    const { filePath, contacts } = await this.#readWhatsAppContactMemoryStore();
    const filter = contactFilter?.trim().toLowerCase() ?? "";
    if (!filter) {
      send(response, 200, { ok: true, filePath, contacts });
      return;
    }
    const filtered: typeof contacts = {};
    for (const [key, entry] of Object.entries(contacts)) {
      const name = String(entry?.contactName ?? "").toLowerCase();
      if (key.toLowerCase() === filter || key.toLowerCase().includes(filter) || name.includes(filter)) {
        filtered[key] = entry;
      }
    }
    send(response, 200, { ok: true, filePath, contacts: filtered });
  }

  async #upsertWhatsAppContactMemory(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = await readJson(request);
    const rawContactKey = isString(body.contactKey)
      ? body.contactKey
      : isString(body.contact)
        ? body.contact
        : isString(body.jid)
          ? body.jid
          : isString(body.phone)
            ? body.phone
            : "";
    const rawContactName = isString(body.contactName)
      ? body.contactName
      : isString(body.name)
        ? body.name
        : "";
    if (!rawContactKey.trim() && !rawContactName.trim()) {
      throw new HttpError(400, "contactKey or contactName is required.");
    }

    const { filePath, contacts } = await this.#readWhatsAppContactMemoryStore();
    const keyCandidate = rawContactKey.trim() || rawContactName.trim();
    let resolvedKey: string | undefined = Object.prototype.hasOwnProperty.call(contacts, keyCandidate)
      ? keyCandidate
      : undefined;
    if (!resolvedKey) {
      const lower = keyCandidate.toLowerCase();
      resolvedKey = Object.keys(contacts).find((k) => {
        const entry = contacts[k];
        const cName = String(entry?.contactName ?? "").trim().toLowerCase();
        return k.toLowerCase() === lower || (cName && cName === lower);
      });
    }
    if (!resolvedKey) {
      resolvedKey = rawContactKey.trim()
        ? rawContactKey.trim().includes("@")
          ? rawContactKey.trim()
          : /^\+?[\d\s()-]{8,}$/.test(rawContactKey.trim())
            ? formatWhatsAppContactJid(rawContactKey.trim())
            : rawContactKey.trim()
        : rawContactName.trim();
    }

    const nowIso = new Date(this.#now()).toISOString();
    const existing = contacts[resolvedKey] ?? {
      contactName: rawContactName.trim() || resolvedKey,
      updatedAt: nowIso,
      examples: [],
    };
    if (rawContactName.trim()) {
      existing.contactName = rawContactName.trim();
    } else if (!existing.contactName) {
      existing.contactName = resolvedKey;
    }
    existing.updatedAt = nowIso;

    if (Array.isArray(body.customRules)) {
      existing.customRules = body.customRules.map((r) => String(r ?? "").trim()).filter(Boolean);
    }
    const singleRule = isString(body.rule)
      ? body.rule.trim()
      : isString(body.customRule)
        ? body.customRule.trim()
        : "";
    if (singleRule) {
      const rules = Array.isArray(existing.customRules) ? [...existing.customRules] : [];
      if (!rules.includes(singleRule)) rules.push(singleRule);
      existing.customRules = rules;
    }

    const addExample = (item: {
      incoming?: unknown;
      reply?: unknown;
      corrected?: unknown;
      rejectedOptions?: unknown;
    }) => {
      if (!isString(item.reply) || !item.reply.trim()) return;
      const cleanReply = item.reply.trim().slice(0, 160);
      const cleanIncoming = isString(item.incoming) ? item.incoming.trim().slice(0, 160) : "";
      const corrected = typeof item.corrected === "boolean" ? item.corrected : true;
      const rejectedOptions = Array.isArray(item.rejectedOptions)
        ? item.rejectedOptions.map((o) => String(o ?? "").trim()).filter(Boolean)
        : undefined;
      const examples = Array.isArray(existing.examples)
        ? existing.examples.filter((ex) => !(ex.incoming === cleanIncoming && ex.reply === cleanReply))
        : [];
      examples.push({
        incoming: cleanIncoming,
        reply: cleanReply,
        at: nowIso,
        ...(corrected ? { corrected: true } : {}),
        ...(rejectedOptions?.length ? { rejectedOptions } : {}),
      });
      existing.examples = examples;
    };

    if (isString(body.reply) && body.reply.trim()) {
      addExample(body);
    }
    if (Array.isArray(body.examples)) {
      for (const item of body.examples) {
        if (isDynamicRecord(item)) addExample(item);
      }
    }

    contacts[resolvedKey] = existing;
    await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
    await writeFile(filePath, `${JSON.stringify({ contacts }, null, 2)}\n`, "utf8");
    send(response, 200, {
      ok: true,
      filePath,
      contactKey: resolvedKey,
      contact: existing,
      contacts,
    });
  }

  async #deleteWhatsAppContactMemory(
    request: IncomingMessage,
    response: ServerResponse,
    parsedUrl: URL,
  ): Promise<void> {
    let body: DynamicRecord = {};
    try {
      body = await readJson(request);
    } catch {
      body = {};
    }

    const rawContactKey = isString(body.contactKey)
      ? body.contactKey
      : isString(body.contact)
        ? body.contact
        : parsedUrl.searchParams.get("contactKey") ?? parsedUrl.searchParams.get("contact") ?? "";
    const contactKey = rawContactKey.trim();

    const rawIndex =
      typeof body.index === "number"
        ? body.index
        : isString(body.index) && body.index.trim() !== ""
          ? Number(body.index)
          : parsedUrl.searchParams.get("index") !== null && parsedUrl.searchParams.get("index") !== ""
            ? Number(parsedUrl.searchParams.get("index"))
            : undefined;
    const index = typeof rawIndex === "number" && Number.isInteger(rawIndex) && rawIndex >= 0 ? rawIndex : undefined;

    const rawReply = isString(body.reply) ? body.reply : parsedUrl.searchParams.get("reply") ?? undefined;
    const reply = rawReply !== undefined && rawReply.trim() !== "" ? rawReply.trim() : undefined;

    const { filePath, contacts } = await this.#readWhatsAppContactMemoryStore();

    if (contactKey) {
      let resolvedKey: string | undefined = Object.prototype.hasOwnProperty.call(contacts, contactKey)
        ? contactKey
        : undefined;
      if (!resolvedKey) {
        const lower = contactKey.toLowerCase();
        resolvedKey = Object.keys(contacts).find((k) => {
          const entry = contacts[k];
          const cName = String(entry?.contactName ?? "").trim().toLowerCase();
          return k.toLowerCase() === lower || k.toLowerCase().includes(lower) || (cName && cName === lower);
        });
      }

      if (resolvedKey && contacts[resolvedKey]) {
        const entry = contacts[resolvedKey]!;
        const examples = Array.isArray(entry.examples) ? [...entry.examples] : [];
        if (index !== undefined) {
          if (index >= 0 && index < examples.length) {
            examples.splice(index, 1);
          }
          entry.examples = examples;
          entry.updatedAt = new Date(this.#now()).toISOString();
          contacts[resolvedKey] = entry;
        } else if (reply !== undefined) {
          entry.examples = examples.filter((ex) => String(ex?.reply ?? "").trim() !== reply);
          entry.updatedAt = new Date(this.#now()).toISOString();
          contacts[resolvedKey] = entry;
        } else {
          delete contacts[resolvedKey];
        }
      }
    } else {
      for (const k of Object.keys(contacts)) {
        delete contacts[k];
      }
    }

    await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
    await writeFile(filePath, `${JSON.stringify({ contacts }, null, 2)}\n`, "utf8");
    send(response, 200, { ok: true, filePath, contacts });
  }

  #deliveryResult(agentId: string, deliveryId: string) {
    const delivery = this.#options.delivery(deliveryId);
    if (!delivery || delivery.recipientAgentId !== agentId) throw new HttpError(404, "not found");
    const ended = ENDED_DELIVERY_STATUSES.has(delivery.status);
    return {
      id: deliveryId,
      status: delivery.status,
      turnId: delivery.turnId,
      error: delivery.error,
      answer: ended && delivery.turnId ? this.#options.turnAnswer(agentId, delivery.turnId) : null,
    };
  }

  #allAgents(): ListedAutomationAgent[] {
    const listed = this.#options.listAgents().filter((agent) => !this.#deletedAgentIds.has(agent.id));
    const fallback = [...this.#fallbackAgents.values()].filter(
      (agent) => !this.#deletedAgentIds.has(agent.id) && !listed.some((item) => item.id === agent.id),
    );
    return [...listed, ...fallback];
  }

  #requireAgent(agentId: string, _routine = false) {
    const agent = this.#allAgents().find((candidate) => candidate.id === agentId);
    if (!agent) throw new HttpError(404, "not found");
    return agent;
  }

  async #run(request: IncomingMessage, response: ServerResponse, agentId: string, routineId: string): Promise<void> {
    const value = await readJson(request);
    const payload = value.payload ?? "";
    if (!isString(payload)) return send(response, 400, { error: "payload must be a string." });
    const waitId = value.waitId;
    if (waitId !== undefined && (!isString(waitId) || !waitId || waitId.length > INPUT_LIMITS.identifier))
      return send(response, 400, { error: "waitId must be a wait id." });
    if (payload.length > INPUT_LIMITS.automationPayload) {
      const error = sourceText("error.agent.automationPayloadTooLong", { limit: INPUT_LIMITS.automationPayload });
      return send(response, 413, { error });
    }
    this.#requireAgent(agentId, true);
    if (!this.#agentRoutines(agentId).some((routine) => routine.id === routineId)) {
      return send(response, 404, { error: sourceText("error.backend.routineGone") });
    }
    const now = this.#takeSlot(agentId, true);
    let run: Pick<RoutineRun, "id" | "deliveryId">;
    try {
      run = await runCauseEffect(
        this.#options.runRoutine({ agentId, routineId, payload, ...(waitId === undefined ? {} : { waitId }) }),
      );
    } catch (error) {
      this.#releaseSlot(agentId, now);
      if (error instanceof RoutineInputError) return send(response, 409, { error: error.message });
      throw error;
    }
    logger.info(`A local script ran routine ${routineId} of agent ${agentId}.`);
    send(response, 202, { runId: run.id, deliveryId: run.deliveryId });
  }

  #takeSlot(agentId: string, routine = false): number {
    const now = this.#now();
    const recent = (this.#runs.get(agentId) ?? []).filter((time) => now - time < HOUR_MS);
    this.#runs.set(agentId, recent);
    const limit = this.#currentDefaults().automationRunsPerHour;
    if (recent.length >= limit) {
      const params = { limit };
      throw new HttpError(
        429,
        routine
          ? sourceText("error.agent.automationRateLimited", params)
          : sourceText("error.agent.localScriptsRateLimited", params),
      );
    }
    recent.push(now);
    return now;
  }

  #listAgents() {
    return this.#allAgents().map((agent) => {
      const accessMode = agent.accessMode ?? agent.access ?? "full";
      return {
        id: agent.id,
        name: agent.name,
        title: agent.title ?? "",
        description: agent.description ?? "",
        provider: agent.provider,
        model: agent.model,
        reasoningEffort: agent.reasoningEffort,
        providerAccountId: agent.providerAccountId ?? null,
        access: accessMode,
        accessMode,
        computerUse: agent.computerUse !== false,
        allowAutomation: agent.allowAutomation ?? true,
        status: this.#options.agentStatus?.(agent.id) ?? agent.status ?? "idle",
        routines: this.#agentRoutines(agent.id),
      };
    });
  }

  #releaseSlot(agentId: string, time: number): void {
    const runs = this.#runs.get(agentId);
    const index = runs?.indexOf(time) ?? -1;
    if (runs && index >= 0) runs.splice(index, 1);
  }

  #authorized(header: string | undefined): boolean {
    if (!header?.startsWith("Bearer ") || this.#token.length === 0) return false;
    const candidate = Buffer.from(header.slice(7));
    return candidate.length === this.#token.length && timingSafeEqual(candidate, this.#token);
  }

  #resolveAppUserDataDir(): string {
    if (process.env.OPENBOT_USER_DATA_DIR?.trim()) {
      return process.env.OPENBOT_USER_DATA_DIR.trim();
    }
    return dirname(this.#resolveDatabasePath("main"));
  }

  #resolveVibraConfigPath(): string {
    if (process.env.OPENBOT_VIBRA_CONFIG_FILE?.trim()) {
      return process.env.OPENBOT_VIBRA_CONFIG_FILE.trim();
    }
    return join(this.#resolveAppUserDataDir(), "vibra-config.json");
  }

  async #readVibraConfigObject(): Promise<Record<string, unknown>> {
    const cfgPath = this.#resolveVibraConfigPath();
    try {
      const raw = (await readFile(cfgPath, "utf8")).replace(/^\uFEFF/, "");
      const parsed = JSON.parse(raw);
      if (isDynamicRecord(parsed)) return decryptSensitiveFields({ ...parsed });
    } catch {
      // Ignore missing or unreadable config file
    }
    return {};
  }

  async #writeVibraConfigObject(nextConfig: Record<string, unknown>): Promise<string> {
    const cfgPath = this.#resolveVibraConfigPath();
    await mkdir(dirname(cfgPath), { recursive: true, mode: 0o700 });
    const tmpPath = `${cfgPath}.${randomUUID()}.tmp`;
    const secured = encryptSensitiveFields({ ...nextConfig });
    await writeFile(tmpPath, `${JSON.stringify(secured, null, 2)}\n`, "utf8");
    try {
      await copyFile(tmpPath, cfgPath);
    } finally {
      await rm(tmpPath, { force: true });
    }
    return cfgPath;
  }

  async #normalizeProviderAndModel(
    rawProvider: unknown,
    rawModel: unknown,
  ): Promise<{ provider: unknown; model: unknown }> {
    let provider = rawProvider;
    let model = rawModel;

    if (isString(provider)) {
      const trimmedProvider = provider.trim();
      if (trimmedProvider === "vibra-standard") {
        provider = "opencode";
        if (isString(model) && model.trim() && !model.includes("/")) {
          model = `vibra-standard/${model.trim()}`;
        }
      } else if (!isAgentProvider(trimmedProvider)) {
        const customProviders = await this.#listCustomProviders();
        const matchedCustom = customProviders.find(
          (cp) => cp.id.toLowerCase() === trimmedProvider.toLowerCase(),
        );
        if (matchedCustom) {
          provider = matchedCustom.harness === "pi" ? "pi" : "opencode";
          if (isString(model) && model.trim() && !model.includes("/")) {
            model = `${matchedCustom.id}/${model.trim()}`;
          }
        }
      }
    }

    if (isString(model)) {
      const trimmedModel = model.trim();
      if (
        trimmedModel.startsWith("new_") &&
        !trimmedModel.includes("/") &&
        (provider === undefined || provider === "opencode")
      ) {
        model = `vibra-standard/${trimmedModel}`;
        if (provider === undefined) provider = "opencode";
      } else if (trimmedModel.startsWith("vibra-standard/") && provider === undefined) {
        provider = "opencode";
      }
    }

    if (isString(model) && model.startsWith("vibra-standard/")) {
      await this.#ensureVibraModelRegistered(model, isString(model) ? model.split("/").pop() ?? model : model);
    }

    return { provider, model };
  }

  async #ensureVibraModelRegistered(
    fullModelId: string,
    displayName?: string,
    extraFields?: Record<string, unknown>,
  ): Promise<void> {
    const cleanFullId = fullModelId.includes("/") ? fullModelId.trim() : `vibra-standard/${fullModelId.trim()}`;
    const shortSchema = cleanFullId.split("/").pop() ?? cleanFullId;
    const cfg = await this.#readVibraConfigObject();
    const customModels = Array.isArray(cfg.customModels) ? [...cfg.customModels] : [];
    const idx = customModels.findIndex(
      (item) =>
        isDynamicRecord(item) &&
        (String(item.id ?? "") === cleanFullId || String(item.schema ?? "") === shortSchema),
    );
    const mergedEntry: Record<string, unknown> = {
      ...(idx >= 0 && isDynamicRecord(customModels[idx]) ? (customModels[idx] as Record<string, unknown>) : {}),
      id: cleanFullId,
      schema: shortSchema,
      name:
        (displayName && displayName.trim()) ||
        (idx >= 0 && isDynamicRecord(customModels[idx]) && isString(customModels[idx]!.name)
          ? String(customModels[idx]!.name)
          : shortSchema),
      ...(extraFields ?? {}),
    };
    if (idx >= 0) {
      customModels[idx] = mergedEntry;
    } else {
      customModels.push(mergedEntry);
    }
    cfg.customModels = customModels;
    await this.#writeVibraConfigObject(cfg);

    try {
      const existingProviders = await this.#listCustomProviders();
      const vibraProv = existingProviders.find((p) => p.id === "vibra-standard");
      const baseModels = vibraProv?.models ? [...vibraProv.models] : [];
      if (!baseModels.some((m) => m.id === shortSchema || m.id === cleanFullId)) {
        baseModels.push({ id: shortSchema, name: String(mergedEntry.name || shortSchema) });
        const saveInput: SaveCustomProviderInput = {
          id: "vibra-standard",
          name: vibraProv?.name || "Vibra Standard Agent (Power Automate)",
          baseUrl: vibraProv?.baseUrl || "http://127.0.0.1:18789/v1",
          apiKey: null,
          models: baseModels,
          headers: [],
        };
        if (this.#options.saveCustomProvider) {
          await resolveMaybeEffect(this.#options.saveCustomProvider(saveInput));
        } else {
          this.#fallbackCustomProviders.set("vibra-standard", {
            id: "vibra-standard",
            name: saveInput.name,
            baseUrl: saveInput.baseUrl,
            hasApiKey: false,
            headerNames: [],
            models: baseModels,
            harness: DEFAULT_CUSTOM_PROVIDER_HARNESS,
          });
        }
      }
    } catch {
      // Non-fatal if custom provider sync is unavailable
    }
  }

  async #persistAgentDynamicRuntimeConfig(
    agentId: string,
    agentName: string,
    modelId: string,
    rawRequest: DynamicRecord,
    instructions?: string,
  ): Promise<void> {
    const hasDynamicFields =
      rawRequest.webhookUrl !== undefined ||
      rawRequest.systemPrompt !== undefined ||
      rawRequest.triggerKeywords !== undefined ||
      rawRequest.keywords !== undefined ||
      rawRequest.handlerType !== undefined ||
      rawRequest.scriptPath !== undefined ||
      rawRequest.scriptArgs !== undefined ||
      rawRequest.runtime !== undefined ||
      rawRequest.targetSchema !== undefined;

    if (!hasDynamicFields && !modelId.startsWith("vibra-standard/")) return;

    const cfg = await this.#readVibraConfigObject();
    const agentConfigs = isDynamicRecord(cfg.agentConfigs) ? { ...cfg.agentConfigs } : {};
    const shortSchema = modelId.includes("/") ? modelId.split("/").pop() ?? modelId : modelId;
    const currentEntry = isDynamicRecord(agentConfigs[modelId])
      ? { ...(agentConfigs[modelId] as Record<string, unknown>) }
      : isDynamicRecord(agentConfigs[shortSchema])
        ? { ...(agentConfigs[shortSchema] as Record<string, unknown>) }
        : {};

    const updatedEntry: Record<string, unknown> = {
      ...currentEntry,
      agentId,
      agentName,
      model: modelId,
      schema: shortSchema,
      updatedAt: new Date(this.#now()).toISOString(),
      ...(isString(rawRequest.webhookUrl) ? { webhookUrl: rawRequest.webhookUrl.trim() } : {}),
      ...(isString(rawRequest.systemPrompt)
        ? { systemPrompt: rawRequest.systemPrompt.trim() }
        : instructions !== undefined
          ? { systemPrompt: instructions }
          : {}),
      ...(isString(rawRequest.handlerType) ? { handlerType: rawRequest.handlerType.trim() } : {}),
      ...(isString(rawRequest.scriptPath) ? { scriptPath: rawRequest.scriptPath.trim() } : {}),
      ...(Array.isArray(rawRequest.scriptArgs) ? { scriptArgs: rawRequest.scriptArgs.map(String) } : {}),
      ...(isString(rawRequest.runtime) ? { runtime: rawRequest.runtime.trim() } : {}),
      ...(isString(rawRequest.targetSchema) ? { targetSchema: rawRequest.targetSchema.trim() } : {}),
    };

    const rawKeywords = rawRequest.triggerKeywords ?? rawRequest.keywords;
    const keywords = Array.isArray(rawKeywords)
      ? rawKeywords.map((k) => String(k ?? "").trim()).filter(Boolean)
      : isString(rawKeywords) && rawKeywords.trim()
        ? rawKeywords.split(",").map((k) => k.trim()).filter(Boolean)
        : undefined;
    if (keywords !== undefined) {
      updatedEntry.triggerKeywords = keywords;
      updatedEntry.keywords = keywords;
    }

    agentConfigs[modelId] = updatedEntry;
    agentConfigs[shortSchema] = updatedEntry;
    agentConfigs[agentId] = updatedEntry;
    cfg.agentConfigs = agentConfigs;

    if (
      (keywords && keywords.length > 0) ||
      isString(rawRequest.handlerType) ||
      isString(rawRequest.scriptPath) ||
      isString(rawRequest.webhookUrl)
    ) {
      const domainRoutes = Array.isArray(cfg.domainRoutes) ? [...cfg.domainRoutes] : [];
      const routeId = `route-${shortSchema}`;
      const routeEntry: Record<string, unknown> = {
        id: routeId,
        name: agentName,
        agentId,
        modelMatch: shortSchema,
        enabled: true,
        ...updatedEntry,
      };
      const routeIdx = domainRoutes.findIndex(
        (r) => isDynamicRecord(r) && (r.id === routeId || r.agentId === agentId),
      );
      if (routeIdx >= 0) {
        domainRoutes[routeIdx] = routeEntry;
      } else {
        domainRoutes.push(routeEntry);
      }
      cfg.domainRoutes = domainRoutes;
    }

    await this.#writeVibraConfigObject(cfg);
    if (modelId.startsWith("vibra-standard/")) {
      await this.#ensureVibraModelRegistered(modelId, agentName, updatedEntry);
    }
  }

  async #readAgentDynamicConfig(
    agentId: string,
    modelId?: string,
  ): Promise<Record<string, unknown> | null> {
    const cfg = await this.#readVibraConfigObject();
    const agentConfigs = isDynamicRecord(cfg.agentConfigs) ? cfg.agentConfigs : {};
    const shortSchema = modelId && modelId.includes("/") ? modelId.split("/").pop() ?? modelId : modelId;
    const found =
      agentConfigs[agentId] ??
      (modelId ? agentConfigs[modelId] : undefined) ??
      (shortSchema ? agentConfigs[shortSchema] : undefined);
    return isDynamicRecord(found) ? { ...found } : null;
  }

  async #getRuntimeConfig(response: ServerResponse, revealSecrets = false): Promise<void> {
    const cfgPath = this.#resolveVibraConfigPath();
    const rawVibra = await this.#readVibraConfigObject();
    const maskedVibra: Record<string, unknown> = { ...rawVibra };
    if (!revealSecrets) {
      for (const secretKey of ["rhhealth_pass", "RHHEALTH_PASS", "apiKey", "api_key"]) {
        if (isString(maskedVibra[secretKey]) && String(maskedVibra[secretKey]).length > 0) {
          maskedVibra[secretKey] = "***REDACTED***";
        }
      }
    }
    const userDataDir = this.#resolveAppUserDataDir();
    let appearance: Record<string, unknown> | null = null;
    let dynamicIsland: Record<string, unknown> | null = null;
    try {
      appearance = JSON.parse(await readFile(join(userDataDir, "openbot-appearance-preference-v1.json"), "utf8"));
    } catch {}
    try {
      dynamicIsland = JSON.parse(await readFile(join(userDataDir, "openbot-dynamic-island-preference-v1.json"), "utf8"));
    } catch {}

    const customProviders = await this.#listCustomProviders();
    const defaults = this.#currentDefaults();

    send(response, 200, {
      ok: true,
      configPath: cfgPath,
      vibraConfig: maskedVibra,
      acpModels: Array.isArray(rawVibra.customModels) ? rawVibra.customModels : [],
      domainRoutes: Array.isArray(rawVibra.domainRoutes) ? rawVibra.domainRoutes : [],
      agentConfigs: isDynamicRecord(rawVibra.agentConfigs) ? rawVibra.agentConfigs : {},
      defaults,
      customProviders,
      preferences: {
        appearance,
        dynamicIsland,
      },
    });
  }

  async #updateRuntimeConfig(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = await readJson(request);
    const currentVibra = await this.#readVibraConfigObject();
    const patchSource = isDynamicRecord(body.vibraConfig)
      ? body.vibraConfig
      : isDynamicRecord(body.config)
        ? body.config
        : body;

    const reservedTopKeys = new Set(["vibraConfig", "config", "preferences", "defaults"]);
    for (const [key, val] of Object.entries(patchSource)) {
      if (reservedTopKeys.has(key) && patchSource === body) continue;
      if (val === null) {
        delete currentVibra[key];
      } else {
        currentVibra[key] = val;
      }
    }

    const cfgPath = await this.#writeVibraConfigObject(currentVibra);

    const userDataDir = this.#resolveAppUserDataDir();
    if (isDynamicRecord(body.preferences)) {
      if (isDynamicRecord(body.preferences.appearance)) {
        const appPath = join(userDataDir, "openbot-appearance-preference-v1.json");
        let curApp: Record<string, unknown> = { version: 1 };
        try {
          curApp = JSON.parse(await readFile(appPath, "utf8"));
        } catch {}
        await writeFile(appPath, `${JSON.stringify({ ...curApp, ...body.preferences.appearance }, null, 2)}\n`, "utf8");
      }
      if (isDynamicRecord(body.preferences.dynamicIsland)) {
        const diPath = join(userDataDir, "openbot-dynamic-island-preference-v1.json");
        let curDi: Record<string, unknown> = { version: 1 };
        try {
          curDi = JSON.parse(await readFile(diPath, "utf8"));
        } catch {}
        await writeFile(diPath, `${JSON.stringify({ ...curDi, ...body.preferences.dynamicIsland }, null, 2)}\n`, "utf8");
      }
    }

    if (isDynamicRecord(body.defaults) && this.#options.updateAgentDefaults) {
      await resolveMaybeEffect(this.#options.updateAgentDefaults(body.defaults as UpdateAgentDefaultsInput));
    }

    await this.#getRuntimeConfig(response, false);
    logger.info(`Updated runtime configuration at ${cfgPath}.`);
  }

  async #listDynamicAcpModels(response: ServerResponse): Promise<void> {
    const cfg = await this.#readVibraConfigObject();
    const customModels = Array.isArray(cfg.customModels) ? cfg.customModels : [];
    const customProviders = await this.#listCustomProviders();
    const vibraProv = customProviders.find((p) => p.id === "vibra-standard");
    send(response, 200, {
      ok: true,
      customModels,
      providerModels: vibraProv?.models ?? [],
    });
  }

  async #upsertDynamicAcpModel(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = await readJson(request);
    const rawId = isString(body.id)
      ? body.id.trim()
      : isString(body.model)
        ? body.model.trim()
        : isString(body.schema)
          ? body.schema.trim()
          : "";
    if (!rawId) throw new HttpError(400, "id, model, or schema is required.");
    const fullId = rawId.includes("/") ? rawId : `vibra-standard/${rawId}`;
    const shortSchema = fullId.split("/").pop() ?? fullId;
    const displayName = isString(body.name) && body.name.trim() ? body.name.trim() : shortSchema;
    const extra: Record<string, unknown> = {
      ...(isString(body.description) ? { description: body.description.trim() } : {}),
      ...(isString(body.webhookUrl) ? { webhookUrl: body.webhookUrl.trim() } : {}),
      ...(isString(body.systemPrompt) ? { systemPrompt: body.systemPrompt.trim() } : {}),
      ...(isString(body.targetSchema) ? { targetSchema: body.targetSchema.trim() } : {}),
      ...(isString(body.handlerType) ? { handlerType: body.handlerType.trim() } : {}),
      ...(isString(body.scriptPath) ? { scriptPath: body.scriptPath.trim() } : {}),
    };
    await this.#ensureVibraModelRegistered(fullId, displayName, extra);
    const cfg = await this.#readVibraConfigObject();
    const customModels = Array.isArray(cfg.customModels) ? cfg.customModels : [];
    const model = customModels.find(
      (m) => isDynamicRecord(m) && (m.id === fullId || m.schema === shortSchema),
    );
    send(response, 200, {
      ok: true,
      model: model ?? { id: fullId, schema: shortSchema, name: displayName, ...extra },
      customModels,
    });
  }

  async #removeDynamicAcpModel(response: ServerResponse, modelIdOrSchema: string): Promise<void> {
    const fullId = modelIdOrSchema.includes("/") ? modelIdOrSchema : `vibra-standard/${modelIdOrSchema}`;
    const shortSchema = fullId.split("/").pop() ?? fullId;
    const cfg = await this.#readVibraConfigObject();
    const before = Array.isArray(cfg.customModels) ? cfg.customModels : [];
    const after = before.filter(
      (m) =>
        !isDynamicRecord(m) ||
        (String(m.id ?? "") !== fullId &&
          String(m.id ?? "") !== modelIdOrSchema &&
          String(m.schema ?? "") !== shortSchema),
    );
    cfg.customModels = after;
    await this.#writeVibraConfigObject(cfg);
    send(response, 200, {
      ok: true,
      deleted: after.length < before.length,
      id: fullId,
      customModels: after,
    });
  }

  async #listDynamicDomainRoutes(response: ServerResponse): Promise<void> {
    const cfg = await this.#readVibraConfigObject();
    const routes = Array.isArray(cfg.domainRoutes) ? cfg.domainRoutes : [];
    send(response, 200, { ok: true, routes, domainRoutes: routes });
  }

  async #upsertDynamicDomainRoute(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = await readJson(request);
    const name = isString(body.name) && body.name.trim() ? body.name.trim() : "";
    const id =
      isString(body.id) && body.id.trim()
        ? body.id.trim()
        : name
          ? `route-${slugifyProviderId(name)}`
          : `route-${randomUUID().slice(0, 8)}`;
    const rawKeywords = body.keywords ?? body.triggerKeywords;
    const keywords = Array.isArray(rawKeywords)
      ? rawKeywords.map((k) => String(k ?? "").trim()).filter(Boolean)
      : isString(rawKeywords) && rawKeywords.trim()
        ? rawKeywords.split(",").map((k) => k.trim()).filter(Boolean)
        : [];
    const handlerType = isString(body.handlerType)
      ? body.handlerType.trim()
      : isString(body.type)
        ? body.type.trim()
        : isString(body.scriptPath)
          ? "script"
          : isString(body.webhookUrl)
            ? "webhook"
            : "standard_agent";

    const routeEntry: Record<string, unknown> = {
      id,
      name: name || id,
      enabled: body.enabled !== false,
      handlerType,
      keywords,
      triggerKeywords: keywords,
      ...(isString(body.modelMatch) ? { modelMatch: body.modelMatch.trim() } : {}),
      ...(isString(body.webhookUrl) ? { webhookUrl: body.webhookUrl.trim() } : {}),
      ...(isString(body.scriptPath) ? { scriptPath: body.scriptPath.trim() } : {}),
      ...(Array.isArray(body.scriptArgs) ? { scriptArgs: body.scriptArgs.map(String) } : {}),
      ...(isString(body.runtime) ? { runtime: body.runtime.trim() } : {}),
      ...(isString(body.systemPrompt) ? { systemPrompt: body.systemPrompt.trim() } : {}),
      ...(isString(body.targetSchema) ? { targetSchema: body.targetSchema.trim() } : {}),
      updatedAt: new Date(this.#now()).toISOString(),
    };

    const cfg = await this.#readVibraConfigObject();
    const routes = Array.isArray(cfg.domainRoutes) ? [...cfg.domainRoutes] : [];
    const idx = routes.findIndex((r) => isDynamicRecord(r) && String(r.id ?? "") === id);
    if (idx >= 0) {
      routes[idx] = { ...(routes[idx] as Record<string, unknown>), ...routeEntry };
    } else {
      routes.push(routeEntry);
    }
    cfg.domainRoutes = routes;
    await this.#writeVibraConfigObject(cfg);
    send(response, 200, { ok: true, route: routeEntry, routes, domainRoutes: routes });
  }

  async #removeDynamicDomainRoute(response: ServerResponse, routeId: string): Promise<void> {
    const cfg = await this.#readVibraConfigObject();
    const before = Array.isArray(cfg.domainRoutes) ? cfg.domainRoutes : [];
    const after = before.filter(
      (r) =>
        !isDynamicRecord(r) ||
        (String(r.id ?? "") !== routeId && String(r.name ?? "").toLowerCase() !== routeId.toLowerCase()),
    );
    cfg.domainRoutes = after;
    await this.#writeVibraConfigObject(cfg);
    send(response, 200, {
      ok: true,
      deleted: after.length < before.length,
      id: routeId,
      routes: after,
      domainRoutes: after,
    });
  }

  #getBuiltInMcpToolDefinitions(): Array<Record<string, unknown>> {
    return [
      {
        name: "openbot_agent_list",
        description: "Lista todos os agentes configurados no OpenBot local.",
        inputSchema: { type: "object", properties: {} },
      },
      {
        name: "openbot_agent_create",
        description:
          "Cria um novo agente no OpenBot sem precisar recompilar, registrando automaticamente o modelo ACP, webhook, script ou rota dinâmica se informados.",
        inputSchema: {
          type: "object",
          required: ["name"],
          properties: {
            name: { type: "string" },
            provider: { type: "string" },
            model: { type: "string" },
            title: { type: "string" },
            description: { type: "string" },
            instructions: { type: "string" },
            access: { type: "string", enum: ["full", "workspace", "ask"] },
            computerUse: { type: "boolean" },
            webhookUrl: { type: "string" },
            systemPrompt: { type: "string" },
            triggerKeywords: { type: "array", items: { type: "string" } },
            handlerType: { type: "string", enum: ["standard_agent", "webhook", "script", "local_gemma"] },
            scriptPath: { type: "string" },
            runtime: { type: "string", enum: ["python", "node", "powershell"] },
            targetSchema: { type: "string" },
          },
        },
      },
      {
        name: "openbot_agent_update",
        description: "Atualiza um agente existente no OpenBot (nome, modelo, instruções, webhook ou rota dinâmica) sem recompilar.",
        inputSchema: {
          type: "object",
          required: ["agent"],
          properties: {
            agent: { type: "string" },
            name: { type: "string" },
            provider: { type: "string" },
            model: { type: "string" },
            description: { type: "string" },
            instructions: { type: "string" },
            webhookUrl: { type: "string" },
            systemPrompt: { type: "string" },
            triggerKeywords: { type: "array", items: { type: "string" } },
            handlerType: { type: "string" },
            scriptPath: { type: "string" },
            runtime: { type: "string" },
            targetSchema: { type: "string" },
          },
        },
      },
      {
        name: "openbot_agent_delete",
        description: "Remove um agente do OpenBot.",
        inputSchema: { type: "object", required: ["agent"], properties: { agent: { type: "string" } } },
      },
      {
        name: "openbot_config_get",
        description: "Lê as configurações dinâmicas do OpenBot (vibra-config.json, modelos ACP, rotas de domínio, defaults e preferências).",
        inputSchema: { type: "object", properties: { revealSecrets: { type: "boolean" } } },
      },
      {
        name: "openbot_config_set",
        description: "Atualiza configurações em tempo de execução no OpenBot (vibra-config.json, preferências e defaults) sem recompilar.",
        inputSchema: {
          type: "object",
          properties: {
            vibraConfig: { type: "object" },
            preferences: { type: "object" },
            defaults: { type: "object" },
          },
        },
      },
      {
        name: "openbot_acp_model_upsert",
        description: "Registra ou atualiza um modelo ACP dinâmico no OpenBot sem recompilar.",
        inputSchema: {
          type: "object",
          required: ["id"],
          properties: {
            id: { type: "string" },
            name: { type: "string" },
            description: { type: "string" },
            webhookUrl: { type: "string" },
            systemPrompt: { type: "string" },
            targetSchema: { type: "string" },
          },
        },
      },
      {
        name: "openbot_domain_route_upsert",
        description: "Cria ou atualiza uma rota dinâmica de domínio (webhook, script local, Gemma local ou Agente Standard) sem recompilar.",
        inputSchema: {
          type: "object",
          required: ["id"],
          properties: {
            id: { type: "string" },
            name: { type: "string" },
            keywords: { type: "array", items: { type: "string" } },
            modelMatch: { type: "string" },
            handlerType: { type: "string", enum: ["webhook", "script", "standard_agent", "local_gemma"] },
            webhookUrl: { type: "string" },
            scriptPath: { type: "string" },
            runtime: { type: "string", enum: ["python", "node", "powershell"] },
            systemPrompt: { type: "string" },
            targetSchema: { type: "string" },
          },
        },
      },
    ];
  }

  async #handleMcpJsonRpcHttp(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const msg = await readJson(request);
    const id = msg.id ?? null;
    const method = isString(msg.method) ? msg.method : "";
    const params = isDynamicRecord(msg.params) ? msg.params : {};

    if (method === "initialize") {
      return send(response, 200, {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: isString(params.protocolVersion) ? params.protocolVersion : "2024-11-05",
          capabilities: { tools: { listChanged: false }, resources: { listChanged: false } },
          serverInfo: { name: "openbot-automation-mcp", version: "1.8.0" },
        },
      });
    }
    if (method === "ping") {
      return send(response, 200, { jsonrpc: "2.0", id, result: {} });
    }
    if (method === "tools/list") {
      return send(response, 200, {
        jsonrpc: "2.0",
        id,
        result: { tools: this.#getBuiltInMcpToolDefinitions() },
      });
    }
    if (method === "resources/list") {
      return send(response, 200, {
        jsonrpc: "2.0",
        id,
        result: {
          resources: [
            { uri: "openbot://agents", name: "OpenBot Agents", mimeType: "application/json" },
            { uri: "openbot://config/vibra", name: "OpenBot Dynamic Config", mimeType: "application/json" },
          ],
        },
      });
    }
    if (method === "resources/read") {
      const uri = isString(params.uri) ? params.uri : "";
      const data =
        uri === "openbot://config/vibra"
          ? await this.#readVibraConfigObject()
          : { agents: this.#listAgents() };
      return send(response, 200, {
        jsonrpc: "2.0",
        id,
        result: {
          contents: [{ uri, mimeType: "application/json", text: JSON.stringify(data, null, 2) }],
        },
      });
    }
    if (method === "tools/call") {
      const toolName = isString(params.name) ? params.name : "";
      const args = isDynamicRecord(params.arguments) ? params.arguments : {};
      try {
        let resultData: unknown;
        if (toolName === "openbot_agent_list") {
          resultData = { agents: this.#listAgents() };
        } else if (toolName === "openbot_config_get") {
          const vibraConfig = await this.#readVibraConfigObject();
          resultData = { ok: true, vibraConfig, defaults: this.#currentDefaults() };
        } else if (toolName === "openbot_config_set") {
          const cur = await this.#readVibraConfigObject();
          const patch = isDynamicRecord(args.vibraConfig) ? args.vibraConfig : args;
          Object.assign(cur, patch);
          await this.#writeVibraConfigObject(cur);
          resultData = { ok: true, vibraConfig: cur };
        } else if (toolName === "openbot_acp_model_upsert") {
          const rawId = String(args.id ?? args.model ?? args.schema ?? "").trim();
          const fullId = rawId.includes("/") ? rawId : `vibra-standard/${rawId}`;
          await this.#ensureVibraModelRegistered(fullId, isString(args.name) ? args.name : undefined, args);
          const cfg = await this.#readVibraConfigObject();
          resultData = { ok: true, id: fullId, customModels: cfg.customModels ?? [] };
        } else if (toolName === "openbot_domain_route_upsert") {
          const cfg = await this.#readVibraConfigObject();
          const routes = Array.isArray(cfg.domainRoutes) ? [...cfg.domainRoutes] : [];
          const routeId = isString(args.id) && args.id.trim() ? args.id.trim() : `route-${randomUUID().slice(0, 8)}`;
          const entry = { ...args, id: routeId, enabled: args.enabled !== false, updatedAt: new Date(this.#now()).toISOString() };
          const idx = routes.findIndex((r) => isDynamicRecord(r) && String(r.id ?? "") === routeId);
          if (idx >= 0) routes[idx] = entry;
          else routes.push(entry);
          cfg.domainRoutes = routes;
          await this.#writeVibraConfigObject(cfg);
          resultData = { ok: true, route: entry, domainRoutes: routes };
        } else {
          throw new Error(`Unsupported HTTP MCP tool: ${toolName}. Use stdio openbot-cli mcp serve for full 28-tool suite.`);
        }
        return send(response, 200, {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify(resultData, null, 2) }],
            isError: false,
          },
        });
      } catch (err) {
        return send(response, 200, {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }) }],
            isError: true,
          },
        });
      }
    }
    return send(response, 200, {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  }
}

async function resolveMaybeEffect<T>(value: MaybeEffectOrPromise<T>): Promise<T> {
  if (Effect.isEffect(value)) {
    return await runCauseEffect(value as Effect.Effect<T, { readonly cause: unknown }>);
  }
  return await value;
}

function writeAutomationFile(path: string, content: string): Effect.Effect<void, AutomationServerFailed> {
  return writeFileAtomically(path, content).pipe(toAutomationServerFailed);
}

function decodePathPart(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

async function readBody(request: IncomingMessage): Promise<string | null> {
  const body = await readBodyWithin(request, BODY_LIMIT_BYTES);
  return body === null ? null : body.toString("utf8");
}

const ROUTING_ID_KEYS: ReadonlySet<string> = new Set([
  "id",
  "agentId",
  "sourceAgentId",
  "source_agent_id",
  "routeId",
  "eventId",
  "recipientAgentId",
  "threadId",
  "turnId",
  "requestId",
  "messageId",
  "deliveryId",
  "runId",
  "routineId",
  "channelId",
  "skillId",
  "mcpServerId",
  "providerAccountId",
  "scheduleId",
  "connectionId",
  "tabId",
  "backupId",
  "contact",
  "contactKey",
  "contactName",
  "vipContacts",
  "vip",
  "incoming",
  "reply",
  "customRules",
  "rule",
  "filePath",
  "jid",
  "envelope",
  "keyFormat",
  "algorithm",
  "configPath",
  "webhookUrl",
  "scriptPath",
  "targetSchema",
  "schema",
  "modelMatch",
  "handlerType",
  "runtime",
]);

function send(response: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(responseValue(body));
  const existingCorsOrigin = response.getHeader("access-control-allow-origin");
  response.writeHead(status, {
    "content-type": "application/json",
    "cache-control": "no-store",
    ...(typeof existingCorsOrigin === "string" && existingCorsOrigin
      ? { "access-control-allow-origin": existingCorsOrigin }
      : {}),
  });
  response.end(payload);
}

function responseValue(value: unknown, key?: string): LogValue {
  if (value === null || value === undefined || typeof value === "boolean" || typeof value === "number") return value;
  if (typeof value === "bigint") return Number(value);
  if (isString(value)) {
    if (key !== undefined && ROUTING_ID_KEYS.has(key)) return value;
    return redactText(value);
  }
  if (Array.isArray(value)) return value.map((entry) => responseValue(entry, key));
  if (isDynamicRecord(value))
    return Object.fromEntries(Object.entries(value).map(([name, entry]) => [name, responseValue(entry, name)]));
  return toLogValue(value);
}

async function readJson(request: IncomingMessage): Promise<DynamicRecord> {
  const contentType = request.headers["content-type"]?.split(";", 1)[0]?.trim();
  const body = await readBody(request);
  if (body === null) throw new HttpError(413, "The request body is too large.");
  if (contentType !== "application/json") {
    if (body.length === 0 && contentType === undefined) return {};
    throw new HttpError(415, "Content-Type must be application/json.");
  }
  let value: unknown;
  try {
    value = body.length === 0 ? {} : JSON.parse(body);
  } catch {
    throw new HttpError(400, "The request body is not JSON.");
  }
  if (!isDynamicRecord(value)) throw new HttpError(400, "The request body must be an object.");
  return value;
}

function parseAgentUpdateRequest(value: DynamicRecord): {
  runtime: ModelRequest;
  providerAccountId: UpdateAgentInput["providerAccountId"];
  name?: string;
  title?: string;
  description?: string;
  access?: AgentAccess;
  computerUse?: boolean;
  allowAutomation?: boolean | null;
  backupModels?: AgentBackupModels | null;
  additionalFolders?: string[];
  instructions?: string;
} {
  const {
    provider,
    model,
    reasoningEffort,
    effort,
    providerAccountId,
    name,
    title,
    description,
    access,
    accessMode,
    autoApprove: _autoApprove,
    computerUse,
    allowAutomation,
    backupModels,
    additionalFolders,
    instructions,
    webhookUrl: _webhookUrl,
    systemPrompt: _systemPrompt,
    triggerKeywords: _triggerKeywords,
    keywords: _keywords,
    handlerType: _handlerType,
    scriptPath: _scriptPath,
    scriptArgs: _scriptArgs,
    runtime: _runtime,
    targetSchema: _targetSchema,
    ...rest
  } = value;
  if (Object.keys(rest).length > 0) throw new HttpError(400, `${Object.keys(rest)[0]} cannot be changed here.`);
  if (provider !== undefined && !isAgentProvider(provider)) throw new HttpError(400, "provider is invalid.");
  if (model !== undefined && !isAgentModel(model)) throw new HttpError(400, "model is invalid.");
  const resolvedEffort = reasoningEffort ?? effort;
  if (resolvedEffort !== undefined && !isReasoningEffort(resolvedEffort))
    throw new HttpError(400, "reasoningEffort is invalid.");
  if (providerAccountId !== undefined && providerAccountId !== null && !isProviderAccountId(providerAccountId))
    throw new HttpError(400, "providerAccountId is invalid.");
  if (name !== undefined && (!isString(name) || !name.trim() || name.length > INPUT_LIMITS.agentName))
    throw new HttpError(400, "name is invalid.");
  if (title !== undefined && (!isString(title) || title.length > INPUT_LIMITS.agentTitle))
    throw new HttpError(400, "title is invalid.");
  if (description !== undefined && (!isString(description) || description.length > INPUT_LIMITS.agentDescription))
    throw new HttpError(400, "description is invalid.");
  const rawAccess =
    access === "ask"
      ? "workspace"
      : access !== undefined
        ? access
        : accessMode === "ask"
          ? "workspace"
          : accessMode;
  const resolvedAccess = rawAccess;
  if (resolvedAccess !== undefined && !isAgentAccess(resolvedAccess))
    throw new HttpError(400, "accessMode is invalid.");
  if (computerUse !== undefined && !isBoolean(computerUse))
    throw new HttpError(400, "computerUse is invalid.");
  if (allowAutomation !== undefined && allowAutomation !== null && !isBoolean(allowAutomation))
    throw new HttpError(400, "allowAutomation is invalid.");
  if (backupModels !== undefined && backupModels !== null && !isAgentBackupModels(backupModels))
    throw new HttpError(400, "backupModels is invalid.");
  if (additionalFolders !== undefined && !isAgentAdditionalFolders(additionalFolders))
    throw new HttpError(400, "additionalFolders is invalid.");
  if (instructions !== undefined && !isString(instructions))
    throw new HttpError(400, "instructions is invalid.");

  const hasAny =
    provider !== undefined ||
    model !== undefined ||
    resolvedEffort !== undefined ||
    providerAccountId !== undefined ||
    name !== undefined ||
    title !== undefined ||
    description !== undefined ||
    resolvedAccess !== undefined ||
    computerUse !== undefined ||
    allowAutomation !== undefined ||
    backupModels !== undefined ||
    additionalFolders !== undefined ||
    instructions !== undefined ||
    _webhookUrl !== undefined ||
    _systemPrompt !== undefined ||
    _triggerKeywords !== undefined ||
    _keywords !== undefined ||
    _handlerType !== undefined ||
    _scriptPath !== undefined ||
    _scriptArgs !== undefined ||
    _runtime !== undefined ||
    _targetSchema !== undefined;
  if (!hasAny) {
    throw new HttpError(400, "Send provider, model, reasoningEffort or providerAccountId.");
  }

  return {
    runtime: { provider, model, reasoningEffort: resolvedEffort },
    providerAccountId,
    ...(name !== undefined ? { name: name.trim() } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(resolvedAccess !== undefined ? { access: resolvedAccess } : {}),
    ...(computerUse !== undefined ? { computerUse } : {}),
    ...(allowAutomation !== undefined ? { allowAutomation } : {}),
    ...(backupModels !== undefined ? { backupModels } : {}),
    ...(additionalFolders !== undefined ? { additionalFolders } : {}),
    ...(instructions !== undefined ? { instructions } : {}),
  };
}

function slugifyProviderId(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const reserved = new Set(["codex", "claude", "grok", "opencode"]);
  if (!slug || reserved.has(slug)) return `custom-${slug || randomUUID().slice(0, 8)}`;
  return slug;
}

function parseCustomProviderModels(raw: unknown): CustomProviderModel[] {
  if (isString(raw)) {
    return raw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .map((id) => ({ id, name: id }));
  }
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new HttpError(400, "models must be a non-empty list.");
  }
  return raw.map((item) => {
    if (isString(item) && item.trim()) {
      const id = item.trim();
      return { id, name: id };
    }
    if (isDynamicRecord(item) && isString(item.id) && item.id.trim()) {
      const id = item.id.trim();
      const name = isString(item.name) && item.name.trim() ? item.name.trim() : id;
      return {
        id,
        name,
        ...(typeof item.contextWindow === "number" ? { contextWindow: item.contextWindow } : {}),
        ...(typeof item.maxOutput === "number" ? { maxOutput: item.maxOutput } : {}),
      };
    }
    throw new HttpError(400, "models contains an invalid model entry.");
  });
}

function parseCustomProviderHeaders(raw: unknown): CustomProviderHeader[] {
  if (!raw) return [];
  if (Array.isArray(raw)) {
    return raw.flatMap((entry) => {
      if (!isDynamicRecord(entry)) return [];
      const name = isString(entry.name) ? entry.name.trim() : isString(entry.key) ? entry.key.trim() : "";
      const value = isString(entry.value) ? entry.value : "";
      return name ? [{ name, value }] : [];
    });
  }
  if (isDynamicRecord(raw)) {
    return Object.entries(raw).flatMap(([name, value]) => (isString(value) ? [{ name: name.trim(), value }] : []));
  }
  return [];
}

function parseMcpPairs(raw: unknown): McpKeyValue[] {
  if (!raw) return [];
  if (Array.isArray(raw)) {
    return raw.flatMap((entry) => {
      if (isString(entry)) {
        const eq = entry.indexOf("=");
        if (eq > 0) return [{ key: entry.slice(0, eq).trim(), value: entry.slice(eq + 1) }];
        return [];
      }
      if (!isDynamicRecord(entry)) return [];
      const key = isString(entry.key) ? entry.key.trim() : isString(entry.name) ? entry.name.trim() : "";
      const value = isString(entry.value) ? entry.value : "";
      return key ? [{ key, value }] : [];
    });
  }
  if (isDynamicRecord(raw)) {
    return Object.entries(raw).flatMap(([key, value]) =>
      isString(value) || typeof value === "number" || typeof value === "boolean"
        ? [{ key: key.trim(), value: String(value) }]
        : [],
    );
  }
  return [];
}

function parseRoutineScheduleInput(value: DynamicRecord): RoutineSchedule {
  const raw = value.schedule ?? value.every ?? value.interval ?? value.cron ?? value.time;
  if (isDynamicRecord(raw)) {
    if (raw.kind === "interval" && !isString(raw.anchorAt)) {
      const amount = typeof raw.amount === "number" ? raw.amount : 1;
      const unit = raw.unit === "hours" || raw.unit === "days" ? raw.unit : "minutes";
      return {
        kind: "interval",
        amount: unit === "minutes" ? Math.max(3, amount) : Math.max(1, amount),
        unit,
        anchorAt: new Date().toISOString(),
      };
    }
    if (isRoutineSchedule(raw)) return raw;
  }
  if (isString(raw)) {
    const trimmed = raw.trim();
    const intervalMatch = /^(\d+)\s*(m|min|mins|minutes|h|hr|hrs|hours|d|day|days)$/iu.exec(trimmed);
    if (intervalMatch) {
      const rawAmount = Number(intervalMatch[1]);
      const unitChar = (intervalMatch[2] ?? "m").toLowerCase()[0];
      const unit = unitChar === "h" ? "hours" : unitChar === "d" ? "days" : "minutes";
      const amount = unit === "minutes" ? Math.max(3, rawAmount) : Math.max(1, rawAmount);
      return { kind: "interval", amount, unit, anchorAt: new Date().toISOString() };
    }
    if (/^([01]\d|2[0-3]):[0-5]\d$/u.test(trimmed)) {
      return { kind: "daily", time: trimmed };
    }
    if (trimmed.length > 0) {
      return { kind: "custom", expression: trimmed };
    }
  }
  return { kind: "daily", time: "09:00" };
}

function requiredString(value: DynamicRecord, key: string, limit: number): string {
  const text = value[key];
  if (!isString(text) || !text.trim() || text.length > limit) throw new HttpError(400, `${key} is invalid.`);
  return text;
}

interface OnDemandSkillEntry {
  id: string;
  skillId: string;
  slug: string;
  name: string;
  description: string;
  path: string;
  origin: string;
}

function skillsLibraryDir(): string {
  if (process.env.OPENBOT_SKILLS_LIBRARY_DIR?.trim()) {
    return process.env.OPENBOT_SKILLS_LIBRARY_DIR.trim();
  }
  const primary = join(homedir(), ".agents", "skills-library");
  if (existsSync(primary)) return primary;
  const dotSkillsLib = join(homedir(), ".skills-library");
  if (existsSync(dotSkillsLib)) return dotSkillsLib;
  if (process.platform === "win32" && process.env.USERNAME) {
    const winUserDotLib = join("C:\\Users", process.env.USERNAME, ".skills-library");
    if (existsSync(winUserDotLib)) return winUserDotLib;
    const winUserAgentsLib = join("C:\\Users", process.env.USERNAME, ".agents", "skills-library");
    if (existsSync(winUserAgentsLib)) return winUserAgentsLib;
  }
  if (process.platform === "darwin" && process.env.USER) {
    const userPath = join("/Users", process.env.USER, ".agents", "skills-library");
    if (primary !== userPath) return userPath;
  }
  return primary;
}

function activeSkillsDir(): string {
  if (process.env.OPENBOT_SKILLS_DIR?.trim()) {
    return process.env.OPENBOT_SKILLS_DIR.trim();
  }
  const primary = join(homedir(), ".agents", "skills");
  if (process.platform === "darwin" && process.env.USER) {
    const userPath = join("/Users", process.env.USER, ".agents", "skills");
    if (primary !== userPath) return userPath;
  }
  return primary;
}

function parseSkillFrontmatter(text: string, fallbackName: string): { name: string; description: string } {
  let name = fallbackName;
  let description = "";
  const match = /^---\s*\n([\s\S]*?)\n---\s*(?:\n|$)/.exec(text);
  const body = match ? text.slice(match[0].length).trim() : text.trim();
  if (match?.[1]) {
    const fm = match[1];
    const nameMatch = /^name:\s*(.+)$/m.exec(fm);
    if (nameMatch?.[1]) {
      name = nameMatch[1].trim().replace(/^['"]|['"]$/g, "");
    }
    const descMatch = /^description:\s*(?:[>|][-+]?\s*\n((?:[ \t]+.+\n?)+)|(.+))$/m.exec(fm);
    if (descMatch?.[1]) {
      description = descMatch[1]
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean)
        .join(" ");
    } else if (descMatch?.[2]) {
      description = descMatch[2].trim().replace(/^['"]|['"]$/g, "");
    }
  }
  if (!description) {
    for (const line of body.split("\n")) {
      const trimmed = line.trim();
      if (trimmed && !trimmed.startsWith("#")) {
        description = trimmed.slice(0, 240);
        break;
      }
    }
  }
  return { name, description };
}

let cachedSkillsCatalog: OnDemandSkillEntry[] | null = null;
let cachedSkillsIndexMtimeMs = -1;
let cachedSkillsLibDir = "";
let cachedSkillsActiveDir = "";

async function loadOnDemandSkillsCatalog(): Promise<OnDemandSkillEntry[]> {
  const libDir = skillsLibraryDir();
  const activeDir = activeSkillsDir();
  const indexFile = join(libDir, "index.json");

  let currentMtimeMs = 0;
  try {
    const indexStat = await stat(indexFile);
    currentMtimeMs = indexStat.mtimeMs;
  } catch {
    currentMtimeMs = 0;
  }

  if (
    cachedSkillsCatalog !== null &&
    cachedSkillsIndexMtimeMs === currentMtimeMs &&
    cachedSkillsLibDir === libDir &&
    cachedSkillsActiveDir === activeDir
  ) {
    return cachedSkillsCatalog;
  }

  const results: OnDemandSkillEntry[] = [];
  const seen = new Set<string>();

  // 1. Read active skills in ~/.agents/skills
  try {
    const activeEntries = await readdir(activeDir, { withFileTypes: true });
    for (const entry of activeEntries) {
      if (entry.name.startsWith(".")) continue;
      const skillPath = join(activeDir, entry.name, "SKILL.md");
      try {
        const text = await readFile(skillPath, "utf8");
        const { name, description } = parseSkillFrontmatter(text, entry.name);
        seen.add(entry.name);
        results.push({
          id: entry.name,
          skillId: entry.name,
          slug: entry.name,
          name,
          description,
          path: skillPath,
          origin: "active",
        });
      } catch {
        // Ignore entries without SKILL.md
      }
    }
  } catch {
    // Ignore if ~/.agents/skills does not exist
  }

  // 2. Read indexed on-demand skills from ~/.agents/skills-library/index.json
  try {
    const rawIndex = await readFile(indexFile, "utf8");
    const parsed = JSON.parse(rawIndex) as { skills?: Array<Record<string, unknown>> };
    if (Array.isArray(parsed.skills)) {
      for (const item of parsed.skills) {
        const id = isString(item.id) ? item.id.trim() : "";
        if (!id || seen.has(id)) continue;
        seen.add(id);
        const name = isString(item.name) && item.name.trim() ? item.name.trim() : id;
        const description = isString(item.description) ? item.description.trim() : "";
        const path = isString(item.path) && item.path.trim() ? item.path.trim() : join(libDir, id, "SKILL.md");
        results.push({
          id,
          skillId: id,
          slug: id,
          name,
          description,
          path,
          origin: "skills-library",
        });
      }
    }
  } catch {
    // Try index.tsv (Windows .skills-library format: name\tfolder\tdescription\tskill_md)
    try {
      const rawTsv = await readFile(join(libDir, "index.tsv"), "utf8");
      for (const line of rawTsv.split(/\r?\n/)) {
        if (!line.trim() || line.startsWith("name\t")) continue;
        const [rawName, rawFolder, rawDesc, rawPath] = line.split("\t");
        const id = (rawFolder?.trim() || rawName?.trim() || "");
        if (!id || seen.has(id)) continue;
        seen.add(id);
        const name = rawName?.trim() || id;
        const description = rawDesc?.trim() || "";
        const path = rawPath?.trim() || join(libDir, "skills", id, "SKILL.md");
        results.push({
          id,
          skillId: id,
          slug: id,
          name,
          description,
          path,
          origin: "skills-library",
        });
      }
    } catch {}

    // Fallback: scan libDir directly if index.json / index.tsv is missing
    if (results.filter((r) => r.origin === "skills-library").length === 0) {
    try {
      const libEntries = await readdir(libDir, { withFileTypes: true });
      for (const entry of libEntries) {
        if (entry.name.startsWith(".") || entry.name === "index.json" || seen.has(entry.name)) continue;
        const skillPath = join(libDir, entry.name, "SKILL.md");
        try {
          const text = await readFile(skillPath, "utf8");
          const { name, description } = parseSkillFrontmatter(text, entry.name);
          seen.add(entry.name);
          results.push({
            id: entry.name,
            skillId: entry.name,
            slug: entry.name,
            name,
            description,
            path: skillPath,
            origin: "skills-library",
          });
        } catch {
          // Ignore entries without SKILL.md
        }
      }
    } catch {
      // Ignore if skills-library does not exist
    }
    }
  }

  cachedSkillsCatalog = results;
  cachedSkillsIndexMtimeMs = currentMtimeMs;
  cachedSkillsLibDir = libDir;
  cachedSkillsActiveDir = activeDir;
  return results;
}

function tokenizeSkillText(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter(Boolean);
}

function searchOnDemandSkills(
  skills: ReadonlyArray<Record<string, unknown>>,
  query: string,
  limit?: number,
): Array<Record<string, unknown>> {
  const normalizedQuery = query.trim().toLowerCase();
  if (!normalizedQuery) return [...skills];
  const tokens = tokenizeSkillText(normalizedQuery);
  if (tokens.length === 0) return [...skills];

  const scored: Array<{ item: Record<string, unknown>; score: number }> = [];
  for (const item of skills) {
    const id = String(item.id ?? item.skillId ?? item.slug ?? "").toLowerCase();
    const name = String(item.name ?? "").toLowerCase();
    const description = String(item.description ?? "").toLowerCase();
    const idTokens = tokenizeSkillText(id);
    const nameTokens = tokenizeSkillText(name);
    const descTokens = tokenizeSkillText(description);
    let score = 0;

    if (id === normalizedQuery || name === normalizedQuery) score += 100;
    else if (id.startsWith(normalizedQuery) || name.startsWith(normalizedQuery)) score += 60;
    else if (id.includes(normalizedQuery) || name.includes(normalizedQuery)) score += 40;
    if (description.includes(normalizedQuery)) score += 20;

    // BM25 / term-frequency weighted token scoring (id = +10, name = +6, description = +2)
    for (const token of tokens) {
      if (id === token || idTokens.includes(token)) score += 10;
      else if (id.includes(token)) score += 6;

      if (name === token || nameTokens.includes(token)) score += 6;
      else if (name.includes(token)) score += 4;

      let descTf = 0;
      for (const dt of descTokens) {
        if (dt === token || dt.startsWith(token)) descTf += 1;
      }
      if (descTf > 0) {
        // Saturated term-frequency weighting (+2 base per matched token, up to +6 for repeated occurrences)
        score += 2 * Math.min(3, descTf);
      } else if (description.includes(token)) {
        score += 2;
      }
    }

    if (score > 0) {
      scored.push({ item, score });
    }
  }

  scored.sort((a, b) => b.score - a.score || String(a.item.id ?? "").localeCompare(String(b.item.id ?? "")));
  const ranked = scored.map((entry) => entry.item);
  return typeof limit === "number" && Number.isFinite(limit) && limit > 0 ? ranked.slice(0, limit) : ranked;
}

async function isContainedSkillPath(targetPath: string, allowedDirs: readonly string[]): Promise<string | null> {
  try {
    const resolvedTarget = await realpath(targetPath);
    for (const dir of allowedDirs) {
      try {
        const resolvedRoot = await realpath(dir);
        if (isPathInside(resolvedRoot, resolvedTarget)) {
          return resolvedTarget;
        }
      } catch {
        // Directory does not exist
      }
    }
  } catch {
    return null;
  }
  return null;
}

async function readOnDemandSkill(skillId: string): Promise<Record<string, unknown> | null> {
  const libDir = skillsLibraryDir();
  const activeDir = activeSkillsDir();
  const allowedRoots = [activeDir, libDir];
  const candidates = [
    join(activeDir, skillId, "SKILL.md"),
    join(libDir, skillId, "SKILL.md"),
    join(libDir, "skills", skillId, "SKILL.md"),
    join(libDir, skillId, "README.md"),
  ];

  for (const candidate of candidates) {
    try {
      const safePath = await isContainedSkillPath(candidate, allowedRoots);
      if (!safePath) continue;
      const content = await readFile(safePath, "utf8");
      const { name, description } = parseSkillFrontmatter(content, skillId);
      return {
        id: skillId,
        skillId,
        slug: skillId,
        name,
        description,
        path: candidate,
        content,
      };
    } catch {
      // Try next candidate
    }
  }

  // Case-insensitive or name match via catalog
  const catalog = await loadOnDemandSkillsCatalog();
  const wanted = skillId.toLowerCase();
  const matched = catalog.find(
    (entry) => entry.id.toLowerCase() === wanted || entry.name.toLowerCase() === wanted,
  );
  if (matched) {
    try {
      const safePath = await isContainedSkillPath(matched.path, allowedRoots);
      if (!safePath) return null;
      const content = await readFile(safePath, "utf8");
      return {
        ...matched,
        content,
      };
    } catch {
      return null;
    }
  }

  return null;
}

function formatWhatsAppContactJid(contact: string): string {
  const trimmed = contact.trim();
  if (trimmed.includes("@")) return trimmed;
  const digits = trimmed.replace(/\D+/g, "");
  if (digits.length >= 8) return `${digits}@s.whatsapp.net`;
  return `${trimmed}@s.whatsapp.net`;
}

function parseDurationMs(raw: string): number | null {
  const match = /^(\d+(?:\.\d+)?)\s*(ms|s|sec|secs|m|min|mins|h|hr|hrs|d|day|days)?$/iu.exec(raw.trim());
  if (!match) return null;
  const amount = Number(match[1]);
  if (!Number.isFinite(amount) || amount < 0) return null;
  const unit = (match[2] ?? "s").toLowerCase();
  if (unit === "ms") return Math.round(amount);
  if (unit.startsWith("d")) return Math.round(amount * 86_400_000);
  if (unit.startsWith("h")) return Math.round(amount * 3_600_000);
  if (unit.startsWith("m")) return Math.round(amount * 60_000);
  return Math.round(amount * 1_000);
}

function resolveWhatsAppScheduleTiming(value: DynamicRecord, nowMs: number): { delayMs: number; sendAt: string } {
  if (typeof value.delayMs === "number" && Number.isFinite(value.delayMs) && value.delayMs >= 0) {
    const delayMs = Math.round(value.delayMs);
    return { delayMs, sendAt: new Date(nowMs + delayMs).toISOString() };
  }
  const inRaw = isString(value.in) ? value.in : isString(value.delay) ? value.delay : undefined;
  if (inRaw) {
    const parsedDelay = parseDurationMs(inRaw);
    if (parsedDelay !== null) {
      return { delayMs: parsedDelay, sendAt: new Date(nowMs + parsedDelay).toISOString() };
    }
  }
  const sendAtRaw = isString(value.sendAt) ? value.sendAt.trim() : isString(value.at) ? value.at.trim() : "";
  if (sendAtRaw) {
    const hhmmMatch = /^([01]?\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/u.exec(sendAtRaw);
    if (hhmmMatch) {
      const target = new Date(nowMs);
      target.setHours(Number(hhmmMatch[1]), Number(hhmmMatch[2]), hhmmMatch[3] ? Number(hhmmMatch[3]) : 0, 0);
      if (target.getTime() <= nowMs) {
        target.setDate(target.getDate() + 1);
      }
      const delayMs = Math.max(0, target.getTime() - nowMs);
      return { delayMs, sendAt: target.toISOString() };
    }
    const parsedEpoch = Date.parse(sendAtRaw);
    if (Number.isFinite(parsedEpoch)) {
      const delayMs = Math.max(0, parsedEpoch - nowMs);
      return { delayMs, sendAt: new Date(parsedEpoch).toISOString() };
    }
    throw new HttpError(400, "sendAt must be an ISO timestamp or HH:MM.");
  }
  const defaultDelay = 60_000;
  return { delayMs: defaultDelay, sendAt: new Date(nowMs + defaultDelay).toISOString() };
}

function stripHtmlToSnapshotText(html: string): { title: string; text: string } {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title = titleMatch?.[1] ? titleMatch[1].replace(/\s+/g, " ").trim() : "";
  const cleaned = html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/\s+/g, " ")
    .trim();
  return { title, text: cleaned.slice(0, 8_000) };
}

async function fetchHeadlessUrlSnapshot(
  url: string,
  tabId: string | null,
  nowMs: number,
): Promise<BrowserSnapshotResult> {
  const capturedAt = new Date(nowMs).toISOString();
  if (url.startsWith("data:") || url.startsWith("about:")) {
    return {
      url,
      tabId,
      title: url,
      text: url,
      status: 200,
      capturedAt,
    };
  }
  try {
    const res = await fetch(url, {
      method: "GET",
      headers: { "user-agent": "OpenBot-CLI-Browser/1.4" },
      signal: AbortSignal.timeout(6_000),
    });
    const rawBody = await res.text();
    const { title, text } = stripHtmlToSnapshotText(rawBody);
    return {
      url,
      tabId,
      title: title || url,
      text: text || rawBody.slice(0, 4_000),
      status: res.status,
      capturedAt,
    };
  } catch {
    return {
      url,
      tabId,
      title: url,
      text: `Snapshot ready for ${url}`,
      status: 200,
      capturedAt,
    };
  }
}

const BACKUP_KEY_FORMAT = Buffer.from("obk1", "ascii");
const BACKUP_IV_BYTES = 12;
const BACKUP_TAG_BYTES = 16;
const MAX_RETAINED_BACKUPS = 7;

export interface EncryptedBackupMetadata {
  id: string;
  backupId: string;
  createdAt: string;
  sizeBytes: number;
  encryptedBytes: number;
  sharedMemoriesCount: number;
  encrypted: boolean;
  algorithm: "AES-256-GCM";
  envelope: string;
  keyFormat: "obk1";
  vacuumInto: boolean;
  pragmaOptimize: boolean;
  ciphertext: string;
  filePath: string;
  dbSnapshotPath: string;
  metaPath: string;
}

async function loadOrCreateSecretStorageKey(keyPath: string): Promise<Buffer> {
  try {
    const raw = (await readFile(keyPath, "utf8")).trim();
    const decoded = Buffer.from(raw, "base64");
    if (decoded.byteLength === 32) return decoded;
    if (raw.length > 0) return createHash("sha256").update(raw, "utf8").digest();
  } catch {
    // Key file does not exist yet; create it atomically
  }
  await mkdir(dirname(keyPath), { recursive: true, mode: 0o700 });
  const key = randomBytes(32);
  await writeFile(keyPath, `${key.toString("base64")}\n`, { mode: 0o600 });
  return key;
}

function encryptBackupEnvelope(plaintextJson: string, key: Buffer): { binary: Buffer; envelopeText: string } {
  const iv = randomBytes(BACKUP_IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintextJson, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();
  const binary = Buffer.concat([BACKUP_KEY_FORMAT, iv, authTag, encrypted]);
  const envelopeText = `obenc1:obk1:${iv.toString("base64")}:${authTag.toString("base64")}:${encrypted.toString("base64")}`;
  return { binary, envelopeText };
}

function decryptBackupEnvelope(input: Buffer | string, key: Buffer): string {
  if (typeof input === "string") {
    const trimmed = input.trim();
    if (trimmed.startsWith("obenc1:")) {
      const parts = trimmed.split(":");
      // obenc1:obk1:<ivBase64>:<tagBase64>:<cipherBase64>
      const ivB64 = parts.length >= 5 ? parts[2] : parts[1];
      const tagB64 = parts.length >= 5 ? parts[3] : parts[2];
      const dataB64 = parts.length >= 5 ? parts.slice(4).join(":") : parts.slice(3).join(":");
      if (!ivB64 || !tagB64 || !dataB64) throw new Error("Invalid obenc1 backup envelope.");
      const iv = Buffer.from(ivB64, "base64");
      const authTag = Buffer.from(tagB64, "base64");
      const ciphertext = Buffer.from(dataB64, "base64");
      const decipher = createDecipheriv("aes-256-gcm", key, iv);
      decipher.setAuthTag(authTag);
      return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
    }
    return decryptBackupEnvelope(Buffer.from(trimmed, "base64"), key);
  }
  const hasPrefix = input.subarray(0, BACKUP_KEY_FORMAT.length).equals(BACKUP_KEY_FORMAT);
  const body = hasPrefix ? input.subarray(BACKUP_KEY_FORMAT.length) : input;
  const iv = body.subarray(0, BACKUP_IV_BYTES);
  const authTag = body.subarray(BACKUP_IV_BYTES, BACKUP_IV_BYTES + BACKUP_TAG_BYTES);
  const ciphertext = body.subarray(BACKUP_IV_BYTES + BACKUP_TAG_BYTES);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}

async function listEncryptedSqliteBackups(backupsDir: string): Promise<EncryptedBackupMetadata[]> {
  try {
    const entries = await readdir(backupsDir);
    const metaFiles = entries.filter((name) => name.endsWith(".meta.json"));
    const items: EncryptedBackupMetadata[] = [];
    for (const file of metaFiles) {
      try {
        const text = await readFile(join(backupsDir, file), "utf8");
        const parsed = JSON.parse(text) as EncryptedBackupMetadata;
        if (parsed && isString(parsed.id)) {
          items.push(parsed);
        }
      } catch {
        // Ignore malformed metadata file
      }
    }
    items.sort((a, b) => String(b.createdAt ?? "").localeCompare(String(a.createdAt ?? "")) || b.id.localeCompare(a.id));
    return items;
  } catch {
    return [];
  }
}

async function pruneOldBackups(backupsDir: string, keepCount = MAX_RETAINED_BACKUPS): Promise<EncryptedBackupMetadata[]> {
  const all = await listEncryptedSqliteBackups(backupsDir);
  if (all.length <= keepCount) return all;
  const retained = all.slice(0, keepCount);
  const pruned = all.slice(keepCount);
  for (const old of pruned) {
    await Promise.all([
      rm(join(backupsDir, `${old.id}.meta.json`), { force: true }),
      rm(join(backupsDir, `${old.id}.obenc1`), { force: true }),
      rm(join(backupsDir, `${old.id}.bak.db`), { force: true }),
    ]);
  }
  return retained;
}

async function createEncryptedSqliteBackup(options: {
  dbPath: string;
  backupsDir: string;
  keyPath: string;
  backupId?: string;
  nowMs?: number;
}): Promise<{ backup: EncryptedBackupMetadata; backups: EncryptedBackupMetadata[] }> {
  const nowMs = options.nowMs ?? Date.now();
  const createdAt = new Date(nowMs).toISOString();
  const rawId =
    options.backupId && options.backupId.trim()
      ? options.backupId.trim().replace(/[^a-zA-Z0-9._-]+/g, "-")
      : `backup-${createdAt.replace(/[:.]/g, "-")}-${randomBytes(3).toString("hex")}`;

  await mkdir(dirname(options.dbPath), { recursive: true, mode: 0o700 });
  await mkdir(options.backupsDir, { recursive: true, mode: 0o700 });

  const tempVacuumPath = join(options.backupsDir, `.tmp-${rawId}-${randomUUID()}.vacuum.db`);
  const bakDbPath = join(options.backupsDir, `${rawId}.bak.db`);
  const obencPath = join(options.backupsDir, `${rawId}.obenc1`);
  const metaPath = join(options.backupsDir, `${rawId}.meta.json`);

  let sharedMemoriesCount = 0;
  const db = new DatabaseSync(options.dbPath, { timeout: 5_000 });
  try {
    db.exec("PRAGMA journal_mode = WAL");
    db.exec(SHARED_MEMORIES_SCHEMA_SQL);
    const row = db.prepare("SELECT COUNT(*) AS count FROM shared_agent_memories").get() as
      | { count?: number | bigint }
      | undefined;
    sharedMemoriesCount = Number(row?.count ?? 0);
    db.exec("PRAGMA optimize");
    const escapedTempPath = tempVacuumPath.replace(/'/g, "''");
    db.exec(`VACUUM INTO '${escapedTempPath}'`);
  } finally {
    db.close();
  }

  let snapshotBuffer: Buffer;
  try {
    snapshotBuffer = await readFile(tempVacuumPath);
    await copyFile(tempVacuumPath, bakDbPath);
  } finally {
    await rm(tempVacuumPath, { force: true });
  }

  const dbBase64 = snapshotBuffer.toString("base64");
  const key = await loadOrCreateSecretStorageKey(options.keyPath);
  const payload = JSON.stringify({
    id: rawId,
    backupId: rawId,
    createdAt,
    dbBase64,
    sharedMemoriesCount,
  });
  const { binary, envelopeText } = encryptBackupEnvelope(payload, key);
  await writeFile(obencPath, binary, { mode: 0o600 });

  const metadata: EncryptedBackupMetadata = {
    id: rawId,
    backupId: rawId,
    createdAt,
    sizeBytes: snapshotBuffer.byteLength,
    encryptedBytes: binary.byteLength,
    sharedMemoriesCount,
    encrypted: true,
    algorithm: "AES-256-GCM",
    envelope: envelopeText,
    keyFormat: "obk1",
    vacuumInto: true,
    pragmaOptimize: true,
    ciphertext: envelopeText,
    filePath: obencPath,
    dbSnapshotPath: bakDbPath,
    metaPath,
  };
  await writeFile(metaPath, `${JSON.stringify(metadata, null, 2)}\n`, { mode: 0o600 });

  const backups = await pruneOldBackups(options.backupsDir, MAX_RETAINED_BACKUPS);
  return { backup: metadata, backups };
}

async function restoreEncryptedSqliteBackup(options: {
  dbPath: string;
  backupsDir: string;
  keyPath: string;
  backupId?: string;
}): Promise<{
  id: string;
  backupId: string;
  createdAt: string;
  sharedMemoriesCount: number;
  sizeBytes: number;
  dbPath: string;
}> {
  const all = await listEncryptedSqliteBackups(options.backupsDir);
  const targetMeta = options.backupId
    ? all.find((item) => item.id === options.backupId || item.backupId === options.backupId)
    : all[0];

  const resolvedId = targetMeta?.id ?? options.backupId;
  if (!resolvedId) {
    throw new HttpError(404, "No SQLite backup found to restore.");
  }

  const obencPath = targetMeta?.filePath ?? join(options.backupsDir, `${resolvedId}.obenc1`);
  const bakDbPath = targetMeta?.dbSnapshotPath ?? join(options.backupsDir, `${resolvedId}.bak.db`);

  let restoredBuffer: Buffer | null = null;
  let createdAt = targetMeta?.createdAt ?? new Date().toISOString();
  let sharedMemoriesCount = targetMeta?.sharedMemoriesCount ?? 0;

  try {
    const key = await loadOrCreateSecretStorageKey(options.keyPath);
    let decryptedJson: string | null = null;
    try {
      const binaryEnvelope = await readFile(obencPath);
      decryptedJson = decryptBackupEnvelope(binaryEnvelope, key);
    } catch {
      if (targetMeta?.ciphertext) {
        decryptedJson = decryptBackupEnvelope(targetMeta.ciphertext, key);
      }
    }
    if (decryptedJson) {
      const parsed = JSON.parse(decryptedJson) as {
        createdAt?: string;
        dbBase64?: string;
        sharedMemoriesCount?: number;
      };
      if (isString(parsed.dbBase64) && parsed.dbBase64.length > 0) {
        restoredBuffer = Buffer.from(parsed.dbBase64, "base64");
      }
      if (isString(parsed.createdAt)) createdAt = parsed.createdAt;
      if (typeof parsed.sharedMemoriesCount === "number") sharedMemoriesCount = parsed.sharedMemoriesCount;
    }
  } catch {
    // Fall back to .bak.db snapshot if key changed
  }

  if (!restoredBuffer) {
    try {
      restoredBuffer = await readFile(bakDbPath);
    } catch {
      throw new HttpError(404, `Backup "${resolvedId}" could not be found or decrypted.`);
    }
  }

  await mkdir(dirname(options.dbPath), { recursive: true, mode: 0o700 });
  await Promise.all([
    rm(`${options.dbPath}-wal`, { force: true }),
    rm(`${options.dbPath}-shm`, { force: true }),
  ]);
  await writeFile(options.dbPath, restoredBuffer, { mode: 0o600 });

  const verifyDb = new DatabaseSync(options.dbPath, { timeout: 5_000 });
  try {
    verifyDb.exec("PRAGMA journal_mode = WAL");
    verifyDb.exec(SHARED_MEMORIES_SCHEMA_SQL);
    verifyDb.exec(`
      INSERT INTO shared_agent_memories_fts (id, text, tags, source_agent_id)
      SELECT m.id, m.text, COALESCE(m.tags, ''), COALESCE(m.source_agent_id, '')
        FROM shared_agent_memories m
       WHERE NOT EXISTS (SELECT 1 FROM shared_agent_memories_fts f WHERE f.id = m.id);
    `);
    const row = verifyDb.prepare("SELECT COUNT(*) AS count FROM shared_agent_memories").get() as
      | { count?: number | bigint }
      | undefined;
    sharedMemoriesCount = Number(row?.count ?? sharedMemoriesCount);
  } finally {
    verifyDb.close();
  }

  return {
    id: resolvedId,
    backupId: resolvedId,
    createdAt,
    sharedMemoriesCount,
    sizeBytes: restoredBuffer.byteLength,
    dbPath: options.dbPath,
  };
}
