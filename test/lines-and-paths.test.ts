import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LcovFileCoverage, parseLcov } from '../src/lcov-parser';
import { calculateDiffCoverage, floorPercent, globMatcher, linesWithoutCode, meetsThreshold } from '../src/calculator';
import { FileDiff } from '../src/git-diff';
import { toRepoRelativePath } from '../src/path-utils';

function diffFor (filePath: string, lines: number[]): FileDiff {
  return { filePath, addedLines: new Set(lines), isNew: false };
}

let tmpDir: string;

beforeAll(() => {
  // realpath: on macOS os.tmpdir() is a symlink, while git reports the resolved path.
  tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'diff-cover-js-lines-')));
});

afterAll(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('linesWithoutCode', () => {
  it('marks blank, comment and bracket-only lines', () => {
    const source = [
      'function f(a) {', // 1 code
      '  // note',        // 2 comment
      '',                 // 3 blank
      '  if (a) {',       // 4 code
      '    return [',     // 5 code
      '      1,',         // 6 code
      '    ];',           // 7 brackets only
      '  }',              // 8 brackets only
      '  call(() => {',   // 9 code
      '  });',            // 10 brackets only
      '}',                // 11 brackets only
    ].join('\n');

    expect([...linesWithoutCode(source)].sort((a, b) => a - b)).toEqual([2, 3, 7, 8, 10, 11]);
  });
});

describe('calculateDiffCoverage never hides a line with a DA record', () => {
  it('counts a statement whose only DA record is on a line with only a bracket', () => {
    // Istanbul puts the statement's DA record on the line it starts on, here `(`.
    const source = ['function f(load, run) {', '  (', '    load()', '  ).forEach(run);', '}'].join('\n');
    const lcov = new Map<string, LcovFileCoverage>([['src/f.js', { filePath: 'src/f.js', lines: new Map([[2, 0]]) }]]);
    const file = calculateDiffCoverage([diffFor('src/f.js', [2, 3, 4])], lcov, { readSource: () => source }).files[0];

    expect(file.uncoveredLineNumbers).toEqual([2]);
    expect(file.coveragePercent).toBe(0);
  });

  it('counts code after a line that starts with /* inside a string', () => {
    const source = ['const css = `', '/* header', '`;', 'function g() {', '  return 1;', '}'].join('\n');
    const lcov = new Map<string, LcovFileCoverage>([['src/g.js', {
      filePath: 'src/g.js', lines: new Map([[1, 1], [5, 0]]), functions: new Map([[4, 0]]),
    }]]);
    const file = calculateDiffCoverage([diffFor('src/g.js', [1, 2, 3, 4, 5, 6])], lcov, { readSource: () => source }).files[0];

    expect(file.coveredLineNumbers).toEqual([1]);
    // Line 5 has a DA record, so it counts. Taken for a comment, it also makes the file look like
    // V8 output, so line 4 (only a function record) isn't counted: the 0.5.0 result, never less.
    expect(file.uncoveredLineNumbers).toEqual([5]);
  });
});

describe('calculateDiffCoverage with V8 output (c8, node --test, Vitest v8)', () => {
  // What Node 22 writes for this file with --experimental-test-coverage when a test calls used():
  // the ignore comment takes out the DA records of lines 5-7 but leaves the function record.
  const source = ['function used() {', '  return 1;', '}', '/* node:coverage ignore next 3 */', 'function ignored() {', '  return 2;', '}', 'function emptyUncalled() {}', 'module.exports = { used, ignored, emptyUncalled };'].join('\n');
  const lcov = (): Map<string, LcovFileCoverage> => new Map([['m.js', {
    filePath: 'm.js',
    lines: new Map([[1, 1], [2, 1], [3, 1], [4, 1], [8, 0], [9, 1]]),
    functions: new Map([[1, 1], [5, 0], [8, 0]]),
  }]]);
  const allLines = [diffFor('m.js', [1, 2, 3, 4, 5, 6, 7, 8, 9])];

  it('counts lines as 0.5.0 did, so a function taken out by an ignore comment stays out', () => {
    const now = calculateDiffCoverage(allLines, lcov(), { readSource: () => source }).files[0];
    const legacy = calculateDiffCoverage(allLines, lcov(), { readSource: () => source, legacyLineCounting: true }).files[0];

    expect(now.uncoveredLineNumbers).toEqual([8]);
    expect(now).toEqual(legacy);
  });

  it('takes the records for Istanbul output when the source cannot be read', () => {
    const file = calculateDiffCoverage(allLines, lcov(), { readSource: () => null }).files[0];
    expect(file.uncoveredLineNumbers).toEqual([5, 8]);
  });

  it('still counts a function line in Istanbul output, which has no DA record on brackets or comments', () => {
    // Istanbul for the same file: DA records only where statements start.
    const istanbul = new Map<string, LcovFileCoverage>([['m.js', {
      filePath: 'm.js',
      lines: new Map([[2, 1], [6, 0], [9, 1]]),
      functions: new Map([[1, 1], [5, 0], [8, 0]]),
    }]]);
    const file = calculateDiffCoverage(allLines, istanbul, { readSource: () => source }).files[0];
    expect(file.coveredLineNumbers).toEqual([1, 2, 9]);
    expect(file.uncoveredLineNumbers).toEqual([5, 6, 8]);
  });
});

describe('calculateDiffCoverage legacyLineCounting', () => {
  it('counts only lines with a DA record, as 0.5.0 did', () => {
    const lcov = new Map<string, LcovFileCoverage>([['src/h.js', {
      filePath: 'src/h.js',
      lines: new Map([[2, 1]]),
      functions: new Map([[1, 0]]),
      branches: new Map([[3, new Map([['0:0', 0], ['0:1', 0]])]]),
    }]]);
    const diffs = [diffFor('src/h.js', [1, 2, 3])];

    const now = calculateDiffCoverage(diffs, lcov, { readSource: () => null }).files[0];
    expect(now.uncoveredLineNumbers).toEqual([1, 3]);

    const legacy = calculateDiffCoverage(diffs, lcov, { readSource: () => null, legacyLineCounting: true }).files[0];
    expect(legacy.coveredLineNumbers).toEqual([2]);
    expect(legacy.uncoveredLineNumbers).toEqual([]);
    expect(legacy.coveragePercent).toBe(100);
    // Branch coverage is the same either way.
    expect(legacy.coverableBranches).toBe(2);
    expect(now.coverableBranches).toBe(2);
  });

  it('with --strict, skips only blank and comment lines in a file missing from the lcov report', () => {
    const source = ['function f() {', '  // note', '  return 1;', '}'].join('\n');
    const diffs = [diffFor('src/new.js', [1, 2, 3, 4])];

    expect(calculateDiffCoverage(diffs, new Map(), { strict: true, readSource: () => source }).files[0].uncoveredLineNumbers).toEqual([1, 3]);
    expect(calculateDiffCoverage(diffs, new Map(), { strict: true, readSource: () => source, legacyLineCounting: true }).files[0].uncoveredLineNumbers)
      .toEqual([1, 3, 4]);
  });
});

describe('calculateDiffCoverage with a DA record on every line (c8, node --test)', () => {
  // c8 writes DA for every line of a function that ran, comments and closing braces included.
  const source = [
    '// helper',          // 1
    'function f(a) {',    // 2
    '  // the fast path', // 3
    '  if (a) {',         // 4
    '    return 1;',      // 5
    '  }',                // 6
    '  return 2;',        // 7
    '}',                  // 8
  ].join('\n');
  const lcov = new Map<string, LcovFileCoverage>([['src/f.js', {
    filePath: 'src/f.js',
    lines: new Map([[1, 1], [2, 1], [3, 1], [4, 1], [5, 1], [6, 1], [7, 0], [8, 1]]),
  }]]);

  it('counts every line with a DA record, comments and brackets too, as 0.5.0 did', () => {
    // Skipping them could hide real code: a statement that starts on a line with only `(` has its
    // only DA record there, and a line starting with /* inside a string isn't a comment.
    const file = calculateDiffCoverage([diffFor('src/f.js', [1, 2, 3, 4, 5, 6, 7, 8])], lcov, { readSource: () => source }).files[0];

    expect(file.coveredLineNumbers).toEqual([1, 2, 3, 4, 5, 6, 8]);
    expect(file.uncoveredLineNumbers).toEqual([7]);
  });

  it('counts branches on a line with no code of its own', () => {
    // c8 writes the branch for the code after the if block on the line of its closing brace.
    const withBranches = new Map<string, LcovFileCoverage>([['src/f.js', {
      ...lcov.get('src/f.js')!,
      branches: new Map([[4, new Map([['0:0', 1]])], [6, new Map([['1:0', 0]])]]),
    }]]);
    const file = calculateDiffCoverage([diffFor('src/f.js', [4, 6])], withBranches, { readSource: () => source }).files[0];

    expect(file.coverableBranches).toBe(2);
    expect(file.partialBranchLines).toEqual([6]);
    expect(file.coverableAddedLines).toBe(2);
  });

  it('counts every line with a record when the source cannot be read', () => {
    const file = calculateDiffCoverage([diffFor('src/f.js', [1, 2, 3, 4, 5, 6, 7, 8])], lcov, { readSource: () => null }).files[0];

    expect(file.coverableAddedLines).toBe(8);
  });

  it('also skips bracket-only lines with --strict for a file missing from lcov', () => {
    const file = calculateDiffCoverage([diffFor('src/new.js', [1, 2, 3, 4, 5, 6, 7, 8])], new Map(), { strict: true, readSource: () => source }).files[0];

    expect(file.uncoveredLineNumbers).toEqual([2, 4, 5, 7]);
  });
});

describe('globMatcher', () => {
  it('matches a pattern with no / against the file name in any directory', () => {
    const matches = globMatcher(['*.gen.js', 'setup.ts']);
    expect(matches('foo.gen.js')).toBe(true);
    expect(matches('src/gen/foo.gen.js')).toBe(true);
    expect(matches('packages/app/setup.ts')).toBe(true);
    expect(matches('src/gen/foo.js')).toBe(false);
  });

  it('matches a pattern with a / against the whole path', () => {
    const matches = globMatcher(['src/*.js', './lib/**']);
    expect(matches('src/a.js')).toBe(true);
    expect(matches('src/deep/a.js')).toBe(false);
    expect(matches('pkg/src/a.js')).toBe(false);
    expect(matches('lib/x/y.js')).toBe(true);
  });

  it('anchors a pattern that starts with / or ./ at the repo root', () => {
    const anywhere = globMatcher(['index.ts']);
    expect(anywhere('index.ts')).toBe(true);
    expect(anywhere('src/index.ts')).toBe(true);
    for (const pattern of ['/index.ts', './index.ts']) {
      const rootOnly = globMatcher([pattern]);
      expect(rootOnly('index.ts')).toBe(true);
      expect(rootOnly('src/index.ts')).toBe(false);
    }
    expect(globMatcher(['/src/*.ts'])('src/a.ts')).toBe(true);
  });

  it('expands {a,b} before deciding, so each alternative is read on its own', () => {
    const matches = globMatcher(['{*.gen.ts,src/only/*.ts}']);
    expect(matches('deep/x.gen.ts')).toBe(true);
    expect(matches('src/only/a.ts')).toBe(true);
    expect(matches('other/only/a.ts')).toBe(false);
  });
});

describe('default excludes', () => {
  const lcov = (files: string[]): Map<string, LcovFileCoverage> =>
    new Map(files.map(f => [f, { filePath: f, lines: new Map([[1, 0]]) }]));

  it('leave out test folders, stories, Cypress, type tests, benchmarks and test setup', () => {
    const excluded = [
      'test/helpers.ts', 'packages/app/tests/util.js', 'e2e/login.ts', 'cypress/e2e/home.cy.ts',
      'src/Button.cy.tsx', 'src/Button.stories.tsx', 'src/types.test-d.ts', 'src/sort.bench.ts',
      'vitest.setup.ts', 'packages/web/jest.setup.js', 'src/setupTests.ts', 'src/__fixtures__/data.ts',
      'playwright/fixtures.ts',
    ];
    const result = calculateDiffCoverage(excluded.map(f => diffFor(f, [1])), lcov(excluded), { readSource: () => null });

    expect(result.files).toEqual([]);
  });

  it('keep source files whose names only contain those words', () => {
    // Test folder names deeper down than the root or a packages/* package can hold source code.
    const kept = ['src/testing.ts', 'src/contest/a.ts', 'src/stories.ts', 'src/e2e-config.ts', 'packages/e2e/src/util.ts', 'apps/web/src/test/render.ts'];
    const result = calculateDiffCoverage(kept.map(f => diffFor(f, [1])), lcov(kept), { readSource: () => null });

    expect(result.files.map(f => f.filePath)).toEqual(kept);
  });
});

describe('floorPercent', () => {
  it('has no rounding error from dividing first', () => {
    // (57 / 100) * 100 is 56.99999999999999.
    expect(floorPercent(57, 100)).toBe(57);
    expect(floorPercent(29, 50)).toBe(58);
    expect(floorPercent(799, 1000)).toBe(79);
    // One expect at the end: half a million expect() calls take over 5 s on a slow CI runner.
    const wrong: string[] = [];
    for (let total = 1; total <= 1000; total++) {
      for (let covered = 0; covered <= total; covered++) {
        const percent = floorPercent(covered, total);
        // Integer check: percent is the largest whole number with percent * total <= covered * 100.
        if (!(percent * total <= covered * 100 && (percent + 1) * total > covered * 100)) wrong.push(`${covered}/${total}`);
      }
    }
    expect(wrong).toEqual([]);
  });

  it('is what the reports show', () => {
    const lcov = new Map<string, LcovFileCoverage>([['a.js', {
      filePath: 'a.js',
      lines: new Map(Array.from({ length: 100 }, (_, i) => [i + 1, i < 57 ? 1 : 0] as [number, number])),
    }]]);
    const result = calculateDiffCoverage([diffFor('a.js', Array.from({ length: 100 }, (_, i) => i + 1))], lcov, { readSource: () => null });
    expect(result.overallPercent).toBe(57);
    expect(result.files[0].coveragePercent).toBe(57);
  });
});

describe('meetsThreshold', () => {
  it('has no rounding error from multiplying the threshold', () => {
    // 64.4 * 250 is 16100.000000000002.
    expect(meetsThreshold(161, 250, 64.4)).toBe(true);
    expect(meetsThreshold(160, 250, 64.4)).toBe(false);
    const notMet: string[] = [];
    for (let total = 1; total <= 1000; total++) {
      for (let covered = 0; covered <= total; covered++) {
        // A threshold of exactly covered / total, to one decimal, is met.
        if ((covered * 1000) % total !== 0) continue;
        if (!meetsThreshold(covered, total, Number(((covered * 100) / total).toFixed(1)))) notMet.push(`${covered}/${total}`);
      }
    }
    expect(notMet).toEqual([]);
  });

  it('compares the exact ratio, not the rounded-down percentage', () => {
    expect(meetsThreshold(161, 200, 80.5)).toBe(true);  // 80.5%
    expect(meetsThreshold(160, 200, 80.5)).toBe(false); // 80%
    expect(meetsThreshold(2, 3, 66.67)).toBe(false);    // 66.666…%
    expect(meetsThreshold(2, 3, 66.66)).toBe(true);
  });

  it('passes when there is nothing to cover', () => {
    expect(meetsThreshold(0, 0, 100)).toBe(true);
  });
});

describe('parseLcov FNL and FNA records (lcov 2.2+)', () => {
  it('matches function lines and call counts by index', () => {
    const file = path.join(tmpDir, 'fnl.info');
    fs.writeFileSync(file, [
      'SF:src/a.ts',
      'FNL:0,3,5',
      'FNA:0,2,render',
      'FNL:1,9',
      'FNA:1,0,render', // same name, different function
      'FNA:1,0,alias',
      'FNL:2,12',       // no FNA: never called
      'end_of_record',
    ].join('\n'));

    expect(parseLcov(file).get('src/a.ts')!.functions).toEqual(new Map([[3, 2], [9, 0], [12, 0]]));
  });
});

// Creating a symlink needs extra rights on Windows.
describe.skipIf(process.platform === 'win32')('absolute lcov paths through a symlink', () => {
  it('are made repo-relative', () => {
    const root = path.join(tmpDir, 'real-root');
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'a.ts'), 'x\n');
    const link = path.join(tmpDir, 'link-root');
    fs.symlinkSync(root, link, 'dir');

    expect(toRepoRelativePath(path.join(link, 'src', 'a.ts'), root)).toBe('src/a.ts');
    // A path that really is outside the repo stays outside.
    expect(toRepoRelativePath(path.join(tmpDir, 'elsewhere.ts'), root)).toBe('../elsewhere.ts');
  });
});

