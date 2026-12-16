# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.5.0] - 2026-12-16

### Fixed

- **`--strict` counted docs, JSON, styles and config files as uncovered code.** Every changed file missing from the lcov report counted, so changing `README.md`, `package.json` or a CSS file lowered the result unless you excluded it by hand. Changed files that have no coverage data now count only when they are source code: files with a `.js`, `.jsx`, `.mjs`, `.cjs`, `.ts`, `.tsx`, `.mts`, `.cts`, `.vue` or `.svelte` extension, or with the extension of any file in the lcov report. Tool configuration doesn't count either: files named `*.config.*` and paths with a file or folder name that starts with a dot (`.eslintrc.js`, `.storybook/main.ts`). A changed file that is in the lcov report is measured as before, whatever its name. With `--strict`, the result can be higher than in 0.4.0; check the threshold if CI uses `--fail-under`.
- **A new source file that no test imports left the result looking better than it was, with no warning.** Jest (without `collectCoverageFrom`) and Vitest 4 (without `coverage.include`) only write coverage for files that a test imports, so such a file is missing from `lcov.info` and isn't counted. diff-cover-js now prints a warning on stderr, also with `--quiet`, listing the changed source files that have no coverage data and how to fix it. The Markdown and HTML reports list them in a "Not in coverage data" section. The warning isn't shown with `--strict`, which counts those files as uncovered, or when the 0.4.0 warning that no lcov path exists in the checkout is shown, because that is the cause. When the lcov file has no coverage data at all, the warning says that instead, also with `--strict`, and also when none of the changed files counts as source code. The result and the exit code don't change.
- **`exclude` in the config file written as a single string excluded nothing.** `"exclude": "dist/**"` was split into single characters, each used as a pattern. A single string now counts as one pattern, for `exclude` and `include`, and any other value that isn't a list of strings stops with an error.
- **Glob patterns with `{a,b}` matched nothing.** `{`, `}` and `,` matched themselves, so `--exclude 'src/**/*.{gen,generated}.ts'` excluded nothing. Patterns in `--include`, `--exclude` and the config file now expand `{a,b}` into one pattern for each alternative, as Jest and Vitest globs do, so the `coverage.include` pattern from a Vitest config, such as `'src/**/*.{js,ts}'`, works in `--include` too. `[` and `]` still match themselves, so paths such as `app/[id]/page.tsx` can be written as they are.
- **A config file with `null`, a list or a number instead of an object crashed with a TypeError.** With `-c`, such a file now stops with an error. When the config file is found automatically, it is ignored with a warning, like a file that isn't valid JSON.

### Added

- `--include <globs...>` flag and `include` config key: only check the changed files that match one of the patterns, written from the repo root. Exclude patterns still apply. `--include` replaces the config file's list. If no file in the lcov report matches the patterns, nothing can be measured, so a warning is printed on stderr, also with `--quiet`. When you run from a package directory, it suggests the patterns written from the repo root (`src/**` → `packages/app/src/**`). Library: the `include` option of `calculateDiffCoverage()`.
- `filesMissingFromLcov` in the JSON report: the changed source files with no coverage data. Without `--strict` they aren't in `srcStats`.
- `SOURCE_EXTENSIONS` export: the default list of source file extensions.

### Changed

- The default excludes also cover test, spec and declaration files with the `.mjs`, `.cjs`, `.mts` and `.cts` extensions: `*.test.mjs`, `*.spec.cts`, `*.d.mts` and so on. Up to 0.4.0 such files were measured when they were in the lcov report, and counted as uncovered with `--strict` when they weren't. `--no-default-excludes` turns these off too.
- `DiffCoverageResult.missingFromLcov` lists only changed source files, as described above. Changed files that aren't source code and have no coverage data are left out of the result.
- Console wording: "ℹ Changed files not collected for coverage (pass --strict to fail on these)" is now "⚠ Changed source files with no coverage data, not counted in the total (pass --strict to count them)". Check any script that matches this text.
- Docs: the Jest and Vitest setup in the README and on the docs site now set `collectCoverageFrom` and `coverage.include`, so files that no test imports get coverage data. The monorepo docs recommend `--include 'packages/app/**'` when you run diff-cover-js once per package, so that changes to other packages aren't reported.

## [0.4.0] - 2026-12-09

### Fixed

- **Monorepo packages and projects in a subfolder reported 100% whatever the real coverage was.** Jest, Vitest, nyc and c8 write lcov `SF:` paths relative to the directory the tests ran in (`src/foo.ts`), while git names files from the repo root (`packages/app/src/foo.ts`). Relative lcov paths were always read from the repo root, so when tests ran inside a package no changed file matched: every file was listed as "not collected", the result was 100% and `--fail-under` passed. diff-cover-js now finds the directory the lcov paths start from by checking where the files exist on disk: the lcov file's folder and each folder above it up to the repo root, then the current directory, then the repo root. If your CI ran in such a setup, it now reports the real figure, so a `--fail-under` check that used to pass can fail. Output is unchanged when the lcov paths are relative to the repo root or absolute.

### Added

- `--lcov-root <dir>` flag and `lcovRoot` config key, to set the directory that relative lcov paths start from when it can't be detected (for example an lcov file downloaded as a CI artifact).
- A warning on stderr, also with `--quiet`, when none of the paths in the lcov file exists on disk (paths from another machine or container, or a wrong `--lcov-root`). The exit code doesn't change.
- `resolveLcovPaths(lcov, lcovPath, options?)` export, for the same detection in library use: `resolveLcovPaths(parseLcov(path), path)` returns the lcov data with repo-relative paths, or its input when nothing needs to change. `options.lcovRoot` sets the directory explicitly. `parseLcov()` and `calculateDiffCoverage()` are unchanged: called without it, they read relative lcov paths from the repo root as before.

