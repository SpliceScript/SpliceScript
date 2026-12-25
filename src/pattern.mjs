// Macro declaration parser & deterministic pattern matcher for SpliceScript.

import { SpsError } from "./errors.mjs";

export const VALID_FRAG_KINDS = new Set([
  "ident", "member", "num", "str", "expr", "type", "ret", "parens", "brackets", "block", "tt",
]);

const JS_STRICT_RESERVED = new Set([
  "if", "else", "for", "while", "do", "switch", "case", "break", "continue",
  "return", "throw", "try", "catch", "finally", "function", "class", "const",
  "let", "var", "new", "delete", "typeof", "void", "in", "instanceof", "with",
  "debugger", "export", "import", "default", "extends", "super", "this",
]);

const FORBIDDEN_AFTER_EXPR = new Set(["(", "[", ".", "+", "-", "*", "/", "?", "<", ">"]);
const ALLOWED_AFTER_TYPE = new Set([",", ";", "=", ")", "]", "}", "=>", "{"]);

/**
 * Parse pattern tokens inside a `meta` header into structured PatternAtom[]
 * and validate follow-set rules (E105).
 */
export function parsePatternAtoms(tokens, defSpan) {
  const atoms = [];
  let i = 0;

  while (i < tokens.length) {
    const t = tokens[i];
    if (t.kind === "Newline" || t.kind === "Eof") {
      i++;
      continue;
    }

    // Repetition `$( ... ) sep? (*|+|?)`
    if (t.kind === "Punct" && t.slice === "$" && tokens[i + 1]?.kind === "Group" && tokens[i + 1].delim === "(") {
      const innerAtoms = parsePatternAtoms(tokens[i + 1].inner ?? [], t.span);
      i += 2;
      let sep = null;
      let repKind = null;
      const next = skipNewlines(tokens, i);
      if (next < tokens.length) {
        const nt = tokens[next];
        if (nt.kind === "Punct" && (nt.slice === "*" || nt.slice === "+" || nt.slice === "?")) {
          repKind = nt.slice;
          i = next + 1;
        } else {
          // Optional separator before */+
          sep = nt;
          const afterSep = skipNewlines(tokens, next + 1);
          if (afterSep < tokens.length && tokens[afterSep].kind === "Punct" && (tokens[afterSep].slice === "*" || tokens[afterSep].slice === "+")) {
            repKind = tokens[afterSep].slice;
            i = afterSep + 1;
          } else {
            throw new SpsError("E101", "expected repetition quantifier '*', '+', or '?' after $(...)", nt.span ?? defSpan);
          }
        }
      } else {
        throw new SpsError("E101", "expected repetition quantifier '*', '+', or '?' after $(...)", t.span ?? defSpan);
      }
      atoms.push({ kind: "rep", atoms: innerAtoms, sep, repKind, span: t.span });
      continue;
    }

    // Shorthand repetition `$...name:kind`
    if (t.kind === "Punct" && t.slice === "$...") {
      const nameTok = tokens[i + 1];
      const colonTok = tokens[i + 2];
      const kindTok = tokens[i + 3];
      if (nameTok?.kind !== "Ident" || colonTok?.kind !== "Punct" || colonTok.slice !== ":" || kindTok?.kind !== "Ident") {
        throw new SpsError("E101", "invalid shorthand repetition syntax, expected $...name:kind", t.span ?? defSpan);
      }
      if (!VALID_FRAG_KINDS.has(kindTok.slice)) {
        throw new SpsError("E101", `unknown fragment kind '${kindTok.slice}'`, kindTok.span);
      }
      atoms.push({
        kind: "rep",
        atoms: [{ kind: "capture", name: nameTok.slice, frag: kindTok.slice, optional: false, span: t.span }],
        sep: { kind: "Punct", slice: "," },
        repKind: "*",
        span: t.span,
        isShorthand: true,
      });
      i += 4;
      continue;
    }

    // Capture `$name:kind` or `$name?:kind`
    if (t.kind === "Ident" && t.slice.startsWith("$") && t.slice.length > 1) {
      const bare = t.slice.slice(1);
      let j = i + 1;
      let optional = false;
      if (tokens[j]?.kind === "Punct" && tokens[j].slice === "?") {
        optional = true;
        j++;
      }
      if (tokens[j]?.kind === "Punct" && tokens[j].slice === ":" && tokens[j + 1]?.kind === "Ident") {
        const frag = tokens[j + 1].slice;
        if (!VALID_FRAG_KINDS.has(frag)) {
          throw new SpsError("E101", `unknown fragment kind '${frag}'`, tokens[j + 1].span);
        }
        atoms.push({ kind: "capture", name: bare, frag, optional, span: t.span });
        i = j + 2;
        continue;
      }
    }

    // Grouped literal `(...)`, `[...]`, `{...}`
    if (t.kind === "Group") {
      atoms.push({
        kind: "group",
        delim: t.delim,
        inner: parsePatternAtoms(t.inner ?? [], t.span),
        span: t.span,
      });
      i++;
      continue;
    }

    // Literal token (Ident, Punct, Number, String)
    atoms.push({ kind: "lit", token: t, slice: t.slice, tokKind: t.kind, span: t.span });
    i++;
  }

  validateFollowSets(atoms, defSpan);
  return atoms;
}

