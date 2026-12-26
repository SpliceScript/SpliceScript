// Phase 0: Lossless Lexer & Token Tree Builder for SpliceScript (.sps).

import { SpsError } from "./errors.mjs";

const REGEX_PREFIX_KEYWORDS = new Set([
  "return",
  "throw",
  "case",
  "default",
  "delete",
  "void",
  "typeof",
  "await",
  "yield",
  "in",
  "instanceof",
  "new",
  "else",
  "do",
]);

const MULTI_CHAR_PUNCT = [
  ">>>=",
  "===",
  "!==",
  ">>>",
  "<<=",
  ">>=",
  "**=",
  "&&=",
  "||=",
  "??=",
  "...",
  "=>",
  "?.",
  "??",
  "&&",
  "||",
  "**",
  "++",
  "--",
  "<<",
  ">>",
  "<=",
  ">=",
  "==",
  "!=",
  "+=",
  "-=",
  "*=",
  "/=",
  "%=",
  "&=",
  "|=",
  "^=",
  "$$",
];

function isIdStart(ch) {
  if (!ch) return false;
  const c = ch.charCodeAt(0);
  return (
    (c >= 65 && c <= 90) ||
    (c >= 97 && c <= 122) ||
    c === 95 || // _
    c === 36 || // $
    (c >= 128 && /[\p{ID_Start}]/u.test(ch))
  );
}

function isIdContinue(ch) {
  if (!ch) return false;
  const c = ch.charCodeAt(0);
  return (
    (c >= 65 && c <= 90) ||
    (c >= 97 && c <= 122) ||
    (c >= 48 && c <= 57) ||
    c === 95 ||
    c === 36 ||
    (c >= 128 && /[\p{ID_Continue}]/u.test(ch))
  );
}

function isDigit(ch) {
  if (!ch) return false;
  const c = ch.charCodeAt(0);
  return c >= 48 && c <= 57;
}

function isHexDigit(ch) {
  if (!ch) return false;
  const c = ch.charCodeAt(0);
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
}

function isLineTerminator(ch) {
  return ch === "\n" || ch === "\r" || ch === "\u2028" || ch === "\u2029";
}

function isHorizSpace(ch) {
  return ch === " " || ch === "\t" || ch === "\v" || ch === "\f" || ch === "\u00a0";
}

/**
 * Lex UTF-8 source into a balanced TokenTree (TokenStream).
 * @param {string} rawSource
 * @param {number} [fileId]
 * @param {{ recover?: boolean, diagnostics?: SpsError[] }} [opts]
 * @returns {Array<any>}
 */
