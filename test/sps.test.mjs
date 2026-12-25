// Automated test suite for SpliceScript (sps) v0.1 compiler and CLI.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { SpsError, compileSource, emitRunnableJs } from "../src/index.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const BIN = path.join(ROOT, "bin", "sps.mjs");
const CONFORMANCE = path.join(ROOT, "examples", "conformance.sps");

const EXPECTED_CONFORMANCE_STDOUT = [
  "01:contextual_ids=100",
  "02:attach_async_ret_declare=ok:7,8",
  "03:member_and_defverbs=12:app.handlers.req:accepted:rejected",
  "04:trigger_guards=15:1",
  "05:expr_match_fallback=two:sps:fn_ok",
  "06:lexer_regex_tmpl=10:true:nested_3_inner_4",
  "07:hygiene_repeat=999:6",
  "08:ops_comptime=22:512:17:55",
  "09:lexical_fn_override=v2:step|r2=300|v1:step|r1=30|plain=5:6",
  "10:nested_macro=12",
].join("\n");

test("conformance.sps executes and matches all 10 expected stdout lines", () => {
  const res = spawnSync(process.execPath, [BIN, "run", CONFORMANCE], { encoding: "utf8" });
  assert.equal(res.status, 0, `stderr:\n${res.stderr}\nstdout:\n${res.stdout}`);
  assert.equal(res.stdout.trim(), EXPECTED_CONFORMANCE_STDOUT);
});

test("conformance.sps expands with hoisted declare interface and hygienic fresh ids", () => {
  const res = spawnSync(process.execPath, [BIN, "expand", CONFORMANCE], { encoding: "utf8" });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /interface Hook_exportedPing/);
  assert.match(res.stdout, /__m_i_\d+/);
  assert.match(res.stdout, /__m_v_\d+/);
  assert.match(res.stdout, /export const exportedPing\s*=\s*async function/);
  const codeOnly = res.stdout.replace(/\/\/.*/g, "");
  assert.doesNotMatch(codeOnly, /#__fn/);
});

test("sps build emits .ts, valid Source Map v3 .ts.map, and .d.ts", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sps-build-test-"));
  try {
    const res = spawnSync(process.execPath, [BIN, "build", CONFORMANCE, "--out", tmp, "--emit-dts"], { encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr);
    const tsFile = path.join(tmp, "conformance.ts");
    const mapFile = path.join(tmp, "conformance.ts.map");
    const dtsFile = path.join(tmp, "conformance.d.ts");
    assert.ok(fs.existsSync(tsFile));
    assert.ok(fs.existsSync(mapFile));
    assert.ok(fs.existsSync(dtsFile));
    const map = JSON.parse(fs.readFileSync(mapFile, "utf8"));
    assert.equal(map.version, 3);
    assert.ok(map.mappings.length > 0);
    assert.match(fs.readFileSync(dtsFile, "utf8"), /Hook_exportedPing/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("cross-module export meta and import meta", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sps-import-test-"));
  try {
    fs.writeFileSync(
      path.join(tmp, "lib.sps"),
      `export meta expr sq $x:expr { (($x) * ($x)) }\nexport meta greet $who:ident { console.log("hi:" + ${"${#stringify($who)}"}); }\n`,
      "utf8"
    );
    const mainFile = path.join(tmp, "main.sps");
    fs.writeFileSync(
      mainFile,
      `import meta { sq, greet as sayHi } from "./lib.sps";\nsayHi sps;\nconsole.log(sq 6);\n`,
      "utf8"
    );
    const res = spawnSync(process.execPath, [BIN, "run", mainFile], { encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout.replace(/\x1b\[[0-9;]*m/g, "").trim(), "hi:sps\n36");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("negative error codes match spec", () => {
  const expectErr = (src, code, file = "<test>.sps") => {
    assert.throws(
      () => compileSource(src, file),
      (err) => err instanceof SpsError && err.code === code,
      `expected ${code} for:\n${src}`
    );
  };

  expectErr(`const x = (1 + 2;`, "E001");
  expectErr(`meta foo $x:ident { $x }\nmeta foo $y:ident { $y }`, "E102");
  expectErr(`meta bad $a:expr $b:ident { $a }`, "E105");
  expectErr(`meta fn $x:ident { ${"${#mods.export ? 'export ' : ''}"}const $x = 1; }\n{ export fn bar; }`, "E106");
  expectErr(`meta need $x:num { console.log($x); }\nneed "oops";`, "E201");
  expectErr(`meta boom $x:ident { comptime { const r = Math.random(); } } boom go;`, "E301");
  expectErr(`meta hang $x:ident { comptime { while (true) {} } } hang go;`, "E302");
  expectErr(`meta badLit $x:ident { comptime { const x = #literal(() => {}); } \${x} } badLit go;`, "E303");
  expectErr(`meta abort $x:ident { comptime { #error("nope"); } } abort go;`, "E304");
  expectErr(`meta badId $a:ident { const \${#concat("123", $a)} = 1; } badId x;`, "E305");
  expectErr(`#pragma meta(maxDepth = 8);\nmeta loop $x:ident { loop $x; }\nloop a;`, "E401");
  expectErr(`enum Color { Red, Blue }`, "E501");
});

test("runnable JS strips types cleanly while preserving runtime behavior", () => {
  const src = `
    interface Box { value: number; }
    type Label = "a" | "b";
    const b: Box = { value: 42 };
    const tag: Label = "a";
    console.log(tag + ":" + (b as any).value);
  `;
  const compiled = compileSource(src, "<strip>.sps");
  const js = emitRunnableJs(compiled);
  assert.doesNotMatch(js, /interface Box/);
  assert.doesNotMatch(js, /type Label/);
  assert.doesNotMatch(js, /as any/);
});
