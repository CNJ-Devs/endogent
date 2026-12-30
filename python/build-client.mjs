import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { rolldown } from "rolldown";

// Use the repository's locked build toolchain. A ui:// document cannot resolve relative ESM imports.
const bundle = await rolldown({
  input: fileURLToPath(import.meta.resolve("endogent/client")),
  platform: "browser",
});
try {
  const { output } = await bundle.generate({ format: "iife", name: "Endogent" });
  const [entry] = output;
  if (output.length !== 1 || entry.type !== "chunk" || entry.imports.length || entry.dynamicImports.length) {
    throw new Error("Expected a self-contained endogent/client");
  }
  mkdirSync(new URL("./build/", import.meta.url), { recursive: true });
  writeFileSync(new URL("./build/client.js", import.meta.url), entry.code);
} finally {
  await bundle.close();
}
