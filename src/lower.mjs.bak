// Phase 2: TypeScript lowering, declare hoisting, Source Map v3 emission,
// erasable TS checks (E501..E504), and built-in erasable TS type-stripper for `sps run`.

import { SpsError, buildSourceMapV3 } from "./errors.mjs";
import { needsSpace } from "./lexer.mjs";

/**
 * Serialize expanded tokens + hoisted `declare` blocks into `.ts` text and Source Map v3.
 */
export function lowerToTypeScript(moduleResult, opts = {}) {
  const outFile = opts.outFile ?? moduleResult.filePath.replace(/\.sps$/i, ".ts");
  const checkErasable = opts.erasable ?? moduleResult.config.erasable;

  if (checkErasable) {
    validateErasableTs(moduleResult.tokens);
  }

  const parts = [];
  const mappings = [];
  const sourcesList = [];
  const fileIdToSrcIdx = new Map();

  let genLine = 0;
  let genCol = 0;

  function ensureSrcIdx(fileId) {
    if (fileId === undefined || fileId === null) return -1;
    if (fileIdToSrcIdx.has(fileId)) return fileIdToSrcIdx.get(fileId);
    const entry = moduleResult.state.files.get(fileId);
    if (!entry) return -1;
    const idx = sourcesList.length;
    sourcesList.push({ file: entry.file, source: entry.source });
    fileIdToSrcIdx.set(fileId, idx);
    return idx;
  }

  function pushText(text) {
    parts.push(text);
    for (let i = 0; i < text.length; i++) {
      if (text[i] === "\n") {
        genLine++;
        genCol = 0;
      } else {
        genCol++;
      }
    }
  }

  let prevTok = null;
  let atLineStart = true;

  function emitTokenStream(tokens, mapSpans = true) {
    for (const t of tokens) {
      if (t.kind === "Eof") {
        if (t.leadingTrivia?.length) {
          for (const tr of t.leadingTrivia) pushText(tr.text);
        }
        continue;
      }
      if (t.kind === "Newline") {
        if (t.leadingTrivia?.length) {
          for (const tr of t.leadingTrivia) pushText(tr.text);
        }
        pushText("\n");
        prevTok = t;
        atLineStart = true;
        continue;
      }

      const hasTrivia = Boolean(t.leadingTrivia && t.leadingTrivia.length > 0);
      if (hasTrivia) {
        for (const tr of t.leadingTrivia) pushText(tr.text);
      } else if (prevTok && !atLineStart && needsSpace(prevTok, t)) {
        pushText(" ");
      }

      if (mapSpans && t.span) {
        const sIdx = ensureSrcIdx(t.span.fileId);
        if (sIdx >= 0) {
          mappings.push({
            genLine,
            genCol,
            srcIdx: sIdx,
            srcLine: Math.max(0, (t.span.line ?? 1) - 1),
            srcCol: Math.max(0, t.span.col ?? 0),
          });
        }
      }

      if (t.kind === "Group") {
        if (t.isTemplateExpr) {
          emitTokenStream(t.inner ?? [], mapSpans);
          if (t.trailingTrivia?.length) {
            for (const tr of t.trailingTrivia) pushText(tr.text);
          }
          pushText("}");
          prevTok = { kind: "Punct", slice: "}" };
          atLineStart = false;
        } else {
          const close = t.delim === "(" ? ")" : t.delim === "[" ? "]" : "}";
          pushText(t.delim);
          prevTok = { kind: "Punct", slice: t.delim };
          atLineStart = false;
          emitTokenStream(t.inner ?? [], mapSpans);
          if (t.trailingTrivia?.length) {
            for (const tr of t.trailingTrivia) pushText(tr.text);
          }
          pushText(close);
          prevTok = { kind: "Punct", slice: close };
          atLineStart = false;
        }
        continue;
      }

      pushText(t.slice);
      prevTok = t;
      atLineStart = false;
    }
  }

  // Emit hoisted `declare { ... }` ambient declarations at module top level
  if (moduleResult.hoistedDeclares && moduleResult.hoistedDeclares.length > 0) {
    for (const declTokens of moduleResult.hoistedDeclares) {
      prevTok = null;
      atLineStart = true;
      emitTokenStream(declTokens, true);
      pushText("\n");
    }
    pushText("\n");
    prevTok = null;
    atLineStart = true;
  }

  emitTokenStream(moduleResult.tokens, true);
  const code = parts.join("");
  const map = buildSourceMapV3(outFile, sourcesList, mappings);

  let dts = "";
  if (opts.emitDts && moduleResult.hoistedDeclares?.length > 0) {
    dts = moduleResult.hoistedDeclares.map((d) => serializeSimple(d)).join("\n") + "\n";
  }

  return { code, map, dts };
}

