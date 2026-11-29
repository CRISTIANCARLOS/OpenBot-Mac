#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# OpenBot macOS Reproducible Packaging & Native Runtime Installer (arm64)
# ==============================================================================
# Builds the local telemetry-free TypeScript/SolidJS sources (out/main,
# out/preload, out/renderer), injects them into the harvested 0.81.1 arm64
# app.asar + app.asar.unpacked while preserving all native addons (.node) and
# native feature runtimes (cua-driver, remote-desktop-runtime, voice/runtime,
# managed-skills, plugin-catalog, agent-import, cli, icon.icns, Assets.car),
# updates ElectronAsarIntegrity in Info.plist, signs the bundle, and installs
# to /Applications/OpenBot.app.
# ==============================================================================

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HARVESTED_APP="${OPENBOT_HARVESTED_APP:-$REPO_ROOT/.harvested-app/OpenBot.app}"
DEST_APP="${OPENBOT_APP_DEST:-/Applications/OpenBot.app}"
RUN_VERIFY_SMOKE="${OPENBOT_VERIFY_SMOKE:-0}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dest)
      DEST_APP="$2"
      shift 2
      ;;
    --verify-smoke)
      RUN_VERIFY_SMOKE=1
      shift
      ;;
    *)
      echo "Unknown option: $1" >&2
      echo "Usage: $0 [--dest /path/to/OpenBot.app] [--verify-smoke]" >&2
      exit 1
      ;;
  esac
done

export PATH="$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"

log() {
  printf "\033[1;34m[build-openbot-mac]\033[0m %s\n" "$*"
}

err() {
  printf "\033[1;31m[build-openbot-mac ERROR]\033[0m %s\n" "$*" >&2
}

# ------------------------------------------------------------------------------
# 1. Locate or bootstrap Bun & Node
# ------------------------------------------------------------------------------
if ! command -v bun >/dev/null 2>&1; then
  SAVED_BUN="$(find "$HOME/Library/Application Support/OpenBot/provider-runtimes/bun" -type f -name "bun" 2>/dev/null | sort -V | tail -n 1 || true)"
  if [[ -n "$SAVED_BUN" && -x "$SAVED_BUN" ]]; then
    mkdir -p "$HOME/.bun/bin"
    ln -sf "$SAVED_BUN" "$HOME/.bun/bin/bun"
    SAVED_BUNX="$(dirname "$SAVED_BUN")/bunx"
    [[ -x "$SAVED_BUNX" ]] && ln -sf "$SAVED_BUNX" "$HOME/.bun/bin/bunx"
    log "Linked Bun from OpenBot provider-runtimes: $SAVED_BUN"
  else
    err "Bun executable not found in PATH or OpenBot provider-runtimes."
    exit 1
  fi
fi

if ! command -v node >/dev/null 2>&1; then
  err "Node.js executable not found in PATH."
  exit 1
fi

log "Using Bun $(bun --version) ($(command -v bun)) and Node $(node -v) ($(command -v node))"

# ------------------------------------------------------------------------------
# 2. Verify Harvested Template Bundle & Native Resources
# ------------------------------------------------------------------------------
if [[ ! -d "$HARVESTED_APP" ]]; then
  err "Harvested template bundle not found at: $HARVESTED_APP"
  exit 1
fi

REQUIRED_HARVESTED_PATHS=(
  "Contents/MacOS/OpenBot"
  "Contents/Info.plist"
  "Contents/Frameworks/Electron Framework.framework/Electron Framework"
  "Contents/Resources/app.asar"
  "Contents/Resources/app.asar.unpacked"
  "Contents/Resources/icon.icns"
  "Contents/Resources/Assets.car"
  "Contents/Resources/cua-driver/darwin/arm64/cua-driver"
  "Contents/Resources/remote-desktop-runtime/darwin/arm64/Sunshine.app/Contents/MacOS/Sunshine"
  "Contents/Resources/remote-desktop-runtime/darwin/arm64/web-server"
  "Contents/Resources/remote-desktop-runtime/darwin/arm64/streamer"
  "Contents/Resources/voice/runtime/sherpa-onnx.node"
  "Contents/Resources/voice/runtime/libsherpa-onnx-c-api.dylib"
  "Contents/Resources/voice/runtime/libonnxruntime.dylib"
  "Contents/Resources/voice/runtime/silero_vad_v5.onnx"
  "Contents/Resources/voice/runtime/no-arena.cfg"
  "Contents/Resources/managed-skills"
  "Contents/Resources/plugin-catalog"
  "Contents/Resources/agent-import"
  "Contents/Resources/cli/openbot-cli.mjs"
)

