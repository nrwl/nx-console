import { HttpError } from '@nx-console/shared-utils';
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os, { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nxCloudAuthHeaders } from './nx-cloud-auth-headers';
import { getNxCloudTerminalOutput } from './get-nx-cloud-terminal-output';
import { execSync } from 'child_process';
import { getRecentCIPEData } from './get-recent-cipe-data';
import { nxCloudRequest } from './nx-cloud-request';

jest.mock('child_process', () => ({ execSync: jest.fn() }));
jest.mock('./is-nx-cloud-used', () => ({
  isNxCloudUsed: jest.fn().mockResolvedValue(true),
}));
jest.mock('./cloud-ids', () => ({
  getNxCloudUrl: jest.fn().mockResolvedValue('https://cloud.nx.app'),
}));
jest.mock('./nx-cloud-auth-headers', () => ({
  nxCloudAuthHeaders: jest.fn().mockResolvedValue({}),
}));
jest.mock('./nx-cloud-request', () => ({ nxCloudRequest: jest.fn() }));

const mockedExecSync = jest.mocked(execSync);
const mockedNxCloudRequest = jest.mocked(nxCloudRequest);

describe('getRecentCIPEData', () => {
  const logger = { log: jest.fn(), debug: jest.fn() };

  beforeEach(() => {
    mockedExecSync.mockImplementation((command) => {
      if (command === 'git config user.email') {
        return Buffer.from('me@example.com');
      }
      if (String(command).startsWith('git for-each-ref')) {
        return Buffer.from(
          `refs/heads/recent-branch - ${new Date().toISOString()} - <me@example.com>\n`,
        );
      }
      throw new Error('no upstream HEAD');
    });
    mockedNxCloudRequest.mockReset();
    mockedNxCloudRequest.mockResolvedValue({
      responseText: JSON.stringify({ ciPipelineExecutions: [] }),
    } as any);
  });

  function requestedBranches(): string[] {
    return JSON.parse(mockedNxCloudRequest.mock.calls[0][1].data as string)
      .branches;
  }

  it('requests recently committed branches along with the explicit branch', async () => {
    await getRecentCIPEData('/workspace', logger, { branch: '123' });

    expect(requestedBranches()).toEqual(['recent-branch', '123']);
  });

  it('requests only the explicit branch when recent branches are excluded', async () => {
    await getRecentCIPEData('/workspace', logger, {
      branch: '123',
      includeRecentBranches: false,
    });

    expect(requestedBranches()).toEqual(['123']);
  });
});

