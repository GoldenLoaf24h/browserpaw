interface ConfettiPiece {
  x: number;
  y: number;
  vx: number;
  vy: number;
  maxVy: number;
  swayAmp: number;
  swayFreq: number;
  swayPhase: number;
  size: number;
  aspect: number;
  rotation: number;
  vr: number;
  tilt: number;
  vtilt: number;
  color: string;
  alpha: number;
  shape: 'rect' | 'ribbon' | 'circle';
  delayMs: number;
  landedOn: 'none' | 'box' | 'floor';
  bounces: number;
}

const PALETTE = [
  '#2563eb',
  '#10b981',
  '#f59e0b',
  '#ec4899',
  '#8b5cf6',
  '#06b6d4',
  '#fb7185',
  '#34d399',
];

/**
 * Celebratory top-down confetti shower that gently drifts from the top of the viewport,
 * settles onto the target card's top surface and the viewport floor, then fades cleanly.
 */
export function launchConfettiBurst(boxEl?: HTMLElement | null): Promise<void> {
  if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
    return Promise.resolve();
  }
  const canvas = document.createElement('canvas');
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const width = window.innerWidth;
  const height = window.innerHeight;
  canvas.width = Math.max(1, Math.round(width * dpr));
  canvas.height = Math.max(1, Math.round(height * dpr));
  canvas.setAttribute('aria-hidden', 'true');
  Object.assign(canvas.style, {
    position: 'fixed',
    inset: '0',
    width: '100vw',
    height: '100vh',
    pointerEvents: 'none',
    zIndex: '60',
  });
  document.body.appendChild(canvas);
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    canvas.remove();
    return Promise.resolve();
  }
  ctx.scale(dpr, dpr);

  const initialBoxRect = boxEl?.getBoundingClientRect();
  const boxBounds = initialBoxRect
    ? {
        left: initialBoxRect.left + 12,
        right: initialBoxRect.right - 12,
        top: initialBoxRect.top,
      }
    : null;
  const floorY = height - 6;

  const totalPieces = 160;
  const shapes: ConfettiPiece['shape'][] = ['rect', 'ribbon', 'rect', 'circle'];

  const pieces: ConfettiPiece[] = Array.from({ length: totalPieces }, (_, index) => {
    // Concentrate slightly over the center card and spill across the full viewport width.
    const centered = index % 3 !== 0 && boxBounds;
    const x = centered
      ? boxBounds.left - 80 + Math.random() * (boxBounds.right - boxBounds.left + 160)
      : Math.random() * width;
    const shape = shapes[index % shapes.length];
    const size = shape === 'ribbon' ? 8 + Math.random() * 5 : 5.5 + Math.random() * 4.5;
    return {
      x: Math.max(8, Math.min(width - 8, x)),
      y: -16 - Math.random() * 140,
      vx: (Math.random() - 0.5) * 0.9,
      vy: 0.7 + Math.random() * 1.25,
      maxVy: 1.65 + Math.random() * 1.55,
      swayAmp: 0.35 + Math.random() * 0.75,
      swayFreq: 0.0022 + Math.random() * 0.0025,
      swayPhase: Math.random() * Math.PI * 2,
      size,
      aspect: shape === 'ribbon' ? 0.36 + Math.random() * 0.16 : 0.58 + Math.random() * 0.35,
      rotation: Math.random() * Math.PI * 2,
      vr: (Math.random() - 0.5) * 0.08,
      tilt: Math.random() * Math.PI * 2,
      vtilt: 0.04 + Math.random() * 0.07,
      color: PALETTE[index % PALETTE.length],
      alpha: 1,
      shape,
      delayMs: (index / totalPieces) * 620 + Math.random() * 140,
      landedOn: 'none',
      bounces: 0,
    };
  });

  return new Promise((resolve) => {
    const start = performance.now();
    let lastNow = start;
    const maxDuration = 3400;
    let frameId = 0;

    const cleanup = () => {
      if (frameId) cancelAnimationFrame(frameId);
      canvas.remove();
      resolve();
    };

    const tick = (now: number) => {
      const elapsed = now - start;
      if (elapsed >= maxDuration) {
        cleanup();
        return;
      }
      const dt = Math.min(2, (now - lastNow) / 16.67);
      lastNow = now;

      // Re-check whether the box is still mounted & visible so pieces settled on it fall naturally once modal closes.
      const boxVisible = Boolean(boxEl && boxEl.isConnected && boxEl.offsetParent !== null);
      const liveBox = boxVisible && boxEl ? boxEl.getBoundingClientRect() : null;

      ctx.clearRect(0, 0, width, height);
      const fadeStart = maxDuration - 820;
      const globalFade =
        elapsed > fadeStart ? 1 - (elapsed - fadeStart) / (maxDuration - fadeStart) : 1;

      for (const piece of pieces) {
        if (elapsed < piece.delayMs) continue;

        if (piece.landedOn === 'box' && !liveBox) {
          piece.landedOn = 'none';
          piece.vy = 0.5;
          piece.vx = (Math.random() - 0.5) * 0.5;
        }

        if (piece.landedOn === 'none') {
          const sway = Math.sin(elapsed * piece.swayFreq + piece.swayPhase) * piece.swayAmp;
          piece.vy = Math.min(piece.maxVy, piece.vy + 0.055 * dt);
          piece.vx *= Math.pow(0.985, dt);
          const prevY = piece.y;
          piece.x += (piece.vx + sway) * dt;
          piece.y += piece.vy * dt;
          piece.rotation += piece.vr * dt;
          piece.tilt += piece.vtilt * dt;

          const halfH = Math.max(2, piece.size * piece.aspect * 0.45);
          if (
            liveBox &&
            piece.x >= liveBox.left + 14 &&
            piece.x <= liveBox.right - 14 &&
            prevY <= liveBox.top + 4 &&
            piece.y + halfH >= liveBox.top &&
            piece.vy > 0
          ) {
            piece.y = liveBox.top - halfH;
            if (piece.bounces < 1 && piece.vy > 1.1) {
              piece.vy *= -0.24;
              piece.vx *= 0.55;
              piece.bounces += 1;
            } else {
              piece.vy = 0;
              piece.vx = 0;
              piece.vr = 0;
              piece.landedOn = 'box';
            }
          } else if (piece.y + halfH >= floorY && piece.vy > 0) {
            piece.y = floorY - halfH;
            if (piece.bounces < 1 && piece.vy > 1.1) {
              piece.vy *= -0.2;
              piece.vx *= 0.5;
              piece.bounces += 1;
            } else {
              piece.vy = 0;
              piece.vx = 0;
              piece.vr = 0;
              piece.landedOn = 'floor';
            }
          }
        }

        ctx.save();
        ctx.globalAlpha = Math.max(0, piece.alpha * globalFade);
        ctx.translate(piece.x, piece.y);
        ctx.rotate(piece.rotation);
        const flipScale =
          piece.landedOn === 'none' ? Math.max(0.28, Math.abs(Math.cos(piece.tilt))) : 0.72;
        ctx.scale(1, flipScale);
        ctx.fillStyle = piece.color;
        if (piece.shape === 'circle') {
          ctx.beginPath();
          ctx.arc(0, 0, piece.size * 0.42, 0, Math.PI * 2);
          ctx.fill();
        } else {
          ctx.fillRect(
            -piece.size / 2,
            (-piece.size * piece.aspect) / 2,
            piece.size,
            piece.size * piece.aspect,
          );
        }
        ctx.restore();
      }

      frameId = requestAnimationFrame(tick);
    };

    frameId = requestAnimationFrame(tick);
  });
}
