// @effect-diagnostics nodeBuiltinImport:off - runs inside the site's own Vite/Nuxt process, not an Effect runtime.
import * as NodeCrypto from "node:crypto";

/** Content hash recorded by the dev transform and re-checked by the writer before every save. */
export const hashSource = (source: string): string =>
  NodeCrypto.createHash("sha256").update(source, "utf8").digest("hex").slice(0, 16);
