import { expect, it } from "vitest";
import * as client from "../src/client/index.js";
import {
  buildDeepLinkUrl, decodeDeepLinkState, DeepLinkError, encodeDeepLinkState, parseDeepLinkUrl, type DeepLinkState,
} from "../src/contracts/index.js";
import * as surface from "../src/surface/index.js";

const state = { view: "decisions", target: "雪 #17", params: { page: 0, open: false, filter: "one + &=?%𝄞" } };
const base = "http://127.0.0.1:8123/app";

it("hydrates the same view from embedded tokens, fragments and query strings", () => {
  const token = surface.encodeDeepLinkState(state);
  expect(client.decodeDeepLinkState(token)).toStrictEqual(state);
  expect(client.DeepLinkError).toBe(surface.DeepLinkError);
  expect(decodeDeepLinkState(encodeDeepLinkState({ view: "list" }))).toStrictEqual({ view: "list" });
  for (const origin of [base, "https://localhost", "http://[::1]:4200/"]) {
    for (const placement of ["hash", "query"] as const) {
      const link = client.buildDeepLinkUrl(origin, state, placement);
      expect(new URL(link).origin).toBe(new URL(origin).origin);
      expect(link).toContain(placement === "hash" ? "#state=" : "?state=");
      expect(surface.parseDeepLinkUrl(link)).toStrictEqual(state);
    }
  }
  expect(new URL(buildDeepLinkUrl(base, state)).search).toBe("");
  const url = new URL(base);
  url.searchParams.set("state", token);
  expect(parseDeepLinkUrl(url.href)).toStrictEqual(state);
});

function reject(value: unknown) {
  const token = JSON.stringify(value);
  expect(() => encodeDeepLinkState(value as DeepLinkState)).toThrow(DeepLinkError);
  expect(() => decodeDeepLinkState(token)).toThrow(DeepLinkError);
  expect(() => parseDeepLinkUrl(base + "?state=" + encodeURIComponent(token))).toThrow(DeepLinkError);
}

it("enforces the exact UTF-8 JSON budget in both directions", () => {
  const view = "雪".repeat(679);
  const encoded = encodeDeepLinkState({ view });
  expect(Buffer.byteLength(encoded)).toBe(2048);
  expect(parseDeepLinkUrl(buildDeepLinkUrl(base, { view }))).toEqual({ view });
  reject({ view: view + "x" });
});

it.each([
  "accessToken", "mySECRET", "PassWord", "passwd", "Authorization", "cookie", "ApiKey", "API_KEY",
  "credential", "private", "Bearer", "SessionId", "__proto__", "constructor", "prototype",
])("rejects restricted keys including %s", key => {
  reject({ view: "panel", params: { [key]: "hidden" } });
  reject({ view: "panel", [key]: true });
});

it.each([
  "/Users/someone/a", "/home/me", "/var/log/a", "/etc/hosts", "/tmp/input", "C:\\folder\\a",
  "/Library/Application Support/Example/index.db", "/srv/projects/example/report.json", "/data/local/tmp.txt",
  "\\\\server\\share", "file:///disk/test", "https://user:pass@host", "Bearer opaque",
  "eyJhbGciOiJ.test.signature",
])("rejects embedded paths and credentials such as %s anywhere in the state", raw => {
  const value = "prefix " + raw + " suffix";
  reject({ view: value });
  reject({ view: "panel", target: value });
  reject({ view: "panel", params: { text: value } });
  reject({ view: "panel", params: { [value]: 1 } });
});

it("distinguishes absolute paths in view state from routes and scoped identifiers", () => {
  reject({ view: "/custom-root/project" });
  reject({ view: "panel", target: "output=/custom-root/project" });
  const scoped = { view: "panel", target: "project/42" };
  expect(parseDeepLinkUrl(buildDeepLinkUrl(base + "/review", scoped))).toEqual(scoped);
});

it("fails closed on invalid shapes, ambiguous tokens and non-data properties", () => {
  for (const value of [null, [], {}, { view: " " }, { view: 0 }, { ...state, target: null },
    { ...state, params: [] }, { ...state, params: null }, { ...state, extra: true },
    ...[null, {}, [], NaN, Infinity].map(bad => ({ ...state, params: { bad } }))]) reject(value);
  for (const token of ["", "{", '{"view":"/tmp/key","view":"ok"}', '{"view":"ok","params":{"x":1e999}}']) {
    expect(() => decodeDeepLinkState(token)).toThrow(DeepLinkError);
  }
  for (const params of [new Date(), { get x() { throw new Error("getter ran"); } },
    { x: undefined }, { toJSON: () => ({ token: "secret" }) }, Object.create({ inherited: true })]) {
    expect(() => encodeDeepLinkState({ view: "panel", params })).toThrow(DeepLinkError);
  }
});

it("requires a clean loopback base and exactly one well-formed state parameter", () => {
  const suffix = buildDeepLinkUrl(base, state).slice(base.length);
  for (const url of ["bad", "/app", "file:///disk", "https://remote.example", "http://127.1",
    "http://user:pass@localhost", "http://localhost:65536", "http://localhost/%ZZ", "http://localhost/tmp/a",
    "http://localhost/%55sers/me", base + "?token=x", base + "#session=y"]) {
    expect(() => buildDeepLinkUrl(url, state)).toThrow(DeepLinkError);
    expect(() => parseDeepLinkUrl(url + suffix)).toThrow(DeepLinkError);
  }
  for (const tail of ["", "#state=%FF", "?state=", "?state=x" + suffix, suffix + "&state=x", suffix + suffix]) {
    expect(() => parseDeepLinkUrl(base + tail)).toThrow(DeepLinkError);
  }
});
