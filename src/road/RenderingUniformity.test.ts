import { describe, expect, it } from 'vitest';
import type { BeatMap } from '@src/audio/BeatMap';
import { drawKeiTruck } from '@src/entities/TrafficAndProps';
import { ENVIRONMENT_ARCHETYPES } from './EnvironmentArchetypes';
import { HorizonAssembler, STREAMING_RING_MASK } from './HorizonAssembler';
import { PALETTE_AKIBA_NIGHT, PALETTE_NIGHT_FUNK } from './palette';
import { ALL_PROP_KINDS, PROP_REGISTRY } from './PropRegistry';
import { RoadRenderer, type RoadView } from './RoadRenderer';
import { createPoint, type RoadSegment, type Track } from './RoadSegment';
import { drawProp } from './RoadsideProps';
import { compileSongBlueprint } from './SongBlueprint';
import {
  generateSongRoad,
  MIN_CHEVRON_SPACING_HARD_SEGS,
} from './SongRoadGenerator';

interface RecordedRect {
  x: number;
  y: number;
  w: number;
  h: number;
  fillStyle: string;
}

function createTrackingCtx(recordDetails = true) {
  const rects: RecordedRect[] = [];
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let maxAbsCoord = 0;
  let hasNonFinite = false;
  let tx = 0;
  let ty = 0;
  const stack: Array<{ tx: number; ty: number }> = [];

  const recordPt = (x: number, y: number) => {
    const px = x + tx;
    const py = y + ty;
    if (!Number.isFinite(px) || !Number.isFinite(py)) {
      hasNonFinite = true;
      return;
    }
    const ax = Math.abs(px);
    const ay = Math.abs(py);
    if (ax > maxAbsCoord) maxAbsCoord = ax;
    if (ay > maxAbsCoord) maxAbsCoord = ay;
    if (recordDetails) {
      if (px < minX) minX = px;
      if (px > maxX) maxX = px;
      if (py < minY) minY = py;
      if (py > maxY) maxY = py;
    }
  };

  const noop = () => {};
  const ctx = {
    canvas: { width: 640, height: 360 },
    fillStyle: '#000',
    strokeStyle: '#000',
    lineWidth: 1,
    globalAlpha: 1,
    save: () => {
      stack.push({ tx, ty });
    },
    restore: () => {
      const top = stack.pop();
      if (top) {
        tx = top.tx;
        ty = top.ty;
      }
    },
    translate: (dx: number, dy: number) => {
      tx += dx;
      ty += dy;
    },
    rotate: noop,
    beginPath: noop,
    closePath: noop,
    clip: noop,
    moveTo: (x: number, y: number) => recordPt(x, y),
    lineTo: (x: number, y: number) => recordPt(x, y),
    quadraticCurveTo: (cpx: number, cpy: number, x: number, y: number) => {
      recordPt(cpx, cpy);
      recordPt(x, y);
    },
    arc: (x: number, y: number, r: number) => {
      recordPt(x - r, y - r);
      recordPt(x + r, y + r);
    },
    fill: noop,
    stroke: noop,
    fillRect: (x: number, y: number, w: number, h: number) => {
      const px = x + tx;
      const py = y + ty;
      if (recordDetails) {
        rects.push({ x: px, y: py, w, h, fillStyle: String(ctx.fillStyle) });
      }
      recordPt(x, y);
      recordPt(x + w, y + h);
    },
    createLinearGradient: () => ({ addColorStop: noop }),
  } as unknown as CanvasRenderingContext2D;

  return {
    ctx,
    rects,
    resetBounds: () => {
      rects.length = 0;
      minX = Infinity;
      maxX = -Infinity;
      minY = Infinity;
      maxY = -Infinity;
      maxAbsCoord = 0;
      hasNonFinite = false;
    },
    getBounds: () => ({
      minX,
      maxX,
      minY,
      maxY,
      maxAbsCoord,
      hasNonFinite,
      width: maxX - minX,
      height: maxY - minY,
    }),
  };
}

function createFastBpmBeatMap(bpm: number): BeatMap {
  const barCount = 32;
  const sections: BeatMap['sections'] = [
    { startBar: 0, bars: 8, role: 'intro' },
    { startBar: 8, bars: 8, role: 'build' },
    { startBar: 16, bars: 8, role: 'drop' },
    { startBar: 24, bars: 8, role: 'outro' },
  ];
  return {
    version: 1,
    contentHash: `test-fast-bpm-${bpm}`,
    title: 'Fast BPM Test',
    artist: 'Test',
    bpm,
    beatsPerBar: 4,
    firstBeatOffsetSec: 0,
    durationSec: (barCount * 4 * 60) / bpm,
    sections,
    barEnergy: new Array<number>(barCount).fill(0.85),
    confidence: { tempo: 0.95, downbeat: 0.95, tempoStable: true },
    source: 'manual',
  };
}

