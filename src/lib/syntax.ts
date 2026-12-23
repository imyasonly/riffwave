export interface SyntaxToken {
  text: string;
  cls?: string;
}

const KW_COMMON = new Set([
  "if", "else", "for", "while", "do", "switch", "case", "default", "break", "continue",
  "return", "try", "catch", "finally", "throw", "new", "true", "false", "null", "void",
]);

const KW_RUST = new Set([
  "as", "async", "await", "break", "const", "continue", "crate", "dyn", "else", "enum",
  "extern", "false", "fn", "for", "if", "impl", "in", "let", "loop", "match", "mod", "move",
  "mut", "pub", "ref", "return", "self", "Self", "static", "struct", "super", "trait", "true",
  "type", "unsafe", "use", "where", "while", "yield", "macro_rules",
]);

const KW_JS = new Set([
  ...KW_COMMON, "async", "await", "class", "const", "debugger", "delete", "export", "extends",
  "from", "function", "get", "implements", "import", "in", "instanceof", "interface", "keyof",
  "let", "namespace", "of", "override", "package", "private", "protected", "public", "readonly",
  "satisfies", "set", "static", "super", "this", "type", "typeof", "undefined", "var", "yield",
  "declare", "abstract", "as", "is",
]);

const KW_PY = new Set([
  "False", "None", "True", "and", "as", "assert", "async", "await", "break", "class", "continue",
  "def", "del", "elif", "else", "except", "finally", "for", "from", "global", "if", "import",
  "in", "is", "lambda", "match", "case", "nonlocal", "not", "or", "pass", "raise", "return",
  "try", "while", "with", "yield", "self", "cls",
]);

const KW_GO = new Set([
  "break", "case", "chan", "const", "continue", "default", "defer", "else", "fallthrough",
  "for", "func", "go", "goto", "if", "import", "interface", "map", "package", "range", "return",
  "select", "struct", "switch", "type", "var", "true", "false", "nil", "iota",
]);

const KW_C_LIKE = new Set([
  ...KW_COMMON, "abstract", "auto", "bool", "byte", "char", "class", "const", "constexpr",
  "decimal", "delegate", "double", "enum", "event", "explicit", "extern", "final", "float",
  "friend", "fun", "val", "var", "inline", "int", "interface", "internal", "long", "namespace",
  "native", "override", "package", "private", "protected", "public", "record", "sealed", "short",
  "signed", "sizeof", "static", "struct", "synchronized", "template", "this", "throws", "typedef",
  "typename", "unsigned", "using", "virtual", "volatile", "include", "define", "ifdef", "endif",
  "contract", "mapping", "pragma", "solidity", "fn", "comptime", "defer", "errdefer",
]);

const KW_SHELL = new Set([
  "if", "then", "else", "elif", "fi", "for", "while", "until", "do", "done", "case", "esac",
  "in", "function", "select", "return", "exit", "export", "local", "readonly", "unset", "source",
  "echo", "printf", "cd", "pwd", "ls", "cp", "mv", "rm", "mkdir", "grep", "sed", "awk", "curl",
  "git", "cargo", "pnpm", "npm", "npx", "node", "python", "docker", "sudo", "true", "false",
  "param", "foreach", "where", "Set-Location", "Get-ChildItem", "Write-Host", "Select-String",
]);

const KW_DOCKER = new Set([
  "FROM", "AS", "RUN", "CMD", "LABEL", "MAINTAINER", "EXPOSE", "ENV", "ADD", "COPY",
  "ENTRYPOINT", "VOLUME", "USER", "WORKDIR", "ARG", "ONBUILD", "STOPSIGNAL", "HEALTHCHECK",
  "SHELL",
]);

const KW_SCHEMA = new Set([
  "type", "input", "interface", "enum", "union", "scalar", "query", "mutation", "subscription",
  "fragment", "implements", "directive", "extend", "schema", "message", "service", "rpc",
  "returns", "syntax", "package", "option", "repeated", "optional", "required", "oneof", "map",
  "model", "datasource", "generator", "resource", "data", "variable", "output", "module",
  "provider", "locals", "true", "false", "null",
]);

