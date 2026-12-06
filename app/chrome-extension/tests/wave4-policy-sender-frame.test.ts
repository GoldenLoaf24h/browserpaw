import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { installAccessibilityTreeHelper } from '../inject-scripts/accessibility-tree-helper.js';
import { resolveFrameTargetOrigin } from '../inject-scripts/accessibility/frame-bridge.js';

type Listener = (
  request: unknown,
  sender: { id?: string } | undefined,
  sendResponse: (response: unknown) => void,
) => boolean | undefined;

function loadHelper(file: string, globals: Record<string, unknown>) {
  let listener: Listener | null = null;
  const chromeMock = {
    runtime: {
      id: 'ext-1',
      onMessage: {
        addListener: vi.fn((fn: Listener) => {
          listener = fn;
        }),
      },
    },
  };
  const source = fs.readFileSync(path.resolve(__dirname, '../inject-scripts', file), 'utf8');
  const names = Object.keys(globals);
  const values = names.map((name) => globals[name]);
  const run = new Function(...names, 'chrome', source);
  run(...values, chromeMock);
  expect(typeof listener).toBe('function');
  return { listener: listener as unknown as Listener, chromeMock };
}

afterEach(() => {
  vi.restoreAllMocks();
  delete (window as any).__KEYBOARD_HELPER_INITIALIZED__;
  delete (window as any).__NETWORK_CAPTURE_HELPER_INITIALIZED__;
  delete (window as any).__ACCESSIBILITY_TREE_HELPER_INITIALIZED__;
});

describe('wave4 content-script sender validation', () => {
  it('keyboard-helper fails closed on missing or mismatched sender ids', () => {
    (window as any).__KEYBOARD_HELPER_INITIALIZED__ = false;
    const { listener } = loadHelper('keyboard-helper.js', { window, document });
    const response = vi.fn();
    expect(listener({ action: 'chrome_keyboard_ping' }, undefined, response)).toBe(false);
    expect(listener({ action: 'chrome_keyboard_ping' }, { id: 'other-ext' }, response)).toBe(false);
    expect(response).not.toHaveBeenCalled();
    expect(listener({ action: 'chrome_keyboard_ping' }, { id: 'ext-1' }, response)).toBe(false);
    expect(response).toHaveBeenCalledWith({ status: 'pong', initialized: true });
  });

  it('network-helper fails closed on missing or mismatched sender ids', () => {
    (window as any).__NETWORK_CAPTURE_HELPER_INITIALIZED__ = false;
    const { listener } = loadHelper('network-helper.js', { window });
    const response = vi.fn();
    expect(listener({ action: 'chrome_network_request_ping' }, undefined, response)).toBe(false);
    expect(listener({ action: 'chrome_network_request_ping' }, { id: 'other-ext' }, response)).toBe(
      false,
    );
    expect(response).not.toHaveBeenCalled();
    expect(listener({ action: 'chrome_network_request_ping' }, { id: 'ext-1' }, response)).toBe(
      false,
    );
    expect(response).toHaveBeenCalledWith({ status: 'pong' });
  });

  it('accessibility-tree-helper fails closed on missing or mismatched sender ids', () => {
    (window as any).__ACCESSIBILITY_TREE_HELPER_INITIALIZED__ = false;
    let listener: Listener | null = null;
    (globalThis as any).chrome = {
      runtime: {
        id: 'ext-1',
        onMessage: {
          addListener: vi.fn((fn: Listener) => {
            listener = fn;
          }),
          removeListener: vi.fn(),
        },
      },
    };
    installAccessibilityTreeHelper();
    expect(typeof listener).toBe('function');
    const response = vi.fn();
    expect(listener!({ action: 'chrome_read_page_ping' }, undefined, response)).toBe(false);
    expect(listener!({ action: 'chrome_read_page_ping' }, { id: 'other-ext' }, response)).toBe(
      false,
    );
    expect(response).not.toHaveBeenCalled();
    expect(listener!({ action: 'chrome_read_page_ping' }, { id: 'ext-1' }, response)).toBe(false);
    expect(response).toHaveBeenCalledWith({ status: 'pong' });
  });
});

describe('wave4 frame bridge origin targeting', () => {
  it('uses the explicit iframe src origin when the frame window is not readable', () => {
    const frame = document.createElement('iframe');
    frame.src = 'https://other.test/page';
    const contentWindow = { location: { origin: 'null' } };
    expect(resolveFrameTargetOrigin(frame, contentWindow)).toBe('https://other.test');
  });

  it('uses the embedder origin for same-origin about:blank frames and wildcard only for sandboxed frames', () => {
    const inherited = document.createElement('iframe');
    const inheritedWindow = { location: { origin: 'null' } };
    expect(resolveFrameTargetOrigin(inherited, inheritedWindow)).toBe(location.origin);

    const sandboxed = document.createElement('iframe');
    sandboxed.setAttribute('sandbox', 'allow-scripts');
    expect(resolveFrameTargetOrigin(sandboxed, inheritedWindow)).toBe('*');
  });

  it('uses the wildcard for opaque data: frames that cannot inherit the embedder origin', () => {
    const frame = document.createElement('iframe');
    frame.src = 'data:text/html,<p>opaque</p>';
    const contentWindow = { location: { origin: 'null' } };
    expect(resolveFrameTargetOrigin(frame, contentWindow)).toBe('*');
  });

  it('uses the wildcard for sandboxed http(s) frames unless allow-same-origin is present', () => {
    const opaque = document.createElement('iframe');
    opaque.src = 'https://other.test/frame';
    opaque.setAttribute('sandbox', 'allow-scripts');
    const contentWindow = { location: { origin: 'null' } };
    expect(resolveFrameTargetOrigin(opaque, contentWindow)).toBe('*');

    const sameOriginSandbox = document.createElement('iframe');
    sameOriginSandbox.src = 'https://other.test/frame';
    sameOriginSandbox.setAttribute('sandbox', 'allow-scripts allow-same-origin');
    expect(resolveFrameTargetOrigin(sameOriginSandbox, contentWindow)).toBe('https://other.test');
  });
});
