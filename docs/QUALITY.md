# BrowserPaw verification

Run `pnpm install --frozen-lockfile`, `pnpm verify`, `pnpm release:check`, and `git diff --check` for a local candidate. The gate includes syntax, type checking, lint, script and shared package tests, extension and Native tests, a non-deploy build, package smoke, documentation checks, and artifact consistency.

Run `pnpm test:e2e` with `BROWSERPAW_TEST_CHROME` set to Chrome for Testing. The runner correlates the installed extension with the identity reported by the live Chrome profile, drives CLI commands against a self-hosted fixture, and cleans its test-owned resources.

Set `BROWSERPAW_TEST_BENCHMARK=only` to measure the isolated fixture without the general acceptance suite, or `BROWSERPAW_TEST_BENCHMARK=1` to run the benchmark before the regular cases. Use the same Chrome executable and Node runtime for comparisons, set `BROWSERPAW_TEST_CLI` to each extracted npm package's CLI, and choose separate `BROWSERPAW_TEST_RECEIPTS` directories. The `benchmark` section of `runtime-report.json` records the viewport, three warmups, 30 measured runs per scenario, control-recall and fill assertions, and p50/P95 for CLI wall time, UTF-8 stdout bytes, and raw result-file size. Fixture setup, local mutations, oversized-result reads, and value readback happen outside timed commands.

Keep the verification JSON, live runtime report, and packaged SHA-256 values as generated evidence. Run the final gate after source or documentation changes. The npm tarball smoke verifies the exact files in a clean directory outside the workspace dependency tree. Both `pnpm build:deploy` and the canonical `pnpm pack:native` path require the current passing receipt, including the Native package digest. Deploy and pack the checked artifacts from `pnpm verify`.

Remote CI verifies clean builds on Linux, Windows and macOS on pull requests (except README preview-only changes), version tags, and manual runs. Start a manual [CI run](https://github.com/GoldenLoaf24h/browserpaw/actions/workflows/ci.yml) to also exercise the isolated Chrome CLI fixture on Linux and Windows. Record the completed workflow runs and actual release asset hashes before publication. See [release procedure](releases/RELEASING.md).

`pnpm verify` is a non-deploy gate. For local UI or runtime verification, deploy to the directory Chrome actually loads, run `pnpm verify:delivery` and follow the [extension reload and build ID checks](development/DEVELOPMENT.md#extension-build-deploy-and-reload-rules).
