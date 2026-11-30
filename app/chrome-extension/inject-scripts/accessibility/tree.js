import { generateSelector } from './dom-selection.js';
import { getOrAssignElementRef, resolveRef, syncAndPruneElementRefs } from './element-refs.js';
import {
  getCachedBoundingRect,
  getCachedComputedStyle,
  getCachedInteractive,
  getCachedLabel,
  inferRole,
  shouldInclude,
} from './tree-semantics.js';

// Traversal and output limits to ensure stability on very large/complex pages
const MAX_DEPTH = 30; // maximum DOM depth to traverse
const MAX_NODES = 4000; // hard limit to avoid long blocking on huge DOMs
const MAX_LINE_LABEL = 100; // max characters for a single label in output
const REF_MAP_LIMIT = 1000; // limit size of the ref map to keep payload small

const EMPTY_GENERIC_LINE_RE = /^\s*- generic \[ref=ref_\d+\]$/;

/**
 * Traverse DOM and build pageContent lines; collect ref map for interactive nodes.
 * @param {Element} el
 * @param {number} depth
 * @param {{filter?: 'all'|'interactive', maxDepth?: number}} cfg
 * @param {string[]} out
 * @param {Array<{ref:string, selector:string, rect:{x:number,y:number,width:number,height:number}}>} refMap
 * @param {object} state
 * @param {number=} domDepth
 */
function traverse(el, depth, cfg, out, refMap, state, domDepth) {
  const maxDepth = cfg && typeof cfg.maxDepth === 'number' ? cfg.maxDepth : MAX_DEPTH;
  const absoluteDepth = typeof domDepth === 'number' ? domDepth : depth;
  if (!el || !el.tagName) return;
  state.nodesVisited++;
  if (absoluteDepth > maxDepth) {
    state.depthLimitHits++;
    state.truncationReasons.add('max_depth');
    return;
  }
  if (state.processed >= MAX_NODES) return;
  if (state.visited.has(el)) return;
  state.visited.add(el);
  const include = shouldInclude(el, cfg, state) || depth === 0;
  if (include) {
    const role = inferRole(el);
    let label = getCachedLabel(el, state);
    const refId = getOrAssignElementRef(el);
    const rect = getCachedBoundingRect(el, state);
    const cx = Math.round(rect.left + rect.width / 2);
    const cy = Math.round(rect.top + rect.height / 2);
    let line = `${'  '.repeat(depth)}- ${role}`;
    if (label) {
      label = label.replace(/\s+/g, ' ');
      if (label.length > MAX_LINE_LABEL) {
        state.labelTruncations++;
        state.truncationReasons.add('label_truncated');
        label = label.substring(0, MAX_LINE_LABEL);
      }
      line += ` "${label.replace(/"/g, '\\"')}"`;
    }
    line += ` [ref=${refId}] (x=${cx},y=${cy})`;
    if (/** @type {HTMLElement} */ (el).id) line += ` id="${/** @type {HTMLElement} */ (el).id}"`;
    const href = el.getAttribute('href');
    if (href) line += ` href="${href}"`;
    const type = el.getAttribute('type');
    if (type) line += ` type="${type}"`;
    const placeholder = el.getAttribute('placeholder');
    if (placeholder) line += ` placeholder="${placeholder}"`;
    // Surface disabled/pointer-events for better agent judgement
    try {
      const disabled = el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true';
      if (disabled) line += ` disabled`;
      const cs = getCachedComputedStyle(el, state);
      if (cs && cs.pointerEvents === 'none') line += ` pe=none`;
    } catch (_) {
      /* ignore style issues */
    }
    out.push(line);
    state.included++;
    state.processed++;

    // Only collect ref mapping for interactive elements to limit cost
    if (getCachedInteractive(el, state)) {
      if (refMap.length < REF_MAP_LIMIT) {
        refMap.push({
          ref: /** @type {string} */ (refId),
          selector: generateSelector(el),
          rect: {
            x: rect.x,
            y: rect.y,
            width: rect.width,
            height: rect.height,
          },
        });
      } else {
        state.refMapOmitted++;
        state.truncationReasons.add('ref_map_limit');
      }
    }
  }
  let shadowRoot = null;
  try {
    shadowRoot = /** @type {any} */ (el).shadowRoot || null;
  } catch (_) {
    /* ignore shadow errors */
  }
  const lightChildren = /** @type {HTMLElement} */ (el).children || [];
  const shadowChildren = (shadowRoot && shadowRoot.children) || [];
  if (state.processed >= MAX_NODES) {
    if (lightChildren.length > 0 || shadowChildren.length > 0) {
      state.maxNodesHit = true;
      state.truncationReasons.add('max_nodes');
    }
    return;
  }
  const canDescend = absoluteDepth < maxDepth;
  if (!canDescend && (lightChildren.length > 0 || shadowChildren.length > 0)) {
    state.depthLimitHits++;
    state.truncationReasons.add('max_depth');
  }
  // Traverse light DOM children
  if (canDescend) {
    for (let i = 0; i < lightChildren.length; i++) {
      if (state.processed >= MAX_NODES) {
        state.maxNodesHit = true;
        state.truncationReasons.add('max_nodes');
        break;
      }
      traverse(
        lightChildren[i],
        include ? depth + 1 : depth,
        cfg,
        out,
        refMap,
        state,
        absoluteDepth + 1,
      );
    }
  }
  // Traverse shadow DOM roots (limited by maxDepth and MAX_NODES)
  if (canDescend) {
    try {
      for (let i = 0; i < shadowChildren.length; i++) {
        if (state.processed >= MAX_NODES) {
          state.maxNodesHit = true;
          state.truncationReasons.add('max_nodes');
          break;
        }
        traverse(
          shadowChildren[i],
          include ? depth + 1 : depth,
          cfg,
          out,
          refMap,
          state,
          absoluteDepth + 1,
        );
      }
    } catch (_) {
      /* ignore shadow errors */
    }
  }
}

