const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

// Inside dist, Node can resolve missing dependencies from the repo's node_modules.
const dir = mkdtempSync(join(tmpdir(), 'nx-console-vsix-'));
try {
  execFileSync('unzip', ['-q', 'dist/apps/vscode/nx-console.vsix', '-d', dir]);
  // The extension host supplies vscode, including base classes used at load time.
  writeFileSync(
    join(dir, 'extension/node_modules/vscode.js'),
    'module.exports = new Proxy({}, { get: () => class {} });',
  );
  const extension = require(join(dir, 'extension'));
  assert.equal(typeof extension.activate, 'function');
} finally {
  rmSync(dir, { recursive: true, force: true });
}
