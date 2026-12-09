import { execFileSync } from "node:child_process";
import { readFile, rm } from "node:fs/promises";
import { Schema } from "effect";
import { rolldown } from "rolldown";
import { dts } from "rolldown-plugin-dts";

await rm(new URL("../dist", import.meta.url), { recursive: true, force: true });
execFileSync(
  "pnpm",
  ["--workspace-root", "exec", "tsc", "--project", "packages/testing/tsconfig.build.json"],
  { stdio: "inherit" },
);
// Bundle the private engine, server and client workspace code; declared dependencies stay external.
const manifest = Schema.decodeUnknownSync(
  Schema.Struct({ dependencies: Schema.Record(Schema.String, Schema.String) }),
)(JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")));
const installed = Object.keys(manifest.dependencies);
const external = (id: string): boolean =>
  id.startsWith("node:") || installed.some((name) => id === name || id.startsWith(`${name}/`));
{
  await using javascript = await rolldown({
    input: "src/index.ts",
    platform: "node",
    transform: { target: "node26" },
    external,
  });
  await javascript.write({
    file: "dist/index.js",
    format: "es",
    sourcemap: true,
    sourcemapExcludeSources: true,
  });
}
{
  await using declarations = await rolldown({
    input: "dist/types/index.d.ts",
    external,
    plugins: [dts({ dtsOnly: true, generator: "oxc", tsconfig: "tsconfig.build.json" })],
  });
  await declarations.write({ file: "dist/index.d.ts", format: "es" });
}
await rm(new URL("../dist/types", import.meta.url), { recursive: true, force: true });
