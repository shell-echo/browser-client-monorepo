# Changelog

All notable changes to the `@browser-client/browser-agent` and `@browser-client/extension-sdk` packages and the repository infrastructure are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the SDK packages follow lockstep [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Versioned SDK release packing and verification (`pnpm sdk:pack`, `scripts/lib/sdk-distribution.mts`) generating lockstep tarballs, `release-manifest.json`, and `SHA256SUMS.txt`.
- Clean `dist/` build and `prepack` hook for `@browser-client/browser-agent` and `@browser-client/extension-sdk`, plus package-level `README.md` files and standard package metadata.
- Privilege-isolated GitHub Actions workflow (`.github/workflows/sdk-release.yml`) for immutable `sdk-vX.Y.Z` GitHub Releases.
- Bilingual downstream upgrade guide ([docs/upgrading.md](docs/upgrading.md), [docs/zh-CN/upgrading.md](docs/zh-CN/upgrading.md)).

## [0.1.0] - 2026-12-17

### Added

- `@browser-client/browser-agent`: protocol version `1`, capability catalog, controlled editor contract, and shared JSON Schemas for MCP, OpenAI, and LangChain tool adapters.
- `@browser-client/extension-sdk`: Chrome / Edge Manifest V3 native Port client, Service Worker broker with exact-origin and document-scoped grants, isolated page agent, unified page privacy policy (`page-policy`), high-level client with explicit write reconciliation (`high-level`), and reusable memory bridge test harness (`testing`).
- Standalone ESM + declaration distribution builds (`dist/*.mjs`, `dist/*.d.mts`) via `publishConfig.exports`.
- Hardened authorization lifecycle, unknown-outcome write reconciliation, sensitive content selection/screenshot protection, bounded approval detail transport, and strict IPv6/URL Schema-runtime parity.
