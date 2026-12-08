# BrowserPaw Release Ledger & Version History 📜

Welcome to the **BrowserPaw** release archive. This directory contains individual release notes for all published git tags, unreleased drafts, and in-flight changes.

---

## 🚧 Active & In-Flight Versions

| Version        | Status         | Release Notes                    | Description                                                         |
| :------------- | :------------- | :------------------------------- | :------------------------------------------------------------------ |
| **v5.2.0** | Release candidate (GitHub tag pending) | [v5.2.0.md](./v5.2.0.md) | Security hardening (CDP/SSRF/Fake-IP/recipe/loopback), Windows setup/lock reliability, strict CDP/DOM types, and modular `browser-tasks` + Options Center |
| **v5.1.1** | npm release (GitHub tag pending) | [v5.1.1.md](./v5.1.1.md) | Microsoft Edge CLI/Host setup (`--browser edge`, `--extension-id`), semantic refs, fast webfetch/websearch, local self-learning, and redesigned Options Insights |
| **v5.1.0** | Chrome Web Store + npm (GitHub tag pending) | [v5.1.0.md](./v5.1.0.md) | Chrome Web Store distribution, redesigned Settings Center, managed upgrades, and recipe workflows |
| **Unreleased** | In Development | [unreleased.md](./unreleased.md) | Queued features, documentation governance, and quality gates        |

---

## 🏷️ Released Versions (Git Tags)

The following versions correspond to git tags recorded in repository history:

