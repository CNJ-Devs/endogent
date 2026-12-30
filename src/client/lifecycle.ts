import type { Metadata } from "../contracts/index.js";

/** Pass the root style and hostContext.theme so light-dark() values follow the host. */
export function applyHostCssVariables(
  styleTarget: { setProperty(name: string, value: string): void },
  variables: Metadata,
  theme?: unknown,
): void {
  if (theme === "light" || theme === "dark") styleTarget.setProperty("color-scheme", theme);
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

export type ViewSize = { width?: number; height?: number };

export function normalizeSize(size: number | ViewSize): ViewSize | undefined {
  const { width, height } = typeof size === "number" ? { height: size } : size ?? {};
  if (width === undefined && height === undefined) return;
  if (width !== undefined && (!Number.isFinite(width) || width < 0)) return;
  if (height !== undefined && (!Number.isFinite(height) || height < 0)) return;
  return { ...(width !== undefined && { width }), ...(height !== undefined && { height }) };
}

/** Coalesce bursts and allow one settling measurement for rapid A-B-A layout feedback. */
export function observeAutoResize(
  measure: () => number,
  notify: (height: number) => void,
  options: AutoResizeOptions,
): () => void;
export function observeAutoResize(
  measure: () => ViewSize,
  notify: (size: ViewSize) => void,
  options: AutoResizeOptions,
): () => void;
export function observeAutoResize<T extends number | ViewSize>(
  measure: () => T,
  notify: (value: T) => void,
  { subscribe, epsilon = 1, delayMs = 16 }: AutoResizeOptions,
) {
  if (!Number.isFinite(epsilon) || epsilon < 0 || !Number.isFinite(delayMs) || delayMs < 0) {
    throw new RangeError("Invalid resize options");
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let previous: ViewSize | undefined;
  let last: ViewSize | undefined;
  let changedAt = 0;
  let lastWasSettling = false;
  function near(a: number | undefined, b: number | undefined) {
    return a === b || (a !== undefined && b !== undefined && Math.abs(a - b) <= epsilon);
  }
  function matches(size: ViewSize, other: ViewSize | undefined) {
    return other && near(size.width, other.width) && near(size.height, other.height);
  }
  function report(settling: boolean) {
    timer = undefined;
    const value = measure();
    const size = normalizeSize(value);
    if (!size || matches(size, last)) return;
    const now = Date.now();
    if (!settling && now - changedAt < 250 + delayMs && matches(size, previous)) {
      if (!lastWasSettling) timer = setTimeout(() => report(true), 250);
      return;
    }
    previous = last;
    last = size;
    lastWasSettling = settling;
    changedAt = now;
    notify(value);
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
