import { describe, expect, it } from "vitest";
import {
  APP_EXTENSION, APP_MIME_TYPE, CLIENT_CAPABILITIES, CLIENT_INFO, LEGACY_VERSION,
  PROTOCOL_VERSION, SERVER_INFO, STATELESS_VERSION, TASKS_EXTENSION,
} from "../src/contracts/index.js";
import {
  createProtocolResolver, handshakeResult, resolveRoute, supportsApps,
  UnsupportedProtocolVersionError, type HostSignals, type Route,
} from "../src/server/index.js";
import { hostFixtures, mcpFixtures as fixture } from "../src/testing/index.js";

const call = { method: "tools/call" };

describe("dual-era negotiation", () => {
  it("handles discovery before a legacy handshake, as in a dual-era client probe", () => {
    const resolve = createProtocolResolver();
    const discover = resolve(fixture.discover);
    expect(discover.clientInfo).toBeUndefined();
    expect(discover.capabilities.extensions).toEqual({ [TASKS_EXTENSION]: {} });
    expect(handshakeResult(discover, {
      serverInfo: fixture.discoverResult._meta[SERVER_INFO],
      capabilities: fixture.discoverResult.capabilities,
    })).toEqual(fixture.discoverResult);
    expect(() => resolve(call)).toThrow(/initialize/);
    expect(handshakeResult(resolve(fixture.initialize), fixture.initializeResult)).toEqual(fixture.initializeResult);
    expect(resolve(call).protocolVersion).toBe(LEGACY_VERSION);
    expect(() => handshakeResult(resolve(call), fixture.initializeResult)).toThrow();
  });

  it("accepts direct modern RPCs and replaces every capability and identity on each request", () => {
    const resolve = createProtocolResolver();
    const first = resolve(fixture.call);
    expect(first.protocolVersion).toBe(STATELESS_VERSION);
    expect(first.clientInfo?.name).toBe("example-client");
    expect(supportsApps(first.capabilities)).toBe(true);
    const second = resolve({ ...call, params: { _meta: {
      [PROTOCOL_VERSION]: STATELESS_VERSION, [CLIENT_CAPABILITIES]: {},
    } } });
    expect(second.clientInfo).toBeUndefined();
    expect(second.capabilities).toEqual({});
    expect(() => resolve(call)).toThrow();
  });

  it("isolates sessions, caller mutations and intervening stateless requests", () => {
    const resolve = createProtocolResolver();
    const init = structuredClone(fixture.initialize);
    const result = resolve(init);
    delete init.params.capabilities.elicitation;
    delete result.capabilities.elicitation;
    expect(resolve(fixture.discover).capabilities.elicitation).toBeUndefined();
    expect(resolve({ ...call, params: { _meta: { progressToken: 0 } } }).capabilities).toEqual(fixture.initialize.params.capabilities);
    expect(() => createProtocolResolver()(call)).toThrow();
  });

  it.each([
    { _meta: { [PROTOCOL_VERSION]: STATELESS_VERSION } },
    { _meta: { [CLIENT_CAPABILITIES]: {} } },
    { _meta: { [CLIENT_INFO]: {} } },
    { _meta: { ...fixture.call.params._meta, [CLIENT_INFO]: null } },
    { _meta: { ...fixture.call.params._meta, [CLIENT_CAPABILITIES]: [] } },
    { _meta: null },
    { _meta: fixture.call.params._meta, requestState: 42 },
    { _meta: fixture.call.params._meta, inputResponses: [] },
    { _meta: fixture.call.params._meta, inputResponses: { confirm: true } },
    { requestState: "not-a-legacy-call" },
    { inputResponses: {} },
  ])("does not downgrade malformed request %j to a permissive legacy session", params => {
    const resolve = createProtocolResolver();
    resolve(fixture.initialize);
    expect(() => resolve({ ...call, params })).toThrow(TypeError);
  });

  it("rejects invalid handshakes and requires modern metadata on discovery", () => {
    const resolve = createProtocolResolver();
    expect(() => resolve({ method: "initialize", params: fixture.call.params })).toThrow();
    expect(() => resolve({ method: "initialize", params: { ...fixture.initialize.params, clientInfo: null } })).toThrow();
    expect(() => resolve(call)).toThrow();
    resolve(fixture.initialize);
    expect(() => resolve({ method: "server/discover" })).toThrow();
  });

  it("reports unsupported versions without pretending to have negotiated them", () => {
    const resolve = createProtocolResolver();
    const run = () => resolve({ ...call, params: { _meta: { [PROTOCOL_VERSION]: "unknown" } } });
    expect(run).toThrow(UnsupportedProtocolVersionError);
    expect(run).toThrow(expect.objectContaining({
      code: -32022, data: { requested: "unknown", supported: [STATELESS_VERSION, LEGACY_VERSION] },
    }));
  });
});

