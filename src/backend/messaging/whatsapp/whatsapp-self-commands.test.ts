import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { describe, expect, it, vi } from "vitest";
import { MessagingService } from "../messaging-service";
import type { MessagingConnectionRecord, MessagingStore } from "../messaging-store";
import type { MessagingThreads } from "../messaging-threads";
import type {
  ConnectionIdentity,
  InboundMessage,
  MessagingAdapter,
  MessagingDriver,
  MessagingTransport,
  TransportSink,
} from "../messaging-types";
import { WhatsAppChatState } from "./whatsapp-chats";
import { isOwnerSelfChatSlashCommandText, whatsAppInbound } from "./whatsapp-events";
import type { WhatsAppSenderRules } from "./whatsapp-senders";
import {
  handleWhatsAppOwnerSelfCommand,
  isWhatsAppOwnerSelfCommand,
  OPENBOT_REMOTE_PREFIX,
  parseSelfChatScheduleTime,
} from "./whatsapp-self-commands";

const DEFAULT_RULES: WhatsAppSenderRules = {
  ownNumber: true,
  contacts: new Map([["5511999999999", "João"]]),
  groups: new Set(),
  readOnly: new Set(),
};

describe("WhatsApp Self-Chat Remote Control (#17)", () => {
  it("validates isOwnerSelfChatSlashCommandText and isWhatsAppOwnerSelfCommand (prevents loops on 🤖 replies and normal text)", () => {
    expect(isOwnerSelfChatSlashCommandText("/status")).toBe(true);
    expect(isOwnerSelfChatSlashCommandText("  /saude  ")).toBe(true);
    expect(isOwnerSelfChatSlashCommandText("/foco on Em reunião")).toBe(true);
    expect(isOwnerSelfChatSlashCommandText("/agendar \"João Silva\" 18:30 Oi")).toBe(true);
    expect(isOwnerSelfChatSlashCommandText("/ask FinPoint saldo")).toBe(true);

    // Must NOT match bot replies or normal messages
    expect(isOwnerSelfChatSlashCommandText(`${OPENBOT_REMOTE_PREFIX} /status`)).toBe(false);
    expect(isOwnerSelfChatSlashCommandText("🤖 *[FinPoint]*:\n/status")).toBe(false);
    expect(isOwnerSelfChatSlashCommandText("Working...")).toBe(false);
    expect(isOwnerSelfChatSlashCommandText("Oi tudo bem?")).toBe(false);
    expect(isOwnerSelfChatSlashCommandText("")).toBe(false);

    const baseSelfMsg: InboundMessage = {
      dedupKey: "5511900000000@s.whatsapp.net:SELF-1",
      platformChannelId: "5511900000000@s.whatsapp.net",
      threadKey: "dm",
      target: { platformChannelId: "5511900000000@s.whatsapp.net", replyThreadId: null },
      platformMessageId: "SELF-1",
      isDirect: true,
      requiresLink: false,
      authorId: "5511900000000",
      text: "/status",
      mentionedUserIds: [],
      files: [],
      fromMe: true,
    };

    expect(isWhatsAppOwnerSelfCommand(baseSelfMsg, "5511900000000", "5511900000000")).toBe(true);
    expect(
      isWhatsAppOwnerSelfCommand({ ...baseSelfMsg, text: "/supabase status" }, "5511900000000", "5511900000000"),
    ).toBe(true);
    expect(
      isWhatsAppOwnerSelfCommand({ ...baseSelfMsg, text: "/foco on" }, "5511900000000", "5511900000000"),
    ).toBe(true);

    // Bot reply in self-chat -> NEVER triggers command
    expect(
      isWhatsAppOwnerSelfCommand(
        { ...baseSelfMsg, text: `${OPENBOT_REMOTE_PREFIX} Painel de Saúde` },
        "5511900000000",
        "5511900000000",
      ),
    ).toBe(false);

    // Normal message in self-chat -> NEVER triggers command
    expect(
      isWhatsAppOwnerSelfCommand({ ...baseSelfMsg, text: "Nota pessoal" }, "5511900000000", "5511900000000"),
    ).toBe(false);

    // fromMe: false -> NEVER triggers owner self-command
    expect(
      isWhatsAppOwnerSelfCommand({ ...baseSelfMsg, fromMe: false }, "5511900000000", "5511900000000"),
    ).toBe(false);

    // Sent by owner in a third-party DM -> NEVER triggers self-chat command
    expect(
      isWhatsAppOwnerSelfCommand(
        {
          ...baseSelfMsg,
          platformChannelId: "5511999999999@s.whatsapp.net",
          authorId: "5511900000000",
          text: "/status",
        },
        "5511900000000",
        "5511900000000",
      ),
    ).toBe(false);
  });

  it("whatsAppInbound allows owner slash commands in self-chat (fromMe: true) while blocking normal fromMe messages and bot replies", async () => {
    const now = Date.now();
    const chats = new WhatsAppChatState();
    const context = {
      me: { number: "5511900000000", lid: null },
      openedAt: now - 10_000,
      now,
      rules: DEFAULT_RULES,
      chats,
      isOwnPost: () => false,
      threadOf: () => null,
      numberForLid: async () => null,
    };

    // 1. Slash command in self-chat -> allowed through!
    const slashEvent = await whatsAppInbound(
      {
        key: {
          remoteJid: "5511900000000@s.whatsapp.net",
          id: "MSG-SELF-SLASH-1",
          fromMe: true,
        },
        messageTimestamp: Math.floor(now / 1000),
        pushName: "Cristian",
        message: {
          conversation: "/status",
        },
      } as any,
      context,
    );
    expect(slashEvent?.type).toBe("message");
    if (slashEvent?.type === "message") {
      expect(slashEvent.message.text).toBe("/status");
      expect(slashEvent.message.fromMe).toBe(true);
      expect(slashEvent.message.isDirect).toBe(true);
      expect(slashEvent.message.platformChannelId).toBe("5511900000000@s.whatsapp.net");
    }

    // 2. Normal text in self-chat with fromMe: true -> returns null (blocked)
    const normalSelfEvent = await whatsAppInbound(
      {
        key: {
          remoteJid: "5511900000000@s.whatsapp.net",
          id: "MSG-SELF-NORMAL-1",
          fromMe: true,
        },
        messageTimestamp: Math.floor(now / 1000),
        pushName: "Cristian",
        message: {
          conversation: "Anotação normal no meu chat",
        },
      } as any,
      context,
    );
    expect(normalSelfEvent).toBeNull();

    // 3. Slash command in a third-party chat with fromMe: true -> returns null (blocked)
    const thirdPartySlashEvent = await whatsAppInbound(
      {
        key: {
          remoteJid: "5511999999999@s.whatsapp.net",
          id: "MSG-OTHER-SLASH-1",
          fromMe: true,
        },
        messageTimestamp: Math.floor(now / 1000),
        pushName: "Cristian",
        message: {
          conversation: "/status",
        },
      } as any,
      context,
    );
    expect(thirdPartySlashEvent).toBeNull();

    // 4. Bot reply in self-chat with fromMe: true -> returns null (blocked)
    const botReplyEvent = await whatsAppInbound(
      {
        key: {
          remoteJid: "5511900000000@s.whatsapp.net",
          id: "MSG-SELF-BOT-1",
          fromMe: true,
        },
        messageTimestamp: Math.floor(now / 1000),
        pushName: "Cristian",
        message: {
          conversation: `${OPENBOT_REMOTE_PREFIX} *Painel de Saúde do OpenBot*`,
        },
      } as any,
      context,
    );
    expect(botReplyEvent).toBeNull();
  });

  it("parses relative durations and wall-clock times in parseSelfChatScheduleTime", () => {
    const baseNow = new Date(2026, 10, 29, 10, 0, 0, 0).getTime(); // 10:00 local time

    expect(parseSelfChatScheduleTime("30s", baseNow)?.delayMs).toBe(30_000);
    expect(parseSelfChatScheduleTime("15m", baseNow)?.delayMs).toBe(15 * 60_000);
    expect(parseSelfChatScheduleTime("+30m", baseNow)?.delayMs).toBe(30 * 60_000);
    expect(parseSelfChatScheduleTime("2h", baseNow)?.delayMs).toBe(2 * 3_600_000);
    expect(parseSelfChatScheduleTime("1h30m", baseNow)?.delayMs).toBe(90 * 60_000);

    // Wall-clock later today (14:30 when now is 10:00 -> 4h30m)
    const today1430 = parseSelfChatScheduleTime("14:30", baseNow);
    expect(today1430).toEqual({
      delayMs: (4 * 60 + 30) * 60_000,
      formattedTime: "14:30",
    });

    // Wall-clock 19h (19:00 when now is 10:00 -> 9h)
    const today19h = parseSelfChatScheduleTime("19h", baseNow);
    expect(today19h).toEqual({
      delayMs: 9 * 3_600_000,
      formattedTime: "19:00",
    });

    // Wall-clock already passed today (08:15 when now is 10:00 -> tomorrow 08:15 = 22h15m)
    const tomorrow0815 = parseSelfChatScheduleTime("08:15", baseNow);
    expect(tomorrow0815).toEqual({
      delayMs: (22 * 60 + 15) * 60_000,
      formattedTime: "08:15",
    });
  });

  it("handles /status, /supabase, /foco, /agendar, /agendados, /cancelar, /enviar, /backup, /ask, and /ajuda", async () => {
    const tmpDir = "/tmp/openbot-test-self-commands";
    rmSync(tmpDir, { recursive: true, force: true });
    mkdirSync(tmpDir, { recursive: true });
    const supaPath = join(tmpDir, "supabase-keepalive-status.json");
    writeFileSync(
      supaPath,
      JSON.stringify({
        ok: true,
        completedAt: "2026-11-29T20:20:55.472Z",
        totalProjects: 13,
        healthyProjects: 12,
        projects: [
          {
            account: "SEGMALABS",
            projectId: "proj-1",
            projectName: "AFA - Point",
            currentStatus: "ACTIVE_HEALTHY",
            sqlPingCount: 87,
            healthy: true,
          },
          {
            account: "pjone",
            projectId: "proj-2",
            projectName: "SSBA",
            currentStatus: "PAUSING",
            sqlPingCount: null,
            healthy: false,
          },
        ],
      }),
      "utf8",
    );

    let focusState = {
      enabled: false,
      vipContacts: ["amor"],
      autoReplyText: null as string | null,
      digestCount: 1,
      digest: [
        {
          authorName: "Carlos Comercial",
          platformChannelId: "5511977777777@s.whatsapp.net",
          text: "Oi, viu a proposta?",
          at: "2026-11-29T20:00:00.000Z",
        },
      ],
    };

    const schedules: Array<{
      id: string;
      contact: string;
      text: string;
      sendAt: string;
      status: "pending" | "sent" | "failed" | "cancelled";
    }> = [];

    const deps = {
      supabaseStatusPath: supaPath,
      fetchImpl: vi.fn().mockResolvedValue(new Response("ok", { status: 200 })) as unknown as typeof fetch,
      getFocusMode: () => ({ ...focusState, digest: [...focusState.digest] }),
      setFocusMode: (input: {
        enabled?: boolean;
        vipContacts?: string[];
        autoReplyText?: string | null;
        clearDigest?: boolean;
      }) => {
        if (typeof input.enabled === "boolean") focusState.enabled = input.enabled;
        if (Array.isArray(input.vipContacts)) focusState.vipContacts = input.vipContacts;
        if (input.autoReplyText !== undefined) focusState.autoReplyText = input.autoReplyText;
        if (input.clearDigest) {
          focusState.digest = [];
          focusState.digestCount = 0;
        }
        return { ...focusState, digest: [...focusState.digest] };
      },
      scheduleMessage: (input: { contact: string; text: string; delayMs: number }) => {
        const entry = {
          id: "wa-sched-12345678-abcd",
          contact: input.contact,
          text: input.text,
          sendAt: new Date(Date.now() + input.delayMs).toISOString(),
          status: "pending" as const,
        };
        schedules.push(entry);
        return entry;
      },
      listScheduledMessages: () => [...schedules],
      cancelScheduledMessage: (id: string) => {
        const found = schedules.find((s) => s.id === id);
        if (!found) return { ok: false, id };
        found.status = "cancelled";
        return { ok: true, id: found.id, status: "cancelled" as const };
      },
      sendProactiveMessage: vi.fn(async ({ contact, text }: { contact: string; text: string }) => ({
        ok: true,
        platformChannelId: "5511999999999@s.whatsapp.net",
        messageId: `msg-to-${contact}-${text.length}`,
      })),
      createBackup: vi.fn(async () => ({
        ok: true,
        id: "backup-test-1",
        fileName: "backup-test-1.obenc1",
        sizeBytes: 65536,
        encryptedBytes: 65600,
      })),
      askAgent: vi.fn(async (agentQuery: string) => ({
        ok: true,
        agentId: "agent-finpoint",
        agentName: agentQuery === "FinPoint" ? "FinPoint" : agentQuery,
      })),
      runSupabaseKeepAlive: vi.fn(async () => ({ ok: true, stdout: "12/13 healthy" })),
    };

    // 1. /status
    const statusRes = await handleWhatsAppOwnerSelfCommand("/status", deps);
    expect(statusRes.replyText).toContain(OPENBOT_REMOTE_PREFIX);
    expect(statusRes.replyText).toContain("Painel de Saúde do OpenBot");
    expect(statusRes.replyText).toContain("Gemma 4 26B (Metal 4)");
    expect(statusRes.replyText).toContain("🟢 Online");
    expect(statusRes.replyText).toContain("12/13 ACTIVE_HEALTHY");
    expect(statusRes.replyText).toContain("SSBA (PAUSING)");

    // 2. /supabase status & /supabase run
    const supaStatusRes = await handleWhatsAppOwnerSelfCommand("/supabase status", deps);
    expect(supaStatusRes.replyText).toContain("Supabase Keep-Alive (12/13 ACTIVE_HEALTHY)");
    expect(supaStatusRes.replyText).toContain("AFA - Point");
    expect(supaStatusRes.replyText).toContain("87 pings");
    expect(supaStatusRes.replyText).toContain("SSBA");

    const supaRunRes = await handleWhatsAppOwnerSelfCommand("/supabase run", deps);
    expect(deps.runSupabaseKeepAlive).toHaveBeenCalledTimes(1);
    expect(supaRunRes.replyText).toContain("Heartbeat executado agora");

    // 3. /foco on & /foco off (with digest)
    const focoOnRes = await handleWhatsAppOwnerSelfCommand("/foco on Estou em reunião, já volto!", deps);
    expect(focoOnRes.replyText).toContain("Modo Foco ATIVADO");
    expect(focoOnRes.replyText).toContain("Estou em reunião, já volto!");
    expect(focusState.enabled).toBe(true);

    const focoOffRes = await handleWhatsAppOwnerSelfCommand("/foco off", deps);
    expect(focoOffRes.replyText).toContain("Modo Foco DESATIVADO");
    expect(focoOffRes.replyText).toContain("Carlos Comercial");
    expect(focoOffRes.replyText).toContain("Oi, viu a proposta?");
    expect(focusState.enabled).toBe(false);
    expect(focusState.digest).toHaveLength(0);

    // 4. /agendar & /agendados & /cancelar
    const agendarRes = await handleWhatsAppOwnerSelfCommand(
      '/agendar "João Silva" 15m Reunião confirmada amanhã',
      deps,
    );
    expect(agendarRes.replyText).toContain("Mensagem agendada com sucesso");
    expect(agendarRes.replyText).toContain("João Silva");
    expect(agendarRes.replyText).toContain("12345678");

    const agendadosRes = await handleWhatsAppOwnerSelfCommand("/agendados", deps);
    expect(agendadosRes.replyText).toContain("Mensagens Agendadas Pendentes (1)");
    expect(agendadosRes.replyText).toContain("João Silva");

    // Prefix cancel using short ID
    const cancelarRes = await handleWhatsAppOwnerSelfCommand("/cancelar 12345678", deps);
    expect(cancelarRes.replyText).toContain("cancelado com sucesso");
    expect(schedules[0]?.status).toBe("cancelled");

    // 5. /enviar
    const enviarRes = await handleWhatsAppOwnerSelfCommand("/enviar João Fala parceiro!", deps);
    expect(enviarRes.replyText).toContain("Mensagem enviada para *João*");
    expect(deps.sendProactiveMessage).toHaveBeenCalledWith({
      contact: "João",
      text: "Fala parceiro!",
    });

    // 6. /backup
    const backupRes = await handleWhatsAppOwnerSelfCommand("/backup", deps);
    expect(backupRes.replyText).toContain("Backup SQLite Criptografado (AES-256-GCM) concluído!");
    expect(backupRes.replyText).toContain("backup-test-1.obenc1");

    // 7. /ask
    const askRes = await handleWhatsAppOwnerSelfCommand("/ask FinPoint qual o fluxo de caixa da semana?", deps);
    expect(askRes.replyText).toContain("Pedido enviado para *FinPoint*! Assim que concluir, envio a resposta aqui.");
    expect(deps.askAgent).toHaveBeenCalledWith("FinPoint", "qual o fluxo de caixa da semana?");

    // 8. /ajuda
    const ajudaRes = await handleWhatsAppOwnerSelfCommand("/ajuda", deps);
    expect(ajudaRes.replyText).toContain("/status");
    expect(ajudaRes.replyText).toContain("/supabase");
    expect(ajudaRes.replyText).toContain("/foco");
    expect(ajudaRes.replyText).toContain("/agendar");
    expect(ajudaRes.replyText).toContain("/backup");
    expect(ajudaRes.replyText).toContain("/ask");

    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("integrates with MessagingService end-to-end: executes self-chat commands and delivers async /ask agent answers back to self-chat", async () => {
    let capturedSink: TransportSink | null = null;
    let agentEventListener: ((event: any) => void) | null = null;
    const postAnswerSpy = vi.fn(() => Effect.succeed("msg-self-reply-1"));
    const sendLocalMessage = vi.fn(() => Effect.succeed({}));

    const connectionRecord: MessagingConnectionRecord = {
      connectionId: "conn-wa-self-cmd",
      platform: "whatsapp",
      workspaceId: "5511900000000",
      workspaceName: "Local Owner",
      botUserId: "5511900000000",
      appId: "whatsapp",
      enabled: true,
      lastErrorCode: null,
      orchestratorAgentId: "agent-whatsapp-copilot",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    const adapter: MessagingAdapter = {
      platform: "whatsapp",
      identify: () =>
        Effect.succeed<ConnectionIdentity>({
          workspaceId: "5511900000000",
          workspaceName: "Local Owner",
          botUserId: "5511900000000",
          appId: "whatsapp",
          missingScopes: [],
        }),
      post: vi.fn(() => Effect.succeed("msg-1")),
      edit: vi.fn(() => Effect.succeed("msg-1")),
      postPrivate: vi.fn(() => Effect.void),
      react: vi.fn(() => Effect.void),
      postAnswer: postAnswerSpy,
      upload: vi.fn(() => Effect.succeed({ skipped: [], firstId: null })),
      history: vi.fn(() => Effect.succeed([])),
      recent: vi.fn(() => Effect.succeed({ messages: [] })),
      download: vi.fn(() => Effect.void),
      authorName: vi.fn(() => Effect.succeed("Local Owner")),
      placeName: vi.fn((p: string) => Effect.succeed(p)),
      places: vi.fn(() => Effect.succeed({ places: [] })),
      mention: (u: string) => `@${u}`,
    };

    const transport: MessagingTransport = {
      start(sink) {
        capturedSink = sink;
        sink.state("connected");
      },
      reconnect() {},
      stop: () => Effect.void,
    };

    const driver: MessagingDriver = {
      platform: "whatsapp",
      requiredCredential: "whatsappStoreKey",
      createAdapter: () => adapter,
      createTransport: () => transport,
    };

    const service = new MessagingService({
      threads: {
        store: {
          connections: () => [connectionRecord],
          connection: (id: string) => (id === connectionRecord.connectionId ? connectionRecord : null),
          connectionForWorkspace: () => connectionRecord,
          updateConnection: () => {},
          allowedRoles: () => [],
          linkByKey: () => null,
          pings: () => [],
        } as unknown as MessagingStore,
        history: { prune: () => [], forget: () => {} } as unknown as MessagingThreads["history"],
        onActivity: () => () => {},
        setContextSource: () => {},
        setOwnerPostSource: () => {},
        setHistorySource: () => {},
        setOutbound: () => {},
        receive: vi.fn() as unknown as MessagingThreads["receive"],
      } as unknown as MessagingThreads,
      agents: {
        listAgents: () => [
          {
            id: "agent-finpoint-1",
            name: "FinPoint",
            title: "Gestão Financeira Pessoal e Empresarial",
            description: "FinPoint",
            notifications: true,
            provider: "antigravity",
            model: "gemini-3.8-flash",
            reasoningEffort: "low",
            threadId: "thread-finpoint",
            workspacePath: "/tmp/openbot-test-finpoint",
            preview: "",
            updatedAt: new Date().toISOString(),
            avatarSeed: "finpoint",
            avatarHue: 120,
            avatarUrl: null,
          },
        ],
        respondToApproval: () => Effect.void,
        approvalExecutionThreadId: () => undefined,
        onEvent: (listener) => {
          agentEventListener = listener;
          return () => {
            agentEventListener = null;
          };
        },
        createAgentProfile: vi.fn(),
        createMemory: vi.fn(),
        ensureDeletable: () => Effect.void,
        deleteAgent: () => Effect.void,
        sidebarChatIds: () => new Set(),
        sendLocalMessage,
      },
      credentials: {
        keys: () => [connectionRecord.connectionId],
        status: () => "saved",
        get: () => ({ whatsappStoreKey: "dGVzdA==", storeId: "link-1", ownNumber: "1" }),
        set: () => Effect.void,
        clear: () => Effect.void,
        retain: () => Effect.void,
      },
      drivers: [driver],
      downloadsRoot: "/tmp/openbot-test-self-cmd-downloads",
    });

    await Effect.runPromise(service.start());
    expect(capturedSink).not.toBeNull();

    // 1. Send `/ask FinPoint saldo atual` from owner in self-chat
    capturedSink!.message({
      dedupKey: "5511900000000@s.whatsapp.net:MSG-ASK-1",
      platformChannelId: "5511900000000@s.whatsapp.net",
      threadKey: "dm",
      target: { platformChannelId: "5511900000000@s.whatsapp.net", replyThreadId: "dm:MSG-ASK-1" },
      platformMessageId: "MSG-ASK-1",
      isDirect: true,
      requiresLink: false,
      authorId: "5511900000000",
      text: "/ask FinPoint saldo atual",
      mentionedUserIds: [],
      files: [],
      fromMe: true,
    });
    await new Promise((resolve) => setTimeout(resolve, 60));

    expect(sendLocalMessage).toHaveBeenCalledTimes(1);
    expect(sendLocalMessage.mock.calls[0]?.[0]).toMatchObject({
      agentId: "agent-finpoint-1",
      text: "saldo atual",
    });
    expect(postAnswerSpy).toHaveBeenCalledTimes(1);
    expect(postAnswerSpy).toHaveBeenLastCalledWith(
      { platformChannelId: "5511900000000@s.whatsapp.net", replyThreadId: null },
      `${OPENBOT_REMOTE_PREFIX} Pedido enviado para *FinPoint*! Assim que concluir, envio a resposta aqui.`,
      null,
    );

    // 2. Simulate FinPoint streaming conversation snapshot and completing turn
    agentEventListener?.({
      type: "conversation",
      snapshot: {
        agentId: "agent-finpoint-1",
        threadId: "thread-finpoint",
        revision: 1,
        activeTurnId: "turn-fp-1",
        messages: [
          {
            id: "msg-fp-ans-1",
            turnId: "turn-fp-1",
            author: "assistant",
            text: "Seu saldo consolidado é R$ 48.920,00.",
            createdAt: new Date().toISOString(),
            status: "completed",
          },
        ],
      },
    });
    agentEventListener?.({
      type: "turn-completed",
      agentId: "agent-finpoint-1",
      threadId: "thread-finpoint",
      turnId: "turn-fp-1",
      status: "completed",
    });
    await new Promise((resolve) => setTimeout(resolve, 60));

    expect(postAnswerSpy).toHaveBeenCalledTimes(2);
    expect(postAnswerSpy).toHaveBeenLastCalledWith(
      { platformChannelId: "5511900000000@s.whatsapp.net", replyThreadId: null },
      "🤖 *[FinPoint]*:\nSeu saldo consolidado é R$ 48.920,00.",
      null,
    );

    rmSync("/tmp/openbot-test-self-cmd-downloads", { recursive: true, force: true });
    await Effect.runPromise(service.stop());
  });

  it("supports Brazilian 9th-digit number forms (5571988887777 vs 557188887777@s.whatsapp.net), @lid channels, and !<cmd> / '/ <cmd>' prefixes", async () => {
    const baseSelfMsg: InboundMessage = {
      dedupKey: "557188887777@s.whatsapp.net:SELF-BR-1",
      platformChannelId: "557188887777@s.whatsapp.net",
      threadKey: "dm",
      target: { platformChannelId: "557188887777@s.whatsapp.net", replyThreadId: null },
      platformMessageId: "SELF-BR-1",
      isDirect: true,
      requiresLink: false,
      authorId: "557188887777",
      text: "/status",
      mentionedUserIds: [],
      files: [],
      fromMe: true,
    };

    // 13-digit workspace/botUserId vs 12-digit @s.whatsapp.net channel
    expect(isWhatsAppOwnerSelfCommand(baseSelfMsg, "5571988887777", "5571988887777")).toBe(true);
    // 12-digit workspace/botUserId vs 13-digit @s.whatsapp.net channel
    expect(
      isWhatsAppOwnerSelfCommand(
        {
          ...baseSelfMsg,
          platformChannelId: "5571988887777@s.whatsapp.net",
          authorId: "5571988887777",
        },
        "557188887777",
        "557188887777",
      ),
    ).toBe(true);

    // @lid channel where authorId is owner's 12-digit number and workspace is 13-digit
    expect(
      isWhatsAppOwnerSelfCommand(
        {
          ...baseSelfMsg,
          platformChannelId: "998877665544@lid",
          authorId: "557188887777",
        },
        "5571988887777",
        "5571988887777",
      ),
    ).toBe(true);

    // !<cmd> and '/ <cmd>' mobile keyboard space prefixes
    expect(
      isWhatsAppOwnerSelfCommand(
        { ...baseSelfMsg, text: "!status" },
        "5571988887777",
        "5571988887777",
      ),
    ).toBe(true);
    expect(
      isWhatsAppOwnerSelfCommand(
        { ...baseSelfMsg, text: "/ status" },
        "5571988887777",
        "5571988887777",
      ),
    ).toBe(true);
    expect(
      isWhatsAppOwnerSelfCommand(
        { ...baseSelfMsg, text: "! ask FinPoint saldo" },
        "5571988887777",
        "5571988887777",
      ),
    ).toBe(true);

    const bangRes = await handleWhatsAppOwnerSelfCommand("!ajuda");
    expect(bangRes.ok).toBe(true);
    expect(bangRes.command).toBe("ajuda");

    const spacedSlashRes = await handleWhatsAppOwnerSelfCommand("/ agentes");
    expect(spacedSlashRes.ok).toBe(true);
    expect(spacedSlashRes.command).toBe("agentes");
    expect(spacedSlashRes.replyText).toContain("FinPoint");
    expect(spacedSlashRes.replyText).toContain("Hacker ARTEX");
  });

  it("handles /ask with quotedText and attachmentContext, /enviar with quotedText, /agentes, /ocr, /resumir, /pendente, /1, /regra, and /memoria", async () => {
    const askAgentSpy = vi.fn(async (agentQuery: string, _prompt: string) => ({
      ok: true,
      agentId: "agent-1",
      agentName: agentQuery,
    }));
    const sendProactiveSpy = vi.fn(async () => ({
      ok: true,
      platformChannelId: "5511999999999@s.whatsapp.net",
      messageId: "msg-sent-1",
    }));
    const answerCopilotSpy = vi.fn(async (choice: string) => ({
      ok: true,
      sentText: choice === "1" ? "Perfeito, fechado!" : "Depois te falo",
      contactName: "João",
      skipped: choice === "skip",
    }));
    const rulesStore: string[] = [];

    const baseDeps = {
      askAgent: askAgentSpy,
      sendProactiveMessage: sendProactiveSpy,
      listAgents: () => [
        { id: "finpoint", name: "FinPoint", title: "Gestão Financeira", model: "gemini-3.8-flash", preview: "Ativo" },
        { id: "azflow", name: "AzFlow", title: "Automações", model: "gemini-3.8-flash", preview: "" },
      ],
      getPendingCopilotSuggestion: () => ({
        blockId: "block-pending-1",
        contactName: "João",
        incomingText: "Fechamos a proposta hoje?",
        options: [
          { id: "opt1", label: "Perfeito, fechado!" },
          { id: "opt2", label: "Me dá 10 min" },
          { id: "opt3", label: "Vamos revisar amanhã" },
        ],
      }),
      answerPendingCopilotSuggestion: answerCopilotSpy,
      addContactRule: (contactQuery: string, rule: string) => {
        rulesStore.push(rule);
        return { ok: true, contactName: contactQuery, rules: [...rulesStore] };
      },
      getContactMemory: (contactQuery: string) => ({
        ok: true,
        contactName: contactQuery,
        rules: [...rulesStore],
        examplesCount: 4,
        recentExamples: [{ incoming: "E aí mano", reply: "Fala parceiro!" }],
      }),
    };

    // 1. /ask with quotedText and explicit prompt
    await handleWhatsAppOwnerSelfCommand("/ask FinPoint analisa essa cobrança", {
      ...baseDeps,
      quotedText: "Boleto AWS R$ 1.420,00 vencimento 05/12",
    });
    expect(askAgentSpy).toHaveBeenLastCalledWith(
      "FinPoint",
      'analisa essa cobrança\n\n[Mensagem citada]:\n"Boleto AWS R$ 1.420,00 vencimento 05/12"',
    );

    // 2. /ask with attachmentContext (PDF/OCR) and omitted prompt -> uses default objective analysis prompt
    await handleWhatsAppOwnerSelfCommand("/ask FinPoint", {
      ...baseDeps,
      attachmentContext: {
        kind: "pdf",
        rawText: "Nota Fiscal #9012 - Valor Total R$ 8.500,00",
        summary: "📄 (PDF: Nota Fiscal #9012)",
      },
    });
    expect(askAgentSpy).toHaveBeenLastCalledWith(
      "FinPoint",
      "Analise o conteúdo abaixo e responda de forma objetiva:\n\n[Documento PDF]:\nNota Fiscal #9012 - Valor Total R$ 8.500,00",
    );

    // 3. /enviar <contato> without text when quotedText is present
    const enviarQuotedRes = await handleWhatsAppOwnerSelfCommand("/enviar João", {
      ...baseDeps,
      quotedText: "Segue o comprovante atualizado.",
    });
    expect(enviarQuotedRes.ok).toBe(true);
    expect(sendProactiveSpy).toHaveBeenLastCalledWith({
      contact: "João",
      text: "Segue o comprovante atualizado.",
    });

    // 4. /agentes
    const agentesRes = await handleWhatsAppOwnerSelfCommand("/agentes", baseDeps);
    expect(agentesRes.ok).toBe(true);
    expect(agentesRes.replyText).toContain("FinPoint");
    expect(agentesRes.replyText).toContain("AzFlow");

    // 5. /ocr & /resumir
    const ocrRes = await handleWhatsAppOwnerSelfCommand("/ocr", {
      ...baseDeps,
      attachmentContext: {
        kind: "image",
        rawText: "CNPJ 12.345.678/0001-90 - Total R$ 250,00",
        summary: "🖼️ (foto/OCR: CNPJ 12.345.678/0001-90)",
      },
    });
    expect(ocrRes.ok).toBe(true);
    expect(ocrRes.replyText).toContain("CNPJ 12.345.678/0001-90 - Total R$ 250,00");

    const resumirRes = await handleWhatsAppOwnerSelfCommand("/resumir", {
      ...baseDeps,
      attachmentContext: {
        kind: "pdf",
        rawText: "Cláusula 1: Objeto do contrato...",
        summary: "📄 (PDF: Contrato de prestação de serviços)",
      },
    });
    expect(resumirRes.ok).toBe(true);
    expect(resumirRes.replyText).toContain("Contrato de prestação de serviços");

    // 6. /pendente & /1 & /skip
    const pendenteRes = await handleWhatsAppOwnerSelfCommand("/pendente", baseDeps);
    expect(pendenteRes.ok).toBe(true);
    expect(pendenteRes.replyText).toContain("João");
    expect(pendenteRes.replyText).toContain("Fechamos a proposta hoje?");
    expect(pendenteRes.replyText).toContain("Perfeito, fechado!");

    const approve1Res = await handleWhatsAppOwnerSelfCommand("/1", baseDeps);
    expect(approve1Res.ok).toBe(true);
    expect(answerCopilotSpy).toHaveBeenCalledWith("1");
    expect(approve1Res.replyText).toContain("Perfeito, fechado!");

    const skipRes = await handleWhatsAppOwnerSelfCommand("/skip", baseDeps);
    expect(skipRes.ok).toBe(true);
    expect(answerCopilotSpy).toHaveBeenCalledWith("skip");
    expect(skipRes.replyText).toContain("ignorada");

    // 7. /regra & /memoria
    const regraRes = await handleWhatsAppOwnerSelfCommand(
      "/regra João Sempre responda de forma direta e chame de parceiro",
      baseDeps,
    );
    expect(regraRes.ok).toBe(true);
    expect(regraRes.replyText).toContain("Regra de estilo salva para João");

    const memoriaRes = await handleWhatsAppOwnerSelfCommand("/memoria João", baseDeps);
    expect(memoriaRes.ok).toBe(true);
    expect(memoriaRes.replyText).toContain("Sempre responda de forma direta e chame de parceiro");
    expect(memoriaRes.replyText).toContain("Exemplos aprendidos*: 4");
    expect(memoriaRes.replyText).toContain("Fala parceiro!");
  });

  it("ignores old assistant messages before the user prompt in /ask and delivers reply even if turn-completed fires before final conversation snapshot", async () => {
    let capturedSink: TransportSink | null = null;
    let agentEventListener: ((event: any) => void) | null = null;
    const postAnswerSpy = vi.fn(() => Effect.succeed("msg-self-reply-race"));
    const reactSpy = vi.fn(() => Effect.void);
    const sendLocalMessage = vi.fn(() => Effect.succeed({}));
    const workspaceDir = "/tmp/openbot-test-self-cmd-race";
    rmSync(workspaceDir, { recursive: true, force: true });
    mkdirSync(workspaceDir, { recursive: true });

    const connectionRecord: MessagingConnectionRecord = {
      connectionId: "conn-wa-self-race",
      platform: "whatsapp",
      workspaceId: "5571988887777",
      workspaceName: "Local Owner",
      botUserId: "5571988887777",
      appId: "whatsapp",
      enabled: true,
      lastErrorCode: null,
      orchestratorAgentId: "agent-whatsapp-copilot",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    const adapter: MessagingAdapter = {
      platform: "whatsapp",
      identify: () =>
        Effect.succeed<ConnectionIdentity>({
          workspaceId: "5571988887777",
          workspaceName: "Local Owner",
          botUserId: "5571988887777",
          appId: "whatsapp",
          missingScopes: [],
        }),
      post: vi.fn(() => Effect.succeed("msg-1")),
      edit: vi.fn(() => Effect.succeed("msg-1")),
      postPrivate: vi.fn(() => Effect.void),
      react: reactSpy,
      postAnswer: postAnswerSpy,
      upload: vi.fn(() => Effect.succeed({ skipped: [], firstId: null })),
      history: vi.fn(() => Effect.succeed([])),
      recent: vi.fn(() => Effect.succeed({ messages: [] })),
      download: vi.fn(() => Effect.void),
      authorName: vi.fn(() => Effect.succeed("Local Owner")),
      placeName: vi.fn((p: string) => Effect.succeed(p)),
      places: vi.fn(() => Effect.succeed({ places: [] })),
      mention: (u: string) => `@${u}`,
    };

    const service = new MessagingService({
      threads: {
        store: {
          connections: () => [connectionRecord],
          connection: (id: string) => (id === connectionRecord.connectionId ? connectionRecord : null),
          connectionForWorkspace: () => connectionRecord,
          updateConnection: () => {},
          allowedRoles: () => [],
          linkByKey: () => null,
          pings: () => [],
        } as unknown as MessagingStore,
        history: { prune: () => [], forget: () => {} } as unknown as MessagingThreads["history"],
        onActivity: () => () => {},
        setContextSource: () => {},
        setOwnerPostSource: () => {},
        setHistorySource: () => {},
        setOutbound: () => {},
        receive: vi.fn() as unknown as MessagingThreads["receive"],
      } as unknown as MessagingThreads,
      agents: {
        listAgents: () => [
          {
            id: "agent-finpoint-race",
            name: "FinPoint",
            title: "Gestão Financeira",
            description: "FinPoint",
            notifications: true,
            provider: "antigravity",
            model: "gemini-3.8-flash",
            reasoningEffort: "low",
            threadId: "thread-finpoint-race",
            workspacePath: workspaceDir,
            preview: "Resposta antiga do turno anterior",
            updatedAt: new Date().toISOString(),
            avatarSeed: "finpoint",
            avatarHue: 120,
            avatarUrl: null,
          },
        ],
        respondToApproval: () => Effect.void,
        approvalExecutionThreadId: () => undefined,
        onEvent: (listener) => {
          agentEventListener = listener;
          return () => {
            agentEventListener = null;
          };
        },
        createAgentProfile: vi.fn(),
        createMemory: vi.fn(),
        ensureDeletable: () => Effect.void,
        deleteAgent: () => Effect.void,
        sidebarChatIds: () => new Set(),
        sendLocalMessage,
      },
      credentials: {
        keys: () => [connectionRecord.connectionId],
        status: () => "saved",
        get: () => ({ whatsappStoreKey: "dGVzdA==", storeId: "link-1", ownNumber: "1" }),
        set: () => Effect.void,
        clear: () => Effect.void,
        retain: () => Effect.void,
      },
      drivers: [
        {
          platform: "whatsapp",
          requiredCredential: "whatsappStoreKey",
          createAdapter: () => adapter,
          createTransport: () => ({
            start(sink) {
              capturedSink = sink;
              sink.state("connected");
            },
            reconnect() {},
            stop: () => Effect.void,
          }),
        },
      ],
      downloadsRoot: "/tmp/openbot-test-self-cmd-race-downloads",
    });

    await Effect.runPromise(service.start());

    // Send command from 12-digit Brazilian JID (557188887777@s.whatsapp.net) while workspace is 13-digit (5571988887777)
    capturedSink!.message({
      dedupKey: "557188887777@s.whatsapp.net:MSG-ASK-RACE-1",
      platformChannelId: "557188887777@s.whatsapp.net",
      threadKey: "dm",
      target: { platformChannelId: "557188887777@s.whatsapp.net", replyThreadId: "dm:MSG-ASK-RACE-1" },
      platformMessageId: "MSG-ASK-RACE-1",
      isDirect: true,
      requiresLink: false,
      authorId: "557188887777",
      text: "/ask FinPoint qual a despesa de hoje?",
      mentionedUserIds: [],
      files: [],
      fromMe: true,
    });
    await new Promise((resolve) => setTimeout(resolve, 50));

    // Verify instant reaction feedback: "received" then "done"
    expect(reactSpy).toHaveBeenCalledWith(
      { platformChannelId: "557188887777@s.whatsapp.net", replyThreadId: "dm:MSG-ASK-RACE-1" },
      "MSG-ASK-RACE-1",
      "received",
      true,
    );
    expect(reactSpy).toHaveBeenCalledWith(
      { platformChannelId: "557188887777@s.whatsapp.net", replyThreadId: "dm:MSG-ASK-RACE-1" },
      "MSG-ASK-RACE-1",
      "done",
      true,
    );

    const sentClientMsgId = (sendLocalMessage.mock.calls[0]?.[0] as any)?.clientMessageId;
    expect(sentClientMsgId).toMatch(/^wa-self-ask:/);

    // 1. Intermediate snapshot containing old assistant message + new user prompt (no new assistant reply yet)
    agentEventListener?.({
      type: "conversation",
      snapshot: {
        agentId: "agent-finpoint-race",
        threadId: "thread-finpoint-race",
        revision: 1,
        activeTurnId: "turn-race-1",
        messages: [
          {
            id: "msg-old-user",
            author: "user",
            text: "pergunta antiga",
          },
          {
            id: "msg-old-assistant",
            author: "assistant",
            text: "Resposta antiga do turno anterior",
          },
          {
            id: sentClientMsgId,
            author: "user",
            text: "qual a despesa de hoje?",
          },
        ],
      },
    });

    // 2. turn-completed fires BEFORE the final conversation snapshot with the new assistant message!
    agentEventListener?.({
      type: "turn-completed",
      agentId: "agent-finpoint-race",
      threadId: "thread-finpoint-race",
      turnId: "turn-race-1",
      status: "completed",
    });
    await new Promise((resolve) => setTimeout(resolve, 25));

    // Must NOT have posted the old assistant message! Still only the initial "Pedido enviado..." post.
    expect(postAnswerSpy).toHaveBeenCalledTimes(1);

    // 3. Final conversation snapshot arrives 30ms after turn-completed
    agentEventListener?.({
      type: "conversation",
      snapshot: {
        agentId: "agent-finpoint-race",
        threadId: "thread-finpoint-race",
        revision: 2,
        activeTurnId: null,
        messages: [
          {
            id: "msg-old-user",
            author: "user",
            text: "pergunta antiga",
          },
          {
            id: "msg-old-assistant",
            author: "assistant",
            text: "Resposta antiga do turno anterior",
          },
          {
            id: sentClientMsgId,
            author: "user",
            text: "qual a despesa de hoje?",
          },
          {
            id: "msg-new-assistant",
            author: "assistant",
            text: "A despesa de hoje foi R$ 310,00 em servidores.",
          },
        ],
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 40));

    expect(postAnswerSpy).toHaveBeenCalledTimes(2);
    expect(postAnswerSpy).toHaveBeenLastCalledWith(
      { platformChannelId: "557188887777@s.whatsapp.net", replyThreadId: null },
      "🤖 *[FinPoint]*:\nA despesa de hoje foi R$ 310,00 em servidores.",
      null,
    );

    rmSync(workspaceDir, { recursive: true, force: true });
    rmSync("/tmp/openbot-test-self-cmd-race-downloads", { recursive: true, force: true });
    await Effect.runPromise(service.stop());
  });

  it("wires /pendente, /1, /regra, and /memoria end-to-end in MessagingService", async () => {
    let capturedSink: TransportSink | null = null;
    let agentEventListener: ((event: any) => void) | null = null;
    const postAnswerSpy = vi.fn(() => Effect.succeed("msg-copilot-wire"));
    const sendLocalMessage = vi.fn(() => Effect.succeed({}));
    const workspaceDir = "/tmp/openbot-test-self-copilot-wire";
    rmSync(workspaceDir, { recursive: true, force: true });
    mkdirSync(workspaceDir, { recursive: true });

    const connectionRecord: MessagingConnectionRecord = {
      connectionId: "conn-wa-self-wire",
      platform: "whatsapp",
      workspaceId: "5511900000000",
      workspaceName: "Local Owner",
      botUserId: "5511900000000",
      appId: "whatsapp",
      enabled: true,
      lastErrorCode: null,
      orchestratorAgentId: "agent-whatsapp-copilot-wire",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    const service = new MessagingService({
      threads: {
        store: {
          connections: () => [connectionRecord],
          connection: (id: string) => (id === connectionRecord.connectionId ? connectionRecord : null),
          connectionForWorkspace: () => connectionRecord,
          updateConnection: () => {},
          allowedRoles: () => [],
          linkByKey: () => null,
          pings: () => [],
        } as unknown as MessagingStore,
        history: { prune: () => [], forget: () => {} } as unknown as MessagingThreads["history"],
        onActivity: () => () => {},
        setContextSource: () => {},
        setOwnerPostSource: () => {},
        setHistorySource: () => {},
        setOutbound: () => {},
        receive: vi.fn() as unknown as MessagingThreads["receive"],
      } as unknown as MessagingThreads,
      agents: {
        listAgents: () => [
          {
            id: "agent-whatsapp-copilot-wire",
            name: "Copiloto WhatsApp",
            title: "Copiloto",
            description: "Copiloto",
            notifications: true,
            provider: "antigravity",
            model: "gemini-3.8-flash",
            reasoningEffort: "low",
            threadId: "thread-copilot-wire",
            workspacePath: workspaceDir,
            preview: "",
            updatedAt: new Date().toISOString(),
            avatarSeed: "wa",
            avatarHue: 150,
            avatarUrl: null,
          },
        ],
        respondToApproval: () => Effect.void,
        approvalExecutionThreadId: () => undefined,
        onEvent: (listener) => {
          agentEventListener = listener;
          return () => {
            agentEventListener = null;
          };
        },
        createAgentProfile: vi.fn(),
        createMemory: vi.fn(),
        ensureDeletable: () => Effect.void,
        deleteAgent: () => Effect.void,
        sidebarChatIds: () => new Set(),
        sendLocalMessage,
      },
      credentials: {
        keys: () => [connectionRecord.connectionId],
        status: () => "saved",
        get: () => ({ whatsappStoreKey: "dGVzdA==", storeId: "link-1", ownNumber: "1" }),
        set: () => Effect.void,
        clear: () => Effect.void,
        retain: () => Effect.void,
      },
      drivers: [
        {
          platform: "whatsapp",
          requiredCredential: "whatsappStoreKey",
          createAdapter: () => ({
            platform: "whatsapp",
            identify: () =>
              Effect.succeed<ConnectionIdentity>({
                workspaceId: "5511900000000",
                workspaceName: "Local Owner",
                botUserId: "5511900000000",
                appId: "whatsapp",
                missingScopes: [],
              }),
            post: vi.fn(() => Effect.succeed("msg-1")),
            edit: vi.fn(() => Effect.succeed("msg-1")),
            postPrivate: vi.fn(() => Effect.void),
            react: vi.fn(() => Effect.void),
            postAnswer: postAnswerSpy,
            upload: vi.fn(() => Effect.succeed({ skipped: [], firstId: null })),
            history: vi.fn(() => Effect.succeed([])),
            recent: vi.fn(() => Effect.succeed({ messages: [] })),
            download: vi.fn(() => Effect.void),
            authorName: vi.fn((u: string) => Effect.succeed(u === "5511999999999" ? "João" : "Local Owner")),
            placeName: vi.fn((p: string) => Effect.succeed(p)),
            places: vi.fn(() => Effect.succeed({ places: [] })),
            mention: (u: string) => `@${u}`,
          }),
          createTransport: () => ({
            start(sink) {
              capturedSink = sink;
              sink.state("connected");
            },
            reconnect() {},
            stop: () => Effect.void,
          }),
        },
      ],
      downloadsRoot: "/tmp/openbot-test-self-copilot-wire-downloads",
    });

    await Effect.runPromise(service.start());

    // 1. Incoming message from João -> Copilot generates a pending uiBlock
    capturedSink!.message({
      dedupKey: "5511999999999@s.whatsapp.net:MSG-JOAO-1",
      platformChannelId: "5511999999999@s.whatsapp.net",
      threadKey: "dm",
      target: { platformChannelId: "5511999999999@s.whatsapp.net", replyThreadId: null },
      platformMessageId: "MSG-JOAO-1",
      isDirect: true,
      requiresLink: false,
      authorId: "5511999999999",
      text: "Consegue revisar o contrato hoje?",
      mentionedUserIds: [],
      files: [],
      fromMe: false,
    });
    await new Promise((resolve) => setTimeout(resolve, 40));

    agentEventListener?.({
      type: "conversation",
      snapshot: {
        agentId: "agent-whatsapp-copilot-wire",
        threadId: "thread-copilot-wire",
        revision: 1,
        activeTurnId: "turn-wire-1",
        messages: [
          {
            id: "question-prompt:turn-wire-1:req-1",
            uiBlock: {
              version: 1,
              blockId: "block-wire-1",
              spec: {
                type: "quick_replies",
                title: "Responder para João",
                allowText: true,
                options: [
                  { id: "opt1", label: "Consigo sim, te mando até as 18h!" },
                  { id: "opt2", label: "Amanhã cedo reviso sem falta" },
                ],
              },
              state: {
                status: "pending",
              },
            },
          },
        ],
      },
    });

    // 2. Owner checks `/pendente` in Self-Chat
    capturedSink!.message({
      dedupKey: "5511900000000@s.whatsapp.net:MSG-SELF-PEND-1",
      platformChannelId: "5511900000000@s.whatsapp.net",
      threadKey: "dm",
      target: { platformChannelId: "5511900000000@s.whatsapp.net", replyThreadId: null },
      platformMessageId: "MSG-SELF-PEND-1",
      isDirect: true,
      requiresLink: false,
      authorId: "5511900000000",
      text: "/pendente",
      mentionedUserIds: [],
      files: [],
      fromMe: true,
    });
    await new Promise((resolve) => setTimeout(resolve, 40));

    expect(postAnswerSpy).toHaveBeenLastCalledWith(
      { platformChannelId: "5511900000000@s.whatsapp.net", replyThreadId: null },
      expect.stringContaining("Consigo sim, te mando até as 18h!"),
      null,
    );

    // 3. Owner approves option 1 via `/1` from phone Self-Chat -> sends to João and confirms in Self-Chat
    capturedSink!.message({
      dedupKey: "5511900000000@s.whatsapp.net:MSG-SELF-OPT1",
      platformChannelId: "5511900000000@s.whatsapp.net",
      threadKey: "dm",
      target: { platformChannelId: "5511900000000@s.whatsapp.net", replyThreadId: null },
      platformMessageId: "MSG-SELF-OPT1",
      isDirect: true,
      requiresLink: false,
      authorId: "5511900000000",
      text: "/1",
      mentionedUserIds: [],
      files: [],
      fromMe: true,
    });
    await new Promise((resolve) => setTimeout(resolve, 40));

    expect(postAnswerSpy).toHaveBeenCalledWith(
      { platformChannelId: "5511999999999@s.whatsapp.net", replyThreadId: null },
      "Consigo sim, te mando até as 18h!",
      null,
    );

    // 4. Owner saves a style rule via `/regra` and inspects via `/memoria`
    capturedSink!.message({
      dedupKey: "5511900000000@s.whatsapp.net:MSG-SELF-REGRA",
      platformChannelId: "5511900000000@s.whatsapp.net",
      threadKey: "dm",
      target: { platformChannelId: "5511900000000@s.whatsapp.net", replyThreadId: null },
      platformMessageId: "MSG-SELF-REGRA",
      isDirect: true,
      requiresLink: false,
      authorId: "5511900000000",
      text: "/regra João Tratar de forma cordial e objetiva",
      mentionedUserIds: [],
      files: [],
      fromMe: true,
    });
    await new Promise((resolve) => setTimeout(resolve, 40));

    capturedSink!.message({
      dedupKey: "5511900000000@s.whatsapp.net:MSG-SELF-MEMORIA",
      platformChannelId: "5511900000000@s.whatsapp.net",
      threadKey: "dm",
      target: { platformChannelId: "5511900000000@s.whatsapp.net", replyThreadId: null },
      platformMessageId: "MSG-SELF-MEMORIA",
      isDirect: true,
      requiresLink: false,
      authorId: "5511900000000",
      text: "/memoria João",
      mentionedUserIds: [],
      files: [],
      fromMe: true,
    });
    await new Promise((resolve) => setTimeout(resolve, 40));

    expect(postAnswerSpy).toHaveBeenLastCalledWith(
      { platformChannelId: "5511900000000@s.whatsapp.net", replyThreadId: null },
      expect.stringContaining("Tratar de forma cordial e objetiva"),
      null,
    );

    rmSync(workspaceDir, { recursive: true, force: true });
    rmSync("/tmp/openbot-test-self-copilot-wire-downloads", { recursive: true, force: true });
    await Effect.runPromise(service.stop());
  });
});
