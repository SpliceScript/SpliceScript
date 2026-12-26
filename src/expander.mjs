// Phase 1: Lexical SyntaxEnv, macro registration, Pratt custom operator parser,
// comptime evaluation, hygiene stamping, declare hoisting, and fixed-point expansion.

import fs from "node:fs";
import path from "node:path";
import { SpsError } from "./errors.mjs";
import { cloneToken, cloneTokens, lex, stampMarks, tokensToText } from "./lexer.mjs";
import { matchPattern, parsePatternAtoms, skipNewlines } from "./pattern.mjs";
import {
  createComptimeSandbox,
  rewriteIntrinsicsForSandbox,
  valueToTemplateTokens,
} from "./sandbox.mjs";

const PHASE0_INTRINSICS = new Map([
  ["__fn", "function"],
  ["__class", "class"],
  ["__const", "const"],
  ["__let", "let"],
  ["__if", "if"],
  ["__for", "for"],
]);

const STMT_BLOCKED_AFTER_TRIGGER = new Set([
  "(", ".", "[", "=", ":", ";", ",", "?", "+", "-", "*", "/", "%", "**",
  "==", "!=", "===", "!==", "<", "<=", ">", ">=", "&&", "||", "??",
  "&", "|", "^", "<<", ">>", ">>>", "+=", "-=", "*=", "/=", "%=",
  "&=", "|=", "^=", "&&=", "||=", "??=", "=>", "++", "--", "?.",
]);

const EXPR_BLOCKED_AFTER_TRIGGER = new Set([
  ".", "=", ";", ",", ")", "]", "}", ":",
]);

const JS_BIN_PREC = new Map([
  ["=", 0.5], ["+=", 0.5], ["-=", 0.5], ["*=", 0.5], ["/=", 0.5], ["%=", 0.5],
  ["**=", 0.5], ["<<=", 0.5], [">>=", 0.5], [">>>=", 0.5], ["&=", 0.5], ["|=", 0.5],
  ["^=", 0.5], ["&&=", 0.5], ["||=", 0.5], ["??=", 0.5],
  ["||", 1.5], ["??", 1.5],
  ["&&", 2.5],
  ["|", 3.2], ["^", 3.5], ["&", 3.8],
  ["==", 4.5], ["!=", 4.5], ["===", 4.5], ["!==", 4.5],
  ["<", 5.5], ["<=", 5.5], [">", 5.5], [">=", 5.5], ["in", 5.5], ["instanceof", 5.5],
  ["<<", 6.5], [">>", 6.5], [">>>", 6.5],
  ["+", 7.5], ["-", 7.5],
  ["*", 8.5], ["/", 8.5], ["%", 8.5],
  ["**", 9.5],
]);

const JS_UNARY_WORDS = new Set(["typeof", "void", "delete", "await", "new", "throw", "yield"]);
const JS_UNARY_PUNCT = new Set(["!", "~", "+", "-", "++", "--", "..."]);

class SyntaxEnv {
  /** @param {SyntaxEnv | null} parent */
  constructor(parent = null) {
    this.parent = parent;
    this.stmt = new Map();
    this.expr = new Map();
    this.infix = new Map();
    this.postfix = new Map();
  }

  defineStmt(name, def) {
    if (this.stmt.has(name)) {
      throw new SpsError("E102", `duplicate macro definition '${name}' in the same scope`, def.defSpan, [], this.stmt.get(name).defSpan);
    }
    this.stmt.set(name, def);
  }

  defineExpr(name, def) {
    if (this.expr.has(name)) {
      throw new SpsError("E102", `duplicate expr macro definition '${name}' in the same scope`, def.defSpan, [], this.expr.get(name).defSpan);
    }
    this.expr.set(name, def);
  }

  defineInfix(op, def) {
    if (this.infix.has(op)) {
      throw new SpsError("E102", `duplicate infix operator '${op}' in the same scope`, def.defSpan, [], this.infix.get(op).defSpan);
    }
    this.infix.set(op, def);
  }

  definePostfix(op, def) {
    if (this.postfix.has(op)) {
      throw new SpsError("E102", `duplicate postfix operator '${op}' in the same scope`, def.defSpan, [], this.postfix.get(op).defSpan);
    }
    this.postfix.set(op, def);
  }

  lookupStmt(name) {
    if (this.stmt.has(name)) return this.stmt.get(name);
    return this.parent ? this.parent.lookupStmt(name) : null;
  }

  lookupExpr(name) {
    if (this.expr.has(name)) return this.expr.get(name);
    return this.parent ? this.parent.lookupExpr(name) : null;
  }

  hasAnyCustomOps() {
    if (this.infix.size > 0 || this.postfix.size > 0 || this.expr.size > 0) return true;
    return this.parent ? this.parent.hasAnyCustomOps() : false;
  }

  allInfixOps() {
    const map = this.parent ? this.parent.allInfixOps() : new Map();
    for (const [k, v] of this.infix) map.set(k, v);
    return map;
  }

  allPostfixOps() {
    const map = this.parent ? this.parent.allPostfixOps() : new Map();
    for (const [k, v] of this.postfix) map.set(k, v);
    return map;
  }
}

export class CompilerState {
  constructor(config = {}) {
    this.nextFileId = 0;
    this.nextMarkId = 1;
    this.files = new Map();       // fileId -> { file, source }
    this.fileByPath = new Map();  // absPath -> fileId
    this.moduleCache = new Map(); // absPath -> { exportedMacros, result }
    this.loadingStack = new Set();
    this.warnings = [];
    this.baseConfig = {
      maxDepth: config.maxDepth ?? 64,
      erasable: config.erasable ?? true,
      comptimeTimeoutMs: config.comptimeTimeoutMs ?? 100,
    };
  }

  registerFile(filePath, source) {
    const abs = path.resolve(filePath);
    if (this.fileByPath.has(abs)) {
      return this.fileByPath.get(abs);
    }
    const id = this.nextFileId++;
    this.files.set(id, { file: filePath, absPath: abs, source });
    this.fileByPath.set(abs, id);
    return id;
  }

  allocMark() {
    return this.nextMarkId++;
  }
}

function collectUsedIdents(tokens, out = new Set()) {
  for (const t of tokens) {
    if (t.kind === "Ident") out.add(t.slice);
    if (t.kind === "Group" && t.inner) collectUsedIdents(t.inner, out);
  }
  return out;
}

/**
 * Compile a single module source string with optional file path for resolving `import meta`.
 */
