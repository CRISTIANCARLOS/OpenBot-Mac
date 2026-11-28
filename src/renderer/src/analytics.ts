import { isKeyOnlyProvider } from "@openbot/contracts/agent-providers";
import {
  BILLING_CURRENCIES,
  BILLING_INTERVALS,
  BILLING_PLAN_IDS,
  type BillingCurrency,
  type BillingInterval,
  type BillingPlanId,
} from "@openbot/contracts/billing";
import { HOSTED_SERVER_ENTRY_POINTS, type HostedServerEntryPoint } from "@openbot/contracts/hosted-servers";
import {
  AGENT_PROVIDERS,
  AGENT_REASONING_EFFORTS,
  type AgentModelId,
  type AgentProviderId,
  type AgentReasoningEffort,
  type AppInfo,
  type CentralAuthUser,
  isAgentModel,
  SPEECH_VOICES,
  type SpeechVoice,
  WORKFLOW_NODE_KINDS,
  type WorkflowNodeKind,
} from "@openbot/contracts/ipc";
import { isBoolean, isDynamicRecord, isFunction, isNumber, isOneOf, isString } from "@openbot/contracts/runtime-values";
import { normalizeEmailAddress } from "@openbot/contracts/validation";
import { ANALYTICS_GENERATIONS } from "@openbot/telemetry";
import type { OpenPanelBase, OpenPanelOptions } from "@openpanel/web";
import {
  ANALYTICS_SCHEMA_VERSION,
  configureDesktopReports,
  configureErrorReports,
  webAnalyticsInstallId,
} from "./error-reports";
import { marketplacePlugins } from "./features/settings/marketplace-plugin-source";

const OPENPANEL_API_URL = "";
const OPENPANEL_CLIENT_ID = "";
const MAX_PENDING_EVENTS = 100;
const CURATED_LISTING_PATTERN = /^openbot-curated-(?:skill|agent)-([a-z0-9][a-z0-9-]{0,63})$/u;

type ServerKind = "local" | "remote" | "unknown";
type AnalyticsResult = "succeeded" | "failed";
type AnalyticsOutcome = AnalyticsResult | "cancelled";
type TranscriptionKind = "local" | "cloud" | "server";

interface AgentAnalyticsProperties {
  provider: AgentProviderId;
  model: AgentModelId;
  reasoning_effort: AgentReasoningEffort;
  server_kind: ServerKind;
}

const CREDITS_CARD_ACTIONS = ["buy", "enable", "continue", "skip", "mute", "unmute", "allow", "set_default"] as const;
type CreditsCardAnalyticsAction = (typeof CREDITS_CARD_ACTIONS)[number];

const WORKFLOW_ACTIONS = [
  "create",
  "rename",
  "delete",
  "run",
  "run_step",
  "stop_step",
  "stop_run",
  "retry_step",
  "approve",
  "reject",
  "restore_version",
  "rotate_webhook_secret",
] as const;
export type WorkflowAnalyticsAction = (typeof WORKFLOW_ACTIONS)[number];

