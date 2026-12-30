import { afterEach, describe, expect, it, vi } from 'vitest';
import { DiffCoverageResult, FileStats } from '../src/calculator';
import {
  buildReportDict,
  generateGithubAnnotations,
  generateHtmlReport,
  generateMarkdownReport,
  MARKDOWN_REPORT_MARKER,
  parseFormatOption,
  writeFormats,
} from '../src/report-generator';
import { checkConfig, parseNumberValue } from '../src/config';

function fileStats (filePath: string, overrides: Partial<FileStats> = {}): FileStats {
  return {
    filePath,
    addedLines: 5,
    coverableAddedLines: 4,
    coveredLines: 2,
    coveredLineNumbers: [1, 2],
    uncoveredLineNumbers: [3, 4],
    coveragePercent: 50,
    inLcov: true,
    coverableBranches: 2,
    coveredBranches: 1,
    branchPercent: 50,
    partialBranchLines: [2],
    ...overrides,
  };
}

function resultOf (files: FileStats[]): DiffCoverageResult {
  const sum = (f: (s: FileStats) => number): number => files.reduce((n, s) => n + f(s), 0);
  const totalCoverable = sum(f => f.coverableAddedLines);
  const totalCovered = sum(f => f.coveredLines);
  const totalBranches = sum(f => f.coverableBranches);
  const totalCoveredBranches = sum(f => f.coveredBranches);
  return {
    files,
    missingFromLcov: [],
    totalAdded: sum(f => f.addedLines),
    totalCoverable,
    totalCovered,
    overallPercent: totalCoverable === 0 ? 100 : Math.floor((totalCovered / totalCoverable) * 100),
    totalBranches,
    totalCoveredBranches,
    overallBranchPercent: totalBranches === 0 ? null : Math.floor((totalCoveredBranches / totalBranches) * 100),
  };
}

describe('generateGithubAnnotations', () => {
  it('writes one command per range of uncovered lines, and a notice per partially covered branch line', () => {
    const result = resultOf([
      fileStats('src/b.ts', { uncoveredLineNumbers: [7], partialBranchLines: [] }),
      fileStats('src/a.ts', { uncoveredLineNumbers: [3, 4, 9], partialBranchLines: [2] }),
    ]);

    expect(generateGithubAnnotations(result)).toBe([
      '::warning file=src/a.ts,line=3,endLine=4,title=Missing Coverage::Line 3-4 missing coverage',
      '::warning file=src/a.ts,line=9,title=Missing Coverage::Line 9 missing coverage',
      '::notice file=src/a.ts,line=2,title=Partial Branch Coverage::Line 2 has a branch that no test takes',
      '::warning file=src/b.ts,line=7,title=Missing Coverage::Line 7 missing coverage',
      '',
    ].join('\n'));
  });

  it('uses the level given and escapes commas, colons and % in the file name', () => {
    const result = resultOf([fileStats('src/a,b:c%.ts', { uncoveredLineNumbers: [1], partialBranchLines: [] })]);

    expect(generateGithubAnnotations(result, 'error'))
      .toBe('::error file=src/a%2Cb%3Ac%25.ts,line=1,title=Missing Coverage::Line 1 missing coverage\n');
  });

  it('writes nothing when every changed line is covered', () => {
    expect(generateGithubAnnotations(resultOf([fileStats('a.ts', { uncoveredLineNumbers: [], partialBranchLines: [] })]))).toBe('');
  });
});