export function lex(rawSource, fileId = 0, opts = {}) {
  const recover = Boolean(opts.recover);
  const diagnostics = opts.diagnostics ?? [];

  let src = rawSource;
  let pos = 0;
  let line = 1;
  let col = 0;

  // Strip leading UTF-8 BOM without shifting line 1 col 0
  if (src.charCodeAt(0) === 0xfeff) {
    src = src.slice(1);
  }

  const len = src.length;

  function report(code, message, span) {
    const err = new SpsError(code, message, span);
    if (recover) {
      diagnostics.push(err);
    } else {
      throw err;
    }
  }

  function makeSpan(start, startLine, startCol, end = pos) {
    return { fileId, start, end, line: startLine, col: startCol };
  }

  function advance() {
    const ch = src[pos];
    pos++;
    if (ch === "\r") {
      if (src[pos] === "\n") pos++;
      line++;
      col = 0;
      return "\n";
    }
    if (ch === "\n" || ch === "\u2028" || ch === "\u2029") {
      line++;
      col = 0;
      return "\n";
    }
    col++;
    return ch;
  }

  function makeToken(kind, slice, span, leadingTrivia = []) {
    return {
      kind,
      slice,
      span,
      marks: new Set(),
      leadingTrivia,
    };
  }

  const root = [];
  /** @type {Array<{ delim: "(" | "[" | "{", tokens: any[], startSpan: any, trivia: any[], isTemplateExpr?: boolean }>} */
  const stack = [{ delim: null, tokens: root, startSpan: null, trivia: [] }];
  let pendingTrivia = [];

  function currentStream() {
    return stack[stack.length - 1].tokens;
  }

  function prevSignificant(stream) {
    for (let i = stream.length - 1; i >= 0; i--) {
      const t = stream[i];
      if (t.kind !== "Newline") return t;
    }
    return null;
  }

  function canStartRegex(stream) {
    const prev = prevSignificant(stream);
    if (!prev) return true;
    if (prev.kind === "Group") {
      return prev.delim === "{" ? false : false;
    }
    if (prev.kind === "Punct") {
      return prev.slice !== ")" && prev.slice !== "]" && prev.slice !== "++" && prev.slice !== "--";
    }
    if (prev.kind === "Ident") {
      return REGEX_PREFIX_KEYWORDS.has(prev.slice);
    }
    return false;
  }

  function pushToken(tok) {
    tok.leadingTrivia = pendingTrivia;
    pendingTrivia = [];
    currentStream().push(tok);
  }

  function scanTemplatePart(isHead) {
    const start = pos;
    const sLine = line;
    const sCol = col;
    if (isHead) advance(); // skip opening `
    while (pos < len) {
      const ch = src[pos];
      if (ch === "\\") {
        advance();
        if (pos < len) advance();
        continue;
      }
      if (ch === "`") {
        advance();
        const slice = src.slice(start, pos);
        const kind = isHead ? "NoSubTemplate" : "TemplateTail";
        return { tok: makeToken(kind, slice, makeSpan(start, sLine, sCol)), hasExpr: false };
      }
      if (ch === "$" && src[pos + 1] === "{") {
        advance(); // $
        advance(); // {
        const slice = src.slice(start, pos);
        const kind = isHead ? "TemplateHead" : "TemplateMiddle";
        return { tok: makeToken(kind, slice, makeSpan(start, sLine, sCol)), hasExpr: true };
      }
      advance();
    }
    report("E001", "unterminated template literal", makeSpan(start, sLine, sCol));
    return {
      tok: makeToken(isHead ? "NoSubTemplate" : "TemplateTail", src.slice(start, pos), makeSpan(start, sLine, sCol)),
      hasExpr: false,
    };
  }

  function scanString(quote) {
    const start = pos;
    const sLine = line;
    const sCol = col;
    advance(); // opening quote
    while (pos < len) {
      const ch = src[pos];
      if (ch === "\\") {
        advance();
        if (pos < len) advance();
        continue;
      }
      if (ch === quote) {
        advance();
        return makeToken("String", src.slice(start, pos), makeSpan(start, sLine, sCol));
      }
      if (isLineTerminator(ch)) {
        report("E001", "unterminated string literal", makeSpan(start, sLine, sCol));
        return makeToken("String", src.slice(start, pos), makeSpan(start, sLine, sCol));
      }
      advance();
    }
    report("E001", "unterminated string literal", makeSpan(start, sLine, sCol));
    return makeToken("String", src.slice(start, pos), makeSpan(start, sLine, sCol));
  }

  function scanRegex() {
    const start = pos;
    const sLine = line;
    const sCol = col;
    advance(); // /
    let inClass = false;
    while (pos < len) {
      const ch = src[pos];
      if (ch === "\\") {
        advance();
        if (pos < len && !isLineTerminator(src[pos])) advance();
        continue;
      }
      if (ch === "[") {
        inClass = true;
        advance();
        continue;
      }
      if (ch === "]") {
        inClass = false;
        advance();
        continue;
      }
      if (ch === "/" && !inClass) {
        advance();
        while (pos < len && isIdContinue(src[pos])) advance();
        return makeToken("Regex", src.slice(start, pos), makeSpan(start, sLine, sCol));
      }
      if (isLineTerminator(ch)) {
        report("E001", "unterminated regex literal", makeSpan(start, sLine, sCol));
        return makeToken("Regex", src.slice(start, pos), makeSpan(start, sLine, sCol));
      }
      advance();
    }
    report("E001", "unterminated regex literal", makeSpan(start, sLine, sCol));
    return makeToken("Regex", src.slice(start, pos), makeSpan(start, sLine, sCol));
  }

  function scanNumber() {
    const start = pos;
    const sLine = line;
    const sCol = col;
    if (src[pos] === "0" && (src[pos + 1] === "x" || src[pos + 1] === "X")) {
      advance();
      advance();
      while (pos < len && (isHexDigit(src[pos]) || src[pos] === "_")) advance();
    } else if (src[pos] === "0" && (src[pos + 1] === "b" || src[pos + 1] === "B")) {
      advance();
      advance();
      while (pos < len && (src[pos] === "0" || src[pos] === "1" || src[pos] === "_")) advance();
    } else if (src[pos] === "0" && (src[pos + 1] === "o" || src[pos + 1] === "O")) {
      advance();
      advance();
      while (pos < len && ((src[pos] >= "0" && src[pos] <= "7") || src[pos] === "_")) advance();
    } else {
      while (pos < len && (isDigit(src[pos]) || src[pos] === "_")) advance();
      if (src[pos] === "." && isDigit(src[pos + 1])) {
        advance();
        while (pos < len && (isDigit(src[pos]) || src[pos] === "_")) advance();
      }
      if (src[pos] === "e" || src[pos] === "E") {
        advance();
        if (src[pos] === "+" || src[pos] === "-") advance();
        while (pos < len && (isDigit(src[pos]) || src[pos] === "_")) advance();
      }
    }
    if (src[pos] === "n") advance();
    return makeToken("Number", src.slice(start, pos), makeSpan(start, sLine, sCol));
  }

  while (pos < len) {
    const ch = src[pos];

    // Horizontal whitespace
    if (isHorizSpace(ch)) {
      const start = pos;
      const sLine = line;
      const sCol = col;
      while (pos < len && isHorizSpace(src[pos])) advance();
      pendingTrivia.push({ kind: "space", text: src.slice(start, pos), span: makeSpan(start, sLine, sCol) });
      continue;
    }

    // Newline (preserved explicitly for ASI & macro trigger guards)
    if (isLineTerminator(ch)) {
      const start = pos;
      const sLine = line;
      const sCol = col;
      advance();
      const stream = currentStream();
      const last = stream[stream.length - 1];
      if (!last || last.kind !== "Newline" || pendingTrivia.length > 0) {
        pushToken(makeToken("Newline", "\n", makeSpan(start, sLine, sCol)));
      }
      continue;
    }

    // Line comment
    if (ch === "/" && src[pos + 1] === "/") {
      const start = pos;
      const sLine = line;
      const sCol = col;
      advance();
      advance();
      while (pos < len && !isLineTerminator(src[pos])) advance();
      pendingTrivia.push({ kind: "lineComment", text: src.slice(start, pos), span: makeSpan(start, sLine, sCol) });
      continue;
    }

    // Block comment
    if (ch === "/" && src[pos + 1] === "*") {
      const start = pos;
      const sLine = line;
      const sCol = col;
      advance();
      advance();
      let closed = false;
      while (pos < len) {
        if (src[pos] === "*" && src[pos + 1] === "/") {
          advance();
          advance();
          closed = true;
          break;
        }
        advance();
      }
      if (!closed) {
        report("E001", "unterminated block comment", makeSpan(start, sLine, sCol));
      }
      pendingTrivia.push({ kind: "blockComment", text: src.slice(start, pos), span: makeSpan(start, sLine, sCol) });
      continue;
    }

    // Strings
    if (ch === '"' || ch === "'") {
      pushToken(scanString(ch));
      continue;
    }

    // Template literals
    if (ch === "`") {
      const { tok, hasExpr } = scanTemplatePart(true);
      pushToken(tok);
      if (hasExpr) {
        // Push an open template interpolation group
        stack.push({ delim: "{", tokens: [], startSpan: tok.span, trivia: [], isTemplateExpr: true });
      }
      continue;
    }

    // Regex vs division
    if (ch === "/" && canStartRegex(currentStream())) {
      pushToken(scanRegex());
      continue;
    }

    // Escaped hash \# (emits literal # for JS private fields inside meta templates)
    if (ch === "\\" && src[pos + 1] === "#") {
      const start = pos;
      const sLine = line;
      const sCol = col;
      advance();
      advance();
      const t = makeToken("Punct", "#", makeSpan(start, sLine, sCol));
      t.escapedHash = true;
      pushToken(t);
      continue;
    }

    // Balanced delimiters: (, [, {
    if (ch === "(" || ch === "[" || ch === "{") {
      const start = pos;
      const sLine = line;
      const sCol = col;
      advance();
      const trivia = pendingTrivia;
      pendingTrivia = [];
      stack.push({ delim: ch, tokens: [], startSpan: makeSpan(start, sLine, sCol), trivia, isTemplateExpr: false });
      continue;
    }

    // Closing delimiters: ), ], }
    if (ch === ")" || ch === "]" || ch === "}") {
      const start = pos;
      const sLine = line;
      const sCol = col;
      advance();
      const closeSpan = makeSpan(start, sLine, sCol);
      const expected = ch === ")" ? "(" : ch === "]" ? "[" : "{";
      const top = stack[stack.length - 1];
      if (stack.length <= 1 || top.delim !== expected) {
        report("E001", `unmatched closing delimiter '${ch}'`, closeSpan);
        continue;
      }
      stack.pop();
      if (top.isTemplateExpr && ch === "}") {
        // Emit template expression inner group, then resume scanning template string
        const exprGroup = {
          kind: "Group",
          delim: "{",
          slice: "{...}",
          inner: top.tokens,
          span: top.startSpan,
          closeSpan,
          marks: new Set(),
          leadingTrivia: [],
          trailingTrivia: pendingTrivia,
          isTemplateExpr: true,
        };
        pendingTrivia = [];
        currentStream().push(exprGroup);
        const { tok, hasExpr } = scanTemplatePart(false);
        tok.leadingTrivia = [];
        currentStream().push(tok);
        if (hasExpr) {
          stack.push({ delim: "{", tokens: [], startSpan: tok.span, trivia: [], isTemplateExpr: true });
        }
        continue;
      }
      const groupTok = {
        kind: "Group",
        delim: top.delim,
        slice: top.delim + ch,
        inner: top.tokens,
        span: {
          fileId,
          start: top.startSpan.start,
          end: closeSpan.end,
          line: top.startSpan.line,
          col: top.startSpan.col,
        },
        closeSpan,
        marks: new Set(),
        leadingTrivia: top.trivia,
        trailingTrivia: pendingTrivia,
      };
      pendingTrivia = [];
      currentStream().push(groupTok);
      continue;
    }

    // Numbers
    if (isDigit(ch) || (ch === "." && isDigit(src[pos + 1]))) {
      pushToken(scanNumber());
      continue;
    }

    // Identifiers (including $ and _) — wait: check `$$` first so `$$target` lexes as `Punct("$$")`, `Ident("target")`
    if (ch === "$" && src[pos + 1] === "$") {
      const start = pos;
      const sLine = line;
      const sCol = col;
      advance();
      advance();
      pushToken(makeToken("Punct", "$$", makeSpan(start, sLine, sCol)));
      continue;
    }

    // Note: keep `$` as Punct when followed by `(`, `{`, `:`, `...`, OR before identifier for clean capture parsing!
    // Wait: in normal JS/TS, `$foo` is a valid identifier! Keeping `$foo` as a single Ident unless it's `$(` or `${` or `$...`
    // avoids breaking jQuery/template JS identifiers outside macros, while our macro matcher handles `$ident` cleanly!
    if (ch === "$" && (src[pos + 1] === "(" || src[pos + 1] === "{" || src.startsWith("$...", pos))) {
      const start = pos;
      const sLine = line;
      const sCol = col;
      if (src.startsWith("$...", pos)) {
        advance();
        advance();
        advance();
        advance();
        pushToken(makeToken("Punct", "$...", makeSpan(start, sLine, sCol)));
      } else {
        advance();
        pushToken(makeToken("Punct", "$", makeSpan(start, sLine, sCol)));
      }
      continue;
    }

    if (isIdStart(ch)) {
      const start = pos;
      const sLine = line;
      const sCol = col;
      advance();
      while (pos < len && isIdContinue(src[pos])) advance();
      pushToken(makeToken("Ident", src.slice(start, pos), makeSpan(start, sLine, sCol)));
      continue;
    }

    // Multi-char punctuation
    let matchedPunct = null;
    for (const p of MULTI_CHAR_PUNCT) {
      if (p === "$$") continue;
      if (src.startsWith(p, pos)) {
        matchedPunct = p;
        break;
      }
    }
    const start = pos;
    const sLine = line;
    const sCol = col;
    if (matchedPunct) {
      for (let k = 0; k < matchedPunct.length; k++) advance();
      pushToken(makeToken("Punct", matchedPunct, makeSpan(start, sLine, sCol)));
      continue;
    }

    // Single-char punctuation
    advance();
    pushToken(makeToken("Punct", ch, makeSpan(start, sLine, sCol)));
  }

  // Unclosed delimiters
  while (stack.length > 1) {
    const top = stack.pop();
    const closeDelim = top.delim === "(" ? ")" : top.delim === "[" ? "]" : "}";
    report("E001", `unclosed delimiter '${top.delim}', expected '${closeDelim}'`, top.startSpan);
    const groupTok = {
      kind: "Group",
      delim: top.delim,
      slice: top.delim + closeDelim,
      inner: top.tokens,
      span: top.startSpan,
      closeSpan: makeSpan(pos, line, col),
      marks: new Set(),
      leadingTrivia: top.trivia,
      trailingTrivia: [],
    };
    currentStream().push(groupTok);
  }

  const eofTok = makeToken("Eof", "", makeSpan(pos, line, col), pendingTrivia);
  root.push(eofTok);
  return root;
}

