import path from "node:path";

const C_STYLE_EXTS = new Set([".ts", ".tsx", ".js", ".mjs", ".cjs", ".go", ".rs"]);
const HASH_STYLE_EXTS = new Set([".py", ".sh", ".bash", ".zsh"]);
const REGEX_PRECEDER_RE =
  /(?:^|[([{:;,=!?&|^~+\-*%<>]|\b(?:return|case|throw|typeof|void|yield|await|in|of|else))\s*$/;
const RUST_CFG_TEST_RE = /^#\[\s*cfg\s*\(\s*(?:test|all\s*\(\s*test\b[^)]*\))\s*\)\s*\]/;

export function countLines(content) {
  if (content.length === 0) return 0;
  return content.replace(/\r?\n$/, "").split(/\r?\n/).length;
}

function countNonEmptyLines(text) {
  if (text.length === 0) return 0;
  let count = 0;
  for (const line of text.split(/\r?\n/)) {
    if (/\S/.test(line)) count += 1;
  }
  return count;
}

function pushBlankPreservingNewlines(out, text) {
  for (let i = 0; i < text.length; i += 1) {
    out.push(text[i] === "\n" ? "\n" : " ");
  }
}

function scanQuoted(src, start, quote, { allowNewlines = false } = {}) {
  let i = start + 1;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "\\" && i + 1 < src.length) {
      i += 2;
      continue;
    }
    if (!allowNewlines && ch === "\n") return i;
    if (ch === quote) return i + 1;
    i += 1;
  }
  return i;
}

function scanRustRawString(src, start) {
  let i = start;
  if (src[i] === "b" || src[i] === "c") i += 1;
  if (src[i] !== "r") return -1;
  if (start > 0 && /[A-Za-z0-9_]/.test(src[start - 1])) return -1;
  i += 1;
  let hashes = 0;
  while (src[i] === "#") {
    hashes += 1;
    i += 1;
  }
  if (src[i] !== '"') return -1;
  const closer = `"${"#".repeat(hashes)}`;
  const endIdx = src.indexOf(closer, i + 1);
  return endIdx === -1 ? src.length : endIdx + closer.length;
}

function scanRustCharLiteral(src, start) {
  if (src[start] !== "'") return -1;
  const next = src[start + 1];
  if (!next || next === "\n") return -1;
  if (next === "\\") {
    let i = start + 2;
    while (i < src.length && src[i] !== "'" && src[i] !== "\n") i += 1;
    return src[i] === "'" ? i + 1 : -1;
  }
  return src[start + 2] === "'" ? start + 3 : -1;
}

function scanBlockComment(src, start, nested) {
  let depth = 1;
  let i = start + 2;
  while (i < src.length && depth > 0) {
    if (nested && src[i] === "/" && src[i + 1] === "*") {
      depth += 1;
      i += 2;
    } else if (src[i] === "*" && src[i + 1] === "/") {
      depth -= 1;
      i += 2;
    } else {
      i += 1;
    }
  }
  return i;
}

function scanJsRegexLiteral(src, start) {
  let i = start + 1;
  let inClass = false;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "\n") return -1;
    if (ch === "\\" && i + 1 < src.length) {
      i += 2;
      continue;
    }
    if (ch === "[") inClass = true;
    else if (ch === "]") inClass = false;
    else if (ch === "/" && !inClass) return i + 1;
    i += 1;
  }
  return -1;
}

function scanRustAttribute(src, start) {
  let depth = 0;
  let i = start + 1;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '"') {
      i = scanQuoted(src, i, '"', { allowNewlines: true });
      continue;
    }
    if (ch === "[") depth += 1;
    else if (ch === "]") {
      depth -= 1;
      if (depth <= 0) return i + 1;
    }
    i += 1;
  }
  return i;
}

function tryConsumeRustNonCode(src, i) {
  if (src[i] === "/" && src[i + 1] === "/") {
    const nl = src.indexOf("\n", i + 2);
    return nl === -1 ? src.length : nl;
  }
  if (src[i] === "/" && src[i + 1] === "*") return scanBlockComment(src, i, true);
  const rawEnd = scanRustRawString(src, i);
  if (rawEnd !== -1) return rawEnd;
  if (src[i] === '"') return scanQuoted(src, i, '"', { allowNewlines: true });
  return scanRustCharLiteral(src, i);
}

function emitSlice(out, src, start, end, skip) {
  const slice = src.slice(start, end);
  if (skip) pushBlankPreservingNewlines(out, slice);
  else out.push(slice);
}

function stepRustCfgChar(ctx, ch, out) {
  if (ch === "{") {
    if (ctx.state === "pending" && ctx.braceDepth === ctx.targetDepth) ctx.state = "body";
    ctx.braceDepth += 1;
    out.push(ctx.state !== "normal" ? " " : ch);
    return;
  }
  if (ch === "}") {
    ctx.braceDepth = Math.max(0, ctx.braceDepth - 1);
    if (ctx.state === "body" && ctx.braceDepth === ctx.targetDepth) {
      out.push(" ");
      ctx.state = "normal";
      return;
    }
    out.push(ctx.state !== "normal" ? " " : ch);
    return;
  }
  if (ch === ";" && ctx.state === "pending" && ctx.braceDepth === ctx.targetDepth) {
    out.push(" ");
    ctx.state = "normal";
    return;
  }
  out.push(ctx.state !== "normal" && ch !== "\n" ? " " : ch);
}

