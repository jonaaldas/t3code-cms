import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthFilesystemWriteScope,
  type ScopedThreadRef,
  SiteEditGuestMessage,
  type SiteEditHostMessage,
  type SiteEditTextRejection,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";
import { useEffect, useEffectEvent, useState } from "react";

import { sendToSiteEditGuest, subscribeSiteEditGuest } from "~/browser/siteEditGuestBus";
import { useComposerDraftStore } from "~/composerDraftStore";
import { m } from "~/i18n/messages";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { projectEnvironment } from "~/state/projects";
import { useEnvironmentScope } from "~/state/session";

const decodeGuestMessage = Schema.decodeUnknownOption(SiteEditGuestMessage);

type ApplyMessage = Extract<SiteEditGuestMessage, { type: "apply" }>;

/**
 * Edit mode for preview pages built with the site-edit dev transform (desktop guests only).
 * The guest proposes a text change; this applies it through the guarded server method and
 * reports back. The page never gets write access of its own.
 */
export function useSiteEdit(threadRef: ScopedThreadRef, runtimeTabId: string | null) {
  const gt = useGT();
  const canWrite = useEnvironmentScope(threadRef.environmentId, AuthFilesystemWriteScope);
  const addPreviewAnnotation = useComposerDraftStore((store) => store.addPreviewAnnotation);
  const [availableTabId, setAvailableTabId] = useState<string | null>(null);
  const [activeTabId, setActiveTabId] = useState<string | null>(null);
  const available = runtimeTabId !== null && availableTabId === runtimeTabId && canWrite;
  const active = available && activeTabId === runtimeTabId;

  const setActive = (next: boolean) => {
    if (!runtimeTabId) return;
    setActiveTabId(next ? runtimeTabId : null);
    sendToSiteEditGuest(runtimeTabId, { type: "mode", enabled: next });
  };

  const rejectionMessage = (reason: SiteEditTextRejection) => {
    switch (reason) {
      case "not-static-text":
      case "rendered-text-differs":
        return gt`This text isn't a plain literal in the source. Ask the agent about it instead.`;
      case "empty-text":
        return gt`Text can't be empty.`;
      case "unsafe-text":
        return gt`That text contains characters that can't be saved here.`;
      case "unchanged":
        return gt`Nothing changed.`;
      case "reparse-failed":
        return gt`The edit would change the template structure, so it was not saved.`;
    }
  };

  const apply = async (tabId: string, message: ApplyMessage) => {
    const reply = (
      result: Omit<Extract<SiteEditHostMessage, { type: "result" }>, "type" | "requestId">,
    ) => sendToSiteEditGuest(tabId, { type: "result", requestId: message.requestId, ...result });
    const run = (waitForIdle: boolean) =>
      runAtomCommand(appAtomRegistry, projectEnvironment.applySiteText, {
        environmentId: threadRef.environmentId,
        input: {
          threadId: threadRef.threadId,
          relativePath: message.relativePath,
          sourceHash: message.sourceHash,
          start: message.start,
          end: message.end,
          expectedText: message.expectedText,
          newText: message.newText,
          operationId: message.requestId,
          waitForIdle,
        },
      });
    let result = await run(false);
    if (result._tag === "Success" && result.value.status === "busy") {
      const reason = result.value.reason;
      reply({
        status: "waiting",
        message: gt`Waiting to save: ${{ reason }} Your edit is kept and saves when it finishes.`,
      });
      result = await run(true);
    }
    if (result._tag !== "Success") {
      if (isAtomCommandInterrupted(result)) return;
      reply({
        status: "error",
        message:
          thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Could not save the edit.`,
      });
      return;
    }
    const outcome = result.value;
    switch (outcome.status) {
      case "applied": {
        const location = `${outcome.relativePath}:${outcome.line}`;
        reply({ status: "applied", message: gt`Saved to ${{ location }}.` });
        return;
      }
      case "busy": {
        const reason = outcome.reason;
        reply({ status: "error", message: gt`Still waiting: ${{ reason }} Try saving again.` });
        return;
      }
      case "conflict":
        reply({
          status: "conflict",
          message: gt`The file changed since this page loaded, probably from the agent. Your text is kept: save it again to apply it to the new version.`,
        });
        return;
      case "rejected":
        reply({
          status: "rejected",
          reason: outcome.reason,
          message: rejectionMessage(outcome.reason),
        });
        return;
    }
  };

  const onGuestMessage = useEffectEvent((tabId: string, raw: unknown) => {
    const message = Option.getOrNull(decodeGuestMessage(raw));
    if (!message) return;
    switch (message.type) {
      case "ready":
        setAvailableTabId(tabId);
        // A reload or navigation loads a fresh preload; restore the mode the person chose.
        if (activeTabId === tabId) sendToSiteEditGuest(tabId, { type: "mode", enabled: true });
        return;
      case "exit":
        if (activeTabId === tabId) setActive(false);
        return;
      case "apply":
        if (activeTabId !== tabId || !canWrite) return;
        void apply(tabId, message);
        return;
      case "ask":
        if (activeTabId !== tabId) return;
        addPreviewAnnotation(threadRef, message.annotation);
        return;
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to the desktop guest's site-edit messages for this tab
  useEffect(() => {
    if (!runtimeTabId) return;
    return subscribeSiteEditGuest(runtimeTabId, (message) => onGuestMessage(runtimeTabId, message));
  }, [runtimeTabId]);

  return {
    available,
    active,
    toggle: () => setActive(!active),
  };
}
