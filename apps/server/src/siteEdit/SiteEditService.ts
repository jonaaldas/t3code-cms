import * as NodeModule from "node:module";
import * as NodeURL from "node:url";

import {
  type OrchestrationV2ThreadShell,
  type SiteEditApplyTextInput,
  type SiteEditApplyTextResult,
  SiteEditError,
} from "@t3tools/contracts";
import { hashSource } from "@t3tools/site-edit/hash";
import { applyTextEdit, type SfcCompiler } from "@t3tools/site-edit/sfcText";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { withWorkspaceLease } from "../workspace/workspaceLease.ts";

const MAX_IDLE_WAIT = Duration.minutes(30);
// Checkpoint captures can settle without a domain event, so waits also re-check on a timer.
const IDLE_RECHECK = Duration.seconds(5);
const REMEMBERED_OPERATIONS = 200;

export class SiteEditService extends Context.Service<
  SiteEditService,
  {
    /** Guarded preview text save: one writer per folder, never during a running turn. */
    readonly applyText: (
      input: SiteEditApplyTextInput,
    ) => Effect.Effect<SiteEditApplyTextResult, SiteEditError>;
  }
>()("t3/siteEdit/SiteEditService") {}

const fail = (message: string) => (cause: unknown) => new SiteEditError({ message, cause });

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const operations = new Map<string, Deferred.Deferred<SiteEditApplyTextResult, SiteEditError>>();
  const compilers = new Map<string, Promise<SfcCompiler>>();

  const realPath = (target: string) =>
    fileSystem.realPath(target).pipe(Effect.mapError(fail("Could not resolve the file.")));

  const repositoryRoot = Effect.fn("SiteEditService.repositoryRoot")(function* (cwd: string) {
    let directory = path.resolve(cwd);
    for (;;) {
      if (
        yield* fileSystem
          .exists(path.join(directory, ".git"))
          .pipe(Effect.orElseSucceed(() => false))
      ) {
        return directory;
      }
      const parent = path.dirname(directory);
      if (parent === directory) return path.resolve(cwd);
      directory = parent;
    }
  });

  const resolveThread = Effect.fn("SiteEditService.resolveThread")(function* (
    input: SiteEditApplyTextInput,
  ) {
    const thread = yield* threads.getThreadShell(input.threadId).pipe(
      Effect.mapError(fail("Could not read the thread.")),
      Effect.filterOrFail(
        (shell): shell is OrchestrationV2ThreadShell => shell !== null,
        () => new SiteEditError({ message: "Thread not found." }),
      ),
    );
    const project = yield* projects
      .getById(thread.projectId, { includeDeleted: true })
      .pipe(Effect.mapError(fail("Could not read the thread's project.")));
    const cwd = thread.worktreePath ?? Option.getOrUndefined(project)?.workspaceRoot;
    if (cwd === undefined) {
      return yield* new SiteEditError({ message: "This thread has no folder to edit." });
    }
    return { thread, cwd: path.resolve(cwd) };
  });

  /** The repository-relative path, checked lexically and again after following links. */
  const resolveFile = Effect.fn("SiteEditService.resolveFile")(function* (
    cwd: string,
    relativePath: string,
  ) {
    const root = yield* repositoryRoot(cwd);
    const segments = relativePath.split("/");
    if (
      path.isAbsolute(relativePath) ||
      relativePath.includes("\\") ||
      !relativePath.endsWith(".vue") ||
      segments.some((segment) => segment === "" || segment === "." || segment === "..") ||
      segments.includes(".git") ||
      segments.includes("node_modules")
    ) {
      return yield* new SiteEditError({
        message: "Only Vue files in this worktree can be edited.",
      });
    }
    const realRoot = yield* realPath(root);
    const realFile = yield* realPath(path.join(root, ...segments));
    const inside = path.relative(realRoot, realFile);
    if (inside.startsWith("..") || path.isAbsolute(inside)) {
      return yield* new SiteEditError({
        message: "Only Vue files in this worktree can be edited.",
      });
    }
    return realFile;
  });

  // The site's own compiler keeps offsets identical to what its dev transform annotated.
  const compilerFor = (file: string) =>
    Effect.tryPromise({
      try: () => {
        const resolved = NodeModule.createRequire(file).resolve("vue/compiler-sfc");
        let compiler = compilers.get(resolved);
        if (!compiler) {
          compiler = import(NodeURL.pathToFileURL(resolved).href) as Promise<SfcCompiler>;
          compilers.set(resolved, compiler);
        }
        return compiler;
      },
      catch: fail("This project has no Vue compiler (vue/compiler-sfc) to check the edit with."),
    });

  /** Names the first thread still writing in this folder, or null when the folder is quiet. */
  const folderBlocker = Effect.fn("SiteEditService.folderBlocker")(function* (
    thread: OrchestrationV2ThreadShell,
  ) {
    const snapshot = yield* threads
      .getShellSnapshot(
        thread.worktreePath === null
          ? { projectId: thread.projectId }
          : { worktreePath: thread.worktreePath },
      )
      .pipe(Effect.mapError(fail("Could not read the threads in this folder.")));
    // Threads without their own worktree share the project root.
    const sharing = snapshot.threads.filter(
      (candidate) => thread.worktreePath !== null || candidate.worktreePath === null,
    );
    for (const candidate of sharing) {
      const records = yield* threads
        .getThreadRecords(candidate.id, ["runs", "runtimeRequests"], { turnItemTypes: [] })
        .pipe(Effect.mapError(fail("Could not read a thread's state.")));
      const blocker = yield* threads
        .getWorkspaceMoveBlocker(records)
        .pipe(Effect.mapError(fail("Could not read a thread's state.")));
      if (blocker !== null) {
        return blocker === "checkpoint-capture"
          ? `"${candidate.title}" is saving a checkpoint.`
          : `"${candidate.title}" is still working.`;
      }
    }
    return null;
  });

  const nextDomainEvent = threads.streamDomainEvents.pipe(
    Stream.take(1),
    Stream.runDrain,
    Effect.ignore,
    Effect.timeoutOption(IDLE_RECHECK),
  );

  const waitForQuietFolder = Effect.fn("SiteEditService.waitForQuietFolder")(function* (
    thread: OrchestrationV2ThreadShell,
    wait: boolean,
  ) {
    for (;;) {
      const blocker = yield* folderBlocker(thread);
      if (blocker === null || !wait) return blocker;
      yield* nextDomainEvent;
    }
  });

  const writeAtomically = Effect.fn("SiteEditService.writeAtomically")(function* (
    file: string,
    contents: string,
  ) {
    const info = yield* fileSystem
      .stat(file)
      .pipe(Effect.mapError(fail("Could not read the file.")));
    const temporary = path.join(
      path.dirname(file),
      `.${path.basename(file)}.t3-site-edit-${hashSource(contents)}.tmp`,
    );
    yield* fileSystem.writeFileString(temporary, contents, { mode: info.mode & 0o7777 }).pipe(
      Effect.flatMap(() => fileSystem.rename(temporary, file)),
      Effect.tapError(() => fileSystem.remove(temporary).pipe(Effect.ignore)),
      Effect.mapError(fail("Could not save the file.")),
    );
  });

  const applyOnce = Effect.fn("SiteEditService.applyOnce")(function* (
    input: SiteEditApplyTextInput,
  ) {
    const { thread, cwd } = yield* resolveThread(input);
    const file = yield* resolveFile(cwd, input.relativePath);
    const compiler = yield* compilerFor(file);

    const waiting = yield* waitForQuietFolder(thread, input.waitForIdle).pipe(
      Effect.timeoutOption(MAX_IDLE_WAIT),
    );
    const blocker = Option.getOrElse(waiting, () => "The agent is still working.");
    if (blocker !== null) return { status: "busy", reason: blocker } as const;

    return yield* withWorkspaceLease(
      cwd,
      Effect.gen(function* () {
        // A turn may have started between the wait and the lease.
        const lateBlocker = yield* folderBlocker(thread);
        if (lateBlocker !== null) return { status: "busy", reason: lateBlocker } as const;
        const source = yield* fileSystem
          .readFileString(file)
          .pipe(Effect.mapError(fail("Could not read the file.")));
        const currentHash = hashSource(source);
        if (currentHash !== input.sourceHash) {
          return { status: "conflict", currentHash } as const;
        }
        const outcome = applyTextEdit(source, compiler, {
          filename: file,
          start: input.start,
          end: input.end,
          expectedText: input.expectedText,
          newText: input.newText,
        });
        if (!outcome.ok) {
          return {
            status: "rejected",
            reason: outcome.reason,
            ...(outcome.sourceText === undefined ? {} : { sourceText: outcome.sourceText }),
          } as const;
        }
        yield* writeAtomically(file, outcome.source);
        return {
          status: "applied",
          relativePath: input.relativePath,
          line: outcome.line,
          text: outcome.text,
          sourceHash: hashSource(outcome.source),
        } as const;
      }),
    );
  });

  const applyText: SiteEditService["Service"]["applyText"] = Effect.fn("SiteEditService.applyText")(
    function* (input) {
      const key = `${input.threadId}\u0000${input.operationId}`;
      const existing = operations.get(key);
      if (existing) return yield* Deferred.await(existing);
      const deferred = yield* Deferred.make<SiteEditApplyTextResult, SiteEditError>();
      operations.set(key, deferred);
      if (operations.size > REMEMBERED_OPERATIONS) {
        const oldest = operations.keys().next().value;
        if (oldest !== undefined) operations.delete(oldest);
      }
      const exit = yield* Effect.exit(applyOnce(input)).pipe(
        Effect.onInterrupt(() =>
          Effect.sync(() => operations.delete(key)).pipe(
            Effect.andThen(Deferred.interrupt(deferred)),
          ),
        ),
      );
      // A busy answer is not an edit; the client retries the same operation once it waits.
      if (Exit.isSuccess(exit) && exit.value.status === "busy") operations.delete(key);
      yield* Deferred.done(deferred, exit);
      return yield* exit;
    },
  );

  return SiteEditService.of({ applyText });
});

export const layer = Layer.effect(SiteEditService, make);