interface DesktopAnalyticsEvents {
  desktop_app_opened: { setup_completed: boolean; signed_in: boolean };
  app_updated: { from_version: string; to_version: string };
  account_sign_in_started: { result: "code_sent" | "company_sign_in" | "failed"; failure_code?: string };
  account_sign_in_completed: { result: AnalyticsResult; failure_code?: string };
  account_sign_out: { result: AnalyticsResult; failure_code?: string };
  onboarding_completed: { preferred_provider: AgentProviderId; path?: OnboardingPath; skipped?: boolean };
  onboarding_step: { step: OnboardingStep; action: "viewed" | "next" | "back" | "skipped"; path?: OnboardingPath };
  agent_action:
    | ({ action: "create" } & Partial<AgentAnalyticsProperties> & {
          result: AnalyticsResult;
          failure_code?: string;
        })
    | (Partial<AgentAnalyticsProperties> & {
        action: "update";
        changed_fields: string[];
        result: AnalyticsResult;
        failure_code?: string;
      })
    | (Partial<AgentAnalyticsProperties> & {
        action: "delete" | "duplicate" | "branch";
        result: AnalyticsResult;
        failure_code?: string;
      });
  message_send: Partial<AgentAnalyticsProperties> & {
    channel: "agent" | "direct";
    attachment_count: number;
    attachment_kinds?: AttachmentKind[];
    is_reply: boolean;
    result: AnalyticsResult;
    delivery_count?: number;
    failure_code?: string;
  };
  agent_input_action: {
    kind: "prompt" | "approval";
    decision: "answered" | "accept" | "decline";
    result: AnalyticsResult;
    failure_code?: string;
  };
  queue_action: {
    action: "cancel" | "steer" | "send_now" | "edit" | "reorder" | "interrupt";
    result: AnalyticsResult;
    failure_code?: string;
  };
  credits_card_action: {
    card: "hold" | "approval";
    action: CreditsCardAnalyticsAction;
    server_kind: "local" | "remote" | "unknown";
    media_kind?: "image" | "video";
    still_short?: boolean;
    result: AnalyticsResult;
    failure_code?: string;
  };
  routine_action: {
    action: "create" | "update" | "delete" | "test";
    trigger_type: string;
    duration_ms: number;
    result: AnalyticsResult;
    failure_code?: string;
  };
  workflow_action: {
    action: WorkflowAnalyticsAction;
    node_kind?: WorkflowNodeKind;
    duration_ms: number;
    result: AnalyticsResult;
    failure_code?: string;
  };
  team_action: {
    action:
      | "server_selected"
      | "server_joined"
      | "server_left"
      | "server_removed"
      | "identity_saved"
      | "published"
      | "unpublished"
      | "invite_created"
      | "member_updated"
      | "member_removed"
      | "invite_revoked"
      | "mcp_server_saved"
      | "mcp_server_removed"
      | "mcp_server_toggled"
      | "mcp_server_tested"
      | "invite_link_copied"
      | "invite_qr_shown";
    result: AnalyticsResult;
    server_kind?: ServerKind;
    role?: "admin" | "member";
    email_bound?: boolean;
    entry_point?: "in_app" | "invite_deep_link";
    failure_code?: string;
  };
  browser_action: {
    action: "open" | "activate" | "reload" | "close";
    result: AnalyticsResult;
    failure_code?: string;
  };
  search_action: {
    scope: "global" | "agent";
    result: AnalyticsResult;
    result_count?: number;
    failure_code?: string;
  };
  remote_desktop_action: {
    action: "connect" | "disconnect" | "select_display";
    result: AnalyticsResult;
    transport?: "unknown" | "p2p" | "relay";
    failure_code?: string;
  };
  update_action: {
    action: "check" | "download" | "install";
    result: AnalyticsResult;
    phase?: string;
    failure_code?: string;
  };
  marketplace_action: {
    entity: "skill" | "agent" | "plugin";
    action: "view" | "install" | "update" | "uninstall" | "publish" | "enable" | "disable";
    result: AnalyticsResult;
    failure_code?: string;
    listing_slug?: string;
  };
  memory_action: {
    action: "create" | "update" | "delete" | "clear";
    result: AnalyticsResult;
    failure_code?: string;
  };
  provider_action: {
    provider?: AgentProviderId;
    action:
      | "connect_started"
      | "connect_completed"
      | "refresh"
      | "download_started"
      | "download_completed"
      | "download_cancelled"
      | "cli_update_started"
      | "cli_update_completed"
      | "sign_in_cancelled"
      | "api_key_saved"
      | "custom_provider_saved"
      | "custom_provider_removed";
    result: AnalyticsOutcome;
    method?: "browser" | "code" | "api_key";
    failure_code?: string;
  };
  voice_transcription: {
    result: AnalyticsResult;
    audio_duration_seconds: number;
    duration_ms: number;
    failure_code?: string;
  };
  voice_conversation_action: {
    action: "start" | "end" | "interrupt" | "mute" | "unmute";
    server_kind: ServerKind;
    result: AnalyticsResult;
    trigger?: "button" | "voice";
    transcription?: TranscriptionKind;
    duration_ms?: number;
    turn_count?: number;
    failure_code?: string;
  };
  voice_turn: {
    server_kind: ServerKind;
    transcription: TranscriptionKind;
    result: AnalyticsResult;
    audio_duration_seconds: number;
    duration_ms?: number;
    recording_kept?: boolean;
    failure_code?: string;
  };
  speech_reply: {
    trigger: "voice_conversation" | "progress_update" | "dictation" | "read_aloud";
    result: AnalyticsResult;
    completed?: boolean;
    first_audio_ms?: number;
    audio_duration_seconds?: number;
    failure_code?: string;
  };
  speech_model_action: {
    action: "download";
    entry_point: "settings" | "voice_conversation";
    result: AnalyticsResult;
    duration_ms: number;
    failure_code?: string;
  };
  speech_settings_action: {
    action: "read_replies_on" | "read_replies_off" | "voice_changed";
    result: AnalyticsResult;
    voice?: SpeechVoice;
    failure_code?: string;
  };
  reaction_action: {
    action: "add" | "remove";
    result: AnalyticsResult;
    failure_code?: string;
  };
  hosted_site_action: {
    action: "publish" | "replace" | "delete";
    entry_point: "agent" | "settings";
    result: AnalyticsResult;
    failure_code?: string;
  };
  hosted_server_upsell: {
    action: "shown" | "see_plans" | "dismissed";
    entry_point: "routine_created" | "routines_list" | "server_offline";
  };
  hosted_server_plans_action: {
    action:
      | "viewed"
      | "currency_changed"
      | "interval_changed"
      | "plan_selected"
      | "create_failed"
      | "payment_open_failed"
      | "retried"
      | "closed"
      | "join_opened";
    entry_point?: HostedServerEntryPoint;
    plan?: BillingPlanId;
    interval?: BillingInterval;
    currency?: BillingCurrency;
    failure_code?: string;
  };
  limit_reached: {
    kind: "servers" | "members" | "license_users";
    action: "shown" | "manage_clicked" | "confirmed" | "dismissed" | "contact_clicked";
    role?: "admin" | "member";
  };
  license_action: {
    action:
      | "buy_opened"
      | "checkout_opened"
      | "users_change_requested"
      | "plan_change_requested"
      | "cancel_requested"
      | "cancel_kept"
      | "renewal_resumed"
      | "over_limit_shown";
    result?: AnalyticsOutcome;
    direction?: "up" | "down";
    failure_code?: string;
  };
  sales_contact_clicked: { entry_point: "add_server" | "license" | "members" };
  billing_return_viewed: { outcome: "completed" | "cancelled"; kind?: "plan" | "license" | "portal" };
  usage_limit_action: {
    action: "shown" | "model_switched" | "waited";
    from_provider?: AgentProviderId;
    to_provider?: AgentProviderId;
    to_model?: AgentModelId;
  };
  agent_template_action: {
    action: "published" | "updated" | "unpublished" | "link_copied" | "installed";
    result: AnalyticsResult;
    entry_point?: "deep_link" | "in_app";
    failure_code?: string;
  };
  mobile_connect_action: {
    action: "code_shown" | "link_created" | "connected" | "cancelled" | "revoked" | "link_revoked";
    result: AnalyticsResult;
    failure_code?: string;
  };
  connector_action: {
    connector: "slack" | "discord" | "telegram" | "whatsapp" | "github" | "onepassword" | "bitwarden" | "protonpass";
    action: "connect_started" | "connected" | "disconnected" | "enabled" | "disabled";
    result: AnalyticsResult;
    failure_code?: string;
  };
  computer_use_action: { action: "permission_opened"; permission: "screen-recording" | "accessibility" };
  help_link_opened: {
    destination:
      | "discord"
      | "feedback"
      | "report-problem"
      | "guides"
      | "changelog"
      | "credits-explainer"
      | "credit-prices";
  };
  channel_action: {
    action: "created" | "archived" | "member_added";
    result: AnalyticsResult;
    failure_code?: string;
  };
  server_transfer_action: {
    action: "export" | "import" | "copy";
    result: AnalyticsOutcome;
    failure_code?: string;
  };
  usage_viewed: { scope: "agent" | "server"; range?: "7d" | "30d" | "90d" | "1y"; filtered?: boolean };
  analytics_preference_changed: { enabled: false };
}

