import { CallToolResult } from '@modelcontextprotocol/server';
import {
  CI_INFORMATION,
  CI_TASK_OUTPUT,
  UPDATE_SELF_HEALING_FIX,
} from '@nx-console/shared-llm-context';
import {
  getRecentCIPEData,
  getPipelineExecutionDetails,
  getNxCloudTerminalOutput,
  getRunDetails,
  parseNxCloudUrl,
  ParsedNxCloudUrl,
  retrieveFixDiff,
  updateSuggestedFix,
} from '@nx-console/shared-nx-cloud';
import { NxConsoleTelemetryLogger } from '@nx-console/shared-telemetry';
import {
  CIPEInfo,
  CIPEInfoError,
  CIPERun,
  NxAiFix,
} from '@nx-console/shared-types';
import { Logger } from '@nx-console/shared-utils';
import { execSync } from 'child_process';
import { z } from 'zod';
import { isToolEnabled } from '../tool-filter';
import { ToolRegistry } from '../tool-registry';
import { chunkContent, getValueByPath } from './nx-workspace';
import {
  CIInformationOutput,
  ciInformationOutputSchema,
  CITaskOutputOutput,
  ciTaskOutputOutputSchema,
  TaskInfo,
  UpdateSelfHealingFixOutput,
  updateSelfHealingFixOutputSchema,
} from './output-schemas';

export const SELF_HEALING_CHUNK_SIZE = 10000;
export const TERMINAL_OUTPUT_LINES_PER_PAGE = 120;

const DIFF_PREVIEW_LENGTH = 3000;

/**
 * Truncate a string to a maximum length.
 * @param str The string to truncate
 * @param maxLength Maximum length before truncation
 * @param fromEnd If true, keeps the end of the string (most recent content)
 */
function truncateString(
  str: string,
  maxLength: number,
  fromEnd = false,
): string {
  if (str.length <= maxLength) return str;
  if (fromEnd) {
    return '...' + str.slice(-maxLength);
  }
  return str.slice(0, maxLength) + '...';
}

/**
 * Chunk content from the end (reverse pagination).
 * Page 0 returns the most recent content (end of string).
 * Higher page numbers return progressively older content.
 */
export function chunkContentReverse(
  content: string,
  pageNumber: number,
  chunkSize: number,
): { chunk: string; hasMore: boolean; totalPages: number } {
  if (!content || content.length === 0) {
    return { chunk: '', hasMore: false, totalPages: 0 };
  }

  const len = content.length;
  const totalPages = Math.max(1, Math.ceil(len / chunkSize));
  const endIndex = len - pageNumber * chunkSize;
  const startIndex = Math.max(0, endIndex - chunkSize);

  if (endIndex <= 0) {
    return {
      chunk: `no more content on page ${pageNumber}`,
      hasMore: false,
      totalPages,
    };
  }

  let chunk = content.slice(startIndex, endIndex);
  const hasMore = startIndex > 0;

  if (hasMore) {
    chunk = `...[older output on page ${pageNumber + 1}]\n${chunk}`;
  }

  return { chunk, hasMore, totalPages };
}

