import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, relative, resolve } from "node:path";
import Ajv2020 from "ajv/dist/2020.js";
import ts from "typescript";

const json = path => JSON.parse(readFileSync(path, "utf8"));
const manifest = json("package.json");
const runtimeDependencies = Object.keys({
  ...manifest.dependencies, ...manifest.optionalDependencies, ...manifest.peerDependencies,
}).filter(pkg => pkg !== manifest.name);

const sources = readdirSync("src", { recursive: true }).filter(file => /\.[cm]?[jt]sx?$/.test(file));
assert.ok(sources.length > 0);
for (const file of sources) {
  const path = resolve("src", file);
  const source = ts.createSourceFile(file, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true);
  const layer = file.split(/[\\/]/)[0];
  function checkImport(specifier) {
    assert.ok(ts.isStringLiteral(specifier), `${file}: runtime imports must be statically resolvable`);
    const name = specifier.text;
    if (/^\.{1,2}\//.test(name)) {
      const target = relative("src", resolve(dirname(path), name)).split(/[\\/]/)[0];
      assert.ok(target === layer || target === "contracts" || (layer === "surface" && target === "server"),
        `${file}: unexpected dependency on ${name}`);
      return;
    }
    assert.ok(layer !== "contracts" && layer !== "client", `${file}: portable layers cannot import ${name}`);
    if (["node:console", "node:module"].includes(name) && layer === "server") return;
    if (name === "node:crypto" && layer === "surface") return;
    const declared = runtimeDependencies.some(pkg => name === pkg || name.startsWith(`${pkg}/`));
    assert.ok(declared && !isBuiltin(name), `${file}: undeclared or disallowed runtime dependency ${name}`);
  }
  function visit(node) {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
      checkImport(node.moduleSpecifier);
    }
    if (ts.isExternalModuleReference(node)) checkImport(node.expression);
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) checkImport(node.argument.literal);
    if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === "require"))) {
      checkImport(node.arguments[0]);
    }
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const target = node.expression.getText(source);
      const key = ts.isPropertyAccessExpression(node) ? node.name.text : node.argumentExpression.text;
      assert.ok(!/^(?:globalThis\.)?console$/.test(target) &&
        !(key === "stdout" && /^(?:globalThis\.)?process$/.test(target)),
      `${file}: reserve stdout for the JSON-RPC transport (${node.getText(source)})`);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
}

const ajv = new Ajv2020({ strict: true });
const loadSchema = name => ajv.compile(json(`src/contracts/${name}.schema.json`));
const check = (validate, value) => assert.ok(validate(value), ajv.errorsText(validate.errors));
const mcp = loadSchema("mcp");
const messages = json("src/testing/mcp.json");
for (const key of ["initialize", "initializeResult", "discover", "discoverResult", "call", "inputRequired", "retry"]) {
  check(mcp, messages[key]);
}
check(mcp, messages.inputRequired.inputRequests.confirm);
const host = loadSchema("host");
const profiles = json("src/testing/host.json");
check(host, profiles);
const surface = loadSchema("surface");
const vectors = json("src/testing/surface.json");
check(surface, vectors);

// Invalid controls keep an accidentally permissive schema from giving a green signal.
assert.equal(mcp({ ...messages.initialize, params: { ...messages.initialize.params, capabilities: [] } }), false);
assert.equal(mcp({ method: "server/discover", params: { _meta: {} } }), false);
assert.equal(mcp({ ...messages.inputRequired, requestState: null }), false);
assert.equal(mcp({ ...messages.discoverResult, capabilities: { extensions: { "example.org/feature": true } } }), false);
for (const capabilities of [
  { experimental: { "io.modelcontextprotocol/ui": true } },
  { extensions: { "<auth>/+bad+name": {} } },
  { extensions: { "com.example/_bad": {} } },
]) {
  assert.equal(mcp({ ...messages.initialize, params: { ...messages.initialize.params, capabilities } }), false);
}
assert.equal(host({ ...profiles, precedence: [...profiles.precedence].reverse() }), false);
assert.equal(host({ ...profiles, profiles: [{ host: "example", version: "1", features: {} }] }), false);
assert.equal(surface({ ...vectors, maxToolResultBytes: vectors.maxToolResultBytes + 1 }), false);
assert.equal(surface({ ...vectors, maxResourceBytes: vectors.maxResourceBytes + 1 }), false);
process.stderr.write(`Checked ${sources.length} source files, 3 schemas, golden inputs and rejection controls.\n`);
