import { createErrorResponse, type ToolCallContext, type ToolResult } from '@/common/tool-handler';
import { BaseBrowserToolExecutor } from '../base-browser';
import { TOOL_NAMES } from 'chrome-mcp-shared';
import { tabGroupManager } from './tab-group-manager';
import { assertAgentSiteTab, type AgentSitePolicy } from '@/common/agent-policy';
import { scrubUrl } from '@/utils/url-sanitizer';

const TRANSIENT_TAB_EDIT_LOCK_RE = /tabs cannot be edited right now/i;

async function retryTransientTabEdit<T>(fn: () => Promise<T>, maxAttempts = 4): Promise<T> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      const message = error instanceof Error ? error.message : String(error);
      if (attempt >= maxAttempts || !TRANSIENT_TAB_EDIT_LOCK_RE.test(message)) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 100 * attempt));
    }
  }
  throw lastError;
}

function isTabAllowed(policy: AgentSitePolicy | undefined, tab: chrome.tabs.Tab): boolean {
  if (!policy) return true;
  try {
    assertAgentSiteTab(policy, tab);
    return true;
  } catch {
    return false;
  }
}

export interface TabGroupCreateParams {
  tabIds: number[];
  groupId?: number;
  title?: string;
  color?: 'grey' | 'blue' | 'red' | 'yellow' | 'green' | 'pink' | 'purple' | 'cyan' | 'orange';
  collapsed?: boolean;
  windowId?: number;
}

export interface TabGroupUpdateParams {
  groupId: number;
  title?: string;
  color?: 'grey' | 'blue' | 'red' | 'yellow' | 'green' | 'pink' | 'purple' | 'cyan' | 'orange';
  collapsed?: boolean;
}

export interface TabGroupListParams {
  windowId?: number;
  title?: string;
}

export interface TabGroupUngroupParams {
  tabIds: number[];
}

/**
 * Tool for creating tab groups or adding tabs to a group.
 */
export class TabGroupCreateTool extends BaseBrowserToolExecutor {
  name = TOOL_NAMES.BROWSER.TAB_GROUP_CREATE;

