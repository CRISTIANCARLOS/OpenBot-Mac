import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import type * as Koffi from "koffi";

const HAPTIC_THROTTLE_MS = 300;
const HAPTIC_FEEDBACK_PATTERN_ALIGNMENT = 1;
const HAPTIC_PERFORMANCE_TIME_NOW = 1;
const HAPTIC_DOUBLE_TAP_DELAY_MS = 40;
const requireModule = createRequire(import.meta.url);

interface HapticObjcRuntime {
  sel: (name: string) => unknown;
  getClass: (name: string) => unknown;
  sendPointer: (receiver: unknown, selector: unknown) => unknown;
  sendFeedback: (receiver: unknown, selector: unknown, pattern: number, performanceTime: number) => void;
}

let objcRuntimeCache: HapticObjcRuntime | null | undefined;

function getHapticObjcRuntime(): HapticObjcRuntime | null {
  if (objcRuntimeCache !== undefined) return objcRuntimeCache;
  try {
    const koffi: typeof Koffi = requireModule("koffi");
    try {
      koffi.load("/System/Library/Frameworks/AppKit.framework/AppKit");
    } catch {}
    const objc = koffi.load("/usr/lib/libobjc.A.dylib");
    objcRuntimeCache = {
      sel: objc.func("void *sel_registerName(const char *name)"),
      getClass: objc.func("void *objc_getClass(const char *name)"),
      sendPointer: objc.func("objc_msgSend", "void *", ["void *", "void *"]),
      sendFeedback: objc.func("objc_msgSend", "void", ["void *", "void *", "long", "ulong"]),
    };
  } catch {
    objcRuntimeCache = null;
  }
  return objcRuntimeCache;
}

let pendingNativeDoubleTapTimer: ReturnType<typeof setTimeout> | null = null;

function clearPendingNativeDoubleTapTimer(): void {
  if (pendingNativeDoubleTapTimer !== null) {
    clearTimeout(pendingNativeDoubleTapTimer);
    pendingNativeDoubleTapTimer = null;
  }
}

function performNativeAlignmentHaptic(onScheduleTimer?: (timer: ReturnType<typeof setTimeout>) => void): boolean {
  try {
    const objc = getHapticObjcRuntime();
    if (!objc) return false;
    const managerClass = objc.getClass("NSHapticFeedbackManager");
    if (!managerClass) return false;
    const performer = objc.sendPointer(managerClass, objc.sel("defaultPerformer"));
    if (!performer) return false;
    const performSel = objc.sel("performFeedbackPattern:performanceTime:");
    objc.sendFeedback(performer, performSel, HAPTIC_FEEDBACK_PATTERN_ALIGNMENT, HAPTIC_PERFORMANCE_TIME_NOW);
    clearPendingNativeDoubleTapTimer();
    const timer = setTimeout(() => {
      if (pendingNativeDoubleTapTimer === timer) {
        pendingNativeDoubleTapTimer = null;
      }
      try {
        objc.sendFeedback(performer, performSel, HAPTIC_FEEDBACK_PATTERN_ALIGNMENT, HAPTIC_PERFORMANCE_TIME_NOW);
      } catch {}
    }, HAPTIC_DOUBLE_TAP_DELAY_MS);
    timer.unref?.();
    pendingNativeDoubleTapTimer = timer;
    onScheduleTimer?.(timer);
    return true;
  } catch {
    return false;
  }
}
const HAPTIC_SCRIPT = `
ObjC.import("AppKit");
ObjC.import("Foundation");

const input = $.NSFileHandle.fileHandleWithStandardInput;
const performer = $.NSHapticFeedbackManager.defaultPerformer;
let pending = "";

while (true) {
  const data = input.availableData;
  if (Number(data.length) === 0) break;
  pending += ObjC.unwrap($.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding));
  const commands = pending.split(String.fromCharCode(10));
  pending = commands.pop();
  for (const command of commands) {
    if (command !== "alignment") continue;
    performer.performFeedbackPatternPerformanceTime(
      $.NSHapticFeedbackPatternAlignment,
      $.NSHapticFeedbackPerformanceTimeNow,
    );
    $.NSThread.sleepForTimeInterval(0.04);
    performer.performFeedbackPatternPerformanceTime(
      $.NSHapticFeedbackPatternAlignment,
      $.NSHapticFeedbackPerformanceTimeNow,
    );
  }
}
`;

