import { describe, expect, it, vi } from "vitest";
import { type HapticProcess, MacHapticFeedback } from "./mac-haptic-feedback";

function createFakeHapticProcess() {
  const writes: string[] = [];
  let writable = true;
  let running = true;
  let ended = false;
  let killed = false;
  let errorListener: (() => void) | null = null;
  let exitListener: (() => void) | null = null;

  const process: HapticProcess = {
    write: (command: string) => {
      if (!writable) return false;
      writes.push(command);
      return true;
    },
    end: () => {
      ended = true;
      writable = false;
    },
    canWrite: () => writable && running,
    isRunning: () => running,
    kill: () => {
      killed = true;
      running = false;
    },
    onError: (listener) => {
      errorListener = listener;
    },
    onExit: (listener) => {
      exitListener = listener;
    },
  };

  return {
    process,
    writes,
    isEnded: () => ended,
    isKilled: () => killed,
    emitError: () => errorListener?.(),
    emitExit: () => {
      running = false;
      exitListener?.();
    },
  };
}

describe("MacHapticFeedback", () => {
  it("uses native koffi Objective-C performer on darwin when spawnProcess is not provided", () => {
    let currentTime = 1_000;
    const nativeCalls: number[] = [];
    const haptic = new MacHapticFeedback({
      platform: "darwin",
      now: () => currentTime,
      performNative: () => {
        nativeCalls.push(currentTime);
        return true;
      },
    });

    haptic.performAlignment();
    haptic.performAlignment();
    currentTime = 1_200;
    haptic.performAlignment();
    currentTime = 1_350;
    haptic.performAlignment();

    expect(nativeCalls).toEqual([1_000, 1_350]);
    haptic.destroy();
  });

  it("falls back to spawnProcess when explicitly provided and throttles alignment haptics", () => {
    let currentTime = 500;
    const fake = createFakeHapticProcess();
    const spawnProcess = vi.fn(() => fake.process);
    const haptic = new MacHapticFeedback({
      platform: "darwin",
      now: () => currentTime,
      spawnProcess,
    });

    haptic.performAlignment();
    expect(spawnProcess).toHaveBeenCalledTimes(1);
    expect(fake.writes).toEqual(["alignment\n"]);

    currentTime = 700;
    haptic.performAlignment();
    expect(fake.writes).toEqual(["alignment\n"]);

    currentTime = 850;
    haptic.performAlignment();
    expect(fake.writes).toEqual(["alignment\n", "alignment\n"]);

    haptic.destroy();
    expect(fake.isEnded()).toBe(true);
    expect(fake.isKilled()).toBe(true);
  });

  it("respawns haptic process after child exit or error", () => {
    let currentTime = 1_000;
    const first = createFakeHapticProcess();
    const second = createFakeHapticProcess();
    let count = 0;
    const haptic = new MacHapticFeedback({
      platform: "darwin",
      now: () => currentTime,
      spawnProcess: () => (++count === 1 ? first.process : second.process),
    });

    haptic.performAlignment();
    expect(first.writes).toEqual(["alignment\n"]);

    first.emitExit();
    currentTime = 1_400;
    haptic.performAlignment();
    expect(second.writes).toEqual(["alignment\n"]);
    haptic.destroy();
  });

  it("does nothing on non-darwin platforms", () => {
    const spawnProcess = vi.fn(() => createFakeHapticProcess().process);
    const haptic = new MacHapticFeedback({
      platform: "linux",
      spawnProcess,
    });
    haptic.performAlignment();
    expect(spawnProcess).not.toHaveBeenCalled();
  });
});
