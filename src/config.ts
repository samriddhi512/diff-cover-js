import fs from 'fs';
import path from 'path';

export interface DiffCoverConfig {
  lcov?: string;
  /** Directory that relative paths in the lcov file start from (same as --lcov-root) */
  lcovRoot?: string;
  compareBranch?: string;
  failUnder?: number;
  /** Only check changed files that match these globs (same as --include, which replaces this list) */
  include?: string[];
  exclude?: string[];
  strict?: boolean;
  quiet?: boolean;
  diffRangeNotation?: '...' | '..';
  format?: string;
  noDefaultExcludes?: boolean;
  /** Exclude staged changes (same as --ignore-staged) */
  ignoreStaged?: boolean;
  /** Exclude unstaged changes (same as --ignore-unstaged) */
  ignoreUnstaged?: boolean;
  /** Count untracked files, every line as added (same as --include-untracked) */
  includeUntracked?: boolean;
}

const CONFIG_FILE_NAMES = [
  '.diff-cover-js.json',
  'diff-cover-js.json',
];

/**
 * Parse the text of a config file. Throws when it isn't JSON, or isn't a JSON object: `null`, a
 * list or a number would otherwise crash the CLI later, when it reads the options.
 */
export function parseConfig (text: string): DiffCoverConfig {
  const value: unknown = JSON.parse(text);
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('expected a JSON object, e.g. { "lcov": "coverage/lcov.info" }');
  }
  return value as DiffCoverConfig;
}

/**
 * Load config from the first matching file found, searching upward from cwd.
 * Mirrors diff-cover's config_parser.py — CLI args always override config file values.
 */
export function loadConfig (startDir = process.cwd()): DiffCoverConfig {
  let dir = startDir;

  while (true) {
    for (const name of CONFIG_FILE_NAMES) {
      const filePath = path.join(dir, name);
      if (fs.existsSync(filePath)) {
        try {
          return parseConfig(fs.readFileSync(filePath, 'utf8'));
        } catch (err) {
          console.warn(
            `⚠  Could not parse config file ${filePath}: ${err instanceof Error ? err.message : String(err)}`
          );
          return {};
        }
      }
    }

    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  return {};
}
