import { afterEach, describe, expect, it, vi } from "vitest";
import { CLIENT_CAPABILITIES, type ClientCapabilities } from "../src/contracts/index.js";
import {
  confirmAction, ConfirmationUnavailableError, createProtocolResolver,
  canonicalizeJson, createMemoryApprovalStore, createMemoryIdempotencyStore,
  defineAppOnlyToolMeta, executeConfirmedAction, IdempotencyConflictError, type ConfirmationOptions,
} from "../src/server/index.js";
import { mcpFixtures as fixture } from "../src/testing/index.js";

const options = {
  mode: "fail-closed",
  message: "Apply the change?",
  state: {
    issue: () => "example-round",
    verify: async (value: string) => value === "example-round",
  },
} satisfies ConfirmationOptions;

const resolve = createProtocolResolver();
resolve(fixture.initialize);
const legacy = resolve({ method: "tools/call" });
const modern = resolve(fixture.call);
const retry = resolve(fixture.retry);

describe("consent", () => {
  it("requires a mode both in TypeScript and at runtime", async () => {
    await expect(confirmAction(legacy, { ...options, mode: "implicit" } as unknown as ConfirmationOptions)).rejects.toThrow(/mode/);
    await expect(confirmAction(legacy, { ...options, message: " " })).rejects.toThrow(/message/);
  });

  it.each([{}, { elicitation: { url: {} } }, { elicitation: { form: null } }, { elicitation: { form: [] } }])(
    "fails closed on unavailable or URL-only form support %j in both generations", async raw => {
      const elicit = vi.fn();
      const capabilities = raw as ClientCapabilities;
      for (const context of [legacy, modern, retry]) {
        await expect(confirmAction({ ...context, capabilities }, { ...options, elicit }))
          .rejects.toThrow(ConfirmationUnavailableError);
        expect(await confirmAction({ ...context, capabilities }, { ...options, elicit, mode: "best-effort" }))
          .toEqual({ allowed: false, status: "unavailable" });
      }
      expect(elicit).not.toHaveBeenCalled();
    },
  );

  it("treats a missing transport or a method-not-found error as unavailable, never approval", async () => {
    await expect(confirmAction(legacy, options)).rejects.toThrow(ConfirmationUnavailableError);
    const elicit = vi.fn().mockRejectedValue(Object.assign(Error("method not found"), { code: -32601 }));
    await expect(confirmAction(legacy, { ...options, elicit })).rejects.toThrow(ConfirmationUnavailableError);
    expect(await confirmAction(legacy, { ...options, elicit, mode: "best-effort" })).toEqual({
      status: "unavailable", allowed: false,
    });
  });

  it("sends the same boolean form on the legacy channel and modern input_required round", async () => {
    const elicit = vi.fn().mockResolvedValue({ action: "accept", content: { confirm: true } });
    expect(await confirmAction(legacy, { ...options, elicit })).toEqual({ status: "confirmed", allowed: true });
    expect(elicit).toHaveBeenCalledWith(fixture.inputRequired.inputRequests.confirm);
    expect(await confirmAction(modern, { ...options, elicit })).toEqual({
      status: "input_required", allowed: false, result: fixture.inputRequired,
    });
    expect(elicit).toHaveBeenCalledTimes(1);
    expect(await confirmAction(retry, options)).toEqual({ status: "confirmed", allowed: true });
  });

  it.each([
    { action: "decline", content: { confirm: true } }, { action: "cancel" },
    { action: "accept" }, { action: "accept", content: { confirm: "yes" } },
    { action: "accept", content: { confirm: false } }, null,
  ])("denies negative or invalid input %j in both modes and generations", async response => {
    for (const mode of ["fail-closed", "best-effort"] as const) {
      const denied = { status: "denied", allowed: false };
      expect(await confirmAction(legacy, { ...options, mode, elicit: async () => response })).toEqual(denied);
      expect(await confirmAction({ ...retry, inputResponses: { confirm: response } }, { ...options, mode })).toEqual(denied);
    }
  });

  it("never treats unverified or partial retries as an affirmative answer", async () => {
    for (const change of [
      { requestState: "other" }, { requestState: undefined }, { requestState: [] },
      { inputResponses: null }, { inputResponses: {} }, { inputResponses: undefined },
    ]) {
      expect(await confirmAction({ ...retry, ...change }, options)).toEqual({ status: "denied", allowed: false });
    }
    await expect(confirmAction(retry, { mode: options.mode, message: options.message }))
      .rejects.toThrow(ConfirmationUnavailableError);
    await expect(confirmAction(retry, { ...options, state: { ...options.state, verify: () => { throw Error("invalid"); } } }))
      .rejects.toThrow("invalid");
    await expect(confirmAction(modern, { ...options, state: { ...options.state, issue: () => "" } }))
      .rejects.toThrow(/state/);
  });

  it("requires current form capabilities even when a previous call supported them", async () => {
    const context = resolve({ method: fixture.retry.method, params: { ...fixture.retry.params, _meta: {
      ...fixture.retry.params._meta, [CLIENT_CAPABILITIES]: {},
    } } });
    await expect(confirmAction(context, options)).rejects.toThrow(ConfirmationUnavailableError);
    await expect(confirmAction({ ...modern, method: "tools/list" }, options)).rejects.toThrow(ConfirmationUnavailableError);
  });

  it("only supplies the SEP-1865 visibility hint", () => {
    expect(defineAppOnlyToolMeta()).toEqual({ ui: { visibility: ["app"] } });
  });
});

