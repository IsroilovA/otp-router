import { rm } from "node:fs/promises";
import { rolldown } from "rolldown";
import { dts } from "rolldown-plugin-dts";

await rm(new URL("../dist", import.meta.url), { recursive: true, force: true });
const external = /^effect(?:\/|$)/;
const entries = ["index", "testing"];
{
  await using javascript = await rolldown({
    input: Object.fromEntries(entries.map((entry) => [entry, `src/${entry}.ts`])),
    platform: "node",
    transform: { target: "node26" },
    external,
  });
  await javascript.write({
    dir: "dist",
    format: "es",
    sourcemap: true,
    sourcemapExcludeSources: true,
  });
}
{
  await using declarations = await rolldown({
    input: Object.fromEntries(entries.map((entry) => [entry, `src/${entry}.ts`])),
    external,
    plugins: [dts({ dtsOnly: true, generator: "tsgo", tsconfig: "tsconfig.build.json" })],
  });
  await declarations.write({ dir: "dist", format: "es" });
}
