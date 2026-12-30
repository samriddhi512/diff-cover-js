import fs from 'fs';
import path from 'path';
import { DiffCoverageResult, meetsThreshold } from './calculator';

// ─── Shared data structure (mirrors diff-cover's report_dict()) ───────────────

export interface SrcStats {
  percentCovered: number | null;
  /** Raw uncovered line numbers — matches diff-cover's integer-array JSON schema */
  violationLines: number[];
  coveredLines: number[];
  coverableLines: number;
  /** True when the file was in the diff but had no lcov entry (strict mode) */
  missingFromLcov: boolean;
  /** Branches on changed lines (from lcov BRDA records) */
  coverableBranches: number;
  coveredBranches: number;
  /** Integer percent of changed branches covered; null when the changed lines have no branches */
  percentBranchesCovered: number | null;
  /** Changed lines with at least one branch that was never taken */
  partialBranchLines: number[];
}

export interface ReportDict {
  diffName: string;
  srcStats: Record<string, SrcStats>;
  totalNumLines: number;
  totalNumViolations: number;
  totalPercentCovered: number;
  numChangedLines: number;
  totalNumBranches: number;
  totalNumCoveredBranches: number;
  /** Integer percent of changed branches covered; null when there are none */
  totalPercentBranchesCovered: number | null;
  /**
   * Changed source files with no lcov entry. Without strict mode they are not counted and not in
   * srcStats; with it they are in srcStats with missingFromLcov: true.
   */
  filesMissingFromLcov: string[];
}

/**
 * Collapse adjacent line numbers into range strings.
 * [1, 2, 5, 6, 100] → ["1-2", "5-6", "100"]
 * Mirrors diff-cover's TemplateReportGenerator.combine_adjacent_lines()
 */
export function combineAdjacentLines (lineNumbers: number[]): string[] {
  if (lineNumbers.length === 0) return [];
  const sorted = [...lineNumbers].sort((a, b) => a - b);
  const ranges: string[] = [];
  let start = sorted[0];
  let end = sorted[0];

  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i] === end + 1) {
      end = sorted[i];
    } else {
      ranges.push(start === end ? String(start) : `${start}-${end}`);
      start = sorted[i];
      end = sorted[i];
    }
  }
  ranges.push(start === end ? String(start) : `${start}-${end}`);
  return ranges;
}

export function buildReportDict (result: DiffCoverageResult, diffName: string): ReportDict {
  const srcStats: Record<string, SrcStats> = {};

  for (const file of result.files) {
    // Include strict-mode files (inLcov: false) so JSON/HTML/Markdown are
    // consistent with the console report — both show these files at 0%, or as
    // having nothing to cover when only blank/comment lines changed.
    // null when no changed line is coverable, like diff-cover's percent_covered().
    srcStats[file.filePath] = {
      percentCovered: file.coverableAddedLines === 0
        ? null
        : (file.inLcov ? file.coveragePercent : 0),
      violationLines: file.uncoveredLineNumbers,
      coveredLines: file.coveredLineNumbers,
      coverableLines: file.coverableAddedLines,
      missingFromLcov: !file.inLcov,
      coverableBranches: file.coverableBranches,
      coveredBranches: file.coveredBranches,
      percentBranchesCovered: file.branchPercent,
      partialBranchLines: file.partialBranchLines ?? [],
    };
  }

  return {
    diffName,
    srcStats,
    totalNumLines: result.totalCoverable,
    totalNumViolations: result.totalCoverable - result.totalCovered,
    totalPercentCovered: result.overallPercent,
    numChangedLines: result.totalAdded,
    totalNumBranches: result.totalBranches,
    totalNumCoveredBranches: result.totalCoveredBranches,
    totalPercentBranchesCovered: result.overallBranchPercent,
    filesMissingFromLcov: [...result.missingFromLcov],
  };
}

/** Changed source files with no lcov entry that the report doesn't count (none in strict mode). */
function uncountedFiles (dict: ReportDict): string[] {
  const counted = new Set(Object.keys(dict.srcStats));
  return dict.filesMissingFromLcov.filter(f => !counted.has(f)).sort((a, b) => a.localeCompare(b));
}

const UNCOUNTED_HEADING = 'Not in coverage data';
const UNCOUNTED_TEXT = 'These changed source files have no coverage data, so the total leaves them out:';

// ─── JSON Report (mirrors JsonReportGenerator) ────────────────────────────────

