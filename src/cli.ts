#!/usr/bin/env node
import fs from 'fs';
import path from 'path';
import { Command } from 'commander';
import { FileDiff, getGitDiff, parseDiffText, RangeNotation } from './git-diff';
import { LcovFileCoverage, mergeLcovCoverage, parseLcov } from './lcov-parser';
import { calculateDiffCoverage, globMatcher, meetsThreshold } from './calculator';
import { printReport } from './reporter';
import { parseFormatOption, writeFormats, writesReportToStdout } from './report-generator';
import { checkConfig, loadConfig, parseConfig, parseNumberValue, DiffCoverConfig } from './config';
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

/** A list of strings from the config file, where one string means a list of one. */
function asList (value: string | string[] | undefined): string[] {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

/** Parse a percentage or line-count option. Exits with an error when it isn't a number. */
function numberOption (value: unknown, flag: string, example: string): number {
  if (value === undefined || value === null) return 0;
  const n = parseNumberValue(value);
  if (n === undefined) {
    console.error(`❌ ${flag} must be a number (e.g. ${example})`);
    process.exit(1);
  }
  return n;
}

/** A percentage rounded down to two decimals, for messages: 80.4999 → "80.49". */
function exactPercent (covered: number, total: number): string {
  if (total === 0) return '100';
  // Multiplied before dividing: (57 / 100) * 10000 is 5699.999999999999, which shows as 56.99.
  return String(Math.floor((covered * 10000) / total) / 100);
}

/** The ref to compare with when none is given: the pull request's base branch on GitHub Actions, else origin/main. */
function defaultCompareRef (): string {
  const base = process.env.GITHUB_BASE_REF;
  return base ? `origin/${base}` : 'origin/main';
}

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
  // An argument that no option takes is a mistake, such as a second lcov file after a single-value
  // option in older versions. Without this, Commander would ignore it.
  .allowExcessArguments(false)

  // Both use .option (not .requiredOption) so config-file values can satisfy them.
  // Manual validation after config merge replaces Commander's built-in enforcement.
  .option('--lcov <paths...>', 'lcov.info coverage files; with several, coverage is added together (e.g. one per package)')
  .option('--compare-branch <ref>', 'Git branch or ref to compare against (default: origin/$GITHUB_BASE_REF in a GitHub Actions pull request, else origin/main)')
  .option('--lcov-root <dir>', 'Directory that relative paths in the lcov files start from (auto-detected if omitted)')
  .option('--diff-file <path>', 'Read the changed lines from a unified diff file ("-" for stdin) instead of running git diff')

  // No defaults here — defaults would silently shadow config-file values.
  // Defaults are applied after config merge below.
  .option('--format <formats>', 'Reports: html, json, markdown, github-annotations, each with an optional :path ("-" for stdout) or, for annotations, :level')
  .option('--fail-under <percent>', 'Exit with code 1 if diff coverage is below this percentage')
  .option('--fail-under-branch <percent>', 'Exit with code 1 if branch coverage on the changed lines is below this percentage')
  .option('--minimum-change <lines>', 'Pass the --fail-under checks when fewer than this many coverable lines changed')
  .option('--diff-range-notation <notation>', 'Git diff range notation: "..." (symmetric) or ".." (simple)')

  .option('--include <patterns...>', 'Only check changed files that match these glob patterns (paths from the repo root)')
  .option('--exclude <patterns...>', 'Additional glob patterns to exclude (test files excluded by default)')
  .option('--no-default-excludes', 'Do not apply the built-in exclusions (test files and folders, stories, test setup, .d.ts)')
  .option('--strict', 'Count files missing from coverage data as 0% covered')
  .option('--legacy-line-counting', 'Count lines as 0.5.0 did: only lines with a DA record, not function or branch-only lines; with --strict, also bracket-only lines')
  .option('--ignore-staged', 'Ignore staged changes')
  .option('--ignore-unstaged', 'Ignore unstaged changes')
  .option('--include-untracked', 'Include untracked files (every line counts as added)')
  .option('--ignore-whitespace', 'Ignore changes in whitespace and blank lines, such as re-indented lines')
  // Boolean flags (.option without <value>) are undefined when absent, true when present — safe to use directly.
  .option('-q, --quiet', 'Suppress the console report — only print errors and one line with the diff coverage percentage')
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
      // A config file that is found but can't be read stops the run: going on without it would
      // drop its thresholds, and CI would pass whatever the coverage.
      try {
        fileConfig = loadConfig();
      } catch (err) {
        console.error(`❌ ${err instanceof Error ? err.message : String(err)}`);
        process.exit(1);
      }
    }
    // Config keys that a flag on the command line replaces. Not exclude: --exclude adds to the
    // config file's list. diffFile is also replaced by --compare-branch (see diffFile below).
    const replacedKeys = new Set(
      ['lcov', 'lcovRoot', 'compareBranch', 'failUnder', 'failUnderBranch', 'minimumChange', 'include',
        'diffRangeNotation', 'diffFile', 'format', 'strict', 'quiet', 'ignoreStaged', 'ignoreUnstaged',
        'includeUntracked', 'ignoreWhitespace', 'legacyLineCounting']
        .filter(key => cliOptions[key] !== undefined)
    );
    if (cliOptions.compareBranch !== undefined) replacedKeys.add('diffFile');
    if (cliOptions.defaultExcludes === false) replacedKeys.add('noDefaultExcludes');
    const configProblems = checkConfig(fileConfig, replacedKeys);
    for (const warning of configProblems.warnings) console.error(`⚠  ${warning}`);
    if (configProblems.errors.length > 0) {
      for (const error of configProblems.errors) console.error(`❌ ${error}`);
      process.exit(1);
    }

    // ── Merge: config file provides defaults, CLI always wins ──────────────
    // For string options, Commander leaves them undefined when not passed, so
    // ?? correctly falls through to the config file value then the hardcoded default.
    //
    // For boolean flags (.option without <value>), Commander sets true when
    // passed and leaves undefined when absent — so cliOptions.quiet === true
    // is a reliable "was this flag passed?" check, no argv.includes() needed.
    // An empty path ("lcov": "" in the config file) is no path: it would be read as the directory.
    const lcovPaths     = ((cliOptions.lcov as string[] | undefined) ?? asList(fileConfig.lcov)).filter(p => p.trim() !== '');
    const lcovRoot      = cliOptions.lcovRoot      ?? fileConfig.lcovRoot;
    // --compare-branch on the command line wins over diffFile from the config file, as every flag
    // wins over the file. --diff-file and --compare-branch together: the diff file is read.
    // `?? undefined`: null in the config file means not set.
    const diffFile      = (cliOptions.diffFile as string | undefined) ??
      (cliOptions.compareBranch === undefined ? fileConfig.diffFile ?? undefined : undefined);
    const givenCompareRef = cliOptions.compareBranch ?? fileConfig.compareBranch ?? undefined;
    const compareRef    = givenCompareRef ?? defaultCompareRef();
    const failUnder       = numberOption(cliOptions.failUnder ?? fileConfig.failUnder, '--fail-under', '80 or 80.5');
    const failUnderBranch = numberOption(cliOptions.failUnderBranch ?? fileConfig.failUnderBranch, '--fail-under-branch', '70');
    const minimumChange   = numberOption(cliOptions.minimumChange ?? fileConfig.minimumChange, '--minimum-change', '10');
    const rangeNotation = (cliOptions.diffRangeNotation ?? fileConfig.diffRangeNotation ?? '...') as RangeNotation;
    const formatRaw     = cliOptions.format         ?? fileConfig.format ?? '';
    const quiet             = cliOptions.quiet   === true || fileConfig.quiet   === true;
    const strict            = cliOptions.strict  === true || fileConfig.strict  === true;
    const ignoreStaged      = cliOptions.ignoreStaged     === true || fileConfig.ignoreStaged     === true;
    const ignoreUnstaged    = cliOptions.ignoreUnstaged   === true || fileConfig.ignoreUnstaged   === true;
    const includeUntracked  = cliOptions.includeUntracked === true || fileConfig.includeUntracked === true;
    const ignoreWhitespace  = cliOptions.ignoreWhitespace === true || fileConfig.ignoreWhitespace === true;
    const legacyLineCounting = cliOptions.legacyLineCounting === true || fileConfig.legacyLineCounting === true;
    // Commander --no-default-excludes sets cliOptions.defaultExcludes = false when the flag is passed,
    // true when absent. So false means the user explicitly opted out of default exclusions.
    const noDefaultExcludes = cliOptions.defaultExcludes === false || fileConfig.noDefaultExcludes === true;
    const configExclude     = configPatterns(fileConfig.exclude, 'exclude');
    const extraExcludes     = [...(cliOptions.exclude ?? []), ...(configExclude ?? [])];
    // Unlike --exclude, --include replaces the config file's list: adding patterns would widen the check.
    // The config file's list is only read without --include, so a wrong value there is ignored then.
    const include           = (cliOptions.include as string[] | undefined) ?? configPatterns(fileConfig.include, 'include');
    let formats: Record<string, string>;
    try {
      formats = parseFormatOption(formatRaw);
    } catch (err) {
      console.error(`❌ ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }

    // ── Validate required values ───────────────────────────────────────────
    if (lcovPaths.length === 0) {
      console.error('❌ --lcov is required (or set "lcov" in .diff-cover-js.json)');
      process.exit(1);
    }
    if (!['...', '..'].includes(rangeNotation)) {
      console.error('❌ --diff-range-notation must be "..." or ".."');
      process.exit(1);
    }
    for (const [value, name] of [[failUnder, '--fail-under'], [failUnderBranch, '--fail-under-branch']] as const) {
      if (value < 0 || value > 100) {
        console.error(`❌ ${name} must be between 0 and 100`);
        process.exit(1);
      }
    }
    // The display name of what the changes are compared with, in the reports.
    const diffName = diffFile !== undefined ? (diffFile === '-' ? 'diff from stdin' : diffFile) : compareRef;

    // ── Get the changed lines ──────────────────────────────────────────────
    let diffs: FileDiff[];
    let diffText = '';
    if (diffFile !== undefined) {
      const ignored = [
        cliOptions.compareBranch !== undefined && '--compare-branch',
        ignoreStaged && '--ignore-staged',
        ignoreUnstaged && '--ignore-unstaged',
        includeUntracked && '--include-untracked',
        ignoreWhitespace && '--ignore-whitespace',
      ].filter(Boolean);
      if (ignored.length > 0) {
        console.error(`⚠  ${ignored.join(', ')} ${ignored.length === 1 ? 'has' : 'have'} no effect with --diff-file, which gives the changed lines itself.`);
      }
      try {
        diffText = fs.readFileSync(diffFile === '-' ? 0 : diffFile, 'utf8');
        diffs = parseDiffText(diffText);
      } catch (err: unknown) {
        console.error(`❌ Could not read the diff file ${diffName}: ${err instanceof Error ? err.message : String(err)}`);
        process.exit(1);
      }
      const diffLabel = diffFile === '-' ? 'The diff from stdin' : `The diff file ${diffFile}`;
      if (diffText.trim() === '') {
        // No changes, as git diff prints for a push with nothing new. Passes, as git mode does
        // with no changes, but says so on stderr (also with --quiet): the command that wrote the
        // file may have failed.
        console.error(`⚠  ${diffLabel} is empty, so no lines changed and there is nothing to check. If the command that wrote it failed, fix that.`);
      } else if (!/^(diff --git |--- |\+\+\+ )/m.test(diffText)) {
        // Text that isn't a diff, such as an error message written into the file.
        console.error(
          `❌ ${diffLabel} is not a diff: it has no "diff --git", "---" or "+++" lines. ` +
          'Check that the command that wrote it worked.'
        );
        process.exit(1);
      }
    } else {
      try {
        diffs = getGitDiff(compareRef, rangeNotation, { ignoreStaged, ignoreUnstaged, includeUntracked, ignoreWhitespace });
      } catch (err: unknown) {
        const defaulted = givenCompareRef === undefined
          ? `\nNo --compare-branch was given, so diff-cover-js compared with ${compareRef}. Pass --compare-branch <ref> to choose the branch.`
          : '';
        console.error(`❌ ${err instanceof Error ? err.message : String(err)}${defaulted}`);
        process.exit(1);
      }
    }

    // ── Parse lcov ────────────────────────────────────────────────────────
    // Istanbul (Jest, Vitest, nyc, c8) writes SF: paths relative to the directory the tests ran
    // in. In a monorepo package or a project in a subfolder that is not the repo root, and read
    // as repo-relative no lcov entry would match a changed file. Without --lcov-root the
    // directory is detected from where the files exist on disk, for each lcov file on its own, so
    // that the lcov files of several packages can be combined.
    if (lcovRoot && !(fs.existsSync(lcovRoot) && fs.statSync(lcovRoot).isDirectory())) {
      console.error(`❌ --lcov-root is not a directory: ${path.resolve(lcovRoot)}`);
      process.exit(1);
    }
    const lcovLabel = lcovPaths.join(', ');
    const lcovData = new Map<string, LcovFileCoverage>();
    let rawSize = 0;
    let rawExample: string | undefined;
    const emptyLcovFiles: string[] = [];
    for (const lcovPath of lcovPaths) {
      const resolvedLcov = path.resolve(lcovPath);
      let rawLcov: Map<string, LcovFileCoverage>;
      try {
        rawLcov = parseLcov(resolvedLcov);
      } catch (err: unknown) {
        console.error(`❌ Could not read lcov file at ${resolvedLcov}: ${err instanceof Error ? err.message : String(err)}`);
        process.exit(1);
      }
      rawSize += rawLcov.size;
      if (rawExample === undefined && rawLcov.size > 0) rawExample = rawLcov.keys().next().value;
      if (rawLcov.size === 0) emptyLcovFiles.push(lcovPath);
      // A line covered in any of the lcov files is covered: the records are added together.
      for (const [key, coverage] of resolveLcovPaths(rawLcov, resolvedLcov, { lcovRoot: lcovRoot || undefined })) {
        const existing = lcovData.get(key);
        if (existing === undefined) lcovData.set(key, coverage);
        else mergeLcovCoverage(existing, coverage);
      }
    }

    // ── Calculate ──────────────────────────────────────────────────────────
    const result = calculateDiffCoverage(diffs, lcovData, { strict, include, exclude: extraExcludes, noDefaultExcludes, legacyLineCounting });

    // ── Console report ────────────────────────────────────────────────────
    // On stderr when a report is written to stdout, so that the report can be piped (json:- | jq).
    const log = writesReportToStdout(formats) ? console.error : console.log;
    if (!quiet) {
      printReport(result, log);
    } else {
      log(`Diff coverage: ${result.overallPercent}%`);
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
    const strictHint = strict ? '' : '\n   Pass --strict to make a run like this fail --fail-under: it counts changed source files without coverage as uncovered.';
    const lcovPathsUnmatched =
      diffs.length > 0 &&
      lcovData.size > 0 &&
      !result.files.some(f => f.inLcov) &&
      !anyLcovPathExists(lcovData.keys(), findRepoRoot());
    // Include patterns are matched against repo-relative paths, as the calculator matches them.
    // They are only wrong when they select neither a changed file nor a file in the lcov report:
    // a changed file that matches but has no coverage data gets the warning about such files.
    const includePatterns = include ?? [];
    const lcovFiles = includePatterns.length > 0 ? [...lcovData.keys()].map(p => toRepoRelativePath(p)) : [];
    const isIncluded = globMatcher(includePatterns);
    const includeMatchesNoCoverage =
      lcovFiles.length > 0 && !lcovFiles.some(isIncluded) && !diffs.some(d => isIncluded(d.filePath));
    if (lcovData.size === 0 && diffs.length > 0) {
      // Usually the test run wrote no coverage, so the advice about files no test imports would be wrong.
      const n = result.missingFromLcov.length;
      const unmeasured = n === 0 ? 'no changed file could be measured'
        : `${n === 1 ? 'the changed source file' : `the ${n} changed source files`} couldn't be measured`;
      console.error(
        `⚠  ${lcovLabel} ${lcovPaths.length === 1 ? 'has' : 'have'} no coverage data, so ${unmeasured} and the result above is not meaningful.\n` +
        '   Check that the tests ran with coverage turned on and with lcov as one of the coverage reporters.' +
        strictHint
      );
    } else if (lcovPathsUnmatched) {
      // Show a path as it is written in the lcov file, which is what the user can look up.
      console.error(
        `⚠  None of the ${rawSize} file paths in ${lcovLabel} exist in this checkout (e.g. "${rawExample}"), ` +
        'so no changed file could be matched to coverage data and the result above is not meaningful.\n' +
        '   If the paths are relative to another directory, pass --lcov-root <dir>. ' +
        'If they are absolute paths from another machine or container, generate the lcov file in this checkout.' +
        strictHint
      );
    } else if (includeMatchesNoCoverage) {
      warnIncludeMatchesNoCoverage(includePatterns, lcovFiles, lcovLabel, rawSize);
    } else if (!strict && result.missingFromLcov.length > 0) {
      // The lcov paths do match this checkout, so these files are really missing from the report:
      // usually because no test imports them. Without --strict that leaves them out of the result,
      // which then looks better than it is.
      warnSourceFilesWithoutCoverage(result.missingFromLcov);
    }
    // One of several lcov files with no data usually means one package's tests ran without coverage.
    if (lcovPaths.length > 1 && lcovData.size > 0 && emptyLcovFiles.length > 0) {
      console.error(`⚠  ${emptyLcovFiles.join(', ')} ${emptyLcovFiles.length === 1 ? 'has' : 'have'} no coverage data, so ${emptyLcovFiles.length === 1 ? 'it adds' : 'they add'} nothing to the result.`);
    }

    // ── Write file reports (pass the thresholds so the reports show them) ───
    if (Object.keys(formats).length > 0) {
      writeFormats(formats, result, diffName, { failUnder, failUnderBranch, minimumChange, quiet });
    }

    // ── Threshold checks ──────────────────────────────────────────────────
    // Compared exactly: 80.5% meets --fail-under 80.5, although it is shown as 80%.
    const failures: string[] = [];
    if (failUnder > 0 && !meetsThreshold(result.totalCovered, result.totalCoverable, failUnder)) {
      failures.push(`Diff coverage ${exactPercent(result.totalCovered, result.totalCoverable)}% is below ${failUnder}%`);
    }
    if (failUnderBranch > 0 && !meetsThreshold(result.totalCoveredBranches, result.totalBranches, failUnderBranch)) {
      failures.push(`Branch coverage ${exactPercent(result.totalCoveredBranches, result.totalBranches)}% is below ${failUnderBranch}%`);
    }
    if (failures.length > 0 && result.totalCoverable < minimumChange) {
      if (!quiet) {
        console.error(
          `ℹ  Only ${result.totalCoverable} coverable ${result.totalCoverable === 1 ? 'line' : 'lines'} changed, ` +
          `fewer than --minimum-change ${minimumChange}, so the thresholds don't apply.`
        );
      }
      return;
    }
    if (failures.length > 0) {
      for (const failure of failures) console.error(`❌ Failure. ${failure}`);
      // Not process.exit(1): it can cut off a report still being written to stdout. On macOS a
      // pipe is written in the background, so `--format json:- | jq` would get only the first 64 KB.
      process.exitCode = 1;
    }
  });

program.parse(process.argv);
