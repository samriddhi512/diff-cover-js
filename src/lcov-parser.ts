import fs from 'fs';

/**
 * Branch records for one line. Key is `${block}:${branch}` from the BRDA record.
 * Value is the taken count, or null when lcov reports '-' (branch not instrumented / never reached).
 */
export type LineBranches = Map<string, number | null>;

export interface LcovFileCoverage {
  filePath: string;
  /** lineNumber → hitCount  (0 = not covered, >0 = covered) */
  lines: Map<number, number>;
  /**
   * lineNumber → branches on that line (from BRDA records). parseLcov always sets it, as an empty Map
   * when the file has no branch data. Optional so records built by hand in the 0.2.0 shape still type-check.
   */
  branches?: Map<number, LineBranches>;
  /**
   * lineNumber → how many times the functions that start on that line were called (from FN and
   * FNDA records). parseLcov always sets it, as an empty Map when the file has no function data.
   * Optional so records built by hand without it still type-check.
   */
  functions?: Map<number, number>;
}

/**
 * Merge the line, branch and function data of `from` into `into` (mutates and returns `into`).
 * Hit counts for the same line are added together, as lcov's own merge does, so a
 * line covered in either record stays covered. Branch taken counts are added the same way.
 * `into.filePath` is kept.
 *
 * Use this whenever two coverage records describe the same source file: repeated SF:
 * blocks in one lcov file, different raw paths that normalize to the same file, or
 * records from several lcov files.
 */
export function mergeLcovCoverage (into: LcovFileCoverage, from: LcovFileCoverage): LcovFileCoverage {
  for (const [lineNum, hitCount] of from.lines) {
    into.lines.set(lineNum, (into.lines.get(lineNum) ?? 0) + hitCount);
  }

  if (from.branches !== undefined) {
    if (into.branches === undefined) into.branches = new Map();
    for (const [lineNum, fromBranches] of from.branches) {
      const intoBranches: LineBranches = into.branches.get(lineNum) ?? new Map();
      for (const [key, taken] of fromBranches) {
        const existing = intoBranches.get(key);
        // null ('-') means "no data for this branch"; it only wins if nothing else reported it.
        if (existing === undefined || existing === null) {
          intoBranches.set(key, taken);
        } else if (taken !== null) {
          intoBranches.set(key, existing + taken);
        }
      }
      into.branches.set(lineNum, intoBranches);
    }
  }

  if (from.functions !== undefined) {
    if (into.functions === undefined) into.functions = new Map();
    for (const [lineNum, calls] of from.functions) {
      into.functions.set(lineNum, (into.functions.get(lineNum) ?? 0) + calls);
    }
  }
  return into;
}

/**
 * Parse an lcov.info file.
 * SF: (source file), DA: (line data), BRDA: (branch data), FN: and FNDA: (function data) records are used.
 *
 * lcov format per file block:
 *   TN:<test name>
 *   SF:<source file path>
 *   DA:<line number>,<hit count>
 *   BRDA:<line number>,<block>,<branch>,<taken or ->
 *   FN:<line number>,[<end line number>,]<function name>
 *   FNDA:<call count>,<function name>
 *   FNL:<index>,<line number>[,<end line number>]   (lcov 2.2+, instead of FN)
 *   FNA:<index>,<call count>,<function name>         (lcov 2.2+, instead of FNDA)
 *   ...
 *   end_of_record
 *
 * The same SF: path can appear in several blocks (Jest multi-project setups,
 * concatenated or sharded reports); those blocks are merged with mergeLcovCoverage.
 */