export interface HapticProcess {
  write: (command: string) => boolean;
  end: () => void;
  canWrite: () => boolean;
  isRunning: () => boolean;
  kill: () => void;
  onError: (listener: () => void) => void;
  onExit: (listener: () => void) => void;
}

export interface MacHapticFeedbackOptions {
  platform?: NodeJS.Platform;
  now?: () => number;
  spawnProcess?: () => HapticProcess;
  performNative?: () => boolean;
}

export class MacHapticFeedback {
  readonly #platform: NodeJS.Platform;
  readonly #now: () => number;
  readonly #spawnProcess: () => HapticProcess;
  readonly #performNative: (() => boolean) | null;
  #process: HapticProcess | null = null;
  #pendingDoubleTapTimer: ReturnType<typeof setTimeout> | null = null;
  #lastHapticAt = Number.NEGATIVE_INFINITY;

  constructor(options: MacHapticFeedbackOptions = {}) {
    this.#platform = options.platform ?? process.platform;
    this.#now = options.now ?? performance.now.bind(performance);
    this.#spawnProcess = options.spawnProcess ?? spawnHapticProcess;
    this.#performNative = options.spawnProcess
      ? null
      : (options.performNative ??
        (() =>
          performNativeAlignmentHaptic((timer) => {
            if (this.#pendingDoubleTapTimer !== null) {
              clearTimeout(this.#pendingDoubleTapTimer);
            }
            this.#pendingDoubleTapTimer = timer;
          })));
  }

  performAlignment(): void {
    if (this.#platform !== "darwin") return;
    const now = this.#now();
    if (now - this.#lastHapticAt < HAPTIC_THROTTLE_MS) return;
    if (this.#performNative?.()) {
      this.#lastHapticAt = now;
      return;
    }
    const child = this.#process ?? this.#start();
    if (!child?.canWrite()) return;
    try {
      if (child.write("alignment\n")) this.#lastHapticAt = now;
    } catch {
      this.#clear(child);
    }
  }

  destroy(): void {
    if (this.#pendingDoubleTapTimer !== null) {
      clearTimeout(this.#pendingDoubleTapTimer);
      this.#pendingDoubleTapTimer = null;
    }
    clearPendingNativeDoubleTapTimer();
    const child = this.#process;
    this.#process = null;
    if (!child) return;
    child.end();
    if (child.isRunning()) child.kill();
  }

  #start(): HapticProcess | null {
    try {
      const child = this.#spawnProcess();
      this.#process = child;
      child.onError(() => this.#clear(child));
      child.onExit(() => this.#clear(child));
      return child;
    } catch {
      return null;
    }
  }

  #clear(child: HapticProcess): void {
    if (this.#process === child) this.#process = null;
  }
}

function spawnHapticProcess(): HapticProcess {
  const child = spawn("/usr/bin/osascript", ["-l", "JavaScript", "-e", HAPTIC_SCRIPT], {
    stdio: ["pipe", "ignore", "ignore"],
  });
  return {
    write: (command) => {
      if (!child.stdin.writable || child.stdin.destroyed) return false;
      return child.stdin.write(command);
    },
    end: () => child.stdin.end(),
    canWrite: () => child.stdin.writable && !child.stdin.destroyed,
    isRunning: () => child.exitCode === null,
    kill: () => {
      child.kill("SIGTERM");
    },
    onError: (listener) => child.once("error", listener),
    onExit: (listener) => child.once("exit", listener),
  };
}
