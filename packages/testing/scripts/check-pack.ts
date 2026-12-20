import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempDisposable, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Schema } from "effect";

await using directory = await mkdtempDisposable(join(tmpdir(), "otp-router-testing-"));
const temporary = directory.path;
const Pack = Schema.Record(
  Schema.String,
  Schema.Struct({
    filename: Schema.String,
    version: Schema.String,
    files: Schema.Array(Schema.Struct({ path: Schema.String })),
  }),
);
const pack = (cwd: string, name: string) => {
  const output = execFileSync("npm", ["pack", "--json", "--pack-destination", temporary], {
    cwd,
    encoding: "utf8",
  });
  const packed = Schema.decodeUnknownSync(Pack)(JSON.parse(output))[name];
  if (packed === undefined) throw new Error(`npm pack did not report ${name}`);
  return packed;
};
const packed = pack(".", "@otp-router/testing");
// The client built from the same commit speaks the HTTP contract the bundled server implements.
const client = pack("../client", "@otp-router/client");
const publication = spawnSync(
  "npm",
  [
    "publish",
    "--dry-run",
    "--json",
    "--access",
    "public",
    "--tag",
    "next",
    join(temporary, packed.filename),
  ],
  { encoding: "utf8" },
);
if (publication.error !== undefined) throw publication.error;
if (publication.status === 0) {
  process.stdout.write(publication.stdout);
} else {
  const publishedVersion = Schema.fromJsonString(
    Schema.Struct({
      error: Schema.Struct({
        summary: Schema.Literal(
          `You cannot publish over the previously published versions: ${packed.version}.`,
        ),
      }),
    }),
  );
  if (Schema.decodeUnknownResult(publishedVersion)(publication.stdout)._tag !== "Success")
    throw new Error(`npm publish dry run failed: ${publication.stderr}`);
  process.stdout.write(`npm confirmed that testing ${packed.version} is already published.\n`);
}
assert.ok(packed.files.some((file) => file.path === "LICENSE"));
assert.ok(packed.files.some((file) => file.path === "README.md"));
assert.ok(
  packed.files.every((file) => /^(?:dist\/|LICENSE$|README\.md$|package\.json$)/u.test(file.path)),
  "Only publishable artifacts may be packed",
);
await writeFile(join(temporary, "package.json"), JSON.stringify({ private: true, type: "module" }));
execFileSync(
  "npm",
  [
    "install",
    "--ignore-scripts",
    "--no-audit",
    "--no-fund",
    join(temporary, packed.filename),
    join(temporary, client.filename),
    "typescript@7.1.2",
    "@types/node@26.6.12",
  ],
  { cwd: temporary, stdio: "inherit" },
);
const dependencies = await readFile(join(temporary, "package-lock.json"), "utf8");
for (const forbidden of ["@otp-router/engine", "@otp-router/server"]) {
  assert.ok(
    !dependencies.includes(`node_modules/${forbidden}`),
    `Published runtime unexpectedly installs ${forbidden}`,
  );
}
await writeFile(
  join(temporary, "consumer.ts"),
  `
import { createClient } from "@otp-router/client";
import { createTestRouter, type TestRouter, type TestSeed } from "@otp-router/testing";
const seed: TestSeed = { policies: { login: { maxSends: 3, managed: { maxIncorrectGuesses: 3 } } } };
export async function verifyTypes(): Promise<TestRouter> {
  const router = await createTestRouter({ seed, settings: { recipientGuessLimit15m: null } });
  createClient({ baseUrl: router.baseUrl, projectId: router.projectId, bearerToken: router.backendToken, fetch: router.fetch });
  router.provider.next("uncertain");
  router.faults.next({ kind: "timeout", when: "after" });
  return router;
}
`,
);
execFileSync(
  process.execPath,
  [
    join(temporary, "node_modules/typescript/bin/tsc"),
    "--noEmit",
    "--strict",
    "--skipLibCheck",
    "false",
    "--types",
    "node",
    "--target",
    "ES2025",
    "--module",
    "NodeNext",
    "--moduleResolution",
    "NodeNext",
    "consumer.ts",
  ],
  { cwd: temporary, stdio: "inherit" },
);
await writeFile(
  join(temporary, "consumer.mjs"),
  `
import assert from "node:assert/strict";
import { createClient } from "@otp-router/client";
import { createTestRouter } from "@otp-router/testing";
await using router = await createTestRouter();
const client = createClient({ baseUrl: router.baseUrl, projectId: router.projectId, bearerToken: router.backendToken, fetch: router.fetch });
const input = { recipient: { type: "phone", phoneNumber: "+998901234567" }, purpose: "login", policyId: "login", contextId: "pack" };
const created = await client.createChallenge(input, { idempotencyKey: "pack-1" });
await router.settle();
const code = await router.codes.latest(created.data.challengeId);
const verified = await client.verifyChallenge(created.data.challengeId, { purpose: "login", contextId: "pack", code }, { idempotencyKey: "pack-2" });
assert.equal(verified.data.challengeId, created.data.challengeId);
`,
);
execFileSync(process.execPath, ["consumer.mjs"], { cwd: temporary, stdio: "inherit" });
process.stdout.write(
  "Packed testing package passed isolated installation, TypeScript and managed-flow checks.\n",
);