export function expandModule(source, filePath = "<input>", state = new CompilerState()) {
  const absPath = filePath.startsWith("<") ? filePath : path.resolve(filePath);
  const fileId = state.registerFile(filePath, source);
  const config = { ...state.baseConfig };
  const tokens = lex(source, fileId);
  const usedIdents = collectUsedIdents(tokens);
  const env = new SyntaxEnv(null);
  const exportedMacros = new Map(); // name -> { kind, def }
  const hoistedDeclares = [];
  const hoistedSet = new Set();

  const ctx = {
    state,
    fileId,
    absPath,
    config,
    usedIdents,
    exportedMacros,
    hoistedDeclares,
    hoistedSet,
    isTopLevel: true,
    loadModule(specifier, fromSpan) {
      if (absPath.startsWith("<")) {
        throw new SpsError("E103", `cannot resolve import meta '${specifier}' from virtual input`, fromSpan);
      }
      let target = path.resolve(path.dirname(absPath), specifier);
      if (!fs.existsSync(target) && fs.existsSync(target + ".sps")) {
        target = target + ".sps";
      }
      if (!fs.existsSync(target)) {
        throw new SpsError("E103", `cannot find macro module '${specifier}'`, fromSpan);
      }
      if (state.loadingStack.has(target)) {
        throw new SpsError("E104", `cyclic import meta dependency involving '${specifier}'`, fromSpan);
      }
      if (state.moduleCache.has(target)) {
        return state.moduleCache.get(target);
      }
      const targetSrc = fs.readFileSync(target, "utf8");
      state.loadingStack.add(target);
      try {
        const res = expandModule(targetSrc, target, state);
        state.moduleCache.set(target, res);
        return res;
      } finally {
        state.loadingStack.delete(target);
      }
    },
  };

  if (!absPath.startsWith("<")) state.loadingStack.add(absPath);
  let expanded;
  try {
    expanded = expandStream(tokens, env, 0, [], true, ctx);
    verifyNoUnexpandedDirectives(expanded, ctx);
  } finally {
    if (!absPath.startsWith("<")) state.loadingStack.delete(absPath);
  }

  return {
    fileId,
    filePath,
    source,
    config,
    tokens: expanded,
    hoistedDeclares,
    exportedMacros,
    warnings: state.warnings,
    state,
  };
}

function verifyNoUnexpandedDirectives(tokens, ctx) {
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.kind === "Group" && t.inner) {
      verifyNoUnexpandedDirectives(t.inner, ctx);
      continue;
    }
    if (t.kind === "Punct" && t.slice === "#" && !t.escapedHash && tokens[i + 1]?.kind === "Ident") {
      const name = tokens[i + 1].slice;
      if (PHASE0_INTRINSICS.has(name) || name === "stringify" || name === "concat" || name === "literal" || name === "error" || name === "warn" || name === "mods") {
        throw new SpsError("E402", `unexpanded macro intrinsic '#${name}' left in output`, t.span);
      }
    }
  }
}

/**
 * Check if `tokens[idx]` starts a contiguous custom operator matching `opSlice`.
 */
function matchOpAt(tokens, idx, opSlice) {
  if (idx >= tokens.length) return null;
  const first = tokens[idx];
  if (first.kind === "Eof" || first.kind === "Newline" || first.kind === "Group") return null;
  if (first.slice === opSlice) {
    return { nextIdx: idx + 1, tokens: [first] };
  }
  if (first.kind !== "Punct" || !opSlice.startsWith(first.slice)) return null;
  let combined = first.slice;
  const matched = [first];
  let j = idx + 1;
  while (j < tokens.length && combined.length < opSlice.length) {
    const next = tokens[j];
    if (next.kind !== "Punct") return null;
    // Require contiguous tokens (no trivia or line gap between operator characters)
    if (next.leadingTrivia && next.leadingTrivia.length > 0) return null;
    if (next.span && matched[matched.length - 1].span && next.span.start !== matched[matched.length - 1].span.end) {
      return null;
    }
    combined += next.slice;
    matched.push(next);
    j++;
    if (combined === opSlice) {
      return { nextIdx: j, tokens: matched };
    }
    if (!opSlice.startsWith(combined)) return null;
  }
  return null;
}

function findBestCustomOp(tokens, idx, opMap) {
  if (!opMap || opMap.size === 0) return null;
  let best = null;
  for (const [op, def] of opMap) {
    const m = matchOpAt(tokens, idx, op);
    if (m) {
      if (!best || op.length > best.op.length) {
        best = { op, def, nextIdx: m.nextIdx, tokens: m.tokens };
      }
    }
  }
  return best;
}