describe("canonical JSON", () => {
  it("sorts recursively by code unit, preserves array order and permits shared data", () => {
    const item = { b: null, a: [true, '"', 2.5] };
    expect(canonicalizeJson({ 2: item, 10: item })).toBe('{"10":{"a":[true,"\\\"",2.5],"b":null},"2":{"a":[true,"\\\"",2.5],"b":null}}');
    expect(canonicalizeJson(JSON.parse('{"x":1,"__proto__":0}'))).toBe('{"__proto__":0,"x":1}');
    expect(canonicalizeJson(Object.create(null))).toBe("{}");
    expect(canonicalizeJson([1, 2])).not.toBe(canonicalizeJson([2, 1]));
  });

  it("rejects cycles and data that JSON would coerce, execute or silently discard", () => {
    const cycle: unknown[] = [];
    cycle.push({ cycle });
    const getter = vi.fn();
    for (const input of [
      undefined, [undefined], { bad: undefined }, () => 1, { toJSON: () => 1 }, Symbol(), 1n, NaN, Infinity,
      cycle, new Date(), new Array(1), Object.assign([], { key: true }), { [Symbol()]: 2 },
      Object.defineProperty({}, "x", { get: getter, enumerable: true }),
    ]) expect(() => canonicalizeJson(input)).toThrow(TypeError);
    expect(getter).not.toHaveBeenCalled();
  });
});

const yes = { action: "accept", content: { confirm: true } };
const denied = { status: "denied", allowed: false };
const action = () => ({
  ...options, approvalDigest: "snapshot", idempotencyKey: "caller:operation:1",
  input: { n: 1, tags: ["a", "b"] }, elicit: vi.fn().mockResolvedValue(yes),
  store: createMemoryIdempotencyStore(), approvalStore: createMemoryApprovalStore(),
});

async function roundTwo(settings: ConfirmationOptions) {
  const first = await confirmAction(modern, settings);
  if (first.status !== "input_required") throw new Error("Expected a confirmation request");
  return { ...retry, requestState: first.result.requestState };
}

afterEach(() => vi.useRealTimers());