type OnboardingStep = "existing" | "choose" | "plan" | "computer" | "language";
type OnboardingPath = "free" | "plan" | "existing";
type AttachmentKind = "image" | "document" | "spreadsheet" | "zip" | "other";
const ATTACHMENT_KINDS: readonly AttachmentKind[] = ["image", "document", "spreadsheet", "zip", "other"];

type AnalyticsEventName = keyof DesktopAnalyticsEvents;
export type DesktopAnalyticsProperties<Name extends AnalyticsEventName> = DesktopAnalyticsEvents[Name];
type OpenPanelClient = Pick<OpenPanelBase, "setGlobalProperties" | "track" | "identify" | "clear">;

type ClientFactory = (options: OpenPanelOptions) => OpenPanelClient;
type AnalyticsIdentity = Pick<CentralAuthUser, "id" | "email">;
type AnalyticsOperationKind = "clear" | "identify" | "track";
type AnalyticsOperation = { kind: AnalyticsOperationKind; run: () => unknown };
type AnalyticsOperationQueue = { active: boolean; operations: AnalyticsOperation[] };
export interface DesktopAnalyticsScope {
  track<Name extends AnalyticsEventName>(name: Name, properties: DesktopAnalyticsEvents[Name]): void;
}

const EVENT_PROPERTY_ALLOWLIST = {
  desktop_app_opened: ["setup_completed", "signed_in"],
  app_updated: ["from_version", "to_version"],
  account_sign_in_started: ["result", "failure_code"],
  account_sign_in_completed: ["result", "failure_code"],
  account_sign_out: ["result", "failure_code"],
  onboarding_completed: ["preferred_provider", "path", "skipped"],
  onboarding_step: ["step", "action", "path"],
  agent_action: [
    "action",
    "provider",
    "model",
    "reasoning_effort",
    "server_kind",
    "changed_fields",
    "result",
    "failure_code",
  ],
  message_send: [
    "provider",
    "model",
    "reasoning_effort",
    "server_kind",
    "channel",
    "attachment_count",
    "attachment_kinds",
    "is_reply",
    "result",
    "delivery_count",
    "failure_code",
  ],
  agent_input_action: ["kind", "decision", "result", "failure_code"],
  queue_action: ["action", "result", "failure_code"],
  credits_card_action: ["card", "action", "server_kind", "media_kind", "still_short", "result", "failure_code"],
  routine_action: ["action", "trigger_type", "duration_ms", "result", "failure_code"],
  workflow_action: ["action", "node_kind", "duration_ms", "result", "failure_code"],
  team_action: ["action", "result", "server_kind", "role", "email_bound", "entry_point", "failure_code"],
  browser_action: ["action", "result", "failure_code"],
  search_action: ["scope", "result", "result_count", "failure_code"],
  remote_desktop_action: ["action", "result", "transport", "failure_code"],
  update_action: ["action", "result", "phase", "failure_code"],
  marketplace_action: ["entity", "action", "result", "failure_code", "listing_slug"],
  memory_action: ["action", "result", "failure_code"],
  provider_action: ["provider", "action", "result", "method", "failure_code"],
  voice_transcription: ["result", "audio_duration_seconds", "duration_ms", "failure_code"],
  voice_conversation_action: [
    "action",
    "server_kind",
    "result",
    "trigger",
    "transcription",
    "duration_ms",
    "turn_count",
    "failure_code",
  ],
  voice_turn: [
    "server_kind",
    "transcription",
    "result",
    "audio_duration_seconds",
    "duration_ms",
    "recording_kept",
    "failure_code",
  ],
  speech_reply: ["trigger", "result", "completed", "first_audio_ms", "audio_duration_seconds", "failure_code"],
  speech_model_action: ["action", "entry_point", "result", "duration_ms", "failure_code"],
  speech_settings_action: ["action", "result", "voice", "failure_code"],
  reaction_action: ["action", "result", "failure_code"],
  hosted_site_action: ["action", "entry_point", "result", "failure_code"],
  hosted_server_upsell: ["action", "entry_point"],
  hosted_server_plans_action: ["action", "entry_point", "plan", "interval", "currency", "failure_code"],
  limit_reached: ["kind", "action", "role"],
  license_action: ["action", "result", "direction", "failure_code"],
  sales_contact_clicked: ["entry_point"],
  billing_return_viewed: ["outcome", "kind"],
  usage_limit_action: ["action", "from_provider", "to_provider", "to_model"],
  agent_template_action: ["action", "result", "entry_point", "failure_code"],
  mobile_connect_action: ["action", "result", "failure_code"],
  connector_action: ["connector", "action", "result", "failure_code"],
  computer_use_action: ["action", "permission"],
  help_link_opened: ["destination"],
  channel_action: ["action", "result", "failure_code"],
  server_transfer_action: ["action", "result", "failure_code"],
  usage_viewed: ["scope", "range", "filtered"],
  analytics_preference_changed: ["enabled"],
} as const satisfies Record<AnalyticsEventName, readonly string[]>;

