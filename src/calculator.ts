import fs from 'fs';
import path from 'path';
import { FileDiff } from './git-diff';
import { LcovFileCoverage, LineBranches, mergeLcovCoverage } from './lcov-parser';
import { toRepoRelativePath, findRepoRoot } from './path-utils';

export interface FileStats {
  filePath: string;
  /** Total added lines in the diff (includes non-executable lines) */
  addedLines: number;
  /** Added lines that appear as executable in lcov (blank/comment lines excluded) */
  coverableAddedLines: number;
  /** Count of covered executable changed lines */
  coveredLines: number;
  /** Actual covered line numbers (for JSON report consumers) */
  coveredLineNumbers: number[];
  /** Line numbers that are executable but not covered */
  uncoveredLineNumbers: number[];
  /** Integer percent, floored to match diff-cover's int() behavior */
  coveragePercent: number;
  /** False when the file was in the diff but had no entry in lcov */
  inLcov: boolean;
  /** Branches (BRDA records) on added lines */
  coverableBranches: number;
  /** Branches on added lines that were taken at least once */
  coveredBranches: number;
  /** Integer percent of branches covered; null when the changed lines have no branches */
  branchPercent: number | null;
  /** Added lines with at least one branch that was never taken */
  partialBranchLines: number[];
}

export interface DiffCoverageResult {
  files: FileStats[];
  /**
   * Changed source files that had no lcov entry at all (see isSourceFile). Without strict mode they
   * are not counted. Changed files that aren't source code, such as docs, JSON and config files,
   * are left out of the result when they have no lcov entry, so they are never listed here.
   */
  missingFromLcov: string[];
  totalAdded: number;
  totalCoverable: number;
  totalCovered: number;
  /** Integer percent, floored (matches diff-cover's int() truncation) */
  overallPercent: number;
  totalBranches: number;
  totalCoveredBranches: number;
  /** Integer percent of branches covered across all files; null when there are no changed branches */
  overallBranchPercent: number | null;
}

/**
 * Whether the text after a closing `*\/` still contains code. Anything other than blank or a
 * // comment counts as code, including another /* that is left open. When unsure, count the line:
 * a false "code" only lowers the score a little, but a false "comment" hides uncovered code.
 */
function hasCodeAfterComment (rest: string): boolean {
  const trimmed = rest.trim();
  return trimmed !== '' && !trimmed.startsWith('//');
}

/**
 * Line numbers (1-based) that are blank or comment-only in `source`.
 * Used in strict mode, where there is no lcov data to say which changed lines are executable.
 * Handles //, and /* ... *\/ blocks (including JSDoc). A line that has code after a comment
 * (e.g. `/** @type {X} *\/ const a = foo();`) is code. It does not handle comment markers inside strings.
 * A block comment opened after code (`foo(); /* note`) is not tracked, so the lines after it count as
 * code. Both limits err toward counting a line as code.
 */
export function nonCodeLineNumbers (source: string): Set<number> {
  const result = new Set<number>();
  let inBlockComment = false;
  const lines = source.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const text = lines[i].trim();
    const lineNum = i + 1;
    if (inBlockComment) {
      const close = text.indexOf('*/');
      if (close === -1) {
        result.add(lineNum);
      } else {
        inBlockComment = false;
        if (!hasCodeAfterComment(text.slice(close + 2))) result.add(lineNum);
      }
    } else if (text === '' || text.startsWith('//')) {
      result.add(lineNum);
    } else if (text.startsWith('/*')) {
      const close = text.indexOf('*/', 2);
      if (close === -1) {
        result.add(lineNum);
        inBlockComment = true;
      } else if (!hasCodeAfterComment(text.slice(close + 2))) {
        result.add(lineNum);
      }
    }
  }
  return result;
}

/**
 * Line numbers (1-based) that have no code of their own in `source`: blank and comment-only lines
 * (see nonCodeLineNumbers), and lines with only closing or opening brackets and punctuation, such
 * as `}`, `});` or `],`.
 *
 * Istanbul (Jest, Vitest) never writes a DA record for these lines. c8 and `node --test` write one
 * for every line of a function that ran, so without this a comment or a closing brace would count
 * as a covered line and raise the result.
 */
