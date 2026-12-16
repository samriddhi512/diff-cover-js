import { describe, expect, it } from 'vitest';
import { LcovFileCoverage } from '../src/lcov-parser';
import { calculateDiffCoverage, globMatcher, SOURCE_EXTENSIONS } from '../src/calculator';
import { buildReportDict, generateHtmlReport, generateMarkdownReport } from '../src/report-generator';
import { FileDiff } from '../src/git-diff';

function diffFor (filePath: string, lines: number[]): FileDiff {
  return { filePath, addedLines: new Set(lines), isNew: false };
}

function lcovWith (...entries: Array<[string, Array<[number, number]>]>): Map<string, LcovFileCoverage> {
  return new Map(entries.map(([filePath, lines]) => [filePath, { filePath, lines: new Map(lines), branches: new Map() }]));
}

// src/a.ts: lines 1 and 2 changed, line 1 covered.
const lcov = lcovWith(['src/a.ts', [[1, 1], [2, 0]]]);
const readSource = (): string => 'const x = 1;\nconst y = 2;\n';

describe('changed files with no coverage data that are not source code', () => {
  const notSource = [
    'README.md',
    'package.json',
    'package-lock.json',
    'src/style.css',
    'docs/guide.html',
    'Makefile',
    // Tool configuration with a source extension
    'vite.config.ts',
    'packages/web/eslint.config.mjs',
    '.eslintrc.js',
    '.storybook/main.ts',
    '.github/scripts/release.js',
  ];

  it('are not counted with --strict', () => {
    const diffs = [diffFor('src/a.ts', [1, 2]), ...notSource.map(f => diffFor(f, [1, 2]))];
    const result = calculateDiffCoverage(diffs, lcov, { strict: true, readSource });

    expect(result.files.map(f => f.filePath)).toEqual(['src/a.ts']);
    expect(result.missingFromLcov).toEqual([]);
    expect(result.totalCoverable).toBe(2);
    expect(result.overallPercent).toBe(50);
  });

  it('are not listed as missing from coverage without --strict', () => {
    const result = calculateDiffCoverage(notSource.map(f => diffFor(f, [1])), lcov, { readSource });

    expect(result.missingFromLcov).toEqual([]);
    expect(result.files).toEqual([]);
  });

  it('are still measured when they are in the lcov report', () => {
    const result = calculateDiffCoverage(
      [diffFor('vite.config.ts', [1]), diffFor('.storybook/main.ts', [1]), diffFor('src/view.html', [1])],
      lcovWith(['vite.config.ts', [[1, 0]]], ['.storybook/main.ts', [[1, 1]]], ['src/view.html', [[1, 1]]]),
    );

    expect(result.files.map(f => [f.filePath, f.coveragePercent])).toEqual([
      ['vite.config.ts', 0],
      ['.storybook/main.ts', 100],
      ['src/view.html', 100],
    ]);
  });
});

describe('changed source files with no coverage data', () => {
  it('are recognised by every default source extension, in any case', () => {
    const files = [...SOURCE_EXTENSIONS.map(ext => `src/file${ext}`), 'src/Upper.TS'];
    const result = calculateDiffCoverage(files.map(f => diffFor(f, [1])), lcov, { readSource });

    expect(result.missingFromLcov).toEqual(files);
  });

  it('count as 0% with --strict, next to the files that are in lcov', () => {
    const result = calculateDiffCoverage(
      [diffFor('src/a.ts', [1, 2]), diffFor('src/untested.ts', [1, 2]), diffFor('README.md', [1])],
      lcov,
      { strict: true, readSource },
    );

    expect(result.missingFromLcov).toEqual(['src/untested.ts']);
    expect(result.totalCoverable).toBe(4);
    expect(result.overallPercent).toBe(25);
  });

  it('include files with another extension that the lcov report has coverage for', () => {
    const result = calculateDiffCoverage(
      [diffFor('src/Page.astro', [1]), diffFor('src/Other.astro', [1]), diffFor('notes.txt', [1])],
      lcovWith(['src/Page.astro', [[1, 1]]]),
      { strict: true, readSource },
    );

    expect(result.missingFromLcov).toEqual(['src/Other.astro']);
    expect(result.overallPercent).toBe(50);
  });

  it('do not take an empty extension from an lcov file without one', () => {
    const result = calculateDiffCoverage(
      [diffFor('LICENSE', [1])],
      lcovWith(['bin/cli', [[1, 1]]]),
      { strict: true, readSource },
    );

    expect(result.missingFromLcov).toEqual([]);
  });
});