describe('parseFormatOption', () => {
  it('reads names, paths, the annotation level, and a list from the config file', () => {
    expect(parseFormatOption('markdown:-,json:out/r.json')).toEqual({ markdown: '-', json: 'out/r.json' });
    expect(parseFormatOption('markdown:r.md,github-annotations:error')).toEqual({ markdown: 'r.md', 'github-annotations': 'error' });
    expect(parseFormatOption(['html', 'github-annotations'])).toEqual({ html: 'diff-cover.html', 'github-annotations': 'warning' });
  });

  it('throws on two reports on stdout, which would be mixed', () => {
    expect(() => parseFormatOption('json:-,markdown:-')).toThrow('Only one report can be written to stdout, not json:- and markdown:-');
    expect(() => parseFormatOption('html:/dev/stdout,json:-')).toThrow('Only one report can be written to stdout');
    expect(parseFormatOption('json:-,markdown:r.md')).toEqual({ json: '-', markdown: 'r.md' });
  });

  it('asks for the level, not a path, after github-annotations:', () => {
    expect(() => parseFormatOption('github-annotations:')).toThrow('--format github-annotations: is missing a level after the colon (notice, warning, error)');
    expect(() => parseFormatOption('html:')).toThrow('--format html: is missing a path after the colon');
  });

  it('throws on github-annotations with another report on stdout, where both would be mixed', () => {
    expect(() => parseFormatOption('github-annotations,json:-')).toThrow("so json:- can't write there too");
    expect(() => parseFormatOption('markdown:/dev/stdout,github-annotations')).toThrow("so markdown:/dev/stdout can't write there too");
    expect(parseFormatOption('github-annotations,markdown:/dev/stderr')).toEqual({ 'github-annotations': 'warning', markdown: '/dev/stderr' });
  });

  it('keeps a Windows path with a drive letter', () => {
    expect(parseFormatOption('html:C:\\reports\\d.html')).toEqual({ html: 'C:\\reports\\d.html' });
  });

  it('throws on an unknown format, a missing path or a wrong level, instead of writing nothing', () => {
    expect(() => parseFormatOption('md')).toThrow('Unknown --format name "md"');
    expect(() => parseFormatOption('json:')).toThrow('missing a path');
    expect(() => parseFormatOption('github-annotations:fatal')).toThrow('notice, warning, error');
  });
});

describe('Markdown report', () => {
  const result = resultOf([fileStats('src/a.ts')]);

  it('starts with a marker for comment bots and ends with a newline', () => {
    const md = generateMarkdownReport(result, 'main');
    expect(md.startsWith(`${MARKDOWN_REPORT_MARKER}\n# Diff Coverage`)).toBe(true);
    expect(md.endsWith('\n')).toBe(true);
  });

  it('shows branch coverage, partially covered branch lines and the thresholds', () => {
    const md = generateMarkdownReport(result, 'main', { failUnder: 50, failUnderBranch: 80 });
    expect(md).toContain('## Partially covered branches\n\n- src/a.ts: 2\n');
    expect(md).toContain('- **Coverage**: 50% (✅ meets the 50% threshold)');
    expect(md).toContain('- **Branch coverage**: 50% (1/2 branches) (❌ below the 80% threshold)');
  });

  it('leaves out thresholds that were not set, and branch lines when there are no branches', () => {
    const noBranches = resultOf([fileStats('src/a.ts', { coverableBranches: 0, coveredBranches: 0, branchPercent: null, partialBranchLines: [] })]);
    const md = generateMarkdownReport(noBranches, 'main');
    expect(md).toContain('- **Coverage**: 50%\n');
    expect(md).not.toContain('Branch');
  });
});

describe('HTML report', () => {
  it('shows branch coverage and colours the summary by the exact percentage', () => {
    // 161 of 200 lines: shown as 80%, meets --fail-under 80.5.
    const result = resultOf([fileStats('src/a.ts', { coverableAddedLines: 200, coveredLines: 161, coveragePercent: 80 })]);
    const html = generateHtmlReport(result, 'main', 80.5, 90);
    expect(html).toContain('<b>Coverage</b>: <span style="font-weight:bold;color:#27ae60">80%</span>');
    expect(html).toContain('<b>Branch coverage</b>: <span style="font-weight:bold;color:#c0392b">50%</span> (1/2 branches)');
    expect(html).toContain('Branch Coverage (partial lines)');
  });
});

describe('JSON report', () => {
  it('lists the partially covered branch lines per file', () => {
    expect(buildReportDict(resultOf([fileStats('src/a.ts')]), 'main').srcStats['src/a.ts'].partialBranchLines).toEqual([2]);
  });
});