function splitLinesPreservingNewline(content: string): string[] {
  return content.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

export function chunkTerminalOutputReverse(
  content: string,
  pageNumber: number,
  chunkSize: number,
  linesPerPage = TERMINAL_OUTPUT_LINES_PER_PAGE,
): { chunk: string; hasMore: boolean; totalPages: number } {
  if (!content || content.length === 0) {
    return { chunk: '', hasMore: false, totalPages: 0 };
  }

  const lines = splitLinesPreservingNewline(content);
  if (lines.length <= linesPerPage) {
    return chunkContentReverse(content, pageNumber, chunkSize);
  }

  const pages: string[] = [];
  let endLine = lines.length;
  while (endLine > 0) {
    let startLine = endLine;
    let pageLength = 0;

    while (startLine > 0 && endLine - startLine < linesPerPage) {
      const nextLine = lines[startLine - 1];
      if (pageLength > 0 && pageLength + nextLine.length > chunkSize) {
        break;
      }
      if (pageLength === 0 && nextLine.length > chunkSize) {
        return chunkContentReverse(content, pageNumber, chunkSize);
      }
      pageLength += nextLine.length;
      startLine--;
    }

    pages.push(lines.slice(startLine, endLine).join(''));
    endLine = startLine;
  }

  const totalPages = pages.length;
  if (pageNumber >= totalPages) {
    return {
      chunk: `no more content on page ${pageNumber}`,
      hasMore: false,
      totalPages,
    };
  }

  let chunk = pages[pageNumber];
  const hasMore = pageNumber < totalPages - 1;

  if (hasMore) {
    chunk = `...[older output on page ${pageNumber + 1}]\n${chunk}`;
  }

  return { chunk, hasMore, totalPages };
}

export function registerNxCloudTools(
  workspacePath: string,
  registry: ToolRegistry,
  logger: Logger,
  telemetry?: NxConsoleTelemetryLogger,
  toolsFilter?: string[],
): void {
  if (!isToolEnabled(CI_INFORMATION, toolsFilter)) {
    logger.debug?.(`Skipping ${CI_INFORMATION} - disabled by tools filter`);
  } else {
    registry.registerTool({
      name: CI_INFORMATION,
      description:
        'Retrieve CI pipeline execution information from Nx Cloud for the current branch. ' +
        'Supports Nx Cloud URLs: CIPE URLs (/cipes/{id}), run URLs (/runs/{id}), and task URLs (/runs/{id}/task/{taskId}). ' +
        'Without select parameter: Returns formatted overview (CIPE status, failed tasks, self-healing status). ' +
        'With select parameter: Returns raw JSON value at specified path. ' +
        'Includes selfHealingSkippedReason/selfHealingSkipMessage when self-healing was skipped (e.g. THROTTLED). ' +
        'Includes autoApplySkipped/autoApplySkipReason when a fix could have been auto-applied but was skipped. ' +
        'See output schema for available fields. Long strings are paginated automatically.',
      inputSchema: ciInformationSchema.shape,
      outputSchema: ciInformationOutputSchema,
      annotations: {
        destructiveHint: false,
        readOnlyHint: true,
        openWorldHint: true,
      },
      handler: async (args) =>
        getCIInformation(
          workspacePath,
          logger,
          telemetry,
        )(args as z.infer<typeof ciInformationSchema>),
    });
  }

  if (!isToolEnabled(CI_TASK_OUTPUT, toolsFilter)) {
    logger.debug?.(`Skipping ${CI_TASK_OUTPUT} - disabled by tools filter`);
  } else {
    registry.registerTool({
      name: CI_TASK_OUTPUT,
      description:
        'Retrieve the terminal output (logs) for any CI task (failed or successful). ' +
        'If runId is provided, fetches logs directly from that run. ' +
        'If only taskId is provided, iterates through the runs of the matching CIPE (current branch by default) until the task is found. ' +
        'Supports Nx Cloud URLs for cross-branch lookups.',
      inputSchema: ciTaskOutputSchema.shape,
      outputSchema: ciTaskOutputOutputSchema,
      annotations: {
        destructiveHint: false,
        readOnlyHint: true,
        openWorldHint: true,
      },
      handler: async (args) =>
        handleCITaskOutput(
          workspacePath,
          logger,
          telemetry,
        )(args as z.infer<typeof ciTaskOutputSchema>),
    });
  }

  if (!isToolEnabled(UPDATE_SELF_HEALING_FIX, toolsFilter)) {
    logger.debug?.(
      `Skipping ${UPDATE_SELF_HEALING_FIX} - disabled by tools filter`,
    );
  } else {
    registry.registerTool({
      name: UPDATE_SELF_HEALING_FIX,
      description:
        'Apply or reject a self-healing CI fix from Nx Cloud. Use this tool after reviewing a suggested fix to record your decision. The fix can be identified by aiFixId, shortLink, or auto-detected from the current branch.',
      inputSchema: updateSelfHealingFixSchema.shape,
      outputSchema: updateSelfHealingFixOutputSchema,
      annotations: {
        destructiveHint: false,
        readOnlyHint: false,
        openWorldHint: true,
      },
      handler: async (args) =>
        handleUpdateSelfHealingFix(
          workspacePath,
          logger,
          telemetry,
        )(args as z.infer<typeof updateSelfHealingFixSchema>),
    });
  }

  logger.debug?.('Registered Nx Cloud tools');
}

export const renderCipeDetails = (cipe: CIPEInfo): string => {
  const lines: string[] = [];
  lines.push(`- ${cipe.cipeUrl} (CIPE Status: ${cipe.status})`);
  for (const runGroup of cipe.runGroups) {
    lines.push(
      `  -- Run Group: ${runGroup.runGroup} (Run Group Status: ${runGroup.status})`,
    );
    for (const run of runGroup.runs) {
      let runPrompt = `    --- Run ${run.command} \n          `;
      if (run.executionId) {
        runPrompt += ` Execution ID: ${run.executionId}`;
      }
      if (run.linkId) {
        runPrompt += ` Link ID: ${run.linkId}`;
      }

      runPrompt += ` (Run Status: ${run.status})`;

      lines.push(runPrompt);
      for (const task of run.failedTasks ?? []) {
        // Transform record-command tasks to use the actual command for better understanding
        const displayTask =
          task === 'upload-run-result:record-command' ||
          task === 'nx-cloud-tasks-runner:record-command'
            ? run.command
            : task;
        lines.push(`      ---- Failed Task: ${displayTask}`);
      }
      if (run.status === 'CANCELED') {
        lines.push(
          `      ---- Note: This run was canceled, indicating no failures occurred.`,
        );
      }
    }
  }
  return lines.join('\n');
};

// Schemas for the new tools
const ciInformationSchema = z.object({
  url: z
    .string()
    .optional()
    .describe(
      'An Nx Cloud URL to fetch information for. Supports CIPE URLs (/cipes/{id}), ' +
        'run URLs (/runs/{id}), and task URLs (/runs/{id}/task/{taskId}). ' +
        'If provided, branch parameter is ignored.',
    ),
  branch: z
    .string()
    .optional()
    .describe('Branch name to query. Defaults to current git branch.'),
  select: z
    .string()
    .optional()
    .describe(
      'Comma-separated field names to select from CI information. ' +
        'Single field: Returns raw value with pagination for long strings. ' +
        'Multiple fields: Returns object with field values (truncated, no pagination). ' +
        'Without select: Returns formatted overview.',
    ),
  pageToken: z
    .number()
    .optional()
    .describe(
      'Pagination token (0-based). Only used when select returns a long string value.',
    ),
});

const ciTaskOutputSchema = z.object({
  taskId: z
    .string()
    .describe('The task ID to get output for (e.g., "myapp:build")'),
  runId: z
    .string()
    .optional()
    .describe(
      'The run ID containing the task. If provided, fetches logs directly without CIPE resolution. Can be obtained from ci_information failedTasks or from any Nx Cloud run URL.',
    ),
  url: z
    .string()
    .optional()
    .describe(
      'An Nx Cloud URL to resolve the CIPE from. Supports CIPE URLs (/cipes/{id}), ' +
        'run URLs (/runs/{id}), and task URLs (/runs/{id}/task/{taskId}). ' +
        'Only used when runId is not provided.',
    ),
  branch: z
    .string()
    .optional()
    .describe(
      'Branch name to find the CIPE. Defaults to current git branch. Only used when runId is not provided.',
    ),
  pageToken: z
    .number()
    .optional()
    .describe(
      'Pagination token (0-based). Terminal output uses bottom-up pagination (page 0 = most recent log lines).',
    ),
});

const updateSelfHealingFixSchema = z.object({
  aiFixId: z
    .string()
    .optional()
    .describe('Direct AI fix ID to apply or reject.'),
  shortLink: z
    .string()
    .optional()
    .describe(
      'Human-readable short link for the fix (e.g., from ci_information tool output).',
    ),
  branch: z
    .string()
    .optional()
    .describe(
      'Branch name to find the fix for. Defaults to current git branch. Only used when aiFixId and shortLink are not provided.',
    ),
  action: z
    .enum(['APPLY', 'REJECT', 'RERUN_ENVIRONMENT_STATE'])
    .describe(
      'Action to perform on the fix: APPLY to accept, REJECT to decline, RERUN_ENVIRONMENT_STATE to request a CI rerun (only available for pipeline executions that failed due to an environment issue).',
    ),
});

function getCurrentGitBranch(workspacePath: string): string | null {
  try {
    return execSync('git rev-parse --abbrev-ref HEAD', {
      cwd: workspacePath,
      stdio: 'pipe',
    })
      .toString()
      .trim();
  } catch {
    return null;
  }
}

function parseShortLink(shortLink: string | undefined | null): {
  fixShortLink: string;
  suggestionShortLink: string;
} | null {
  if (!shortLink || typeof shortLink !== 'string') {
    return null;
  }
  const parts = shortLink.split('-');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return null;
  }
  return {
    fixShortLink: parts[0],
    suggestionShortLink: parts[1],
  };
}