describe('default excludes', () => {
  // Every source extension that test and declaration files are written in.
  const scriptExtensions = SOURCE_EXTENSIONS.filter(ext => ext !== '.vue' && ext !== '.svelte');
  const testFiles = [
    ...scriptExtensions.flatMap(ext => [`src/a.test${ext}`, `src/a.spec${ext}`]),
    'src/types.d.ts',
    'src/types.d.mts',
    'src/types.d.cts',
  ];

  it('leave out test and declaration files in every script extension, with or without coverage data', () => {
    const diffs = testFiles.map(f => diffFor(f, [1]));
    const missing = calculateDiffCoverage(diffs, lcov, { strict: true, readSource });
    expect(missing.files).toEqual([]);
    expect(missing.missingFromLcov).toEqual([]);

    const inLcov = calculateDiffCoverage(diffs, lcovWith(...testFiles.map((f): [string, Array<[number, number]>] => [f, [[1, 0]]])));
    expect(inLcov.files).toEqual([]);
  });

  it('do not apply with noDefaultExcludes', () => {
    const result = calculateDiffCoverage(testFiles.map(f => diffFor(f, [1])), lcov, { noDefaultExcludes: true, readSource });
    expect(result.missingFromLcov).toEqual(testFiles);
  });
});

describe('glob patterns', () => {
  it('expand {a,b} into one pattern for each alternative', () => {
    const matches = globMatcher(['src/**/*.{js,jsx,ts,tsx}']);
    expect(['src/a.js', 'src/b/c.tsx', 'src/a.ts'].filter(matches)).toHaveLength(3);
    expect(['src/a.css', 'src/a.{js,jsx,ts,tsx}', 'lib/a.js'].filter(matches)).toEqual([]);
  });

  it('expand nested and repeated groups', () => {
    const matches = globMatcher(['{src,lib}/**/*.{ts,{m,c}js}']);
    expect(['src/a.ts', 'lib/x/b.mjs', 'src/c.cjs'].filter(matches)).toHaveLength(3);
    expect(['lib/a.js', 'test/a.ts'].filter(matches)).toEqual([]);
  });

  it('keep a group with no comma, or with no closing brace, as text', () => {
    expect(globMatcher(['src/{a}.ts'])('src/{a}.ts')).toBe(true);
    expect(globMatcher(['src/{a}.ts'])('src/a.ts')).toBe(false);
    expect(globMatcher(['src/{a,b.ts'])('src/{a,b.ts')).toBe(true);
    expect(globMatcher(['src/{x}/{a,b}.ts'])('src/{x}/b.ts')).toBe(true);
  });

  it('match [ and ] as themselves, as in Next.js route folders', () => {
    const matches = globMatcher(['app/[id]/**']);
    expect(matches('app/[id]/page.tsx')).toBe(true);
    expect(matches('app/i/page.tsx')).toBe(false);
  });

  it('expand groups in include and exclude patterns', () => {
    const result = calculateDiffCoverage(
      [diffFor('src/a.ts', [1, 2]), diffFor('src/gen.ts', [1]), diffFor('lib/b.js', [1]), diffFor('docs/c.ts', [1])],
      lcovWith(['src/a.ts', [[1, 1], [2, 0]]], ['src/gen.ts', [[1, 0]]], ['lib/b.js', [[1, 1]]], ['docs/c.ts', [[1, 0]]]),
      { include: ['{src,lib}/**/*.{js,ts}'], exclude: ['src/{gen,generated}.ts'] },
    );

    expect(result.files.map(f => f.filePath)).toEqual(['src/a.ts', 'lib/b.js']);
    expect(result.overallPercent).toBe(66);
  });
});

