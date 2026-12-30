import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { calculateDiffCoverage } from '../src/calculator';
import { FileDiff } from '../src/git-diff';
import { LcovFileCoverage } from '../src/lcov-parser';
import { anyLcovPathExists, findLcovRoot, repoRelativeDir, resolveLcovPaths } from '../src/lcov-paths';
import { toRepoRelativePath } from '../src/path-utils';

function touch (file: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '');
}

function record (filePath: string, lines: Array<[number, number]>): LcovFileCoverage {
  return { filePath, lines: new Map(lines) };
}

function lcovOf (...records: LcovFileCoverage[]): Map<string, LcovFileCoverage> {
  return new Map(records.map(r => [r.filePath, r]));
}

// A fake repository on disk. No git is needed: the repo root and cwd are passed in.
//
//   <root>/src/shared.ts, src/dup.ts
//   <root>/packages/app/src/foo.ts, bar.ts, dup.ts     packages/app/coverage/lcov.info
//   <root>/packages/lib/src/util.ts
//   <root>/coverage/lcov.info                          <root>/artifacts/lcov.info
//   <outside>/lcov.info, src/only-outside.ts           (not in the repo)
//
// `root` is not passed through realpath on purpose: on macOS os.tmpdir() goes through a symlink,
// which covers a repo root or lcov root given through a symlink.
let root: string;
let outside: string;
let app: string;
/**
 * `app` in the canonical form findLcovRoot() returns: symlinks resolved and, on Windows, 8.3 short
 * names expanded (os.tmpdir() there is "C:\\Users\\RUNNER~1\\..." on CI runners).
 */
let realApp: string;

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'diff-cover-js-root-'));
  outside = fs.mkdtempSync(path.join(os.tmpdir(), 'diff-cover-js-outside-'));
  app = path.join(root, 'packages', 'app');

  touch(path.join(root, 'src', 'shared.ts'));
  touch(path.join(root, 'src', 'dup.ts'));
  touch(path.join(app, 'src', 'foo.ts'));
  touch(path.join(app, 'src', 'bar.ts'));
  touch(path.join(app, 'src', 'dup.ts'));
  touch(path.join(app, 'coverage', 'lcov.info'));
  touch(path.join(root, 'packages', 'lib', 'src', 'util.ts'));
  touch(path.join(root, 'coverage', 'lcov.info'));
  touch(path.join(root, 'artifacts', 'lcov.info'));
  touch(path.join(outside, 'lcov.info'));
  touch(path.join(outside, 'src', 'only-outside.ts'));
  realApp = fs.realpathSync.native(app);
});

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(outside, { recursive: true, force: true });
});

const appLcov = (): string => path.join(app, 'coverage', 'lcov.info');
const rootLcov = (): string => path.join(root, 'coverage', 'lcov.info');
const artifactLcov = (): string => path.join(root, 'artifacts', 'lcov.info');

// ── findLcovRoot ──────────────────────────────────────────────────────────────