async function resolveUrlToBranch(
  parsed: ParsedNxCloudUrl,
  workspacePath: string,
  logger: Logger,
): Promise<{
  branch?: string;
  cipeId?: string;
  error?: string;
}> {
  if (parsed.type === 'cipe') {
    const pipelineResult = await getPipelineExecutionDetails(
      workspacePath,
      logger,
      parsed.cipeId,
    );
    if (pipelineResult.error) {
      return {
        error: `Error looking up CI Pipeline Execution: ${pipelineResult.error.message}`,
      };
    }
    return {
      branch: pipelineResult.data.vcsContext?.ref,
      cipeId: parsed.cipeId,
    };
  }

  // For run and task URLs, look up the run by its URL slug (linkId)
  const runId = parsed.runId;
  const runResult = await getRunDetails(workspacePath, logger, runId);
  if (runResult.error) {
    if (runResult.error.type === 'not_found') {
      return {
        error:
          `Run "${runId}" not found. The API may not yet support looking up runs by their URL identifier. ` +
          `Try providing a CIPE URL (/cipes/{id}) or a branch name instead.`,
      };
    }
    return {
      error: `Error looking up run: ${runResult.error.message}`,
    };
  }

  return {
    branch: runResult.data.branch,
    cipeId: runResult.data.distributedExecutionId,
  };
}

function getRunIdFromRun(run: CIPERun): string | undefined {
  return run.linkId ?? run.executionId;
}

function getDisplayTaskId(taskId: string, run: CIPERun): string {
  return taskId === 'upload-run-result:record-command' ||
    taskId === 'nx-cloud-tasks-runner:record-command'
    ? run.command
    : taskId;
}

async function resolveSucceededTasks(
  cipe: CIPEInfo,
  workspacePath: string,
  logger: Logger,
): Promise<TaskInfo[]> {
  const failedTaskIdSet = new Set<string>();
  const runRefs: { runId: string; runUrl: string }[] = [];

  for (const runGroup of cipe.runGroups) {
    for (const run of runGroup.runs) {
      for (const taskId of run.failedTasks ?? []) {
        failedTaskIdSet.add(taskId);
      }
      const runId = getRunIdFromRun(run);
      if (runId) {
        runRefs.push({ runId, runUrl: run.runUrl });
      }
    }
  }

  const detailsResults = await Promise.all(
    runRefs.map(({ runId }) => getRunDetails(workspacePath, logger, runId)),
  );

  const succeeded: TaskInfo[] = [];
  detailsResults.forEach((result, idx) => {
    if (result.error || !result.data) return;
    const { runId, runUrl } = runRefs[idx];
    for (const task of result.data.tasks ?? []) {
      if (failedTaskIdSet.has(task.taskId)) continue;
      succeeded.push({
        taskId: task.taskId,
        runId,
        runUrl,
      });
    }
  });

  return succeeded;
}

