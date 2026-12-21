export interface SyntaxToken {
  text: string;
  cls?: string;
}

const KEYWORDS = new Set([
  "async", "await", "fn", "pub", "struct", "enum", "impl", "trait", "let", "mut", "const", "use",
  "mod", "match", "if", "else", "for", "while", "loop", "return", "where", "type", "crate", "self",
  "Self", "Ok", "Err", "Some", "None", "Result", "Option", "Vec", "String", "PathBuf",
  "import", "export", "from", "default", "interface", "function", "class", "extends", "implements",
  "try", "catch", "finally", "throw", "new", "typeof", "keyof", "as", "readonly", "true", "false",
  "null", "undefined", "def", "lambda", "with", "yield", "pass", "raise", "SELECT", "FROM", "WHERE",
]);

const TOKEN_REGEX =
  /(\/\/.*$|#.*$)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|\b(\d+(?:\.\d+)?)\b|\b([A-Z][A-Za-z0-9_]*)\b|\b([a-zA-Z_][a-zA-Z0-9_]*)\b/gm;

export function tokenizeCodeLine(line: string, language?: string): SyntaxToken[] {
  if (!line) return [{ text: "" }];

  if (language === "json") {
    return tokenizeJsonLine(line);
  }

  const tokens: SyntaxToken[] = [];
  let lastIdx = 0;
  TOKEN_REGEX.lastIndex = 0;

  let match: RegExpExecArray | null;
  while ((match = TOKEN_REGEX.exec(line)) !== null) {
    if (match.index > lastIdx) {
      tokens.push({ text: line.slice(lastIdx, match.index) });
    }
    const [full, comment, str, num, pascal, ident] = match;
    if (comment) {
      tokens.push({ text: full, cls: "text-[var(--syn-comment)] italic" });
    } else if (str) {
      tokens.push({ text: full, cls: "text-[var(--syn-str)]" });
    } else if (num) {
      tokens.push({ text: full, cls: "text-[var(--syn-num)]" });
    } else if (pascal) {
      tokens.push({
        text: full,
        cls: KEYWORDS.has(pascal) ? "text-[var(--syn-kw)]" : "text-[var(--syn-type)]",
      });
    } else if (ident) {
      const nextChar = line[match.index + full.length];
      if (KEYWORDS.has(ident)) {
        tokens.push({ text: full, cls: "text-[var(--syn-kw)]" });
      } else if (nextChar === "(" || nextChar === "!") {
        tokens.push({ text: full, cls: "text-[var(--syn-fn)]" });
      } else {
        tokens.push({ text: full });
      }
    } else {
      tokens.push({ text: full });
    }
    lastIdx = match.index + full.length;
  }

  if (lastIdx < line.length) {
    tokens.push({ text: line.slice(lastIdx) });
  }

  return tokens;
}

const JSON_TOKEN_REGEX =
  /("(?:\\.|[^"\\])*")\s*:|("(?:\\.|[^"\\])*")|\b(true|false|null)\b|\b(-?\d+(?:\.\d+)?)\b/g;

function tokenizeJsonLine(line: string): SyntaxToken[] {
  const tokens: SyntaxToken[] = [];
  let lastIdx = 0;
  JSON_TOKEN_REGEX.lastIndex = 0;

  let match: RegExpExecArray | null;
  while ((match = JSON_TOKEN_REGEX.exec(line)) !== null) {
    if (match.index > lastIdx) {
      tokens.push({ text: line.slice(lastIdx, match.index) });
    }
    const [full, key, str, boolNull, num] = match;
    if (key) {
      tokens.push({ text: key, cls: "text-[var(--syn-key)]" });
      tokens.push({ text: full.slice(key.length) });
    } else if (str) {
      tokens.push({ text: str, cls: "text-[var(--syn-str)]" });
    } else if (boolNull) {
      tokens.push({ text: boolNull, cls: "text-[var(--syn-kw)]" });
    } else if (num) {
      tokens.push({ text: num, cls: "text-[var(--syn-num)]" });
    }
    lastIdx = match.index + full.length;
  }

  if (lastIdx < line.length) {
    tokens.push({ text: line.slice(lastIdx) });
  }
  return tokens;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}