  async execute(args: TabGroupCreateParams): Promise<ToolResult> {
    if (!Array.isArray(args?.tabIds) || args.tabIds.length === 0) {
      return createErrorResponse('tabIds must be a non-empty array of tab IDs');
    }

    try {
      const groupOptions: any = {
        tabIds: args.tabIds,
      };
      if (typeof args.groupId === 'number' && args.groupId > 0) {
        groupOptions.groupId = args.groupId;
      } else {
        const windowId = args.windowId ?? (await chrome.tabs.get(args.tabIds[0])).windowId;
        groupOptions.createProperties = { windowId };
      }

      const groupId = await retryTransientTabEdit(() => chrome.tabs.group(groupOptions));

      // Update group styling/title if specified
      if (args.title !== undefined || args.color !== undefined || args.collapsed !== undefined) {
        const updateProps: chrome.tabGroups.UpdateProperties = {};
        if (args.title !== undefined) updateProps.title = args.title;
        if (args.color !== undefined) updateProps.color = args.color;
        if (args.collapsed !== undefined) updateProps.collapsed = args.collapsed;

        await retryTransientTabEdit(() => chrome.tabGroups.update(groupId, updateProps));
      }

      await tabGroupManager.registerManagedGroup(groupId, args.title);
      // Explicit group operation manages tab grouping but MUST NOT automatically confer ownership!
      // User tabs grouped together remain unmanaged so cleanup will safely ungroup instead of closing them.

      const group = await chrome.tabGroups.get(groupId);

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                success: true,
                message: `Successfully grouped tabs into group ${groupId}`,
                group,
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
        `Error executing chrome_tab_group_create: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

/**
 * Tool for updating a tab group's title, color, or collapsed state.
 */
export class TabGroupUpdateTool extends BaseBrowserToolExecutor {
  name = TOOL_NAMES.BROWSER.TAB_GROUP_UPDATE;

  async execute(args: TabGroupUpdateParams): Promise<ToolResult> {
    if (typeof args?.groupId !== 'number' || args.groupId <= 0) {
      return createErrorResponse('groupId must be a valid positive integer');
    }

    try {
      const updateProps: chrome.tabGroups.UpdateProperties = {};
      if (args.title !== undefined) updateProps.title = args.title;
      if (args.color !== undefined) updateProps.color = args.color;
      if (args.collapsed !== undefined) updateProps.collapsed = args.collapsed;

      const group = await retryTransientTabEdit(() =>
        chrome.tabGroups.update(args.groupId, updateProps),
      );

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                success: true,
                message: `Successfully updated group ${args.groupId}`,
                group,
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
        `Error executing chrome_tab_group_update: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

/**
 * Tool for listing browser tab groups.
 */
export class TabGroupListTool extends BaseBrowserToolExecutor {
  name = TOOL_NAMES.BROWSER.TAB_GROUP_LIST;

  async execute(args: TabGroupListParams = {}, context?: ToolCallContext): Promise<ToolResult> {
    try {
      const sitePolicy = context?.agentSitePolicy;
      const query: chrome.tabGroups.QueryInfo = {};
      if (typeof args.windowId === 'number' && args.windowId > 0) {
        query.windowId = args.windowId;
      }
      if (args.title) {
        query.title = args.title;
      }

      const groups = await chrome.tabGroups.query(query);
      const enrichedGroups = await Promise.all(
        groups.map(async (group) => {
          const tabs = await chrome.tabs.query({ groupId: group.id });
          const visibleTabs = tabs.filter((tab) => isTabAllowed(sitePolicy, tab));
          const tabIds = visibleTabs
            .map((t) => t.id)
            .filter((id): id is number => typeof id === 'number');
          const tabDetails = visibleTabs.map((t) => ({
            id: t.id,
            index: t.index,
            title: t.title,
            url: t.url ? scrubUrl(t.url) : t.url,
            active: t.active,
            pinned: t.pinned,
            favIconUrl: t.favIconUrl,
          }));
          return {
            ...group,
            tabIds,
            tabs: tabDetails,
          };
        }),
      );
      const visibleGroups = sitePolicy
        ? enrichedGroups.filter((group) => group.tabs.length > 0)
        : enrichedGroups;

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                success: true,
                count: visibleGroups.length,
                groups: visibleGroups,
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
        `Error executing chrome_tab_group_list: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

/**
 * Tool for removing tabs from groups.
 */
export class TabGroupUngroupTool extends BaseBrowserToolExecutor {
  name = TOOL_NAMES.BROWSER.TAB_GROUP_UNGROUP;

  async execute(args: TabGroupUngroupParams): Promise<ToolResult> {
    if (!Array.isArray(args?.tabIds) || args.tabIds.length === 0) {
      return createErrorResponse('tabIds must be a non-empty array of tab IDs');
    }

    try {
      await retryTransientTabEdit(() => chrome.tabs.ungroup(args.tabIds));
      await tabGroupManager.cleanupEmptyOrOrphanGroups().catch(() => {});
      setTimeout(() => {
        tabGroupManager.cleanupEmptyOrOrphanGroups().catch(() => {});
      }, 150);

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                success: true,
                message: `Successfully ungrouped ${args.tabIds.length} tab(s)`,
                tabIds: args.tabIds,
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
        `Error executing chrome_tab_group_ungroup: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

export interface TabGroupCloseParams {
  groupId: number;
}

/**
 * Tool for closing an entire tab group (closing all tabs in the group).
 */
export class TabGroupCloseTool extends BaseBrowserToolExecutor {
  name = TOOL_NAMES.BROWSER.TAB_GROUP_CLOSE;

  async execute(args: TabGroupCloseParams): Promise<ToolResult> {
    if (typeof args?.groupId !== 'number' || args.groupId <= 0) {
      return createErrorResponse('groupId must be a valid positive integer');
    }

    try {
      try {
        await chrome.tabGroups.get(args.groupId);
      } catch {
        return createErrorResponse(`Tab group with ID ${args.groupId} does not exist`);
      }

      if (!(await tabGroupManager.isManagedGroup(args.groupId)))
        return createErrorResponse('Only groups managed by BrowserPaw can be closed.');
      const tabs = await chrome.tabs.query({ groupId: args.groupId });
      const tabIds = tabs.map((t) => t.id).filter((id): id is number => typeof id === 'number');
      if (!(await tabGroupManager.closeManagedGroup(args.groupId)))
        return {
          content: [],
          isError: true,
          structuredContent: {
            status: 'unknown',
            success: false,
            requestDispatched: true,
            retry: false,
            error: 'The group close could not be confirmed. Inspect tabs before acting again.',
          },
        };
      const remaining = new Set((await chrome.tabs.query({})).map((tab) => tab.id));
      const closedTabIds = tabIds.filter((id) => !remaining.has(id));

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                success: true,
                message: `Closed managed tab group ${args.groupId}`,
                groupId: args.groupId,
                closedTabCount: closedTabIds.length,
                closedTabIds,
                preservedTabIds: tabIds.filter((id) => remaining.has(id)),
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
        `Error executing chrome_tab_group_close: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

export const tabGroupCreateTool = new TabGroupCreateTool();
export const tabGroupUpdateTool = new TabGroupUpdateTool();
export const tabGroupListTool = new TabGroupListTool();
export const tabGroupUngroupTool = new TabGroupUngroupTool();
export const tabGroupCloseTool = new TabGroupCloseTool();