// Nx Cloud matches a requested branch against both the CIPE's branch and its
// git ref, and may label the CIPE with either one (on CircleCI the branch is the
// PR number). So when only one branch is requested, whatever comes back belongs
// to it, even when the label differs from what was asked for.
async function getCIPEForBranch(
  workspacePath: string,
  logger: Logger,
  branch: string | undefined,
): Promise<{ cipe?: CIPEInfo; error?: CIPEInfoError }> {
  if (!branch) {
    return {};
  }
  const result = await getRecentCIPEData(workspacePath, logger, {
    branch,
    includeRecentBranches: false,
  });
  return { cipe: result.info?.[0], error: result.error };
}

async function resolveCandidateRunIds(
  workspacePath: string,
  logger: Logger,
  url?: string,
  branch?: string,
): Promise<{ runIds?: string[]; branch?: string; error?: string }> {
  let resolvedBranch: string | undefined;

  if (url) {
    const parsed = parseNxCloudUrl(url);
    if (!parsed) {
      return {
        error:
          'Invalid Nx Cloud URL. Supported patterns: /cipes/{id}, /runs/{id}, /runs/{id}/task/{taskId}',
      };
    }

    const urlResolution = await resolveUrlToBranch(
      parsed,
      workspacePath,
      logger,
    );
    if (urlResolution.error) {
      return { error: urlResolution.error };
    }
    resolvedBranch = urlResolution.branch;
  } else {
    resolvedBranch = branch ?? getCurrentGitBranch(workspacePath) ?? undefined;
    if (!resolvedBranch) {
      return {
        error:
          'Could not determine the current git branch. Please provide a branch name, URL, or runId explicitly.',
      };
    }
  }

  const cipeResult = await getCIPEForBranch(
    workspacePath,
    logger,
    resolvedBranch,
  );

  if (cipeResult.error) {
    return {
      error: `Failed to retrieve CI information: ${cipeResult.error.message}`,
    };
  }

  const cipeForBranch = cipeResult.cipe;

  if (!cipeForBranch) {
    return {
      error: `No CI pipeline execution found for branch "${resolvedBranch}".`,
    };
  }

  const runIds: string[] = [];
  for (const runGroup of cipeForBranch.runGroups) {
    for (const run of runGroup.runs) {
      const runId = getRunIdFromRun(run);
      if (runId && !runIds.includes(runId)) {
        runIds.push(runId);
      }
    }
  }

  if (runIds.length === 0) {
    return {
      error: `No runs found in the CI pipeline execution for branch "${resolvedBranch}".`,
      branch: resolvedBranch,
    };
  }

  return { runIds, branch: resolvedBranch };
}

const handleCITaskOutput =
  (
    workspacePath: string,
    logger: Logger,
    telemetry: NxConsoleTelemetryLogger | undefined,
  ) =>
  async (
    params: z.infer<typeof ciTaskOutputSchema>,
  ): Promise<CallToolResult> => {
    telemetry?.logUsage('ai.tool-call', {
      tool: CI_TASK_OUTPUT,
    });

    let candidateRunIds: string[];
    let branchForError: string | undefined;

    const parsedUrl = params.url ? parseNxCloudUrl(params.url) : null;
    if (params.url && !parsedUrl) {
      const errorMessage =
        'Invalid Nx Cloud URL. Supported patterns: /cipes/{id}, /runs/{id}, /runs/{id}/task/{taskId}';
      const output: CITaskOutputOutput = {
        taskId: params.taskId,
        terminalOutput: null,
        error: errorMessage,
      };
      return {
        content: [{ type: 'text', text: errorMessage }],
        structuredContent: output,
        isError: true,
      };
    }

    if (params.runId) {
      candidateRunIds = [params.runId];
    } else if (parsedUrl?.type === 'run' || parsedUrl?.type === 'task') {
      candidateRunIds = [parsedUrl.runId];
    } else {
      const resolved = await resolveCandidateRunIds(
        workspacePath,
        logger,
        params.url,
        params.branch,
      );
      if (resolved.error) {
        const output: CITaskOutputOutput = {
          taskId: params.taskId,
          terminalOutput: null,
          error: resolved.error,
        };
        return {
          content: [{ type: 'text', text: resolved.error }],
          structuredContent: output,
          isError: true,
        };
      }
      candidateRunIds = resolved.runIds ?? [];
      branchForError = resolved.branch;
    }

    let result: { terminalOutput?: string; error?: string } | undefined;
    let lastError: string | undefined;
    for (const runId of candidateRunIds) {
      const attempt = await getNxCloudTerminalOutput(
        { taskId: params.taskId, runId },
        workspacePath,
        logger,
      );
      if (attempt.terminalOutput !== undefined) {
        result = attempt;
        break;
      }
      lastError = attempt.error;
    }

    if (!result) {
      const errorMessage =
        candidateRunIds.length === 1
          ? `Error: ${lastError ?? `No terminal output found for task "${params.taskId}" in run "${candidateRunIds[0]}".`}`
          : `Task "${params.taskId}" not found in any run for branch "${branchForError ?? 'unknown'}". Last error: ${lastError ?? 'unknown'}`;
      const output: CITaskOutputOutput = {
        taskId: params.taskId,
        terminalOutput: null,
        error: errorMessage,
      };
      return {
        content: [{ type: 'text', text: errorMessage }],
        structuredContent: output,
        isError: true,
      };
    }

    const terminalOutput = result.terminalOutput ?? '';
    const pageNumber = params.pageToken ?? 0;
    const { chunk, hasMore, totalPages } = chunkTerminalOutputReverse(
      terminalOutput,
      pageNumber,
      SELF_HEALING_CHUNK_SIZE,
    );

    const output: CITaskOutputOutput = {
      taskId: params.taskId,
      terminalOutput: chunk,
      error: null,
      currentPage: pageNumber,
      totalPages,
    };

    const content: CallToolResult['content'] = [];

    if (totalPages > 1) {
      content.push({
        type: 'text',
        text: `Showing page ${pageNumber + 1} of ${totalPages} (most recent output first).`,
      });
    }

    content.push({ type: 'text', text: chunk });

    if (hasMore) {
      content.push({
        type: 'text',
        text: `Next page token: ${pageNumber + 1}. Call this tool again with the next page token to view older output (${totalPages - pageNumber - 1} page(s) remaining).`,
      });
    }

    return { content, structuredContent: output };
  };

