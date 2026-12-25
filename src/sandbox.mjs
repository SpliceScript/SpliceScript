// Deterministic isolated sandbox for SpliceScript `comptime` blocks and template `${...}` expressions.

import vm from "node:vm";
import { SpsError } from "./errors.mjs";
import { decodeLiteralValue, lex, needsSpace, tokensToText } from "./lexer.mjs";

const JS_RESERVED_WORDS = new Set([
  "break", "case", "catch", "class", "const", "continue", "debugger", "default",
  "delete", "do", "else", "enum", "export", "extends", "false", "finally", "for",
  "function", "if", "import", "in", "instanceof", "new", "null", "return", "super",
  "switch", "this", "throw", "true", "try", "typeof", "var", "void", "while", "with",
  "let", "static", "yield", "await", "implements", "interface", "package", "private",
  "protected", "public",
]);

const VALID_IDENT_RE = /^[$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*$/u;

const FORBIDDEN_GLOBALS = [
  "fs", "path", "process", "Buffer", "fetch", "XMLHttpRequest", "WebSocket",
  "setTimeout", "setInterval", "setImmediate", "Date", "performance", "crypto",
  "require", "module", "exports", "__dirname", "__filename", "eval", "Function",
];

/**
 * Wrap a captured token stream as a read-only CaptureView for `comptime`.
 */
export function makeCaptureView(tokens, fallbackSpan) {
  const arr = Array.isArray(tokens) ? tokens : [];
  const sig = arr.filter((t) => t.kind !== "Newline" && t.kind !== "Eof");
  const text = tokensToText(sig);
  const span = sig[0]?.span ?? fallbackSpan ?? { fileId: 0, start: 0, end: 0, line: 1, col: 0 };
  const value = sig.length === 1 ? decodeLiteralValue(sig[0]) : undefined;
  return Object.freeze({
    present: sig.length > 0,
    text,
    value,
    tokens: Object.freeze(arr),
    span: Object.freeze({ ...span }),
  });
}

/**
 * Convert a compile-time JS value into a TokenStream (`#literal(val)`).
 */
export function serializeLiteral(value, span, trace = [], seen = new Set()) {
  const mk = (kind, slice) => ({
    kind,
    slice,
    span: span ? { ...span } : { fileId: 0, start: 0, end: 0, line: 1, col: 0 },
    marks: new Set(),
    leadingTrivia: [],
    synthetic: true,
  });

  if (value === null) return [mk("Ident", "null")];
  if (value === undefined) return [mk("Ident", "undefined")];
  if (typeof value === "boolean") return [mk("Ident", value ? "true" : "false")];
  if (typeof value === "string") return [mk("String", JSON.stringify(value))];
  if (typeof value === "bigint") return [mk("Number", value.toString() + "n")];
  if (typeof value === "number") {
    if (Number.isNaN(value)) return [mk("Ident", "NaN")];
    if (value === Infinity) return [mk("Ident", "Infinity")];
    if (value === -Infinity) return [mk("Punct", "-"), mk("Ident", "Infinity")];
    if (Object.is(value, -0)) return [mk("Punct", "-"), mk("Number", "0")];
    if (value < 0) return [mk("Punct", "-"), mk("Number", String(-value))];
    return [mk("Number", String(value))];
  }
  if (typeof value === "function" || typeof value === "symbol") {
    throw new SpsError("E303", `non-serializable value of type '${typeof value}' passed to #literal`, span, trace);
  }
  if (typeof value === "object") {
    // Allow internal TokenStream wrapper produced by #literal/#stringify/#concat
    if (value.__spsTokens) return value.__spsTokens;
    if (seen.has(value)) {
      throw new SpsError("E303", "cyclic object passed to #literal", span, trace);
    }
    const proto = Object.getPrototypeOf(value);
    if (Array.isArray(value)) {
      seen.add(value);
      const inner = [];
      value.forEach((item, idx) => {
        if (idx > 0) inner.push(mk("Punct", ","));
        inner.push(...serializeLiteral(item, span, trace, seen));
      });
      seen.delete(value);
      return [{
        kind: "Group",
        delim: "[",
        slice: "[]",
        inner,
        span: span ? { ...span } : { fileId: 0, start: 0, end: 0, line: 1, col: 0 },
        closeSpan: span ? { ...span } : { fileId: 0, start: 0, end: 0, line: 1, col: 0 },
        marks: new Set(),
        leadingTrivia: [],
        synthetic: true,
      }];
    }
    if (proto === Object.prototype || proto === null) {
      seen.add(value);
      const inner = [];
      const keys = Object.keys(value);
      keys.forEach((k, idx) => {
        if (idx > 0) inner.push(mk("Punct", ","));
        if (VALID_IDENT_RE.test(k) && !JS_RESERVED_WORDS.has(k)) {
          inner.push(mk("Ident", k));
        } else {
          inner.push(mk("String", JSON.stringify(k)));
        }
        inner.push(mk("Punct", ":"));
        inner.push(...serializeLiteral(value[k], span, trace, seen));
      });
      seen.delete(value);
      return [{
        kind: "Group",
        delim: "{",
        slice: "{}",
        inner,
        span: span ? { ...span } : { fileId: 0, start: 0, end: 0, line: 1, col: 0 },
        closeSpan: span ? { ...span } : { fileId: 0, start: 0, end: 0, line: 1, col: 0 },
        marks: new Set(),
        leadingTrivia: [],
        synthetic: true,
      }];
    }
    throw new SpsError("E303", "non-plain class instance passed to #literal", span, trace);
  }
  throw new SpsError("E303", `unsupported value passed to #literal`, span, trace);
}

/**
 * Validate and create a single Identifier token from `#concat(...)`.
 */
export function buildConcatIdent(parts, span, trace = []) {
  const joined = parts
    .map((p) => {
      if (p && typeof p === "object" && "text" in p && "present" in p) return p.text;
      if (p && p.__spsTokens) return tokensToText(p.__spsTokens);
      return String(p ?? "");
    })
    .join("");
  if (!VALID_IDENT_RE.test(joined) || JS_RESERVED_WORDS.has(joined)) {
    throw new SpsError("E305", `#concat produced invalid JS identifier or reserved word '${joined}'`, span, trace);
  }
  return {
    __spsTokens: [
      {
        kind: "Ident",
        slice: joined,
        span: span ? { ...span } : { fileId: 0, start: 0, end: 0, line: 1, col: 0 },
        marks: new Set(),
        leadingTrivia: [],
        synthetic: true,
      },
    ],
    text: joined,
    toString() {
      return joined;
    },
  };
}

/**
 * Create a TokenStream wrapper representing `#stringify($cap)`.
 */
export function buildStringify(val, span) {
  let text;
  if (val && typeof val === "object" && "text" in val && "present" in val) {
    text = val.text;
  } else if (val && val.__spsTokens) {
    text = tokensToText(val.__spsTokens);
  } else {
    text = String(val ?? "");
  }
  const literal = JSON.stringify(text);
  return {
    __spsTokens: [
      {
        kind: "String",
        slice: literal,
        span: span ? { ...span } : { fileId: 0, start: 0, end: 0, line: 1, col: 0 },
        marks: new Set(),
        leadingTrivia: [],
        synthetic: true,
      },
    ],
    text,
    value: text,
    toString() {
      return literal;
    },
  };
}

/**
 * Rewrite `comptime { ... }` or `${ ... }` token streams into valid JS code
 * for evaluation inside the sandbox VM.
 */
export function rewriteIntrinsicsForSandbox(tokens, captureNames) {
  const out = [];
  let prev = null;
  const emit = (tok, txt = tok.slice) => {
    if (prev && txt !== "\n" && needsSpace(prev, tok)) out.push(" ");
    out.push(txt);
    prev = txt === "\n" ? null : tok;
  };
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.kind === "Eof") continue;
    if (t.kind === "Newline") { out.push("\n"); prev = null; continue; }
    if (t.kind === "Group") {
      const inner = rewriteIntrinsicsForSandbox(t.inner ?? [], captureNames);
      if (t.isTemplateExpr) emit({ kind: "Punct", slice: "}", isTemplateExpr: true }, inner + "}");
      else { const c = t.delim === "(" ? ")" : t.delim === "[" ? "]" : "}"; emit({ kind: "Group", delim: t.delim, slice: t.delim + c }, t.delim + inner + c); }
      continue;
    }
    if (t.kind === "Punct" && t.slice === "#" && !t.escapedHash && tokens[i + 1]?.kind === "Ident") {
      const n = tokens[i + 1].slice;
      if (n === "error" || n === "warn" || n === "literal" || n === "stringify" || n === "concat" || n === "mods") { emit({ kind: "Ident", slice: "__sps_" + n }); i++; continue; }
    }
    if (t.kind === "Ident" && t.slice.startsWith("$") && t.slice.length > 1 && captureNames.has(t.slice.slice(1))) { emit({ kind: "Ident", slice: "__sps_cap_" + t.slice.slice(1) }); continue; }
    emit(t);
  }
  return out.join("");
}

