import * as os from 'os';
import { join } from 'path';
import { findNxPackagePath } from './find-nx-package-path';

import * as fs from '@nx-console/shared-file-system';
jest.mock(
  '@nx-console/shared-file-system',
  (): Partial<typeof fs> => ({
    fileExists: jest.fn(),
  }),
);

import * as workspaceDependencies from './workspace-dependencies';
jest.mock(
  './workspace-dependencies',
  (): Partial<typeof workspaceDependencies> => ({
    workspaceDependencyPath: jest.fn((_workspacePath, dependency) =>
      Promise.resolve(
        dependency === 'nx'
          ? join('/workspace', 'node_modules', 'nx')
          : undefined,
      ),
    ),
  }),
);

jest.mock('os', () => ({
  ...jest.requireActual('os'),
  platform: jest.fn(() => 'darwin'),
}));

const nxPath = join('/workspace', 'node_modules', 'nx');

function existingFiles(...files: string[]) {
  jest
    .mocked(fs.fileExists)
    .mockImplementation((path) => Promise.resolve(files.includes(path)));
}

describe('findNxPackagePath', () => {
  afterEach(() => {
    jest.mocked(os.platform).mockReturnValue('darwin');
  });

  it.each(['darwin', 'win32'] as const)(
    'finds bin/nx.js in the pre-22.7 layout on %s',
    async (platform) => {
      jest.mocked(os.platform).mockReturnValue(platform);
      existingFiles(join(nxPath, 'bin', 'nx.js'));

      expect(await findNxPackagePath('/workspace', 'bin/nx.js')).toEqual(
        join(nxPath, 'bin', 'nx.js'),
      );
    },
  );

  it.each(['darwin', 'win32'] as const)(
    'falls back to dist/bin/nx.js for Nx 22.7+ on %s',
    async (platform) => {
      jest.mocked(os.platform).mockReturnValue(platform);
      existingFiles(join(nxPath, 'dist', 'bin', 'nx.js'));

      expect(await findNxPackagePath('/workspace', 'bin/nx.js')).toEqual(
        join(nxPath, 'dist', 'bin', 'nx.js'),
      );
    },
  );

  it('falls back to dist/src/... on Windows when callers pass forward-slash paths', async () => {
    jest.mocked(os.platform).mockReturnValue('win32');
    existingFiles(join(nxPath, 'dist', 'src', 'core', 'graph', 'main.js'));

    expect(
      await findNxPackagePath('/workspace', 'src/core/graph/main.js'),
    ).toEqual(join(nxPath, 'dist', 'src', 'core', 'graph', 'main.js'));
  });

  it('does not add a dist/ variant for other paths', async () => {
    existingFiles(join(nxPath, 'dist', 'package.json'));

    expect(
      await findNxPackagePath('/workspace', 'package.json'),
    ).toBeUndefined();
  });
});