export function linesWithoutCode (source: string): Set<number> {
  const result = nonCodeLineNumbers(source);
  const lines = source.split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (/^[\s{}()[\];,]+$/.test(lines[i])) result.add(i + 1);
  }
  return result;
}

/**
 * Reads the file from the working tree, not from the compared ref. Diff line numbers refer to the
 * new side of the diff, so if the file was edited after the diff was made, the skipped lines can be
 * wrong. This is the normal case in CI and for local runs; it only matters when comparing an old ref.
 */
function readSourceFrom (repoRoot: string): (filePath: string) => string | null {
  return filePath => {
    try {
      return fs.readFileSync(`${repoRoot}/${filePath}`, 'utf8');
    } catch {
      return null;
    }
  };
}

/**
 * Whether the lcov records for a file come from V8 (c8, node --test, Vitest 3's v8 provider) rather
 * than Istanbul (Jest, Vitest's istanbul provider, nyc). V8 tools write a DA record for every line
 * of code that ran or didn't, so they have one on a blank or comment line or a line with only
 * closing brackets, such as `}`. Istanbul writes DA records only where a statement starts, which
 * is never such a line. (A statement can start on a line with only `(` or `[`, so those don't count.)
 *
 * A V8 file has a DA record on every line of code, so a line with only a function or branch
 * record is one that an ignore comment (`/* node:coverage ignore *\/`, `/* v8 ignore *\/`) took out.
 * If a line starting with /* inside a string is taken for a comment, an Istanbul file can be taken
 * for a V8 file: then its lines are counted as 0.5.0 counted them, never fewer.
 */
function looksLikeV8Coverage (coverage: LcovFileCoverage, source: string): boolean {
  const noCode = nonCodeLineNumbers(source);
  const lines = source.split('\n');
  for (const lineNum of coverage.lines.keys()) {
    if (noCode.has(lineNum)) return true;
    const text = lines[lineNum - 1];
    if (text !== undefined && /^[\s})\];,]+$/.test(text)) return true;
  }
  return false;
}

/** Whether any branch block on the line has two or more branches. Keys are `${block}:${branch}`. */
function hasMultiBranchBlock (lineBranches: LineBranches): boolean {
  const perBlock = new Map<string, number>();
  for (const key of lineBranches.keys()) {
    const block = key.slice(0, key.lastIndexOf(':'));
    const n = (perBlock.get(block) ?? 0) + 1;
    if (n > 1) return true;
    perBlock.set(block, n);
  }
  return false;
}

/** Copy coverage so merging never mutates the caller's data. */
function copyCoverage (coverage: LcovFileCoverage): LcovFileCoverage {
  const copy: LcovFileCoverage = { filePath: coverage.filePath, lines: new Map(coverage.lines) };
  if (coverage.branches !== undefined) {
    copy.branches = new Map();
    for (const [line, branches] of coverage.branches) {
      copy.branches.set(line, new Map(branches));
    }
  }
  if (coverage.functions !== undefined) copy.functions = new Map(coverage.functions);
  return copy;
}

/**
 * Expand {a,b} alternatives into one pattern each, like a shell or Jest/Vitest globs:
 * 'src/**\/*.{js,ts}' → ['src/**\/*.js', 'src/**\/*.ts']. Groups can nest and there can be several.
 * A group with no comma at its own level ({a}) or with no closing brace is kept as it is.
 */
function expandBraces (pattern: string): string[] {
  for (let open = pattern.indexOf('{'); open !== -1; open = pattern.indexOf('{', open + 1)) {
    let depth = 0;
    let close = -1;
    const commas: number[] = [];
    for (let i = open; i < pattern.length && close === -1; i++) {
      if (pattern[i] === '{') {
        depth++;
      } else if (pattern[i] === '}') {
        depth--;
        if (depth === 0) close = i;
      } else if (pattern[i] === ',' && depth === 1) {
        commas.push(i);
      }
    }
    if (close === -1 || commas.length === 0) continue;
    const before = pattern.slice(0, open);
    const after = pattern.slice(close + 1);
    const bounds = [open, ...commas, close];
    const expanded: string[] = [];
    for (let k = 0; k < bounds.length - 1; k++) {
      // The rest of the pattern can have more groups: expand them too.
      expanded.push(...expandBraces(before + pattern.slice(bounds[k] + 1, bounds[k + 1]) + after));
    }
    return expanded;
  }
  return [pattern];
}

