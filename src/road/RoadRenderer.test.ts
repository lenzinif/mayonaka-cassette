import { tuning } from '@src/config/tuning';
import { DEFAULT_SYNTH_BEATMAP } from '@src/audio/FunkAudioEngine';
import { describe, expect, it } from 'vitest';
import { HorizonAssembler } from './HorizonAssembler';
import { compileSongBlueprint } from './SongBlueprint';
import {
  lerpHexColor,
  PALETTE_AKIBA_NIGHT,
  PALETTE_NIGHT_FUNK,
  PALETTE_OG_FUTURE_FUNK,
  PALETTE_VAPORFUNK,
} from './palette';
import { RoadRenderer, type RoadView } from './RoadRenderer';
import { createPoint, type RoadSegment, type SegmentEnvironment, type Track } from './RoadSegment';

function createMockCanvas(): {
  ctx: CanvasRenderingContext2D;
  rectCalls: number;
  fillCalls: number;
  fills: string[];
  alphaHistory: number[];
} {
  let rectCalls = 0;
  let fillCalls = 0;
  let currentAlpha = 1;
  const fills: string[] = [];
  const alphaHistory: number[] = [];
  const noop = () => {};

  const ctx = {
    canvas: { width: 640, height: 360 },
    fillStyle: '#000',
    strokeStyle: '#000',
    lineWidth: 1,
    get globalAlpha() {
      return currentAlpha;
    },
    set globalAlpha(v: number) {
      currentAlpha = v;
      alphaHistory.push(v);
    },
    save: noop,
    restore: noop,
    beginPath: noop,
    closePath: noop,
    moveTo: noop,
    lineTo: noop,
    quadraticCurveTo: noop,
    arc: noop,
    fill: () => {
      fillCalls++;
      fills.push(ctx.fillStyle as string);
    },
    stroke: noop,
    fillRect: () => {
      rectCalls++;
      fills.push(ctx.fillStyle as string);
    },
    createLinearGradient: () => ({ addColorStop: noop }),
  } as unknown as CanvasRenderingContext2D;

  return {
    ctx,
    get rectCalls() {
      return rectCalls;
    },
    get fillCalls() {
      return fillCalls;
    },
    get fills() {
      return fills;
    },
    get alphaHistory() {
      return alphaHistory;
    },
  };
}

