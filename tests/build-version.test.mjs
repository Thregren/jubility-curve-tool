import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createDistDir, readVersion, validateVersion } from '../scripts/build-version.mjs';

test('version numbers are safe for filenames and bundle metadata', () => {
  const root = path.dirname(import.meta.dirname);
  assert.equal(validateVersion(readVersion(root)), readVersion(root));
  assert.equal(validateVersion('1.2.3'), '1.2.3');
  for (const invalid of ['', undefined, 'v1.2.3', '1.02.3', '1.100.3', '1.2.3-rc.1', '../1.2.3']) {
    assert.throws(() => validateVersion(invalid), /版本号/);
  }
});

test('same-second builds get distinct versioned output directories', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yyj-test-dist-'));
  const stamp = new Date(2026, 11, 8, 11, 22, 33);
  try {
    assert.equal(path.basename(createDistDir(root, '1.2.3', stamp)), '2026-12-08_11-22-33-v1.2.3');
    assert.equal(path.basename(createDistDir(root, '1.2.3', stamp)), '2026-12-08_11-22-33-v1.2.3-2');
  } finally {
    for (const name of fs.readdirSync(root)) fs.rmdirSync(path.join(root, name));
    fs.rmdirSync(root);
  }
});
