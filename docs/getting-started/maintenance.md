---
type: Playbook
title: "Maintain the plugin and its runtime"
description: "Verify the pinned framework files, regenerate Studio and prepare a release through the shared template."
status: stable
tags: [harness-spi-architect, maintenance]
generated:
  by: "process:harness-spi-architect"
  at: "2026-12-24T10:15:00Z"
stale_after: "2027-06-24T10:15:00Z"
---

## Automated dependency updates

The `sync-ryanhelms-deps` workflow runs at 07:00 UTC daily, on manual dispatch from `main` and on package or `harness-spi-published` notifications. Dispatch payloads only wake the job. It checks the root and site for newer `@helms-ai` packages and refreshes the affected npm locks with lifecycle scripts disabled.

For Harness SPI the job reads `plugins/harness-spi/.vendored-from` from `Helms-AI/marketplace` on `main`. It resolves the commit in `Helms-AI/harness-spi`, checks GitHub signature verification, main ancestry and both source manifests, then runs the [pin tool](#upgrade-harness-spi) for a newer stable release. Older publications leave the runtime untouched. A changed commit at the same version, a split catalog pin or a lock mismatch requires maintainer review.

A change prepares one patch release, including Studio and both lockfiles. Before pushing, the job validates the release documentation. Updates published on the same day share one heading in the documentation log. The site sync App reuses `chore/sync-ryanhelms-deps`. The workflow only attempts a squash merge while the generated head and base are current, CI, site build and Forge checks pass, and no review is outstanding or blocking. A timeout leaves the PR open for the next run. If checks fail, inspect the PR before retrying. Only a merged release reaches the normal deployment and marketplace workflows.

## Local checks

Use Node.js 24 to match CI. Install developer dependencies at the root and inside `site/`. The site and Studio share `@helms-ai/tokens` and `@helms-ai/ui`. The site also needs `@helms-ai/docs`. Install these from GitHub Packages with read access. Use an authorized package manager configuration. Never put a token in a committed file.

```sh
npm ci
npm --prefix site ci
node scripts/pin-runtime.mts --check
npm run verify
npm run validate
```

The verification sequence checks Rulebook projections, deployment settings, types, Studio, tests and the static site. The staged installation test launches MCP from the files that ship, without fetching a framework or executing the scanned application. The site compares tool names and access descriptions with the CLI.

Run strict validation at the checkout root and on the staged plugin. This repository sets `claudeShim` to `rules` in `.rules/config.json`. Rulebook generates the project import of `AGENTS.md` in `.claude/rules/rulebook-agent-instructions.md`. Keep those development instructions outside the marketplace package. Use `node .rules/sync.mjs` to regenerate them.

## Coverage ratchet

Run `npm run coverage` from the repository root after installing both sets of dependencies. `npm run verify` and the CI plugin job run this same gate. Keep `origin/main` up to date or set `COVERAGE_BASE` to a local Git ref. The comparison includes tracked edits and new, unignored source files since the merge base.

Use Node 24, Git, Python 3, Go and Swift 6. The test runner fetches the Harness SPI revision pinned in `runtime.lock.json` from GitHub into a temporary directory. For an offline run, set `ARCHITECT_SPI_GIT` to a local Harness SPI Git repository containing that revision. The suite runs against a copy of the bundled runtime, checks source bytes before combining profiles and never builds a package from the workspace being analyzed.

The report combines Node V8 profiles mapped to executable syntax with the site's Vitest report. It inventories the plugin, embedded runtime, Studio, examples, site sources and maintenance scripts, including unexecuted files. See `coverage/ratchet.json` for exact counters, changed paths and failures, and `coverage/coverage-final.json` for file details. The separate site thresholds still apply.

- The gate reads `.coverage-thresholds.json`. It checks lines, statements, functions and branches independently before rounding. Each metric needs 90% coverage on changed executable units. A metric with no changed units displays N/A.
- Production changes must raise each metric below 95% by the smaller of 0.5 percentage points and ten units divided by its current total. At or above 95%, the metric must hold steady or improve. Other changes also cannot lower coverage.
- The first CI run can initialize a missing baseline. Subsequent runs reject changes to the committed thresholds. A separate main-only job commits improved counts after the plugin job succeeds. It skips stale revisions and unchanged values and never force-pushes. Refresh your local main before starting another branch.

## Compare Swift analysis with a real build

Run this check on macOS with Xcode and Swift 6 before a release that changes Swift analysis.

```sh
node test/qualify-swift.mts --root path/to/package
```

**The check runs the package manifest and compiler.** It uses a temporary copy with an empty home directory and removes the copy afterwards. `analyze` and the MCP tools never do this. Use it only on packages you trust.

The check exits with status 1 when the scan is incomplete or any row below disagrees. A missing build record is a failure.

| Rule | Comparison |
| --- | --- |
| `products` | Declared products against the products SwiftPM resolves. |
| `compiled` | Scanned Swift and C-family sources in targets against the files passed to the compiler, including tests. |
| `imports` | Every import the compiler reports for a file must be in the scan. Scanned imports from inactive branches appear in `inactive`. For a C source, every package header and module the compiler reads must belong to a target the scan can reach. |
| `linker` | Targets reachable from each product against the modules in its linker file list. A dependency whose condition is active must be linked. |
| `settings` | Linked libraries and frameworks, with their conditions, against the evaluated manifest. Any unsafe flag or custom define fails, because the scan does not cover it. |
| `resources` | Declared resource rules and paths against the evaluated manifest. |
| `conditions` | Conditional target dependencies against the evaluated manifest. |
| `staged` | Expected executables, libraries and one bundle for each target with resources against the build output directory. |

SwiftPM leaves out a target when only an inactive condition leads to it. The check evaluates platform and configuration conditions for a macOS debug build. It cannot evaluate traits, so a target behind a trait may be present or absent. The report names absent targets in `skipped`. A target may be absent as a whole, never in part.

The check supports one root package without external or local package dependencies. The temporary copy uses SwiftPM's default sandbox and does not block network access. The check covers the SwiftPM build directory only. It does not compare a release archive or resource contents. It reads the build layout of Swift 6.4. A different layout fails instead of passing. The test suite skips the real build on other platforms.

## Check staged changes with Plugin Forge

Run `npm run hooks:install` once per checkout. When you stage version files or Forge metadata, `node scripts/check-lifecycle.mts` checks the Git index before the existing documentation checks. Stage related changes together and rerun the command after correcting a mismatch.

The Plugin Forge check workflow compares the checkout with the baseline in `.forge/` on pull requests, on Mondays and on manual runs. To investigate drift locally, run `node ../plugin-forge/scripts/plugin-forge.mjs check --repo "$PWD"` from the Architect root with a sibling [Plugin Forge](https://github.com/Helms-AI/plugin-forge) 0.14.0 checkout. Review reported differences before updating the baseline.

## Refresh the public rules

Both `.rules/config.json` and `site/deploy.config.json` select the `plugin-full` pack from [ryanhelms/rulebook-global-hub](https://github.com/ryanhelms/rulebook-global-hub). Keep the repository's credential and deployment overrides in `.rules/global/` and `.rules/workflows/`.

From the Architect root, use a sibling [Rulebook checkout](https://github.com/Helms-AI/rulebook), an empty `RULEBOOK_HOME` directory and no `.rules/local.json` override.

```sh
node ../rulebook/scripts/rulebook.mjs hub sync --repo . --fetch
npm run check:rules
```

Before pushing, compare the source paths and SHA-256 digests in `.rules/hub-lock.json` with the public commit recorded there. Review the generated files listed in `.rules/.manifest.json`. Keep personal rules and organization overlays out of the public checkout, site and marketplace package.

## Check the shared site template

Keep the [boundary lab](https://harness-spi-architect.helms.ai/boundaries) route in `site/src/App.tsx` and its implementation in `site/src/pages/BoundaryLab.tsx`. The template owns `GuideSite` and the shared shell. With a sibling checkout of the canonical template, run the following from the Architect root before rolling out design changes.

```sh
node ../plugin-site-template/scripts/sync-design.mts --check "$PWD/site"
npm --prefix site test
```

## Upgrade Harness SPI

`runtime.lock.json` records the upstream revision, release, file digests and executable flags. The pinning command marks only the nested npm package as non-publishable before hashing. This prevents the marketplace release job from stamping its version onto Harness SPI. Runtime implementation files are copied verbatim. Review the upstream changes and use an immutable 40-character commit from a trusted local checkout.

Architect 0.8.1 pins the runtime and catalog together at Harness SPI 0.17.0 (`9902448bc9fc25e9e0a09847b2c346f5fe8f3b93`). Use `--catalog-commit` only for a separate, compatible catalog revision. The pin tool takes seven files from that revision as a unit.

- `catalog/src/contracts.mts` defines the contract revisions.
- `catalog/src/tck.mts` contains the matching conformance suites.
- `catalog/src/marketplace-read.mts` defines repository and release reads and their conformance fixtures.
- `catalog/src/lifecycle.mts` defines the 0.2 lifecycle channel and its fixtures.
- `lib/generated-contracts.mts` contains the generated TypeScript declarations.

The following example applies only to split locks containing `catalog.commit`. Use a sibling checkout containing both commits. For the current single pin, use the full upgrade procedure below with the revision recorded in `runtime.lock.json`.

```sh
node scripts/pin-runtime.mts --source ../harness-spi \
  --commit "$(node -p 'require("./runtime.lock.json").commit')" \
  --catalog-commit "$(node -p 'require("./runtime.lock.json").catalog.commit')"
node scripts/pin-runtime.mts --check
npm run verify
```

For a full runtime upgrade, omit `--catalog-commit` to take all files from the same revision. Review new upstream imports and update the file list in `scripts/pin-runtime.mts` if needed.

```sh
node scripts/pin-runtime.mts --source ../harness-spi --commit "$(git -C ../harness-spi rev-parse HEAD)"
node scripts/pin-runtime.mts --check
npm run verify
```

Review changes to interfaces, the tool count and policy before committing. Use `npm run build:studio` to refresh the packaged HTML from source. Keep the plugin manifests, launcher version, site metadata, changelog and examples synchronized.

## Release

Before publishing, run `npm run setup:github` from the [Helms-AI checkout](https://github.com/Helms-AI/harness-spi-architect). This read-only check compares the Git origin with `site/deploy.config.json` before checking deployment secret names. Keep the repository URL in sync across the site and all three host manifests.

Dependency sync selects the GitHub App for the repository owner and limits its token to this repository. If the app is unavailable, the workflow uses the GitHub Actions token to propose updates. Marketplace publishing uses a separate app.

The [website](https://harness-spi-architect.helms.ai) uses the shared Helms UI, documentation and tokens. Check the preview and run the site checks before merging. Main triggers Cloudflare asset deployment and the shared marketplace workflow. Validate the vendored copy and marketplace checks before merging the distribution update. Confirm the published version, docs endpoints and clean MCP startup. See [installation](installation.md) for validation from a host.

## Test SPI delivery

Run [Probe SPI delivery](https://github.com/Helms-AI/harness-spi/actions/workflows/probe-spi.yml) on `main` in Harness SPI. It requests a separate App token with Contents write access for each consumer and sends one `harness-spi-probe` event to each. The run ID and attempt identify the pair of receipts.

The Receive SPI probe workflow checks the App bot identity, source, destination and probe ID. It needs no checkout, secrets or repository permissions. Find the matching ID in the Actions run title and summary. This event cannot start a dependency update or publish a release. Use the separate replay workflow to exercise dependency changes in disposable checkouts.