function validateFollowSets(atoms, defSpan) {
  for (let i = 0; i < atoms.length; i++) {
    const cur = atoms[i];
    if (cur.kind === "group" || cur.kind === "rep") {
      validateFollowSets(cur.inner ?? cur.atoms, defSpan);
      continue;
    }
    if (cur.kind !== "capture") continue;
    const next = atoms[i + 1];
    if (!next) continue;
    if (cur.frag === "expr") {
      if (next.kind === "capture" || next.kind === "group") {
        throw new SpsError("E105", `ambiguous follow token after $${cur.name}:expr (cannot be followed directly by another capture or delimiter group)`, cur.span ?? defSpan);
      }
      if (next.kind === "lit" && next.tokKind === "Punct" && FORBIDDEN_AFTER_EXPR.has(next.slice)) {
        throw new SpsError("E105", `ambiguous follow token '${next.slice}' after $${cur.name}:expr`, next.span ?? defSpan);
      }
    }
    if (cur.frag === "type" || cur.frag === "ret") {
      if (next.kind === "lit" && !ALLOWED_AFTER_TYPE.has(next.slice)) {
        throw new SpsError("E105", `ambiguous follow token '${next.slice}' after $${cur.name}:${cur.frag}`, next.span ?? defSpan);
      }
      if (next.kind === "capture" && next.frag !== "block" && next.frag !== "parens" && next.frag !== "brackets") {
        throw new SpsError("E105", `ambiguous follow capture after $${cur.name}:${cur.frag}`, next.span ?? defSpan);
      }
    }
  }
}

export function skipNewlines(tokens, i) {
  while (i < tokens.length && tokens[i].kind === "Newline") i++;
  return i;
}

/**
 * Match a pattern atom list against `tokens` starting at index `startIdx`.
 * Returns `{ ok: true, nextIdx, bindings }` or `{ ok: false, reason, atSpan }`.
 */
export function matchPattern(atoms, tokens, startIdx, opts = {}) {
  const bindings = {};
  const res = matchAtomSeq(atoms, 0, tokens, startIdx, bindings, opts);
  if (!res.ok) return res;
  return { ok: true, nextIdx: res.nextIdx, bindings };
}

function cloneBindings(bindings) {
  const copy = {};
  for (const [k, v] of Object.entries(bindings)) {
    copy[k] = v.isRep ? { isRep: true, items: [...v.items] } : { isRep: false, tokens: [...v.tokens] };
  }
  return copy;
}

