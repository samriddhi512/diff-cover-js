export { getGitDiff, parseDiffText } from './git-diff';
export { parseLcov, mergeLcovCoverage } from './lcov-parser';
export { calculateDiffCoverage, meetsThreshold, DEFAULT_EXCLUDES, SOURCE_EXTENSIONS } from './calculator';
export { printReport } from './reporter';
export { normalizePath, toRepoRelativePath, findRepoRoot, clearRepoRootCache } from './path-utils';
export { resolveLcovPaths } from './lcov-paths';
export {
  generateJsonReport,
  generateMarkdownReport,
  generateHtmlReport,
  generateGithubAnnotations,
  buildReportDict,
  combineAdjacentLines,
  parseFormatOption,
  writeFormats,
  MARKDOWN_REPORT_MARKER,
} from './report-generator';
export { loadConfig, checkConfig } from './config';

export type { FileDiff, RangeNotation, GitDiffOptions } from './git-diff';
export type { LcovFileCoverage, LineBranches } from './lcov-parser';
export type { FileStats, DiffCoverageResult, CalculatorOptions } from './calculator';
export type { ReportDict, SrcStats, ReportThresholds, WriteFormatsOptions, AnnotationLevel } from './report-generator';
export type { DiffCoverConfig, ConfigProblems } from './config';
export type { ResolveLcovPathsOptions } from './lcov-paths';