describe("snapshot binding", () => {
  it("keeps state opaque, checks the application verifier, and binds the digest alone by default", async () => {
    const settings = { ...options, approvalDigest: "D" };
    const second = await roundTwo(settings);
    expect(second.requestState).not.toBe(options.state.issue());
    expect(await confirmAction(second, { ...settings, approvalDigest: "D\0" })).toEqual(denied);
    expect(await confirmAction(second, options)).toEqual(denied);
    expect(await confirmAction(retry, settings)).toEqual(denied);
    const verify = vi.fn().mockResolvedValue(false);
    expect(await confirmAction(second, { ...settings, state: { ...options.state, verify } })).toEqual(denied);
    expect(verify).toHaveBeenCalledWith(options.state.issue());
    expect(await confirmAction(second, settings)).toEqual({ status: "confirmed", allowed: true });
  });

  it("denies changed, missing, unknown, evicted and non-affirmative approvals before mutation", async () => {
    const settings = { ...action(), approvalStore: createMemoryApprovalStore({ maxEntries: 1 }) };
    const handler = vi.fn();
    const first = await executeConfirmedAction(modern, settings, handler);
    if (first.status !== "input_required") throw new Error("Expected a confirmation request");
    const second = { ...retry, requestState: first.result.requestState };
    for (const changed of [
      { approvalDigest: "other" }, { idempotencyKey: "other" },
      { input: { n: 1, tags: ["b", "a"] } }, { approvalStore: createMemoryApprovalStore() },
    ]) expect(await executeConfirmedAction(second, { ...settings, ...changed }, handler)).toEqual(denied);
    for (const change of [
      { requestState: globalThis.crypto.randomUUID() }, { requestState: "" }, { inputResponses: {} },
      { inputResponses: { confirm: { action: "decline" } } },
    ]) expect(await executeConfirmedAction({ ...second, ...change }, settings, handler)).toEqual(denied);
    await roundTwo(settings);
    expect(await executeConfirmedAction(second, settings, handler)).toEqual(denied);
    expect(handler).not.toHaveBeenCalled();
    expect(settings.elicit).not.toHaveBeenCalled();
  });

  it("cannot extend a deadline and checks expiry again after asynchronous verification", async () => {
    vi.useFakeTimers().setSystemTime(100);
    const settings = { ...action(), expiresAt: 110 };
    const handler = vi.fn();
    const second = await roundTwo(settings);
    const state = { ...options.state, verify: async () => {
      vi.setSystemTime(110);
      return true;
    } };
    expect(await executeConfirmedAction(second, { ...settings, state, expiresAt: 500 }, handler)).toEqual(denied);
    expect(await executeConfirmedAction(second, { ...settings, expiresAt: 500 }, handler)).toEqual(denied);
    expect(await executeConfirmedAction(legacy, settings, handler)).toEqual(denied);
    expect(settings.elicit).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
  });
});