function expandStream(tokens, env, depth, trace, isTopLevel, ctx) {
  if (depth > ctx.config.maxDepth) {
    throw new SpsError("E401", `macro recursion limit (${ctx.config.maxDepth}) exceeded`, tokens[0]?.span, trace);
  }

  const out = [];
  let i = 0;

  while (i < tokens.length) {
    const t = tokens[i];

    // Preserve trivia/newlines
    if (t.kind === "Newline") {
      out.push(t);
      i++;
      continue;
    }
    if (t.kind === "Eof") {
      out.push(t);
      break;
    }

    // Check #pragma meta(...)
    if (
      t.kind === "Punct" &&
      t.slice === "#" &&
      tokens[i + 1]?.kind === "Ident" &&
      tokens[i + 1].slice === "pragma" &&
      tokens[i + 2]?.kind === "Ident" &&
      tokens[i + 2].slice === "meta" &&
      tokens[i + 3]?.kind === "Group" &&
      tokens[i + 3].delim === "("
    ) {
      parsePragma(tokens[i + 3].inner ?? [], ctx, t.span);
      i += 4;
      if (tokens[i]?.kind === "Punct" && tokens[i].slice === ";") i++;
      continue;
    }

    // Check import meta { ... } from "...";
    if (
      isTopLevel &&
      t.kind === "Ident" &&
      t.slice === "import" &&
      tokens[i + 1]?.kind === "Ident" &&
      tokens[i + 1].slice === "meta" &&
      tokens[i + 2]?.kind === "Group" &&
      tokens[i + 2].delim === "{"
    ) {
      const fromIdx = skipNewlines(tokens, i + 3);
      if (tokens[fromIdx]?.kind !== "Ident" || tokens[fromIdx].slice !== "from" || tokens[fromIdx + 1]?.kind !== "String") {
        throw new SpsError("E101", "expected `from \"...\"` in import meta declaration", t.span);
      }
      const spec = JSON.parse(tokens[fromIdx + 1].slice);
      const items = parseImportItems(tokens[i + 2].inner ?? [], t.span);
      const mod = ctx.loadModule(spec, tokens[fromIdx + 1].span);
      for (const { imported, local } of items) {
        const entry = mod.exportedMacros.get(imported);
        if (!entry) {
          throw new SpsError("E103", `macro '${imported}' is not exported by '${spec}'`, tokens[i + 2].span);
        }
        registerMacroEntry(env, entry.kind, local, entry.def);
      }
      i = fromIdx + 2;
      if (tokens[i]?.kind === "Punct" && tokens[i].slice === ";") i++;
      continue;
    }

    // Check export meta ...
    if (
      t.kind === "Ident" &&
      t.slice === "export" &&
      tokens[i + 1]?.kind === "Ident" &&
      tokens[i + 1].slice === "meta"
    ) {
      if (!isTopLevel) {
        throw new SpsError("E106", "'export meta' is only allowed at module top level", t.span);
      }
      if (tokens[i + 2]?.kind === "Group" && tokens[i + 2].delim === "{") {
        const items = parseImportItems(tokens[i + 2].inner ?? [], t.span);
        let nextI = i + 3;
        const fromIdx = skipNewlines(tokens, nextI);
        if (tokens[fromIdx]?.kind === "Ident" && tokens[fromIdx].slice === "from" && tokens[fromIdx + 1]?.kind === "String") {
          const spec = JSON.parse(tokens[fromIdx + 1].slice);
          const mod = ctx.loadModule(spec, tokens[fromIdx + 1].span);
          for (const { imported, local } of items) {
            const entry = mod.exportedMacros.get(imported);
            if (!entry) throw new SpsError("E103", `macro '${imported}' is not exported by '${spec}'`, t.span);
            registerMacroEntry(env, entry.kind, local, entry.def);
            ctx.exportedMacros.set(local, { kind: entry.kind, def: entry.def });
          }
          nextI = fromIdx + 2;
        } else {
          for (const { imported, local } of items) {
            const entry = findLocalMacro(env, imported);
            if (!entry) throw new SpsError("E103", `macro '${imported}' is not defined in this scope`, t.span);
            ctx.exportedMacros.set(local, entry);
          }
        }
        if (tokens[nextI]?.kind === "Punct" && tokens[nextI].slice === ";") nextI++;
        i = nextI;
        continue;
      }
      const { def, kind, name, nextIdx } = parseMetaDecl(tokens, i + 1);
      registerMacroEntry(env, kind, name, def);
      ctx.exportedMacros.set(name, { kind, def });
      i = nextIdx;
      continue;
    }

    // Check plain `meta ...` declaration (only when followed by valid macro header)
    if (t.kind === "Ident" && t.slice === "meta" && looksLikeMetaDecl(tokens, i)) {
      const { def, kind, name, nextIdx } = parseMetaDecl(tokens, i);
      registerMacroEntry(env, kind, name, def);
      i = nextIdx;
      continue;
    }

    // Leading modifiers (`export`, `async`) before a statement macro trigger (only valid at statement start!)
    let modExport = false;
    let modAsync = false;
    let kwIdx = i;
    let modLeadingTrivia = null;
    const atStmtStart = isStandaloneBlockPosition(out);
    if (atStmtStart) {
      while (kwIdx < tokens.length) {
        const mt = tokens[kwIdx];
        if (mt.kind === "Ident" && mt.slice === "export" && !modExport) {
          modExport = true;
          if (!modLeadingTrivia) modLeadingTrivia = mt.leadingTrivia;
          kwIdx++;
          continue;
        }
        if (mt.kind === "Ident" && mt.slice === "async" && !modAsync) {
          modAsync = true;
          if (!modLeadingTrivia) modLeadingTrivia = mt.leadingTrivia;
          kwIdx++;
          continue;
        }
        break;
      }
    }

    const kw = tokens[kwIdx];
    const hasMods = modExport || modAsync;
    if (
      atStmtStart &&
      kw &&
      kw.kind === "Ident" &&
      !kw.rawPhase0 &&
      env.lookupStmt(kw.slice) &&
      canTriggerStmtMacro(tokens, kwIdx)
    ) {
      if (modExport && !isTopLevel) {
        throw new SpsError("E106", "'export' modifier cannot be forwarded inside a non-top-level block", tokens[i].span);
      }
      const def = env.lookupStmt(kw.slice);
      const matchRes = matchPattern(def.pattern, tokens, kwIdx + 1);
      if (!matchRes.ok) {
        throw new SpsError("E201", `macro '${kw.slice}' failed to match pattern: ${matchRes.reason}`, matchRes.atSpan ?? kw.span, trace, def.defSpan);
      }
      const expandedToks = invokeMacro(
        def,
        matchRes.bindings,
        { export: modExport, async: modAsync },
        kw.span,
        depth,
        trace,
        ctx
      );
      if (modLeadingTrivia && expandedToks.length > 0 && (!expandedToks[0].leadingTrivia || expandedToks[0].leadingTrivia.length === 0)) {
        expandedToks[0].leadingTrivia = modLeadingTrivia;
      } else if (kw.leadingTrivia && expandedToks.length > 0 && (!expandedToks[0].leadingTrivia || expandedToks[0].leadingTrivia.length === 0)) {
        expandedToks[0].leadingTrivia = kw.leadingTrivia;
      }
      // Consume optional trailing semicolon after statement macro call ONLY if macro expansion ends with `;` or is a declaration/empty
      let afterIdx = matchRes.nextIdx;
      const reExpanded = expandStream(expandedToks, env, depth + 1, [...trace, { name: kw.slice, callSpan: kw.span, defSpan: def.defSpan }], isTopLevel, ctx);
      const lastSig = [...reExpanded].reverse().find((x) => x.kind !== "Newline" && x.kind !== "Eof");
      if (tokens[afterIdx]?.kind === "Punct" && tokens[afterIdx].slice === ";") {
        if (!lastSig || (lastSig.kind === "Punct" && lastSig.slice === ";")) {
          afterIdx++;
        }
      }
      out.push(...reExpanded);
      i = afterIdx;
      continue;
    }

    // If modifiers were present and didn't trigger a macro, fall through normally at `i`
    void hasMods;

    // Statement-level standalone block `{ ... }` pushes child SyntaxEnv
    if (t.kind === "Group" && t.delim === "{" && isStandaloneBlockPosition(out)) {
      const childEnv = new SyntaxEnv(env);
      const inner = expandStream(t.inner ?? [], childEnv, depth, trace, false, ctx);
      out.push({ ...t, inner });
      i++;
      continue;
    }

    // Check if we're at a `const`/`let`/`var` initializer, `return`, `throw`, or general statement
    // where custom expression macros (`match`, `fib`, `|>`, `**>`, `!?`) should be rewritten!
    if (t.kind === "Group") {
      const inner = expandGroupInner(t, env, depth, trace, ctx);
      out.push({ ...t, inner });
      i++;
      continue;
    }

    // If this token starts an expression segment containing any active expr macro or custom op, rewrite via Pratt parser
    if (env.hasAnyCustomOps() && canStartExprSegment(t, out)) {
      const next = rewriteExprAt(tokens, i, env, depth, trace, ctx);
      if (next.changed) {
        out.push(...next.tokens);
        i = next.nextIdx;
        continue;
      }
    }

    out.push(t);
    i++;
  }

  return out;
}

function isStandaloneBlockPosition(prevOut) {
  for (let i = prevOut.length - 1; i >= 0; i--) {
    const p = prevOut[i];
    if (p.kind === "Newline") continue;
    if (p.kind === "Punct" && (p.slice === ";" || p.slice === "}")) return true;
    if (p.kind === "Group" && p.delim === "{") return true;
    if (p.kind === "Ident" && (p.slice === "else" || p.slice === "do" || p.slice === "try" || p.slice === "finally")) return true;
    if (p.kind === "Group" && p.delim === ")") return false; // likely function body/if/for header, still gets child env via expandGroupInner
    return false;
  }
  return true;
}

