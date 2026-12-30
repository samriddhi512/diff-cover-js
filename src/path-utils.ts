import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';

// Module-level cache — findRepoRoot() is called once per toRepoRelativePath() call,
// which happens for every LCOV entry. Cache avoids spawning hundreds of subprocesses.
let _repoRoot: string | null = null;
const _repoRootByDir = new Map<string, string>();

export function clearRepoRootCache (): void {
  _repoRoot = null;
  _repoRootByDir.clear();
}

/**
 * The root of the git repository that contains `cwd` (default: the current directory), or `cwd`
 * itself outside a repository. Cached: without `cwd`, the first answer is kept even if the process
 * changes directory later.
 */
export function findRepoRoot (cwd?: string): string {
  if (cwd === undefined && _repoRoot !== null) return _repoRoot;
  const dir = cwd === undefined ? process.cwd() : path.resolve(cwd);
  if (cwd !== undefined) {
    const cached = _repoRootByDir.get(dir);
    if (cached !== undefined) return cached;
  }

  const proc = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd: dir, encoding: 'utf8' });
  const root = proc.status === 0 && proc.stdout ? proc.stdout.trim() : dir;

  if (cwd === undefined) _repoRoot = root;
  else _repoRootByDir.set(dir, root);
  return root;
}

function realPathOrSelf (p: string): string {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return p;
  }
}

/** Whether a path.relative() result points outside the directory it was taken from. */
function isOutside (rel: string): boolean {
  return rel === '..' || rel.startsWith('../') || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
}

/**
 * Normalize a raw unified-diff path ("a/src/foo.ts", "b/src/foo.ts") to a relative posix form.
 * Strips one a/ or b/ prefix, then applies toRepoRelativePath.
 *
 * Only use this on paths that still carry a diff prefix. Paths from parse-diff, git ls-files
 * and lcov have none, and a real top-level directory named a/ or b/ would be stripped by mistake
 * ("b/foo.ts" → "foo.ts"); use toRepoRelativePath for those.
 */
export function normalizePath (filePath: string, repoRoot?: string): string {
  // Strip a/ or b/ prefix from unified diff paths
  const p = /^[ab]\//.test(filePath) ? filePath.slice(2) : filePath;
  return toRepoRelativePath(p, repoRoot);
}

/**
 * Normalize a file path (e.g. an lcov SF: path) to a consistent repo-relative posix form.
 * Handles:
 *   - absolute paths          ("/vd/src/foo.ts" → "src/foo.ts")
 *   - leading ./              ("./src/foo.ts"  → "src/foo.ts")
 *   - Windows backslashes     ("src\\foo.ts"   → "src/foo.ts")
 */
export function toRepoRelativePath (filePath: string, repoRoot?: string): string {
  let p = filePath;

  // Strip absolute path to relative
  if (path.isAbsolute(p)) {
    const root = repoRoot ?? findRepoRoot();
    let rel = path.relative(root, p);
    if (isOutside(rel)) {
      // The same directory spelled two ways: through a symlink (/tmp and /private/tmp on macOS),
      // or with a Windows 8.3 short name. git reports the root in canonical form.
      const canonical = path.relative(realPathOrSelf(root), realPathOrSelf(p));
      if (!isOutside(canonical)) rel = canonical;
    }
    p = rel;
  }

  // Strip leading ./
  if (p.startsWith('./')) {
    p = p.slice(2);
  }

  // Normalize Windows backslashes to forward slashes
  p = p.replace(/\\/g, '/');

  return p;
}