export function parseLcov (lcovPath: string): Map<string, LcovFileCoverage> {
  const content = fs.readFileSync(lcovPath, 'utf8');
  const result = new Map<string, LcovFileCoverage>();
  let current: LcovFileCoverage | null = null;
  // Function records of the current block, in the order they appear. FNDA names a function
  // instead of a line, so lines and call counts are matched by name when the block ends.
  let fnLines = new Map<string, number[]>();
  let fnCalls = new Map<string, number[]>();
  // lcov 2.2+ writes FNL and FNA instead, matched by index, which is unambiguous.
  let fnlLines = new Map<string, number>();
  let fnaCalls = new Map<string, number>();

  const flush = (block: LcovFileCoverage): void => {
    for (const [name, lineNums] of fnLines) {
      const calls = fnCalls.get(name) ?? [];
      // Each function's calls on its line. Several functions can share a name in one block (c8
      // and node:test name a method `render` in every class). Tools write FNDA in the same order
      // as FN, so the nth FN goes with the nth FNDA. If the counts of FN and FNDA records differ,
      // only "never called" is certain: no FNDA, or every FNDA 0. Otherwise the lines are left
      // out, which skips them as if there were no function record.
      let perLine: Array<[number, number]>;
      if (calls.length === lineNums.length) {
        perLine = lineNums.map((lineNum, i) => [lineNum, calls[i]]);
      } else if (calls.every(c => c === 0)) {
        perLine = lineNums.map(lineNum => [lineNum, 0]);
      } else {
        continue;
      }
      // A function listed twice on the same line keeps its highest count, as DA does. Different
      // functions on one line (`() => () => 1`) add up.
      const byLine = new Map<number, number>();
      for (const [lineNum, n] of perLine) byLine.set(lineNum, Math.max(byLine.get(lineNum) ?? 0, n));
      for (const [lineNum, n] of byLine) {
        block.functions!.set(lineNum, (block.functions!.get(lineNum) ?? 0) + n);
      }
    }
    for (const [index, lineNum] of fnlLines) {
      // An index with several FNA records (aliases of one function) has one call count.
      const n = fnaCalls.get(index) ?? 0;
      block.functions!.set(lineNum, (block.functions!.get(lineNum) ?? 0) + n);
    }
    fnLines = new Map();
    fnCalls = new Map();
    fnlLines = new Map();
    fnaCalls = new Map();

    const existing = result.get(block.filePath);
    if (existing === undefined) {
      result.set(block.filePath, block);
    } else {
      mergeLcovCoverage(existing, block);
    }
  };

  for (const raw of content.split('\n')) {
    const line = raw.trim();

    if (line.startsWith('SF:')) {
      // A new SF: before end_of_record means the previous block was not terminated; keep its data.
      if (current !== null) flush(current);
      current = { filePath: line.slice(3), lines: new Map(), branches: new Map(), functions: new Map() };
    } else if (line.startsWith('DA:') && current !== null) {
      const [lineNumStr, hitCountStr] = line.slice(3).split(',');
      const lineNum = parseInt(lineNumStr, 10);
      const hitCount = parseInt(hitCountStr, 10);
      if (!isNaN(lineNum) && !isNaN(hitCount)) {
        // If the same line appears multiple times within one block, keep the max hit count
        const existing = current.lines.get(lineNum) ?? 0;
        current.lines.set(lineNum, Math.max(existing, hitCount));
      }
    } else if (line.startsWith('BRDA:') && current !== null) {
      const [lineNumStr, blockStr, branchStr, takenStr] = line.slice(5).split(',');
      const lineNum = parseInt(lineNumStr, 10);
      if (isNaN(lineNum) || blockStr === undefined || branchStr === undefined || takenStr === undefined) continue;
      // '-' means the branch was not instrumented or never reached; it still counts as a branch, but not as taken.
      const taken = takenStr.trim() === '-' ? null : parseInt(takenStr, 10);
      // Skip a malformed count, as DA does, so NaN never reaches the totals.
      if (taken !== null && isNaN(taken)) continue;
      const key = `${blockStr}:${branchStr}`;
      const lineBranches: LineBranches = current.branches!.get(lineNum) ?? new Map();
      const existing = lineBranches.get(key);
      // Within one block, keep the highest taken count for a repeated branch, as DA does.
      if (existing === undefined || existing === null) {
        lineBranches.set(key, taken);
      } else if (taken !== null) {
        lineBranches.set(key, Math.max(existing, taken));
      }
      current.branches!.set(lineNum, lineBranches);
    } else if (line.startsWith('FN:') && current !== null) {
      // FN:<line>,<name>, or FN:<line>,<end line>,<name> (lcov 2.0). A JS function name can't
      // start with a digit, so a number before the next comma is the end line.
      const rest = line.slice(3);
      const comma = rest.indexOf(',');
      if (comma === -1) continue;
      const lineNum = parseInt(rest.slice(0, comma), 10);
      let name = rest.slice(comma + 1);
      const endLine = /^(\d+),/.exec(name);
      if (endLine !== null) name = name.slice(endLine[0].length);
      if (isNaN(lineNum) || name === '') continue;
      const lineNums = fnLines.get(name) ?? [];
      lineNums.push(lineNum);
      fnLines.set(name, lineNums);
    } else if (line.startsWith('FNDA:') && current !== null) {
      const rest = line.slice(5);
      const comma = rest.indexOf(',');
      if (comma === -1) continue;
      const calls = parseInt(rest.slice(0, comma), 10);
      const name = rest.slice(comma + 1);
      if (isNaN(calls) || name === '') continue;
      const counts = fnCalls.get(name) ?? [];
      counts.push(calls);
      fnCalls.set(name, counts);
    } else if (line.startsWith('FNL:') && current !== null) {
      const [index, lineNumStr] = line.slice(4).split(',');
      const lineNum = parseInt(lineNumStr, 10);
      if (index === '' || isNaN(lineNum)) continue;
      fnlLines.set(index, lineNum);
    } else if (line.startsWith('FNA:') && current !== null) {
      const [index, callsStr] = line.slice(4).split(',');
      const calls = parseInt(callsStr, 10);
      if (index === '' || isNaN(calls)) continue;
      fnaCalls.set(index, Math.max(fnaCalls.get(index) ?? 0, calls));
    } else if (line === 'end_of_record' && current !== null) {
      flush(current);
      current = null;
    }
  }

  // Flush the last block in case the file is truncated (no trailing end_of_record)
  if (current !== null) {
    flush(current);
  }

  return result;
}
