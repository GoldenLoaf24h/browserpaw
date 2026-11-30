import type { ToolResult } from '@/common/tool-handler';
import {
  createInteractionErrorResponse,
  makeInteractionOutcome,
} from '@/utils/interaction-outcome';
import { createTargetOccludedResponse } from '@/utils/race-cdp';
import type { PointerTargetError } from './interact-pointer';

export const blockedError = (message: string, reason = 'invalid_arguments') =>
  createInteractionErrorResponse(
    message,
    makeInteractionOutcome('not_dispatched', 'not_requested', reason, 0),
    { status: 'blocked', requestDispatched: false },
  );
export function normalizeInteractionFailure(
  result: ToolResult,
  actionDispatched: boolean,
): ToolResult {
  if (!result.isError) return result;
  const first = result.content?.[0];
  if (first?.type !== 'text' || typeof first.text !== 'string') return result;
  let payload: any;
  try {
    payload = JSON.parse(first.text);
  } catch {
    const executionStatus = actionDispatched ? 'unknown' : 'not_dispatched';
    const unknown = executionStatus === 'unknown';
    return {
      ...result,
      content: [
        {
          ...first,
          text: JSON.stringify({
            success: false,
            status: unknown ? 'unknown' : 'blocked',
            requestDispatched: unknown,
            retry: !unknown,
            error: first.text,
            interaction: makeInteractionOutcome(
              executionStatus,
              'not_requested',
              first.text,
              unknown ? 1 : 0,
            ),
          }),
        },
        ...result.content.slice(1),
      ],
    };
  }
  if (!payload || typeof payload !== 'object' || payload.interaction) return result;
  const explicitlyNotDispatched =
    payload.requestDispatched === false || payload.dispatched === false;
  const executionStatus =
    explicitlyNotDispatched || !actionDispatched ? 'not_dispatched' : 'unknown';
  const unknown = executionStatus === 'unknown';
  return {
    ...result,
    content: [
      {
        ...first,
        text: JSON.stringify({
          ...payload,
          status: payload.status ?? (unknown ? 'unknown' : 'blocked'),
          requestDispatched: payload.requestDispatched ?? unknown,
          retry: payload.retry ?? !unknown,
          interaction: makeInteractionOutcome(
            executionStatus,
            'not_requested',
            typeof payload.error === 'string' ? payload.error : undefined,
            unknown ? 1 : 0,
          ),
        }),
      },
      ...result.content.slice(1),
    ],
  };
}

export function pointerFailure(error: PointerTargetError, actionDispatched: boolean): ToolResult {
  const response =
    error.reason === 'target_occluded' && !actionDispatched
      ? createTargetOccludedResponse(error)
      : createInteractionErrorResponse(
          error.message,
          makeInteractionOutcome(
            actionDispatched ? 'unknown' : 'not_dispatched',
            'not_requested',
            error.reason,
            actionDispatched ? 1 : 0,
          ),
          {
            status: actionDispatched ? 'unknown' : 'blocked',
            requestDispatched: actionDispatched,
            retry: !actionDispatched,
          },
        );
  if (!error.occludedBy) return response;
  const first = response.content[0];
  if (first?.type !== 'text' || typeof first.text !== 'string') return response;
  try {
    const payload = JSON.parse(first.text);
    return {
      ...response,
      content: [
        {
          ...first,
          text: JSON.stringify({
            ...payload,
            status: payload.status ?? (actionDispatched ? 'unknown' : 'blocked'),
            requestDispatched: payload.requestDispatched ?? actionDispatched,
            occludedBy: error.occludedBy,
          }),
        },
        ...response.content.slice(1),
      ],
    };
  } catch {
    return response;
  }
}