function collectCaptureNames(atoms, out = new Set()) {
  for (const a of atoms) {
    if (a.kind === "capture") out.add(a.name);
    else if (a.kind === "group") collectCaptureNames(a.inner, out);
    else if (a.kind === "rep") collectCaptureNames(a.atoms, out);
  }
  return out;
}

function matchAtomSeq(atoms, ai, tokens, ti, bindings, opts) {
  if (ai >= atoms.length) {
    return { ok: true, nextIdx: ti };
  }

  const atom = atoms[ai];
  const rest = atoms.slice(ai + 1);
  let cur = skipNewlines(tokens, ti);

  if (atom.kind === "lit") {
    if (cur >= tokens.length || tokens[cur].kind === "Eof") {
      return { ok: false, reason: `expected '${atom.slice}'`, atSpan: tokens[cur]?.span };
    }
    const tok = tokens[cur];
    if (tok.slice === atom.slice && (tok.kind === atom.tokKind || (tok.kind === "Ident" && atom.tokKind === "Ident"))) {
      return matchAtomSeq(atoms, ai + 1, tokens, cur + 1, bindings, opts);
    }
    return { ok: false, reason: `expected '${atom.slice}', got '${tok.slice}'`, atSpan: tok.span };
  }

  if (atom.kind === "group") {
    if (cur >= tokens.length || tokens[cur].kind !== "Group" || tokens[cur].delim !== atom.delim) {
      const got = tokens[cur]?.slice ?? "EOF";
      return { ok: false, reason: `expected '${atom.delim}...${atom.delim === "(" ? ")" : atom.delim === "[" ? "]" : "}"}', got '${got}'`, atSpan: tokens[cur]?.span };
    }
    const inner = tokens[cur].inner ?? [];
    const innerRes = matchAtomSeq(atom.inner, 0, inner, 0, bindings, opts);
    if (!innerRes.ok) return innerRes;
    let leftover = skipNewlines(inner, innerRes.nextIdx);
    if (leftover < inner.length && inner[leftover].kind === "Punct" && inner[leftover].slice === ",") {
      leftover = skipNewlines(inner, leftover + 1);
    }
    if (leftover < inner.length && inner[leftover].kind !== "Eof") {
      return { ok: false, reason: `unexpected trailing token '${inner[leftover].slice}' in group`, atSpan: inner[leftover].span };
    }
    return matchAtomSeq(atoms, ai + 1, tokens, cur + 1, bindings, opts);
  }

  if (atom.kind === "capture") {
    const capRes = matchCapture(atom, tokens, cur, rest);
    if (!capRes.ok) {
      if (atom.optional) {
        bindings[atom.name] = { isRep: false, tokens: [] };
        return matchAtomSeq(atoms, ai + 1, tokens, cur, bindings, opts);
      }
      return capRes;
    }
    bindings[atom.name] = { isRep: false, tokens: capRes.tokens };
    // For `:ret` / `:type`, `capRes.remainderToken` may hold a split `>` from `>>` / `>>>`
    if (capRes.splitTokens) {
      const patched = tokens.slice(0, capRes.nextIdx).concat(capRes.splitTokens, tokens.slice(capRes.nextIdx));
      return matchAtomSeq(atoms, ai + 1, patched, capRes.nextIdx, bindings, opts);
    }
    return matchAtomSeq(atoms, ai + 1, tokens, capRes.nextIdx, bindings, opts);
  }

  if (atom.kind === "rep") {
    const capNames = collectCaptureNames(atom.atoms);
    for (const name of capNames) {
      if (!bindings[name]) bindings[name] = { isRep: true, items: [] };
    }

    if (atom.repKind === "?") {
      const tryBind = cloneBindings(bindings);
      const r1 = matchAtomSeq(atom.atoms, 0, tokens, cur, tryBind, opts);
      if (r1.ok) {
        for (const name of capNames) {
          bindings[name].items.push(tryBind[name]?.isRep ? tryBind[name].items : tryBind[name]?.tokens ?? []);
        }
        const after = matchAtomSeq(atoms, ai + 1, tokens, r1.nextIdx, bindings, opts);
        if (after.ok) return after;
      }
      return matchAtomSeq(atoms, ai + 1, tokens, cur, bindings, opts);
    }

    // `*` or `+`: collect iterations, checking post-repetition rest cleanly so e.g. `, _ => fallback` isn't swallowed
    let count = 0;
    let pos = cur;
    const minCount = atom.repKind === "+" ? 1 : 0;

    // Track checkpoints so if greedy repetition swallows the following literal (like `_ =>`), we stop cleanly
    const checkpoints = [];
    if (count >= minCount) {
      checkpoints.push({ pos, bindings: cloneBindings(bindings) });
    }

    while (pos < tokens.length) {
      const p = skipNewlines(tokens, pos);
      if (p >= tokens.length || tokens[p].kind === "Eof") break;

      // If we have a rest pattern and we've met minCount, check if rest already matches here (handles `, _ =>`!)
      if (count >= minCount && rest.length > 0) {
        const restBind = cloneBindings(bindings);
        const restProbe = matchAtomSeq(atoms, ai + 1, tokens, pos, restBind, opts);
        if (restProbe.ok) {
          Object.assign(bindings, restBind);
          return { ok: true, nextIdx: restProbe.nextIdx, _appliedRest: true, _probePos: pos };
        }
      }

      if (count > 0 && atom.sep) {
        const sepIdx = skipNewlines(tokens, pos);
        if (sepIdx >= tokens.length || tokens[sepIdx].slice !== atom.sep.slice) break;
        pos = skipNewlines(tokens, sepIdx + 1);
        // Trailing separator right before end or rest pattern
        if (pos >= tokens.length || tokens[pos].kind === "Eof") break;
        if (count >= minCount && rest.length > 0) {
          // Check rest starting at sepIdx (before comma) or pos (after comma)
          const probeBefore = matchAtomSeq(atoms, ai + 1, tokens, sepIdx, cloneBindings(bindings), opts);
          if (probeBefore.ok) {
            return matchAtomSeq(atoms, ai + 1, tokens, sepIdx, bindings, opts);
          }
          const probeAfter = matchAtomSeq(atoms, ai + 1, tokens, pos, cloneBindings(bindings), opts);
          if (probeAfter.ok) {
            return matchAtomSeq(atoms, ai + 1, tokens, pos, bindings, opts);
          }
        }
      } else {
        pos = p;
      }

      const iterBindings = {};
      const rIter = matchAtomSeq(atom.atoms, 0, tokens, pos, iterBindings, opts);
      if (!rIter.ok) {
        // Rewind to before separator if we consumed one
        break;
      }
      if (rIter.nextIdx === pos) break; // guard against zero-width infinite loop

      for (const name of capNames) {
        const v = iterBindings[name];
        bindings[name].items.push(v ? (v.isRep ? v.items : v.tokens) : []);
      }
      count++;
      pos = rIter.nextIdx;

      if (count >= minCount) {
        checkpoints.push({ pos, bindings: cloneBindings(bindings) });
      }
    }

    if (count < minCount) {
      return { ok: false, reason: `expected at least ${minCount} repetition(s)`, atSpan: tokens[cur]?.span };
    }

    // Try matching rest from newest checkpoint backwards (also allowing optional trailing sep)
    for (let ci = checkpoints.length - 1; ci >= 0; ci--) {
      const cp = checkpoints[ci];
      const probe = cloneBindings(cp.bindings);
      const rRest = matchAtomSeq(atoms, ai + 1, tokens, cp.pos, probe, opts);
      if (rRest.ok) {
        Object.assign(bindings, probe);
        return rRest;
      }
      if (atom.sep) {
        const sIdx = skipNewlines(tokens, cp.pos);
        if (sIdx < tokens.length && tokens[sIdx].slice === atom.sep.slice) {
          const probe2 = cloneBindings(cp.bindings);
          const rRest2 = matchAtomSeq(atoms, ai + 1, tokens, sIdx + 1, probe2, opts);
          if (rRest2.ok) {
            Object.assign(bindings, probe2);
            return rRest2;
          }
        }
      }
    }

    return { ok: false, reason: "failed to match pattern after repetition", atSpan: tokens[pos]?.span };
  }

  return { ok: false, reason: "unknown pattern atom", atSpan: tokens[cur]?.span };
}

