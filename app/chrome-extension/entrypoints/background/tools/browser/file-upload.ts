import { createErrorResponse, ToolResult } from '../../../../common/tool-handler';
import { BaseBrowserToolExecutor } from '../base-browser';
import { TOOL_NAMES } from 'chrome-mcp-shared';
import { cdpSessionManager, type CdpEventObserver } from '../../../../utils/cdp-session-manager';
import { DIAGNOSTIC_REFRESH_GUIDANCE } from './dom-indexer/inpage-diagnostics';
import { sendFileOperationToNative, cancelFileOperation } from '../../native-host';
import { interactIndexTool } from './interact-index';
import { resolveTargetLocation } from './unified-locator';
import { sessionTabAffinity } from '../../../../utils/session-tab-affinity';
import { attachActionReceipt } from '../../../../utils/action-receipt';
import { isCdpOutcomeUncertainError } from '../../../../utils/race-cdp';
import { logUnexpectedToolError } from '../../../../utils/restricted-url';
import { snapshotCacheManager } from '../../../../utils/snapshot-cache-manager';
import {
  FileBackingLeaseManager,
  type FileBackingConsumer,
  type FileBackingHandle,
  type FileBackingLease,
} from '../../../../utils/file-backing-lease';

interface FileUploadToolParams {
  selector?: string; // CSS selector for the file input element
  index?: number | string; // Compact 1-based numeric index or ref string from chrome_read_dom
  clickTargetIndex?: number | string; // Compact 1-based numeric index or ref string to click to trigger file chooser dialog
  role?: string; // Semantic target: ARIA role (optionally combined with targetText as accessible name)
  targetText?: string; // Semantic target: visible text or accessible name
  label?: string; // Semantic target: associated form label
  exact?: boolean; // Require exact semantic text/label matching
  click?: boolean; // Force the file chooser interception path for the resolved target
  filePath?: string; // Local file path
  fileUrl?: string; // URL to download file from
  base64Data?: string; // Base64 encoded file data
  fileName?: string; // Optional filename when using base64 or URL
  multiple?: boolean; // Whether to allow multiple files
  filePaths?: string[];
  tabId?: number; // Target existing tab id
  frameId?: number; // Explicit frame containing the file input
  windowId?: number; // When no tabId, pick active tab from this window
  sessionId?: string; // Session affinity identifier
  sessionContext?: string;
}

interface UploadTargetSummary {
  tagName?: string;
  role?: string;
  text?: string;
  id?: string;
  name?: string;
  type?: string;
  accept?: string;
  multiple?: boolean;
  ariaControls?: string;
  testId?: string;
}

interface UploadClickTarget {
  index?: number;
  frameId?: number;
  backendNodeId?: number;
  sessionId?: string;
}

class UploadTriggerTargetError extends Error {
  constructor(
    readonly clickTarget: UploadClickTarget,
    readonly targetSummary: UploadTargetSummary,
  ) {
    super('Upload target is not a file input; falling back to file chooser interception.');
    this.name = 'UploadTriggerTargetError';
  }
}

const leaseStorage =
  typeof chrome !== 'undefined' && (chrome.storage?.local || chrome.storage?.session)
    ? ((chrome.storage.local || chrome.storage.session) as any)
    : undefined;

export const fileBackingLeaseManager = new FileBackingLeaseManager({
  send: (message, callback) => {
    if (typeof sendFileOperationToNative !== 'function') return false;
    try {
      return sendFileOperationToNative(message, callback);
    } catch {
      return false;
    }
  },
  storage: leaseStorage,
});
/**
 * Tool for uploading files to web forms using Chrome DevTools Protocol
 * Similar to Playwright's setInputFiles implementation
 */
function parseTargetIndex(val: unknown): number | null {
  if (typeof val === 'number') {
    return Number.isSafeInteger(val) && val > 0 ? val : null;
  }
  if (typeof val === 'string') {
    const trimmed = val.trim();
    const match = trimmed.match(/^(?:e|ref_)?(\d+)$/i);
    if (match) {
      const num = parseInt(match[1], 10);
      return Number.isSafeInteger(num) && num > 0 ? num : null;
    }
  }
  return null;
}
function isFileInputNode(
  node: { nodeName: string; attributes?: string[] } | null | undefined,
): boolean {
  if (!node || node.nodeName !== 'INPUT') return false;
  const attrs = node.attributes || [];
  for (let i = 0; i < attrs.length; i += 2) {
    if (attrs[i].toLowerCase() === 'type') {
      return attrs[i + 1]?.toLowerCase() === 'file';
    }
  }
  return false;
}

export class FileUploadTool extends BaseBrowserToolExecutor {
  name = TOOL_NAMES.BROWSER.FILE_UPLOAD;
  constructor() {
    super();
  }

