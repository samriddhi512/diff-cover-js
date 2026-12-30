import fs from 'fs';
import path from 'path';
import { LcovFileCoverage, mergeLcovCoverage } from './lcov-parser';
import { findRepoRoot } from './path-utils';

function isFile (p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/**
 * Canonical form of a path, so that one directory spelled two ways compares equal: symlinks are
 * resolved and, on Windows, 8.3 short names are expanded ("C:\\Users\\RUNNER~1" becomes
 * "C:\\Users\\runneradmin"). git reports the repo root in this form. The plain fs.realpathSync
 * does not expand short names. Returns the input if it can't be resolved.
 */
function realPath (p: string): string {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return p;
  }
}

/** True when `dir` is `root` itself or a directory below it. */
function isInside (root: string, dir: string): boolean {
  const rel = path.relative(root, dir);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/** lcov SF: paths may use backslashes (written on Windows); treat them as separators, as toRepoRelativePath does. */
function toPosix (p: string): string {
  return p.replace(/\\/g, '/');
}

/** Absolute path of an lcov SF: path, taking a relative path as relative to `baseDir`. */
function absoluteLcovPath (baseDir: string, sfPath: string): string {
  return path.isAbsolute(sfPath) ? sfPath : path.resolve(baseDir, toPosix(sfPath));
}

export interface LcovRootOptions {
  /** Repository root. Defaults to findRepoRoot(). */
  repoRoot?: string;
  /** Directory the command is run from. Defaults to process.cwd(). */
  cwd?: string;
}

/**
 * Find the directory that the relative SF: paths of an lcov file start from, when it is not the
 * repo root.
 *
 * Istanbul's lcov reporter (used by Jest, Vitest, nyc and c8) writes SF: paths relative to the
 * directory the tests ran in. In a monorepo package, or a project kept in a subfolder of the
 * repository, that is not the repo root: the lcov file says "src/foo.ts" while git calls the file
 * "packages/app/src/foo.ts".
 *
 * All relative paths of one lcov file are taken to start from the same directory. The candidates
 * are, in this order: the lcov file's directory and each directory above it up to the repo root,
 * then `cwd`, then the repo root. The candidate under which the most SF: paths exist as files
 * wins; on a tie the earlier candidate wins.
 *
 * Returns the directory with symlinks resolved, or undefined when the paths need no change: the
 * best candidate is the repo root, none of the paths exists under any candidate, or the lcov
 * file has no relative paths.
 */
export function findLcovRoot (
  lcovPath: string,
  sfPaths: Iterable<string>,
  options: LcovRootOptions = {}
): string | undefined {
  const relativePaths: string[] = [];
  for (const sfPath of sfPaths) {
    if (sfPath !== '' && !path.isAbsolute(sfPath)) relativePaths.push(sfPath);
  }
  if (relativePaths.length === 0) return undefined;

  const cwd = options.cwd ?? process.cwd();
  // Compare real paths: git reports the repo root with symlinks resolved, while a path typed by
  // the user (or os.tmpdir() on macOS) may go through a symlink.
  const repoRoot = realPath(options.repoRoot ?? findRepoRoot(cwd));

  // Only directories inside the repo can hold files that appear in a git diff.
  const candidates: string[] = [];
  const addCandidate = (dir: string): void => {
    if (isInside(repoRoot, dir) && !candidates.includes(dir)) candidates.push(dir);
  };

  let dir = realPath(path.dirname(path.resolve(cwd, lcovPath)));
  while (isInside(repoRoot, dir)) {
    addCandidate(dir);
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  addCandidate(realPath(cwd));
  addCandidate(repoRoot);

  let best: string | undefined;
  let bestCount = 0;
  for (const candidate of candidates) {
    let count = 0;
    for (const sfPath of relativePaths) {
      if (isFile(absoluteLcovPath(candidate, sfPath))) count++;
    }
    if (count > bestCount) {
      best = candidate;
      bestCount = count;
    }
    // Nothing can beat a candidate that has every file.
    if (count === relativePaths.length) break;
  }
  return best === undefined || path.relative(repoRoot, best) === '' ? undefined : best;
}

export interface ResolveLcovPathsOptions extends LcovRootOptions {
  /**
   * Directory that the relative SF: paths start from (absolute, or relative to `cwd`).
   * When omitted it is detected from the disk, see findLcovRoot().
   */
  lcovRoot?: string;
}

/**
 * Return lcov data whose relative SF: paths are relative to the repo root, which is what
 * calculateDiffCoverage() and toRepoRelativePath() expect.
 *
 * Use it on the result of parseLcov() when the tests may have run in a directory other than the
 * repo root (a monorepo package, a project in a subfolder):
 *
 *   const lcov = resolveLcovPaths(parseLcov(lcovPath), lcovPath);
 *
 * The directory the paths start from is `options.lcovRoot` if given, otherwise it is detected by
 * findLcovRoot(). When it is the repo root, or cannot be detected, the same map is returned
 * unchanged. Otherwise a new map is returned and the input is not modified: relative paths are
 * rewritten, absolute paths are kept as they are, and entries that end up with the same path
 * are merged with mergeLcovCoverage().
 */
export function resolveLcovPaths (
  lcovData: Map<string, LcovFileCoverage>,
  lcovPath: string,
  options: ResolveLcovPathsOptions = {}
): Map<string, LcovFileCoverage> {
  const cwd = options.cwd ?? process.cwd();
  const repoRoot = realPath(options.repoRoot ?? findRepoRoot(cwd));
  // Symlinks are resolved on both sides, so a root given through a symlink still lines up with
  // the repo root.
  const lcovRoot = options.lcovRoot !== undefined
    ? realPath(path.resolve(cwd, options.lcovRoot))
    : findLcovRoot(lcovPath, lcovData.keys(), { repoRoot, cwd });
  if (lcovRoot === undefined) return lcovData;

  // Where the lcov root is, seen from the repo root: e.g. "packages/app".
  const offset = path.relative(repoRoot, lcovRoot);
  if (offset === '') return lcovData;

  const result = new Map<string, LcovFileCoverage>();
  for (const [sfPath, coverage] of lcovData) {
    const key = path.isAbsolute(sfPath) ? sfPath : toPosix(path.join(offset, toPosix(sfPath)));
    // Merging into an empty record copies the data, so the caller's records are never shared.
    const target = result.get(key) ?? { filePath: key, lines: new Map<number, number>() };
    mergeLcovCoverage(target, coverage);
    result.set(key, target);
  }
  return result;
}

/**
 * Where `dir` is, seen from the repo root, with / separators: "" for the repo root itself,
 * "packages/app" for a package directory, and undefined when `dir` is outside the repo. Both
 * sides are compared in canonical form, like the lcov root.
 */
export function repoRelativeDir (dir: string, repoRoot: string = findRepoRoot()): string | undefined {
  const root = realPath(repoRoot);
  const target = realPath(dir);
  return isInside(root, target) ? toPosix(path.relative(root, target)) : undefined;
}

/** Whether at least one lcov SF: path is a file on disk, with relative paths taken from `baseDir`. */
export function anyLcovPathExists (sfPaths: Iterable<string>, baseDir: string): boolean {
  for (const sfPath of sfPaths) {
    if (sfPath !== '' && isFile(absoluteLcovPath(baseDir, sfPath))) return true;
  }
  return false;
}
