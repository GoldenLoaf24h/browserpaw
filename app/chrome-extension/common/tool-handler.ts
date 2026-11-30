import type {
  CallToolResult,
  TextContent,
  ImageContent,
  TaskNavigationTarget,
} from 'chrome-mcp-shared';

export interface ToolResult extends CallToolResult {
  content: (TextContent | ImageContent)[];
  isError: boolean;
}

export interface ToolCallContext {
  taskId?: string;
  signal?: AbortSignal;
  taskNavigationTarget?: TaskNavigationTarget;
  taskExecutionGuard?: { tabId: number; documentId: string; browserInstanceId: string };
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
