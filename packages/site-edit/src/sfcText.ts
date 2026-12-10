/**
 * Locates, annotates and rewrites static text in Vue single-file component templates.
 *
 * The compiler is passed in so callers parse with the site's own `vue/compiler-sfc`,
 * which keeps offsets identical to what the site's dev transform saw.
 */

interface SfcPosition {
  readonly offset: number;
  readonly line: number;
  readonly column: number;
}

export interface SfcTemplateNode {
  readonly type: number;
  readonly tag?: string;
  readonly tagType?: number;
  readonly content?: unknown;
  readonly props?: ReadonlyArray<{ readonly type: number; readonly name: string }>;
  readonly children?: ReadonlyArray<unknown>;
  readonly loc: { readonly start: SfcPosition; readonly end: SfcPosition };
}

export interface SfcCompiler {
  parse(
    source: string,
    options: { filename: string },
  ): {
    readonly descriptor: {
      readonly template: { readonly ast?: SfcTemplateNode | null; readonly lang?: string } | null;
    };
    readonly errors: ReadonlyArray<unknown>;
  };
}

/** A template element whose only child is literal text. */
export interface TemplateText {
  /** Offset of the trimmed raw text in the file. */
  readonly start: number;
  readonly end: number;
  /** Decoded text with HTML whitespace collapsed, as Vue renders it. */
  readonly text: string;
  readonly tag: string;
  readonly isComponent: boolean;
  /** Offset of the element's opening `<`. */
  readonly elementStart: number;
  readonly line: number;
  readonly column: number;
}

export interface TemplateScan {
  readonly texts: ReadonlyArray<TemplateText>;
  readonly elements: ReadonlyArray<SfcTemplateNode>;
  readonly parseErrors: number;
}

const isTemplateNode = (value: unknown): value is SfcTemplateNode =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as { type?: unknown }).type === "number" &&
  typeof (value as { loc?: unknown }).loc === "object";

const NODE_ELEMENT = 1;
const NODE_TEXT = 2;
const NODE_COMMENT = 3;
const TAG_ELEMENT = 0;
const TAG_COMPONENT = 1;
const PROP_DIRECTIVE = 7;
const HTML_WHITESPACE = /[ \t\n\r\f]+/g;
const CONTROL_CHARACTERS = /[\u0000-\u0008\u000b\u000e-\u001f\u007f]/;

export const normalizeText = (text: string): string => text.replace(HTML_WHITESPACE, " ").trim();

export function scanTemplate(
  source: string,
  compiler: SfcCompiler,
  filename: string,
): TemplateScan {
  const { descriptor, errors } = compiler.parse(source, { filename });
  const template = descriptor.template;
  if (!template?.ast || (template.lang && template.lang !== "html")) {
    return { texts: [], elements: [], parseErrors: errors.length };
  }
  const texts: TemplateText[] = [];
  const elements: SfcTemplateNode[] = [];
  const visit = (node: SfcTemplateNode): void => {
    if (node.type === NODE_ELEMENT && node.tag) {
      elements.push(node);
      const text = literalTextOf(source, node);
      if (text) texts.push(text);
    }
    for (const child of node.children ?? []) if (isTemplateNode(child)) visit(child);
  };
  for (const child of template.ast.children ?? []) if (isTemplateNode(child)) visit(child);
  return { texts, elements, parseErrors: errors.length };
}

function literalTextOf(source: string, node: SfcTemplateNode): TemplateText | null {
  if (node.tagType !== TAG_ELEMENT && node.tagType !== TAG_COMPONENT) return null;
  const children = node.children ?? [];
  if (!children.every(isTemplateNode)) return null;
  // One run of literal text, optionally beside empty elements such as icons (`Visit <ArrowIcon />`).
  const meaningful = children.filter(
    (child) =>
      child.type !== NODE_COMMENT &&
      !(
        child.type === NODE_TEXT &&
        typeof child.content === "string" &&
        child.content.trim() === ""
      ),
  );
  const texts = meaningful.filter((child) => child.type === NODE_TEXT);
  const only = texts[0];
  if (texts.length !== 1 || !only) return null;
  const decorationsOnly = meaningful.every(
    (child) =>
      child === only ||
      (child.type === NODE_ELEMENT && child.tag !== "slot" && (child.children ?? []).length === 0),
  );
  if (!decorationsOnly) return null;
  const overridesContent = (node.props ?? []).some(
    (prop) => prop.type === PROP_DIRECTIVE && (prop.name === "text" || prop.name === "html"),
  );
  if (overridesContent || typeof only.content !== "string") return null;
  const raw = source.slice(only.loc.start.offset, only.loc.end.offset);
  const leading = raw.length - raw.trimStart().length;
  const trailing = raw.length - raw.trimEnd().length;
  const start = only.loc.start.offset + leading;
  const end = only.loc.end.offset - trailing;
  const text = normalizeText(only.content);
  if (start >= end || text === "") return null;
  return {
    start,
    end,
    text,
    tag: node.tag ?? "",
    isComponent: node.tagType === TAG_COMPONENT,
    elementStart: node.loc.start.offset,
    line: node.loc.start.line,
    column: node.loc.start.column,
  };
}

/**
 * `data-t3-text` value: `start:end:line:column:hash:path`. The path goes last because it may
 * contain `:`. Line and column are the element's, which for a component is the call site.
 */
export const formatTextTarget = (input: {
  start: number;
  end: number;
  line: number;
  column: number;
  hash: string;
  path: string;
}): string =>
  `${input.start}:${input.end}:${input.line}:${input.column}:${input.hash}:${input.path}`;

