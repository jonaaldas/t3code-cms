// @effect-diagnostics nodeBuiltinImport:off - runs inside the site's own Vite/Nuxt process, not an Effect runtime.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { hashSource } from "./hash.ts";
import { annotateSfc, type SfcCompiler } from "./sfcText.ts";

/** The nearest directory holding `.git`, which is also what the t3code writer resolves against. */
export function findRepositoryRoot(start: string): string | null {
  let directory = start;
  for (;;) {
    if (NodeFS.existsSync(NodePath.join(directory, ".git"))) return directory;
    const parent = NodePath.dirname(directory);
    if (parent === directory) return null;
    directory = parent;
  }
}

export interface SiteEditVitePlugin {
  readonly name: string;
  readonly enforce: "pre";
  readonly apply: "serve";
  transform(code: string, id: string): { code: string; map: null } | undefined;
}

/** Dev-only: annotates SFC templates so the t3code preview can map a click to source. */
export function siteEditVitePlugin(options: {
  root: string;
  compiler: SfcCompiler;
}): SiteEditVitePlugin {
  const repositoryRoot = findRepositoryRoot(options.root) ?? options.root;
  return {
    name: "t3code:site-edit",
    enforce: "pre",
    apply: "serve",
    transform(code, id) {
      if (
        id.includes("?") ||
        !id.endsWith(".vue") ||
        id.includes(`${NodePath.sep}node_modules${NodePath.sep}`)
      ) {
        return undefined;
      }
      const path = NodePath.relative(repositoryRoot, id);
      if (path.startsWith("..") || NodePath.isAbsolute(path)) return undefined;
      let onDisk: string;
      try {
        onDisk = NodeFS.readFileSync(id, "utf8");
      } catch {
        return undefined;
      }
      // Offsets must describe the file the writer will patch, not an earlier plugin's output.
      if (onDisk !== code) return undefined;
      const annotated = annotateSfc(code, options.compiler, {
        filename: id,
        path: path.split(NodePath.sep).join("/"),
        hash: hashSource(code),
      });
      return annotated === null ? undefined : { code: annotated, map: null };
    },
  };
}