describe('findLcovRoot', () => {
  it('finds the package directory from where the lcov file is', () => {
    expect(findLcovRoot(appLcov(), ['src/foo.ts', 'src/bar.ts'], { repoRoot: root, cwd: root })).toBe(realApp);
  });

  it('finds the package directory from cwd when the lcov file is elsewhere in the repo', () => {
    expect(findLcovRoot(artifactLcov(), ['src/foo.ts'], { repoRoot: root, cwd: app })).toBe(realApp);
  });

  it('finds the package directory from cwd when the lcov file is outside the repo', () => {
    const lcov = path.join(outside, 'lcov.info');
    expect(findLcovRoot(lcov, ['src/foo.ts'], { repoRoot: root, cwd: app })).toBe(realApp);
  });

  it('resolves a relative lcov path against cwd', () => {
    const cwd = path.join(root, 'packages', 'lib');
    expect(findLcovRoot('../app/coverage/lcov.info', ['src/foo.ts'], { repoRoot: root, cwd })).toBe(realApp);
  });

  it('returns undefined when the paths are already relative to the repo root', () => {
    const paths = ['packages/app/src/foo.ts', 'src/shared.ts'];
    expect(findLcovRoot(appLcov(), paths, { repoRoot: root, cwd: app })).toBeUndefined();
  });

  it('returns undefined when none of the paths exists anywhere', () => {
    expect(findLcovRoot(appLcov(), ['nope/missing.ts'], { repoRoot: root, cwd: app })).toBeUndefined();
  });

  it('returns undefined when the lcov file has only absolute paths', () => {
    const absolute = path.join(app, 'src', 'foo.ts');
    expect(findLcovRoot(appLcov(), [absolute], { repoRoot: root, cwd: root })).toBeUndefined();
  });

  it('on a tie, prefers the directory nearest to the lcov file', () => {
    // src/dup.ts exists both in the package and at the repo root.
    expect(findLcovRoot(appLcov(), ['src/dup.ts'], { repoRoot: root, cwd: root })).toBe(realApp);
    // With the lcov file at the root, the root is the only candidate that has it: no change.
    expect(findLcovRoot(rootLcov(), ['src/dup.ts'], { repoRoot: root, cwd: root })).toBeUndefined();
  });

  it('prefers the directory under which the most paths exist', () => {
    // Under the package only src/dup.ts exists; under the repo root all three do.
    const paths = ['src/dup.ts', 'src/shared.ts', 'packages/lib/src/util.ts'];
    expect(findLcovRoot(appLcov(), paths, { repoRoot: root, cwd: root })).toBeUndefined();
  });

  it('follows ../ paths to files outside the package', () => {
    const paths = ['src/foo.ts', '../lib/src/util.ts'];
    expect(findLcovRoot(appLcov(), paths, { repoRoot: root, cwd: root })).toBe(realApp);
  });

  it('accepts backslash separators', () => {
    expect(findLcovRoot(appLcov(), ['src\\foo.ts'], { repoRoot: root, cwd: root })).toBe(realApp);
  });

  it('does not use a directory outside the repo', () => {
    const lcov = path.join(outside, 'lcov.info');
    expect(findLcovRoot(lcov, ['src/only-outside.ts'], { repoRoot: root, cwd: outside })).toBeUndefined();
  });
});

// ── resolveLcovPaths ──────────────────────────────────────────────────────────