// Glob → RegExp converter, processed character-by-character. Run expandBraces first.
// Supports **/ (path prefix), ** (any chars), * (single segment), ? (single char). Every other
// character matches itself, including [ and ], so paths such as app/[id]/page.tsx can be written as
// they are.
function globToRegex (pattern: string): RegExp {
  let result = '^';
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === '*' && pattern[i + 1] === '*') {
      if (pattern[i + 2] === '/') {
        result += '(.+/)?'; // **/ → match zero or more path segments
        i += 3;
      } else {
        result += '.*';     // ** → match anything
        i += 2;
      }
    } else if (ch === '*') {
      result += '[^/]*';    // * → match within a single segment
      i++;
    } else if (ch === '?') {
      result += '[^/]';     // ? → single non-slash char
      i++;
    } else {
      // Escape all regex special characters in literal parts
      result += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
      i++;
    }
  }
  result += '$';
  return new RegExp(result);
}

/**
 * Compile glob patterns once into a test for repo-relative paths: true when the path matches at
 * least one of them. This is how include and exclude patterns are matched.
 *
 * A pattern with no / matches the file name in any directory, as in .gitignore: '*.gen.ts' is
 * '**\/*.gen.ts', and 'setup.js' matches 'packages/app/setup.js'. A pattern with a / is matched
 * against the whole path from the repo root. A leading / or ./ also anchors the pattern at the
 * repo root: '/index.ts' and './index.ts' match only the index.ts at the root.
 */
export function globMatcher (patterns: string[]): (filePath: string) => boolean {
  const compiled = patterns
    .flatMap(expandBraces)
    .map(p => {
      if (p.startsWith('./')) return p.slice(2);
      if (p.startsWith('/')) return p.slice(1);
      return p.includes('/') ? p : `**/${p}`;
    })
    .map(globToRegex);
  return filePath => compiled.some(re => re.test(filePath));
}

/**
 * Extensions of the files that count as source code when a changed file has no coverage data.
 * A file that is in the lcov report is always measured, whatever its extension.
 */
export const SOURCE_EXTENSIONS = ['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts', '.vue', '.svelte'];

/**
 * Whether a changed file that has no coverage data is source code, which tests are expected to cover.
 * Its extension must be in `sourceExtensions`: SOURCE_EXTENSIONS plus the extensions of the files
 * in the lcov report. Tool configuration doesn't count: files named `*.config.*` (vite.config.ts,
 * eslint.config.mjs) and paths with a file or folder whose name starts with a dot (.eslintrc.js,
 * .storybook/main.ts). Everything else, such as docs, JSON, styles and lockfiles, isn't source code.
 */
function isSourceFile (filePath: string, sourceExtensions: Set<string>): boolean {
  if (!sourceExtensions.has(path.posix.extname(filePath).toLowerCase())) return false;
  const segments = filePath.split('/');
  if (segments.some(segment => segment.startsWith('.'))) return false;
  return !segments[segments.length - 1].includes('.config.');
}

