import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
import { whatsAppInbound } from "./whatsapp-events";
import { senderDecision, type WhatsAppSenderRules } from "./whatsapp-senders";

const DEFAULT_RULES: WhatsAppSenderRules = {
  ownNumber: true,
  contacts: new Map([["5511999999999", "João"]]),
  groups: new Set(),
  readOnly: new Set(),
};

describe("WhatsApp Copilot anti-loop protection", () => {
  it("senderDecision returns { type: 'save' } and never { type: 'allow' } when fromMe is true (even in self-chat)", () => {
    const selfChatFromMe = senderDecision(DEFAULT_RULES, {
      isGroup: false,
      chatJid: "5511900000000@s.whatsapp.net",
      authorNumber: "5511900000000",
      contactNumber: null,
      isSelfChat: true,
      fromMe: true,
    });
    expect(selfChatFromMe).toEqual({ type: "save" });
    expect(selfChatFromMe.type).not.toBe("allow");

    const directChatFromMe = senderDecision(DEFAULT_RULES, {
      isGroup: false,
      chatJid: "5511999999999@s.whatsapp.net",
      authorNumber: "5511900000000",
      contactNumber: "5511999999999",
      isSelfChat: false,
      fromMe: true,
    });
    expect(directChatFromMe).toEqual({ type: "save" });
    expect(directChatFromMe.type).not.toBe("allow");
  });

  it("senderDecision returns { type: 'allow' } when fromMe is false for incoming contact messages", () => {
    const incomingFromContact = senderDecision(DEFAULT_RULES, {
      isGroup: false,
      chatJid: "5511999999999@s.whatsapp.net",
      authorNumber: "5511999999999",
      contactNumber: "5511999999999",
      isSelfChat: false,
      fromMe: false,
    });
    expect(incomingFromContact).toEqual({ type: "allow" });
  });

  it("MessagingService in WhatsApp mode never calls threads.receive (never posts 'Working...' back to WhatsApp)", async () => {
    let capturedSink: TransportSink | null = null;
    const connectionRecord: MessagingConnectionRecord = {
      connectionId: "conn-wa-1",
      platform: "whatsapp",
      workspaceId: "5511900000000",
      workspaceName: "Local Owner (+••••0000)",
      botUserId: "5511900000000",
      appId: "whatsapp",
      enabled: true,
      lastErrorCode: null,
      orchestratorAgentId: "agent-whatsapp-copilot-test",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    const postAnswerSpy = vi.fn(() => Effect.succeed("msg-ans-1"));
    const adapterPost = vi.fn(() => Effect.succeed("msg-status-1"));
    const adapter: MessagingAdapter = {
      platform: "whatsapp",
      identify: () =>
        Effect.succeed<ConnectionIdentity>({
          workspaceId: "5511900000000",
          workspaceName: "Local Owner (+••••0000)",
          botUserId: "5511900000000",
          appId: "whatsapp",
          missingScopes: [],
        }),
      post: adapterPost,
      edit: vi.fn(() => Effect.succeed("msg-edit-1")),
      postPrivate: vi.fn(() => Effect.void),
      react: vi.fn(() => Effect.void),
      postAnswer: postAnswerSpy,
      upload: vi.fn(() => Effect.succeed({ skipped: [], firstId: null })),
      history: vi.fn(() => Effect.succeed([])),
      recent: vi.fn(() => Effect.succeed({ messages: [] })),
      download: vi.fn(() => Effect.void),
      authorName: vi.fn((userId: string) => Effect.succeed(userId === "5511999999999" ? "João" : "Local Owner")),
      placeName: vi.fn((placeId: string) => Effect.succeed(placeId)),
      places: vi.fn(() => Effect.succeed({ places: [] })),
      mention: (userId: string) => `@${userId}`,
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

    const threadsReceive = vi.fn(() =>
      Effect.die(new Error("threads.receive should NEVER be called for WhatsApp")),
    );
    const sendLocalMessage = vi.fn(() => Effect.succeed({}));

    const storePartial: Partial<MessagingStore> = {
      connections: () => [connectionRecord],
      connection: (id) => (id === connectionRecord.connectionId ? connectionRecord : null),
      connectionForWorkspace: () => connectionRecord,
      updateConnection: () => {},
      allowedRoles: () => [],
      linkByKey: () => null,
      pings: () => [],
    };

    const threadsPartial: Partial<MessagingThreads> = {
      store: storePartial as MessagingStore,
      history: {
        prune: () => [],
        forget: () => {},
      } as unknown as MessagingThreads["history"],
      onActivity: () => () => {},
      setContextSource: () => {},
      setOwnerPostSource: () => {},
      setHistorySource: () => {},
      setOutbound: () => {},
      receive: threadsReceive as unknown as MessagingThreads["receive"],
    };

    let agentEventListener: ((event: any) => void) | null = null;
    const service = new MessagingService({
      threads: threadsPartial as MessagingThreads,
      agents: {
        listAgents: () => [
          {
            id: "agent-whatsapp-copilot-test",
            name: "Copiloto WhatsApp",
            title: "Sugestão de Respostas WhatsApp",
            description: "Copiloto",
            notifications: true,
            provider: "antigravity",
            model: "gemini-3.8-flash",
            reasoningEffort: "low",
            threadId: "openbot-thread-agent-whatsapp-copilot-test",
            workspacePath: "/tmp/openbot-test-wa-agent",
            preview: "No messages yet",
            updatedAt: new Date().toISOString(),
            avatarSeed: "whatsapp-orchestrator",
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
      drivers: [driver],
      downloadsRoot: "/tmp/openbot-test-downloads",
    });

    await Effect.runPromise(service.start());
    expect(capturedSink).not.toBeNull();

    // 1. Incoming message from third-party contact -> forwards to Copilot local chat, never calls threads.receive
    const contactMessage: InboundMessage = {
      dedupKey: "5511999999999@s.whatsapp.net:MSG-1",
      platformChannelId: "5511999999999@s.whatsapp.net",
      threadKey: "dm",
      target: { platformChannelId: "5511999999999@s.whatsapp.net", replyThreadId: null },
      platformMessageId: "MSG-1",
      isDirect: true,
      requiresLink: false,
      authorId: "5511999999999",
      text: "Oi, tudo bem?",
      mentionedUserIds: [],
      files: [],
      fromMe: false,
    };
    capturedSink!.message(contactMessage);
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(sendLocalMessage).toHaveBeenCalledTimes(1);
    expect(threadsReceive).not.toHaveBeenCalled();
    expect(adapterPost).not.toHaveBeenCalled();

    // 2. While Copilot turn/prompt is active, consecutive burst messages are buffered and only sent after turn-completed
    capturedSink!.message({
      ...contactMessage,
      dedupKey: "5511999999999@s.whatsapp.net:MSG-1B",
      platformMessageId: "MSG-1B",
      text: "Segunda mensagem seguida",
    });
    capturedSink!.message({
      ...contactMessage,
      dedupKey: "5511999999999@s.whatsapp.net:MSG-1C",
      platformMessageId: "MSG-1C",
      text: "Terceira mensagem seguida",
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    // Still 1 because MSG-1 turn has not completed yet (prevents cancelling active ask_ui prompt!)
    expect(sendLocalMessage).toHaveBeenCalledTimes(1);

    agentEventListener?.({
      type: "turn-completed",
      agentId: "agent-whatsapp-copilot-test",
      threadId: "openbot-thread-agent-whatsapp-copilot-test",
      turnId: "turn-1",
      status: "completed",
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(sendLocalMessage).toHaveBeenCalledTimes(2);
    expect((sendLocalMessage.mock.calls[1]?.[0] as any)?.text).toContain(
      "Segunda mensagem seguida / Terceira mensagem seguida",
    );

    // 3. Self-chat / fromMe message -> completely ignored, never calls sendLocalMessage or threads.receive
    const selfMessage: InboundMessage = {
      dedupKey: "5511900000000@s.whatsapp.net:MSG-2",
      platformChannelId: "5511900000000@s.whatsapp.net",
      threadKey: "dm",
      target: { platformChannelId: "5511900000000@s.whatsapp.net", replyThreadId: "dm:MSG-2" },
      platformMessageId: "MSG-2",
      isDirect: true,
      requiresLink: false,
      authorId: "5511900000000",
      text: "Working...",
      mentionedUserIds: [],
      files: [],
      fromMe: true,
    };
    capturedSink!.message(selfMessage);
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(sendLocalMessage).toHaveBeenCalledTimes(2);
    expect(threadsReceive).not.toHaveBeenCalled();
    expect(adapterPost).not.toHaveBeenCalled();

    // 4. Instant 0ms auto-send when user clicks a quick_replies option in uiBlock
    agentEventListener?.({
      type: "conversation",
      snapshot: {
        agentId: "agent-whatsapp-copilot-test",
        threadId: "openbot-thread-agent-whatsapp-copilot-test",
        revision: 1,
        activeTurnId: "turn-2",
        messages: [
          {
            id: "question-prompt:turn-2:req-1",
            uiBlock: {
              version: 1,
              blockId: "block-qr-1",
              spec: {
                type: "quick_replies",
                title: "Responder para João",
                allowText: true,
                options: [
                  { id: "opt1", label: "blz mano" },
                  { id: "opt2", label: "ja vejo aqui" },
                ],
              },
              state: {
                status: "answered",
                response: { actionId: "opt1" },
              },
            },
          },
        ],
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(postAnswerSpy).toHaveBeenCalledWith(
      { platformChannelId: "5511999999999@s.whatsapp.net", replyThreadId: null },
      "blz mano",
      null,
    );
    const learnedMemory = JSON.parse(
      readFileSync(join("/tmp/openbot-test-wa-agent", ".whatsapp-contact-memory.json"), "utf8"),
    );
    expect(learnedMemory.contacts["5511999999999@s.whatsapp.net"]).toMatchObject({
      contactName: "João",
      examples: [
        {
          incoming: "Segunda mensagem seguida / Terceira mensagem seguida",
          reply: "blz mano",
        },
      ],
    });
    rmSync("/tmp/openbot-test-wa-agent", { recursive: true, force: true });

    await Effect.runPromise(service.stop());
  });

  it("whatsAppInbound extracts stickerMessage as image/webp sticker.webp and MessagingService summarizes PDF media", async () => {
    const now = Date.now();
    const chats = new WhatsAppChatState();
    const event = await whatsAppInbound(
      {
        key: {
          remoteJid: "5511999999999@s.whatsapp.net",
          id: "MSG-STICKER-1",
          fromMe: false,
        },
        messageTimestamp: Math.floor(now / 1000),
        pushName: "João",
        message: {
          stickerMessage: {
            mimetype: "image/webp",
            fileLength: 4096,
          },
        },
      } as any,
      {
        me: { number: "5511900000000", lid: null },
        openedAt: now - 10_000,
        now,
        rules: DEFAULT_RULES,
        chats,
        isOwnPost: () => false,
        threadOf: () => null,
        numberForLid: async () => null,
      },
    );

    expect(event?.type).toBe("message");
    if (event?.type === "message") {
      expect(event.message.files).toEqual([
        {
          id: "5511999999999@s.whatsapp.net|MSG-STICKER-1",
          name: "sticker.webp",
          mimeType: "image/webp",
          size: 4096,
          url: "5511999999999@s.whatsapp.net|MSG-STICKER-1",
        },
      ]);
    }

    const tmpDir = "/tmp/openbot-test-wa-pdf";
    mkdirSync(tmpDir, { recursive: true });
    const pdfPath = join(tmpDir, "contrato.pdf");
    writeFileSync(pdfPath, Buffer.from("%PDF-1.4 mock content"));

    const prevKey = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = "test-gemini-key";
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [{ text: "Contrato de prestação de serviços com vencimento dia 10." }],
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    let capturedSink: TransportSink | null = null;
    const sendLocalMessage = vi.fn(() => Effect.succeed({}));
    const connectionRecord: MessagingConnectionRecord = {
      connectionId: "conn-wa-pdf",
      platform: "whatsapp",
      workspaceId: "5511900000000",
      workspaceName: "Local Owner",
      botUserId: "5511900000000",
      appId: "whatsapp",
      enabled: true,
      lastErrorCode: null,
      orchestratorAgentId: "agent-whatsapp-copilot-pdf",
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
            id: "agent-whatsapp-copilot-pdf",
            name: "Copiloto WhatsApp",
            title: "Copiloto",
            description: "Copiloto",
            notifications: true,
            provider: "antigravity",
            model: "gemini-3.8-flash",
            reasoningEffort: "low",
            threadId: "thread-pdf",
            workspacePath: tmpDir,
            preview: "",
            updatedAt: new Date().toISOString(),
            avatarSeed: "wa",
            avatarHue: 150,
            avatarUrl: null,
          },
        ],
        respondToApproval: () => Effect.void,
        approvalExecutionThreadId: () => undefined,
        onEvent: () => () => {},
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
            postAnswer: vi.fn(() => Effect.succeed("msg-1")),
            upload: vi.fn(() => Effect.succeed({ skipped: [], firstId: null })),
            history: vi.fn(() => Effect.succeed([])),
            recent: vi.fn(() => Effect.succeed({ messages: [] })),
            download: vi.fn(() => Effect.void),
            authorName: vi.fn(() => Effect.succeed("João")),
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
      downloadsRoot: tmpDir,
    });

    await Effect.runPromise(service.start());
    capturedSink!.message({
      dedupKey: "5511999999999@s.whatsapp.net:MSG-PDF-1",
      platformChannelId: "5511999999999@s.whatsapp.net",
      threadKey: "dm",
      target: { platformChannelId: "5511999999999@s.whatsapp.net", replyThreadId: null },
      platformMessageId: "MSG-PDF-1",
      isDirect: true,
      requiresLink: false,
      authorId: "5511999999999",
      text: "Segue o contrato",
      mentionedUserIds: [],
      files: [
        {
          id: "file-pdf-1",
          name: "contrato.pdf",
          mimeType: "application/pdf",
          size: 20,
          url: "file-pdf-1",
          path: pdfPath,
        } as any,
      ],
      fromMe: false,
    });
    await new Promise((resolve) => setTimeout(resolve, 60));

    expect(sendLocalMessage).toHaveBeenCalledTimes(1);
    expect((sendLocalMessage.mock.calls[0]?.[0] as any)?.text).toContain(
      "📄 (PDF: Contrato de prestação de serviços com vencimento dia 10.) — Segue o contrato",
    );

    fetchSpy.mockRestore();
    if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevKey;
    rmSync(tmpDir, { recursive: true, force: true });
    await Effect.runPromise(service.stop());
  });

  it("supports WhatsApp Focus/VIP Mode (non-VIP queued in digest with optional auto-reply while VIP Amor goes through immediately) and quick emoji reactions", async () => {
    let capturedSink: TransportSink | null = null;
    let agentEventListener: ((event: any) => void) | null = null;
    const sendLocalMessage = vi.fn(() => Effect.succeed({}));
    const postAnswerSpy = vi.fn(() => Effect.succeed("msg-ans-focus"));
    const addEmojiSpy = vi.fn(() => Effect.void);

    const connectionRecord: MessagingConnectionRecord = {
      connectionId: "conn-wa-focus",
      platform: "whatsapp",
      workspaceId: "5511900000000",
      workspaceName: "Local Owner",
      botUserId: "5511900000000",
      appId: "whatsapp",
      enabled: true,
      lastErrorCode: null,
      orchestratorAgentId: "agent-whatsapp-focus",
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
            id: "agent-whatsapp-focus",
            name: "Copiloto WhatsApp",
            title: "Copiloto",
            description: "Copiloto",
            notifications: true,
            provider: "antigravity",
            model: "gemini-3.8-flash",
            reasoningEffort: "low",
            threadId: "thread-focus",
            workspacePath: "/tmp/openbot-test-wa-focus",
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
            addEmoji: addEmojiSpy,
            postAnswer: postAnswerSpy,
            upload: vi.fn(() => Effect.succeed({ skipped: [], firstId: null })),
            history: vi.fn(() => Effect.succeed([])),
            recent: vi.fn(() => Effect.succeed({ messages: [] })),
            download: vi.fn(() => Effect.void),
            authorName: vi.fn((userId: string) =>
              Effect.succeed(userId === "5511988887777" ? "Amor" : "Carlos Comercial"),
            ),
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
      downloadsRoot: "/tmp/openbot-test-downloads-focus",
    });

    await Effect.runPromise(service.start());

    const focusState = service.setWhatsAppFocusMode({
      enabled: true,
      vipContacts: ["amor", "5511988887777"],
      autoReplyText: "Estou em modo foco agora, já te respondo!",
    });
    expect(focusState.enabled).toBe(true);
    expect(focusState.digestCount).toBe(0);

    // 1. Non-VIP message -> queued in digest, does NOT interrupt user via sendLocalMessage, sends autoReply once
    capturedSink!.message({
      dedupKey: "5511977777777@s.whatsapp.net:MSG-NONVIP-1",
      platformChannelId: "5511977777777@s.whatsapp.net",
      threadKey: "dm",
      target: { platformChannelId: "5511977777777@s.whatsapp.net", replyThreadId: null },
      platformMessageId: "MSG-NONVIP-1",
      isDirect: true,
      requiresLink: false,
      authorId: "5511977777777",
      text: "Oi, podemos falar sobre o orçamento?",
      mentionedUserIds: [],
      files: [],
      fromMe: false,
    });
    await new Promise((resolve) => setTimeout(resolve, 40));

    expect(sendLocalMessage).not.toHaveBeenCalled();
    const afterNonVip = service.getWhatsAppFocusMode();
    expect(afterNonVip.digestCount).toBe(1);
    expect(afterNonVip.digest[0]).toMatchObject({
      authorName: "Carlos Comercial",
      platformChannelId: "5511977777777@s.whatsapp.net",
      text: "Oi, podemos falar sobre o orçamento?",
    });
    expect(postAnswerSpy).toHaveBeenCalledTimes(1);
    expect(postAnswerSpy).toHaveBeenCalledWith(
      { platformChannelId: "5511977777777@s.whatsapp.net", replyThreadId: null },
      "Estou em modo foco agora, já te respondo!",
      null,
    );

    // 2. VIP message ("Amor" / 5511988887777) -> bypasses Focus Mode immediately!
    capturedSink!.message({
      dedupKey: "5511988887777@s.whatsapp.net:MSG-VIP-1",
      platformChannelId: "5511988887777@s.whatsapp.net",
      threadKey: "dm",
      target: { platformChannelId: "5511988887777@s.whatsapp.net", replyThreadId: null },
      platformMessageId: "MSG-VIP-1",
      isDirect: true,
      requiresLink: false,
      authorId: "5511988887777",
      text: "Amor, passa no mercado?",
      mentionedUserIds: [],
      files: [],
      fromMe: false,
    });
    await new Promise((resolve) => setTimeout(resolve, 40));

    expect(sendLocalMessage).toHaveBeenCalledTimes(1);
    expect((sendLocalMessage.mock.calls[0]?.[0] as any)?.text).toContain("Amor");
    expect(service.getWhatsAppFocusMode().digestCount).toBe(1);

    // 3. Quick reaction action ("react_heart") reacts to lastMessageId cleanly
    agentEventListener?.({
      type: "conversation",
      snapshot: {
        agentId: "agent-whatsapp-focus",
        threadId: "thread-focus",
        revision: 1,
        activeTurnId: "turn-focus-1",
        messages: [
          {
            id: "question-prompt:turn-focus-1:req-1",
            uiBlock: {
              version: 1,
              blockId: "block-qr-react-1",
              spec: {
                type: "quick_replies",
                title: "Responder para Amor",
                allowText: true,
                options: [{ id: "opt1", label: "Passo sim amor" }],
              },
              state: {
                status: "answered",
                response: { actionId: "react_heart" },
              },
            },
          },
        ],
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(addEmojiSpy).toHaveBeenCalledWith(
      { platformChannelId: "5511988887777@s.whatsapp.net", replyThreadId: null },
      "MSG-VIP-1",
      "❤️",
    );

    rmSync("/tmp/openbot-test-wa-focus", { recursive: true, force: true });
    rmSync("/tmp/openbot-test-downloads-focus", { recursive: true, force: true });
    await Effect.runPromise(service.stop());
  });

  it("saves manual reply (_text) with corrected: true and rejectedOptions, and formats [Correção manual prioritária] in .whatsapp-context.txt", async () => {
    let capturedSink: TransportSink | null = null;
    let agentEventListener: ((event: any) => void) | null = null;
    const sendLocalMessage = vi.fn(() => Effect.succeed({}));
    const postAnswerSpy = vi.fn(() => Effect.succeed("msg-ans-manual"));
    const workspacePath = "/tmp/openbot-test-wa-pinned-style";
    rmSync(workspacePath, { recursive: true, force: true });

    const connectionRecord: MessagingConnectionRecord = {
      connectionId: "conn-wa-style",
      platform: "whatsapp",
      workspaceId: "5511900000000",
      workspaceName: "Local Owner",
      botUserId: "5511900000000",
      appId: "whatsapp",
      enabled: true,
      lastErrorCode: null,
      orchestratorAgentId: "agent-whatsapp-style",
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
          allowedSenders: () => [{ id: "5511999999999", kind: "contact", name: "João", readOnly: false }],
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
            id: "agent-whatsapp-style",
            name: "Copiloto WhatsApp",
            title: "Copiloto",
            description: "Copiloto",
            notifications: true,
            provider: "antigravity",
            model: "gemini-3.8-flash",
            reasoningEffort: "low",
            threadId: "thread-style",
            workspacePath,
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
            authorName: vi.fn(() => Effect.succeed("João")),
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
      downloadsRoot: "/tmp/openbot-test-downloads-style",
    });

    await Effect.runPromise(service.start());

    capturedSink!.message({
      dedupKey: "5511999999999@s.whatsapp.net:MSG-STYLE-1",
      platformChannelId: "5511999999999@s.whatsapp.net",
      threadKey: "dm",
      target: { platformChannelId: "5511999999999@s.whatsapp.net", replyThreadId: null },
      platformMessageId: "MSG-STYLE-1",
      isDirect: true,
      requiresLink: false,
      authorId: "5511999999999",
      text: "Bora fechar aquele projeto hoje?",
      mentionedUserIds: [],
      files: [],
      fromMe: false,
    });
    await new Promise((resolve) => setTimeout(resolve, 40));

    // User manually types custom response via _text instead of picking opt1/opt2/opt3
    agentEventListener?.({
      type: "conversation",
      snapshot: {
        agentId: "agent-whatsapp-style",
        threadId: "thread-style",
        revision: 1,
        activeTurnId: "turn-style-1",
        messages: [
          {
            id: "question-prompt:turn-style-1:req-1",
            uiBlock: {
              version: 1,
              blockId: "block-qr-manual-1",
              spec: {
                type: "quick_replies",
                title: "Responder para João",
                allowText: true,
                options: [
                  { id: "opt1", label: "Vamos sim, claro!" },
                  { id: "opt2", label: "Com certeza, João." },
                  { id: "opt3", label: "Pode deixar comigo." },
                ],
              },
              state: {
                status: "answered",
                response: { actionId: "_text", text: "bora mano, fechou demais" },
              },
            },
          },
        ],
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 40));

    expect(postAnswerSpy).toHaveBeenCalledWith(
      { platformChannelId: "5511999999999@s.whatsapp.net", replyThreadId: null },
      "bora mano, fechou demais",
      null,
    );

    const memoryJson = JSON.parse(readFileSync(join(workspacePath, ".whatsapp-contact-memory.json"), "utf8"));
    expect(memoryJson.contacts["5511999999999@s.whatsapp.net"]).toMatchObject({
      contactName: "João",
      examples: [
        {
          incoming: "Bora fechar aquele projeto hoje?",
          reply: "bora mano, fechou demais",
          corrected: true,
          rejectedOptions: ["Vamos sim, claro!", "Com certeza, João.", "Pode deixar comigo."],
        },
      ],
    });

    // Complete turn and trigger a second message from João so .whatsapp-context.txt is regenerated
    agentEventListener?.({
      type: "turn-completed",
      agentId: "agent-whatsapp-style",
      threadId: "thread-style",
      turnId: "turn-style-1",
      status: "completed",
    });
    capturedSink!.message({
      dedupKey: "5511999999999@s.whatsapp.net:MSG-STYLE-2",
      platformChannelId: "5511999999999@s.whatsapp.net",
      threadKey: "dm",
      target: { platformChannelId: "5511999999999@s.whatsapp.net", replyThreadId: null },
      platformMessageId: "MSG-STYLE-2",
      isDirect: true,
      requiresLink: false,
      authorId: "5511999999999",
      text: "Show, te mando o link!",
      mentionedUserIds: [],
      files: [],
      fromMe: false,
    });
    await new Promise((resolve) => setTimeout(resolve, 40));

    const contextTxt = readFileSync(join(workspacePath, ".whatsapp-context.txt"), "utf8");
    expect(contextTxt).toContain(
      '- [Correção manual prioritária] Quando João disse "Bora fechar aquele projeto hoje?" -> você preferiu responder: "bora mano, fechou demais" (evitando: "Vamos sim, claro!", "Com certeza, João.", "Pode deixar comigo.")',
    );

    rmSync(workspacePath, { recursive: true, force: true });
    await Effect.runPromise(service.stop());
  });

  it("supports sendProactiveWhatsAppMessage and scheduleWhatsAppMessage (schedule, list, fire, and cancel)", async () => {
    let capturedSink: TransportSink | null = null;
    const postAnswerSpy = vi.fn(() => Effect.succeed("msg-proactive-1"));

    const connectionRecord: MessagingConnectionRecord = {
      connectionId: "conn-wa-proactive",
      platform: "whatsapp",
      workspaceId: "5511900000000",
      workspaceName: "Local Owner",
      botUserId: "5511900000000",
      appId: "whatsapp",
      enabled: true,
      lastErrorCode: null,
      orchestratorAgentId: "agent-whatsapp-proactive",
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
          allowedSenders: () => [{ id: "5511999999999", kind: "contact", name: "João", readOnly: false }],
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
        listAgents: () => [],
        respondToApproval: () => Effect.void,
        approvalExecutionThreadId: () => undefined,
        onEvent: () => () => {},
        createAgentProfile: vi.fn(),
        createMemory: vi.fn(),
        ensureDeletable: () => Effect.void,
        deleteAgent: () => Effect.void,
        sidebarChatIds: () => new Set(),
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
            authorName: vi.fn(() => Effect.succeed("João")),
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
      downloadsRoot: "/tmp/openbot-test-downloads-proactive",
    });

    await Effect.runPromise(service.start());
    expect(capturedSink).not.toBeNull();

    // 1. Immediate proactive send resolves "João" -> "5511999999999@s.whatsapp.net"
    const sent = await service.sendProactiveWhatsAppMessage({
      contact: "João",
      text: "Fala mano, tudo certo?",
    });
    expect(sent).toEqual({
      ok: true,
      connectionId: "conn-wa-proactive",
      platformChannelId: "5511999999999@s.whatsapp.net",
      messageId: "msg-proactive-1",
    });
    expect(postAnswerSpy).toHaveBeenCalledTimes(1);
    expect(postAnswerSpy).toHaveBeenCalledWith(
      { platformChannelId: "5511999999999@s.whatsapp.net", replyThreadId: null },
      "Fala mano, tudo certo?",
      null,
    );

    // 2. Schedule a message that will fire after 30ms and one that will be cancelled
    const scheduledToFire = service.scheduleWhatsAppMessage({
      contact: "João",
      text: "Lembrete agendado automatico",
      delayMs: 30,
    });
    const scheduledToCancel = service.scheduleWhatsAppMessage({
      contact: "5511999999999",
      text: "Mensagem que sera cancelada",
      delayMs: 500,
    });

    const listedBefore = service.listScheduledWhatsAppMessages();
    expect(listedBefore).toHaveLength(2);
    expect(listedBefore.find((m) => m.id === scheduledToFire.id)?.status).toBe("pending");
    expect(listedBefore.find((m) => m.id === scheduledToCancel.id)?.status).toBe("pending");

    const cancelled = service.cancelScheduledWhatsAppMessage(scheduledToCancel.id);
    expect(cancelled).toEqual({ ok: true, id: scheduledToCancel.id, status: "cancelled" });

    await new Promise((resolve) => setTimeout(resolve, 60));

    expect(postAnswerSpy).toHaveBeenCalledTimes(2);
    expect(postAnswerSpy).toHaveBeenLastCalledWith(
      { platformChannelId: "5511999999999@s.whatsapp.net", replyThreadId: null },
      "Lembrete agendado automatico",
      null,
    );

    const listedAfter = service.listScheduledWhatsAppMessages();
    expect(listedAfter.find((m) => m.id === scheduledToFire.id)?.status).toBe("sent");
    expect(listedAfter.find((m) => m.id === scheduledToCancel.id)?.status).toBe("cancelled");

    rmSync("/tmp/openbot-test-downloads-proactive", { recursive: true, force: true });
    await Effect.runPromise(service.stop());
  });

  it("persists focusMode and scheduledMessages across restarts, prevents 32-bit setTimeout overflow, honors custom schedule ID, prunes >100 completed schedules, and injects customRules in .whatsapp-context.txt", async () => {
    const stateDir = "/tmp/openbot-test-wa-persist-state";
    const workspacePath = "/tmp/openbot-test-wa-custom-rules";
    rmSync(stateDir, { recursive: true, force: true });
    rmSync(workspacePath, { recursive: true, force: true });
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(workspacePath, { recursive: true });

    const prevAutoDir = process.env.OPENBOT_AUTOMATION_DIR;
    process.env.OPENBOT_AUTOMATION_DIR = stateDir;

    try {
      const postAnswerSpy = vi.fn(() => Effect.succeed("msg-persist-1"));
      const sendLocalMessage = vi.fn(() => Effect.succeed({}));
      let capturedSink: TransportSink | null = null;

      const connectionRecord: MessagingConnectionRecord = {
        connectionId: "conn-wa-persist",
        platform: "whatsapp",
        workspaceId: "5511900000000",
        workspaceName: "Local Owner",
        botUserId: "5511900000000",
        appId: "whatsapp",
        enabled: true,
        lastErrorCode: null,
        orchestratorAgentId: "agent-whatsapp-persist",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      const makeService = () =>
        new MessagingService({
          threads: {
            store: {
              connections: () => [connectionRecord],
              connection: (id: string) => (id === connectionRecord.connectionId ? connectionRecord : null),
              connectionForWorkspace: () => connectionRecord,
              updateConnection: () => {},
              allowedRoles: () => [],
              allowedSenders: () => [{ id: "5511999999999", kind: "contact", name: "João", readOnly: false }],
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
                id: "agent-whatsapp-persist",
                name: "Copiloto WhatsApp",
                title: "Copiloto",
                description: "Copiloto",
                notifications: true,
                provider: "antigravity",
                model: "gemini-3.8-flash",
                reasoningEffort: "low",
                threadId: "thread-persist",
                workspacePath,
                preview: "",
                updatedAt: new Date().toISOString(),
                avatarSeed: "wa",
                avatarHue: 150,
                avatarUrl: null,
              },
            ],
            respondToApproval: () => Effect.void,
            approvalExecutionThreadId: () => undefined,
            onEvent: () => () => {},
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
                authorName: vi.fn(() => Effect.succeed("João")),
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
          downloadsRoot: stateDir,
        });

      const service1 = makeService();
      await Effect.runPromise(service1.start());

      // 1. Configure Focus Mode and schedule a message with explicit caller id
      service1.setWhatsAppFocusMode({
        enabled: true,
        vipContacts: ["amor", "joão"],
        autoReplyText: "Em reunião, retorno logo.",
      });
      const customIdSched = service1.scheduleWhatsAppMessage({
        id: "custom-sched-id-42",
        contact: "João",
        text: "Mensagem persistida entre restarts",
        delayMs: 60_000,
      });
      expect(customIdSched.id).toBe("custom-sched-id-42");

      // 2. Test 32-bit setTimeout overflow protection (> 2_147_483_647 ms should NOT fire in 1ms)
      const overflowSched = service1.scheduleWhatsAppMessage({
        id: "overflow-sched-30d",
        contact: "João",
        text: "Mensagem para daqui a 30 dias",
        delayMs: 30 * 24 * 60 * 60 * 1000, // 2,592,000,000 ms (> 2^31 - 1)
      });
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(postAnswerSpy).not.toHaveBeenCalled();
      expect(
        service1.listScheduledWhatsAppMessages().find((m) => m.id === overflowSched.id)?.status,
      ).toBe("pending");
      service1.cancelScheduledWhatsAppMessage(overflowSched.id);

      // 3. Test pruning of completed entries when size > 100
      for (let i = 0; i < 105; i += 1) {
        const s = service1.scheduleWhatsAppMessage({
          id: `Temp-${i}`,
          contact: "João",
          text: `Msg ${i}`,
          delayMs: 60_000,
        });
        service1.cancelScheduledWhatsAppMessage(s.id);
      }
      expect(service1.listScheduledWhatsAppMessages().length).toBeLessThanOrEqual(100);
      expect(
        service1.listScheduledWhatsAppMessages().some((m) => m.id === "custom-sched-id-42" && m.status === "pending"),
      ).toBe(true);

      // 4. Stop service1 and start a fresh service2 instance to verify disk persistence
      await Effect.runPromise(service1.stop());

      const service2 = makeService();
      await Effect.runPromise(service2.start());

      const reloadedFocus = service2.getWhatsAppFocusMode();
      expect(reloadedFocus.enabled).toBe(true);
      expect(reloadedFocus.vipContacts).toEqual(["amor", "joão"]);
      expect(reloadedFocus.autoReplyText).toBe("Em reunião, retorno logo.");

      const reloadedSchedules = service2.listScheduledWhatsAppMessages();
      expect(reloadedSchedules.some((m) => m.id === "custom-sched-id-42" && m.status === "pending")).toBe(true);
      service2.cancelScheduledWhatsAppMessage("custom-sched-id-42");

      // 5. Verify customRules preservation & injection into .whatsapp-context.txt
      writeFileSync(
        join(workspacePath, ".whatsapp-contact-memory.json"),
        JSON.stringify(
          {
            contacts: {
              "5511999999999@s.whatsapp.net": {
                contactName: "João",
                updatedAt: new Date().toISOString(),
                customRules: ["Sempre chame de parceiro", "Use tom direto e sem formalidades"],
                examples: [],
              },
            },
          },
          null,
          2,
        ),
        "utf8",
      );

      capturedSink!.message({
        dedupKey: "5511999999999@s.whatsapp.net:MSG-RULES-1",
        platformChannelId: "5511999999999@s.whatsapp.net",
        threadKey: "dm",
        target: { platformChannelId: "5511999999999@s.whatsapp.net", replyThreadId: null },
        platformMessageId: "MSG-RULES-1",
        isDirect: true,
        requiresLink: false,
        authorId: "5511999999999",
        text: "E aí, conseguiu ver o documento?",
        mentionedUserIds: [],
        files: [],
        fromMe: false,
      });
      await new Promise((resolve) => setTimeout(resolve, 40));

      const contextContent = readFileSync(join(workspacePath, ".whatsapp-context.txt"), "utf8");
      expect(contextContent).toContain("Regras de estilo para este contato:");
      expect(contextContent).toContain("- Sempre chame de parceiro");
      expect(contextContent).toContain("- Use tom direto e sem formalidades");

      await Effect.runPromise(service2.stop());
    } finally {
      if (prevAutoDir === undefined) delete process.env.OPENBOT_AUTOMATION_DIR;
      else process.env.OPENBOT_AUTOMATION_DIR = prevAutoDir;
      rmSync(stateDir, { recursive: true, force: true });
      rmSync(workspacePath, { recursive: true, force: true });
    }
  });

  it("verifies the 30s auto-skip timeout constant and that typing pauses the auto-skip in UiChoiceBlock", () => {
    const uiChoiceBlockPath = join(__dirname, "../../../../packages/ui/src/features/conversation/ui-blocks/UiChoiceBlock.tsx");
    const uiChoiceBlockSrc = readFileSync(uiChoiceBlockPath, "utf8");

    expect(uiChoiceBlockSrc).toContain("AUTO_SKIP_SECONDS = 30");
    expect(uiChoiceBlockSrc).toContain("if (userStartedTyping() || frozen() || props.busy === true || props.disabled === true) return;");
    expect(uiChoiceBlockSrc).toContain("userStartedTyping() ?");

    const messagingServicePath = join(__dirname, "../messaging-service.ts");
    const messagingServiceSrc = readFileSync(messagingServicePath, "utf8");

    expect(messagingServiceSrc).toContain("const WHATSAPP_COPILOT_BUSY_SAFETY_MS = 30_000;");
  });

  it("never sends 'skip', 'ignorar', or 'cancel' to WhatsApp contacts when a prompt is skipped via CLI or UI", async () => {
    const { uiBlockResponseFromAnswers } = await import("@openbot/contracts/ui-blocks");
    const spec = {
      type: "quick_replies" as const,
      title: "Responder",
      allowText: true,
      options: [
        { id: "opt1", label: "Oi" },
        { id: "opt2", label: "Tudo bem" },
      ],
    };
    expect(uiBlockResponseFromAnswers(spec, { reply: ["skip"] })).toBeNull();
    expect(uiBlockResponseFromAnswers(spec, { reply: ["ignorar"] })).toBeNull();
    expect(uiBlockResponseFromAnswers(spec, { reply: ["cancel"] })).toBeNull();
    expect(uiBlockResponseFromAnswers(spec, {})).toBeNull();
  });

  it("filters empty or whitespace-only messages received from WhatsApp and sets debounce to 4000ms", async () => {
    const messagingServicePath = join(__dirname, "../messaging-service.ts");
    const messagingServiceSrc = readFileSync(messagingServicePath, "utf8");
    expect(messagingServiceSrc).toContain("const WHATSAPP_COPILOT_DEBOUNCE_MS = 4000;");

    let capturedSink: TransportSink | null = null;
    const sendLocalMessage = vi.fn(() => Effect.succeed({}));
    const connectionRecord: MessagingConnectionRecord = {
      connectionId: "conn-wa-empty-test",
      platform: "whatsapp",
      workspaceId: "5511900000000",
      workspaceName: "Local Owner",
      botUserId: "5511900000000",
      appId: "whatsapp",
      enabled: true,
      lastErrorCode: null,
      orchestratorAgentId: "agent-whatsapp-empty-test",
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
          allowedSenders: () => [{ id: "5511999999999", kind: "contact", name: "João", readOnly: false }],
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
            id: "agent-whatsapp-empty-test",
            name: "Copiloto WhatsApp",
            title: "Copiloto",
            description: "Copiloto",
            notifications: true,
            provider: "antigravity",
            model: "gemini-3.8-flash",
            reasoningEffort: "low",
            threadId: "thread-empty-test",
            workspacePath: "/tmp/openbot-test-wa-empty",
            preview: "",
            updatedAt: new Date().toISOString(),
            avatarSeed: "wa",
            avatarHue: 150,
            avatarUrl: null,
          },
        ],
        respondToApproval: () => Effect.void,
        approvalExecutionThreadId: () => undefined,
        onEvent: () => () => {},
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
            postAnswer: vi.fn(() => Effect.succeed("msg-1")),
            upload: vi.fn(() => Effect.succeed({ skipped: [], firstId: null })),
            history: vi.fn(() => Effect.succeed([])),
            recent: vi.fn(() => Effect.succeed({ messages: [] })),
            download: vi.fn(() => Effect.void),
            authorName: vi.fn(() => Effect.succeed("João")),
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
      downloadsRoot: "/tmp/openbot-test-downloads-empty",
    });

    await Effect.runPromise(service.start());

    // 1. Send completely empty string -> filtered out
    capturedSink!.message({
      dedupKey: "5511999999999@s.whatsapp.net:MSG-EMPTY-1",
      platformChannelId: "5511999999999@s.whatsapp.net",
      threadKey: "dm",
      target: { platformChannelId: "5511999999999@s.whatsapp.net", replyThreadId: null },
      platformMessageId: "MSG-EMPTY-1",
      isDirect: true,
      requiresLink: false,
      authorId: "5511999999999",
      text: "",
      mentionedUserIds: [],
      files: [],
      fromMe: false,
    });

    // 2. Send whitespace-only string -> filtered out
    capturedSink!.message({
      dedupKey: "5511999999999@s.whatsapp.net:MSG-EMPTY-2",
      platformChannelId: "5511999999999@s.whatsapp.net",
      threadKey: "dm",
      target: { platformChannelId: "5511999999999@s.whatsapp.net", replyThreadId: null },
      platformMessageId: "MSG-EMPTY-2",
      isDirect: true,
      requiresLink: false,
      authorId: "5511999999999",
      text: "   \n\t   ",
      mentionedUserIds: [],
      files: [],
      fromMe: false,
    });

    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(sendLocalMessage).not.toHaveBeenCalled();

    // 3. Send valid message -> should be enqueued and delivered
    capturedSink!.message({
      dedupKey: "5511999999999@s.whatsapp.net:MSG-VALID-1",
      platformChannelId: "5511999999999@s.whatsapp.net",
      threadKey: "dm",
      target: { platformChannelId: "5511999999999@s.whatsapp.net", replyThreadId: null },
      platformMessageId: "MSG-VALID-1",
      isDirect: true,
      requiresLink: false,
      authorId: "5511999999999",
      text: "Olá, mensagem com conteúdo real",
      mentionedUserIds: [],
      files: [],
      fromMe: false,
    });

    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(sendLocalMessage).toHaveBeenCalledTimes(1);

    await Effect.runPromise(service.stop());
  });
});