type AnalyticsPropertyName = (typeof EVENT_PROPERTY_ALLOWLIST)[AnalyticsEventName][number];
type AnalyticsPropertyValue = string | number | boolean | readonly string[];
type SanitizedAnalyticsProperties = Partial<Record<AnalyticsPropertyName, AnalyticsPropertyValue>>;
type PendingEvent = {
  name: AnalyticsEventName;
  properties: SanitizedAnalyticsProperties;
  profileId: string | null;
  timestamp: string;
};

const SAFE_FAILURE_CODES = new Set([
  "auth_api_error",
  "avatar_update_failed",
  "browser_activate_failed",
  "browser_close_failed",
  "browser_open_failed",
  "browser_reload_failed",
  "cancel_failed",
  "check_failed",
  "clear_failed",
  "code_recently_sent",
  "connect_failed",
  "connection_failed",
  "create_failed",
  "delete_failed",
  "disconnect_failed",
  "display_select_failed",
  "download_failed",
  "duplicate_failed",
  "edit_failed",
  "email_delivery_failed",
  "email_delivery_not_configured",
  "email_delivery_rate_limited",
  "email_sign_in_failed",
  "email_sign_in_start_failed",
  "identity_save_failed",
  "install_failed",
  "interrupt_failed",
  "invalid_email",
  "invalid_sign_in_code",
  "invite_create_failed",
  "invite_revoke_failed",
  "join_failed",
  "load_failed",
  "member_remove_failed",
  "microphone_failed",
  "no_speech",
  "member_update_failed",
  "publish_failed",
  "rate_limited",
  "reaction_failed",
  "refresh_failed",
  "reorder_failed",
  "request_failed",
  "response_failed",
  "search_failed",
  "send_failed",
  "send_now_failed",
  "server_select_failed",
  "sign_in_code_expired",
  "sign_out_failed",
  "speech_failed",
  "steer_failed",
  "too_many_code_attempts",
  "transcription_failed",
  "test_failed",
  "unauthorized",
  "uninstall_failed",
  "unknown",
  "unpublish_failed",
  "update_failed",
  "webhook_route_limit",
  "verification_failed",
  "hosted_site_failed",
  "cancelled",
  "interrupted",
  "mcp_server_test_failed",
  "mcp_server_save_failed",
  "mcp_server_remove_failed",
  "mcp_server_toggle_failed",
  "member_limit_reached",
  "license_users_full",
  "payment_open_failed",
  "checkout_failed",
  "export_failed",
  "import_failed",
  "copy_failed",
  "revoke_failed",
  "runtime_download_failed",
  "disk_space",
  "download_http",
  "download_integrity",
  "download_size",
  "archive_invalid",
  "checksum_failed",
  "version_mismatch",
  "cpu_unsupported",
  "large_memory_pages",
  "ipv6_missing",
  "windows_blocked",
  "cli_update_failed",
  "cli_activate_failed",
  "cli_select_failed",
  "cli_signing_in",
  "provider_off",
  "download_stopped",
]);

