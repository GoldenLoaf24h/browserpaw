import {
  NativeMessageType,
  type ManagementAction,
  type ManagementResponseEnvelope,
} from 'chrome-mcp-shared';

function runtimeErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function callManagement<T = unknown>(
  action: ManagementAction,
  params?: Record<string, unknown>,
): Promise<ManagementResponseEnvelope<T>> {
  try {
    const response = (await chrome.runtime.sendMessage({
      type: NativeMessageType.MANAGEMENT_OPERATION,
      payload: { action, params },
    })) as ManagementResponseEnvelope<T> | undefined;

    if (!response || typeof response !== 'object') {
      return {
        ok: false,
        code: 'native_no_response',
        error: 'BrowserPaw Native Host returned no response.',
      };
    }
    return response;
  } catch (error) {
    return {
      ok: false,
      code: 'runtime_unavailable',
      error: runtimeErrorMessage(error) || 'The extension runtime is unavailable.',
    };
  }
}