const SQL_KEYWORDS = new Set([
  "SELECT", "DISTINCT", "FROM", "WHERE", "AND", "OR", "NOT", "IN", "IS", "NULL", "AS", "ON",
  "JOIN", "INNER", "LEFT", "RIGHT", "FULL", "OUTER", "CROSS", "NATURAL", "USING", "GROUP", "BY",
  "HAVING", "ORDER", "ASC", "DESC", "NULLS", "FIRST", "LAST", "LIMIT", "OFFSET", "FETCH", "NEXT",
  "ROWS", "ONLY", "UNION", "ALL", "INTERSECT", "EXCEPT", "INSERT", "INTO", "VALUES", "UPDATE",
  "SET", "DELETE", "MERGE", "WITH", "RECURSIVE", "RETURNING", "CASE", "WHEN", "THEN", "ELSE",
  "END", "EXISTS", "BETWEEN", "LIKE", "ILIKE", "SIMILAR", "CAST", "CREATE", "ALTER", "DROP",
  "TRUNCATE", "TABLE", "TABLES", "VIEW", "MATERIALIZED", "INDEX", "UNIQUE", "TRIGGER", "FUNCTION",
  "PROCEDURE", "DATABASE", "SCHEMA", "IF", "REPLACE", "TEMP", "TEMPORARY", "GLOBAL", "UNLOGGED",
  "PRIMARY", "FOREIGN", "KEY", "REFERENCES", "CONSTRAINT", "DEFAULT", "CHECK", "AUTO_INCREMENT",
  "AUTOINCREMENT", "SERIAL", "BIGSERIAL", "ENGINE", "CHARSET", "COLLATE", "COMMENT", "BEGIN",
  "COMMIT", "ROLLBACK", "TRANSACTION", "GRANT", "REVOKE", "EXPLAIN", "ANALYZE", "PRAGMA", "OVER",
  "PARTITION", "WINDOW", "FILTER", "CONFLICT", "DO", "NOTHING", "TRUE", "FALSE", "CASCADE",
  "RESTRICT", "ADD", "COLUMN", "RENAME", "TO", "SHOW", "USE", "AFTER", "BEFORE", "EACH", "ROW",
  "DECLARE", "CURSOR", "LOOP", "ELSIF", "RETURNS", "LANGUAGE", "VOLATILE", "IMMUTABLE", "STABLE",
]);

const SQL_TYPES = new Set([
  "INT", "INTEGER", "BIGINT", "SMALLINT", "TINYINT", "MEDIUMINT", "SERIAL", "BIGSERIAL",
  "FLOAT", "DOUBLE", "REAL", "DECIMAL", "NUMERIC", "NUMBER", "CHAR", "VARCHAR", "NVARCHAR",
  "TEXT", "MEDIUMTEXT", "LONGTEXT", "BLOB", "BYTEA", "BINARY", "VARBINARY", "BOOLEAN", "BOOL",
  "DATE", "TIME", "DATETIME", "TIMESTAMP", "TIMESTAMPTZ", "INTERVAL", "UUID", "JSON", "JSONB",
  "XML", "ARRAY", "ENUM", "INET", "CIDR", "MONEY", "CLOB", "BIT",
]);

const SQL_FUNCS = new Set([
  "COUNT", "SUM", "AVG", "MIN", "MAX", "COALESCE", "NULLIF", "IFNULL", "NVL", "CONCAT",
  "SUBSTRING", "SUBSTR", "LENGTH", "CHAR_LENGTH", "LOWER", "UPPER", "TRIM", "LTRIM", "RTRIM",
  "REPLACE", "ROUND", "FLOOR", "CEIL", "ABS", "MOD", "POWER", "SQRT", "NOW", "CURRENT_TIMESTAMP",
  "CURRENT_DATE", "DATE_TRUNC", "EXTRACT", "TO_CHAR", "TO_DATE", "ROW_NUMBER", "RANK",
  "DENSE_RANK", "LAG", "LEAD", "FIRST_VALUE", "LAST_VALUE", "STRING_AGG", "GROUP_CONCAT",
  "JSON_EXTRACT", "JSON_BUILD_OBJECT", "ARRAY_AGG",
]);

const CSV_COLORS = [
  "text-[var(--syn-key)]",
  "text-[var(--syn-str)]",
  "text-[var(--syn-num)]",
  "text-[var(--syn-fn)]",
  "text-[var(--syn-type)]",
  "text-[var(--syn-kw)]",
];

