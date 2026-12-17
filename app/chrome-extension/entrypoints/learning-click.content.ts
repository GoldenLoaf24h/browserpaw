import {
  LEARNING_CLICK_ROLES,
  learningHostAllowed,
  type LearningClickRole,
} from 'chrome-mcp-shared';
import { LEARNING_MESSAGE_TYPES } from '@/common/message-types';

/**
 * Opt-in human click capture.
 *
 * This content script never decides whether learning is enabled: the background
 * worker forwards candidates to the native host only for eligible
 * hosts. It transmits a coarse role plus a structure-only digest and a timestamp.
 * It never reads or transmits page text, URLs, attributes (besides `href`
 * presence), coordinates, DOM ids, or user input.
 *
 * It is registered at runtime (never a global manifest script) only for eligible
 * hosts, and each injected instance consults the shared settings first so
 * it stops doing any work (including hashing) the instant capture is turned off.
 */

const ACTIONABLE_SELECTOR = [
  'button',
  'a[href]',
  '[role="button"]',
  '[role="link"]',
  '[role="tab"]',
  '[role="menuitem"]',
  '[role="menuitemcheckbox"]',
  '[role="menuitemradio"]',
  'summary',
].join(',');

const MAX_PATH_DEPTH = 8;
const DEDUPE_WINDOW_MS = 250;
const DEDUPE_MAX_ENTRIES = 200;
const DEDUPE_TTL_MS = 5_000;

// The content script reads the SAME settings key the background persists to
// chrome.storage.local (default-exposed to extension content scripts). One key,
// no duplicated policy store: injected instances go inert the moment clicks are
// disabled or the current host is excluded.
const SETTINGS_STORAGE_KEY = 'browserpawLearningSettings';

interface CapturePolicy {
  enabled: boolean;
  hosts: string[];
  excludedHosts?: string[];
}

let policy: CapturePolicy = { enabled: false, hosts: [] };

function applyPolicy(raw: unknown): void {
  const record = raw as (Partial<CapturePolicy> & { clicksEnabled?: boolean }) | undefined;
  const hosts = Array.isArray(record?.hosts)
    ? record.hosts.filter((host): host is string => typeof host === 'string')
    : [];
  policy = {
    enabled: record?.clicksEnabled === true,
    hosts,
    excludedHosts:
      !hosts.length && Array.isArray(record?.excludedHosts) ? record.excludedHosts : undefined,
  };
}

function hostAllowed(host: string): boolean {
  return learningHostAllowed(policy, host);
}

function classifyRole(element: Element): LearningClickRole | undefined {
  const roleAttr = (element.getAttribute('role') || '').toLowerCase();
  if (roleAttr === 'button') return 'button';
  if (roleAttr === 'link') return 'link';
  if (roleAttr === 'tab') return 'tab';
  if (roleAttr === 'menuitem' || roleAttr === 'menuitemcheckbox' || roleAttr === 'menuitemradio') {
    return 'menuitem';
  }
  const tag = element.tagName.toLowerCase();
  if (tag === 'button') return 'button';
  if (tag === 'a' && element.hasAttribute('href')) return 'link';
  if (tag === 'summary') return 'summary';
  return undefined;
}

function sameTagIndex(element: Element): number {
  let index = 0;
  let sibling = element.previousElementSibling;
  while (sibling) {
    if (sibling.tagName === element.tagName) index += 1;
    sibling = sibling.previousElementSibling;
  }
  return index;
}

/** Structure-only ancestry: tag names and same-tag sibling indices. No text/attributes. */
function structurePath(element: Element): string {
  const parts: string[] = [];
  let node: Element | null = element;
  let depth = 0;
  while (node && node.nodeType === 1 && depth < MAX_PATH_DEPTH) {
    parts.unshift(`${node.tagName.toLowerCase()}:${sameTagIndex(node)}`);
    node = node.parentElement;
    depth += 1;
  }
  return parts.join('/');
}

async function sha256Hex(input: string): Promise<string | undefined> {
  const subtle = globalThis.crypto?.subtle;
  // crypto.subtle is unavailable on insecure origins (plain http non-localhost).
  if (!subtle) return undefined;
  const digest = await subtle.digest('SHA-256', new TextEncoder().encode(input));
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

function initLearningClickCapture(): void {
  const recent = new Map<string, number>();

  void chrome.storage?.local
    ?.get?.(SETTINGS_STORAGE_KEY)
    .then((stored) => applyPolicy(stored?.[SETTINGS_STORAGE_KEY]))
    .catch(() => {});
  chrome.storage?.onChanged?.addListener?.((changes, areaName) => {
    if (areaName !== 'local' || !(SETTINGS_STORAGE_KEY in changes)) return;
    applyPolicy(changes[SETTINGS_STORAGE_KEY]?.newValue);
  });

  const prune = (now: number) => {
    if (recent.size <= DEDUPE_MAX_ENTRIES) return;
    for (const [key, at] of recent) {
      if (now - at > DEDUPE_TTL_MS) recent.delete(key);
    }
  };

  document.addEventListener(
    'click',
    (event) => {
      try {
        // Cheap gate first: no closest()/hashing while capture is off or the host
        // is excluded. Keeps already-injected listeners inert.
        if (!policy.enabled || !hostAllowed(location.hostname.toLowerCase())) return;
        if (!event.isTrusted || event.button !== 0) return;
        const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
        const raw = (path[0] as Node | undefined) ?? (event.target as Node | null);
        if (!raw || raw.nodeType !== 1) return;
        const element =
          path.find(
            (node): node is Element => node instanceof Element && node.matches(ACTIONABLE_SELECTOR),
          ) ?? (raw as Element).closest(ACTIONABLE_SELECTOR);
        if (!element) return;
        const role = classifyRole(element);
        if (!role || !(LEARNING_CLICK_ROLES as readonly string[]).includes(role)) return;

        const structure = structurePath(element);
        const now = Date.now();
        const dedupeKey = role + '|' + structure;
        const last = recent.get(dedupeKey);
        if (last !== undefined && now - last < DEDUPE_WINDOW_MS) return;
        recent.set(dedupeKey, now);
        prune(now);

        void sha256Hex(structure)
          .then((fingerprint) => {
            if (!fingerprint) return;
            void chrome.runtime
              .sendMessage({
                type: LEARNING_MESSAGE_TYPES.CLICK_CANDIDATE,
                role,
                fingerprint,
                observedAt: now,
              })
              .catch(() => {});
          })
          .catch(() => {});
      } catch {
        // Capture must never break the host page.
      }
    },
    true,
  );
}

export default defineContentScript({
  matches: ['<all_urls>'],
  allFrames: false,
  runAt: 'document_start',
  registration: 'runtime',
  main() {
    initLearningClickCapture();
  },
});
