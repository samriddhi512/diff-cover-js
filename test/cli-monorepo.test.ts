import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

// Each test starts a node process running the CLI from source.
vi.setConfig({ testTimeout: 30_000 });

function touch (file: string, content = ''): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

// ── CLI, end to end ───────────────────────────────────────────────────────────

// The tests here run git (and the CLI) with spawnSync, which blocks Vitest's worker. Without a
// break between tests, a file that runs longer than a minute (git-diff and CLI tests on Windows CI)
// fails with "[vitest-worker]: Timeout calling onTaskUpdate" although every test passed.
const yieldToWorker = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

describe('CLI in a monorepo package', () => {
  afterEach(yieldToWorker);
  const projectRoot = path.resolve(__dirname, '..');
  const cliPath = path.join(projectRoot, 'src', 'cli.ts');
  const tsNodeRegister = path.join(projectRoot, 'node_modules', 'ts-node', 'register', 'transpile-only.js');

  let tmpRoot: string;
  let repo: string;
  let pkg: string;
  let env: NodeJS.ProcessEnv;

  function git (...args: string[]): void {
    const proc = spawnSync('git', args, { cwd: repo, encoding: 'utf8', env });
    if (proc.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${proc.stderr}`);
  }

  function runCli (cwd: string, ...args: string[]): { status: number | null; stdout: string; stderr: string } {
    return runCliWith(cwd, {}, undefined, ...args);
  }

  function runCliWith (
    cwd: string,
    extraEnv: NodeJS.ProcessEnv,
    input: string | undefined,
    ...args: string[]
  ): { status: number | null; stdout: string; stderr: string } {
    const proc = spawnSync(process.execPath, ['-r', tsNodeRegister, cliPath, ...args], { cwd, encoding: 'utf8', env: { ...env, ...extraEnv }, input });
    return { status: proc.status, stdout: proc.stdout, stderr: proc.stderr };
  }

  // What Jest writes for packages/app/src/math.js when it runs inside packages/app:
  // the SF: path is relative to the package, not to the repo root.
  function lcovFor (sfPath: string): string {
    return [
      'TN:', `SF:${sfPath}`,
      'DA:2,1', 'DA:5,1', 'DA:8,0', 'DA:9,0', 'DA:11,0', 'DA:13,1',
      'end_of_record', '',
    ].join('\n');
  }

  beforeAll(() => {
    // realpath: on macOS os.tmpdir() is a symlink, while git reports the resolved path.
    tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'diff-cover-js-cli-')));
    repo = path.join(tmpRoot, 'repo');
    pkg = path.join(repo, 'packages', 'app');
    const globalConfig = path.join(tmpRoot, 'gitconfig');
    fs.writeFileSync(globalConfig, '[commit]\n\tgpgsign = false\n');
    env = {
      ...process.env,
      // Isolate git from the developer's global/system config.
      GIT_CONFIG_GLOBAL: globalConfig,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      // With `-r`, ts-node looks for tsconfig.json from the working directory, which is the temp repo.
      TS_NODE_PROJECT: path.join(projectRoot, 'tsconfig.json'),
    };

    fs.mkdirSync(repo);
    git('init', '-q', '-b', 'main');
    touch(path.join(repo, '.gitignore'), 'coverage/\nartifacts/\n');
    touch(path.join(repo, 'README.md'), '# repo\n');
    touch(path.join(pkg, 'src', 'other.js'), 'module.exports = 1;\n');
    touch(path.join(pkg, 'src', 'math.js'), [
      'function add (a, b) {',
      '  return a + b;',
      '}',
      'module.exports = { add };',
      '',
    ].join('\n'));
    git('add', '-A');
    git('commit', '-q', '-m', 'base');

    // Feature branch: lines 4-13 of math.js are added. sub() is covered, mul() is not.
    git('checkout', '-q', '-b', 'feature');
    touch(path.join(pkg, 'src', 'math.js'), [
      'function add (a, b) {',
      '  return a + b;',
      '}',
      'function sub (a, b) {',
      '  return a - b;',
      '}',
      'function mul (a, b) {',
      '  if (a === 0) {',
      '    return 0;',
      '  }',
      '  return a * b;',
      '}',
      'module.exports = { add, sub, mul };',
      '',
    ].join('\n'));
    // Files that aren't source code, which no lcov report covers.
    touch(path.join(repo, 'README.md'), '# repo\n\nHow to use it.\n');
    touch(path.join(pkg, 'package.json'), '{\n  "name": "app"\n}\n');
    touch(path.join(pkg, 'vite.config.js'), 'module.exports = {};\n');
    // Source with an extension that isn't a default source extension, and that no lcov file here covers.
    touch(path.join(pkg, 'src', 'Page.astro'), '---\nconst title = "Home";\n---\n<h1>{title}</h1>\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'feature');

    // Coverage files (all ignored by git).
    touch(path.join(pkg, 'coverage', 'lcov.info'), lcovFor('src/math.js'));
    touch(path.join(repo, 'coverage', 'lcov.info'), lcovFor('packages/app/src/math.js'));
    touch(path.join(repo, 'artifacts', 'app.info'), lcovFor('src/math.js'));
    touch(path.join(repo, 'artifacts', 'elsewhere.info'), lcovFor(path.join(tmpRoot, 'other-checkout', 'src', 'math.js')));
    touch(path.join(pkg, 'coverage', 'other-only.info'), 'TN:\nSF:src/other.js\nDA:1,1\nend_of_record\n');
    touch(path.join(pkg, 'coverage', 'empty.info'), '');
  });

  afterAll(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('reports real coverage when run from the package directory', () => {
    const run = runCli(pkg, '--lcov', 'coverage/lcov.info', '--compare-branch', 'main', '--fail-under', '80');
    expect(run.stdout).toContain('packages/app/src/math.js');
    expect(run.stdout).toContain('Missing lines: 8, 9, 11');
    expect(run.stdout).toContain('Overall diff coverage: 40%');
    expect(run.stderr).toContain('Diff coverage 40% is below 80%');
    expect(run.stderr).not.toContain('⚠');
    expect(run.status).toBe(1);
  });

  it('reports real coverage when run from the repo root with the package lcov file', () => {
    const run = runCli(repo, '--lcov', 'packages/app/coverage/lcov.info', '--compare-branch', 'main', '--fail-under', '80', '-q');
    expect(run.stdout).toContain('Diff coverage: 40%');
    expect(run.status).toBe(1);
  });

  it('passes when the real coverage meets the threshold', () => {
    const run = runCli(pkg, '--lcov', 'coverage/lcov.info', '--compare-branch', 'main', '--fail-under', '40', '-q');
    expect(run.stdout).toContain('Diff coverage: 40%');
    expect(run.status).toBe(0);
  });

  it('still reads repo-root-relative lcov paths as before', () => {
    const fromRoot = runCli(repo, '--lcov', 'coverage/lcov.info', '--compare-branch', 'main', '-q');
    expect(fromRoot.stdout).toContain('Diff coverage: 40%');
    expect(fromRoot.stderr).toBe('');
    const fromPackage = runCli(pkg, '--lcov', '../../coverage/lcov.info', '--compare-branch', 'main', '-q');
    expect(fromPackage.stdout).toContain('Diff coverage: 40%');
    expect(fromPackage.stderr).toBe('');
  });

  it('warns, also with --quiet, when no lcov path can be found on disk', () => {
    // Package-relative paths in a file that is neither in the package nor run from it.
    const run = runCli(repo, '--lcov', 'artifacts/app.info', '--compare-branch', 'main', '-q');
    expect(run.stdout).toContain('Diff coverage: 100%');
    expect(run.stderr).toContain('None of the 1 file paths in artifacts/app.info exist in this checkout');
    expect(run.stderr).toContain('"src/math.js"');
    expect(run.stderr).toContain('--lcov-root');
    // Only the warning about the cause, not also the one about files no test imports.
    expect(run.stderr).not.toContain('no coverage data');
    expect(run.status).toBe(0);
  });

  it('warns when the lcov file has absolute paths from another checkout', () => {
    const run = runCli(repo, '--lcov', 'artifacts/elsewhere.info', '--compare-branch', 'main');
    expect(run.stdout).toContain('Overall diff coverage: 100%');
    expect(run.stderr).toContain('None of the 1 file paths in artifacts/elsewhere.info exist in this checkout');
  });

  it('warns about a changed source file that the lcov file has no data for, without the path warning', () => {
    const run = runCli(pkg, '--lcov', 'coverage/other-only.info', '--compare-branch', 'main');
    expect(run.stdout).toContain('Changed source files with no coverage data, not counted in the total');
    expect(run.stdout).toContain('Overall diff coverage: 100%');
    expect(run.stderr).toContain(
      '1 changed source file has no coverage data, so the diff coverage above leaves it out: packages/app/src/math.js'
    );
    expect(run.stderr).toContain('collectCoverageFrom (Jest) or coverage.include (Vitest)');
    expect(run.stderr).not.toContain('exist in this checkout');
    // Docs and config files are not listed: there is nothing in them to cover.
    expect(run.stdout + run.stderr).not.toMatch(/README|package\.json|vite\.config/);
    expect(run.status).toBe(0);
  });

  it('shows that warning with --quiet too', () => {
    const run = runCli(pkg, '--lcov', 'coverage/other-only.info', '--compare-branch', 'main', '-q');
    expect(run.stdout).toBe('Diff coverage: 100%\n');
    expect(run.stderr).toContain('leaves it out: packages/app/src/math.js');
  });

  it('does not show that warning with --strict, which counts the file as uncovered', () => {
    const run = runCli(pkg, '--lcov', 'coverage/other-only.info', '--compare-branch', 'main', '--strict', '-q');
    expect(run.stdout).toContain('Diff coverage: 0%');
    expect(run.stderr).toBe('');
  });

  it('does not count changed docs, JSON and config files with --strict', () => {
    // README.md, packages/app/package.json and packages/app/vite.config.js changed too.
    const run = runCli(pkg, '--lcov', 'coverage/lcov.info', '--compare-branch', 'main', '--strict');
    expect(run.stdout).toContain('Overall diff coverage: 40%');
    expect(run.stdout).not.toMatch(/README|package\.json|vite\.config/);
    expect(run.stderr).toBe('');
  });

  it('--include checks only the matching changed files', () => {
    const app = runCli(repo, '--lcov', 'coverage/lcov.info', '--compare-branch', 'main', '--include', 'packages/app/**', '-q');
    expect(app.stdout).toContain('Diff coverage: 40%');
    expect(app.stderr).toBe('');
    // This lcov file only covers packages/app, so nothing in packages/other can be measured.
    const none = runCli(repo, '--lcov', 'coverage/lcov.info', '--compare-branch', 'main', '--include', 'packages/other/**', '-q');
    expect(none.stdout).toContain('Diff coverage: 100%');
    expect(none.stderr).toContain(
      "None of the 1 file paths in coverage/lcov.info match the include patterns 'packages/other/**', " +
      'so the result above uses no coverage data.'
    );
    expect(none.stderr).toContain("e.g. --include 'packages/app/**'");
    expect(none.stderr).not.toContain('did you mean');
    expect(none.status).toBe(0);
  });

  it('--include from a package directory warns about patterns not written from the repo root', () => {
    const run = runCli(pkg, '--lcov', 'coverage/lcov.info', '--compare-branch', 'main', '--include', 'src/**', './lib/**', '--fail-under', '80', '-q');
    // Nothing is checked, so the threshold passes: the warning is the only sign.
    expect(run.stdout).toContain('Diff coverage: 100%');
    expect(run.stderr).toContain("match the include patterns 'src/**' './lib/**'");
    expect(run.stderr).toContain("did you mean --include 'packages/app/src/**' 'packages/app/lib/**'?");
    expect(run.status).toBe(0);
    const fromRoot = runCli(pkg, '--lcov', 'coverage/lcov.info', '--compare-branch', 'main', '--include', 'packages/app/**', '-q');
    expect(fromRoot.stdout).toContain('Diff coverage: 40%');
    expect(fromRoot.stderr).toBe('');
  });

  it('--include expands {a,b} alternatives', () => {
    const run = runCli(repo, '--lcov', 'coverage/lcov.info', '--compare-branch', 'main', '--include', 'packages/app/src/**/*.{js,jsx,ts,tsx}', '--fail-under', '80', '-q');
    expect(run.stdout).toContain('Diff coverage: 40%');
    expect(run.stderr).toContain('Diff coverage 40% is below 80%');
    expect(run.stderr).not.toContain('⚠');
    expect(run.status).toBe(1);
  });

  it('--include that matches nothing because of [ ] says that they match themselves', () => {
    const run = runCli(repo, '--lcov', 'coverage/lcov.info', '--compare-branch', 'main', '--include', 'packages/app/src/*.[jt]s', '-q');
    expect(run.stdout).toContain('Diff coverage: 100%');
    expect(run.stderr).toContain("match the include patterns 'packages/app/src/*.[jt]s'");
    expect(run.stderr).toContain('[ and ] match themselves');
    expect(run.stderr).not.toContain('written from the repo root');
  });

  it('--include replaces the include list from the config file', () => {
    const config = path.join(tmpRoot, 'include-config.json');
    fs.writeFileSync(config, JSON.stringify({ lcov: 'coverage/lcov.info', compareBranch: 'main', include: ['packages/other/**'], quiet: true }));
    expect(runCli(repo, '-c', config).stdout).toContain('Diff coverage: 100%');
    expect(runCli(repo, '-c', config, '--include', 'packages/app/**').stdout).toContain('Diff coverage: 40%');
  });

  it('reads a single pattern given as a string for include and exclude in the config file', () => {
    const config = path.join(tmpRoot, 'string-patterns.json');
    fs.writeFileSync(config, JSON.stringify({ lcov: 'coverage/lcov.info', compareBranch: 'main', include: 'packages/app/**', quiet: true }));
    const included = runCli(repo, '-c', config);
    expect(included.stdout).toContain('Diff coverage: 40%');
    expect(included.stderr).toBe('');
    // Up to 0.4.0 the string was split into single characters, each a pattern, so nothing was excluded (40%).
    fs.writeFileSync(config, JSON.stringify({ lcov: 'coverage/lcov.info', compareBranch: 'main', exclude: 'packages/app/**', quiet: true }));
    const excluded = runCli(repo, '-c', config);
    expect(excluded.stdout).toContain('Diff coverage: 100%');
    expect(excluded.stderr).toBe('');
  });

  it('rejects include or exclude in the config file that is not a list of patterns', () => {
    const config = path.join(tmpRoot, 'bad-patterns.json');
    fs.writeFileSync(config, JSON.stringify({ lcov: 'coverage/lcov.info', compareBranch: 'main', include: 5 }));
    const badInclude = runCli(repo, '-c', config);
    expect(badInclude.stderr).toContain('"include" in the config file must be a list of glob patterns');
    expect(badInclude.status).toBe(1);
    fs.writeFileSync(config, JSON.stringify({ lcov: 'coverage/lcov.info', compareBranch: 'main', exclude: ['dist/**', 1] }));
    const badExclude = runCli(repo, '-c', config);
    expect(badExclude.stderr).toContain('"exclude" in the config file must be a list of glob patterns');
    expect(badExclude.status).toBe(1);
  });

  it('rejects a config file that is not a JSON object, instead of crashing', () => {
    const config = path.join(tmpRoot, 'not-an-object.json');
    for (const content of ['null', '[]', '5']) {
      fs.writeFileSync(config, content);
      const run = runCli(repo, '-c', config, '--lcov', 'coverage/lcov.info', '--compare-branch', 'main');
      expect(run.stderr).toContain('❌ Could not parse config file: expected a JSON object');
      expect(run.stderr).not.toContain('TypeError');
      expect(run.status).toBe(1);
    }
  });

  it('warns that an empty lcov file has no coverage data, instead of blaming test imports', () => {
    const run = runCli(pkg, '--lcov', 'coverage/empty.info', '--compare-branch', 'main', '-q');
    expect(run.stdout).toBe('Diff coverage: 100%\n');
    expect(run.stderr).toContain(
      "coverage/empty.info has no coverage data, so the changed source file couldn't be measured and the result above is not meaningful."
    );
    expect(run.stderr).not.toContain('collectCoverageFrom');
    expect(run.status).toBe(0);
    // Also with --strict, where the result is 0% for the same reason.
    const strict = runCli(pkg, '--lcov', 'coverage/empty.info', '--compare-branch', 'main', '--strict', '-q');
    expect(strict.stdout).toContain('Diff coverage: 0%');
    expect(strict.stderr).toContain('coverage/empty.info has no coverage data');
    // And with --include, which then has nothing to match.
    const included = runCli(pkg, '--lcov', 'coverage/empty.info', '--compare-branch', 'main', '--include', 'packages/app/**', '-q');
    expect(included.stderr).toContain('coverage/empty.info has no coverage data');
    expect(included.stderr).not.toContain('include patterns');
  });

  it('warns that an empty lcov file has no coverage data when no changed file counts as source', () => {
    // Page.astro isn't a source file while no lcov file covers an .astro file, so it isn't counted,
    // even with --strict: the warning is the only sign that nothing was measured.
    const run = runCli(pkg, '--lcov', 'coverage/empty.info', '--compare-branch', 'main', '--include', '**/*.astro', '--strict', '--fail-under', '80', '-q');
    expect(run.stdout).toBe('Diff coverage: 100%\n');
    expect(run.stderr).toContain(
      'coverage/empty.info has no coverage data, so no changed file could be measured and the result above is not meaningful.'
    );
    expect(run.status).toBe(0);
  });

  it('warns that no lcov path exists in the checkout when no changed file counts as source', () => {
    const run = runCli(repo, '--lcov', 'artifacts/app.info', '--compare-branch', 'main', '--include', '**/*.astro', '-q');
    expect(run.stdout).toBe('Diff coverage: 100%\n');
    expect(run.stderr).toContain('None of the 1 file paths in artifacts/app.info exist in this checkout');
  });

  it('--lcov-root sets the directory explicitly', () => {
    const run = runCli(repo, '--lcov', 'artifacts/app.info', '--lcov-root', 'packages/app', '--compare-branch', 'main', '-q');
    expect(run.stdout).toContain('Diff coverage: 40%');
    expect(run.stderr).toBe('');
  });

  // Creating a symlink needs extra rights on Windows.
  it.skipIf(process.platform === 'win32')('--lcov-root may be given through a symlink', () => {
    const link = path.join(tmpRoot, 'link-to-app');
    fs.symlinkSync(pkg, link, 'dir');
    const run = runCli(repo, '--lcov', 'artifacts/app.info', '--lcov-root', link, '--compare-branch', 'main', '-q');
    expect(run.stdout).toContain('Diff coverage: 40%');
    expect(run.stderr).toBe('');
  });

  it('reads lcovRoot from the config file', () => {
    const config = path.join(tmpRoot, 'config.json');
    fs.writeFileSync(config, JSON.stringify({ lcov: 'artifacts/app.info', lcovRoot: 'packages/app', compareBranch: 'main', quiet: true }));
    const run = runCli(repo, '-c', config);
    expect(run.stdout).toContain('Diff coverage: 40%');
    expect(run.stderr).toBe('');
  });

  it('rejects an --lcov-root that is not a directory', () => {
    const run = runCli(repo, '--lcov', 'artifacts/app.info', '--lcov-root', 'no/such/dir', '--compare-branch', 'main');
    expect(run.stderr).toContain('--lcov-root is not a directory');
    expect(run.status).toBe(1);
  });
  // ── Options added in 0.6.0 ──────────────────────────────────────────────────

  it('adds up the coverage of several lcov files', () => {
    // The second file covers the lines the first one misses, as a second test run would.
    touch(path.join(pkg, 'coverage', 'rest.info'), 'TN:\nSF:src/math.js\nDA:8,1\nDA:9,1\nDA:11,1\nend_of_record\n');
    const run = runCli(pkg, '--lcov', 'coverage/lcov.info', 'coverage/rest.info', '--compare-branch', 'main', '--fail-under', '100', '-q');
    expect(run.stdout).toContain('Diff coverage: 100%');
    expect(run.status).toBe(0);

    // Each file gets its own lcov root: one written in the package, one at the repo root.
    const fromRoot = runCli(repo, '--lcov', 'packages/app/coverage/rest.info', 'coverage/lcov.info', '--compare-branch', 'main', '-q');
    expect(fromRoot.stdout).toContain('Diff coverage: 100%');
    expect(fromRoot.stderr).toBe('');

    const config = path.join(tmpRoot, 'multi.json');
    fs.writeFileSync(config, JSON.stringify({ lcov: ['coverage/lcov.info', 'coverage/rest.info'], compareBranch: 'main', quiet: true }));
    expect(runCli(pkg, '-c', config).stdout).toContain('Diff coverage: 100%');
  });

  it('warns about one of several lcov files that has no data', () => {
    const run = runCli(pkg, '--lcov', 'coverage/lcov.info', 'coverage/empty.info', '--compare-branch', 'main', '-q');
    expect(run.stdout).toContain('Diff coverage: 40%');
    expect(run.stderr).toContain('coverage/empty.info has no coverage data, so it adds nothing to the result.');
  });

  it('rejects an argument that no option takes, instead of ignoring it', () => {
    const run = runCli(pkg, '--lcov', 'coverage/lcov.info', '--compare-branch', 'main', 'stray');
    expect(run.stderr).toContain('too many arguments');
    expect(run.status).toBe(1);
  });

  it('compares --fail-under with the exact percentage', () => {
    // Lines 5 and 8 covered, 9 not: 66.67%, shown as 66%.
    touch(path.join(pkg, 'coverage', 'two-thirds.info'), 'TN:\nSF:src/math.js\nDA:5,1\nDA:8,1\nDA:9,0\nend_of_record\n');
    const pass = runCli(pkg, '--lcov', 'coverage/two-thirds.info', '--compare-branch', 'main', '--fail-under', '66.6', '-q');
    expect(pass.stdout).toContain('Diff coverage: 66%');
    expect(pass.status).toBe(0);

    const fail = runCli(pkg, '--lcov', 'coverage/two-thirds.info', '--compare-branch', 'main', '--fail-under', '66.7', '-q');
    expect(fail.stderr).toContain('Diff coverage 66.66% is below 66.7%');
    expect(fail.status).toBe(1);
  });

  it('fails --fail-under-branch when branch coverage on the changed lines is too low', () => {
    touch(path.join(pkg, 'coverage', 'branches.info'), 'TN:\nSF:src/math.js\nDA:8,1\nBRDA:8,0,0,1\nBRDA:8,0,1,0\nend_of_record\n');
    const fail = runCli(pkg, '--lcov', 'coverage/branches.info', '--compare-branch', 'main', '--fail-under-branch', '60', '-q');
    // --quiet prints one line, as in 0.5.0, so scripts that read it keep working.
    expect(fail.stdout).toBe('Diff coverage: 100%\n');
    expect(fail.stderr).toContain('Branch coverage 50% is below 60%');
    expect(fail.status).toBe(1);

    expect(runCli(pkg, '--lcov', 'coverage/branches.info', '--compare-branch', 'main', '--fail-under-branch', '50', '-q').status).toBe(0);
    // No branches on the changed lines: nothing to fail.
    expect(runCli(pkg, '--lcov', 'coverage/lcov.info', '--compare-branch', 'main', '--fail-under-branch', '90', '-q').status).toBe(0);
  });

  it('passes small changes with --minimum-change', () => {
    const run = runCli(pkg, '--lcov', 'coverage/lcov.info', '--compare-branch', 'main', '--fail-under', '80', '--minimum-change', '10');
    expect(run.stderr).toContain("Only 5 coverable lines changed, fewer than --minimum-change 10, so the thresholds don't apply.");
    expect(run.status).toBe(0);
    expect(runCli(pkg, '--lcov', 'coverage/lcov.info', '--compare-branch', 'main', '--fail-under', '80', '--minimum-change', '5', '-q').status).toBe(1);
  });

  it('reads the changed lines from --diff-file, or from stdin with -', () => {
    const diffText = spawnSync('git', ['diff', 'main'], { cwd: repo, encoding: 'utf8', env }).stdout;
    const diffPath = path.join(tmpRoot, 'changes.diff');
    fs.writeFileSync(diffPath, diffText);

    const fromFile = runCli(repo, '--lcov', 'coverage/lcov.info', '--diff-file', diffPath, '-q');
    expect(fromFile.stdout).toContain('Diff coverage: 40%');

    // With a report on stdout, the console report goes to stderr, so stdout is only the JSON.
    const fromStdin = runCliWith(repo, {}, diffText, '--lcov', 'coverage/lcov.info', '--diff-file', '-', '--format', 'json:-');
    expect(JSON.parse(fromStdin.stdout).diffName).toBe('diff from stdin');
    expect(fromStdin.stderr).toContain('Overall diff coverage: 40%');

    const ignored = runCli(repo, '--lcov', 'coverage/lcov.info', '--diff-file', diffPath, '--compare-branch', 'main', '-q');
    expect(ignored.stderr).toContain('--compare-branch has no effect with --diff-file');
  });

  it('writes a report to stdout with -, and the console report to stderr', () => {
    const run = runCli(pkg, '--lcov', 'coverage/lcov.info', '--compare-branch', 'main', '--format', 'markdown:-', '-q');
    expect(run.stdout).toContain('# Diff Coverage');
    expect(run.stdout).not.toContain('Diff coverage: 40%');
    expect(run.stderr).toBe('Diff coverage: 40%\n');
  });

  it('prints GitHub annotations next to the console report', () => {
    // Both on stdout, where the job log shows them together.
    const run = runCli(pkg, '--lcov', 'coverage/lcov.info', '--compare-branch', 'main', '--format', 'github-annotations', '-q');
    expect(run.stdout).toContain('::warning file=packages/app/src/math.js,line=8,endLine=9,title=Missing Coverage::Line 8-9 missing coverage');
    expect(run.stdout).toContain('Diff coverage: 40%');
  });

  it('shows the exact percentage in the failure message', () => {
    // 57 of 100 is 57%, though (57 / 100) * 10000 is 5699.999999999999.
    const lines = Array.from({ length: 100 }, (_, i) => `DA:${i + 1},${i < 57 ? 1 : 0}`);
    touch(path.join(repo, 'artifacts', 'hundred.info'), ['TN:', 'SF:hundred.js', ...lines, 'end_of_record', ''].join('\n'));
    const diff = ['diff --git a/hundred.js b/hundred.js', '--- a/hundred.js', '+++ b/hundred.js', '@@ -0,0 +1,100 @@',
      ...Array.from({ length: 100 }, (_, i) => `+x${i};`), ''].join('\n');
    touch(path.join(repo, 'artifacts', 'hundred.diff'), diff);
    const run = runCli(repo, '--lcov', 'artifacts/hundred.info', '--diff-file', 'artifacts/hundred.diff', '--fail-under', '57.5', '-q');
    expect(run.stdout).toBe('Diff coverage: 57%\n');
    expect(run.stderr).toContain('Diff coverage 57% is below 57.5%');
  });

  it('writes the whole report to a pipe when the run fails', () => {
    // A JSON report over 64 KB: process.exit(1) right after writing it cut it off on macOS.
    const n = 20000;
    touch(path.join(repo, 'artifacts', 'big.info'), ['TN:', 'SF:big.js', ...Array.from({ length: n }, (_, i) => `DA:${i + 1},0`), 'end_of_record', ''].join('\n'));
    touch(path.join(repo, 'artifacts', 'big.diff'), ['diff --git a/big.js b/big.js', '--- a/big.js', '+++ b/big.js', `@@ -0,0 +1,${n} @@`,
      ...Array.from({ length: n }, (_, i) => `+x${i};`), ''].join('\n'));
    const run = runCli(repo, '--lcov', 'artifacts/big.info', '--diff-file', 'artifacts/big.diff', '--format', 'json:-', '--fail-under', '80', '-q');
    expect(run.stdout.length).toBeGreaterThan(65536);
    expect(JSON.parse(run.stdout).srcStats['big.js'].violationLines).toHaveLength(n);
    expect(run.status).toBe(1);
  });

  it('rejects github-annotations together with another report on stdout', () => {
    const run = runCli(pkg, '--lcov', 'coverage/lcov.info', '--compare-branch', 'main', '--format', 'github-annotations,json:-');
    expect(run.stderr).toContain("--format github-annotations writes to stdout, so json:- can't write there too");
    expect(run.status).toBe(1);
  });

  it('stops when the config file found is not valid JSON, instead of dropping its threshold', () => {
    touch(path.join(pkg, '.diff-cover-js.json'), '{ "failUnder": 80, }');
    try {
      const run = runCli(pkg, '--lcov', 'coverage/lcov.info', '--compare-branch', 'main', '-q');
      expect(run.stderr).toContain('Could not parse config file');
      expect(run.status).toBe(1);
    } finally {
      fs.rmSync(path.join(pkg, '.diff-cover-js.json'));
    }
  });

  it('counts lines as 0.5.0 did with --legacy-line-counting or legacyLineCounting', () => {
    // Line 1 has only a function record: counted now, not with the flag.
    touch(path.join(repo, 'artifacts', 'fn.info'), 'TN:\nSF:fn.js\nFN:1,f\nFNDA:0,f\nDA:2,1\nend_of_record\n');
    touch(path.join(repo, 'artifacts', 'fn.diff'), 'diff --git a/fn.js b/fn.js\n--- a/fn.js\n+++ b/fn.js\n@@ -0,0 +1,2 @@\n+function f() {\n+  return 1;\n');
    const args = ['--lcov', 'artifacts/fn.info', '--diff-file', 'artifacts/fn.diff', '-q'];
    expect(runCli(repo, ...args).stdout).toBe('Diff coverage: 50%\n');
    expect(runCli(repo, ...args, '--legacy-line-counting').stdout).toBe('Diff coverage: 100%\n');
    touch(path.join(repo, 'artifacts', 'legacy.json'), '{ "legacyLineCounting": true }');
    expect(runCli(repo, ...args, '-c', 'artifacts/legacy.json').stdout).toBe('Diff coverage: 100%\n');
  });

  it('runs git when --compare-branch is given and diffFile comes from the config file', () => {
    touch(path.join(repo, 'artifacts', 'difffile.json'), '{ "diffFile": "artifacts/does-not-exist.diff" }');
    const run = runCli(repo, '--lcov', 'coverage/lcov.info', '--compare-branch', 'main', '-c', 'artifacts/difffile.json', '-q');
    expect(run.stdout).toBe('Diff coverage: 40%\n');
    expect(run.status).toBe(0);
    // Without the flag, the config file's diffFile is read.
    expect(runCli(repo, '--lcov', 'coverage/lcov.info', '-c', 'artifacts/difffile.json', '-q').stderr).toContain('Could not read the diff file');
  });

  it('rejects a hexadecimal threshold, which Number() would read as 80', () => {
    const run = runCli(pkg, '--lcov', 'coverage/lcov.info', '--compare-branch', 'main', '--fail-under', '0x50', '-q');
    expect(run.stderr).toContain('--fail-under must be a number');
    expect(run.status).toBe(1);
  });

  it('stops when the diff file is not a diff, instead of passing at 100%', () => {
    touch(path.join(repo, 'artifacts', 'not-a.diff'), 'fatal: bad revision\n');
    const run = runCli(repo, '--lcov', 'coverage/lcov.info', '--diff-file', 'artifacts/not-a.diff', '--fail-under', '90', '-q');
    expect(run.stderr).toContain('The diff file artifacts/not-a.diff is not a diff');
    expect(run.status).toBe(1);
  });

  it('passes an empty diff file, as git mode passes with no changes, but says so', () => {
    touch(path.join(repo, 'artifacts', 'empty.diff'), '\n');
    const run = runCli(repo, '--lcov', 'coverage/lcov.info', '--diff-file', 'artifacts/empty.diff', '--fail-under', '90', '-q');
    expect(run.stdout).toBe('Diff coverage: 100%\n');
    expect(run.stderr).toContain('The diff file artifacts/empty.diff is empty, so no lines changed');
    expect(run.status).toBe(0);

    const stdin = runCliWith(repo, {}, '', '--lcov', 'coverage/lcov.info', '--diff-file', '-', '-q');
    expect(stdin.stderr).toContain('The diff from stdin is empty');
    expect(stdin.status).toBe(0);
  });

  it('takes "diffFile": null in the config file as not set', () => {
    touch(path.join(repo, 'artifacts', 'null-difffile.json'), '{ "diffFile": null, "compareBranch": null }');
    const run = runCli(repo, '--lcov', 'coverage/lcov.info', '--compare-branch', 'main', '-c', 'artifacts/null-difffile.json', '-q');
    expect(run.stdout).toBe('Diff coverage: 40%\n');
    expect(run.status).toBe(0);
    const noFlag = runCli(repo, '--lcov', 'coverage/lcov.info', '-c', 'artifacts/null-difffile.json', '-q');
    expect(noFlag.stderr).not.toContain('Could not read the diff file');
  });

  it('lets a flag on the command line replace a wrong value in the config file, as 0.5.0 did', () => {
    touch(path.join(repo, 'artifacts', 'bad-values.json'), '{ "failUnder": "high", "include": 5 }');
    const base = ['--lcov', 'coverage/lcov.info', '--compare-branch', 'main', '-c', 'artifacts/bad-values.json', '-q'];

    const replaced = runCli(repo, ...base, '--fail-under', '30', '--include', 'packages/**');
    expect(replaced.stderr).toContain('"failUnder" in the config file must be a number, not "high". It is ignored: the command line gives this option.');
    expect(replaced.stdout).toBe('Diff coverage: 40%\n');
    expect(replaced.status).toBe(0);

    // Without the flags, the wrong values are used, so they stop the run.
    const notReplaced = runCli(repo, ...base);
    expect(notReplaced.stderr).toContain('❌ "failUnder" in the config file must be a number, not "high"');
    expect(notReplaced.status).toBe(1);

    // --exclude adds to the config file's list instead of replacing it, so a wrong list still stops the run.
    touch(path.join(repo, 'artifacts', 'bad-exclude.json'), '{ "exclude": 5 }');
    const excluded = runCli(repo, '--lcov', 'coverage/lcov.info', '--compare-branch', 'main', '-c', 'artifacts/bad-exclude.json', '--exclude', 'x/**', '-q');
    expect(excluded.status).toBe(1);
  });

  it('treats "lcov": "" in the config file as missing', () => {
    touch(path.join(repo, 'artifacts', 'empty-lcov.json'), '{ "lcov": "" }');
    const run = runCli(repo, '-c', 'artifacts/empty-lcov.json', '--compare-branch', 'main', '-q');
    expect(run.stderr).toContain('--lcov is required');
    expect(run.status).toBe(1);
  });

  it('says in the Markdown report that --minimum-change lifted the threshold', () => {
    const run = runCli(pkg, '--lcov', 'coverage/lcov.info', '--compare-branch', 'main', '--fail-under', '80', '--minimum-change', '10', '--format', 'markdown:-');
    expect(run.stdout).toContain("the 80% threshold doesn't apply");
    expect(run.status).toBe(0);
  });

  it('reads a threshold written with a % sign, as 0.5.0 did', () => {
    expect(runCli(pkg, '--lcov', 'coverage/lcov.info', '--compare-branch', 'main', '--fail-under', '80%', '-q').stderr)
      .toContain('Diff coverage 40% is below 80%');
    expect(runCli(pkg, '--lcov', 'coverage/lcov.info', '--compare-branch', 'main', '--fail-under', '40%', '-q').status).toBe(0);
    expect(runCli(pkg, '--lcov', 'coverage/lcov.info', '--compare-branch', 'main', '--fail-under', 'high', '-q').stderr)
      .toContain('--fail-under must be a number');
  });

  it('rejects an unknown --format name', () => {
    const run = runCli(pkg, '--lcov', 'coverage/lcov.info', '--compare-branch', 'main', '--format', 'md');
    expect(run.stderr).toContain('Unknown --format name "md"');
    expect(run.status).toBe(1);
  });

  it('warns about an unknown key in the config file and stops on a value of the wrong type', () => {
    const config = path.join(tmpRoot, 'typo.json');
    fs.writeFileSync(config, JSON.stringify({ lcov: 'coverage/lcov.info', compareBranch: 'main', fail_under: 90, quiet: true }));
    const typo = runCli(pkg, '-c', config);
    expect(typo.stderr).toContain('Unknown key "fail_under" in the config file is ignored: did you mean "failUnder"?');
    expect(typo.status).toBe(0);

    fs.writeFileSync(config, JSON.stringify({ lcov: 'coverage/lcov.info', compareBranch: 'main', strict: 'true' }));
    const wrongType = runCli(pkg, '-c', config);
    expect(wrongType.stderr).toContain('"strict" in the config file must be true or false');
    expect(wrongType.status).toBe(1);
  });

  it('compares with origin/main, or the pull request base on GitHub Actions, when no --compare-branch is given', () => {
    const missing = runCli(pkg, '--lcov', 'coverage/lcov.info', '-q');
    expect(missing.stderr).toContain('Could not resolve "origin/main"');
    expect(missing.stderr).toContain('No --compare-branch was given, so diff-cover-js compared with origin/main.');
    expect(missing.status).toBe(1);

    const onActions = runCliWith(pkg, { GITHUB_BASE_REF: 'release' }, undefined, '--lcov', 'coverage/lcov.info', '-q');
    expect(onActions.stderr).toContain('Could not resolve "origin/release"');

    git('update-ref', 'refs/remotes/origin/main', 'main');
    try {
      expect(runCli(pkg, '--lcov', 'coverage/lcov.info', '-q').stdout).toContain('Diff coverage: 40%');
    } finally {
      git('update-ref', '-d', 'refs/remotes/origin/main');
    }
  });

  it('mentions --strict in the warning that the result is not meaningful', () => {
    const run = runCli(pkg, '--lcov', 'coverage/empty.info', '--compare-branch', 'main', '-q');
    expect(run.stderr).toContain('Pass --strict to make a run like this fail --fail-under');
    expect(runCli(pkg, '--lcov', 'coverage/empty.info', '--compare-branch', 'main', '--strict', '-q').stderr).not.toContain('Pass --strict');
  });

  it('blames a changed file that --include selects but no test covers, not the patterns', () => {
    const run = runCli(repo, '--lcov', 'packages/app/coverage/other-only.info', '--compare-branch', 'main', '--include', 'packages/app/src/math.js', '-q');
    expect(run.stderr).not.toContain('include patterns');
    expect(run.stderr).toContain('packages/app/src/math.js');
  });
});
