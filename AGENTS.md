# browserpaw

- Review priority: security, runtime/MV3 correctness, and cross-package contracts over style.
- Reuse existing execution paths instead of introducing parallel implementations; never fabricate verification fingerprints, `buildId` values, or artifact hashes.
- Do not run deployment (`pnpm build:deploy`), alter Native Host registration, push, tag, or publish unless explicitly authorized.
- `pnpm verify` and `pnpm build` are non-deploying; never claim Chrome extension or popup changes are live without verifying the loaded folder and `buildId` in Chrome.
- Follow `docs/VERSIONING.md`: bump the major version only for breaking changes, keep `MAJOR` single-digit, and keep all package, plugin, marketplace catalog, and ecosystem versions aligned.
- Preserve dirty/untracked work, browser login state, and prior release evidence; keep disposable test output in `.artifacts/`.
- Keep code, commits, and canonical documentation in English; write user reports and PR review feedback in Simplified Chinese.
