#!/usr/bin/env node
import fs from 'fs';
import path from 'path';
import { Command } from 'commander';
import { getGitDiff, RangeNotation } from './git-diff';
import { parseLcov } from './lcov-parser';
import { calculateDiffCoverage, globMatcher } from './calculator';
import { printReport } from './reporter';
import { parseFormatOption, writeFormats } from './report-generator';
import { loadConfig, parseConfig, DiffCoverConfig } from './config';
import { resolveLcovPaths, anyLcovPathExists, repoRelativeDir } from './lcov-paths';
import { findRepoRoot, toRepoRelativePath } from './path-utils';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { version } = require('../package.json') as { version: string };

/** How many file names the missing-coverage warning lists before it says "and N more". */
const MAX_FILES_IN_WARNING = 5;

function warnSourceFilesWithoutCoverage (files: string[]): void {
  const one = files.length === 1;
  const shown = files.slice(0, MAX_FILES_IN_WARNING).join(', ');
  const more = files.length > MAX_FILES_IN_WARNING ? ` and ${files.length - MAX_FILES_IN_WARNING} more` : '';
  console.error(
    `⚠  ${files.length} changed source ${one ? 'file has' : 'files have'} no coverage data, ` +
    `so the diff coverage above leaves ${one ? 'it' : 'them'} out: ${shown}${more}\n` +
    '   Jest and Vitest only record coverage for files that a test imports. To get coverage data for files that no test\n' +
    '   reaches, set collectCoverageFrom (Jest) or coverage.include (Vitest). Pass --strict to count such files as\n' +
    '   uncovered, or --exclude to leave them out on purpose. If they belong to another package with its own test run,\n' +
    "   check only this package's files with --include, e.g. --include 'packages/app/**'."
  );
}

/**
 * Glob patterns from the config file (`include`, `exclude`). A single string is one pattern; any
 * other value that isn't a list of strings is an error, instead of a crash or, for a string that
 * would be spread into single characters, patterns that silently match the wrong files.
 */
function configPatterns (value: unknown, key: string): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') return [value];
  if (Array.isArray(value) && value.every(item => typeof item === 'string')) return value;
  console.error(`❌ "${key}" in the config file must be a list of glob patterns, e.g. ["packages/app/**"]`);
  process.exit(1);
}

const quotePatterns = (patterns: string[]): string => patterns.map(p => `'${p}'`).join(' ');

/**
 * Warn when no file in the lcov report matches the include patterns. Then the patterns select no
 * file with coverage data, and the result is 100% (0% with --strict) whatever the real coverage.
 * The usual cause is patterns written from the package directory, while they are matched from the
 * repo root: if the same patterns taken from the current directory would match, suggest those.
 * Another is [abc], which other glob libraries read as "one of these characters" but which matches
 * itself here.
 */
function warnIncludeMatchesNoCoverage (include: string[], lcovFiles: string[], lcovPath: string, lcovSize: number): void {
  const dir = repoRelativeDir(process.cwd());
  const fromRoot = dir ? include.map(p => path.posix.join(dir, p)) : [];
  let hint: string;
  if (fromRoot.length > 0 && lcovFiles.some(globMatcher(fromRoot))) {
    hint = `They are written from the repo root, also when you run diff-cover-js from a package directory: did you mean --include ${quotePatterns(fromRoot)}?`;
  } else if (include.some(p => p.includes('['))) {
    hint = "[ and ] match themselves, for folders such as app/[id]. To match one of several names, write {a,b}, e.g. --include 'src/**/*.{js,ts}'.";
  } else {
    hint = "They are written from the repo root, also when you run diff-cover-js from a package directory, e.g. --include 'packages/app/**'.";
  }
  console.error(
    `⚠  None of the ${lcovSize} file paths in ${lcovPath} match the include patterns ${quotePatterns(include)}, ` +
    'so the result above uses no coverage data.\n' +
    `   ${hint}`
  );
}

const program = new Command();