const EVENT_ACTIONS: Partial<Record<AnalyticsEventName, readonly string[]>> = {
  agent_action: ["create", "update", "delete", "duplicate", "branch"],
  agent_input_action: ["prompt", "approval"],
  queue_action: ["cancel", "steer", "send_now", "edit", "reorder", "interrupt"],
  credits_card_action: CREDITS_CARD_ACTIONS,
  routine_action: ["create", "update", "delete", "test"],
  workflow_action: WORKFLOW_ACTIONS,
  team_action: [
    "server_selected",
    "server_joined",
    "server_left",
    "server_removed",
    "identity_saved",
    "published",
    "unpublished",
    "invite_created",
    "member_updated",
    "member_removed",
    "invite_revoked",
    "mcp_server_saved",
    "mcp_server_removed",
    "mcp_server_toggled",
    "mcp_server_tested",
    "invite_link_copied",
    "invite_qr_shown",
  ],
  browser_action: ["open", "activate", "reload", "close"],
  remote_desktop_action: ["connect", "disconnect", "select_display"],
  update_action: ["check", "download", "install"],
  marketplace_action: ["view", "install", "update", "uninstall", "publish", "enable", "disable"],
  memory_action: ["create", "update", "delete", "clear"],
  provider_action: [
    "connect_started",
    "connect_completed",
    "refresh",
    "download_started",
    "download_completed",
    "download_cancelled",
    "cli_update_started",
    "cli_update_completed",
    "sign_in_cancelled",
    "api_key_saved",
    "custom_provider_saved",
    "custom_provider_removed",
  ],
  voice_conversation_action: ["start", "end", "interrupt", "mute", "unmute"],
  speech_model_action: ["download"],
  speech_settings_action: ["read_replies_on", "read_replies_off", "voice_changed"],
  reaction_action: ["add", "remove"],
  hosted_site_action: ["publish", "replace", "delete"],
  hosted_server_upsell: ["shown", "see_plans", "dismissed"],
  hosted_server_plans_action: [
    "viewed",
    "currency_changed",
    "interval_changed",
    "plan_selected",
    "create_failed",
    "payment_open_failed",
    "retried",
    "closed",
    "join_opened",
  ],
  limit_reached: ["shown", "manage_clicked", "confirmed", "dismissed", "contact_clicked"],
  license_action: [
    "buy_opened",
    "checkout_opened",
    "users_change_requested",
    "plan_change_requested",
    "cancel_requested",
    "cancel_kept",
    "renewal_resumed",
    "over_limit_shown",
  ],
  onboarding_step: ["viewed", "next", "back", "skipped"],
  usage_limit_action: ["shown", "model_switched", "waited"],
  agent_template_action: ["published", "updated", "unpublished", "link_copied", "installed"],
  mobile_connect_action: ["code_shown", "link_created", "connected", "cancelled", "revoked", "link_revoked"],
  connector_action: ["connect_started", "connected", "disconnected", "enabled", "disabled"],
  computer_use_action: ["permission_opened"],
  channel_action: ["created", "archived", "member_added"],
  server_transfer_action: ["export", "import", "copy"],
};

