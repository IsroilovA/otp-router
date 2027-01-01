# Releases

`dev` is the integration branch. Merge a reviewed version change into `main` to request publication after CI passes. Wait for that run to finish before releasing another version of the same component. Publication does not bump versions or deploy a service.

## Versions and artifacts

Server, client, and testing versions are independent. Update the affected [server](../apps/server/package.json), [client](../packages/client/package.json), or [testing](../packages/testing/package.json) manifest; engine changes affecting the server need a server version bump. The testing package bundles the engine and server from its release commit, so their behavior changes also need a testing version bump; its release notes name the client version it pairs with. Workspace and private engine versions are not public release numbers.

Versions must increase in SemVer order. Stable versions, including `0.0.1`, use `latest`. Versions ending in `-alpha.N`, `-beta.N`, or `-rc.N` use `next` and are marked as prereleases. Pin exact versions or image digests when deploying.

| Component | Artifact                                                       | Release tag          |
| --------- | -------------------------------------------------------------- | -------------------- |
| Server    | `ghcr.io/isroilova/otp-router:<version>` for Linux amd64/arm64 | `server-v<version>`  |
| Client    | Public npm package `@otp-router/client@<version>`              | `client-v<version>`  |
| Testing   | Public npm package `@otp-router/testing@<version>`             | `testing-v<version>` |

Server Releases include OpenAPI, an image digest reference, and SHA-256 checksums. Tags and Releases are created after the artifacts are available. Published versions are never reused for changed content.

Versions below `1.0.0` may break compatibility. Release notes must identify supported client/server pairings and upgrade steps for breaking changes. Schema changes follow the [database upgrade procedure](operations.md#database-upgrades). Deployment requirements belong in the [operations guide](operations.md).

## Server 0.8.1, client 0.6.1, and testing 0.3.1

The HTTP contract is unchanged: client `0.6.1` supports servers `0.8.1`, `0.8.0`, `0.7.0`, and `0.6.0`. Testing `0.3.1` embeds the server `0.8.1` engine and pairs with client `0.6.1`. All three require Node.js 26.15.1 or newer.

Server `0.8.1` upgrades a server `0.8.0` database in place; neither the router baseline nor the pg-boss schema changes. It logs queue problems as `queue_warning`, `queue_background_error`, and `queue_listener_disconnected` instead of `pg-boss warning` and `pg-boss background error`, so update alerts that match the old text. See [troubleshooting](operations.md#troubleshooting).

## Server 0.8.0

Server `0.8.0` requires a fresh database: it uses the `runtime-model-v7` baseline and rejects any earlier one, without migration. Follow the [database upgrade procedure](operations.md#database-upgrades). Recent sends and guesses are not carried over, so wait the full 24-hour quota window before sending through the new database if limits must hold across the switch. Request keys are not carried over either: never retry an old request against the new service.

Changes that operators and adapter authors can observe:

- Custom adapter definitions are validated at startup. Malformed diagnostic codes or constraints fail with `invalid_provider_registration` instead of failing when a provider is constructed.
- Play Mobile no longer accepts an `endpoint` execution setting; it always sends to the official API. Telegram no longer accepts `callbackUrl`: register `makeTelegramDefinition({ callbackBaseUrl })` instead of `TelegramProvider`. Administrators who can edit instances can therefore no longer redirect credentials, codes, or delivery reports.
- Provider callbacks run at most four at a time per process and return 503 when they cannot finish within ten seconds. Clients have 10 seconds to send headers and 30 seconds to send a complete request.
- History reads are bounded by the database timeouts of other requests, and return `temporarily_unavailable` when they exceed them.
- A queued send that needs no authorization now resumes after a project block ends. Earlier versions left it queued.
- Accounts and instances no longer have their own usage records. Limits apply to recipients, projects, shared allowance scopes, and the deployment.

## Changelog

[GitHub Releases](https://github.com/IsroilovA/otp-router/releases) is the published changelog, linked from [CHANGELOG.md](../CHANGELOG.md). Each component starts with an initial-release entry. Later entries list merged PRs since that component's previous tag. The interval covers repository changes, so shared or other-component changes may appear in both histories.

Use descriptive PR titles and labels `enhancement`, `bug`, or `documentation`. Add `breaking-change` for incompatible changes and database migrations. Include affected components, supported version pairings, and upgrade steps in the PR description. [Generated notes](https://docs.github.com/en/repositories/releasing-projects-on-github/automatically-generated-release-notes) link to PRs; they do not infer migration instructions or copy PR descriptions. The [category configuration](../.github/release.yml) retains unlabelled changes under Other changes.

Changelog entries appear during publication. The workflow does not commit changelog files to branches, and reruns preserve published notes.

## One-time publishing setup

No custom GitHub Actions secrets or variables are required. GitHub supplies `GITHUB_TOKEN`; npm uses OIDC. Runtime and provider credentials belong in deployments.

Enable Actions and allow the pinned actions in [check.yml](../.github/workflows/check.yml). Job permissions are declared there; the repository default can remain read-only. Repository/tag rules must permit the workflow to create component tags.

If an existing GHCR package is not linked to this repository, grant the repository Actions write access. After first publication, make the package public so users can pull anonymously; [new GHCR packages default to private](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry).

In each npm package's settings, add this GitHub Actions trusted publisher:

| Setting              | Value                |
| -------------------- | -------------------- |
| Organization or user | `IsroilovA`          |
| Repository           | `otp-router`         |
| Workflow filename    | `check.yml`          |
| Environment          | Empty                |
| Allowed actions      | Direct `npm publish` |

Use [npm's setup guide](https://docs.npmjs.com/trusted-publishers/) or [trust command](https://docs.npmjs.com/cli/v11/commands/npm-trust/). Keep the package repository URL matched to this public repository for provenance. After verifying OIDC publication, require 2FA and disallow traditional publishing tokens in npm settings.

## Release verification

Before merging:

```sh
npm install --global npm@12.2.3
pnpm install --frozen-lockfile
pnpm check
pnpm test
pnpm --filter @otp-router/client pack:check
pnpm --filter @otp-router/testing pack:check
```

Confirm CI passes on Node 26.15.1 and image smoke tests pass on Linux amd64/arm64. Confirm npm trusted publishing and GHCR access are configured. Tests use fake or mocked providers; live delivery requires [provider validation](provider-setup.md).

For each published component, verify its Release and artifacts: server assets and anonymous image pulls, or npm package installation in a clean project. Confirm registry channel tags resolve to the intended versions.

## Interrupted publication

Already-published versions are skipped on later commits. If publication stopped after uploading an artifact, rerun the same commit. The workflow verifies that the existing artifact matches before completing its tag and Release. Drafts recover missing assets; published assets are not overwritten. Restore missing published assets from the original release build before rerunning.

A run is skipped once a newer component tag exists, preventing stale retries from moving registry channels backward. If an existing artifact or tag contains different content, investigate; never overwrite it or move the tag.