  /**
   * Execute file upload operation using Chrome DevTools Protocol
   */
  async execute(args: FileUploadToolParams): Promise<ToolResult> {
    const startedAt = Date.now();
    const { selector, index, filePath, fileUrl, base64Data, fileName, multiple = false } = args;
    const timings = {
      resolveTargetMs: 0,
      prepareFilesMs: 0,
      interceptChooserMs: 0,
      deliverFilesMs: 0,
    };
    const stages: Array<Record<string, unknown>> = [];

    const hasExplicitClickTarget =
      args.clickTargetIndex !== undefined && args.clickTargetIndex !== null;
    const parsedClickIndex = parseTargetIndex(args.clickTargetIndex);
    if (hasExplicitClickTarget && parsedClickIndex === null) {
      return createErrorResponse(
        `Invalid clickTargetIndex provided for file upload: ${String(args.clickTargetIndex)}`,
      );
    }
    const hasClickTarget = parsedClickIndex !== null;

    const hasExplicitIndex = index !== undefined && index !== null;
    const parsedIndex = parseTargetIndex(index);
    if (hasExplicitIndex && parsedIndex === null) {
      return createErrorResponse(`Invalid index provided for file upload: ${String(index)}`);
    }
    const hasIndex = parsedIndex !== null;

    const targetSelector =
      typeof selector === 'string' && selector.trim() ? selector.trim() : undefined;
    const hasTargetSelector = Boolean(targetSelector);
    const hasSemanticTarget = Boolean(args.role || args.targetText || args.label);

    // Validate input
    if (!hasTargetSelector && !hasIndex && !hasClickTarget && !hasSemanticTarget) {
      return createErrorResponse(
        'Either selector, index, clickTargetIndex, role, text, or label must be provided for file upload',
      );
    }

    if (!filePath && !fileUrl && !base64Data && !args.filePaths?.length) {
      return createErrorResponse('One of filePath, fileUrl, or base64Data must be provided');
    }

    const createdTempFiles: string[] = [];
    let preparedFileMayBeSelected = false;
    let preparedLease: FileBackingLease | null = null;
    let retainedLease: FileBackingLease | null = null;
    let consumer: FileBackingConsumer = {};
    let effectiveIndex: number | undefined = parsedIndex ?? undefined;
    let effectiveFrameId = args.frameId;
    let targetSummary: UploadTargetSummary | undefined;
    let targetResolutionPath: string | undefined;
    let semanticMarkArgs:
      { role?: string; targetText?: string; label?: string; exact?: boolean } | undefined =
      hasSemanticTarget
        ? {
            role: args.role,
            targetText: args.targetText,
            label: args.label,
            exact: args.exact === true,
          }
        : undefined;

    try {
      // Resolve tab
      const tab = await this.resolveAffinityTab({
        tabId: args.tabId,
        windowId: args.windowId,
        sessionId: args.sessionId || (args as any).sessionContext,
      });
      if (!tab.id) return createErrorResponse('No active tab found');
      const tabId = tab.id;
      await fileBackingLeaseManager.start();
      consumer = await this.resolveFileConsumer(tabId, args.frameId);

      const resolveStartedAt = Date.now();
      if (hasSemanticTarget) {
        const resolved = await resolveTargetLocation(tabId, {
          role: args.role,
          targetText: args.targetText,
          label: args.label,
          exact: args.exact === true,
          frameId: args.frameId,
          operation: 'upload',
        });
        if (!resolved.success || resolved.index === undefined) {
          timings.resolveTargetMs = Date.now() - resolveStartedAt;
          const ambiguous = /strict mode|ambiguous|resolved to \d+/i.test(resolved.error || '');
          if (ambiguous || resolved.status === 'cancelled' || resolved.status === 'timeout') {
            return createErrorResponse(
              `Could not resolve upload target${
                resolved.error ? `: ${resolved.error}` : ' to a unique element'
              }`,
            );
          }
        } else {
          effectiveIndex = resolved.index;
          effectiveFrameId = resolved.frameId ?? args.frameId;
          targetResolutionPath = resolved.resolutionPath;
          targetSummary = {
            tagName: resolved.tagName,
            role: resolved.role,
            text: resolved.text,
            type: resolved.inputType,
          };
          semanticMarkArgs = undefined;
        }
      }
      timings.resolveTargetMs = Date.now() - resolveStartedAt;

      // Prepare file paths
      let files: string[] = [];
      const prepareStartedAt = Date.now();

      if (args.filePaths?.length) {
        files = args.filePaths;
      } else if (filePath) {
        // Direct file path provided
        files = [filePath];
      } else if (fileUrl || base64Data) {
        // For URL or base64, we need to use the native messaging host
        // to download or save the file temporarily
        const prepResult = await this.prepareFileFromRemote({
          fileUrl,
          base64Data,
          fileName: fileName || 'uploaded-file',
        });
        if (!prepResult.filePath) {
          if (base64Data && !hasClickTarget) {
            console.warn(
              'Native messaging host unavailable to create temp file for CDP, falling back directly to HTML5 DataTransfer:',
              prepResult.error,
            );
            const dtRes = await this.uploadViaDataTransfer(tabId, {
              index: effectiveIndex ?? index,
              selector: targetSelector,
              frameId: effectiveFrameId,
              files: [{ name: fileName || 'uploaded-file', base64: base64Data }],
            });
            if (dtRes.success) {
              return {
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({
                      success: true,
                      delivery: 'selected',
                      submitted: false,
                      message: 'File(s) selected in the page; form submission is separate',
                      mode: 'html5_datatransfer_fallback',
                      selector: targetSelector,
                      index: effectiveIndex ?? index,
                      fileCount: dtRes.fileCount,
                    }),
                  },
                ],
                isError: false,
              };
            }
            return createErrorResponse(
              dtRes.error || prepResult.error || 'Failed to prepare file for upload',
            );
          }
          return createErrorResponse(prepResult.error || 'Failed to prepare file for upload');
        }
        createdTempFiles.push(prepResult.filePath);
        files = [prepResult.filePath];
        if (prepResult.assetId && prepResult.leaseId) {
          preparedLease = fileBackingLeaseManager.track(
            {
              assetId: prepResult.assetId,
              leaseId: prepResult.leaseId,
              filePath: prepResult.filePath,
              fileName: prepResult.fileName,
              size: prepResult.size,
            },
            consumer,
          );
        }
      }
      timings.prepareFilesMs = Date.now() - prepareStartedAt;

