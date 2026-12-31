import { createScrollIntent, type CursorMode } from '../utils/agent-scroll-intent';
import { buildEdgeField } from '../utils/agent-light-field';
import { localizeCursorNote, retrySymbols } from '../utils/agent-cursor-copy';
import { SWARM_CURSOR_COLORS, type AgentHandoffReason, type AgentPhase } from 'chrome-mcp-shared';

export default defineContentScript({
  matches: ['<all_urls>'],
  allFrames: false,
  runAt: 'document_start',
  main() {
    if (document.documentElement) {
      initAgentCursor();
    } else {
      document.addEventListener('DOMContentLoaded', () => initAgentCursor(), { once: true });
    }
  },
});

// ============================================================================
// BrowserPaw Virtual Mouse (Agent Cursor) - 1:1 ChatGPT Physics Replica
// ============================================================================

interface Point {
  x: number;
  y: number;
}

interface SpringConfig {
  dampingFraction: number;
  response: number;
}

interface SpringState {
  value: number;
  target: number;
  velocity: number;
  force: number;
  dampingFraction: number;
  response: number;
  scriptTime: number;
  simulationTime: number;
}

interface BezierSegment {
  control1: Point;
  control2: Point;
  end: Point;
}

interface BezierPath {
  start: Point;
  startControl: Point;
  end: Point;
  endControl: Point;
  arc: Point | null;
  arcIn: Point | null;
  arcOut: Point | null;
  segments: BezierSegment[];
}

const CURSOR_BASE_SCALE = 0.9;
const CURSOR_SIZE = 26;
const TIP_ORIGIN_X = 2.4;
const TIP_ORIGIN_Y = 3.2;
const DEFAULT_AGENT_COLOR = SWARM_CURSOR_COLORS[0];

const POINTER_SVG_NS = 'http://www.w3.org/2000/svg';
const POINTER_REST_PATH =
  'M2.4 3.5C2.1 2.2 3.1 1.6 4 2.2L25 14.1c.9.6.8 1.9-.4 2.1l-9.6 1.2c-.8.2-1.1.5-1.5 1.1L9 25.6c-.5.9-1.7.7-2-.5Z';
const POINTER_HIGHLIGHT_PATH = 'm5.2 5.3 12 6.8';

interface PeerCursorRecord {
  agentId: string;
  label: string;
  color: string;
  phase: string;
  retryKey?: string;
  updatedAt?: number;
  handoffReason?: AgentHandoffReason;
  x?: number;
  y?: number;
}

const DT_STEP = 1 / 240;
const FRAME_DURATION = 1 / 60;

const SPRING_POS: SpringConfig = { dampingFraction: 0.92, response: 0.11 };
const SPRING_ROT: SpringConfig = { dampingFraction: 0.9, response: 0.08 };
const SPRING_STRETCH: SpringConfig = { dampingFraction: 0.85, response: 0.2 };
const SPRING_VISIBILITY: SpringConfig = { dampingFraction: 0.86, response: 0.42 };
const SPRING_SCOOT_AXIS: SpringConfig = { dampingFraction: 0.9, response: 0.09 };
const SPRING_SCOOT_ROT: SpringConfig = { dampingFraction: 0.82, response: 0.045 };
const SPRING_SCOOT_STRETCH: SpringConfig = { dampingFraction: 0.86, response: 0.09 };

function createSpring(val: number, target: number, cfg: SpringConfig): SpringState {
  return {
    value: val,
    target,
    velocity: 0,
    force: 0,
    dampingFraction: cfg.dampingFraction,
    response: cfg.response,
    scriptTime: 0,
    simulationTime: 0,
  };
}

function resetSpring(s: SpringState, val: number) {
  s.value = val;
  s.target = val;
  s.velocity = 0;
  s.force = 0;
  s.scriptTime = 0;
  s.simulationTime = 0;
}

function stepSpringSub(s: SpringState, stiffness: number, damping: number) {
  const halfDt = DT_STEP / 2;
  const velMid = s.velocity + s.force * halfDt;
  s.value += velMid * DT_STEP;
  s.force = velMid * -damping + (s.target - s.value) * stiffness;
  s.velocity = velMid + s.force * halfDt;
}

function isSpringSettled(s: SpringState): boolean {
  const velSqr = s.velocity * s.velocity;
  const forceSqr = s.force * s.force;
  if (Math.max(velSqr, forceSqr) > 0.001 * 0.001 * 3600) return false;
  const diff = s.target - s.value;
  return Math.abs(diff) <= 0.005;
}

function stepSpring(s: SpringState, dt: number) {
  const resp = Math.max(0.001, s.response);
  const maxStiffness = 1 / (2 * DT_STEP * DT_STEP);
  const stiffness = Math.min((Math.PI * 2) ** 2 / (resp * resp), maxStiffness);
  const damping = Math.sqrt(stiffness) * 2 * s.dampingFraction;

  s.scriptTime += Math.max(0, dt);
  if (s.scriptTime - s.simulationTime > 1) {
    s.simulationTime = s.scriptTime - FRAME_DURATION;
  }
  while (s.simulationTime < s.scriptTime) {
    stepSpringSub(s, stiffness, damping);
    s.simulationTime += DT_STEP;
  }
  if (isSpringSettled(s)) {
    s.value = s.target;
  }
}

function dist(a: Point, b: Point): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  return Math.sqrt(dx * dx + dy * dy);
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function normAngle(deg: number): number {
  const m = deg % 360;
  return m < 0 ? m + 360 : m;
}

function angleDiff(from: number, to: number): number {
  let d = to - from;
  while (d > 180) d -= 360;
  while (d < -180) d += 360;
  return d;
}

function setAngleTarget(s: SpringState, targetDeg: number) {
  s.target = s.value + angleDiff(s.value, targetDeg);
}

function cubicBezier(p0: Point, p1: Point, p2: Point, p3: Point, t: number): Point {
  const it = 1 - t;
  const c0 = it * it * it;
  const c1 = 3 * it * it * t;
  const c2 = 3 * it * t * t;
  const c3 = t * t * t;
  return {
    x: p0.x * c0 + p1.x * c1 + p2.x * c2 + p3.x * c3,
    y: p0.y * c0 + p1.y * c1 + p2.y * c2 + p3.y * c3,
  };
}

function cubicBezierTangent(p0: Point, p1: Point, p2: Point, p3: Point, t: number): Point {
  const it = 1 - t;
  return {
    x: 3 * it * it * (p1.x - p0.x) + 6 * it * t * (p2.x - p1.x) + 3 * t * t * (p3.x - p2.x),
    y: 3 * it * it * (p1.y - p0.y) + 6 * it * t * (p2.y - p1.y) + 3 * t * t * (p3.y - p2.y),
  };
}

function evaluateBezierPath(path: BezierPath, t: number): { point: Point; tangent: Point } {
  const cl = clamp(t, 0, 1);
  const segIndex = cl === 1 ? path.segments.length - 1 : Math.floor(cl * path.segments.length);
  const seg = path.segments[segIndex] || path.segments[0];
  const startPt = segIndex === 0 ? path.start : path.segments[segIndex - 1].end;
  const localT = cl === 1 ? 1 : cl * path.segments.length - segIndex;
  return {
    point: cubicBezier(startPt, seg.control1, seg.control2, seg.end, localT),
    tangent: cubicBezierTangent(startPt, seg.control1, seg.control2, seg.end, localT),
  };
}

function tangentToDegrees(tangent: Point): number {
  const len = Math.sqrt(tangent.x * tangent.x + tangent.y * tangent.y);
  if (len < 0.001) return normAngle(-44);
  return normAngle(Math.atan2(tangent.y / len, tangent.x / len) * (180 / Math.PI) + 90);
}

function buildArcCandidates(
  start: Point,
  end: Point,
  bounds: { width: number; height: number },
): BezierPath {
  const d = dist(start, end);
  const mid = { x: (start.x + end.x) / 2, y: (start.y + end.y) / 2 };
  const normal = d > 0 ? { x: -(end.y - start.y) / d, y: (end.x - start.x) / d } : { x: 0, y: -1 };
  const naturalArcRatio = 0.18;
  const maxArcForDist = Math.max(6, d * 0.28);
  const minArc = Math.min(8, d * 0.2);
  const arcHeight = clamp(d * naturalArcRatio, minArc, Math.min(160, maxArcForDist));
  let arcPt = { x: mid.x + normal.x * arcHeight, y: mid.y + normal.y * arcHeight };

  // Keep arc within viewport margins
  const margin = 36;
  if (
    arcPt.x < margin ||
    arcPt.x > bounds.width - margin ||
    arcPt.y < margin ||
    arcPt.y > bounds.height - margin
  ) {
    const invertedPt = { x: mid.x - normal.x * arcHeight, y: mid.y - normal.y * arcHeight };
    if (
      invertedPt.x >= margin &&
      invertedPt.x <= bounds.width - margin &&
      invertedPt.y >= margin &&
      invertedPt.y <= bounds.height - margin
    ) {
      arcPt = invertedPt;
    } else {
      arcPt = {
        x: clamp(arcPt.x, margin, bounds.width - margin),
        y: clamp(arcPt.y, margin, bounds.height - margin),
      };
    }
  }

  return {
    start,
    startControl: {
      x: start.x + (arcPt.x - start.x) * 0.5,
      y: start.y + (arcPt.y - start.y) * 0.5,
    },
    end,
    endControl: { x: end.x + (arcPt.x - end.x) * 0.5, y: end.y + (arcPt.y - end.y) * 0.5 },
    arc: arcPt,
    arcIn: null,
    arcOut: null,
    segments: [
      {
        control1: {
          x: start.x + (arcPt.x - start.x) * 0.45,
          y: start.y + (arcPt.y - start.y) * 0.45,
        },
        control2: { x: arcPt.x - (end.x - start.x) * 0.15, y: arcPt.y - (end.y - start.y) * 0.15 },
        end: arcPt,
      },
      {
        control1: { x: arcPt.x + (end.x - start.x) * 0.15, y: arcPt.y + (end.y - start.y) * 0.15 },
        control2: { x: end.x - (end.x - arcPt.x) * 0.45, y: end.y - (end.y - arcPt.y) * 0.45 },
        end,
      },
    ],
  };
}

interface AgentCursorState {
  point: Point;
  rotation: number;
  scootAxisRotation: number;
  thinkStartedAt: number | null;
  positionXSpring: SpringState;
  positionYSpring: SpringState;
  rotationSpring: SpringState;
  stretchSpring: SpringState;
  visibilitySpring: SpringState;
  scootAxisSpring: SpringState;
  scootRotationSpring: SpringState;
  scootStretchSpring: SpringState;
  motion:
    | {
        mode: 'scoot';
        start: Point;
        end: Point;
        axisRotation: number;
        rotationTarget: number;
        progressSpring: SpringState;
      }
    | { mode: 'bezier'; path: BezierPath; progressSpring: SpringState }
    | null;
}

function initCursorState(pt: Point): AgentCursorState {
  return {
    point: pt,
    rotation: normAngle(-44),
    scootAxisRotation: 0,
    thinkStartedAt: null,
    positionXSpring: createSpring(pt.x, pt.x, SPRING_POS),
    positionYSpring: createSpring(pt.y, pt.y, SPRING_POS),
    rotationSpring: createSpring(normAngle(-44), normAngle(-44), SPRING_ROT),
    stretchSpring: createSpring(1, 1, SPRING_STRETCH),
    visibilitySpring: createSpring(0, 0, SPRING_VISIBILITY),
    scootAxisSpring: createSpring(0, 0, SPRING_SCOOT_AXIS),
    scootRotationSpring: createSpring(0, 0, SPRING_SCOOT_ROT),
    scootStretchSpring: createSpring(1, 1, SPRING_SCOOT_STRETCH),
    motion: null,
  };
}

