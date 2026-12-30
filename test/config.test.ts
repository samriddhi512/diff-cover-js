import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig, parseConfig } from '../src/config';

describe('parseConfig', () => {
  it('returns the options in a JSON object', () => {
    expect(parseConfig('{ "lcov": "coverage/lcov.info", "strict": true }')).toEqual({ lcov: 'coverage/lcov.info', strict: true });
  });

  it('throws when the JSON is not an object', () => {
    for (const text of ['null', '[]', '5', '"lcov.info"', 'true']) {
      expect(() => parseConfig(text)).toThrow('expected a JSON object');
    }
  });

  it('reads a file that starts with a byte order mark, as Windows PowerShell 5.1 writes it', () => {
    expect(parseConfig('\uFEFF{ "failUnder": 80 }')).toEqual({ failUnder: 80 });
  });

  it('throws when the text is not JSON', () => {
    expect(() => parseConfig('{ lcov: ')).toThrow(SyntaxError);
  });
});

describe('loadConfig', () => {
  let dir: string | undefined;

  afterEach(() => {
    vi.restoreAllMocks();
    if (dir !== undefined) fs.rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it('throws when the file found is not a JSON object, so its thresholds are never dropped', () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'diff-cover-js-config-'));
    fs.writeFileSync(path.join(dir, '.diff-cover-js.json'), 'null');
    expect(() => loadConfig(dir)).toThrow(/Could not parse config file .*\.diff-cover-js\.json: expected a JSON object/);

    fs.writeFileSync(path.join(dir, '.diff-cover-js.json'), '{ "failUnder": 80, }');
    expect(() => loadConfig(dir)).toThrow('Could not parse config file');
  });
});