function getKeywordSet(lang: string): Set<string> {
  switch (lang) {
    case "rust":
    case "rs":
      return KW_RUST;
    case "typescript":
    case "tsx":
    case "javascript":
    case "jsx":
    case "ts":
    case "js":
    case "vue":
    case "svelte":
    case "astro":
      return KW_JS;
    case "python":
    case "py":
      return KW_PY;
    case "go":
      return KW_GO;
    case "shell":
    case "sh":
    case "bash":
    case "zsh":
    case "fish":
    case "powershell":
    case "ps1":
    case "batch":
      return KW_SHELL;
    case "dockerfile":
      return KW_DOCKER;
    case "graphql":
    case "proto":
    case "prisma":
    case "terraform":
    case "hcl":
      return KW_SCHEMA;
    default:
      return KW_C_LIKE;
  }
}

function usesHashComment(lang: string): boolean {
  return (
    lang === "python" ||
    lang === "py" ||
    lang === "shell" ||
    lang === "sh" ||
    lang === "bash" ||
    lang === "zsh" ||
    lang === "fish" ||
    lang === "powershell" ||
    lang === "yaml" ||
    lang === "yml" ||
    lang === "toml" ||
    lang === "ini" ||
    lang === "dotenv" ||
    lang === "properties" ||
    lang === "dockerfile" ||
    lang === "makefile" ||
    lang === "cmake" ||
    lang === "gitignore" ||
    lang === "ruby" ||
    lang === "elixir" ||
    lang === "graphql" ||
    lang === "nginx" ||
    lang === "caddy" ||
    lang === "r" ||
    lang === "julia" ||
    lang === "nix" ||
    lang === "terraform"
  );
}

/**
 * Stateful multi-line document tokenizer supporting 40+ languages including SQL,
 * Markdown (with inner fenced code block highlighting), JSON/JSONC/JSONL, YAML,
 * TOML, INI/Dotenv, HTML/XML/SVG, CSS/SCSS/LESS, Diff, Log, and rainbow CSV/TSV.
 */