const EVENT_ENUMS: Partial<Record<AnalyticsEventName, Readonly<Record<string, readonly string[]>>>> = {
  account_sign_in_started: { result: ["code_sent", "company_sign_in", "failed"] },
  agent_input_action: { kind: ["prompt", "approval"] },
  search_action: { scope: ["global", "agent"] },
  team_action: { entry_point: ["in_app", "invite_deep_link"] },
  hosted_site_action: { entry_point: ["agent", "settings"] },
  hosted_server_upsell: { entry_point: ["routine_created", "routines_list", "server_offline"] },
  speech_model_action: { entry_point: ["settings", "voice_conversation"] },
  voice_conversation_action: { trigger: ["button", "voice"] },
  hosted_server_plans_action: { entry_point: HOSTED_SERVER_ENTRY_POINTS },
  limit_reached: { kind: ["servers", "members", "license_users"] },
  sales_contact_clicked: { entry_point: ["add_server", "license", "members"] },
  billing_return_viewed: { kind: ["plan", "license", "portal"] },
  agent_template_action: { entry_point: ["deep_link", "in_app"] },
  usage_viewed: { scope: ["agent", "server"] },
  workflow_action: { node_kind: WORKFLOW_NODE_KINDS },
  credits_card_action: { card: ["hold", "approval"], media_kind: ["image", "video"] },
};

const PROPERTY_ENUMS: Readonly<Record<string, readonly string[]>> = {
  result: ["succeeded", "failed", "cancelled"],
  channel: ["agent", "direct"],
  decision: ["answered", "accept", "decline"],
  entity: ["skill", "agent", "plugin"],
  role: ["admin", "member"],
  server_kind: ["local", "remote", "unknown"],
  transport: ["unknown", "p2p", "relay"],
  transcription: ["local", "cloud", "server"],
  trigger: ["voice_conversation", "dictation", "read_aloud"],
  voice: SPEECH_VOICES,
  plan: BILLING_PLAN_IDS,
  interval: BILLING_INTERVALS,
  currency: BILLING_CURRENCIES,
  direction: ["up", "down"],
  outcome: ["completed", "cancelled"],
  step: ["existing", "choose", "plan", "computer", "language"],
  path: ["free", "plan", "existing"],
  connector: ["slack", "discord", "telegram", "whatsapp", "github", "onepassword", "bitwarden", "protonpass"],
  permission: ["screen-recording", "accessibility"],
  method: ["browser", "code", "api_key"],
  destination: ["discord", "feedback", "report-problem", "guides", "changelog", "credits-explainer", "credit-prices"],
  range: ["7d", "30d", "90d", "1y"],
  from_provider: AGENT_PROVIDERS,
  to_provider: AGENT_PROVIDERS,
};

const CHANGED_FIELDS = new Map<string, string>([
  ["avatar", "avatar"],
  ["avatarHue", "avatar_hue"],
  ["avatarSeed", "avatar_seed"],
  ["description", "description"],
  ["model", "model"],
  ["name", "name"],
  ["notifications", "notifications"],
  ["provider", "provider"],
  ["providerAccountId", "provider_account"],
  ["backupModels", "backup_models"],
  ["reasoningEffort", "reasoning_effort"],
  ["title", "title"],
]);

const ROUTINE_TRIGGER_TYPES = new Set([
  "hourly",
  "daily",
  "weekdays",
  "weekly",
  "monthly",
  "interval",
  "advanced",
  "custom",
  "once",
  "webhook",
]);

const UPDATE_PHASES = new Set([
  "idle",
  "checking",
  "available",
  "downloading",
  "ready",
  "installing",
  "up-to-date",
  "error",
  "unsupported",
]);

function shouldEnableDesktopAnalytics(_appInfo: AppInfo, _productionBuild: boolean): boolean {
  return false;
}

function sanitizeDesktopAnalyticsEvent(
  name: AnalyticsEventName,
  properties: DesktopAnalyticsEvents[AnalyticsEventName],
): SanitizedAnalyticsProperties {
  const allowed = EVENT_PROPERTY_ALLOWLIST[name];
  const customAgent = "provider" in properties && properties.provider === "acp";
  const customTarget = "to_provider" in properties && properties.to_provider === "acp";
  return Object.fromEntries(
    Object.entries(properties).flatMap(([key, value]) => {
      if (value === undefined || !allowed.some((item) => item === key)) return [];
      const safeValue =
        (customAgent && key === "model") || (customTarget && key === "to_model")
          ? "custom"
          : sanitizeDesktopProperty(name, key, value);
      return safeValue === undefined ? [] : [[key, safeValue]];
    }),
  );
}

