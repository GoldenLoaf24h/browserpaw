import {
  NativeMessageType,
  TOOL_NAMES,
  type CallToolResult,
  type TaskExecutionGuard,
} from 'chrome-mcp-shared';
import host from './native-messaging-host';
import { commandDisplayAgent } from './command-tab-reservation';
import { createBrowserServices } from './browser-services';
import { assertNotSensitivePath } from './file-handler';
import {
  assertSourceDownloadRequest,
  tryParseCallResult,
  verifySourceDownloadResult,
  withStructuredPayload,
} from './browser-tasks';

type Fields = Record<string, unknown>;

async function extension(
  name: string,
  args: Fields,
  sessionId?: string,
  signal?: AbortSignal,
  taskExecutionGuard?: TaskExecutionGuard,
  taskAgentManaged?: boolean,
  timeoutMs = 120000,
): Promise<CallToolResult> {
  if (name === 'browserpaw_set_owned_viewport' || name === 'browserpaw_release_owned_page') {
    const response = await host.sendRequestToExtensionAndWait(
      {
        ...args,
        ownership: 'owned',
        action: name === 'browserpaw_set_owned_viewport' ? 'viewport' : 'release',
      },
      NativeMessageType.TASK_PAGE_CONTROL,
      15000,
      signal,
    );
    if (response.status !== 'success')
      throw new Error(response.error || 'Task page control failed');
    return { content: [{ type: 'text', text: JSON.stringify(response.data) }] };
  }
  const explicitTimeout = Number(args.timeout ?? args.timeoutMs);
  const requestedTimeout =
    Number.isFinite(explicitTimeout) && explicitTimeout > 0
      ? Math.min(explicitTimeout, 300000)
      : name === TOOL_NAMES.BROWSER.HANDLE_DOWNLOAD
        ? 60000
        : undefined;
  const transportTimeout =
    requestedTimeout === undefined ? timeoutMs : Math.max(timeoutMs, requestedTimeout + 30000);
  const displayAgentId = commandDisplayAgent.getStore();
  const response = await host.sendRequestToExtensionAndWait(
    {
      name,
      args: { ...args, ...(sessionId ? { sessionId } : {}) },
      sessionId,
      ...(displayAgentId ? { displayAgentId } : {}),
      ...(taskExecutionGuard ? { taskExecutionGuard } : {}),
      ...(taskExecutionGuard
        ? {
            taskNavigationTarget: {
              ...taskExecutionGuard,
              agentManaged: taskAgentManaged !== false,
            },
          }
        : {}),
    },
    NativeMessageType.CALL_TOOL,
    transportTimeout,
    signal,
  );
  if (response.status !== 'success') {
    throw Object.assign(new Error(response.error || `Extension failed to run ${name}`), {
      requestDispatched: true,
    });
  }
  return response.data;
}

let services: ReturnType<typeof createBrowserServices> | undefined;

function browserServices() {
  return (services ??= createBrowserServices(
    extension,
    undefined,
    undefined,
    () => host.getCanvasIdentity?.()?.profileScope,
  ));
}

export function getLearningTaskPage(taskId: string, owner: string) {
  return services?.tasks.getLearningTaskPage(taskId, owner);
}

export function updateRecipeRecording(
  ...args: Parameters<ReturnType<typeof createBrowserServices>['tasks']['updateRecipeRecording']>
) {
  return browserServices().tasks.updateRecipeRecording(...args);
}

