import { describe, expect, it, vi } from "vitest";
import { CLIENT_CAPABILITIES, type ClientCapabilities } from "../src/contracts/index.js";
import {
  confirmAction, ConfirmationUnavailableError, createProtocolResolver,
  defineAppOnlyToolMeta, type ConfirmationOptions,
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
