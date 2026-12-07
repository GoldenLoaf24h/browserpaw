import { throwIfAborted, waitWithAbort } from '@/utils/action-abort';
import { cdpSessionManager, type CdpEventObserver } from '@/utils/cdp-session-manager';
import {
  createMousePressGuard,
  isCdpOutcomeUncertainError,
  raceCdp,
  DialogOpenedError,
} from '@/utils/race-cdp';
import { animateAgentCursor } from './agent-cursor';
import { executeInPage } from './in-page-engine';
import type { InteractIndexParams } from './interact-index';
import { dispatchMouseMovement, isTabActiveForMotion, recordMousePosition } from './interact-mouse';

export interface IndexedDragOutcome {
  dragIntercepted: boolean;
  dndDispatched: boolean;
  dragSteps?: number;
  pointerMove?: unknown;
}

interface IndexedDragOptions {
  tabId: number;
  start: { x: number; y: number };
  dragPoints: Array<{ x: number; y: number }>;
  hasPath: boolean;
  options: Pick<InteractIndexParams, 'dnd' | 'steps' | 'holdMs' | 'humanize'> & {
    prePressDelayMs?: number;
  };
  assertCaptureBinding: () => Promise<void>;
  modifierMask: number;
  actNote: string;
  signal?: AbortSignal;
}

