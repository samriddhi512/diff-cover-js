# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.6.0] - 2026-12-30

### Upgrading from 0.5.0

These changes can change the result or the exit code of a run that worked on 0.5.0. Each is described below.

- **Node.js 18 or later** is required.
- **Line counting:** lines with only a function or branch record (Jest, Vitest) now count. Every line 0.5.0 counted still counts, with the same result; the new lines can move the result up or down, so check `--fail-under`. With c8, `node --test` and Vitest 3's v8 provider nothing changes, also around ignore comments. Vitest 4's v8 provider writes records like Istanbul's, so the new counting applies to it. `--legacy-line-counting` counts lines exactly as 0.5.0 did.
- **`--strict`** skips lines with only brackets (`}`, `});`) in a file with no coverage data, so such a file's result can go up. `--legacy-line-counting` counts them again.
- **More default excludes:** test folders at the repo root and in `packages/*`, stories, test setup and more. To get exactly the 0.5.0 list: `--no-default-excludes --exclude '**/*.{test,spec}.{ts,tsx,js,jsx,mjs,cjs,mts,cts}' '**/__tests__/**' '**/__mocks__/**' '**/*.d.{ts,mts,cts}'`.
- **Patterns without a `/` match the file name in any folder:** `--exclude index.ts` now excludes every `index.ts`. Write `--exclude ./index.ts` for only the one at the repo root, as 0.5.0 read it (`/index.ts` works too, but Git Bash on Windows turns an argument that starts with `/` into a Windows path). Patterns that start with `./` or `/` matched nothing in 0.5.0, so `--include './src/**'` checked no file and gave 100%; they now match from the repo root.
- **Percentages can go up by 1:** a rounding error showed 57 of 100 lines as 56%, and failed `--fail-under 57`.
- **These now stop with exit code 1 instead of going on:** an unknown `--format` name, a stray argument, a number with text after it (`--fail-under 80abc`, which 0.5.0 read as 80), a number that isn't decimal (`--fail-under 0x50`, which 0.5.0 read as 0), a threshold below 0 or above 100, a config value of the wrong type (`"strict": "true"`) that no flag on the command line replaces, and a config file that isn't valid JSON (0.5.0 warned and ran without it, and so without its thresholds).
- **Several lcov files are read:** `--lcov a.info b.info`, or a shell glob, reads every file and adds their coverage together; 0.5.0 read only the first and ignored the rest. `--lcov` given twice reads both too, where 0.5.0 used the last one, so `npm run cov -- --lcov other.info` now adds to the file in the script instead of replacing it. To replace it, put `lcov` in the config file instead: `--lcov` on the command line replaces the config file's list.
- **Config file:** one that holds `null` or `[]` stops the run, as invalid JSON does. One that starts with a byte order mark, which 0.5.0 skipped with a warning, is now read, so its thresholds now apply. A config file is looked for in every parent folder, so a broken one stops every run below it; pass `-c` with another file to skip it.
- **Output:** the "report written to …" messages go to stderr instead of stdout, and `--quiet` leaves them out. A report path of `-` (or `/dev/stdout`) writes the report to stdout, where 0.5.0 created a file named `-`; the console report then goes to stderr. The failure message shows two decimals ("Diff coverage 66.66% is below 66.7%"). The HTML report has a "Branch Coverage" column. The Markdown report starts with a hidden `<!-- diff-cover-js -->` line and has new sections (branch coverage, thresholds, lines with untaken branches, files with no coverage data), so a script that reads it line by line can break.
- **Results can go down where files weren't matched before:** lcov paths through a symlink and a `diff.srcPrefix` or similar git setting made changed files go unmeasured, which showed as a higher result.
- **Library:** code written for 0.5.0 may need small changes. `lcov` and `format` in `DiffCoverConfig` can be lists. `partialBranchLines` is required in `SrcStats`. `parseFormatOption()` throws on an unknown format, and `loadConfig()` throws on a config file it can't read.

### Fixed

