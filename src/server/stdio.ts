import nodeConsole, { Console } from "node:console";
import { syncBuiltinESMExports } from "node:module";

// Infer NodeJS.WritableStream without requiring Node typings for zero-argument consumers.
type DiagnosticStream = typeof globalThis extends {
  console: { Console: new (options: { stdout: infer Stream }) => unknown };
} ? Stream : never;

const scopes: { stderr: NodeJS.WritableStream; restore: (() => void) | undefined }[] = [];

function redirectConsole(stderr: NodeJS.WritableStream) {
  const original = globalThis.console;
  const diagnostics = new Console({ stdout: stderr, stderr });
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

/** Install before loading plugins. The newest active scope receives process-wide
 * console output. Reserve raw stdout writes for the JSON-RPC transport. */
export function isolateStdio({ stderr = process.stderr }: { stderr?: DiagnosticStream } = {}): () => void {
  const scope = { stderr, restore: scopes.at(-1)?.stderr === stderr ? undefined : redirectConsole(stderr) };
  scopes.push(scope);
  return () => {
    const index = scopes.indexOf(scope);
    if (index < 0) return;
    scopes.splice(index, 1);
    if (!scope.restore) return;
    // A newer scope must restore past this one without interrupting its own stream.
    const next = scopes[index];
    if (next) next.restore = scope.restore;
    else scope.restore();
  };
}