function serializeSimple(tokens) {
  const parts = [];
  let prev = null;
  for (const t of tokens) {
    if (t.kind === "Eof") continue;
    if (t.kind === "Newline") {
      parts.push("\n");
      prev = t;
      continue;
    }
    if (prev && prev.kind !== "Newline" && needsSpace(prev, t)) parts.push(" ");
    if (t.kind === "Group") {
      if (t.isTemplateExpr) parts.push(serializeSimple(t.inner ?? []));
      else {
        const close = t.delim === "(" ? ")" : t.delim === "[" ? "]" : "}";
        parts.push(t.delim + serializeSimple(t.inner ?? []) + close);
      }
    } else {
      parts.push(t.slice);
    }
    prev = t;
  }
  return parts.join("");
}

/**
 * Reject non-erasable TypeScript constructs while `--erasable` is active (E501..E504).
 */
function validateErasableTs(tokens) {
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.kind === "Group" && t.inner) {
      // Check constructor parameter properties (E502)
      if (t.kind === "Group" && t.delim === "(" && i > 0 && tokens[i - 1]?.slice === "constructor") {
        const inner = t.inner;
        for (let k = 0; k < inner.length; k++) {
          const pt = inner[k];
          if (pt.kind === "Ident" && (pt.slice === "public" || pt.slice === "private" || pt.slice === "protected" || pt.slice === "readonly")) {
            throw new SpsError("E502", `non-erasable constructor parameter property '${pt.slice}' is disallowed under --erasable`, pt.span);
          }
        }
      }
      validateErasableTs(t.inner);
      continue;
    }
    if (t.kind !== "Ident") continue;

    // E501: enum declaration
    if (t.slice === "enum" && tokens[i - 1]?.slice !== "." && tokens[i + 1]?.kind === "Ident") {
      throw new SpsError("E501", "non-erasable 'enum' declaration is disallowed under --erasable", t.span);
    }

    // E503: runtime namespace containing executable statements
    if (t.slice === "namespace" && tokens[i + 1]?.kind === "Ident" && tokens[i + 2]?.kind === "Group" && tokens[i + 2].delim === "{") {
      const inner = tokens[i + 2].inner ?? [];
      const hasRuntime = inner.some((x) => x.kind === "Ident" && (x.slice === "const" || x.slice === "let" || x.slice === "var" || x.slice === "function" || x.slice === "class"));
      if (hasRuntime) {
        throw new SpsError("E503", "non-erasable runtime 'namespace' declaration is disallowed under --erasable", t.span);
      }
    }
  }
}

/**
 * Lightweight zero-dependency erasable TypeScript stripper for `sps run` fallback
 * (preserves line counts so runtime stack traces align with generated .ts).
 */
