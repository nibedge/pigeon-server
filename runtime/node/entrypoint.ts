import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** Node resolves an ESM entry through release symlinks; argv can retain the alias. */
export function isMainModule(moduleUrl: string, entryPath: string | undefined = process.argv[1]): boolean {
  if (!entryPath) return false;
  try { return realpathSync(fileURLToPath(moduleUrl)) === realpathSync(entryPath); }
  catch { return false; }
}
