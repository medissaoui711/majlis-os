import { readdirSync } from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

const root = path.resolve(process.cwd(), 'server');

function sourceFiles(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(fullPath);
    return entry.isFile() && entry.name.endsWith('.mjs') ? [fullPath] : [];
  });
}

describe('server JavaScript syntax', () => {
  for (const file of sourceFiles(root)) {
    it(`parses ${path.relative(process.cwd(), file)}`, () => {
      const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
      expect(result.status, result.stderr || result.stdout).toBe(0);
    });
  }
});