describe('writeFormats', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('writes a report given as -, /dev/stdout or /dev/stderr to that stream, with no message', () => {
    const out: string[] = [];
    const err: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => { out.push(String(chunk)); return true; });
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => { err.push(String(chunk)); return true; });
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const result = resultOf([fileStats('src/a.ts')]);

    writeFormats({ markdown: '-', json: '/dev/stderr', 'github-annotations': 'warning' }, result, 'main');

    expect(out.join('')).toContain('# Diff Coverage');
    expect(out.join('')).toContain('::warning file=src/a.ts,line=3,endLine=4');
    expect(err.join('')).toContain('"srcStats"');
    expect(log).not.toHaveBeenCalled();
  });
});

describe('checkConfig', () => {
  it('warns about unknown keys and suggests the right spelling', () => {
    const { warnings, errors } = checkConfig({ fail_under: 90, FailUnderBranch: 50, colour: true } as never);
    expect(warnings).toEqual([
      'Unknown key "fail_under" in the config file is ignored: did you mean "failUnder"?',
      'Unknown key "FailUnderBranch" in the config file is ignored: did you mean "failUnderBranch"?',
      'Unknown key "colour" in the config file is ignored.',
    ]);
    expect(errors).toEqual([]);
  });

  it('reports values of the wrong type', () => {
    const { errors } = checkConfig({ strict: 'true', failUnder: 'high', format: ['json', 1], diffRangeNotation: '.' } as never);
    expect(errors).toEqual([
      '"strict" in the config file must be true or false, not "true"',
      '"failUnder" in the config file must be a number, not "high"',
      '"format" in the config file must be a string or a list of strings, not ["json",1]',
      '"diffRangeNotation" in the config file must be "..." or "..", not "."',
    ]);
  });

  it('accepts every documented key, a number written as a string and a list of lcov files', () => {
    expect(checkConfig({
      lcov: ['a/lcov.info', 'b/lcov.info'], lcovRoot: 'pkg', compareBranch: 'main', failUnder: '80', failUnderBranch: 70,
      minimumChange: 10, include: 'src/**', exclude: ['dist/**'], strict: true, quiet: false, diffRangeNotation: '..',
      diffFile: 'x.diff', format: 'json', noDefaultExcludes: true, ignoreStaged: true, ignoreUnstaged: false,
      includeUntracked: true, ignoreWhitespace: true,
    } as never)).toEqual({ warnings: [], errors: [] });
  });

  it('only warns about a wrong value that the command line replaces', () => {
    const { warnings, errors } = checkConfig({ failUnder: 'high', strict: 'yes' } as never, new Set(['failUnder']));
    expect(warnings).toEqual(['"failUnder" in the config file must be a number, not "high". It is ignored: the command line gives this option.']);
    expect(errors).toEqual(['"strict" in the config file must be true or false, not "yes"']);
  });

  it('accepts a percentage written with a % sign, as 0.5.0 did', () => {
    expect(checkConfig({ failUnder: '80%', failUnderBranch: ' 70.5 % ' } as never).errors).toEqual([]);
    expect(checkConfig({ failUnder: '%' } as never).errors).toHaveLength(1);
  });
});

describe('parseNumberValue', () => {
  it('reads numbers, numbers as strings and a trailing %', () => {
    expect([80, '80', ' 80.5 ', '80%', '0'].map(parseNumberValue)).toEqual([80, 80, 80.5, 80, 0]);
    expect(['', '%', 'high', '80%%', true, NaN].map(parseNumberValue)).toEqual([undefined, undefined, undefined, undefined, undefined, undefined]);
  });

  it('reads only decimal numbers', () => {
    // Number() reads all of these, but 0.5.0's parseFloat read them as 0 or NaN.
    expect(['0x50', '0b1', '0o7', 'Infinity', '80abc', '8 0'].map(parseNumberValue)).toEqual([undefined, undefined, undefined, undefined, undefined, undefined]);
    expect(['+80', '.5', '80.', '1e2'].map(parseNumberValue)).toEqual([80, 0.5, 80, 100]);
  });
});