describe('workspace access refusals', () => {
  const logger = { log: jest.fn() };
  const prefix =
    "Your Nx Cloud account doesn't have access to this workspace, so CI status is paused.";
  const suffix = 'To switch accounts, run nx logout, then nx login.';
  const advice = 'Ask an organization admin for access.';
  const message = `${prefix} ${advice} ${suffix}`;
  const body = JSON.stringify({
    error: 'Forbidden',
    code: 'USER_TOKEN_NO_WORKSPACE_ACCESS',
    message: `Token refused.\n${advice}`,
  });
  const refusal = new HttpError(403, body, {});
  const poll = (workspace = '/denied') =>
    getRecentCIPEData(workspace, logger, { poll: 'auto' });
  const refresh = () =>
    getRecentCIPEData('/denied', logger, { poll: 'refresh' });
  const output = () =>
    getNxCloudTerminalOutput(
      { runId: 'run', taskId: 'build' },
      '/denied',
      logger,
    );
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'cipe-access-'));
    jest.spyOn(os, 'homedir').mockReturnValue(home);
    mockedNxCloudRequest.mockReset().mockRejectedValue(refusal);
    jest.mocked(nxCloudAuthHeaders).mockResolvedValue({});
  });
  afterEach(() => {
    jest.restoreAllMocks();
    rmSync(home, { recursive: true, force: true });
  });

  it.each([
    [advice, advice],
    [
      'This workspace requires access to its repository.',
      'This workspace requires repository access. Ask the repository owner for access.',
    ],
    [
      "Your organization doesn't accept the access you have. Ask an organization admin for suitable access.",
      "Your organization doesn't accept the access you have. Ask an organization admin for suitable access.",
    ],
    ['Contact your team lead.', 'Contact your team lead.'],
    ['', advice],
    [undefined, advice],
  ])(
    'explains the refusal for reason %s in the editor and MCP',
    async (reason, expected) => {
      mockedNxCloudRequest.mockRejectedValue(
        new HttpError(
          403,
          JSON.stringify({
            code: 'USER_TOKEN_NO_WORKSPACE_ACCESS',
            message:
              reason === undefined
                ? undefined
                : `Different introduction.\r\n${reason}`,
          }),
          {},
        ),
      );
      const text = `${prefix} ${expected} ${suffix}`;
      expect((await poll()).error).toMatchObject({
        message: text,
        notify: true,
      });
      expect(await output()).toEqual({ error: text });
    },
  );

  it('gives feedback on Check again while automatic polls stay quiet', async () => {
    expect((await poll()).error).toEqual({
      type: 'accessDenied',
      message,
      notify: true,
    });
    expect((await poll()).error?.notify).toBe(false);
    expect(await output()).toEqual({ error: message });
    expect(mockedNxCloudRequest).toHaveBeenCalledTimes(1);
    expect((await refresh()).error).toMatchObject({ message, notify: true });
    expect((await poll()).error?.notify).toBe(false);
    expect(mockedNxCloudRequest).toHaveBeenCalledTimes(2);
    expect((await poll('/other')).error?.notify).toBe(true);
    expect(mockedNxCloudRequest).toHaveBeenCalledTimes(3);
  });

  it('keeps the warning for the editor if MCP encountered the refusal first', async () => {
    await output();
    expect((await poll()).error?.notify).toBe(true);
    expect((await poll()).error?.notify).toBe(false);
    expect(mockedNxCloudRequest).toHaveBeenCalledTimes(1);
  });

  it('retries when the checkout connects to a different workspace', async () => {
    await poll();
    jest
      .mocked(nxCloudAuthHeaders)
      .mockResolvedValue({ 'Nx-Cloud-Id': 'new-id' });
    expect((await poll()).error?.notify).toBe(true);
    expect(mockedNxCloudRequest).toHaveBeenCalledTimes(2);
  });

  it('resumes polling with new credentials and lets refresh retry unchanged credentials', async () => {
    const config = join(home, '.nxcloud.ini');
    writeFileSync(config, '[https://cloud.nx.app]');
    utimesSync(config, 100, 100);
    await poll();
    utimesSync(config, 200, 200);
    expect((await poll()).error?.notify).toBe(true);
    mockedNxCloudRequest.mockResolvedValueOnce({
      status: 200,
      headers: {},
      responseText: '{"ciPipelineExecutions":[]}',
    });
    expect((await refresh()).info).toEqual([]);
    await output();
    expect(mockedNxCloudRequest).toHaveBeenLastCalledWith(
      'TERMINAL_OUTPUT',
      expect.anything(),
    );
    expect(mockedNxCloudRequest).toHaveBeenCalledTimes(4);
  });

  it.each([
    [new HttpError(401, body, {}), 'authentication'],
    [new HttpError(500, body, {}), 'other'],
    [new HttpError(403, 'Forbidden', {}), 'other'],
    [new HttpError(403, '{"code":"OTHER","message":"Forbidden"}', {}), 'other'],
    [new Error('timeout'), 'network'],
  ])('continues polling after %s', async (error, type) => {
    mockedNxCloudRequest.mockRejectedValue(error);
    const workspace = '/transient';
    expect((await poll(workspace)).error?.type).toBe(type);
    await poll(workspace);
    expect(mockedNxCloudRequest).toHaveBeenCalledTimes(2);
  });
});