export const DEFAULT_EXCLUDES = [
  '**/*.test.ts',
  '**/*.test.tsx',
  '**/*.test.js',
  '**/*.spec.ts',
  '**/*.spec.tsx',
  '**/*.spec.js',
  '**/*.test.jsx',
  '**/*.spec.jsx',
  '**/*.test.mjs',
  '**/*.test.cjs',
  '**/*.test.mts',
  '**/*.test.cts',
  '**/*.spec.mjs',
  '**/*.spec.cjs',
  '**/*.spec.mts',
  '**/*.spec.cts',
  '**/__tests__/**',
  '**/__mocks__/**',
  '**/__fixtures__/**',
  '**/*.d.ts',
  '**/*.d.mts',
  '**/*.d.cts',
  // Test folders, only at the repo root and in each packages/* package: test/, tests/ and cypress/
  // as in Vitest's default coverage.exclude, and e2e/ and playwright/, where Playwright tests
  // usually are. A folder with one of these names deeper down (packages/e2e/src/) can hold source code.
  'test/**',
  'tests/**',
  'e2e/**',
  'cypress/**',
  'playwright/**',
  'packages/*/test/**',
  'packages/*/tests/**',
  'packages/*/e2e/**',
  'packages/*/cypress/**',
  'packages/*/playwright/**',
  // Other test files and test setup.
  '**/*.cy.*',
  '**/*.stories.*',
  '**/*.test-d.*',
  '**/*.spec-d.*',
  '**/*.bench.*',
  '**/*.benchmark.*',
  '**/{vitest,jest}.setup.*',
  '**/setupTests.*',
];

export interface CalculatorOptions {
  /**
   * When true, changed source files absent from lcov are counted as 0% covered.
   * Default (false): those files are listed in `missingFromLcov` but excluded from the %.
   * Changed files that aren't source code are never counted when they're absent from lcov.
   */
  strict?: boolean;
  /**
   * Glob patterns of the changed files to check, matched against repo-relative paths. When given,
   * only changed files that match at least one of them are checked. Exclude patterns still apply.
   */
  include?: string[];
  /** Additional glob patterns to exclude from the diff analysis */
  exclude?: string[];
  /**
   * When true, the built-in DEFAULT_EXCLUDES (test files and folders, stories, .d.ts files) are not applied.
   * Only the patterns in `exclude` are used.
   */
  noDefaultExcludes?: boolean;
  /**
   * Count lines as 0.5.0 did: on a file in the lcov report only lines with a DA record count, and
   * in strict mode a file missing from it skips only blank and comment lines, not bracket-only ones.
   */
  legacyLineCounting?: boolean;
  /**
   * Returns the source text of a repo-relative file, or null if it can't be read. Defaults to
   * reading from the repo root. Used for every changed file in the lcov report, to tell V8 output
   * from Istanbul's (see looksLikeV8Coverage); with null, the file is counted as Istanbul output.
   * In strict mode, also used to skip the lines with no code (blank, comment and bracket-only lines,
   * see linesWithoutCode) in a file missing from the lcov report; with null, every changed line counts.
   */
  readSource?: (filePath: string) => string | null;
  /**
   * A directory in the repository the diff comes from, used to make absolute lcov paths
   * repo-relative and to read sources. Defaults to the current directory. Pass the same `cwd` as to
   * getGitDiff() when the repository isn't the current directory.
   */
  cwd?: string;
}

/**
 * Whether `covered` out of `total` reaches `percent`, compared exactly: 161 of 200 lines (80.5%)
 * meets 80.5, although the reports show the percentage rounded down (80%). Nothing to cover meets
 * any threshold.
 */
export function meetsThreshold (covered: number, total: number, percent: number): boolean {
  // In whole numbers, with the threshold to 6 decimals: percent * total has a rounding error
  // (64.4 * 250 is 16100.000000000002), which would fail 161 of 250 lines (exactly 64.4%).
  return total === 0 || covered * 100 * 1e6 >= Math.round(percent * 1e6) * total;
}

/**
 * `covered` out of `total` as a whole percentage, rounded down as diff-cover's int() does: 79.9% → 79,
 * so --fail-under 80 fails. Multiplied before dividing, so the division is the only rounding:
 * (57 / 100) * 100 is 56.99999999999999, which rounded down to 56.
 */
export function floorPercent (covered: number, total: number): number {
  return Math.floor((covered * 100) / total);
}