const getCIInformation =
  (
    workspacePath: string,
    logger: Logger,
    telemetry: NxConsoleTelemetryLogger | undefined,
  ) =>
  async (
    params: z.infer<typeof ciInformationSchema>,
  ): Promise<CallToolResult> => {
    telemetry?.logUsage('ai.tool-call', {
      tool: CI_INFORMATION,
    });

    // Determine the branch to look up - either from URL or from params/git
    let branch: string | undefined;
    let cipeIdFromUrl: string | undefined;

    if (params.url) {
      const parsed = parseNxCloudUrl(params.url);
      if (!parsed) {
        return {
          content: [
            {
              type: 'text',
              text: 'Invalid Nx Cloud URL. Supported patterns: /cipes/{id}, /runs/{id}, /runs/{id}/task/{taskId}',
            },
          ],
          isError: true,
        };
      }

      const urlResolution = await resolveUrlToBranch(
        parsed,
        workspacePath,
        logger,
      );
      if (urlResolution.error) {
        return {
          content: [{ type: 'text', text: urlResolution.error }],
          isError: true,
        };
      }
      branch = urlResolution.branch;
      cipeIdFromUrl = urlResolution.cipeId;
    } else {
      branch = params.branch ?? getCurrentGitBranch(workspacePath) ?? undefined;
      if (!branch) {
        return {
          content: [
            {
              type: 'text',
              text: 'Could not determine the current git branch. Please provide a branch name or URL explicitly.',
            },
          ],
          isError: true,
        };
      }
    }

    const cipeResult = await getCIPEForBranch(workspacePath, logger, branch);

    if (cipeResult.error) {
      return {
        content: [
          {
            type: 'text',
            text:
              cipeResult.error.type === 'accessDenied'
                ? cipeResult.error.message
                : `Failed to retrieve CI information: ${cipeResult.error.message}. Please check your Nx Cloud connection and authentication.`,
          },
        ],
        isError: true,
      };
    }

    const cipeForBranch = cipeResult.cipe;

    if (!cipeForBranch) {
      const message = `No CI pipeline execution found for branch "${branch}". This branch may not have any CI runs yet.`;
      return {
        content: [{ type: 'text', text: message }],
        structuredContent: {
          cipeStatus: null,
          cipeUrl: null,
          branch: branch ?? null,
          commitSha: null,
          failedTasks: [],
          verifiedTaskIds: [],
          selfHealingEnabled: false,
          selfHealingStatus: null,
          verificationStatus: null,
          userAction: null,
          failureClassification: null,
          suggestedFixReasoning: null,
          suggestedFixDescription: null,
          suggestedFix: null,
          shortLink: null,
          couldAutoApplyTasks: null,
          autoApplySkipped: null,
          autoApplySkipReason: null,
          confidence: null,
          confidenceReasoning: null,
          selfHealingSkippedReason: null,
          selfHealingSkipMessage: null,
          error: message,
        },
        isError: false,
      };
    }

    // Check if we retrieved a different CIPE than what was in the URL
    const retrievedDifferentCipe =
      cipeIdFromUrl && cipeForBranch.ciPipelineExecutionId !== cipeIdFromUrl;

    const failedTasks: TaskInfo[] = [];
    for (const runGroup of cipeForBranch.runGroups) {
      for (const run of runGroup.runs) {
        if (!run.failedTasks) continue;

        const runId = getRunIdFromRun(run) ?? '';
        for (const taskId of run.failedTasks) {
          failedTasks.push({
            taskId: getDisplayTaskId(taskId, run),
            runId,
            runUrl: run.runUrl,
          });
        }
      }
    }

    // Find AI fix from run groups
    let aiFix: NxAiFix | undefined;
    for (const runGroup of cipeForBranch.runGroups) {
      if (runGroup.aiFix) {
        aiFix = runGroup.aiFix;
        break;
      }
    }

    const selfHealingEnabled = cipeForBranch.aiFixesEnabled ?? false;

    // Build the base output
    const output: CIInformationOutput = {
      cipeStatus: cipeForBranch.status,
      cipeUrl: cipeForBranch.cipeUrl,
      branch: cipeForBranch.branch,
      commitSha: null,
      failedTasks,
      verifiedTaskIds: aiFix?.verificationTasksExecuted ?? [],
      selfHealingEnabled,
      selfHealingStatus: aiFix?.suggestedFixStatus ?? null,
      verificationStatus: aiFix?.verificationStatus ?? null,
      userAction: aiFix?.userAction ?? null,
      failureClassification: aiFix?.failureClassification ?? null,
      suggestedFixReasoning: aiFix?.suggestedFixReasoning ?? null,
      suggestedFixDescription: aiFix?.suggestedFixDescription ?? null,
      suggestedFix: aiFix?.suggestedFix ?? null,
      shortLink: aiFix?.shortLink ?? null,
      couldAutoApplyTasks: aiFix?.couldAutoApplyTasks ?? null,
      autoApplySkipped: aiFix?.autoApplySkipped ?? null,
      autoApplySkipReason: aiFix?.autoApplySkipReason ?? null,
      confidence: aiFix?.confidenceScore ?? null,
      confidenceReasoning: null,
      selfHealingSkippedReason:
        cipeForBranch.selfHealingSkipInfo?.reason ?? null,
      selfHealingSkipMessage:
        cipeForBranch.selfHealingSkipInfo?.message ?? null,
      error: null,
    };

    // If we have a shortLink and fix is completed, fetch detailed fix data
    if (aiFix?.shortLink && aiFix.suggestedFixStatus === 'COMPLETED') {
      const parsed = parseShortLink(aiFix.shortLink);
      if (parsed) {
        const fixResult = await retrieveFixDiff(
          workspacePath,
          logger,
          parsed.fixShortLink,
          parsed.suggestionShortLink,
        );
        if (fixResult.data) {
          output.commitSha = fixResult.data.commitSha;
          output.suggestedFixReasoning = fixResult.data.suggestedFixReasoning;
          output.suggestedFixDescription =
            fixResult.data.suggestedFixDescription;
          output.suggestedFix = fixResult.data.suggestedFix;
          output.confidence = fixResult.data.confidence;
          output.confidenceReasoning = fixResult.data.confidenceReasoning;
        }
      }
    }

    // Build disclaimer if we retrieved a different CIPE than the URL pointed to
    const retrievedDifferentCipeDisclaimer = ` The URL pointed to an older CI Pipeline Execution. Showing the most recent CI information for branch "${branch}" instead.`;
    const disclaimer = retrievedDifferentCipe
      ? `**Note:** ${retrievedDifferentCipeDisclaimer} \n\n`
      : '';

    // Build hints for structured content
    const hints: string[] = [];
    if (retrievedDifferentCipe) {
      hints.push(retrievedDifferentCipeDisclaimer);
    }
    hints.push(
      'Use the ci_task_output tool to retrieve full terminal output for any task (pass a runId from failedTasks for direct lookup, or just a taskId to search the CIPE).',
    );
    hints.push('Use select="succeededTasks" to list successful tasks.');
    output.hints = hints;

    const selectedFields = params.select?.split(',').map((s) => s.trim()) ?? [];
    if (selectedFields.includes('succeededTasks')) {
      output.succeededTasks = await resolveSucceededTasks(
        cipeForBranch,
        workspacePath,
        logger,
      );
    }

    // Branch based on select parameter
    if (!params.select) {
      // Overview mode - no pagination needed, returns compact overview
      const textContent = formatCIInformationOverview(output);
      return {
        content: [{ type: 'text', text: disclaimer + textContent }],
        structuredContent: output,
      };
    }

    // Parse comma-separated field names
    const fields = params.select.split(',').map((s) => s.trim());

    if (fields.length === 1) {
      // Single field - existing behavior with pagination
      const fieldName = fields[0];

      // Check if field exists as a key in output
      if (!(fieldName in output)) {
        const availableFields = Object.keys(output).join(', ');
        return {
          content: [
            {
              type: 'text',
              text: `Path "${fieldName}" not found in CI information. Available fields: ${availableFields}`,
            },
          ],
          structuredContent: output,
          isError: true,
        };
      }

      const selectedValue = getValueByPath(
        output as unknown as Record<string, unknown>,
        fieldName,
      );

      // Handle null values
      if (selectedValue === null) {
        return {
          content: [
            { type: 'text', text: `${fieldName}: null (no data available)` },
          ],
          structuredContent: output,
        };
      }

      // Handle string values with pagination
      if (typeof selectedValue === 'string') {
        const pageNumber = params.pageToken ?? 0;
        const { chunk, hasMore } = chunkContent(
          selectedValue,
          pageNumber,
          SELF_HEALING_CHUNK_SIZE,
        );

        // Format diff content with code block
        const isDiff = fieldName === 'suggestedFix';
        const formattedChunk = isDiff ? '```diff\n' + chunk + '\n```' : chunk;

        const content: CallToolResult['content'] = [
          { type: 'text', text: formattedChunk },
        ];

        if (hasMore) {
          content.push({
            type: 'text',
            text: `Next page token: ${pageNumber + 1}. Call this tool again with the next page token to continue.`,
          });
        }

        return { content, structuredContent: output };
      }

      // Handle non-string values (arrays, objects, numbers, booleans) - return as JSON
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(selectedValue),
          },
        ],
        structuredContent: output,
      };
    }

    // Multiple fields - return object with values (truncated, no pagination)
    const result: Record<string, unknown> = {};
    for (const field of fields) {
      // Skip fields that don't exist as keys in output
      if (!(field in output)) {
        continue;
      }
      const value = getValueByPath(
        output as unknown as Record<string, unknown>,
        field,
      );
      if (typeof value === 'string' && value.length > SELF_HEALING_CHUNK_SIZE) {
        result[field] =
          truncateString(value, SELF_HEALING_CHUNK_SIZE) +
          `\n\n[Truncated - use select="${field}" alone for full paginated content]`;
      } else {
        result[field] = value;
      }
    }
    return {
      content: [{ type: 'text', text: JSON.stringify(result) }],
      structuredContent: output,
    };
  };

