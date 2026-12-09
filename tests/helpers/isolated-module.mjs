import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";

// Explicit imports and globals keep tests away from live DB, auth and provider modules.
export function isolatedModule(relativePath, imports = {}, globals = {}) {
  const source = readFileSync(new URL(relativePath, new URL("../", import.meta.url)), "utf8");
  const code = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022, esModuleInterop: false },
  }).outputText;
  const loaded = { exports: {} };
  new Function("require", "module", "exports", ...Object.keys(globals), code)(name => {
    assert.ok(Object.hasOwn(imports, name), `Unexpected import: ${name}`);
    return imports[name];
  }, loaded, loaded.exports, ...Object.values(globals));
  return loaded.exports;
}
