import fs from 'fs';
import path from 'path';
import { FileDiff } from './git-diff';
import { LcovFileCoverage, mergeLcovCoverage } from './lcov-parser';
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
 * Reads the file from the working tree, not from the compared ref. Diff line numbers refer to the
 * new side of the diff, so if the file was edited after the diff was made, the skipped lines can be
 * wrong. This is the normal case in CI and for local runs; it only matters when comparing an old ref.
 */
function defaultReadSource (filePath: string): string | null {
  try {
    return fs.readFileSync(`${findRepoRoot()}/${filePath}`, 'utf8');
  } catch {
    return null;
  }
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
 */
export function globMatcher (patterns: string[]): (filePath: string) => boolean {
  const compiled = patterns.flatMap(expandBraces).map(globToRegex);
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
  '**/*.d.ts',
  '**/*.d.mts',
  '**/*.d.cts',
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
   * When true, the built-in DEFAULT_EXCLUDES (test/spec/.d.ts files) are not applied.
   * Only the patterns in `exclude` are used.
   */
  noDefaultExcludes?: boolean;
  /**
   * Returns the source text of a repo-relative file, or null if it can't be read.
   * Used in strict mode to skip blank and comment lines. Defaults to reading from the repo root.
   */
  readSource?: (filePath: string) => string | null;
}

export function calculateDiffCoverage (
  diffs: FileDiff[],
  lcovData: Map<string, LcovFileCoverage>,
  options: CalculatorOptions = {}
): DiffCoverageResult {
  const readSource = options.readSource ?? defaultReadSource;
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
    const key = toRepoRelativePath(filePath);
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
        const skip = source === null ? new Set<number>() : nonCodeLineNumbers(source);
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

    for (const lineNum of diff.addedLines) {
      const hitCount = coverage.lines.get(lineNum);

      // Branch data is counted on added lines regardless of line hit counts.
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

      if (hitCount === undefined) {
        // Not in lcov = blank line / comment / import istanbul skips → not executable
        continue;
      }
      coverable++;
      if (hitCount > 0) {
        covered++;
        coveredLineNumbers.push(lineNum);
      } else {
        uncoveredLineNumbers.push(lineNum);
      }
    }

    coveredLineNumbers.sort((a, b) => a - b);
    uncoveredLineNumbers.sort((a, b) => a - b);
    partialBranchLines.sort((a, b) => a - b);

    // Floor to match diff-cover's int() truncation behavior.
    // Example: 79.9% → 79 (not 80), so --fail-under 80 correctly fails.
    const coveragePercent = coverable === 0
      ? 100
      : Math.floor((covered / coverable) * 100);
    const branchPercent = fileBranches === 0
      ? null
      : Math.floor((fileCoveredBranches / fileBranches) * 100);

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

  const overallPercent = totalCoverable === 0
    ? 100
    : Math.floor((totalCovered / totalCoverable) * 100);
  const overallBranchPercent = totalBranches === 0
    ? null
    : Math.floor((totalCoveredBranches / totalBranches) * 100);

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