/**
 * Format CI information as a compact overview (no long content like task output or diff).
 * Used when select parameter is not provided.
 */
function formatCIInformationOverview(output: CIInformationOutput): string {
  const lines: string[] = [];

  lines.push('## CI Pipeline Information');
  lines.push(
    '_Use the `select` parameter to retrieve any individual property by name._',
  );
  lines.push('');

  // CIPE Status
  lines.push(
    '### Pipeline Status (`cipeStatus`, `branch`, `cipeUrl`, `commitSha`)',
  );
  lines.push(`- **Status:** ${output.cipeStatus}`);
  lines.push(`- **Branch:** ${output.branch}`);
  lines.push(`- **URL:** ${output.cipeUrl}`);
  if (output.commitSha) {
    lines.push(`- **Commit:** ${output.commitSha}`);
  }
  lines.push('');

  // Failed Tasks
  if (output.failedTasks.length > 0) {
    lines.push('### Failed Tasks (`failedTasks`)');
    for (const task of output.failedTasks) {
      lines.push(
        `- ${task.taskId} (runId: ${task.runId}, url: ${task.runUrl})`,
      );
    }
    lines.push('');
  }

  // Self-Healing Information
  lines.push(
    '### Self-Healing (`selfHealingEnabled`, `selfHealingStatus`, `verificationStatus`, `userAction`, `failureClassification`, `confidence`, `confidenceReasoning`)',
  );
  lines.push(`- **Enabled:** ${output.selfHealingEnabled ? 'Yes' : 'No'}`);
  if (output.selfHealingEnabled) {
    if (output.selfHealingSkippedReason) {
      lines.push(`- **Skipped:** ${output.selfHealingSkippedReason}`);
      if (output.selfHealingSkipMessage) {
        lines.push(`- **Skip Message:** ${output.selfHealingSkipMessage}`);
      }
    }
    if (output.selfHealingStatus) {
      lines.push(`- **Status:** ${output.selfHealingStatus}`);
    }
    if (output.verificationStatus) {
      lines.push(`- **Verification:** ${output.verificationStatus}`);
    }
    if (output.userAction && output.userAction !== 'NONE') {
      lines.push(`- **User Action:** ${output.userAction}`);
    }
    if (output.failureClassification) {
      lines.push(
        `- **Failure Classification:** ${output.failureClassification}`,
      );
    }
    if (output.couldAutoApplyTasks !== null) {
      lines.push(
        `- **Could Auto-Apply:** ${output.couldAutoApplyTasks ? 'Yes' : 'No'}`,
      );
    }
    if (output.autoApplySkipped) {
      lines.push(`- **Auto-Apply Skipped:** Yes`);
      if (output.autoApplySkipReason) {
        lines.push(
          `- **Auto-Apply Skip Reason:** ${output.autoApplySkipReason}`,
        );
      }
    }
    if (output.confidence !== null && output.confidence !== undefined) {
      lines.push(`- **Confidence:** ${output.confidence}`);
    }
    if (output.confidenceReasoning) {
      lines.push(`- **Confidence Reasoning:** ${output.confidenceReasoning}`);
    }
  }
  lines.push('');

  // Suggested Fix with truncated diff preview
  if (output.suggestedFixDescription || output.suggestedFix) {
    lines.push(
      '### Suggested Fix (`suggestedFixDescription`, `suggestedFixReasoning`, `suggestedFix`)',
    );
    if (output.suggestedFixDescription) {
      lines.push(`**Description:** ${output.suggestedFixDescription}`);
    }
    if (output.suggestedFixReasoning) {
      lines.push(`**Reasoning:** ${output.suggestedFixReasoning}`);
    }
    if (output.suggestedFix) {
      lines.push('');
      lines.push('#### Diff Preview');
      lines.push('```diff');
      lines.push(truncateString(output.suggestedFix, DIFF_PREVIEW_LENGTH));
      lines.push('```');
      lines.push("_Full diff available via `select='suggestedFix'`_");
    }
    lines.push('');
  }

  // ShortLink for apply tool
  if (output.shortLink) {
    lines.push('### Apply Fix (`shortLink`)');
    lines.push(
      `Use the shortLink \`${output.shortLink}\` with the update_self_healing_fix tool to apply or reject this fix.`,
    );
    lines.push('');
  }

  return lines.join('\n');
}