export function calculateDiffCoverage (
  diffs: FileDiff[],
  lcovData: Map<string, LcovFileCoverage>,
  options: CalculatorOptions = {}
): DiffCoverageResult {
  const repoRoot = findRepoRoot(options.cwd);
  const readSource = options.readSource ?? readSourceFrom(repoRoot);
  const rawPatterns = options.noDefaultExcludes
    ? [...(options.exclude ?? [])]
    : [...DEFAULT_EXCLUDES, ...(options.exclude ?? [])];
  // Pre-compile once — not per file/pattern pair
  const isExcluded = globMatcher(rawPatterns);
  const includePatterns = options.include ?? [];
  const isIncluded = globMatcher(includePatterns);

  // Different raw paths (e.g. "/abs/repo/src/a.ts" and "src/a.ts") can normalize to the
  // same file. Merge them instead of letting the last one win. Each entry is copied before
  // merging so the caller's lcovData is never mutated.
  const normalizedLcov = new Map<string, LcovFileCoverage>();
  for (const [filePath, coverage] of lcovData) {
    const key = toRepoRelativePath(filePath, repoRoot);
    const existing = normalizedLcov.get(key);
    if (existing === undefined) {
      normalizedLcov.set(key, copyCoverage(coverage));
    } else {
      mergeLcovCoverage(existing, coverage);
    }
  }

  // An extension that the lcov report has coverage for is source code in this project, even if it
  // isn't in SOURCE_EXTENSIONS (.astro, .coffee, ...). A file with no extension doesn't add one.
  const sourceExtensions = new Set(SOURCE_EXTENSIONS);
  for (const filePath of normalizedLcov.keys()) {
    const ext = path.posix.extname(filePath).toLowerCase();
    if (ext !== '') sourceExtensions.add(ext);
  }

  const files: FileStats[] = [];
  const missingFromLcov: string[] = [];
  let totalAdded = 0;
  let totalCoverable = 0;
  let totalCovered = 0;
  let totalBranches = 0;
  let totalCoveredBranches = 0;

  for (const diff of diffs) {
    if (isExcluded(diff.filePath)) continue;
    if (includePatterns.length > 0 && !isIncluded(diff.filePath)) continue;

    const coverage = normalizedLcov.get(diff.filePath);

    if (coverage === undefined) {
      // Docs, JSON, styles and config have no coverage data because there is nothing to cover.
      if (!isSourceFile(diff.filePath, sourceExtensions)) continue;
      missingFromLcov.push(diff.filePath);

      if (options.strict === true) {
        // No lcov data for this file, so we can't tell executable lines from blank/comment ones.
        // Read the source and skip non-code lines. If it can't be read, every added line counts.
        const source = readSource(diff.filePath);
        const skip = source === null ? new Set<number>()
          : options.legacyLineCounting === true ? nonCodeLineNumbers(source) : linesWithoutCode(source);
        const lines = Array.from(diff.addedLines).filter(n => !skip.has(n)).sort((a, b) => a - b);
        files.push({
          filePath: diff.filePath,
          addedLines: diff.addedLines.size,
          coverableAddedLines: lines.length,
          coveredLines: 0,
          coveredLineNumbers: [],
          uncoveredLineNumbers: lines,
          // Only blank/comment lines changed: nothing to cover. 100%, same as a file in lcov
          // with no coverable changed lines.
          coveragePercent: lines.length === 0 ? 100 : 0,
          inLcov: false,
          coverableBranches: 0,
          coveredBranches: 0,
          branchPercent: null,
          partialBranchLines: [],
        });
        totalAdded += diff.addedLines.size;
        totalCoverable += lines.length;
      }
      continue;
    }

    let covered = 0;
    let coverable = 0;
    const coveredLineNumbers: number[] = [];
    const uncoveredLineNumbers: number[] = [];

    let fileBranches = 0;
    let fileCoveredBranches = 0;
    const partialBranchLines: number[] = [];

    // Lines with only a function or branch record count only in Istanbul output (see below), and
    // not with legacyLineCounting. If the source can't be read, the records are taken as Istanbul's.
    let countRecordOnlyLines = options.legacyLineCounting !== true;
    if (countRecordOnlyLines) {
      const source = readSource(diff.filePath);
      if (source !== null && looksLikeV8Coverage(coverage, source)) countRecordOnlyLines = false;
    }

    for (const lineNum of diff.addedLines) {
      // Branch data is counted on every added line, regardless of line hit counts, also on a line
      // with no code of its own: c8 puts the branch for the code after an `if` block on its `}` line.
      const lineBranches = coverage.branches?.get(lineNum);
      if (lineBranches !== undefined && lineBranches.size > 0) {
        let takenHere = 0;
        for (const taken of lineBranches.values()) {
          if (taken !== null && taken > 0) takenHere++;
        }
        fileBranches += lineBranches.size;
        fileCoveredBranches += takenHere;
        if (takenHere < lineBranches.size) partialBranchLines.push(lineNum);
      }

      // A line with a DA record is decided by it alone, as in 0.5.0, and is never skipped: not
      // for looking like a comment or a bracket. Istanbul puts a statement's only DA record on the
      // line it starts on, which can hold only `(` or `[`, and a line starting with /* inside a
      // string isn't a comment. So the rules below only add lines to what 0.5.0 counted.
      const hitCount = coverage.lines.get(lineNum);
      if (hitCount !== undefined) {
        coverable++;
        if (hitCount > 0) {
          covered++;
          coveredLineNumbers.push(lineNum);
        } else {
          uncoveredLineNumbers.push(lineNum);
        }
        continue;
      }
      if (!countRecordOnlyLines) continue;

      // Istanbul (Jest, Vitest) writes no DA record for some lines that still run code: a ternary
      // inside a multi-line object or array, a function declaration or method. Those lines only
      // have branch or function records. The line ran if one of its branches was taken or a
      // function starting on it was called. An untaken branch on a line that ran is already
      // counted in branch coverage, so it doesn't make the line uncovered.
      //
      // A block with a single branch is a default parameter. Its count says whether the default
      // was used, not whether the line ran (Istanbul writes 0 when every call passes the argument,
      // V8 writes 1), so on its own it doesn't make the line measurable.
      const functionCalls = coverage.functions?.get(lineNum);
      const hasBranches = lineBranches !== undefined && lineBranches.size > 0;
      if (functionCalls === undefined && !(hasBranches && hasMultiBranchBlock(lineBranches))) {
        // No usable record = blank line / comment / import istanbul skips → not executable
        continue;
      }
      const ran = (functionCalls ?? 0) > 0 ||
        (hasBranches && [...lineBranches.values()].some(taken => taken !== null && taken > 0));
      coverable++;
      if (ran) {
        covered++;
        coveredLineNumbers.push(lineNum);
      } else {
        uncoveredLineNumbers.push(lineNum);
      }
    }

    coveredLineNumbers.sort((a, b) => a - b);
    uncoveredLineNumbers.sort((a, b) => a - b);
    partialBranchLines.sort((a, b) => a - b);

    const coveragePercent = coverable === 0 ? 100 : floorPercent(covered, coverable);
    const branchPercent = fileBranches === 0 ? null : floorPercent(fileCoveredBranches, fileBranches);

    files.push({
      filePath: diff.filePath,
      addedLines: diff.addedLines.size,
      coverableAddedLines: coverable,
      coveredLines: covered,
      coveredLineNumbers,
      uncoveredLineNumbers,
      coveragePercent,
      inLcov: true,
      coverableBranches: fileBranches,
      coveredBranches: fileCoveredBranches,
      branchPercent,
      partialBranchLines,
    });

    totalAdded += diff.addedLines.size;
    totalCoverable += coverable;
    totalCovered += covered;
    totalBranches += fileBranches;
    totalCoveredBranches += fileCoveredBranches;
  }

  const overallPercent = totalCoverable === 0 ? 100 : floorPercent(totalCovered, totalCoverable);
  const overallBranchPercent = totalBranches === 0 ? null : floorPercent(totalCoveredBranches, totalBranches);

  return {
    files,
    missingFromLcov,
    totalAdded,
    totalCoverable,
    totalCovered,
    overallPercent,
    totalBranches,
    totalCoveredBranches,
    overallBranchPercent,
  };
}
