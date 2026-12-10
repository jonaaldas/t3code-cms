import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { useGT } from "gt-react";

import { toastManager } from "~/components/ui/toast";
import { m } from "~/i18n/messages";
import { randomUUID } from "~/lib/utils";
import { useProject, useThreadShell } from "~/state/entities";
import { useGitStackedAction } from "~/state/sourceControlActions";
import { chatGitStatusAtom, NO_CHAT_GIT_STATUS_ATOM, vcsEnvironment } from "~/state/vcs";

export type SiteSaveState = "unsaved" | "saving" | "saved" | "agent-working";

/**
 * One-click save for people editing a site: commits everything in the thread's folder with a
 * generated message. Publishing stays a separate, deliberate step.
 */
export function useSiteSave(threadRef: ScopedThreadRef, enabled: boolean) {
  const gt = useGT();
  const thread = useThreadShell(threadRef);
  const project = useProject(
    thread ? scopeProjectRef(thread.environmentId, thread.projectId) : null,
  );
  const cwd = thread?.worktreePath ?? project?.workspaceRoot ?? null;
  const status = useAtomValue(
    enabled && cwd !== null
      ? chatGitStatusAtom(
          vcsEnvironment.status({ environmentId: threadRef.environmentId, input: { cwd } }),
        )
      : NO_CHAT_GIT_STATUS_ATOM,
  );
  const commit = useGitStackedAction({ environmentId: threadRef.environmentId, cwd });

  if (!enabled || !commit.isAllowed || status === null || !status.isRepo) return null;

  const state: SiteSaveState = commit.isPending
    ? "saving"
    : !status.hasWorkingTreeChanges
      ? "saved"
      : thread !== null && isThreadWorking(thread)
        ? "agent-working"
        : "unsaved";

  const save = async () => {
    if (state !== "unsaved") return;
    const result = await commit.run({
      actionId: randomUUID(),
      action: "commit",
      threadId: threadRef.threadId,
      ...(thread ? { projectId: thread.projectId } : {}),
    });
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt`Changes saved`,
        description: result.value.commit.subject ?? null,
      });
    } else if (!isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title: gt`Could not save changes`,
        description:
          thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`An error occurred.`,
      });
    }
  };

  return { state, save };
}