const handleUpdateSelfHealingFix =
  (
    workspacePath: string,
    logger: Logger,
    telemetry: NxConsoleTelemetryLogger | undefined,
  ) =>
  async (
    params: z.infer<typeof updateSelfHealingFixSchema>,
  ): Promise<CallToolResult> => {
    telemetry?.logUsage('ai.tool-call', {
      tool: UPDATE_SELF_HEALING_FIX,
    });

    let aiFixId = params.aiFixId;
    let resolvedShortLink: string | null = params.shortLink ?? null;

    // If shortLink provided, extract the aiFixId from the fix diff API
    if (!aiFixId && params.shortLink) {
      const parsed = parseShortLink(params.shortLink);
      if (!parsed) {
        const output: UpdateSelfHealingFixOutput = {
          success: false,
          message: `Invalid shortLink format: ${params.shortLink}. Expected format like "abc123-def456".`,
          aiFixId: null,
          action: params.action,
          shortLink: resolvedShortLink,
        };
        return {
          content: [{ type: 'text', text: output.message }],
          structuredContent: output,
          isError: true,
        };
      }

      const fixResult = await retrieveFixDiff(
        workspacePath,
        logger,
        parsed.fixShortLink,
        parsed.suggestionShortLink,
      );

      if (fixResult.error || !fixResult.data?.aiFixId) {
        const output: UpdateSelfHealingFixOutput = {
          success: false,
          message: `Failed to retrieve fix from shortLink: ${fixResult.error?.message ?? 'aiFixId not found'}`,
          aiFixId: null,
          action: params.action,
          shortLink: resolvedShortLink,
        };
        return {
          content: [{ type: 'text', text: output.message }],
          structuredContent: output,
          isError: true,
        };
      }

      aiFixId = fixResult.data.aiFixId;
    }

    // If neither aiFixId nor shortLink, auto-detect from branch
    if (!aiFixId) {
      const branch = params.branch ?? getCurrentGitBranch(workspacePath);
      if (!branch) {
        const output: UpdateSelfHealingFixOutput = {
          success: false,
          message:
            'Could not determine the current git branch. Please provide aiFixId, shortLink, or branch explicitly.',
          aiFixId: null,
          action: params.action,
          shortLink: null,
        };
        return {
          content: [{ type: 'text', text: output.message }],
          structuredContent: output,
          isError: true,
        };
      }

      const cipeResult = await getCIPEForBranch(workspacePath, logger, branch);
      if (cipeResult.error) {
        const output: UpdateSelfHealingFixOutput = {
          success: false,
          message: `Failed to retrieve CI information: ${cipeResult.error.message}`,
          aiFixId: null,
          action: params.action,
          shortLink: null,
        };
        return {
          content: [{ type: 'text', text: output.message }],
          structuredContent: output,
          isError: true,
        };
      }

      const cipeForBranch = cipeResult.cipe;

      if (!cipeForBranch) {
        const output: UpdateSelfHealingFixOutput = {
          success: false,
          message: `No CI pipeline execution found for branch "${branch}".`,
          aiFixId: null,
          action: params.action,
          shortLink: null,
        };
        return {
          content: [{ type: 'text', text: output.message }],
          structuredContent: output,
          isError: true,
        };
      }

      // Find the most recent AI fix
      let aiFix: NxAiFix | undefined;
      for (const runGroup of cipeForBranch.runGroups) {
        if (runGroup.aiFix?.aiFixId) {
          aiFix = runGroup.aiFix;
          break;
        }
      }

      if (!aiFix?.aiFixId) {
        const output: UpdateSelfHealingFixOutput = {
          success: false,
          message: `No AI fix found for branch "${branch}".`,
          aiFixId: null,
          action: params.action,
          shortLink: null,
        };
        return {
          content: [{ type: 'text', text: output.message }],
          structuredContent: output,
          isError: true,
        };
      }

      aiFixId = aiFix.aiFixId;
      resolvedShortLink = aiFix.shortLink ?? null;
    }

    // Map APPLY/REJECT/RERUN_ENVIRONMENT_STATE to APPLIED/REJECTED/RERUN_REQUESTED
    const action =
      params.action === 'APPLY'
        ? 'APPLIED'
        : params.action === 'RERUN_ENVIRONMENT_STATE'
          ? 'RERUN_REQUESTED'
          : 'REJECTED';

    const result = await updateSuggestedFix({
      workspacePath,
      logger,
      aiFixId,
      action,
      actionOrigin: 'NX_CLI',
    });

    if (!result.success) {
      const output: UpdateSelfHealingFixOutput = {
        success: false,
        message: `Failed to ${params.action.toLowerCase()} fix: ${result.error?.message ?? 'Unknown error'}`,
        aiFixId,
        action: params.action,
        shortLink: resolvedShortLink,
      };
      return {
        content: [{ type: 'text', text: output.message }],
        structuredContent: output,
        isError: true,
      };
    }

    const actionVerb =
      params.action === 'APPLY'
        ? 'applied'
        : params.action === 'RERUN_ENVIRONMENT_STATE'
          ? 'requested rerun for'
          : 'rejected';
    const hints: string[] = [];
    if (resolvedShortLink && params.action !== 'APPLY') {
      hints.push(
        `Use the shortLink '${resolvedShortLink}' to apply this fix via the update_self_healing_fix tool.`,
      );
    }
    const output: UpdateSelfHealingFixOutput = {
      success: true,
      message: `Successfully ${actionVerb} the fix (aiFixId: ${aiFixId}).`,
      aiFixId,
      action: params.action,
      shortLink: resolvedShortLink,
      ...(hints.length > 0 ? { hints } : {}),
    };
    return {
      content: [{ type: 'text', text: output.message }],
      structuredContent: output,
    };
  };

// Exported for testing
export const __testing__ = {
  parseShortLink,
  formatCIInformationOverview,
  chunkContentReverse,
  chunkTerminalOutputReverse,
  resolveSucceededTasks,
};
