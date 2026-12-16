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

  it('warns and uses no config when the file found is not a JSON object', () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'diff-cover-js-config-'));
    fs.writeFileSync(path.join(dir, '.diff-cover-js.json'), 'null');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    expect(loadConfig(dir)).toEqual({});
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('expected a JSON object'));
  });
});