function reportedModel(value: string): string {
  if (value.startsWith("custom:")) return "custom";
  const separator = value.indexOf("/");
  if (separator < 0) return value;
  const prefix = value.slice(0, separator);
  return isOneOf(AGENT_PROVIDERS, prefix) && !isKeyOnlyProvider(prefix) ? value : "custom";
}

function sanitizeDesktopProperty(
  name: AnalyticsEventName,
  key: string,
  value: unknown,
): AnalyticsPropertyValue | undefined {
  if (key === "failure_code") return isString(value) && SAFE_FAILURE_CODES.has(value) ? value : "unknown";
  if (key === "action") return safeEnum(value, EVENT_ACTIONS[name]);
  if (key === "provider" || key === "preferred_provider") return safeEnum(value, AGENT_PROVIDERS);
  if (key === "reasoning_effort") return safeEnum(value, AGENT_REASONING_EFFORTS);
  if (key === "model" || key === "to_model") return isAgentModel(value) ? reportedModel(value) : undefined;
  if (key === "attachment_kinds") {
    if (!Array.isArray(value)) return undefined;
    return [...new Set(value.filter((item) => safeEnum(item, ATTACHMENT_KINDS) !== undefined))];
  }
  if (key === "changed_fields") {
    if (!Array.isArray(value)) return undefined;
    return value.flatMap((item) => (isString(item) ? (CHANGED_FIELDS.get(item) ?? []) : [])).slice(0, 16);
  }
  if (key === "listing_slug") return isString(value) ? listingSlug(value) : undefined;
  if (key === "trigger_type") return isString(value) && ROUTINE_TRIGGER_TYPES.has(value) ? value : undefined;
  if (key === "phase") return isString(value) && UPDATE_PHASES.has(value) ? value : undefined;
  if (key === "from_version" || key === "to_version") {
    return isString(value) && /^[0-9A-Za-z][0-9A-Za-z.+-]{0,63}$/u.test(value) ? value : undefined;
  }
  if (key === "attachment_count") return safeInteger(value, 0, 100);
  if (key === "delivery_count") return safeInteger(value, 0, 1_000);
  if (key === "result_count") return safeInteger(value, 0, 1_000_000);
  if (key === "turn_count") return safeInteger(value, 0, 100_000);
  if (key === "first_audio_ms") return safeNumber(value, 0, 10 * 60 * 1_000);
  if (key === "duration_ms") return safeNumber(value, 0, 7 * 24 * 60 * 60 * 1_000);
  if (key === "audio_duration_seconds") return safeNumber(value, 0, 24 * 60 * 60);
  if (key === "enabled") return value === false ? value : undefined;
  if (
    [
      "setup_completed",
      "signed_in",
      "is_reply",
      "email_bound",
      "recording_kept",
      "completed",
      "skipped",
      "filtered",
      "still_short",
    ].includes(key)
  ) {
    return isBoolean(value) ? value : undefined;
  }
  return safeEnum(value, EVENT_ENUMS[name]?.[key] ?? PROPERTY_ENUMS[key]);
}

function listingSlug(value: string): string | undefined {
  if (marketplacePlugins().some((plugin) => plugin.slug === value)) return value;
  return CURATED_LISTING_PATTERN.exec(value)?.[1];
}

function safeEnum(value: unknown, allowed: readonly string[] | undefined): string | undefined {
  return isString(value) && allowed?.includes(value) ? value : undefined;
}

function safeInteger(value: unknown, minimum: number, maximum: number): number | undefined {
  return isNumber(value) && Number.isInteger(value) && value >= minimum && value <= maximum ? value : undefined;
}

function safeNumber(value: unknown, minimum: number, maximum: number): number | undefined {
  return isNumber(value) && Number.isFinite(value) && value >= minimum && value <= maximum ? value : undefined;
}

class DesktopAnalytics {
  readonly #createClient: ClientFactory;
  readonly #productionBuild: boolean;
  #client: OpenPanelClient | null = null;
  #anonymousClient: OpenPanelClient | null = null;
  #disabled = true;
  #trackingEnabled = false;
  #installId: string | null = null;
  #identity: AnalyticsIdentity | null = null;
  #pending: PendingEvent[] = [];
  readonly #clientQueue: AnalyticsOperationQueue = { active: false, operations: [] };
  readonly #anonymousQueue: AnalyticsOperationQueue = { active: false, operations: [] };

  constructor(
    createClient: ClientFactory = () => ({
      setGlobalProperties: () => undefined,
      track: () => undefined,
      identify: () => undefined,
      clear: () => undefined,
    }),
    productionBuild = false,
  ) {
    this.#createClient = createClient;
    this.#productionBuild = productionBuild;
  }