describe('resolveLcovPaths', () => {
  const opts = (): { repoRoot: string; cwd: string } => ({ repoRoot: root, cwd: root });

  it('rewrites package-relative paths to repo-relative ones and keeps the coverage data', () => {
    const foo: LcovFileCoverage = {
      filePath: 'src/foo.ts',
      lines: new Map([[1, 1], [2, 0]]),
      branches: new Map([[2, new Map<string, number | null>([['0:0', 3], ['0:1', null]])]]),
      functions: new Map([[4, 0]]),
    };
    const lcov = lcovOf(foo, record('src/bar.ts', [[5, 2]]));

    const resolved = resolveLcovPaths(lcov, appLcov(), opts());

    expect([...resolved.keys()]).toEqual(['packages/app/src/foo.ts', 'packages/app/src/bar.ts']);
    const resolvedFoo = resolved.get('packages/app/src/foo.ts')!;
    expect(resolvedFoo.filePath).toBe('packages/app/src/foo.ts');
    expect([...resolvedFoo.lines]).toEqual([[1, 1], [2, 0]]);
    expect([...resolvedFoo.branches!.get(2)!]).toEqual([['0:0', 3], ['0:1', null]]);
    expect([...resolvedFoo.functions!]).toEqual([[4, 0]]);
    expect([...resolved.get('packages/app/src/bar.ts')!.lines]).toEqual([[5, 2]]);
  });

  it('does not modify or share the data passed in', () => {
    const foo: LcovFileCoverage = {
      filePath: 'src/foo.ts',
      lines: new Map([[1, 1]]),
      branches: new Map([[1, new Map<string, number | null>([['0:0', 1]])]]),
      functions: new Map([[1, 1]]),
    };
    const lcov = lcovOf(foo);

    const resolved = resolveLcovPaths(lcov, appLcov(), opts());
    const resolvedFoo = resolved.get('packages/app/src/foo.ts')!;
    resolvedFoo.lines.set(1, 99);
    resolvedFoo.branches!.get(1)!.set('0:0', 99);
    resolvedFoo.functions!.set(1, 99);

    expect([...lcov.keys()]).toEqual(['src/foo.ts']);
    expect(foo.filePath).toBe('src/foo.ts');
    expect(foo.lines.get(1)).toBe(1);
    expect(foo.branches!.get(1)!.get('0:0')).toBe(1);
    expect(foo.functions!.get(1)).toBe(1);
  });

  it('leaves a record without branch data without branch data', () => {
    const resolved = resolveLcovPaths(lcovOf(record('src/foo.ts', [[1, 1]])), appLcov(), opts());
    expect(resolved.get('packages/app/src/foo.ts')!.branches).toBeUndefined();
  });

  it('returns the same map when the paths are already relative to the repo root', () => {
    const lcov = lcovOf(record('packages/app/src/foo.ts', [[1, 1]]), record('src/shared.ts', [[1, 0]]));
    expect(resolveLcovPaths(lcov, rootLcov(), opts())).toBe(lcov);
    // Also when the lcov file sits inside the package.
    expect(resolveLcovPaths(lcov, appLcov(), opts())).toBe(lcov);
  });

  it('returns the same map when no path can be found on disk', () => {
    const lcov = lcovOf(record('nope/missing.ts', [[1, 1]]));
    expect(resolveLcovPaths(lcov, appLcov(), opts())).toBe(lcov);
  });

  it('keeps absolute paths as they are', () => {
    const absolute = path.join(root, 'packages', 'lib', 'src', 'util.ts');
    const lcov = lcovOf(record('src/foo.ts', [[1, 1]]), record(absolute, [[2, 0]]));

    const resolved = resolveLcovPaths(lcov, appLcov(), opts());

    expect([...resolved.keys()]).toEqual(['packages/app/src/foo.ts', absolute]);
    expect(resolved.get(absolute)!.filePath).toBe(absolute);
  });

  it('resolves ../ paths and backslash separators', () => {
    const lcov = lcovOf(record('src\\foo.ts', [[1, 1]]), record('../lib/src/util.ts', [[1, 0]]));
    const resolved = resolveLcovPaths(lcov, appLcov(), opts());
    expect([...resolved.keys()]).toEqual(['packages/app/src/foo.ts', 'packages/lib/src/util.ts']);
  });

  it('merges records that end up with the same path', () => {
    const lcov = lcovOf(
      record('src/foo.ts', [[1, 1], [2, 0]]),
      record('./src/foo.ts', [[1, 0], [2, 1], [3, 0]]),
    );
    const resolved = resolveLcovPaths(lcov, appLcov(), opts());
    expect([...resolved.keys()]).toEqual(['packages/app/src/foo.ts']);
    expect([...resolved.get('packages/app/src/foo.ts')!.lines]).toEqual([[1, 1], [2, 1], [3, 0]]);
  });

  describe('with an explicit lcovRoot', () => {
    // The lcov file is not in the package and cwd is the repo root, so detection finds nothing.
    it('is needed when detection cannot find the directory', () => {
      const lcov = lcovOf(record('src/foo.ts', [[1, 1]]));
      expect(resolveLcovPaths(lcov, artifactLcov(), opts())).toBe(lcov);
    });

    it('accepts a path relative to cwd', () => {
      const lcov = lcovOf(record('src/foo.ts', [[1, 1]]));
      const resolved = resolveLcovPaths(lcov, artifactLcov(), { ...opts(), lcovRoot: 'packages/app' });
      expect([...resolved.keys()]).toEqual(['packages/app/src/foo.ts']);
    });

    it('accepts an absolute path, also one that goes through a symlink', () => {
      const lcov = lcovOf(record('src/foo.ts', [[1, 1]]));
      // `app` is built on the unresolved os.tmpdir(), a symlink on macOS.
      const resolved = resolveLcovPaths(lcov, artifactLcov(), { ...opts(), lcovRoot: app });
      expect([...resolved.keys()]).toEqual(['packages/app/src/foo.ts']);
    });

    // Creating a symlink needs extra rights on Windows.
    it.skipIf(process.platform === 'win32')('accepts a symlink to the directory', () => {
      const link = path.join(outside, 'link-to-app');
      fs.symlinkSync(app, link, 'dir');
      const lcov = lcovOf(record('src/foo.ts', [[1, 1]]));
      const resolved = resolveLcovPaths(lcov, artifactLcov(), { ...opts(), lcovRoot: link });
      expect([...resolved.keys()]).toEqual(['packages/app/src/foo.ts']);
    });

    it('is used as given, without checking the disk', () => {
      const lcov = lcovOf(record('gone/deleted.ts', [[1, 1]]));
      const resolved = resolveLcovPaths(lcov, artifactLcov(), { ...opts(), lcovRoot: 'packages/app' });
      expect([...resolved.keys()]).toEqual(['packages/app/gone/deleted.ts']);
    });

    it('returns the same map when it is the repo root', () => {
      const lcov = lcovOf(record('src/shared.ts', [[1, 1]]));
      expect(resolveLcovPaths(lcov, artifactLcov(), { ...opts(), lcovRoot: root })).toBe(lcov);
    });
  });

  describe('together with calculateDiffCoverage', () => {
    const diffs: FileDiff[] = [
      { filePath: 'packages/app/src/foo.ts', addedLines: new Set([1, 2, 3]), isNew: false },
    ];
    const packageLcov = (): Map<string, LcovFileCoverage> => lcovOf(record('src/foo.ts', [[1, 1], [2, 0], [3, 0]]));

    it('without it, a package-relative lcov path does not match the changed file', () => {
      const result = calculateDiffCoverage(diffs, packageLcov());
      expect(result.missingFromLcov).toEqual(['packages/app/src/foo.ts']);
      expect(result.files).toEqual([]);
      expect(result.overallPercent).toBe(100);
    });

    it('with it, the changed file matches and its uncovered lines are reported', () => {
      const result = calculateDiffCoverage(diffs, resolveLcovPaths(packageLcov(), appLcov(), opts()));
      expect(result.missingFromLcov).toEqual([]);
      expect(result.files[0].filePath).toBe('packages/app/src/foo.ts');
      expect(result.files[0].uncoveredLineNumbers).toEqual([2, 3]);
      expect(result.overallPercent).toBe(33);
    });

    it('gives keys that toRepoRelativePath() maps to the git diff path', () => {
      // Callers that check lcov keys themselves use toRepoRelativePath() on them.
      const keys = [...resolveLcovPaths(packageLcov(), appLcov(), opts()).keys()];
      expect(keys.map(key => toRepoRelativePath(key))).toEqual(['packages/app/src/foo.ts']);
    });
  });
});

