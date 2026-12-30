import { clientKey, embedded, profile } from "./shared.js";
import { surfaceMeta, type SurfaceMetaOptions } from "./surface.js";

export type VSCodeEntrypoint = "ide" | "cli";

export function isVSCodeClient(name: string) {
  return /^(?:(?:vscode|visualstudiocode)(?:insiders|cli)?|githubcopilot(?:chat|cli)?)$/.test(clientKey(name));
}

export function vscodeProfile(entrypoint: VSCodeEntrypoint, version?: string) {
  return profile("vscode", entrypoint, version, entrypoint === "ide" ? embedded : {});
}

export function defineVSCodeSurfaceMeta(options: SurfaceMetaOptions) {
  return surfaceMeta(options);
}
