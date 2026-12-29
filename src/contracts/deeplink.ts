import { isLoopbackHost } from "./loopback.js";

export interface DeepLinkState {
  view: string;
  target?: string;
  params?: Record<string, string | number | boolean>;
}

export class DeepLinkError extends Error {
  constructor() {
    super("Invalid deep-link state or URL");
    this.name = "DeepLinkError";
  }
}

const limit = 2048;
const sensitive = /token|secret|passw(?:or)?d|auth|cookie|api[-_]?key|credential|private|bearer|session/i;
const reserved = /^(?:__proto__|constructor|prototype)$/i;
const hostPath = /\/(?:users|home|var|etc|tmp|root|opt|private|volumes|mnt|usr|library|srv)(?:\/|$)|[a-z]:[\\/](?!\/)|\\\\|file:\/\//i;
const absolutePath = /(?:^|[^\p{L}\p{N}._~%/-])\/(?!\/)|^\/\//u;
const credential = /[a-z][a-z\d+.-]*:\/\/[^\s/?#]*@|bearer\s+\S/i;

function safeText(value: unknown): value is string {
  return typeof value === "string" && value.length <= limit &&
    !hostPath.test(value) && !credential.test(value) && !/eyJ[\w-]+|[\u0000-\u001f\u007f]/.test(value);
}

// Loopback routes start with a slash. State carries identifiers, so an
// absolute path there is unsafe regardless of the host's directory layout.
function safeString(value: unknown): value is string {
  return safeText(value) && !absolutePath.test(value);
}

// Snapshot only plain data so getters and toJSON cannot change a validated link.
function fields(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object") throw new DeepLinkError();
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) throw new DeepLinkError();
  const result: Record<string, unknown> = Object.create(null);
  for (const key of Reflect.ownKeys(value)) {
    const field = Object.getOwnPropertyDescriptor(value, key);
    if (!safeString(key) || sensitive.test(key) || reserved.test(key) || !field?.enumerable || !("value" in field)) {
      throw new DeepLinkError();
    }
    result[key] = field.value;
  }
  return result;
}

function validate(input: unknown): DeepLinkState {
  const state = fields(input);
  if (Object.keys(state).some(key => !["view", "target", "params"].includes(key)) ||
      !safeString(state.view) || !state.view.trim()) throw new DeepLinkError();
  const result: DeepLinkState = { view: state.view };
  if ("target" in state) {
    if (!safeString(state.target)) throw new DeepLinkError();
    result.target = state.target;
  }
  if ("params" in state) {
    result.params = {};
    for (const [key, value] of Object.entries(fields(state.params))) {
      if (!safeString(value) && typeof value !== "boolean" &&
          !(typeof value === "number" && Number.isFinite(value))) throw new DeepLinkError();
      result.params[key] = value;
    }
  }
  return result;
}

function checkSize(token: string) {
  if (typeof token !== "string" || token.length > limit || new TextEncoder().encode(token).length > limit) {
    throw new DeepLinkError();
  }
}

/** Use public view identifiers only. Anyone with the link can read and change the state. */
export function encodeDeepLinkState(state: DeepLinkState): string {
  const token = JSON.stringify(validate(state));
  checkSize(token);
  return token;
}

export function decodeDeepLinkState(token: string): DeepLinkState {
  checkSize(token);
  let parsed: unknown;
  try { parsed = JSON.parse(token); } catch { throw new DeepLinkError(); }
  const state = validate(parsed);
  // Only accept the encoder's compact representation. Duplicate keys can hide unsafe values.
  if (JSON.stringify(parsed) !== token) throw new DeepLinkError();
  return state;
}

function loopbackBase(base: string): string {
  const match = typeof base === "string" && /^https?:\/\/([^/?#]+)(\/[^?#]*)?$/i.exec(base);
  if (!match || !isLoopbackHost(match[1]!) || /[\s\\]/.test(base)) throw new DeepLinkError();
  try {
    const url = new URL(base);
    if (!safeText(decodeURIComponent(match[2] ?? "")) ||
        !safeText(decodeURIComponent(url.pathname))) throw new DeepLinkError();
    return url.href;
  } catch {
    throw new DeepLinkError();
  }
}

/** Supply a clean loopback URL. Fragments keep view state out of HTTP request logs. */
export function buildDeepLinkUrl(base: string, state: DeepLinkState, placement: "hash" | "query" = "hash"): string {
  if (placement !== "hash" && placement !== "query") throw new DeepLinkError();
  const token = encodeURIComponent(encodeDeepLinkState(state));
  return loopbackBase(base) + (placement === "hash" ? "#" : "?") + "state=" + token;
}

export function parseDeepLinkUrl(url: string): DeepLinkState {
  const match = typeof url === "string" && /^([^?#]+)[?#]state=([\w.!~*'()+%-]+)$/.exec(url);
  if (!match || match[2]!.length > 3 * limit) throw new DeepLinkError();
  loopbackBase(match[1]!);
  let token: string;
  try { token = decodeURIComponent(match[2]!.replaceAll("+", " ")); } catch { throw new DeepLinkError(); }
  return decodeDeepLinkState(token);
}