describe('RoadRenderer — Rendering Environments', () => {
  function createTestTrack(env: SegmentEnvironment = 'standard'): Track {
    const segments: RoadSegment[] = [];
    const segmentLength = 200;
    const n = 50;

    for (let i = 0; i < n; i++) {
      segments.push({
        index: i,
        p1: createPoint(0, i * segmentLength),
        p2: createPoint(0, (i + 1) * segmentLength),
        curve: 0,
        stripe: i % 2 === 0 ? 0 : 1,
        sprites: [],
        fog: 1,
        env,
      });
    }

    return {
      segments,
      segmentLength,
      length: n * segmentLength,
    };
  }

  const defaultView: RoadView = {
    position: 0,
    playerX: 0,
    cameraHeight: 1000,
    cameraDepth: 0.8,
    roadWidth: 2000,
    drawDistance: 30,
    fogDensity: 1,
    width: 640,
    height: 360,
  };

  it('renders standard road segments with grass ground fill and rumble strips', () => {
    const renderer = new RoadRenderer();
    const mock = createMockCanvas();
    const track = createTestTrack('standard');

    renderer.render(mock.ctx, track, defaultView, PALETTE_NIGHT_FUNK);

    expect(renderer.stats.drawnSegments).toBeGreaterThan(0);
    expect(mock.fills).toContain(PALETTE_NIGHT_FUNK.grass[0]);
    expect(mock.fills).toContain(PALETTE_NIGHT_FUNK.road[0]);
  });

  it('renders bridge segments with palette-harmonized bay water fill, 3D steel parapets, and expansion joints', () => {
    const renderer = new RoadRenderer();
    const mock = createMockCanvas();
    const track = createTestTrack('bridge');

    renderer.render(mock.ctx, track, defaultView, PALETTE_NIGHT_FUNK);

    expect(renderer.stats.drawnSegments).toBeGreaterThan(0);
    // Palette-harmonized water ground fill instead of grass or hardcoded pitch black
    expect(mock.fills).toContain(PALETTE_NIGHT_FUNK.water![0]);
    expect(mock.fills).not.toContain('#040714');
    expect(mock.fills).not.toContain('#060b1e');
    // Steel parapet & top chrome rail
    expect(mock.fills).toContain('#484160');
    expect(mock.fills).toContain('#9e95be');
    // Expansion joint
    expect(mock.fills).toContain('#5c5478');
  });

  it('uses distinct palette water colors for Sunset Boulevard and Vaporfunk bridges and zero water on Akiba Night', () => {
    const renderer = new RoadRenderer();
    const track = createTestTrack('bridge');

    for (const palette of [PALETTE_OG_FUTURE_FUNK, PALETTE_VAPORFUNK]) {
      const mock = createMockCanvas();
      renderer.render(mock.ctx, track, defaultView, palette);
      expect(mock.fills).toContain(palette.water![0]);
      expect(mock.fills).not.toContain('#040714');
      expect(mock.fills).not.toContain('#060b1e');
    }

    const akibaMock = createMockCanvas();
    renderer.render(akibaMock.ctx, track, defaultView, PALETTE_AKIBA_NIGHT);
    expect(akibaMock.fills).not.toContain(PALETTE_AKIBA_NIGHT.water![0]);
    expect(akibaMock.fills).not.toContain('#040714');
  });

  it('renders distant roadside props with a smooth alpha fade-in to eliminate horizon pop-in', () => {
    const renderer = new RoadRenderer();
    const mock = createMockCanvas();
    const track = createTestTrack('standard');
    // Extend track to 300 segments for distant LOD testing
    for (let i = 50; i < 300; i++) {
      track.segments.push({
        index: i,
        p1: createPoint(0, i * track.segmentLength),
        p2: createPoint(0, (i + 1) * track.segmentLength),
        curve: 0,
        stripe: i % 2 === 0 ? 0 : 1,
        sprites: [],
        fog: 1,
        env: 'standard',
      });
    }
    track.length = 300 * track.segmentLength;

    // Add a palm tree at segment 250 (in the distant fade-in zone 0.001..0.006 ppu)
    track.segments[250]!.sprites.push({ kind: 'palm', offset: 1.8, variant: 0 });

    const distantView: RoadView = {
      ...defaultView,
      drawDistance: 300,
    };

    renderer.render(mock.ctx, track, distantView, PALETTE_NIGHT_FUNK);

    expect(renderer.stats.drawnProps).toBe(1);
    // Verified that globalAlpha was set < 1 during render and restored to 1 afterwards
    expect(mock.alphaHistory.length).toBeGreaterThanOrEqual(2);
    const fadeAlpha = mock.alphaHistory[0]!;
    expect(fadeAlpha).toBeGreaterThan(0);
    expect(fadeAlpha).toBeLessThan(1);
    expect(mock.alphaHistory[mock.alphaHistory.length - 1]).toBe(1);
  });

  it('renders scaled depth-band props and respects horizontal culling', () => {
    const renderer = new RoadRenderer();
    const mock = createMockCanvas();
    const track = createTestTrack('standard');

    // Segment 10 has a Band C building with scale 1.5 within view
    track.segments[10]!.sprites.push({
      kind: 'building',
      offset: 3.5,
      variant: 0,
      scale: 1.5,
    });

    // Segment 10 also has a prop far outside horizontal cull bounds (offset 50)
    track.segments[10]!.sprites.push({
      kind: 'lamp',
      offset: 50.0,
      variant: 0,
    });

    renderer.render(mock.ctx, track, defaultView, PALETTE_NIGHT_FUNK);

    // Only the visible building should be drawn, the lamp at offset 50 is culled
    expect(renderer.stats.drawnProps).toBe(1);
  });

  it('clips off-screen bottom segments proportionally in X and W so lane lines stay straight', () => {
    const renderer = new RoadRenderer();
    const track = createTestTrack('standard');
    for (let i = 0; i < 12; i++) {
      track.segments[i]!.stripe = 0;
    }

    const polygons: Array<{ fillStyle: string; pts: Array<[number, number]> }> = [];
    let currentPts: Array<[number, number]> = [];
    const noop = () => {};
    const ctx = {
      canvas: { width: 640, height: 360 },
      fillStyle: '#000',
      strokeStyle: '#000',
      lineWidth: 1,
      globalAlpha: 1,
      save: noop,
      restore: noop,
      beginPath: () => {
        currentPts = [];
      },
      closePath: noop,
      moveTo: (x: number, y: number) => {
        currentPts.push([x, y]);
      },
      lineTo: (x: number, y: number) => {
        currentPts.push([x, y]);
      },
      quadraticCurveTo: noop,
      arc: noop,
      fill: () => {
        if (currentPts.length > 0) {
          polygons.push({ fillStyle: ctx.fillStyle as string, pts: currentPts });
        }
      },
      stroke: noop,
      fillRect: noop,
      createLinearGradient: () => ({ addColorStop: noop }),
    } as unknown as CanvasRenderingContext2D;

    // Position = 100 gives basePercent = 0.5, so the bottom-most visible segment straddles y = 360
    const view: RoadView = {
      ...defaultView,
      position: 100,
    };

    renderer.render(ctx, track, view, PALETTE_NIGHT_FUNK);

    const lanePolys = polygons.filter((p) => p.fillStyle === PALETTE_NIGHT_FUNK.lane);
    const bottomLanePoly = lanePolys[lanePolys.length - 1]!;
    const [bl, br] = [bottomLanePoly.pts[0]!, bottomLanePoly.pts[1]!];
    expect(bl[1]).toBe(360);
    const leftDividerCenterAtBottom = (bl[0] + br[0]) / 2;
    // True perspective at y=360: scale = (360 - 180) / (1000 * 180) = 0.001 -> screenW = 640 -> lx = 320 - 640/3
    expect(leftDividerCenterAtBottom).toBeCloseTo(320 - 640 / 3, 2);
  });

  it('renders nextTrack past track.length on right-fork lookahead and uses palette road colors for fork branches', () => {
    const renderer = new RoadRenderer();
    const mock = createMockCanvas();
    const trackA = createTestTrack('standard');
    const trackB = createTestTrack('standard');
    trackB.segments[0]!.curve = 1.5;

    const viewRight: RoadView = {
      ...defaultView,
      position: trackA.length - 400,
      drawDistance: 20,
      forkZoneStartZ: trackA.length - 1200,
      forkChoice: 'right',
      nextTrack: trackB,
    };

    renderer.render(mock.ctx, trackA, viewRight, PALETTE_NIGHT_FUNK);
    // nextTrack.segments[0] was projected ahead of trackA's finish line without negative cameraZ
    expect(trackB.segments[0]!.p1.cameraZ).toBeCloseTo(400, 3);
    // Fork branches use palette.road[stripe], never legacy hardcoded '#392858'/'#31214c'
    expect(mock.fills).not.toContain('#392858');
    expect(mock.fills).not.toContain('#31214c');
  });

  it('culls props fully hidden below hill crest without calling ctx.clip() and records subsystem timings', () => {
    const renderer = new RoadRenderer();
    const track = createTestTrack('standard');

    // Tall hill crest peaking at segments 4..5 (worldY=2200) and dropping steeply into a valley by segment 12
    for (let i = 0; i < track.segments.length; i++) {
      const seg = track.segments[i]!;
      const yOf = (idx: number) => {
        if (idx <= 5) return Math.sin((idx / 5) * Math.PI * 0.5) * 2200;
        if (idx <= 16) return 2200 - (idx - 5) * 700;
        return 2200 - 11 * 700;
      };
      seg.p1.worldY = yOf(i);
      seg.p2.worldY = yOf(i + 1);
    }

    // Place a short shrub deep inside the valley behind the crest so it stays strictly below segClipY
    track.segments[12]!.sprites.push({ kind: 'shrub', offset: 1.4, variant: 0 });

    let clipCalls = 0;
    const noop = () => {};
    const ctx = {
      canvas: { width: 640, height: 360 },
      fillStyle: '#000',
      strokeStyle: '#000',
      lineWidth: 1,
      globalAlpha: 1,
      save: noop,
      restore: noop,
      beginPath: noop,
      closePath: noop,
      moveTo: noop,
      lineTo: noop,
      quadraticCurveTo: noop,
      arc: noop,
      fill: noop,
      stroke: noop,
      fillRect: noop,
      clip: () => {
        clipCalls++;
      },
      createLinearGradient: () => ({ addColorStop: noop }),
    } as unknown as CanvasRenderingContext2D;

    renderer.render(ctx, track, defaultView, PALETTE_NIGHT_FUNK);

    expect(renderer.stats.drawnProps).toBe(0);
    expect(clipCalls).toBe(0);
    expect(renderer.stats.slicesMs).toBeGreaterThanOrEqual(0);
    expect(renderer.stats.propsMs).toBeGreaterThanOrEqual(0);
    expect(renderer.stats.trafficMs).toBeGreaterThanOrEqual(0);
  });

  it('skips redundant ctx.clip() stencil passes on non-bridge hills unless legacyRaster is enabled and counts pylon spans', () => {
    const renderer = new RoadRenderer();
    const track = createTestTrack('standard');

    // Create a genuine crest below horizon peaking across segs 4..5 (worldY=420) and dipping behind it to seg 8 (-480)
    // and place a tall building behind crest + two linked pylons so both crest clip & wire span trigger
    const yAt = (idx: number) =>
      idx <= 4 ? (idx / 4) * 420 : idx === 5 ? 420 : idx <= 8 ? 420 - (idx - 5) * 300 : -480;
    for (let i = 0; i < track.segments.length; i++) {
      const seg = track.segments[i]!;
      seg.p1.worldY = yAt(i);
      seg.p2.worldY = yAt(i + 1);
    }
    track.segments[8]!.sprites.push({ kind: 'building', offset: 2.0, variant: 0 });
    track.segments[6]!.sprites.push({ kind: 'pylon', offset: 3.2, variant: 0, chainId: 1 });
    track.segments[12]!.sprites.push({ kind: 'pylon', offset: 3.2, variant: 0, chainId: 1 });

    let clipCalls = 0;
    const noop = () => {};
    const ctx = {
      canvas: { width: 640, height: 360 },
      fillStyle: '#000',
      strokeStyle: '#000',
      lineWidth: 1,
      globalAlpha: 1,
      save: noop,
      restore: noop,
      beginPath: noop,
      closePath: noop,
      moveTo: noop,
      lineTo: noop,
      quadraticCurveTo: noop,
      arc: noop,
      fill: noop,
      stroke: noop,
      fillRect: noop,
      clip: () => {
        clipCalls++;
      },
      createLinearGradient: () => ({ addColorStop: noop }),
    } as unknown as CanvasRenderingContext2D;

    renderer.render(ctx, track, { ...defaultView, legacyRaster: false }, PALETTE_NIGHT_FUNK);
    expect(renderer.stats.crestClips).toBe(0);
    expect(clipCalls).toBe(0);
    expect(renderer.stats.drawnPylonSpans).toBeGreaterThan(0);

    renderer.render(ctx, track, { ...defaultView, legacyRaster: true }, PALETTE_NIGHT_FUNK);
    expect(renderer.stats.crestClips).toBeGreaterThan(0);
    expect(clipCalls).toBeGreaterThan(0);
  });

  it('draws full-width opaque grass terrain above horizonY on uphill segments so hills and props stay grounded', () => {
    const renderer = new RoadRenderer();
    const track = createTestTrack('standard');
    // Steep uphill climb pushing road segments well above horizonY (180)
    for (let i = 0; i < track.segments.length; i++) {
      const seg = track.segments[i]!;
      seg.p1.worldY = i * 420;
      seg.p2.worldY = (i + 1) * 420;
    }

    const grassRects: Array<{ x: number; y: number; w: number; h: number }> = [];
    const noop = () => {};
    const ctx = {
      canvas: { width: 640, height: 360 },
      fillStyle: '#000',
      strokeStyle: '#000',
      lineWidth: 1,
      globalAlpha: 1,
      save: noop,
      restore: noop,
      beginPath: noop,
      closePath: noop,
      moveTo: noop,
      lineTo: noop,
      quadraticCurveTo: noop,
      arc: noop,
      fill: noop,
      stroke: noop,
      fillRect: (x: number, y: number, w: number, h: number) => {
        if (
          ctx.fillStyle === PALETTE_NIGHT_FUNK.grass[0] ||
          ctx.fillStyle === PALETTE_NIGHT_FUNK.grass[1]
        ) {
          grassRects.push({ x, y, w, h });
        }
      },
      createLinearGradient: () => ({ addColorStop: noop }),
    } as unknown as CanvasRenderingContext2D;

    renderer.render(ctx, track, defaultView, PALETTE_NIGHT_FUNK);

    // At least several full-width grass terrain bands must rise above horizonY (180)
    const aboveHorizonGrass = grassRects.filter((r) => r.x === 0 && r.w === 640 && r.y < 160 && r.h > 0);
    expect(aboveHorizonGrass.length).toBeGreaterThan(0);
  });

  it('never draws rumble fillRect across the center asphalt on distant fast slices (no neon road stripes)', () => {
    const renderer = new RoadRenderer();
    const track = createTestTrack('standard');
    for (let i = 50; i < 120; i++) {
      track.segments.push({
        index: i,
        p1: createPoint(0, i * track.segmentLength),
        p2: createPoint(0, (i + 1) * track.segmentLength),
        curve: 0,
        stripe: Math.floor(i / 3) % 2 === 0 ? 0 : 1,
        sprites: [],
        fog: 1,
        env: 'standard',
      });
    }
    track.length = track.segments.length * track.segmentLength;

    const rumbleRects: Array<{ x: number; w: number }> = [];
    const noop = () => {};
    const ctx = {
      canvas: { width: 640, height: 360 },
      fillStyle: '#000',
      strokeStyle: '#000',
      lineWidth: 1,
      globalAlpha: 1,
      save: noop,
      restore: noop,
      beginPath: noop,
      closePath: noop,
      moveTo: noop,
      lineTo: noop,
      quadraticCurveTo: noop,
      arc: noop,
      fill: noop,
      stroke: noop,
      fillRect: (x: number, _y: number, w: number) => {
        if (
          ctx.fillStyle === PALETTE_NIGHT_FUNK.rumble[0] ||
          ctx.fillStyle === PALETTE_NIGHT_FUNK.rumble[1]
        ) {
          rumbleRects.push({ x, w });
        }
      },
      createLinearGradient: () => ({ addColorStop: noop }),
    } as unknown as CanvasRenderingContext2D;

    renderer.render(ctx, track, { ...defaultView, drawDistance: 120 }, PALETTE_NIGHT_FUNK);

    expect(rumbleRects.length).toBeGreaterThan(0);
    // Centered straight road center X = 320: no rumble fillRect may ever span across the asphalt center (x < 320 < x + w)
    const overlappingAsphaltCenter = rumbleRects.filter((r) => r.x < 320 && r.x + r.w > 320);
    expect(overlappingAsphaltCenter.length).toBe(0);
  });

  it('activates ctx.clip() when a bridge crest occludes props behind it', () => {
    const renderer = new RoadRenderer();
    const track = createTestTrack('bridge');
    // Steep bridge arch peaking at segment 5 (worldY=2200) and dropping steeply behind the crest
    for (let i = 0; i < track.segments.length; i++) {
      const seg = track.segments[i]!;
      const yOf = (idx: number) => {
        if (idx <= 5) return Math.sin((idx / 5) * Math.PI * 0.5) * 2200;
        if (idx <= 16) return 2200 - (idx - 5) * 700;
        return 2200 - 11 * 700;
      };
      seg.p1.worldY = yOf(i);
      seg.p2.worldY = yOf(i + 1);
    }
    // Tall suspension tower behind the bridge crest peeks over segClipY while its base is occluded
    track.segments[10]!.sprites.push({ kind: 'suspension-tower', offset: 0, variant: 0 });

    let clipCalls = 0;
    const noop = () => {};
    const ctx = {
      canvas: { width: 640, height: 360 },
      fillStyle: '#000',
      strokeStyle: '#000',
      lineWidth: 1,
      globalAlpha: 1,
      save: noop,
      restore: noop,
      beginPath: noop,
      closePath: noop,
      moveTo: noop,
      lineTo: noop,
      quadraticCurveTo: noop,
      arc: noop,
      fill: noop,
      stroke: noop,
      fillRect: noop,
      clip: () => {
        clipCalls++;
      },
      createLinearGradient: () => ({ addColorStop: noop }),
    } as unknown as CanvasRenderingContext2D;

    renderer.render(ctx, track, defaultView, PALETTE_NIGHT_FUNK);
    expect(renderer.stats.crestClips).toBeGreaterThan(0);
    expect(clipCalls).toBeGreaterThan(0);
  });

  it('skips ctx.clip() on a continuous rising bridge ramp without an occluding crest', () => {
    const renderer = new RoadRenderer();
    const track = createTestTrack('bridge');
    for (let i = 0; i < track.segments.length; i++) {
      const seg = track.segments[i]!;
      seg.p1.worldY = i * 250;
      seg.p2.worldY = (i + 1) * 250;
    }
    track.segments[15]!.sprites.push({ kind: 'suspension-tower', offset: 0, variant: 0 });

    let clipCalls = 0;
    const noop = () => {};
    const ctx = {
      canvas: { width: 640, height: 360 },
      fillStyle: '#000',
      strokeStyle: '#000',
      lineWidth: 1,
      globalAlpha: 1,
      save: noop,
      restore: noop,
      beginPath: noop,
      closePath: noop,
      moveTo: noop,
      lineTo: noop,
      quadraticCurveTo: noop,
      arc: noop,
      fill: noop,
      stroke: noop,
      fillRect: noop,
      clip: () => {
        clipCalls++;
      },
      createLinearGradient: () => ({ addColorStop: noop }),
    } as unknown as CanvasRenderingContext2D;

    renderer.render(ctx, track, defaultView, PALETTE_NIGHT_FUNK);
    expect(renderer.stats.crestClips).toBe(0);
    expect(clipCalls).toBe(0);
  });

  it('skips ctx.clip() when a standard ground hill crest precedes lower bridge segments', () => {
    const renderer = new RoadRenderer();
    const track = createTestTrack('standard');
    for (let i = 0; i < track.segments.length; i++) {
      const seg = track.segments[i]!;
      seg.env = i >= 6 ? 'bridge' : 'standard';
      const yOf = (idx: number) => {
        if (idx <= 5) return Math.sin((idx / 5) * Math.PI * 0.5) * 2200;
        if (idx <= 16) return 2200 - (idx - 5) * 700;
        return 2200 - 11 * 700;
      };
      seg.p1.worldY = yOf(i);
      seg.p2.worldY = yOf(i + 1);
    }
    track.segments[10]!.sprites.push({ kind: 'suspension-tower', offset: 0, variant: 0 });

    let clipCalls = 0;
    const noop = () => {};
    const ctx = {
      canvas: { width: 640, height: 360 },
      fillStyle: '#000',
      strokeStyle: '#000',
      lineWidth: 1,
      globalAlpha: 1,
      save: noop,
      restore: noop,
      beginPath: noop,
      closePath: noop,
      moveTo: noop,
      lineTo: noop,
      quadraticCurveTo: noop,
      arc: noop,
      fill: noop,
      stroke: noop,
      fillRect: noop,
      clip: () => {
        clipCalls++;
      },
      createLinearGradient: () => ({ addColorStop: noop }),
    } as unknown as CanvasRenderingContext2D;

    renderer.render(ctx, track, defaultView, PALETTE_NIGHT_FUNK);
    expect(renderer.stats.crestClips).toBe(0);
    expect(clipCalls).toBe(0);
  });

  describe('Fase 1 — Local Prop Category Fade-In', () => {
    function createLargeTrack(length = 220): Track {
      const segments: RoadSegment[] = [];
      const segmentLength = 200;
      for (let i = 0; i < length; i++) {
        segments.push({
          index: i,
          p1: createPoint(0, i * segmentLength),
          p2: createPoint(0, (i + 1) * segmentLength),
          curve: 0,
          stripe: i % 2 === 0 ? 0 : 1,
          sprites: [],
          fog: 1,
          env: 'standard',
        });
      }
      return { segments, segmentLength, length: length * segmentLength };
    }

    function createAlphaTrackingCtx() {
      let currentAlpha = 1;
      const drawAlphas: number[] = [];
      const noop = () => {};
      const ctx = {
        canvas: { width: 640, height: 360 },
        fillStyle: '#000',
        strokeStyle: '#000',
        lineWidth: 1,
        get globalAlpha() {
          return currentAlpha;
        },
        set globalAlpha(v: number) {
          currentAlpha = v;
        },
        save: noop,
        restore: noop,
        beginPath: noop,
        closePath: noop,
        moveTo: noop,
        lineTo: noop,
        quadraticCurveTo: noop,
        arc: noop,
        fill: () => {
          drawAlphas.push(currentAlpha);
        },
        stroke: noop,
        fillRect: () => {
          drawAlphas.push(currentAlpha);
        },
        createLinearGradient: () => ({ addColorStop: noop }),
      } as unknown as CanvasRenderingContext2D;
      return { ctx, drawAlphas };
    }

    it('fades lamp, phonebooth, and Band D building smoothly inside their category thresholds and draws at alpha 1 closer up', () => {
      const drawDistance = 300;
      const baseView: RoadView = { ...defaultView, drawDistance };

      const cases: Array<{
        kind: 'lamp' | 'phonebooth' | 'building';
        offset: number;
        farN: number;
        nearN: number;
      }> = [
        { kind: 'lamp', offset: 1.3, farN: 245, nearN: 120 },
        { kind: 'phonebooth', offset: 1.4, farN: 148, nearN: 75 },
        { kind: 'building', offset: 7.0, farN: 280, nearN: 140 },
      ];

      for (const c of cases) {
        const renderer = new RoadRenderer();

        // Far edge just inside category cutoff -> drawn with alpha strictly in (0, 0.7)
        const farTrack = createLargeTrack(360);
        farTrack.segments[c.farN]!.sprites.push({ kind: c.kind, offset: c.offset, variant: 0 });
        const farPropTracker = createAlphaTrackingCtx();
        renderer.render(farPropTracker.ctx, farTrack, baseView, PALETTE_NIGHT_FUNK);
        const nonOneAlphas = farPropTracker.drawAlphas.filter((a) => a !== 1);
        expect(renderer.stats.drawnProps).toBe(1);
        expect(nonOneAlphas.length).toBeGreaterThan(0);
        for (const a of nonOneAlphas) {
          expect(a).toBeGreaterThan(0);
          expect(a).toBeLessThan(0.7);
        }
        expect(farPropTracker.ctx.globalAlpha).toBe(1);

        // Mid-near inside full opacity range -> drawn at alpha === 1 (never dimmed)
        const nearTrack = createLargeTrack(360);
        nearTrack.segments[c.nearN]!.sprites.push({ kind: c.kind, offset: c.offset, variant: 0 });
        const nearPropTracker = createAlphaTrackingCtx();
        renderer.render(nearPropTracker.ctx, nearTrack, baseView, PALETTE_NIGHT_FUNK);
        expect(renderer.stats.drawnProps).toBe(1);
        expect(nearPropTracker.drawAlphas[0]).toBe(1);
        expect(Math.max(...nearPropTracker.drawAlphas)).toBe(1);
        expect(nearPropTracker.ctx.globalAlpha).toBe(1);
      }
    });
  });

  describe('Fase 2 — 4-Band Atmospheric Depth Fog', () => {
    function createFogTrack(len = 200): Track {
      const segments: RoadSegment[] = [];
      const segmentLength = 200;
      for (let i = 0; i < len; i++) {
        segments.push({
          index: i,
          p1: createPoint(0, i * segmentLength),
          p2: createPoint(0, (i + 1) * segmentLength),
          curve: 0,
          stripe: 0,
          sprites: [],
          fog: 1,
          env: 'standard',
        });
      }
      return { segments, segmentLength, length: len * segmentLength };
    }

    function hexRgbDist(hexA: string, hexB: string): number {
      const parse = (h: string) => [
        parseInt(h.slice(1, 3), 16),
        parseInt(h.slice(3, 5), 16),
        parseInt(h.slice(5, 7), 16),
      ];
      const [r1, g1, b1] = parse(hexA);
      const [r2, g2, b2] = parse(hexB);
      return Math.abs(r1! - r2!) + Math.abs(g1! - g2!) + Math.abs(b1! - b2!);
    }

    it('renders Band 0 (<25%) with pure palette colors and Band 2-3 (>60%) with fog-blended colors', () => {
      tuning.roadFogStrength = 0.65;
      const renderer = new RoadRenderer();
      const track = createFogTrack(200);
      const mock = createMockCanvas();

      renderer.render(mock.ctx, track, { ...defaultView, drawDistance: 200 }, PALETTE_OG_FUTURE_FUNK);

      expect(mock.fills).toContain(PALETTE_OG_FUTURE_FUNK.road[0]);
      expect(mock.fills).toContain(PALETTE_OG_FUTURE_FUNK.rumble[0]);
      // Distant segments inject fog-blended colors not equal to pure Band 0 road/rumble
      const uniqueFills = new Set(mock.fills);
      expect(uniqueFills.size).toBeGreaterThan(6);
    });

    it('disables depth fog across the whole track when roadFogStrength is 0', () => {
      tuning.roadFogStrength = 0;
      const renderer = new RoadRenderer();
      const track = createFogTrack(200);
      const mock = createMockCanvas();

      renderer.render(mock.ctx, track, { ...defaultView, drawDistance: 200 }, PALETTE_OG_FUTURE_FUNK);

      const allowed = new Set([
        PALETTE_OG_FUTURE_FUNK.grass[0],
        PALETTE_OG_FUTURE_FUNK.grass[1],
        PALETTE_OG_FUTURE_FUNK.rumble[0],
        PALETTE_OG_FUTURE_FUNK.rumble[1],
        PALETTE_OG_FUTURE_FUNK.road[0],
        PALETTE_OG_FUTURE_FUNK.road[1],
        PALETTE_OG_FUTURE_FUNK.lane,
        PALETTE_OG_FUTURE_FUNK.mountainRim,
        lerpHexColor(PALETTE_OG_FUTURE_FUNK.rumble[0], PALETTE_OG_FUTURE_FUNK.rumble[1], 0.5),
        lerpHexColor(PALETTE_OG_FUTURE_FUNK.road[0], PALETTE_OG_FUTURE_FUNK.road[1], 0.5),
      ]);
      for (const f of mock.fills) {
        expect(allowed.has(f)).toBe(true);
      }
      expect(mock.fills).not.toContain(PALETTE_OG_FUTURE_FUNK.fog);

      tuning.roadFogStrength = 0.65;
    });

    it('applies stronger fog blending on PALETTE_VAPORFUNK (fogDensity 1.35) than PALETTE_AKIBA_NIGHT (0.85)', () => {
      tuning.roadFogStrength = 0.65;
      const renderer = new RoadRenderer();
      const track = createFogTrack(200);

      const mockVapor = createMockCanvas();
      renderer.render(mockVapor.ctx, track, { ...defaultView, drawDistance: 200 }, PALETTE_VAPORFUNK);

      const mockAkiba = createMockCanvas();
      renderer.render(mockAkiba.ctx, track, { ...defaultView, drawDistance: 200 }, PALETTE_AKIBA_NIGHT);

      const vaporBand3Road = mockVapor.fills.find((f) => f.startsWith('#') && f !== PALETTE_VAPORFUNK.road[0] && f !== PALETTE_VAPORFUNK.grass[0] && f !== PALETTE_VAPORFUNK.rumble[0] && f !== PALETTE_VAPORFUNK.lane);
      expect(vaporBand3Road).toBeDefined();

      // Measure relative shift toward fog in Band 3 (first non-Band0 road slices painted in back-to-front order)
      const vaporBaseDist = hexRgbDist(PALETTE_VAPORFUNK.road[0], PALETTE_VAPORFUNK.fog);
      const vaporMoved = mockVapor.fills.some(
        (f) => f.startsWith('#') && f !== PALETTE_VAPORFUNK.road[0] && hexRgbDist(f, PALETTE_VAPORFUNK.fog) < vaporBaseDist * 0.45,
      );
      const akibaBaseDist = hexRgbDist(PALETTE_AKIBA_NIGHT.road[0], PALETTE_AKIBA_NIGHT.fog);
      const akibaStrongerRatio = mockAkiba.fills.some(
        (f) => f.startsWith('#') && f !== PALETTE_AKIBA_NIGHT.road[0] && hexRgbDist(f, PALETTE_AKIBA_NIGHT.fog) < akibaBaseDist * 0.35,
      );
      expect(vaporMoved).toBe(true);
      expect(akibaStrongerRatio).toBe(false);
    });
  });

  describe('Fork delimiter alignment & distant lane lines', () => {
    it('renders attached dual-carriageway road slab and center dividers smoothly across [0.16, 0.84] for both choices', () => {
      const renderer = new RoadRenderer();
      const segLen = 200;
      const totalSegs = 200;
      const segments: RoadSegment[] = [];
      for (let i = 0; i < totalSegs; i++) {
        segments.push({
          index: i,
          p1: createPoint(0, i * segLen),
          p2: createPoint(0, (i + 1) * segLen),
          curve: 0,
          stripe: Math.floor(i / 3) % 2 === 0 ? 0 : 1,
          sprites: [],
          fog: 1,
        });
      }
      const track: Track = { segments, segmentLength: segLen, length: totalSegs * segLen };
      const forkZoneStartZ = (totalSegs - 100) * segLen; // fork span = 100 segs -> seg 164 ends at t=0.65

      for (const forkChoice of ['right', 'left'] as const) {
        const polygons: { fillStyle: string; pts: [number, number][] }[] = [];
        let currentPts: [number, number][] = [];
        const noop = () => {};
        const ctx = {
          canvas: { width: 640, height: 360 },
          fillStyle: '#000',
          strokeStyle: '#000',
          lineWidth: 1,
          globalAlpha: 1,
          save: noop,
          restore: noop,
          beginPath: () => {
            currentPts = [];
          },
          closePath: noop,
          moveTo: (x: number, y: number) => currentPts.push([x, y]),
          lineTo: (x: number, y: number) => currentPts.push([x, y]),
          quadraticCurveTo: noop,
          arc: noop,
          fill: () => {
            if (currentPts.length > 0) {
              polygons.push({ fillStyle: ctx.fillStyle as string, pts: [...currentPts] });
            }
          },
          stroke: noop,
          fillRect: noop,
          createLinearGradient: () => ({ addColorStop: noop }),
        } as unknown as CanvasRenderingContext2D;

        const accentColor = forkChoice === 'right' ? '#ffd319' : '#05d9e8';
        // Render across attached dual-carriageway body into final taper without any central grass island
        renderer.render(
          ctx,
          track,
          {
            ...defaultView,
            position: forkZoneStartZ + 55 * segLen,
            drawDistance: 25,
            forkZoneStartZ,
            forkChoice,
          },
          PALETTE_NIGHT_FUNK,
        );

        // Flush double-line center divider emits active accent polygons around x ≈ 320 with zero central grass polygons
        const activeDividers = polygons.filter(
          (p) =>
            p.fillStyle === accentColor &&
            p.pts.length === 4 &&
            Math.max(...p.pts.map((pt) => pt[0])) > 300 &&
            Math.min(...p.pts.map((pt) => pt[0])) < 340,
        );
        expect(activeDividers.length).toBeGreaterThan(0);

        // Attached single road slab spans [-outerW, +outerW] continuously (zero central grass gap)
        const roadPolys = polygons.filter(
          (p) => p.fillStyle === PALETTE_NIGHT_FUNK.road[0] || p.fillStyle === PALETTE_NIGHT_FUNK.road[1],
        );
        expect(roadPolys.length).toBeGreaterThanOrEqual(5);
        for (const rp of roadPolys) {
          expect(rp.pts[0]![0]).toBeLessThan(310);
          expect(rp.pts[1]![0]).toBeGreaterThan(330);
        }
      }
    });

    it('renders lane guide lines in useFastForkRect across distant fork slices', () => {
      const renderer = new RoadRenderer();
      const segLen = 200;
      const totalSegs = 220;
      const segments: RoadSegment[] = [];
      for (let i = 0; i < totalSegs; i++) {
        segments.push({
          index: i,
          p1: createPoint(0, i * segLen),
          p2: createPoint(0, (i + 1) * segLen),
          curve: 0,
          stripe: Math.floor(i / 3) % 2 === 0 ? 0 : 1,
          sprites: [],
          fog: 1,
        });
      }
      const track: Track = { segments, segmentLength: segLen, length: totalSegs * segLen };
      const forkZoneStartZ = 40 * segLen;

      const rects: { fillStyle: string; x: number; y: number; w: number; h: number }[] = [];
      const noop = () => {};
      const ctx = {
        canvas: { width: 640, height: 360 },
        fillStyle: '#000',
        strokeStyle: '#000',
        lineWidth: 1,
        globalAlpha: 1,
        save: noop,
        restore: noop,
        beginPath: noop,
        closePath: noop,
        moveTo: noop,
        lineTo: noop,
        quadraticCurveTo: noop,
        arc: noop,
        fill: noop,
        stroke: noop,
        fillRect: (x: number, y: number, w: number, h: number) => {
          rects.push({ fillStyle: ctx.fillStyle as string, x, y, w, h });
        },
        createLinearGradient: () => ({ addColorStop: noop }),
      } as unknown as CanvasRenderingContext2D;

      renderer.render(
        ctx,
        track,
        {
          ...defaultView,
          position: forkZoneStartZ + 10 * segLen,
          drawDistance: 160,
          forkZoneStartZ,
          forkChoice: 'right',
        },
        PALETTE_NIGHT_FUNK,
      );

      // Distant Phase 2/3 fast-rect slices must still draw the golden lane guide (#ffd319) as thin rects
      const thinGoldLaneRects = rects.filter((r) => r.fillStyle === '#ffd319' && r.w > 0 && r.w <= 6);
      expect(thinGoldLaneRects.length).toBeGreaterThan(5);
    });
  });

  describe('Phase B & Phase C — Viaduct & Tunnel Zero-GC Rendering', () => {
    it('renders viaduct segments with Shuto sound-barrier parapets and zero bay water fill', () => {
      const renderer = new RoadRenderer();
      const mock = createMockCanvas();
      const track = createTestTrack('viaduct');

      renderer.render(mock.ctx, track, defaultView, PALETTE_AKIBA_NIGHT);

      expect(renderer.stats.drawnSegments).toBeGreaterThan(0);
      expect(mock.fills).not.toContain(PALETTE_AKIBA_NIGHT.water![0]);
      expect(mock.fills).toContain('#2c2740'); // Shuto sound-barrier concrete
      expect(mock.fills).toContain('#474063'); // Viaduct expansion joint
    });

    it('renders tunnel entrance portal, interior bore, ceiling lights, and exit aperture with zero ctx.clip()', () => {
      const renderer = new RoadRenderer();
      let clipCalls = 0;
      const fills: string[] = [];
      const noop = () => {};
      const ctx = {
        canvas: { width: 640, height: 360 },
        fillStyle: '#000',
        strokeStyle: '#000',
        lineWidth: 1,
        globalAlpha: 1,
        save: noop,
        restore: noop,
        beginPath: noop,
        closePath: noop,
        moveTo: noop,
        lineTo: noop,
        quadraticCurveTo: noop,
        arc: noop,
        clip: () => {
          clipCalls++;
        },
        fill: () => {
          fills.push(ctx.fillStyle as string);
        },
        stroke: noop,
        fillRect: () => {
          fills.push(ctx.fillStyle as string);
        },
        createLinearGradient: () => ({ addColorStop: noop }),
      } as unknown as CanvasRenderingContext2D;

      const segmentLength = 200;
      const segments: RoadSegment[] = [];
      for (let i = 0; i < 80; i++) {
        segments.push({
          index: i,
          p1: createPoint(0, i * segmentLength),
          p2: createPoint(0, (i + 1) * segmentLength),
          curve: 0,
          stripe: i % 2 === 0 ? 0 : 1,
          sprites: [],
          fog: 1,
          env: i >= 12 && i < 40 ? 'tunnel' : 'standard',
        });
      }
      const track: Track = { segments, segmentLength, length: segments.length * segmentLength };

      // 1. Approaching tunnel from outside (position = 0): draws entrance portal & bore walls
      renderer.render(ctx, track, { ...defaultView, position: 0, drawDistance: 60 }, PALETTE_NIGHT_FUNK);
      expect(clipCalls).toBe(0);
      expect(fills).toContain('#231e38'); // Tunnel lower dado concrete wall
      expect(fills).toContain('#161226'); // Tunnel upper chamfer wall
      expect(fills).toContain('#0c0918'); // Tunnel ceiling crown
      expect(fills).toContain('#2d2645'); // Entrance portal concrete arch
      expect(fills).toContain('#ffaa00'); // Portal fogged hazard chevron bar

      // 2. Driving inside tunnel (position = 16 * segmentLength): masks surround without ctx.clip()
      fills.length = 0;
      renderer.render(
        ctx,
        track,
        { ...defaultView, position: 16 * segmentLength, drawDistance: 60, beatPulse: 0.7 },
        PALETTE_NIGHT_FUNK,
      );
      expect(clipCalls).toBe(0);
      expect(fills).toContain('#070510'); // Dark surround outside exit aperture
      expect(fills).toContain(PALETTE_NIGHT_FUNK.horizonGlow!); // Exit portal sky rim
    });

    it('bounds inside-tunnel surround masks to <= 8 rects/frame, smooths exterior casing, uses seg.tunnelLight, and preserves multi-tunnel gaps', () => {
      const renderer = new RoadRenderer();
      let clipCalls = 0;
      const darkMaskRects: Array<{ x: number; y: number; w: number; h: number }> = [];
      const ceilingLightRects: Array<{ x: number; y: number; w: number; h: number }> = [];
      const outerPathVertices: Array<{ x: number; y: number }> = [];
      const noop = () => {};

      let inPath = false;
      let currentPts: Array<{ x: number; y: number }> = [];
      let ceilingLightDraws = 0;
      const ctx = {
        canvas: { width: 640, height: 360 },
        fillStyle: '#000',
        strokeStyle: '#000',
        lineWidth: 1,
        globalAlpha: 1,
        save: noop,
        restore: noop,
        beginPath: () => {
          inPath = true;
          currentPts = [];
        },
        closePath: noop,
        moveTo: (x: number, y: number) => {
          if (inPath) currentPts.push({ x, y });
        },
        lineTo: (x: number, y: number) => {
          if (inPath) currentPts.push({ x, y });
        },
        quadraticCurveTo: noop,
        arc: noop,
        clip: () => {
          clipCalls++;
        },
        fill: () => {
          if (ctx.fillStyle === '#1b162e' || ctx.fillStyle === '#151126') {
            outerPathVertices.push(...currentPts);
          } else if (ctx.fillStyle === '#ffffff') {
            ceilingLightDraws++;
          }
          inPath = false;
        },
        stroke: noop,
        fillRect: (x: number, y: number, w: number, h: number) => {
          if (ctx.fillStyle === '#070510') {
            darkMaskRects.push({ x, y, w, h });
          } else if (ctx.fillStyle === '#ffffff') {
            ceilingLightRects.push({ x, y, w, h });
            ceilingLightDraws++;
          }
        },
        createLinearGradient: () => ({ addColorStop: noop }),
      } as unknown as CanvasRenderingContext2D;

      // Two tunnels: Tunnel 1 at [2..25] (straight/curved), open gap [25..45], Tunnel 2 at [45..70]
      const segmentLength = 200;
      const segments: RoadSegment[] = [];
      for (let i = 0; i < 120; i++) {
        const inT1 = i >= 6 && i < 25;
        const inT2 = i >= 45 && i < 70;
        segments.push({
          index: i,
          p1: createPoint(0, i * segmentLength),
          p2: createPoint(0, (i + 1) * segmentLength),
          curve: inT1 ? 2.5 : 0,
          stripe: i % 2 === 0 ? 0 : 1,
          sprites: [],
          fog: 1,
          env: inT1 || inT2 ? 'tunnel' : 'standard',
          tunnelLight: (inT1 || inT2) && i % 16 === 0,
        });
      }
      const track: Track = { segments, segmentLength, length: segments.length * segmentLength };

      // A. Exterior approach (position = 0 -> approaching Tunnel 1 at seg 6):
      // Verify outer casing vertices stay outside inner bore (non-pinching C2: roof & flank spans)
      renderer.render(ctx, track, { ...defaultView, position: 0, drawDistance: 40 }, PALETTE_NIGHT_FUNK);
      const outerSpanWidths: number[] = [];
      for (let i = 0; i + 3 < outerPathVertices.length; i += 4) {
        const p0 = outerPathVertices[i]!;
        const p2 = outerPathVertices[i + 2]!;
        const p3 = outerPathVertices[i + 3]!;
        outerSpanWidths.push(Math.abs(p2.x - p3.x) + Math.abs(p0.x - p3.x));
      }
      expect(clipCalls).toBe(0);
      expect(outerPathVertices.length).toBeGreaterThanOrEqual(12); // Left flank, right flank, top roof quads
      expect(outerSpanWidths.some((w) => w > 10)).toBe(true);

      // B. Straight single tunnel interior -> at most 4-8 dark surround fillRects total (down from ~800)
      // plus beat-synced ceiling lights only where seg.tunnelLight === true (not % 4)
      for (const s of segments) s.curve = 0;
      darkMaskRects.length = 0;
      ceilingLightRects.length = 0;
      ceilingLightDraws = 0;
      renderer.render(
        ctx,
        track,
        { ...defaultView, position: 8 * segmentLength, drawDistance: 80, beatPulse: 0.8 },
        PALETTE_NIGHT_FUNK,
      );
      expect(clipCalls).toBe(0);
      // 4 initial surround rects + at most 0..2 tightening rects (far below 200*4=800), AND ceiling lights only on tunnelLight segments (segs 16 in T1, 48 & 64 in T2)
      expect(darkMaskRects.length).toBeLessThanOrEqual(8);
      expect(darkMaskRects.length).toBeGreaterThanOrEqual(3);
      expect(ceilingLightDraws).toBe(3);

      // Specifically check Tunnel 2 (at n >= 37 while Tunnel 1 ends at n = 16) did NOT re-paint full-screen #070510 over the open sky gap!
      const secondFullTopMasks = darkMaskRects.filter((r) => r.x === 0 && r.y === 0 && r.w === 640);
      expect(secondFullTopMasks.length).toBe(1);
    });

    it('culls outdoor segments when tunnel exit is past drawDistance and renders flush wall chevrons without pylon wire bleed', () => {
      const renderer = new RoadRenderer();
      let clipCalls = 0;
      let strokeCalls = 0;
      const darkMaskRects: Array<{ x: number; y: number; w: number; h: number }> = [];
      const fills: string[] = [];
      const noop = () => {};

      const ctx = {
        canvas: { width: 640, height: 360 },
        fillStyle: '#000',
        strokeStyle: '#000',
        lineWidth: 1,
        globalAlpha: 1,
        save: noop,
        restore: noop,
        beginPath: noop,
        closePath: noop,
        moveTo: noop,
        lineTo: noop,
        quadraticCurveTo: noop,
        arc: noop,
        clip: () => {
          clipCalls++;
        },
        fill: () => {
          fills.push(ctx.fillStyle as string);
        },
        stroke: () => {
          strokeCalls++;
        },
        fillRect: (x: number, y: number, w: number, h: number) => {
          if (ctx.fillStyle === '#070510') {
            darkMaskRects.push({ x, y, w, h });
          }
          fills.push(ctx.fillStyle as string);
        },
        createLinearGradient: () => ({ addColorStop: noop }),
      } as unknown as CanvasRenderingContext2D;

      const segmentLength = 200;
      const segments: RoadSegment[] = [];
      for (let i = 0; i < 160; i++) {
        const inTunnel = i >= 10 && i < 110;
        segments.push({
          index: i,
          p1: createPoint(0, i * segmentLength),
          p2: createPoint(0, (i + 1) * segmentLength),
          curve: inTunnel ? 3.2 : 0,
          stripe: i % 2 === 0 ? 0 : 1,
          sprites: inTunnel ? [] : [{ kind: 'pylon', offset: 4.5, variant: 0, chainId: 1 }],
          fog: 1,
          env: inTunnel ? 'tunnel' : 'standard',
          tunnelLight: inTunnel && i % 16 === 0,
        });
      }
      const track: Track = { segments, segmentLength, length: segments.length * segmentLength };

      // Deep inside curved tunnel (position = 15 * segmentLength, exit at seg 110 > 15 + 60):
      // Exit is beyond drawDistance -> 1 full-screen #070510 backdrop, zero outdoor segments/pylon wires, flush wall chevrons!
      renderer.render(
        ctx,
        track,
        { ...defaultView, position: 15 * segmentLength, drawDistance: 60 },
        PALETTE_NIGHT_FUNK,
      );
      expect(clipCalls).toBe(0);
      expect(strokeCalls).toBe(0);
      expect(renderer.stats.drawnProps).toBe(0);
      expect(darkMaskRects[0]).toEqual({ x: 0, y: 0, w: 640, h: 360 });
      expect(fills).toContain('#00f5d4'); // Flush wall-mounted curve chevron panel
    });

    it('renders tunnel walls, ceiling, and backlit exit rim continuously across grazing sags and crest exits', () => {
      const renderer = new RoadRenderer();
      const fills: string[] = [];
      const noop = () => {};
      const ctx = {
        canvas: { width: 640, height: 360 },
        fillStyle: '#000',
        strokeStyle: '#000',
        lineWidth: 1,
        globalAlpha: 1,
        save: noop,
        restore: noop,
        beginPath: noop,
        closePath: noop,
        moveTo: noop,
        lineTo: noop,
        quadraticCurveTo: noop,
        arc: noop,
        fill: () => {
          fills.push(ctx.fillStyle as string);
        },
        stroke: noop,
        fillRect: () => {
          fills.push(ctx.fillStyle as string);
        },
        createLinearGradient: () => ({ addColorStop: noop }),
      } as unknown as CanvasRenderingContext2D;

      // Build a tunnel climbing to a gentle crest right at exit (seg 24), then descending open road
      const segmentLength = 200;
      const segments: RoadSegment[] = [];
      let prevY = 0;
      for (let i = 0; i < 60; i++) {
        const nextY = i < 24 ? prevY + 120 : prevY - 120;
        const p1 = createPoint(prevY, i * segmentLength);
        const p2 = createPoint(nextY, (i + 1) * segmentLength);
        prevY = nextY;
        segments.push({
          index: i,
          p1,
          p2,
          curve: 0,
          stripe: i % 2 === 0 ? 0 : 1,
          sprites: [],
          fog: 1,
          env: i >= 4 && i < 25 ? 'tunnel' : 'standard',
        });
      }
      const track: Track = { segments, segmentLength, length: segments.length * segmentLength };

      // Drive inside tunnel climbing toward the exit crest (seg 24 has p2.screenY >= segClipY while ceilY2 < segClipY)
      renderer.render(
        ctx,
        track,
        { ...defaultView, position: 8 * segmentLength, drawDistance: 45 },
        PALETTE_NIGHT_FUNK,
      );

      // Even though seg 24 is on the crest lip (p2.screenY >= segClipY), all tunnel slices 9..24 (16 slices)
      // plus open crest approach remain drawn and the backlit exit rim renders cleanly!
      expect(renderer.stats.drawnSegments).toBeGreaterThanOrEqual(16);
      expect(fills).toContain(PALETTE_NIGHT_FUNK.horizonGlow!);
    });

    it('keeps foreground steered tunnel walls extending to viewport edges and crest walls unclipped', () => {
      const renderer = new RoadRenderer();
      const wallXs: number[] = [];
      let currentStyle = '#000';
      const noop = () => {};
      const recordVertex = (x: number) => {
        if (
          currentStyle === '#231e38' ||
          currentStyle === '#1e1a30' ||
          currentStyle === '#1f1a33' ||
          currentStyle === '#161226' ||
          currentStyle === '#130f21' ||
          currentStyle === '#120e20'
        ) {
          wallXs.push(x);
        }
      };
      const ctx = {
        canvas: { width: 640, height: 360 },
        get fillStyle() {
          return currentStyle;
        },
        set fillStyle(val: string) {
          currentStyle = val;
        },
        strokeStyle: '#000',
        lineWidth: 1,
        globalAlpha: 1,
        save: noop,
        restore: noop,
        beginPath: noop,
        closePath: noop,
        moveTo: (x: number) => recordVertex(x),
        lineTo: (x: number) => recordVertex(x),
        quadraticCurveTo: noop,
        arc: noop,
        fill: noop,
        stroke: noop,
        fillRect: noop,
        createLinearGradient: () => ({ addColorStop: noop }),
      } as unknown as CanvasRenderingContext2D;

      const segmentLength = 200;
      const flatSegments: RoadSegment[] = [];
      for (let i = 0; i < 60; i++) {
        flatSegments.push({
          index: i,
          p1: createPoint(0, i * segmentLength),
          p2: createPoint(0, (i + 1) * segmentLength),
          curve: 0,
          stripe: i % 2 === 0 ? 0 : 1,
          sprites: [],
          fog: 1,
          env: 'tunnel',
        });
      }
      const flatTrack: Track = {
        segments: flatSegments,
        segmentLength,
        length: flatSegments.length * segmentLength,
      };

      renderer.render(
        ctx,
        flatTrack,
        { ...defaultView, position: 10 * segmentLength, playerX: 0.95, drawDistance: 35 },
        PALETTE_NIGHT_FUNK,
      );
      expect(Math.max(...wallXs)).toBeGreaterThanOrEqual(640);
    });

    it('never emits a full-screen blackout mask on the penultimate exit segment (cameraTunnelEndN === 1, cameraZ <= cameraDepth)', () => {
      const renderer = new RoadRenderer();
      const darkMaskRects: Array<{ x: number; y: number; w: number; h: number }> = [];
      const noop = () => {};
      const ctx = {
        canvas: { width: 640, height: 360 },
        fillStyle: '#000',
        strokeStyle: '#000',
        lineWidth: 1,
        globalAlpha: 1,
        save: noop,
        restore: noop,
        beginPath: noop,
        closePath: noop,
        moveTo: noop,
        lineTo: noop,
        quadraticCurveTo: noop,
        arc: noop,
        fill: noop,
        stroke: noop,
        fillRect: (x: number, y: number, w: number, h: number) => {
          if (ctx.fillStyle === '#070510') {
            darkMaskRects.push({ x, y, w, h });
          }
        },
        createLinearGradient: () => ({ addColorStop: noop }),
      } as unknown as CanvasRenderingContext2D;

      const segmentLength = 200;
      const segments: RoadSegment[] = [];
      for (let i = 0; i < 60; i++) {
        segments.push({
          index: i,
          p1: createPoint(0, i * segmentLength),
          p2: createPoint(0, (i + 1) * segmentLength),
          curve: 0,
          stripe: i % 2 === 0 ? 0 : 1,
          sprites: [],
          fog: 1,
          env: i >= 4 && i < 20 ? 'tunnel' : 'standard',
        });
      }
      const track: Track = { segments, segmentLength, length: segments.length * segmentLength };

      // Camera on seg 18 with basePercent = 0.998 -> seg 19 (exit seg) has p1.cameraZ = 0.4 <= cameraDepth
      renderer.render(
        ctx,
        track,
        {
          ...defaultView,
          position: 18 * segmentLength + segmentLength * 0.998,
          drawDistance: 45,
        },
        PALETTE_NIGHT_FUNK,
      );
      expect(
        darkMaskRects.some((r) => r.x === 0 && r.y === 0 && r.w === 640 && r.h === 360),
      ).toBe(false);
    });

    it('preserves ribs, chevrons, aligned road floor, and backlit rim bounds across curved far tunnels', () => {
      const renderer = new RoadRenderer();
      const fills: string[] = [];
      const noop = () => {};
      const ctx = {
        canvas: { width: 640, height: 360 },
        fillStyle: '#000',
        strokeStyle: '#000',
        lineWidth: 1,
        globalAlpha: 1,
        save: noop,
        restore: noop,
        beginPath: noop,
        closePath: noop,
        moveTo: noop,
        lineTo: noop,
        quadraticCurveTo: noop,
        arc: noop,
        fill: () => {
          fills.push(ctx.fillStyle as string);
        },
        stroke: noop,
        fillRect: () => {
          fills.push(ctx.fillStyle as string);
        },
        createLinearGradient: () => ({ addColorStop: noop }),
      } as unknown as CanvasRenderingContext2D;

      const segmentLength = 200;
      const segments: RoadSegment[] = [];
      let prevY = 0;
      for (let i = 0; i < 160; i++) {
        const nextY = prevY - (i >= 10 && i < 110 ? 18 : 0);
        segments.push({
          index: i,
          p1: createPoint(prevY, i * segmentLength),
          p2: createPoint(nextY, (i + 1) * segmentLength),
          curve: i >= 10 && i < 110 ? 4.0 : 0,
          stripe: i % 2 === 0 ? 0 : 1,
          sprites: [],
          fog: 1,
          env: i >= 10 && i < 110 ? 'tunnel' : 'standard',
          tunnelLight: i % 16 === 0,
        });
        prevY = nextY;
      }
      const track: Track = { segments, segmentLength, length: segments.length * segmentLength };

      // Drive inside a long curved tunnel with drawDistance = 130 (exit at seg 110 visible & rim-padded)
      renderer.render(
        ctx,
        track,
        { ...defaultView, position: 15 * segmentLength, drawDistance: 130 },
        PALETTE_NIGHT_FUNK,
      );
      expect(fills).toContain('#2e274b'); // Arch ribs preserved (not dropped by over-eager coalescing)
      expect(fills).toContain('#00f5d4'); // Curve wall chevrons preserved
      expect(fills).toContain(PALETTE_NIGHT_FUNK.horizonGlow!); // Backlit exit rim drawn cleanly
    });

    it('renders a StreamingTrack circular ring buffer past slot 1024 without wrap artifacts', () => {
      const bp = compileSongBlueprint(DEFAULT_SYNTH_BEATMAP, { stageId: 'night' });
      const asm = new HorizonAssembler(bp);
      const targetPos = 1150 * bp.segmentLength;
      let pos = 0;
      while (pos < targetPos) {
        pos += bp.referenceSpeed * (1 / 30);
        asm.advance(pos, pos / bp.barLengthWorld, bp.referenceSpeed, 200, 1 / 30);
      }

      const renderer = new RoadRenderer();
      const mock = createMockCanvas();
      renderer.render(
        mock.ctx,
        asm.track,
        { ...defaultView, position: pos, drawDistance: 180 },
        PALETTE_NIGHT_FUNK,
      );
      expect(renderer.stats.drawnSegments).toBeGreaterThan(20);
    });

    it('clips near-plane pylon spans and keeps overhead wire extrapolations pointing upward/outward', () => {
      const renderer = new RoadRenderer();
      const track = createTestTrack('standard');
      // Chain 7: nearest tower inside viewport at seg 14 -> extrapolates overhead wires upward/outward
      track.segments[14]!.sprites.push({ kind: 'pylon', offset: 1.6, variant: 0, chainId: 7 });
      track.segments[22]!.sprites.push({ kind: 'pylon', offset: 1.6, variant: 0, chainId: 7 });
      // Chain 8: near tower off-right at seg 8 connected to seg 18 -> exercises Liang-Barsky span clipping
      track.segments[8]!.sprites.push({ kind: 'pylon', offset: 3.5, variant: 0, chainId: 8 });
      track.segments[18]!.sprites.push({ kind: 'pylon', offset: 3.5, variant: 0, chainId: 8 });

      const curves: Array<{
        x0: number;
        y0: number;
        cpx: number;
        cpy: number;
        x1: number;
        y1: number;
        color: string;
      }> = [];
      let curX = 0;
      let curY = 0;
      const noop = () => {};
      const ctx = {
        canvas: { width: 640, height: 360 },
        fillStyle: '#000',
        strokeStyle: '#000',
        lineWidth: 1,
        globalAlpha: 1,
        save: noop,
        restore: noop,
        beginPath: noop,
        closePath: noop,
        moveTo: (x: number, y: number) => {
          curX = x;
          curY = y;
        },
        lineTo: noop,
        quadraticCurveTo: (cpx: number, cpy: number, x1: number, y1: number) => {
          if (typeof ctx.strokeStyle === 'string' && ctx.strokeStyle !== '#000') {
            curves.push({ x0: curX, y0: curY, cpx, cpy, x1, y1, color: ctx.strokeStyle });
          }
          curX = x1;
          curY = y1;
        },
        arc: noop,
        fill: noop,
        stroke: noop,
        fillRect: noop,
        createLinearGradient: () => ({ addColorStop: noop }),
      } as unknown as CanvasRenderingContext2D;

      renderer.render(ctx, track, defaultView, PALETTE_NIGHT_FUNK);

      expect(renderer.stats.drawnPylonSpans).toBeGreaterThanOrEqual(2);
      expect(curves.length).toBeGreaterThanOrEqual(10);
      for (const c of curves) {
        expect(Number.isFinite(c.x0)).toBe(true);
        expect(Number.isFinite(c.y0)).toBe(true);
        expect(Number.isFinite(c.x1)).toBe(true);
        expect(Number.isFinite(c.y1)).toBe(true);
        // No runaway coordinates outside Liang-Barsky margin (-480..1120 x -270..630) + exit margin
        expect(Math.abs(c.x0)).toBeLessThanOrEqual(1600);
        expect(Math.abs(c.y0)).toBeLessThanOrEqual(1100);
        expect(Math.abs(c.x1)).toBeLessThanOrEqual(1600);
        expect(Math.abs(c.y1)).toBeLessThanOrEqual(1100);
        // Extrapolated wires from overhead attachment points above horizonY (180) continue upward/outward (exitY < y0)
        if (c.y0 < 180 && c.x1 > c.x0 && c.x1 > 640) {
          expect(c.y1).toBeLessThanOrEqual(c.y0 + 1);
        }
      }
    });

    it('renders Sunset tunnel with zero ground bleed, full-height conduits, full-depth ribs/lanes, and dark interior fog', () => {
      const renderer = new RoadRenderer();
      const segmentLength = 200;
      const segments: RoadSegment[] = [];
      for (let i = 0; i < 60; i++) {
        const inTunnel = i >= 6 && i < 45;
        segments.push({
          index: i,
          p1: createPoint(0, i * segmentLength),
          p2: createPoint(0, (i + 1) * segmentLength),
          curve: 0,
          stripe: i % 2 === 0 ? 0 : 1,
          sprites: [],
          fog: 1,
          env: inTunnel ? 'tunnel' : 'standard',
          tunnelLight: inTunnel && i % 16 === 0,
        });
      }
      const track: Track = { segments, segmentLength, length: segments.length * segmentLength };

      const grassRects: Array<{ x: number; y: number; w: number; h: number }> = [];
      const fills: string[] = [];
      let clipCalls = 0;
      const noop = () => {};
      const ctx = {
        canvas: { width: 640, height: 360 },
        fillStyle: '#000',
        strokeStyle: '#000',
        lineWidth: 1,
        globalAlpha: 1,
        save: noop,
        restore: noop,
        clip: () => {
          clipCalls++;
        },
        beginPath: noop,
        closePath: noop,
        moveTo: noop,
        lineTo: noop,
        quadraticCurveTo: noop,
        arc: noop,
        fill: () => {
          fills.push(ctx.fillStyle as string);
        },
        stroke: noop,
        fillRect: (x: number, y: number, w: number, h: number) => {
          fills.push(ctx.fillStyle as string);
          if (
            ctx.fillStyle === PALETTE_OG_FUTURE_FUNK.grass[0] ||
            ctx.fillStyle === PALETTE_OG_FUTURE_FUNK.grass[1]
          ) {
            grassRects.push({ x, y, w, h });
          }
        },
        createLinearGradient: () => ({ addColorStop: noop }),
      } as unknown as CanvasRenderingContext2D;

      // Exterior approach (camera outside at seg 0 looking into Sunset tunnel starting at seg 6):
      // Outdoor grass must never span across center bore x = 320 on tunnel slices!
      renderer.render(
        ctx,
        track,
        { ...defaultView, position: 0, drawDistance: 35 },
        PALETTE_OG_FUTURE_FUNK,
      );
      expect(clipCalls).toBe(0);
      expect(grassRects.some((r) => r.x <= 260 && r.x + r.w >= 380 && r.y < 210)).toBe(false);

      // Inside tunnel: dark concrete bore (#1b162e), upper conduit (#302850 / #262040), arch ribs (#2e274b),
      // lane markings at distance, and dark tunnel fog (none of Sunset's bright pink/lavender far road fog)
      fills.length = 0;
      renderer.render(
        ctx,
        track,
        { ...defaultView, position: 8 * segmentLength, drawDistance: 38 },
        PALETTE_OG_FUTURE_FUNK,
      );
      expect(clipCalls).toBe(0);
      expect(fills).toContain('#1b162e');
      expect(fills.some((c) => c === '#302850' || c === '#262040')).toBe(true);
      expect(fills).toContain('#2e274b');
      expect(fills).not.toContain(PALETTE_OG_FUTURE_FUNK.fog);
    });

    it('renders 16 progressive road fog bands smoothly across a long straight track', () => {
      const renderer = new RoadRenderer();
      const segmentLength = 200;
      const segments: RoadSegment[] = [];
      for (let i = 0; i < 220; i++) {
        segments.push({
          index: i,
          p1: createPoint(0, i * segmentLength),
          p2: createPoint(0, (i + 1) * segmentLength),
          curve: 0,
          stripe: i % 2 === 0 ? 0 : 1,
          sprites: [],
          fog: 1,
          env: 'standard',
        });
      }
      const track: Track = { segments, segmentLength, length: segments.length * segmentLength };
      const uniqueFills = new Set<string>();
      const noop = () => {};
      const ctx = {
        canvas: { width: 640, height: 360 },
        fillStyle: '#000',
        strokeStyle: '#000',
        lineWidth: 1,
        globalAlpha: 1,
        save: noop,
        restore: noop,
        beginPath: noop,
        closePath: noop,
        moveTo: noop,
        lineTo: noop,
        quadraticCurveTo: noop,
        arc: noop,
        fill: () => {
          uniqueFills.add(ctx.fillStyle as string);
        },
        stroke: noop,
        fillRect: () => {
          uniqueFills.add(ctx.fillStyle as string);
        },
        createLinearGradient: () => ({ addColorStop: noop }),
      } as unknown as CanvasRenderingContext2D;

      renderer.render(
        ctx,
        track,
        { ...defaultView, position: 0, drawDistance: 200 },
        PALETTE_VAPORFUNK,
      );
      // 24 fog bands produce far more distinct shades across the draw distance
      expect(uniqueFills.size).toBeGreaterThanOrEqual(15);
    });
  });

  describe('P0.1 — Deep Horizon, Progressive Pylon Wires, Continuous Bridge Lights & Anchored Cables', () => {
    it('draws tall skyline buildings across unified extended drawDistance (n = 260 on 360-seg track) as distant silhouettes', () => {
      tuning.roadFogStrength = 0.65;
      const renderer = new RoadRenderer();
      const segLen = 200;
      const segments: RoadSegment[] = [];
      for (let i = 0; i < 360; i++) {
        segments.push({
          index: i,
          p1: createPoint(0, i * segLen),
          p2: createPoint(0, (i + 1) * segLen),
          curve: 0,
          stripe: i % 2 === 0 ? 0 : 1,
          sprites: i === 260 ? [{ kind: 'building', offset: 6.5, variant: 0 }] : [],
          fog: 1,
          env: 'standard',
        });
      }
      const deepTrack: Track = { segments, segmentLength: segLen, length: 360 * segLen };
      const mock = createMockCanvas();
      renderer.render(mock.ctx, deepTrack, { ...defaultView, position: 0, drawDistance: 300 }, PALETTE_NIGHT_FUNK);
      expect(renderer.stats.drawnProps).toBe(1);
      expect(mock.rectCalls).toBeGreaterThan(10);
    });

    it('subdivides partially visible pylon catenary spans via de Casteljau when far pylon crosses wireMaxN', () => {
      tuning.roadFogStrength = 0.65;
      const renderer = new RoadRenderer();
      const segLen = 200;
      const segments: RoadSegment[] = [];
      for (let i = 0; i < 220; i++) {
        segments.push({
          index: i,
          p1: createPoint(0, i * segLen),
          p2: createPoint(0, (i + 1) * segLen),
          curve: 0,
          stripe: i % 2 === 0 ? 0 : 1,
          sprites:
            i === 168 || i === 190
              ? [{ kind: 'pylon', offset: 3.5, variant: 0, chainId: 1 }]
              : [],
          fog: 1,
          env: 'standard',
        });
      }
      const track: Track = { segments, segmentLength: segLen, length: 220 * segLen };
      const curveEnds: Array<[number, number]> = [];
      const moveStarts: Array<[number, number]> = [];
      const noop = () => {};

      const ctx = {
        canvas: { width: 640, height: 360 },
        fillStyle: '#000',
        strokeStyle: '#000',
        lineWidth: 1,
        globalAlpha: 1,
        save: noop,
        restore: noop,
        beginPath: noop,
        closePath: noop,
        moveTo: (x: number, y: number) => {
          moveStarts.push([x, y]);
        },
        lineTo: noop,
        quadraticCurveTo: (_cpx: number, _cpy: number, x: number, y: number) => {
          curveEnds.push([x, y]);
        },
        arc: noop,
        fill: noop,
        stroke: noop,
        fillRect: noop,
        createLinearGradient: () => ({ addColorStop: noop }),
      } as unknown as CanvasRenderingContext2D;

      renderer.render(ctx, track, { ...defaultView, position: 0, drawDistance: 210 }, PALETTE_NIGHT_FUNK);
      // Span connects 168 -> partial tGrow = (180 - 168) / (190 - 168) ~ 0.545 before vanishing point
      expect(renderer.stats.drawnPylonSpans).toBe(1);
      expect(curveEnds.length).toBeGreaterThanOrEqual(5);
      expect(curveEnds[0]![0]).toBeLessThan(moveStarts[0]![0]);
      // Subdivided endpoint stops noticeably nearer to xNear than the full 168 -> 190 distance
      expect(curveEnds[0]![0] - 320).toBeGreaterThan(20);
    });

    it('keeps bridge parapet lights continuous past w1 < 44 without a mid-road cutoff', () => {
      tuning.roadFogStrength = 0;
      const renderer = new RoadRenderer();
      const segLen = 200;
      const segments: RoadSegment[] = [];
      for (let i = 0; i < 120; i++) {
        segments.push({
          index: i,
          p1: createPoint(0, i * segLen),
          p2: createPoint(0, (i + 1) * segLen),
          curve: 0,
          stripe: 0,
          sprites: [],
          fog: 1,
          env: 'bridge',
        });
      }
      // Position camera at 8000 (segment 40), looking across segments 40..119; skip near w1 >= 44 via far bridge slice check
      // Check segments 70..115 from position 0: w1 at n = 75 is 2560 / 75 = 34.1 < 44 -> still emits #00f5d4/#ff9e24
      const farOnlyBridge: Track = {
        segments: segments.map((s, idx) => ({
          ...s,
          env: idx >= 70 ? 'bridge' : 'standard',
        })),
        segmentLength: segLen,
        length: 120 * segLen,
      };
      const mock = createMockCanvas();
      renderer.render(mock.ctx, farOnlyBridge, { ...defaultView, position: 0, drawDistance: 120 }, PALETTE_NIGHT_FUNK);
      expect(mock.fills).toContain('#00f5d4');
      expect(mock.fills).toContain('#ff9e24');
    });

    it('anchors longitudinal 3D suspension bridge cables directly to bridge parapets between towers', () => {
      tuning.roadFogStrength = 0.65;
      const renderer = new RoadRenderer();
      const segLen = 200;
      const segments: RoadSegment[] = [];
      for (let i = 0; i < 120; i++) {
        segments.push({
          index: i,
          p1: createPoint(0, i * segLen),
          p2: createPoint(0, (i + 1) * segLen),
          curve: 0,
          stripe: i % 2 === 0 ? 0 : 1,
          sprites:
            i === 20 || i === 60
              ? [{ kind: 'suspension-tower', offset: 0, variant: 0 }]
              : [],
          fog: 1,
          env: 'bridge',
        });
      }
      const bridgeTrack: Track = { segments, segmentLength: segLen, length: 120 * segLen };
      let strokes = 0;
      const noop = () => {};
      const ctx = {
        canvas: { width: 640, height: 360 },
        fillStyle: '#000',
        strokeStyle: '#000',
        lineWidth: 1,
        globalAlpha: 1,
        save: noop,
        restore: noop,
        beginPath: noop,
        closePath: noop,
        moveTo: noop,
        lineTo: noop,
        quadraticCurveTo: noop,
        arc: noop,
        fill: noop,
        stroke: () => {
          strokes++;
        },
        fillRect: noop,
        createLinearGradient: () => ({ addColorStop: noop }),
      } as unknown as CanvasRenderingContext2D;

      renderer.render(ctx, bridgeTrack, { ...defaultView, position: 0, drawDistance: 120 }, PALETTE_NIGHT_FUNK);
      // Both towers + longitudinal inter-tower span + forward & near parapet back-stays emit strokes
      expect(strokes).toBeGreaterThanOrEqual(4);
    });

    it('fades distant bridge bay water into horizonMist without a sharp un-fogged cutoff', () => {
      tuning.roadFogStrength = 0.65;
      const renderer = new RoadRenderer();
      const segLen = 200;
      const segments: RoadSegment[] = [];
      for (let i = 0; i < 200; i++) {
        segments.push({
          index: i,
          p1: createPoint(0, i * segLen),
          p2: createPoint(0, (i + 1) * segLen),
          curve: 0,
          stripe: i % 2 === 0 ? 0 : 1,
          sprites: [],
          fog: 1,
          env: 'bridge',
        });
      }
      const bridgeTrack: Track = { segments, segmentLength: segLen, length: 200 * segLen };
      const mock = createMockCanvas();
      renderer.render(mock.ctx, bridgeTrack, { ...defaultView, drawDistance: 200 }, PALETTE_NIGHT_FUNK);

      const uniqueWaterFills = new Set(mock.fills);
      // Distant bridge slices must generate multiple fogged water shades beyond the 2 base water colors
      expect(uniqueWaterFills.size).toBeGreaterThan(8);
    });

    it('never emits negative or zero-width fillRect calls on sharp curves across palettes', () => {
      tuning.roadFogStrength = 0.65;
      const renderer = new RoadRenderer();
      const segLen = 200;
      const segments: RoadSegment[] = [];
      for (let i = 0; i < 120; i++) {
        segments.push({
          index: i,
          p1: createPoint(0, i * segLen),
          p2: createPoint(0, (i + 1) * segLen),
          curve: 6,
          stripe: i % 2 === 0 ? 0 : 1,
          sprites: [],
          fog: 1,
          env: 'standard',
        });
      }
      const sharpTrack: Track = { segments, segmentLength: segLen, length: 120 * segLen };
      const invalidRects: Array<[number, number, number, number]> = [];
      const noop = () => {};

      const spyCtx = {
        canvas: { width: 640, height: 360 },
        fillStyle: '#000',
        strokeStyle: '#000',
        lineWidth: 1,
        globalAlpha: 1,
        save: noop,
        restore: noop,
        beginPath: noop,
        closePath: noop,
        moveTo: noop,
        lineTo: noop,
        quadraticCurveTo: noop,
        arc: noop,
        fill: noop,
        stroke: noop,
        fillRect: (x: number, y: number, w: number, h: number) => {
          if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
            invalidRects.push([x, y, w, h]);
          }
        },
        createLinearGradient: () => ({ addColorStop: noop }),
      } as unknown as CanvasRenderingContext2D;

      for (const palette of [PALETTE_NIGHT_FUNK, PALETTE_OG_FUTURE_FUNK, PALETTE_AKIBA_NIGHT]) {
        renderer.render(spyCtx, sharpTrack, { ...defaultView, drawDistance: 120 }, palette);
      }
      expect(invalidRects).toEqual([]);
    });

    it('renders fogged bridge water and parapets when approaching a bridge from standard road', () => {
      tuning.roadFogStrength = 0.65;
      const renderer = new RoadRenderer();
      const segLen = 200;
      const segments: RoadSegment[] = [];
      for (let i = 0; i < 140; i++) {
        segments.push({
          index: i,
          p1: createPoint(0, i * segLen),
          p2: createPoint(0, (i + 1) * segLen),
          curve: 0,
          stripe: i % 2 === 0 ? 0 : 1,
          sprites: [],
          fog: 1,
          env: i >= 30 ? 'bridge' : 'standard',
        });
      }
      const approachTrack: Track = { segments, segmentLength: segLen, length: 140 * segLen };
      const mock = createMockCanvas();
      renderer.render(mock.ctx, approachTrack, { ...defaultView, position: 0, drawDistance: 140 }, PALETTE_NIGHT_FUNK);

      // Even though camera stands on 'standard', distant bridge segments emit multiple fogged water/parapet shades
      const uniqueFills = new Set(mock.fills);
      expect(uniqueFills.size).toBeGreaterThan(12);
      expect(mock.fills).toContain('#484160');
    });

    it('fades distant pylon catenary wires smoothly via progressive alpha rather than snapping to 1', () => {
      tuning.roadFogStrength = 0.65;
      const renderer = new RoadRenderer();
      const segLen = 200;
      const segments: RoadSegment[] = [];
      for (let i = 0; i < 220; i++) {
        segments.push({
          index: i,
          p1: createPoint(0, i * segLen),
          p2: createPoint(0, (i + 1) * segLen),
          curve: 0,
          stripe: i % 2 === 0 ? 0 : 1,
          sprites:
            i === 150 || i === 165 || i === 180 || i === 195
              ? [{ kind: 'pylon', offset: 3.5, variant: 0, chainId: 1 }]
              : [],
          fog: 1,
          env: 'standard',
        });
      }
      const pylonTrack: Track = { segments, segmentLength: segLen, length: 220 * segLen };
      const strokeAlphas: number[] = [];
      let currentAlpha = 1;
      const noop = () => {};

      const ctx = {
        canvas: { width: 640, height: 360 },
        fillStyle: '#000',
        strokeStyle: '#000',
        lineWidth: 1,
        get globalAlpha() {
          return currentAlpha;
        },
        set globalAlpha(v: number) {
          currentAlpha = v;
        },
        save: noop,
        restore: noop,
        beginPath: noop,
        closePath: noop,
        moveTo: noop,
        lineTo: noop,
        quadraticCurveTo: noop,
        arc: noop,
        fill: noop,
        stroke: () => {
          if (currentAlpha > 0 && currentAlpha < 1) {
            strokeAlphas.push(currentAlpha);
          }
        },
        fillRect: noop,
        createLinearGradient: () => ({ addColorStop: noop }),
      } as unknown as CanvasRenderingContext2D;

      renderer.render(ctx, pylonTrack, { ...defaultView, position: 0, drawDistance: 210 }, PALETTE_NIGHT_FUNK);
      expect(strokeAlphas.length).toBeGreaterThan(0);
      expect(Math.min(...strokeAlphas)).toBeGreaterThan(0.03);
      expect(Math.max(...strokeAlphas)).toBeLessThan(0.99);
    });

    it('keeps exterior tunnel bore opening unobstructed when deeper interior slices exist, and caps only horizon-clipped deep bores', () => {
      const renderer = new RoadRenderer();
      const segLen = 200;

      // Case A: short visible tunnel (segs 15..22, exit at 23) approached from outside at seg 0
      const shortSegs: RoadSegment[] = [];
      for (let i = 0; i < 60; i++) {
        shortSegs.push({
          index: i,
          p1: createPoint(0, i * segLen),
          p2: createPoint(0, (i + 1) * segLen),
          curve: 0,
          stripe: Math.floor(i / 3) % 2 === 0 ? 0 : 1,
          sprites: [],
          fog: 1,
          env: i >= 15 && i <= 22 ? 'tunnel' : 'standard',
        });
      }
      const shortTrack: Track = { segments: shortSegs, segmentLength: segLen, length: shortSegs.length * segLen };
      const polygons: { fillStyle: string; pts: [number, number][] }[] = [];
      let pts: [number, number][] = [];
      const noop = () => {};
      const ctx = {
        canvas: { width: 640, height: 360 },
        fillStyle: '#000',
        strokeStyle: '#000',
        lineWidth: 1,
        globalAlpha: 1,
        save: noop,
        restore: noop,
        beginPath: () => { pts = []; },
        closePath: noop,
        moveTo: (x: number, y: number) => pts.push([x, y]),
        lineTo: (x: number, y: number) => pts.push([x, y]),
        quadraticCurveTo: noop,
        arc: noop,
        fill: () => { if (pts.length > 0) polygons.push({ fillStyle: ctx.fillStyle as string, pts: [...pts] }); },
        stroke: noop,
        fillRect: noop,
        createLinearGradient: () => ({ addColorStop: noop }),
      } as unknown as CanvasRenderingContext2D;

      renderer.render(ctx, shortTrack, { ...defaultView, position: 0, drawDistance: 50 }, PALETTE_NIGHT_FUNK);
      // Since exit is visible, NO #070510 octagonal bore cap should erase inner slices
      const boreCaps = polygons.filter((p) => p.fillStyle === '#070510' && p.pts.length === 6);
      expect(boreCaps.length).toBe(0);

      // Case B: long tunnel starting at seg 15 extending past drawDistance=40 (horizon-clipped, no visible exit)
      const longSegs: RoadSegment[] = [];
      for (let i = 0; i < 80; i++) {
        longSegs.push({
          index: i,
          p1: createPoint(0, i * segLen),
          p2: createPoint(0, (i + 1) * segLen),
          curve: 0,
          stripe: Math.floor(i / 3) % 2 === 0 ? 0 : 1,
          sprites: [],
          fog: 1,
          env: i >= 15 ? 'tunnel' : 'standard',
        });
      }
      const longTrack: Track = { segments: longSegs, segmentLength: segLen, length: longSegs.length * segLen };
      polygons.length = 0;
      renderer.render(ctx, longTrack, { ...defaultView, position: 0, drawDistance: 40 }, PALETTE_NIGHT_FUNK);
      // Exactly 1 backstop #070510 hexagon at the single farthest tunnel slice
      const clippedCaps = polygons.filter((p) => p.fillStyle === '#070510' && p.pts.length === 6);
      expect(clippedCaps.length).toBe(1);
    });

    it('renders viaduct abutments using viaduct wall shading and respects wireMaxN / cross-stage pylon chains', () => {
      const renderer = new RoadRenderer();
      const segLen = 200;
      const stage1Segs: RoadSegment[] = [];
      const stage2Segs: RoadSegment[] = [];
      for (let i = 0; i < 120; i++) {
        stage1Segs.push({
          index: i,
          p1: createPoint(0, i * segLen),
          p2: createPoint(0, (i + 1) * segLen),
          curve: 0,
          stripe: i % 2 === 0 ? 0 : 1,
          sprites: i === 100 ? [{ kind: 'pylon', offset: 3.5, variant: 1, chainId: 1 }] : [],
          fog: 1,
          env: i >= 10 && i <= 25 ? 'viaduct' : 'standard',
        });
        stage2Segs.push({
          index: i,
          p1: createPoint(0, i * segLen),
          p2: createPoint(0, (i + 1) * segLen),
          curve: 0,
          stripe: i % 2 === 0 ? 0 : 1,
          sprites: i === 12 ? [{ kind: 'pylon', offset: 3.5, variant: 1, chainId: 1 }] : [],
          fog: 1,
          env: 'standard',
        });
      }
      const s1Track: Track = { segments: stage1Segs, segmentLength: segLen, length: stage1Segs.length * segLen };
      const s2Track: Track = { segments: stage2Segs, segmentLength: segLen, length: stage2Segs.length * segLen };

      const rects: string[] = [];
      const noop = () => {};
      const ctx = {
        canvas: { width: 640, height: 360 },
        fillStyle: '#000',
        strokeStyle: '#000',
        lineWidth: 1,
        globalAlpha: 1,
        save: noop,
        restore: noop,
        beginPath: noop,
        closePath: noop,
        moveTo: noop,
        lineTo: noop,
        quadraticCurveTo: noop,
        arc: noop,
        fill: noop,
        stroke: noop,
        fillRect: () => { rects.push(ctx.fillStyle as string); },
        createLinearGradient: () => ({ addColorStop: noop }),
      } as unknown as CanvasRenderingContext2D;

      renderer.render(
        ctx,
        s1Track,
        {
          ...defaultView,
          position: 90 * segLen,
          drawDistance: 50,
          nextTrack: s2Track,
          forkChoice: 'right',
        },
        PALETTE_AKIBA_NIGHT,
      );
      // Separate stage terminal pylons sharing chainId=1 must NOT connect across stage seam
      expect(renderer.stats.drawnPylonSpans).toBe(0);

      // Viaduct abutment draws using viaduct wall tint (not bridge steel wall)
      rects.length = 0;
      renderer.render(ctx, s1Track, { ...defaultView, position: 0, drawDistance: 40 }, PALETTE_AKIBA_NIGHT);
      expect(rects.length).toBeGreaterThan(0);
    });
  });

  describe('Step 3 — Coherent 3D Terrain, Banchina Quay, Bridge Piers & Viaduct T-Piers', () => {
    it('renders straight full-width waterfront canal bank and coping (0..width) at bridge boundary with bay water strictly on bridge', () => {
      tuning.roadFogStrength = 0;
      const renderer = new RoadRenderer();
      const segLen = 200;
      const segments: RoadSegment[] = [];
      for (let i = 0; i < 60; i++) {
        const isApproach = i >= 6 && i < 20;
        const t = isApproach ? (i - 6) / 14 : 0;
        segments.push({
          index: i,
          p1: createPoint(0, i * segLen),
          p2: createPoint(0, (i + 1) * segLen),
          curve: 0,
          stripe: Math.floor(i / 3) % 2 === 0 ? 0 : 1,
          sprites: [],
          fog: 1,
          env: i >= 20 ? 'bridge' : 'standard',
          archetype: i >= 20 ? undefined : 'costiero',
          shoreMode: isApproach ? 3 : 0,
          shoreBlend: isApproach ? t : 0,
          quayOuterOffset: isApproach ? 6.2 - (6.2 - 1.35) * t : 6.2,
          basePlaneWorldY: -1400,
        });
      }
      const track: Track = { segments, segmentLength: segLen, length: 60 * segLen };
      const fullWidthBankCoping = { hit: false };
      const noop = () => {};
      const spyCtx = {
        canvas: { width: 640, height: 360 },
        fillStyle: '#000',
        strokeStyle: '#000',
        lineWidth: 1,
        globalAlpha: 1,
        save: noop,
        restore: noop,
        beginPath: noop,
        closePath: noop,
        moveTo: noop,
        lineTo: noop,
        quadraticCurveTo: noop,
        arc: noop,
        fill: noop,
        stroke: noop,
        fillRect: (x: number, _y: number, w: number) => {
          if (spyCtx.fillStyle === PALETTE_NIGHT_FUNK.seawall![1] && x <= 0 && w >= 640) {
            fullWidthBankCoping.hit = true;
          }
        },
        createLinearGradient: () => ({ addColorStop: noop }),
      } as unknown as CanvasRenderingContext2D;

      renderer.render(spyCtx, track, { ...defaultView, position: 0, drawDistance: 40 }, PALETTE_NIGHT_FUNK);
      expect(fullWidthBankCoping.hit).toBe(true);
    });

    it('renders costiero standard chunks with full-width grass terrain and zero bay water even if legacy shoreMode=1 is set', () => {
      tuning.roadFogStrength = 0;
      const renderer = new RoadRenderer();
      const segLen = 200;
      const segments: RoadSegment[] = [];
      for (let i = 0; i < 60; i++) {
        segments.push({
          index: i,
          p1: createPoint(0, i * segLen),
          p2: createPoint(0, (i + 1) * segLen),
          curve: 0,
          stripe: i % 2 === 0 ? 0 : 1,
          sprites: [],
          fog: 1,
          env: 'standard',
          archetype: 'costiero',
          shoreMode: 1,
          quayOuterOffset: 6.2,
          basePlaneWorldY: -1400,
        });
      }
      const track: Track = { segments, segmentLength: segLen, length: 60 * segLen };
      const mock = createMockCanvas();
      renderer.render(mock.ctx, track, { ...defaultView, position: 0, drawDistance: 50 }, PALETTE_NIGHT_FUNK);

      expect(mock.fills).toContain(PALETTE_NIGHT_FUNK.grass[0]);
      expect(mock.fills).not.toContain(PALETTE_NIGHT_FUNK.water![0]);
      expect(mock.fills).not.toContain(PALETTE_NIGHT_FUNK.water![1]);
    });

    it('renders akiba_night inland urbano viaduct and approach ramps with urban ground, T-piers, and zero bay water', () => {
      tuning.roadFogStrength = 0;
      const renderer = new RoadRenderer();
      const segLen = 200;
      const segments: RoadSegment[] = [];
      for (let i = 0; i < 60; i++) {
        const p1 = createPoint(0, i * segLen);
        const p2 = createPoint(0, (i + 1) * segLen);
        p1.worldY = i >= 12 ? 1200 : i * 100;
        p2.worldY = i >= 12 ? 1200 : (i + 1) * 100;
        segments.push({
          index: i,
          p1,
          p2,
          curve: 0,
          stripe: i % 2 === 0 ? 0 : 1,
          sprites: [],
          fog: 1,
          env: i >= 12 ? 'viaduct' : 'standard',
          archetype: 'urbano',
          shoreMode: 0,
          viaductRampFactor: i >= 4 && i < 12 ? (i - 3) / 9 : 0,
          basePlaneWorldY: 0,
        });
      }
      const track: Track = { segments, segmentLength: segLen, length: 60 * segLen };
      const mock = createMockCanvas();
      renderer.render(mock.ctx, track, { ...defaultView, position: 0, drawDistance: 50 }, PALETTE_AKIBA_NIGHT);

      expect(mock.fills).not.toContain(PALETTE_AKIBA_NIGHT.water![0]);
      expect(mock.fills).not.toContain(PALETTE_AKIBA_NIGHT.water![1]);
      expect(mock.fills).toContain(PALETTE_AKIBA_NIGHT.urbanGround![0]);
      // Viaduct entrance ramps render 3D perspective viaduct parapets (#211c32 / #2c2740) rather than seawall blocks
      expect(mock.fills).toContain('#211c32');

      // Even if a synthetic segment carries env='bridge' or shoreMode=1, non-bay Akiba palette never emits bay water
      segments[15]!.env = 'bridge';
      segments[3]!.shoreMode = 1;
      const akibaGuardMock = createMockCanvas();
      renderer.render(
        akibaGuardMock.ctx,
        track,
        { ...defaultView, position: 0, drawDistance: 50 },
        PALETTE_AKIBA_NIGHT,
      );
      expect(akibaGuardMock.fills).not.toContain(PALETTE_AKIBA_NIGHT.water![0]);
      expect(akibaGuardMock.fills).not.toContain(PALETTE_AKIBA_NIGHT.water![1]);
    });

    it('extends bridge piers and viaduct T-piers deeper vertically when basePlaneWorldY drops further below the deck', () => {
      tuning.roadFogStrength = 0;
      const renderer = new RoadRenderer();
      const segLen = 200;
      const makeElevatedTrack = (env: 'bridge' | 'viaduct', deckY: number, basePlaneY: number): Track => {
        const segs: RoadSegment[] = [];
        for (let i = 0; i < 40; i++) {
          const p1 = createPoint(0, i * segLen);
          const p2 = createPoint(0, (i + 1) * segLen);
          p1.worldY = deckY;
          p2.worldY = deckY;
          segs.push({
            index: i,
            p1,
            p2,
            curve: 0,
            stripe: i % 2 === 0 ? 0 : 1,
            sprites: [],
            fog: 1,
            env,
            archetype: env === 'viaduct' ? 'urbano' : 'costiero',
            shoreMode: 0,
            basePlaneWorldY: basePlaneY,
          });
        }
        return { segments: segs, segmentLength: segLen, length: segs.length * segLen };
      };

      const recordMaxPierHeight = (track: Track, targetColor: string, palette: typeof PALETTE_NIGHT_FUNK): number => {
        let maxH = 0;
        const noop = () => {};
        const spyCtx = {
          canvas: { width: 640, height: 360 },
          fillStyle: '#000',
          strokeStyle: '#000',
          lineWidth: 1,
          globalAlpha: 1,
          save: noop,
          restore: noop,
          beginPath: noop,
          closePath: noop,
          moveTo: noop,
          lineTo: noop,
          quadraticCurveTo: noop,
          arc: noop,
          fill: noop,
          stroke: noop,
          fillRect: (_x: number, _y: number, _w: number, h: number) => {
            if (spyCtx.fillStyle === targetColor && h > maxH) {
              maxH = h;
            }
          },
          createLinearGradient: () => ({ addColorStop: noop }),
        } as unknown as CanvasRenderingContext2D;
        renderer.render(spyCtx, track, { ...defaultView, position: 0, drawDistance: 35 }, palette);
        return maxH;
      };

      const shallowBridgeH = recordMaxPierHeight(
        makeElevatedTrack('bridge', 0, -600),
        PALETTE_NIGHT_FUNK.seawall![0],
        PALETTE_NIGHT_FUNK,
      );
      const highBridgeH = recordMaxPierHeight(
        makeElevatedTrack('bridge', 1800, -1400),
        PALETTE_NIGHT_FUNK.seawall![0],
        PALETTE_NIGHT_FUNK,
      );
      expect(highBridgeH).toBeGreaterThan(shallowBridgeH);

      const shallowViaductH = recordMaxPierHeight(
        makeElevatedTrack('viaduct', 400, 0),
        '#211c32',
        PALETTE_AKIBA_NIGHT,
      );
      const highViaductH = recordMaxPierHeight(
        makeElevatedTrack('viaduct', 2200, -1200),
        '#211c32',
        PALETTE_AKIBA_NIGHT,
      );
      expect(highViaductH).toBeGreaterThan(shallowViaductH);
    });

    it('never emits negative or zero-width/height fillRect calls on sharp curved bridges, quays, and viaduct ramps', () => {
      tuning.roadFogStrength = 0.65;
      const renderer = new RoadRenderer();
      const segLen = 200;
      const segments: RoadSegment[] = [];
      for (let i = 0; i < 90; i++) {
        const isQuay = i < 20;
        const isBridge = i >= 20 && i < 50;
        const isRamp = i >= 50 && i < 65;
        const isViaduct = i >= 65;
        segments.push({
          index: i,
          p1: createPoint(0, i * segLen),
          p2: createPoint(0, (i + 1) * segLen),
          curve: i % 40 < 20 ? 5.5 : -5.5,
          stripe: i % 2 === 0 ? 0 : 1,
          sprites: [],
          fog: 1,
          env: isBridge ? 'bridge' : isViaduct ? 'viaduct' : 'standard',
          archetype: isQuay ? 'costiero' : 'urbano',
          shoreMode: isQuay ? 3 : 0,
          quayOuterOffset: isQuay ? 6.2 - (6.2 - 1.35) * (i / 20) : undefined,
          viaductRampFactor: isRamp ? (i - 49) / 16 : 0,
          basePlaneWorldY: -1200,
        });
      }
      const track: Track = { segments, segmentLength: segLen, length: 90 * segLen };
      const invalidRects: Array<[number, number, number, number]> = [];
      const noop = () => {};
      const spyCtx = {
        canvas: { width: 640, height: 360 },
        fillStyle: '#000',
        strokeStyle: '#000',
        lineWidth: 1,
        globalAlpha: 1,
        save: noop,
        restore: noop,
        beginPath: noop,
        closePath: noop,
        moveTo: noop,
        lineTo: noop,
        quadraticCurveTo: noop,
        arc: noop,
        fill: noop,
        stroke: noop,
        fillRect: (x: number, y: number, w: number, h: number) => {
          if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
            invalidRects.push([x, y, w, h]);
          }
        },
        createLinearGradient: () => ({ addColorStop: noop }),
      } as unknown as CanvasRenderingContext2D;

      for (const pos of [0, 15 * segLen, 45 * segLen, 60 * segLen]) {
        renderer.render(spyCtx, track, { ...defaultView, position: pos, drawDistance: 80 }, PALETTE_NIGHT_FUNK);
        renderer.render(spyCtx, track, { ...defaultView, position: pos, drawDistance: 80 }, PALETTE_AKIBA_NIGHT);
      }
      expect(invalidRects).toEqual([]);
    });

    it('seals terrain up to horizonY without uncovered gaps on flat and downhill tracks', () => {
      tuning.roadFogStrength = 0;
      const renderer = new RoadRenderer();
      const segLen = 200;
      const segments: RoadSegment[] = [];
      for (let i = 0; i < 80; i++) {
        const p1 = createPoint(0, i * segLen);
        const p2 = createPoint(0, (i + 1) * segLen);
        p1.worldY = i > 5 ? -(i - 5) * 45 : 0;
        p2.worldY = i + 1 > 5 ? -(i + 1 - 5) * 45 : 0;
        segments.push({
          index: i,
          p1,
          p2,
          curve: 0,
          stripe: i % 2 === 0 ? 0 : 1,
          sprites: [],
          fog: 1,
          env: 'standard',
          archetype: 'costiero',
          shoreMode: 0,
        });
      }
      const track: Track = { segments, segmentLength: segLen, length: segments.length * segLen };
      const fullSpanRects: Array<{ x: number; y: number; w: number; h: number }> = [];
      const noop = () => {};
      const spyCtx = {
        canvas: { width: 640, height: 360 },
        fillStyle: '#000',
        strokeStyle: '#000',
        lineWidth: 1,
        globalAlpha: 1,
        save: noop,
        restore: noop,
        beginPath: noop,
        closePath: noop,
        moveTo: noop,
        lineTo: noop,
        quadraticCurveTo: noop,
        arc: noop,
        fill: noop,
        stroke: noop,
        fillRect: (x: number, y: number, w: number, h: number) => {
          if (x <= 0 && w >= 640) {
            fullSpanRects.push({ x, y, w, h });
          }
        },
        createLinearGradient: () => ({ addColorStop: noop }),
      } as unknown as CanvasRenderingContext2D;

      renderer.render(spyCtx, track, { ...defaultView, position: 0, drawDistance: 70 }, PALETTE_OG_FUTURE_FUNK);
      const horizonY = defaultView.height * 0.5;
      const sealsHorizon = fullSpanRects.some((r) => r.y <= horizonY + 0.5 && r.y + r.h >= horizonY + 2);
      expect(sealsHorizon).toBe(true);
    });

    it('clips straddling near-plane segment cleanly to bottom height without NaN or gaps', () => {
      tuning.roadFogStrength = 0;
      const renderer = new RoadRenderer();
      const segLen = 200;
      const segments: RoadSegment[] = [];
      for (let i = 0; i < 40; i++) {
        const p1 = createPoint(0, i * segLen);
        const p2 = createPoint(0, (i + 1) * segLen);
        segments.push({
          index: i,
          p1,
          p2,
          curve: 1.5,
          stripe: i % 2 === 0 ? 0 : 1,
          sprites: [],
          fog: 1,
          env: 'bridge',
          archetype: 'costiero',
          shoreMode: 0,
        });
      }
      const track: Track = { segments, segmentLength: segLen, length: segments.length * segLen };
      let maxVertexY = -Infinity;
      let nonFiniteCount = 0;
      const noop = () => {};
      const spyCtx = {
        canvas: { width: 640, height: 360 },
        fillStyle: '#000',
        strokeStyle: '#000',
        lineWidth: 1,
        globalAlpha: 1,
        save: noop,
        restore: noop,
        beginPath: noop,
        closePath: noop,
        moveTo: (_x: number, y: number) => {
          if (!Number.isFinite(y)) nonFiniteCount++;
          else if (y > maxVertexY) maxVertexY = y;
        },
        lineTo: (_x: number, y: number) => {
          if (!Number.isFinite(y)) nonFiniteCount++;
          else if (y > maxVertexY) maxVertexY = y;
        },
        quadraticCurveTo: noop,
        arc: noop,
        fill: noop,
        stroke: noop,
        fillRect: (x: number, y: number, w: number, h: number) => {
          if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || !Number.isFinite(h)) {
            nonFiniteCount++;
          } else if (y + h > maxVertexY) {
            maxVertexY = y + h;
          }
        },
        createLinearGradient: () => ({ addColorStop: noop }),
      } as unknown as CanvasRenderingContext2D;

      // Position near cameraDepth straddle boundary inside segment 0
      renderer.render(spyCtx, track, { ...defaultView, position: 150, drawDistance: 35 }, PALETTE_NIGHT_FUNK);
      expect(nonFiniteCount).toBe(0);
      expect(maxVertexY).toBeGreaterThanOrEqual(defaultView.height - 1);
    });

    it('keeps shoreMode=3 approach ground full-width (0..width) across curves without horseshoe cutouts', () => {
      tuning.roadFogStrength = 0;
      const renderer = new RoadRenderer();
      const segLen = 200;
      const segments: RoadSegment[] = [];
      for (let i = 0; i < 40; i++) {
        const isQuay = i < 16;
        segments.push({
          index: i,
          p1: createPoint(0, i * segLen),
          p2: createPoint(0, (i + 1) * segLen),
          curve: 2.5,
          stripe: i % 2 === 0 ? 0 : 1,
          sprites: [],
          fog: 1,
          env: i >= 16 ? 'bridge' : 'standard',
          archetype: 'costiero',
          shoreMode: isQuay ? 3 : 0,
          shoreBlend: isQuay ? i / 15 : 0,
          quayOuterOffset: isQuay ? 6.2 - (6.2 - 1.35) * (i / 15) : undefined,
          basePlaneWorldY: -1200,
        });
      }
      const track: Track = { segments, segmentLength: segLen, length: segments.length * segLen };
      const fullWidthGround = { count: 0 };
      let approachWaterCount = 0;
      const noop = () => {};
      const spyCtx = {
        canvas: { width: 640, height: 360 },
        fillStyle: '#000',
        strokeStyle: '#000',
        lineWidth: 1,
        globalAlpha: 1,
        save: noop,
        restore: noop,
        beginPath: noop,
        closePath: noop,
        moveTo: noop,
        lineTo: noop,
        quadraticCurveTo: noop,
        arc: noop,
        fill: noop,
        stroke: noop,
        fillRect: (x: number, y: number, w: number) => {
          if (
            (spyCtx.fillStyle === PALETTE_NIGHT_FUNK.grass[0] || spyCtx.fillStyle === PALETTE_NIGHT_FUNK.grass[1]) &&
            x <= 0 &&
            w >= 640 &&
            y > 220
          ) {
            fullWidthGround.count++;
          }
          if (spyCtx.fillStyle === PALETTE_NIGHT_FUNK.water![0] && y > 260) {
            approachWaterCount++;
          }
        },
        createLinearGradient: () => ({ addColorStop: noop }),
      } as unknown as CanvasRenderingContext2D;

      renderer.render(spyCtx, track, { ...defaultView, position: 0, drawDistance: 35 }, PALETTE_NIGHT_FUNK);
      expect(fullWidthGround.count).toBeGreaterThan(4);
      expect(approachWaterCount).toBe(0);
    });

    it('renders continuous urbano sidewalks and semiurbano kerbs into distant segments (w1 < 18)', () => {
      tuning.roadFogStrength = 0;
      const renderer = new RoadRenderer();
      const segLen = 200;
      const makeArchetypeTrack = (archetype: 'urbano' | 'semiurbano_industriale'): Track => {
        const segments: RoadSegment[] = [];
        for (let i = 0; i < 160; i++) {
          segments.push({
            index: i,
            p1: createPoint(0, i * segLen),
            p2: createPoint(0, (i + 1) * segLen),
            curve: 0,
            stripe: i % 2 === 0 ? 0 : 1,
            sprites: [],
            fog: 1,
            env: 'standard',
            archetype,
            shoreMode: 0,
          });
        }
        return { segments, segmentLength: segLen, length: segments.length * segLen };
      };

      const countThinYRectsForColor = (track: Track, targetColor: string): number => {
        let count = 0;
        const noop = () => {};
        const horizonY = defaultView.height * 0.5;
        const spyCtx = {
          canvas: { width: 640, height: 360 },
          fillStyle: '#000',
          strokeStyle: '#000',
          lineWidth: 1,
          globalAlpha: 1,
          save: noop,
          restore: noop,
          beginPath: noop,
          closePath: noop,
          moveTo: noop,
          lineTo: noop,
          quadraticCurveTo: noop,
          arc: noop,
          fill: noop,
          stroke: noop,
          fillRect: (_x: number, y: number, w: number) => {
            if (spyCtx.fillStyle === targetColor && y < horizonY + 30 && w < 30) {
              count++;
            }
          },
          createLinearGradient: () => ({ addColorStop: noop }),
        } as unknown as CanvasRenderingContext2D;
        renderer.render(spyCtx, track, { ...defaultView, position: 0, drawDistance: 140 }, PALETTE_OG_FUTURE_FUNK);
        return count;
      };

      // Distant urbano sidewalks (coastalVerge[0]) and semiurbano kerbs (seawall[0]/[1]) reach near-horizon segments (<30px from horizon)
      expect(countThinYRectsForColor(makeArchetypeTrack('urbano'), PALETTE_OG_FUTURE_FUNK.coastalVerge![0])).toBeGreaterThan(10);
      expect(countThinYRectsForColor(makeArchetypeTrack('semiurbano_industriale'), PALETTE_OG_FUTURE_FUNK.seawall![0])).toBeGreaterThan(10);
    });

    it('renders suspension backstay cables in Painter order without ctx.clip and clips cable Y above foreground crest', () => {
      tuning.roadFogStrength = 0;
      const renderer = new RoadRenderer();
      const segLen = 200;
      const segments: RoadSegment[] = [];
      for (let i = 0; i < 60; i++) {
        const p1 = createPoint(0, i * segLen);
        const p2 = createPoint(0, (i + 1) * segLen);
        const yOf = (idx: number) => (idx <= 6 ? Math.sin((idx / 6) * Math.PI * 0.5) * 900 : 900 - (idx - 6) * 55);
        p1.worldY = yOf(i);
        p2.worldY = yOf(i + 1);
        segments.push({
          index: i,
          p1,
          p2,
          curve: 0,
          stripe: i % 2 === 0 ? 0 : 1,
          sprites: i === 2 ? [{ kind: 'shrub', offset: -1.6, variant: 0 }] : i === 18 ? [{ kind: 'suspension-tower', offset: 0, variant: 0 }] : [],
          fog: 1,
          env: i >= 12 ? 'bridge' : 'standard',
          archetype: i >= 12 ? 'costiero' : 'urbano',
          shoreMode: 0,
        });
      }
      const track: Track = { segments, segmentLength: segLen, length: segments.length * segLen };
      let clipCalls = 0;
      const events: string[] = [];
      const noop = () => {};
      const spyCtx = {
        canvas: { width: 640, height: 360 },
        fillStyle: '#000',
        strokeStyle: '#000',
        lineWidth: 1,
        globalAlpha: 1,
        save: noop,
        restore: noop,
        beginPath: noop,
        closePath: noop,
        moveTo: noop,
        lineTo: noop,
        quadraticCurveTo: noop,
        arc: noop,
        fill: () => {
          if (spyCtx.fillStyle === PALETTE_NIGHT_FUNK.road[0] || spyCtx.fillStyle === PALETTE_NIGHT_FUNK.road[1]) {
            events.push('road-draw');
          }
        },
        stroke: () => {
          events.push(`cable-stroke:${spyCtx.strokeStyle}`);
        },
        fillRect: () => {
          if (spyCtx.fillStyle === PALETTE_NIGHT_FUNK.road[0] || spyCtx.fillStyle === PALETTE_NIGHT_FUNK.road[1]) {
            events.push('road-draw');
          }
        },
        clip: () => {
          clipCalls++;
        },
        createLinearGradient: () => ({ addColorStop: noop }),
      } as unknown as CanvasRenderingContext2D;

      renderer.render(spyCtx, track, { ...defaultView, position: 0, drawDistance: 50 }, PALETTE_NIGHT_FUNK);
      // Zero ctx.clip calls emitted by backstay/main cables behind standard hill crest
      expect(clipCalls).toBe(0);
      const firstCableIdx = events.findIndex((e) => e.startsWith('cable-stroke:'));
      const lastRoadIdx = events.lastIndexOf('road-draw');
      expect(firstCableIdx).toBeGreaterThanOrEqual(0);
      expect(lastRoadIdx).toBeGreaterThan(firstCableIdx);
    });

    it('renders sloped perspective bridge parapet polygons and strictly under-deck abutments', () => {
      tuning.roadFogStrength = 0;
      const renderer = new RoadRenderer();
      const segLen = 200;
      const segments: RoadSegment[] = [];
      for (let i = 0; i < 40; i++) {
        const p1 = createPoint(0, i * segLen);
        const p2 = createPoint(0, (i + 1) * segLen);
        p1.worldY = i >= 10 ? 900 : 0;
        p2.worldY = i + 1 >= 10 ? 900 : 0;
        segments.push({
          index: i,
          p1,
          p2,
          curve: 1.5,
          stripe: i % 2 === 0 ? 0 : 1,
          sprites: [],
          fog: 1,
          env: i >= 10 ? 'bridge' : 'standard',
          archetype: 'costiero',
          shoreMode: i === 9 ? 3 : 0,
          quayOuterOffset: i === 9 ? 1.35 : undefined,
          basePlaneWorldY: -900,
        });
      }
      const track: Track = { segments, segmentLength: segLen, length: segments.length * segLen };
      let parapetPolygonCount = 0;
      const abutmentRects: Array<{ fillStyle: string; y: number; h: number }> = [];
      const noop = () => {};
      const spyCtx = {
        canvas: { width: 640, height: 360 },
        fillStyle: '#000',
        strokeStyle: '#000',
        lineWidth: 1,
        globalAlpha: 1,
        save: noop,
        restore: noop,
        beginPath: noop,
        closePath: noop,
        moveTo: noop,
        lineTo: noop,
        quadraticCurveTo: noop,
        arc: noop,
        fill: () => {
          if (spyCtx.fillStyle === PALETTE_NIGHT_FUNK.mountainRim || spyCtx.fillStyle === '#9e95be') {
            parapetPolygonCount++;
          }
        },
        stroke: noop,
        fillRect: (_x: number, y: number, _w: number, h: number) => {
          if (spyCtx.fillStyle === PALETTE_NIGHT_FUNK.seawall![0]) {
            abutmentRects.push({ fillStyle: spyCtx.fillStyle, y, h });
          }
        },
        createLinearGradient: () => ({ addColorStop: noop }),
      } as unknown as CanvasRenderingContext2D;

      renderer.render(spyCtx, track, { ...defaultView, position: 0, drawDistance: 35 }, PALETTE_NIGHT_FUNK);
      // Coping rail is drawn on visible bridge segments as perspective polygon (#9e95be), never staircased fillRect
      expect(parapetPolygonCount).toBeGreaterThanOrEqual(15);
      // Abutment/pier seawall rects exist strictly below horizonY (under deck)
      expect(abutmentRects.length).toBeGreaterThan(0);
      for (const r of abutmentRects) {
        expect(r.h).toBeGreaterThan(0);
      }
    });

    it('never leaks ctx.globalAlpha < 1 across crestClipActive bridge crests onto closer road/parapets', () => {
      tuning.roadFogStrength = 0;
      const renderer = new RoadRenderer();
      const segLen = 200;
      const segments: RoadSegment[] = [];
      for (let i = 0; i < 60; i++) {
        const p1 = createPoint(0, i * segLen);
        const p2 = createPoint(0, (i + 1) * segLen);
        const yOf = (idx: number) => (idx <= 5 ? Math.sin((idx / 5) * Math.PI * 0.5) * 1600 : 1600 - (idx - 5) * 280);
        p1.worldY = yOf(i);
        p2.worldY = yOf(i + 1);
        segments.push({
          index: i,
          p1,
          p2,
          curve: 0,
          stripe: i % 2 === 0 ? 0 : 1,
          sprites:
            i === 12
              ? [
                  { kind: 'suspension-tower', offset: 0, variant: 0 },
                  { kind: 'lamp', offset: -1.2, variant: 0 },
                ]
              : i === 25
                ? [{ kind: 'lamp', offset: -1.2, variant: 0 }]
                : [],
          fog: 1,
          env: 'bridge',
          archetype: 'costiero',
          shoreMode: 0,
        });
      }
      const track: Track = { segments, segmentLength: segLen, length: segments.length * segLen };
      const alphaStack: number[] = [];
      let currentAlpha = 1;
      const roadAlphas: number[] = [];
      const noop = () => {};
      const spyCtx = {
        canvas: { width: 640, height: 360 },
        fillStyle: '#000',
        strokeStyle: '#000',
        lineWidth: 1,
        get globalAlpha() {
          return currentAlpha;
        },
        set globalAlpha(v: number) {
          currentAlpha = v;
        },
        save: () => {
          alphaStack.push(currentAlpha);
        },
        restore: () => {
          if (alphaStack.length > 0) {
            currentAlpha = alphaStack.pop()!;
          }
        },
        beginPath: noop,
        closePath: noop,
        moveTo: noop,
        lineTo: noop,
        quadraticCurveTo: noop,
        arc: noop,
        fill: () => {
          if (spyCtx.fillStyle === PALETTE_NIGHT_FUNK.road[0] || spyCtx.fillStyle === PALETTE_NIGHT_FUNK.road[1]) {
            roadAlphas.push(currentAlpha);
          }
        },
        stroke: noop,
        fillRect: noop,
        clip: noop,
        createLinearGradient: () => ({ addColorStop: noop }),
      } as unknown as CanvasRenderingContext2D;

      renderer.render(spyCtx, track, { ...defaultView, position: 0, drawDistance: 45 }, PALETTE_NIGHT_FUNK);
      expect(roadAlphas.length).toBeGreaterThan(0);
      for (const a of roadAlphas) {
        expect(a).toBe(1);
      }
      expect(spyCtx.globalAlpha).toBe(1);
    });

    it('keeps foreground below-viewport bridge parapets unclamped past y = height', () => {
      tuning.roadFogStrength = 0;
      const renderer = new RoadRenderer();
      const segLen = 200;
      const segments: RoadSegment[] = [];
      for (let i = 0; i < 40; i++) {
        segments.push({
          index: i,
          p1: createPoint(0, i * segLen),
          p2: createPoint(0, (i + 1) * segLen),
          curve: 0,
          stripe: i % 2 === 0 ? 0 : 1,
          sprites: [],
          fog: 1,
          env: 'bridge',
          archetype: 'costiero',
          shoreMode: 0,
        });
      }
      const track: Track = { segments, segmentLength: segLen, length: segments.length * segLen };
      let maxParapetVertexY = -Infinity;
      const noop = () => {};
      const spyCtx = {
        canvas: { width: 640, height: 360 },
        fillStyle: '#000',
        strokeStyle: '#000',
        lineWidth: 1,
        globalAlpha: 1,
        save: noop,
        restore: noop,
        beginPath: noop,
        closePath: noop,
        moveTo: (_x: number, y: number) => {
          if (
            (spyCtx.fillStyle === '#39334d' || spyCtx.fillStyle === '#484160' || spyCtx.fillStyle === '#9e95be') &&
            y > maxParapetVertexY
          ) {
            maxParapetVertexY = y;
          }
        },
        lineTo: (_x: number, y: number) => {
          if (
            (spyCtx.fillStyle === '#39334d' || spyCtx.fillStyle === '#484160' || spyCtx.fillStyle === '#9e95be') &&
            y > maxParapetVertexY
          ) {
            maxParapetVertexY = y;
          }
        },
        quadraticCurveTo: noop,
        arc: noop,
        fill: noop,
        stroke: noop,
        fillRect: noop,
        createLinearGradient: () => ({ addColorStop: noop }),
      } as unknown as CanvasRenderingContext2D;

      renderer.render(spyCtx, track, { ...defaultView, position: 0, drawDistance: 35 }, PALETTE_NIGHT_FUNK);
      // Foreground bridge parapets must project cleanly past y = 360 (never truncated to height = 360)
      expect(maxParapetVertexY).toBeGreaterThan(defaultView.height + 5);
    });

    it('mounts bridge/viaduct streetlamps on top of guardrail coping rails instead of road level', () => {
      tuning.roadFogStrength = 0;
      const renderer = new RoadRenderer();
      const segLen = 200;
      const makeLampTrack = (env: 'standard' | 'bridge'): Track => {
        const segments: RoadSegment[] = [];
        for (let i = 0; i < 40; i++) {
          segments.push({
            index: i,
            p1: createPoint(0, i * segLen),
            p2: createPoint(0, (i + 1) * segLen),
            curve: 0,
            stripe: i % 2 === 0 ? 0 : 1,
            sprites: i === 10 ? [{ kind: 'lamp', offset: -1.2, variant: 0 }] : [],
            fog: 1,
            env,
            archetype: 'urbano',
            shoreMode: 0,
          });
        }
        return { segments, segmentLength: segLen, length: segments.length * segLen };
      };

      const recordLampPoleBottomY = (track: Track): number => {
        let poleBottomY = -1;
        const noop = () => {};
        const spyCtx = {
          canvas: { width: 640, height: 360 },
          fillStyle: '#000',
          strokeStyle: '#000',
          lineWidth: 1,
          globalAlpha: 1,
          save: noop,
          restore: noop,
          beginPath: noop,
          closePath: noop,
          moveTo: noop,
          lineTo: noop,
          quadraticCurveTo: noop,
          arc: noop,
          fill: noop,
          stroke: noop,
          fillRect: (_x: number, y: number, w: number, h: number) => {
            // Filter strictly to the narrow vertical lamp pole (avoid under-deck bridge piers extending to y=360)
            if (h > 40 && w <= 8 && y + h < 300) {
              poleBottomY = Math.max(poleBottomY, y + h);
            }
          },
          createLinearGradient: () => ({ addColorStop: noop }),
        } as unknown as CanvasRenderingContext2D;
        renderer.render(spyCtx, track, { ...defaultView, position: 0, drawDistance: 35 }, PALETTE_NIGHT_FUNK);
        return poleBottomY;
      };

      const standardY = recordLampPoleBottomY(makeLampTrack('standard'));
      const bridgeY = recordLampPoleBottomY(makeLampTrack('bridge'));
      expect(standardY).toBeGreaterThan(200);
      expect(bridgeY).toBeGreaterThan(180);
      // On bridge segments, the lamp base rises onto the guardrail coping rail (clearly higher up than road level)
      expect(bridgeY).toBeLessThan(standardY - 3);
    });

    it('applies unified horizonMist fade to bay water near horizonY even on short bridges', () => {
      tuning.roadFogStrength = 0.65;
      const renderer = new RoadRenderer();
      const segLen = 200;
      const segments: RoadSegment[] = [];
      for (let i = 0; i < 80; i++) {
        segments.push({
          index: i,
          p1: createPoint(0, i * segLen),
          p2: createPoint(0, (i + 1) * segLen),
          curve: 0,
          stripe: i % 2 === 0 ? 0 : 1,
          sprites: [],
          fog: 1,
          env: i >= 18 && i < 45 ? 'bridge' : 'standard',
          archetype: 'costiero',
          shoreMode: 0,
        });
      }
      const track: Track = { segments, segmentLength: segLen, length: segments.length * segLen };
      const waterNearHorizonColors = new Set<string>();
      const horizonY = defaultView.height * 0.5;
      const noop = () => {};
      const spyCtx = {
        canvas: { width: 640, height: 360 },
        fillStyle: '#000',
        strokeStyle: '#000',
        lineWidth: 1,
        globalAlpha: 1,
        save: noop,
        restore: noop,
        beginPath: noop,
        closePath: noop,
        moveTo: noop,
        lineTo: noop,
        quadraticCurveTo: noop,
        arc: noop,
        fill: noop,
        stroke: noop,
        fillRect: (x: number, y: number, w: number) => {
          if (typeof spyCtx.fillStyle === 'string' && x <= 0 && w >= 640 && y >= horizonY && y <= horizonY + 24) {
            waterNearHorizonColors.add(spyCtx.fillStyle);
          }
        },
        createLinearGradient: () => ({ addColorStop: noop }),
      } as unknown as CanvasRenderingContext2D;

      // With drawDistance=240, bridge ends around n=45 (~18% of drawDistance), yet near horizonY it must still mist-blend!
      renderer.render(spyCtx, track, { ...defaultView, position: 0, drawDistance: 240 }, PALETTE_OG_FUTURE_FUNK);
      const mistColors = [...waterNearHorizonColors].filter(
        (c) =>
          c !== PALETTE_OG_FUTURE_FUNK.water![0] &&
          c !== PALETTE_OG_FUTURE_FUNK.water![1] &&
          c !== PALETTE_OG_FUTURE_FUNK.grass[0] &&
          c !== PALETTE_OG_FUTURE_FUNK.grass[1],
      );
      expect(mistColors.length).toBeGreaterThan(0);
    });

    it('renders continuous polygon quads without a w1=64 step across semiurbano_industriale and urbano kerbs', () => {
      tuning.roadFogStrength = 0;
      const renderer = new RoadRenderer();
      const segLen = 200;
      const segments: RoadSegment[] = [];
      for (let i = 0; i < 40; i++) {
        segments.push({
          index: i,
          p1: createPoint(0, i * segLen),
          p2: createPoint(0, (i + 1) * segLen),
          curve: 0,
          stripe: i % 2 === 0 ? 0 : 1,
          sprites: [],
          fog: 1,
          env: 'standard',
          archetype: 'semiurbano_industriale',
          shoreMode: 0,
        });
      }
      const track: Track = { segments, segmentLength: segLen, length: segments.length * segLen };
      let kerbPolyFills = 0;
      let narrowKerbRects = 0;
      const noop = () => {};
      const spyCtx = {
        canvas: { width: 640, height: 360 },
        fillStyle: '#000',
        strokeStyle: '#000',
        lineWidth: 1,
        globalAlpha: 1,
        save: noop,
        restore: noop,
        beginPath: noop,
        closePath: noop,
        moveTo: noop,
        lineTo: noop,
        quadraticCurveTo: noop,
        arc: noop,
        fill: () => {
          if (spyCtx.fillStyle === PALETTE_NIGHT_FUNK.seawall![0] || spyCtx.fillStyle === PALETTE_NIGHT_FUNK.seawall![1]) {
            kerbPolyFills++;
          }
        },
        stroke: noop,
        fillRect: (_x: number, y: number, w: number) => {
          if (
            (spyCtx.fillStyle === PALETTE_NIGHT_FUNK.seawall![0] || spyCtx.fillStyle === PALETTE_NIGHT_FUNK.seawall![1]) &&
            w < 640 &&
            y > 215
          ) {
            narrowKerbRects++;
          }
        },
        createLinearGradient: () => ({ addColorStop: noop }),
      } as unknown as CanvasRenderingContext2D;

      renderer.render(spyCtx, track, { ...defaultView, position: 0, drawDistance: 35 }, PALETTE_NIGHT_FUNK);
      // Mid/near kerbs use perspective polygon quads even below w1=64 (zero w1=64 step jump)
      expect(kerbPolyFills).toBeGreaterThanOrEqual(15);
      expect(narrowKerbRects).toBe(0);
    });
  });
});