function canStartExprSegment(t, prevOut) {
  if (t.kind === "Punct" && (t.slice === ";" || t.slice === "," || t.slice === ":")) return false;
  if (t.kind === "Ident" && (t.slice === "interface" || t.slice === "type" || t.slice === "import" || t.slice === "export" || t.slice === "function" || t.slice === "class")) return false;
  const last = [...prevOut].reverse().find((x) => x.kind !== "Newline");
  if (!last) return true;
  if (prevOut[prevOut.length - 1]?.kind === "Newline" && !(t.kind === "Punct" && JS_BIN_PREC.has(t.slice)) && t.slice !== "in" && t.slice !== "instanceof") return true;
  if (last.kind === "Punct" && (last.slice === "=" || last.slice === "(" || last.slice === "[" || last.slice === "," || last.slice === ";" || last.slice === ":" || last.slice === "=>" || last.slice === "?")) return true;
  if (last.kind === "Ident" && (last.slice === "return" || last.slice === "throw" || last.slice === "yield" || last.slice === "await" || last.slice === "case" || last.slice === "of" || last.slice === "in")) return true;
  return false;
}

function expandGroupInner(groupTok, env, depth, trace, ctx) {
  const inner = groupTok.inner ?? [];
  if (groupTok.delim === "{") {
    const childEnv = new SyntaxEnv(env);
    return expandStream(inner, childEnv, depth, trace, false, ctx);
  }
  // Inside `(...)` or `[...]`, expand nested groups and expressions with custom ops
  const out = [];
  let i = 0;
  while (i < inner.length) {
    const t = inner[i];
    if (t.kind === "Newline" || t.kind === "Eof") {
      out.push(t);
      i++;
      continue;
    }
    if (env.hasAnyCustomOps() && !(t.kind === "Punct" && (t.slice === "," || t.slice === ";" || t.slice === ":"))) {
      const rw = rewriteExprAt(inner, i, env, depth, trace, ctx);
      if (rw.changed) {
        out.push(...rw.tokens);
        i = rw.nextIdx;
        continue;
      }
    }
    if (t.kind === "Group") {
      out.push({ ...t, inner: expandGroupInner(t, env, depth, trace, ctx) });
      i++;
      continue;
    }
    out.push(t);
    i++;
  }
  return out;
}

/**
 * Pratt / precedence-climbing expression rewriter for `meta expr`, `infixl`, `infixr`, and `postfix`.
 */
function rewriteExprAt(tokens, startIdx, env, depth, trace, ctx) {
  const infixOps = env.allInfixOps();
  const postfixOps = env.allPostfixOps();
  let changed = false;

  function parseExpr(pos, minPrec) {
    let left = parseUnaryAndPrimary(pos);
    if (!left) return null;

    while (left.nextIdx < tokens.length) {
      let cur = left.nextIdx;
      const curTok = tokens[cur];
      if (!curTok || curTok.kind === "Eof" || curTok.kind === "Newline") break;
      if (curTok.kind === "Punct" && (curTok.slice === ";" || curTok.slice === "," || curTok.slice === ":" || curTok.slice === "=>")) break;

      // Postfix custom operator
      const post = findBestCustomOp(tokens, cur, postfixOps);
      if (post && post.def.prec >= minPrec) {
        changed = true;
        const expanded = invokeMacro(
          post.def,
          { [post.def.lhsName]: { isRep: false, tokens: left.tokens } },
          { export: false, async: false },
          post.tokens[0].span,
          depth,
          trace,
          ctx
        );
        const re = expandExprTokens(expanded, env, depth + 1, [...trace, { name: `postfix ${post.op}`, callSpan: post.tokens[0].span, defSpan: post.def.defSpan }], ctx);
        left = { tokens: re, nextIdx: post.nextIdx };
        continue;
      }

      // Custom infix operator
      const inf = findBestCustomOp(tokens, cur, infixOps);
      if (inf) {
        const prec = inf.def.prec;
        if (prec < minPrec) break;
        const nextMin = inf.def.assoc === "left" ? prec + 0.001 : prec;
        const right = parseExpr(skipNewlines(tokens, inf.nextIdx), nextMin);
        if (!right) break;
        changed = true;
        const expanded = invokeMacro(
          inf.def,
          {
            [inf.def.lhsName]: { isRep: false, tokens: left.tokens },
            [inf.def.rhsName]: { isRep: false, tokens: right.tokens },
          },
          { export: false, async: false },
          inf.tokens[0].span,
          depth,
          trace,
          ctx
        );
        const re = expandExprTokens(expanded, env, depth + 1, [...trace, { name: `infix ${inf.op}`, callSpan: inf.tokens[0].span, defSpan: inf.def.defSpan }], ctx);
        left = { tokens: re, nextIdx: right.nextIdx };
        continue;
      }

      // Standard JS binary operator
      const jsPrec = JS_BIN_PREC.get(curTok.slice);
      if (jsPrec !== undefined && (curTok.kind === "Punct" || curTok.slice === "in" || curTok.slice === "instanceof")) {
        if (jsPrec < minPrec) break;
        const isRight = curTok.slice === "**" || curTok.slice.endsWith("=");
        const nextMin = isRight ? jsPrec : jsPrec + 0.001;
        const right = parseExpr(skipNewlines(tokens, cur + 1), nextMin);
        if (!right) break;
        left = {
          tokens: [...left.tokens, curTok, ...right.tokens],
          nextIdx: right.nextIdx,
        };
        continue;
      }

      break;
    }

    return left;
  }

  function parseUnaryAndPrimary(pos) {
    const t = tokens[pos];
    if (!t || t.kind === "Eof" || t.kind === "Newline") return null;

    // Prefix unary operator
    if ((t.kind === "Punct" && JS_UNARY_PUNCT.has(t.slice)) || (t.kind === "Ident" && JS_UNARY_WORDS.has(t.slice))) {
      // Wait: if `pos` is a custom `meta expr` macro with same name, handled below
      const inner = parseUnaryAndPrimary(skipNewlines(tokens, pos + 1));
      if (!inner) return { tokens: [t], nextIdx: pos + 1 };
      return { tokens: [t, ...inner.tokens], nextIdx: inner.nextIdx };
    }

    // Prefix `meta expr` macro (e.g. `match (2) { ... }`, `fib 10`)
    if (t.kind === "Ident" && !t.rawPhase0 && env.lookupExpr(t.slice)) {
      const prev = pos > 0 ? tokens[pos - 1] : null;
      const precededByDot = prev && prev.kind === "Punct" && (prev.slice === "." || prev.slice === "?.");
      const next = tokens[pos + 1];
      const blockedAfter = next && next.kind === "Punct" && EXPR_BLOCKED_AFTER_TRIGGER.has(next.slice);
      if (!precededByDot && !blockedAfter) {
        const def = env.lookupExpr(t.slice);
        const matchRes = matchPattern(def.pattern, tokens, pos + 1);
        if (matchRes.ok) {
          changed = true;
          const expanded = invokeMacro(
            def,
            matchRes.bindings,
            { export: false, async: false },
            t.span,
            depth,
            trace,
            ctx
          );
          const re = expandExprTokens(expanded, env, depth + 1, [...trace, { name: t.slice, callSpan: t.span, defSpan: def.defSpan }], ctx);
          return consumePostfixPrimary(re, matchRes.nextIdx);
        }
        // Spec 4.3: if followed by `(...)` with no trailing macro tokens (e.g. `match("ok")`), fall back to normal call!
      }
    }

    // Normal primary atom
    let atomTok = t;
    if (t.kind === "Group") {
      atomTok = { ...t, inner: expandGroupInner(t, env, depth, trace, ctx) };
    }
    return consumePostfixPrimary([atomTok], pos + 1);
  }

  function consumePostfixPrimary(baseTokens, pos) {
    const toks = [...baseTokens];
    let cur = pos;
    while (cur < tokens.length) {
      const t = tokens[cur];
      if (!t || t.kind === "Eof" || t.kind === "Newline") break;
      // Member access `.id`, `?.id`, call `(...)`, indexing `[...]`
      if (t.kind === "Punct" && (t.slice === "." || t.slice === "?.")) {
        toks.push(t);
        cur++;
        if (tokens[cur]) {
          const nt = tokens[cur];
          toks.push(nt.kind === "Group" ? { ...nt, inner: expandGroupInner(nt, env, depth, trace, ctx) } : nt);
          cur++;
        }
        continue;
      }
      if (t.kind === "Group" && (t.delim === "(" || t.delim === "[")) {
        toks.push({ ...t, inner: expandGroupInner(t, env, depth, trace, ctx) });
        cur++;
        continue;
      }
      // Standard postfix `++`/`--` (unless custom postfix op matches!)
      if (t.kind === "Punct" && (t.slice === "++" || t.slice === "--") && !findBestCustomOp(tokens, cur, postfixOps)) {
        toks.push(t);
        cur++;
        continue;
      }
      break;
    }
    return { tokens: toks, nextIdx: cur };
  }

  const res = parseExpr(startIdx, 0);
  if (!res || !changed) return { changed: false, tokens: [], nextIdx: startIdx };
  // Preserve leading trivia of start token if lost
  const orig = tokens[startIdx];
  if (orig?.leadingTrivia?.length > 0 && res.tokens.length > 0 && (!res.tokens[0].leadingTrivia || res.tokens[0].leadingTrivia.length === 0)) {
    res.tokens[0] = { ...res.tokens[0], leadingTrivia: orig.leadingTrivia };
  }
  return { changed: true, tokens: res.tokens, nextIdx: res.nextIdx };
}

