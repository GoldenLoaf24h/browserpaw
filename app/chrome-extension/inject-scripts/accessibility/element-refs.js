function syncReverseMapAndPrune(map, reverseMap) {
  for (const key in map) {
    if (!Object.prototype.hasOwnProperty.call(map, key)) continue;
    const weak = map[key];
    const derefed = weak && typeof weak.deref === 'function' ? weak.deref() : null;
    if (!derefed) {
      delete map[key];
    } else if (typeof derefed === 'object' || typeof derefed === 'function') {
      reverseMap.set(derefed, key);
    }
  }
}

export function ensureElementRefRegistry() {
  if (!window.__mcpElementMap) window.__mcpElementMap = window.__claudeElementMap || {};
  if (!window.__mcpRefCounter) window.__mcpRefCounter = window.__claudeRefCounter || 0;
  window.__claudeElementMap = window.__mcpElementMap;
  window.__claudeRefCounter = window.__mcpRefCounter;

  const map = window.__mcpElementMap;
  let reverseMap = window.__mcpElementReverseMap;
  let rebuilt = false;
  if (!(reverseMap instanceof WeakMap) || window.__mcpElementReverseMapSource !== map) {
    reverseMap = new WeakMap();
    window.__mcpElementReverseMap = reverseMap;
    window.__mcpElementReverseMapSource = map;
    syncReverseMapAndPrune(map, reverseMap);
    rebuilt = true;
  }
  return { map, reverseMap, rebuilt };
}

export function syncAndPruneElementRefs() {
  const { map, reverseMap, rebuilt } = ensureElementRefRegistry();
  if (!rebuilt) {
    syncReverseMapAndPrune(map, reverseMap);
  }
  return { map, reverseMap };
}

export function getOrAssignElementRef(el) {
  const { map, reverseMap } = ensureElementRefRegistry();
  const existing = reverseMap.get(el);
  if (existing) {
    const existingWeak = Object.prototype.hasOwnProperty.call(map, existing) ? map[existing] : null;
    if (existingWeak && typeof existingWeak.deref === 'function' && existingWeak.deref() === el) {
      return existing;
    }
  }
  const refId = `ref_${++window.__mcpRefCounter}`;
  window.__claudeRefCounter = window.__mcpRefCounter;
  map[refId] = new WeakRef(el);
  reverseMap.set(el, refId);
  return refId;
}

export function resolveRef(ref) {
  const map = window.__mcpElementMap || window.__claudeElementMap || {};
  const weak = Object.prototype.hasOwnProperty.call(map, ref) ? map[ref] : null;
  return weak && typeof weak.deref === 'function' ? weak.deref() : null;
}