for rel in "${REQUIRED_HARVESTED_PATHS[@]}"; do
  if [[ ! -e "$HARVESTED_APP/$rel" ]]; then
    err "Missing required native resource in harvested bundle: $HARVESTED_APP/$rel"
    exit 1
  fi
done

log "Verified harvested template bundle and all native feature runtimes."

# ------------------------------------------------------------------------------
# 3. Install Repository Dependencies (if needed) & Build Source Code
# ------------------------------------------------------------------------------
cd "$REPO_ROOT"

if [[ ! -d "$REPO_ROOT/node_modules" || ! -d "$REPO_ROOT/node_modules/@electron/asar" || ! -e "$REPO_ROOT/node_modules/.bin/electron-vite" ]]; then
  log "Installing repository dependencies with bun install --ignore-scripts..."
  bun install --ignore-scripts
fi

log "Compiling TypeScript & SolidJS bundles (out/main, out/preload, out/renderer)..."
rm -rf "$REPO_ROOT/out"
bun run build

REQUIRED_OUT_PATHS=(
  "out/main/start.js"
  "out/main/index.js"
  "out/main/agent-database-host.js"
  "out/main/voice-transcription-host.js"
  "out/main/voice-speech-host.js"
  "out/main/process-launcher-host.js"
  "out/main/usage-report-worker.js"
  "out/preload/index.cjs"
  "out/preload/teamWebrtc.cjs"
  "out/preload/browserPage.cjs"
  "out/renderer/index.html"
)

for rel in "${REQUIRED_OUT_PATHS[@]}"; do
  if [[ ! -f "$REPO_ROOT/$rel" ]]; then
    err "Expected build output missing after 'bun run build': $REPO_ROOT/$rel"
    exit 1
  fi
done

log "Verifying preload IPC contract..."
bun scripts/verify-preload-bundle.ts

# ------------------------------------------------------------------------------
# 4. Stage Bundle, Repackage app.asar + app.asar.unpacked, Update Info.plist
# ------------------------------------------------------------------------------
BUILD_TMP="$(mktemp -d /tmp/openbot-mac-build.XXXXXX)"
cleanup() {
  rm -rf "$BUILD_TMP"
}
trap cleanup EXIT

STAGED_APP="$BUILD_TMP/OpenBot.app"
ASAR_STAGING="$BUILD_TMP/asar-staging"

log "Staging application bundle in $STAGED_APP (using ditto to create clean APFS inodes)..."
ditto "$HARVESTED_APP" "$STAGED_APP"
rm -f "$STAGED_APP/Contents/Resources/app-update.yml" "$STAGED_APP/Contents/embedded.provisionprofile"
rm -rf "$STAGED_APP/Contents/Resources/remote-desktop-runtime/sources" \
       "$STAGED_APP/Contents/Resources/licenses/LICENSES.chromium.html"

# Sync official icon and asset catalog from build/ if present to guarantee exact match
if [[ -f "$REPO_ROOT/build/icon-production.icns" ]]; then
  cp -f "$REPO_ROOT/build/icon-production.icns" "$STAGED_APP/Contents/Resources/icon.icns"
fi
if [[ -f "$REPO_ROOT/build/macos/Assets.car" ]]; then
  cp -f "$REPO_ROOT/build/macos/Assets.car" "$STAGED_APP/Contents/Resources/Assets.car"
fi

