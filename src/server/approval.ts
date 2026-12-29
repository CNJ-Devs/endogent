import { isRecord } from "./protocol.js";

/** Serialize plain JSON data without dropping properties or invoking getters or toJSON. */
export function canonicalizeJson(value: unknown): string {
  const ancestors = new Set<object>();
  function encode(item: unknown): string {
    if (item === null || typeof item === "boolean" || typeof item === "string" ||
        (typeof item === "number" && Number.isFinite(item))) return JSON.stringify(item);
    if (!Array.isArray(item) && !isRecord(item)) throw new TypeError("Expected a JSON value");
    if (ancestors.has(item)) throw new TypeError("Cyclic JSON input");
    ancestors.add(item);

    const keys = Object.keys(item);
    const array = Array.isArray(item);
    if (Reflect.ownKeys(item).length !== keys.length + Number(array) ||
        (array && keys.length !== item.length)) throw new TypeError("Expected plain JSON data");
    if (!array) keys.sort();
    const entries = keys.map((key, index) => {
      const property = Object.getOwnPropertyDescriptor(item, key);
      if (!property?.enumerable || !Object.hasOwn(property, "value") || (array && key !== String(index))) {
        throw new TypeError("Expected plain JSON data");
      }
      const encoded = encode(property.value);
      return array ? encoded : JSON.stringify(key) + ":" + encoded;
    });
    ancestors.delete(item);
    return array ? `[${entries.join(",")}]` : `{${entries.join(",")}}`;
  }
  return encode(value);
}

// Scan every code unit without branching on the first difference.
export function equalStrings(a: string, b: string): boolean {
  let difference = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    difference |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return difference === 0;
}

export interface ApprovalBinding {
  readonly state: string;
  readonly approvalDigest: string;
  readonly idempotencyKey?: string;
  readonly canonicalInput?: string;
  /** Absolute Unix time in milliseconds. */
  readonly expiresAt: number;
}

export interface ApprovalStore {
  /** Return a fresh opaque handle. Keep the application's original state server-side. */
  issue(binding: ApprovalBinding): string | Promise<string>;
  get(token: string): ApprovalBinding | undefined | Promise<ApprovalBinding | undefined>;
}

export function createMemoryApprovalStore({ maxEntries = 1024 } = {}): ApprovalStore {
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) throw new RangeError("Invalid maxEntries");
  const approvals = new Map<string, ApprovalBinding>();
  return {
    issue(binding) {
      const token = globalThis.crypto.randomUUID();
      if (approvals.size >= maxEntries) approvals.delete(approvals.keys().next().value!);
      approvals.set(token, binding);
      return token;
    },
    get(token) {
      if (token.length !== 36) return;
      let match;
      const now = Date.now();
      for (const [issued, binding] of approvals) {
        if (binding.expiresAt <= now) approvals.delete(issued);
        else if (equalStrings(issued, token)) match = binding;
      }
      return match;
    },
  };
}