function expandExprTokens(tokens, env, depth, trace, ctx) {
  return expandStream(tokens, env, depth, trace, false, ctx);
}

function canTriggerStmtMacro(tokens, kwIdx) {
  const next = tokens[kwIdx + 1];
  if (!next || next.kind === "Eof" || next.kind === "Newline") return false;
  if (next.kind === "Punct" && STMT_BLOCKED_AFTER_TRIGGER.has(next.slice)) return false;
  return true;
}

function looksLikeMetaDecl(tokens, i) {
  const n1 = tokens[i + 1];
  if (!n1 || n1.kind === "Eof" || n1.kind === "Newline") return false;
  if (n1.kind === "Ident" && (n1.slice === "instanceof" || n1.slice === "in")) return false;
  if (n1.kind === "Punct" && STMT_BLOCKED_AFTER_TRIGGER.has(n1.slice)) return false;
  let j = i + 1;
  while (j < tokens.length) {
    const t = tokens[j];
    if (t.kind === "Group" && t.delim === "{") return true;
    if (t.kind === "Newline") {
      const nxt = skipNewlines(tokens, j);
      if (tokens[nxt]?.kind === "Group" && tokens[nxt].delim === "{") { j = nxt; continue; }
      return false;
    }
    if (t.kind === "Punct" && t.slice === ";") return false;
    if (t.kind === "Eof") return false;
    j++;
  }
  return false;
}

function parseMetaDecl(tokens, startIdx) {
  const defSpan = tokens[startIdx].span;
  let i = skipNewlines(tokens, startIdx + 1);
  const first = tokens[i];
  if (!first || first.kind !== "Ident") {
    throw new SpsError("E101", "expected macro name or kind after 'meta'", defSpan);
  }

  // `meta infixl|infixr <prec> $lhs:expr <op> $rhs:expr { body }`
  if (first.slice === "infixl" || first.slice === "infixr") {
    const assoc = first.slice === "infixl" ? "left" : "right";
    const precTok = tokens[i + 1];
    const prec = precTok?.kind === "Number" ? Number(precTok.slice) : NaN;
    if (!Number.isInteger(prec) || prec < 1 || prec > 10) {
      throw new SpsError("E101", "infix precedence must be an integer between 1 and 10", precTok?.span ?? defSpan);
    }
    const lhs = parseTypedExprCapture(tokens, i + 2, defSpan);
    let opIdx = lhs.nextIdx;
    const opParts = [];
    while (opIdx < tokens.length) {
      const t = tokens[opIdx];
      if (t.kind === "Ident" && t.slice.startsWith("$")) break;
      if (t.kind === "Group" || t.kind === "Eof") break;
      opParts.push(t.slice);
      opIdx++;
    }
    if (opParts.length === 0) {
      throw new SpsError("E101", "expected operator token in infix macro declaration", defSpan);
    }
    const op = opParts.join("");
    const rhs = parseTypedExprCapture(tokens, opIdx, defSpan);
    const bodyIdx = skipNewlines(tokens, rhs.nextIdx);
    const bodyTok = tokens[bodyIdx];
    if (!bodyTok || bodyTok.kind !== "Group" || bodyTok.delim !== "{") {
      throw new SpsError("E101", "expected template body '{ ... }' in infix macro declaration", bodyTok?.span ?? defSpan);
    }
    return {
      kind: "infix",
      name: op,
      def: { kind: "infix", op, assoc, prec, lhsName: lhs.name, rhsName: rhs.name, template: bodyTok.inner ?? [], defSpan },
      nextIdx: bodyIdx + 1,
    };
  }

  // `meta postfix <prec> $lhs:expr <op> { body }`
  if (first.slice === "postfix") {
    const precTok = tokens[i + 1];
    const prec = precTok?.kind === "Number" ? Number(precTok.slice) : NaN;
    if (!Number.isInteger(prec) || prec < 1 || prec > 10) {
      throw new SpsError("E101", "postfix precedence must be an integer between 1 and 10", precTok?.span ?? defSpan);
    }
    const lhs = parseTypedExprCapture(tokens, i + 2, defSpan);
    let opIdx = lhs.nextIdx;
    const opParts = [];
    while (opIdx < tokens.length) {
      const t = tokens[opIdx];
      if (t.kind === "Group" && t.delim === "{") break;
      if (t.kind === "Eof") break;
      opParts.push(t.slice);
      opIdx++;
    }
    if (opParts.length === 0) {
      throw new SpsError("E101", "expected operator token in postfix macro declaration", defSpan);
    }
    const op = opParts.join("");
    const bodyTok = tokens[opIdx];
    if (!bodyTok || bodyTok.kind !== "Group" || bodyTok.delim !== "{") {
      throw new SpsError("E101", "expected template body '{ ... }' in postfix macro declaration", bodyTok?.span ?? defSpan);
    }
    return {
      kind: "postfix",
      name: op,
      def: { kind: "postfix", op, prec, lhsName: lhs.name, template: bodyTok.inner ?? [], defSpan },
      nextIdx: opIdx + 1,
    };
  }

  // `meta (stmt|expr)? <trigger> PatternAtom* { body }`
  let kind = "stmt";
  let triggerIdx = i;
  if ((first.slice === "stmt" || first.slice === "expr") && tokens[i + 1]?.kind === "Ident") {
    kind = first.slice;
    triggerIdx = i + 1;
  }
  const triggerTok = tokens[triggerIdx];
  if (!triggerTok || triggerTok.kind !== "Ident") {
    throw new SpsError("E101", "expected macro trigger identifier", defSpan);
  }

  // Collect pattern atoms up to the LAST top-level `{ ... }` before `;` / newline-statement-end
  let scan = triggerIdx + 1;
  let lastBlockIdx = -1;
  while (scan < tokens.length) {
    const t = tokens[scan];
    if (t.kind === "Group" && t.delim === "{") {
      lastBlockIdx = scan;
      // Only chain pattern-group `{ ... }` into template `{ ... }` on the same line (so `\n{ block }` after a macro decl stays a standalone block!)
      if (tokens[scan + 1]?.kind === "Group" && tokens[scan + 1].delim === "{") {
        scan = scan + 1;
        continue;
      }
      break;
    }
    if (t.kind === "Eof") break;
    scan++;
  }
  if (lastBlockIdx < 0) {
    throw new SpsError("E101", `macro '${triggerTok.slice}' is missing template body '{ ... }'`, defSpan);
  }

  const patternToks = tokens.slice(triggerIdx + 1, lastBlockIdx);
  const pattern = parsePatternAtoms(patternToks, defSpan);
  const template = tokens[lastBlockIdx].inner ?? [];

  return {
    kind,
    name: triggerTok.slice,
    def: { kind, name: triggerTok.slice, pattern, template, defSpan },
    nextIdx: lastBlockIdx + 1,
  };
}

