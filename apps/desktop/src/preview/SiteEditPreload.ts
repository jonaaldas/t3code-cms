// @effect-diagnostics globalDate:off globalTimers:off cryptoRandomUUID:off - This isolated Electron preload does not run inside an Effect runtime.
import { ipcRenderer } from "electron";
import type {
  PreviewAnnotationPayload,
  SiteEditGuestMessage,
  SiteEditHostMessage,
} from "@t3tools/contracts";
import {
  normalizeText,
  parseSourceLocation,
  parseTextTarget,
  SOURCE_LOCATION_ATTRIBUTE,
  TEXT_TARGET_ATTRIBUTE,
} from "@t3tools/site-edit/sfcText";

import { previewAnnotationStyles } from "./AnnotationStyles.generated.ts";
import { SITE_EDIT_GUEST_CHANNEL, SITE_EDIT_HOST_CHANNEL } from "./GuestProtocol.ts";
import { applyAnnotationTheme, currentAnnotationTheme } from "./PickPreload.ts";
import { withoutPreviewAssetToken } from "./PreviewAssetUrl.ts";

/**
 * Preview text editing for pages built with t3code's site-edit dev transform. The page only
 * carries source hints in `data-t3-*` attributes; selection, typing and every save request
 * live here, and the renderer asks the server to verify and write.
 */

const OVERLAY_ATTRIBUTE = "data-t3code-site-edit-ui";
const Z_INDEX_OVERLAY = 2147483645;
const BLOCKED_EVENTS = [
  "click",
  "dblclick",
  "auxclick",
  "mousedown",
  "mouseup",
  "pointerdown",
  "pointerup",
  "submit",
] as const;

type Target = NonNullable<ReturnType<typeof parseTextTarget>>;
type SourceLocation = NonNullable<ReturnType<typeof parseSourceLocation>>;

interface Selection {
  readonly element: HTMLElement;
  readonly location: SourceLocation | null;
  /** Null when the selected text is not a literal in the template. */
  target: Target | null;
  /** The node whose children are swapped while editing, and those children as Vue rendered them. */
  host: HTMLElement | null;
  /** Vue's rendered text node and its exact value, spacing included. */
  textNode: Text | null;
  originalRaw: string;
  originalNodes: ReadonlyArray<Node>;
  originalText: string;
  /** Where the caret lives while editing: the text's own element, or a temporary wrapper. */
  editor: HTMLElement | null;
  /** What the person typed; kept through conflicts and failed saves. */
  draft: string | null;
  pending: string | null;
  status: { readonly tone: "info" | "busy" | "error" | "done"; readonly text: string } | null;
  editing: boolean;
}

let enabled = false;
let overlay: {
  readonly host: HTMLElement;
  readonly hover: HTMLElement;
  readonly selected: HTMLElement;
  readonly panel: HTMLElement;
} | null = null;
let selection: Selection | null = null;

const send = (message: SiteEditGuestMessage) =>
  ipcRenderer.sendToHost(SITE_EDIT_GUEST_CHANNEL, message);

const isOverlayEvent = (event: Event) =>
  overlay !== null && event.composedPath().includes(overlay.host);

/** The one rendered text node a literal maps to; icons beside it render no text. */
function literalTextNode(element: Element): Text | null {
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  let found: Text | null = null;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if ((node.nodeValue ?? "").trim() === "") continue;
    if (found) return null;
    found = node as Text;
  }
  return found;
}

const textTargetOf = (element: Element): Target | null => {
  if (!literalTextNode(element)) return null;
  const value = element.getAttribute(TEXT_TARGET_ATTRIBUTE);
  return value === null ? null : parseTextTarget(value);
};

const locationOf = (element: Element): SourceLocation | null => {
  // A text target names its own element, which for component text is the call site.
  const target = textTargetOf(element);
  if (target) return { line: target.line, column: target.column, path: target.path };
  const value = element
    .closest(`[${SOURCE_LOCATION_ATTRIBUTE}]`)
    ?.getAttribute(SOURCE_LOCATION_ATTRIBUTE);
  return value ? parseSourceLocation(value) : null;
};

const sourceLabel = (location: SourceLocation | null) =>
  location === null
    ? "No source location"
    : location.line > 0
      ? `${location.path}:${location.line}`
      : location.path;

