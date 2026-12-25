#!/usr/bin/env node
// SpliceScript (sps) — runs on Termux (Android), Linux, macOS, and Windows.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { SpsError, compileFile, compileSource, emitRunnableJs, formatDiagnostic } from "../src/index.mjs";

const VERSION = "1.0.1-122526-1118AM";
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function loadConfig(cwd) {
  const cfgPath = path.join(cwd, "sps.config.json");
  const defaults = {
    outDir: "./dist",
    erasable: true,
    maxDepth: 64,
    comptimeTimeoutMs: 100,
    emitDts: false,
    runtime: "node",
    tsconfig: "./tsconfig.json",
  };
  if (fs.existsSync(cfgPath)) {
    try {
      return { ...defaults, ...JSON.parse(fs.readFileSync(cfgPath, "utf8")) };
    } catch (err) {
      console.error(`warning: failed to parse sps.config.json: ${err.message}`);
    }
  }
  return defaults;
}

function parseArgs(argv) {
  const flags = {
    verbose: false,
    erasable: undefined,
    emitDts: false,
    outDir: undefined,
    map: true,
  };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--verbose" || a === "-v") flags.verbose = true;
    else if (a === "--no-erasable") flags.erasable = false;
    else if (a === "--erasable") flags.erasable = true;
    else if (a === "--emit-dts") flags.emitDts = true;
    else if (a === "--no-map") flags.map = false;
    else if (a === "--out" && argv[i + 1]) {
      flags.outDir = argv[++i];
    } else if (a === "--version" || a === "-V") {
      console.log(`sps ${VERSION}`);
      process.exit(0);
    } else if (a === "--help" || a === "-h") {
      printHelp();
      process.exit(0);
    } else {
      positional.push(a);
    }
  }
  return { flags, positional };
}

function printHelp() {
  console.log(`SpliceScript (sps) v${VERSION}

Usage:
  sps run <file.sps>              Lower .sps and run immediately (Node/Bun/Deno)
  sps expand <file.sps>           Print lowered TypeScript to stdout
  sps build [file|dir]            Emit .ts + .ts.map (and optional .d.ts)
  sps check [file|dir]            Validate macros, erasable TS, and run tsc if installed
  sps lsp                         Start basic stdio Language Server (diagnostics)
  sps install-termux              Print or symlink Termux installation into $PREFIX/bin

Options:
  --out <dir>                     Output directory for build (default: ./dist)
  --emit-dts                      Emit sibling .d.ts from hoisted declare blocks
  --no-erasable                   Allow non-erasable TS (enum, param props, namespaces)
  --no-map                        Skip writing .ts.map files
  --verbose                       Show full macro expansion trace on errors
  --version                       Print version
  --help                          Show this help`);
}

function collectSpsFiles(target) {
  const abs = path.resolve(target);
  const stat = fs.statSync(abs);
  if (stat.isFile()) return [abs];
  const out = [];
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === "dist" || entry.name.startsWith(".")) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".sps")) out.push(full);
    }
  }
  walk(abs);
  return out;
}

function printWarnings(warnings, files) {
  for (const w of warnings) {
    const f = w.span && files?.get(w.span.fileId);
    const loc = f ? `${f.file}:${w.span.line}:${w.span.col + 1}` : "<input>";
    console.error(`warning: ${w.message} (${loc})`);
  }
}