function matchCapture(atom, tokens, start, restAtoms) {
  const cur = skipNewlines(tokens, start);
  if (cur >= tokens.length || tokens[cur].kind === "Eof") {
    return { ok: false, reason: `expected ${atom.frag} for $${atom.name}, got EOF`, atSpan: tokens[cur]?.span };
  }
  const tok = tokens[cur];

  switch (atom.frag) {
    case "ident":
      if (tok.kind !== "Ident" || JS_STRICT_RESERVED.has(tok.slice)) {
        return { ok: false, reason: `expected identifier for $${atom.name}, got '${tok.slice}'`, atSpan: tok.span };
      }
      return { ok: true, tokens: [tok], nextIdx: cur + 1 };

    case "num":
      if (tok.kind !== "Number") {
        return { ok: false, reason: `expected number literal for $${atom.name}, got '${tok.slice}'`, atSpan: tok.span };
      }
      return { ok: true, tokens: [tok], nextIdx: cur + 1 };

    case "str":
      if (tok.kind !== "String" && tok.kind !== "NoSubTemplate") {
        return { ok: false, reason: `expected string literal for $${atom.name}, got '${tok.slice}'`, atSpan: tok.span };
      }
      return { ok: true, tokens: [tok], nextIdx: cur + 1 };

    case "parens":
      if (tok.kind !== "Group" || tok.delim !== "(") {
        return { ok: false, reason: `expected (...) for $${atom.name}, got '${tok.slice}'`, atSpan: tok.span };
      }
      return { ok: true, tokens: [tok], nextIdx: cur + 1 };

    case "brackets":
      if (tok.kind !== "Group" || tok.delim !== "[") {
        return { ok: false, reason: `expected [...] for $${atom.name}, got '${tok.slice}'`, atSpan: tok.span };
      }
      return { ok: true, tokens: [tok], nextIdx: cur + 1 };

    case "block":
      if (tok.kind !== "Group" || tok.delim !== "{") {
        return { ok: false, reason: `expected {...} for $${atom.name}, got '${tok.slice}'`, atSpan: tok.span };
      }
      return { ok: true, tokens: [tok], nextIdx: cur + 1 };

    case "tt":
      return { ok: true, tokens: [tok], nextIdx: cur + 1 };

    case "member": {
      if (tok.kind !== "Ident") {
        return { ok: false, reason: `expected member expression for $${atom.name}, got '${tok.slice}'`, atSpan: tok.span };
      }
      const captured = [tok];
      let j = cur + 1;
      while (j < tokens.length) {
        const nt = tokens[j];
        if (nt.kind === "Punct" && nt.slice === "." && tokens[j + 1]?.kind === "Ident") {
          captured.push(nt, tokens[j + 1]);
          j += 2;
          continue;
        }
        if (nt.kind === "Group" && nt.delim === "[") {
          captured.push(nt);
          j++;
          continue;
        }
        break;
      }
      return { ok: true, tokens: captured, nextIdx: j };
    }

    case "ret": {
      if (tok.kind !== "Punct" || tok.slice !== ":") {
        return { ok: false, reason: `expected return annotation ': <type>' for $${atom.name}`, atSpan: tok.span };
      }
      const typeRes = matchTypeTokens(tokens, cur + 1, restAtoms);
      if (!typeRes.ok) return typeRes;
      return { ok: true, tokens: [tok, ...typeRes.tokens], nextIdx: typeRes.nextIdx };
    }

    case "type": {
      return matchTypeTokens(tokens, cur, restAtoms);
    }

    case "expr": {
      return matchExprTokens(tokens, cur, restAtoms);
    }

    default:
      return { ok: false, reason: `unknown fragment kind '${atom.frag}'`, atSpan: tok.span };
  }
}