export async function callToolInternal(
  name: string,
  args: Fields,
  sessionId?: string,
  timeoutMs = 120000,
  signal?: AbortSignal,
  recordLocator = false,
): Promise<CallToolResult> {
  const isDownload = name === TOOL_NAMES.BROWSER.HANDLE_DOWNLOAD;
  const downloadId = isDownload ? args.downloadId : undefined;
  const hasDownloadScope =
    isDownload &&
    ['taskId', 'tabId', 'guid', 'clickTargetIndex', 'frameId', 'index'].some(
      (key) => args[key] !== undefined,
    );
  if (
    downloadId !== undefined &&
    (typeof downloadId !== 'number' ||
      !Number.isSafeInteger(downloadId) ||
      downloadId < 1 ||
      args.directUrl !== undefined ||
      hasDownloadScope)
  ) {
    throw Object.assign(
      new Error('downloadId must be a positive integer used without a URL or page scope.'),
      { requestDispatched: false },
    );
  }
  if (typeof args.taskId === 'string') {
    return browserServices().tasks.callTool(
      args.taskId,
      name,
      args,
      sessionId,
      signal,
      recordLocator,
    );
  }
  if ('_recordLocator' in args) {
    args = { ...args };
    delete args._recordLocator;
  }
  const sourceDownload = hasDownloadScope && !args.directUrl;
  if (isDownload && !args.directUrl && !sourceDownload && downloadId === undefined) {
    throw Object.assign(new Error('Provide an explicit downloadId or use a tab-scoped download.'), {
      requestDispatched: false,
    });
  }
  if (sourceDownload) {
    const observation = await extension(
      'get_windows_and_tabs',
      {},
      sessionId,
      signal,
      undefined,
      undefined,
      timeoutMs,
    );
    if (observation.isError)
      throw Object.assign(new Error('Cannot verify download source capability'), {
        requestDispatched: false,
      });
    const inventory = tryParseCallResult(observation);
    const capabilities = inventory?.capabilities as { sourceDownloads?: boolean } | undefined;
    assertSourceDownloadRequest(args, capabilities?.sourceDownloads === true);
  }
  const result = await extension(name, args, sessionId, signal, undefined, undefined, timeoutMs);
  if (downloadId !== undefined && !result.isError) {
    const payload = tryParseCallResult(result);
    const download = payload?.download as { id?: unknown } | undefined;
    if (payload?.success !== false && download?.id !== downloadId) {
      const failure = {
        success: false,
        status: 'unknown',
        retry: false,
        error: 'The extension did not confirm the requested download ID.',
      };
      return {
        isError: true,
        content: [{ type: 'text', text: JSON.stringify(failure) }],
        structuredContent: failure,
      };
    }
  }
  return sourceDownload ? verifySourceDownloadResult(args, result) : result;
}

export async function handleBrowserCall(
  name: string,
  args: Fields,
  sessionId: string | undefined,
  signal: AbortSignal,
): Promise<CallToolResult> {
  try {
    signal.throwIfAborted();
    if (name === TOOL_NAMES.BROWSER.FILE_UPLOAD) {
      const filePaths = Array.isArray(args.filePaths) ? args.filePaths : [];
      for (const candidate of [args.filePath, ...filePaths]) {
        if (typeof candidate === 'string') assertNotSensitivePath(candidate);
      }
    }
    if (name === 'chrome_task' || name === 'chrome_skill') {
      return await browserServices().execute(name, args, sessionId, signal);
    }
    if (!host.isConnected)
      return withStructuredPayload(undefined, {
        status: 'blocked',
        success: false,
        retry: false,
        requestDispatched: false,
        code: 'extension_disconnected',
        error: 'Chrome extension is not connected.',
      });
    return await callToolInternal(name, args, sessionId, 120000, signal, true);
  } catch (failure) {
    const error = failure as {
      message?: string;
      requestDispatched?: boolean;
      code?: string;
      hint?: string;
    };
    return withStructuredPayload(undefined, {
      status: error.requestDispatched ? 'unknown' : signal.aborted ? 'cancelled' : 'failed',
      success: false,
      ...(typeof error.code === 'string' ? { code: error.code } : {}),
      ...(typeof error.hint === 'string' ? { hint: error.hint } : {}),
      error: error.message ?? String(failure),
      ...(error.requestDispatched === undefined
        ? {}
        : { requestDispatched: error.requestDispatched }),
      retry: false,
    });
  }
}
