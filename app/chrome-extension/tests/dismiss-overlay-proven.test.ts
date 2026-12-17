import { afterEach, describe, expect, it, vi } from 'vitest';
import { inPageDismissOverlays } from '../entrypoints/background/tools/browser/dom-indexer';

const originalHitTest = Object.getOwnPropertyDescriptor(document, 'elementFromPoint');

function box(el: Element, left: number, top: number, width: number, height: number) {
  el.getBoundingClientRect = () => new DOMRect(left, top, width, height);
}

function hitTest(hit: (x: number, y: number) => Element | null) {
  Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: hit });
}

afterEach(() => {
  document.body.replaceChildren();
  if (originalHitTest) Object.defineProperty(document, 'elementFromPoint', originalHitTest);
  else Reflect.deleteProperty(document, 'elementFromPoint');
});
describe('dismiss only proven overlays', () => {
  it.each([
    '<svg class="icon-close"></svg>',
    '<img alt="关闭广告">',
    '<button>暂不登录</button>',
    '<span style="cursor:pointer">以后再说</span>',
  ])('recognizes %s in a floating popup', (markup) => {
    document.body.innerHTML = `<div class="popup" style="position:fixed">${markup}</div>`;
    const popup = document.querySelector('div')!;
    const control = popup.firstElementChild!;
    box(popup, 0, 0, 410, 240);
    box(control, 370, 10, 20, 20);
    hitTest(() => control);
    control.addEventListener('click', () => popup.remove());
    expect(inPageDismissOverlays().dismissedCount).toBe(1);
  });

  it.each(['Accept all', '同意', 'Close account', 'Delete', 'Save and close'])(
    'does not treat %s as dismissal even with a close class and icon',
    (label) => {
      document.body.innerHTML = `<div class="cookie-banner" style="position:fixed">Cookie privacy <button class="close-btn">${label}<span>×</span></button></div>`;
      const popup = document.querySelector('div')!;
      const control = document.querySelector('button')!;
      box(popup, 0, 0, 410, 240);
      box(control, 370, 10, 20, 20);
      box(control.firstElementChild!, 370, 10, 20, 20);
      hitTest(() => control.firstElementChild);
      const click = vi.fn();
      control.addEventListener('click', click);
      expect(inPageDismissOverlays().overlays).toHaveLength(0);
      expect(click).not.toHaveBeenCalled();
    },
  );

  it('never clicks Cancel inside a normal in-flow banner', () => {
    document.body.innerHTML =
      '<div class="banner" style="width:500px;height:80px"><span>Newsletter</span><button class="close-btn">Cancel</button></div>';
    const banner = document.querySelector('.banner') as HTMLElement;
    const button = banner.querySelector('button') as HTMLElement;
    box(banner, 0, 0, 500, 80);
    box(button, 400, 20, 60, 30);
    const clicked = vi.fn();
    button.addEventListener('click', clicked);
    hitTest(() => button);

    const result = inPageDismissOverlays();

    expect(clicked).not.toHaveBeenCalled();
    expect(result.dismissedCount).toBe(0);
    expect(result.overlays).toEqual([]);
  });

  it('never clicks a close control inside an inline non-modal dialog', () => {
    document.body.innerHTML =
      '<div role="dialog" style="width:500px;height:80px"><span>Inline content</span><button aria-label="Close inline panel">×</button></div>';
    const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
    const button = dialog.querySelector('button') as HTMLElement;
    box(dialog, 0, 0, 500, 80);
    box(button, 400, 20, 30, 30);
    const clicked = vi.fn();
    button.addEventListener('click', clicked);
    hitTest(() => button);

    const result = inPageDismissOverlays();

    expect(clicked).not.toHaveBeenCalled();
    expect(result.dismissedCount).toBe(0);
    expect(result.overlays).toEqual([]);
  });

  it('does not authorize a fixed layer without hit-test evidence', () => {
    document.body.innerHTML =
      '<div class="floating-panel" style="position:fixed"><button aria-label="Close panel">×</button></div>';
    const panel = document.querySelector('.floating-panel') as HTMLElement;
    const close = panel.querySelector('button') as HTMLElement;
    box(panel, 100, 100, 120, 40);
    box(close, 150, 112, 16, 16);
    const clicked = vi.fn();
    close.addEventListener('click', clicked);

    const result = inPageDismissOverlays();

    expect(clicked).not.toHaveBeenCalled();
    expect(result.dismissedCount).toBe(0);
    expect(result.overlays).toEqual([]);
  });

  it('dismisses a small fixed layer with a tiny close control and no corner placement', () => {
    document.body.innerHTML =
      '<div class="floating-panel" style="position:fixed;z-index:1"><button aria-label="Close panel">×</button></div>';
    const panel = document.querySelector('.floating-panel') as HTMLElement;
    const close = panel.querySelector('button') as HTMLElement;
    box(panel, 100, 100, 120, 40);
    box(close, 150, 112, 16, 16);
    close.addEventListener('click', () => panel.remove());
    hitTest((x, y) => (x >= 150 && x < 166 && y >= 112 && y < 128 ? close : panel));

    const result = inPageDismissOverlays();

    expect(result.dismissedCount).toBe(1);
    expect(result.overlays[0]).toMatchObject({ action: 'clicked_close_button', dismissed: true });
  });

  it('dismisses an absolute layer with explicit data-dismiss semantics', () => {
    document.body.innerHTML =
      '<div style="position:absolute;top:200px;left:50px"><button data-dismiss="toast">Dismiss</button></div>';
    const layer = document.body.firstElementChild as HTMLElement;
    const close = layer.querySelector('button') as HTMLElement;
    box(layer, 50, 200, 200, 40);
    box(close, 210, 210, 20, 20);
    close.addEventListener('click', () => layer.remove());
    hitTest((x, y) => (x >= 210 && x < 230 && y >= 210 && y < 230 ? close : layer));

    const result = inPageDismissOverlays();

    expect(result.dismissedCount).toBe(1);
    expect(result.overlays[0].action).toBe('clicked_close_button');
  });

  it('does not auto-click generic Cancel or Escape on a destructive dialog', () => {
    document.body.innerHTML =
      '<div role="alertdialog" style="position:fixed"><p>Delete this item?</p><button id="cancel">Cancel</button><button>Delete</button></div>';
    const dialog = document.querySelector('[role="alertdialog"]') as HTMLElement;
    box(dialog, 100, 100, 400, 200);
    const cancel = dialog.querySelector('#cancel') as HTMLElement;
    box(cancel, 300, 260, 60, 30);
    const cancelClick = vi.fn();
    cancel.addEventListener('click', cancelClick);
    hitTest(() => cancel);

    const result = inPageDismissOverlays({ collectClickTargets: true });

    expect(cancelClick).not.toHaveBeenCalled();
    expect(result.overlays).toEqual([]);
  });

  it('allows an explicit close control on a destructive dialog without clicking Cancel', () => {
    document.body.innerHTML =
      '<div role="alertdialog" style="position:fixed"><p>Delete this item?</p><button id="cancel">Cancel</button><button id="delete">Delete</button><button id="close" aria-label="Close dialog">×</button></div>';
    const dialog = document.querySelector('[role="alertdialog"]') as HTMLElement;
    box(dialog, 100, 100, 400, 200);
    const cancel = dialog.querySelector('#cancel') as HTMLElement;
    const close = dialog.querySelector('#close') as HTMLElement;
    box(cancel, 300, 260, 60, 30);
    box(close, 470, 110, 16, 16);
    const cancelClick = vi.fn();
    cancel.addEventListener('click', cancelClick);
    close.addEventListener('click', () => dialog.remove());
    hitTest((x, y) => (x >= 470 && x < 486 && y >= 110 && y < 126 ? close : dialog));

    const result = inPageDismissOverlays();

    expect(cancelClick).not.toHaveBeenCalled();
    expect(result.dismissedCount).toBe(1);
    expect(result.overlays[0].buttonText).toBe('Close dialog');
  });
});