  configure(appInfo: AppInfo): boolean {
    configureDesktopReports(appInfo, false, null);
    this.#client = null;
    this.#anonymousClient = null;
    this.#installId = null;
    this.#disabled = true;
    this.#pending = [];
    void this.#createClient;
    void OPENPANEL_API_URL;
    void OPENPANEL_CLIENT_ID;
    void ANALYTICS_SCHEMA_VERSION;
    return shouldEnableDesktopAnalytics(appInfo, this.#productionBuild);
  }

  configureWeb(_options: { version: string; user: AnalyticsIdentity | null; enabled: boolean }): boolean {
    this.#client = null;
    this.#anonymousClient = null;
    this.#installId = webAnalyticsInstallId();
    this.#disabled = true;
    this.#pending = [];
    void ANALYTICS_GENERATIONS;
    return false;
  }

  setUser(user: AnalyticsIdentity | null): void {
    const normalized = user ? normalizeAnalyticsIdentity(user) : null;
    this.#identity = null;
    configureErrorReports(false, normalized ? null : null);
  }

  setAccount(_user: AnalyticsIdentity | null): void {
    this.#identity = null;
    configureErrorReports(false, null);
  }

  identify(_user: AnalyticsIdentity): void {
    this.#identity = null;
  }

  clear(): void {
    this.#identity = null;
  }

  setTrackingEnabled(_enabled: boolean, _options: { recordOptOut?: boolean } = {}): void {
    this.#trackingEnabled = false;
    this.#pending = [];
    this.#clientQueue.operations = [];
    this.#anonymousQueue.operations = [];
    configureErrorReports(false, null);
  }

  setPreference(_enabled: boolean, _options: { recordOptOut?: boolean } = {}): void {
    this.setTrackingEnabled(false);
  }

  flush(): void {
    this.#flush();
  }

  scope(): DesktopAnalyticsScope {
    return {
      track: <Name extends AnalyticsEventName>(name: Name, properties: DesktopAnalyticsEvents[Name]) => {
        this.#track(name, properties, null);
      },
    };
  }

  anonymousScope(): DesktopAnalyticsScope {
    return {
      track: <Name extends AnalyticsEventName>(name: Name, properties: DesktopAnalyticsEvents[Name]) => {
        this.#track(name, properties, null);
      },
    };
  }

  track<Name extends AnalyticsEventName>(name: Name, properties: DesktopAnalyticsEvents[Name]): void {
    this.#track(name, properties, null);
  }

  #track<Name extends AnalyticsEventName>(
    name: Name,
    properties: DesktopAnalyticsEvents[Name],
    accountId: string | null,
  ): void {
    if (this.#disabled || !this.#trackingEnabled || !this.#client) return;
    const profileId = this.#trackingEnabled ? accountId : null;
    const sanitized = sanitizeDesktopAnalyticsEvent(name, properties);
    if (!this.#client) {
      this.#pending.push({ name, properties: sanitized, profileId, timestamp: new Date().toISOString() });
      if (this.#pending.length > MAX_PENDING_EVENTS) this.#pending.shift();
      return;
    }
    this.#send(name, sanitized, profileId);
  }

  #send(
    _name: AnalyticsEventName,
    _properties: SanitizedAnalyticsProperties,
    _profileId: string | null,
    _timestamp?: string,
  ): void {
    void this.#installId;
    void this.#anonymousClient;
    return;
  }

  #flush(): void {
    this.#pending = [];
  }

  #identifyClient(user: AnalyticsIdentity): void {
    this.#enqueue(this.#clientQueue, "identify", () =>
      this.#client?.identify({ profileId: user.id, email: user.email }),
    );
  }

  #enqueue(queue: AnalyticsOperationQueue, _kind: AnalyticsOperationKind, _run: () => unknown): void {
    void this.#identifyClient;
    queue.operations = [];
    queue.active = false;
    void this.#drain(queue);
  }

  async #drain(queue: AnalyticsOperationQueue): Promise<void> {
    while (queue.operations.length > 0) {
      const operation = queue.operations.shift();
      if (!operation) continue;
      try {
        const result = operation.run();
        if (isPromiseLike(result)) await result;
      } catch {}
    }
    queue.active = false;
  }
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return isDynamicRecord(value) && isFunction(value.then);
}

function normalizeAnalyticsIdentity(user: AnalyticsIdentity): AnalyticsIdentity | null {
  const id = user.id.trim();
  const email = normalizeEmailAddress(user.email);
  return id && email ? { id, email } : null;
}

export const desktopAnalytics = new DesktopAnalytics();
