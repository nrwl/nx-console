const assert = require('node:assert/strict');
const { npath, xfs } = require('@yarnpkg/fslib');
const { ZipFS } = require('@yarnpkg/libzip');
const { mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');

// Inside dist, Node can resolve missing dependencies from the repo's node_modules.
const vsix = new ZipFS(
  npath.toPortablePath(resolve('dist/apps/vscode/nx-console.vsix')),
  { readOnly: true },
);
const dir = mkdtempSync(join(tmpdir(), 'nx-console-vsix-'));
try {
  xfs.copySync(npath.toPortablePath(dir), '/extension', { baseFs: vsix });
  // The extension host supplies vscode, including base classes used at load time.
  writeFileSync(
    join(dir, 'node_modules/vscode.js'),
    'module.exports = new Proxy({}, { get: () => class {} });',
  );
  const extension = require(dir);
  assert.equal(typeof extension.activate, 'function');
} finally {
  vsix.discardAndClose();
  rmSync(dir, { recursive: true, force: true });
}