export async function dispatchIndexedDrag({
  tabId,
  start: { x, y },
  dragPoints,
  hasPath,
  options: args,
  assertCaptureBinding,
  modifierMask,
  actNote,
  signal,
}: IndexedDragOptions): Promise<IndexedDragOutcome> {
  const dragOutcome: IndexedDragOutcome = { dragIntercepted: false, dndDispatched: false };
  const endPoint = dragPoints[dragPoints.length - 1];
  const existingDialog = cdpSessionManager.getPendingDialog(tabId);
  if (existingDialog) {
    throw new DialogOpenedError(existingDialog, 'before');
  }
  await cdpSessionManager.withSession(tabId, 'interact-index-drag', async () => {
    await assertCaptureBinding();
    const tabActive = await isTabActiveForMotion(tabId);
    const enableDnd = args.dnd !== false;
    const dragSteps = tabActive
      ? Math.max(2, Math.min(120, args.steps ?? 48))
      : Math.max(1, Math.min(4, args.steps ?? 1));
    const holdMs = Math.max(0, Math.min(1000, args.holdMs ?? (tabActive ? 80 : 0)));
    if (enableDnd) {
      await cdpSessionManager.sendCommand(tabId, 'Input.setInterceptDrags', {
        enabled: true,
      });
    }
    let dragData: any = null;
    let resolveDragIntercepted!: () => void;
    let dragInterceptedResolved = false;
    const dragInterceptedPromise = new Promise<void>((resolve) => {
      resolveDragIntercepted = resolve;
    });
    const notifyDragIntercepted = () => {
      if (dragInterceptedResolved) return;
      dragInterceptedResolved = true;
      resolveDragIntercepted();
    };
    const observer: CdpEventObserver = (tid, method, params) => {
      if (tid === tabId && method === 'Input.dragIntercepted') {
        dragData = (params as any)?.data ?? null;
        if (dragData) {
          notifyDragIntercepted();
        }
      }
    };
    cdpSessionManager.addCdpEventObserver(observer);
    // A failed drag must never leave the left button down on the page.
    const dragMouseGuard = createMousePressGuard(
      (params) => raceCdp(tabId, 'Input.dispatchMouseEvent', params),
      {
        type: 'mouseReleased',
        x: endPoint.x,
        y: endPoint.y,
        button: 'left',
        buttons: 0,
        clickCount: 1,
        modifiers: modifierMask,
      },
    );
    try {
      const startX = x;
      const startY = y;

      if (tabActive) {
        await dispatchMouseMovement(tabId, startX, startY, modifierMask, false);
      }
      const dragPrePress = Math.max(
        0,
        Math.min(300, args.prePressDelayMs ?? (args.humanize === true ? 80 : 0)),
      );
      if (dragPrePress > 0) {
        await new Promise((r) => setTimeout(r, dragPrePress));
      }

      throwIfAborted(signal, 'before drag mousePressed');
      await dragMouseGuard.press({
        type: 'mousePressed',
        x: startX,
        y: startY,
        button: 'left',
        buttons: 1,
        clickCount: 1,
        modifiers: modifierMask,
      });
      if (holdMs > 0) {
        await waitWithAbort(holdMs, signal, 'during drag hold');
      }

      // Concurrently animate virtual cursor to drag destination during physical drag
      const dragCursorArrivalPromise = tabActive
        ? animateAgentCursor(tabId, endPoint.x, endPoint.y, {
            immediate: false,
            waitForArrival: true,
            timeoutMs: 350,
            actionNote: actNote,
          })
        : Promise.resolve();

      const dispatchMoveStep = async (
        moveX: number,
        moveY: number,
        swallowUncertainWithoutDragData: boolean,
      ): Promise<boolean> => {
        if (dragData) return true;
        const movePromise = raceCdp(tabId, 'Input.dispatchMouseEvent', {
          type: 'mouseMoved',
          x: moveX,
          y: moveY,
          button: 'left',
          buttons: 1,
          modifiers: modifierMask,
        });
        void movePromise.catch(() => {});
        const outcome = await Promise.race([
          movePromise.then(
            () => ({ kind: 'moved' as const }),
            (error: unknown) => ({ kind: 'error' as const, error }),
          ),
          dragInterceptedPromise.then(() => ({ kind: 'intercepted' as const })),
        ]);
        if (outcome.kind === 'intercepted') {
          return true;
        }
        if (outcome.kind === 'error') {
          if (
            isCdpOutcomeUncertainError(outcome.error) &&
            (dragData || swallowUncertainWithoutDragData)
          ) {
            return true;
          }
          throw outcome.error;
        }
        return Boolean(dragData);
      };

      if (hasPath) {
        for (let pi = 1; pi < dragPoints.length && !dragData; pi++) {
          throwIfAborted(signal, 'during drag step');
          const pt = dragPoints[pi];
          const intercepted = await dispatchMoveStep(Math.round(pt.x), Math.round(pt.y), false);
          if (intercepted) break;
          if (tabActive) {
            await new Promise((r) => setTimeout(r, 16));
          }
        }
      } else {
        // D2 fix (TESTING-NOTES #43): after dragIntercepted fires, Chrome
        // stops acking Input.dispatchMouseEvent entirely - the old loop
        // kept blind-sending mouseMoved and hung 30s+. Bail out of the
        // move loop the moment interception is observed; dispatchDragEvent
        // below completes the HTML5 drag without any further input acks.
        let dragIntercepted = false;
        for (let i = 1; i <= dragSteps && !dragIntercepted; i++) {
          throwIfAborted(signal, 'during drag step');
          const curX = Math.round(startX + (endPoint.x - startX) * (i / dragSteps));
          const curY = Math.round(startY + (endPoint.y - startY) * (i / dragSteps));
          dragIntercepted = await dispatchMoveStep(curX, curY, true);
          if (!dragIntercepted && tabActive) {
            await new Promise((r) => setTimeout(r, 12));
          }
        }
      }
      if (enableDnd && !dragData) {
        const deadline = Date.now() + (tabActive ? 300 : 25);
        const pollMs = tabActive ? 25 : 10;
        while (!dragData && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, pollMs));
        }
      }
      if (dragData) {
        await cdpSessionManager.sendCommand(tabId, 'Input.dispatchDragEvent', {
          type: 'dragEnter',
          x: endPoint.x,
          y: endPoint.y,
          data: dragData,
          modifiers: modifierMask,
        });
        await cdpSessionManager.sendCommand(tabId, 'Input.dispatchDragEvent', {
          type: 'dragOver',
          x: endPoint.x,
          y: endPoint.y,
          data: dragData,
          modifiers: modifierMask,
        });
        await cdpSessionManager.sendCommand(tabId, 'Input.dispatchDragEvent', {
          type: 'drop',
          x: endPoint.x,
          y: endPoint.y,
          data: dragData,
          modifiers: modifierMask,
        });
        dragOutcome.dndDispatched = true;
      }
      // Wait for concurrent visual cursor drag arrival before releasing
      await dragCursorArrivalPromise;
      dragOutcome.dragIntercepted = Boolean(dragData);
      dragOutcome.dragSteps = hasPath ? dragPoints.length - 1 : dragSteps;
      // CDP-synthetic pointer drags: deliver one final pointermove to
      // the element under the press point, because hit-tested moves
      // stop reaching narrow targets (resize handles, sliders) once
      // the cursor outruns them. HTML5 drags skip this: they consume
      // dragIntercepted data instead of pointermove.
      if (!dragData && !hasPath) {
        try {
          const pmResult = (
            await executeInPage({ tabId }, 'inPagePointerDragMove', [x, y, endPoint.x, endPoint.y])
          )?.[0]?.result;
          dragOutcome.pointerMove = pmResult ?? null;
        } catch (pmErr) {
          dragOutcome.pointerMove = {
            error: String(pmErr instanceof Error ? pmErr.message : pmErr),
          };
        }
      }
      await dragMouseGuard.release({
        type: 'mouseReleased',
        x: endPoint.x,
        y: endPoint.y,
        button: 'left',
        buttons: 0,
        clickCount: 1,
        modifiers: modifierMask,
      });
      if (tabActive) {
        await animateAgentCursor(tabId, endPoint.x, endPoint.y, {
          immediate: true,
          waitForArrival: false,
        });
      }
      recordMousePosition(tabId, { x: endPoint.x, y: endPoint.y });
    } finally {
      notifyDragIntercepted();
      cdpSessionManager.removeCdpEventObserver(observer);
      await dragMouseGuard.compensate();
      if (enableDnd) {
        try {
          await cdpSessionManager.sendCommand(tabId, 'Input.setInterceptDrags', {
            enabled: false,
          });
        } catch {}
      }
    }
  });
  return dragOutcome;
}