export function stripErasableTypes(tokens) {
  const out = [];
  let i = 0;

  while (i < tokens.length) {
    const t = tokens[i];
    if (t.kind === "Eof") break;

    // Strip `interface Foo ... { ... }`
    if (t.kind === "Ident" && t.slice === "interface" && tokens[i + 1]?.kind === "Ident" && isStmtStart(out)) {
      let j = i + 2;
      while (j < tokens.length && !(tokens[j].kind === "Group" && tokens[j].delim === "{")) j++;
      if (tokens[j]?.kind === "Group") {
        preserveNewlines(tokens.slice(i, j + 1), out);
        i = j + 1;
        continue;
      }
    }

    // Strip `export interface ...`
    if (t.kind === "Ident" && t.slice === "export" && tokens[i + 1]?.kind === "Ident" && tokens[i + 1].slice === "interface" && isStmtStart(out)) {
      let j = i + 2;
      while (j < tokens.length && !(tokens[j].kind === "Group" && tokens[j].delim === "{")) j++;
      if (tokens[j]?.kind === "Group") {
        preserveNewlines(tokens.slice(i, j + 1), out);
        i = j + 1;
        continue;
      }
    }

    // Handle `import type` and `import`/`export` specifier braces directly so the `as`
    // assertion branch never eats runtime aliases like `import { foo as bar }`.
    if (t.kind === "Ident" && (t.slice === "import" || t.slice === "export") && isStmtStart(out)) {
      const n1 = tokens[i + 1];
      const isImportType =
        t.slice === "import" &&
        n1?.kind === "Ident" &&
        n1.slice === "type" &&
        (tokens[i + 2]?.kind === "Ident" || tokens[i + 2]?.delim === "{" || tokens[i + 2]?.slice === "*");
      if (isImportType) {
        let j = i + 2;
        while (j < tokens.length && tokens[j].kind !== "Eof") {
          if (tokens[j].slice === ";") { j++; break; }
          if (tokens[j].kind === "Newline") break;
          j++;
        }
        preserveNewlines(tokens.slice(i, j), out);
        i = j;
        continue;
      }

      let braceIdx = -1;
      if (n1?.kind === "Group" && n1.delim === "{") {
        braceIdx = i + 1;
      } else if (
        t.slice === "import" &&
        n1?.kind === "Ident" &&
        tokens[i + 2]?.slice === "," &&
        tokens[i + 3]?.kind === "Group" &&
        tokens[i + 3].delim === "{"
      ) {
        braceIdx = i + 3;
      }

      if (braceIdx >= 0) {
        const res = stripImportExportSpecifiers(tokens[braceIdx].inner ?? []);
        const hasDefault = braceIdx === i + 3;
        if (res.keptCount === 0 && !hasDefault) {
          let j = braceIdx + 1;
          while (j < tokens.length && tokens[j].kind !== "Eof") {
            if (tokens[j].slice === ";") { j++; break; }
            if (tokens[j].kind === "Newline") break;
            j++;
          }
          preserveNewlines(tokens.slice(i, j), out);
          i = j;
          continue;
        }
        if (res.keptCount === 0 && hasDefault) {
          for (let k = i; k < braceIdx - 1; k++) out.push(tokens[k]);
          preserveNewlines([tokens[braceIdx]], out);
          i = braceIdx + 1;
          continue;
        }
        for (let k = i; k < braceIdx; k++) out.push(tokens[k]);
        out.push({ ...tokens[braceIdx], inner: res.tokens });
        i = braceIdx + 1;
        continue;
      }
    }

    // Strip `type Foo<T> = ...;`
    const isExportType = t.kind === "Ident" && t.slice === "export" && tokens[i + 1]?.kind === "Ident" && tokens[i + 1].slice === "type" && (tokens[i + 2]?.kind === "Ident" || tokens[i + 2]?.delim === "{" || tokens[i + 2]?.slice === "*") && isStmtStart(out);
    const isPlainType = t.kind === "Ident" && t.slice === "type" && tokens[i + 1]?.kind === "Ident" && isStmtStart(out) && isTypeAliasStart(tokens, i + 2);
    if (isExportType || isPlainType) {
      let j = i + (isExportType ? 2 : 1);
      while (j < tokens.length && tokens[j].kind !== "Eof") {
        if (tokens[j].slice === ";") { j++; break; }
        if (tokens[j].kind === "Newline") {
          const nxt = tokens[skipNewlinesIdx(tokens, j + 1)], p = lastSig(tokens.slice(0, j));
          if (nxt?.slice === "|" || nxt?.slice === "&" || p?.slice === "=" || p?.slice === "|" || p?.slice === "&") { j++; continue; }
          break;
        }
        j++;
      }
      preserveNewlines(tokens.slice(i, j), out);
      i = j;
      continue;
    }

    // Strip `declare ...` ambient statements
    if (t.kind === "Ident" && t.slice === "declare" && isStmtStart(out)) {
      let j = i + 1;
      while (j < tokens.length && tokens[j].slice !== ";" && !(tokens[j].kind === "Group" && tokens[j].delim === "{") && tokens[j].kind !== "Eof") {
        j++;
      }
      if (j < tokens.length) j++;
      preserveNewlines(tokens.slice(i, j), out);
      i = j;
      continue;
    }

    // Strip `as <type>` assertions (e.g. `foo as any`, `bar as string[]`)
    if (t.kind === "Ident" && t.slice === "as" && out.length > 0) {
      const prev = lastSig(out);
      if (prev && (prev.kind === "Ident" || prev.kind === "Number" || prev.kind === "String" || prev.kind === "Group")) {
        const endIdx = skipTypeAnnotation(tokens, i + 1);
        if (endIdx > i + 1) {
          preserveNewlines(tokens.slice(i, endIdx), out);
          i = endIdx;
          continue;
        }
      }
    }

    // Strip function/arrow return type `: Promise<Record<string, Array<number>>>` right after `)` before `{` or `=>`
    if (t.kind === "Group" && t.delim === "(") {
      const isCallOrFn = isLikelyParamList(tokens, i, out);
      out.push({ ...t, inner: isCallOrFn ? stripParamTypes(t.inner ?? []) : stripErasableTypes(t.inner ?? []) });
      i++;
      const afterIdx = skipNewlinesIdx(tokens, i);
      if (tokens[afterIdx]?.kind === "Punct" && tokens[afterIdx].slice === ":") {
        const typeEnd = skipTypeAnnotation(tokens, afterIdx + 1, ["{", "=>"]);
        const stopper = tokens[typeEnd];
        const inTernary = hasPrecedingTernaryQuestion(out);
        if (stopper && typeEnd > afterIdx + 1 && (stopper.slice === "=>" || (stopper.kind === "Group" && stopper.delim === "{" && !inTernary))) {
          preserveNewlines(tokens.slice(i, typeEnd), out);
          i = typeEnd;
        }
      }
      continue;
    }

    // Strip variable type annotation:
    if (t.kind === "Ident" && (t.slice === "const" || t.slice === "let" || t.slice === "var")) {
      out.push(t);
      i++;
      if ((tokens[i]?.kind === "Ident" || (tokens[i]?.kind === "Group" && (tokens[i].delim === "{" || tokens[i].delim === "["))) && tokens[i + 1]?.kind === "Punct" && tokens[i + 1].slice === ":") {
        out.push(tokens[i].kind === "Group" ? { ...tokens[i], inner: stripErasableTypes(tokens[i].inner ?? []) } : tokens[i]);
        i++;
        const typeEnd = skipTypeAnnotation(tokens, i + 1, ["=", ";"]);
        preserveNewlines(tokens.slice(i, typeEnd), out);
        i = typeEnd;
      }
      continue;
    }

    if (t.kind === "Group") {
      out.push({ ...t, inner: stripErasableTypes(t.inner ?? []) });
      i++;
      continue;
    }

    out.push(t);
    i++;
  }

  return out;
}