describe('calculateDiffCoverage cwd option', () => {
  it('reads absolute lcov paths and sources from the repository in cwd, not the current directory', () => {
    const repo = path.join(tmpDir, 'other-repo');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'a.js'), 'const a = 1;\n// note\nmodule.exports = a;\n');
    const init = spawnSync('git', ['init', '-q'], { cwd: repo, encoding: 'utf8' });
    expect(init.status).toBe(0);

    const absolute = path.join(repo, 'src', 'a.js');
    const lcov = new Map<string, LcovFileCoverage>([[absolute, {
      filePath: absolute,
      lines: new Map([[1, 1], [2, 1], [3, 0]]),
    }]]);

    const result = calculateDiffCoverage([diffFor('src/a.js', [1, 2, 3])], lcov, { cwd: repo });

    expect(result.files[0].inLcov).toBe(true);
    expect(result.files[0].coveredLineNumbers).toEqual([1, 2]);
    expect(result.files[0].uncoveredLineNumbers).toEqual([3]);

    // With --strict, a file missing from the lcov report is read from that repository too:
    // line 2 is a comment there, so it doesn't count.
    const strict = calculateDiffCoverage([diffFor('src/a.js', [1, 2, 3])], new Map(), { cwd: repo, strict: true });
    expect(strict.files[0].uncoveredLineNumbers).toEqual([1, 3]);
  });
});