function parseTypedExprCapture(tokens, idx, defSpan) {
  const nameTok = tokens[idx];
  const colon = tokens[idx + 1];
  const kindTok = tokens[idx + 2];
  if (
    !nameTok || nameTok.kind !== "Ident" || !nameTok.slice.startsWith("$") ||
    colon?.kind !== "Punct" || colon.slice !== ":" ||
    kindTok?.kind !== "Ident" || kindTok.slice !== "expr"
  ) {
    throw new SpsError("E101", "expected '$name:expr' capture in operator macro declaration", nameTok?.span ?? defSpan);
  }
  return { name: nameTok.slice.slice(1), nextIdx: idx + 3 };
}

function registerMacroEntry(env, kind, name, def) {
  if (kind === "stmt") env.defineStmt(name, def);
  else if (kind === "expr") env.defineExpr(name, def);
  else if (kind === "infix") env.defineInfix(name, def);
  else if (kind === "postfix") env.definePostfix(name, def);
}

function findLocalMacro(env, name) {
  if (env.stmt.has(name)) return { kind: "stmt", def: env.stmt.get(name) };
  if (env.expr.has(name)) return { kind: "expr", def: env.expr.get(name) };
  if (env.infix.has(name)) return { kind: "infix", def: env.infix.get(name) };
  if (env.postfix.has(name)) return { kind: "postfix", def: env.postfix.get(name) };
  return env.parent ? findLocalMacro(env.parent, name) : null;
}

function parsePragma(tokens, ctx, span) {
  let i = 0;
  while (i < tokens.length) {
    i = skipNewlines(tokens, i);
    if (i >= tokens.length) break;
    const key = tokens[i];
    const eq = tokens[i + 1];
    const val = tokens[i + 2];
    if (key?.kind !== "Ident" || eq?.slice !== "=" || !val) {
      throw new SpsError("E101", "invalid #pragma meta option", key?.span ?? span);
    }
    if (key.slice === "maxDepth" && val.kind === "Number") {
      ctx.config.maxDepth = Number(val.slice);
    } else if (key.slice === "comptimeTimeoutMs" && val.kind === "Number") {
      ctx.config.comptimeTimeoutMs = Number(val.slice);
    } else if (key.slice === "erasable" && (val.slice === "true" || val.slice === "false")) {
      ctx.config.erasable = val.slice === "true";
    } else {
      throw new SpsError("E101", `unknown #pragma meta option '${key.slice}'`, key.span);
    }
    i += 3;
    i = skipNewlines(tokens, i);
    if (tokens[i]?.slice === ",") i++;
  }
}

function parseImportItems(tokens, span) {
  const items = [];
  let i = 0;
  while (i < tokens.length) {
    i = skipNewlines(tokens, i);
    if (i >= tokens.length) break;
    const imp = tokens[i];
    let imported;
    if (imp.kind === "Ident") {
      imported = imp.slice;
      i++;
    } else if (imp.kind === "Punct" && imp.slice !== ",") {
      let op = imp.slice;
      let lastEnd = imp.span?.end;
      i++;
      while (
        i < tokens.length &&
        tokens[i].kind === "Punct" &&
        tokens[i].slice !== "," &&
        (!tokens[i].leadingTrivia || tokens[i].leadingTrivia.length === 0) &&
        (lastEnd === undefined || tokens[i].span?.start === lastEnd)
      ) {
        op += tokens[i].slice;
        lastEnd = tokens[i].span?.end;
        i++;
      }
      imported = op;
    } else {
      throw new SpsError("E101", "expected macro identifier or operator in import/export list", imp.span ?? span);
    }
    let local = imported;
    if (tokens[i]?.kind === "Ident" && tokens[i].slice === "as" && tokens[i + 1]?.kind === "Ident") {
      local = tokens[i + 1].slice;
      i += 2;
    }
    items.push({ imported, local });
    i = skipNewlines(tokens, i);
    if (tokens[i]?.slice === ",") i++;
  }
  return items;
}

/**
 * Invoke a macro definition with bound captures, running comptime, hygiene,
 * declare hoisting, repetition expansion, and $$ unescaping.
 */