export function generateJsonReport (result: DiffCoverageResult, diffName: string): string {
  return JSON.stringify(buildReportDict(result, diffName), null, 2);
}

/** Thresholds shown in the Markdown and HTML reports. 0 (the default) means none was set. */
export interface ReportThresholds {
  failUnder?: number;
  failUnderBranch?: number;
  /** --minimum-change: with fewer coverable changed lines than this, the thresholds don't apply. */
  minimumChange?: number;
}

/** Whether --minimum-change lifts the thresholds for this result, as the CLI does. */
function thresholdsWaived (result: DiffCoverageResult, thresholds: ReportThresholds): boolean {
  const minimum = thresholds.minimumChange ?? 0;
  return minimum > 0 && result.totalCoverable < minimum;
}

/**
 * "✅ meets the 80% threshold" or "❌ below the 80% threshold", or null when no threshold was set.
 * With `waived` (see thresholdsWaived), says that the threshold doesn't apply instead.
 */
function thresholdText (covered: number, total: number, percent: number | undefined, waived = false): string | null {
  if (percent === undefined || percent <= 0) return null;
  if (waived) return `the ${percent}% threshold doesn't apply: fewer coverable lines changed than --minimum-change`;
  return meetsThreshold(covered, total, percent)
    ? `✅ meets the ${percent}% threshold`
    : `❌ below the ${percent}% threshold`;
}

/**
 * A hidden marker at the top of the Markdown report, so that a script or an action that posts it
 * as a pull request comment can find its earlier comment and update it instead of adding one.
 */
export const MARKDOWN_REPORT_MARKER = '<!-- diff-cover-js -->';

// ─── Markdown Report (mirrors MarkdownReportGenerator) ────────────────────────

export function generateMarkdownReport (
  result: DiffCoverageResult,
  diffName: string,
  thresholds: ReportThresholds = {}
): string {
  const dict = buildReportDict(result, diffName);
  const entries = Object.entries(dict.srcStats).sort(([a], [b]) => a.localeCompare(b));

  const fileLines = entries.map(([srcPath, stats]) => {
    if (stats.missingFromLcov) {
      return stats.percentCovered === null
        ? `- ${srcPath} (100%): Not in coverage data, no code lines changed`
        : `- ${srcPath} (0%): Not in coverage data`;
    }
    if (stats.percentCovered === null || stats.percentCovered === 100) {
      return `- ${srcPath} (100%)`;
    }
    const missing = combineAdjacentLines(stats.violationLines).join(', ');
    return `- ${srcPath} (${stats.percentCovered}%): Missing lines ${missing}`;
  });

  const noData = entries.length === 0;
  const lineWord = (n: number) => n === 1 ? 'line' : 'lines';
  const uncounted = uncountedFiles(dict);
  const waived = thresholdsWaived(result, thresholds);
  const lineThreshold = thresholdText(result.totalCovered, result.totalCoverable, thresholds.failUnder, waived);
  const branchThreshold = thresholdText(result.totalCoveredBranches, result.totalBranches, thresholds.failUnderBranch, waived);
  const partial = entries.filter(([, s]) => s.partialBranchLines.length > 0);

  return [
    MARKDOWN_REPORT_MARKER,
    '# Diff Coverage',
    `## Diff: ${dict.diffName}`,
    '',
    noData
      ? 'No lines with coverage information in this diff.'
      : fileLines.join('\n'),
    '',
    ...(uncounted.length === 0 ? [] : [
      `## ${UNCOUNTED_HEADING}`,
      '',
      UNCOUNTED_TEXT,
      '',
      ...uncounted.map(f => `- ${f}`),
      '',
    ]),
    ...(partial.length === 0 ? [] : [
      '## Partially covered branches',
      '',
      ...partial.map(([srcPath, s]) => `- ${srcPath}: ${combineAdjacentLines(s.partialBranchLines).join(', ')}`),
      '',
    ]),
    ...(noData ? [] : [
      '## Summary',
      '',
      `- **Total**: ${dict.totalNumLines} ${lineWord(dict.totalNumLines)}`,
      `- **Missing**: ${dict.totalNumViolations} ${lineWord(dict.totalNumViolations)}`,
      `- **Coverage**: ${dict.totalPercentCovered}%${lineThreshold ? ` (${lineThreshold})` : ''}`,
      // `== null`: a result built by hand in the 0.2.0 shape has no branch fields at all.
      ...(dict.totalPercentBranchesCovered == null ? [] : [
        `- **Branch coverage**: ${dict.totalPercentBranchesCovered}% ` +
        `(${dict.totalNumCoveredBranches}/${dict.totalNumBranches} branches)${branchThreshold ? ` (${branchThreshold})` : ''}`,
      ]),
    ]),
  ].join('\n') + '\n';
}