const NON_PARAM_PARENS = new Set(["if", "while", "for", "switch", "with"]);

function isLikelyParamList(tokens, idx, out) {
  const prev = tokens[idx - 1];
  if (prev?.kind === "Ident" && prev.slice === "case") return false;
  if (prev?.kind === "Ident" && NON_PARAM_PARENS.has(prev.slice)) return false;
  if (prev?.kind === "Ident" && prev.slice === "function") return true;
  const after = skipNewlinesIdx(tokens, idx + 1);
  if (tokens[after]?.slice === "=>") return true;
  if (tokens[after]?.slice === ":") return !hasPrecedingTernaryQuestion(out);
  if (tokens[after]?.kind === "Group" && tokens[after].delim === "{") return true;
  return false;
}

function stripImportExportSpecifiers(inner) {
  const items = [];
  let cur = [];
  for (const tok of inner) {
    if (tok.kind === "Punct" && tok.slice === ",") {
      items.push(cur);
      cur = [];
    } else {
      cur.push(tok);
    }
  }
  if (cur.length > 0) items.push(cur);

  const kept = [];
  const droppedNewlines = [];
  for (const item of items) {
    const sig = item.filter((x) => x.kind !== "Newline" && x.kind !== "Eof");
    if (sig.length === 0) {
      preserveNewlines(item, droppedNewlines);
      continue;
    }
    const isTypeOnly =
      sig[0].kind === "Ident" &&
      sig[0].slice === "type" &&
      sig[1]?.kind === "Ident" &&
      sig[1].slice !== "as";
    if (isTypeOnly) {
      preserveNewlines(item, droppedNewlines);
      continue;
    }
    kept.push(item);
  }

  const out = [...droppedNewlines];
  kept.forEach((item, idx) => {
    if (idx > 0) out.push({ kind: "Punct", slice: ",", marks: new Set(), leadingTrivia: [] });
    out.push(...item);
  });
  return { tokens: out, keptCount: kept.length };
}