describe("host and entrypoint routing", () => {
  it.each([
    { extensions: { [APP_EXTENSION]: { mimeTypes: [APP_MIME_TYPE] } } },
    { experimental: { [APP_EXTENSION]: true } },
    { [APP_EXTENSION]: {} },
  ])("accepts interoperable app declarations %j", capabilities => {
    expect(supportsApps(capabilities)).toBe(true);
  });

  it.each([false, null, [], { mimeTypes: "text/html" }, { mimeTypes: [] }, { mimeTypes: ["text/html"] }])(
    "respects negative or malformed declarations %j even if a lower priority alias advertises support", value => {
      expect(supportsApps({ extensions: { [APP_EXTENSION]: value }, [APP_EXTENSION]: true })).toBe(false);
    },
  );

  const signals: HostSignals = {
    identity: hostFixtures.profiles[0]!,
    capabilities: { [APP_EXTENSION]: true },
  };
  const routes: Route[] = [
    { id: "fallback", tier: "fallback" },
    { id: "generic", tier: "capability", match: input => supportsApps(input.capabilities) ? 100 : 0 },
    { id: "dedicated", tier: "host", match: ({ identity }) =>
      identity?.host === "antigravity" && identity.version === "example" && identity.entrypoint === "aux_pane" },
  ];

  it("uses explicit > dedicated > capability > fallback, preserving the whole identity tuple", () => {
    expect(resolveRoute(signals, routes, "fallback").id).toBe("fallback");
    expect(() => resolveRoute(signals, routes, "unknown")).toThrow(RangeError);
    expect(resolveRoute(signals, routes).id).toBe("dedicated");
    for (const change of [{ host: "proxy" }, { version: "other" }, { entrypoint: "global" }]) {
      expect(resolveRoute({ ...signals, identity: { ...signals.identity!, ...change } }, routes).id).toBe("generic");
    }
    expect(resolveRoute({ capabilities: {} }, routes).id).toBe("fallback");
    expect(() => resolveRoute({ capabilities: {} }, [])).toThrow();
  });

  it("isolates matcher errors and mutations, ignores invalid scores and breaks ties by registration", () => {
    const candidates: Route[] = [
      { id: "throws", tier: "host", match: input => { input.identity!.host = "other"; throw Error(); } },
      { id: "infinite", tier: "host", match: () => Infinity },
      { id: "first", tier: "host", match: () => 2 },
      { id: "second", tier: "host", match: () => 2 },
      ...routes,
    ];
    expect(resolveRoute(signals, candidates).id).toBe("first");
    expect(signals.identity?.host).toBe("antigravity");
  });
});

describe("wire validation", () => {
  it("counteroffers a supported handshake revision to an older client", () => {
    const resolve = createProtocolResolver();
    const context = resolve({
      method: "initialize",
      params: { ...fixture.initialize.params, protocolVersion: "2025-06-18" },
    });
    expect(handshakeResult(context, fixture.initializeResult)).toEqual(fixture.initializeResult);
    expect(resolve(call).protocolVersion).toBe(LEGACY_VERSION);
  });

  it("rejects non-string methods without falling through to the active legacy session", () => {
    const resolve = createProtocolResolver();
    resolve(fixture.initialize);
    expect(() => resolve(JSON.parse('{"method": 42}'))).toThrow(TypeError);
  });

  it.each([{ form: "yes" }, { url: [] }, { form: {}, url: false }])(
    "validates known elicitation modes before establishing either context %j", elicitation => {
      const resolve = createProtocolResolver();
      const capabilities = { elicitation };
      expect(() => resolve({
        method: "initialize", params: { ...fixture.initialize.params, capabilities },
      })).toThrow(TypeError);
      expect(() => resolve(call)).toThrow();
      expect(() => resolve({ ...call, params: { _meta: {
        ...fixture.call.params._meta, [CLIENT_CAPABILITIES]: capabilities,
      } } })).toThrow(TypeError);
    },
  );

  it.each(["<auth>/+bad+name", "1invalid/name", "com..example/ui", "a./b", "a-/b", "example/_x", "example/a/b"])(
    "rejects malformed extension identifiers %s", key => {
      expect(() => createProtocolResolver()({ ...call, params: { _meta: {
        ...fixture.call.params._meta, [CLIENT_CAPABILITIES]: { extensions: { [key]: {} } },
      } } })).toThrow(TypeError);
    },
  );

  it("retains negotiated settings and accepts proxy UI flags without widening other extensions", () => {
    const resolve = createProtocolResolver();
    const withCapabilities = (capabilities: unknown) => resolve({
      ...call, params: { _meta: { ...fixture.call.params._meta, [CLIENT_CAPABILITIES]: capabilities } },
    });
    const extensions = { "org.example-v2/widgets_v1.2": { custom: "on" } };
    expect(withCapabilities({ extensions }).capabilities.extensions).toEqual(extensions);
    for (const field of ["experimental", "extensions"]) {
      expect(supportsApps(withCapabilities({ [field]: { [APP_EXTENSION]: true } }).capabilities)).toBe(true);
    }
    expect(() => withCapabilities({ extensions: { [TASKS_EXTENSION]: true } })).toThrow(TypeError);
  });
});
