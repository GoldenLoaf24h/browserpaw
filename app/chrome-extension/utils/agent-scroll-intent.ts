export type CursorMode = 'auto' | 'always' | 'off';

export function scrollThreshold(mode: CursorMode, height: number): number {
  if (mode === 'off') return Infinity;
  return mode === 'always'
    ? Math.min(48, Math.max(12, height * 0.05))
    : Math.min(420, Math.max(150, height * 0.38));
}

export function createScrollIntent() {
  let expiresAt = 0;
  let origins = new WeakMap<Element, number>();
  let wheelTravel: number | undefined;
  const positions = new WeakMap<Element, number>();

  function sample(element: Element | null) {
    if (element) positions.set(element, element.scrollTop);
  }

  function reset() {
    expiresAt = 0;
    wheelTravel = undefined;
    origins = new WeakMap();
  }

  function arm(
    path: EventTarget[],
    root: Element | null,
    now: number,
    passiveWheel = false,
    wheelPixels?: number,
  ) {
    if (now > expiresAt || passiveWheel !== (wheelTravel !== undefined)) reset();
    wheelTravel = passiveWheel ? (wheelTravel ?? 0) + (wheelPixels ?? Infinity) : undefined;
    expiresAt = now + (passiveWheel ? 180 : 520);
    const remember = (element: Element) => {
      if (origins.has(element)) return;
      const previous = passiveWheel ? (positions.get(element) ?? 0) : element.scrollTop;
      origins.set(element, previous);
    };
    if (root) remember(root);
    for (const target of path) {
      if (target instanceof Element) remember(target);
    }
  }

  function reached(target: Element, mode: CursorMode, now: number, viewport: number) {
    sample(target);
    if (now > expiresAt) return false;
    const origin = origins.get(target);
    if (origin === undefined) return false;
    const height = Math.min(viewport, target.clientHeight || viewport);
    const distance = target.scrollTop - origin;
    const threshold = scrollThreshold(mode, height);
    if (
      wheelTravel !== undefined &&
      Number.isFinite(wheelTravel) &&
      (Math.sign(wheelTravel) !== Math.sign(distance) || Math.abs(wheelTravel) * 1.5 < threshold)
    )
      return false;
    if (Math.abs(distance) < threshold) return false;
    reset();
    return true;
  }

  return { arm, reached, reset, sample };
}
