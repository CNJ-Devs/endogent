import nodeConsole, { Console } from "node:console";
import { syncBuiltinESMExports } from "node:module";

let users = 0;
let restoreConsole: (() => void) | undefined;

function redirectConsole() {
  const original = globalThis.console;
  const diagnostics = new Console({ stdout: process.stderr, stderr: process.stderr });
  // Plugins may import the built-in's default or named functions instead of using the global.
  const methods = Object.keys(diagnostics);
  const saved = Object.fromEntries(methods.map(key => [key, Reflect.get(nodeConsole, key)]));
  Object.assign(nodeConsole, diagnostics);
  syncBuiltinESMExports();
  globalThis.console = diagnostics;
  return () => {
    globalThis.console = original;
    Object.assign(nodeConsole, saved);
    syncBuiltinESMExports();
  };
}

/** Install before loading plugins. Process-wide console output goes to stderr
 * until the last release. Reserve raw stdout writes for the JSON-RPC transport. */
export function isolateStdio(): () => void {
  restoreConsole ??= redirectConsole();
  users++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (--users === 0) {
      restoreConsole?.();
      restoreConsole = undefined;
    }
  };
}
