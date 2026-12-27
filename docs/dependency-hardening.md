# Dependency hardening — 2026-12-27

Scope: the development branch at baseline `8f5424c5`; not a release or independent security audit.

## Remediated GitHub alerts

| Alerts | Component | Resolution |
| --- | --- | --- |
| #343, #344 | `postcss-selector-parser` | Removed unused CSS optimizer dependency tree. |
| #339, #340 | `domutils` | Removed the same obsolete optimizer tree rather than forcing an incompatible major version. |
| #337 | `koa` | Replaced the HTTP framework and router with a small native Node HTTP adapter for literal RPC routes. |

Monaco still processes CSS and copies local fonts with PostCSS; it uses the patched npm DOMPurify module rather than its vendored copy. The RPC route `/` now returns the static API Markdown as UTF-8 plain text, eliminating the unpatched Showdown dependency. Binary RPC routes retain their typed wire format, explicit errors and CORS handling. The HTTP adapter intentionally does not derive application URLs from request Host or forwarding headers.

Additional removals and compatible upgrades: unused `@web/rollup-plugin-html`, `cross-spawn` 7.1.2, DOMPurify 3.5.2, Ethers 6.18.0, WebSocket 8.23.4 (Ethers: 8.23.1), Terser 5.51.4, and patched SemVer 5/6/7 releases where accepted by parents. The lockfile has 206 fewer package paths and ten updated existing paths.

## Verification

- Fresh `npm ci --ignore-scripts --no-audit --no-fund`: 950 installed packages; no install scripts executed.
- `npm ls domutils postcss-selector-parser koa showdown --all`: empty.
- Monaco production editor build, including the patched-sanitizer module check: passed; CSS/font regression test: 1/1.
- Utils build and tests: 4/4; endpoints build and tests: 31/31. These use the isolated qualified H3 runtime build with the same upgraded Ethers and WebSocket packages.
- Registry `npm audit --json`: 9 reported package entries (2 high, 7 moderate, zero critical), down from 18 after the original five alerts were addressed. Audit severity counts include dependent packages, not necessarily distinct underlying vulnerabilities.
- `npm audit --omit=dev`: 2 high package entries, `tar` and its dependent published `@leofcoin/peernet`. Neither is claimed resolved. The remaining development findings involve Electron packaging, minimatch, and a SemVer version constrained by a packaging dependency.

## Remaining release gate

The published Peernet package still declares `tar` and native build-tool dependencies. The registry does not offer a matching patched Peernet release. A separate Peernet candidate removing two unused direct dependencies built, but its full standalone test run did not pass (74/77); it was not adopted. The remaining `tar` paths also involve native build tools. Do not downgrade Peernet to a classical release or force incompatible archiver and glob major versions merely to clear the audit. Qualify the dependency graph on target platforms before shipping. The GitHub alert state is not closed by local changes; this patch must reach the relevant remote/default branch through the authorized review and release process.