// ─── GitHub annotations (mirrors GitHubAnnotationsReportGenerator) ────────────

export const ANNOTATION_LEVELS = ['notice', 'warning', 'error'] as const;
export type AnnotationLevel = typeof ANNOTATION_LEVELS[number];

/** Escape a workflow command property value (file=...), as GitHub's @actions/core does. */
function escapeAnnotationProperty (s: string): string {
  return s.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A').replace(/:/g, '%3A').replace(/,/g, '%2C');
}

/**
 * GitHub Actions workflow commands that annotate the uncovered changed lines in the pull request:
 * one `::warning file=...,line=...,endLine=...::` line per range of adjacent lines. Printed to the
 * job log (stdout), GitHub shows them on the "Files changed" tab. Lines with an untaken branch
 * get a `notice`.
 */
export function generateGithubAnnotations (result: DiffCoverageResult, level: AnnotationLevel = 'warning'): string {
  const out: string[] = [];
  const files = [...result.files].sort((a, b) => a.filePath.localeCompare(b.filePath));
  for (const file of files) {
    const fileProp = escapeAnnotationProperty(file.filePath);
    for (const range of combineAdjacentLines(file.uncoveredLineNumbers)) {
      const [start, end] = range.split('-');
      out.push(`::${level} file=${fileProp},line=${start}${end ? `,endLine=${end}` : ''},title=Missing Coverage::Line ${range} missing coverage`);
    }
    for (const range of combineAdjacentLines(file.partialBranchLines ?? [])) {
      const [start, end] = range.split('-');
      out.push(`::notice file=${fileProp},line=${start}${end ? `,endLine=${end}` : ''},title=Partial Branch Coverage::Line ${range} has a branch that no test takes`);
    }
  }
  return out.length === 0 ? '' : `${out.join('\n')}\n`;
}

// ─── HTML Report (mirrors HtmlReportGenerator) ────────────────────────────────

/**
 * @param failUnder - the --fail-under threshold, used to colour the summary green/red.
 *                    Defaults to 0 (always green) when not provided.
 */
