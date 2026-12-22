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
const matcher = new RegExp([
  String.raw`\/\/(?:\\\r?\n|[^\n])*`,
  String.raw`(?<block>\/\*[^]*?(?<closed>\*\/|$))`,
  String.raw`(?<raw>R"(?<tag>[^()\\\s"]{0,16})\([^]*?(?:\)\k<tag>"|$))`,
  String.raw`"(?:\\[^]|[^"\\\n])*"?`,
  String.raw`'(?:\\[^]|[^'\\\n])*'?`,
  String.raw`(?<directive>(?:#|%:)(?:[ \t]|\\\r?\n)*(?:include_next|include|import)\b(?:[ \t]|\\\r?\n)*)(?:"(?<quote>[^"\n]+)"|<(?<angle>[^>\n]+)>)?`,
  String.raw`@import\s+(?<module>[A-Za-z_]\w*)`,
].join('|'), 'gu');

export function* clangImports(text: string, warnings: Set<string>): Generator<ClangImport> {
  let line = 1;
  let cursor = 0;
  for (const match of text.matchAll(matcher)) {
    const { block, closed, raw, directive, quote, angle, module }: Partial<Record<string, string>> = { ...match.groups };
    if ((block && !closed) || (raw && !raw.endsWith('"'))) warnings.add('Incomplete C comment or literal');
    if (!directive && !module) continue;
    for (let next = text.indexOf('\n', cursor); next >= 0 && next < match.index; next = text.indexOf('\n', cursor)) {
      line++;
      cursor = next + 1;
    }
    if (module) yield { line, form: 'module', path: module };
    else if (quote) yield { line, form: 'quote', path: quote };
    else if (angle) yield { line, form: 'angle', path: angle };
    else warnings.add('Unsupported C include syntax skipped');
  }
}