/**
 * Capture a TypeScript type expression, tracking balanced `<...>` and splitting `>>` / `>>>` cleanly.
 */
function matchTypeTokens(tokens, start, restAtoms) {
  const stopTok = firstStopToken(restAtoms);
  const captured = [];
  let angleDepth = 0;
  let j = skipNewlines(tokens, start);

  while (j < tokens.length) {
    const t = tokens[j];
    if (t.kind === "Eof") break;
    if (t.kind === "Newline") {
      if (angleDepth === 0) break;
      j++;
      continue;
    }

    if (angleDepth === 0) {
      if (stopTok && t.slice === stopTok.slice) break;
      if (t.kind === "Group" && t.delim === "{") {
        const prev = captured[captured.length - 1];
        const okBefore = prev && (prev.slice === "|" || prev.slice === "&" || prev.slice === "=>");
        if (captured.length > 0 && !okBefore) break;
      }
      if (ALLOWED_AFTER_TYPE.has(t.slice) && t.slice !== "{") break;
    }

    if (t.kind === "Punct" && t.slice === "<") {
      angleDepth++;
      captured.push(t);
      j++;
      continue;
    }

    if (t.kind === "Punct" && (t.slice === ">" || t.slice === ">>" || t.slice === ">>>") && angleDepth > 0) {
      const count = t.slice.length;
      const take = Math.min(count, angleDepth);
      for (let k = 0; k < take; k++) {
        captured.push({
          ...t,
          slice: ">",
          marks: new Set(t.marks),
          leadingTrivia: k === 0 ? t.leadingTrivia : [],
        });
      }
      angleDepth -= take;
      if (count > take) {
        const rem = ">".repeat(count - take);
        return {
          ok: true,
          tokens: captured,
          nextIdx: j + 1,
          splitTokens: [{ ...t, slice: rem, marks: new Set(t.marks), leadingTrivia: [] }],
        };
      }
      j++;
      continue;
    }

    captured.push(t);
    j++;
  }

  if (captured.length === 0) {
    return { ok: false, reason: "expected TypeScript type", atSpan: tokens[start]?.span };
  }
  return { ok: true, tokens: captured, nextIdx: j };
}