### Changed

- The npm "Homepage" link now points to the documentation site, https://samriddhi512.github.io/diff-cover-js/, which has guides for Jest, Vitest and GitHub Actions.

## [0.3.1] - 2026-11-19

### Removed

- The package no longer includes source maps (`dist/*.js.map`, `dist/*.d.ts.map`). They pointed to `src/*.ts`, which was never published. With `node --enable-source-maps`, stack traces named `.ts` files that weren't on disk, and webpack's `source-map-loader` warned that it couldn't load them. Stack traces now point to `dist/*.js`. The unpacked package is about a third smaller: 21 files instead of 39.

### Changed

- `npm run build` deletes `dist/` before compiling, so files left over from earlier builds can no longer be published.

## [0.3.0] - 2026-11-18

### Breaking (TypeScript types)

- Library API types that can break TypeScript code that builds these objects by hand: `FileStats` gains required `coverableBranches`, `coveredBranches`, `branchPercent` and `partialBranchLines`. `DiffCoverageResult` gains required `totalBranches`, `totalCoveredBranches` and `overallBranchPercent`. `SrcStats` and `ReportDict` gain the branch fields listed above. Results returned by `calculateDiffCoverage()` need no change, and `printReport()` accepts a result without branch fields.

### Added

- **Branch coverage on changed lines.** lcov `BRDA` records are parsed. The console and JSON reports show "branch coverage" next to line coverage, and the console report lists the lines where a branch was never taken. The Markdown and HTML reports don't show branch data yet. It counts the branches on added lines that were taken at least once. It is a separate figure: line coverage and `--fail-under` are unchanged. A branch with `-` in lcov counts as untaken. JSON gains `coverableBranches`, `coveredBranches`, `percentBranchesCovered` per file and `totalNumBranches`, `totalNumCoveredBranches`, `totalPercentBranchesCovered` at the top level.
- `readSource` option for `calculateDiffCoverage()`, to supply file contents in `--strict` mode instead of reading the working tree.
- `LcovFileCoverage` gains an optional `branches` map, and the `LineBranches` type is exported.

### Changed

- Overall diff coverage with `--strict` can be higher than in 0.2.0, because comment and blank lines no longer count as uncovered. If CI checks the exact percentage or uses `--fail-under`, check the threshold again.
- Console wording for a file missing from coverage data in `--strict` mode: "all N changed lines treated as uncovered" is now "N code lines treated as uncovered". Check any script that matches this text.
- `mergeLcovCoverage()` now merges branch data as well as line data.

### Fixed

- With `--strict`, blank and comment lines in changed files missing from lcov no longer count as uncovered. The source is read from the repo working tree and non-code lines are skipped. A line with code after a comment (e.g. `/** @type {X} */ const a = foo();`) is code. A file where only blank or comment lines changed has nothing to cover. It shows as ✓ 100% in the console, `percentCovered: null` in JSON, `(100%): Not in coverage data, no code lines changed` in Markdown and `N/A (not collected)` in HTML, like a file in lcov with no coverable changed lines. If the source can't be read, every added line counts, as before. If you compare against an older ref and the file has changed since, the skipped lines may be off. A block comment opened after code on the same line (`foo(); /* note`) isn't detected, so the lines after it count as code.

## [0.2.0] - 2026-11-16

### Breaking

- **Staged and unstaged changes are now counted by default**, as Python diff-cover does. 0.1.x only counted committed changes (`git diff <compare-branch>...HEAD`). With a clean checkout the output is unchanged. If your CI modifies tracked files before running diff-cover-js, those edits are now counted. Pass `--ignore-staged --ignore-unstaged` to get the 0.1.x behaviour.

### Added

- `--ignore-staged`, `--ignore-unstaged` and `--include-untracked` flags, the matching `ignoreStaged`, `ignoreUnstaged` and `includeUntracked` config keys, and an optional third `options` argument to `getGitDiff()`. Reported line numbers always match the file on disk.
- `mergeLcovCoverage()` and `toRepoRelativePath()` exports.
- Clearer errors when the merge base can't be found (shallow clone, unrelated histories) and when git itself fails (not a repository, `safe.directory`).

### Fixed

- Several `SF:` blocks for the same file (Jest multi-project, concatenated or sharded lcov) are merged by adding hit counts. Before, the last block won, so lines could be reported as uncovered.
- lcov paths that differ but resolve to the same file (e.g. absolute and relative) are merged too.
- Files under a top-level `a/` or `b/` directory were reported without that directory (`b/foo.ts` became `foo.ts`).
- A compare ref starting with `-` is rejected instead of being passed to git, where it could be read as an option.

## [0.1.0] - 2026-05-13

### Added

- Initial release. Diff coverage from `lcov.info`: reports test coverage only for the lines added in a git diff against `--compare-branch`.
- `--fail-under`, `--strict`, `--exclude`, `--no-default-excludes`, `--diff-range-notation`, `--quiet` and `--config-file` flags.
- Console, HTML, JSON and Markdown reports (`--format`).
- `.diff-cover-js.json` config file.

[Unreleased]: https://github.com/samriddhi512/diff-cover-js/compare/v0.5.0...HEAD
[0.5.0]: https://github.com/samriddhi512/diff-cover-js/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/samriddhi512/diff-cover-js/compare/v0.3.1...v0.4.0
[0.3.1]: https://github.com/samriddhi512/diff-cover-js/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/samriddhi512/diff-cover-js/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/samriddhi512/diff-cover-js/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/samriddhi512/diff-cover-js/releases/tag/v0.1.0
