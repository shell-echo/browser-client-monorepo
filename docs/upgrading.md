# Downstream Upgrade Guide

**English** · [简体中文](zh-CN/upgrading.md) · [Documentation](README.md)

Downstream projects can consume this repository in two ways. Choose the upgrade path that matches how your project is structured.

## Choose your consumption mode

| Mode                                    | How you use this repository                                                                                                       | Recommended upgrade path                                                                       |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| **Mode A · SDK consumer (recommended)** | Your own repo or monorepo installs `@browser-client/browser-agent` and `@browser-client/extension-sdk` as versioned dependencies. | Upgrade versioned SDK tarballs from GitHub Releases (`sdk-vX.Y.Z`) and run verification tests. |
| **Mode B · Template derivative**        | You forked or cloned the whole monorepo (`apps/*`, `packages/*`, `scripts/*`) as your starter.                                    | Separate SDK upgrades, framework refreshes (`pnpm reinit`), and infrastructure merges.         |

## Mode A: Upgrading as an SDK consumer

Both SDK packages (`@browser-client/browser-agent` and `@browser-client/extension-sdk`) are versioned in lockstep and distributed as verified tarballs on GitHub Releases under tags matching `sdk-vX.Y.Z`.

### 1. Download and verify the release bundle

Each `sdk-vX.Y.Z` GitHub Release contains four assets:

- `browser-client-browser-agent-X.Y.Z.tgz`
- `browser-client-extension-sdk-X.Y.Z.tgz`
- `release-manifest.json`
- `SHA256SUMS.txt`

Download all four files into a local directory (for example, `vendor/browser-client/`) and verify their SHA-256 digests before installing:

```sh
# macOS
(cd vendor/browser-client && shasum -a 256 -c SHA256SUMS.txt)

# Linux
(cd vendor/browser-client && sha256sum -c SHA256SUMS.txt)
```

Also inspect `release-manifest.json` to confirm `version`, `tag`, `gitSha`, `protocolVersion`, and `apiVersion` match the release you intend to adopt, and review [CHANGELOG.md](../CHANGELOG.md) for any breaking changes.

### 2. Bind both packages in pnpm (preventing registry fallback)

Inside the packed `@browser-client/extension-sdk` tarball, its dependency on `@browser-client/browser-agent` is pinned to the exact version (`X.Y.Z`) rather than a tarball path. When consuming dual tarballs without a registry in pnpm, bind `@browser-client/browser-agent` in your root `pnpm-workspace.yaml` `overrides` so pnpm resolves the transitive dependency to your verified local tarball instead of querying an external npm registry (in a downstream monorepo, adjust sub-package `package.json` relative paths such as `file:../../vendor/...` while keeping the root `overrides` path relative to the workspace root):

```json
{
  "dependencies": {
    "@browser-client/browser-agent": "file:./vendor/browser-client/browser-client-browser-agent-0.1.0.tgz",
    "@browser-client/extension-sdk": "file:./vendor/browser-client/browser-client-extension-sdk-0.1.0.tgz"
  }
}
```

```yaml
# pnpm-workspace.yaml (root of your downstream workspace)
overrides:
  "@browser-client/browser-agent": "file:./vendor/browser-client/browser-client-browser-agent-0.1.0.tgz"
```

### 3. Install, lock, and verify

Install with lifecycle scripts disabled and commit the updated lockfile:

```sh
pnpm install --ignore-scripts
pnpm install --frozen-lockfile --ignore-scripts
```

Then run your own typecheck, unit tests, and adapter compliance checks (using `@browser-client/extension-sdk/testing`):

```sh
pnpm typecheck
pnpm test
```

If an upgrade causes a regression, revert `package.json`, `pnpm-workspace.yaml`, `vendor/browser-client/`, and `pnpm-lock.yaml` to the previous release commit.

### Packing locally from source

Maintainers or air-gapped teams can produce the exact same verified bundle locally from a clean checkout:

```sh
pnpm sdk:pack --out dist/sdk --tag sdk-v0.1.0 --git-sha "$(git rev-parse HEAD)"
```

`pnpm sdk:pack` cleans each package's `dist/`, compiles fresh `.mjs` + `.d.mts` outputs, verifies tarball file allowlists, generates `release-manifest.json` and `SHA256SUMS.txt`, and verifies installation in an isolated offline pnpm consumer (including frozen-lockfile reinstall, Node ESM smoke test with exact capability/tool/error-code set assertions, and strict `tsc --noEmit` with `skipLibCheck: false` across all 13 public subpaths under `NodeNext` + DOM, minimal `NodeNext`, real `@types/node` `NodeNext`, and `Bundler` + DOM).

## Mode B: Upgrading a template derivative

If your project started by cloning or forking this entire repository, keep upstream upgrades split by layer:

1. **Framework upgrades (`Next.js`, `Vite`, `CRXJS`, `React`)**: use [`pnpm reinit`](reinit.md) instead of manually merging generated framework files. Keep your business source code in `apps/<id>/src/`, `public/`, and your own tests, and keep persistent framework customizations in `scripts/lib/integrate.mts`.
2. **SDK upgrades (`packages/browser-agent`, `packages/extension-sdk`)**: keep your site-specific editor adapters, privacy policies, and UI in `apps/<id>/` (leaving `packages/*` business-neutral). When pulling upstream commits, those two packages can be updated cleanly without business-logic conflicts.
3. **Engineering scripts and shared config (`scripts/`, `packages/*-config`, `packages/ui`)**: track upstream as a separate Git remote (`git remote add upstream https://github.com/shell-echo/browser-client-monorepo.git`) and merge or cherry-pick tagged releases on a dedicated upgrade branch, then run `pnpm check` and `pnpm test:browser` before merging to your main branch.

## Versioning and compatibility policy

- **Lockstep SDK versions**: `@browser-client/browser-agent` and `@browser-client/extension-sdk` always share the same version number (`X.Y.Z`) and release tag (`sdk-vX.Y.Z`).
- **Semantic Versioning**:
  - `PATCH` (`0.1.x` / `1.0.x`): security fixes, race-condition fixes, schema/runtime parity fixes, and bug fixes without breaking public APIs.
  - `MINOR` (`1.x.0` after `1.0.0`): backwards-compatible capabilities, helper methods, or optional policy hooks.
  - `MAJOR` (or `0.x.0` while pre-1.0): breaking protocol, capability contract, or TypeScript API changes, documented with migration notes in [CHANGELOG.md](../CHANGELOG.md).
- **Immutable releases**: Published `sdk-vX.Y.Z` GitHub Releases are never overwritten. Fixes ship as a new patch version.
