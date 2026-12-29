# Dependency security

[English documentation](README.md) · [简体中文](zh-CN/security.md)

[Project home](../README.md) · [Development](development.md) · [Reinit](reinit.md) · [Testing](testing.md) · [Security](security.md)

The project audits the locked dependency graph and verifies local mitigations before accepting them. Policy and commands are defined in [the workspace configuration](../pnpm-workspace.yaml), [the audit script](../scripts/audit-dependencies.mts), and [security regression tests](../scripts/tests/security.test.mts). The details below describe the current lockfile and verification policy rather than future audit outcomes.

## Audit commands and local patches

```sh
pnpm audit:security
pnpm audit --prod
```

shadcn CLI is a root and UI development dependency; `shadcn/tailwind.css` still resolves during builds. The current lockfile includes its transitive `braces@3.0.3` dependency, patched locally for [GHSA-vfj7-8cjw-p6xm](https://github.com/advisories/GHSA-vfj7-8cjw-p6xm). `patches/braces@3.0.3.patch` limits parser and recursive AST traversal depth for both strings and direct AST inputs. The patch is registered in `pnpm-workspace.yaml#patchedDependencies`, pinned in the single lockfile, and preserved by reinit.

Raw `pnpm audit` uses package versions and may still report this advisory. `audit:security` first verifies the patch hash, lockfile coverage, and installed behavior, then reads the complete audit response. Only exact advisory/version pairs with verified local patches are classified as locally mitigated; no global ignore list is applied. Other findings and registry errors fail the check. Regression tests are included in `pnpm check`. The braces patch addresses recursion depth, not arbitrary glob / regular-expression resource consumption.

After upgrading to a verified upstream fix, remove the patch and its verification policy together. Removing an advisory record or changing a version string does not establish a fix.

## Query serialization and merge protections

The Express tooling chain now resolves the already locked `qs@6.16.1`, within Express's existing `^6.14.0` range. This is the upstream fix for [GHSA-6pq8-jhm2-2vcw](https://github.com/advisories/GHSA-6pq8-jhm2-2vcw). Regressions exercise the actual Express and body-parser consumers with hostile JSON, prototype-enabled parsing, and null-prototype objects in both comma serialization paths, plus normal parsing and serialization.

`deepmerge@4.3.1` has no upstream patched release for [GHSA-gcqx-w48m-w2h4](https://github.com/advisories/GHSA-gcqx-w48m-w2h4). The local `patches/deepmerge@4.3.1.patch` drops `__proto__` keys before either source or target assignment, including the distributed CommonJS and UMD entry points. The approach follows the [proposed upstream repair](https://github.com/TehShrike/deepmerge/pull/274), which has not been released. It preserves ordinary deep merging, array merging, symbols, dates, and clone options.

The audit verifies patch registration, the lockfile SHA, every locked deepmerge snapshot, and real installed shadcn and registry consumers before classifying this exact advisory/version as locally mitigated. Behavioral checks cover null-prototype targets, null/primitive nested defaults, own target keys, and array elements; they also check the returned object's prototype, since this attack does not modify global `Object.prototype`. New advisories, other versions, missing receipts, or registry errors remain failures. Remove this local patch and verification policy together when adopting a verified upstream fix.

## Upstream IP parser fix

The shadcn tooling graph resolves `ip-address@10.7.4`, the upstream fix for [GHSA-rxp7-6hxx-x8q5](https://github.com/advisories/GHSA-rxp7-6hxx-x8q5). The lockfile updates both the SOCKS and MCP rate-limiter dependency chains within their existing version ranges. No advisory exception or local patch is used for this package.

Security regressions check every locked IP parser version and the installed tooling consumers against the `10.7.4` minimum. A separate process with a five-second deadline checks million-character malformed zone identifiers and normal IPv4 / IPv6 parsing. These tests are part of `pnpm check`, including online and offline reinit candidate validation; a vulnerable cached version fails before replacement. Online auditing continues to check for newly published advisories.

## Upstream tooling fixes

The shadcn tooling catalog now uses the upstream Zod 4 integration in shadcn 4.22.1. The lockfile also refreshes compatible HTTP and URI transitives: Zod >=4.6.6, body-parser >=2.4.0, undici >=7.30.1 on the 7.x line, and fast-uri >=3.1.9 on the 3.x line. These address [Zod collection resource exhaustion](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5), [body-parser compressed-body failures](https://github.com/advisories/GHSA-27r3-jxmh-p828), [undici response-stream failures](https://github.com/advisories/GHSA-xjj6-f33q-929c), and [fast-uri scheme decoding](https://github.com/advisories/GHSA-w74x-v6f9-j3xg), together with the related advisories returned by the live audit. The upgrade uses upstream dependency ranges; it does not override Zod 3 consumers to a different major or add audit exceptions. Regressions inspect every locked affected package and load the real shadcn CLI and its Zod schema API. They run in normal checks and reinit's candidate/final checks, including offline replay.

## Upstream system information fix

The tooling chain through `@dotenvx/dotenvx` locks `systeminformation@5.33.16`, the upstream fix for [GHSA-3f7j-7jwc-fxfj](https://github.com/advisories/GHSA-3f7j-7jwc-fxfj). The advisory concerns Windows command injection when crafted service names reach `services()`. This patch upgrade changes the transitive package version and integrity while retaining the rest of the dependency graph.

[Security regression tests](../scripts/tests/security.test.mts) require every locked `systeminformation` version to be at least `5.33.16`. These version checks run in `pnpm check`; the normal audit continues to reject unresolved advisories. This package uses the upstream fix without a local patch or an advisory exception.

## Workspace overrides, peer relaxations, and release-age exclusions

Every non-standard dependency rule in [pnpm-workspace.yaml](../pnpm-workspace.yaml) has an explicit scope and removal condition:

| Section / Entry                                                                                                                                                                                                                                                                 | Reason & affected consumers                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Exit condition                                                                                                                                                   |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `overrides`: same-major `cross-spawn@^7.0.0` (`7.1.2`), `postcss-selector-parser@^7.1.6` (`7.1.8`), `semver@^6.0.0` (`6.3.2`), `semver@^7.0.0` (`7.8.6`); intentional cross-major `css-what@^6.1.0` (`8.1.0`), `domutils@^3.0.1` (`4.1.2`), `minimatch@^10.2.4` (`11.0.10`)     | Pin transitive tooling packages (`eslint`, `shadcn`, `@crxjs/vite-plugin` / `node-html-parser` / `css-select`, build scripts) to verified upstream security fixes (`postcss-selector-parser` fixes GHSA-67xj-gfww-g738; `domutils` fixes GHSA-42h4-gpjh-8xhf / GHSA-67qx-9g9r-35qr and related advisories). `css-what`, `domutils`, and `minimatch` intentionally cross a major version after compatibility verification (`minimatch` stays scoped to `^10.2.4` so v3 consumers remain untouched). | Remove each override once all direct upstream consumers require the fixed version or newer in their own ranges and `pnpm audit:security` stays clean without it. |
| `overrides` peer relaxations: `eslint-plugin-react@7.37.5>eslint:peer`, `eslint-plugin-import@2.32.0>eslint:peer`, `eslint-plugin-jsx-a11y@6.10.2>eslint:peer` (`^10.0.0`)                                                                                                      | `eslint-config-next` still pulls legacy ESLint plugins whose `peerDependencies` predate ESLint 10, while this repository enforces ESLint >= 10 with `strictPeerDependencies: true`.                                                                                                                                                                                                                                                                                                                | Remove each peer relaxation as soon as `eslint-config-next` upgrades to plugin releases declaring `eslint >= 10` peer support.                                   |
| `minimumReleaseAgeExclude`: exact package-version allowlist (`next@16.5.3`, `eslint-config-next@16.5.3`, `@next/env@16.5.3`, `@next/eslint-plugin-next@16.5.3`, 8 platform `@next/swc-*@16.5.3` packages, `lucide-react@1.94.0`, `playwright@1.66.1`, `playwright-core@1.66.1`) | Temporary exact-name allowlist (no wildcards) for freshly published, verified framework/UI/test releases adopted during reinit before pnpm's minimum release age window elapses.                                                                                                                                                                                                                                                                                                                   | Prune entries on the next reinit or dependency refresh once each pinned release ages past pnpm's release-age threshold or is superseded.                         |

`pnpm check` enforces these governance constraints automatically via `verifyWorkspacePolicyGovernance`: every override must be explicitly scoped (no global package or `*` selectors), every peer relaxation must pin an exact parent version, every `minimumReleaseAgeExclude` entry must pin an exact `name@semver`, and every override selector must be documented in both `docs/security.md` and `docs/zh-CN/security.md`. `pnpm audit:security` additionally runs `inspectStaleWorkspaceRules` against `pnpm-lock.yaml` and prints any stale overrides, peer relaxations, or release-age exclusions ready to prune.

## Scheduled checks

`.github/workflows/security-audit.yml` also runs frozen installation and the same patch-aware audit every Monday at 01:23 UTC (09:23 Asia/Shanghai), with a manual trigger available. The schedule takes effect on the default branch after publication; execution time depends on GitHub's scheduler. It checks the existing lockfile without upgrading dependencies or changing source. Unresolved advisories fail the workflow and remain visible in its logs.

`.github/dependabot.yml` checks GitHub Actions versions weekly and groups update pull requests. npm dependencies continue through the project's compatibility solver and required validation; Dependabot does not manage them or auto-merge updates.

The [Security audit workflow](../.github/workflows/security-audit.yml) audits existing versions; [Reinit](reinit.md) owns dependency upgrades.