# Sync Super CLI (openbot-cli.mjs & linkedin-cli.mjs) into staged bundle and ensure executable permission
if [[ -f "$REPO_ROOT/resources/cli/openbot-cli.mjs" ]]; then
  mkdir -p "$STAGED_APP/Contents/Resources/cli"
  cp -f "$REPO_ROOT/resources/cli/openbot-cli.mjs" "$STAGED_APP/Contents/Resources/cli/openbot-cli.mjs"
  chmod +x "$STAGED_APP/Contents/Resources/cli/openbot-cli.mjs"
  chmod +x "$REPO_ROOT/resources/cli/openbot-cli.mjs"
fi
if [[ -f "$REPO_ROOT/resources/cli/linkedin-cli.mjs" ]]; then
  mkdir -p "$STAGED_APP/Contents/Resources/cli"
  cp -f "$REPO_ROOT/resources/cli/linkedin-cli.mjs" "$STAGED_APP/Contents/Resources/cli/linkedin-cli.mjs"
  chmod +x "$STAGED_APP/Contents/Resources/cli/linkedin-cli.mjs"
  chmod +x "$REPO_ROOT/resources/cli/linkedin-cli.mjs"
fi
if [[ -f "$REPO_ROOT/resources/cli/notion-docsync-mcp.mjs" ]]; then
  mkdir -p "$STAGED_APP/Contents/Resources/cli"
  cp -f "$REPO_ROOT/resources/cli/notion-docsync-mcp.mjs" "$STAGED_APP/Contents/Resources/cli/notion-docsync-mcp.mjs"
  chmod +x "$STAGED_APP/Contents/Resources/cli/notion-docsync-mcp.mjs"
  chmod +x "$REPO_ROOT/resources/cli/notion-docsync-mcp.mjs"
fi
if [[ -f "$REPO_ROOT/resources/cli/turbofieldfare-mcp.mjs" ]]; then
  mkdir -p "$STAGED_APP/Contents/Resources/cli"
  cp -f "$REPO_ROOT/resources/cli/turbofieldfare-mcp.mjs" "$STAGED_APP/Contents/Resources/cli/turbofieldfare-mcp.mjs"
  chmod +x "$STAGED_APP/Contents/Resources/cli/turbofieldfare-mcp.mjs"
  chmod +x "$REPO_ROOT/resources/cli/turbofieldfare-mcp.mjs"
fi

# Sync Native macOS Media Helper (openbot-mac-media) into staged bundle (compile from Swift source if needed)
if [[ ! -x "$REPO_ROOT/resources/bin/openbot-mac-media" && -f "$REPO_ROOT/resources/bin/openbot-mac-media.swift" ]]; then
  log "Compiling native macOS media helper (resources/bin/openbot-mac-media)..."
  mkdir -p "$REPO_ROOT/resources/bin"
  if [[ -f "$REPO_ROOT/resources/bin/openbot-mac-media-Info.plist" ]]; then
    /usr/bin/swiftc -O \
      -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker "$REPO_ROOT/resources/bin/openbot-mac-media-Info.plist" \
      "$REPO_ROOT/resources/bin/openbot-mac-media.swift" \
      -o "$REPO_ROOT/resources/bin/openbot-mac-media"
  else
    /usr/bin/swiftc -O "$REPO_ROOT/resources/bin/openbot-mac-media.swift" -o "$REPO_ROOT/resources/bin/openbot-mac-media"
  fi
  chmod +x "$REPO_ROOT/resources/bin/openbot-mac-media"
  codesign --force --sign - "$REPO_ROOT/resources/bin/openbot-mac-media" >/dev/null 2>&1 || true
fi
if [[ -f "$REPO_ROOT/resources/bin/openbot-mac-media" ]]; then
  mkdir -p "$STAGED_APP/Contents/Resources/bin"
  cp -f "$REPO_ROOT/resources/bin/openbot-mac-media" "$STAGED_APP/Contents/Resources/bin/openbot-mac-media"
  chmod +x "$STAGED_APP/Contents/Resources/bin/openbot-mac-media"
  chmod +x "$REPO_ROOT/resources/bin/openbot-mac-media"
  codesign --force --sign - "$REPO_ROOT/resources/bin/openbot-mac-media" >/dev/null 2>&1 || true
