import { createErrorResponse, ToolResult } from '@/common/tool-handler';
import { BaseBrowserToolExecutor } from '../base-browser';
import { summarizeNegotiation, TOOL_NAMES } from 'chrome-mcp-shared';
import { STORAGE_KEYS, NATIVE_HOST } from '@/common/constants';
import { readAgentControl } from '@/common/agent-policy';
import { getNativeProtocolNegotiation } from '../../native-host';

interface DoctorParams {
  verbose?: boolean;
}

// Fallback safely to 'unbuilt' when running under Vitest or outside bundled output
const buildId =
  typeof __BROWSERPAW_BUILD_ID__ !== 'undefined' ? __BROWSERPAW_BUILD_ID__ : 'unbuilt';

class DoctorTool extends BaseBrowserToolExecutor {
  name = TOOL_NAMES.BROWSER.DOCTOR;

  async execute(args: DoctorParams): Promise<ToolResult> {
    try {
      const [preferences, control] = await Promise.all([
        chrome.storage.local.get(['agentWindowMode', 'agentCursorMode']).catch(() => undefined),
        readAgentControl().catch(() => undefined),
      ]);
      const windowMode = preferences?.agentWindowMode || 'tab';
      const cursorMode = preferences?.agentCursorMode || 'always';
      const controlEnabled =
        control !== undefined && !control.persistentPaused && !control.sessionPaused;

      // Check Native Server port connectivity
      let serverPort: number = NATIVE_HOST.DEFAULT_PORT;
      try {
        const stored = await chrome.storage.local.get([
          STORAGE_KEYS.SERVER_STATUS,
          STORAGE_KEYS.NATIVE_SERVER_PORT,
        ]);
        const candidatePort =
          stored?.[STORAGE_KEYS.SERVER_STATUS]?.port || stored?.[STORAGE_KEYS.NATIVE_SERVER_PORT];
        const numPort = Number(candidatePort);
        if (Number.isInteger(numPort) && numPort > 0 && numPort <= 65535) {
          serverPort = numPort;
        }
      } catch {}

      let serverStatus = 'unknown';
      let serverLatencyMs = 0;
      try {
        const start = performance.now();
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 1200);
        const res = await fetch(`http://127.0.0.1:${serverPort}/ping`, {
          signal: controller.signal,
        });
        clearTimeout(timeout);
        serverLatencyMs = Math.round(performance.now() - start);
        serverStatus = res.ok ? 'connected' : 'unreachable';
      } catch {
        serverStatus = 'offline';
      }

      // Query active tabs and windows
      const tabs = await chrome.tabs.query({});
      const allWindows = await chrome.windows.getAll().catch(() => []);
      const windowCount = Math.max(1, allWindows.length);

      const checks = [
        {
          name: `Native Server Port (${serverPort})`,
          status: serverStatus === 'connected' ? 'pass' : 'fail',
          detail:
            serverStatus === 'connected'
              ? `Online (ping: ${serverLatencyMs}ms)`
              : 'Server unreachable or offline',
        },
        {
          name: 'Agent Automation Switch',
          status: controlEnabled ? 'pass' : 'warn',
          detail: !control
            ? 'Unavailable. Browser tools are paused until control settings can be verified.'
            : control.persistentPaused
              ? 'Paused across browser restarts. Resume in extension options.'
              : control.sessionPaused
                ? 'Paused for this browser session. Resume in the extension popup.'
                : 'Enabled',
        },
        {
          name: 'Virtual Cursor Engine',
          status: cursorMode === 'off' ? 'warn' : 'pass',
          detail: `Mode: ${cursorMode}`,
        },
        {
          name: 'Window Isolation Mode',
          status: 'pass',
          detail: `Mode: ${windowMode} (${windowMode === 'window' ? 'Dedicated OS Window' : 'Current Window Tab Group'})`,
        },
        {
          name: 'Chrome Tabs Managed',
          status: 'pass',
          detail: `${tabs.length} tabs open across ${windowCount === 1 ? '1 window' : `${windowCount} windows`}`,
        },
      ];

      const allPassed = checks.every((c) => c.status === 'pass');

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                success: true,
                agentControlEnabled: controlEnabled,
                healthy: allPassed,
                summary: allPassed
                  ? 'All BrowserPaw core components healthy'
                  : 'Some environment warnings detected',
                checks,
                ...(args?.verbose
                  ? {
                      extensionId: chrome.runtime.id,
                      manifestVersion: chrome.runtime.getManifest().version,
                      buildId,
                      ...(getNativeProtocolNegotiation()
                        ? { protocol: summarizeNegotiation(getNativeProtocolNegotiation()!) }
                        : {}),
                    }
                  : {}),
              },
              null,
              2,
            ),
          },
        ],
        isError: false,
      };
    } catch (error) {
      return createErrorResponse(
        `Doctor check failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

export const doctorTool = new DoctorTool();
