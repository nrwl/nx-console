import { NodeStreamableHTTPServerTransport } from '@modelcontextprotocol/node';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { McpServer, isInitializeRequest } from '@modelcontextprotocol/server';
import {
  createRequestGuard,
  getHttpBinding,
  IdeProvider,
  mcpServerInstructions,
  MINIMAL_EXCLUDED_TOOLS,
  NxMcpServerWrapper,
  NxWorkspaceInfoProvider,
  nxMcpServerCapabilities,
} from '@nx-console/nx-mcp-server';
import { gte } from '@nx-console/nx-version';
import { checkIsNxWorkspace } from '@nx-console/shared-npm';
import { getRecentCIPEData, isNxCloudUsed } from '@nx-console/shared-nx-cloud';
import {
  getGenerators,
  getNxVersion,
  nxWorkspace,
  resetStatus,
} from '@nx-console/shared-nx-workspace-info';
import {
  GoogleAnalytics,
  NxConsoleTelemetryLogger,
} from '@nx-console/shared-telemetry';
import { IIdeJsonRpcClient } from '@nx-console/shared-types';
import {
  configureCustomCACertificates,
  consoleLogger,
  killGroup,
  loadRootEnvFiles,
} from '@nx-console/shared-utils';
import { PassiveDaemonWatcher } from '@nx-console/shared-watcher';
import { randomUUID } from 'crypto';
import express from 'express';
import { createServer, Server } from 'http';
import { resolve } from 'path';
import { hideBin } from 'yargs/helpers';
import { ensureOnlyJsonRpcStdout } from './ensureOnlyJsonRpcStdout';
import { createIdeClient } from './ide-client/create-ide-client';
import { configToArgs, loadNxMcpConfig } from '@nx-console/nx-mcp-server';
import { getPackageVersion } from './utils';
import { ArgvType, createYargsConfig } from './yargs-config';