export function tokenizeDocument(text: string, language?: string): SyntaxToken[][] {
  const lang = (language || "plaintext").toLowerCase();
  const lines = text.split("\n");
  const out: SyntaxToken[][] = new Array(lines.length);

  let inBlockComment = false;
  let mdFenceLang: string | null = null;
  let mdFenceDelim: string | null = null;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (lang === "markdown" || lang === "md" || lang === "mdx") {
      const fenceMatch = line.match(/^\s*(`{3,}|~{3,})\s*([A-Za-z0-9_+-]*)/);
      if (fenceMatch) {
        if (!mdFenceDelim) {
          mdFenceDelim = fenceMatch[1];
          mdFenceLang = fenceMatch[2]?.toLowerCase() || "plaintext";
        } else if (line.trim().startsWith(mdFenceDelim.slice(0, 3))) {
          mdFenceDelim = null;
          mdFenceLang = null;
        }
        out[i] = [{ text: line, cls: "text-[var(--syn-comment)]" }];
        continue;
      }
      if (mdFenceDelim && mdFenceLang) {
        out[i] = tokenizeSingleLineStateful(line, mdFenceLang, { inBlockComment: false }).tokens;
        continue;
      }
      out[i] = tokenizeMarkdownLine(line);
      continue;
    }

    const res = tokenizeSingleLineStateful(line, lang, { inBlockComment });
    inBlockComment = res.inBlockComment;
    out[i] = res.tokens;
  }

  return out;
}

/** Backward-compatible single-line tokenizer */
export function tokenizeCodeLine(line: string, language?: string): SyntaxToken[] {
  if (!line) return [{ text: "" }];
  const lang = (language || "plaintext").toLowerCase();
  if (lang === "markdown" || lang === "md" || lang === "mdx") {
    return tokenizeMarkdownLine(line);
  }
  return tokenizeSingleLineStateful(line, lang, { inBlockComment: false }).tokens;
}

function tokenizeSingleLineStateful(
  line: string,
  lang: string,
  state: { inBlockComment: boolean }
): { tokens: SyntaxToken[]; inBlockComment: boolean } {
  if (!line) return { tokens: [{ text: "" }], inBlockComment: state.inBlockComment };

  if (lang === "json" || lang === "jsonl" || lang === "ndjson") {
    return { tokens: tokenizeJsonLine(line), inBlockComment: false };
  }
  if (lang === "jsonc" || lang === "json5") {
    return tokenizeJsoncLine(line, state.inBlockComment);
  }
  if (lang === "sql" || lang === "ddl" || lang === "dml" || lang === "psql" || lang === "mysql" || lang === "sqlite" || lang === "hql" || lang === "plsql") {
    return tokenizeSqlLine(line, state.inBlockComment);
  }
  if (lang === "xml" || lang === "svg" || lang === "html" || lang === "htm" || lang === "xaml" || lang === "plist" || lang === "vue" || lang === "svelte" || lang === "astro") {
    return tokenizeMarkupLine(line, state.inBlockComment);
  }
  if (lang === "css" || lang === "scss" || lang === "less") {
    return tokenizeCssLine(line, state.inBlockComment);
  }
  if (lang === "yaml" || lang === "yml") {
    return { tokens: tokenizeYamlLine(line), inBlockComment: false };
  }
  if (lang === "toml" || lang === "ini" || lang === "cfg" || lang === "conf" || lang === "dotenv" || lang === "properties") {
    return { tokens: tokenizeTomlIniLine(line, lang === "toml"), inBlockComment: false };
  }
  if (lang === "diff" || lang === "patch") {
    return { tokens: tokenizeDiffLine(line), inBlockComment: false };
  }
  if (lang === "log") {
    return { tokens: tokenizeLogLine(line), inBlockComment: false };
  }
  if (lang === "csv") {
    return { tokens: tokenizeDelimitedLine(line, ","), inBlockComment: false };
  }
  if (lang === "tsv") {
    return { tokens: tokenizeDelimitedLine(line, "\t"), inBlockComment: false };
  }
  if (lang === "http") {
    return { tokens: tokenizeHttpLine(line), inBlockComment: false };
  }

  return tokenizeGenericCodeLine(line, lang, state.inBlockComment);
}

function tokenizeSqlLine(
  line: string,
  startBlock: boolean
): { tokens: SyntaxToken[]; inBlockComment: boolean } {
  const tokens: SyntaxToken[] = [];
  let inBlock = startBlock;
  let i = 0;
  const len = line.length;

  const pushPlain = (text: string) => {
    if (!text) return;
    const prev = tokens[tokens.length - 1];
    if (prev && !prev.cls) prev.text += text;
    else tokens.push({ text });
  };

  while (i < len) {
    if (inBlock) {
      const end = line.indexOf("*/", i);
      if (end === -1) {
        tokens.push({ text: line.slice(i), cls: "text-[var(--syn-comment)]" });
        return { tokens, inBlockComment: true };
      }
      tokens.push({ text: line.slice(i, end + 2), cls: "text-[var(--syn-comment)]" });
      i = end + 2;
      inBlock = false;
      continue;
    }

    const ch = line[i];
    const next = line[i + 1];

    // Block comment
    if (ch === "/" && next === "*") {
      const end = line.indexOf("*/", i + 2);
      if (end === -1) {
        tokens.push({ text: line.slice(i), cls: "text-[var(--syn-comment)]" });
        return { tokens, inBlockComment: true };
      }
      tokens.push({ text: line.slice(i, end + 2), cls: "text-[var(--syn-comment)]" });
      i = end + 2;
      continue;
    }
    // Line comment `--` or `#`
    if ((ch === "-" && next === "-") || (ch === "#" && next !== ">")) {
      tokens.push({ text: line.slice(i), cls: "text-[var(--syn-comment)]" });
      return { tokens, inBlockComment: false };
    }
    // Single-quoted string
    if (ch === "'") {
      let j = i + 1;
      while (j < len) {
        if (line[j] === "\\" && j + 1 < len) {
          j += 2;
          continue;
        }
        if (line[j] === "'") {
          if (line[j + 1] === "'") {
            j += 2;
            continue;
          }
          j += 1;
          break;
        }
        j += 1;
      }
      tokens.push({ text: line.slice(i, j), cls: "text-[var(--syn-str)]" });
      i = j;
      continue;
    }
    // Quoted identifiers (`...`, "...")
    if (ch === "`" || ch === '"') {
      let j = i + 1;
      while (j < len && line[j] !== ch) j += 1;
      if (j < len) j += 1;
      tokens.push({ text: line.slice(i, j), cls: "text-[var(--syn-key)]" });
      i = j;
      continue;
    }
    // Parameters `:id`, `$1`, `@var`
    if ((ch === ":" || ch === "$" || ch === "@") && next && /[A-Za-z0-9_]/.test(next)) {
      let j = i + 1;
      while (j < len && /[A-Za-z0-9_$]/.test(line[j])) j += 1;
      tokens.push({ text: line.slice(i, j), cls: "text-[var(--syn-key)]" });
      i = j;
      continue;
    }
    // Numbers
    if (/[0-9]/.test(ch)) {
      let j = i;
      while (j < len && /[0-9.]/.test(line[j])) j += 1;
      tokens.push({ text: line.slice(i, j), cls: "text-[var(--syn-num)]" });
      i = j;
      continue;
    }
    // Identifiers / SQL keywords / types / functions
    if (/[A-Za-z_]/.test(ch)) {
      let j = i;
      while (j < len && /[A-Za-z0-9_$]/.test(line[j])) j += 1;
      const word = line.slice(i, j);
      const upper = word.toUpperCase();
      if (SQL_TYPES.has(upper)) {
        tokens.push({ text: word, cls: "text-[var(--syn-type)]" });
      } else if (SQL_FUNCS.has(upper) || line[j] === "(") {
        tokens.push({
          text: word,
          cls: SQL_KEYWORDS.has(upper) ? "text-[var(--syn-kw)]" : "text-[var(--syn-fn)]",
        });
      } else if (SQL_KEYWORDS.has(upper)) {
        tokens.push({ text: word, cls: "text-[var(--syn-kw)]" });
      } else {
        pushPlain(word);
      }
      i = j;
      continue;
    }

    pushPlain(ch);
    i += 1;
  }

  return { tokens, inBlockComment: inBlock };
}

function tokenizeGenericCodeLine(
  line: string,
  lang: string,
  startBlock: boolean
): { tokens: SyntaxToken[]; inBlockComment: boolean } {
  const tokens: SyntaxToken[] = [];
  const kws = getKeywordSet(lang);
  const hashComment = usesHashComment(lang);
  let inBlock = startBlock;
  let i = 0;
  const len = line.length;

  const pushPlain = (text: string) => {
    if (!text) return;
    const prev = tokens[tokens.length - 1];
    if (prev && !prev.cls) prev.text += text;
    else tokens.push({ text });
  };

  while (i < len) {
    if (inBlock) {
      const end = line.indexOf("*/", i);
      if (end === -1) {
        tokens.push({ text: line.slice(i), cls: "text-[var(--syn-comment)]" });
        return { tokens, inBlockComment: true };
      }
      tokens.push({ text: line.slice(i, end + 2), cls: "text-[var(--syn-comment)]" });
      i = end + 2;
      inBlock = false;
      continue;
    }

    const ch = line[i];
    const next = line[i + 1];

    if (ch === "/" && next === "/") {
      tokens.push({ text: line.slice(i), cls: "text-[var(--syn-comment)]" });
      return { tokens, inBlockComment: false };
    }
    if (ch === "/" && next === "*") {
      const end = line.indexOf("*/", i + 2);
      if (end === -1) {
        tokens.push({ text: line.slice(i), cls: "text-[var(--syn-comment)]" });
        return { tokens, inBlockComment: true };
      }
      tokens.push({ text: line.slice(i, end + 2), cls: "text-[var(--syn-comment)]" });
      i = end + 2;
      continue;
    }
    if (hashComment && ch === "#" && (i === 0 || /\s/.test(line[i - 1]) || !/[a-zA-Z0-9_]/.test(line[i - 1]))) {
      tokens.push({ text: line.slice(i), cls: "text-[var(--syn-comment)]" });
      return { tokens, inBlockComment: false };
    }
    if (lang === "lua" && ch === "-" && next === "-") {
      tokens.push({ text: line.slice(i), cls: "text-[var(--syn-comment)]" });
      return { tokens, inBlockComment: false };
    }
    // Decorators / attributes
    if (ch === "@" && next && /[A-Za-z_]/.test(next)) {
      let j = i + 1;
      while (j < len && /[A-Za-z0-9_.]/.test(line[j])) j += 1;
      tokens.push({ text: line.slice(i, j), cls: "text-[var(--syn-type)]" });
      i = j;
      continue;
    }
    // Strings
    if (ch === '"' || ch === "'" || ch === "`") {
      let j = i + 1;
      while (j < len) {
        if (line[j] === "\\" && j + 1 < len) {
          j += 2;
          continue;
        }
        if (line[j] === ch) {
          j += 1;
          break;
        }
        j += 1;
      }
      tokens.push({ text: line.slice(i, j), cls: "text-[var(--syn-str)]" });
      i = j;
      continue;
    }
    // Numbers
    if (/[0-9]/.test(ch)) {
      let j = i;
      while (j < len && /[0-9a-fA-FxXoObB_.]/.test(line[j])) j += 1;
      tokens.push({ text: line.slice(i, j), cls: "text-[var(--syn-num)]" });
      i = j;
      continue;
    }
    // Identifiers / keywords
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i;
      while (j < len && /[A-Za-z0-9_$-]/.test(line[j]) && !(lang !== "shell" && lang !== "dockerfile" && line[j] === "-")) {
        j += 1;
      }
      const word = line.slice(i, j);
      if (kws.has(word) || (lang === "dockerfile" && kws.has(word.toUpperCase()))) {
        tokens.push({ text: word, cls: "text-[var(--syn-kw)]" });
      } else if (line[j] === "(" || line[j] === "!") {
        tokens.push({ text: word, cls: "text-[var(--syn-fn)]" });
      } else if (/^[A-Z][A-Za-z0-9_]*$/.test(word) && word.length > 1) {
        tokens.push({ text: word, cls: "text-[var(--syn-type)]" });
      } else {
        pushPlain(word);
      }
      i = j;
      continue;
    }

    pushPlain(ch);
    i += 1;
  }

  return { tokens, inBlockComment: inBlock };
}

const JSON_TOKEN_REGEX =
  /("(?:\\.|[^"\\])*")\s*:|("(?:\\.|[^"\\])*")|\b(true|false|null)\b|\b(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\b/g;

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

function tokenizeJsoncLine(
  line: string,
  startBlock: boolean
): { tokens: SyntaxToken[]; inBlockComment: boolean } {
  if (startBlock) {
    const end = line.indexOf("*/");
    if (end === -1) {
      return { tokens: [{ text: line, cls: "text-[var(--syn-comment)]" }], inBlockComment: true };
    }
    return {
      tokens: [
        { text: line.slice(0, end + 2), cls: "text-[var(--syn-comment)]" },
        ...tokenizeJsonLine(line.slice(end + 2)),
      ],
      inBlockComment: false,
    };
  }
  const trimmed = line.trimStart();
  if (trimmed.startsWith("//")) {
    return { tokens: [{ text: line, cls: "text-[var(--syn-comment)]" }], inBlockComment: false };
  }
  const blockStart = line.indexOf("/*");
  if (blockStart !== -1 && line.indexOf('"', 0) > blockStart) {
    const end = line.indexOf("*/", blockStart + 2);
    if (end === -1) {
      return {
        tokens: [
          ...tokenizeJsonLine(line.slice(0, blockStart)),
          { text: line.slice(blockStart), cls: "text-[var(--syn-comment)]" },
        ],
        inBlockComment: true,
      };
    }
  }
  return { tokens: tokenizeJsonLine(line), inBlockComment: false };
}

function tokenizeMarkupLine(
  line: string,
  startComment: boolean
): { tokens: SyntaxToken[]; inBlockComment: boolean } {
  const tokens: SyntaxToken[] = [];
  let inComment = startComment;
  let i = 0;
  const len = line.length;

  while (i < len) {
    if (inComment) {
      const end = line.indexOf("-->", i);
      if (end === -1) {
        tokens.push({ text: line.slice(i), cls: "text-[var(--syn-comment)]" });
        return { tokens, inBlockComment: true };
      }
      tokens.push({ text: line.slice(i, end + 3), cls: "text-[var(--syn-comment)]" });
      i = end + 3;
      inComment = false;
      continue;
    }

    if (line.startsWith("<!--", i)) {
      const end = line.indexOf("-->", i + 4);
      if (end === -1) {
        tokens.push({ text: line.slice(i), cls: "text-[var(--syn-comment)]" });
        return { tokens, inBlockComment: true };
      }
      tokens.push({ text: line.slice(i, end + 3), cls: "text-[var(--syn-comment)]" });
      i = end + 3;
      continue;
    }

    if (line[i] === "<") {
      const close = line.indexOf(">", i + 1);
      const end = close === -1 ? len : close + 1;
      const chunk = line.slice(i, end);
      const attrRegex = /(<\/?[\w:.-]+|\/?>)|([\w:.-]+)(=)("[^"]*"|'[^']*')/g;
      let last = 0;
      let m: RegExpExecArray | null;
      while ((m = attrRegex.exec(chunk)) !== null) {
        if (m.index > last) tokens.push({ text: chunk.slice(last, m.index) });
        if (m[1]) tokens.push({ text: m[1], cls: "text-[var(--syn-kw)]" });
        else {
          tokens.push({ text: m[2], cls: "text-[var(--syn-key)]" });
          tokens.push({ text: m[3] });
          tokens.push({ text: m[4], cls: "text-[var(--syn-str)]" });
        }
        last = m.index + m[0].length;
      }
      if (last < chunk.length) tokens.push({ text: chunk.slice(last) });
      i = end;
      continue;
    }

    const nextLt = line.indexOf("<", i);
    const end = nextLt === -1 ? len : nextLt;
    tokens.push({ text: line.slice(i, end) });
    i = end;
  }

  return { tokens, inBlockComment: inComment };
}

function tokenizeCssLine(
  line: string,
  startBlock: boolean
): { tokens: SyntaxToken[]; inBlockComment: boolean } {
  if (startBlock) {
    const end = line.indexOf("*/");
    if (end === -1) {
      return { tokens: [{ text: line, cls: "text-[var(--syn-comment)]" }], inBlockComment: true };
    }
    return {
      tokens: [
        { text: line.slice(0, end + 2), cls: "text-[var(--syn-comment)]" },
        ...tokenizeCssLine(line.slice(end + 2), false).tokens,
      ],
      inBlockComment: false,
    };
  }
  const tokens: SyntaxToken[] = [];
  const regex = /(\/\*.*?\*\/|\/\*.*$)|(@[a-zA-Z-]+)|("[^"]*"|'[^']*')|(#[0-9a-fA-F]{3,8}\b)|(\b-?\d+(?:\.\d+)?(?:px|rem|em|vh|vw|%|s|ms|deg|fr)?\b)|([a-zA-Z-]+(?=\s*:))/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let openBlock = false;
  while ((m = regex.exec(line)) !== null) {
    if (m.index > last) tokens.push({ text: line.slice(last, m.index) });
    const [full, comment, atRule, str, hex, num, prop] = m;
    if (comment) {
      tokens.push({ text: full, cls: "text-[var(--syn-comment)]" });
      if (!comment.endsWith("*/")) openBlock = true;
    } else if (atRule) {
      tokens.push({ text: full, cls: "text-[var(--syn-kw)]" });
    } else if (str) {
      tokens.push({ text: full, cls: "text-[var(--syn-str)]" });
    } else if (hex) {
      tokens.push({ text: full, cls: "text-[var(--syn-type)]" });
    } else if (num) {
      tokens.push({ text: full, cls: "text-[var(--syn-num)]" });
    } else if (prop) {
      tokens.push({ text: full, cls: "text-[var(--syn-key)]" });
    }
    last = m.index + full.length;
  }
  if (last < line.length) tokens.push({ text: line.slice(last) });
  return { tokens, inBlockComment: openBlock };
}

function tokenizeYamlLine(line: string): SyntaxToken[] {
  const trimmed = line.trimStart();
  if (trimmed.startsWith("#")) return [{ text: line, cls: "text-[var(--syn-comment)]" }];
  const m = line.match(/^(\s*(?:-\s+)?)([A-Za-z0-9_."'/-]+)(\s*:)(.*)$/);
  if (!m) return [{ text: line }];
  const [, prefix, key, colon, rest] = m;
  const tokens: SyntaxToken[] = [];
  if (prefix) tokens.push({ text: prefix });
  tokens.push({ text: key, cls: "text-[var(--syn-key)]" });
  tokens.push({ text: colon });
  const rTrim = rest.trim();
  if (/^(true|false|null|~)$/i.test(rTrim)) {
    tokens.push({ text: rest, cls: "text-[var(--syn-kw)]" });
  } else if (/^-?\d+(\.\d+)?$/.test(rTrim)) {
    tokens.push({ text: rest, cls: "text-[var(--syn-num)]" });
  } else if (rest) {
    tokens.push({ text: rest, cls: "text-[var(--syn-str)]" });
  }
  return tokens;
}

function tokenizeTomlIniLine(line: string, isToml: boolean): SyntaxToken[] {
  const trimmed = line.trimStart();
  if (trimmed.startsWith("#") || (!isToml && trimmed.startsWith(";"))) {
    return [{ text: line, cls: "text-[var(--syn-comment)]" }];
  }
  if (/^\s*\[/.test(line) && /\]\s*(?:#.*)?$/.test(line)) {
    return [{ text: line, cls: "text-[var(--syn-type)]" }];
  }
  const m = line.match(/^(\s*(?:export\s+)?)([A-Za-z0-9_."'/-]+)(\s*=\s*)(.*)$/);
  if (!m) return [{ text: line }];
  const [, prefix, key, eq, val] = m;
  const vt = val.trim();
  const valCls = /^(true|false)$/i.test(vt)
    ? "text-[var(--syn-kw)]"
    : /^-?\d+(\.\d+)?$/.test(vt)
      ? "text-[var(--syn-num)]"
      : "text-[var(--syn-str)]";
  return [
    ...(prefix ? [{ text: prefix }] : []),
    { text: key, cls: "text-[var(--syn-key)]" },
    { text: eq },
    { text: val, cls: valCls },
  ];
}

function tokenizeMarkdownLine(line: string): SyntaxToken[] {
  if (/^\s{0,3}#{1,6}\s+/.test(line)) {
    return [{ text: line, cls: "text-[var(--syn-kw)] font-semibold" }];
  }
  if (/^\s*>\s?/.test(line)) {
    return [{ text: line, cls: "text-[var(--syn-comment)]" }];
  }
  const tokens: SyntaxToken[] = [];
  const regex = /(`[^`]+`)|(\*\*[^*]+\*\*)|(\[[^\]]+\]\([^)]+\))/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(line)) !== null) {
    if (m.index > last) tokens.push({ text: line.slice(last, m.index) });
    if (m[1]) tokens.push({ text: m[1], cls: "text-[var(--syn-str)]" });
    else if (m[2]) tokens.push({ text: m[2], cls: "font-semibold text-[var(--syn-key)]" });
    else if (m[3]) tokens.push({ text: m[3], cls: "text-[var(--syn-fn)]" });
    last = m.index + m[0].length;
  }
  if (last < line.length) tokens.push({ text: line.slice(last) });
  return tokens;
}

function tokenizeDiffLine(line: string): SyntaxToken[] {
  if (line.startsWith("@@")) return [{ text: line, cls: "text-[var(--accent-cyan)]" }];
  if (line.startsWith("+")) return [{ text: line, cls: "text-[var(--status-ok)]" }];
  if (line.startsWith("-")) return [{ text: line, cls: "text-[var(--status-err)]" }];
  return [{ text: line }];
}

function tokenizeLogLine(line: string): SyntaxToken[] {
  if (/\b(ERROR|FATAL|PANIC|CRITICAL)\b/.test(line)) {
    return [{ text: line, cls: "text-[var(--status-err)]" }];
  }
  if (/\b(WARN|WARNING)\b/.test(line)) {
    return [{ text: line, cls: "text-[var(--status-warn)]" }];
  }
  if (/\b(INFO|DEBUG|TRACE)\b/.test(line)) {
    return [{ text: line, cls: "text-[var(--accent-cyan)]" }];
  }
  return [{ text: line }];
}

function tokenizeDelimitedLine(line: string, delim: string): SyntaxToken[] {
  const tokens: SyntaxToken[] = [];
  let col = 0;
  let i = 0;
  let start = 0;
  let inQuotes = false;
  while (i < line.length) {
    const ch = line[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (!inQuotes && ch === delim) {
      tokens.push({ text: line.slice(start, i), cls: CSV_COLORS[col % CSV_COLORS.length] });
      tokens.push({ text: delim, cls: "text-[var(--text-faint)]" });
      col += 1;
      start = i + 1;
    }
    i += 1;
  }
  tokens.push({ text: line.slice(start), cls: CSV_COLORS[col % CSV_COLORS.length] });
  return tokens;
}

function tokenizeHttpLine(line: string): SyntaxToken[] {
  const trimmed = line.trimStart();
  if (trimmed.startsWith("#") || trimmed.startsWith("//")) {
    return [{ text: line, cls: "text-[var(--syn-comment)]" }];
  }
  const req = line.match(/^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+(.+)$/);
  if (req) {
    return [
      { text: req[1], cls: "text-[var(--syn-kw)] font-semibold" },
      { text: " " },
      { text: req[2], cls: "text-[var(--syn-str)]" },
    ];
  }
  const hdr = line.match(/^([A-Za-z0-9-]+)(:)(.*)$/);
  if (hdr) {
    return [
      { text: hdr[1], cls: "text-[var(--syn-key)]" },
      { text: hdr[2] },
      { text: hdr[3], cls: "text-[var(--syn-str)]" },
    ];
  }
  return [{ text: line }];
}

/** Extract unique hex color literals from CSS/SCSS/LESS/SVG/JSON text for swatch chips. */
export function extractColorSwatches(text: string, maxCount = 16): string[] {
  const found = new Set<string>();
  const regex = /#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3})\b/g;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(text)) !== null) {
    found.add(m[0].toLowerCase());
    if (found.size >= maxCount) break;
  }
  return Array.from(found);
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}
