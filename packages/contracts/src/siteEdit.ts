import * as Schema from "effect/Schema";

import { ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { PreviewAnnotationPayloadSchema } from "./ipc.ts";

const SITE_EDIT_TEXT_MAX_LENGTH = 2_000;

/**
 * Replaces one literal text range in a Vue template, as rendered by the site's dev transform.
 * The server derives the folder from the thread and re-verifies hash, range and text.
 */
export const SiteEditApplyTextInput = Schema.Struct({
  threadId: ThreadId,
  /** Path from the thread worktree's repository root, as the site annotated it. */
  relativePath: Schema.NonEmptyString.check(Schema.isMaxLength(1_024)),
  sourceHash: Schema.String.check(Schema.isPattern(/^[0-9a-f]{8,64}$/)),
  start: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  end: Schema.Int.check(Schema.isGreaterThan(0)),
  expectedText: Schema.String.check(Schema.isMaxLength(SITE_EDIT_TEXT_MAX_LENGTH)),
  newText: Schema.String.check(Schema.isMaxLength(SITE_EDIT_TEXT_MAX_LENGTH)),
  /** Retries with the same id return the first outcome instead of editing again. */
  operationId: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  /** When false, a busy worktree answers `busy` at once so the client can show it is waiting. */
  waitForIdle: Schema.Boolean,
});
export type SiteEditApplyTextInput = typeof SiteEditApplyTextInput.Type;

export const SiteEditTextRejection = Schema.Literals([
  "not-static-text",
  "rendered-text-differs",
  "empty-text",
  "unsafe-text",
  "unchanged",
  "reparse-failed",
]);
export type SiteEditTextRejection = typeof SiteEditTextRejection.Type;

export const SiteEditApplyTextResult = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("applied"),
    relativePath: Schema.String,
    line: Schema.Int,
    text: Schema.String,
    sourceHash: Schema.String,
  }),
  /** A turn or checkpoint is still writing in this folder. */
  Schema.Struct({ status: Schema.Literal("busy"), reason: Schema.String }),
  /** The file changed after the page rendered; nothing was written. */
  Schema.Struct({ status: Schema.Literal("conflict"), currentHash: Schema.String }),
  Schema.Struct({
    status: Schema.Literal("rejected"),
    reason: SiteEditTextRejection,
    sourceText: Schema.optionalKey(Schema.String),
  }),
]);
export type SiteEditApplyTextResult = typeof SiteEditApplyTextResult.Type;

export class SiteEditError extends Schema.TaggedError<SiteEditError>()("SiteEditError", {
  message: TrimmedNonEmptyString,
  cause: Schema.optional(Schema.Defect()),
}) {}

/** Guest preload to renderer (`ipcRenderer.sendToHost`), and renderer to guest (`webview.send`). */
export const SITE_EDIT_GUEST_CHANNEL = "preview:site-edit";
export const SITE_EDIT_HOST_CHANNEL = "preview:site-edit-host";

/** What the preview page's preload may ask for. The renderer validates it; the page is untrusted. */
export const SiteEditGuestMessage = Schema.Union([
  Schema.Struct({ type: Schema.Literal("ready") }),
  /** The person left edit mode from inside the page (Escape with nothing selected). */
  Schema.Struct({ type: Schema.Literal("exit") }),
  Schema.Struct({
    type: Schema.Literal("apply"),
    requestId: SiteEditApplyTextInput.fields.operationId,
    relativePath: SiteEditApplyTextInput.fields.relativePath,
    sourceHash: SiteEditApplyTextInput.fields.sourceHash,
    start: SiteEditApplyTextInput.fields.start,
    end: SiteEditApplyTextInput.fields.end,
    expectedText: SiteEditApplyTextInput.fields.expectedText,
    newText: SiteEditApplyTextInput.fields.newText,
  }),
  Schema.Struct({ type: Schema.Literal("ask"), annotation: PreviewAnnotationPayloadSchema }),
]);
export type SiteEditGuestMessage = typeof SiteEditGuestMessage.Type;

export type SiteEditResultStatus = "waiting" | "applied" | "conflict" | "rejected" | "error";

export type SiteEditHostMessage =
  | { readonly type: "mode"; readonly enabled: boolean }
  | {
      readonly type: "result";
      readonly requestId: string;
      readonly status: SiteEditResultStatus;
      readonly message: string;
      readonly reason?: SiteEditTextRejection;
    };