| Tag          | Date       | Release Record           | Summary                                                                                                                   |
| :----------- | :--------- | :----------------------- | :------------------------------------------------------------------------------------------------------------------------ |
| **`v5.0.1`** | 2026-11-22 | [v5.0.1.md](./v5.0.1.md) | On-demand CLI auto-update, 17 built-in read-only recipes, URL/CDP/MV3 hardening, DOM hot-path modularization, and AGPL license alignment |
| **`v5.0.0`** | 2026-11-21 | [v5.0.0.md](./v5.0.0.md) | CLI-first BrowserPaw, Native loopback host, Chrome MV3 connector and unified Agent Skills/plugins                         |
| **`v4.1.2`** | 2026-11-02 | [v4.1.2.md](./v4.1.2.md) | Interaction scope parity, delayed page recovery and expected-page restrictions                                            |
| **`v4.1.1`** | 2026-11-02 | [v4.1.1.md](./v4.1.1.md) | Explicit interaction outcomes, form step boundaries and observation scope parity                                          |
| **`v4.1.0`** | 2026-11-01 | [v4.1.0.md](./v4.1.0.md) | Reliable execution, task resources, persistent sessions and standardized client plugins                                   |
| **`v4.0.0`** | 2026-10-10 | [v4.0.0.md](./v4.0.0.md) | Comprehensive audit hardening, session recovery, and coordinate fidelity                                                  |
| **`v3.2.7`** | 2026-09-29 | [v3.2.7.md](./v3.2.7.md) | fix(tools): restore canonical tools to pass parity tests and update v3.2.7 release checksums                              |
| **`v3.2.0`** | 2026-09-28 | [v3.2.0.md](./v3.2.0.md) | docs(release): purify release notes to 100% english                                                                       |
| **`v3.1.0`** | 2026-09-24 | [v3.1.0.md](./v3.1.0.md) | docs(skill): polish SKILL.md for conciseness, rigor, and structural clarity                                               |
| **`v3.0.0`** | 2026-09-21 | [v3.0.0.md](./v3.0.0.md) | feat(plugin): unwrap deferred tool_call bridges in display formatters and platform event renderers                        |
| **`v2.9.3`** | 2026-09-20 | [v2.9.3.md](./v2.9.3.md) | fix(core): resolve P0/P1 audit findings in Jev boundaries, Fastify & CDP                                                  |
| **`v2.9.2`** | 2026-09-20 | [v2.9.2.md](./v2.9.2.md) | fix(plugin): propagate MCP protocol version and enhance error diagnostics                                                 |
| **`v2.9.1`** | 2026-09-20 | [v2.9.1.md](./v2.9.1.md) | fix(extension): remove invalid dom permission from MV3 manifest                                                           |
| **`v2.9.0`** | 2026-09-20 | [v2.9.0.md](./v2.9.0.md) | feat: deep shadow dom piercing, visual coordinate drift compensation & 48-tool docs                                       |
| **`v2.8.3`** | 2026-09-19 | [v2.8.3.md](./v2.8.3.md) | fix: priority scroll direction, 4K mediaUrl stream, pause guard & skill sync                                              |
| **`v2.8.2`** | 2026-09-19 | [v2.8.2.md](./v2.8.2.md) | chore(release): bump version to v2.8.2                                                                                    |
| **`v2.8.1`** | 2026-09-19 | [v2.8.1.md](./v2.8.1.md) | feat(v2.8.1): comprehensive audit hardening, Jev optimization and docs sync                                               |
| **`v2.8.0`** | 2026-09-19 | [v2.8.0.md](./v2.8.0.md) | feat(release): v2.8.0 - hierarchical dual-brain with Jev semantic micro-loop, three-engine fallback & 47th canonical tool |
| **`v2.7.1`** | 2026-09-18 | [v2.7.1.md](./v2.7.1.md) | chore(release): v2.7.1 - production hardening, anti-hijack index matching & full-page screenshot parity                   |
| **`v2.7.0`** | 2026-09-18 | [v2.7.0.md](./v2.7.0.md) | chore(release): v2.7.0 - true input commitment, frustum anti-ghosting & form pipeline milestone                           |
| **`v2.6.2`** | 2026-09-18 | [v2.6.2.md](./v2.6.2.md) | chore(release): v2.6.2 - 3-phase execution hardening, assertions & network capture milestone                              |
| **`v2.6.1`** | 2026-09-17 | [v2.6.1.md](./v2.6.1.md) | chore(release): v2.6.1 - modern spa edge-case hardening & mask piercing milestone                                         |
| **`v2.6.0`** | 2026-09-17 | [v2.6.0.md](./v2.6.0.md) | chore(release): v2.6.0 - in-page agent engine, scoped dom pruning & visual grounding milestone                            |
| **`v2.5.2`** | 2026-09-17 | [v2.5.2.md](./v2.5.2.md) | chore(skills): sync canonical skill hierarchy, autoApprove & parity tests                                                 |
| **`v2.5.1`** | 2026-09-17 | [v2.5.1.md](./v2.5.1.md) | chore(release): v2.5.1 - subframe probe isolation, pressEnter & cross-frame coordinate resilience                         |
| **`v2.5.0`** | 2026-09-17 | [v2.5.0.md](./v2.5.0.md) | chore(release): v2.5.0 - zero-redundancy canonical tools architecture milestone                                           |
| **`v2.4.2`** | 2026-09-17 | [v2.4.2.md](./v2.4.2.md) | chore(release): v2.4.2 - skill topology renumbering, upgrade guide & recipes framework                                    |
| **`v2.4.1`** | 2026-09-17 | [v2.4.1.md](./v2.4.1.md) | chore(release): v2.4.1 - framework hydration, chrome_doctor, cli shim, coercion & anti-bot trajectory                     |
| **`v2.4.0`** | 2026-09-17 | [v2.4.0.md](./v2.4.0.md) | chore(release): v2.4.0 - tencent browserskill parity, vom coverage, masking & window mode                                 |
| **`v2.3.9`** | 2026-09-16 | [v2.3.9.md](./v2.3.9.md) | fix(core): resolve checkbox fill routing, cdp mouse bitmask & utf8 api                                                    |
| **`v2.3.8`** | 2026-09-15 | [v2.3.8.md](./v2.3.8.md) | chore(release): v2.3.8 - speed acceleration, high-DPI scaling, background focus emulation & zero-garbage lifecycle        |
| **`v2.3.7`** | 2026-09-13 | [v2.3.7.md](./v2.3.7.md) | chore(release): v2.3.7 - agent cursor kinematics, tab favicon persistence, speed acceleration & docs parity               |
| **`v2.3.0`** | 2026-09-12 | [v2.3.0.md](./v2.3.0.md) | chore: release v2.3.0 - High-DPI Parity, Anti-Bot Kinematics & Drag Milestone                                             |
| **`v2.2.1`** | 2026-09-12 | [v2.2.1.md](./v2.2.1.md) | chore(release): v2.2.1 - comprehensive hardening and zero-leak lifecycles                                                 |
| **`v2.2.0`** | 2026-09-12 | [v2.2.0.md](./v2.2.0.md) | docs & chore: bump version to 2.2.0, update docs for AX compact tree, code-driven execution, and layered scraping         |
| **`v2.1.0`** | 2026-09-11 | [v2.1.0.md](./v2.1.0.md) | docs: add docs/MAP.md master project map and navigation index                                                             |
| **`v2.0.0`** | 2026-09-11 | [v2.0.0.md](./v2.0.0.md) | docs: comprehensive documentation update aligning 52 tools, profiles, and advanced capabilities                           |

---

## 📖 Governance & Policy

For release creation procedures and quality gates, consult [RELEASING.md](./RELEASING.md) and [TEMPLATE.md](./TEMPLATE.md).
For details on release recording procedures and documentation ownership, consult [docs/DOCUMENTATION.md](../DOCUMENTATION.md).
For engineering acceptance and delivery verification gates, consult [docs/QUALITY.md](../QUALITY.md).
