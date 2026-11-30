type HitTest<T> = (x: number, y: number) => T | null;

export function createPointerProbeBudget(
  maxCalls: number,
  hitTest: HitTest<Element>,
  stackTest: HitTest<Element[]>,
) {
  let remaining = maxCalls;
  let exhausted = false;

  function memoize<T>(test: HitTest<T>) {
    const points = new Map<string, T | null>();
    return (x: number, y: number): T | null | undefined => {
      const key = `${x}:${y}`;
      const cached = points.get(key);
      if (cached !== undefined) return cached;
      if (remaining <= 0) {
        exhausted = true;
        return;
      }
      remaining--;
      const result = test(x, y);
      points.set(key, result);
      return result;
    };
  }

  return {
    hitAt: memoize(hitTest),
    stackAt: memoize(stackTest),
    get exhausted() {
      return exhausted;
    },
  };
}

export type PointerProbeBudget = ReturnType<typeof createPointerProbeBudget>;
