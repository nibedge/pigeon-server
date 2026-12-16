import { build } from "esbuild";
await build({
  entryPoints: ["server.ts", "backup.ts", "admin.ts"], outdir: "dist", outExtension: { ".js": ".mjs" },
  bundle: true, platform: "node", target: "node24", format: "esm", sourcemap: true,
  packages: "external", logLevel: "info",
});
