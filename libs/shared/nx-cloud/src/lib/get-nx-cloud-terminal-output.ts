import { Readable, Transform, TransformCallback } from 'stream';
import { pipeline } from 'stream/promises';
import { extract } from 'tar-stream';
import * as zlib from 'zlib';

import { cipeAccess } from './cipe-access';
import { getNxCloudId, getNxCloudUrl } from './cloud-ids';
import { isNxCloudUsed } from './is-nx-cloud-used';
import { Logger } from '@nx-console/shared-utils';
import { nxCloudAuthHeaders } from './nx-cloud-auth-headers';
import { nxCloudRequest, sanitizeNxCloudError } from './nx-cloud-request';

export async function getNxCloudTerminalOutput(
  request: {
    taskId: string;
    runId: string;
  },
  workspacePath: string,
  logger: Logger,
): Promise<{ terminalOutput?: string; error?: string }> {
  if (!(await isNxCloudUsed(workspacePath, logger))) {
    return { error: 'Nx Cloud is not used in this workspace.' };
  }

  const nxCloudUrl = await getNxCloudUrl(workspacePath);
  const url = `${nxCloudUrl}/nx-cloud/nx-console/ci-pipeline-executions/terminal-outputs`;

  const access = cipeAccess(
    workspacePath,
    nxCloudUrl,
    await getNxCloudId(workspacePath),
  );
  if (access.error) return { error: access.error.message };

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(await nxCloudAuthHeaders(workspacePath, logger)),
  };

  const taskId = request.taskId.trim();
  const runId = request.runId.trim();

  try {
    const response = await nxCloudRequest('TERMINAL_OUTPUT', {
      type: 'POST',
      url,
      headers,
      data: JSON.stringify({
        taskId,
        linkId: runId,
        executionId: runId,
      }),
    });
    const responseData = JSON.parse(response.responseText) as {
      artifactUrl: string;
    };

    const terminalOutput = await downloadAndExtractArtifact(
      responseData.artifactUrl,
      logger,
    );
    const strippedOutput = terminalOutput.replace(
      /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g,
      '',
    );

    return { terminalOutput: strippedOutput };
  } catch (e: any) {
    const refusal = access.failure(e);
    if (refusal) return { error: refusal.message };
    logger.log(`Error fetching terminal output: ${JSON.stringify(e)}`);
    return {
      error: e.responseText ?? e.message ?? String(e),
    };
  }
}

export async function downloadAndExtractArtifact(
  artifactUrl: string,
  logger: Logger,
): Promise<string> {
  let response: Response;
  try {
    response = await fetch(artifactUrl, {
      method: 'GET',
      headers: {
        Accept: '*/*',
      },
    });
  } catch (e) {
    sanitizeNxCloudError(e, artifactUrl, 'ARTIFACT_DOWNLOAD');
    throw e;
  }

  if (!response.ok) {
    const errorText = await response.text();
    logger.log(
      `Failed to download artifact: ${response.status} - ${errorText}`,
    );
    const error = new Error(
      `Failed to download artifact: ${response.status} - ${errorText}`,
    );
    sanitizeNxCloudError(error, artifactUrl, 'ARTIFACT_DOWNLOAD');
    throw error;
  }

  const arrayBuffer = await response.arrayBuffer();
  const tarExtractStream = new TarExtractTransform(logger);
  const bodyStream = new Readable();
  bodyStream.push(Buffer.from(arrayBuffer));
  bodyStream.push(null);
  // todo(cammisuli): add support for encrypted artifacts
  await pipeline(bodyStream, zlib.createGunzip(), tarExtractStream);

  return tarExtractStream.getResult();
}

class TarExtractTransform extends Transform {
  private tarExtractStream = extract();
  private terminalOutput = '';
  private terminalOutputStream!: Promise<void>;
  private finished!: Promise<void>;
  private finish!: () => void;

  constructor(private logger: Logger) {
    super();
    this.setupListeners();
  }

  private setupListeners() {
    this.finished = new Promise<void>((res) => {
      this.finish = res;
    });
    this.on('finish', () => {
      this.finish();
    });

    this.tarExtractStream.on('entry', (header, stream, next) => {
      // for older tars that were created on windows, the paths in the tar will have `\` instead of `/`
      // this normalizes it so that it will be checked correctly with posixJoin
      const headerName = header.name.split('\\').join('/');

      if (headerName.startsWith('terminalOutputs/')) {
        this.terminalOutputStream = new Promise<void>((res) => {
          stream.on('data', (chunk) => {
            this.logger.log('Streaming terminal output file');
            this.terminalOutput += chunk;
          });
          stream.on('end', () => {
            this.logger.log('Terminal output file stream ended');
            next();
            res();
          });
        });
      } else {
        // ignore other files and continue streaming
        next();
      }
    });

    this.tarExtractStream.on('finish', () => {
      this.logger.log('Tar stream finished');
      this.emit('finish');
    });
  }

  override _transform(
    chunk: Buffer,
    _encoding: BufferEncoding,
    callback: TransformCallback,
  ) {
    const res = this.tarExtractStream.write(chunk);
    if (res) {
      callback();
    } else {
      this.tarExtractStream.once('drain', callback);
    }
  }

  override _flush(callback: TransformCallback) {
    this.tarExtractStream.end(callback);
  }

  async getResult() {
    this.logger.log('Getting result from tar stream');
    await this.finished;
    await this.terminalOutputStream;

    return this.terminalOutput;
  }
}