async function main() {
  configureCustomCACertificates();

  const cliArgs = hideBin(process.argv);

  // First parse: resolve workspace path
  const preArgv = createYargsConfig(cliArgs).parseSync() as ArgvType;
  const workspacePath = resolve(
    preArgv.workspacePath || (preArgv._[0] as string) || process.cwd(),
  );

  // Second parse: config file values (prepended) are overridden by CLI args
  const configArgs = configToArgs(loadNxMcpConfig(workspacePath));
  const argv = createYargsConfig([
    ...configArgs,
    ...cliArgs,
  ]).parseSync() as ArgvType;

  const mcpServer = new McpServer(
    {
      name: 'Nx MCP',
      version: getPackageVersion(),
    },
    {
      instructions: mcpServerInstructions,
      capabilities: nxMcpServerCapabilities,
    },
  );

  let mcpStdioConnected = false;
  let logger: {
    log: (message: string) => void;
    debug?: (message: string) => void;
  } = consoleLogger;

  if (argv.transport === 'stdio') {
    logger = {
      log: (data: string) => {
        if (mcpStdioConnected) {
          mcpServer.server.sendLoggingMessage({
            level: 'info',
            data,
          });
        } else {
          // do nothing
        }
      },
      debug: (data: string) => {
        if (argv.debugLogs && mcpStdioConnected) {
          mcpServer.server.sendLoggingMessage({
            level: 'info',
            data,
          });
        }
      },
    };
    ensureOnlyJsonRpcStdout();
  } else {
    logger = {
      log: consoleLogger.log,
      debug: (message: string) => {
        if (argv.debugLogs) {
          consoleLogger.log?.(message);
        }
      },
    };
  }

  logger.log('Starting Nx MCP server');

  let toolsFilter: string[] | undefined = argv.tools;

  // When --minimal is set, exclude workspace analysis tools
  if (argv.minimal) {
    toolsFilter = toolsFilter
      ? [...toolsFilter, ...MINIMAL_EXCLUDED_TOOLS]
      : [...MINIMAL_EXCLUDED_TOOLS];
    logger.log('Minimal mode enabled, hiding workspace analysis tools');
  }

  if (toolsFilter && toolsFilter.length > 0) {
    logger.log(`Tools filter: ${toolsFilter.join(', ')}`);
  }

  // Check if the provided path is an Nx workspace
  const isNxWorkspace = await checkIsNxWorkspace(workspacePath);
  const nxWorkspacePath = isNxWorkspace ? workspacePath : undefined;

  if (nxWorkspacePath) {
    loadRootEnvFiles(nxWorkspacePath);
  }

  let googleAnalytics: GoogleAnalytics | undefined;

  if (!argv.disableTelemetry) {
    const clientId = randomUUID();
    googleAnalytics = new GoogleAnalytics(
      'production',
      clientId,
      clientId,
      clientId,
      getPackageVersion(),
      'nx-mcp',
    );
  }

  const telemetryLogger: NxConsoleTelemetryLogger = {
    logUsage: (eventName, data) => {
      googleAnalytics?.sendEventData(eventName, data);
    },
  };

  const nxWorkspaceInfoProvider: NxWorkspaceInfoProvider = {
    nxWorkspace,
    getGenerators,
    getGitDiffs: async () => {
      // todo(cammisuli): implement this using standard git commands
      return undefined;
    },
    isNxCloudEnabled: async () =>
      nxWorkspacePath ? await isNxCloudUsed(nxWorkspacePath) : false,
    getRecentCIPEData: async (workspacePath, logger, options) =>
      await getRecentCIPEData(workspacePath, logger, options),
  };

  // Detect if IDE is running and create IDE client if available
  let ideClient: IIdeJsonRpcClient | undefined;
  let ideAvailable = false;

  if (nxWorkspacePath) {
    logger.log('Checking for IDE connection...');
    try {
      const ideConnection = await createIdeClient(nxWorkspacePath);
      ideClient = ideConnection.client;
      ideAvailable = ideConnection.available;
    } catch (error) {
      logger.log('Error checking for IDE connection: ' + error);
    }

    if (ideAvailable) {
      logger.log('Successfully connected to IDE');
    } else {
      logger.log('No IDE detected, running in standalone mode');
    }
  }

  // Create IDE provider based on connection status
  const ideProvider: IdeProvider = ideClient
    ? {
        isAvailable: () => ideAvailable,
        focusProject: async (projectName: string) => {
          if (!ideClient) throw new Error('No IDE client available');
          await ideClient.focusProject(projectName);
        },
        focusTask: async (projectName: string, taskName: string) => {
          if (!ideClient) throw new Error('No IDE client available');
          await ideClient.focusTask(projectName, taskName);
        },
        showFullProjectGraph: async () => {
          if (!ideClient) throw new Error('No IDE client available');
          await ideClient.showFullProjectGraph();
        },
        getRunningTasks: async () => {
          if (!ideClient) throw new Error('No IDE client available');
          return await ideClient.getRunningTasks();
        },
        onConnectionChange: (callback: (available: boolean) => void) => {
          // Set up disconnection handler if the client supports it
          if (
            ideClient &&
            'onDisconnection' in ideClient &&
            typeof (ideClient as any).onDisconnection === 'function'
          ) {
            (ideClient as any).onDisconnection(() => {
              logger.log('IDE client disconnected');
              callback(false);
            });
          }
          return () => {
            // No-op cleanup since we can't remove the disconnection handler
          };
        },
        dispose: () => {
          if (ideClient) {
            try {
              ideClient.disconnect();
              logger.log('IDE client disconnected');
            } catch (error) {
              logger.log(`Error disconnecting IDE client: ${error}`);
            }
          }
        },
      }
    : undefined;

  const serverWrapper = await NxMcpServerWrapper.create(
    nxWorkspacePath,
    nxWorkspaceInfoProvider,
    mcpServer,
    ideProvider,
    telemetryLogger,
    logger,
    toolsFilter,
  );

  // disposables for shutting down
  const serverInstances: Server[] = [];

  /* eslint-disable no-empty */
  let exiting = false;
  const exitHandler = (signal: NodeJS.Signals, exitCode = 1) => {
    if (exiting) return;
    exiting = true;

    try {
      logger.log(`Shutting down Nx MCP (${signal})…`);

      // Stop watchers/timers first (prevents new work)
      try {
        stopWatcher?.();
      } catch {}

      // make sure exit handlers are removed so nothing else comes in
      try {
        process.off('SIGINT', exitHandler);
      } catch {}
      try {
        process.off('SIGTERM', exitHandler);
      } catch {}

      // Tell internal components to close
      try {
        serverWrapper.cleanup();
      } catch (e) {
        logger.log('cleanup error: ' + e);
      }
      try {
        mcpServer.close?.();
      } catch {}

      try {
        ideClient.disconnect?.();
      } catch {}

      // Close transports/servers
      try {
        serverInstances.forEach((server) => server.close());
      } catch {}

      try {
        if (process.connected) {
          process.disconnect();
        }
      } catch {}

      killGroup(process.pid);
    } catch (e) {
    } finally {
      process.exit(exitCode);
    }
  };

  if (argv.transport === 'http') {
    const port = argv.port ?? 9921;
    // Only the command line can widen the binding, never the workspace's config file
    const binding = getHttpBinding(preArgv.host);
    const app = express();

    const sessions: Record<string, NodeStreamableHTTPServerTransport> = {};

    app.use(createRequestGuard(binding));
    app.use(express.json());

    // POST: Handle initialization and all client->server messages
    app.post('/mcp', async (req, res) => {
      const sessionId = req.headers['mcp-session-id'] as string | undefined;

      let transport: NodeStreamableHTTPServerTransport | undefined = sessionId
        ? sessions[sessionId]
        : undefined;

      if (!transport) {
        if (!isInitializeRequest(req.body)) {
          res.status(400).json({
            jsonrpc: '2.0',
            error: {
              code: -32000,
              message: 'Bad Request: No valid session ID provided',
            },
            id: null,
          });
          return;
        }

        transport = new NodeStreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: async (id) => {
            sessions[id] = transport!;
            logger.log(`Session initialized: ${id}`);
          },
          onsessionclosed: (id) => {
            delete sessions[id];
            logger.log(`Session closed: ${id}`);
          },
        });

        const sessionMcpServer = new McpServer(
          {
            name: 'Nx MCP',
            version: getPackageVersion(),
          },
          {
            instructions: mcpServerInstructions,
            capabilities: nxMcpServerCapabilities,
          },
        );

        const connectionServer = await NxMcpServerWrapper.create(
          nxWorkspacePath,
          nxWorkspaceInfoProvider,
          sessionMcpServer,
          ideProvider,
          telemetryLogger,
          logger,
          toolsFilter,
        );

        await connectionServer.getMcpServer().connect(transport);
      }

      await transport.handleRequest(req, res, req.body);
    });

    // GET: Open SSE stream for server->client messages
    app.get('/mcp', async (req, res) => {
      const sessionId = req.headers['mcp-session-id'] as string | undefined;
      const transport = sessionId && sessions[sessionId];

      if (!transport) {
        res.status(400).send('Invalid or missing session ID');
        return;
      }

      await transport.handleRequest(req, res);
    });

    // DELETE: Allow clients to explicitly terminate sessions
    app.delete('/mcp', async (req, res) => {
      const sessionId = req.headers['mcp-session-id'] as string | undefined;
      const transport = sessionId && sessions[sessionId];

      if (!transport) {
        res.status(400).send('Invalid or missing session ID');
        return;
      }

      await transport.handleRequest(req, res);
    });

    if (binding.exposedToNetwork) {
      logger.log(
        `Warning: the Nx MCP server has no authentication and is reachable from other machines on ${preArgv.host}:${port}.`,
      );
    }

    for (const [index, host] of binding.listenHosts.entries()) {
      const server = createServer(app);
      server.on('error', (error: NodeJS.ErrnoException) => {
        // IPv6 can be disabled on the machine; IPv4 alone is enough then
        const ipv6Unavailable =
          index > 0 &&
          (error.code === 'EADDRNOTAVAIL' || error.code === 'EAFNOSUPPORT');
        if (!ipv6Unavailable) {
          logger.log(
            `Failed to start the Nx MCP server on ${host}:${port}: ${error.message}`,
          );
        }
      });
      const ipv6Only = binding.listenHosts.length > 1 && host.includes(':');
      server.listen({ port, host, ipv6Only }, () => {
        logger.log(
          `Nx MCP server (Streamable HTTP) listening on ${host.includes(':') ? `[${host}]` : host}:${port}`,
        );
      });
      serverInstances.push(server);
    }
  } else {
    const transport = new StdioServerTransport();
    await serverWrapper.getMcpServer().connect(transport);
    mcpStdioConnected = true;

    // A client closing the connection is a normal shutdown, not a failure
    transport.onclose = () => exitHandler('SIGINT', 0);

    // Handle stdin close (client disconnect) - the MCP SDK doesn't detect EOF
    process.stdin.on('end', () => {
      logger.log('stdin closed, shutting down...');
      exitHandler('SIGINT', 0);
    });
  }

  // ensure the daemon is running if possible
  // if the daemon exists, we can use it to register a change listener
  let stopWatcher: () => void | undefined;
  if (nxWorkspacePath && !argv.minimal) {
    const nxVersion = await getNxVersion(nxWorkspacePath);
    if (gte(nxVersion, '22.0.0')) {
      try {
        const daemonWatcher = new PassiveDaemonWatcher(nxWorkspacePath, logger);
        await daemonWatcher.start();
        daemonWatcher.listen(() => {
          resetStatus(nxWorkspacePath);
        });

        stopWatcher = () => {
          daemonWatcher.dispose();
        };
      } catch (e) {
        logger.log('Error setting up watcher: ' + e);
      }
    } else {
      logger.log(
        'Nx version below 22.0.0, Nx MCP will not automatically subscribe to project graph changes.',
      );
    }
  }

  // Prevent the Node.js process from exiting early
  process.on('SIGINT', () => {
    logger.log('Received SIGINT signal. Server shutting down...');
    exitHandler('SIGINT');
  });

  process.on('SIGTERM', () => {
    logger.log('Received SIGTERM signal. Server shutting down...');
    exitHandler('SIGTERM');
  });

  process.on('SIGHUP', () => {
    logger.log('Received SIGHUP signal. Server shutting down...');
    exitHandler('SIGHUP');
  });

  // Keep the process alive
  process.stdin.resume();
}

main().catch((err) => {
  consoleLogger.log('Fatal error:', err);
  process.exit(1);
});