- **A new function or method that no test calls could leave the result at 100%.** Jest and Vitest write no `DA` (line) record for some lines that run code: the first line of a function declaration or a class method (`function f() {}`, `render() {`), a ternary or `&&`/`||` inside a multi-line object or array (`c: x ? 'a' : 'b',`). Those lines only have function (`FN`) or branch (`BRDA`) records, and diff-cover-js skipped every line without a `DA` record, so they counted neither for nor against coverage. They now count: a line is covered if a function starting on it was called or one of its branches was taken, and uncovered otherwise. A line with a `DA` record is decided by it alone, as before, so `const f = () => {};` still counts as covered when the module loads, and a line with no record at all is still skipped. Functions that share a name in one file are matched to their call counts in the order the lcov file lists them. A default parameter on its own line is still skipped: its branch record only says whether the default was used (Istanbul writes 0 when every call passes the argument, V8 writes 1), and an unused default shows in branch coverage. The result can go down (a function or a branch-only line that never ran) or up (the first line of a function that was called), so check the threshold if CI uses `--fail-under`. Output from c8, `node --test` and Vitest 3's v8 provider doesn't change: they write a `DA` record for every line of code, so a line with only a function or branch record is one that an ignore comment took out, and it stays out. diff-cover-js tells their output apart from Istanbul's by a `DA` record on a comment line or a line with only `}`, which Istanbul never writes. Vitest 4's v8 provider writes records like Istanbul's, so these lines count with it too. Python diff-cover also fills in these lines, but counts a line where only some of the branches were taken, or a default parameter that no call used, as uncovered; diff-cover-js counts the untaken branch in branch coverage instead.
- **`--lcov a.info b.info` read only the first file, with no warning.** The other files were taken as extra arguments and ignored, so their coverage was missing from the result. `--lcov` now takes several files (see Added), and any other argument that isn't an option, such as a typo, stops with an error instead of being ignored.
- **A git setting in the user's or the repository's config could break the diff.** `diff.relative` (run from a subfolder, it left out every file outside it), custom `diff.srcPrefix`/`diff.dstPrefix` and `diff.interHunkContext` changed what `git diff` printed, so files or lines could be missed. diff-cover-js now overrides these for its own git calls, as it already did for `diff.noprefix`, `diff.mnemonicPrefix` and external diff drivers.
- **Percentages were sometimes 1 too low.** The percentage was computed as `(covered / total) * 100`, and 57 of 100 lines gave 56.99999999999999, which rounded down to 56%. It happened for many round numbers (29, 57 or 58 of 100), in every report and in the JSON, and up to 0.5.0 it also failed `--fail-under 57` for 57 of 100 lines.
- **A config file with invalid JSON was skipped with a warning.** The run went on without the file, so without its `failUnder`, and CI passed whatever the coverage. It now stops with exit code 1, as `-c` with such a file already did. Library: `loadConfig()` throws instead of warning and returning `{}`.
- **A diff over 50 MB stopped with a misleading error.** A large generated or vendored file in the diff made git's output too big, and the error told you to fetch the base branch. The limit is now 512 MB, and when it is reached, the error says so and suggests marking such files as binary in `.gitattributes` or using `--diff-file`.
- **`--fail-under` with decimals could fail a result that met it.** The threshold was compared with the figure rounded down to a whole number, so 80.5% failed `--fail-under 80.5` (as 80%). It is now compared with the exact figure, without rounding error (161 of 250 lines meets `--fail-under 64.4`). The failure message shows two decimals, for example "Diff coverage 66.66% is below 66.7%". Whole-number thresholds give the same result as before.
- **`--strict` counted lines with only brackets as uncovered** in a file with no coverage data, such as `}` or `});`. They are now skipped, like blank and comment lines. A line with a `DA` record always counts, even if it looks like a comment or holds only a bracket: Istanbul puts a statement's only record on the line it starts on, which can be just `(`, and a line that starts with `/*` inside a string isn't a comment.
- **Files with quotes, backslashes or non-ASCII characters in their names could be missed.** git quotes such names in its output (`"src/caf\303\251.ts"`), and the escaped name didn't match the lcov path. Names are now decoded.
- **Absolute lcov paths through a symlink didn't match the repository.** When the lcov file named files through a symlinked folder (on macOS `/var` → `/private/var`, or a Windows short `RUNNER~1` name), the files were reported as outside the repository. Both paths are now resolved before they are compared.
- **The library ignored `cwd` when it looked for the repository.** `calculateDiffCoverage()` found the repo root from the process's directory. It now takes a `cwd` option and uses it to find the repo root and read source files. `resolveLcovPaths()` had a `cwd` option but found the repo root from the process's directory too, so lcov paths in another repository weren't matched; it now uses `cwd`.
- **A config file with a misspelled or wrongly typed key was silently ignored or crashed.** An unknown key (`failunder`, `fail_under`) now gets a warning that names the key it looks like. A value of the wrong type (`"failUnder": "high"`) stops with an error, unless a flag on the command line replaces it (`--fail-under 80`): then it's a warning and the flag's value is used, as in 0.5.0. `"format": ["html", "json"]` used to crash with a TypeError; a list of formats now works. A config file that starts with a byte order mark, as Windows PowerShell 5.1 writes it, is read. `"lcov": ""` is taken as no lcov file.
- **An unknown `--format` name only printed a warning.** `--format htlm` wrote no report and the run went on. It now stops with an error that lists the formats, as does an empty path (`html:`).
- **"Report written to …" messages went to stdout.** They would mix with a report written to stdout (see Added). They now go to stderr, and `--quiet` turns them off. When a report is written to stdout (`--format json:-`), the console report, or the `--quiet` line, goes to stderr too, so `diff-cover-js --format json:- | jq` gets only the JSON.
- **The Markdown report had no newline at the end**, so text added after it with `>>` ran into the last line. It now ends with a newline.
- **The `--include` warning blamed the patterns when the lcov paths were the problem.** It now shows only when neither the lcov report nor the changed files match the patterns.
- **The warning for an empty lcov report or unmatched lcov paths didn't say how to fail on it.** Both warnings now say that `--strict` makes such a run fail `--fail-under`.

