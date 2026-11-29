/**
 * Quark reads `[http] trusted_proxies` from quark.toml: an array of addresses and ranges whose
 * X-Forwarded-For and X-Forwarded-Proto it believes. Without it, only loopback is trusted. Gluon
 * changes that one key and leaves every other line, comment and blank as the person wrote it.
 */

const TABLE_RE = /^\s*\[\s*([A-Za-z0-9_.\s"'-]+?)\s*\]\s*(#.*)?$/;
const ARRAY_TABLE_RE = /^\s*\[\[/;
const KEY_RE = (key: string) => new RegExp(`^\\s*${key.replace(/\./g, "\\s*\\.\\s*")}\\s*=`);

/** Where a value that may run over several lines ([ ... ]) ends. */
function valueEnd(lines: string[], start: number): number {
  let depth = 0;
  let quote: string | null = null;
  for (let i = start; i < lines.length; i++) {
    const line = lines[i]!;
    const from = i === start ? line.indexOf("=") + 1 : 0;
    for (let j = from; j < line.length; j++) {
      const ch = line[j]!;
      if (quote) {
        if (ch === "\\" && quote === '"') j++;
        else if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") quote = ch;
      else if (ch === "#") break;
      else if (ch === "[") depth++;
      else if (ch === "]") depth--;
    }
    if (depth <= 0) return i;
  }
  return lines.length - 1;
}

const tableOf = (line: string) => {
  if (ARRAY_TABLE_RE.test(line)) return "[[array]]";
  const m = line.match(TABLE_RE);
  return m ? m[1]!.replace(/\s+/g, "").replace(/["']/g, "") : null;
};

interface Found {
  start: number;
  end: number;
}

/** The trusted_proxies line(s), under [http] or as http.trusted_proxies before any table. */
function find(lines: string[]): { found: Found | null; httpHeader: number | null; inlineHttp: boolean; dotted: number | null } {
  let table = "";
  let httpHeader: number | null = null;
  let inlineHttp = false;
  let dotted: number | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const t = tableOf(line);
    if (t !== null) {
      table = t;
      if (t === "http") httpHeader = i;
      continue;
    }
    if ((table === "http" && KEY_RE("trusted_proxies").test(line)) || (table === "" && KEY_RE("http.trusted_proxies").test(line))) {
      return { found: { start: i, end: valueEnd(lines, i) }, httpHeader, inlineHttp, dotted };
    }
    if (table === "" && KEY_RE("http").test(line)) inlineHttp = true;
    if (table === "" && /^\s*http\s*\.\s*[A-Za-z0-9_-]+\s*=/.test(line)) dotted = valueEnd(lines, i);
  }
  return { found: null, httpHeader, inlineHttp, dotted };
}

const render = (list: string[]) => `[${list.map((a) => JSON.stringify(a)).join(", ")}]`;

/** The addresses quark.toml trusts now, or null when it doesn't say (Quark then trusts loopback only). */
export function trustedProxiesIn(text: string): string[] | null {
  const lines = text.split("\n");
  const { found } = find(lines);
  if (!found) return null;
  const value = lines.slice(found.start, found.end + 1).join("\n").replace(/^[^=]*=/, "");
  return [...value.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'/g)].map((m) => m[1] ?? m[2] ?? "");
}

/**
 * The file with `[http] trusted_proxies` set to `list`, added when it's missing. null when the file
 * sets http another way (an inline table) that Gluon won't rewrite.
 */
export function withTrustedProxies(text: string, list: string[]): string | null {
  const lines = text.split("\n");
  const { found, httpHeader, inlineHttp, dotted } = find(lines);
  if (found) {
    const head = lines[found.start]!.match(/^(\s*[^=]+=\s*)/)![1]!;
    const tail = lines[found.end]!.match(/\]\s*(#.*)$/)?.[1];
    lines.splice(found.start, found.end - found.start + 1, `${head}${render(list)}${tail ? ` ${tail}` : ""}`);
    return lines.join("\n");
  }
  if (inlineHttp) return null;
  if (dotted !== null) {
    lines.splice(dotted + 1, 0, `http.trusted_proxies = ${render(list)}`);
    return lines.join("\n");
  }
  const line = `trusted_proxies = ${render(list)}`;
  if (httpHeader !== null) {
    lines.splice(httpHeader + 1, 0, line);
    return lines.join("\n");
  }
  const body = text.replace(/\n*$/, "");
  return `${body}${body ? "\n\n" : ""}[http]\n${line}\n`;
}

export const sameList = (a: string[] | null, b: string[]) => !!a && a.length === b.length && [...a].sort().join(",") === [...b].sort().join(",");