program
  .name('diff-cover-js')
  .description(
    'Diff-aware test coverage: reports coverage only for lines you changed,\n' +
    'not the entire file. JS/TS equivalent of Python diff-cover.'
  )
  .version(version)

  // Both use .option (not .requiredOption) so config-file values can satisfy them.
  // Manual validation after config merge replaces Commander's built-in enforcement.
  .option('--lcov <path>', 'Path to lcov.info coverage file')
  .option('--compare-branch <ref>', 'Git branch or ref to compare against (e.g. origin/main, FETCH_HEAD)')
  .option('--lcov-root <dir>', 'Directory that relative paths in the lcov file start from (auto-detected if omitted)')

  // No defaults here — defaults would silently shadow config-file values.
  // Defaults are applied after config merge below.
  .option('--format <formats>', 'Output formats: html, json, markdown — with optional paths')
  .option('--fail-under <percent>', 'Exit with code 1 if diff coverage is below this percentage')
  .option('--diff-range-notation <notation>', 'Git diff range notation: "..." (symmetric) or ".." (simple)')

  .option('--include <patterns...>', 'Only check changed files that match these glob patterns (paths from the repo root)')
  .option('--exclude <patterns...>', 'Additional glob patterns to exclude (test files excluded by default)')
  .option('--no-default-excludes', 'Do not apply the built-in test/spec/.d.ts file exclusions')
  .option('--strict', 'Count files missing from coverage data as 0% covered')
  .option('--ignore-staged', 'Ignore staged changes')
  .option('--ignore-unstaged', 'Ignore unstaged changes')
  .option('--include-untracked', 'Include untracked files (every line counts as added)')
  // Boolean flags (.option without <value>) are undefined when absent, true when present — safe to use directly.
  .option('-q, --quiet', 'Suppress the console report — only print errors and the final percentage')
  .option('-c, --config-file <path>', 'Path to .diff-cover-js.json config file (auto-discovered if omitted)')

  .action((cliOptions) => {
    // ── Load config file ───────────────────────────────────────────────────
    let fileConfig: DiffCoverConfig = {};
    if (cliOptions.configFile) {
      if (!fs.existsSync(cliOptions.configFile)) {
        console.error(`❌ Config file not found: ${cliOptions.configFile}`);
        process.exit(1);
      }
      try {
        fileConfig = parseConfig(fs.readFileSync(cliOptions.configFile, 'utf8'));
      } catch (err) {
        console.error(`❌ Could not parse config file: ${err instanceof Error ? err.message : String(err)}`);
        process.exit(1);
      }
    } else {
      fileConfig = loadConfig();
    }

    // ── Merge: config file provides defaults, CLI always wins ──────────────
    // For string options, Commander leaves them undefined when not passed, so
    // ?? correctly falls through to the config file value then the hardcoded default.
    //
    // For boolean flags (.option without <value>), Commander sets true when
    // passed and leaves undefined when absent — so cliOptions.quiet === true
    // is a reliable "was this flag passed?" check, no argv.includes() needed.
    const lcovPath      = cliOptions.lcov          ?? fileConfig.lcov;
    const lcovRoot      = cliOptions.lcovRoot      ?? fileConfig.lcovRoot;
    const compareRef    = cliOptions.compareBranch  ?? fileConfig.compareBranch;
    const failUnder     = parseFloat(String(cliOptions.failUnder  ?? fileConfig.failUnder  ?? 0));
    if (isNaN(failUnder)) {
      console.error('❌ --fail-under must be a number (e.g. 80 or 80.5)');
      process.exit(1);
    }
    const rangeNotation = (cliOptions.diffRangeNotation ?? fileConfig.diffRangeNotation ?? '...') as RangeNotation;
    const formatRaw     = cliOptions.format         ?? fileConfig.format ?? '';
    const quiet             = cliOptions.quiet   === true || fileConfig.quiet   === true;
    const strict            = cliOptions.strict  === true || fileConfig.strict  === true;
    const ignoreStaged      = cliOptions.ignoreStaged     === true || fileConfig.ignoreStaged     === true;
    const ignoreUnstaged    = cliOptions.ignoreUnstaged   === true || fileConfig.ignoreUnstaged   === true;
    const includeUntracked  = cliOptions.includeUntracked === true || fileConfig.includeUntracked === true;
    // Commander --no-default-excludes sets cliOptions.defaultExcludes = false when the flag is passed,
    // true when absent. So false means the user explicitly opted out of default exclusions.
    const noDefaultExcludes = cliOptions.defaultExcludes === false || fileConfig.noDefaultExcludes === true;
    const configExclude     = configPatterns(fileConfig.exclude, 'exclude');
    const configInclude     = configPatterns(fileConfig.include, 'include');
    const extraExcludes     = [...(cliOptions.exclude ?? []), ...(configExclude ?? [])];
    // Unlike --exclude, --include replaces the config file's list: adding patterns would widen the check.
    const include           = (cliOptions.include as string[] | undefined) ?? configInclude;
    const formats           = parseFormatOption(formatRaw);

    // ── Validate required values ───────────────────────────────────────────
    if (!lcovPath) {
      console.error('❌ --lcov is required (or set "lcov" in .diff-cover-js.json)');
      process.exit(1);
    }
    if (!compareRef) {
      console.error('❌ --compare-branch is required (or set "compareBranch" in .diff-cover-js.json)');
      process.exit(1);
    }
    if (!['...', '..'].includes(rangeNotation)) {
      console.error('❌ --diff-range-notation must be "..." or ".."');
      process.exit(1);
    }

    // ── Get git diff ───────────────────────────────────────────────────────
    let diffs;
    try {
      diffs = getGitDiff(compareRef, rangeNotation, { ignoreStaged, ignoreUnstaged, includeUntracked });
    } catch (err: unknown) {
      console.error(`❌ ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }

    // ── Parse lcov ────────────────────────────────────────────────────────
    const resolvedLcov = path.resolve(lcovPath);
    let rawLcov;
    try {
      rawLcov = parseLcov(resolvedLcov);
    } catch (err: unknown) {
      console.error(`❌ Could not read lcov file at ${resolvedLcov}: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }

    // ── Make relative lcov paths repo-relative ─────────────────────────────
    // Istanbul (Jest, Vitest, nyc, c8) writes SF: paths relative to the directory the tests ran
    // in. In a monorepo package or a project in a subfolder that is not the repo root, and read
    // as repo-relative no lcov entry would match a changed file. Without --lcov-root the
    // directory is detected from where the files exist on disk.
    if (lcovRoot && !(fs.existsSync(lcovRoot) && fs.statSync(lcovRoot).isDirectory())) {
      console.error(`❌ --lcov-root is not a directory: ${path.resolve(lcovRoot)}`);
      process.exit(1);
    }
    const lcovData = resolveLcovPaths(rawLcov, resolvedLcov, { lcovRoot: lcovRoot || undefined });

    // ── Calculate ──────────────────────────────────────────────────────────
    const result = calculateDiffCoverage(diffs, lcovData, { strict, include, exclude: extraExcludes, noDefaultExcludes });

    // ── Console report ────────────────────────────────────────────────────
    if (!quiet) {
      printReport(result);
    } else {
      console.log(`Diff coverage: ${result.overallPercent}%`);
    }

    // ── Warn when the result uses too little coverage data ─────────────────
    // Written to stderr so --quiet still shows them. At most one is shown, the first that applies:
    // each later one would only be a consequence of an earlier one.
    //
    // The first two warnings, about the lcov file itself, look at every changed file, not only at
    // result.missingFromLcov: that list leaves out a changed file with no coverage data whose
    // extension isn't a source extension, such as .astro when the lcov report has no .astro file.
    // A diff with only such files would otherwise get a meaningless result with no warning.
    //
    // A changed file exists on disk, so it can only match an lcov path that exists on disk too.
    // If none does, no changed file can be matched to its coverage, whatever its real coverage
    // is, and without --strict the result is 100%. Once a changed file has matched, the paths are fine.
    const lcovPathsUnmatched =
      diffs.length > 0 &&
      lcovData.size > 0 &&
      !result.files.some(f => f.inLcov) &&
      !anyLcovPathExists(lcovData.keys(), findRepoRoot());
    // Include patterns are matched against repo-relative paths, as the calculator matches them.
    const includePatterns = include ?? [];
    const lcovFiles = includePatterns.length > 0 ? [...lcovData.keys()].map(p => toRepoRelativePath(p)) : [];
    const includeMatchesNoCoverage = lcovFiles.length > 0 && !lcovFiles.some(globMatcher(includePatterns));
    if (lcovData.size === 0 && diffs.length > 0) {
      // Usually the test run wrote no coverage, so the advice about files no test imports would be wrong.
      const n = result.missingFromLcov.length;
      const unmeasured = n === 0 ? 'no changed file could be measured'
        : `${n === 1 ? 'the changed source file' : `the ${n} changed source files`} couldn't be measured`;
      console.error(
        `⚠  ${lcovPath} has no coverage data, so ${unmeasured} and the result above is not meaningful.\n` +
        '   Check that the tests ran with coverage turned on and with lcov as one of the coverage reporters.'
      );
    } else if (lcovPathsUnmatched) {
      // Show a path as it is written in the lcov file, which is what the user can look up.
      const example = rawLcov.keys().next().value;
      console.error(
        `⚠  None of the ${rawLcov.size} file paths in ${lcovPath} exist in this checkout (e.g. "${example}"), ` +
        'so no changed file could be matched to coverage data and the result above is not meaningful.\n' +
        '   If the paths are relative to another directory, pass --lcov-root <dir>. ' +
        'If they are absolute paths from another machine or container, generate the lcov file in this checkout.'
      );
    } else if (includeMatchesNoCoverage) {
      warnIncludeMatchesNoCoverage(includePatterns, lcovFiles, lcovPath, rawLcov.size);
    } else if (!strict && result.missingFromLcov.length > 0) {
      // The lcov paths do match this checkout, so these files are really missing from the report:
      // usually because no test imports them. Without --strict that leaves them out of the result,
      // which then looks better than it is.
      warnSourceFilesWithoutCoverage(result.missingFromLcov);
    }

    // ── Write file reports (pass failUnder so HTML colours match threshold) ─
    if (Object.keys(formats).length > 0) {
      writeFormats(formats, result, compareRef, failUnder);
    }

    // ── Fail-under check ──────────────────────────────────────────────────
    if (failUnder > 0 && result.overallPercent < failUnder) {
      console.error(`❌ Failure. Diff coverage ${result.overallPercent}% is below ${failUnder}%`);
      process.exit(1);
    }
  });

program.parse(process.argv);
