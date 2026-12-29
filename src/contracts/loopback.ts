export const WORKSPACE_HEADER = "X-Endogent-Workspace-Id";
export const TOOL_PATH = "/tools/call";

// Check the raw authority before URL parsing can normalize alternate IP spellings.
export function isLoopbackHost(host: string): boolean {
  const match = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::([1-9]\d{0,4}))?$/i.exec(host);
  return !!match && (match[1] === undefined || Number(match[1]) <= 65535);
}