function createOverlay() {
  const host = document.createElement("div");
  host.setAttribute(OVERLAY_ATTRIBUTE, "");
  host.setAttribute("dir", "ltr");
  host.popover = "manual";
  host.style.cssText = `position:fixed;inset:0;width:auto;height:auto;margin:0;border:0;padding:0;overflow:visible;background:transparent;color:inherit;z-index:${Z_INDEX_OVERLAY};pointer-events:none`;
  applyAnnotationTheme(host, currentAnnotationTheme());
  const shadowRoot = host.attachShadow({ mode: "closed" });
  // Constructed sheets are exempt from the page's CSP style-src; <style> elements are not.
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(previewAnnotationStyles);
  shadowRoot.adoptedStyleSheets = [sheet];
  const root = document.createElement("div");
  root.className = "fixed inset-0 font-sans text-foreground";
  root.style.cssText = "pointer-events:none";
  const box = (style: string) => {
    const node = document.createElement("div");
    node.style.cssText = `position:fixed;pointer-events:none;box-sizing:border-box;border-radius:3px;display:none;${style}`;
    return node;
  };
  const hover = box("border:1px dashed var(--t3-primary)");
  const selected = box(
    "border:2px solid var(--t3-primary);background:color-mix(in srgb, var(--t3-primary) 6%, transparent)",
  );
  const panel = document.createElement("div");
  panel.className =
    "pointer-events-auto fixed hidden w-[min(360px,calc(100vw-16px))] flex-col gap-2 rounded-xl border border-border bg-popover/96 p-2 text-popover-foreground shadow-2xl backdrop-blur-xl";
  panel.addEventListener("keydown", (event) => event.stopPropagation());
  root.append(hover, selected, panel);
  shadowRoot.appendChild(root);
  document.documentElement.appendChild(host);
  host.showPopover();
  return { host, hover, selected, panel };
}

function place(node: HTMLElement, element: Element | null) {
  if (!element || !element.isConnected) {
    node.style.display = "none";
    return;
  }
  const rect = element.getBoundingClientRect();
  node.style.display = "block";
  node.style.left = `${rect.left - 2}px`;
  node.style.top = `${rect.top - 2}px`;
  node.style.width = `${rect.width + 4}px`;
  node.style.height = `${rect.height + 4}px`;
}

function button(label: string, onClick: () => void, primary = false) {
  const node = document.createElement("button");
  node.type = "button";
  node.textContent = label;
  node.className = primary
    ? "inline-flex h-7 cursor-pointer items-center justify-center rounded-md bg-primary px-2.5 font-sans text-xs font-medium text-primary-foreground outline-none hover:opacity-90 disabled:pointer-events-none disabled:opacity-60"
    : "inline-flex h-7 cursor-pointer items-center justify-center rounded-md border border-transparent px-2 font-sans text-xs font-medium text-foreground outline-none hover:bg-accent disabled:pointer-events-none disabled:opacity-60";
  node.addEventListener("click", (event) => {
    event.preventDefault();
    onClick();
  });
  return node;
}

function renderPanel() {
  if (!overlay) return;
  const { panel } = overlay;
  place(overlay.selected, selection?.element ?? null);
  if (!selection || !selection.element.isConnected) {
    panel.classList.add("hidden");
    panel.classList.remove("flex");
    return;
  }
  const current = selection;
  panel.replaceChildren();

  const header = document.createElement("div");
  header.className = "flex items-center justify-between gap-2 px-1";
  const source = document.createElement("span");
  source.className = "truncate font-mono text-xs text-muted-foreground";
  source.textContent = sourceLabel(current.location);
  header.append(source);
  if (current.target) {
    const copies = document.querySelectorAll(
      `[${TEXT_TARGET_ATTRIBUTE}="${CSS.escape(current.element.getAttribute(TEXT_TARGET_ATTRIBUTE) ?? "")}"]`,
    ).length;
    if (copies > 1) {
      const scope = document.createElement("span");
      scope.className = "shrink-0 text-xs text-muted-foreground";
      scope.textContent = `Shown ${copies}× on this page`;
      header.append(scope);
    }
  }
  panel.append(header);

  const note = document.createElement("p");
  note.className = "px-1 text-xs";
  if (current.status) {
    note.textContent = current.status.text;
    note.className +=
      current.status.tone === "error" ? " text-destructive" : " text-muted-foreground";
  } else if (current.target) {
    note.textContent = "Type to edit. Enter saves, Escape cancels.";
    note.className += " text-muted-foreground";
  } else {
    note.textContent =
      "This text comes from data, a translation or code, so it can't be edited here. Ask the agent instead.";
    note.className += " text-muted-foreground";
  }
  panel.append(note);

  if (current.draft !== null && !current.editing) {
    const draft = document.createElement("p");
    draft.className = "truncate px-1 text-xs text-foreground";
    draft.textContent = `Your text: “${current.draft}”`;
    draft.title = current.draft;
    panel.append(draft);
  }

  const actions = document.createElement("div");
  actions.className = "flex items-center justify-end gap-1";
  actions.append(button("Ask about this element", () => ask()));
  if (current.target && current.pending === null) {
    if (current.editing) {
      actions.append(button("Cancel", () => cancelEdit()));
      actions.append(button("Save", () => save(), true));
    } else if (current.draft !== null) {
      actions.append(button("Discard", () => cancelEdit()));
      actions.append(button("Save my text", () => save(), true));
    } else {
      actions.append(button("Edit text", () => beginEdit(current), true));
    }
  }
  panel.append(actions);

  panel.classList.remove("hidden");
  panel.classList.add("flex");
  const rect = current.element.getBoundingClientRect();
  const panelHeight = panel.offsetHeight || 96;
  const width = Math.min(360, window.innerWidth - 16);
  const below = rect.bottom + 8;
  const top =
    below + panelHeight <= window.innerHeight - 8 ? below : Math.max(8, rect.top - panelHeight - 8);
  panel.style.top = `${top}px`;
  panel.style.left = `${Math.min(Math.max(8, rect.left), window.innerWidth - width - 8)}px`;
}