fi

# Strip quarantine and stale detached code-signature extended attributes before modifying
xattr -cr "$STAGED_APP"

log "Extracting base app.asar + app.asar.unpacked (with incremental cache) and injecting freshly built out/..."
REPO_ROOT="$REPO_ROOT" HARVESTED_APP="$HARVESTED_APP" STAGED_APP="$STAGED_APP" ASAR_STAGING="$ASAR_STAGING" node <<'EOF'
const path = require("node:path");
const { createHash } = require("node:crypto");
const { rmSync, cpSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } = require("node:fs");
const { execFileSync } = require("node:child_process");

const repoRoot = process.env.REPO_ROOT;
const harvestedApp = process.env.HARVESTED_APP;
const stagedApp = process.env.STAGED_APP;

const asar = require(path.join(repoRoot, "node_modules/@electron/asar"));
const harvestedAsarPath = path.join(harvestedApp, "Contents/Resources/app.asar");
const resourcesDir = path.join(stagedApp, "Contents/Resources");
const asarPath = path.join(resourcesDir, "app.asar");
const unpackedPath = path.join(resourcesDir, "app.asar.unpacked");

const cacheRoot = "/tmp/openbot-asar-cache";
const baseCacheDir = path.join(cacheRoot, "asar-base-cache");
const baseCacheKeyFile = path.join(cacheRoot, "asar-base-cache.key");
const workingDir = path.join(cacheRoot, "asar-working");

const harvestedStat = statSync(harvestedAsarPath);
const harvestedHeaderHash = createHash("sha256")
  .update(asar.getRawHeader(harvestedAsarPath).headerString)
  .digest("hex");
const cacheKey = `${harvestedStat.size}:${Math.trunc(harvestedStat.mtimeMs)}:${harvestedHeaderHash}`;

mkdirSync(cacheRoot, { recursive: true });
const cachedKey = existsSync(baseCacheKeyFile) ? readFileSync(baseCacheKeyFile, "utf8").trim() : "";

// 1. Extract base app.asar once into .openbot-build/asar-base-cache and reuse across incremental builds
if (!existsSync(baseCacheDir) || cachedKey !== cacheKey) {
  console.log("[build-openbot-mac] Populating base ASAR cache in .openbot-build/asar-base-cache...");
  rmSync(baseCacheDir, { recursive: true, force: true });
  rmSync(workingDir, { recursive: true, force: true });
  asar.extractAll(asarPath, baseCacheDir);
  writeFileSync(baseCacheKeyFile, `${cacheKey}\n`);
} else {
  console.log("[build-openbot-mac] Using cached base app.asar from .openbot-build/asar-base-cache.");
}

if (!existsSync(workingDir)) {
  execFileSync("/usr/bin/ditto", [baseCacheDir, workingDir]);
}

// 2. Replace out/main, out/preload, and out/renderer in workingDir with compiled telemetry-free build
for (const sub of ["main", "preload", "renderer"]) {
  const targetDir = path.join(workingDir, "out", sub);
  const sourceDir = path.join(repoRoot, "out", sub);
  rmSync(targetDir, { recursive: true, force: true });
  cpSync(sourceDir, targetDir, { recursive: true });
}

// Keep package.json synchronized with repo root version/metadata
cpSync(path.join(repoRoot, "package.json"), path.join(workingDir, "package.json"));

// 3. Remove old app.asar and app.asar.unpacked and repackage with exact unpack rules
rmSync(asarPath, { force: true });
rmSync(unpackedPath, { recursive: true, force: true });

const unpackPattern = "{**/out/main/agent-database-host.js,**/out/main/voice-transcription-host.js,**/out/main/voice-speech-host.js,**/out/main/process-launcher-host.js,**/*.node}";
const unpackDirPattern = "{node_modules/effect,node_modules/effect/**,node_modules/@koromix,node_modules/@koromix/**}";

