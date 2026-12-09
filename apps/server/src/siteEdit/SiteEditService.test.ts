// @effect-diagnostics nodeBuiltinImport:off - the fixture resolves a real Vue compiler for the site.
import * as NodeModule from "node:module";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  ProjectId,
  ThreadId,
  type OrchestrationV2ThreadShell,
  type SiteEditApplyTextInput,
} from "@t3tools/contracts";
import { hashSource } from "@t3tools/site-edit/hash";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as SiteEditService from "./SiteEditService.ts";

const PAGE = `<template>
  <section>
    <h1>
      Buy from brands made in Ecuador
    </h1>
  </section>
</template>
`;
const HEADLINE = "Buy from brands made in Ecuador";
const threadId = ThreadId.make("thread-site");
const state = { busy: false, cwd: "", sites: 0 };

const shell = () =>
  ({
    id: threadId,
    projectId: ProjectId.make("project-site"),
    worktreePath: state.cwd,
    title: "Site thread",
  }) as unknown as OrchestrationV2ThreadShell;

const layer = SiteEditService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      Layer.mock(ThreadManagementService.ThreadManagementService)({
        getThreadShell: () => Effect.succeed(shell()),
        getShellSnapshot: () => Effect.succeed({ threads: [shell()] } as never),
        getThreadRecords: () =>
          Effect.succeed({ thread: shell(), runs: [], runtimeRequests: [] } as never),
        getWorkspaceMoveBlocker: () => Effect.succeed(state.busy ? "unfinished-work" : null),
        streamDomainEvents: Stream.never,
      }),
      Layer.mock(ProjectService.ProjectService)({
        getById: () => Effect.succeed(Option.none()),
      }),
      NodeServices.layer,
    ),
  ),
  Layer.provideMerge(NodeServices.layer),
);

// The writer resolves the site's own compiler from the edited file, so the fixture gets one.
const makeSite = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-site-edit-" });
  state.cwd = cwd;
  state.busy = false;
  yield* fileSystem.makeDirectory(path.join(cwd, ".git"));
  yield* fileSystem.makeDirectory(path.join(cwd, "pages"));
  yield* fileSystem.makeDirectory(path.join(cwd, "node_modules", "vue"), { recursive: true });
  const compilerEntry = NodeModule.createRequire(
    import.meta.resolve("@t3tools/site-edit/sfcText"),
  ).resolve("@vue/compiler-sfc");
  yield* fileSystem.writeFileString(
    path.join(cwd, "node_modules", "vue", "package.json"),
    JSON.stringify({ name: "vue", exports: { "./compiler-sfc": "./compiler-sfc.mjs" } }),
  );
  yield* fileSystem.writeFileString(
    path.join(cwd, "node_modules", "vue", "compiler-sfc.mjs"),
    `import compiler from ${JSON.stringify(compilerEntry)};\nexport const parse = compiler.parse;`,
  );
  const file = path.join(cwd, "pages", "index.vue");
  yield* fileSystem.writeFileString(file, PAGE);
  const start = PAGE.indexOf(HEADLINE);
  const input: SiteEditApplyTextInput = {
    threadId,
    relativePath: "pages/index.vue",
    sourceHash: hashSource(PAGE),
    start,
    end: start + HEADLINE.length,
    expectedText: HEADLINE,
    newText: "Shop brands made in Ecuador",
    operationId: `op-${++state.sites}`,
    waitForIdle: false,
  };
  const read = fileSystem.readFileString(file);
  return { input, read };
});

it.layer(layer, { excludeTestServices: true })("SiteEditService", (it) => {
  describe("applyText", () => {
    it.effect("writes one line, once per operation id", () =>
      Effect.gen(function* () {
        const service = yield* SiteEditService.SiteEditService;
        const { input, read } = yield* makeSite;
        const result = yield* service.applyText(input);
        assert.strictEqual(result.status, "applied");
        const written = yield* read;
        assert.strictEqual(written, PAGE.replace(HEADLINE, "Shop brands made in Ecuador"));

        // A reconnect retry must not apply again, even though the hash now differs.
        assert.deepStrictEqual(yield* service.applyText(input), result);
        assert.strictEqual(yield* read, written);
      }).pipe(Effect.scoped),
    );

    it.effect("keeps the file when it changed after the page rendered", () =>
      Effect.gen(function* () {
        const service = yield* SiteEditService.SiteEditService;
        const { input, read } = yield* makeSite;
        const result = yield* service.applyText({ ...input, sourceHash: "0123456789abcdef" });
        assert.strictEqual(result.status, "conflict");
        assert.strictEqual(yield* read, PAGE);
      }).pipe(Effect.scoped),
    );

    it.effect("waits out a running turn instead of writing", () =>
      Effect.gen(function* () {
        const service = yield* SiteEditService.SiteEditService;
        const { input, read } = yield* makeSite;
        state.busy = true;
        const busy = yield* service.applyText(input);
        assert.deepStrictEqual(busy, { status: "busy", reason: '"Site thread" is still working.' });
        assert.strictEqual(yield* read, PAGE);
        state.busy = false;
        const applied = yield* service.applyText(input);
        assert.strictEqual(applied.status, "applied");
      }).pipe(Effect.scoped),
    );

    it.effect("refuses paths outside the worktree or that are not Vue files", () =>
      Effect.gen(function* () {
        const service = yield* SiteEditService.SiteEditService;
        const { input } = yield* makeSite;
        for (const relativePath of [
          "../index.vue",
          "/etc/passwd.vue",
          "node_modules/vue/x.vue",
          "package.json",
        ]) {
          const error = yield* Effect.flip(
            service.applyText({ ...input, relativePath, operationId: relativePath }),
          );
          assert.strictEqual(error._tag, "SiteEditError");
        }
      }).pipe(Effect.scoped),
    );
  });
});