function runCommand(filePath, config, flags) {
  const res = compileFile(filePath, {
    maxDepth: config.maxDepth,
    erasable: flags.erasable ?? config.erasable,
    comptimeTimeoutMs: config.comptimeTimeoutMs,
  });
  printWarnings(res.warnings, res.files);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sps-run-"));
  try {
    const baseName = path.basename(filePath, ".sps");
    const runtime = config.runtime || "node";
    let execPath;
    let execArgs;

    if (runtime === "bun" || runtime === "deno") {
      execPath = path.join(tmpDir, `${baseName}.ts`);
      fs.writeFileSync(execPath, res.code, "utf8");
      execArgs = runtime === "deno" ? ["run", execPath] : ["run", execPath];
    } else {
      // Write clean erasable JS via built-in stripper so `sps run` works on any Node >= 18 (incl. Termux)
      const jsCode = emitRunnableJs(res);
      execPath = path.join(tmpDir, `${baseName}.mjs`);
      fs.writeFileSync(execPath, jsCode, "utf8");
      execArgs = [execPath];
    }

    const child = spawnSync(runtime === "node" ? process.execPath : runtime, execArgs, {
      stdio: "inherit",
      cwd: process.cwd(),
    });
    if (child.error) {
      throw child.error;
    }
    process.exit(child.status ?? 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function expandCommand(filePath, config, flags) {
  const res = compileFile(filePath, {
    maxDepth: config.maxDepth,
    erasable: flags.erasable ?? config.erasable,
    comptimeTimeoutMs: config.comptimeTimeoutMs,
  });
  printWarnings(res.warnings, res.files);
  process.stdout.write(res.code);
  if (!res.code.endsWith("\n")) process.stdout.write("\n");
}

function buildCommand(target, config, flags) {
  const files = collectSpsFiles(target);
  const outDir = path.resolve(flags.outDir ?? config.outDir);
  const baseDir = fs.statSync(path.resolve(target)).isDirectory() ? path.resolve(target) : path.dirname(path.resolve(target));
  fs.mkdirSync(outDir, { recursive: true });

  for (const file of files) {
    const rel = path.relative(baseDir, file);
    const outTs = path.join(outDir, rel.replace(/\.sps$/i, ".ts"));
    fs.mkdirSync(path.dirname(outTs), { recursive: true });
    const res = compileFile(file, {
      maxDepth: config.maxDepth,
      erasable: flags.erasable ?? config.erasable,
      comptimeTimeoutMs: config.comptimeTimeoutMs,
      emitDts: flags.emitDts || config.emitDts,
      outFile: path.basename(outTs),
    });
    printWarnings(res.warnings, res.files);
    const mapComment = flags.map ? `\n//# sourceMappingURL=${path.basename(outTs)}.map\n` : "";
    fs.writeFileSync(outTs, res.code + mapComment, "utf8");
    if (flags.map) {
      fs.writeFileSync(`${outTs}.map`, JSON.stringify(res.map, null, 2), "utf8");
    }
    if ((flags.emitDts || config.emitDts) && res.dts) {
      fs.writeFileSync(outTs.replace(/\.ts$/, ".d.ts"), res.dts, "utf8");
    }
    console.log(`built ${path.relative(process.cwd(), outTs)}`);
  }
}

function checkCommand(target, config, flags) {
  const files = collectSpsFiles(target);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sps-check-"));
  try {
    const emitted = [];
    for (const file of files) {
      const res = compileFile(file, {
        maxDepth: config.maxDepth,
        erasable: flags.erasable ?? config.erasable,
        comptimeTimeoutMs: config.comptimeTimeoutMs,
      });
      printWarnings(res.warnings, res.files);
      const outTs = path.join(tmpDir, path.basename(file, ".sps") + ".ts");
      fs.writeFileSync(outTs, res.code, "utf8");
      emitted.push(outTs);
    }
    // Run tsc --noEmit if available on PATH
    const tscCheck = spawnSync("tsc", ["--noEmit", "--target", "ES2022", "--module", "ESNext", "--moduleResolution", "bundler", "--skipLibCheck", ...emitted], {
      stdio: "inherit",
    });
    if (tscCheck.error && tscCheck.error.code === "ENOENT") {
      console.log(`sps check: ${files.length} file(s) passed macro expansion & erasable TS checks (tsc not installed; skipped type-checking).`);
      return;
    }
    process.exit(tscCheck.status ?? 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function installTermuxCommand() {
  const prefix = process.env.PREFIX;
  if (prefix && fs.existsSync(path.join(prefix, "bin"))) {
    const dest = path.join(prefix, "bin", "sps");
    try {
      if (fs.existsSync(dest)) fs.unlinkSync(dest);
      fs.symlinkSync(__filename, dest);
      fs.chmodSync(__filename, 0o755);
      console.log(`installed sps -> ${dest}`);
      return;
    } catch (err) {
      console.error(`symlink failed: ${err.message}`);
    }
  }
  const repoDir = path.resolve(__dirname, "..");
  console.log(`Termux install instructions:
  pkg install nodejs -y
  cd "${repoDir}"
  chmod +x bin/sps.mjs
  ln -sf "$PWD/bin/sps.mjs" "$PREFIX/bin/sps"
  sps --version`);
}

function lspCommand() {
  let buf = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buf += chunk;
    while (true) {
      const headerEnd = buf.indexOf("\r\n\r\n");
      if (headerEnd === -1) break;
      const header = buf.slice(0, headerEnd);
      const match = /Content-Length:\s*(\d+)/i.exec(header);
      if (!match) break;
      const len = Number(match[1]);
      const msgStart = headerEnd + 4;
      if (buf.length < msgStart + len) break;
      const body = buf.slice(msgStart, msgStart + len);
      buf = buf.slice(msgStart + len);
      const msg = JSON.parse(body);
      handleLspMessage(msg);
    }
  });

  function send(obj) {
    const json = JSON.stringify(obj);
    process.stdout.write(`Content-Length: ${Buffer.byteLength(json, "utf8")}\r\n\r\n${json}`);
  }

  const docCache = new Map();
  function handleLspMessage(msg) {
    if (msg.method === "initialize") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          capabilities: {
            textDocumentSync: 1,
          },
          serverInfo: { name: "sps-lsp", version: VERSION },
        },
      });
    } else if (msg.method === "textDocument/didOpen" || msg.method === "textDocument/didChange") {
      const doc = msg.params.textDocument, uri = doc.uri;
      if (msg.params.textDocument?.text !== undefined) docCache.set(uri, msg.params.textDocument.text);
      else if (msg.params.contentChanges?.[0]?.text !== undefined) docCache.set(uri, msg.params.contentChanges[0].text);
      const text = docCache.get(uri) ?? "", fsPath = uri.startsWith("file://") ? fileURLToPath(uri) : uri, diags = [];
      try { compileSource(text, fsPath, {}); } catch (err) {
        if (err instanceof SpsError) {
          const line = Math.max(0, (err.span?.line ?? 1) - 1), col = Math.max(0, err.span?.col ?? 0);
          diags.push({ range: { start: { line, character: col }, end: { line, character: col + 1 } }, severity: 1, code: err.code, source: "sps", message: err.rawMessage });
        }
      }
      send({ jsonrpc: "2.0", method: "textDocument/publishDiagnostics", params: { uri, diagnostics: diags } });
    } else if (msg.method === "shutdown") {
      send({ jsonrpc: "2.0", id: msg.id, result: null });
    } else if (msg.method === "exit") {
      process.exit(0);
    }
  }
}

