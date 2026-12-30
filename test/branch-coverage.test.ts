import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LcovFileCoverage, mergeLcovCoverage, parseLcov } from '../src/lcov-parser';
import { calculateDiffCoverage, nonCodeLineNumbers } from '../src/calculator';
import { FileDiff } from '../src/git-diff';
import { findRepoRoot } from '../src/path-utils';

let tmpDir: string;

beforeAll(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'diff-cover-js-branch-'));
});

afterAll(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function writeLcov (name: string, content: string): string {
  const file = path.join(tmpDir, name);
  fs.writeFileSync(file, content);
  return file;
}

function diffFor (filePath: string, lines: number[]): FileDiff {
  return { filePath, addedLines: new Set(lines), isNew: false };
}

describe('parseLcov branch records', () => {
  it('reads BRDA taken counts and treats "-" as an untaken branch with no data', () => {
    const file = writeLcov('brda.info', [
      'SF:src/a.ts',
      'DA:5,3',
      'BRDA:5,0,0,2',
      'BRDA:5,0,1,0',
      'BRDA:6,0,0,-',
      'end_of_record',
    ].join('\n'));

    const coverage = parseLcov(file).get('src/a.ts')!;

    expect(coverage.branches!.get(5)).toEqual(new Map([['0:0', 2], ['0:1', 0]]));
    expect(coverage.branches!.get(6)).toEqual(new Map([['0:0', null]]));
  });

  it('sums branch taken counts when the same file appears in several SF blocks', () => {
    const file = writeLcov('brda-dup.info', [
      'SF:src/a.ts',
      'BRDA:5,0,0,1',
      'BRDA:5,0,1,0',
      'end_of_record',
      'SF:src/a.ts',
      'BRDA:5,0,0,0',
      'BRDA:5,0,1,4',
      'end_of_record',
    ].join('\n'));

    const coverage = parseLcov(file).get('src/a.ts')!;

    expect(coverage.branches!.get(5)).toEqual(new Map([['0:0', 1], ['0:1', 4]]));
  });

  it('skips a BRDA record with a malformed taken count', () => {
    const file = writeLcov('brda-bad.info', [
      'SF:src/a.ts',
      'BRDA:5,0,0,abc',
      'BRDA:5,0,1,1',
      'end_of_record',
      'SF:src/a.ts',
      'BRDA:5,0,0,2',
      'end_of_record',
    ].join('\n'));

    const coverage = parseLcov(file).get('src/a.ts')!;

    expect(coverage.branches!.get(5)).toEqual(new Map([['0:1', 1], ['0:0', 2]]));
  });

  it('keeps "-" from overriding a real taken count when records are merged', () => {
    const into: LcovFileCoverage = { filePath: 'src/a.ts', lines: new Map(), branches: new Map([[5, new Map([['0:0', null]])]]) };
    const from: LcovFileCoverage = { filePath: 'src/a.ts', lines: new Map(), branches: new Map([[5, new Map([['0:0', 3]])]]) };

    mergeLcovCoverage(into, from);

    expect(into.branches!.get(5)!.get('0:0')).toBe(3);
  });
});

describe('calculateDiffCoverage branch coverage', () => {
  it('counts taken branches on added lines and lists partially covered lines', () => {
    const lcov = new Map<string, LcovFileCoverage>([
      ['src/a.ts', {
        filePath: 'src/a.ts',
        lines: new Map([[10, 1], [11, 1]]),
        branches: new Map([
          [10, new Map([['0:0', 4], ['0:1', 0]])], // one of two paths taken
          [11, new Map([['0:0', 2], ['0:1', 1]])], // both taken
        ]),
      }],
    ]);

    const result = calculateDiffCoverage([diffFor('src/a.ts', [10, 11])], lcov);
    const file = result.files[0];

    expect(file.coverableBranches).toBe(4);
    expect(file.coveredBranches).toBe(3);
    expect(file.branchPercent).toBe(75);
    expect(file.partialBranchLines).toEqual([10]);
    expect(result.totalBranches).toBe(4);
    expect(result.totalCoveredBranches).toBe(3);
    expect(result.overallBranchPercent).toBe(75);
  });

  it('ignores branches on lines that were not changed', () => {
    const lcov = new Map<string, LcovFileCoverage>([
      ['src/a.ts', {
        filePath: 'src/a.ts',
        lines: new Map([[10, 1]]),
        branches: new Map([[10, new Map([['0:0', 1], ['0:1', 0]])], [20, new Map([['0:0', 0]])]]),
      }],
    ]);

    const result = calculateDiffCoverage([diffFor('src/a.ts', [10])], lcov);

    expect(result.files[0].coverableBranches).toBe(2);
    expect(result.files[0].partialBranchLines).toEqual([10]);
  });

  it('reports null branch percentages when changed lines have no branches', () => {
    const lcov = new Map<string, LcovFileCoverage>([
      ['src/a.ts', { filePath: 'src/a.ts', lines: new Map([[1, 1]]) }],
    ]);

    const result = calculateDiffCoverage([diffFor('src/a.ts', [1])], lcov);

    expect(result.files[0].branchPercent).toBeNull();
    expect(result.overallBranchPercent).toBeNull();
    expect(result.files[0].coveragePercent).toBe(100);
  });

  it('does not change line coverage of lines with a DA record', () => {
    const lcov = new Map<string, LcovFileCoverage>([
      ['src/a.ts', {
        filePath: 'src/a.ts',
        lines: new Map([[10, 1], [11, 0]]),
        branches: new Map([[10, new Map([['0:0', 0], ['0:1', 0]])]]),
      }],
    ]);

    const result = calculateDiffCoverage([diffFor('src/a.ts', [10, 11])], lcov);

    expect(result.files[0].coveragePercent).toBe(50);
    expect(result.files[0].uncoveredLineNumbers).toEqual([11]);
  });

  it('does not mutate the caller\'s branch data when normalized paths are merged', () => {
    const original = new Map([[10, new Map([['0:0', 1], ['0:1', 0]])]]);
    const absPath = path.join(findRepoRoot(), 'src/a.ts');
    const lcov = new Map<string, LcovFileCoverage>([
      [absPath, { filePath: absPath, lines: new Map([[10, 1]]), branches: original }],
      ['src/a.ts', { filePath: 'src/a.ts', lines: new Map([[10, 1]]), branches: new Map([[10, new Map([['0:1', 5]])]]) }],
    ]);

    const result = calculateDiffCoverage([diffFor('src/a.ts', [10])], lcov);

    expect(result.files[0].coveredBranches).toBe(2);
    expect(original.get(10)!.get('0:1')).toBe(0);
  });
});

describe('strict mode for files missing from lcov', () => {
  const source = [
    "import { x } from './x';",   // 1 code
    '',                           // 2 blank
    '// a comment',               // 3 comment
    '/**',                        // 4 block comment start
    ' * JSDoc text',              // 5 inside block
    ' */',                        // 6 block comment end
    'export const y = x + 1;',    // 7 code
  ].join('\n');

  it('counts only code lines as coverable and uncovered', () => {
    const lcov = new Map<string, LcovFileCoverage>();
    const result = calculateDiffCoverage(
      [diffFor('src/new.ts', [1, 2, 3, 4, 5, 6, 7])],
      lcov,
      { strict: true, readSource: () => source },
    );

    const file = result.files[0];
    expect(file.inLcov).toBe(false);
    expect(file.coverableAddedLines).toBe(2);
    expect(file.uncoveredLineNumbers).toEqual([1, 7]);
    expect(file.coveragePercent).toBe(0);
    expect(result.totalCoverable).toBe(2);
    expect(result.totalCovered).toBe(0);
    expect(result.totalAdded).toBe(7);
  });

  it('treats a file where only blank and comment lines changed as having nothing to cover', () => {
    const result = calculateDiffCoverage(
      [diffFor('src/new.ts', [2, 3, 4, 5, 6])],
      new Map(),
      { strict: true, readSource: () => source },
    );

    const file = result.files[0];
    expect(file.inLcov).toBe(false);
    expect(file.coverableAddedLines).toBe(0);
    expect(file.uncoveredLineNumbers).toEqual([]);
    expect(file.coveragePercent).toBe(100);
    expect(result.missingFromLcov).toEqual(['src/new.ts']);
    expect(result.totalAdded).toBe(5);
    expect(result.totalCoverable).toBe(0);
    expect(result.overallPercent).toBe(100);
  });

  it('falls back to counting every added line when the source cannot be read', () => {
    const result = calculateDiffCoverage(
      [diffFor('src/new.ts', [2, 3])],
      new Map(),
      { strict: true, readSource: () => null },
    );

    expect(result.files[0].coverableAddedLines).toBe(2);
  });

  it('does not list missing files unless strict is on', () => {
    const result = calculateDiffCoverage([diffFor('src/new.ts', [1])], new Map(), { readSource: () => source });

    expect(result.files).toHaveLength(0);
    expect(result.missingFromLcov).toEqual(['src/new.ts']);
  });
});

describe('nonCodeLineNumbers', () => {
  it('marks blank, line-comment and block-comment lines, including multi-line blocks', () => {
    const source = ['code();', '', '// note', '/* one line */', '/*', ' * a', ' */', 'more();'].join('\n');

    expect([...nonCodeLineNumbers(source)].sort((a, b) => a - b)).toEqual([2, 3, 4, 5, 6, 7]);
  });
});

describe('parseLcov function records', () => {
  it('reads FN and FNDA as call counts per line, in both FN formats', () => {
    const file = writeLcov('fn.info', [
      'SF:src/a.ts',
      'FN:1,called',
      'FN:5,9,withEndLine', // lcov 2.0: FN:<line>,<end line>,<name>
      'FN:12,neverCalled',
      'FNDA:3,called',
      'FNDA:2,withEndLine',
      'FNDA:0,neverCalled',
      'end_of_record',
    ].join('\n'));

    const coverage = parseLcov(file).get('src/a.ts')!;

    expect(coverage.functions).toEqual(new Map([[1, 3], [5, 2], [12, 0]]));
  });

  it('counts a function with no FNDA record as never called, and reads FNDA before FN', () => {
    const file = writeLcov('fn-order.info', [
      'SF:src/a.ts',
      'FNDA:4,later',
      'FN:2,noCount',
      'FN:7,later',
      'end_of_record',
    ].join('\n'));

    expect(parseLcov(file).get('src/a.ts')!.functions).toEqual(new Map([[2, 0], [7, 4]]));
  });

  it('keeps function names with commas, and skips malformed records', () => {
    const file = writeLcov('fn-odd.info', [
      'SF:src/a.ts',
      'FN:3,fn(a, b)',
      'FNDA:1,fn(a, b)',
      'FN:x,bad',
      'FN:8',
      'FNDA:y,fn(a, b)',
      'end_of_record',
    ].join('\n'));

    expect(parseLcov(file).get('src/a.ts')!.functions).toEqual(new Map([[3, 1]]));
  });

  it('matches functions that share a name to their FNDA records in order', () => {
    // As c8 and node:test write two classes that each have a render() method, only the first called.
    const file = writeLcov('fn-dup.info', [
      'SF:src/a.ts',
      'FN:3,render',
      'FN:40,render',
      'FNDA:5,render',
      'FNDA:0,render',
      'end_of_record',
    ].join('\n'));

    expect(parseLcov(file).get('src/a.ts')!.functions).toEqual(new Map([[3, 5], [40, 0]]));
  });

  it('leaves out functions that share a name when their FNDA records can\'t be matched', () => {
    const file = writeLcov('fn-dup-unmatched.info', [
      'SF:src/a.ts',
      'FN:3,render',
      'FN:40,render',
      'FN:50,other',
      'FNDA:5,render',
      'FNDA:1,other',
      'end_of_record',
    ].join('\n'));

    // Which render ran is unknown, so neither line is measured from function data.
    expect(parseLcov(file).get('src/a.ts')!.functions).toEqual(new Map([[50, 1]]));
  });

  it('counts functions that share a name as never called when no FNDA record has a call', () => {
    const file = writeLcov('fn-dup-zero.info', [
      'SF:src/a.ts',
      'FN:3,render',
      'FN:40,render',
      'FNDA:0,render',
      'end_of_record',
    ].join('\n'));

    expect(parseLcov(file).get('src/a.ts')!.functions).toEqual(new Map([[3, 0], [40, 0]]));
  });

  it('adds the counts of different functions on the same line, and keeps the highest for a repeated one', () => {
    const file = writeLcov('fn-same-line.info', [
      'SF:src/a.ts',
      'FN:9,outer',
      'FN:9,(anonymous_1)',
      'FN:12,f',
      'FN:12,f',
      'FNDA:2,outer',
      'FNDA:1,(anonymous_1)',
      'FNDA:0,f',
      'FNDA:3,f',
      'end_of_record',
    ].join('\n'));

    expect(parseLcov(file).get('src/a.ts')!.functions).toEqual(new Map([[9, 3], [12, 3]]));
  });

  it('adds call counts when the same file appears in several SF blocks', () => {
    const file = writeLcov('fn-merge.info', [
      'SF:src/a.ts',
      'FN:2,f',
      'FNDA:0,f',
      'end_of_record',
      'SF:src/a.ts',
      'FN:2,f',
      'FNDA:5,f',
      'end_of_record',
    ].join('\n'));

    expect(parseLcov(file).get('src/a.ts')!.functions).toEqual(new Map([[2, 5]]));
  });

  it('does not carry function records from one block into the next', () => {
    const file = writeLcov('fn-blocks.info', [
      'SF:src/a.ts',
      'FN:2,f',
      'SF:src/b.ts', // previous block not terminated
      'FNDA:1,f',
      'end_of_record',
    ].join('\n'));

    const lcov = parseLcov(file);
    expect(lcov.get('src/a.ts')!.functions).toEqual(new Map([[2, 0]]));
    expect(lcov.get('src/b.ts')!.functions).toEqual(new Map());
  });
});

describe('calculateDiffCoverage lines with only branch or function records', () => {
  function onlyLine (lineNum: number, record: Partial<LcovFileCoverage>): Map<string, LcovFileCoverage> {
    return new Map([['src/a.ts', { filePath: 'src/a.ts', lines: new Map(), ...record }]]);
  }

  it('counts a line with only branch records as uncovered when no branch was taken', () => {
    const lcov = onlyLine(4, { branches: new Map([[4, new Map([['0:0', 0], ['0:1', 0]])]]) });

    const file = calculateDiffCoverage([diffFor('src/a.ts', [4])], lcov).files[0];

    expect(file.coverableAddedLines).toBe(1);
    expect(file.uncoveredLineNumbers).toEqual([4]);
    expect(file.coveragePercent).toBe(0);
  });

  it('counts it as uncovered when its branches were never reached ("-")', () => {
    const lcov = onlyLine(4, { branches: new Map([[4, new Map([['0:0', null], ['0:1', null]])]]) });

    expect(calculateDiffCoverage([diffFor('src/a.ts', [4])], lcov).files[0].uncoveredLineNumbers).toEqual([4]);
  });

  it('counts it as covered when one branch was taken, and leaves the other to branch coverage', () => {
    const lcov = onlyLine(4, { branches: new Map([[4, new Map([['0:0', 0], ['0:1', 2]])]]) });

    const file = calculateDiffCoverage([diffFor('src/a.ts', [4])], lcov).files[0];

    expect(file.coveredLineNumbers).toEqual([4]);
    expect(file.coveragePercent).toBe(100);
    expect(file.partialBranchLines).toEqual([4]);
    expect(file.branchPercent).toBe(50);
  });

  it('counts a line with only a function record as covered when the function was called', () => {
    const lcov = onlyLine(8, { functions: new Map([[8, 1]]) });

    expect(calculateDiffCoverage([diffFor('src/a.ts', [8])], lcov).files[0].coveredLineNumbers).toEqual([8]);
  });

  it('counts a line with only a function record as uncovered when the function was never called', () => {
    const lcov = onlyLine(8, { functions: new Map([[8, 0]]) });

    const result = calculateDiffCoverage([diffFor('src/a.ts', [8])], lcov);

    expect(result.files[0].uncoveredLineNumbers).toEqual([8]);
    expect(result.overallPercent).toBe(0);
  });

  it('counts a called function as covered even when a default parameter on its line was never used', () => {
    const lcov = onlyLine(8, { functions: new Map([[8, 1]]), branches: new Map([[8, new Map([['2:0', 0]])]]) });

    expect(calculateDiffCoverage([diffFor('src/a.ts', [8])], lcov).files[0].coveredLineNumbers).toEqual([8]);
  });

  it('skips a default parameter on its own line, whether or not the default was used', () => {
    // export function f(
    //   a = 5,          ← one branch: Istanbul writes 0 when every call passes a, V8 writes 1
    // ) {
    for (const taken of [0, 1]) {
      const lcov = onlyLine(2, { branches: new Map([[2, new Map([['0:0', taken]])]]) });

      const file = calculateDiffCoverage([diffFor('src/a.ts', [2])], lcov).files[0];

      expect(file.coverableAddedLines).toBe(0);
      expect(file.coveragePercent).toBe(100);
      // The unused default still shows in branch coverage.
      expect(file.coverableBranches).toBe(1);
      expect(file.partialBranchLines).toEqual(taken === 0 ? [2] : []);
    }
  });

  it('measures a line with a default parameter and a ternary by the ternary', () => {
    const lcov = onlyLine(2, { branches: new Map([[2, new Map([['0:0', 0], ['1:0', 0], ['1:1', 0]])]]) });

    expect(calculateDiffCoverage([diffFor('src/a.ts', [2])], lcov).files[0].uncoveredLineNumbers).toEqual([2]);
  });

  it('lets a DA record decide when there is one, even if a branch on the line was taken', () => {
    const lcov = onlyLine(4, {
      lines: new Map([[4, 0]]),
      branches: new Map([[4, new Map([['0:0', 3]])]]),
      functions: new Map([[4, 1]]),
    });

    expect(calculateDiffCoverage([diffFor('src/a.ts', [4])], lcov).files[0].uncoveredLineNumbers).toEqual([4]);
  });

  it('still skips a line with no record at all', () => {
    const lcov = onlyLine(4, { lines: new Map([[1, 1]]), branches: new Map(), functions: new Map() });

    const file = calculateDiffCoverage([diffFor('src/a.ts', [4])], lcov).files[0];

    expect(file.coverableAddedLines).toBe(0);
    expect(file.coveragePercent).toBe(100);
  });

  it('does not mutate the caller\'s function data when normalized paths are merged', () => {
    const original = new Map([[8, 0]]);
    const absPath = path.join(findRepoRoot(), 'src/a.ts');
    const lcov = new Map<string, LcovFileCoverage>([
      [absPath, { filePath: absPath, lines: new Map(), functions: original }],
      ['src/a.ts', { filePath: 'src/a.ts', lines: new Map(), functions: new Map([[8, 2]]) }],
    ]);

    const result = calculateDiffCoverage([diffFor('src/a.ts', [8])], lcov);

    expect(result.files[0].coveredLineNumbers).toEqual([8]);
    expect(original.get(8)).toBe(0);
  });

  // lcov written by Jest 30 for the source below, run with a test that only calls used().
  // Same records from Vitest 4 with the v8 provider.
  //  1 function send(a, b, c) {            13 function used(x) {
  //  2   return [a, b, c];                  14   const cfg = {
  //  3 }                                    15     a: x,
  //  4                                      16     b: 2,
  //  5 function unused(x) {                 17     c: process.env.NOPE ? 'yes' : 'no',
  //  6   return send(                       18   };
  //  7     x,                               19   return cfg;
  //  8     2,                               20 }
  //  9     'new-arg-uncovered',             21
  // 10   );                                 22 const noop = () => {};
  // 11 }                                    23 function emptyNew() {}
  // 12                                      24
  //                                         25 module.exports = { send, unused, used, noop, emptyNew };
  const jestLcov = [
    'TN:', 'SF:src/m.js',
    'FN:1,send', 'FN:5,unused', 'FN:13,used', 'FN:22,(anonymous_3)', 'FN:23,emptyNew', 'FNF:5', 'FNH:1',
    'FNDA:0,send', 'FNDA:0,unused', 'FNDA:1,used', 'FNDA:0,(anonymous_3)', 'FNDA:0,emptyNew',
    'DA:2,0', 'DA:6,0', 'DA:14,1', 'DA:19,1', 'DA:22,1', 'DA:25,1', 'LF:6', 'LH:4',
    'BRDA:17,0,0,0', 'BRDA:17,0,1,1', 'BRF:2', 'BRH:1',
    'end_of_record',
  ].join('\n');

  it('reports a new function that is never called (Jest output), which used to be 100%', () => {
    const lcov = parseLcov(writeLcov('jest-m.info', jestLcov));

    const result = calculateDiffCoverage([diffFor('src/m.js', [23])], lcov);

    expect(result.files[0].uncoveredLineNumbers).toEqual([23]);
    expect(result.overallPercent).toBe(0);
  });

  it('measures every line Jest records something for', () => {
    const lcov = parseLcov(writeLcov('jest-m-all.info', jestLcov));
    const allLines = Array.from({ length: 25 }, (_, i) => i + 1);

    const file = calculateDiffCoverage([diffFor('src/m.js', allLines)], lcov).files[0];

    expect(file.coveredLineNumbers).toEqual([13, 14, 17, 19, 22, 25]);
    expect(file.uncoveredLineNumbers).toEqual([1, 2, 5, 6, 23]);
    expect(file.coveragePercent).toBe(54);
    expect(file.partialBranchLines).toEqual([17]);
  });
});