export function stripRustInlineTests(src) {
  const out = [];
  const ctx = { braceDepth: 0, state: "normal", targetDepth: 0 };
  let i = 0;

  while (i < src.length) {
    const nonCodeEnd = tryConsumeRustNonCode(src, i);
    if (nonCodeEnd !== -1) {
      emitSlice(out, src, i, nonCodeEnd, ctx.state !== "normal");
      i = nonCodeEnd;
      continue;
    }
    if (src[i] === "#" && src[i + 1] === "[" && ctx.state !== "body") {
      const attrEnd = scanRustAttribute(src, i);
      if (ctx.state === "pending" || RUST_CFG_TEST_RE.test(src.slice(i, attrEnd))) {
        if (ctx.state === "normal") {
          ctx.state = "pending";
          ctx.targetDepth = ctx.braceDepth;
        }
        emitSlice(out, src, i, attrEnd, true);
        i = attrEnd;
        continue;
      }
    }
    stepRustCfgChar(ctx, src[i], out);
    i += 1;
  }

  return out.join("");
}

function canStartJsRegex(src, i) {
  return REGEX_PRECEDER_RE.test(src.slice(Math.max(0, i - 16), i));
}

function tryConsumeCStyleToken(src, i, { isRust, isJsLike }) {
  const ch = src[i];
  const next = src[i + 1];
  if (ch === "/" && next === "/") {
    const nl = src.indexOf("\n", i + 2);
    return { end: nl === -1 ? src.length : nl, isComment: true };
  }
  if (ch === "/" && next === "*") {
    return { end: scanBlockComment(src, i, isRust), isComment: true };
  }
  if (isRust) {
    const rawEnd = scanRustRawString(src, i);
    if (rawEnd !== -1) return { end: rawEnd, isComment: false };
    const charEnd = scanRustCharLiteral(src, i);
    if (charEnd !== -1) return { end: charEnd, isComment: false };
  }
  if (ch === '"' || (!isRust && (ch === "'" || ch === "`"))) {
    return {
      end: scanQuoted(src, i, ch, { allowNewlines: ch === "`" || isRust }),
      isComment: false,
    };
  }
  if (isJsLike && ch === "/" && canStartJsRegex(src, i)) {
    const reEnd = scanJsRegexLiteral(src, i);
    if (reEnd !== -1) return { end: reEnd, isComment: false };
  }
  return null;
}

function stripCStyleComments(src, ext) {
  const flags = {
    isRust: ext === ".rs",
    isJsLike: ext === ".ts" || ext === ".tsx" || ext === ".js" || ext === ".mjs" || ext === ".cjs",
  };
  const out = [];
  let i = 0;

  while (i < src.length) {
    const token = tryConsumeCStyleToken(src, i, flags);
    if (token) {
      emitSlice(out, src, i, token.end, token.isComment);
      i = token.end;
      continue;
    }
    out.push(src[i]);
    i += 1;
  }
  return out.join("");
}

function stripCssComments(src) {
  const out = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "/" && src[i + 1] === "*") {
      const end = scanBlockComment(src, i, false);
      pushBlankPreservingNewlines(out, src.slice(i, end));
      i = end;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const end = scanQuoted(src, i, ch);
      out.push(src.slice(i, end));
      i = end;
      continue;
    }
    out.push(ch);
    i += 1;
  }
  return out.join("");
}

function stepHashLine(line, isPython, state, kept) {
  const trimmed = line.trim();
  if (state.docDelim) {
    if (trimmed.includes(state.docDelim)) state.docDelim = null;
    return;
  }
  if (state.codeTriple) {
    kept.push(line);
    if (trimmed.includes(state.codeTriple)) state.codeTriple = null;
    return;
  }
  if (!trimmed || trimmed.startsWith("#")) return;
  if (isPython) {
    const docMatch = /^(?:[rRuUfFbB]{0,2})("""|''')/.exec(trimmed);
    if (docMatch) {
      if (!trimmed.slice(docMatch[0].length).includes(docMatch[1])) state.docDelim = docMatch[1];
      return;
    }
    const assignTriple = /("""|''')/.exec(trimmed);
    if (assignTriple && trimmed.split(assignTriple[1]).length % 2 === 0) {
      state.codeTriple = assignTriple[1];
    }
  }
  kept.push(line);
}

function stripPythonAndHashComments(src, isPython) {
  const kept = [];
  const state = { docDelim: null, codeTriple: null };
  for (const line of src.split(/\r?\n/)) {
    stepHashLine(line, isPython, state, kept);
  }
  return kept.join("\n");
}

function stripAstroComments(src) {
  const stripTemplate = (text) =>
    text.replace(/<!--[\s\S]*?-->|\{\/\*[\s\S]*?\*\/\}/g, (m) => m.replace(/[^\n]/g, " "));
  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(src);
  if (!fmMatch) return stripTemplate(src);
  return `${stripCStyleComments(fmMatch[1], ".ts")}\n${stripTemplate(src.slice(fmMatch[0].length))}`;
}

export function countLogicalLines(content, ext = "", { ignoreInlineTests = true } = {}) {
  if (content.length === 0) return 0;
  const normExt = ext ? (ext.startsWith(".") ? ext.toLowerCase() : `.${ext.toLowerCase()}`) : "";
  const working = normExt === ".rs" && ignoreInlineTests ? stripRustInlineTests(content) : content;

  if (C_STYLE_EXTS.has(normExt)) return countNonEmptyLines(stripCStyleComments(working, normExt));
  if (normExt === ".css") return countNonEmptyLines(stripCssComments(working));
  if (HASH_STYLE_EXTS.has(normExt)) {
    return countNonEmptyLines(stripPythonAndHashComments(working, normExt === ".py"));
  }
  if (normExt === ".astro") return countNonEmptyLines(stripAstroComments(working));
  return countNonEmptyLines(working);
}

export function measureFileLines(
  content,
  relPath,
  { countMode = "logical", ignoreInlineTests = true } = {}
) {
  if (countMode === "raw") return countLines(content);
  return countLogicalLines(content, path.extname(relPath), { ignoreInlineTests });
}