function restoreOriginal(current: Selection) {
  const editor = current.editor;
  editor?.removeAttribute("contenteditable");
  editor?.removeEventListener("keydown", onEditKeyDown);
  // Vue keeps references to the rendered text nodes, so they must survive editing for HMR to patch them.
  current.host?.replaceChildren(...current.originalNodes);
  // Typing edits (or empties) the rendered text node in place; put its value back too.
  if (current.textNode) current.textNode.nodeValue = current.originalRaw;
  current.editor = null;
  current.editing = false;
}

/** Shows text in the rendered node itself, so Vue's next patch replaces it cleanly. */
function showText(current: Selection, text: string) {
  const node = literalTextNode(current.element);
  const raw = node?.nodeValue ?? "";
  // Keep the spacing around the text, such as the gap before an icon.
  if (node) node.nodeValue = raw.replace(/^(\s*)[\s\S]*?(\s*)$/, `$1${text}$2`);
}

const typedText = (current: Selection) =>
  normalizeText(current.editor?.textContent ?? current.element.textContent ?? "");

function beginEdit(current: Selection) {
  const node = literalTextNode(current.element);
  const host = node?.parentElement;
  if (!current.target || !node || !host) return;
  current.host = host;
  current.textNode = node;
  current.originalRaw = node.nodeValue ?? "";
  current.originalNodes = Array.from(host.childNodes);
  current.originalText = normalizeText(node.nodeValue ?? "");
  current.status = null;
  current.editing = true;
  // Text beside an icon gets its own editable wrapper, so typing can't remove the icon.
  let editor = host;
  if (host.childNodes.length > 1) {
    editor = document.createElement("span");
    host.insertBefore(editor, node);
    editor.append(node);
  }
  current.editor = editor;
  editor.setAttribute("contenteditable", "plaintext-only");
  if (current.draft !== null) editor.textContent = current.draft;
  editor.addEventListener("keydown", onEditKeyDown);
  editor.focus({ preventScroll: true });
  const range = document.createRange();
  range.selectNodeContents(editor);
  const pageSelection = window.getSelection();
  pageSelection?.removeAllRanges();
  pageSelection?.addRange(range);
  renderPanel();
}

function onEditKeyDown(event: KeyboardEvent) {
  if (event.isComposing) return;
  if (event.key === " " && (event.currentTarget as Element).closest("button, summary")) {
    // A button treats Space as a press, so the character never reaches the text.
    event.preventDefault();
    event.stopPropagation();
    document.execCommand("insertText", false, " ");
  } else if (event.key === "Enter") {
    event.preventDefault();
    event.stopPropagation();
    save();
  } else if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    cancelEdit();
  }
}

function cancelEdit() {
  if (!selection) return;
  if (selection.editing) restoreOriginal(selection);
  selection.draft = null;
  selection.status = null;
  renderPanel();
}