function main() {
  const { flags, positional } = parseArgs(process.argv.slice(2));
  const cmd = positional[0];
  const target = positional[1];
  const config = loadConfig(process.cwd());

  if (!cmd) {
    printHelp();
    process.exit(1);
  }

  try {
    if (cmd === "run") {
      if (!target) throw new SpsError("E000", "usage: sps run <file.sps>");
      runCommand(target, config, flags);
    } else if (cmd === "expand") {
      if (!target) throw new SpsError("E000", "usage: sps expand <file.sps>");
      expandCommand(target, config, flags);
    } else if (cmd === "build") {
      buildCommand(target ?? ".", config, flags);
    } else if (cmd === "check") {
      checkCommand(target ?? ".", config, flags);
    } else if (cmd === "install-termux") {
      installTermuxCommand();
    } else if (cmd === "lsp") {
      lspCommand();
    } else if (cmd.endsWith(".sps")) {
      // Shorthand: `sps file.sps` behaves like `sps run file.sps`
      runCommand(cmd, config, flags);
    } else {
      throw new SpsError("E000", `unknown command '${cmd}' (run 'sps --help')`);
    }
  } catch (err) {
    if (err instanceof SpsError) {
      const files = new Map();
      if (err.span?.fileId !== undefined && target && fs.existsSync(target) && fs.statSync(target).isFile()) {
        files.set(err.span.fileId, { file: target, source: fs.readFileSync(target, "utf8") });
      }
      console.error(formatDiagnostic(err, files, { verbose: flags.verbose }));
    } else {
      console.error(err?.stack ?? String(err));
    }
    process.exit(1);
  }
}

main();
