---
name: upgrade-dependencies
description: Use when asked to check for or apply updates to OTP Router dependencies, Node, pnpm, PostgreSQL images, or CI tooling.
---

# Upgrade dependencies

## Scope and inventory

- Respect the requested scope, exclusions, and check-only mode. Include necessary coupled dependencies; report conflicts with exclusions before changing them. Verification needs do not authorize unrelated upgrades or host software changes.
- For a full sweep, cover each surface; for narrower requests, inspect only the relevant declarations and consumers:
  - **npm:** every workspace `package.json` (root, `apps/*`, `packages/*`, `examples/custom-adapter`) and `pnpm-lock.yaml`. Shared packages must resolve to one version across the workspace.
  - **Patches:** `pnpm-workspace.yaml` `patchedDependencies` and `patches/`. A patched package upgrade needs the patch regenerated from the matching upstream source tag, or removed once upstream fixes it.
  - **Node and pnpm:** `engines.node` in every manifest (the supported floor), `packageManager`, `node-version` and `npm install --global npm@…` in `.github/workflows/`, `FROM node:…` and `pnpm@…` in Dockerfiles, and versions stated in `docs/` and package READMEs.
  - **PostgreSQL:** the `postgres:` image in compose files, `tests/fixture.ts`, and examples.
  - **CI:** GitHub Actions in `.github/workflows/`, pinned by commit SHA with a version comment.

## Select and apply

- Check the registry, official release notes, and migration guides for the installed-to-target transition. Choose the newest stable supported set; report blocked upgrades and their constraints.
- Upgrade coupled packages together: `effect` with every `@effect/*` package and `@effect/tsgo`, matched to the same release set; `vitest` with `@effect/vitest` and `vite`; `oxlint` with `oxlint-tsgolint` and `oxlint-plugin-effect`; `typescript` with `@types/node` for the CI Node line; `rolldown` with `rolldown-plugin-dts`; `pg-boss` with its patch.
- Check programmatic consumers separately from CLIs: `oxlint.config.ts`, Vitest configs, the `@effect/language-service` options in `tsconfig.base.json` (read by `effect-tsgo`), and `packages/client/scripts` load typed APIs. CLI compatibility does not prove API compatibility. Check installed types or version-matched docs before adapting Effect code.
- Pin exact versions (no ranges) and regenerate the lockfile with `pnpm install`; never hand-edit it. Do not force incompatibilities through overrides or peer-dependency bypasses. Keep `allowBuilds` explicit for new install scripts.
- Pin action upgrades to the release's full commit SHA, verified against the tagged release.
- Apply breaking changes directly without compatibility shims. A new lint rule, Effect diagnostic, or formatter change is fixed in code, never suppressed.
- Review the changelog for every version between installed and target, not only the target's notes. When several packages move, delegate this to a few cheaper subagents when available. Group related packages per subagent (for example the Effect set, the lint and test tooling, the build tooling) and balance by changelog size, not one subagent per package. Give each the version range, the official changelog and release-note sources, and the project's usage sites. Each reports, with links and file references:
  - breaking changes and deprecations that affect the project;
  - new APIs, options, or fixes that would replace project code, remove workarounds or patches, or simplify it;
  - nothing else. Changelog entries the project does not use are noise.
- Verify each finding against the installed types or source before acting on it. Apply the simplifications that serve the upgrade; report larger opportunities instead of expanding scope.

## Release impact

- Runtime dependency changes in `packages/engine`, `apps/server`, or `packages/client` affect published components. Raising `engines.node`, the PostgreSQL baseline, or pg-boss schema migrations is consumer-visible: bump the affected component versions and follow the [changelog rules](../../../docs/releases.md#changelog), including the `breaking-change` label and upgrade steps.

## Verify and report

- Dependency changes are shared tooling: run `pnpm check` and `pnpm test` (Docker required). Formatter upgrades also reformat the tree with `pnpm format`. For Node, pnpm, or Dockerfile changes, build the image and run `scripts/docker-smoke.sh`; for client build tooling, run `pnpm --filter @otp-router/client pack:check`.
- Distinguish code failures from download, environment, and upstream problems.
- Report changed versions, intentional holds, simplifications, checks, and gaps.