/**
 * Capture a JS/TS expression up to the pattern's unambiguous follow token.
 */
function matchExprTokens(tokens, start, restAtoms) {
  const stopTok = firstStopToken(restAtoms);
  const captured = [];
  let j = skipNewlines(tokens, start);

  while (j < tokens.length) {
    const t = tokens[j];
    if (t.kind === "Eof") break;
    if (t.kind === "Newline") {
      if (stopTok) {
        // Allow multiline expression when an explicit stop token like `=>` or `,` follows
        j++;
        continue;
      }
      break;
    }
    if (stopTok && t.slice === stopTok.slice) break;
    if (!stopTok && (t.slice === ";" || t.slice === ",")) break;
    if (t.kind === "Punct" && (t.slice === ";" || t.slice === "," || t.slice === "=>")) {
      if (captured.length > 0 && (!stopTok || t.slice === stopTok.slice || t.slice === ";" || t.slice === ",")) {
        break;
      }
    }
    captured.push(t);
    j++;
  }

  if (captured.length === 0) {
    return { ok: false, reason: "expected expression", atSpan: tokens[start]?.span };
  }
  return { ok: true, tokens: captured, nextIdx: j };
}

function firstStopToken(restAtoms) {
  if (!restAtoms || restAtoms.length === 0) return null;
  const first = restAtoms[0];
  if (first.kind === "lit") return first;
  if (first.kind === "group") return { slice: first.delim, tokKind: "Group" };
  return null;
}
