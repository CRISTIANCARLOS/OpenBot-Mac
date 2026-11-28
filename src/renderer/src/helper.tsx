import type { MacPermissionId } from "@openbot/contracts/ipc";
import { installPointerFocusGuard } from "@openbot/ui/pointer-focus";
import { lazy } from "solid-js";
import { render } from "@solidjs/web";
import { syncAppearance } from "./appearance-choice";
import "./dev-worktree";
import { I18nProvider } from "./i18n-context";
import { syncLogoColor } from "./logo-color";
import "./styles.css";

const AgentDockSurface = lazy(() =>
  import("./features/agent-dock/AgentDockSurface").then((m) => ({ default: m.AgentDockSurface })),
);
const BrowserDockSurface = lazy(() =>
  import("./features/browser/BrowserDockSurface").then((m) => ({ default: m.BrowserDockSurface })),
);
const ComputerUseHighlightSurface = lazy(() =>
  import("./features/computer-use/ComputerUseHighlightSurface").then((m) => ({
    default: m.ComputerUseHighlightSurface,
  })),
);
const ComputerUsePermissionHelp = lazy(() =>
  import("./features/computer-use/ComputerUsePermissionHelp").then((m) => ({
    default: m.ComputerUsePermissionHelp,
  })),
);
const DynamicIslandSurface = lazy(() =>
  import("./features/dynamic-island/DynamicIslandSurface").then((m) => ({ default: m.DynamicIslandSurface })),
);

export function permissionFromQuery(search: string): MacPermissionId {
  return new URLSearchParams(search).get("permission") === "accessibility" ? "accessibility" : "screen-recording";
}

const root = document.getElementById("root");

if (!root) {
  throw new Error("Renderer root element was not found.");
}

installPointerFocusGuard();

const query = new URLSearchParams(window.location.search);
const surface = query.get("surface");
if (surface) document.documentElement.dataset.surface = surface;
if (surface !== "dynamic-island") syncAppearance({ sweep: false });
syncLogoColor();
render(() => {
  if (surface === "dynamic-island")
    return (
      <I18nProvider waitForLanguage>
        <DynamicIslandSurface />
      </I18nProvider>
    );
  if (surface === "browser-dock")
    return (
      <I18nProvider waitForLanguage>
        <BrowserDockSurface />
      </I18nProvider>
    );
  if (surface === "agent-dock")
    return (
      <I18nProvider waitForLanguage>
        <AgentDockSurface />
      </I18nProvider>
    );
  if (surface === "computer-use-highlight")
    return (
      <I18nProvider waitForLanguage>
        <ComputerUseHighlightSurface />
      </I18nProvider>
    );
  if (surface === "computer-use-permission-help")
    return (
      <I18nProvider waitForLanguage>
        <ComputerUsePermissionHelp
          permission={permissionFromQuery(window.location.search)}
          sunshine={query.get("application") === "sunshine"}
        />
      </I18nProvider>
    );
  throw new Error(`Unknown helper surface: ${String(surface)}.`);
}, root);