describe('include patterns', () => {
  const diffs = [
    diffFor('packages/web/src/a.ts', [1]),
    diffFor('packages/web/src/untested.ts', [1]),
    diffFor('packages/api/src/b.ts', [1]),
  ];
  const lcovData = lcovWith(['packages/web/src/a.ts', [[1, 1]]], ['packages/api/src/b.ts', [[1, 0]]]);

  it('check only the changed files that match one of them', () => {
    const result = calculateDiffCoverage(diffs, lcovData, { include: ['packages/web/**'], readSource });

    expect(result.files.map(f => f.filePath)).toEqual(['packages/web/src/a.ts']);
    expect(result.missingFromLcov).toEqual(['packages/web/src/untested.ts']);
    expect(result.overallPercent).toBe(100);
  });

  it('accept several patterns', () => {
    const result = calculateDiffCoverage(diffs, lcovData, { include: ['packages/web/src/a.ts', 'packages/api/**'] });

    expect(result.files.map(f => f.filePath)).toEqual(['packages/web/src/a.ts', 'packages/api/src/b.ts']);
    expect(result.missingFromLcov).toEqual([]);
  });

  it('are overridden by exclude patterns and the default excludes', () => {
    const result = calculateDiffCoverage(
      [...diffs, diffFor('packages/web/src/a.test.ts', [1])],
      lcovWith(['packages/web/src/a.test.ts', [[1, 0]]], ['packages/web/src/a.ts', [[1, 1]]]),
      { include: ['packages/web/**'], exclude: ['**/untested.ts'] },
    );

    expect(result.files.map(f => f.filePath)).toEqual(['packages/web/src/a.ts']);
    expect(result.missingFromLcov).toEqual([]);
  });

  it('check every changed file when the list is empty', () => {
    const result = calculateDiffCoverage(diffs, lcovData, { include: [] });

    expect(result.files).toHaveLength(2);
    expect(result.missingFromLcov).toEqual(['packages/web/src/untested.ts']);
  });
});

describe('file reports list source files with no coverage data', () => {
  const diffs = [diffFor('src/a.ts', [1, 2]), diffFor('src/z.ts', [1]), diffFor('src/<b>.ts', [1]), diffFor('README.md', [1])];

  describe('without --strict', () => {
    const result = calculateDiffCoverage(diffs, lcov, { readSource });

    it('in a JSON field, apart from the counted files', () => {
      const dict = buildReportDict(result, 'main');
      expect(dict.filesMissingFromLcov).toEqual(['src/z.ts', 'src/<b>.ts']);
      expect(Object.keys(dict.srcStats)).toEqual(['src/a.ts']);
      expect(dict.totalPercentCovered).toBe(50);
    });

    it('in a Markdown section, sorted', () => {
      const markdown = generateMarkdownReport(result, 'main');
      expect(markdown).toContain(
        '## Not in coverage data\n\n' +
        'These changed source files have no coverage data, so the total leaves them out:\n\n' +
        '- src/<b>.ts\n- src/z.ts\n'
      );
      expect(markdown).not.toContain('README.md');
      // The section comes before the summary.
      expect(markdown.indexOf('## Not in coverage data')).toBeLessThan(markdown.indexOf('## Summary'));
    });

    it('in an HTML section, escaped', () => {
      const html = generateHtmlReport(result, 'main');
      expect(html).toContain('Not in coverage data</h2>');
      expect(html).toContain('src/&lt;b&gt;.ts');
      expect(html).not.toContain('src/<b>.ts');
    });

    it('also when no file has coverage data', () => {
      const markdown = generateMarkdownReport(calculateDiffCoverage([diffFor('src/z.ts', [1])], lcov), 'main');
      expect(markdown).toContain('No lines with coverage information in this diff.');
      expect(markdown).toContain('- src/z.ts');
    });
  });

  describe('with --strict', () => {
    const result = calculateDiffCoverage(diffs, lcov, { strict: true, readSource });

    it('in the JSON field, and in srcStats at 0%', () => {
      const dict = buildReportDict(result, 'main');
      expect(dict.filesMissingFromLcov).toEqual(['src/z.ts', 'src/<b>.ts']);
      expect(dict.srcStats['src/z.ts']).toMatchObject({ percentCovered: 0, missingFromLcov: true });
    });

    it('only once in Markdown and HTML, in the file list', () => {
      const markdown = generateMarkdownReport(result, 'main');
      expect(markdown).toContain('- src/z.ts (0%): Not in coverage data');
      expect(markdown).not.toContain('## Not in coverage data');
      expect(generateHtmlReport(result, 'main')).not.toContain('Not in coverage data</h2>');
    });
  });
});