/**
 * Shallow-clone a TokenStream with fresh marks sets.
 * @param {Array<any>} tokens
 * @returns {Array<any>}
 */
export function cloneTokens(tokens) {
  return tokens.map((t) => cloneToken(t));
}

export function cloneToken(t) {
  const c = {
    ...t,
    marks: new Set(t.marks),
    leadingTrivia: t.leadingTrivia ? t.leadingTrivia.map((tr) => ({ ...tr })) : [],
  };
  if (t.kind === "Group" && t.inner) {
    c.inner = cloneTokens(t.inner);
  }
  return c;
}

/**
 * Stamp a MarkId onto all tokens originating from a template.
 */
export function stampMarks(tokens, markId) {
  for (const t of tokens) {
    if (!t.fromCapture) {
      t.marks.add(markId);
    }
    if (t.kind === "Group" && t.inner) {
      stampMarks(t.inner, markId);
    }
  }
  return tokens;
}

/**
 * Convert a TokenStream into normalized single-line text for CaptureView.text / #stringify.
 * @param {Array<any>} tokens
 * @returns {string}
 */
export function tokensToText(tokens) {
  const parts = [];
  let prev = null;
  for (const t of tokens) {
    if (t.kind === "Eof" || t.kind === "Newline") continue;
    let piece;
    if (t.kind === "Group") {
      if (t.isTemplateExpr) {
        piece = tokensToText(t.inner ?? []) + "}";
      } else {
        const close = t.delim === "(" ? ")" : t.delim === "[" ? "]" : "}";
        piece = t.delim + tokensToText(t.inner ?? []) + close;
      }
    } else {
      piece = t.slice;
    }
    if (prev && needsSpace(prev, t)) parts.push(" ");
    parts.push(piece);
    prev = t;
  }
  return parts.join("");
}