// ── anyLcovPathExists ─────────────────────────────────────────────────────────

describe('anyLcovPathExists', () => {
  it('reports whether any path is a file under the base directory', () => {
    expect(anyLcovPathExists(['nope.ts', 'src/foo.ts'], app)).toBe(true);
    expect(anyLcovPathExists(['src/foo.ts'], root)).toBe(false);
    expect(anyLcovPathExists(['packages/app/src/foo.ts'], root)).toBe(true);
  });

  it('does not count a directory, or an empty path, as a file', () => {
    expect(anyLcovPathExists(['src', ''], app)).toBe(false);
  });

  it('checks absolute paths as they are', () => {
    expect(anyLcovPathExists([path.join(app, 'src', 'foo.ts')], outside)).toBe(true);
    expect(anyLcovPathExists([path.join(outside, 'no-such-file.ts')], app)).toBe(false);
  });
});

// ── repoRelativeDir ───────────────────────────────────────────────────────────

describe('repoRelativeDir', () => {
  it('gives where a directory is from the repo root, with / separators', () => {
    expect(repoRelativeDir(app, root)).toBe('packages/app');
    expect(repoRelativeDir(path.join(app, 'src'), root)).toBe('packages/app/src');
  });

  it('gives an empty path for the repo root itself', () => {
    expect(repoRelativeDir(root, root)).toBe('');
  });

  it('compares the canonical forms, so one directory spelled two ways lines up', () => {
    // realApp has symlinks resolved (and 8.3 short names expanded on Windows); root does not.
    expect(repoRelativeDir(realApp, root)).toBe('packages/app');
  });

  it('returns undefined for a directory outside the repo', () => {
    expect(repoRelativeDir(outside, root)).toBeUndefined();
  });
});

describe('resolveLcovPaths with cwd in another repository', () => {
  it('finds the repo root from cwd, not from the current directory', () => {
    // A package of a git repository that isn't the current directory, as a library user would pass it.
    const repo = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'diff-cover-js-cwd-')));
    try {
      expect(spawnSync('git', ['init', '-q'], { cwd: repo }).status).toBe(0);
      touch(path.join(repo, 'packages', 'app', 'src', 'foo.ts'));
      const lcovPath = path.join(repo, 'packages', 'app', 'coverage', 'lcov.info');
      touch(lcovPath);

      const resolved = resolveLcovPaths(lcovOf(record('src/foo.ts', [[1, 1]])), lcovPath, { cwd: repo });
      expect([...resolved.keys()]).toEqual(['packages/app/src/foo.ts']);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});
