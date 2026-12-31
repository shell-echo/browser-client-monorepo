## Summary

<!-- Describe what this PR changes, why it is needed, and its impact scope. -->

## Type of Change

- [ ] Bug fix
- [ ] Feature / capability enhancement
- [ ] Documentation / examples
- [ ] Dependency / security / reinit tooling
- [ ] Refactor / test improvement

## Affected Areas

- [ ] Web app (`apps/web`)
- [ ] Admin app (`apps/admin`)
- [ ] Browser extension (`apps/extension`)
- [ ] Browser Agent contract (`packages/browser-agent`)
- [ ] Extension SDK / broker / page agent (`packages/extension-sdk`)
- [ ] Shared UI (`packages/ui`)
- [ ] Build & shared configs (`packages/build-config`, `packages/*-config`)
- [ ] Templates & lifecycle / reinit scripts (`templates/`, `scripts/`)
- [ ] Workflows & community files (`.github/`)
- [ ] Documentation (`docs/`, `README*.md`, `CONTRIBUTING.md`)

## Verification

<!-- List exact commands run from the repository root and summarize results. Attach screenshots for UI changes. -->

```sh
git diff --check
pnpm check
```

## Compliance Checklist

- [ ] Changes respect the infrastructure boundary principle (domain-neutral and site-neutral upstream; reusable primitives in `packages/ui`, app-specific logic in `apps/<id>`).
- [ ] `apps.config.json`, `app-identity.json`, and `template-versions.json` remain consistent (when touching app instances or templates).
- [ ] `pnpm check` passes cleanly (including `pnpm format:check`, lint, typecheck, unit tests, builds, and extension validation).
- [ ] Affected browser suites (`pnpm test:browser` / `pnpm test:extension` / `pnpm test:web-admin`) were run when modifying extension, UI, Vite/CRXJS, or starter screens.
- [ ] `pnpm sdk:pack` and/or `pnpm audit:security` were run when touching SDK packages, dependencies, or workspace policies.
- [ ] Both English and Simplified Chinese documentation (`README.md` / `README.zh-CN.md`, `docs/` / `docs/zh-CN/`) were updated when commands, behavior, or safety boundaries changed.
- [ ] `git diff --check` passes with no secrets, no real `.env*` files, no local absolute paths, and no `.reinit/` private state.
