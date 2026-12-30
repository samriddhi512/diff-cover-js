import { DiffCoverageResult } from './calculator';

const LINE = '─'.repeat(64);

/**
 * Print the console report. `log` prints one line; it is console.log by default, and the CLI
 * passes console.error when a report is written to stdout, so the two aren't mixed.
 */
export function printReport (result: DiffCoverageResult, log: (line?: string) => void = console.log): void {
  log(`\n${LINE}`);
  log('  diff-cover-js  ·  Diff Coverage Report');
  log(`${LINE}\n`);

  if (result.files.length === 0 && result.missingFromLcov.length === 0) {
    log('  No changed source files found in the diff.\n');
  }

  // Track which missing files are already shown in the files list (strict mode)
  // to avoid printing them twice in the "missing" section below.
  const shownAsStrict = new Set(
    result.files.filter(f => !f.inLcov).map(f => f.filePath)
  );

  for (const file of result.files) {
    const pct = `${file.coveragePercent}%`.padStart(4);

    if (!file.inLcov && file.coverableAddedLines === 0) {
      // Strict mode, but only blank/comment lines changed: nothing to cover.
      log(`  ✓  ${file.filePath}`);
      log(`       ${pct} diff coverage  (not in coverage data, no code lines changed)`);
    } else if (!file.inLcov) {
      log(`  ✗  ${file.filePath}`);
      log(`       ${pct} diff coverage  (not in coverage data, ${file.coverableAddedLines} code lines treated as uncovered)`);
      if (file.uncoveredLineNumbers.length > 0) {
        log(`       Missing lines: ${file.uncoveredLineNumbers.join(', ')}`);
      }
    } else {
      const icon = file.coveragePercent === 100 ? '✓' : '✗';
      log(`  ${icon}  ${file.filePath}`);
      log(
        `       ${pct} diff coverage` +
        `  (${file.coveredLines}/${file.coverableAddedLines} coverable changed lines)`
      );
      if (file.uncoveredLineNumbers.length > 0) {
        log(`       Missing lines: ${file.uncoveredLineNumbers.join(', ')}`);
      }
    }
    // `!= null` (not `!== null`): a result built by hand in the 0.2.0 shape has no branch fields at all.
    if (file.branchPercent != null) {
      log(
        `       ${`${file.branchPercent}%`.padStart(4)} branch coverage` +
        `  (${file.coveredBranches}/${file.coverableBranches} branches on changed lines)`
      );
      if (file.partialBranchLines?.length > 0) {
        log(`       Partially covered branches: ${file.partialBranchLines.join(', ')}`);
      }
    }
    log();
  }

  // Only list files that are genuinely missing (not already shown above via --strict)
  const missingToShow = result.missingFromLcov.filter(f => !shownAsStrict.has(f));
  if (missingToShow.length > 0) {
    log('  ⚠  Changed source files with no coverage data, not counted in the total (pass --strict to count them):');
    for (const f of missingToShow) {
      log(`       ${f}`);
    }
    log();
  }

  log(LINE);
  const pct = `${result.overallPercent}%`;
  log(`  Overall diff coverage: ${pct}`);
  log(`  ${result.totalCovered}/${result.totalCoverable} coverable changed lines covered`);
  if (result.overallBranchPercent != null) {
    log(`  Overall branch coverage: ${result.overallBranchPercent}%`);
    log(`  ${result.totalCoveredBranches}/${result.totalBranches} branches on changed lines covered`);
  }
  log(`${LINE}\n`);
}