/**
 * Create a fresh deterministic VM sandbox context for a single macro invocation.
 */
export function createComptimeSandbox({ captures, mods, callSiteSpan, trace, warnings, timeoutMs }) {
  const safeMath = Object.create(Math);
  Object.defineProperty(safeMath, "random", {
    value() {
      throw new SpsError("E301", "disallowed nondeterministic API 'Math.random' in comptime", callSiteSpan, trace);
    },
    enumerable: true,
  });
  Object.freeze(safeMath);

  const scope = {
    Object,
    Array,
    String,
    Number,
    BigInt,
    Boolean,
    Symbol,
    Math: safeMath,
    JSON,
    Map,
    Set,
    RegExp,
    Error,
    TypeError,
    RangeError,
    NaN,
    Infinity,
    undefined,
    isNaN,
    isFinite,
    parseInt,
    parseFloat,
    __sps_mods: Object.freeze({ export: Boolean(mods?.export), async: Boolean(mods?.async) }),
    __sps_error(msg, span) {
      throw new SpsError("E304", String(msg), span ?? callSiteSpan, trace);
    },
    __sps_warn(msg, span) {
      warnings.push({ message: String(msg), span: span ?? callSiteSpan });
    },
    __sps_literal(val) {
      return { __spsTokens: serializeLiteral(val, callSiteSpan, trace), __isSpsLiteral: true };
    },
    __sps_stringify(val) {
      return buildStringify(val, callSiteSpan);
    },
    __sps_concat(...args) {
      return buildConcatIdent(args, callSiteSpan, trace);
    },
  };

  for (const name of FORBIDDEN_GLOBALS) {
    if (Object.prototype.hasOwnProperty.call(captures, name)) continue;
    Object.defineProperty(scope, name, {
      get() {
        throw new SpsError("E301", `disallowed I/O or nondeterministic global '${name}' in comptime`, callSiteSpan, trace);
      },
      configurable: false,
      enumerable: false,
    });
  }

  const captureNames = new Set();
  for (const [key, val] of Object.entries(captures)) {
    captureNames.add(key);
    const view = val.isRep
      ? Object.freeze(val.items.map((item) => makeCaptureView(item, callSiteSpan)))
      : makeCaptureView(val.tokens, callSiteSpan);
    // Expose both `foo` (for comptime) and `__sps_cap_foo` (for `$foo` inside `${...}`)
    scope[key] = view;
    scope[`__sps_cap_${key}`] = view;
  }

  const ctx = vm.createContext(scope, {
    codeGeneration: { strings: false, wasm: false },
  });

  // Track top-level const/let declared in comptime blocks so subsequent comptime blocks & ${...} share scope.
  // We rewrite leading `const x =` / `let x =` into `var x =`? Even cleaner: collect declared bindings or wrap in a single script when possible.
  // Here we transform top-level `const`/`let` in comptime blocks into context properties? No, simply replacing `const`/`let` at brace depth 0 with `globalThis.` would break destructuring `let [a, b] = ...`!
  // Better: run the exact JS code via `vm.runInContext` after converting `const`/`let` declarations at depth 0 ONLY via tracking a persistent preamble OR checking `vm.runInContext` — actually, in Node's `node:vm`, `const` and `let` declared at top-level of `vm.runInContext` DO persist in the same VM context across calls!!
  return {
    captureNames,
    runBlock(code, blockSpan) {
      try {
        vm.runInContext(code, ctx, {
          filename: "<comptime>",
          timeout: timeoutMs ?? 100,
        });
      } catch (err) {
        if (err instanceof SpsError) throw err;
        if (err?.code === "ERR_SCRIPT_EXECUTION_TIMEOUT") {
          throw new SpsError("E302", `comptime execution exceeded timeout (${timeoutMs ?? 100}ms)`, blockSpan ?? callSiteSpan, trace);
        }
        if (String(err?.message ?? "").includes("Code generation from strings disallowed")) {
          throw new SpsError("E301", "disallowed dynamic code generation (eval/Function) in comptime", blockSpan ?? callSiteSpan, trace);
        }
        throw new SpsError("E301", `comptime error: ${err?.message ?? String(err)}`, blockSpan ?? callSiteSpan, trace);
      }
    },
    evalExpr(code, exprSpan) {
      try {
        return vm.runInContext(`(${code})`, ctx, {
          filename: "<template-expr>",
          timeout: timeoutMs ?? 100,
        });
      } catch (err) {
        if (err instanceof SpsError) throw err;
        if (err?.code === "ERR_SCRIPT_EXECUTION_TIMEOUT") {
          throw new SpsError("E302", `comptime expression exceeded timeout (${timeoutMs ?? 100}ms)`, exprSpan ?? callSiteSpan, trace);
        }
        throw new SpsError("E301", `template expression error: ${err?.message ?? String(err)}`, exprSpan ?? callSiteSpan, trace);
      }
    },
  };
}

/**
 * Convert an evaluated `${...}` JS value into a TokenStream for splicing into a template.
 */
export function valueToTemplateTokens(value, span, trace = []) {
  if (value && typeof value === "object" && value.__spsTokens) {
    return value.__spsTokens;
  }
  if (value && typeof value === "object" && "present" in value && "tokens" in value) {
    return value.present ? value.tokens : [];
  }
  if (typeof value === "string") {
    if (value === "") return [];
    // Template interpolation of plain strings like `"export "`, `"async "`, `"void"` splices directly as raw TS tokens.
    const lexed = lex(value, span?.fileId ?? 0);
    return lexed.filter((t) => t.kind !== "Eof").map((t) => ({
      ...t,
      span: span ? { ...span } : t.span,
      synthetic: true,
    }));
  }
  if (value === null || value === undefined) return [];
  return serializeLiteral(value, span, trace);
}