export function parseTextTarget(value: string): {
  start: number;
  end: number;
  line: number;
  column: number;
  hash: string;
  path: string;
} | null {
  const match = /^(\d+):(\d+):(\d+):(\d+):([0-9a-f]{8,64}):(.+)$/.exec(value);
  if (!match) return null;
  const [start, end, line, column] = [match[1], match[2], match[3], match[4]].map(Number);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start! >= end!) return null;
  return {
    start: start!,
    end: end!,
    line: line!,
    column: column!,
    hash: match[5]!,
    path: match[6]!,
  };
}

/** `data-t3-loc` value: `line:column:path`. */
export const formatSourceLocation = (input: { line: number; column: number; path: string }) =>
  `${input.line}:${input.column}:${input.path}`;

export function parseSourceLocation(
  value: string,
): { line: number; column: number; path: string } | null {
  const match = /^(\d+):(\d+):(.+)$/.exec(value);
  if (!match) return null;
  return { line: Number(match[1]), column: Number(match[2]), path: match[3]! };
}

export const TEXT_TARGET_ATTRIBUTE = "data-t3-text";
export const SOURCE_LOCATION_ATTRIBUTE = "data-t3-loc";

/**
 * Adds `data-t3-loc` to native elements and `data-t3-text` to elements whose only child is
 * literal text. Returns null when there is nothing to annotate or the path is unsafe in an
 * attribute.
 */
export function annotateSfc(
  source: string,
  compiler: SfcCompiler,
  options: { filename: string; path: string; hash: string },
): string | null {
  if (/["&<>\n]/.test(options.path)) return null;
  const scan = scanTemplate(source, compiler, options.filename);
  if (scan.parseErrors > 0 || scan.elements.length === 0) return null;
  const textByElement = new Map(scan.texts.map((text) => [text.elementStart, text]));
  const insertions: Array<{ at: number; text: string }> = [];
  for (const element of scan.elements) {
    const tag = element.tag ?? "";
    const at = element.loc.start.offset + 1 + tag.length;
    if (source.slice(element.loc.start.offset, at) !== `<${tag}`) continue;
    let attributes = "";
    if (element.tagType === TAG_ELEMENT) {
      attributes += ` ${SOURCE_LOCATION_ATTRIBUTE}="${formatSourceLocation({
        line: element.loc.start.line,
        column: element.loc.start.column,
        path: options.path,
      })}"`;
    }
    const text = textByElement.get(element.loc.start.offset);
    if (text) {
      attributes += ` ${TEXT_TARGET_ATTRIBUTE}="${formatTextTarget({
        start: text.start,
        end: text.end,
        line: text.line,
        column: text.column,
        hash: options.hash,
        path: options.path,
      })}"`;
    }
    if (attributes) insertions.push({ at, text: attributes });
  }
  if (insertions.length === 0) return null;
  insertions.sort((a, b) => b.at - a.at);
  let result = source;
  for (const insertion of insertions) {
    result = result.slice(0, insertion.at) + insertion.text + result.slice(insertion.at);
  }
  return result;
}

/**
 * Encodes plain text so Vue renders it literally: no tags, entities or `{{ }}` interpolation.
 * Leaves ordinary punctuation readable so the diff stays what a person would type.
 */
export const escapeTemplateText = (text: string): string =>
  text
    .replace(/&(?=[#A-Za-z0-9])/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/\{(?=\{)/g, "&#123;");

export type TextEditRejection =
  | "not-static-text"
  | "rendered-text-differs"
  | "empty-text"
  | "unsafe-text"
  | "unchanged"
  | "reparse-failed";

export type TextEditOutcome =
  | {
      readonly ok: true;
      readonly source: string;
      readonly start: number;
      readonly end: number;
      readonly rawBefore: string;
      readonly rawAfter: string;
      readonly line: number;
      readonly text: string;
    }
  | { readonly ok: false; readonly reason: TextEditRejection; readonly sourceText?: string };

/**
 * Replaces one literal template text range. The caller has already checked the file hash, so
 * a range that no longer holds the expected text means the rendering does not come from it.
 */
export function applyTextEdit(
  source: string,
  compiler: SfcCompiler,
  input: {
    filename: string;
    start: number;
    end: number;
    expectedText: string;
    newText: string;
  },
): TextEditOutcome {
  const before = scanTemplate(source, compiler, input.filename);
  if (before.parseErrors > 0) return { ok: false, reason: "reparse-failed" };
  const target = before.texts.find((text) => text.start === input.start && text.end === input.end);
  if (!target) return { ok: false, reason: "not-static-text" };
  if (target.text !== normalizeText(input.expectedText)) {
    return { ok: false, reason: "rendered-text-differs", sourceText: target.text };
  }
  const nextText = normalizeText(input.newText);
  if (nextText === "") return { ok: false, reason: "empty-text" };
  if (CONTROL_CHARACTERS.test(nextText)) return { ok: false, reason: "unsafe-text" };
  if (nextText === target.text) return { ok: false, reason: "unchanged" };

  const rawBefore = source.slice(target.start, target.end);
  const rawAfter = escapeTemplateText(nextText);
  const next = source.slice(0, target.start) + rawAfter + source.slice(target.end);

  const after = scanTemplate(next, compiler, input.filename);
  const rewritten = after.texts.find((text) => text.elementStart === target.elementStart);
  const intact =
    after.parseErrors === 0 &&
    after.texts.length === before.texts.length &&
    after.elements.length === before.elements.length &&
    rewritten?.start === target.start &&
    rewritten.end === target.start + rawAfter.length &&
    rewritten.text === nextText;
  if (!intact) return { ok: false, reason: "reparse-failed" };

  return {
    ok: true,
    source: next,
    start: target.start,
    end: target.start + rawAfter.length,
    rawBefore,
    rawAfter,
    line: target.line,
    text: nextText,
  };
}