describe("idempotent execution", () => {
  it("executes an approved MRTR retry once and replays reordered input without issuing another prompt", async () => {
    const settings = action();
    const handler = vi.fn().mockResolvedValue({ saved: 1 });
    const first = await executeConfirmedAction(modern, settings, handler);
    if (first.status !== "input_required") throw new Error("Expected a confirmation request");
    const second = { ...retry, requestState: first.result.requestState };
    const reordered = { ...settings, input: { tags: ["a", "b"], n: 1 } };
    const result = { status: "confirmed", allowed: true, result: { saved: 1 }, replayed: false };
    const replay = { ...result, replayed: true };
    expect(await Promise.all([
      executeConfirmedAction(second, reordered, handler), executeConfirmedAction(second, settings, handler),
    ])).toEqual([result, replay]);
    expect(await executeConfirmedAction(second, settings, handler)).toEqual(replay);
    expect(await executeConfirmedAction(modern, settings, handler)).toEqual(replay);
    expect(await executeConfirmedAction(retry, settings, handler)).toEqual(denied);
    expect(handler).toHaveBeenCalledExactlyOnceWith(settings.input);
    expect(settings.elicit).not.toHaveBeenCalled();
  });

  it("does not let an initial prompt or unknown token suppress a concurrent valid answer", async () => {
    for (const competing of [modern, retry]) {
      const settings = action();
      const second = await roundTwo(settings);
      const handler = vi.fn(() => 1);
      const [other, approved] = await Promise.all([
        executeConfirmedAction(competing, settings, handler), executeConfirmedAction(second, settings, handler),
      ]);
      expect(other.status).toBe(competing === modern ? "input_required" : "denied");
      expect(approved).toMatchObject({ result: 1, replayed: false });
      expect(handler).toHaveBeenCalledOnce();
      await expect(executeConfirmedAction(second, { ...settings, approvalDigest: "changed" }, handler))
        .rejects.toBeInstanceOf(IdempotencyConflictError);
    }
  });

  it.each(["cancel", "accept"])("keeps a pending legacy %s separate from a verified MRTR mutation", async answer => {
    const settings = action();
    const second = await roundTwo(settings);
    let respond!: (answer: unknown) => void;
    settings.elicit.mockImplementation(() => new Promise(resolve => { respond = resolve; }));
    const handler = vi.fn(() => "saved");
    const prompt = executeConfirmedAction(legacy, settings, handler);
    await Promise.resolve();
    expect(settings.elicit).toHaveBeenCalledOnce();
    const approved = await executeConfirmedAction(second, settings, handler);
    expect(approved).toMatchObject({ result: "saved", replayed: false });
    respond(answer === "accept" ? yes : { action: "cancel" });
    expect(await prompt).toMatchObject(answer === "accept" ? { result: "saved", replayed: true } : denied);
    expect(handler).toHaveBeenCalledOnce();
  });

  it("retains a success through eviction while an earlier legacy prompt is outstanding", async () => {
    const settings = { ...action(), store: createMemoryIdempotencyStore({ maxEntries: 1 }) };
    const other = { ...settings, idempotencyKey: "other" };
    const second = await roundTwo(settings);
    let accept!: () => void;
    settings.elicit.mockImplementation(() => new Promise(resolve => { accept = () => resolve(yes); }));
    const handler = vi.fn(() => "saved");
    const prompt = executeConfirmedAction(legacy, settings, handler);
    await executeConfirmedAction(second, settings, handler);
    await executeConfirmedAction(await roundTwo(other), other, handler);
    accept();
    expect(await prompt).toMatchObject({ replayed: true, result: "saved" });
    expect(handler).toHaveBeenCalledTimes(2);
  });

  it("retains a success while another answer is still being verified", async () => {
    vi.useFakeTimers().setSystemTime(100);
    const settings = { ...action(), store: createMemoryIdempotencyStore({ ttlMs: 1 }) };
    const second = await roundTwo(settings);
    const handler = vi.fn(() => "saved");
    let finish!: () => void;
    const verify = () => new Promise<boolean>(resolve => { finish = () => resolve(true); });
    const delayed = executeConfirmedAction(second, { ...settings, state: { ...options.state, verify } }, handler);
    await executeConfirmedAction(second, settings, handler);
    vi.setSystemTime(102);
    finish();
    expect(await delayed).toMatchObject({ replayed: true, result: "saved" });
    expect(handler).toHaveBeenCalledOnce();
  });

  it("checks each concurrent answer before waiting for a mutation that outlives approval", async () => {
    vi.useFakeTimers().setSystemTime(100);
    const settings = { ...action(), expiresAt: 110 };
    const second = await roundTwo(settings);
    const handler = vi.fn(async () => {
      vi.setSystemTime(110);
      return "done";
    });
    const results = await Promise.all([1, 2].map(() => executeConfirmedAction(second, settings, handler)));
    expect(results).toMatchObject([{ result: "done", replayed: false }, { result: "done", replayed: true }]);
    expect(handler).toHaveBeenCalledOnce();
    expect(await executeConfirmedAction(second, settings, handler)).toEqual(denied);
  });

  it("honors the issued deadline if a store delays the reservation", async () => {
    vi.useFakeTimers().setSystemTime(100);
    const settings = action();
    const second = await roundTwo({ ...settings, expiresAt: 110 });
    const handler = vi.fn();
    const store: typeof settings.store = {
      async run(identity, attempt, phase) {
        if (phase === "mutation") vi.setSystemTime(110);
        return settings.store.run(identity, attempt, phase);
      },
    };
    expect(await executeConfirmedAction(second, { ...settings, store }, handler)).toEqual(denied);
    expect(handler).not.toHaveBeenCalled();
  });

  it("coalesces legacy prompts and snapshots mutable inputs before awaiting consent", async () => {
    const settings = action();
    const handler = vi.fn((input: typeof settings.input) => input.n);
    const one = executeConfirmedAction(legacy, settings, handler);
    const two = executeConfirmedAction(legacy, settings, handler);
    settings.input.n = 2;
    expect(await one).toMatchObject({ result: 1, replayed: false });
    expect(await two).toMatchObject({ result: 1, replayed: true });
    expect(settings.elicit).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenCalledExactlyOnceWith({ n: 1, tags: ["a", "b"] });
  });

  it("conflicts on either component during and after execution without prompting or mutating again", async () => {
    const settings = action();
    let finish!: () => void;
    const handler = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
    const first = executeConfirmedAction(legacy, settings, handler);
    await vi.waitFor(() => expect(handler).toHaveBeenCalledOnce());
    const conflict = async () => {
      for (const changed of [{ approvalDigest: "new" }, { input: { ...settings.input, n: 2 } }]) {
        const attempt = executeConfirmedAction(legacy, { ...settings, ...changed }, handler);
        await expect(attempt).rejects.toBeInstanceOf(IdempotencyConflictError);
        await expect(attempt).rejects.toMatchObject({ status: 409 });
      }
    };
    await conflict();
    finish();
    await first;
    await conflict();
    expect(handler).toHaveBeenCalledOnce();
    expect(settings.elicit).toHaveBeenCalledOnce();
  });

  it("releases reservations after denial, unavailable confirmation and synchronous or async failure", async () => {
    const settings = action();
    const error = new Error("write failed");
    const handler = vi.fn().mockImplementationOnce(() => { throw error; }).mockRejectedValueOnce(error).mockResolvedValue(0);
    settings.elicit.mockResolvedValueOnce({ action: "cancel" }).mockRejectedValueOnce(error);
    expect(await executeConfirmedAction(legacy, settings, handler)).toEqual(denied);
    await expect(executeConfirmedAction(legacy, settings, handler)).rejects.toThrow(ConfirmationUnavailableError);
    expect(handler).not.toHaveBeenCalled();
    for (let i = 0; i < 2; i++) {
      const attempts = await Promise.allSettled([1, 2].map(() => executeConfirmedAction(legacy, settings, handler)));
      expect(attempts).toEqual(Array(2).fill({ status: "rejected", reason: error }));
    }
    expect(await executeConfirmedAction(legacy, settings, handler)).toMatchObject({ result: 0, replayed: false });
    expect(await executeConfirmedAction(legacy, settings, handler)).toMatchObject({ result: 0, replayed: true });
    expect(handler).toHaveBeenCalledTimes(3);
  });

  it("keeps the completed outcome when another prompt goes unanswered at capacity", async () => {
    const settings = { ...action(), store: createMemoryIdempotencyStore({ maxEntries: 1 }) };
    const handler = vi.fn(() => "saved");
    await executeConfirmedAction(legacy, settings, handler);
    expect(await executeConfirmedAction(modern, { ...settings, idempotencyKey: "other" }, handler))
      .toMatchObject({ status: "input_required" });
    expect(await executeConfirmedAction(legacy, settings, handler)).toMatchObject({ result: "saved", replayed: true });
    expect(handler).toHaveBeenCalledOnce();
  });

  it("never evicts in-flight work and starts the TTL at completion", async () => {
    vi.useFakeTimers().setSystemTime(100);
    const settings = { ...action(), store: createMemoryIdempotencyStore({ maxEntries: 1, ttlMs: 10 }) };
    const other = { ...settings, idempotencyKey: "other" };
    const handler = vi.fn(() => 42);
    const first = executeConfirmedAction(legacy, settings, handler);
    vi.setSystemTime(200);
    const joined = executeConfirmedAction(legacy, settings, handler);
    await expect(executeConfirmedAction(legacy, other, handler)).rejects.toThrow(RangeError);
    expect(await first).toMatchObject({ replayed: false });
    expect(await joined).toMatchObject({ replayed: true });
    vi.setSystemTime(209);
    expect(await executeConfirmedAction(legacy, settings, handler)).toMatchObject({ replayed: true });
    vi.setSystemTime(210);
    expect(await executeConfirmedAction(legacy, settings, handler)).toMatchObject({ replayed: false });
    expect(await executeConfirmedAction(legacy, other, handler)).toMatchObject({ replayed: false });
    expect(await executeConfirmedAction(legacy, settings, handler)).toMatchObject({ replayed: false });
    expect(handler).toHaveBeenCalledTimes(4);
  });

  it("rejects invalid store bounds, missing identity and non-JSON input before prompting", async () => {
    for (const value of [0, -1, Infinity, NaN, 1.5]) {
      expect(() => createMemoryIdempotencyStore({ maxEntries: value })).toThrow(RangeError);
      expect(() => createMemoryIdempotencyStore({ ttlMs: value })).toThrow(RangeError);
      expect(() => createMemoryApprovalStore({ maxEntries: value })).toThrow(RangeError);
    }
    const settings = action();
    const handler = vi.fn();
    for (const change of [{ idempotencyKey: " " }, { approvalDigest: "" }, { input: undefined }]) {
      await expect(executeConfirmedAction(legacy, { ...settings, ...change }, handler)).rejects.toThrow(TypeError);
    }
    expect(settings.elicit).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
  });
});
