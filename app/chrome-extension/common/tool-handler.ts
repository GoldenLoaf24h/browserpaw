import type {
  CallToolResult,
  TextContent,
  ImageContent,
  TaskExecutionGuard,
  TaskNavigationTarget,
} from 'chrome-mcp-shared';
import type { AgentSitePolicy } from './agent-policy';

export interface ToolResult extends CallToolResult {
  content: (TextContent | ImageContent)[];
  isError: boolean;
}

export interface ToolCallContext {
  taskId?: string;
  signal?: AbortSignal;
  recordLocator?: boolean;
  agentSitePolicy?: AgentSitePolicy;
  taskNavigationTarget?: TaskNavigationTarget;
  taskExecutionGuard?: TaskExecutionGuard;
}

export interface ToolExecutor {
  execute(args: any, context?: ToolCallContext): Promise<ToolResult>;
}

export const createErrorResponse = (
  message: string = 'Unknown error, please try again',
): ToolResult => {
  return {
    content: [
      {
        type: 'text',
        text: message,
      },
    ],
    isError: true,
  };
};