export function generateHtmlReport (
  result: DiffCoverageResult,
  diffName: string,
  failUnder = 0,
  failUnderBranch = 0
): string {
  const dict = buildReportDict(result, diffName);
  const entries = Object.entries(dict.srcStats).sort(([a], [b]) => a.localeCompare(b));
  const noData = entries.length === 0;
  const lineWord = (n: number) => n === 1 ? 'line' : 'lines';

  const tableRows = entries.map(([srcPath, stats]) => {
    let pct: string;
    let pctColor: string;

    if (stats.missingFromLcov && stats.percentCovered === null) {
      pct = 'N/A (not collected)';
      pctColor = '#888';
    } else if (stats.missingFromLcov) {
      pct = '0% (not collected)';
      pctColor = '#c0392b';
    } else if (stats.percentCovered === null) {
      pct = 'N/A';
      pctColor = '#888';
    } else {
      pct = `${stats.percentCovered}%`;
      pctColor = stats.percentCovered === 100 ? '#27ae60' : '#c0392b';
    }

    const missing = stats.violationLines.length > 0
      ? `<span style="color:#c0392b">${combineAdjacentLines(stats.violationLines).join(', ')}</span>`
      : '&nbsp;';
    const branches = stats.percentBranchesCovered == null
      ? '&nbsp;'
      : `${stats.percentBranchesCovered}%` +
        (stats.partialBranchLines.length > 0 ? ` <span style="color:#b9770e">(${combineAdjacentLines(stats.partialBranchLines).join(', ')})</span>` : '');

    return `
      <tr>
        <td style="padding:6px 12px;font-family:monospace">${escapeHtml(srcPath)}</td>
        <td style="padding:6px 12px;color:${pctColor};font-weight:bold;text-align:center">${pct}</td>
        <td style="padding:6px 12px;font-family:monospace;font-size:0.9em">${missing}</td>
        <td style="padding:6px 12px;font-family:monospace;font-size:0.9em">${branches}</td>
      </tr>`;
  }).join('');

  // Use --fail-under threshold for summary colour, not a hardcoded 80%. Compared exactly, as the
  // CLI does, so 80.5% meets --fail-under 80.5 although it is shown as 80%.
  const summaryColor = meetsThreshold(result.totalCovered, result.totalCoverable, failUnder) ? '#27ae60' : '#c0392b';
  const branchColor = meetsThreshold(result.totalCoveredBranches, result.totalBranches, failUnderBranch) ? '#27ae60' : '#c0392b';
  const branchItem = dict.totalPercentBranchesCovered == null ? '' : `
        <li><b>Branch coverage</b>: <span style="font-weight:bold;color:${branchColor}">${dict.totalPercentBranchesCovered}%</span> (${dict.totalNumCoveredBranches}/${dict.totalNumBranches} branches)</li>`;

  const summary = noData
    ? '<p style="color:#666">No lines with coverage information in this diff.</p>'
    : `
      <ul>
        <li><b>Total</b>: ${dict.totalNumLines} ${lineWord(dict.totalNumLines)}</li>
        <li><b>Missing</b>: ${dict.totalNumViolations} ${lineWord(dict.totalNumViolations)}</li>
        <li><b>Coverage</b>: <span style="font-weight:bold;color:${summaryColor}">${dict.totalPercentCovered}%</span></li>${branchItem}
      </ul>`;

  const table = noData ? '' : `
    <table style="border-collapse:collapse;width:100%;margin-top:16px">
      <thead>
        <tr style="background:#f5f5f5">
          <th style="padding:8px 12px;text-align:left;border-bottom:2px solid #ddd">Source File</th>
          <th style="padding:8px 12px;text-align:center;border-bottom:2px solid #ddd">Diff Coverage (%)</th>
          <th style="padding:8px 12px;text-align:left;border-bottom:2px solid #ddd">Missing Lines</th>
          <th style="padding:8px 12px;text-align:left;border-bottom:2px solid #ddd">Branch Coverage (partial lines)</th>
        </tr>
      </thead>
      <tbody>${tableRows}
      </tbody>
    </table>`;

  const uncounted = uncountedFiles(dict);
  const uncountedSection = uncounted.length === 0 ? '' : `
  <h2 style="color:#b9770e">${UNCOUNTED_HEADING}</h2>
  <p>${UNCOUNTED_TEXT}</p>
  <ul>${uncounted.map(f => `
    <li style="font-family:monospace">${escapeHtml(f)}</li>`).join('')}
  </ul>`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Diff Coverage</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; max-width: 960px; margin: 40px auto; padding: 0 20px; color: #333; }
    h1 { border-bottom: 2px solid #eee; padding-bottom: 8px; }
    table { border: 1px solid #ddd; }
    tr:nth-child(even) { background: #fafafa; }
    tr:hover { background: #f0f4ff; }
  </style>
</head>
<body>
  <h1>Diff Coverage</h1>
  <p style="color:#666">Diff: <code>${escapeHtml(dict.diffName)}</code></p>
  ${summary}
  ${table}
  ${uncountedSection}
</body>
</html>`;
}

function escapeHtml (str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// ─── File writer ──────────────────────────────────────────────────────────────

const KNOWN_FORMATS = ['html', 'json', 'markdown', 'github-annotations'];

const DEFAULT_PATHS: Record<string, string> = {
  html: 'diff-cover.html',
  json: 'diff-cover.json',
  markdown: 'diff-cover.md',
  // For github-annotations the value is the annotation level, not a path.
  'github-annotations': 'warning',
};

/**
 * Parse --format the same way diff-cover does:
 *   "html:path/to/report.html,json:path/to/report.json"
 *   → { html: "path/to/report.html", json: "path/to/report.json" }
 *
 * A format name alone (no colon) uses the default path for that format. The config file can give
 * a list instead of a comma-separated string. `-` as the path writes to stdout. For
 * github-annotations the part after the colon is the level: notice, warning (default) or error.
 * Throws on an unknown format name or annotation level, instead of writing nothing.
 */
export function parseFormatOption (raw: string | string[]): Record<string, string> {
  const formats: Record<string, string> = {};
  const items = Array.isArray(raw) ? raw : (raw ? raw.split(',') : []);

  for (const item of items) {
    const trimmed = String(item).trim();
    if (!trimmed) continue;

    const colonIdx = trimmed.indexOf(':');
    const name = colonIdx === -1 ? trimmed : trimmed.slice(0, colonIdx).trim();
    if (!KNOWN_FORMATS.includes(name)) {
      throw new Error(`Unknown --format name "${name}". Known formats: ${KNOWN_FORMATS.join(', ')}`);
    }
    const value = colonIdx === -1 ? DEFAULT_PATHS[name] : trimmed.slice(colonIdx + 1).trim();
    if (value === '') {
      throw new Error(name === 'github-annotations'
        ? `--format github-annotations: is missing a level after the colon (${ANNOTATION_LEVELS.join(', ')})`
        : `--format ${name}: is missing a path after the colon`);
    }
    if (name === 'github-annotations' && !(ANNOTATION_LEVELS as readonly string[]).includes(value)) {
      throw new Error(`--format github-annotations:${value}: the level must be one of ${ANNOTATION_LEVELS.join(', ')}`);
    }
    formats[name] = value;
  }
  // Two reports on stdout would be mixed into one output that neither reader can parse.
  const toStdout = Object.entries(formats).filter(([name, value]) => name !== 'github-annotations' && standardStream(value) === process.stdout);
  if (toStdout.length > 1) {
    throw new Error(`Only one report can be written to stdout, not ${toStdout.map(([name, value]) => `${name}:${value}`).join(' and ')}. Give the others a file path.`);
  }
  // Annotations are always written to stdout, so another report there would be mixed with them.
  const onStdout = toStdout[0];
  if (formats['github-annotations'] && onStdout) {
    throw new Error(`--format github-annotations writes to stdout, so ${onStdout[0]}:${onStdout[1]} can't write there too. Give ${onStdout[0]} a file path.`);
  }
  return formats;
}

/** Where a report path written as `-`, /dev/stdout or /dev/stderr goes; null for a file. */
function standardStream (outPath: string): NodeJS.WriteStream | null {
  if (outPath === '-' || outPath === '/dev/stdout') return process.stdout;
  if (outPath === '/dev/stderr') return process.stderr;
  return null;
}

/**
 * Whether one of the reports from parseFormatOption() is written to stdout (`-` or /dev/stdout).
 * GitHub annotations don't count: they are read from the job log, where the console report belongs too.
 */
export function writesReportToStdout (formats: Record<string, string>): boolean {
  return Object.entries(formats).some(([name, value]) => name !== 'github-annotations' && standardStream(value) === process.stdout);
}

function writeReport (outPath: string, content: string, label: string, quiet: boolean): void {
  const stream = standardStream(outPath);
  if (stream !== null) {
    // Also on Windows, which has no /dev/stdout.
    stream.write(content.endsWith('\n') ? content : `${content}\n`);
    return;
  }
  try {
    fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
    fs.writeFileSync(outPath, content, 'utf8');
    // stderr, so that a report written to stdout isn't mixed with it.
    if (!quiet) console.error(`  ${label} report written to: ${outPath}`);
  } catch (err) {
    console.error(`❌ Could not write ${label} report to ${outPath}: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

export interface WriteFormatsOptions extends ReportThresholds {
  /** Leave out the "report written to" messages. */
  quiet?: boolean;
}

/**
 * Write the reports that parseFormatOption() returned. The last argument can be the --fail-under
 * threshold alone (the 0.5.0 form), or options with the thresholds and quiet.
 */
export function writeFormats (
  formats: Record<string, string>,
  result: DiffCoverageResult,
  diffName: string,
  options: number | WriteFormatsOptions = {}
): void {
  const opts: WriteFormatsOptions = typeof options === 'number' ? { failUnder: options } : options;
  const quiet = opts.quiet === true;
  if (formats.json) {
    writeReport(formats.json, generateJsonReport(result, diffName), 'JSON', quiet);
  }
  if (formats.markdown) {
    writeReport(formats.markdown, generateMarkdownReport(result, diffName, opts), 'Markdown', quiet);
  }
  if (formats.html) {
    // When --minimum-change lifts the thresholds, the HTML report colours the result as passing.
    const waived = thresholdsWaived(result, opts);
    writeReport(formats.html, generateHtmlReport(result, diffName, waived ? 0 : opts.failUnder ?? 0, waived ? 0 : opts.failUnderBranch ?? 0), 'HTML', quiet);
  }
  if (formats['github-annotations']) {
    // Workflow commands are read from the job log, so always stdout.
    process.stdout.write(generateGithubAnnotations(result, formats['github-annotations'] as AnnotationLevel));
  }
}
