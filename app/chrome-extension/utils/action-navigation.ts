import { throwIfAborted } from './action-abort';

type NavigationState =
  { status: 'pending'; url: string } | { status: 'committed'; documentId: string };

// This is an observation of browser events, not proof of what initiated the navigation.
export function watchActionNavigation(tabId: number) {
  const events = chrome.webNavigation;
  let state: NavigationState | undefined;
  let wake: (() => void) | undefined;
  const isMainFrame = (event: { tabId: number; frameId: number }) =>
    event.tabId === tabId && event.frameId === 0;
  const onStart = (event: chrome.webNavigation.WebNavigationParentedCallbackDetails) => {
    if (isMainFrame(event)) state = { status: 'pending', url: event.url };
  };
  const onCommit = (event: chrome.webNavigation.WebNavigationTransitionCallbackDetails) => {
    if (!isMainFrame(event) || !event.documentId) return;
    if (event.documentLifecycle && event.documentLifecycle !== 'active') return;
    state = { status: 'committed', documentId: event.documentId };
    wake?.();
  };
  const onError = (event: chrome.webNavigation.WebNavigationFramedErrorCallbackDetails) => {
    if (isMainFrame(event) && state?.status === 'pending' && state.url === event.url) {
      state = undefined;
      wake?.();
    }
  };
  events?.onBeforeNavigate?.addListener?.(onStart);
  events?.onCommitted?.addListener?.(onCommit);
  events?.onErrorOccurred?.addListener?.(onError);

  return {
    get state() {
      return state;
    },
    async waitForCommit(signal?: AbortSignal, pendingUrl?: string) {
      if (pendingUrl && state?.status !== 'pending') state = { status: 'pending', url: pendingUrl };
      if (state?.status !== 'pending') return;
      throwIfAborted(signal, 'while waiting for navigation');
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', done);
          wake = undefined;
          resolve();
        };
        const timer = setTimeout(done, 1500);
        wake = done;
        signal?.addEventListener('abort', done, { once: true });
      });
      throwIfAborted(signal, 'while waiting for navigation');
    },
    stop() {
      events?.onBeforeNavigate?.removeListener?.(onStart);
      events?.onCommitted?.removeListener?.(onCommit);
      events?.onErrorOccurred?.removeListener?.(onError);
      wake?.();
    },
  };
}
