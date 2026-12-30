import fs from 'fs';
import path from 'path';

export interface DiffCoverConfig {
  /** One lcov file, or several whose coverage is added together (same as --lcov) */
  lcov?: string | string[];
  /** Directory that relative paths in the lcov file start from (same as --lcov-root) */
  lcovRoot?: string;
  compareBranch?: string;
  failUnder?: number;
  /** Fail when branch coverage on the changed lines is below this percentage (same as --fail-under-branch) */
  failUnderBranch?: number;
  /** Pass the threshold checks when fewer coverable lines changed (same as --minimum-change) */
  minimumChange?: number;
  /** Only check changed files that match these globs (same as --include, which replaces this list) */
  include?: string[];
  exclude?: string[];
  strict?: boolean;
  quiet?: boolean;
  diffRangeNotation?: '...' | '..';
  /** Read the changed lines from this diff file instead of running git (same as --diff-file) */
  diffFile?: string;
  format?: string | string[];
  noDefaultExcludes?: boolean;
  /** Count lines as 0.5.0 did (same as --legacy-line-counting) */
  legacyLineCounting?: boolean;
  /** Exclude staged changes (same as --ignore-staged) */
  ignoreStaged?: boolean;
  /** Exclude unstaged changes (same as --ignore-unstaged) */
  ignoreUnstaged?: boolean;
  /** Count untracked files, every line as added (same as --include-untracked) */
  includeUntracked?: boolean;
  /** Ignore whitespace-only changes (same as --ignore-whitespace) */
  ignoreWhitespace?: boolean;
}

type ValueKind = 'string' | 'strings' | 'number' | 'boolean' | 'notation';

/** Every key the config file can have, and the kind of value it takes. */
const CONFIG_KEYS: Record<keyof DiffCoverConfig, ValueKind> = {
  lcov: 'strings',
  lcovRoot: 'string',
  compareBranch: 'string',
  failUnder: 'number',
  failUnderBranch: 'number',
  minimumChange: 'number',
  include: 'strings',
  exclude: 'strings',
  strict: 'boolean',
  quiet: 'boolean',
  diffRangeNotation: 'notation',
  diffFile: 'string',
  format: 'strings',
  noDefaultExcludes: 'boolean',
  legacyLineCounting: 'boolean',
  ignoreStaged: 'boolean',
  ignoreUnstaged: 'boolean',
  includeUntracked: 'boolean',
  ignoreWhitespace: 'boolean',
};

const KIND_TEXT: Record<ValueKind, string> = {
  string: 'a string',
  strings: 'a string or a list of strings',
  number: 'a number',
  boolean: 'true or false',
  notation: '"..." or ".."',
};

/**
 * A number from the command line or the config file: 80, "80", "80.5" or "80%" (0.5.0 read a
 * trailing % with parseFloat, so CI steps written as --fail-under 80% keep working).
 * undefined when it isn't one. Only decimal numbers: Number() would also read "0x50" as 80.
 */
export function parseNumberValue (value: unknown): number | undefined {
  if (typeof value === 'number') return isFinite(value) ? value : undefined;
  if (typeof value !== 'string') return undefined;
  const text = value.trim().replace(/%$/, '').trim();
  if (!/^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/.test(text)) return undefined;
  const n = Number(text);
  return isFinite(n) ? n : undefined;
}

function hasKind (value: unknown, kind: ValueKind): boolean {
  switch (kind) {
    case 'string': return typeof value === 'string';
    case 'strings': return typeof value === 'string' || (Array.isArray(value) && value.every(v => typeof v === 'string'));
    // A number written as a string ("80", "80%") has always been accepted.
    case 'number': return parseNumberValue(value) !== undefined;
    case 'boolean': return typeof value === 'boolean';
    case 'notation': return value === '...' || value === '..';
  }
}

/** The known key that `key` was probably meant to be: fail_under, FailUnder → failUnder. */
function suggestKey (key: string): string | undefined {
  const plain = key.replace(/[-_]/g, '').toLowerCase();
  return Object.keys(CONFIG_KEYS).find(k => k.toLowerCase() === plain);
}

export interface ConfigProblems {
  /** Keys diff-cover-js doesn't know. They are ignored, so a misspelled one turns its setting off. */
  warnings: string[];
  /** Values of the wrong type. */
  errors: string[];
}

/**
 * Check a parsed config file: unknown keys (often a snake_case name from Python diff-cover's
 * pyproject.toml, such as fail_under) and values of the wrong type, such as "strict": "true".
 * Both used to be ignored silently, which could turn a check off without notice.
 *
 * `replaced` lists the keys whose flag was given on the command line, which wins over the file:
 * a wrong value for one of them isn't used, so it's a warning, not an error.
 */
export function checkConfig (config: DiffCoverConfig, replaced: ReadonlySet<string> = new Set()): ConfigProblems {
  const warnings: string[] = [];
  const errors: string[] = [];
  for (const [key, value] of Object.entries(config)) {
    const kind = CONFIG_KEYS[key as keyof DiffCoverConfig];
    if (kind === undefined) {
      const suggestion = suggestKey(key);
      warnings.push(`Unknown key "${key}" in the config file is ignored${suggestion ? `: did you mean "${suggestion}"?` : '.'}`);
    } else if (value !== null && value !== undefined && !hasKind(value, kind)) {
      const expected = key === 'include' || key === 'exclude'
        ? 'a list of glob patterns, e.g. ["packages/app/**"]'
        : KIND_TEXT[kind];
      const problem = `"${key}" in the config file must be ${expected}, not ${JSON.stringify(value)}`;
      if (replaced.has(key)) warnings.push(`${problem}. It is ignored: the command line gives this option.`);
      else errors.push(problem);
    }
  }
  return { warnings, errors };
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
  // Windows PowerShell 5.1 starts a file written with -Encoding UTF8 with a byte order mark.
  const value: unknown = JSON.parse(text.replace(/^\uFEFF/, ''));
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('expected a JSON object, e.g. { "lcov": "coverage/lcov.info" }');
  }
  return value as DiffCoverConfig;
}

/**
 * Load config from the first matching file found, searching upward from cwd.
 * Mirrors diff-cover's config_parser.py — CLI args always override config file values.
 * Throws when the file found isn't a JSON object. Up to 0.5.0 it warned and returned {}, which
 * dropped the file's thresholds, so CI passed whatever the coverage.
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
          throw new Error(`Could not parse config file ${filePath}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }

    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  return {};
}
