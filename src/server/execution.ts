import { STATELESS_VERSION } from "../contracts/index.js";
import { canonicalizeJson, equalStrings } from "./approval.js";
import { checkConfirmation, validateConfirmation, type Confirmation, type ConfirmationOptions } from "./confirmation.js";
import type { ProtocolContext } from "./protocol.js";

export class IdempotencyConflictError extends Error {
  readonly status = 409;

  constructor() {
    super("Idempotency key already used with a different digest or input");
  }
}

export interface ActionIdentity {
  readonly idempotencyKey: string;
  readonly approvalDigest: string;
  readonly canonicalInput: string;
}

export type ExecutionResult<T> =
  | Extract<Confirmation, { allowed: false }>
  | { status: "confirmed"; allowed: true; result: T; replayed: boolean };

export type ExecutionPhase = "request" | "answer" | "prompt" | "mutation";

export interface IdempotencyStore {
  /** Reject conflicting identities. Always check each explicit answer independently.
   * Other calls may join a mutation or replay a success. Coalesce legacy prompts
   * separately. Retain successes through outstanding confirmations for that key. */
  run<T>(
    identity: ActionIdentity,
    attempt: () => Promise<ExecutionResult<T>>,
    phase: ExecutionPhase,
  ): Promise<ExecutionResult<T>>;
}

interface Entry {
  identity: ActionIdentity;
  outcome: Promise<ExecutionResult<unknown>>;
}

/** Process-local. Bound each kind of pending work separately from completed entries.
 * Treat cached handler values as immutable. */
export function createMemoryIdempotencyStore({ maxEntries = 1024, ttlMs = 3_600_000 } = {}): IdempotencyStore {
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) throw new RangeError("Invalid maxEntries");
  if (!Number.isSafeInteger(ttlMs) || ttlMs < 1) throw new RangeError("Invalid ttlMs");
  const prompts = new Map<string, Entry>();
  const mutations = new Map<string, Entry>();
  const answers = new Map<string, number>();
  const completed = new Map<string, Entry & { expiresAt: number }>();
  // An outstanding prompt or asynchronous verifier can outlive TTL or cache eviction.
  const retained = new Map<string, Entry>();

  async function replay<T>(entry: Entry): Promise<ExecutionResult<T>> {
    const outcome = await entry.outcome as ExecutionResult<T>;
    return outcome.allowed ? { ...outcome, replayed: true } : outcome;
  }

  return {
    async run<T>(identity: ActionIdentity, attempt: () => Promise<ExecutionResult<T>>, phase: ExecutionPhase) {
      const { idempotencyKey: key, approvalDigest, canonicalInput } = identity;
      const cached = completed.get(key);
      if (cached && cached.expiresAt <= Date.now()) completed.delete(key);
      const success = retained.get(key) ?? completed.get(key);
      const existing = success ?? mutations.get(key);
      const reserved = existing ?? prompts.get(key);
      if (reserved && (!equalStrings(reserved.identity.approvalDigest, approvalDigest) ||
          reserved.identity.canonicalInput !== canonicalInput)) throw new IdempotencyConflictError();

      if (phase === "answer") {
        const count = answers.get(key) ?? 0;
        if (!count && answers.size >= maxEntries) throw new RangeError("All verification slots are in flight");
        answers.set(key, count + 1);
        if (success) retained.set(key, success);
        try {
          return await attempt();
        } finally {
          const remaining = answers.get(key)! - 1;
          if (remaining) answers.set(key, remaining);
          else answers.delete(key);
          if (!remaining && !prompts.has(key)) retained.delete(key);
        }
      }

      if (existing) return replay<T>(existing);
      if (phase === "request") return attempt();
      const pending = phase === "prompt" ? prompts : mutations;
      const joined = pending.get(key);
      if (joined) return replay<T>(joined);
      if (pending.size >= maxEntries) throw new RangeError("All idempotency slots are in flight");

      // Defer user code until the reservation is visible even to synchronous re-entry.
      const outcome = Promise.resolve().then(attempt);
      const entry = { identity, outcome };
      pending.set(key, entry);
      try {
        const result = await outcome;
        if (phase === "mutation" && result.allowed) {
          if (prompts.has(key) || answers.has(key)) retained.set(key, entry);
          if (completed.size >= maxEntries) completed.delete(completed.keys().next().value!);
          completed.set(key, { ...entry, expiresAt: Date.now() + ttlMs });
        }
        return { ...result };
      } finally {
        pending.delete(key);
        if (!answers.has(key) && !prompts.has(key)) retained.delete(key);
      }
    },
  };
}

const memoryExecutions = createMemoryIdempotencyStore();

export interface ExecutionOptions<I> extends ConfirmationOptions {
  approvalDigest: string;
  idempotencyKey: string;
  input: I;
  store?: IdempotencyStore;
}

/** Authorize each request and scope keys to the caller and operation before lookup.
 * The handler receives a JSON snapshot. Apply its digest precondition atomically with the mutation. */
export async function executeConfirmedAction<I, T>(
  context: ProtocolContext,
  options: ExecutionOptions<I>,
  handler: (input: I) => T | Promise<T>,
): Promise<ExecutionResult<T>> {
  validateConfirmation(options);
  const { idempotencyKey, approvalDigest, store = memoryExecutions } = options;
  if (typeof idempotencyKey !== "string" || !idempotencyKey.trim() ||
      typeof approvalDigest !== "string" || !approvalDigest.trim()) throw new TypeError("Expected a key and digest");
  const canonicalInput = canonicalizeJson(options.input);
  const snapshot = { ...options, approvalDigest, idempotencyKey, input: JSON.parse(canonicalInput) as I };
  const identity = { idempotencyKey, approvalDigest, canonicalInput };
  const execute = async (deadline = snapshot.expiresAt): Promise<ExecutionResult<T>> => {
    if (deadline !== undefined && deadline <= Date.now()) return { status: "denied", allowed: false };
    return { status: "confirmed", allowed: true, result: await handler(snapshot.input), replayed: false };
  };

  const phase = context.protocolVersion !== STATELESS_VERSION ? "prompt"
    : "requestState" in context || "inputResponses" in context ? "answer" : "request";
  return store.run<T>(identity, async () => {
    const approval = await checkConfirmation(context, snapshot, canonicalInput);
    if (!approval.allowed) return approval;
    return store.run(identity, () => execute(approval.expiresAt), "mutation");
  }, phase);
}
