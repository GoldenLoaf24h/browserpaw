interface EdgePoint {
  horizontal: number;
  vertical: number;
  strength: number;
  angle: number;
  depth: number;
}

const TAU = 2 * Math.PI;
const DEFAULT_COLORS = [
  '60,117,255',
  '70,130,255',
  '89,135,255',
  '119,140,255',
  '126,165,255',
  '78,199,255',
  '102,221,255',
  '190,245,255',
];
const PALETTE_CACHE = new Map<string, string[]>();

function parseHexColor(hex?: string): [number, number, number] | null {
  if (!hex || typeof hex !== 'string') return null;
  const match = hex.trim().match(/^#([0-9a-f]{6})$/i);
  if (!match) return null;
  const value = parseInt(match[1], 16);
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255];
}

function mixRgb(a: [number, number, number], b: [number, number, number], ratio: number): string {
  const clampByte = (value: number) => Math.max(0, Math.min(255, Math.round(value)));
  return `${clampByte(a[0] + (b[0] - a[0]) * ratio)},${clampByte(a[1] + (b[1] - a[1]) * ratio)},${clampByte(a[2] + (b[2] - a[2]) * ratio)}`;
}

function resolvePalette(accentHex?: string): string[] {
  if (!accentHex) return DEFAULT_COLORS;
  const key = accentHex.trim().toUpperCase();
  const cached = PALETTE_CACHE.get(key);
  if (cached) return cached;
  const base = parseHexColor(key);
  if (!base) return DEFAULT_COLORS;
  const deep: [number, number, number] = [
    Math.max(12, Math.round(base[0] * 0.62)),
    Math.max(16, Math.round(base[1] * 0.68)),
    Math.max(24, Math.round(base[2] * 0.78)),
  ];
  const prism: [number, number, number] = [
    Math.min(255, Math.round(base[0] * 0.78 + 70)),
    Math.min(255, Math.round(base[1] * 0.86 + 62)),
    Math.min(255, Math.round(base[2] * 0.92 + 54)),
  ];
  const highlight: [number, number, number] = [235, 248, 255];
  const palette = [
    mixRgb(deep, base, 0.28),
    mixRgb(deep, base, 0.52),
    mixRgb(deep, base, 0.78),
    mixRgb(base, prism, 0.16),
    mixRgb(base, prism, 0.42),
    mixRgb(base, prism, 0.72),
    mixRgb(prism, highlight, 0.46),
    mixRgb(prism, highlight, 0.78),
  ];
  if (PALETTE_CACHE.size > 24) {
    const first = PALETTE_CACHE.keys().next().value;
    if (first) PALETTE_CACHE.delete(first);
  }
  PALETTE_CACHE.set(key, palette);
  return palette;
}

export function buildEdgeField(width: number, height: number) {
  const points: EdgePoint[] = [];
  const pitch = Math.max(10, Math.ceil((width + height) / 360));
  const bandWidth = Math.min(110, width * 0.095);
  const bandHeight = Math.min(96, height * 0.115);
  const columns = Math.ceil(width / pitch);
  const rows = Math.ceil(height / pitch);
  const edgeColumns = Math.ceil(bandWidth / pitch);
  const buckets = Array.from({ length: 24 }, () => [] as number[]);
  for (let row = 0; row < rows; row++) {
    const vertical = (row + 0.5) * (height / rows);
    const verticalDepth = Math.min(vertical, height - vertical) / bandHeight;
    for (let column = 0; column < columns; column++) {
      if (verticalDepth >= 1 && column === edgeColumns) column = columns - edgeColumns;
      const horizontal = (column + 0.5) * (width / columns);
      const horizontalDepth = Math.min(horizontal, width - horizontal) / bandWidth;
      const depth = Math.min(horizontalDepth, verticalDepth);
      if (depth >= 1) continue;
      points.push({
        horizontal,
        vertical,
        depth,
        strength: (1 - depth) ** 2,
        angle: Math.atan2(vertical / height - 0.5, horizontal / width - 0.5),
      });
    }
  }

  function draw(
    context: CanvasRenderingContext2D,
    time: number,
    intensity: number,
    accentHex?: string,
  ) {
    const palette = resolvePalette(accentHex);
    for (const bucket of buckets) bucket.length = 0;
    for (const point of points) {
      const sweep = point.angle * 3 - time * 1.75;
      const ripple = Math.sin(point.angle * 8 + time * 2.2 + point.depth * 7);
      const shimmer = Math.sin(point.angle * 13 - time * 2.85 + point.depth * 5.2);
      const crest = (Math.cos(sweep + point.depth * 3 - ripple * 0.38) + 1) / 2;
      const energy = point.strength * (0.31 + 0.52 * crest ** 2 + 0.11 * ripple + 0.06 * shimmer);
      const level = Math.min(23, Math.floor(energy * 25));
      if (level < 1) continue;
      const shift = point.depth * 3;
      buckets[level].push(
        point.horizontal + shift * ripple,
        point.vertical + shift * Math.cos(sweep),
      );
    }
    context.save();
    for (let level = 1; level < buckets.length; level++) {
      const bucket = buckets[level];
      if (!bucket.length) continue;
      const color = palette[Math.floor(level / 3)];
      const radius = 0.62 + level * 0.074;
      context.fillStyle = 'rgb(' + color + ')';
      for (const halo of level > 13 ? [true, false] : [false]) {
        const size = halo ? radius * 2.75 : radius;
        context.globalAlpha = (level / 24) * intensity * (halo ? 0.18 : 0.94);
        context.beginPath();
        for (let index = 0; index < bucket.length; index += 2) {
          context.moveTo(bucket[index] + size, bucket[index + 1]);
          context.arc(bucket[index], bucket[index + 1], size, 0, TAU);
        }
        context.fill();
      }
    }
    context.restore();
  }

  return { width, height, draw, pointCount: points.length };
}
