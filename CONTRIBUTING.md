# Contributing to Browser Client

Thank you for your interest in contributing to Browser Client. This guide summarizes the repository's architecture boundaries, workspace conventions, and verification workflow.

For detailed development guidelines, also read [docs/development.md](docs/development.md) ([简体中文](docs/zh-CN/development.md)) and [AGENTS.md](AGENTS.md).

## Architecture & Infrastructure Boundaries

1. **Infrastructure Boundary Principle**
   This repository defines reusable capabilities, protocols, safety constraints, and extension mechanisms; downstream applications own concrete websites, editor APIs, business semantics, and orchestration. Before proposing a new feature or capability for upstream inclusion, confirm that it satisfies all three criteria:
   - Reusable across multiple unrelated downstream projects;
   - Definable and verifiable independently of specific websites, products, or business domains;
   - Verifiable through public contracts and generic test fixtures.

2. **Two-Layer Browser Agent Separation**
   - `@browser-client/browser-agent` owns the zero-dependency public capability catalog, controlled editor contract, canonical error codes, and MCP / OpenAI / LangChain tool adapters. Do not import React, Chrome globals, or starter screens here.
   - `@browser-client/extension-sdk` owns the Chrome / Edge Manifest V3 native Port and Native Messaging implementation, Service Worker broker, isolated DOM agent, unified `page-policy` privacy shield, and in-memory test fixtures.
   - `apps/*` and `templates/*` demonstrate the starter UI and reference wiring; keep production editor adapter registries empty by default.

3. **Composable Application Registry & Reinit Preservation**
   - `apps.config.json` is the source of truth for active application instances, types, and dev ports. Never assume fixed directory names imply application types.
   - Use `pnpm app add`, `pnpm app remove`, and `pnpm app restore` (preview by default; pass `--apply` to execute) instead of manually editing directories or registry records.
   - Keep reusable UI primitives in `packages/ui` and app-specific code in the corresponding `apps/<id>` directory. Persistent framework customizations that must survive `pnpm reinit` belong in `scripts/lib/integrate.mts` and `scripts/lib/tooling.mts`.

4. **Bilingual Documentation & Repository Hygiene**
   - Update both English (`docs/`, `README.md`) and Simplified Chinese (`docs/zh-CN/`, `README.zh-CN.md`) documentation when commands, behavior, or safety boundaries change. Keep each document in a single language while preserving exact code identifiers and product UI labels.
   - Fix issues in place rather than adding version-suffixed duplicate files. Never commit secrets, real `.env*` files, local absolute paths, raw commit digests in long-lived docs, or private `.reinit/` state.

## Local Development Setup

### Runtime Prerequisites

- **Node.js**: `26 LTS` (pinned in [.node-version](.node-version) and [.tool-versions](.tool-versions); run `mise install` if using mise).
- **pnpm**: `12.29.0` (pinned via `packageManager` in [package.json](package.json)).

### Install and Run Locally

```sh
pnpm install --frozen-lockfile
pnpm app list
pnpm app doctor
pnpm dev
```

All commands run from the repository root. Dependencies shared across workspaces are managed in [pnpm-workspace.yaml](pnpm-workspace.yaml) catalogs with a single root `pnpm-lock.yaml`.

## Verification Before Opening a Pull Request

1. **Whitespace and conflict-marker check**

   ```sh
   git diff --check
   ```

2. **Full workspace check** (instance doctor, Prettier formatting, CRXJS / Vite compatibility, Node unit tests, ESLint / Oxlint, TypeScript checks including `scripts/tsconfig.json`, production builds, and extension output validation)

   ```sh
   pnpm check
   ```

   On resource-constrained machines, use `pnpm verify:low check` to serialize heavy tasks.

3. **Browser acceptance tests** (required when modifying extensions, shared UI, Vite / CRXJS configuration, or starter screens)

   Install Chromium once before the first browser run:

   ```sh
   pnpm exec playwright install chromium
   ```

   Then run the affected browser suites:

   ```sh
   pnpm test:browser
   ```

   Or target specific suites with `pnpm test:web-admin`, `pnpm test:extension`, or `pnpm test:accessibility`. See [docs/testing.md](docs/testing.md) for coverage details.

4. **Dependency security & SDK distribution checks** (when touching dependencies, patches, `pnpm-workspace.yaml`, or `packages/browser-agent` / `packages/extension-sdk`)

   ```sh
   pnpm audit:security
   pnpm sdk:pack
   ```

## Pull Request Process

1. Fork the repository and create a focused branch from `main`.
2. Keep pull requests scoped to a single logical change, with regression tests covering new behavior or bug fixes.
3. Use concise, lowercase imperative commit messages (for example, `update repository guidelines`).
4. Complete the pull request template with the exact verification commands run, observed results, and any known limitations. Include screenshots for UI changes.

## Security Reports

Please **do not** open public issues or pull requests for unpatched security vulnerabilities. Follow the private reporting process in [SECURITY.md](SECURITY.md). For locked dependency audit policies and local patch mitigations, see [docs/security.md](docs/security.md).

## License

By contributing to Browser Client, you agree that your contributions will be licensed under the repository's [MIT License](LICENSE).
