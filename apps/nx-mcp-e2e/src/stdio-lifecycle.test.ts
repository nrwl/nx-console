import { workspaceRoot } from 'nx/src/devkit-exports';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

describe('stdio lifecycle', () => {
  const distPath = join(workspaceRoot, 'dist', 'apps', 'nx-mcp');
  let cwd: string;

  beforeAll(() => {
    cwd = mkdtempSync(join(tmpdir(), 'nx-mcp-stdio-'));
  });

  afterAll(() => {
    rmSync(cwd, { recursive: true, force: true });
  });

  it('should report the package version and exit cleanly when stdin closes', async () => {
    const server = spawn(
      process.execPath,
      [join(distPath, 'main.js'), '--disableTelemetry'],
      { cwd, stdio: ['pipe', 'pipe', 'inherit'] },
    );
    const exited = once(server, 'exit');

    server.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'e2e', version: '1.0.0' },
        },
      }) + '\n',
    );

    let serverVersion: string | undefined;
    for await (const line of createInterface({ input: server.stdout })) {
      const message = JSON.parse(line);
      if (message.id === 1) {
        serverVersion = message.result.serverInfo.version;
        break;
      }
    }
    server.stdin.end();
    const [exitCode] = await exited;

    const { version } = JSON.parse(
      readFileSync(join(distPath, 'package.json'), 'utf8'),
    );
    expect(serverVersion).toBe(version);
    expect(exitCode).toBe(0);
  });
});
