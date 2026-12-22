// Read includes and module imports from C-family text. No preprocessor runs, so every
// conditional branch counts and a macro in place of a header name is unsupported.
export interface ClangImport {
  readonly line: number;
  readonly form: 'quote' | 'angle' | 'module';
  /** The header as written, or the top-level module name. */
  readonly path: string;
}

const sources = new Map([['c', 'C'], ['m', 'Objective-C'], ['mm', 'Objective-C++'], ['cc', 'C++'], ['cpp', 'C++'], ['cxx', 'C++']]);
const headers = new Map([['h', 'C'], ['inc', 'C'], ['hh', 'C++'], ['hpp', 'C++'], ['hxx', 'C++'], ['inl', 'C++'], ['ipp', 'C++'], ['tcc', 'C++']]);
export type ClangKind = 'source' | 'header' | 'assembly' | 'moduleMap';
export interface ClangType { readonly kind: ClangKind; readonly language: string }

export function clangType(name: string): ClangType | undefined {
  const extension = /\.([a-z]+)$/iu.exec(name)?.[1]?.toLowerCase() ?? '';
  const source = sources.get(extension);
  if (source) return { kind: 'source', language: source };
  const header = headers.get(extension);
  if (header) return { kind: 'header', language: header };
  if (extension === 's') return { kind: 'assembly', language: 'Assembly' };
  return extension === 'modulemap' ? { kind: 'moduleMap', language: 'C' } : undefined;
}

// Comments and literals come first so that their contents never look like directives.
// Each alternative consumes an unterminated token whole, which keeps the scan linear.
const comment = String.raw`\/\*(?:[^*]|\*(?!\/))*\*\/`;
const gap = String.raw`(?:[ \t]|\\\r?\n|${comment})*`;
const space = String.raw`(?:\s|\/\/[^\n]*|${comment})*`;
const matcher = new RegExp([
  String.raw`\/\/(?:\\\r?\n|[^\n])*`,
  String.raw`(?<block>\/\*[^]*?(?<closed>\*\/|$))`,
  String.raw`(?<raw>(?<![\p{L}\p{N}_$])(?:u8|[uUL])?R"(?<tag>[^()\\\s"]{0,16})\([^]*?(?:\)\k<tag>"|$))`,
  String.raw`(?<pragma>_Pragma${space}\(${space}"clang\s+module\b)`,
  String.raw`"(?:\\[^]|[^"\\\n])*"?`,
  String.raw`'(?:\\[^]|[^'\\\n])*'?`,
  String.raw`(?<directive>(?:#|%:)${gap}(?:include_next|include|import)\b${gap})(?:"(?<quote>[^"\n]+)"|<(?<angle>[^>\n]+)>)?`,
  String.raw`(?<clang>(?:#|%:)${gap}pragma\b${gap}clang\b${gap}module\b${gap})(?:import\b${gap}(?<imported>[A-Za-z_]\w*))?`,
  String.raw`(?<at>@${space}import\b)${space}(?<module>[A-Za-z_]\w*)?`,
].join('|'), 'gu');

export function* clangImports(text: string, warnings: Set<string>): Generator<ClangImport> {
  let line = 1;
  let newline = text.indexOf('\n');
  for (const match of text.matchAll(matcher)) {
    // Plain literals and line comments carry no import.
    if (/^(?:["']|\/\/)/u.test(match[0])) continue;
    const { block, closed, raw, pragma, directive, quote, angle, clang, imported, at, module = imported }: Partial<Record<string, string>> = { ...match.groups };
    if ((block && !closed) || (raw && !raw.endsWith('"'))) warnings.add('Incomplete C comment or literal');
    if (!pragma && !directive && !clang && !at) continue;
    for (; newline >= 0 && newline < match.index; newline = text.indexOf('\n', newline + 1)) line++;
    if (module) yield { line, form: 'module', path: module };
    else if (quote) yield { line, form: 'quote', path: quote };
    else if (angle) yield { line, form: 'angle', path: angle };
    else warnings.add('Unsupported C include syntax skipped');
  }
}

// Return the module name of a map that only lists the target's own headers. Any other map can
// rename, split, link or re-export modules, so undefined means it was not fully understood.
export function clangModule(text: string): string | undefined {
  const plain = text.replace(/"[^"\n]*"|\/\/[^\n]*|\/\*[^]*?(?:\*\/|$)/gu, token => token.startsWith('"') || !/^\/(?:\/|\*[^]*\*\/$)/u.test(token) ? token : ' ');
  const tokens = plain.match(/"[^"\n]*"|\w+|[^\s\w]/gu) ?? [];
  let cursor = 0;
  const take = (pattern: RegExp): string | undefined => {
    const token = tokens[cursor];
    if (token === undefined || !pattern.test(token)) return undefined;
    cursor++;
    return token;
  };
  // A header path stays inside the target.
  const path = /^"(?!\/)(?!(?:.*\/)?\.\.(?:\/|"))[^"]+"$/u;
  function member(depth: number): boolean {
    if (take(/^export$/u)) return take(/^\*$/u) !== undefined;
    if (take(/^umbrella$/u)) {
      take(/^header$/u);
      return take(path) !== undefined;
    }
    if (take(/^(?:private|textual|exclude|header)$/u)) return (tokens[cursor - 1] === 'header' || take(/^header$/u) !== undefined) && take(path) !== undefined;
    take(/^explicit$/u);
    return module(depth + 1) !== undefined;
  }
  function module(depth: number): string | undefined {
    if (depth > 16 || !take(/^module$/u)) return undefined;
    const name = take(depth ? /^(?:[A-Za-z_]\w*|\*)$/u : /^[A-Za-z_]\w*$/u);
    while (take(/^\[$/u)) if (!take(/^\w+$/u) || !take(/^\]$/u)) return undefined;
    if (!name || !take(/^\{$/u)) return undefined;
    while (!take(/^\}$/u)) if (!member(depth)) return undefined;
    return name;
  }
  const name = module(0);
  return cursor === tokens.length ? name : undefined;
}
