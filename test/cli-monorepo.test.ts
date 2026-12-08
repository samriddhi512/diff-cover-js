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
    git('add', '-A');
    git('commit', '-q', '-m', 'feature');

    // Coverage files (all ignored by git).
    touch(path.join(pkg, 'coverage', 'lcov.info'), lcovFor('src/math.js'));
    touch(path.join(repo, 'coverage', 'lcov.info'), lcovFor('packages/app/src/math.js'));
    touch(path.join(repo, 'artifacts', 'app.info'), lcovFor('src/math.js'));
    touch(path.join(repo, 'artifacts', 'elsewhere.info'), lcovFor(path.join(tmpRoot, 'other-checkout', 'src', 'math.js')));
    touch(path.join(pkg, 'coverage', 'other-only.info'), 'TN:\nSF:src/other.js\nDA:1,1\nend_of_record\n');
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
    expect(run.status).toBe(0);
  });

  it('warns when the lcov file has absolute paths from another checkout', () => {
    const run = runCli(repo, '--lcov', 'artifacts/elsewhere.info', '--compare-branch', 'main');
    expect(run.stdout).toContain('Overall diff coverage: 100%');
    expect(run.stderr).toContain('None of the 1 file paths in artifacts/elsewhere.info exist in this checkout');
  });

  it('does not warn when the lcov paths exist but the changed file is simply not in the lcov file', () => {
    const run = runCli(pkg, '--lcov', 'coverage/other-only.info', '--compare-branch', 'main');
    expect(run.stdout).toContain('Changed files not collected for coverage');
    expect(run.stdout).toContain('Overall diff coverage: 100%');
    expect(run.stderr).toBe('');
    expect(run.status).toBe(0);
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