function save() {
  const current = selection;
  if (!current || current.pending !== null) return;
  const text = current.editing ? typedText(current) : normalizeText(current.draft ?? "");
  if (current.editing) restoreOriginal(current);
  // The template may have re-rendered (agent edit, HMR) since the selection was made.
  current.target = textTargetOf(current.element);
  const expectedText = normalizeText(literalTextNode(current.element)?.nodeValue ?? "");
  if (!current.target) {
    current.draft = text;
    current.status = { tone: "error", text: "This text is no longer a literal in the source." };
    renderPanel();
    return;
  }
  if (text === expectedText) {
    current.draft = null;
    current.status = null;
    renderPanel();
    return;
  }
  const requestId = crypto.randomUUID();
  current.draft = text;
  current.pending = requestId;
  current.originalText = expectedText;
  current.status = { tone: "busy", text: "Saving…" };
  // Show the new text while the file is written; HMR then renders what Nuxt compiled.
  showText(current, text);
  renderPanel();
  send({
    type: "apply",
    requestId,
    relativePath: current.target.path,
    sourceHash: current.target.hash,
    start: current.target.start,
    end: current.target.end,
    expectedText,
    newText: text,
  });
}

function onResult(message: Extract<SiteEditHostMessage, { type: "result" }>) {
  const current = selection;
  if (!current || current.pending !== message.requestId) return;
  if (message.status === "waiting") {
    current.status = { tone: "busy", text: message.message };
    renderPanel();
    return;
  }
  current.pending = null;
  if (message.status === "applied") {
    current.draft = null;
    current.status = { tone: "done", text: message.message };
  } else {
    // Put back what the page rendered; the typed text stays in the draft for another try.
    showText(current, current.originalText);
    if (message.reason === "unchanged") current.draft = null;
    if (message.reason === "not-static-text" || message.reason === "rendered-text-differs") {
      current.target = null;
    }
    current.status = { tone: "error", text: message.message };
  }
  renderPanel();
}

const hasOwnText = (element: Element) =>
  Array.from(element.childNodes).some(
    (node) => node.nodeType === Node.TEXT_NODE && (node.textContent ?? "").trim() !== "",
  );

/** The element a click on `target` means, or null for layout boxes, images and blank space. */
function textOwner(target: Element): HTMLElement | null {
  const editable = target.closest<HTMLElement>(`[${TEXT_TARGET_ATTRIBUTE}]`);
  if (editable) return editable;
  if (!(target instanceof HTMLElement) || !hasOwnText(target)) return null;
  return target.closest<HTMLElement>(`[${SOURCE_LOCATION_ATTRIBUTE}]`) ?? target;
}

function select(element: HTMLElement) {
  const chosen = textOwner(element);
  if (!chosen) {
    // Clicking away closes a plain panel, but never throws away typing or a save in flight.
    if (selection && !selection.editing && selection.pending === null) {
      selection = null;
      renderPanel();
    }
    return;
  }
  if (selection?.editing) restoreOriginal(selection);
  if (overlay) overlay.hover.style.display = "none";
  const editable = chosen.hasAttribute(TEXT_TARGET_ATTRIBUTE) ? chosen : null;
  selection = {
    element: chosen,
    location: locationOf(chosen),
    target: editable ? textTargetOf(editable) : null,
    host: null,
    textNode: null,
    originalRaw: "",
    editor: null,
    originalNodes: [],
    originalText: normalizeText(literalTextNode(chosen)?.nodeValue ?? chosen.textContent ?? ""),
    draft: null,
    pending: null,
    status: null,
    editing: false,
  };
  if (selection.target) beginEdit(selection);
  else renderPanel();
}

function cssPath(element: Element): string {
  const parts: string[] = [];
  let node: Element | null = element;
  while (node && node !== document.documentElement && parts.length < 6) {
    const parent: Element | null = node.parentElement;
    const tag = node.tagName.toLowerCase();
    if (node.id) {
      parts.unshift(`${tag}#${CSS.escape(node.id)}`);
      break;
    }
    const siblings = parent
      ? Array.from(parent.children).filter((child) => child.tagName === node!.tagName)
      : [];
    parts.unshift(siblings.length > 1 ? `${tag}:nth-of-type(${siblings.indexOf(node) + 1})` : tag);
    node = parent;
  }
  return parts.join(" > ");
}

function htmlPreview(element: Element): string {
  const clone = element.cloneNode(true) as Element;
  for (const node of [clone, ...clone.querySelectorAll("*")]) {
    node.removeAttribute(TEXT_TARGET_ATTRIBUTE);
    node.removeAttribute(SOURCE_LOCATION_ATTRIBUTE);
    node.removeAttribute("contenteditable");
  }
  return clone.outerHTML.slice(0, 500);
}