asar.createPackageWithOptions(workingDir, asarPath, {
  unpack: unpackPattern,
  unpackDir: unpackDirPattern,
}).then(() => {
  // 4. Verify unpacked files exist
  const requiredUnpacked = [
    "out/main/agent-database-host.js",
    "out/main/voice-transcription-host.js",
    "out/main/voice-speech-host.js",
    "out/main/process-launcher-host.js",
    "node_modules/effect/package.json",
    "node_modules/@koromix/koffi-darwin-arm64/darwin_arm64/koffi.node",
  ];
  for (const rel of requiredUnpacked) {
    const full = path.join(unpackedPath, rel);
    if (!existsSync(full)) {
      throw new Error(`Missing expected unpacked file after ASAR repack: ${full}`);
    }
  }

  // 5. Calculate exact SHA-256 of the ASAR header JSON string (bytes 16 .. 16 + headerStringSize)
  const rawHeader = asar.getRawHeader(asarPath);
  const hashFromApi = createHash("sha256").update(rawHeader.headerString).digest("hex");

  const asarBuf = readFileSync(asarPath);
  const headerStringSize = asarBuf.readUInt32LE(12);
  const headerSlice = asarBuf.subarray(16, 16 + headerStringSize);
  const hashFromBytes = createHash("sha256").update(headerSlice).digest("hex");

  if (hashFromApi !== hashFromBytes) {
    throw new Error(`ASAR header hash mismatch: API=${hashFromApi} vs Bytes=${hashFromBytes}`);
  }

  // 6. Update ElectronAsarIntegrity and version in Contents/Info.plist
  const pkgVersion = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8")).version || "1.2.0";
  const plistPath = path.join(stagedApp, "Contents/Info.plist");
  execFileSync("/usr/libexec/PlistBuddy", [
    "-c",
    `Set :CFBundleShortVersionString ${pkgVersion}`,
    plistPath,
  ]);
  execFileSync("/usr/libexec/PlistBuddy", [
    "-c",
    `Set :CFBundleVersion ${pkgVersion}`,
    plistPath,
  ]);
  execFileSync("/usr/libexec/PlistBuddy", [
    "-c",
    `Set :ElectronAsarIntegrity:Resources/app.asar:algorithm SHA256`,
    plistPath,
  ]);
  execFileSync("/usr/libexec/PlistBuddy", [
    "-c",
    `Set :ElectronAsarIntegrity:Resources/app.asar:hash ${hashFromBytes}`,
    plistPath,
  ]);

  console.log(`[build-openbot-mac] Repacked app.asar + app.asar.unpacked successfully.`);
  console.log(`[build-openbot-mac] Updated ElectronAsarIntegrity SHA-256: ${hashFromBytes}`);
}).catch((err) => {
  console.error(err);
  process.exit(1);
});
EOF

# ------------------------------------------------------------------------------
# 5. Sign Application Bundle & Preserve Native Driver Signatures
# ------------------------------------------------------------------------------
log "Signing staged OpenBot.app bundle with ad-hoc entitlements (preserving Cua AI Developer ID signature on cua-driver)..."
ENTITLEMENTS_PLIST="$REPO_ROOT/build/entitlements.adhoc.mac.plist"
CUA_DRIVER_BIN="$STAGED_APP/Contents/Resources/cua-driver/darwin/arm64/cua-driver"
CUA_DRIVER_BAK="$BUILD_TMP/cua-driver.bak"
ditto "$CUA_DRIVER_BIN" "$CUA_DRIVER_BAK"

codesign --force --deep --sign - "$STAGED_APP"
for helper_app in "$STAGED_APP/Contents/Frameworks/"*.app; do
  if [[ -d "$helper_app" ]]; then
    codesign --force --sign - --entitlements "$ENTITLEMENTS_PLIST" "$helper_app"
  fi