### Added

- `functions` on `LcovFileCoverage`: line number → how many times the functions starting on that line were called. `parseLcov()` reads `FN` and `FNDA` records into it, in both the `FN:<line>,<name>` and the lcov 2.0 `FN:<line>,<end line>,<name>` forms, and the lcov 2.2 `FNL`/`FNA` records. `mergeLcovCoverage()` adds the counts. It is optional, so records built by hand without it still type-check; `calculateDiffCoverage()` then counts only lines with `DA` or `BRDA` records.
- Several lcov files in one run: `--lcov packages/*/coverage/lcov.info` (the shell expands the `*`: bash and zsh do, cmd and PowerShell don't), or a list in the config file's `lcov`. Each file's paths are matched to the repository on their own (`--lcov-root` applies to all of them), and coverage for the same file is added together. A file with no coverage data gets a warning.
- `--fail-under-branch <percent>` flag and `failUnderBranch` config key: exit code 1 if branch coverage on the changed lines is below this. When both thresholds fail, both are reported.
- `--minimum-change <lines>` flag and `minimumChange` config key: pass whatever the coverage when fewer than this many coverable lines changed, as Python diff-cover's `--minimum-change` does. The Markdown report then says the threshold doesn't apply, and the HTML report colours the result as passing.
- `--ignore-whitespace` flag and `ignoreWhitespace` config key: lines whose only change is whitespace, and added or removed blank lines, don't count as changed.
- `--diff-file <path>` flag and `diffFile` config key: read the changed lines from a saved unified diff instead of running git; `-` reads it from stdin. `--compare-branch` on the command line wins over `diffFile` in the config file. A diff file with text that isn't a diff stops with an error, since it usually means the command that wrote it failed. An empty one passes, as git mode does with no changes, with a warning. Library: `parseDiffText(text)`.
- `--legacy-line-counting` flag and `legacyLineCounting` config key: count lines exactly as 0.5.0 did, so a threshold set on 0.5.0 keeps its meaning. Only lines with a `DA` record count, and `--strict` counts bracket-only lines. Library: the `legacyLineCounting` option of `calculateDiffCoverage()`.
- `--format github-annotations`: GitHub Actions workflow commands that mark the uncovered changed lines in a pull request's "Files changed" tab, one per range, plus a notice for each line with an untaken branch. `github-annotations:error` or `:notice` sets the level. The annotations are written to stdout, so another report can't be written there in the same run (`github-annotations,json:-` stops with an error). Library: `generateGithubAnnotations()`.
- `-` as a report path (`--format markdown:-`) writes the report to stdout on every platform; `/dev/stdout` and `/dev/stderr` work too.
- The Markdown and HTML reports show branch coverage, the lines with untaken branches, and whether each threshold is met. The Markdown report starts with a hidden `<!-- diff-cover-js -->` marker (`MARKDOWN_REPORT_MARKER`), so a CI step can find and update its earlier pull request comment.
- `partialBranchLines` per file in the JSON report and in `DiffCoverageResult`.
- `--compare-branch` defaults to the pull request's base branch on GitHub Actions (`origin/$GITHUB_BASE_REF`), and to `origin/main` elsewhere. When the default ref can't be found, the error says which ref was used and how to set it.
- In a shallow clone, the error for a ref that can't be found suggests `fetch-depth: 0`, fetching the branch, or `fetch-depth: 2` with `--compare-branch HEAD^1 --diff-range-notation ..`.
- Exports: `parseDiffText`, `meetsThreshold`, `generateGithubAnnotations`, `MARKDOWN_REPORT_MARKER`, `checkConfig` (its second argument lists the keys the command line replaces, whose wrong values are only warnings), and the `ReportThresholds`, `WriteFormatsOptions`, `AnnotationLevel` and `ConfigProblems` types. `writeFormats()` also takes an options object (`{ failUnder, failUnderBranch, minimumChange, quiet }`); a number still works.

### Changed

- **Node.js 18 or later is required** (was 16). Node 16 has been out of support since 2023, and the tests can no longer run on it. CI now installs the packed package and runs it on Node 18, 20, 22 and 24, and runs the tests on Linux, macOS and Windows.
- The default excludes also cover `__fixtures__/` folders, `test/`, `tests/`, `e2e/`, `cypress/` and `playwright/` folders at the repo root and in each `packages/*` package (not deeper down, where such a folder can hold source code, as in Vitest's defaults), Storybook stories (`*.stories.*`), Cypress specs (`*.cy.*`), type tests (`*.test-d.*`, `*.spec-d.*`), benchmarks (`*.bench.*`, `*.benchmark.*`) and test setup files (`vitest.setup.*`, `jest.setup.*`, `setupTests.*`). Changes to these no longer count, so the result can go up. `--no-default-excludes` turns them off.
- A glob pattern without a `/` matches the file name in any folder, as in `.gitignore`: `--exclude '*.gen.ts'` now excludes `src/a.gen.ts`. Up to 0.5.0 it matched only files at the repo root; to keep that, start the pattern with `./` or `/`, as in `.gitignore`: `--exclude ./index.ts` excludes only the root `index.ts`.
- Docs: the README and the docs site describe the new flags and formats, a GitHub Actions setup with annotations and an updated pull request comment, and a faster checkout with `fetch-depth: 2`. The comparison with Python diff-cover now refers to version 12.0.0, which fixed the line number drift that the README described.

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

[Unreleased]: https://github.com/samriddhi512/diff-cover-js/compare/v0.6.0...HEAD
[0.6.0]: https://github.com/samriddhi512/diff-cover-js/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/samriddhi512/diff-cover-js/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/samriddhi512/diff-cover-js/compare/v0.3.1...v0.4.0
[0.3.1]: https://github.com/samriddhi512/diff-cover-js/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/samriddhi512/diff-cover-js/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/samriddhi512/diff-cover-js/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/samriddhi512/diff-cover-js/releases/tag/v0.1.0
