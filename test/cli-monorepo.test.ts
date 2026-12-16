import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// Each test starts a node process running the CLI from source.
vi.setConfig({ testTimeout: 30_000 });

function touch (file: string, content = ''): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

// ── CLI, end to end ───────────────────────────────────────────────────────────

describe('CLI in a monorepo package', () => {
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
    const proc = spawnSync(process.execPath, ['-r', tsNodeRegister, cliPath, ...args], { cwd, encoding: 'utf8', env });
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
});
