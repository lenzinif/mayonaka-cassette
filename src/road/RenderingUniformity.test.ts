import { describe, expect, it } from 'vitest';
import type { BeatMap } from '@src/audio/BeatMap';
import { drawKeiTruck } from '@src/entities/TrafficAndProps';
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
  MIN_CHEVRON_SPACING_MED_SEGS,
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
  const strokeCoords: Array<{ x: number; y: number }> = [];
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let maxAbsCoord = 0;
  let hasNonFinite = false;
  let tx = 0;
  let ty = 0;
  const stack: Array<{ tx: number; ty: number }> = [];

  const recordPt = (x: number, y: number, isStroke = false) => {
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
    if (isStroke) {
      strokeCoords.push({ x: px, y: py });
    }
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
    moveTo: (x: number, y: number) => recordPt(x, y, true),
    lineTo: (x: number, y: number) => recordPt(x, y, true),
    quadraticCurveTo: (cpx: number, cpy: number, x: number, y: number) => {
      recordPt(cpx, cpy, true);
      recordPt(x, y, true);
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
    strokeCoords,
    resetBounds: () => {
      rects.length = 0;
      strokeCoords.length = 0;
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

function createFastBpmBeatMap(bpm: number, barCount = 32, energy = 0.85): BeatMap {
  const q = Math.floor(barCount / 4);
  const sections: BeatMap['sections'] = [
    { startBar: 0, bars: q, role: 'intro' },
    { startBar: q, bars: q, role: 'build' },
    { startBar: q * 2, bars: q, role: 'drop' },
    { startBar: q * 3, bars: barCount - q * 3, role: 'outro' },
  ];
  return {
    version: 1,
    contentHash: `test-bpm-${bpm}-${barCount}-${energy}`,
    title: 'Uniformity Test Track',
    artist: 'Test',
    bpm,
    beatsPerBar: 4,
    firstBeatOffsetSec: 0,
    durationSec: (barCount * 4 * 60) / bpm,
    sections,
    barEnergy: new Array<number>(barCount).fill(energy),
    confidence: { tempo: 0.95, downbeat: 0.95, tempoStable: true },
    source: 'manual',
  };
}

describe('Rendering Uniformity & Regression Invariants', () => {
  it('grows silhouette bounds smoothly across ppu sweep [0.004, 0.06] for all PropKinds, variants, sides, and drawKeiTruck', () => {
    const tracker = createTrackingCtx(true);
    const concreteProps = ALL_PROP_KINDS.filter((k) => k !== 'tree');

    for (const kind of concreteProps) {
      for (const variant of [0, 1, 2]) {
        for (const side of [-1, 1]) {
          let prevW = -1;
          let prevH = -1;
          for (let step = 0; step <= 26; step++) {
            const ppu = 0.004 + step * 0.002;
            tracker.resetBounds();
            drawProp(tracker.ctx, kind, 320, 260, ppu, side, variant, 0.5, 0, Infinity, 0);
            const b = tracker.getBounds();
            expect(Number.isFinite(b.width)).toBe(true);
            expect(Number.isFinite(b.height)).toBe(true);
            expect(b.width).toBeGreaterThan(0);
            expect(b.height).toBeGreaterThan(0);
            if (prevW > 0) {
              expect(b.width).toBeLessThanOrEqual(prevW * 1.7 + 6);
              expect(b.height).toBeLessThanOrEqual(prevH * 1.7 + 6);
            }
            prevW = b.width;
            prevH = b.height;
          }
        }
      }
    }

    for (const variant of [0, 1, 2]) {
      let prevTruckW = -1;
      let prevTruckH = -1;
      for (let step = 0; step <= 26; step++) {
        const ppu = 0.004 + step * 0.002;
        tracker.resetBounds();
        drawKeiTruck(tracker.ctx, 320, 260, ppu, variant, 0, false, 0);
        const b = tracker.getBounds();
        expect(b.width).toBeGreaterThan(0);
        expect(b.height).toBeGreaterThan(0);
        if (prevTruckW > 0) {
          expect(b.width).toBeLessThanOrEqual(prevTruckW * 1.7 + 5);
          expect(b.height).toBeLessThanOrEqual(prevTruckH * 1.7 + 5);
        }
        prevTruckW = b.width;
        prevTruckH = b.height;
      }
    }
  });

  it('keeps every generated non-overhead prop (including VMS on standard & viaduct) clear of the drivable road and preserves nearby lamps', () => {
    const tracker = createTrackingCtx(true);
    const ppu = 0.025;
    const roadHalfWidthPx = 2000 * ppu;
    const centerX = 320;
    const groundY = 260;
    const beatMap = createFastBpmBeatMap(124, 48, 0.9);

    let vmsCount = 0;
    let vmsWithNearbyLamp = 0;

    for (const stageId of ['night', 'akiba_night'] as const) {
      const road = generateSongRoad(beatMap, { seed: `vms-clear-${stageId}`, stageId });
      for (let sIdx = 0; sIdx < road.segments.length; sIdx++) {
        const seg = road.segments[sIdx]!;
        for (const sp of seg.sprites) {
          const spec = PROP_REGISTRY[sp.kind];
          if (spec.isOverhead || sp.offset === 0) continue;

          if (sp.kind === 'vms') {
            vmsCount++;
            // Check that nearby lamps within ±3 segments on the same side were NOT evicted by VMS
            for (let k = Math.max(0, sIdx - 3); k <= Math.min(road.segments.length - 1, sIdx + 3); k++) {
              if (road.segments[k]!.sprites.some((nb) => nb.kind === 'lamp' && nb.offset * sp.offset > 0)) {
                vmsWithNearbyLamp++;
                break;
              }
            }
          }

          const propScreenX = centerX + roadHalfWidthPx * sp.offset;
          const side = sp.offset < 0 ? -1 : 1;
          tracker.resetBounds();
          drawProp(tracker.ctx, sp.kind, propScreenX, groundY, ppu * (sp.scale ?? 1), side, sp.variant, 0, 0, Infinity, 0);

          const groundThresholdY = groundY - Math.max(8, spec.worldHeight * ppu * (sp.scale ?? 1) * 0.2);
          for (const r of tracker.rects) {
            const touchesGround = r.y + r.h >= groundThresholdY && r.y <= groundY + 4;
            if (!touchesGround) continue;
            if (side > 0) {
              expect(r.x).toBeGreaterThanOrEqual(centerX + roadHalfWidthPx - 1);
            } else {
              expect(r.x + r.w).toBeLessThanOrEqual(centerX - roadHalfWidthPx + 1);
            }
          }
        }
      }
    }

    expect(vmsCount).toBeGreaterThan(0);
    expect(vmsWithNearbyLamp).toBeGreaterThan(0);
  });

  it('enforces minimum curve chevron spacing on fast-BPM tracks and continues emitting chevrons after HorizonAssembler rebaseOrigin & promoteNextStage', () => {
    const fastMap = createFastBpmBeatMap(168, 96, 0.95);

    // 1. Static SongRoadGenerator (must emit chevrons and never violate MIN_CHEVRON_SPACING_HARD_SEGS)
    const staticRoad = generateSongRoad(fastMap, { seed: 'arcadia-fast-bpm', stageId: 'night' });
    let lastLeftChevron = -999;
    let lastRightChevron = -999;
    let staticChevronCount = 0;
    for (let i = 0; i < staticRoad.segments.length; i++) {
      for (const sp of staticRoad.segments[i]!.sprites) {
        if (sp.kind !== 'chevron') continue;
        staticChevronCount++;
        if (sp.offset < 0) {
          expect(i - lastLeftChevron).toBeGreaterThanOrEqual(MIN_CHEVRON_SPACING_HARD_SEGS);
          lastLeftChevron = i;
        } else {
          expect(i - lastRightChevron).toBeGreaterThanOrEqual(MIN_CHEVRON_SPACING_HARD_SEGS);
          lastRightChevron = i;
        }
      }
    }
    expect(staticChevronCount).toBeGreaterThan(0);
    expect(MIN_CHEVRON_SPACING_MED_SEGS).toBeGreaterThan(MIN_CHEVRON_SPACING_HARD_SEGS);

    // 2. Streaming HorizonAssembler across long run + rebaseOrigin() + promoteNextStage()
    const bp1 = compileSongBlueprint(fastMap, { seed: 'arcadia-fast-bpm', stageId: 'night' });
    const bp2 = compileSongBlueprint(fastMap, { seed: 'stage2-fast-bpm', stageId: 'akiba_night' });
    const asm = new HorizonAssembler(bp1, bp2);
    const dt = 1 / 60;
    const barDur = (4 * 60) / fastMap.bpm;
    let lastStreamLeft = -999;
    let lastStreamRight = -999;
    let pos = 0;
    let streamChevronCount = 0;

    for (let step = 0; step < 4600; step++) {
      const audioBar = (step * dt) / barDur;
      pos += bp1.referenceSpeed * dt;
      asm.advance(pos, audioBar, bp1.referenceSpeed, 220, dt);
      for (let abs = asm.track.tailAbsSeg; abs < asm.track.headAbsSeg; abs++) {
        const seg = asm.track.segments[abs & STREAMING_RING_MASK]!;
        for (const sp of seg.sprites) {
          if (sp.kind !== 'chevron') continue;
          if (sp.offset < 0 && abs > lastStreamLeft) {
            if (lastStreamLeft >= 0) {
              expect(abs - lastStreamLeft).toBeGreaterThanOrEqual(MIN_CHEVRON_SPACING_HARD_SEGS);
            }
            lastStreamLeft = abs;
            streamChevronCount++;
          } else if (sp.offset > 0 && abs > lastStreamRight) {
            if (lastStreamRight >= 0) {
              expect(abs - lastStreamRight).toBeGreaterThanOrEqual(MIN_CHEVRON_SPACING_HARD_SEGS);
            }
            lastStreamRight = abs;
            streamChevronCount++;
          }
        }
      }
    }
    expect(streamChevronCount).toBeGreaterThan(0);

    // Trigger rebaseOrigin() and verify chevrons keep emitting on subsequent advance()
    const shiftZ = asm.rebaseOrigin(Math.floor(pos / 200));
    expect(shiftZ).toBeGreaterThan(0);
    pos -= shiftZ;
    const afterRebaseStartAbs = asm.track.headAbsSeg;
    let postRebaseChevrons = 0;
    for (let step = 4600; step < 6200; step++) {
      const audioBar = (step * dt) / barDur;
      pos += bp1.referenceSpeed * dt;
      asm.advance(pos, audioBar, bp1.referenceSpeed, 220, dt);
      for (let abs = Math.max(afterRebaseStartAbs, asm.track.tailAbsSeg); abs < asm.track.headAbsSeg; abs++) {
        const seg = asm.track.segments[abs & STREAMING_RING_MASK]!;
        for (const sp of seg.sprites) {
          if (sp.kind === 'chevron') postRebaseChevrons++;
        }
      }
    }
    expect(postRebaseChevrons).toBeGreaterThan(0);
  });

  it('renders bridge and viaduct guardrail reflector lights continuously in final pixels from horizon across w1=24 to foreground', () => {
    const renderer = new RoadRenderer();
    const width = 640;
    const height = 360;
    const fb = new Array<string>(width * height).fill('');

    let polyPts: Array<{ x: number; y: number }> = [];
    let currentRing: Array<{ x: number; y: number }> = [];
    const rings: Array<Array<{ x: number; y: number }>> = [];
    const noop = () => {};
    const fbCtx = {
      canvas: { width, height },
      fillStyle: '#000',
      strokeStyle: '#000',
      lineWidth: 1,
      globalAlpha: 1,
      save: noop,
      restore: noop,
      translate: noop,
      rotate: noop,
      clip: noop,
      beginPath: () => {
        rings.length = 0;
        currentRing = [];
        polyPts = currentRing;
      },
      moveTo: (x: number, y: number) => {
        currentRing = [{ x, y }];
        rings.push(currentRing);
        polyPts = currentRing;
      },
      lineTo: (x: number, y: number) => {
        polyPts.push({ x, y });
      },
      closePath: noop,
      quadraticCurveTo: noop,
      arc: noop,
      stroke: noop,
      fillRect: (x: number, y: number, w: number, h: number) => {
        const x0 = Math.max(0, Math.floor(x));
        const y0 = Math.max(0, Math.floor(y));
        const x1 = Math.min(width, Math.ceil(x + w));
        const y1 = Math.min(height, Math.ceil(y + h));
        const col = String(fbCtx.fillStyle);
        for (let py = y0; py < y1; py++) {
          const row = py * width;
          for (let px = x0; px < x1; px++) {
            fb[row + px] = col;
          }
        }
      },
      fill: () => {
        const col = String(fbCtx.fillStyle);
        for (const ring of rings) {
          if (ring.length < 3) continue;
          let minY = height;
          let maxY = 0;
          for (const p of ring) {
            if (p.y < minY) minY = p.y;
            if (p.y > maxY) maxY = p.y;
          }
          const yStart = Math.max(0, Math.ceil(minY));
          const yEnd = Math.min(height - 1, Math.floor(maxY));
          for (let py = yStart; py <= yEnd; py++) {
            const xs: number[] = [];
            for (let i = 0; i < ring.length; i++) {
              const a = ring[i]!;
              const b = ring[(i + 1) % ring.length]!;
              if ((a.y <= py && b.y > py) || (b.y <= py && a.y > py)) {
                xs.push(a.x + ((py - a.y) / (b.y - a.y)) * (b.x - a.x));
              }
            }
            xs.sort((a, b) => a - b);
            const row = py * width;
            for (let k = 0; k + 1 < xs.length; k += 2) {
              const xStart = Math.max(0, Math.ceil(xs[k]!));
              const xEnd = Math.min(width, Math.floor(xs[k + 1]!));
              for (let px = xStart; px < xEnd; px++) {
                fb[row + px] = col;
              }
            }
          }
        }
      },
      createLinearGradient: () => ({ addColorStop: noop }),
    } as unknown as CanvasRenderingContext2D;

    for (const env of ['bridge', 'viaduct'] as const) {
      fb.fill('');
      const segs: RoadSegment[] = [];
      for (let i = 0; i < 340; i++) {
        segs.push({
          index: i,
          p1: createPoint(0, i * 200),
          p2: createPoint(0, (i + 1) * 200),
          curve: 0,
          stripe: (Math.floor(i / 3) % 2) as 0 | 1,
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
        drawDistance: 320,
        fogDensity: 5,
        width,
        height,
      };

      const palette = env === 'bridge' ? PALETTE_NIGHT_FUNK : PALETTE_AKIBA_NIGHT;
      renderer.render(fbCtx, track, view, palette);

      // Count surviving reflector light pixels (not overwritten by closer wallCol) across far, mid-seam, and near Y bands
      const lightColors =
        env === 'bridge'
          ? new Set(['#00f5d4', '#ff9e24'])
          : new Set(['#ffaa00']);
      let farLightRows = 0;
      let midSeamLightRows = 0;
      let nearLightRows = 0;
      for (let py = 180; py < height; py++) {
        let rowHasLight = false;
        const row = py * width;
        for (let px = 0; px < width; px++) {
          const col = fb[row + px]!;
          if (lightColors.has(col)) {
            rowHasLight = true;
            break;
          }
        }
        if (rowHasLight) {
          if (py <= 195) farLightRows++;
          else if (py <= 212) midSeamLightRows++;
          else nearLightRows++;
        }
      }
      expect(farLightRows).toBeGreaterThanOrEqual(4);
      expect(midSeamLightRows).toBeGreaterThanOrEqual(4);
      expect(nearLightRows).toBeGreaterThanOrEqual(2);
    }
  });

  it('keeps palm crown silhouette continuous across the leaf=24 distance threshold (no sudden top-crown pop)', () => {
    const tracker = createTrackingCtx(true);
    const ppuBelow = 23 / 1320;
    const ppuAbove = 25 / 1320;

    tracker.resetBounds();
    drawProp(tracker.ctx, 'palm', 320, 260, ppuBelow, 1, 0, 0, 0, Infinity, 0.2);
    const rectsBelow = tracker.rects.length;
    const topBelow = tracker.getBounds().minY;

    tracker.resetBounds();
    drawProp(tracker.ctx, 'palm', 320, 260, ppuAbove, 1, 0, 0, 0, Infinity, 0.2);
    const rectsAbove = tracker.rects.length;
    const topAbove = tracker.getBounds().minY;

    expect(rectsAbove).toBe(rectsBelow);
    expect(Math.abs(topAbove - topBelow)).toBeLessThan(8);
  });

  it('keeps pylon wires and suspension bridge cables finite and visible in the viewport when nearest towers cross cameraDepth', () => {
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

      // When near tower is at cameraZ = 250..350 (pos = 1650..1750), main suspension cable strokes must traverse visible viewport Y
      if (pos >= 1650 && pos <= 1750) {
        const visibleStrokes = tracker.strokeCoords.filter(
          (c) => c.x >= 0 && c.x <= 640 && c.y >= 0 && c.y <= 360,
        );
        expect(visibleStrokes.length).toBeGreaterThan(2);
      }
    }
  });
});
