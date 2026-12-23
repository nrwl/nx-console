import { HttpError } from '@nx-console/shared-utils';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  getNxCloudConfigIni,
  getNxCloudConfigMtime,
} from './nx-cloud-config-ini';

type Refusal = {
  connection: string;
  oauth: boolean;
  accountId?: string;
  revision?: number;
  message: string;
  notified: boolean;
};

const memoryOnly = new Map<string, Refusal>();
const hash = (value: string) =>
  createHash('sha256').update(value).digest('hex');

function accessMessage(message: unknown) {
  const reason =
    typeof message === 'string' ? message.split('\n')[1]?.trim() : undefined;
  const advice =
    reason === 'This workspace requires access to its repository.'
      ? 'This workspace requires repository access. Ask the repository owner for access.'
      : reason || 'Ask an organization admin for access.';
  return `Your Nx Cloud account doesn't have access to this workspace, so CI status is paused. ${advice} To switch accounts, run npx nx-cloud logout, then npx nx-cloud login.`;
}

// nxls and MCP can run in separate processes. Keep one refusal per checkout
// across editor reloads, without writing credentials to disk.
export function cipeAccess(
  workspace: string,
  url: string,
  workspaceId: string | undefined,
  poll?: 'auto' | 'refresh',
) {
  const directory = join(homedir(), '.nx', 'nx-console', 'cipe-access');
  const file = join(directory, hash(workspace));
  const section = getNxCloudConfigIni()?.[url.replace(/\/+$/, '')];
  const oauth = !!section?.oauthAccessToken;
  // The CLI preserves the account ID across rotations of both OAuth tokens.
  // Older logins without an ID can only be rechecked silently on file changes.
  const accountId =
    oauth && typeof section.oauthAnalyticsId === 'string'
      ? section.oauthAnalyticsId
      : undefined;
  const revision = accountId ? undefined : getNxCloudConfigMtime();
  const connection = hash(JSON.stringify([url, workspaceId]));

  function read(): Refusal | undefined {
    try {
      const value =
        memoryOnly.get(file) ?? JSON.parse(readFileSync(file, 'utf8'));
      if (
        value?.connection === connection &&
        value.oauth === oauth &&
        value.accountId === accountId &&
        typeof value.message === 'string'
      )
        return value;
      rmSync(file, { force: true });
      memoryOnly.delete(file);
    } catch {
      // No saved refusal.
    }
  }

  function denied(message: string, notified = false) {
    const notify = !!poll && !notified;
    const refusal = {
      connection,
      oauth,
      accountId,
      revision,
      message,
      notified: notified || notify,
    };
    try {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      writeFileSync(file, JSON.stringify(refusal), { mode: 0o600 });
    } catch {
      memoryOnly.set(file, refusal);
    }
    return { type: 'accessDenied' as const, message, notify };
  }

  function cachedError(saved: Refusal) {
    if (poll && !saved.notified) return denied(saved.message);
    return {
      type: 'accessDenied' as const,
      message: saved.message,
      notify: false,
    };
  }

  const saved = read();
  const retry = poll === 'refresh' || saved?.revision !== revision;
  const silentRetry =
    oauth && !accountId && poll !== 'refresh' && saved?.notified;
  if (saved && retry) {
    memoryOnly.delete(file);
    try {
      rmSync(file, { force: true });
    } catch {
      // Still allow the explicit retry.
    }
  }

  return {
    error: saved && !retry ? cachedError(saved) : undefined,
    failure(error: unknown) {
      if (!(error instanceof HttpError) || error.status !== 403) return;
      try {
        const body = JSON.parse(error.responseText);
        if (body?.code === 'USER_TOKEN_NO_WORKSPACE_ACCESS') {
          return denied(
            accessMessage(body.message),
            silentRetry || read()?.notified,
          );
        }
      } catch {
        // Other 403s keep their usual error handling.
      }
    },
  };
}