      // Mode 1: Dynamic File Chooser Interception (Ant Design, Element Plus dynamic dialogs)
      if (hasClickTarget || args.click === true) {
        let clickIndex = hasClickTarget ? parsedClickIndex! : effectiveIndex;
        if (args.click === true && clickIndex === undefined && targetSelector) {
          const resolved = await resolveTargetLocation(tabId, {
            selector: targetSelector,
            frameId: args.frameId,
            operation: 'upload',
          });
          if (!resolved.success || resolved.index === undefined) {
            return createErrorResponse(
              `Could not resolve a clickable upload trigger from selector "${targetSelector}"${
                resolved.error ? `: ${resolved.error}` : ''
              }. Omit --click to target a hidden file input directly.`,
            );
          }
          clickIndex = resolved.index;
          effectiveFrameId = resolved.frameId ?? args.frameId;
          targetResolutionPath = resolved.resolutionPath;
        }
        if (clickIndex === undefined) {
          return createErrorResponse(
            '--click requires a target that can be resolved to a clickable element.',
          );
        }
        const chooser = await this.uploadViaFileChooser(
          tabId,
          {
            index: clickIndex,
            frameId: hasClickTarget ? args.frameId : (effectiveFrameId ?? args.frameId),
          },
          files,
        );
        timings.interceptChooserMs += chooser.interceptChooserMs;
        timings.deliverFilesMs += chooser.deliverFilesMs;
        preparedFileMayBeSelected = true;
        retainedLease = await this.retainPreparedLease(preparedLease, 'selected', consumer);

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                success: true,
                delivery: 'selected',
                submitted: false,
                mode: 'file_chooser_dialog_intercept',
                clickTargetIndex: clickIndex,
                backendNodeId: chooser.backendNodeId,
                ...(targetResolutionPath ? { resolutionPath: targetResolutionPath } : {}),
                receipt: {
                  ...chooser.clickSummary?.receipt,
                  hasReceipt: true,
                  fileChooser: {
                    backendNodeId: chooser.backendNodeId,
                    sessionId: chooser.sessionId,
                    requiresAction: false,
                  },
                },
                files,
                stages: [
                  ...stages,
                  { stage: 'resolveTarget', ms: timings.resolveTargetMs },
                  { stage: 'prepareFiles', ms: timings.prepareFilesMs, fileCount: files.length },
                  {
                    stage: 'interceptChooser',
                    ms: chooser.interceptChooserMs,
                    clickTargetIndex: clickIndex,
                  },
                  { stage: 'deliverFiles', ms: chooser.deliverFilesMs, mode: 'file_chooser' },
                ],
                timings: {
                  ...timings,
                  totalMs: Date.now() - startedAt,
                  mode: 'file_chooser_dialog_intercept',
                  delivery: 'selected',
                },
                ...(retainedLease ? this.leaseResult(retainedLease) : {}),
              }),
            },
          ],
          isError: false,
        };
      }

      // Mode 2: Standard file input element (CDP DOM query + DOM.setFileInputFiles)
      let uploadMode = 'cdp_set_file_input_files';
      let fileInputSet = false;
      const withUploadDomains = async (fn: () => Promise<void>): Promise<void> => {
        let domDomainRefHeld = false;
        let runtimeDomainRefHeld = false;
        let domainEpoch: number | undefined;
        try {
          // Capture the tab epoch before acquiring refs so the paired release can be
          // epoch-guarded: if the tab detaches/reconnects mid-upload, a stale release
          // must not decrement a newer session's refcounts.
          domainEpoch = cdpSessionManager.getTabEpoch(tabId);
          // Acquire ref-counted CDP domains so concurrent tool owners on the
          // same tab cannot have their DOM/Runtime domains disabled by us.
          await cdpSessionManager.enableDomain(tabId, 'DOM');
          domDomainRefHeld = true;
          await cdpSessionManager.enableDomain(tabId, 'Runtime');
          runtimeDomainRefHeld = true;
          await fn();
        } finally {
          // Release temporary domain references while the CDP session is still
          // attached, even when upload fails, times out, or falls back.
          if (runtimeDomainRefHeld) {
            await cdpSessionManager
              .disableDomain(tabId, 'Runtime', false, domainEpoch)
              .catch(() => {});
          }
          if (domDomainRefHeld) {
            await cdpSessionManager.disableDomain(tabId, 'DOM', false, domainEpoch).catch(() => {});
          }
        }
      };

      try {
        // Use shared CDP session manager to attach/do work/detach safely
        await cdpSessionManager.withSession(tabId, 'file-upload', () =>
          withUploadDomains(async () => {
            // Get the document
            const { root } = (await cdpSessionManager.sendCommand(tabId, 'DOM.getDocument', {
              depth: -1,
              pierce: true,
            })) as { root: { nodeId: number } };

            // Find the file input element:
            // If index is provided, resolve directly via Isolated World memory map with ephemeral attribute bridge to CDP
            let targetNodeId = 0;
            let targetSessionId: string | undefined;
            const sendToTarget = (method: string, params: object): Promise<any> =>
              targetSessionId === undefined
                ? cdpSessionManager.sendCommand(tabId, method, params)
                : cdpSessionManager.sendFrameCommand(tabId, targetSessionId, method, params);
            if (effectiveIndex !== undefined || hasSemanticTarget) {
              const markerAttr = 'data-cdp-upload-' + Math.random().toString(36).slice(2, 10);
              let markResult: any;
              let markFrameId = effectiveFrameId;
              try {
                const markScript = (
                  targetIdx: number,
                  marker: string,
                  targetSel: string | null,
                  semantic: {
                    role?: string;
                    targetText?: string;
                    label?: string;
                    exact?: boolean;
                  } | null,
                ) => {
                  const isFileInput = (node: Element | null): node is HTMLInputElement =>
                    Boolean(
                      node &&
                      node.tagName === 'INPUT' &&
                      (node.getAttribute('type') || '').toLowerCase() === 'file',
                    );
                  const findFileInputInSubtree = (root: ParentNode): Element | null => {
                    const direct = root.querySelector('input[type="file"]');
                    if (direct) return direct;
                    for (const child of root.querySelectorAll('*')) {
                      const shadow = (child as Element).shadowRoot;
                      if (!shadow) continue;
                      const nested = findFileInputInSubtree(shadow);
                      if (nested) return nested;
                    }
                    return null;
                  };
                  const findTarget = (): Element | null => {
                    if (semantic) {
                      const normalize = (value: string | null | undefined) =>
                        (value || '').replace(/\s+/g, ' ').trim().toLowerCase();
                      const isVisible = (node: Element) => {
                        const style = node.ownerDocument.defaultView?.getComputedStyle(node);
                        if (!style || style.visibility === 'hidden' || style.display === 'none')
                          return false;
                        const rect = node.getBoundingClientRect();
                        return rect.width > 0 && rect.height > 0;
                      };
                      const allElements: Element[] = [];
                      const collect = (root: ParentNode) => {
                        root.querySelectorAll('*').forEach((node) => {
                          allElements.push(node);
                          if (node.shadowRoot) collect(node.shadowRoot);
                        });
                      };
                      collect(document);
                      const textMatches = (
                        node: Element,
                        needle?: string | null,
                        exact?: boolean,
                      ) => {
                        const target = normalize(needle);
                        if (!target) return true;
                        const values = [
                          (node as HTMLElement).innerText,
                          node.textContent,
                          node.getAttribute('aria-label'),
                          node.getAttribute('title'),
                          node.getAttribute('placeholder'),
                        ];
                        return values.some((value) => {
                          const haystack = normalize(value);
                          return exact ? haystack === target : haystack.includes(target);
                        });
                      };
                      const roleMatches = (node: Element, role: string) => {
                        const wanted = normalize(role);
                        const explicit = normalize(node.getAttribute('role'));
                        if (explicit === wanted) return true;
                        const tag = node.tagName.toLowerCase();
                        if (tag === 'input') {
                          const type = normalize((node as HTMLInputElement).type);
                          if (wanted === 'button' && (type === 'button' || type === 'submit'))
                            return true;
                          if (wanted === 'textbox' && type !== 'hidden' && type !== 'file')
                            return true;
                          if (wanted === 'button' && type === 'file') return true;
                        }
                        const implicit: Record<string, string> = {
                          button: 'button',
                          a: 'link',
                          select: 'combobox',
                          textarea: 'textbox',
                          summary: 'button',
                          option: 'option',
                        };
                        return implicit[tag] === wanted;
                      };
                      const visible = allElements.filter(isVisible);
                      if (semantic.label) {
                        for (const node of visible) {
                          if (node.tagName !== 'LABEL') continue;
                          if (!textMatches(node, semantic.label, semantic.exact)) continue;
                          const forId = node.getAttribute('for');
                          const control =
                            (node as HTMLLabelElement).control ||
                            (forId ? node.ownerDocument.getElementById(forId) : null);
                          return control || node;
                        }
                        for (const node of visible) {
                          if (!textMatches(node, semantic.label, semantic.exact)) continue;
                          if (node.matches('input, button, [role]')) return node;
                        }
                        return null;
                      }
                      const wantedRole = semantic.role ? normalize(semantic.role) : '';
                      const wantedText = semantic.targetText || '';
                      for (const node of visible) {
                        if (!node.matches('button, a, input, textarea, select, label, [role]'))
                          continue;
                        if (wantedRole && !roleMatches(node, wantedRole)) continue;
                        if (!textMatches(node, wantedText, semantic.exact)) continue;
                        return node;
                      }
                      return null;
                    }
                    if (targetSel) {
                      const visit = (root: ParentNode): Element | null => {
                        const direct = root.querySelector(targetSel);
                        if (direct) return direct;
                        for (const child of root.querySelectorAll('*')) {
                          const shadow = (child as Element).shadowRoot;
                          if (!shadow) continue;
                          const nested = visit(shadow);
                          if (nested) return nested;
                        }
                        return null;
                      };
                      return visit(document);
                    }
                    const map = (globalThis as any)[
                      Symbol.for('__browser_use_isolated_index_map__')
                    ];
                    const wrapped = map?.get(targetIdx);
                    return wrapped && typeof wrapped.deref === 'function'
                      ? wrapped.deref()
                      : wrapped;
                  };
                  const describe = (node: Element) => ({
                    tagName: node.tagName.toLowerCase(),
                    role: node.getAttribute('role') || undefined,
                    text:
                      (node as HTMLElement).innerText?.replace(/\s+/g, ' ').trim().slice(0, 120) ||
                      node.getAttribute('aria-label') ||
                      undefined,
                    id: node.id || undefined,
                    name: node.getAttribute('name') || undefined,
                    type: node.getAttribute('type') || undefined,
                    accept: node.getAttribute('accept') || undefined,
                    multiple: node.hasAttribute('multiple') || undefined,
                    ariaControls: node.getAttribute('aria-controls') || undefined,
                    testId: node.getAttribute('data-testid') || undefined,
                  });
                  const el = findTarget();
                  if (!el || !el.isConnected || el.ownerDocument !== document) {
                    return { status: 'not_found_or_detached' as const };
                  }
                  let input: Element | null = null;
                  if (isFileInput(el)) {
                    input = el;
                  } else {
                    input =
                      findFileInputInSubtree(el) ||
                      (el.shadowRoot ? findFileInputInSubtree(el.shadowRoot) : null);
                    if (!input && el.tagName === 'LABEL') {
                      const forId = el.getAttribute('for');
                      const labelled =
                        (el as HTMLLabelElement).control ||
                        (forId ? el.ownerDocument.getElementById(forId) : null);
                      if (isFileInput(labelled)) input = labelled;
                    }
                  }
                  const marked = input || el;
                  marked.setAttribute(marker, '1');
                  return input
                    ? {
                        status: 'found_input' as const,
                        target: describe(el),
                        input: describe(input),
                      }
                    : { status: 'found_trigger' as const, target: describe(el) };
                };

                const markRes = await this.safeExecuteScript(tabId, {
                  target:
                    effectiveFrameId !== undefined
                      ? { tabId, frameIds: [effectiveFrameId] }
                      : { tabId },
                  func: markScript,
                  args: [
                    effectiveIndex ?? 0,
                    markerAttr,
                    targetSelector ?? null,
                    semanticMarkArgs ?? null,
                  ],
                });

                markResult = markRes?.[0]?.result;
                let marked = Boolean(
                  markResult && markResult.status && markResult.status !== 'not_found_or_detached',
                );
                if (!marked && effectiveFrameId === undefined) {
                  const frameMarkRes = await this.safeExecuteScript(tabId, {
                    target: { tabId, allFrames: true },
                    func: markScript,
                    args: [
                      effectiveIndex ?? 0,
                      markerAttr,
                      targetSelector ?? null,
                      semanticMarkArgs ?? null,
                    ],
                  });
                  const hit = (frameMarkRes || []).find(
                    (entry) => entry?.result && entry.result.status !== 'not_found_or_detached',
                  );
                  if (hit) {
                    markResult = hit.result;
                    markFrameId = hit.frameId;
                    marked = true;
                  }
                }

                if (marked) {
                  const direct = (await cdpSessionManager.sendCommand(tabId, 'DOM.querySelector', {
                    nodeId: root.nodeId,
                    selector: `[${markerAttr}="1"]`,
                  })) as { nodeId: number };
                  if (direct?.nodeId && direct.nodeId > 0) {
                    targetNodeId = direct.nodeId;
                  }
                  if (!targetNodeId) {
                    const children = await cdpSessionManager.ensureFrameSessions(tabId);
                    for (const sid of [undefined, ...children.map((child) => child.sessionId)]) {
                      await cdpSessionManager.sendFrameCommand(tabId, sid, 'DOM.getDocument', {
                        depth: 0,
                        pierce: true,
                      });
                      const search = await cdpSessionManager.sendFrameCommand<{
                        searchId: string;
                        resultCount: number;
                      }>(tabId, sid, 'DOM.performSearch', {
                        query: `[${markerAttr}="1"]`,
                        includeUserAgentShadowDOM: true,
                      });
                      try {
                        if (!search.resultCount) continue;
                        if (search.resultCount !== 1 || targetNodeId) {
                          throw new Error('Ambiguous indexed upload target');
                        }
                        const found = await cdpSessionManager.sendFrameCommand<{
                          nodeIds: number[];
                        }>(tabId, sid, 'DOM.getSearchResults', {
                          searchId: search.searchId,
                          fromIndex: 0,
                          toIndex: 1,
                        });
                        if (!found.nodeIds?.[0])
                          throw new Error('Upload target is no longer attached');
                        targetNodeId = found.nodeIds[0];
                        targetSessionId = sid;
                      } finally {
                        await cdpSessionManager.sendFrameCommand(
                          tabId,
                          sid,
                          'DOM.discardSearchResults',
                          {
                            searchId: search.searchId,
                          },
                        );
                      }
                    }
                  }
                }
              } finally {
                // Clean up ephemeral marker immediately so DOM is not polluted
                await this.safeExecuteScript(tabId, {
                  target:
                    effectiveFrameId !== undefined
                      ? { tabId, frameIds: [effectiveFrameId] }
                      : { tabId, allFrames: true },
                  func: (marker: string) => {
                    const clear = (root: ParentNode) => {
                      root
                        .querySelectorAll(`[${marker}]`)
                        .forEach((node) => node.removeAttribute(marker));
                      root.querySelectorAll('*').forEach((node) => {
                        if (node.shadowRoot) clear(node.shadowRoot);
                      });
                    };
                    clear(document);
                  },
                  args: [markerAttr],
                }).catch(() => {});
              }

              if (!targetSummary && markResult?.target) {
                targetSummary = markResult.target;
              }

              if (!targetNodeId || targetNodeId === 0) {
                const staleRef =
                  effectiveIndex === undefined
                    ? undefined
                    : this.describeStaleRef(tabId, effectiveIndex, markFrameId ?? args.frameId);
                const targetLabel =
                  effectiveIndex !== undefined
                    ? `index [${effectiveIndex}]`
                    : `selector "${targetSelector}"`;
                throw Object.assign(
                  new Error(
                    `Element with ${targetLabel} not found or expired. The element may have been detached, replaced, or never observed in the current document. ${DIAGNOSTIC_REFRESH_GUIDANCE}`,
                  ),
                  {
                    code: 'upload_target_not_found',
                    staleRef,
                    targetResolutionPath,
                  },
                );
              }

              if (markResult?.status === 'found_trigger') {
                const desc = (await sendToTarget('DOM.describeNode', {
                  nodeId: targetNodeId,
                })) as { node?: { backendNodeId?: number } };
                throw new UploadTriggerTargetError(
                  {
                    index: effectiveIndex,
                    frameId: markFrameId ?? effectiveFrameId,
                    backendNodeId: desc?.node?.backendNodeId,
                    sessionId: targetSessionId,
                  },
                  markResult.target || {},
                );
              }
            } else if (targetSelector) {
              try {
                const direct = (await cdpSessionManager.sendCommand(tabId, 'DOM.querySelector', {
                  nodeId: root.nodeId,
                  selector: targetSelector,
                })) as { nodeId: number };
                if (direct?.nodeId && direct.nodeId > 0) {
                  targetNodeId = direct.nodeId;
                }
              } catch {}

              if (!targetNodeId) {
                // Fallback: search for input[type="file"] inside selector
                try {
                  const fallback = (await cdpSessionManager.sendCommand(
                    tabId,
                    'DOM.querySelector',
                    {
                      nodeId: root.nodeId,
                      selector: `${targetSelector} input[type="file"]`,
                    },
                  )) as { nodeId: number };
                  if (fallback?.nodeId && fallback.nodeId > 0) {
                    targetNodeId = fallback.nodeId;
                  }
                } catch {}
              }

              if (!targetNodeId || targetNodeId === 0) {
                throw new Error(
                  `Element with selector "${targetSelector}" not found. ${DIAGNOSTIC_REFRESH_GUIDANCE}`,
                );
              }
            } else {
              // Default file input discovery when no target was specified
              try {
                const defaultInput = (await cdpSessionManager.sendCommand(
                  tabId,
                  'DOM.querySelector',
                  {
                    nodeId: root.nodeId,
                    selector: 'input[type="file"]',
                  },
                )) as { nodeId: number };
                if (defaultInput?.nodeId && defaultInput.nodeId > 0) {
                  targetNodeId = defaultInput.nodeId;
                }
              } catch {}

              if (!targetNodeId || targetNodeId === 0) {
                throw new Error(`No file input found on page. ${DIAGNOSTIC_REFRESH_GUIDANCE}`);
              }
            }

            // Verify it's an input element, or find child file input if it is a wrapper
            let { node } = (await sendToTarget('DOM.describeNode', {
              nodeId: targetNodeId,
            })) as {
              node: { nodeName: string; attributes?: string[]; backendNodeId?: number };
            };

            if (node.nodeName === 'INPUT') {
              if (!isFileInputNode(node)) {
                throw new Error(`Target element <${node.nodeName}> is not an input[type="file"]`);
              }
            } else {
              try {
                const childInput = (await sendToTarget('DOM.querySelector', {
                  nodeId: targetNodeId,
                  selector: 'input[type="file"]',
                })) as { nodeId: number };
                if (childInput?.nodeId && childInput.nodeId > 0) {
                  targetNodeId = childInput.nodeId;
                  const desc = (await sendToTarget('DOM.describeNode', {
                    nodeId: targetNodeId,
                  })) as { node: { nodeName: string; attributes?: string[] } };
                  if (desc?.node) node = desc.node;
                }
              } catch {}

              if (!isFileInputNode(node)) {
                if (node.nodeName === 'INPUT') {
                  throw new Error(`Target element <${node.nodeName}> is not an input[type="file"]`);
                }
                if (node.backendNodeId) {
                  const attributes: Record<string, string> = {};
                  for (let index = 0; index < (node.attributes || []).length; index += 2) {
                    attributes[(node.attributes || [])[index].toLowerCase()] = (node.attributes ||
                      [])[index + 1];
                  }
                  throw new UploadTriggerTargetError(
                    {
                      frameId: effectiveFrameId,
                      backendNodeId: node.backendNodeId,
                      sessionId: targetSessionId,
                    },
                    {
                      tagName: node.nodeName.toLowerCase(),
                      role: attributes.role,
                      text: attributes['aria-label'] || attributes.title,
                      id: attributes.id,
                      name: attributes.name,
                      type: attributes.type,
                    },
                  );
                }
                throw new Error(`Target element <${node.nodeName}> is not an input[type="file"]`);
              }
            }

            // Set the files on the input element using CDP DOM.setFileInputFiles
            preparedFileMayBeSelected = true;
            await sendToTarget('DOM.setFileInputFiles', {
              nodeId: targetNodeId,
              files,
            });
            fileInputSet = true;
          }),
        );
      } catch (cdpErr) {
        if (fileInputSet) {
          // File was already set via CDP; post-upload event or session teardown glitch must not replay upload
          console.warn(
            'Post-upload event dispatch error, but file was already set via CDP:',
            cdpErr,
          );
        } else if (cdpErr instanceof UploadTriggerTargetError) {
          const chooser = await this.uploadViaFileChooser(tabId, cdpErr.clickTarget, files);
          timings.interceptChooserMs += chooser.interceptChooserMs;
          timings.deliverFilesMs += chooser.deliverFilesMs;
          preparedFileMayBeSelected = true;
          retainedLease = await this.retainPreparedLease(preparedLease, 'selected', consumer);
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  success: true,
                  delivery: 'selected',
                  submitted: false,
                  message:
                    'Target is not a file input; clicked it and selected files through the file chooser.',
                  mode: 'file_chooser_dialog_intercept',
                  autoFallback: true,
                  targetKind: 'trigger',
                  target: cdpErr.targetSummary,
                  clickTargetIndex: chooser.clickTargetIndex,
                  backendNodeId: chooser.backendNodeId,
                  ...(targetResolutionPath ? { resolutionPath: targetResolutionPath } : {}),
                  receipt: {
                    ...chooser.clickSummary?.receipt,
                    hasReceipt: true,
                    fileChooser: {
                      backendNodeId: chooser.backendNodeId,
                      sessionId: chooser.sessionId,
                      requiresAction: false,
                    },
                  },
                  files,
                  selector: targetSelector,
                  index: effectiveIndex ?? index,
                  fileCount: files.length,
                  stages: [
                    ...stages,
                    { stage: 'resolveTarget', ms: timings.resolveTargetMs },
                    { stage: 'prepareFiles', ms: timings.prepareFilesMs, fileCount: files.length },
                    {
                      stage: 'interceptChooser',
                      ms: chooser.interceptChooserMs,
                      autoFallback: true,
                    },
                    { stage: 'deliverFiles', ms: chooser.deliverFilesMs, mode: 'file_chooser' },
                  ],
                  timings: {
                    ...timings,
                    totalMs: Date.now() - startedAt,
                    mode: 'file_chooser_dialog_intercept',
                    delivery: 'selected',
                  },
                  ...(retainedLease ? this.leaseResult(retainedLease) : {}),
                }),
              },
            ],
            isError: false,
          };
        } else {
          if (!base64Data || preparedFileMayBeSelected || isCdpOutcomeUncertainError(cdpErr)) {
            throw cdpErr;
          }
          console.warn(
            'CDP file upload failed or debugger unavailable, falling back to HTML5 DataTransfer:',
            cdpErr,
          );
          const dtRes = await this.uploadViaDataTransfer(tabId, {
            index: effectiveIndex ?? index,
            selector: targetSelector,
            frameId: effectiveFrameId,
            files: [{ name: fileName || 'uploaded-file', base64: base64Data }],
          });
          if (!dtRes.success) {
            throw new Error(
              `CDP upload failed (${cdpErr instanceof Error ? cdpErr.message : String(cdpErr)}) and DataTransfer fallback failed (${dtRes.error})`,
            );
          }
          uploadMode = 'html5_datatransfer_fallback';
        }
      }
      if (fileInputSet) {
        retainedLease = await this.retainPreparedLease(preparedLease, 'selected', consumer);
      }

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              success: true,
              delivery: 'selected',
              submitted: false,
              message: 'File(s) selected in the page; form submission is separate',
              mode: uploadMode,
              files: files,
              selector: targetSelector,
              index: effectiveIndex ?? index,
              ...(targetResolutionPath ? { resolutionPath: targetResolutionPath } : {}),
              ...(targetSummary ? { target: targetSummary } : {}),
              fileCount: files.length,
              stages: [
                ...stages,
                { stage: 'resolveTarget', ms: timings.resolveTargetMs },
                { stage: 'prepareFiles', ms: timings.prepareFilesMs, fileCount: files.length },
                { stage: 'deliverFiles', ms: timings.deliverFilesMs, mode: uploadMode },
              ],
              timings: {
                ...timings,
                totalMs: Date.now() - startedAt,
                mode: uploadMode,
                delivery: 'selected',
              },
              ...(retainedLease ? this.leaseResult(retainedLease) : {}),
            }),
          },
        ],
        isError: false,
      };
    } catch (error) {
      logUnexpectedToolError('Error in file upload operation:', error);
      const errorCode = (error as any)?.code;
      const staleRef = (error as any)?.staleRef;
      const deliveryUnknown =
        Boolean(preparedLease) && (preparedFileMayBeSelected || isCdpOutcomeUncertainError(error));
      if (deliveryUnknown && preparedLease) {
        retainedLease = await this.retainPreparedLease(preparedLease, 'unknown', consumer);
      }
      if (retainedLease) {
        return attachActionReceipt(
          {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  success: false,
                  error: error instanceof Error ? error.message : String(error),
                  delivery: 'unknown',
                  submitted: false,
                  retained: true,
                  ...(errorCode ? { code: errorCode } : {}),
                  ...(staleRef ? { staleRef } : {}),
                  ...this.leaseResult(retainedLease),
                }),
              },
            ],
            isError: true,
          },
          (error as any)?.receipt,
        );
      }
      const message = `Error uploading file: ${
        error instanceof Error ? error.message : String(error)
      }${staleRef ? `\nStale ref: ${JSON.stringify(staleRef)}` : ''}`;
      const response = createErrorResponse(message);
      response.structuredContent = {
        success: false,
        error: message,
        ...(errorCode ? { code: errorCode } : {}),
        ...(staleRef ? { staleRef } : {}),
        ...(targetResolutionPath ? { resolutionPath: targetResolutionPath } : {}),
        stages: [...stages, { stage: 'failed', ms: Date.now() - startedAt }],
        timings: {
          ...timings,
          totalMs: Date.now() - startedAt,
          delivery: 'none',
        },
      };
      return attachActionReceipt(response, (error as any)?.receipt);
    } finally {
      // Clean up temporary files created from URL or base64 data
      if (preparedLease && !retainedLease) {
        try {
          await fileBackingLeaseManager.release(preparedLease.handle);
        } catch (leaseCleanupError) {
          console.warn('Failed to release unused upload lease', leaseCleanupError);
        }
      }
      if (
        !retainedLease &&
        (!preparedFileMayBeSelected || Boolean(preparedLease)) &&
        createdTempFiles.length > 0
      ) {
        for (const tempPath of createdTempFiles) {
          if (preparedLease?.handle.filePath === tempPath) continue;
          try {
            await this.cleanupTempFile(tempPath);
          } catch (cleanErr) {
            console.warn(`Failed to cleanup temp upload file: ${tempPath}`, cleanErr);
          }
        }
      }
    }
  }

  // All debugger attach/detach is centrally managed by cdpSessionManager

  private describeStaleRef(tabId: number, index: number, frameId?: number) {
    const snapshot = snapshotCacheManager.getSnapshot(tabId);
    const fingerprint = snapshot?.fingerprints?.get(index);
    return {
      index,
      ...(frameId === undefined ? {} : { frameId }),
      ...(fingerprint?.tagName ? { expectedTag: fingerprint.tagName } : {}),
      ...(fingerprint?.role ? { expectedRole: fingerprint.role } : {}),
      ...(fingerprint?.text ? { expectedText: fingerprint.text } : {}),
      ...(snapshot?.snapshotId ? { snapshotId: snapshot.snapshotId } : {}),
      ...(snapshot
        ? {
            snapshotAgeMs: Math.max(0, Date.now() - snapshot.timestamp),
            snapshotValid: snapshot.valid,
          }
        : {}),
      reason: !snapshot
        ? 'no_observation_snapshot'
        : fingerprint
          ? snapshot.valid
            ? 'element_detached_or_remapped'
            : 'snapshot_invalidated'
          : 'index_not_in_snapshot',
      ...(snapshot?.invalidationReason ? { invalidationReason: snapshot.invalidationReason } : {}),
    };
  }

  private async uploadViaFileChooser(
    tabId: number,
    clickTarget: UploadClickTarget,
    files: string[],
  ): Promise<{
    clickTargetIndex?: number;
    backendNodeId?: number;
    sessionId?: string;
    clickSummary?: any;
    interceptChooserMs: number;
    deliverFilesMs: number;
  }> {
    let openedEvent: any = null;
    let clickSummary: any;
    let interceptChooserMs = 0;
    let deliverFilesMs = 0;
    const clickLabel =
      clickTarget.index !== undefined
        ? `index [${clickTarget.index}]`
        : clickTarget.backendNodeId !== undefined
          ? `backend node ${clickTarget.backendNodeId}`
          : 'the requested target';

    await sessionTabAffinity.runSerialized(tabId, () =>
      cdpSessionManager.withSession(tabId, 'file-upload-dialog', async () => {
        const children = await cdpSessionManager.ensureFrameSessions(tabId);
        const sessions: Array<string | undefined> = [
          undefined,
          ...children.map((session) => session.sessionId),
        ];
        const intercepted: Array<string | undefined> = [];
        let chooserTimeout: ReturnType<typeof setTimeout> | undefined;
        let chooserListener: CdpEventObserver | undefined;
        // Root-frame backendNodeId click path acquires DOM/Runtime refs via
        // sendFrameCommand -> sendCommand -> enableDomain(). Track them (and the
        // epoch that owns them) so they can be released in finally.
        let rootDomRefEpoch: number | undefined;
        let rootDomRefHeld = false;
        let rootRuntimeRefHeld = false;
        try {
          for (const sessionId of sessions) {
            await cdpSessionManager.sendFrameCommand(tabId, sessionId, 'Page.enable', {});
            intercepted.push(sessionId);
            await cdpSessionManager.sendFrameCommand(
              tabId,
              sessionId,
              'Page.setInterceptFileChooserDialog',
              { enabled: true },
            );
          }
          const eventPromise = new Promise<any>((resolve, reject) => {
            chooserTimeout = setTimeout(
              () =>
                reject(
                  new Error(`Timed out (8000ms) waiting for file chooser after ${clickLabel}`),
                ),
              8000,
            );
            chooserListener = (eventTabId, method, params, source) => {
              if (
                eventTabId === tabId &&
                method === 'Page.fileChooserOpened' &&
                sessions.includes(source?.sessionId)
              ) {
                clearTimeout(chooserTimeout);
                resolve({ ...params, sessionId: source?.sessionId });
              }
            };
            cdpSessionManager.addCdpEventObserver(chooserListener);
          });
          void eventPromise.catch(() => {});

          const clickStartedAt = Date.now();
          if (clickTarget.index !== undefined) {
            const click = await interactIndexTool.execute({
              tabId,
              index: clickTarget.index,
              ...(clickTarget.frameId === undefined ? {} : { frameId: clickTarget.frameId }),
              action: 'click',
              skipLock: true,
              includeDelta: false,
            });
            const text = click.content.find((block) => block.type === 'text')?.text;
            try {
              clickSummary = JSON.parse(text || 'null');
            } catch {}
            if (click.isError || clickSummary?.success !== true) {
              const error = new Error(
                `File chooser trigger failed: ${text || 'unconfirmed click'}`,
              );
              (error as any).receipt = clickSummary?.receipt;
              throw error;
            }
          } else if (clickTarget.backendNodeId !== undefined) {
            const sessionId = clickTarget.sessionId;
            if (sessionId === undefined) {
              // Root frame: sendFrameCommand -> sendCommand -> enableDomain() bumps
              // the manager refcounts. Capture the epoch and hold DOM/Runtime refs so
              // the finally block can release them in a paired, epoch-guarded way.
              rootDomRefEpoch = cdpSessionManager.getTabEpoch(tabId);
              await cdpSessionManager.sendFrameCommand(tabId, sessionId, 'DOM.enable', {});
              rootDomRefHeld = true;
              await cdpSessionManager.sendFrameCommand(tabId, sessionId, 'Runtime.enable', {});
              rootRuntimeRefHeld = true;
            } else {
              await cdpSessionManager.sendFrameCommand(tabId, sessionId, 'DOM.enable', {});
              await cdpSessionManager.sendFrameCommand(tabId, sessionId, 'Runtime.enable', {});
            }
            const resolved = (await cdpSessionManager.sendFrameCommand<{
              object?: { objectId?: string };
            }>(tabId, sessionId, 'DOM.resolveNode', {
              backendNodeId: clickTarget.backendNodeId,
            })) as { object?: { objectId?: string } };
            if (!resolved?.object?.objectId) {
              throw new Error(`Could not resolve upload trigger ${clickLabel}`);
            }
            await cdpSessionManager.sendFrameCommand(tabId, sessionId, 'Runtime.callFunctionOn', {
              objectId: resolved.object.objectId,
              functionDeclaration:
                'function(){ this.scrollIntoView({block:"center",inline:"center"}); this.click(); }',
              userGesture: true,
              awaitPromise: false,
            });
            clickSummary = { success: true, mode: 'runtime_user_gesture_click' };
          } else {
            throw new Error('No clickable upload trigger was resolved.');
          }

          openedEvent = await eventPromise;
          interceptChooserMs = Date.now() - clickStartedAt;
          if (!Number.isInteger(openedEvent?.backendNodeId)) {
            throw new Error('File chooser has no backend node');
          }
          // CDP emits input/change itself; synthetic duplicates can upload the same file twice.
          const deliverStartedAt = Date.now();
          await cdpSessionManager.sendFrameCommand(
            tabId,
            openedEvent.sessionId,
            'DOM.setFileInputFiles',
            {
              files,
              backendNodeId: openedEvent.backendNodeId,
            },
          );
          deliverFilesMs = Date.now() - deliverStartedAt;
        } finally {
          clearTimeout(chooserTimeout);
          if (chooserListener) cdpSessionManager.removeCdpEventObserver(chooserListener);
          for (const sessionId of intercepted) {
            await cdpSessionManager
              .sendFrameCommand(tabId, sessionId, 'Page.setInterceptFileChooserDialog', {
                enabled: false,
              })
              .catch(() => {});
          }
          // Release the root-frame DOM/Runtime refs acquired above, guarding on the
          // captured epoch so a detach/reconnect cannot touch a newer session.
          if (rootRuntimeRefHeld) {
            await cdpSessionManager
              .disableDomain(tabId, 'Runtime', false, rootDomRefEpoch)
              .catch(() => {});
          }
          if (rootDomRefHeld) {
            await cdpSessionManager
              .disableDomain(tabId, 'DOM', false, rootDomRefEpoch)
              .catch(() => {});
          }
        }
      }),
    );

    return {
      ...(clickTarget.index === undefined ? {} : { clickTargetIndex: clickTarget.index }),
      backendNodeId: openedEvent?.backendNodeId,
      sessionId: openedEvent?.sessionId,
      clickSummary,
      interceptChooserMs,
      deliverFilesMs,
    };
  }

  private async resolveFileConsumer(tabId: number, frameId = 0): Promise<FileBackingConsumer> {
    try {
      const frame = await chrome.webNavigation?.getFrame?.({ tabId, frameId });
      return { tabId, frameId, documentId: frame?.documentId };
    } catch {
      return { tabId, frameId };
    }
  }

  private async retainPreparedLease(
    lease: FileBackingLease | null,
    delivery: 'selected' | 'unknown',
    consumer: FileBackingConsumer,
  ): Promise<FileBackingLease | null> {
    if (!lease) return null;
    return fileBackingLeaseManager.retain(lease.handle, delivery, consumer);
  }

  private leaseResult(lease: FileBackingLease): {
    assetId: string;
    leaseId: string;
    handle: FileBackingHandle;
  } {
    return {
      assetId: lease.assetId,
      leaseId: lease.leaseId,
      handle: { ...lease.handle },
    };
  }

  /**
   * Prepare file from URL or base64 data using native messaging host
   */
  private async prepareFileFromRemote(options: {
    fileUrl?: string;
    base64Data?: string;
    fileName: string;
  }): Promise<{
    filePath?: string;
    fileName?: string;
    size?: number;
    assetId?: string;
    leaseId?: string;
    error?: string;
  }> {
    const { fileUrl, base64Data, fileName } = options;

    return new Promise((resolve) => {
      const requestId = `prep-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;
      const timeout = setTimeout(() => {
        cancelFileOperation(requestId);
        resolve({ error: 'File preparation request timed out after 30 seconds' });
      }, 30000); // 30 second timeout

      const ok = sendFileOperationToNative(
        {
          type: 'file_operation',
          requestId,
          payload: {
            action: 'prepareFile',
            fileUrl,
            base64Data,
            fileName,
          },
        },
        (message: any) => {
          clearTimeout(timeout);
          if (message.payload?.success && message.payload?.filePath) {
            resolve({
              filePath: message.payload.filePath,
              fileName: message.payload.fileName,
              size: message.payload.size,
              assetId: message.payload.assetId,
              leaseId: message.payload.leaseId,
            });
          } else {
            const err =
              message.error || message.payload?.error || 'Native host failed to prepare file';
            console.error('Native host failed to prepare file:', err);
            resolve({ error: err });
          }
        },
      );

      if (!ok) {
        clearTimeout(timeout);
        // safePostMessage returns false when chunking/transfer limits are exceeded
        // (per-chunk-group byte cap or the total reassembly cap enforced by the
        // native host), not because the host is dead. Report the accurate cause
        // instead of a misleading dead-host or fixed-1MB framing.
        resolve({
          error:
            'Native message rejected: payload exceeded the chunked Native Messaging transfer limits (per-group or reassembly-total bytes). Upload a smaller file or pass a file path / server media URL instead of inlined base64Data.',
        });
      }
    });
  }

  /**
   * Request native host to delete a temporary upload file
   */
  private async cleanupTempFile(filePath: string): Promise<void> {
    return new Promise((resolve) => {
      const requestId = `cleanup-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;
      const timeout = setTimeout(() => resolve(), 5000);

      const ok = sendFileOperationToNative(
        {
          type: 'file_operation',
          requestId,
          payload: {
            action: 'cleanupFile',
            filePath,
          },
        },
        () => {
          clearTimeout(timeout);
          resolve();
        },
      );

      if (!ok) {
        clearTimeout(timeout);
        resolve();
      }
    });
  }

  /**
   * Unprivileged HTML5 DataTransfer File Upload Fallback Channel (Phase M3)
   * When chrome.debugger is unavailable or target page restricts CDP, provides
   * synthetic file upload using browser native DataTransfer API.
   */
  async uploadViaDataTransfer(
    tabId: number,
    options: {
      index?: number | string;
      selector?: string;
      frameId?: number;
      files: Array<{ name: string; type?: string; base64?: string; content?: string }>;
    },
  ): Promise<{ success: boolean; error?: string; fileCount?: number }> {
    try {
      const results = await this.safeExecuteScript(tabId, {
        target:
          typeof options.frameId === 'number' ? { tabId, frameIds: [options.frameId] } : { tabId },
        func: (
          idx: number | string | undefined,
          sel: string | undefined,
          fileList: Array<{ name: string; type?: string; base64?: string; content?: string }>,
        ) => {
          const findFileInputInSubtree = (
            root: Element | DocumentFragment | Document,
          ): HTMLInputElement | null => {
            const direct = root.querySelector('input[type="file"]') as HTMLInputElement | null;
            if (direct) return direct;
            const elements = root.querySelectorAll('*');
            for (let i = 0; i < elements.length; i++) {
              const node = elements[i];
              if (node.shadowRoot) {
                const shadowChild = findFileInputInSubtree(node.shadowRoot);
                if (shadowChild) return shadowChild;
              }
            }
            return null;
          };

          let el: Element | null = null;
          const hasExplicitIndex = idx !== undefined && idx !== null && String(idx).trim() !== '';
          const hasExplicitSel = typeof sel === 'string' && sel.trim() !== '';

          if (hasExplicitIndex) {
            let numericIndex: number | null = null;
            if (typeof idx === 'number') {
              if (Number.isSafeInteger(idx) && idx > 0) {
                numericIndex = idx;
              }
            } else if (typeof idx === 'string') {
              const match = idx.trim().match(/^(?:e|ref_)?(\d+)$/i);
              if (match) {
                const num = parseInt(match[1], 10);
                if (Number.isSafeInteger(num) && num > 0) {
                  numericIndex = num;
                }
              }
            }

            if (numericIndex !== null) {
              const g = globalThis as any;
              const isolatedMap = g[Symbol.for('__browser_use_isolated_index_map__')];
              const entry = isolatedMap?.get(numericIndex);
              const dereffed = entry && typeof entry.deref === 'function' ? entry.deref() : entry;
              if (
                dereffed &&
                dereffed instanceof Element &&
                dereffed.isConnected &&
                dereffed.ownerDocument === document
              ) {
                el = dereffed;
              }
            }

            if (!el) {
              return {
                success: false,
                error: 'Element with index [' + idx + '] not found or expired',
              };
            }
          } else if (hasExplicitSel) {
            try {
              el = document.querySelector(sel);
            } catch (selErr) {
              return {
                success: false,
                error:
                  'Invalid selector "' +
                  sel +
                  '": ' +
                  (selErr instanceof Error ? selErr.message : String(selErr)),
              };
            }
            if (!el) {
              return {
                success: false,
                error: 'Element with selector "' + sel + '" not found',
              };
            }
          } else {
            el = findFileInputInSubtree(document);
            if (!el) {
              return { success: false, error: 'File input element not found' };
            }
          }

          const isFileInputElement = (element: Element): boolean => {
            if (element.tagName !== 'INPUT') return false;
            const input = element as HTMLInputElement;
            const attrType = element.getAttribute('type')?.toLowerCase();
            return input.type === 'file' || attrType === 'file';
          };

          if (el.tagName === 'INPUT') {
            if (!isFileInputElement(el)) {
              return {
                success: false,
                error: `Target element <${el.tagName}> is not an input[type="file"]`,
              };
            }
          } else {
            // If wrapper element, find nested input[type="file"] strictly within this wrapper including in shadowRoot
            const child =
              findFileInputInSubtree(el) ||
              (el.shadowRoot ? findFileInputInSubtree(el.shadowRoot) : null);
            if (child) el = child;

            if (!isFileInputElement(el)) {
              return {
                success: false,
                error: `Target element <${el.tagName}> is not an input[type="file"]`,
              };
            }
          }

          try {
            let dt: any;
            if (typeof DataTransfer !== 'undefined') {
              dt = new DataTransfer();
            } else {
              dt = {
                items: {
                  add: (f: any) => {
                    dt.files.push(f);
                  },
                },
                files: [],
              };
            }
            for (const f of fileList) {
              let blob: Blob;
              if (f.base64) {
                const rawBase64 = f.base64.includes(',') ? f.base64.split(',')[1] : f.base64;
                const binaryStr = atob(rawBase64);
                const bytes = new Uint8Array(binaryStr.length);
                for (let i = 0; i < binaryStr.length; i++) {
                  bytes[i] = binaryStr.charCodeAt(i);
                }
                blob = new Blob([bytes], { type: f.type || 'application/octet-stream' });
              } else if (f.content) {
                blob = new Blob([f.content], { type: f.type || 'text/plain' });
              } else {
                return {
                  success: false,
                  error: 'Cannot synthesize file without base64 or content bytes',
                };
              }
              let fileObj: any;
              if (typeof File !== 'undefined') {
                fileObj = new File([blob], f.name || 'uploaded-file', {
                  type: f.type || blob.type,
                  lastModified: Date.now(),
                });
              } else {
                fileObj = Object.assign(blob, {
                  name: f.name || 'uploaded-file',
                  lastModified: Date.now(),
                });
              }
              dt.items.add(fileObj);
            }

            try {
              (el as HTMLInputElement).files = dt.files;
            } catch {
              Object.defineProperty(el, 'files', {
                value: dt.files,
                configurable: true,
                writable: true,
              });
            }
            el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
            el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
            return { success: true, fileCount: dt.files.length };
          } catch (err) {
            return {
              success: false,
              error: `DataTransfer synthesis failed: ${err instanceof Error ? err.message : String(err)}`,
            };
          }
        },
        args: [options.index, options.selector, options.files],
      });
      return (
        results?.[0]?.result || { success: false, error: 'Script injection returned no result' }
      );
    } catch (injErr) {
      return {
        success: false,
        error: `Failed to inject DataTransfer upload script: ${injErr instanceof Error ? injErr.message : String(injErr)}`,
      };
    }
  }
}

export const fileUploadTool = new FileUploadTool();
