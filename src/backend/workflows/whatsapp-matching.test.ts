import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { OpenBotDatabase } from "../openbot-database";
import { WorkflowGitHubStore } from "./workflow-github-store";
import { WorkflowRunStore } from "./workflow-run-store";
import { WorkflowStore } from "./workflow-store";
import {
  classifyWhatsAppAttachment,
  formatWhatsAppWorkflowInput,
  matchesWhatsAppWorkflowTrigger,
  type WhatsAppWorkflowEvent,
  whatsappTriggerMessage,
  workflowWhatsAppPayload,
} from "./workflow-triggers";
import { createWorkflows } from "./workflows";

function createBaseEvent(overrides: Partial<WhatsAppWorkflowEvent> = {}): WhatsAppWorkflowEvent {
  return {
    connectionId: "wa-conn-1",
    messageId: "BAE5F1234567890",
    chatJid: "5511987654321@s.whatsapp.net",
    senderJid: "5511987654321@s.whatsapp.net",
    senderNumber: "+55 11 98765-4321",
    contactName: "Maria Oliveira",
    isGroup: false,
    text: "Segue a nota fiscal de março em anexo.",
    receivedAt: "2026-11-28T19:30:00.000Z",
    attachments: [],
    ...overrides,
  };
}

describe("whatsapp-matching", () => {
  describe("contactFilter matching (name, phone digits, JID)", () => {
    it("matches contact name case-insensitively", () => {
      const event = createBaseEvent({ contactName: "Carlos Eduardo" });
      expect(matchesWhatsAppWorkflowTrigger({ contactFilter: "carlos" }, event)).toBe(true);
      expect(matchesWhatsAppWorkflowTrigger({ contactFilter: "EDUARDO" }, event)).toBe(true);
      expect(matchesWhatsAppWorkflowTrigger({ contactFilter: "Fernanda" }, event)).toBe(false);
    });

    it("matches formatted phone numbers and raw digits against senderNumber or JID", () => {
      const event = createBaseEvent({
        chatJid: "5511987654321@s.whatsapp.net",
        senderNumber: "5511987654321",
      });
      expect(matchesWhatsAppWorkflowTrigger({ contactFilter: "+55 (11) 98765-4321" }, event)).toBe(true);
      expect(matchesWhatsAppWorkflowTrigger({ contactFilter: "987654321" }, event)).toBe(true);
      expect(matchesWhatsAppWorkflowTrigger({ contactFilter: "+55 21 90000-0000" }, event)).toBe(false);
    });

    it("matches JID case-insensitively and comma-separated contact lists", () => {
      const event = createBaseEvent({
        chatJid: "120363045678901234@g.us",
        senderJid: "5511987654321@s.whatsapp.net",
        isGroup: true,
      });
      expect(matchesWhatsAppWorkflowTrigger({ contactFilter: "120363045678901234@G.US" }, event)).toBe(true);
      expect(
        matchesWhatsAppWorkflowTrigger({ contactFilter: "João, 5511987654321@s.whatsapp.net" }, event),
      ).toBe(true);
    });
  });

  describe("textFilter, keywords, and regex matching", () => {
    it("matches substring textFilter and keyword lists case-insensitively", () => {
      const event = createBaseEvent({ text: "Por favor aprovar o Relatório Financeiro Q4" });
      expect(matchesWhatsAppWorkflowTrigger({ textFilter: "relatório financeiro" }, event)).toBe(true);
      expect(matchesWhatsAppWorkflowTrigger({ keywords: ["boleto", "financeiro"] }, event)).toBe(true);
      expect(matchesWhatsAppWorkflowTrigger({ keywords: ["boleto", "recibo"] }, event)).toBe(false);
    });

    it("matches slash-delimited regex, RegExp instance, and pattern expressions", () => {
      const event = createBaseEvent({ text: "Pedido #4821 urgente para faturamento" });
      expect(matchesWhatsAppWorkflowTrigger({ textFilter: "/pedido\\s+#\\d+/i" }, event)).toBe(true);
      expect(matchesWhatsAppWorkflowTrigger({ textFilter: /^pedido\s+#\d+/iu }, event)).toBe(true);
      expect(matchesWhatsAppWorkflowTrigger({ textFilter: "^fatura\\s+#\\d+", useRegex: true }, event)).toBe(false);
    });
  });

  describe("attachmentKind filtering (application/pdf, audio/ogg, image/webp, image/*)", () => {
    it("correctly classifies and matches application/pdf, audio/ogg, and image/webp", () => {
      const pdfEvent = createBaseEvent({
        attachments: [{ name: "fatura-marco.pdf", mimeType: "application/pdf", size: 128_000 }],
      });
      const audioEvent = createBaseEvent({
        attachments: [{ name: "voice-123.ogg", mimeType: "audio/ogg; codecs=opus", size: 42_500 }],
      });
      const stickerEvent = createBaseEvent({
        attachments: [{ name: "sticker.webp", mimeType: "image/webp", size: 18_200 }],
      });
      const photoEvent = createBaseEvent({
        attachments: [{ name: "comprovante.jpg", mimeType: "image/jpeg", size: 95_000 }],
      });

      expect(classifyWhatsAppAttachment(pdfEvent.attachments![0]!)).toBe("pdf");
      expect(classifyWhatsAppAttachment(audioEvent.attachments![0]!)).toBe("audio");
      expect(classifyWhatsAppAttachment(stickerEvent.attachments![0]!)).toBe("sticker");
      expect(classifyWhatsAppAttachment(photoEvent.attachments![0]!)).toBe("image");

      expect(matchesWhatsAppWorkflowTrigger({ attachmentKind: "pdf" }, pdfEvent)).toBe(true);
      expect(matchesWhatsAppWorkflowTrigger({ attachmentKind: "pdf" }, audioEvent)).toBe(false);

      expect(matchesWhatsAppWorkflowTrigger({ attachmentKind: "audio" }, audioEvent)).toBe(true);
      expect(matchesWhatsAppWorkflowTrigger({ attachmentKind: "audio" }, stickerEvent)).toBe(false);

      expect(matchesWhatsAppWorkflowTrigger({ attachmentKind: "sticker" }, stickerEvent)).toBe(true);
      expect(matchesWhatsAppWorkflowTrigger({ attachmentKind: "sticker" }, photoEvent)).toBe(false);

      expect(matchesWhatsAppWorkflowTrigger({ attachmentKind: "image" }, photoEvent)).toBe(true);
      expect(matchesWhatsAppWorkflowTrigger({ attachmentKind: "any" }, pdfEvent)).toBe(true);
    });
  });

  describe("chatKind filtering (direct vs group vs any)", () => {
    it("filters direct and group messages deterministically", () => {
      const directEvent = createBaseEvent({ isGroup: false });
      const groupEvent = createBaseEvent({
        isGroup: true,
        chatJid: "120363045678901234@g.us",
        chatName: "Operações Financeiras",
      });

      expect(matchesWhatsAppWorkflowTrigger({ chatKind: "direct" }, directEvent)).toBe(true);
      expect(matchesWhatsAppWorkflowTrigger({ chatKind: "direct" }, groupEvent)).toBe(false);
      expect(matchesWhatsAppWorkflowTrigger({ chatKind: "group" }, groupEvent)).toBe(true);
      expect(matchesWhatsAppWorkflowTrigger({ chatKind: "group" }, directEvent)).toBe(false);
      expect(matchesWhatsAppWorkflowTrigger({ chatKind: "any" }, directEvent)).toBe(true);
      expect(matchesWhatsAppWorkflowTrigger({ chatKind: "any" }, groupEvent)).toBe(true);
    });
  });

  describe("formatWhatsAppWorkflowInput & payload helpers", () => {
    it("generates a deterministic formatted workflow prompt and round-trips trigger payload", () => {
      const event = createBaseEvent({
        isGroup: true,
        chatJid: "120363045678901234@g.us",
        chatName: "Financeiro",
        contactName: "Maria Oliveira",
        senderNumber: "+55 11 98765-4321",
        text: "Segue o comprovante e áudio explicativo.",
        attachments: [
          {
            name: "comprovante.pdf",
            mimeType: "application/pdf",
            size: 54_321,
            localPath: "/tmp/comprovante.pdf",
          },
          {
            name: "voice-note.ogg",
            mimeType: "audio/ogg",
            size: 12_345,
          },
        ],
      });

      const formatted = formatWhatsAppWorkflowInput(event);
      expect(formatted).toContain("[WhatsApp Trigger Event]");
      expect(formatted).toContain("Chat Type: group");
      expect(formatted).toContain("Chat Name: Financeiro");
      expect(formatted).toContain("Sender: Maria Oliveira (+55 11 98765-4321)");
      expect(formatted).toContain("Text: Segue o comprovante e áudio explicativo.");
      expect(formatted).toContain("- comprovante.pdf (application/pdf, kind=pdf, 54321 bytes, /tmp/comprovante.pdf)");
      expect(formatted).toContain("- voice-note.ogg (audio/ogg, kind=audio, 12345 bytes)");

      const payload = workflowWhatsAppPayload("node-wa-1", event);
      expect(whatsappTriggerMessage(payload)).toEqual({
        connectionId: "wa-conn-1",
        chatJid: "120363045678901234@g.us",
        messageId: "BAE5F1234567890",
        isGroup: true,
      });
    });
  });

  describe("Workflows.receiveWhatsApp integration", () => {
    it("matches active whatsapp triggers and starts a workflow run with workflowWhatsAppPayload", async () => {
      const dir = await mkdtemp(join(tmpdir(), "openbot-wa-workflow-"));
      const database = new OpenBotDatabase(dir);
      await Effect.runPromise(database.initialize());
      const notices: Array<{ workflowId: string; text: string }> = [];

      const store = new WorkflowStore({ database });
      const runs = new WorkflowRunStore({ database });
      const github = new WorkflowGitHubStore({ database });
      const workflows = await Effect.runPromise(
        createWorkflows({
          store,
          runs,
          github,
          githubApp: () => null,
          delivery: () => null,
          turnAnswer: () => null,
          sendHandoff: () => Effect.succeed("delivery-1"),
          stopDelivery: () => Effect.void,
          generateText: () => Effect.succeed("ok"),
          notify: (notice) => {
            notices.push({ workflowId: notice.workflowId, text: notice.text });
          },
          connectionOn: () => true,
          post: () => Effect.succeed({ posted: true as const }),
          changed: () => {},
          rearm: () => {},
          timezone: () => "America/Sao_Paulo",
        }),
      );

      try {
        const created = await Effect.runPromise(
          workflows.create({
            title: "Triagem de Faturas WhatsApp",
            graph: {
              nodes: [
                {
                  id: "trigger_wa_1",
                  kind: "trigger",
                  at: { x: 0, y: 0 },
                  fields: {
                    trigger: "whatsapp",
                    contactFilter: "Maria Oliveira",
                    attachmentKind: "pdf",
                    chatKind: "direct",
                  },
                },
                {
                  id: "output_1",
                  kind: "output",
                  at: { x: 240, y: 0 },
                  fields: {
                    target: "notify",
                    title: "Nova Fatura Recebida",
                  },
                },
              ],
              edges: [
                {
                  id: "edge_1",
                  from: "trigger_wa_1",
                  to: "output_1",
                  type: "text",
                },
              ],
              strokes: [],
            },
          }),
        );

        // Non-matching event (no PDF attachment) -> returns "none"
        const ignoredEvent = createBaseEvent({
          messageId: "MSG-IGNORE-1",
          attachments: [],
        });
        expect(await Effect.runPromise(workflows.receiveWhatsApp(ignoredEvent))).toBe("none");

        // Matching event -> starts run and propagates workflowWhatsAppPayload
        const matchingEvent = createBaseEvent({
          messageId: "MSG-PDF-100",
          attachments: [
            {
              name: "nota-fiscal.pdf",
              mimeType: "application/pdf",
              size: 64_000,
              localPath: "/tmp/nota-fiscal.pdf",
            },
          ],
        });
        expect(await Effect.runPromise(workflows.receiveWhatsApp(matchingEvent))).toBe("started");

        const page = await Effect.runPromise(workflows.runs({ workflowId: created.summary.id, limit: 10 }));
        expect(page.runs).toHaveLength(1);
        const runDetail = page.runs[0]!;
        expect(runDetail.run.triggerNodeId).toBe("trigger_wa_1");
        expect(runDetail.run.status).toBe("done");

        const triggerStep = runDetail.steps.find((s) => s.nodeId === "trigger_wa_1");
        expect(triggerStep?.output).toBe(workflowWhatsAppPayload("trigger_wa_1", matchingEvent));
        expect(notices).toHaveLength(1);
        expect(notices[0]?.text).toContain("nota-fiscal.pdf");
      } finally {
        await Effect.runPromise(workflows.close());
        database.close();
        await rm(dir, { recursive: true, force: true });
      }
    });
  });
});