function invokeMacro(def, bindings, mods, callSiteSpan, depth, trace, ctx) {
  const markId = ctx.state.allocMark();
  const nextTrace = [...trace, { name: def.name ?? def.op ?? "<op>", callSpan: callSiteSpan, defSpan: def.defSpan }];
  if (depth + 1 > ctx.config.maxDepth) {
    throw new SpsError("E401", `macro recursion limit (${ctx.config.maxDepth}) exceeded`, callSiteSpan, nextTrace, def.defSpan);
  }

  const sandbox = createComptimeSandbox({
    captures: bindings,
    mods,
    callSiteSpan,
    trace: nextTrace,
    warnings: ctx.state.warnings,
    timeoutMs: ctx.config.comptimeTimeoutMs,
  });

  const freshMap = new Map(); // baseName -> uniqueIdent

  function allocFresh(base) {
    let candidate = `__m_${base}_${markId}`;
    while (ctx.usedIdents.has(candidate)) {
      candidate += "_u";
    }
    ctx.usedIdents.add(candidate);
    freshMap.set(base, candidate);
    return candidate;
  }

  // First pass: execute `comptime { ... }` blocks and collect `fresh` binders & `declare { ... }` blocks
  // (leaving non-directive template tokens for the second pass with full `comptime` scope visibility)
  function collectDirectives(tmplTokens) {
    const body = [];
    let i = 0;
    while (i < tmplTokens.length) {
      const t = tmplTokens[i];
      if (t.kind === "Ident" && t.slice === "comptime" && tmplTokens[i + 1]?.kind === "Group" && tmplTokens[i + 1].delim === "{") {
        const code = rewriteIntrinsicsForSandbox(tmplTokens[i + 1].inner ?? [], sandbox.captureNames);
        sandbox.runBlock(code, t.span);
        i += 2;
        continue;
      }
      if (t.kind === "Ident" && t.slice === "fresh" && tmplTokens[i + 1]?.kind === "Ident" && tmplTokens[i + 1].slice.startsWith("$")) {
        allocFresh(tmplTokens[i + 1].slice.slice(1));
        i += 2;
        if (tmplTokens[i]?.kind === "Punct" && tmplTokens[i].slice === ";") i++;
        continue;
      }
      if (t.kind === "Ident" && t.slice === "declare" && tmplTokens[i + 1]?.kind === "Group" && tmplTokens[i + 1].delim === "{") {
        const expandedDecl = expandTemplate(tmplTokens[i + 1].inner ?? [], null);
        const normKey = tokensToText(expandedDecl);
        if (!ctx.hoistedSet.has(normKey)) {
          ctx.hoistedSet.add(normKey);
          ctx.hoistedDeclares.push(expandedDecl);
        }
        i += 2;
        continue;
      }
      body.push(t);
      i++;
    }
    return body;
  }

  function expandTemplate(tmplTokens, repIndex, inBacktick = false) {
    const out = [];
    let i = 0;

    while (i < tmplTokens.length) {
      const t = tmplTokens[i];

      // Template repetition `$( body ) sep? *`
      if (!inBacktick && t.kind === "Punct" && t.slice === "$" && tmplTokens[i + 1]?.kind === "Group" && tmplTokens[i + 1].delim === "(") {
        const repBody = tmplTokens[i + 1].inner ?? [];
        let j = i + 2;
        let sep = null;
        if (tmplTokens[j]?.kind === "Punct" && tmplTokens[j].slice === "*") {
          j++;
        } else if (tmplTokens[j] && tmplTokens[j + 1]?.kind === "Punct" && tmplTokens[j + 1].slice === "*") {
          sep = tmplTokens[j];
          j += 2;
        } else {
          // Not a template repetition — fall through
          out.push(t);
          i++;
          continue;
        }
        const repNames = findRepCapturesInTemplate(repBody, bindings);
        if (repNames.length === 0) {
          i = j;
          continue;
        }
        const len = bindings[repNames[0]].items.length;
        for (const rn of repNames) {
          if (bindings[rn].items.length !== len) {
            throw new SpsError("E204", `repetition length mismatch inside $(...)* (expected ${len}, '${rn}' has ${bindings[rn].items.length})`, t.span, nextTrace, def.defSpan);
          }
        }
        for (let idx = 0; idx < len; idx++) {
          if (idx > 0 && sep) {
            out.push({ ...cloneToken(sep), span: callSiteSpan, synthetic: true });
          }
          out.push(...expandTemplate(repBody, idx, false));
        }
        i = j;
        continue;
      }

      // Nested macro escaping: `$$` followed by `{` emits literal `$` + `{...}` WITHOUT evaluating outer `${...}`
      if (t.kind === "Punct" && t.slice === "$$") {
        const next = tmplTokens[i + 1];
        if (next?.kind === "Group" && next.delim === "{") {
          out.push({
            kind: "Punct",
            slice: "$",
            span: t.span,
            marks: new Set([markId]),
            leadingTrivia: t.leadingTrivia ?? [],
          });
          out.push({
            ...cloneToken(next),
            inner: expandTemplate(next.inner ?? [], repIndex, false),
          });
          i += 2;
          continue;
        }
        if (next?.kind === "Ident") {
          out.push({
            ...cloneToken(next),
            slice: "$" + next.slice,
            marks: new Set([markId]),
            leadingTrivia: t.leadingTrivia ?? [],
          });
          i += 2;
          continue;
        }
        out.push({
          kind: "Punct",
          slice: "$",
          span: t.span,
          marks: new Set([markId]),
          leadingTrivia: t.leadingTrivia ?? [],
        });
        i++;
        continue;
      }

      // Compile-time template interpolation `${ ... }` (only outside JS backtick template literals!)
      if (!inBacktick && t.kind === "Punct" && t.slice === "$" && tmplTokens[i + 1]?.kind === "Group" && tmplTokens[i + 1].delim === "{") {
        const exprCode = rewriteIntrinsicsForSandbox(tmplTokens[i + 1].inner ?? [], sandbox.captureNames);
        const val = sandbox.evalExpr(exprCode, t.span);
        const spliced = valueToTemplateTokens(val, callSiteSpan, nextTrace);
        out.push(...spliced);
        i += 2;
        continue;
      }

      // Phase-0 intrinsics (`#__fn`, `#__class`, etc.) — also handle glued forms like `#__fn$args$ret`
      if (t.kind === "Punct" && t.slice === "#" && !t.escapedHash && tmplTokens[i + 1]?.kind === "Ident") {
        const rawIdent = tmplTokens[i + 1].slice;
        const firstDollar = rawIdent.indexOf("$");
        const intrinsicName = firstDollar >= 0 ? rawIdent.slice(0, firstDollar) : rawIdent;
        if (PHASE0_INTRINSICS.has(intrinsicName)) {
          out.push({
            kind: "Ident",
            slice: PHASE0_INTRINSICS.get(intrinsicName),
            span: callSiteSpan,
            marks: new Set([markId]),
            leadingTrivia: t.leadingTrivia ?? [],
            rawPhase0: true,
          });
          if (firstDollar >= 0) {
            const tail = rawIdent.slice(firstDollar);
            const parts = splitGluedDollarIdent(tail);
            out.push(...expandTemplate(parts.map((p) => ({ ...cloneToken(tmplTokens[i + 1]), slice: p, leadingTrivia: [] })), repIndex, inBacktick));
          }
          i += 2;
          if (firstDollar >= 0 && tmplTokens[i]?.kind === "Punct" && tmplTokens[i].slice === "?") {
            i++;
          }
          continue;
        }
      }

      // Glued `$$` inside an identifier (e.g., `function$$args$$ret` inside `defVerbs`!)
      if (!inBacktick && t.kind === "Ident" && t.slice.includes("$$")) {
        const pieces = splitGluedDoubleDollar(t.slice);
        const reExpanded = pieces.map((piece, idx) => {
          const baseTok = { ...cloneToken(t), leadingTrivia: idx === 0 ? (t.leadingTrivia ?? []) : [] };
          if (piece.type === "escaped") {
            return { ...baseTok, slice: "$" + piece.value, marks: new Set([markId]) };
          }
          if (piece.type === "cap") {
            return expandTemplate([{ ...baseTok, slice: "$" + piece.value }], repIndex, inBacktick);
          }
          return { ...baseTok, slice: piece.value, marks: new Set([markId]) };
        }).flat();
        out.push(...reExpanded);
        i++;
        if (tmplTokens[i]?.kind === "Punct" && tmplTokens[i].slice === "?" && reExpanded.length > 0) {
          // Only preserve `?` if the last glued segment was escaped `$$ret` (for the inner macro!)
          if (pieces[pieces.length - 1]?.type !== "escaped") i++;
        }
        continue;
      }

      // Glued identifier containing `$capture` (e.g. `function$args$ret`!)
      if (!inBacktick && t.kind === "Ident" && t.slice.includes("$") && !t.slice.startsWith("$")) {
        const parts = splitGluedDollarIdent(t.slice);
        const hasKnownCap = parts.some((p) => p.startsWith("$") && (freshMap.has(p.slice(1)) || Object.prototype.hasOwnProperty.call(bindings, p.slice(1))));
        if (hasKnownCap) {
          const expandedParts = [];
          parts.forEach((p, idx) => {
            const subTok = { ...cloneToken(t), slice: p, leadingTrivia: idx === 0 ? (t.leadingTrivia ?? []) : [] };
            if (p.startsWith("$")) {
              expandedParts.push(...expandTemplate([subTok], repIndex, inBacktick));
            } else {
              expandedParts.push(subTok);
            }
          });
          out.push(...expandedParts);
          i++;
          if (tmplTokens[i]?.kind === "Punct" && tmplTokens[i].slice === "?") {
            i++;
          }
          continue;
        }
      }

      // Capture substitution `$name` (and glued `$name$other` and optional trailing `?` marker from `$ret?`)
      if (!inBacktick && t.kind === "Ident" && t.slice.startsWith("$") && t.slice.length > 1) {
        if (t.slice.indexOf("$", 1) > 0) {
          const parts = splitGluedDollarIdent(t.slice);
          const subToks = parts.map((p, idx) => ({ ...cloneToken(t), slice: p, leadingTrivia: idx === 0 ? (t.leadingTrivia ?? []) : [] }));
          out.push(...expandTemplate(subToks, repIndex, inBacktick));
          i++;
          if (tmplTokens[i]?.kind === "Punct" && tmplTokens[i].slice === "?") i++;
          continue;
        }
        const bare = t.slice.slice(1);
        if (freshMap.has(bare)) {
          out.push({
            kind: "Ident",
            slice: freshMap.get(bare),
            span: callSiteSpan,
            marks: new Set([markId]),
            leadingTrivia: t.leadingTrivia ?? [],
            freshBase: bare,
          });
          i++;
          continue;
        }
        if (Object.prototype.hasOwnProperty.call(bindings, bare)) {
          const b = bindings[bare];
          const srcToks = b.isRep
            ? (repIndex !== null && repIndex !== undefined ? b.items[repIndex] ?? [] : b.items.flat())
            : b.tokens;
          const cloned = cloneTokens(srcToks).map((ct) => ({ ...ct, fromCapture: true }));
          if (cloned.length > 0 && t.leadingTrivia?.length > 0 && (!cloned[0].leadingTrivia || cloned[0].leadingTrivia.length === 0)) {
            cloned[0].leadingTrivia = t.leadingTrivia;
          }
          out.push(...cloned);
          i++;
          // Consume optional `?` right after an optional capture reference like `$ret?`
          if (tmplTokens[i]?.kind === "Punct" && tmplTokens[i].slice === "?") {
            i++;
          }
          continue;
        }
      }

      // Nested Group — track backtick template literal expressions cleanly so runtime `${...}` stays intact!
      if (t.kind === "Group") {
        const isRuntimeTmplExpr = Boolean(t.isTemplateExpr);
        const childInBacktick = isRuntimeTmplExpr ? false : inBacktick;
        const innerExpanded = expandTemplate(t.inner ?? [], repIndex, childInBacktick);
        out.push({ ...cloneToken(t), inner: innerExpanded });
        i++;
        continue;
      }

      out.push(cloneToken(t));
      i++;
    }
    return out;
  }

  const filteredBody = collectDirectives(def.template);
  const expanded = expandTemplate(filteredBody, null, false);
  stampMarks(expanded, markId);
  return expanded;
}