function ask() {
  const current = selection;
  if (!current) return;
  if (current.editing) {
    const typed = typedText(current);
    if (typed !== current.originalText) current.draft = typed;
    restoreOriginal(current);
  }
  const rect = current.element.getBoundingClientRect();
  const pageUrl = withoutPreviewAssetToken(location.href, location.origin);
  const now = new Date().toISOString();
  const annotation: PreviewAnnotationPayload = {
    id: crypto.randomUUID(),
    pageUrl,
    pageTitle: document.title || null,
    comment:
      current.draft !== null
        ? `Change this text to: ${current.draft}`
        : current.target
          ? ""
          : "This text is not a literal in the template (data, translation or computed). Where does it come from?",
    elements: [
      {
        id: crypto.randomUUID(),
        element: {
          pageUrl,
          pageTitle: document.title || null,
          tagName: current.element.tagName.toLowerCase(),
          selector: cssPath(current.element),
          htmlPreview: htmlPreview(current.element),
          componentName: null,
          source: current.location
            ? {
                functionName: null,
                fileName: current.location.path,
                lineNumber: current.location.line > 0 ? current.location.line : null,
                columnNumber: current.location.line > 0 ? current.location.column : null,
              }
            : null,
          stack: [],
          styles: "",
          pickedAt: now,
        },
        rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
      },
    ],
    regions: [],
    strokes: [],
    styleChanges: [],
    screenshot: null,
    createdAt: now,
  };
  send({ type: "ask", annotation });
  current.status = { tone: "done", text: "Added to the chat." };
  renderPanel();
}

const onBlockedEvent = (event: Event) => {
  if (isOverlayEvent(event)) return;
  const target = event.target;
  if (selection?.editing && target instanceof Node && selection.element.contains(target)) {
    // Let the caret move inside the text, but never follow a link or submit a form while typing.
    event.stopPropagation();
    if (event.type === "click" || event.type === "auxclick" || event.type === "submit") {
      event.preventDefault();
    }
    return;
  }
  event.preventDefault();
  event.stopPropagation();
  if (event.type === "click" && target instanceof HTMLElement) select(target);
};

const onPointerMove = (event: PointerEvent) => {
  if (!overlay || isOverlayEvent(event)) return;
  const target = event.target instanceof Element ? event.target : null;
  const candidate = target ? textOwner(target) : null;
  place(overlay.hover, candidate === selection?.element ? null : candidate);
};

const onKeyDown = (event: KeyboardEvent) => {
  if (event.key !== "Escape" || isOverlayEvent(event) || selection?.editing) return;
  event.preventDefault();
  if (selection && selection.pending === null) {
    selection = null;
    renderPanel();
  } else if (!selection) {
    send({ type: "exit" });
  }
};

const onViewportChange = () => {
  if (!overlay) return;
  overlay.hover.style.display = "none";
  renderPanel();
};

function setEnabled(next: boolean) {
  if (next === enabled) return;
  enabled = next;
  if (next) {
    overlay = createOverlay();
    for (const type of BLOCKED_EVENTS) window.addEventListener(type, onBlockedEvent, true);
    window.addEventListener("pointermove", onPointerMove, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("scroll", onViewportChange, true);
    window.addEventListener("resize", onViewportChange);
    return;
  }
  if (selection?.editing) restoreOriginal(selection);
  selection = null;
  for (const type of BLOCKED_EVENTS) window.removeEventListener(type, onBlockedEvent, true);
  window.removeEventListener("pointermove", onPointerMove, true);
  window.removeEventListener("keydown", onKeyDown, true);
  window.removeEventListener("scroll", onViewportChange, true);
  window.removeEventListener("resize", onViewportChange);
  overlay?.host.remove();
  overlay = null;
}

ipcRenderer.on(SITE_EDIT_HOST_CHANNEL, (_event, message: SiteEditHostMessage) => {
  if (message?.type === "mode") setEnabled(message.enabled === true);
  else if (message?.type === "result") onResult(message);
});

// Only pages built with the site-edit transform can be edited; tell the host either way.
const announce = () => {
  if (document.querySelector(`[${SOURCE_LOCATION_ATTRIBUTE}], [${TEXT_TARGET_ATTRIBUTE}]`)) {
    send({ type: "ready" });
  }
};
if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", announce, { once: true });
} else {
  announce();
}