describe('Rendering Uniformity & Regression Invariants', () => {
  it('grows silhouette bounds smoothly across ppu sweep [0.004, 0.06] for all PropKinds and drawKeiTruck', () => {
    const tracker = createTrackingCtx();
    const concreteProps = ALL_PROP_KINDS.filter((k) => k !== 'tree');

    for (const kind of concreteProps) {
      let prevW = -1;
      let prevH = -1;
      for (let step = 0; step <= 26; step++) {
        const ppu = 0.004 + step * 0.002;
        tracker.resetBounds();
        drawProp(tracker.ctx, kind, 320, 260, ppu, 1, 0, 0.5, 0, Infinity, 0);
        const b = tracker.getBounds();
        expect(Number.isFinite(b.width)).toBe(true);
        expect(Number.isFinite(b.height)).toBe(true);
        expect(b.width).toBeGreaterThan(0);
        expect(b.height).toBeGreaterThan(0);
        if (prevW > 0) {
          // No abrupt >1.8x + 8px silhouette jump across a tiny 0.002 ppu increment
          expect(b.width).toBeLessThanOrEqual(prevW * 1.8 + 8);
          expect(b.height).toBeLessThanOrEqual(prevH * 1.8 + 8);
        }
        prevW = b.width;
        prevH = b.height;
      }
    }

    // Kei truck progressive sweep (including legacy w=16 and w=28 cutoffs)
    let prevTruckW = -1;
    let prevTruckH = -1;
    for (let step = 0; step <= 26; step++) {
      const ppu = 0.004 + step * 0.002;
      tracker.resetBounds();
      drawKeiTruck(tracker.ctx, 320, 260, ppu, 0, 0, false, 0);
      const b = tracker.getBounds();
      expect(b.width).toBeGreaterThan(0);
      expect(b.height).toBeGreaterThan(0);
      if (prevTruckW > 0) {
        expect(b.width).toBeLessThanOrEqual(prevTruckW * 1.8 + 6);
        expect(b.height).toBeLessThanOrEqual(prevTruckH * 1.8 + 6);
      }
      prevTruckW = b.width;
      prevTruckH = b.height;
    }
  });

  it('keeps all non-overhead roadside props (including VMS support poles) clear of the drivable road at their minimum archetype offset', () => {
    const tracker = createTrackingCtx();
    const ppu = 0.025;
    const roadHalfWidthWorld = 2000;
    const roadHalfWidthPx = roadHalfWidthWorld * ppu;
    const centerX = 320;
    const groundY = 260;

    for (const arch of Object.values(ENVIRONMENT_ARCHETYPES)) {
      const allRules = [...arch.bandARules, ...arch.bandBRules, ...arch.bandCRules, ...arch.bandDRules];
      for (const rule of allRules) {
        const spec = PROP_REGISTRY[rule.kind];
        if (spec.isOverhead || rule.offset === undefined || rule.offset <= 0) continue;

        const minOffset = Math.max(1.0, rule.offset - (rule.jitter?.lateral ?? 0));
        const propScreenX = centerX + roadHalfWidthPx * minOffset;
        tracker.resetBounds();
        drawProp(tracker.ctx, rule.kind, propScreenX, groundY, ppu, 1, 0, 0, 0, Infinity, 0);

        // Inspect all ground-contacting elements (bottom 25% of prop height above groundY)
        const groundThresholdY = groundY - Math.max(8, spec.worldHeight * ppu * 0.2);
        for (const r of tracker.rects) {
          const touchesGround = r.y + r.h >= groundThresholdY && r.y <= groundY + 4;
          if (!touchesGround) continue;
          // Grounded support poles / trunks / bases must stay outside the asphalt surface
          expect(r.x).toBeGreaterThanOrEqual(centerX + roadHalfWidthPx - 1);
        }
      }
    }
  });

  it('enforces minimum curve chevron spacing on fast-BPM tracks in both SongRoadGenerator and HorizonAssembler', () => {
    const fastMap = createFastBpmBeatMap(168);

    // 1. Static SongRoadGenerator
    const staticRoad = generateSongRoad(fastMap, { seed: 'arcadia-fast-bpm', stageId: 'night' });
    let lastLeftChevron = -999;
    let lastRightChevron = -999;
    for (let i = 0; i < staticRoad.segments.length; i++) {
      for (const sp of staticRoad.segments[i]!.sprites) {
        if (sp.kind !== 'chevron') continue;
        if (sp.offset < 0) {
          expect(i - lastLeftChevron).toBeGreaterThanOrEqual(MIN_CHEVRON_SPACING_HARD_SEGS);
          lastLeftChevron = i;
        } else {
          expect(i - lastRightChevron).toBeGreaterThanOrEqual(MIN_CHEVRON_SPACING_HARD_SEGS);
          lastRightChevron = i;
        }
      }
    }

    // 2. Streaming HorizonAssembler
    const bp = compileSongBlueprint(fastMap, { seed: 'arcadia-fast-bpm', stageId: 'night' });
    const asm = new HorizonAssembler(bp);
    const dt = 1 / 60;
    const barDur = (4 * 60) / fastMap.bpm;
    let lastStreamLeft = -999;
    let lastStreamRight = -999;
    let pos = 0;
    for (let step = 0; step < 600; step++) {
      const audioBar = (step * dt) / barDur;
      pos += bp.referenceSpeed * dt;
      asm.advance(pos, audioBar, bp.referenceSpeed, 220, dt);
      for (let abs = asm.track.tailAbsSeg; abs < asm.track.headAbsSeg; abs++) {
        const seg = asm.track.segments[abs & STREAMING_RING_MASK]!;
        for (const sp of seg.sprites) {
          if (sp.kind !== 'chevron') continue;
          if (sp.offset < 0 && abs > lastStreamLeft) {
            if (lastStreamLeft >= 0) {
              expect(abs - lastStreamLeft).toBeGreaterThanOrEqual(MIN_CHEVRON_SPACING_HARD_SEGS);
            }
            lastStreamLeft = abs;
          } else if (sp.offset > 0 && abs > lastStreamRight) {
            if (lastStreamRight >= 0) {
              expect(abs - lastStreamRight).toBeGreaterThanOrEqual(MIN_CHEVRON_SPACING_HARD_SEGS);
            }
            lastStreamRight = abs;
          }
        }
      }
    }
  });

  it('renders bridge and viaduct guardrail reflector lights continuously from horizon to foreground with no w1=24 jump', () => {
    const renderer = new RoadRenderer();
    const tracker = createTrackingCtx();

    for (const env of ['bridge', 'viaduct'] as const) {
      const segs: RoadSegment[] = [];
      for (let i = 0; i < 200; i++) {
        segs.push({
          index: i,
          p1: createPoint(0, i * 200),
          p2: createPoint(0, (i + 1) * 200),
          curve: 0,
          stripe: i % 3 === 0 ? 0 : 1,
          sprites: [],
          fog: 1,
          env,
        });
      }
      const track: Track = {
        segments: segs,
        segmentLength: 200,
        length: segs.length * 200,
      };
      const view: RoadView = {
        position: 0,
        playerX: 0,
        cameraHeight: 1000,
        cameraDepth: 0.84,
        roadWidth: 2000,
        drawDistance: 180,
        fogDensity: 2,
        width: 640,
        height: 360,
      };

      tracker.resetBounds();
      const palette = env === 'bridge' ? PALETTE_NIGHT_FUNK : PALETTE_AKIBA_NIGHT;
      renderer.render(tracker.ctx, track, view, palette);

      // Reflector lights are small square rects (1..4 px) drawn across a wide span of Y positions from horizon to bottom
      const reflectorRects = tracker.rects.filter(
        (r) => r.w >= 1 && r.w <= 4 && r.h === r.w && r.y > 175 && r.y < 360,
      );
      expect(reflectorRects.length).toBeGreaterThan(20);
      const minReflY = Math.min(...reflectorRects.map((r) => r.y));
      const maxReflY = Math.max(...reflectorRects.map((r) => r.y));
      // Must start well above mid-field (horizon ~180px) and reach foreground (>240px)
      expect(minReflY).toBeLessThan(205);
      expect(maxReflY).toBeGreaterThan(240);
    }
  });

  it('keeps pylon wires and suspension bridge cables finite when nearest segments cross cameraDepth', () => {
    const renderer = new RoadRenderer();
    const tracker = createTrackingCtx(false);

    const segs: RoadSegment[] = [];
    for (let i = 0; i < 120; i++) {
      const sprites: RoadSegment['sprites'] = [];
      if (i % 12 === 4) {
        sprites.push({ kind: 'pylon', offset: 4.5, variant: 0, chainId: 1 });
      }
      if (i === 10 || i === 50) {
        sprites.push({ kind: 'suspension-tower', offset: 0, variant: 0 });
      }
      segs.push({
        index: i,
        p1: createPoint(0, i * 200),
        p2: createPoint(0, (i + 1) * 200),
        curve: 1.5,
        stripe: i % 3 === 0 ? 0 : 1,
        sprites,
        fog: 1,
        env: 'bridge',
      });
    }
    const track: Track = {
      segments: segs,
      segmentLength: 200,
      length: segs.length * 200,
    };

    // Sweep position right across pylon (seg 4 -> z=800) and suspension tower (seg 10 -> z=2000)
    for (let pos = 550; pos <= 2050; pos += 40) {
      tracker.resetBounds();
      const view: RoadView = {
        position: pos,
        playerX: 0,
        cameraHeight: 1000,
        cameraDepth: 0.84,
        roadWidth: 2000,
        drawDistance: 100,
        fogDensity: 2,
        width: 640,
        height: 360,
      };
      renderer.render(tracker.ctx, track, view, PALETTE_NIGHT_FUNK);
      const b = tracker.getBounds();
      expect(b.hasNonFinite).toBe(false);
      expect(b.maxAbsCoord).toBeLessThan(25000);
    }
  });
});