export function needsSpace(a, b) {
  if (!a || !b) return false;
  if (a.kind === "TemplateHead" || a.kind === "TemplateMiddle" || b.kind === "TemplateMiddle" || b.kind === "TemplateTail") {
    return false;
  }
  if (a.isTemplateExpr || b.isTemplateExpr) return false;
  const aWord = a.kind === "Ident" || a.kind === "Number" || a.kind === "Regex";
  const bWord = b.kind === "Ident" || b.kind === "Number" || b.kind === "Regex";
  if (aWord && bWord) return true;
  if (a.kind === "Punct" && b.kind === "Punct") {
    if (a.slice === "+" && (b.slice === "+" || b.slice === "++")) return true;
    if (a.slice === "-" && (b.slice === "-" || b.slice === "--")) return true;
    if (a.slice === "/" && (b.slice === "/" || b.slice === "*")) return true;
  }
  return false;
}

/**
 * Decode a String, NoSubTemplate, or Number literal token slice into a JS value.
 */
export function decodeLiteralValue(tok) {
  if (!tok) return undefined;
  if (tok.kind === "String") {
    const q = tok.slice[0];
    const body = tok.slice.slice(1, -1);
    if (q === '"') {
      try {
        return JSON.parse(tok.slice);
      } catch {
        return body;
      }
    }
    return body.replace(/\\(n|r|t|\\|'|"|0|u\{([0-9a-fA-F]+)\}|u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2}))/g, (_, esc, uBrace, u4, x2) => {
      if (esc === "n") return "\n";
      if (esc === "r") return "\r";
      if (esc === "t") return "\t";
      if (esc === "0") return "\0";
      if (uBrace) return String.fromCodePoint(parseInt(uBrace, 16));
      if (u4) return String.fromCharCode(parseInt(u4, 16));
      if (x2) return String.fromCharCode(parseInt(x2, 16));
      return esc;
    });
  }
  if (tok.kind === "NoSubTemplate") {
    return tok.slice.slice(1, -1);
  }
  if (tok.kind === "Number") {
    const clean = tok.slice.replace(/_/g, "");
    if (clean.endsWith("n")) return BigInt(clean.slice(0, -1));
    return Number(clean);
  }
  return undefined;
}
