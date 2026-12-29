import { createHash } from "node:crypto";
import { MAX_RESOURCE_BYTES, type AppHtmlSnapshot } from "../contracts/index.js";

export { defineAppSurface } from "../server/surface.js";
export {
  buildDeepLinkUrl, decodeDeepLinkState, DeepLinkError, encodeDeepLinkState, parseDeepLinkUrl,
  type DeepLinkState,
} from "../contracts/deeplink.js";

export type AppHtmlSource = { build: string } & (
  | { html: string | (() => string) }
  | { script: string; style?: string; body?: string }
);

// Escape raw-text payloads before assembly so the real closing tags stay intact.
function escapeInline(text: string): string {
  return text.replace(/<\/(script|style)/gi, "<\\/$1");
}

function assemble({ build, script, style = "", body = "" }: Extract<AppHtmlSource, { script: string }>): string {
  return `<!doctype html><html data-build="${build}"><head><meta charset="utf-8"><style>${escapeInline(style)}</style></head><body>${body}<script type="module">${escapeInline(script)}</script></body></html>`;
}

function assertBuild(html: string, build: string): void {
  // Only a root attribute counts. Text in a comment, script or another attribute can be stale.
  const prolog = /\s*(?:<!--.*?-->|<!doctype\s+html\s*>)/isy;
  let offset = 0;
  while (prolog.test(html)) offset = prolog.lastIndex;
  const root = /\s*<html(?=[\s>])/iy;
  root.lastIndex = offset;
  if (!root.test(html)) throw new TypeError("Expected an HTML root with data-build");
  offset = root.lastIndex;
  const attribute = /\s+([^\s"'<>=/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>=`]+)))?/y;
  let found = false;
  for (;;) {
    attribute.lastIndex = offset;
    const match = attribute.exec(html);
    if (!match) break;
    offset = attribute.lastIndex;
    if (match[1]!.toLowerCase() !== "data-build") continue;
    if (found || (match[2] ?? match[3] ?? match[4]) !== build) throw new TypeError("Mismatched data-build");
    found = true;
  }
  if (!found || !/^\s*>/.test(html.slice(offset))) throw new TypeError("Missing or malformed data-build");
}

/** Call during startup while the release directory still exists. Supply trusted
 * prebuilt HTML or trusted markup and separate raw JS/CSS. This is not a sanitizer. */
export function snapshotAppHtml(source: AppHtmlSource): AppHtmlSnapshot {
  const { build } = source;
  if (!build || /[\s"'&<>]/.test(build)) throw new TypeError("Invalid data-build value");
  const html = "html" in source
    ? typeof source.html === "function" ? source.html() : source.html
    : assemble(source);
  const bytes = Buffer.byteLength(html);
  if (!bytes || bytes > MAX_RESOURCE_BYTES) throw new RangeError("Expected HTML within the 10 MiB budget");
  assertBuild(html, build);
  const uiSha256 = createHash("sha256").update(html).digest("hex");
  return Object.freeze({ html, build, bytes, uiSha256 });
}