/**
 * Generate tree and return
 * @param {'all'|'interactive'|null} filter
 * @param {{maxDepth?: number, refId?: string}|undefined} options
 */
export function __generateAccessibilityTree(filter, options) {
  try {
    const start = performance && performance.now ? performance.now() : Date.now();
    const out = [];
    const cfg = { filter: filter || undefined };

    // Clamp maxDepth to MAX_DEPTH to keep costs bounded
    if (options && Number.isFinite(options.maxDepth)) {
      const d = Math.max(0, Math.floor(Number(options.maxDepth)));
      cfg.maxDepth = Math.min(d, MAX_DEPTH);
    }

    const refMap = [];
    const state = {
      processed: 0,
      included: 0,
      nodesVisited: 0,
      visited: new WeakSet(),
      styleCache: new WeakMap(),
      rectCache: new WeakMap(),
      labelCache: new WeakMap(),
      interactiveCache: new WeakMap(),
      truncationReasons: new Set(),
      maxNodesHit: false,
      depthLimitHits: 0,
      labelTruncations: 0,
      refMapOmitted: 0,
    };

    syncAndPruneElementRefs();

    // Determine root element (body or refId-specified element)
    let focus = null;
    let root = document.body;
    if (options && options.refId) {
      const refIdStr = String(options.refId || '').trim();
      if (refIdStr) {
        const el = resolveRef(refIdStr);
        if (!el || !(el instanceof Element)) {
          return { error: `ref "${refIdStr}" not found or expired` };
        }
        root = el;
        focus = { refId: refIdStr };
      }
    }

    if (root) traverse(root, 0, cfg, out, refMap, state);
    const pageContent = out.filter((line) => !EMPTY_GENERIC_LINE_RE.test(line)).join('\n');
    const end = performance && performance.now ? performance.now() : Date.now();
    const truncationReasons = Array.from(state.truncationReasons);
    const effectiveMaxDepth = cfg && typeof cfg.maxDepth === 'number' ? cfg.maxDepth : MAX_DEPTH;
    return {
      pageContent,
      focus,
      viewport: {
        width: window.innerWidth,
        height: window.innerHeight,
        dpr: window.devicePixelRatio || 1,
      },
      stats: {
        processed: state.processed,
        included: state.included,
        visited: state.nodesVisited,
        durationMs: Math.round(end - start),
      },
      refMap,
      truncated: truncationReasons.length > 0,
      truncationReason: truncationReasons[0],
      truncationReasons,
      limits: {
        maxDepth: effectiveMaxDepth,
        maxNodes: MAX_NODES,
        maxLineLabel: MAX_LINE_LABEL,
        refMapLimit: REF_MAP_LIMIT,
      },
      counts: {
        nodesVisited: state.nodesVisited,
        nodesProcessed: state.processed,
        nodesIncluded: state.included,
        depthLimitHits: state.depthLimitHits,
        maxNodesHit: state.maxNodesHit,
        labelTruncations: state.labelTruncations,
        refMapEntries: refMap.length,
        refMapOmitted: state.refMapOmitted,
      },
    };
  } catch (err) {
    throw new Error(
      'Error generating accessibility tree: ' +
        (err && err.message ? err.message : 'Unknown error'),
    );
  }
}
