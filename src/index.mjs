// Public programmatic API for SpliceScript (sps).

import fs from "node:fs";
import path from "node:path";
import { SpsError, formatDiagnostic } from "./errors.mjs";
import { CompilerState, expandModule } from "./expander.mjs";
import { lowerToTypeScript, stripErasableTypes } from "./lower.mjs";

export { CompilerState, SpsError, formatDiagnostic, lowerToTypeScript, stripErasableTypes };

/**
 * Compile an in-memory `.sps` source string to TypeScript + Source Map v3 + optional runnable JS.
 */
export function compileSource(source, filePath = "<input>.sps", opts = {}) {
  const state = opts.state ?? new CompilerState(opts);
  try {
    const mod = expandModule(source, filePath, state);
    const lowered = lowerToTypeScript(mod, {
      outFile: opts.outFile ?? filePath.replace(/\.sps$/i, ".ts"),
      erasable: opts.erasable ?? mod.config.erasable,
      emitDts: opts.emitDts ?? false,
    });
    return {
      ...lowered,
      module: mod,
      warnings: state.warnings,
      files: state.files,
    };
  } catch (err) {
    if (err instanceof SpsError && !err.files) err.files = state.files;
    throw err;
  }
}

/**
 * Compile a `.sps` file from disk.
 */
export function compileFile(filePath, opts = {}) {
  const abs = path.resolve(filePath);
  const source = fs.readFileSync(abs, "utf8");
  return compileSource(source, abs, opts);
}

/**
 * Produce runnable ESM JavaScript from a compiled module result using the built-in erasable TS stripper.
 */
export function emitRunnableJs(compileResult) {
  const strippedTokens = stripErasableTypes(compileResult.module.tokens);
  const fakeMod = {
    ...compileResult.module,
    tokens: strippedTokens,
    hoistedDeclares: [],
  };
  return lowerToTypeScript(fakeMod, {
    outFile: compileResult.module.filePath.replace(/\.sps$/i, ".mjs"),
    erasable: false,
    emitDts: false,
  }).code;
}