done
ditto "$CUA_DRIVER_BAK" "$CUA_DRIVER_BIN"
codesign --force --sign - --entitlements "$ENTITLEMENTS_PLIST" "$STAGED_APP"

log "Verifying code signatures on staged bundle and native runtimes..."
codesign --verify --deep --strict "$STAGED_APP"
codesign --verify --strict "$STAGED_APP/Contents/Resources/remote-desktop-runtime/darwin/arm64/Sunshine.app"
codesign --verify --strict "$STAGED_APP/Contents/Resources/remote-desktop-runtime/darwin/arm64/web-server"
codesign --verify --strict "$STAGED_APP/Contents/Resources/remote-desktop-runtime/darwin/arm64/streamer"
codesign -dvvv "$CUA_DRIVER_BIN" 2>&1 | grep "Developer ID Application: Cua AI, Inc. (YCK386LBJ7)" >/dev/null

# Verify Electron Fuses on the staged executable
STAGED_APP="$STAGED_APP" bun -e '
import { FuseV1Options, getCurrentFuseWire } from "@electron/fuses";
import { resolve } from "node:path";
const exe = resolve(process.env.STAGED_APP!, "Contents/MacOS/OpenBot");
const fuses = await getCurrentFuseWire(exe);
if (fuses[FuseV1Options.EnableEmbeddedAsarIntegrityValidation] !== 49 || fuses[FuseV1Options.OnlyLoadAppFromAsar] !== 49) {
  throw new Error("Electron ASAR integrity fuses are not enabled as expected.");
}
'

if [[ "$RUN_VERIFY_SMOKE" == "1" ]]; then
  log "Running full verify-macos-package.ts smoke suite on staged bundle..."
  bun scripts/verify-macos-package.ts "$STAGED_APP"
fi

# ------------------------------------------------------------------------------
# 6. Install to Destination (/Applications/OpenBot.app) & Register LaunchServices
# ------------------------------------------------------------------------------
if pgrep -x "OpenBot" >/dev/null 2>&1; then
  log "Stopping running OpenBot processes before replacing $DEST_APP..."
  pkill -x "OpenBot" || true
  sleep 1
fi

log "Installing packaged bundle to $DEST_APP..."
mkdir -p "$(dirname "$DEST_APP")"
rm -rf "$DEST_APP"
ditto "$STAGED_APP" "$DEST_APP"
xattr -cr "$DEST_APP"

log "Verifying final installed bundle at $DEST_APP..."
codesign --verify --deep --strict "$DEST_APP"

LSREGISTER="/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister"
if [[ -x "$LSREGISTER" ]]; then
  log "Registering $DEST_APP with macOS LaunchServices..."
  "$LSREGISTER" -f "$DEST_APP"
fi

# ------------------------------------------------------------------------------
# 7. Install Global openbot-cli & linkedin-cli Symlinks in PATH (/opt/homebrew/bin & ~/.bun/bin)
# ------------------------------------------------------------------------------
CLI_INSTALLED_BIN="$DEST_APP/Contents/Resources/cli/openbot-cli.mjs"
if [[ -f "$CLI_INSTALLED_BIN" ]]; then
  chmod +x "$CLI_INSTALLED_BIN"
  mkdir -p "$HOME/.bun/bin"
  ln -sf "$CLI_INSTALLED_BIN" "$HOME/.bun/bin/openbot-cli"
  log "Installed CLI symlink: $HOME/.bun/bin/openbot-cli -> $CLI_INSTALLED_BIN"
  if [[ -d "/opt/homebrew/bin" && -w "/opt/homebrew/bin" ]]; then
    ln -sf "$CLI_INSTALLED_BIN" "/opt/homebrew/bin/openbot-cli"
    log "Installed CLI symlink: /opt/homebrew/bin/openbot-cli -> $CLI_INSTALLED_BIN"
  fi
fi

