# Security Policy

## Supported Scope

Security fixes apply to the latest `main` branch and the current lockstep `@browser-client/browser-agent` and `@browser-client/extension-sdk` releases (`sdk-v*`).

### Security Boundaries

- **Extension & Browser Agent boundary**: `@browser-client/extension-sdk` enforces exact-origin allowlists, document-scoped Web grants, host-capability-scoped Native Messaging allowlists (disabled by default in starter templates), isolated-world DOM execution, and unified `page-policy` sensitive-field and top-frame `iframe` protections.
- **Out of scope for the starter template**: Downstream authentication, backend authorization, production hosting configuration, custom editor adapters, and browser web-store publication remain the responsibility of the consuming application.
- **Dependency supply chain**: Locked dependency audits, local patches, workspace overrides, and scheduled weekly checks are documented in [docs/security.md](docs/security.md) ([简体中文](docs/zh-CN/security.md)).

## Reporting a Vulnerability

Please **do not** report unpatched security vulnerabilities through public GitHub issues or pull requests.

Use **GitHub Private Vulnerability Reporting** on the repository's **Security** tab to submit a confidential report. Include:

1. Affected package, application, or workflow (for example, `packages/extension-sdk`, `packages/browser-agent`, `apps/extension`, or `scripts/`).
2. Clear reproduction steps or a minimal proof of concept.
3. Expected security invariant versus observed behavior, plus any relevant environment details (Node.js, pnpm, and Chrome / Edge versions).

Please redact secrets, private tokens, and personal data from all logs and proof-of-concept payloads.

## Disclosure Process

- Maintainers will acknowledge receipt, assess severity and blast radius, and coordinate a fix before public disclosure.
- Fixes to `@browser-client/browser-agent` and `@browser-client/extension-sdk` ship as new immutable lockstep `sdk-vX.Y.Z` releases with verified `SHA256SUMS.txt` manifests (published releases are never overwritten).
