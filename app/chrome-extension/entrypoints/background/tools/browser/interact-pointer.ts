import { projectFramePoint } from '@/utils/frame-coordinates';
import { executeInPage } from './in-page-engine';
import { readPointerEvidence } from './action-pipeline';
import type { InteractIndexParams } from './interact-index';

export interface NativeChoiceExpectation {
  type: 'checkbox' | 'radio';
  expectedChecked: boolean;
}

export const unverifiedNativeChoice =
  'The label click was dispatched but the checked state could not be verified. Observe the control before retrying.';

export async function verifyNativeChoiceCommitment(
  tabId: number,
  index: number | string,
  documentId: string | undefined,
  choice: NativeChoiceExpectation,
): Promise<boolean> {
  if (!documentId) return false;
  try {
    const [read] = await executeInPage(
      { tabId, documentIds: [documentId] },
      'inPageVerifyInputCommitment',
      [index, String(choice.expectedChecked)],
    );
    return read?.result?.inputType === choice.type && read.result.committed === true;
  } catch {
    return false;
  }
}

export class PointerTargetError extends Error {
  constructor(
    readonly reason: string,
    message: string,
    readonly occludedBy?: string,
  ) {
    super(message);
  }
}

export function createPointerTargetVerifier(
  targetScope: chrome.scripting.InjectionTarget,
  action: NonNullable<InteractIndexParams['action']>,
  index?: number,
) {
  let targetDocumentId: string | undefined;
  return async (point?: { x: number; y: number }, pointToken?: string) => {
    const targetLabel =
      typeof index === 'number'
        ? `Element [${index}]`
        : `Coordinate (${point?.x ?? '?'}, ${point?.y ?? '?'})`;
    let result;
    try {
      result = await readPointerEvidence(targetScope, action, index, point, pointToken);
    } catch {
      throw new PointerTargetError(
        'target_unverified',
        `${targetLabel} reachability check failed. Observe the page before retrying.`,
      );
    }
    if (targetDocumentId && result?.documentId !== targetDocumentId) {
      throw new PointerTargetError(
        'target_detached',
        `${targetLabel} belongs to a previous document. Observe the page again.`,
      );
    }
    const hit = result?.result;
    if (hit === true && point) {
      targetDocumentId ??= result?.documentId;
      return {
        ...point,
        pointToken,
        frameId: result?.frameId,
        documentId: result?.documentId,
        nativeChoice: undefined,
      };
    }
    if (
      hit &&
      Number.isFinite(hit.x) &&
      Number.isFinite(hit.y) &&
      (!point || (point.x === hit.x && point.y === hit.y))
    ) {
      targetDocumentId ??= result?.documentId;
      return {
        x: hit.x as number,
        y: hit.y as number,
        pointToken: typeof hit.pointToken === 'string' ? hit.pointToken : pointToken,
        frameId: result?.frameId,
        documentId: result?.documentId,
        nativeChoice: hit.nativeChoice as NativeChoiceExpectation | undefined,
      };
    }

    const reason = hit === null ? 'occluded' : (hit?.reason ?? 'unverified');
    const occludedBy = typeof hit?.occludedBy === 'string' ? hit.occludedBy : undefined;
    const detail = occludedBy ? ` by ${occludedBy}` : '';
    const explanation = typeof hit?.detail === 'string' && hit.detail ? ` (${hit.detail})` : '';
    const recovery =
      reason === 'occluded'
        ? 'Observe the page before retrying. For a nonessential popup, use its close ref or browserpaw dismiss --max 1, then re-observe.'
        : 'Observe the page before retrying.';
    throw new PointerTargetError(
      `target_${reason}`,
      `${targetLabel} is ${String(reason).replaceAll('_', ' ')}${detail}${explanation}. ${recovery}`,
      occludedBy,
    );
  };
}

/**
 * Resolve an indexed drag endpoint in the current top-level viewport.
 */
export async function resolveDragEndPoint(
  tabId: number,
  end: InteractIndexParams['end'],
  frameId?: number,
): Promise<{ x: number; y: number } | null> {
  if (!end) return null;
  if (typeof end.index === 'number' && end.index > 0) {
    const lookupTarget = frameId === undefined ? { tabId } : { tabId, frameIds: [frameId] };
    let coordResult: any = (
      await executeInPage(lookupTarget, 'inPageGetElementCoordinates', [end.index])
    )?.[0]?.result;
    let endFrameId: number | undefined = frameId;
    if (!coordResult?.success && frameId === undefined) {
      const frameResults = await executeInPage(
        { tabId, allFrames: true },
        'inPageGetElementCoordinates',
        [end.index],
      );
      const match = frameResults.find((r) => r.result?.success);
      if (match?.result) {
        coordResult = match.result;
        endFrameId = match.frameId;
      }
    }
    if (
      coordResult?.success &&
      typeof coordResult.x === 'number' &&
      typeof coordResult.y === 'number'
    ) {
      let endX = coordResult.x;
      let endY = coordResult.y;
      if (endFrameId && endFrameId !== 0 && !coordResult.isFrameCompensated) {
        ({ x: endX, y: endY } = await projectFramePoint(tabId, endFrameId, {
          x: endX - (coordResult.frameOffsetX || 0),
          y: endY - (coordResult.frameOffsetY || 0),
        }));
      }
      return { x: endX, y: endY };
    }
    return null;
  }

  return null;
}
