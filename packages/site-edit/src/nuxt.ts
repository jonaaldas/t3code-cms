// @effect-diagnostics nodeBuiltinImport:off - runs inside the site's own Vite/Nuxt process, not an Effect runtime.
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

import type { SfcCompiler } from "./sfcText.ts";
import { siteEditVitePlugin } from "./vitePlugin.ts";

interface NuxtLike {
  readonly options: { readonly dev: boolean; readonly rootDir: string };
  hook(name: "vite:extendConfig", callback: (config: { plugins?: unknown[] }) => void): unknown;
}

/**
 * Nuxt module for t3code's preview text editing. Development only: production builds get
 * neither the annotations nor any editing code, and the site never receives write access.
 */
export default function t3codeSiteEdit(_options: unknown, nuxt: NuxtLike): void {
  if (!nuxt.options.dev) return;
  const siteRequire = NodeModule.createRequire(NodePath.join(nuxt.options.rootDir, "package.json"));
  const compiler = siteRequire("vue/compiler-sfc") as SfcCompiler;
  nuxt.hook("vite:extendConfig", (config) => {
    config.plugins ??= [];
    config.plugins.push(siteEditVitePlugin({ root: nuxt.options.rootDir, compiler }));
  });
}