function stripParamTypes(inner) {
  const out = [];
  let i = 0;
  while (i < inner.length) {
    const t = inner[i];
    if (t.kind === "Ident" && t.slice === "as" && out.length > 0) {
      const endIdx = skipTypeAnnotation(inner, i + 1);
      if (endIdx > i + 1) {
        preserveNewlines(inner.slice(i, endIdx), out);
        i = endIdx;
        continue;
      }
    }
    if (t.kind === "Punct" && t.slice === ":") {
      const endIdx = skipTypeAnnotation(inner, i + 1, [",", "="]);
      preserveNewlines(inner.slice(i, endIdx), out);
      i = endIdx;
      continue;
    }
    // Strip optional parameter `?` directly before `:` or `,`
    if (t.kind === "Punct" && t.slice === "?" && (inner[i + 1]?.slice === ":" || inner[i + 1]?.slice === ",")) {
      i++;
      continue;
    }
    if (t.kind === "Group") {
      out.push({ ...t, inner: stripErasableTypes(t.inner ?? []) });
      i++;
      continue;
    }
    out.push(t);
    i++;
  }
  return out;
}

function skipTypeAnnotation(tokens, start, extraStops = []) {
  const stops = new Set([";", ",", "=", ")", "]", "}", "=>", ...extraStops]);
  let angle = 0;
  let j = start;
  while (j < tokens.length) {
    const t = tokens[j];
    if (t.kind === "Eof") break;
    if (t.kind === "Newline" && angle === 0) break;
    if (angle === 0) {
      if (t.kind === "Group" && t.delim === "{" && extraStops.includes("{")) break;
      if (stops.has(t.slice)) break;
    }
    if (t.kind === "Punct" && t.slice === "<") {
      angle++;
    } else if (t.kind === "Punct" && (t.slice === ">" || t.slice === ">>" || t.slice === ">>>") && angle > 0) {
      angle = Math.max(0, angle - t.slice.length);
    }
    j++;
  }
  return j;
}

function skipNewlinesIdx(tokens, i) {
  while (i < tokens.length && tokens[i].kind === "Newline") i++;
  return i;
}

function preserveNewlines(slice, out) {
  for (const t of slice) {
    if (t.kind === "Newline") out.push(t);
    else if (t.kind === "Group" && t.inner) preserveNewlines(t.inner, out);
  }
}

function lastSig(arr) {
  for (let i = arr.length - 1; i >= 0; i--) {
    if (arr[i].kind !== "Newline") return arr[i];
  }
  return null;
}

function isStmtStart(out) {
  const prev = lastSig(out);
  if (!prev) return true;
  if (prev.kind === "Punct" && (prev.slice === ";" || prev.slice === "}")) return true;
  if (prev.kind === "Group" && prev.delim === "{") return true;
  return false;
}

function isTypeAliasStart(tokens, idx) {
  let j = idx;
  if (tokens[j]?.slice === "<") {
    let d = 1; j++;
    while (j < tokens.length && d > 0) {
      if (tokens[j].slice === "<") d++;
      else if (tokens[j].slice === ">" || tokens[j].slice === ">>" || tokens[j].slice === ">>>") d = Math.max(0, d - tokens[j].slice.length);
      j++;
    }
  }
  return tokens[j]?.slice === "=";
}

function hasPrecedingTernaryQuestion(out) {
  for (let k = out.length - 1; k >= 0; k--) {
    const tk = out[k];
    if (tk.kind === "Newline") continue;
    if (tk.kind === "Punct" && tk.slice === "?") return true;
    if (tk.kind === "Punct" && (tk.slice === ";" || tk.slice === "=" || tk.slice === "," || tk.slice === ":" || tk.slice === "=>" || tk.slice === "}")) return false;
    if (tk.kind === "Group" && tk.delim === "{") return false;
    if (tk.kind === "Ident" && (tk.slice === "return" || tk.slice === "throw" || tk.slice === "function" || tk.slice === "const" || tk.slice === "let" || tk.slice === "var")) return false;
  }
  return false;
}