function initAgentCursor() {
  if (window.top !== window.self) return; // Top-level window only

  const OVERLAY_ROOT_ID = 'codex-agent-overlay-root';
  const existing = document.getElementById(OVERLAY_ROOT_ID);
  if (existing) return;

  const host = document.createElement('div');
  host.id = OVERLAY_ROOT_ID;
  host.dataset.browserpawAgentOverlayRoot = 'true';
  document.documentElement.appendChild(host);

  const shadow = host.attachShadow({ mode: 'closed' });

  const style = document.createElement('style');
  style.textContent = `
    .codex-agent-overlay {
      all: initial;
      z-index: 2147483646;
      pointer-events: none;
      position: fixed;
      inset: 0;
      --bp-agent: ${DEFAULT_AGENT_COLOR};
      --bp-paper: rgba(255, 255, 255, 0.94);
      --bp-ink: #151b26;
      --bp-muted: #5a667a;
      --bp-hair: rgba(21, 27, 38, 0.11);
      --bp-err: #d92d42;
      --bp-err-bg: #ef3c4c;
      --bp-ease: cubic-bezier(.18, .81, .22, 1);
      --bp-spring: cubic-bezier(.22, 1.55, .42, 1);
      font-family: "SF Pro Text", -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei UI", sans-serif;
    }
    @media (prefers-color-scheme: dark) {
      .codex-agent-overlay {
        --bp-paper: rgba(24, 29, 40, 0.93);
        --bp-ink: #f2f5fb;
        --bp-muted: #adb8ca;
        --bp-hair: rgba(255, 255, 255, 0.14);
        --bp-err: #ff858f;
        --bp-err-bg: #da3644;
      }
    }
    .codex-agent-wave-canvas {
      position: fixed;
      inset: 0;
      width: 100%;
      height: 100%;
      pointer-events: none;
      display: block;
    }
    .codex-agent-overlay::before, .codex-agent-overlay::after {
      content: '';
      position: absolute;
      inset: 0;
      pointer-events: none;
      opacity: 0;
      transition: opacity 280ms ease-out;
    }
    .codex-agent-overlay::before {
      box-shadow:
        inset 0 0 2px color-mix(in srgb, var(--bp-agent) 70%, transparent),
        inset 0 0 26px color-mix(in srgb, var(--bp-agent) 22%, transparent),
        inset 0 0 74px color-mix(in srgb, var(--bp-agent) 10%, transparent);
    }
    .codex-agent-overlay::after {
      background:
        radial-gradient(ellipse 78% 12% at 50% 100%, color-mix(in srgb, var(--bp-agent) 26%, transparent), transparent 72%),
        radial-gradient(ellipse 68% 10% at 50% 0%, color-mix(in srgb, var(--bp-agent) 20%, transparent), transparent 70%),
        radial-gradient(ellipse 10% 70% at 0% 50%, color-mix(in srgb, var(--bp-agent) 16%, transparent), transparent 72%),
        radial-gradient(ellipse 10% 70% at 100% 50%, color-mix(in srgb, var(--bp-agent) 16%, transparent), transparent 72%);
    }
    .codex-agent-overlay.working::before { opacity: .87; }
    .codex-agent-overlay.working::after { animation: edge-breathe 2.2s ease-in-out infinite alternate; }
    @keyframes edge-breathe { from { opacity: .38; } to { opacity: .92; } }

    .bp-cursor-node {
      position: absolute;
      left: 0;
      top: 0;
      width: ${CURSOR_SIZE}px;
      height: ${CURSOR_SIZE}px;
      pointer-events: none;
      will-change: transform, opacity, filter;
      --agent: var(--bp-agent);
      --agent-ink: color-mix(in srgb, var(--agent) 68%, var(--bp-ink));
    }
    .bp-cursor-node[data-role="primary"] { z-index: 25; }
    .bp-cursor-node[data-role="secondary"] { z-index: 21; transition: transform 420ms var(--bp-ease), opacity 280ms var(--bp-ease); }
    .bp-cursor-body {
      position: relative;
      width: ${CURSOR_SIZE}px;
      height: ${CURSOR_SIZE}px;
      transform-origin: ${TIP_ORIGIN_X}px ${TIP_ORIGIN_Y}px;
      transition: transform 320ms var(--bp-spring), opacity 260ms var(--bp-ease);
    }
    .bp-cursor-node[data-role="secondary"] .bp-cursor-body {
      transform: scale(.84);
      opacity: .86;
    }
    .bp-cursor-node[data-parked="true"] .bp-cursor-body {
      transform: scale(.92);
      opacity: .84;
    }
    .bp-cursor-halo {
      position: absolute;
      left: -17px;
      top: -15px;
      width: 58px;
      height: 58px;
      border-radius: 50%;
      background: radial-gradient(
        circle at 44% 44%,
        color-mix(in srgb, var(--agent) 30%, transparent) 0%,
        color-mix(in srgb, var(--agent) 13%, transparent) 44%,
        transparent 74%
      );
      filter: blur(5px);
      pointer-events: none;
      animation: bp-halo-breathe 3.8s ease-in-out infinite;
      transition: opacity 280ms var(--bp-ease), transform 260ms var(--bp-ease);
    }
    .bp-cursor-node[data-role="secondary"] .bp-cursor-halo {
      opacity: .34;
      animation: none;
    }
    .bp-cursor-node.is-pressing .bp-cursor-halo {
      animation: none;
      transform: scale(.82);
      opacity: .95;
    }
    .bp-pointer-stage {
      position: relative;
      width: ${CURSOR_SIZE}px;
      height: ${CURSOR_SIZE}px;
      perspective: 210px;
      overflow: visible;
    }
    .bp-pointer-tilt {
      width: ${CURSOR_SIZE}px;
      height: ${CURSOR_SIZE}px;
      transform-origin: ${TIP_ORIGIN_X}px ${TIP_ORIGIN_Y}px;
      transform-style: preserve-3d;
    }
    .bp-pointer-svg {
      display: block;
      width: ${CURSOR_SIZE}px;
      height: ${CURSOR_SIZE}px;
      overflow: visible;
      transform-origin: ${TIP_ORIGIN_X}px ${TIP_ORIGIN_Y}px;
      transform-style: preserve-3d;
      filter: drop-shadow(0 4px 9px color-mix(in srgb, var(--agent) 26%, rgba(12, 18, 32, 0.28)));
      transition: filter 220ms var(--bp-ease);
    }
    .bp-cursor-node.is-pressing .bp-pointer-svg {
      animation: bp-press-3d 440ms cubic-bezier(.22, 1.38, .36, 1) both;
    }
    @keyframes bp-halo-breathe {
      0%, 100% { transform: scale(.94); opacity: .72; }
      50% { transform: scale(1.07); opacity: 1; }
    }
    @keyframes bp-press-3d {
      0% {
        transform: translate3d(0, 0, 0) rotateX(0deg) rotateY(0deg) scale(1);
        filter: drop-shadow(0 4px 9px color-mix(in srgb, var(--agent) 26%, rgba(12, 18, 32, 0.28)));
      }
      22% {
        transform: translate3d(.5px, 1.5px, -7px) rotateX(21deg) rotateY(-13deg) scale(.94, .91);
        filter: drop-shadow(0 2px 4px color-mix(in srgb, var(--agent) 36%, rgba(12, 18, 32, 0.32)));
      }
      48% {
        transform: translate3d(1px, 2px, -11px) rotateX(13deg) rotateY(-7deg) scale(.86, .89);
        filter: drop-shadow(0 1px 2px color-mix(in srgb, var(--agent) 40%, rgba(12, 18, 32, 0.36)));
      }
      76% {
        transform: translate3d(0, -.5px, 2px) rotateX(-3deg) rotateY(2deg) scale(1.03, 1.02);
        filter: drop-shadow(0 6px 12px color-mix(in srgb, var(--agent) 30%, rgba(12, 18, 32, 0.24)));
      }
      100% {
        transform: translate3d(0, 0, 0) rotateX(0deg) rotateY(0deg) scale(1);
        filter: drop-shadow(0 4px 9px color-mix(in srgb, var(--agent) 26%, rgba(12, 18, 32, 0.28)));
      }
    }

    /* Bare floating micro-expressions mounted at cursor top-right shoulder (NO capsule background) */
    .bp-pose {
      position: absolute;
      left: 65%;
      bottom: 78%;
      display: flex;
      align-items: center;
      justify-content: center;
      color: var(--agent);
      pointer-events: none;
      z-index: 4;
    }
    .bp-pose-think i {
      display: block;
      width: 3.6px;
      height: 3.6px;
      margin: 0 1px;
      border-radius: 999px;
      background: currentColor;
      animation: bp-bounce 1.32s ease-in-out infinite;
    }
    .bp-pose-think i:nth-child(2) { animation-delay: 120ms; }
    .bp-pose-think i:nth-child(3) { animation-delay: 240ms; }
    .bp-pose-ask {
      left: 54%;
      bottom: 82%;
      color: var(--agent-ink);
      transform-origin: 46% 96%;
      transform: rotate(8deg);
      animation: bp-ask-in 870ms cubic-bezier(.25, .75, .16, 1) both;
    }
    .bp-pose-ask svg {
      display: block;
      width: 16px;
      height: 19px;
      overflow: visible;
    }
    .bp-pose-snag {
      left: 39%;
      bottom: 85%;
      gap: 1px;
      color: var(--agent-ink);
      font: 800 12px/1 "SF Pro Rounded", "Segoe UI", "PingFang SC", system-ui, sans-serif;
      white-space: nowrap;
    }
    .bp-pose-snag span {
      display: inline-block;
      transform-origin: 50% 80%;
      transform: translateY(var(--raise)) rotate(var(--lean));
      animation: bp-snag-burst 1.36s cubic-bezier(.28, .72, .18, 1) both;
    }
    .bp-pose-snag span:nth-child(1) { --lean: -13deg; --raise: 1px; --drift: -4px; }
    .bp-pose-snag span:nth-child(2) { --lean: 3deg; --raise: -2px; --drift: 0px; font-size: 13px; animation-delay: 65ms; }
    .bp-pose-snag span:nth-child(3) { --lean: 13deg; --raise: .5px; --drift: 4px; animation-delay: 130ms; }
    .bp-pose-snag span:nth-child(4) { --lean: -5deg; --raise: -2px; --drift: 7px; animation-delay: 195ms; }
    .bp-pose-fail {
      width: 15px;
      height: 15px;
      border-radius: 50%;
      background: var(--bp-err-bg);
      color: #ffffff;
      font: 780 11px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      box-shadow: 0 1px 4px rgba(15, 23, 42, 0.28);
      left: 44%;
      bottom: 86%;
      transform-origin: 30% 158%;
      animation: bp-oops 660ms var(--bp-spring) both;
    }
    .bp-pose-wait {
      left: 62%;
      bottom: 78%;
      gap: 2.5px;
      color: var(--agent);
    }
    .bp-pose-wait i {
      display: block;
      width: 2.4px;
      height: 8px;
      border-radius: 2px;
      background: currentColor;
      animation: bp-wait-breathe 1.6s ease-in-out infinite;
    }
    .bp-pose-wait i:nth-child(2) { animation-delay: 260ms; }

    @keyframes bp-bounce {
      0%, 55%, 100% { transform: translateY(0); }
      24% { transform: translateY(-4px); }
      39% { transform: translateY(.4px); }
    }
    @keyframes bp-ask-in {
      0% { transform: translate(-2px, 4px) rotate(-26deg) scale(.42); opacity: 0; }
      24% { transform: translateY(-2px) rotate(15deg) scale(1.06); opacity: 1; }
      46% { transform: translateY(.35px) rotate(-3deg) scale(.98); }
      76% { transform: translateY(-1px) rotate(12deg) scale(1.01); }
      100% { transform: translateY(0) rotate(8deg) scale(1); opacity: 1; }
    }
    @keyframes bp-snag-burst {
      0% { opacity: 0; transform: translate(calc(-1 * var(--drift)), 5px) scale(.45); }
      15% { opacity: 1; transform: translateY(calc(var(--raise) - 2.5px)) rotate(calc(var(--lean) * 1.32)) scale(1.12); }
      31%, 68% { opacity: 1; transform: translateY(var(--raise)) rotate(var(--lean)) scale(1); }
      81% { opacity: 1; transform: translateY(calc(var(--raise) + .7px)) rotate(var(--lean)) scale(.96); animation-timing-function: cubic-bezier(.45, 0, .8, .43); }
      100% { opacity: 0; transform: translate(var(--drift), calc(var(--raise) - 6px)) rotate(calc(var(--lean) * 1.5)) scale(.74); }
    }
    @keyframes bp-oops {
      0% { transform: rotate(86deg) scale(.34); opacity: 0; }
      62% { transform: rotate(-7deg) scale(1.08); opacity: 1; }
      100% { transform: rotate(0) scale(1); opacity: 1; }
    }
    @keyframes bp-wait-breathe {
      0%, 100% { opacity: .45; transform: scaleY(.85); }
      50% { opacity: 1; transform: scaleY(1.08); }
    }

    /* Directional ghost streak for rapid burst jumps */
    .bp-streak {
      position: absolute;
      height: 3px;
      border-radius: 999px;
      transform-origin: 0 50%;
      background: linear-gradient(90deg, transparent, color-mix(in srgb, var(--agent) 55%, transparent), var(--agent));
      filter: blur(.6px);
      pointer-events: none;
      z-index: 20;
    }

    /* Cursor speech bubble — NO blinking caret, smooth nonlinear width morph */
    .codex-agent-tooltip {
      position: absolute;
      left: 0;
      top: 0;
      pointer-events: none;
      user-select: none;
      z-index: 26;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 5px 10px 5px 9px;
      max-width: min(320px, calc(100vw - 44px));
      border-radius: 5px 13px 13px 13px;
      background: color-mix(in srgb, var(--bp-agent) 8%, var(--bp-paper));
      backdrop-filter: blur(12px);
      -webkit-backdrop-filter: blur(12px);
      border: 1px solid color-mix(in srgb, var(--bp-agent) 46%, var(--bp-hair));
      box-shadow: 0 6px 20px -8px color-mix(in srgb, var(--bp-agent) 30%, rgba(15, 23, 42, 0.24)), 0 1px 3px rgba(15, 23, 42, 0.1);
      color: var(--bp-ink);
      font: 500 12px/16px "SF Pro Text", -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei UI", sans-serif;
      white-space: nowrap;
      overflow: hidden;
      opacity: 0;
      transform: translate3d(0, 0, 0) scale(0.94);
      transform-origin: top left;
      transition: opacity 180ms ease-out, border-color 240ms var(--bp-ease), background-color 240ms var(--bp-ease);
      will-change: transform, opacity, width;
    }
    .codex-agent-tooltip[data-align="left"] {
      border-radius: 13px 5px 13px 13px;
      transform-origin: top right;
    }
    .codex-agent-tooltip[data-phase="error"] {
      border-color: color-mix(in srgb, var(--bp-err) 55%, var(--bp-hair));
    }
    .codex-agent-tooltip[data-phase="error"] .bp-bubble-text {
      color: var(--bp-err);
    }
    .bp-bubble-name {
      font-weight: 700;
      color: var(--bp-agent);
      flex: none;
    }
    .bp-bubble-sep {
      width: 3px;
      height: 3px;
      border-radius: 50%;
      background: color-mix(in srgb, var(--bp-agent) 50%, var(--bp-muted));
      flex: none;
    }
    .bp-bubble-text {
      overflow: hidden;
      text-overflow: ellipsis;
      min-width: 0;
    }
    .bp-peer-bubble {
      position: absolute;
      top: 15px;
      left: 20px;
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 4px 8px;
      max-width: 196px;
      border-radius: 5px 11px 11px 11px;
      background: var(--bp-paper);
      border: 1px solid color-mix(in srgb, var(--agent) 32%, var(--bp-hair));
      box-shadow: 0 4px 12px -6px rgba(15, 23, 42, 0.2);
      color: var(--bp-muted);
      font: 500 11px/15px "SF Pro Text", -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei UI", sans-serif;
      white-space: nowrap;
      overflow: hidden;
    }
    .bp-peer-bubble .bp-bubble-name { color: var(--agent); }
    .bp-peer-bubble .bp-bubble-sep { background: color-mix(in srgb, var(--agent) 45%, var(--bp-muted)); }
    @supports (corner-shape: superellipse(1.25)) {
      .codex-agent-tooltip, .bp-peer-bubble { corner-shape: superellipse(1.25); }
    }
    .codex-agent-overlay[data-suspended="true"] *,
    .codex-agent-overlay[data-suspended="true"]::before,
    .codex-agent-overlay[data-suspended="true"]::after,
    .codex-agent-overlay:not(.working) .bp-cursor-halo,
    .bp-cursor-node[data-parked="true"] .bp-cursor-halo {
      animation-play-state: paused !important;
    }
    .bp-cursor-node[data-shared-color="true"] .bp-bubble-name::before,
    .codex-agent-tooltip[data-shared-color="true"] .bp-bubble-name::before {
      content: '◇'; margin-right: 3px;
    }
    @media (prefers-reduced-motion: reduce) {
      .codex-agent-overlay.working::after { animation: none; }
      .codex-agent-overlay::before,
      .codex-agent-tooltip,
      .bp-cursor-node,
      .bp-cursor-body,
      .bp-cursor-halo,
      .bp-pointer-svg,
      .bp-pose,
      .bp-pose *,
      #codex-human-intervention-banner,
      #codex-human-intervention-banner div { transition: none !important; animation: none !important; }
    }
    @media print {
      .codex-agent-overlay {
        display: none;
      }
    }
  `;
  shadow.appendChild(style);

  const overlay = document.createElement('div');
  overlay.className = 'codex-agent-overlay';
  overlay.setAttribute('aria-hidden', 'true');
  const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)') ?? {
    matches: false,
  };
  const waveCanvas = document.createElement('canvas');
  waveCanvas.className = 'codex-agent-wave-canvas';
  waveCanvas.setAttribute('aria-hidden', 'true');
  overlay.appendChild(waveCanvas);
  const waveCtx = waveCanvas.getContext('2d');

  const ensureOverlayMounted = () => {
    if (!host.isConnected && document.documentElement) {
      document.documentElement.appendChild(host);
    }
  };

  let activeOperations = 0;
  let activeLeaseTimer: number | undefined;
  let edgePulseUntil = 0;
  let edgeTimer: number | undefined;
  let waveIntensity = 0;
  let waveTarget = 0;
  let waveRafId: number | null = null;
  let waveLastFrame = 0;
  let wavePhaseStart = performance.now();
  let field: ReturnType<typeof buildEdgeField> | undefined;
  let releaseBufferTimer: number | undefined;

  const syncCanvasSize = () => {
    const vw = Math.max(1, window.innerWidth || document.documentElement?.clientWidth || 1);
    const vh = Math.max(1, window.innerHeight || document.documentElement?.clientHeight || 1);
    const dpr = Math.min(window.devicePixelRatio || 1, 2, Math.sqrt(4_000_000 / (vw * vh)));
    const targetW = Math.round(vw * dpr);
    const targetH = Math.round(vh * dpr);
    if (waveCanvas.width !== targetW || waveCanvas.height !== targetH) {
      waveCanvas.width = targetW;
      waveCanvas.height = targetH;
    }
    return { vw, vh, dpr };
  };

  const renderWaveFrame = (now: number) => {
    waveRafId = null;
    if (!waveCtx || document.hidden || overlay.dataset.suspended === 'true') return;
    if (!reducedMotion.matches && waveLastFrame && now - waveLastFrame < 1000 / 32) {
      scheduleWaveRender();
      return;
    }
    const dt =
      waveLastFrame > 0 ? Math.min(0.05, Math.max(0.001, (now - waveLastFrame) / 1000)) : 1 / 60;
    waveLastFrame = now;
    if (reducedMotion.matches) {
      waveIntensity = waveTarget;
    } else {
      const speed = waveTarget > waveIntensity ? 6.5 : 4.2;
      waveIntensity += (waveTarget - waveIntensity) * Math.min(1, dt * speed);
      if (Math.abs(waveTarget - waveIntensity) < 0.004) waveIntensity = waveTarget;
    }

    const { vw, vh, dpr } = syncCanvasSize();
    waveCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    waveCtx.clearRect(0, 0, vw, vh);

    if (waveIntensity <= 0.004) {
      waveLastFrame = 0;
      clearTimeout(releaseBufferTimer);
      releaseBufferTimer = window.setTimeout(() => {
        if (waveTarget || waveIntensity > 0.004) return;
        field = undefined;
        waveCanvas.width = waveCanvas.height = 1;
      }, 4000);
      return;
    }

    const t = reducedMotion.matches ? 0 : (now - wavePhaseStart) / 1000;
    if (!field || field.width !== vw || field.height !== vh) field = buildEdgeField(vw, vh);
    field.draw(waveCtx, t, waveIntensity, primaryAgent.color);
    if (!reducedMotion.matches && (waveTarget > 0 || waveIntensity > 0.004)) {
      waveRafId = requestAnimationFrame(renderWaveFrame);
    } else {
      waveLastFrame = 0;
    }
  };

  const scheduleWaveRender = () => {
    if (waveRafId === null && !document.hidden && overlay.dataset.suspended !== 'true') {
      waveRafId = requestAnimationFrame(renderWaveFrame);
    }
  };

  let tabIsActive = true;
  let cursorStateReady = false;
  const syncVisibility = () => {
    overlay.dataset.suspended = String(!tabIsActive || document.hidden || !document.hasFocus());
    if (overlay.dataset.suspended === 'true') {
      if (waveRafId !== null) cancelAnimationFrame(waveRafId);
      waveRafId = null;
      waveLastFrame = 0;
    } else {
      syncWorkingVisual();
      if (
        cursorStateReady &&
        (cursorState.motion ||
          cursorState.visibilitySpring.target !== cursorState.visibilitySpring.value)
      ) {
        startAnimationLoop();
      }
    }
  };
  document.addEventListener('visibilitychange', syncVisibility);
  window.addEventListener('focus', syncVisibility);
  window.addEventListener('blur', syncVisibility);
  overlay.dataset.suspended = String(document.hidden || !document.hasFocus());
  reducedMotion.addEventListener?.('change', () => {
    if (waveTarget || waveIntensity) scheduleWaveRender();
  });

  const syncWorkingVisual = () => {
    ensureOverlayMounted();
    const working = activeOperations > 0 || Date.now() < edgePulseUntil;
    if (working) {
      if (waveIntensity <= 0.004 && waveTarget === 0) {
        wavePhaseStart = performance.now();
      }
      overlay.classList.add('working');
      waveTarget = 1;
      scheduleWaveRender();
    } else {
      overlay.classList.remove('working');
      waveTarget = 0;
      if (waveIntensity > 0.004) scheduleWaveRender();
    }
  };

  const showActivity = (duration = 3000) => {
    edgePulseUntil = Math.max(edgePulseUntil, Date.now() + duration);
    syncWorkingVisual();
    clearTimeout(edgeTimer);
    edgeTimer = window.setTimeout(
      () => {
        if (Date.now() >= edgePulseUntil) {
          edgePulseUntil = 0;
        }
        syncWorkingVisual();
      },
      Math.max(0, edgePulseUntil - Date.now()),
    );
  };

  const beginOperation = () => {
    activeOperations += 1;
    clearTimeout(activeLeaseTimer);
    activeLeaseTimer = window.setTimeout(() => {
      activeOperations = 0;
      syncWorkingVisual();
    }, 15000);
    syncWorkingVisual();
  };

  const endOperation = (tailMs = 650) => {
    activeOperations = Math.max(0, activeOperations - 1);
    if (activeOperations === 0) {
      clearTimeout(activeLeaseTimer);
      activeLeaseTimer = undefined;
      if (tailMs > 0) {
        showActivity(tailMs);
      } else {
        syncWorkingVisual();
      }
    }
  };

  window.addEventListener(
    'resize',
    () => {
      if (waveTarget > 0 || waveIntensity > 0.004) scheduleWaveRender();
    },
    { passive: true },
  );
  (globalThis as any)[Symbol.for('__browserpaw_agent_overlay__')] = overlay;

  const createPointerSvg = () => {
    const svg = document.createElementNS(POINTER_SVG_NS, 'svg');
    svg.setAttribute('class', 'bp-pointer-svg');
    svg.setAttribute('viewBox', '0 0 28 28');
    svg.setAttribute('aria-hidden', 'true');
    const face = document.createElementNS(POINTER_SVG_NS, 'path');
    face.setAttribute('d', POINTER_REST_PATH);
    face.setAttribute('fill', 'var(--agent)');
    face.setAttribute('stroke', '#ffffff');
    face.setAttribute('stroke-width', '1.9');
    face.setAttribute('stroke-linejoin', 'round');
    const accent = document.createElementNS(POINTER_SVG_NS, 'path');
    accent.setAttribute('d', POINTER_HIGHLIGHT_PATH);
    accent.setAttribute('stroke', '#ffffff');
    accent.setAttribute('stroke-linecap', 'round');
    accent.setAttribute('stroke-width', '1.15');
    accent.setAttribute('opacity', '0.38');
    svg.append(face, accent);
    return { svg, face, accent };
  };

  const createPoseElement = (phase: string): HTMLElement | null => {
    if (phase === 'thinking') {
      const node = document.createElement('span');
      node.className = 'bp-pose bp-pose-think';
      node.append(
        document.createElement('i'),
        document.createElement('i'),
        document.createElement('i'),
      );
      return node;
    }
    if (phase === 'question') {
      const node = document.createElement('span');
      node.className = 'bp-pose bp-pose-ask';
      const svg = document.createElementNS(POINTER_SVG_NS, 'svg');
      svg.setAttribute('viewBox', '0 0 18 22');
      svg.setAttribute('aria-hidden', 'true');
      const stroke = document.createElementNS(POINTER_SVG_NS, 'path');
      stroke.setAttribute(
        'd',
        'M4.6 7.4C4.6 4.4 6.7 2.8 9.2 2.8c2.6 0 4.5 1.6 4.5 3.9 0 2.1-1.3 3.2-2.7 4-.9.5-1.6 1.2-1.6 2.5v.8',
      );
      stroke.setAttribute('fill', 'none');
      stroke.setAttribute('stroke', 'currentColor');
      stroke.setAttribute('stroke-width', '2.9');
      stroke.setAttribute('stroke-linecap', 'round');
      const dot = document.createElementNS(POINTER_SVG_NS, 'circle');
      dot.setAttribute('cx', '9.4');
      dot.setAttribute('cy', '18.2');
      dot.setAttribute('r', '1.7');
      dot.setAttribute('fill', 'currentColor');
      svg.append(stroke, dot);
      node.appendChild(svg);
      return node;
    }
    if (phase === 'retrying') {
      const node = document.createElement('span');
      node.className = 'bp-pose bp-pose-snag';
      for (const glyph of retrySymbols()) {
        const span = document.createElement('span');
        span.textContent = glyph;
        node.appendChild(span);
      }
      node.addEventListener('animationend', (event) => {
        if (event.animationName === 'bp-snag-burst' && event.target === node.lastElementChild) {
          node.remove();
        }
      });
      return node;
    }
    if (phase === 'error') {
      const node = document.createElement('span');
      node.className = 'bp-pose bp-pose-fail';
      node.textContent = '!';
      return node;
    }
    if (phase === 'waiting') {
      const node = document.createElement('span');
      node.className = 'bp-pose bp-pose-wait';
      node.append(document.createElement('i'), document.createElement('i'));
      return node;
    }
    return null;
  };

  const peerLayer = document.createElement('div');
  peerLayer.className = 'bp-peer-layer';
  peerLayer.style.cssText = 'position:absolute;inset:0;pointer-events:none;z-index:21;';
  overlay.appendChild(peerLayer);

  const cursorContainer = document.createElement('div');
  cursorContainer.className = 'bp-cursor-node';
  cursorContainer.dataset.role = 'primary';
  cursorContainer.style.transformOrigin = `${TIP_ORIGIN_X}px ${TIP_ORIGIN_Y}px`;
  cursorContainer.style.opacity = '0';
  cursorContainer.style.visibility = 'hidden';

  const cursorBody = document.createElement('div');
  cursorBody.className = 'bp-cursor-body';
  const cursorHalo = document.createElement('div');
  cursorHalo.className = 'bp-cursor-halo';
  const pointerStage = document.createElement('div');
  pointerStage.className = 'bp-pointer-stage';
  const pointerTilt = document.createElement('div');
  pointerTilt.className = 'bp-pointer-tilt';
  const { svg: pointerSvg, accent: pointerAccent } = createPointerSvg();
  pointerTilt.appendChild(pointerSvg);
  pointerStage.appendChild(pointerTilt);
  cursorBody.append(cursorHalo, pointerStage);
  cursorContainer.appendChild(cursorBody);
  overlay.appendChild(cursorContainer);

  // Speech bubble beside primary cursor — NO blinking caret, smooth nonlinear width morph
  const actionTooltip = document.createElement('div');
  actionTooltip.className = 'codex-agent-tooltip';
  const tooltipName = document.createElement('span');
  tooltipName.className = 'bp-bubble-name';
  tooltipName.hidden = true;
  const tooltipSep = document.createElement('span');
  tooltipSep.className = 'bp-bubble-sep';
  tooltipSep.hidden = true;
  const tooltipText = document.createElement('span');
  tooltipText.className = 'bp-bubble-text';
  actionTooltip.append(tooltipName, tooltipSep, tooltipText);
  overlay.appendChild(actionTooltip);

  let primaryAgent = {
    agentId: 'primary',
    label: 'BrowserPaw',
    color: DEFAULT_AGENT_COLOR as string,
  };
  let activePeerCount = 0;
  const peerNodes = new Map<
    string,
    {
      node: HTMLDivElement;
      stage: HTMLDivElement;
      name: HTMLSpanElement;
      text: HTMLSpanElement;
      phase: string;
      lastRetryKey?: string;
      expiresAt?: number;
    }
  >();

  const syncPrimaryBrand = (identity?: {
    agentId?: unknown;
    agentLabel?: unknown;
    agentColor?: unknown;
  }) => {
    const nextId =
      typeof identity?.agentId === 'string' && identity.agentId.trim()
        ? identity.agentId.trim()
        : primaryAgent.agentId;
    const nextLabel =
      typeof identity?.agentLabel === 'string' && identity.agentLabel.trim()
        ? identity.agentLabel.trim()
        : primaryAgent.label;
    const nextColor =
      typeof identity?.agentColor === 'string' && /^#[0-9a-f]{6}$/i.test(identity.agentColor)
        ? identity.agentColor.toUpperCase()
        : primaryAgent.color;
    primaryAgent = { agentId: nextId, label: nextLabel, color: nextColor };
    overlay.style.setProperty('--bp-agent', nextColor);
    cursorContainer.style.setProperty('--agent', nextColor);
    const showName = activePeerCount > 0 || (nextId !== 'primary' && nextLabel !== 'BrowserPaw');
    tooltipName.textContent = nextLabel;
    tooltipName.hidden = !showName;
    tooltipSep.hidden = !showName;
  };

  const phaseLabels: Record<AgentPhase | 'idle', [string, string]> = {
    idle: ['Standby', '待机中'],
    acting: ['Working', '操作中'],
    reading: ['Reading', '读取中'],
    thinking: ['Thinking', '思考中'],
    waiting: ['Waiting for you', '等你继续'],
    question: ['Waiting for choice', '等你选'],
    retrying: ['Retrying', '正在重试'],
    error: ['Needs attention', '已停止'],
    done: ['Finished', '已完成'],
  };
  const handoffLabels: Record<AgentHandoffReason, [string, string]> = {
    login: ['Sign in to continue', '等你登录'],
    verify: ['Verification needed', '等你验证'],
    choose: ['Waiting for choice', '等你选'],
    confirm: ['Confirm to continue', '等你确认'],
  };
  type Phase = keyof typeof phaseLabels;

  let chinese = navigator.language?.toLowerCase().startsWith('zh');
  let currentPhase: Phase | undefined;
  let phaseTimer: number | undefined;
  let pressResetTimer: number | undefined;
  let parked = false;
  let autoHidden = false;
  let yieldedToUser = false;
  let peerExpiryTimer: number | undefined;
  const retryBursts = new Map<string, string>();
  const beginRetryBurst = (agentId: string, retryKey?: string) => {
    if (!retryKey || retryBursts.get(agentId) === retryKey || reducedMotion.matches) return false;
    retryBursts.set(agentId, retryKey);
    if (retryBursts.size > 64) retryBursts.delete(retryBursts.keys().next().value!);
    return true;
  };
  let tooltipHideTimer: number | null = null;
  let currentNoteText = '';
  let tooltipVisible = false;
  let tooltipWidth = 140;
  let tooltipHeight = 28;

  const isHandoffPhase = (phase: Phase, handoffReason?: AgentHandoffReason): boolean =>
    (phase === 'waiting' || phase === 'question') &&
    !!handoffReason &&
    Object.hasOwn(handoffLabels, handoffReason);

  const updateTooltipPosition = (scale = 1) => {
    if (!tooltipVisible) return;
    let tx = Math.round(cursorState.point.x + 18);
    let alignLeft = false;
    if (tx + tooltipWidth > window.innerWidth - 12) {
      tx = Math.round(cursorState.point.x - tooltipWidth - 14);
      alignLeft = true;
    }
    tx = clamp(tx, 12, Math.max(12, window.innerWidth - tooltipWidth - 12));
    actionTooltip.dataset.align = alignLeft ? 'left' : 'right';

    let ty = Math.round(cursorState.point.y + 15);
    if (ty + tooltipHeight > window.innerHeight - 10) {
      ty = Math.round(cursorState.point.y - tooltipHeight - 12);
    }
    ty = clamp(ty, 8, Math.max(8, window.innerHeight - tooltipHeight - 8));

    actionTooltip.style.transform = `translate3d(${tx}px, ${ty}px, 0) scale(${scale})`;
  };

  if (typeof ResizeObserver !== 'undefined') {
    new ResizeObserver(([entry]) => {
      const size = entry.borderBoxSize[0];
      if (!size) return;
      tooltipWidth = size.inlineSize;
      tooltipHeight = size.blockSize;
      updateTooltipPosition();
    }).observe(actionTooltip);
  }

  const morphTooltipText = (nextText: string) => {
    if (nextText === currentNoteText && tooltipText.textContent === nextText) return;
    const prevWidth = tooltipVisible ? actionTooltip.offsetWidth : 0;
    actionTooltip
      .getAnimations?.()
      .filter((animation) => animation.id === 'bp-bubble-resize')
      .forEach((animation) => animation.cancel());
    currentNoteText = nextText;
    tooltipText.textContent = nextText;
    const nextWidth = actionTooltip.offsetWidth;
    if (!reducedMotion.matches && prevWidth > 32 && Math.abs(prevWidth - nextWidth) > 1) {
      actionTooltip.animate?.([{ width: `${prevWidth}px` }, { width: `${nextWidth}px` }], {
        id: 'bp-bubble-resize',
        duration: 360,
        easing: 'cubic-bezier(.18, .81, .22, 1)',
      });
    }
    if (!reducedMotion.matches) {
      tooltipText.getAnimations?.().forEach((animation) => animation.cancel());
      tooltipText.animate?.(
        [
          { opacity: 0.25, transform: 'translateY(3px)' },
          { opacity: 1, transform: 'translateY(0)' },
        ],
        { duration: 240, easing: 'cubic-bezier(.18, .81, .22, 1)' },
      );
    }
  };

  const showActionNote = (noteText: string, autoHideMs = 2800, triggerActivity = true) => {
    if (cursorMode === 'off') {
      hideActionNote();
      return;
    }
    const text = localizeCursorNote((noteText || '').trim(), chinese);
    if (!text) {
      hideActionNote();
      return;
    }
    if (tooltipHideTimer) {
      clearTimeout(tooltipHideTimer);
      tooltipHideTimer = null;
    }

    const wasVisible = tooltipVisible;
    tooltipVisible = true;
    if (triggerActivity) showActivity(Math.max(3000, autoHideMs));
    actionTooltip.style.opacity = '1';
    morphTooltipText(text);
    if (!wasVisible) updateTooltipPosition(1);
    else updateTooltipPosition(1);

    if (autoHideMs > 0) {
      tooltipHideTimer = window.setTimeout(() => {
        hideActionNote();
      }, autoHideMs);
    }
  };

  const hideActionNote = (endPulse = true) => {
    if (endPulse) {
      clearTimeout(edgeTimer);
      edgePulseUntil = 0;
      syncWorkingVisual();
    }
    if (tooltipHideTimer) {
      clearTimeout(tooltipHideTimer);
      tooltipHideTimer = null;
    }
    currentNoteText = '';
    actionTooltip.style.opacity = '0';
    updateTooltipPosition(0.94);
    tooltipVisible = false;
  };

  const mountPrimaryPose = (phase?: Phase, retryKey?: string) => {
    if (!phase) {
      pointerStage.querySelector('.bp-pose')?.remove();
      return;
    }
    if (phase === 'retrying') {
      if (!beginRetryBurst(primaryAgent.agentId, retryKey)) {
        if (!retryKey || !pointerStage.querySelector('.bp-pose-snag'))
          pointerStage.querySelector('.bp-pose')?.remove();
        return;
      }
      pointerStage.querySelector('.bp-pose')?.remove();
      const snag = createPoseElement('retrying');
      if (snag) pointerStage.appendChild(snag);
      return;
    }
    const existing = pointerStage.querySelector('.bp-pose');
    const desiredClass =
      phase === 'thinking'
        ? 'bp-pose-think'
        : phase === 'question'
          ? 'bp-pose-ask'
          : phase === 'error'
            ? 'bp-pose-fail'
            : phase === 'waiting'
              ? 'bp-pose-wait'
              : '';
    if (desiredClass && existing?.classList.contains(desiredClass)) return;
    existing?.remove();
    const nextPose = createPoseElement(phase);
    if (nextPose) pointerStage.appendChild(nextPose);
  };

  const expirePeers = () => {
    clearTimeout(peerExpiryTimer);
    let earliest = Infinity;
    for (const [agentId, peer] of peerNodes) {
      if (!peer.expiresAt || peer.expiresAt <= Date.now()) {
        peer.node.remove();
        peerNodes.delete(agentId);
      } else earliest = Math.min(earliest, peer.expiresAt);
    }
    activePeerCount = peerNodes.size;
    syncPrimaryBrand();
    if (Number.isFinite(earliest))
      peerExpiryTimer = window.setTimeout(expirePeers, Math.max(1, earliest - Date.now()));
  };

  const syncPeerCursors = (peers?: unknown) => {
    const validPeers = (Array.isArray(peers) ? peers : []).filter(
      (item): item is PeerCursorRecord =>
        Boolean(item) &&
        typeof item === 'object' &&
        typeof (item as PeerCursorRecord).agentId === 'string' &&
        (item as PeerCursorRecord).agentId !== primaryAgent.agentId &&
        !yieldedToUser &&
        cursorMode !== 'off',
    );
    activePeerCount = validPeers.length;
    syncPrimaryBrand();
    const activeIds = new Set<string>();
    const vw = Math.max(240, window.innerWidth);
    const vh = Math.max(200, window.innerHeight);

    const assigned = new Set([primaryAgent.color]);
    actionTooltip.dataset.sharedColor = 'false';
    validPeers.forEach((peer, index) => {
      activeIds.add(peer.agentId);
      let record = peerNodes.get(peer.agentId);
      if (!record) {
        const node = document.createElement('div');
        node.className = 'bp-cursor-node';
        node.dataset.role = 'secondary';
        const body = document.createElement('div');
        body.className = 'bp-cursor-body';
        const halo = document.createElement('div');
        halo.className = 'bp-cursor-halo';
        const stage = document.createElement('div');
        stage.className = 'bp-pointer-stage';
        const { svg } = createPointerSvg();
        stage.appendChild(svg);
        const bubble = document.createElement('div');
        bubble.className = 'bp-peer-bubble';
        const name = document.createElement('span');
        name.className = 'bp-bubble-name';
        const sep = document.createElement('span');
        sep.className = 'bp-bubble-sep';
        const text = document.createElement('span');
        text.className = 'bp-bubble-text';
        bubble.append(name, sep, text);
        body.append(halo, stage, bubble);
        node.appendChild(body);
        peerLayer.appendChild(node);
        record = { node, stage, name, text, phase: '' };
        peerNodes.set(peer.agentId, record);
      }
      const color =
        typeof peer.color === 'string' && /^#[0-9a-f]{6}$/i.test(peer.color)
          ? peer.color.toUpperCase()
          : DEFAULT_AGENT_COLOR;
      record.node.style.setProperty('--agent', color);
      record.node.dataset.sharedColor = String(assigned.has(color));
      assigned.add(color);
      const fallbackX = clamp(vw * (0.2 + ((index * 0.27) % 0.6)), 32, vw - 160);
      const fallbackY = clamp(vh * (0.24 + ((index * 0.19) % 0.5)), 48, vh - 96);
      const px = typeof peer.x === 'number' ? clamp(peer.x, 12, vw - 24) : fallbackX;
      const py = typeof peer.y === 'number' ? clamp(peer.y, 12, vh - 24) : fallbackY;
      record.node.style.transform = `translate3d(${Math.round(px - TIP_ORIGIN_X)}px, ${Math.round(py - TIP_ORIGIN_Y)}px, 0)`;
      record.node.style.opacity = cursorMode === 'off' || autoHidden ? '0' : '1';
      record.name.textContent = peer.label || peer.agentId;
      const peerPhase = (Object.hasOwn(phaseLabels, peer.phase) ? peer.phase : 'idle') as Phase;
      const ttl =
        peerPhase === 'done'
          ? 1500
          : peerPhase === 'error'
            ? 4500
            : peerPhase === 'thinking'
              ? 16000
              : 30000;
      record.expiresAt = (peer.updatedAt ?? Date.now()) + ttl;
      record.text.textContent = ((peer.handoffReason && handoffLabels[peer.handoffReason]) ||
        phaseLabels[peerPhase])[chinese ? 1 : 0];
      if (
        record.phase !== peerPhase ||
        (peerPhase === 'retrying' && peer.retryKey !== record.lastRetryKey)
      ) {
        record.phase = peerPhase;
        record.lastRetryKey = peer.retryKey;
        record.stage.querySelector('.bp-pose')?.remove();
        if (peerPhase !== 'retrying' || beginRetryBurst(peer.agentId, peer.retryKey)) {
          const poseEl = createPoseElement(peerPhase);
          if (poseEl) record.stage.appendChild(poseEl);
        }
      }
    });

    for (const [id, record] of peerNodes) {
      if (!activeIds.has(id)) {
        record.node.remove();
        peerNodes.delete(id);
      }
    }
    expirePeers();
  };

  const clearPeers = () => {
    clearTimeout(peerExpiryTimer);
    for (const record of peerNodes.values()) record.node.remove();
    peerNodes.clear();
    activePeerCount = 0;
    syncPrimaryBrand();
  };

  const spawnStreak = (from: Point, to: Point, color: string) => {
    if (reducedMotion.matches) return;
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const length = Math.hypot(dx, dy);
    if (length < 28) return;
    const streak = document.createElement('div');
    streak.className = 'bp-streak';
    streak.style.setProperty('--agent', color);
    streak.style.left = `${from.x}px`;
    streak.style.top = `${from.y}px`;
    streak.style.width = `${Math.min(length, 260)}px`;
    const angle = (Math.atan2(dy, dx) * 180) / Math.PI;
    streak.style.transform = `rotate(${angle}deg)`;
    overlay.appendChild(streak);
    const anim = streak.animate?.(
      [
        { opacity: 0.72, transform: `rotate(${angle}deg) scaleX(0.35)` },
        { opacity: 0.48, transform: `rotate(${angle}deg) scaleX(1)` },
        { opacity: 0, transform: `rotate(${angle}deg) scaleX(0.25)` },
      ],
      { duration: 220, easing: 'cubic-bezier(.18, .81, .22, 1)' },
    );
    if (anim) anim.onfinish = anim.oncancel = () => streak.remove();
    else window.setTimeout(() => streak.remove(), 220);
  };

  const setPhase = (
    phase?: Phase,
    duration = 0,
    options: { handoffReason?: AgentHandoffReason; retryKey?: string } = {},
  ) => {
    clearTimeout(phaseTimer);
    currentPhase = phase;
    cursorContainer.dataset.phase = phase ?? '';
    actionTooltip.dataset.phase = phase ?? '';
    if (!phase || cursorMode === 'off') {
      mountPrimaryPose(undefined);
      return;
    }
    ensureOverlayMounted();
    mountPrimaryPose(phase, options.retryKey);
    const labelPair =
      options.handoffReason && handoffLabels[options.handoffReason]
        ? handoffLabels[options.handoffReason]
        : phaseLabels[phase];
    const labelText = labelPair[chinese ? 1 : 0];
    const bubbleTtl = phase === 'idle' ? 0 : duration;
    const triggerPulse = phase === 'acting' || phase === 'reading' || phase === 'retrying';
    showActionNote(labelText, bubbleTtl, triggerPulse);
    if (duration > 0) {
      phaseTimer = window.setTimeout(() => setPhase(parked ? 'idle' : undefined), duration);
    }
  };
  const scrollIntent = createScrollIntent();
  scrollIntent.sample(document.scrollingElement);
  let expectedClick: (Point & { until: number }) | undefined;
  let expectedWheel: (Point & { until: number }) | undefined;
  const matchesInput = (event: MouseEvent, input?: Point & { until: number }) =>
    input &&
    performance.now() <= input.until &&
    Math.abs(event.clientX - input.x) <= 6 &&
    Math.abs(event.clientY - input.y) <= 6;

  const triggerClickAnimation = (clickX?: number, clickY?: number, note?: string) => {
    if (cursorMode === 'off') return;
    const cx = typeof clickX === 'number' ? clickX : cursorState.point.x;
    const cy = typeof clickY === 'number' ? clickY : cursorState.point.y;
    const currentDist = dist(cursorState.point, { x: cx, y: cy });
    expectedClick = { x: cx, y: cy, until: performance.now() + 450 };
    if (yieldedToUser || Date.now() < userInteractingUntil) return;
    hasInteracted = true;
    parked = false;
    autoHidden = false;
    cursorContainer.dataset.parked = 'false';
    setPhase();
    scrollIntent.reset();

    cursorState.visibilitySpring.value = 1;
    cursorState.visibilitySpring.target = 1;

    if (currentDist > 2) {
      cursorState.positionXSpring.target = cx;
      cursorState.positionYSpring.target = cy;
    } else {
      cursorState.point = { x: cx, y: cy };
      cursorState.positionXSpring.target = cx;
      cursorState.positionYSpring.target = cy;
    }
    renderCursor();
    startAnimationLoop();

    if (note) {
      showActionNote(note);
    } else showActivity();
    if (reducedMotion.matches) return;

    // 3D sculpted tip-to-tail depth press (replaces legacy click ripple)
    cursorContainer.classList.remove('is-pressing');
    void cursorContainer.offsetWidth;
    cursorContainer.classList.add('is-pressing');
    clearTimeout(pressResetTimer);
    pressResetTimer = window.setTimeout(() => {
      cursorContainer.classList.remove('is-pressing');
    }, 460);
    pointerAccent.animate?.(
      [
        { opacity: 0.38 },
        { opacity: 0.08, offset: 0.31 },
        { opacity: 0.44, offset: 0.68 },
        { opacity: 0.38 },
      ],
      { duration: 440 },
    );
    actionTooltip.animate?.(
      [
        { marginTop: '0px' },
        { marginTop: '2px', offset: 0.32 },
        { marginTop: '-0.6px', offset: 0.72 },
        { marginTop: '0px' },
      ],
      { duration: 440, easing: 'ease-in-out' },
    );
  };

  shadow.appendChild(overlay);

  let hasInteracted = false;
  const initialPoint: Point = {
    x: Math.round(window.innerWidth * 0.5),
    y: Math.round(window.innerHeight * 0.5),
  };

  const cursorState = initCursorState(initialPoint);
  cursorStateReady = true;

  let isRunningAnimation = false;
  let lastFrameTime = performance.now();
  let pendingMoveSequence: number | null = null;
  let userInteractingUntil = 0;
  let cursorMode: CursorMode = 'always';

  const hideCursorImmediate = () => {
    parked = false;
    autoHidden = true;
    cursorContainer.dataset.parked = 'false';
    setPhase();
    resetSpring(cursorState.visibilitySpring, 0);
    cursorState.motion = null;
    triggerArrivalCallback(pendingMoveSequence);
    pendingMoveSequence = null;
    cursorState.thinkStartedAt = null;
    cursorContainer.style.opacity = '0';
    cursorContainer.style.visibility = 'hidden';
    clearPeers();
    hideActionNote();
  };

  const triggerArrivalCallback = (seq: number | null) => {
    if (seq !== null) {
      chrome.runtime
        .sendMessage({
          type: 'AGENT_CURSOR_ARRIVED',
          moveSequence: seq,
        })
        .catch(() => {});
    }
  };

  const renderCursor = () => {
    const now = performance.now();
    let rotation = cursorState.rotation;

    // Thinking breathing wobble if idle
    if (cursorState.thinkStartedAt !== null) {
      const elapsedSec = (now - cursorState.thinkStartedAt) / 1000;
      if (elapsedSec < 1.41) {
        const envelope = Math.sin(Math.min(1, elapsedSec / 1.41) * Math.PI);
        const wave = Math.sin((elapsedSec / 0.66) * Math.PI * 2) * envelope;
        rotation += wave * 12.5;
      } else {
        cursorState.thinkStartedAt = null;
      }
    }

    const vis = clamp(cursorState.visibilitySpring.value, 0, 1);
    const scaleVis = 0.4 + 0.6 * vis;
    const blurPx = 5 * (1 - vis);
    const stretch = cursorState.stretchSpring.value;
    const scootStretch = clamp(cursorState.scootStretchSpring.value, 0, 1);
    const scootRot = cursorState.scootRotationSpring.value;

    // Position cursor root cleanly at tip coordinate (expressions stay upright)
    const rootX = Math.round((cursorState.point.x - TIP_ORIGIN_X) * 10) / 10;
    const rootY = Math.round((cursorState.point.y - TIP_ORIGIN_Y) * 10) / 10;
    cursorContainer.style.transform = `translate3d(${rootX}px, ${rootY}px, 0) scale(${scaleVis * CURSOR_BASE_SCALE})`;
    // Apply subtle motion tilt exclusively to the vector pointer inside the 3D stage
    const motionTilt = clamp(normAngle(rotation + 44 + scootRot) * 0.18, -14, 14);
    pointerTilt.style.transform = `rotate(${Math.round(motionTilt * 10) / 10}deg) scale(${stretch}, ${scootStretch})`;
    if (vis <= 0.001) {
      cursorContainer.style.opacity = '0';
      cursorContainer.style.visibility = 'hidden';
      return;
    }
    cursorContainer.style.visibility = 'visible';
    cursorContainer.style.opacity = `${vis}`;
    cursorContainer.style.filter = `blur(${Math.round(blurPx * 10) / 10}px)`;

    if (tooltipVisible) {
      updateTooltipPosition(1);
    }
  };

  const tick = (time: number) => {
    isRunningAnimation = false;
    if (document.hidden || overlay.dataset.suspended === 'true') return;
    const dt = Math.min(0.05, Math.max(DT_STEP, (time - lastFrameTime) / 1000));
    lastFrameTime = time;

    // Step all springs
    stepSpring(cursorState.visibilitySpring, dt);
    stepSpring(cursorState.stretchSpring, dt);
    stepSpring(cursorState.scootStretchSpring, dt);
    stepSpring(cursorState.scootRotationSpring, dt);

    const motion = cursorState.motion;
    let arrivedThisFrame = false;

    if (motion?.mode === 'scoot') {
      stepSpring(motion.progressSpring, dt);
      cursorState.positionXSpring.target = motion.end.x;
      cursorState.positionYSpring.target = motion.end.y;
      setAngleTarget(cursorState.scootAxisSpring, motion.axisRotation);
      setAngleTarget(cursorState.rotationSpring, normAngle(-44));

      const prg = motion.progressSpring.value;
      const sinArc = Math.sin(clamp(prg, 0, 1) * Math.PI);
      cursorState.stretchSpring.target = 1;
      cursorState.scootStretchSpring.target = 1 - sinArc * 0.15;
      cursorState.scootRotationSpring.target = motion.rotationTarget * sinArc;

      stepSpring(cursorState.positionXSpring, dt);
      stepSpring(cursorState.positionYSpring, dt);
      stepSpring(cursorState.rotationSpring, dt);
      stepSpring(cursorState.scootAxisSpring, dt);

      cursorState.point = {
        x: cursorState.positionXSpring.value,
        y: cursorState.positionYSpring.value,
      };
      cursorState.rotation = cursorState.rotationSpring.value;
      cursorState.scootAxisRotation = cursorState.scootAxisSpring.value;

      if (prg >= 0.99 && dist(cursorState.point, motion.end) <= 1.5) {
        cursorState.point = motion.end;
        resetSpring(cursorState.positionXSpring, motion.end.x);
        resetSpring(cursorState.positionYSpring, motion.end.y);
        cursorState.motion = null;
        cursorState.thinkStartedAt = time;
        arrivedThisFrame = true;
      } else if (prg >= 0.98) {
        cursorState.positionXSpring.target = motion.end.x;
        cursorState.positionYSpring.target = motion.end.y;
      }
    } else if (motion?.mode === 'bezier') {
      cursorState.scootStretchSpring.target = 1;
      cursorState.scootRotationSpring.target = 0;
      stepSpring(motion.progressSpring, dt);

      const prg = clamp(motion.progressSpring.value, 0, 1);
      const evalPt = evaluateBezierPath(motion.path, prg);
      const tangentDeg = tangentToDegrees(evalPt.tangent);

      cursorState.positionXSpring.target = evalPt.point.x;
      cursorState.positionYSpring.target = evalPt.point.y;
      setAngleTarget(cursorState.rotationSpring, tangentDeg);
      setAngleTarget(cursorState.scootAxisSpring, 0);

      const prevPt = { ...cursorState.point };
      stepSpring(cursorState.positionXSpring, dt);
      stepSpring(cursorState.positionYSpring, dt);
      stepSpring(cursorState.rotationSpring, dt);
      stepSpring(cursorState.scootAxisSpring, dt);

      cursorState.point = {
        x: cursorState.positionXSpring.value,
        y: cursorState.positionYSpring.value,
      };
      cursorState.rotation = cursorState.rotationSpring.value;
      cursorState.scootAxisRotation = cursorState.scootAxisSpring.value;

      const speed = dist(prevPt, cursorState.point) / dt;
      cursorState.stretchSpring.target = clamp(1 - speed / 5500, 0.65, 1);

      if (prg >= 0.985 && dist(cursorState.point, motion.path.end) <= 2.5) {
        cursorState.point = motion.path.end;
        resetSpring(cursorState.positionXSpring, motion.path.end.x);
        resetSpring(cursorState.positionYSpring, motion.path.end.y);
        resetSpring(cursorState.stretchSpring, 1);
        cursorState.motion = null;
        cursorState.thinkStartedAt = time;
        arrivedThisFrame = true;
      } else if (prg >= 0.98) {
        cursorState.positionXSpring.target = motion.path.end.x;
        cursorState.positionYSpring.target = motion.path.end.y;
      }
    } else {
      // Free spring settling
      stepSpring(cursorState.positionXSpring, dt);
      stepSpring(cursorState.positionYSpring, dt);
      stepSpring(cursorState.rotationSpring, dt);
      cursorState.point = {
        x: cursorState.positionXSpring.value,
        y: cursorState.positionYSpring.value,
      };
      cursorState.rotation = cursorState.rotationSpring.value;
    }

    renderCursor();

    if (arrivedThisFrame) {
      const seq = pendingMoveSequence;
      pendingMoveSequence = null;
      triggerArrivalCallback(seq);
      if (parked) {
        cursorState.thinkStartedAt = null;
        setAngleTarget(cursorState.rotationSpring, normAngle(-44));
        setPhase('idle');
      }
    }

    // Check if loop needs to keep ticking
    const isMoving = cursorState.motion !== null;
    const isBreathing = cursorState.thinkStartedAt !== null;
    const isSpringing =
      !isSpringSettled(cursorState.positionXSpring) ||
      !isSpringSettled(cursorState.positionYSpring) ||
      !isSpringSettled(cursorState.rotationSpring) ||
      !isSpringSettled(cursorState.stretchSpring) ||
      !isSpringSettled(cursorState.visibilitySpring);

    if (isMoving || isBreathing || isSpringing) {
      startAnimationLoop();
    }
  };

  const startAnimationLoop = () => {
    if (!isRunningAnimation && !document.hidden && overlay.dataset.suspended !== 'true') {
      if (performance.now() - lastFrameTime > 100)
        lastFrameTime = performance.now() - FRAME_DURATION;
      isRunningAnimation = true;
      requestAnimationFrame(tick);
    }
  };

  const moveTo = (
    targetX: number,
    targetY: number,
    moveSequence: number | null,
    immediate = false,
    actionNote?: string,
    fromX?: number,
    fromY?: number,
    standby = false,
    rapid = false,
  ) => {
    ensureOverlayMounted();
    if (cursorMode === 'off') {
      triggerArrivalCallback(moveSequence);
      return;
    }

    if (!standby && (yieldedToUser || Date.now() < userInteractingUntil)) {
      triggerArrivalCallback(moveSequence);
      return;
    }
    scrollIntent.reset();
    scrollIntent.sample(document.scrollingElement);
    parked = standby;
    autoHidden = false;
    cursorContainer.dataset.parked = standby ? 'true' : 'false';
    if (!standby || currentPhase !== 'idle') setPhase();
    if (pendingMoveSequence !== null && pendingMoveSequence !== moveSequence) {
      triggerArrivalCallback(pendingMoveSequence);
    }
    pendingMoveSequence = moveSequence;
    cursorState.visibilitySpring.target = 1;
    cursorState.thinkStartedAt = null;

    if (standby) hideActionNote();
    else if (actionNote) showActionNote(actionNote);
    else {
      if (tooltipVisible) hideActionNote(false);
      showActivity();
    }
    const target: Point = {
      x: clamp(targetX, 0, window.innerWidth),
      y: clamp(targetY, 0, window.innerHeight),
    };

    if (!hasInteracted) {
      hasInteracted = true;
      // If previous coordinate was supplied by background, resume from exact position
      if (typeof fromX === 'number' && typeof fromY === 'number') {
        cursorState.point = {
          x: clamp(fromX, 0, window.innerWidth),
          y: clamp(fromY, 0, window.innerHeight),
        };
        resetSpring(cursorState.positionXSpring, cursorState.point.x);
        resetSpring(cursorState.positionYSpring, cursorState.point.y);
        cursorState.visibilitySpring.value = 1;
        cursorState.visibilitySpring.target = 1;
      } else {
        // Natural entrance trajectory without teleportation:
        // Start smoothly from off-axis entry point with 0 opacity and glide in
        const entryX = target.x > window.innerWidth / 2 ? target.x - 70 : target.x + 70;
        const entryY = Math.min(window.innerHeight - 24, target.y + 55);
        cursorState.point = {
          x: clamp(entryX, 0, window.innerWidth),
          y: clamp(entryY, 0, window.innerHeight),
        };
        resetSpring(cursorState.positionXSpring, cursorState.point.x);
        resetSpring(cursorState.positionYSpring, cursorState.point.y);
        cursorState.visibilitySpring.value = 0;
        cursorState.visibilitySpring.target = 1;
      }
    }

    const distance = dist(cursorState.point, target);

    const catchingUp = rapid && cursorState.motion !== null && distance > 40;
    if (
      distance < 1.5 ||
      reducedMotion.matches ||
      (immediate && !standby) ||
      (catchingUp && !standby)
    ) {
      if (!reducedMotion.matches && distance > 28 && (immediate || catchingUp)) {
        spawnStreak(cursorState.point, target, primaryAgent.color);
      }
      resetSpring(cursorState.visibilitySpring, 1);
      cursorState.point = target;
      resetSpring(cursorState.positionXSpring, target.x);
      resetSpring(cursorState.positionYSpring, target.y);
      resetSpring(cursorState.stretchSpring, 1);
      cursorState.motion = null;
      renderCursor();
      if (standby) setPhase('idle');
      pendingMoveSequence = null;
      triggerArrivalCallback(moveSequence);
      return;
    }

    const path = buildArcCandidates(cursorState.point, target, {
      width: window.innerWidth,
      height: window.innerHeight,
    });
    cursorState.motion = {
      mode: 'bezier',
      path,
      progressSpring: createSpring(
        0,
        1,
        standby
          ? { dampingFraction: 1, response: clamp(distance / 2400, 0.28, 0.52) }
          : immediate
            ? { dampingFraction: 0.95, response: 0.055 }
            : { dampingFraction: 0.88, response: 0.13 },
      ),
    };

    startAnimationLoop();
  };

  const hideCursor = () => {
    if (cursorMode === 'always') return; // in always mode, remain visible at last interaction point
    autoHidden = true;
    cursorState.visibilitySpring.target = 0;
    cursorState.thinkStartedAt = null;
    for (const record of peerNodes.values()) record.node.style.opacity = '0';
    startAnimationLoop();
  };

  const dockCursor = () => {
    moveTo(
      Math.max(24, window.innerWidth - 118),
      Math.max(24, window.innerHeight - 48),
      null,
      false,
      undefined,
      undefined,
      undefined,
      true,
    );
  };

  const yieldCursor = () => {
    if (cursorMode === 'always') {
      if (!parked && hasInteracted) dockCursor();
      return;
    }
    if (cursorMode !== 'auto') return;
    yieldedToUser = true;
    clearPeers();
    userInteractingUntil = Date.now() + 900;
    setPhase();
    scrollIntent.reset();
    hideCursor();
    hideActionNote();
  };

  const onPointerDown = (event: MouseEvent) => {
    if (!event.isTrusted || cursorMode === 'off') return;
    if (matchesInput(event, expectedClick)) {
      expectedClick = undefined;
      return;
    }
    if (cursorMode === 'always') {
      if (event.button === 0 && event.clientX >= document.documentElement.clientWidth) {
        recordScrollIntent(event);
      }
      return;
    }
    yieldCursor();
  };
  const recordScrollIntent = (event: Event) => {
    if (!event.isTrusted || !hasInteracted || parked || cursorMode === 'off') return;
    if (event instanceof WheelEvent && (event.ctrlKey || matchesInput(event, expectedWheel))) {
      scrollIntent.reset();
      return;
    }
    if (event instanceof KeyboardEvent) {
      if (
        activeOperations ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        !['PageDown', 'PageUp', 'Home', 'End', ' ', 'ArrowDown', 'ArrowUp'].includes(event.key)
      )
        return;
      const origin = event.composedPath()[0];
      if (
        origin instanceof HTMLElement &&
        (origin.isContentEditable || origin.matches('input,textarea,select,[role="textbox"]'))
      )
        return;
    }
    scrollIntent.arm(
      event.composedPath(),
      document.scrollingElement,
      performance.now(),
      event instanceof WheelEvent,
      event instanceof WheelEvent
        ? event.deltaY *
            (event.deltaMode === WheelEvent.DOM_DELTA_PAGE
              ? window.innerHeight
              : event.deltaMode === WheelEvent.DOM_DELTA_LINE
                ? 16
                : 1)
        : undefined,
    );
  };
  const capture = { passive: true, capture: true };
  window.addEventListener('mousedown', onPointerDown, capture);
  window.addEventListener('keydown', recordScrollIntent, capture);
  window.addEventListener('wheel', recordScrollIntent, capture);
  window.addEventListener('touchmove', recordScrollIntent, capture);
  window.addEventListener(
    'scroll',
    (event) => {
      if (!event.isTrusted) return;
      const target = event.target === document ? document.scrollingElement : event.target;
      if (!(target instanceof Element)) return;
      if (parked || !hasInteracted || cursorMode === 'off') {
        scrollIntent.sample(target);
        return;
      }
      if (scrollIntent.reached(target, cursorMode, performance.now(), window.innerHeight))
        yieldCursor();
    },
    capture,
  );
  window.addEventListener(
    'resize',
    () => {
      if (parked) dockCursor();
      else if (tooltipVisible) updateTooltipPosition();
    },
    { passive: true },
  );

  const applyPreferences = (mode: unknown, language: unknown) => {
    if (language !== undefined) {
      chinese =
        language === 'zh-CN' ||
        (language !== 'en' && navigator.language?.toLowerCase().startsWith('zh'));
      if (currentPhase) {
        tooltipText.textContent = phaseLabels[currentPhase][chinese ? 1 : 0];
      }
    }
    if (mode === undefined || mode === cursorMode) return;
    cursorMode = mode === 'off' || mode === 'auto' ? mode : 'always';
    scrollIntent.reset();
    userInteractingUntil = 0;
    yieldedToUser = false;
    if (cursorMode === 'off' || (cursorMode === 'auto' && parked)) hideCursorImmediate();
    else if (cursorMode === 'always' && hasInteracted) dockCursor();
  };
  try {
    let modeChanged = false;
    let languageChanged = false;
    chrome.storage.local.get(['agentCursorMode', 'uiLanguage'], (data) => {
      applyPreferences(
        modeChanged ? undefined : data?.agentCursorMode,
        languageChanged ? undefined : data?.uiLanguage,
      );
    });
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      if (changes.agentCursorMode) modeChanged = true;
      if (changes.uiLanguage) languageChanged = true;
      applyPreferences(
        changes.agentCursorMode ? (changes.agentCursorMode.newValue ?? 'always') : undefined,
        changes.uiLanguage ? (changes.uiLanguage.newValue ?? 'auto') : undefined,
      );
    });
  } catch {}

  let activeInterventionCleanup: ((cancelReason?: 'cancelled' | 'preempted') => void) | null = null;
  let interventionId: string | undefined;

  // Message listener for Background commands
  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!_sender || _sender.id !== chrome.runtime.id) return false;
    if (!message || typeof message !== 'object') return false;

    if (message.type === 'AGENT_CURSOR_FOCUS') {
      tabIsActive = message.active === true;
      syncVisibility();
      sendResponse({ ok: true });
      return false;
    }

    if (message.type === 'HUMAN_INTERVENTION_REQUEST') {
      if (activeInterventionCleanup) {
        try {
          activeInterventionCleanup('preempted');
        } catch {}
        activeInterventionCleanup = null;
      }
      const { reason } = message;
      interventionId = message.requestId;
      yieldedToUser = false;
      userInteractingUntil = 0;
      autoHidden = false;
      // Move virtual cursor smoothly to standby corner
      moveTo(window.innerWidth - 120, 68, null, false);
      setPhase('waiting', 0, { handoffReason: 'confirm' });

      const existingBanner = shadow.getElementById('codex-human-intervention-banner');
      if (existingBanner) existingBanner.remove();

      const banner = document.createElement('div');
      banner.id = 'codex-human-intervention-banner';
      banner.style.cssText = [
        'position: fixed',
        'top: 24px',
        'left: 50%',
        'transform: translateX(-50%)',
        'z-index: 2147483647',
        'background: rgba(15, 23, 42, 0.92)',
        'backdrop-filter: blur(16px)',
        '-webkit-backdrop-filter: blur(16px)',
        'border: 1px solid rgba(51, 156, 255, 0.5)',
        'border-radius: 9999px',
        'box-shadow: 0 12px 40px rgba(0, 0, 0, 0.6), 0 0 24px rgba(51, 156, 255, 0.35)',
        'color: #ffffff',
        'padding: 10px 22px',
        'font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
        'font-size: 14px',
        'line-height: 20px',
        'display: flex',
        'align-items: center',
        'gap: 12px',
        'max-width: calc(100vw - 24px)',
        'box-sizing: border-box',
        'pointer-events: auto',
        'user-select: none',
        'animation: codexSlideIn 0.35s cubic-bezier(0.16, 1, 0.3, 1)',
      ].join('; ');

      const style = document.createElement('style');
      style.textContent = `
        @keyframes codexSlideIn {
          from { opacity: 0; transform: translate(-50%, -20px) scale(0.96); }
          to { opacity: 1; transform: translate(-50%, 0) scale(1); }
        }
        @keyframes codexPulse {
          0% { transform: scale(0.95); box-shadow: 0 0 0 0 rgba(51, 156, 255, 0.7); }
          70% { transform: scale(1); box-shadow: 0 0 0 8px rgba(51, 156, 255, 0); }
          100% { transform: scale(0.95); box-shadow: 0 0 0 0 rgba(51, 156, 255, 0); }
        }
      `;
      banner.appendChild(style);

      const pulseDot = document.createElement('div');
      pulseDot.style.cssText =
        'width: 10px; height: 10px; border-radius: 50%; background: #339cff; animation: codexPulse 1.8s infinite; flex-shrink: 0;';
      banner.appendChild(pulseDot);

      const textContainer = document.createElement('div');
      textContainer.style.cssText =
        'font-weight: 500; max-width: 480px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;';
      const labelSpan = document.createElement('span');
      labelSpan.style.cssText = 'color: #93c5fd; font-weight: 600;';
      labelSpan.textContent = chinese ? '需要你接手 · ' : 'Your help is needed · ';
      textContainer.appendChild(labelSpan);
      textContainer.appendChild(document.createTextNode(reason));
      banner.appendChild(textContainer);

      const continueBtn = document.createElement('button');
      continueBtn.id = 'codex-btn-continue';
      continueBtn.style.cssText = [
        'background: #339cff',
        'color: #ffffff',
        'border: none',
        'padding: 6px 14px',
        'border-radius: 9999px',
        'font-size: 12px',
        'font-weight: 600',
        'cursor: pointer',
        'transition: background-color 0.2s, transform 0.2s',
        'white-space: nowrap',
      ].join('; ');
      continueBtn.textContent = chinese ? '已完成，请检查' : 'Done, check page';
      const cancelBtn = document.createElement('button');
      cancelBtn.id = 'codex-btn-cancel';
      cancelBtn.style.cssText =
        'background: transparent; color: #e2e8f0; border: 0; padding: 6px; cursor: pointer; white-space: nowrap';
      cancelBtn.textContent = chinese ? '取消' : 'Cancel';
      banner.append(cancelBtn, continueBtn);

      shadow.appendChild(banner);

      let responded = false;
      const respondOnce = (payload: Record<string, unknown>) => {
        if (responded) return;
        responded = true;
        try {
          sendResponse(payload);
        } catch {}
      };

      const cleanup = (cancelReason?: 'cancelled' | 'preempted' | 'navigation' | 'timeout') => {
        window.clearTimeout(deadline);
        continueBtn.removeEventListener('click', onDone);
        cancelBtn.removeEventListener('click', onCancel);
        window.removeEventListener('keydown', onKey);
        window.removeEventListener('pagehide', onPageHide);
        if (activeInterventionCleanup === cleanup) {
          interventionId = undefined;
          setPhase();
          activeInterventionCleanup = null;
        }
        if (banner && banner.parentNode) {
          if (cancelReason === 'preempted' || cancelReason === 'navigation') {
            banner.remove();
          } else {
            banner.style.transition = 'opacity 0.25s, transform 0.25s';
            banner.style.opacity = '0';
            banner.style.transform = 'translate(-50%, -15px) scale(0.95)';
            setTimeout(() => banner?.remove(), 260);
          }
        }
        if (cancelReason) {
          respondOnce({ ok: false, cancelled: true, reason: cancelReason });
        }
      };
      activeInterventionCleanup = cleanup;

      const onDone = (event: MouseEvent) => {
        if (!event.isTrusted) return;
        cleanup();
        respondOnce({ ok: true, action: 'completed_by_user' });
      };

      const onCancel = () => cleanup('cancelled');
      const onPageHide = () => cleanup('navigation');
      const onKey = (event: KeyboardEvent) => {
        if (event.key === 'Escape' && !event.isComposing && !event.defaultPrevented) onCancel();
      };
      const deadline = window.setTimeout(() => cleanup('timeout'), message.timeoutMs || 60000);
      window.addEventListener('pagehide', onPageHide, { once: true });
      cancelBtn.addEventListener('click', onCancel);
      continueBtn.addEventListener('click', onDone);
      window.addEventListener('keydown', onKey);
      return true;
    }

    if (message.type === 'HUMAN_INTERVENTION_CANCEL') {
      if (message.requestId && message.requestId !== interventionId) {
        sendResponse({ ok: false });
        return false;
      }
      if (activeInterventionCleanup) {
        try {
          activeInterventionCleanup('cancelled');
        } catch {}
        activeInterventionCleanup = null;
      } else {
        const banner = shadow.getElementById('codex-human-intervention-banner');
        if (banner) banner.remove();
      }
      sendResponse({ ok: true });
      return false;
    }

    if (message.type === 'AGENT_CURSOR_MOVE') {
      const { x, y, moveSequence, immediate, rapid, actionNote, fromX, fromY } = message;
      syncPrimaryBrand(message);
      syncPeerCursors(message.peers);
      expectedWheel = message.wheel === true ? { x, y, until: performance.now() + 850 } : undefined;
      moveTo(
        x,
        y,
        typeof moveSequence === 'number' ? moveSequence : null,
        immediate === true,
        actionNote,
        fromX,
        fromY,
        false,
        rapid === true,
      );
      sendResponse({ ok: true });
      return false;
    }

    if (message.type === 'AGENT_CURSOR_CLICK') {
      syncPrimaryBrand(message);
      syncPeerCursors(message.peers);
      triggerClickAnimation(message.x, message.y, message.actionNote);
      sendResponse({ ok: true });
      return false;
    }

    if (message.type === 'AGENT_CURSOR_SET_NOTE') {
      if (message.note && !yieldedToUser && Date.now() >= userInteractingUntil && !parked) {
        showActionNote(message.note, message.durationMs ?? 2600);
      } else {
        hideActionNote();
      }
      sendResponse({ ok: true });
      return false;
    }

    if (message.type === 'AGENT_CURSOR_HIDE') {
      if (message.force) hideCursorImmediate();
      else if (cursorMode !== 'always') {
        hideCursor();
        hideActionNote();
      }
      sendResponse({ ok: true });
      return false;
    }

    if (message.type === 'AGENT_CURSOR_STATE') {
      const cursor = message.state?.cursor;
      if (cursor && typeof cursor.x === 'number' && typeof cursor.y === 'number') {
        moveTo(cursor.x, cursor.y, cursor.moveSequence ?? null, cursor.animateMovement === false);
      } else if (message.state?.isVisible === false) {
        hideCursor();
      }
      sendResponse({ ok: true });
      return false;
    }

    const canShowPhase =
      (!parked || !cursorState.motion) &&
      !yieldedToUser &&
      Date.now() >= userInteractingUntil &&
      !activeInterventionCleanup &&
      cursorMode !== 'off';
    if (message.type === 'AGENT_PHASE') {
      const replacement =
        message.phase === 'done'
          ? (message.replacement as PeerCursorRecord | undefined)
          : undefined;
      const phase = replacement?.phase ?? message.phase;
      const handoffReason = (replacement?.handoffReason ?? message.handoffReason) as
        AgentHandoffReason | undefined;
      const handoff =
        isHandoffPhase(phase, handoffReason) && !activeInterventionCleanup && cursorMode !== 'off';
      if (handoff) {
        yieldedToUser = false;
        userInteractingUntil = 0;
        if (message.role === 'secondary') autoHidden = false;
      }
      if (message.role === 'secondary' && message.agentId !== primaryAgent.agentId) {
        const peers = Array.isArray(message.peers) ? message.peers : [];
        syncPeerCursors(
          phase === 'done'
            ? peers
            : [
                ...peers,
                {
                  agentId: message.agentId,
                  label: message.agentLabel,
                  color: message.agentColor,
                  phase,
                  handoffReason,
                  retryKey: message.retryKey,
                },
              ],
        );
        sendResponse({ ok: true });
        return false;
      }
      syncPrimaryBrand(
        replacement
          ? {
              agentId: replacement.agentId,
              agentLabel: replacement.label,
              agentColor: replacement.color,
            }
          : message,
      );
      syncPeerCursors(message.peers);
      if (
        (canShowPhase || handoff) &&
        !activeOperations &&
        phase !== 'idle' &&
        !(tooltipVisible && currentPhase === 'error' && phase === 'thinking') &&
        typeof phase === 'string' &&
        Object.hasOwn(phaseLabels, phase)
      ) {
        const nextPhase = phase as Phase;
        if (autoHidden && cursorMode === 'auto' && !handoff) {
          sendResponse({ ok: true });
          return false;
        }
        if (
          (handoff || (!hasInteracted && phase !== 'done')) &&
          (autoHidden || cursorState.visibilitySpring.value < 0.2)
        ) {
          autoHidden = false;
          parked = false;
          cursorContainer.dataset.parked = 'false';
          hasInteracted = true;
          const wakeX = Math.max(24, window.innerWidth - 138);
          const wakeY = Math.max(24, window.innerHeight - 86);
          cursorState.point = { x: wakeX, y: wakeY };
          resetSpring(cursorState.positionXSpring, wakeX);
          resetSpring(cursorState.positionYSpring, wakeY);
          cursorState.visibilitySpring.target = 1;
          startAnimationLoop();
        }
        setPhase(
          nextPhase,
          nextPhase === 'thinking'
            ? 16000
            : nextPhase === 'waiting' || nextPhase === 'question'
              ? 30000
              : nextPhase === 'retrying'
                ? 6000
                : nextPhase === 'done'
                  ? 1500
                  : 4500,
          {
            handoffReason,
            retryKey:
              replacement?.retryKey ??
              (typeof message.retryKey === 'string' ? message.retryKey : undefined),
          },
        );
      }
      sendResponse({ ok: true });
      return false;
    }

    if (message.type === 'AGENT_ACTIVITY_START') {
      syncPrimaryBrand(message);
      syncPeerCursors(message.peers);
      beginOperation();
      if (canShowPhase && !(autoHidden && cursorMode === 'auto')) {
        if (!hasInteracted && message.phase === 'reading')
          moveTo(window.innerWidth - 138, 86, null, false);
        setPhase(
          message.phase === 'reading'
            ? 'reading'
            : message.phase === 'waiting'
              ? 'waiting'
              : 'acting',
          15000,
        );
      }
      sendResponse({ ok: true });
      return false;
    }

    if (message.type === 'AGENT_ACTIVITY_PULSE') {
      syncPrimaryBrand(message);
      syncPeerCursors(message.peers);
      showActivity(typeof message.durationMs === 'number' ? message.durationMs : 2200);
      if (
        !activeOperations &&
        canShowPhase &&
        message.phase &&
        !(autoHidden && cursorMode === 'auto')
      ) {
        setPhase(message.phase === 'reading' ? 'reading' : 'acting', 1500);
      }
      sendResponse({ ok: true });
      return false;
    }

    if (message.type === 'AGENT_ACTIVITY_END') {
      endOperation(typeof message.tailMs === 'number' ? message.tailMs : 650);
      if (message.role === 'secondary' && message.agentId !== primaryAgent.agentId) {
        syncPeerCursors([
          ...(message.peers ?? []),
          {
            agentId: message.agentId,
            label: message.agentLabel,
            color: message.agentColor,
            phase: message.failed ? 'error' : 'done',
          },
        ]);
        sendResponse({ ok: true });
        return false;
      }
      syncPrimaryBrand(message);
      syncPeerCursors(message.peers);
      if (!activeOperations && canShowPhase && !(autoHidden && cursorMode === 'auto')) {
        if (message.failed) setPhase('error', 3500);
        else if (tooltipVisible && currentPhase && currentPhase !== 'idle') {
          clearTimeout(phaseTimer);
          phaseTimer = window.setTimeout(() => setPhase(parked ? 'idle' : undefined), 700);
        }
      }
      sendResponse({ ok: true });
      return false;
    }

    return false;
  });

  // Explicitly initialize cursor into hidden state on initial page load
  renderCursor();
}