function findRepCapturesInTemplate(tmplTokens, bindings, out = new Set()) {
  for (let i = 0; i < tmplTokens.length; i++) {
    const t = tmplTokens[i];
    if (t.kind === "Punct" && t.slice === "$$") {
      // Escaped `$$foo` belongs to the inner macro, not this repetition
      i++;
      continue;
    }
    if (t.kind === "Ident" && t.slice.startsWith("$") && t.slice.length > 1) {
      const bare = t.slice.slice(1);
      if (bindings[bare]?.isRep) out.add(bare);
    }
    if (t.kind === "Group" && t.inner) {
      findRepCapturesInTemplate(t.inner, bindings, out);
    }
  }
  return [...out];
}

function splitGluedDollarIdent(str) {
  const parts = [];
  let cur = "";
  for (let i = 0; i < str.length; i++) {
    if (str[i] === "$" && cur.length > 0) {
      parts.push(cur);
      cur = "$";
    } else {
      cur += str[i];
    }
  }
  if (cur.length > 0) parts.push(cur);
  return parts;
}

function splitGluedDoubleDollar(str) {
  const out = [];
  let i = 0;
  while (i < str.length) {
    if (str[i] === "$" && str[i + 1] === "$") {
      i += 2;
      let name = "";
      while (i < str.length && str[i] !== "$") {
        name += str[i++];
      }
      out.push({ type: "escaped", value: name });
      continue;
    }
    if (str[i] === "$") {
      i++;
      let name = "";
      while (i < str.length && str[i] !== "$") {
        name += str[i++];
      }
      out.push({ type: "cap", value: name });
      continue;
    }
    let lit = "";
    while (i < str.length && str[i] !== "$") {
      lit += str[i++];
    }
    out.push({ type: "lit", value: lit });
  }
  return out;
}

