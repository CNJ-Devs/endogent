import type { Metadata } from "../contracts/index.js";

export function applyHostCssVariables(
  styleTarget: { setProperty(name: string, value: string): void },
  variables: Metadata,
): void {
  for (const [name, value] of Object.entries(variables)) {
    if (/^--[a-z0-9_-]+$/i.test(name) && typeof value === "string") styleTarget.setProperty(name, value);
  }
}

type Events = {
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
};

export function onSurfaceVisible(
  target: Events & { hidden?: boolean; visibilityState?: string; defaultView?: Events | null },
  cb: () => void,
) {
  const focus = target.defaultView ?? target;
  function refresh() {
    if (!target.hidden && target.visibilityState !== "hidden") cb();
  }
  target.addEventListener("visibilitychange", refresh);
  focus.addEventListener("focus", refresh);
  return () => {
    target.removeEventListener("visibilitychange", refresh);
    focus.removeEventListener("focus", refresh);
  };
}

export interface AutoResizeOptions {
  /** Attach the application's resize signal and return its unsubscribe function. */
  subscribe: (schedule: () => void) => () => void;
  epsilon?: number;
  delayMs?: number;
}

/** Coalesce bursts and allow one settling measurement for rapid A-B-A layout feedback. */
export function observeAutoResize(
  measure: () => number,
  notify: (height: number) => void,
  { subscribe, epsilon = 1, delayMs = 16 }: AutoResizeOptions,
) {
  if (!Number.isFinite(epsilon) || epsilon < 0 || !Number.isFinite(delayMs) || delayMs < 0) {
    throw new RangeError("Invalid resize options");
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let previous = NaN;
  let last = NaN;
  let changedAt = 0;
  let lastWasSettling = false;
  function report(settling: boolean) {
    timer = undefined;
    const height = measure();
    if (!Number.isFinite(height) || height < 0 || Math.abs(height - last) <= epsilon) return;
    const now = Date.now();
    if (!settling && now - changedAt < 250 + delayMs && Math.abs(height - previous) <= epsilon) {
      if (!lastWasSettling) timer = setTimeout(() => report(true), 250);
      return;
    }
    previous = last;
    last = height;
    lastWasSettling = settling;
    changedAt = now;
    notify(height);
  }
  function schedule() {
    if (stopped || timer !== undefined) return;
    timer = setTimeout(() => report(false), delayMs);
  }
  const unsubscribe = subscribe(schedule);
  schedule();
  return () => {
    stopped = true;
    clearTimeout(timer);
    unsubscribe();
  };
}