LINKEDIN_CLI_INSTALLED_BIN="$DEST_APP/Contents/Resources/cli/linkedin-cli.mjs"
if [[ -f "$LINKEDIN_CLI_INSTALLED_BIN" ]]; then
  chmod +x "$LINKEDIN_CLI_INSTALLED_BIN"
  mkdir -p "$HOME/.bun/bin"
  ln -sf "$LINKEDIN_CLI_INSTALLED_BIN" "$HOME/.bun/bin/linkedin-cli"
  log "Installed CLI symlink: $HOME/.bun/bin/linkedin-cli -> $LINKEDIN_CLI_INSTALLED_BIN"
  if [[ -d "/opt/homebrew/bin" && -w "/opt/homebrew/bin" ]]; then
    ln -sf "$LINKEDIN_CLI_INSTALLED_BIN" "/opt/homebrew/bin/linkedin-cli"
    log "Installed CLI symlink: /opt/homebrew/bin/linkedin-cli -> $LINKEDIN_CLI_INSTALLED_BIN"
  fi
fi

NOTION_MCP_INSTALLED_BIN="$DEST_APP/Contents/Resources/cli/notion-docsync-mcp.mjs"
if [[ -f "$NOTION_MCP_INSTALLED_BIN" ]]; then
  chmod +x "$NOTION_MCP_INSTALLED_BIN"
  mkdir -p "$HOME/.bun/bin"
  ln -sf "$NOTION_MCP_INSTALLED_BIN" "$HOME/.bun/bin/notion-docsync-mcp"
  log "Installed CLI symlink: $HOME/.bun/bin/notion-docsync-mcp -> $NOTION_MCP_INSTALLED_BIN"
  if [[ -d "/opt/homebrew/bin" && -w "/opt/homebrew/bin" ]]; then
    ln -sf "$NOTION_MCP_INSTALLED_BIN" "/opt/homebrew/bin/notion-docsync-mcp"
    log "Installed CLI symlink: /opt/homebrew/bin/notion-docsync-mcp -> $NOTION_MCP_INSTALLED_BIN"
  fi
fi

TURBO_MCP_INSTALLED_BIN="$DEST_APP/Contents/Resources/cli/turbofieldfare-mcp.mjs"
if [[ -f "$TURBO_MCP_INSTALLED_BIN" ]]; then
  chmod +x "$TURBO_MCP_INSTALLED_BIN"
  mkdir -p "$HOME/.bun/bin"
  ln -sf "$TURBO_MCP_INSTALLED_BIN" "$HOME/.bun/bin/turbofieldfare-cli"
  log "Installed CLI symlink: $HOME/.bun/bin/turbofieldfare-cli -> $TURBO_MCP_INSTALLED_BIN"
  if [[ -d "/opt/homebrew/bin" && -w "/opt/homebrew/bin" ]]; then
    ln -sf "$TURBO_MCP_INSTALLED_BIN" "/opt/homebrew/bin/turbofieldfare-cli"
    log "Installed CLI symlink: /opt/homebrew/bin/turbofieldfare-cli -> $TURBO_MCP_INSTALLED_BIN"
  fi
fi

MAC_MEDIA_INSTALLED_BIN="$DEST_APP/Contents/Resources/bin/openbot-mac-media"
if [[ -f "$MAC_MEDIA_INSTALLED_BIN" ]]; then
  chmod +x "$MAC_MEDIA_INSTALLED_BIN"
  mkdir -p "$HOME/.bun/bin"
  ln -sf "$MAC_MEDIA_INSTALLED_BIN" "$HOME/.bun/bin/openbot-mac-media"
  log "Installed CLI symlink: $HOME/.bun/bin/openbot-mac-media -> $MAC_MEDIA_INSTALLED_BIN"
  if [[ -d "/opt/homebrew/bin" && -w "/opt/homebrew/bin" ]]; then
    ln -sf "$MAC_MEDIA_INSTALLED_BIN" "/opt/homebrew/bin/openbot-mac-media"
    log "Installed CLI symlink: /opt/homebrew/bin/openbot-mac-media -> $MAC_MEDIA_INSTALLED_BIN"
  fi
fi

log "SUCCESS! OpenBot (telemetry-free custom build) is installed and ready at: $DEST_APP"
