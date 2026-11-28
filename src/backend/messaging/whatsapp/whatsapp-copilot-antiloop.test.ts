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
      chatJid: "5511921344993@s.whatsapp.net",
      authorNumber: "5511921344993",
      contactNumber: null,
      isSelfChat: true,
      fromMe: true,
    });
    expect(selfChatFromMe).toEqual({ type: "save" });
    expect(selfChatFromMe.type).not.toBe("allow");

    const directChatFromMe = senderDecision(DEFAULT_RULES, {
      isGroup: false,
      chatJid: "5511999999999@s.whatsapp.net",
      authorNumber: "5511921344993",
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
      workspaceId: "5511921344993",
      workspaceName: "Cristian (+••••4993)",
      botUserId: "5511921344993",
      appId: "whatsapp",
      enabled: true,
      lastErrorCode: null,
      orchestratorAgentId: "agent-0ba9a67b-adac-420e-ad1b-92f4d9e34801",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    const adapterPost = vi.fn(() => Effect.succeed("msg-status-1"));
    const adapter: MessagingAdapter = {
      platform: "whatsapp",
      identify: () =>
        Effect.succeed<ConnectionIdentity>({
          workspaceId: "5511921344993",
          workspaceName: "Cristian (+••••4993)",
          botUserId: "5511921344993",
          appId: "whatsapp",
          missingScopes: [],
        }),
      post: adapterPost,
      edit: vi.fn(() => Effect.succeed("msg-edit-1")),
      postPrivate: vi.fn(() => Effect.void),
      react: vi.fn(() => Effect.void),
      postAnswer: vi.fn(() => Effect.succeed("msg-ans-1")),
      upload: vi.fn(() => Effect.succeed({ skipped: [], firstId: null })),
      history: vi.fn(() => Effect.succeed([])),
      recent: vi.fn(() => Effect.succeed({ messages: [] })),
      download: vi.fn(() => Effect.void),
      authorName: vi.fn((userId: string) => Effect.succeed(userId === "5511999999999" ? "João" : "Cristian")),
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

    const service = new MessagingService({
      threads: threadsPartial as MessagingThreads,
      agents: {
        listAgents: () => [
          {
            id: "agent-0ba9a67b-adac-420e-ad1b-92f4d9e34801",
            name: "Copiloto WhatsApp",
            title: "Sugestão de Respostas WhatsApp",
            description: "Copiloto",
            notifications: true,
            provider: "antigravity",
            model: "gemini-3.8-flash",
            reasoningEffort: "low",
            threadId: "openbot-thread-agent-0ba9a67b-adac-420e-ad1b-92f4d9e34801",
            workspacePath: "/tmp/agent",
            preview: "No messages yet",
            updatedAt: new Date().toISOString(),
            avatarSeed: "whatsapp-orchestrator",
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
      text: "Oi Cristian, tudo bem?",
      mentionedUserIds: [],
      files: [],
      fromMe: false,
    };
    capturedSink!.message(contactMessage);
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(sendLocalMessage).toHaveBeenCalledTimes(1);
    expect(threadsReceive).not.toHaveBeenCalled();
    expect(adapterPost).not.toHaveBeenCalled();

    // 2. Self-chat / fromMe message -> completely ignored, never calls sendLocalMessage or threads.receive
    const selfMessage: InboundMessage = {
      dedupKey: "5511921344993@s.whatsapp.net:MSG-2",
      platformChannelId: "5511921344993@s.whatsapp.net",
      threadKey: "dm",
      target: { platformChannelId: "5511921344993@s.whatsapp.net", replyThreadId: "dm:MSG-2" },
      platformMessageId: "MSG-2",
      isDirect: true,
      requiresLink: false,
      authorId: "5511921344993",
      text: "Working...",
      mentionedUserIds: [],
      files: [],
      fromMe: true,
    };
    capturedSink!.message(selfMessage);
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(sendLocalMessage).toHaveBeenCalledTimes(1);
    expect(threadsReceive).not.toHaveBeenCalled();
    expect(adapterPost).not.toHaveBeenCalled();

    await Effect.runPromise(service.stop());
  });
});
