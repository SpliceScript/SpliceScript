// Diagnostic types, error formatting, and Source Map v3 VLQ helpers.

export class SpsError extends Error {
  /**
   * @param {string} code - e.g. "E001", "E102", etc.
   * @param {string} message
   * @param {{ fileId?: number, file?: string, start?: number, end?: number, line?: number, col?: number } | null} [span]
   * @param {Array<{ name: string, callSpan?: any, defSpan?: any }>} [trace]
   * @param {any} [defSpan]
   */
  constructor(code, message, span = null, trace = [], defSpan = null) {
    super(`${code}: ${message}`);
    this.name = "SpsError";
    this.code = code;
    this.rawMessage = message;
    this.span = span;
    this.trace = trace;
    this.defSpan = defSpan;
  }
}

/**
 * Format an SpsError with call site snippet, optional macro def site, and capped trace.
 * @param {SpsError} err
 * @param {Map<number, { file: string, source: string }>} files
 * @param {{ verbose?: boolean }} [opts]
 */
export function formatDiagnostic(err, files, opts = {}) {
  const verbose = Boolean(opts.verbose);
  const lines = [];
  const fileEntry = err.span && files?.get(err.span.fileId);
  const loc = fileEntry
    ? `${fileEntry.file}:${err.span.line}:${err.span.col + 1}`
    : err.span?.file
      ? `${err.span.file}:${err.span.line ?? 1}:${(err.span.col ?? 0) + 1}`
      : "<input>";

  lines.push(`error[${err.code}]: ${err.rawMessage}`);
  lines.push(`  --> ${loc}`);
  if (fileEntry && err.span) {
    lines.push(...renderSnippet(fileEntry.source, err.span));
  }

  if (err.defSpan) {
    const defFile = files?.get(err.defSpan.fileId);
    if (defFile) {
      lines.push(`  note: macro defined at ${defFile.file}:${err.defSpan.line}:${err.defSpan.col + 1}`);
    }
  }

  if (err.trace && err.trace.length > 0) {
    const limit = verbose ? err.trace.length : Math.min(5, err.trace.length);
    lines.push("  expansion trace:");
    for (let i = 0; i < limit; i++) {
      const frame = err.trace[err.trace.length - 1 - i];
      const fEntry = frame.callSpan && files?.get(frame.callSpan.fileId);
      const floc = fEntry
        ? `${fEntry.file}:${frame.callSpan.line}:${frame.callSpan.col + 1}`
        : "<unknown>";
      lines.push(`    in macro '${frame.name}' at ${floc}`);
    }
    if (!verbose && err.trace.length > limit) {
      lines.push(`    ... (${err.trace.length - limit} more frames, pass --verbose to show all)`);
    }
  }
  return lines.join("\n");
}

function renderSnippet(source, span) {
  const srcLines = source.split(/\r\n|\r|\n|\u2028|\u2029/);
  const idx = Math.max(0, Math.min(srcLines.length - 1, (span.line ?? 1) - 1));
  const text = srcLines[idx] ?? "";
  const gutter = String(idx + 1);
  const pad = " ".repeat(gutter.length);
  const col = Math.max(0, span.col ?? 0);
  const len = Math.max(1, Math.min(Math.max(1, text.length - col), (span.end ?? col + 1) - (span.start ?? col)));
  return [
    `   ${pad} |`,
    `   ${gutter} | ${text}`,
    `   ${pad} | ${" ".repeat(col)}${"^".repeat(len)}`,
  ];
}

const VLQ_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

export function encodeVlq(value) {
  let vlq = value < 0 ? ((-value) << 1) + 1 : value << 1;
  let out = "";
  do {
    let digit = vlq & 31;
    vlq >>>= 5;
    if (vlq > 0) digit |= 32;
    out += VLQ_CHARS[digit];
  } while (vlq > 0);
  return out;
}

/**
 * Build a Source Map v3 object from recorded token mappings.
 * @param {string} outFile
 * @param {Array<{ file: string, source: string }>} sourcesList
 * @param {Array<{ genLine: number, genCol: number, srcIdx: number, srcLine: number, srcCol: number }>} mappings
 */
export function buildSourceMapV3(outFile, sourcesList, mappings) {
  const byLine = new Map();
  for (const m of mappings) {
    if (m.srcIdx < 0) continue;
    let arr = byLine.get(m.genLine);
    if (!arr) {
      arr = [];
      byLine.set(m.genLine, arr);
    }
    arr.push(m);
  }
  const maxLine = byLine.size > 0 ? Math.max(...byLine.keys()) : 0;
  let prevSrcIdx = 0;
  let prevSrcLine = 0;
  let prevSrcCol = 0;
  const lineStrings = [];

  for (let line = 0; line <= maxLine; line++) {
    const entries = byLine.get(line);
    if (!entries || entries.length === 0) {
      lineStrings.push("");
      continue;
    }
    entries.sort((a, b) => a.genCol - b.genCol);
    let prevGenCol = 0;
    const segs = [];
    for (const e of entries) {
      const sLine = Math.max(0, e.srcLine);
      const sCol = Math.max(0, e.srcCol);
      const gCol = Math.max(0, e.genCol);
      segs.push(
        encodeVlq(gCol - prevGenCol) +
          encodeVlq(e.srcIdx - prevSrcIdx) +
          encodeVlq(sLine - prevSrcLine) +
          encodeVlq(sCol - prevSrcCol)
      );
      prevGenCol = gCol;
      prevSrcIdx = e.srcIdx;
      prevSrcLine = sLine;
      prevSrcCol = sCol;
    }
    lineStrings.push(segs.join(","));
  }

  return {
    version: 3,
    file: outFile,
    sources: sourcesList.map((s) => s.file),
    sourcesContent: sourcesList.map((s) => s.source),
    names: [],
    mappings: lineStrings.join(";"),
  };
}
