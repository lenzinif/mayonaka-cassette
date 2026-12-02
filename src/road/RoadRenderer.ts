import { LANES, MAX_DRAW_DISTANCE } from '@src/config/constants';
import { tuning } from '@src/config/tuning';

const EMPTY_SPRITES: readonly RoadSprite[] = [];
import { drawKeiTruck, type TrafficManager } from '@src/entities/TrafficAndProps';
import { lerpHexColor, type StagePalette } from './palette';
import { PROP_REGISTRY } from './PropRegistry';
import { clamp01, interpolate, percentRemaining, project, smoothstep } from './RoadProjection';
import {
  createPoint,
  findSegment,
  FORK_CONVERGE_SPAN_T,
  FORK_PEAK_OUTER_LIMIT,
  FORK_TAPER_START_T,
  getEffectivePropOffset,
  getEffectiveTruckLaneOffset,
  getForkOuterLimit,
  isBayStage,
  type RoadSegment,
  type RoadSprite,
  type Track,
} from './RoadSegment';
import {
  drawProp,
  getPropWorldHeight,
  getPylonAttachmentPoints,
  setPropAtmosphere,
  setPropTheme,
} from './RoadsideProps';

/**
 * Shared horizon-clamped check for whether the camera is completely enclosed inside a tunnel bore
 * without any visible exit aperture within `drawDistance`.
 */
export function isCameraDeepInTunnel(
  track: Track,
  position: number,
  drawDistance: number,
): boolean {
  const cameraSeg = findSegment(track, position);
  if (!cameraSeg || cameraSeg.env !== 'tunnel') return false;
  const segs = track.segments;
  const segCount = segs.length;
  if (segCount <= 0) return false;
  const isStreaming = Boolean(track.isStreaming && track.ringMask !== undefined);
  const ringMask = track.ringMask ?? 0;
  const baseAbsIdx = Math.floor(position / track.segmentLength);
  const maxMat =
    isStreaming && track.headAbsSeg !== undefined
      ? Math.max(1, Math.min(segCount - 4, track.headAbsSeg - baseAbsIdx))
      : segCount;
  const lookaheadCount = Math.max(1, Math.min(Math.floor(drawDistance), maxMat));
  for (let i = 1; i < lookaheadCount; i++) {
    const checkSeg = isStreaming
      ? segs[(baseAbsIdx + i) & ringMask]!
      : segs[(cameraSeg.index + i) % segCount]!;
    if (checkSeg.env !== 'tunnel') {
      return false;
    }
  }
  return true;
}

/** Per-frame camera/view parameters. The caller owns and reuses this object. */
export interface RoadView {
  position: number;
  playerX: number;
  cameraHeight: number;
  cameraDepth: number;
  roadWidth: number;
  drawDistance: number;
  fogDensity: number;
  width: number;
  height: number;
  beatPulse?: number;
  beatIndex?: number;
  /** Normalized Groove/OVERDRIVE visual intensity (`~0.2..1.15`) driving road pulse and curb neon glow. */
  grooveIntensity?: number;
  /** World Z where the OutRun stage fork split begins (`undefined` when no fork is active). */
  forkZoneStartZ?: number;
  /** Currently selected branch at the stage fork (`'left'` = loop, `'right'` = next track). */
  forkChoice?: 'left' | 'right';
  /** Pre-generated next-stage track rendered seamlessly past `track.length` on right-fork lookahead. */
  nextTrack?: Track;
  /** Sub-frame interpolation factor in `[0, 1]` from `FixedStepper` (defaults to `1`). */
  alpha?: number;
  /** Diagnostic toggle to isolate road slices vs roadside props rasterization cost. */
  skipProps?: boolean;
  /** Diagnostic toggle to disable catenary power-line wire strokes. */
  skipPylonWires?: boolean;
  /** Diagnostic toggle to disable AI Kei Truck rendering. */
  skipTraffic?: boolean;
  /** Diagnostic flag enabling synchronous subsystem measurement. */
  syncGpuProbe?: boolean;
  /** Diagnostic A/B toggle reverting to unoptimized raster path when true. */
  legacyRaster?: boolean;
  /** Normalized sun horizontal offset in [-1, 1] driving bay water shimmer alignment. */
  sunOffsetNorm?: number;
}

/**
 * Diagnostics & performance statistics gathered during road rendering (M8 Performance Profiler).
 */
export interface RoadRenderStats {
  drawnSegments: number;
  drawnProps: number;
  drawnTrucks: number;
  drawnPylonSpans: number;
  crestClips: number;
  slicesMs: number;
  propsMs: number;
  trafficMs: number;
}

/**
 * Pseudo-3D road renderer.
 *
 * Pass 1 (near → far) projects segments, accumulating curvature into a horizontal offset.
 * Pass 2 (far → near) paints road, roadside props, and AI Kei Truck traffic with the Painter's
 * Algorithm: nearer road slices overwrite farther ones, so hill crests naturally occlude geometry
 * and traffic behind them.
 */
export class RoadRenderer {
  private readonly visible: RoadSegment[] = new Array<RoadSegment>(MAX_DRAW_DISTANCE);
  private readonly clipY = new Float64Array(MAX_DRAW_DISTANCE);
  private readonly basePlaneScreenY = new Float64Array(MAX_DRAW_DISTANCE);
  private readonly groundOccludeY = new Float64Array(MAX_DRAW_DISTANCE);
  /** 1 when the occluding horizon crest at index `n` is a bridge or viaduct segment (requiring stencil clip behind crests). */
  private readonly clipNeedsStencil = new Uint8Array(MAX_DRAW_DISTANCE);

  // --- Phase 3 Power Line Chain State (Zero GC) ---
  private static readonly MAX_CHAIN_SLOTS = 8;
  /** Meta per slot: [chainId, valid (0/1), variant, segIndex, wiredCount, farPassN] */
  private readonly chainSlotMeta = new Int32Array(RoadRenderer.MAX_CHAIN_SLOTS * 6);
  /** 5 attachment points (x, y) per slot = 10 floats */
  private readonly chainSlotPoints = new Float32Array(RoadRenderer.MAX_CHAIN_SLOTS * 10);
  /** Normalized screen-space direction (dx, dy) per attachment point (k = 0..4) per slot = 10 floats */
  private readonly chainSlotPointVec = new Float32Array(RoadRenderer.MAX_CHAIN_SLOTS * 10);
  /** Screen position [screenX, screenY] per slot = 2 floats */
  private readonly chainSlotPos = new Float32Array(RoadRenderer.MAX_CHAIN_SLOTS * 2);
  /** Scratch attachment points for current pylon = 10 floats */
  private readonly currentPylonPoints = new Float32Array(10);
  /** Scratch projected point for lookahead pylons beyond `renderDepth` (zero GC). */
  private readonly lookaheadPt = createPoint(0, 0);
  /** Scratch near-plane clipped near endpoint for segment straddling `cameraDepth` (zero GC). */
  private readonly nearClipP1 = createPoint(0, 0);
  private nearClippedSegN = -1;

  // Longitudinal suspension bridge tower tracking & Z-ordered backstay queue (Zero GC)
  private bridgeTowerActive = false;
  private bridgeTowerFarN = 0;
  private bridgeTowerLeftPeakX = 0;
  private bridgeTowerRightPeakX = 0;
  private bridgeTowerPeakY = 0;
  private pendingBackstayActive = false;
  private pendingBackstayStartN = -1;
  private pendingBackstayAnchorN = -1;
  private pendingBackstayLeftPeakX = 0;
  private pendingBackstayRightPeakX = 0;
  private pendingBackstayPeakY = 0;
  private pendingBackstayVariant = 0;
  private pendingBackstayBeatPulse = 0;
  private pendingBackstayFogBand = 0;
  private pendingBackstayLineW = 1;

  // Deferred bridge/viaduct parapet reflector lights (Zero GC) so closer wallCol slices never overwrite them
  private parapetLightCount = 0;
  private readonly parapetLightLX = new Float64Array(MAX_DRAW_DISTANCE);
  private readonly parapetLightRX = new Float64Array(MAX_DRAW_DISTANCE);
  private readonly parapetLightY = new Float64Array(MAX_DRAW_DISTANCE);
  private readonly parapetLightSize = new Float64Array(MAX_DRAW_DISTANCE);
  private readonly parapetLightColor = new Array<string>(MAX_DRAW_DISTANCE).fill('');

  // Cached bridge bay water gradient to maintain zero per-frame GC allocations
  private cachedBridgeWaterCtx: CanvasRenderingContext2D | null = null;
  private cachedBridgeWaterHeight = -1;
  private cachedBridgeWaterMist = '';
  private cachedBridgeWater0 = '';
  private cachedBridgeWater1 = '';
  private cachedBridgeWaterGrad: CanvasGradient | null = null;

  // Zero-GC state for minimal single-frame tunnel aperture surround masking & bore bounds
  private tunnelMaskEmitted = false;
  private extTunnelActive = false;
  private boreBoundsInit = false;
  private boreMinX = 0;
  private boreMaxX = 0;
  private boreMinY = 0;
  private boreMaxY = 0;

  // Pre-allocated 24-band depth fog palette + 8-band dark tunnel fog palette (Zero GC)
  private static readonly FOG_BANDS = 24;
  private static readonly TUNNEL_FOG_BANDS = 8;
  private static readonly TUNNEL_FOG_COLOR = '#0d0a1c';
  private readonly fogGrass0 = new Array<string>(RoadRenderer.FOG_BANDS).fill('');
  private readonly fogGrass1 = new Array<string>(RoadRenderer.FOG_BANDS).fill('');
  private readonly fogGrassMid = new Array<string>(RoadRenderer.FOG_BANDS).fill('');
  private readonly fogWater0 = new Array<string>(RoadRenderer.FOG_BANDS).fill('');
  private readonly fogWater1 = new Array<string>(RoadRenderer.FOG_BANDS).fill('');
  private readonly fogWaterMid = new Array<string>(RoadRenderer.FOG_BANDS).fill('');
  private readonly fogWaterShimmer = new Array<string>(RoadRenderer.FOG_BANDS).fill('');
  private readonly fogUrban0 = new Array<string>(RoadRenderer.FOG_BANDS).fill('');
  private readonly fogUrban1 = new Array<string>(RoadRenderer.FOG_BANDS).fill('');
  private readonly fogUrbanMid = new Array<string>(RoadRenderer.FOG_BANDS).fill('');
  private readonly fogIndustrial0 = new Array<string>(RoadRenderer.FOG_BANDS).fill('');
  private readonly fogIndustrial1 = new Array<string>(RoadRenderer.FOG_BANDS).fill('');
  private readonly fogIndustrialMid = new Array<string>(RoadRenderer.FOG_BANDS).fill('');
  private readonly fogCoastalVerge0 = new Array<string>(RoadRenderer.FOG_BANDS).fill('');
  private readonly fogCoastalVerge1 = new Array<string>(RoadRenderer.FOG_BANDS).fill('');
  private readonly fogCoastalVergeMid = new Array<string>(RoadRenderer.FOG_BANDS).fill('');
  private readonly fogSeawall0 = new Array<string>(RoadRenderer.FOG_BANDS).fill('');
  private readonly fogSeawall1 = new Array<string>(RoadRenderer.FOG_BANDS).fill('');
  private readonly fogRoad0 = new Array<string>(RoadRenderer.FOG_BANDS).fill('');
  private readonly fogRoad1 = new Array<string>(RoadRenderer.FOG_BANDS).fill('');
  private readonly fogRoadMid = new Array<string>(RoadRenderer.FOG_BANDS).fill('');
  private readonly fogRumble0 = new Array<string>(RoadRenderer.FOG_BANDS).fill('');
  private readonly fogRumble1 = new Array<string>(RoadRenderer.FOG_BANDS).fill('');
  private readonly fogRumbleMid = new Array<string>(RoadRenderer.FOG_BANDS).fill('');
  private readonly fogLane = new Array<string>(RoadRenderer.FOG_BANDS).fill('');
  private readonly fogLaneCoalesced = new Array<string>(RoadRenderer.FOG_BANDS).fill('');
  private readonly fogPylonWire = new Array<string>(RoadRenderer.FOG_BANDS).fill('');
  private readonly fogBridgeWall0 = new Array<string>(RoadRenderer.FOG_BANDS).fill('');
  private readonly fogBridgeWall1 = new Array<string>(RoadRenderer.FOG_BANDS).fill('');
  private readonly fogBridgeRail = new Array<string>(RoadRenderer.FOG_BANDS).fill('');
  private readonly fogBridgeJoint = new Array<string>(RoadRenderer.FOG_BANDS).fill('');
  private readonly fogBridgeLightCyan = new Array<string>(RoadRenderer.FOG_BANDS).fill('');
  private readonly fogBridgeLightAmber = new Array<string>(RoadRenderer.FOG_BANDS).fill('');
  private readonly fogViaductWall0 = new Array<string>(RoadRenderer.FOG_BANDS).fill('');
  private readonly fogViaductWall1 = new Array<string>(RoadRenderer.FOG_BANDS).fill('');
  private readonly fogViaductJoint = new Array<string>(RoadRenderer.FOG_BANDS).fill('');
  private readonly fogViaductLightAmber = new Array<string>(RoadRenderer.FOG_BANDS).fill('');
  private readonly fogSuspCableOrange = new Array<string>(RoadRenderer.FOG_BANDS).fill('');
  private readonly fogSuspCableCyan = new Array<string>(RoadRenderer.FOG_BANDS).fill('');
  private readonly fogSuspCablePink = new Array<string>(RoadRenderer.FOG_BANDS).fill('');
  private readonly fogTunnelOuter0 = new Array<string>(RoadRenderer.FOG_BANDS).fill('');
  private readonly fogTunnelOuter1 = new Array<string>(RoadRenderer.FOG_BANDS).fill('');
  private readonly fogTunnelPortal = new Array<string>(RoadRenderer.FOG_BANDS).fill('');
  private readonly fogTunnelWing = new Array<string>(RoadRenderer.FOG_BANDS).fill('');
  private readonly fogTunnelHazard = new Array<string>(RoadRenderer.FOG_BANDS).fill('');
  private readonly fogForkCyan = new Array<string>(RoadRenderer.FOG_BANDS).fill('');
  private readonly fogForkCyanDim = new Array<string>(RoadRenderer.FOG_BANDS).fill('');
  private readonly fogForkAmber = new Array<string>(RoadRenderer.FOG_BANDS).fill('');
  private readonly fogForkAmberDim = new Array<string>(RoadRenderer.FOG_BANDS).fill('');
  private readonly tunnelFogRoad0 = new Array<string>(RoadRenderer.TUNNEL_FOG_BANDS).fill('');
  private readonly tunnelFogRoad1 = new Array<string>(RoadRenderer.TUNNEL_FOG_BANDS).fill('');
  private readonly tunnelFogRumble0 = new Array<string>(RoadRenderer.TUNNEL_FOG_BANDS).fill('');
  private readonly tunnelFogRumble1 = new Array<string>(RoadRenderer.TUNNEL_FOG_BANDS).fill('');
  private readonly tunnelFogLane = new Array<string>(RoadRenderer.TUNNEL_FOG_BANDS).fill('');
  private cachedFogColor = '';
  private cachedFogHorizonMist = '';
  private cachedFogGrass0 = '';
  private cachedFogGrass1 = '';
  private cachedFogWater0 = '';
  private cachedFogWater1 = '';
  private cachedFogUrban0 = '';
  private cachedFogUrban1 = '';
  private cachedFogIndustrial0 = '';
  private cachedFogIndustrial1 = '';
  private cachedFogCoastalVerge0 = '';
  private cachedFogCoastalVerge1 = '';
  private cachedFogSeawall0 = '';
  private cachedFogSeawall1 = '';
  private cachedFogHorizonGlow = '';
  private cachedFogRoad0 = '';
  private cachedFogRoad1 = '';
  private cachedFogRumble0 = '';
  private cachedFogRumble1 = '';
  private cachedFogLane = '';
  private cachedFogMountain = '';
  private cachedFogMountainRim = '';
  private cachedFogStrength = -1;
  private cachedFogPaletteDensity = -1;
  private cachedPropSilhouette = '#070b20';
  private cachedPropAccent = '#056e68';

  private profileTick = 0;

  /** Pre-allocated rendering statistics updated every frame without GC allocations (AGENTS.md §4.3). */
  readonly stats: RoadRenderStats = {
    drawnSegments: 0,
    drawnProps: 0,
    drawnTrucks: 0,
    drawnPylonSpans: 0,
    crestClips: 0,
    slicesMs: 0,
    propsMs: 0,
    trafficMs: 0,
  };

  render(
    ctx: CanvasRenderingContext2D,
    track: Track,
    view: RoadView,
    palette: StagePalette,
    traffic?: TrafficManager,
    beatPulse = 0,
  ): void {
    this.stats.drawnSegments = 0;
    this.stats.drawnProps = 0;
    this.stats.drawnTrucks = 0;
    this.stats.drawnPylonSpans = 0;
    this.stats.crestClips = 0;
    const legacy = Boolean(view.legacyRaster);
    const sampleSubsystems = Boolean(view.syncGpuProbe || legacy) && (view.syncGpuProbe || (this.profileTick++ & 7) === 0);
    let sampleSlicesMs = 0;
    let samplePropsMs = 0;
    let sampleTrafficMs = 0;
    this.chainSlotMeta.fill(0);
    this.chainSlotPointVec.fill(0);
    setPropTheme(palette.scenery);

    const { segments, segmentLength, length: trackLength } = track;
    const isStreaming = Boolean(track.isStreaming && track.ringMask !== undefined);
    const ringMask = track.ringMask ?? 0;
    const { position, playerX, cameraDepth, roadWidth, width, height } = view;
    const alpha = view.alpha ?? 1;
    const requestedDepth = Math.min(
      Math.floor(view.drawDistance),
      MAX_DRAW_DISTANCE,
      segments.length,
    );
    const playerZ = view.cameraHeight * cameraDepth;

    const base = findSegment(track, position);
    const baseAbsIdx = Math.floor(position / segmentLength);
    const basePercent = percentRemaining(position, segmentLength);
    const maxMaterializedN =
      isStreaming && track.headAbsSeg !== undefined
        ? Math.max(1, Math.min(segments.length - 4, track.headAbsSeg - baseAbsIdx))
        : segments.length;
    const renderDepth = Math.max(1, Math.min(requestedDepth, maxMaterializedN));
    const wireMaxN = legacy ? renderDepth : Math.floor(renderDepth * 0.86);
    const playerSeg = findSegment(track, position + playerZ);
    const playerPercent = percentRemaining(position + playerZ, segmentLength);
    const cameraY =
      interpolate(playerSeg.p1.worldY, playerSeg.p2.worldY, playerPercent) + view.cameraHeight;
    const cameraXBase = playerX * roadWidth;

    const hasNextTrackLookahead =
      !isStreaming &&
      view.nextTrack !== undefined &&
      view.forkChoice === 'right' &&
      base.index + renderDepth > segments.length &&
      view.nextTrack.segments.length > 0;
    const nextTrackStartPassIdx = segments.length - base.index;

    // Refresh 24-band depth fog & horizon mist caches only on palette/tuning change (Zero GC)
    const fogStrength = Math.max(0, Math.min(1, tuning.roadFogStrength));
    const fogDensity = palette.fogDensity ?? 1.0;
    const horizonMist = palette.horizonMist ?? palette.fog;
    const horizonGlow = palette.horizonGlow ?? palette.skyHorizon;
    const waterColors = palette.water ?? palette.grass;
    const urbanColors = palette.urbanGround ?? palette.grass;
    const industrialColors = palette.industrialGround ?? palette.grass;
    const coastalVergeColors = palette.coastalVerge ?? palette.grass;
    const seawallColors = palette.seawall ?? ['#24304d', '#3e527a'];
    if (
      this.cachedFogColor !== palette.fog ||
      this.cachedFogHorizonMist !== horizonMist ||
      this.cachedFogHorizonGlow !== horizonGlow ||
      this.cachedFogGrass0 !== palette.grass[0] ||
      this.cachedFogGrass1 !== palette.grass[1] ||
      this.cachedFogWater0 !== waterColors[0] ||
      this.cachedFogWater1 !== waterColors[1] ||
      this.cachedFogUrban0 !== urbanColors[0] ||
      this.cachedFogUrban1 !== urbanColors[1] ||
      this.cachedFogIndustrial0 !== industrialColors[0] ||
      this.cachedFogIndustrial1 !== industrialColors[1] ||
      this.cachedFogCoastalVerge0 !== coastalVergeColors[0] ||
      this.cachedFogCoastalVerge1 !== coastalVergeColors[1] ||
      this.cachedFogSeawall0 !== seawallColors[0] ||
      this.cachedFogSeawall1 !== seawallColors[1] ||
      this.cachedFogRoad0 !== palette.road[0] ||
      this.cachedFogRoad1 !== palette.road[1] ||
      this.cachedFogRumble0 !== palette.rumble[0] ||
      this.cachedFogRumble1 !== palette.rumble[1] ||
      this.cachedFogLane !== palette.lane ||
      this.cachedFogMountain !== palette.mountain ||
      this.cachedFogMountainRim !== palette.mountainRim ||
      this.cachedFogStrength !== fogStrength ||
      this.cachedFogPaletteDensity !== fogDensity
    ) {
      this.cachedFogColor = palette.fog;
      this.cachedFogHorizonMist = horizonMist;
      this.cachedFogHorizonGlow = horizonGlow;
      this.cachedFogGrass0 = palette.grass[0];
      this.cachedFogGrass1 = palette.grass[1];
      this.cachedFogWater0 = waterColors[0];
      this.cachedFogWater1 = waterColors[1];
      this.cachedFogUrban0 = urbanColors[0];
      this.cachedFogUrban1 = urbanColors[1];
      this.cachedFogIndustrial0 = industrialColors[0];
      this.cachedFogIndustrial1 = industrialColors[1];
      this.cachedFogCoastalVerge0 = coastalVergeColors[0];
      this.cachedFogCoastalVerge1 = coastalVergeColors[1];
      this.cachedFogSeawall0 = seawallColors[0];
      this.cachedFogSeawall1 = seawallColors[1];
      this.cachedFogRoad0 = palette.road[0];
      this.cachedFogRoad1 = palette.road[1];
      this.cachedFogRumble0 = palette.rumble[0];
      this.cachedFogRumble1 = palette.rumble[1];
      this.cachedFogLane = palette.lane;
      this.cachedFogMountain = palette.mountain;
      this.cachedFogMountainRim = palette.mountainRim;
      this.cachedFogStrength = fogStrength;
      this.cachedFogPaletteDensity = fogDensity;

      this.cachedPropSilhouette = lerpHexColor(palette.mountain, palette.fog, 0.45);
      this.cachedPropAccent = lerpHexColor(palette.mountainRim, palette.fog, 0.55);

      const maxBand = RoadRenderer.FOG_BANDS - 1;
      for (let b = 0; b < RoadRenderer.FOG_BANDS; b++) {
        const u = b / maxBand;
        const tRaw = b === 0 ? 0 : Math.pow(u, 1.35) * 0.8;
        const tFog =
          b === 0 || fogStrength <= 0
            ? 0
            : Math.max(0, Math.min(0.88, tRaw * fogStrength * fogDensity));

        // Keep distant ground cohesive up to horizonY without dissolving into bright pink/cyan sky mist prematurely.
        const tMistTerrain =
          b === 0 || fogStrength <= 0
            ? 0
            : Math.min(0.56, Math.pow(u, 2.0) * 0.56 * Math.min(1, fogStrength * 1.25));
        const tMistRoad =
          b === 0 || fogStrength <= 0 || u <= 0.55
            ? 0
            : Math.min(0.88, Math.pow((u - 0.55) / 0.45, 1.45) * 0.88 * fogStrength);

        const baseRoad0 = tFog <= 0 ? palette.road[0] : lerpHexColor(palette.road[0], palette.fog, tFog);
        const baseRoad1 = tFog <= 0 ? palette.road[1] : lerpHexColor(palette.road[1], palette.fog, tFog);
        const baseRumble0 = tFog <= 0 ? palette.rumble[0] : lerpHexColor(palette.rumble[0], palette.fog, tFog);
        const baseRumble1 = tFog <= 0 ? palette.rumble[1] : lerpHexColor(palette.rumble[1], palette.fog, tFog);
        const baseLane = tFog <= 0 ? palette.lane : lerpHexColor(palette.lane, palette.fog, tFog);

        this.fogGrass0[b] =
          tMistTerrain <= 0 ? palette.grass[0] : lerpHexColor(palette.grass[0], horizonMist, tMistTerrain);
        this.fogGrass1[b] =
          tMistTerrain <= 0 ? palette.grass[1] : lerpHexColor(palette.grass[1], horizonMist, tMistTerrain);
        this.fogGrassMid[b] =
          fogStrength <= 0
            ? this.fogGrass1[b]!
            : lerpHexColor(this.fogGrass0[b]!, this.fogGrass1[b]!, 0.5);

        this.fogWater0[b] =
          tMistTerrain <= 0 ? waterColors[0] : lerpHexColor(waterColors[0], horizonMist, tMistTerrain);
        this.fogWater1[b] =
          tMistTerrain <= 0 ? waterColors[1] : lerpHexColor(waterColors[1], horizonMist, tMistTerrain);
        this.fogWaterMid[b] = lerpHexColor(this.fogWater0[b]!, this.fogWater1[b]!, 0.5);
        const baseShimmer = lerpHexColor(waterColors[0], horizonGlow, 0.36);
        this.fogWaterShimmer[b] =
          tMistTerrain <= 0 ? baseShimmer : lerpHexColor(baseShimmer, horizonMist, tMistTerrain);

        this.fogUrban0[b] =
          tMistTerrain <= 0 ? urbanColors[0] : lerpHexColor(urbanColors[0], horizonMist, tMistTerrain);
        this.fogUrban1[b] =
          tMistTerrain <= 0 ? urbanColors[1] : lerpHexColor(urbanColors[1], horizonMist, tMistTerrain);
        this.fogUrbanMid[b] = lerpHexColor(this.fogUrban0[b]!, this.fogUrban1[b]!, 0.5);

        this.fogIndustrial0[b] =
          tMistTerrain <= 0 ? industrialColors[0] : lerpHexColor(industrialColors[0], horizonMist, tMistTerrain);
        this.fogIndustrial1[b] =
          tMistTerrain <= 0 ? industrialColors[1] : lerpHexColor(industrialColors[1], horizonMist, tMistTerrain);
        this.fogIndustrialMid[b] = lerpHexColor(this.fogIndustrial0[b]!, this.fogIndustrial1[b]!, 0.5);

        this.fogCoastalVerge0[b] =
          tMistTerrain <= 0 ? coastalVergeColors[0] : lerpHexColor(coastalVergeColors[0], horizonMist, tMistTerrain);
        this.fogCoastalVerge1[b] =
          tMistTerrain <= 0 ? coastalVergeColors[1] : lerpHexColor(coastalVergeColors[1], horizonMist, tMistTerrain);
        this.fogCoastalVergeMid[b] = lerpHexColor(this.fogCoastalVerge0[b]!, this.fogCoastalVerge1[b]!, 0.5);

        this.fogSeawall0[b] =
          tMistTerrain <= 0 ? seawallColors[0] : lerpHexColor(seawallColors[0], horizonMist, tMistTerrain);
        this.fogSeawall1[b] =
          tMistTerrain <= 0 ? seawallColors[1] : lerpHexColor(seawallColors[1], horizonMist, tMistTerrain);

        this.fogRoad0[b] =
          tMistRoad <= 0 ? baseRoad0 : lerpHexColor(baseRoad0, horizonMist, tMistRoad);
        this.fogRoad1[b] =
          tMistRoad <= 0 ? baseRoad1 : lerpHexColor(baseRoad1, horizonMist, tMistRoad);
        this.fogRoadMid[b] = lerpHexColor(this.fogRoad0[b]!, this.fogRoad1[b]!, 0.5);

        this.fogRumble0[b] =
          tMistRoad <= 0 ? baseRumble0 : lerpHexColor(baseRumble0, horizonMist, tMistRoad);
        this.fogRumble1[b] =
          tMistRoad <= 0 ? baseRumble1 : lerpHexColor(baseRumble1, horizonMist, tMistRoad);
        this.fogRumbleMid[b] = lerpHexColor(this.fogRumble0[b]!, this.fogRumble1[b]!, 0.5);

        this.fogLane[b] =
          tMistRoad <= 0 ? baseLane : lerpHexColor(baseLane, horizonMist, tMistRoad);
        this.fogLaneCoalesced[b] = lerpHexColor(
          this.fogRoadMid[b]!,
          this.fogLane[b]!,
          b >= maxBand - 2 ? 0.35 : 0.72,
        );
        this.fogPylonWire[b] =
          tMistTerrain <= 0 ? '#2d1c4a' : lerpHexColor('#2d1c4a', horizonMist, tMistTerrain);

        this.fogBridgeWall0[b] =
          tMistTerrain <= 0 ? '#484160' : lerpHexColor('#484160', horizonMist, tMistTerrain);
        this.fogBridgeWall1[b] =
          tMistTerrain <= 0 ? '#39334d' : lerpHexColor('#39334d', horizonMist, tMistTerrain);
        this.fogBridgeRail[b] =
          tMistTerrain <= 0 ? '#9e95be' : lerpHexColor('#9e95be', horizonMist, tMistTerrain);
        this.fogBridgeJoint[b] =
          tMistTerrain <= 0 ? '#5c5478' : lerpHexColor('#5c5478', horizonMist, tMistTerrain);
        this.fogBridgeLightCyan[b] =
          tMistTerrain <= 0 ? '#00f5d4' : lerpHexColor('#00f5d4', horizonMist, tMistTerrain);
        this.fogBridgeLightAmber[b] =
          tMistTerrain <= 0 ? '#ff9e24' : lerpHexColor('#ff9e24', horizonMist, tMistTerrain);
        this.fogViaductWall0[b] =
          tMistTerrain <= 0 ? '#2c2740' : lerpHexColor('#2c2740', horizonMist, tMistTerrain);
        this.fogViaductWall1[b] =
          tMistTerrain <= 0 ? '#211c32' : lerpHexColor('#211c32', horizonMist, tMistTerrain);
        this.fogViaductJoint[b] =
          tMistTerrain <= 0 ? '#474063' : lerpHexColor('#474063', horizonMist, tMistTerrain);
        this.fogViaductLightAmber[b] =
          tMistTerrain <= 0 ? '#ffaa00' : lerpHexColor('#ffaa00', horizonMist, tMistTerrain);
        this.fogSuspCableOrange[b] =
          tMistTerrain <= 0 ? '#fff2c2' : lerpHexColor('#fff2c2', horizonMist, tMistTerrain);
        this.fogSuspCableCyan[b] =
          tMistTerrain <= 0 ? '#00f5d4' : lerpHexColor('#00f5d4', horizonMist, tMistTerrain);
        this.fogSuspCablePink[b] =
          tMistTerrain <= 0 ? '#ff9eec' : lerpHexColor('#ff9eec', horizonMist, tMistTerrain);
        this.fogTunnelOuter0[b] =
          tMistTerrain <= 0 ? '#1b162e' : lerpHexColor('#1b162e', horizonMist, tMistTerrain);
        this.fogTunnelOuter1[b] =
          tMistTerrain <= 0 ? '#151126' : lerpHexColor('#151126', horizonMist, tMistTerrain);
        this.fogTunnelPortal[b] =
          tMistTerrain <= 0 ? '#2d2645' : lerpHexColor('#2d2645', horizonMist, tMistTerrain);
        this.fogTunnelWing[b] =
          tMistTerrain <= 0 ? '#1f1a36' : lerpHexColor('#1f1a36', horizonMist, tMistTerrain);
        this.fogTunnelHazard[b] =
          tMistTerrain <= 0 ? '#ffaa00' : lerpHexColor('#ffaa00', horizonMist, tMistTerrain);
        this.fogForkCyan[b] =
          tMistRoad <= 0 ? '#05d9e8' : lerpHexColor('#05d9e8', horizonMist, tMistRoad);
        this.fogForkCyanDim[b] =
          tMistRoad <= 0 ? '#096a78' : lerpHexColor('#096a78', horizonMist, tMistRoad);
        this.fogForkAmber[b] =
          tMistRoad <= 0 ? '#ffd319' : lerpHexColor('#ffd319', horizonMist, tMistRoad);
        this.fogForkAmberDim[b] =
          tMistRoad <= 0 ? '#8c7214' : lerpHexColor('#8c7214', horizonMist, tMistRoad);
      }

      for (let b = 0; b < RoadRenderer.TUNNEL_FOG_BANDS; b++) {
        const tTun =
          b === 0 || fogStrength <= 0
            ? 0
            : Math.pow(b / (RoadRenderer.TUNNEL_FOG_BANDS - 1), 1.2) * 0.58 * fogStrength;
        this.tunnelFogRoad0[b] =
          tTun <= 0
            ? palette.road[0]
            : lerpHexColor(palette.road[0], RoadRenderer.TUNNEL_FOG_COLOR, tTun);
        this.tunnelFogRoad1[b] =
          tTun <= 0
            ? palette.road[1]
            : lerpHexColor(palette.road[1], RoadRenderer.TUNNEL_FOG_COLOR, tTun);
        this.tunnelFogRumble0[b] =
          tTun <= 0
            ? palette.rumble[0]
            : lerpHexColor(palette.rumble[0], RoadRenderer.TUNNEL_FOG_COLOR, tTun);
        this.tunnelFogRumble1[b] =
          tTun <= 0
            ? palette.rumble[1]
            : lerpHexColor(palette.rumble[1], RoadRenderer.TUNNEL_FOG_COLOR, tTun);
        this.tunnelFogLane[b] =
          tTun <= 0
            ? palette.lane
            : lerpHexColor(palette.lane, RoadRenderer.TUNNEL_FOG_COLOR, tTun);
      }
    }
    setPropAtmosphere(palette.fog, this.cachedPropSilhouette, this.cachedPropAccent);

    const horizonY = Math.floor(height * 0.5);
    const isBayPalette = isBayStage(palette.id);
    const cameraSeg = findSegment(track, view.position);
    const isCameraOnBridge = cameraSeg ? cameraSeg.env === 'bridge' : false;
    const isCameraInTunnel = cameraSeg ? cameraSeg.env === 'tunnel' : false;
    const isCameraOnWaterShore =
      isBayPalette && cameraSeg ? cameraSeg.shoreMode === 3 : false;

    // Pass 1: front-to-back projection & hill-crest occlusion horizon (maxy).
    let x = 0;
    let dx = -(base.curve * basePercent);
    let maxy = height;
    let crestIsElevated = isCameraOnBridge || (cameraSeg ? cameraSeg.env === 'viaduct' : false);
    let crestHasOpenSides = crestIsElevated || isCameraOnWaterShore;
    let hasVisibleWater = (isBayPalette && isCameraOnBridge) || isCameraOnWaterShore;
    let hasVisibleViaduct = cameraSeg ? cameraSeg.env === 'viaduct' : false;
    let waterBotY = isBayPalette && isCameraOnBridge ? height : horizonY;
    let firstWaterN = isCameraOnBridge || isCameraOnWaterShore ? 0 : -1;
    let landMinYBeforeWater = height;
    let farHorizonSeg: RoadSegment | null = null;
    this.nearClippedSegN = -1;
    let cameraTunnelEndN = -1;
    let leftCameraTunnel = false;
    for (let n = 0; n < renderDepth; n++) {
      const isNextSeg = hasNextTrackLookahead && n >= nextTrackStartPassIdx;
      const seg = isStreaming
        ? segments[(baseAbsIdx + n) & ringMask]!
        : isNextSeg
          ? view.nextTrack!.segments[(n - nextTrackStartPassIdx) % view.nextTrack!.segments.length]!
          : segments[(base.index + n) % segments.length]!;
      const cameraZ = isStreaming
        ? position
        : isNextSeg
          ? position - trackLength
          : position - (seg.index < base.index ? trackLength : 0);
      const nRatio = renderDepth > 0 ? n / renderDepth : 0;
      seg.fog = legacy || fogStrength <= 0 ? 1 : clamp01(1 - nRatio * fogStrength);
      project(seg.p1, cameraXBase - x, cameraY, cameraZ, cameraDepth, width, height, roadWidth);
      project(
        seg.p2,
        cameraXBase - x - dx,
        cameraY,
        cameraZ,
        cameraDepth,
        width,
        height,
        roadWidth,
      );

      // Zero-GC 3D near-plane clip when segment straddles z = cameraDepth (prevents n=0 bridge/road holes)
      const isNearStraddle =
        this.nearClippedSegN === -1 &&
        seg.p1.cameraZ <= cameraDepth &&
        seg.p2.cameraZ > cameraDepth;
      if (isNearStraddle) {
        const zNear = cameraDepth + Math.min(0.5, (seg.p2.cameraZ - cameraDepth) * 0.5);
        const tNear = clamp01(
          (zNear - seg.p1.cameraZ) / Math.max(0.0001, seg.p2.cameraZ - seg.p1.cameraZ),
        );
        const nCamX = seg.p1.cameraX + (seg.p2.cameraX - seg.p1.cameraX) * tNear;
        const nCamY = seg.p1.cameraY + (seg.p2.cameraY - seg.p1.cameraY) * tNear;
        const nCamZ = seg.p1.cameraZ + (seg.p2.cameraZ - seg.p1.cameraZ) * tNear;
        const nScale = cameraDepth / nCamZ;
        const halfW = width * 0.5;
        this.nearClipP1.cameraX = nCamX;
        this.nearClipP1.cameraY = nCamY;
        this.nearClipP1.cameraZ = nCamZ;
        this.nearClipP1.scale = nScale;
        this.nearClipP1.screenX = halfW + nScale * nCamX * halfW;
        this.nearClipP1.screenY = height * 0.5 - nScale * nCamY * (height * 0.5);
        this.nearClipP1.screenW = nScale * roadWidth * halfW;
        this.nearClippedSegN = n;
      }

      const effP1Z = isNearStraddle ? this.nearClipP1.cameraZ : seg.p1.cameraZ;
      const effP1ScreenY = isNearStraddle ? this.nearClipP1.screenY : seg.p1.screenY;
      const effP1Scale = isNearStraddle ? this.nearClipP1.scale : seg.p1.scale;

      this.basePlaneScreenY[n] =
        seg.basePlaneWorldY !== undefined && effP1Z > cameraDepth
          ? Math.max(
              horizonY,
              Math.min(
                height,
                height * 0.5 - effP1Scale * (seg.basePlaneWorldY - cameraY) * (height * 0.5),
              ),
            )
          : height;
      const segHasWater =
        isBayPalette && (seg.env === 'bridge' || seg.shoreMode === 3);
      if (segHasWater) {
        hasVisibleWater = true;
        if (firstWaterN === -1) firstWaterN = n;
        if (effP1Z > cameraDepth) {
          waterBotY = Math.max(waterBotY, Math.min(maxy, effP1ScreenY));
        }
      } else if (firstWaterN === -1 && seg.p2.cameraZ > cameraDepth) {
        const clampedLandY = Math.max(horizonY, Math.min(height, seg.p2.screenY));
        if (clampedLandY < landMinYBeforeWater) {
          landMinYBeforeWater = clampedLandY;
        }
      }
      if (seg.env === 'viaduct') {
        hasVisibleViaduct = true;
      }
      x += dx;
      dx += seg.curve;
      this.visible[n] = seg;
      this.clipY[n] = maxy;
      this.clipNeedsStencil[n] = crestIsElevated ? 1 : 0;
      this.groundOccludeY[n] = crestHasOpenSides ? height : maxy;

      if (isCameraInTunnel && !leftCameraTunnel) {
        if (seg.env === 'tunnel') {
          cameraTunnelEndN = n;
        } else {
          leftCameraTunnel = true;
        }
      }

      if (effP1Z > cameraDepth && seg.p2.screenY < effP1ScreenY && seg.p2.screenY < maxy) {
        maxy = seg.p2.screenY;
        farHorizonSeg = seg;
        crestIsElevated = seg.env === 'bridge' || seg.env === 'viaduct';
        crestHasOpenSides = crestIsElevated || (isBayPalette && seg.shoreMode === 3);
      } else if (!farHorizonSeg && seg.p2.cameraZ > cameraDepth) {
        farHorizonSeg = seg;
      }
    }

    // Pre-scan materialized lookahead beyond renderDepth for pylons so catenary wires emerge
    // progressively pixel-by-pixel via de Casteljau without waiting for far pylon to enter drawDistance.
    if (!legacy && !view.skipPylonWires && !view.skipProps && !isCameraInTunnel && !hasNextTrackLookahead) {
      const lookaheadMaxN = isStreaming
        ? Math.min(renderDepth + 64, maxMaterializedN)
        : Math.min(renderDepth + 64, segments.length);
      for (let n = renderDepth; n < lookaheadMaxN; n++) {
        const seg = isStreaming
          ? segments[(baseAbsIdx + n) & ringMask]!
          : segments[(base.index + n) % segments.length]!;
        const spList = seg.sprites;
        for (let i = 0; i < spList.length; i++) {
          const sp = spList[i]!;
          if (sp.kind !== 'pylon' || sp.chainId === undefined) continue;
          const chainId = sp.chainId;
          let existingSlot = -1;
          let freeSlot = -1;
          for (let s = 0; s < RoadRenderer.MAX_CHAIN_SLOTS; s++) {
            if (this.chainSlotMeta[s * 6 + 1] === 1) {
              if (this.chainSlotMeta[s * 6] === chainId) {
                existingSlot = s;
                break;
              }
            } else if (freeSlot === -1) {
              freeSlot = s;
            }
          }
          if (existingSlot === -1 && freeSlot !== -1) {
            const pt = this.lookaheadPt;
            pt.worldX = seg.p1.worldX;
            pt.worldY = seg.p1.worldY;
            pt.worldZ = seg.p1.worldZ;
            const cameraZ = isStreaming
              ? position
              : position - (seg.index < base.index ? trackLength : 0);
            project(pt, cameraXBase - x, cameraY, cameraZ, cameraDepth, width, height, roadWidth);
            if (pt.cameraZ > cameraDepth) {
              const effOff = getEffectivePropOffset(
                sp.offset,
                pt.worldZ,
                trackLength,
                view.forkZoneStartZ,
                view.forkChoice,
              );
              const sx = pt.screenX + pt.screenW * effOff;
              const scaledPpu = ((pt.scale * width) / 2) * (roadWidth / 2000);
              const propPpu = scaledPpu * (sp.scale ?? 1);
              getPylonAttachmentPoints(sx, pt.screenY, propPpu, this.currentPylonPoints, 0, sp.variant);
              const pOffset = freeSlot * 10;
              this.chainSlotMeta[freeSlot * 6] = chainId;
              this.chainSlotMeta[freeSlot * 6 + 1] = 1;
              this.chainSlotMeta[freeSlot * 6 + 2] = sp.variant;
              this.chainSlotMeta[freeSlot * 6 + 3] = seg.index;
              this.chainSlotMeta[freeSlot * 6 + 4] = 0;
              this.chainSlotMeta[freeSlot * 6 + 5] = n;
              this.chainSlotPos[freeSlot * 2] = sx;
              this.chainSlotPos[freeSlot * 2 + 1] = pt.screenY;
              for (let k = 0; k < 10; k++) {
                this.chainSlotPoints[pOffset + k] = this.currentPylonPoints[k]!;
                this.chainSlotPointVec[pOffset + k] = 0;
              }
            }
          }
        }
        x += dx;
        dx += seg.curve;
      }
    }

    let isTunnelExitVisible = false;
    if (isCameraInTunnel && leftCameraTunnel && cameraTunnelEndN >= 0) {
      const endSeg = this.visible[cameraTunnelEndN]!;
      if (cameraTunnelEndN === 0 || endSeg.p1.cameraZ <= cameraDepth) {
        isTunnelExitVisible = true;
      } else {
        const endCeilY2 = endSeg.p2.screenY - Math.max(3, endSeg.p2.screenW * 1.16);
        isTunnelExitVisible = endCeilY2 < this.clipY[cameraTunnelEndN]!;
      }
    }

    this.tunnelMaskEmitted = false;
    this.extTunnelActive = false;
    this.boreBoundsInit = false;
    this.boreMinX = 0;
    this.boreMaxX = width;
    this.boreMinY = 0;
    this.boreMaxY = height;

    this.bridgeTowerActive = false;
    this.pendingBackstayActive = false;
    this.parapetLightCount = 0;

    // Pass 2: painter's algorithm (back-to-front).
    let pass2StartN = renderDepth - 1;
    if (isCameraInTunnel && !isTunnelExitVisible) {
      ctx.fillStyle = '#070510';
      ctx.fillRect(0, 0, width, height);
      this.tunnelMaskEmitted = true;
      if (cameraTunnelEndN >= 0) {
        pass2StartN = Math.min(renderDepth - 1, cameraTunnelEndN);
      }
    } else {
      // Mandatory horizon seal: cover [horizonY, maxy + 2] so downhill dips & horizon cutoffs never expose sky mist below horizonY.
      const horizonSeg = farHorizonSeg ?? this.visible[pass2StartN];
      const horizonIsBayBridge =
        isBayPalette && (isCameraOnBridge || horizonSeg?.env === 'bridge');
      const sealBotY = Math.min(height, Math.ceil(maxy) + 2);
      const sealH = sealBotY - horizonY;
      if (sealH > 0 && !horizonIsBayBridge) {
        const farBand = RoadRenderer.FOG_BANDS - 1;
        const farArch = horizonSeg?.archetype;
        ctx.fillStyle =
          farArch === 'urbano'
            ? this.fogUrbanMid[farBand]!
            : farArch === 'semiurbano_industriale'
              ? this.fogIndustrialMid[farBand]!
              : this.fogGrassMid[farBand]!;
        ctx.fillRect(0, horizonY, width, sealH);
      }

      if (isBayPalette && hasVisibleWater) {
        // Pre-fill palette-harmonized bay water surface (clamped behind foreground land crests)
        const bridgeWaterStart = fogStrength <= 0 ? waterColors[0] : horizonMist;
        if (typeof ctx.createLinearGradient === 'function') {
          if (
            this.cachedBridgeWaterCtx !== ctx ||
            this.cachedBridgeWaterHeight !== height ||
            this.cachedBridgeWaterMist !== bridgeWaterStart ||
            this.cachedBridgeWater0 !== waterColors[0] ||
            this.cachedBridgeWater1 !== waterColors[1] ||
            !this.cachedBridgeWaterGrad
          ) {
            const wGrad = ctx.createLinearGradient(0, horizonY, 0, height);
            wGrad.addColorStop(0, bridgeWaterStart);
            wGrad.addColorStop(0.14, waterColors[0]);
            wGrad.addColorStop(0.32, waterColors[1]);
            wGrad.addColorStop(1, waterColors[1]);
            this.cachedBridgeWaterCtx = ctx;
            this.cachedBridgeWaterHeight = height;
            this.cachedBridgeWaterMist = bridgeWaterStart;
            this.cachedBridgeWater0 = waterColors[0];
            this.cachedBridgeWater1 = waterColors[1];
            this.cachedBridgeWaterGrad = wGrad;
          }
          ctx.fillStyle = this.cachedBridgeWaterGrad;
        } else {
          ctx.fillStyle = waterColors[1];
        }
        const prefillMaxRaw = isCameraOnBridge ? Math.ceil(maxy) + 2 : Math.ceil(waterBotY) + 2;
        const prefillMaxY =
          !isCameraOnBridge && !isCameraOnWaterShore && firstWaterN > 0
            ? Math.min(prefillMaxRaw, Math.ceil(landMinYBeforeWater) + 1)
            : prefillMaxRaw;
        const waterTopStripH = Math.max(0, Math.min(height, prefillMaxY) - horizonY);
        if (waterTopStripH > 0) {
          ctx.fillRect(0, horizonY, width, waterTopStripH);
        }
      }
    }

    // Pass 2A: Zero-GC coalesced background bay water stripes & elevated viaduct lower-ground stripes
    // drawn BEFORE piers, seawalls, and under-deck structures so downward geometry never gets erased.
    if (!(isCameraInTunnel && !isTunnelExitVisible) && ((isBayPalette && hasVisibleWater) || hasVisibleViaduct)) {
      const sunNorm = view.sunOffsetNorm ?? 0;
      const waterClampY =
        !isCameraOnBridge && !isCameraOnWaterShore && firstWaterN > 0
          ? landMinYBeforeWater + 1
          : height;
      let runKind = 0; // 0 none, 1 water, 2 viaduct-urban, 3 viaduct-grass
      let runStripe = -1;
      let runBand = -1;
      let runTopY = 0;
      let runBotY = 0;
      let runShimmer = false;

      for (let n = pass2StartN; n >= 0; n--) {
        const seg = this.visible[n]!;
        const { p1, p2 } = seg;
        const p1Valid = p1.cameraZ > cameraDepth || n === this.nearClippedSegN;
        if (!p1Valid) {
          if (runKind !== 0) {
            this.flushBgRun(ctx, width, horizonY, sunNorm, runKind, runStripe, runBand, runTopY, runBotY, runShimmer);
            runKind = 0;
          }
          continue;
        }
        const effP1Y = n === this.nearClippedSegN ? this.nearClipP1.screenY : p1.screenY;
        const shore = seg.shoreMode ?? 0;
        const isW = isBayPalette && (seg.env === 'bridge' || shore === 3);
        const isV = seg.env === 'viaduct';
        if (!isW && !isV) {
          if (runKind !== 0) {
            this.flushBgRun(ctx, width, horizonY, sunNorm, runKind, runStripe, runBand, runTopY, runBotY, runShimmer);
            runKind = 0;
          }
          continue;
        }
        const sClip = this.clipY[n]!;
        if (p2.screenY >= effP1Y || p2.screenY >= sClip) {
          if (runKind !== 0) {
            this.flushBgRun(ctx, width, horizonY, sunNorm, runKind, runStripe, runBand, runTopY, runBotY, runShimmer);
            runKind = 0;
          }
          continue;
        }
        const yBotRaw = Math.min(effP1Y, sClip);
        const yBot = isW && !isV ? Math.min(yBotRaw, waterClampY) : yBotRaw;
        const yTop = isW && !isV ? Math.max(horizonY, p2.screenY - 1) : p2.screenY - 1;
        if (yBot <= yTop) continue;

        const nRatio = renderDepth > 0 ? n / renderDepth : 0;
        const fb =
          legacy || fogStrength <= 0 || nRatio < 0.25
            ? 0
            : Math.min(
                RoadRenderer.FOG_BANDS - 1,
                1 + Math.floor(((nRatio - 0.25) / 0.75) * (RoadRenderer.FOG_BANDS - 1)),
              );
        const kind =
          isW && !isV
            ? 1
            : seg.archetype === 'urbano'
              ? 2
              : seg.archetype === 'semiurbano_industriale'
                ? 3
                : 4;
        const effectiveStripe = n > 55 ? 0 : seg.stripe;
        const wantShimmer = kind === 1 && n <= 45 && seg.stripe === 0 && p1.screenW >= 20;

        if (
          runKind === kind &&
          runStripe === effectiveStripe &&
          runBand === fb &&
          !wantShimmer &&
          !runShimmer &&
          yTop <= runBotY + 1.5
        ) {
          if (yTop < runTopY) runTopY = yTop;
          if (yBot > runBotY) runBotY = yBot;
        } else {
          if (runKind !== 0) {
            this.flushBgRun(ctx, width, horizonY, sunNorm, runKind, runStripe, runBand, runTopY, runBotY, runShimmer);
          }
          runKind = kind;
          runStripe = effectiveStripe;
          runBand = fb;
          runTopY = yTop;
          runBotY = yBot;
          runShimmer = wantShimmer;
        }
      }
      if (runKind !== 0) {
        this.flushBgRun(ctx, width, horizonY, sunNorm, runKind, runStripe, runBand, runTopY, runBotY, runShimmer);
      }
    }

    // Zero-gap distant slice coalescing state (prevents sky slits on distant hills while keeping low draw counts)
    let coalesceTopY = Number.POSITIVE_INFINITY;
    let coalesceEnv: RoadSegment['env'] | null = null;
    let coalesceCount = 0;
    let coalesceFarSeg: RoadSegment | null = null;

    for (let n = pass2StartN; n >= 0; n--) {
      const isNextSeg = hasNextTrackLookahead && n >= nextTrackStartPassIdx;
      const seg = this.visible[n]!;
      const { p1, p2 } = seg;
      const isNearClip = n === this.nearClippedSegN;
      const effP1 = isNearClip ? this.nearClipP1 : p1;
      if (effP1.cameraZ <= cameraDepth) {
        coalesceTopY = Number.POSITIVE_INFINITY;
        coalesceEnv = null;
        coalesceCount = 0;
        coalesceFarSeg = null;
        if (
          !view.skipProps &&
          !isCameraInTunnel &&
          this.pendingBackstayActive &&
          (n <= this.pendingBackstayAnchorN || n === 0)
        ) {
          this.flushPendingBridgeBackstay(
            ctx,
            cameraDepth,
            width,
            height,
            wireMaxN,
            renderDepth,
            legacy,
          );
        }
        continue; // behind the projection plane
      }

      const isInCurrentTunnel = isCameraInTunnel && n <= cameraTunnelEndN;
      const isTunnelSeg = seg.env === 'tunnel';
      const isElevatedSeg = seg.env === 'bridge' || seg.env === 'viaduct';
      const truckSegKey = isStreaming ? (seg.index & ringMask) : seg.index;
      const firstTruckIdx =
        !isNextSeg && n < renderDepth && traffic ? traffic.getFirstTruckOnSegment(truckSegKey) : -1;
      const segClipY = this.clipY[n]!;
      const segForkZoneStartZ = isNextSeg ? undefined : view.forkZoneStartZ;
      const nRatio = renderDepth > 0 ? n / renderDepth : 0;
      const fogBand =
        legacy || fogStrength <= 0 || nRatio < 0.25
          ? 0
          : Math.min(
              RoadRenderer.FOG_BANDS - 1,
              1 + Math.floor(((nRatio - 0.25) / 0.75) * (RoadRenderer.FOG_BANDS - 1)),
            );
      const roadVisible = p2.screenY < effP1.screenY && p2.screenY < segClipY;
      const tunnelWallVisible =
        isTunnelSeg && !roadVisible && p2.screenY - Math.max(3, p2.screenW * 1.16) < segClipY;
      const bridgeParapetVisible =
        !legacy &&
        isElevatedSeg &&
        !roadVisible &&
        p2.screenY - Math.max(2, p2.screenW * 0.22) < segClipY;
      const ppu = (effP1.scale * width) / 2;
      const scaledPpu = (ppu * roadWidth) / 2000;
      const refPpu = scaledPpu * (640 / Math.max(1, width));

      // Skip segments occluded behind a hill crest (tunnel walls & bridge/viaduct parapets remain visible above crest)
      if (roadVisible || tunnelWallVisible || bridgeParapetVisible) {
        if (coalesceEnv !== seg.env || p2.screenY < coalesceTopY - 0.5) {
          coalesceTopY = Number.POSITIVE_INFINITY;
          coalesceCount = 0;
          coalesceFarSeg = null;
        }
        const effectiveTopY = Math.min(p2.screenY, coalesceTopY);
        const clampedBottomY = Math.min(effP1.screenY, segClipY);
        const combinedDy = clampedBottomY - effectiveTopY;
        const maxCoalesceDy = nRatio >= 0.8 ? 1.25 : 0.75;

        const segArr = isNextSeg ? view.nextTrack!.segments : segments;
        const segArrLen = segArr.length;
        const prevSegObj = isStreaming
          ? track.tailAbsSeg !== undefined && seg.index <= track.tailAbsSeg
            ? seg
            : segments[(seg.index - 1) & ringMask]
          : segArrLen > 0
            ? segArr[(seg.index - 1 + segArrLen) % segArrLen]
            : undefined;
        const farSegObj = isStreaming
          ? track.headAbsSeg !== undefined && seg.index + 1 >= track.headAbsSeg
            ? seg
            : segments[(seg.index + 1) & ringMask]
          : segArrLen > 0
            ? segArr[(seg.index + 1) % segArrLen]
            : undefined;
        const prevEnv = prevSegObj?.env ?? 'standard';
        const nextEnv = farSegObj?.env ?? 'standard';
        const segShore = seg.shoreMode ?? 0;
        const prevShore = prevSegObj?.shoreMode ?? segShore;
        const nextShore = farSegObj?.shoreMode ?? segShore;

        let shouldDeferSlice = false;
        if (legacy) {
          const dy = effP1.screenY - p2.screenY;
          shouldDeferSlice = !(dy >= 0.15 || effP1.screenW >= 8 || seg.sprites.length > 0 || firstTruckIdx !== -1);
        } else if (
          (seg.env ?? 'standard') === 'standard' &&
          effP1.screenW < 10 &&
          n > 60 &&
          combinedDy < maxCoalesceDy &&
          !this.hasRenderableSpriteAtDist(seg.sprites, nRatio, refPpu, palette) &&
          firstTruckIdx === -1 &&
          prevEnv === seg.env &&
          nextEnv === seg.env &&
          segShore !== 3 &&
          prevShore === segShore &&
          nextShore === segShore &&
          (seg.viaductRampFactor ?? 0) <= 0.05 &&
          (farSegObj?.viaductRampFactor ?? 0) <= 0.05 &&
          !(segForkZoneStartZ !== undefined && p2.worldZ > segForkZoneStartZ && trackLength > segForkZoneStartZ)
        ) {
          const nextSeg = this.visible[n - 1];
          const nextClipY = this.clipY[n - 1]!;
          const nextEffP1Y = n - 1 === this.nearClippedSegN ? this.nearClipP1.screenY : nextSeg?.p1.screenY ?? 0;
          const nextEffP1Z = n - 1 === this.nearClippedSegN ? this.nearClipP1.cameraZ : nextSeg?.p1.cameraZ ?? 0;
          if (
            nextSeg &&
            nextEffP1Z > cameraDepth &&
            nextSeg.env === seg.env &&
            (nextSeg.shoreMode ?? 0) === segShore &&
            (nextSeg.viaductRampFactor ?? 0) <= 0.05 &&
            nextSeg.p2.screenY < nextEffP1Y &&
            nextSeg.p2.screenY < nextClipY &&
            Math.abs(nextSeg.p2.screenY - effP1.screenY) <= 1.0
          ) {
            shouldDeferSlice = true;
          }
        } else if (
          isTunnelSeg &&
          effP1.screenW < 44 &&
          roadVisible &&
          coalesceCount < 8 &&
          combinedDy < 2.6 &&
          !(seg.tunnelLight !== undefined ? seg.tunnelLight : seg.index % 16 === 0) &&
          !(
            effP1.screenW >= 24 &&
            (seg.index % 12 === 0 || (Math.abs(seg.curve) >= 2.2 && seg.index % 8 === 0))
          ) &&
          firstTruckIdx === -1 &&
          prevEnv === 'tunnel' &&
          nextEnv === 'tunnel' &&
          (!isStreaming ||
            ((track.tailAbsSeg === undefined || seg.index - 3 >= track.tailAbsSeg) &&
              (track.headAbsSeg === undefined || seg.index + 3 < track.headAbsSeg) &&
              (segments[(seg.index - 2) & ringMask]?.env ?? 'standard') === 'tunnel' &&
              (segments[(seg.index + 2) & ringMask]?.env ?? 'standard') === 'tunnel'))
        ) {
          const nextSeg = this.visible[n - 1];
          const nextClipY = this.clipY[n - 1]!;
          const farAnchor = coalesceFarSeg ?? seg;
          const nextEffP1Y = n - 1 === this.nearClippedSegN ? this.nearClipP1.screenY : nextSeg?.p1.screenY ?? 0;
          const nextEffP1Z = n - 1 === this.nearClippedSegN ? this.nearClipP1.cameraZ : nextSeg?.p1.cameraZ ?? 0;
          if (
            nextSeg &&
            nextEffP1Z > cameraDepth &&
            nextSeg.env === 'tunnel' &&
            nextSeg.p2.screenY < nextEffP1Y &&
            nextSeg.p2.screenY < nextClipY &&
            Math.abs(nextSeg.p2.screenY - effP1.screenY) <= 1.0 &&
            Math.abs(nextSeg.curve - seg.curve) <= 0.25 &&
            Math.abs(farAnchor.p2.screenX - nextSeg.p1.screenX) <= 12.0 &&
            Math.abs(farAnchor.p2.screenW - nextSeg.p1.screenW) <= 6.0
          ) {
            shouldDeferSlice = true;
          }
        }

        if (shouldDeferSlice) {
          if (!legacy) {
            if (coalesceFarSeg === null) {
              coalesceFarSeg = seg;
            }
            coalesceTopY = effectiveTopY;
            coalesceEnv = seg.env;
            coalesceCount++;
          }
        } else {
          this.stats.drawnSegments++;
          const tSeg0 = sampleSubsystems ? performance.now() : 0;
          const farP2 = coalesceCount > 0 && coalesceFarSeg ? coalesceFarSeg.p2 : undefined;
          const farShoreBlend = farSegObj?.shoreBlend ?? seg.shoreBlend ?? 0;
          const rampNear =
            prevEnv === 'viaduct'
              ? 1
              : (prevSegObj?.viaductRampFactor ?? 0) <= 0
                ? 0
                : (seg.viaductRampFactor ?? 0);
          const rampFar =
            nextEnv === 'viaduct'
              ? 1
              : farSegObj && farSegObj.env === 'standard'
                ? (farSegObj.viaductRampFactor ?? 0)
                : 0;
          this.renderSegment(
            ctx,
            width,
            height,
            seg,
            palette,
            view.beatPulse ?? 0,
            segForkZoneStartZ,
            trackLength,
            view.forkChoice,
            segClipY,
            isInCurrentTunnel,
            prevEnv,
            nextEnv,
            horizonY,
            view.grooveIntensity ?? 0.5,
            legacy,
            coalesceCount > 0 ? effectiveTopY : undefined,
            coalesceCount > 0,
            fogBand,
            roadVisible,
            farP2?.screenX,
            farP2?.screenW,
            this.basePlaneScreenY[n]!,
            farShoreBlend,
            this.groundOccludeY[n]!,
            isBayPalette,
            effP1.screenX,
            effP1.screenY,
            effP1.screenW,
            rampNear,
            rampFar,
          );
          if (sampleSubsystems) {
            sampleSlicesMs += performance.now() - tSeg0;
          }
          coalesceTopY = Number.POSITIVE_INFINITY;
          coalesceEnv = null;
          coalesceCount = 0;
          coalesceFarSeg = null;
        }
      } else {
        coalesceTopY = Number.POSITIVE_INFINITY;
        coalesceEnv = null;
        coalesceCount = 0;
        coalesceFarSeg = null;
      }

      const sprites = view.skipProps || isInCurrentTunnel ? EMPTY_SPRITES : seg.sprites;
      const hasDecorScope = refPpu >= (legacy ? 0.001 : 0.0022) && (sprites.length > 0 || firstTruckIdx !== -1);
      if (!hasDecorScope) {
        if (this.parapetLightCount > 0 && seg.env !== 'bridge' && seg.env !== 'viaduct') {
          this.flushParapetLights(ctx);
        }
      } else {
        if (this.parapetLightCount > 0) {
          this.flushParapetLights(ctx);
        }

        if (effP1.screenY - 12000 * scaledPpu < segClipY) {
          // Smooth distant alpha fade-in over far ~18% of renderDepth + low refPpu horizon band
          const distAlpha =
            !legacy && renderDepth > 0 && n > renderDepth * 0.82
              ? Math.max(0.05, Math.min(1, (1 - nRatio) / 0.18))
              : 1;
          const ppuAlpha = Math.min(1, Math.max(0, (refPpu - 0.001) / 0.0035));
          const propAlpha = legacy ? ppuAlpha : Math.min(distAlpha, ppuAlpha);
          const needsPropAlpha = propAlpha < 0.98;
          const needsStencilClip = legacy || this.clipNeedsStencil[n] === 1;
          let crestClipActive = false;
          let activeAlpha = 1;

          if (legacy && needsPropAlpha && sprites.length > 0) {
            ctx.globalAlpha = propAlpha;
            activeAlpha = propAlpha;
          }

          // Roadside props (shifted outward along the widening Y-fork so props never sit on the asphalt)
          const tProps0 = sampleSubsystems && sprites.length > 0 ? performance.now() : 0;
          for (let i = 0; i < sprites.length; i++) {
            const s = sprites[i]!;

            // Optional theme exclusion
            if (palette.scenery.hideKinds?.has(s.kind)) continue;

            // Band C/D building density skip (|offset| >= 3.0; collidable A/B buildings are never skipped)
            if (
              s.kind === 'building' &&
              Math.abs(s.offset) >= 3.0 &&
              palette.scenery.buildingDensity < 1.0
            ) {
              const densityHash =
                (Math.imul(seg.index, 31) +
                  Math.imul(s.variant, 17) +
                  Math.round(Math.abs(s.offset) * 10)) &
                0x7fffffff;
              if ((densityHash % 1000) / 1000 >= palette.scenery.buildingDensity) {
                continue;
              }
            }

            // Biome coherence: resolve abstract slots ('tree') to concrete stage prop kinds
            const resolvedKind = s.kind === 'tree' ? palette.scenery.tree : s.kind;
            if (palette.scenery.hideKinds?.has(resolvedKind)) continue;

            const nearPlanePropCull = p1.cameraZ <= Math.max(cameraDepth * 4, track.segmentLength * 0.45);
            const spriteScale = s.scale ?? 1;
            const propPpu = scaledPpu * spriteScale;
            const propRefPpu = propPpu * (640 / Math.max(1, width));

            // Unified per-category distance & PPU fade driven by PROP_REGISTRY horizon profiles
            let propFogFactor = 0;
            let targetAlpha = propAlpha;
            let preCulledProp = nearPlanePropCull;
            if (!nearPlanePropCull && !legacy) {
              const { maxRatio, fadeRatioSpan, minRefPpu, fadePpuSpan } =
                PROP_REGISTRY[resolvedKind].horizonProfile;

              if (nRatio >= maxRatio || propRefPpu <= minRefPpu) {
                preCulledProp = true;
              } else {
                const localDistAlpha =
                  nRatio > maxRatio - fadeRatioSpan
                    ? smoothstep(clamp01((maxRatio - nRatio) / fadeRatioSpan))
                    : 1;
                const localPpuAlpha =
                  propRefPpu < minRefPpu + fadePpuSpan
                    ? smoothstep(clamp01((propRefPpu - minRefPpu) / fadePpuSpan))
                    : 1;
                const effectiveAlpha = Math.min(propAlpha, localDistAlpha, localPpuAlpha);
                if (effectiveAlpha < 0.04) {
                  preCulledProp = true;
                } else {
                  targetAlpha = effectiveAlpha >= 0.98 ? 1 : effectiveAlpha;
                  const relDepth = clamp01(nRatio / Math.max(0.1, maxRatio));
                  if (relDepth > 0.22 && tuning.propAtmosphereFog > 0) {
                    propFogFactor = clamp01(smoothstep((relDepth - 0.22) / 0.6) * tuning.propAtmosphereFog);
                  }
                }
              }
            } else if (Math.abs(s.offset) >= 6.0 && propPpu < 0.0012) {
              preCulledProp = true;
            }

            if (preCulledProp && resolvedKind !== 'pylon') continue;

            const effectiveOffset = getEffectivePropOffset(
              s.offset,
              p1.worldZ,
              trackLength,
              segForkZoneStartZ,
              view.forkChoice,
            );
            const sx = effP1.screenX + effP1.screenW * effectiveOffset;

            // Always register visible/lookahead pylons so wires grow continuously via de Casteljau
            if (resolvedKind === 'pylon' && s.chainId !== undefined && !view.skipPylonWires) {
              activeAlpha = this.handlePylonChainWires(
                ctx,
                s,
                sx,
                effP1.screenY,
                propPpu,
                seg.index,
                isStreaming ? 0 : isNextSeg ? view.nextTrack!.segments.length : segments.length,
                n,
                wireMaxN,
                renderDepth,
                width,
                height,
                legacy,
                this.fogPylonWire[fogBand]!,
                activeAlpha,
                isNextSeg,
              );
            }

            if (preCulledProp) continue;

            // Longitudinal 3D suspension bridge cables anchored directly onto bridge parapets
            if (
              resolvedKind === 'suspension-tower' &&
              seg.env === 'bridge' &&
              effP1.screenY - getPropWorldHeight(resolvedKind) * propPpu < segClipY
            ) {
              activeAlpha = this.handleBridgeTowerCables(
                ctx,
                sx,
                effP1.screenY,
                propPpu,
                s.variant,
                beatPulse,
                fogBand,
                n,
                wireMaxN,
                renderDepth,
                cameraDepth,
                width,
                height,
                legacy,
                activeAlpha,
              );
            }

            // Approximate visual width in screen pixels for horizontal culling (widen for large offsets / large structures)
            const propW =
              resolvedKind === 'gantry' || resolvedKind === 'overpass' || resolvedKind === 'suspension-tower'
                ? effP1.screenW * 2.5
                : resolvedKind === 'building'
                  ? Math.max(effP1.screenW * 1.2, 5000 * propPpu)
                  : resolvedKind === 'pylon'
                    ? Math.max(48, 7000 * propPpu)
                    : Math.max(32, 2600 * propPpu);

            if (sx + propW < 0 || sx - propW > width) continue;

            // Per-prop vertical crest culling using actual world height
            if (effP1.screenY - getPropWorldHeight(resolvedKind) * propPpu >= segClipY) continue;

            // Skip centered suspension-tower body once both legs (including ±2px plinths) are outside [0, width] and lower beam is above top of viewport
            if (
              resolvedKind === 'suspension-tower' &&
              sx - 2080 * propPpu < -4 &&
              sx + 2080 * propPpu > width + 4 &&
              effP1.screenY - 3920 * propPpu < 0
            ) {
              continue;
            }

            if (!legacy) {
              if (
                (targetAlpha === 1 && activeAlpha !== 1) ||
                Math.abs(targetAlpha - activeAlpha) > 0.02
              ) {
                ctx.globalAlpha = targetAlpha;
                activeAlpha = targetAlpha;
              }
            }

            if (
              !crestClipActive &&
              segClipY < height &&
              effP1.screenY > segClipY + 0.5 &&
              needsStencilClip &&
              typeof ctx.clip === 'function'
            ) {
              ctx.save();
              ctx.beginPath();
              ctx.moveTo(0, 0);
              ctx.lineTo(width, 0);
              ctx.lineTo(width, segClipY);
              ctx.lineTo(0, segClipY);
              ctx.closePath();
              ctx.clip();
              crestClipActive = true;
              this.stats.crestClips++;
            }

            drawProp(
              ctx,
              resolvedKind,
              sx,
              effP1.screenY,
              propPpu,
              effectiveOffset < 0 ? -1 : 1,
              s.variant,
              beatPulse,
              view.beatIndex ?? 0,
              segClipY,
              propFogFactor,
            );
            this.stats.drawnProps++;
          }

          if (crestClipActive) {
            ctx.restore();
          }
          if (activeAlpha !== 1) {
            ctx.globalAlpha = 1;
          }
          if (sampleSubsystems && sprites.length > 0) {
            samplePropsMs += performance.now() - tProps0;
          }

          // AI Kei Trucks on this segment (diverging onto the left/right Y-fork branch)
          if (traffic && firstTruckIdx !== -1 && !view.skipTraffic) {
            const tTraffic0 = sampleSubsystems ? performance.now() : 0;
            let truckClipActive = false;
            let tIdx = firstTruckIdx;
            while (tIdx !== -1) {
              const truck = traffic.trucks[tIdx];
              if (!truck) break;
              let prevTruckZ = truck.prevZ ?? truck.z;
              if (!isStreaming) {
                if (truck.z < prevTruckZ && prevTruckZ - truck.z > trackLength * 0.5) {
                  prevTruckZ -= trackLength;
                } else if (truck.z > prevTruckZ && truck.z - prevTruckZ > trackLength * 0.5) {
                  prevTruckZ += trackLength;
                }
              }
              const renderTruckZ =
                alpha >= 0.999
                  ? truck.z
                  : (((prevTruckZ + (truck.z - prevTruckZ) * alpha) % trackLength) + trackLength) % trackLength;
              const renderLaneOffset =
                truck.prevLaneOffset !== undefined
                  ? interpolate(truck.prevLaneOffset, truck.laneOffset, alpha)
                  : truck.laneOffset;
              const renderTiltAngle =
                truck.prevTiltAngle !== undefined
                  ? interpolate(truck.prevTiltAngle, truck.tiltAngle, alpha)
                  : truck.tiltAngle;

              let relZ = renderTruckZ - seg.index * segmentLength;
              if (relZ < -trackLength * 0.5) relZ += trackLength;
              else if (relZ > trackLength * 0.5) relZ -= trackLength;
              const pct = alpha >= 0.999 ? percentRemaining(truck.z, segmentLength) : relZ / segmentLength;
              const truckScreenY = interpolate(effP1.screenY, p2.screenY, pct);
              const truckScale = interpolate(effP1.scale, p2.scale, pct);
              const truckPpu = ((truckScale * width) / 2) * (roadWidth / 2000);
              if (truckScreenY - 1250 * truckPpu < segClipY) {
                const effectiveLaneOffset = getEffectiveTruckLaneOffset(
                  renderLaneOffset,
                  truck.id,
                  renderTruckZ,
                  trackLength,
                  view.forkZoneStartZ,
                  view.forkChoice,
                  truck.forkBranch,
                  truck.baseLaneOffset,
                );
                const truckScreenX =
                  interpolate(effP1.screenX, p2.screenX, pct) +
                  interpolate(effP1.screenW, p2.screenW, pct) * effectiveLaneOffset;
                if (truckScreenX >= -width * 0.25 && truckScreenX <= width * 1.25) {
                  const truckAlpha = propAlpha;
                  if (truckAlpha > 0.02) {
                    if (
                      !truckClipActive &&
                      needsStencilClip &&
                      segClipY < height &&
                      truckScreenY > segClipY + 0.5 &&
                      typeof ctx.clip === 'function'
                    ) {
                      ctx.save();
                      ctx.beginPath();
                      ctx.moveTo(0, 0);
                      ctx.lineTo(width, 0);
                      ctx.lineTo(width, segClipY);
                      ctx.lineTo(0, segClipY);
                      ctx.closePath();
                      ctx.clip();
                      truckClipActive = true;
                      this.stats.crestClips++;
                    }
                    if (truckAlpha < 0.98) {
                      ctx.globalAlpha = truckAlpha;
                    }
                    const viewParallax = ((width * 0.5 - truckScreenX) / Math.max(1, width * 0.5)) * 1.4;
                    const truckRoadCurve = seg.curve + viewParallax + truck.lateralVel * 1.5;
                    drawKeiTruck(
                      ctx,
                      truckScreenX,
                      truckScreenY,
                      truckPpu,
                      truck.variant,
                      renderTiltAngle,
                      truck.knockedTimer > 0,
                      truckRoadCurve,
                    );
                    if (truckAlpha < 0.98) {
                      ctx.globalAlpha = 1;
                    }
                    this.stats.drawnTrucks++;
                  }
                }
              }
              tIdx = truck.nextInSegment;
            }
            if (truckClipActive) {
              ctx.restore();
            }
            if (sampleSubsystems) {
              sampleTrafficMs += performance.now() - tTraffic0;
            }
          }
        }
      }

      // Painter's-Algorithm-ordered suspension bridge near back-stay: draw right at anchorN so closer props/road occlude it naturally!
      if (
        !view.skipProps &&
        !isCameraInTunnel &&
        this.pendingBackstayActive &&
        (n <= this.pendingBackstayAnchorN || n === 0)
      ) {
        this.flushPendingBridgeBackstay(
          ctx,
          cameraDepth,
          width,
          height,
          wireMaxN,
          renderDepth,
          legacy,
        );
      }
    }

    if (this.parapetLightCount > 0) {
      this.flushParapetLights(ctx);
    }

    // Extrapolate nearest pylon wires after Pass 2
    const tWires0 = sampleSubsystems ? performance.now() : 0;
    if (!view.skipPylonWires && !view.skipProps && !isCameraInTunnel) {
      this.extrapolateNearestPylonWires(ctx, width, height, horizonY, legacy);
    }
    if (sampleSubsystems) {
      samplePropsMs += performance.now() - tWires0;
      this.stats.slicesMs = this.stats.slicesMs * 0.75 + sampleSlicesMs * 0.25;
      this.stats.propsMs = this.stats.propsMs * 0.75 + samplePropsMs * 0.25;
      this.stats.trafficMs = this.stats.trafficMs * 0.75 + sampleTrafficMs * 0.25;
    }
  }

  private hasRenderableSpriteAtDist(
    sprites: readonly RoadSprite[],
    nRatio: number,
    refPpu: number,
    palette: StagePalette,
  ): boolean {
    if (sprites.length === 0) return false;
    const hideKinds = palette.scenery.hideKinds;
    for (let i = 0; i < sprites.length; i++) {
      const s = sprites[i]!;
      if (hideKinds?.has(s.kind)) continue;
      const resolvedKind = s.kind === 'tree' ? palette.scenery.tree : s.kind;
      if (hideKinds?.has(resolvedKind)) continue;
      const hp = PROP_REGISTRY[resolvedKind].horizonProfile;
      if (nRatio < hp.maxRatio && refPpu * (s.scale ?? 1) > hp.minRefPpu) {
        return true;
      }
    }
    return false;
  }

  private handlePylonChainWires(
    ctx: CanvasRenderingContext2D,
    sprite: RoadSprite,
    sx: number,
    sy: number,
    propPpu: number,
    segIndex: number,
    trackSegCount: number,
    passN: number,
    wireMaxN: number,
    horizonDepth: number,
    width: number,
    height: number,
    legacy: boolean,
    wireColor: string,
    activeAlpha: number,
    isNextSeg = false,
  ): number {
    const rawChainId = sprite.chainId!;
    const chainId = isNextSeg ? rawChainId + 100000 : rawChainId;
    const variant = sprite.variant;

    // 1. Compute 5 attachment points into pre-allocated scratch array (zero GC)
    getPylonAttachmentPoints(sx, sy, propPpu, this.currentPylonPoints, 0, variant);

    // 2. Find existing slot for this chainId (stride = 6)
    let slot = -1;
    let emptySlot = -1;
    for (let s = 0; s < RoadRenderer.MAX_CHAIN_SLOTS; s++) {
      if (this.chainSlotMeta[s * 6 + 1] === 1) {
        if (this.chainSlotMeta[s * 6] === chainId) {
          slot = s;
          break;
        }
      } else if (emptySlot === -1) {
        emptySlot = s;
      }
    }

    if (slot !== -1) {
      // Previous (farther) tower exists in this chain!
      const farVariant = this.chainSlotMeta[slot * 6 + 2]!;
      const farSegIndex = this.chainSlotMeta[slot * 6 + 3]!;
      const farWireCount = this.chainSlotMeta[slot * 6 + 4]!;
      const farPassN = this.chainSlotMeta[slot * 6 + 5]!;
      const isCrossing = variant === 2 && farVariant === 2;
      const farIsClosedTerminal = farVariant === 1 && variant === 1 && farWireCount > 0;
      const rawDelta = Math.abs(farSegIndex - segIndex);
      const segDelta =
        trackSegCount > 0 ? Math.min(rawDelta, trackSegCount - rawDelta) : rawDelta;

      const minClipX = -width * 1.0;
      const maxClipX = width * 2.0;
      const minClipY = -height * 2.5;
      const maxClipY = height * 1.75;
      const maxSag = height * 0.14;

      // Progressive de Casteljau growth fraction along near->far catenary so spans extend continuously forward
      const canDrawInRange = legacy || passN < wireMaxN;
      const tGrow =
        legacy || farPassN <= wireMaxN
          ? 1
          : clamp01((wireMaxN - passN) / Math.max(1, farPassN - passN));

      if (
        !farIsClosedTerminal &&
        (isCrossing || segDelta <= 200) &&
        canDrawInRange &&
        (legacy || tGrow > 0.02)
      ) {
        const spanAlpha = legacy
          ? 1
          : smoothstep(clamp01((wireMaxN - passN) / Math.max(1, horizonDepth * 0.22))) *
            Math.min(1, tGrow * 1.4);
        if (spanAlpha > 0.03) {
          if (!legacy && Math.abs(spanAlpha - activeAlpha) > 0.02) {
            ctx.globalAlpha = spanAlpha;
            activeAlpha = spanAlpha;
          }
          ctx.strokeStyle = legacy ? '#2d1c4a' : wireColor;
          ctx.lineWidth = 1;

          const pOffset = slot * 10;
          let drewAnyWire = false;
          if (legacy) {
            for (let k = 0; k < 5; k++) {
              const xNearRaw = this.currentPylonPoints[k * 2]!;
              const yNearRaw = this.currentPylonPoints[k * 2 + 1]!;
              const xFar = this.chainSlotPoints[pOffset + k * 2]!;
              const yFar = this.chainSlotPoints[pOffset + k * 2 + 1]!;

              const dx = xNearRaw - xFar;
              const dy = yNearRaw - yFar;
              const tClip = computeNearClipT(xFar, yFar, dx, dy, minClipX, maxClipX, minClipY, maxClipY);
              if (tClip <= 0) continue;
              const xNear = xFar + dx * tClip;
              const yNear = yFar + dy * tClip;

              drewAnyWire = true;
              const dist = Math.hypot(xNear - xFar, yNear - yFar);
              const sagRatio = isCrossing ? 0.05 : 0.09;
              const sag = Math.min(maxSag, Math.max(1.5, dist * sagRatio));
              const midX = (xNear + xFar) * 0.5;
              const midY = (yNear + yFar) * 0.5 + sag;

              ctx.beginPath();
              ctx.moveTo(xNear, yNear);
              ctx.quadraticCurveTo(midX, midY, xFar, yFar);
              ctx.stroke();
            }

            if (drewAnyWire) {
              this.stats.drawnPylonSpans++;
            }

            if (drewAnyWire && propPpu > 0.0035) {
              ctx.strokeStyle = 'rgba(128, 245, 236, 0.22)';
              for (let k = 0; k < 5; k++) {
                const xNearRaw = this.currentPylonPoints[k * 2]!;
                const yNearRaw = this.currentPylonPoints[k * 2 + 1]! - 0.75;
                const xFar = this.chainSlotPoints[pOffset + k * 2]!;
                const yFar = this.chainSlotPoints[pOffset + k * 2 + 1]! - 0.75;

                const dx = xNearRaw - xFar;
                const dy = yNearRaw - yFar;
                const tClip = computeNearClipT(xFar, yFar, dx, dy, minClipX, maxClipX, minClipY, maxClipY);
                if (tClip <= 0) continue;
                const xNear = xFar + dx * tClip;
                const yNear = yFar + dy * tClip;

                const dist = Math.hypot(xNear - xFar, yNear - yFar);
                const sagRatio = isCrossing ? 0.05 : 0.09;
                const sag = Math.min(maxSag, Math.max(1.5, dist * sagRatio));
                ctx.beginPath();
                ctx.moveTo(xNear, yNear);
                ctx.quadraticCurveTo((xNear + xFar) * 0.5, (yNear + yFar) * 0.5 + sag, xFar, yFar);
                ctx.stroke();
              }
            }
          } else {
            const pOffsetSpan = slot * 10;
            // Batched catenary wire draw with exact de Casteljau [0, tClip] & [0, tGrow] clipping
            ctx.beginPath();
            for (let k = 0; k < 5; k++) {
              const xNearRaw = this.currentPylonPoints[k * 2]!;
              const yNearRaw = this.currentPylonPoints[k * 2 + 1]!;
              const xFar = this.chainSlotPoints[pOffsetSpan + k * 2]!;
              const yFar = this.chainSlotPoints[pOffsetSpan + k * 2 + 1]!;

              const dx = xNearRaw - xFar;
              const dy = yNearRaw - yFar;
              const tClip = computeNearClipT(xFar, yFar, dx, dy, minClipX, maxClipX, minClipY, maxClipY);
              if (tClip <= 0) continue;

              const rawDist = Math.hypot(dx, dy);
              const sagRatio = isCrossing ? 0.05 : 0.09;
              const sag = Math.min(maxSag, Math.max(1.5, rawDist * sagRatio));
              const rawMidX = xFar + dx * 0.5;
              const rawMidY = yFar + dy * 0.5 + sag;

              let xNear = xNearRaw;
              let yNear = yNearRaw;
              let midX = rawMidX;
              let midY = rawMidY;
              if (tClip < 0.999) {
                const c0x = xFar + (rawMidX - xFar) * tClip;
                const c0y = yFar + (rawMidY - yFar) * tClip;
                const c1x = rawMidX + (xNearRaw - rawMidX) * tClip;
                const c1y = rawMidY + (yNearRaw - rawMidY) * tClip;
                xNear = c0x + (c1x - c0x) * tClip;
                yNear = c0y + (c1y - c0y) * tClip;
                midX = c0x;
                midY = c0y;
              }

              drewAnyWire = true;
              ctx.moveTo(xNear, yNear);
              if (tGrow < 0.999) {
                const q0x = xNear + (midX - xNear) * tGrow;
                const q0y = yNear + (midY - yNear) * tGrow;
                const q1x = midX + (xFar - midX) * tGrow;
                const q1y = midY + (yFar - midY) * tGrow;
                const endX = q0x + (q1x - q0x) * tGrow;
                const endY = q0y + (q1y - q0y) * tGrow;
                ctx.quadraticCurveTo(q0x, q0y, endX, endY);
              } else {
                ctx.quadraticCurveTo(midX, midY, xFar, yFar);
              }
            }
            if (drewAnyWire) {
              ctx.stroke();
              this.stats.drawnPylonSpans++;

              if (propPpu > 0.045) {
                ctx.strokeStyle = 'rgba(128, 245, 236, 0.22)';
                ctx.beginPath();
                for (let k = 0; k < 5; k++) {
                  const xNearRaw = this.currentPylonPoints[k * 2]!;
                  const yNearRaw = this.currentPylonPoints[k * 2 + 1]! - 0.75;
                  const xFar = this.chainSlotPoints[pOffsetSpan + k * 2]!;
                  const yFar = this.chainSlotPoints[pOffsetSpan + k * 2 + 1]! - 0.75;

                  const dx = xNearRaw - xFar;
                  const dy = yNearRaw - yFar;
                  const tClip = computeNearClipT(xFar, yFar, dx, dy, minClipX, maxClipX, minClipY, maxClipY);
                  if (tClip <= 0) continue;

                  const rawDist = Math.hypot(dx, dy);
                  const sagRatio = isCrossing ? 0.05 : 0.09;
                  const sag = Math.min(maxSag, Math.max(1.5, rawDist * sagRatio));
                  const rawMidX = xFar + dx * 0.5;
                  const rawMidY = yFar + dy * 0.5 + sag;

                  let xNear = xNearRaw;
                  let yNear = yNearRaw;
                  let midX = rawMidX;
                  let midY = rawMidY;
                  if (tClip < 0.999) {
                    const c0x = xFar + (rawMidX - xFar) * tClip;
                    const c0y = yFar + (rawMidY - yFar) * tClip;
                    const c1x = rawMidX + (xNearRaw - rawMidX) * tClip;
                    const c1y = rawMidY + (yNearRaw - rawMidY) * tClip;
                    xNear = c0x + (c1x - c0x) * tClip;
                    yNear = c0y + (c1y - c0y) * tClip;
                    midX = c0x;
                    midY = c0y;
                  }
                  ctx.moveTo(xNear, yNear);
                  if (tGrow < 0.999) {
                    const q0x = xNear + (midX - xNear) * tGrow;
                    const q0y = yNear + (midY - yNear) * tGrow;
                    const q1x = midX + (xFar - midX) * tGrow;
                    const q1y = midY + (yFar - midY) * tGrow;
                    ctx.quadraticCurveTo(q0x, q0y, q0x + (q1x - q0x) * tGrow, q0y + (q1y - q0y) * tGrow);
                  } else {
                    ctx.quadraticCurveTo(midX, midY, xFar, yFar);
                  }
                }
                ctx.stroke();
              }
            }
          }
          this.chainSlotMeta[slot * 6 + 4] = this.chainSlotMeta[slot * 6 + 4]! + 1;
        }
      }

      if (isCrossing) {
        // Crossing is self-contained; free slot so it doesn't chain further
        this.chainSlotMeta[slot * 6 + 1] = 0;
        return activeAlpha;
      }

      if (farIsClosedTerminal) {
        this.chainSlotMeta[slot * 6 + 4] = 0;
      }

      // Record per-wire normalized screen direction (near - far) from attachment points, then update slot
      const pOffset = slot * 10;
      for (let k = 0; k < 5; k++) {
        const xNear = this.currentPylonPoints[k * 2]!;
        const yNear = this.currentPylonPoints[k * 2 + 1]!;
        const xFar = this.chainSlotPoints[pOffset + k * 2]!;
        const yFar = this.chainSlotPoints[pOffset + k * 2 + 1]!;
        const dx = xNear - xFar;
        const dy = yNear - yFar;
        const len = Math.hypot(dx, dy);
        if (len > 0.5 && Number.isFinite(len)) {
          this.chainSlotPointVec[pOffset + k * 2] = dx / len;
          this.chainSlotPointVec[pOffset + k * 2 + 1] = dy / len;
        }
        this.chainSlotPoints[pOffset + k * 2] = xNear;
        this.chainSlotPoints[pOffset + k * 2 + 1] = yNear;
      }
      this.chainSlotPos[slot * 2] = sx;
      this.chainSlotPos[slot * 2 + 1] = sy;
      this.chainSlotMeta[slot * 6 + 2] = variant;
      this.chainSlotMeta[slot * 6 + 3] = segIndex;
      this.chainSlotMeta[slot * 6 + 5] = passN;
    } else {
      // First visible tower for this chain (farthest visible tower in Pass 2).
      let targetSlot = emptySlot;
      if (targetSlot === -1) {
        let maxFarN = -1;
        targetSlot = 0;
        for (let s = 0; s < RoadRenderer.MAX_CHAIN_SLOTS; s++) {
          const sFarN = this.chainSlotMeta[s * 6 + 5]!;
          if (sFarN > maxFarN) {
            maxFarN = sFarN;
            targetSlot = s;
          }
        }
      }
      const pOffset = targetSlot * 10;

      // Store current tower into target slot
      this.chainSlotMeta[targetSlot * 6] = chainId;
      this.chainSlotMeta[targetSlot * 6 + 1] = 1;
      this.chainSlotMeta[targetSlot * 6 + 2] = variant;
      this.chainSlotMeta[targetSlot * 6 + 3] = segIndex;
      this.chainSlotMeta[targetSlot * 6 + 4] = 0;
      this.chainSlotMeta[targetSlot * 6 + 5] = passN;
      this.chainSlotPos[targetSlot * 2] = sx;
      this.chainSlotPos[targetSlot * 2 + 1] = sy;
      for (let k = 0; k < 10; k++) {
        this.chainSlotPoints[pOffset + k] = this.currentPylonPoints[k]!;
        this.chainSlotPointVec[pOffset + k] = 0;
      }
    }
    return activeAlpha;
  }

  private getBridgeCableColor(variant: number, beatPulse: number, fogBand: number): string {
    if (variant === 1) {
      return beatPulse > 0.4 ? this.fogLane[fogBand]! : this.fogSuspCableCyan[fogBand]!;
    }
    return variant === 0 ? this.fogSuspCableOrange[fogBand]! : this.fogSuspCablePink[fogBand]!;
  }

  private findBridgeBackstayAnchor(
    startN: number,
    dir: -1 | 1,
    horizonDepth: number,
    cameraDepth: number,
  ): number {
    let anchorN = -1;
    for (let step = 1; step <= 14; step++) {
      const idx = startN + dir * step;
      if (idx < 0 || idx >= horizonDepth) break;
      const candidate = this.visible[idx];
      if (!candidate || candidate.env !== 'bridge') break;
      const p1Ok = candidate.p1.cameraZ > cameraDepth || idx === this.nearClippedSegN;
      if (!p1Ok && candidate.p2.cameraZ <= cameraDepth) break;
      anchorN = idx;
    }
    if (anchorN === -1) return -1;
    if (dir === 1 && Math.abs(anchorN - startN) < 3) return -1;
    if (dir === -1 && anchorN > 0 && Math.abs(anchorN - startN) < 1) return -1;
    return anchorN;
  }

  private drawBridgeParapetBackstay(
    ctx: CanvasRenderingContext2D,
    leftPeakX: number,
    rightPeakX: number,
    peakY: number,
    startN: number,
    dir: -1 | 1,
    horizonDepth: number,
    cameraDepth: number,
    width: number,
    height: number,
    explicitAnchorN = -1,
  ): void {
    const anchorN =
      explicitAnchorN >= 0
        ? explicitAnchorN
        : this.findBridgeBackstayAnchor(startN, dir, horizonDepth, cameraDepth);
    if (anchorN === -1) return;

    const anchorSeg = this.visible[anchorN]!;
    const aNearP1 = anchorN === this.nearClippedSegN ? this.nearClipP1 : anchorSeg.p1;
    const useP1 = anchorSeg.p1.cameraZ > cameraDepth || anchorN === this.nearClippedSegN;
    let aX = useP1 ? aNearP1.screenX : anchorSeg.p2.screenX;
    let aY = useP1 ? aNearP1.screenY : anchorSeg.p2.screenY;
    let aW = useP1 ? aNearP1.screenW : anchorSeg.p2.screenW;
    if (dir === -1 && useP1 && aY > height && anchorSeg.p2.screenY < aY) {
      const clipT = clamp01((height - anchorSeg.p2.screenY) / (aY - anchorSeg.p2.screenY));
      aX = anchorSeg.p2.screenX + (aX - anchorSeg.p2.screenX) * clipT;
      aY = anchorSeg.p2.screenY + (aY - anchorSeg.p2.screenY) * clipT;
      aW = anchorSeg.p2.screenW + (aW - anchorSeg.p2.screenW) * clipT;
    }
    const aR = aW / Math.max(6, 2 * LANES);
    const aParH = aW * 0.16;
    const leftAnchorX = aX - aW - aR * 0.5;
    const rightAnchorX = aX + aW + aR * 0.5;
    const anchorY = aY - aParH;

    const sagY = Math.abs(anchorY - peakY) * 0.14;
    const lMidX = (leftPeakX + leftAnchorX) * 0.5;
    const rMidX = (rightPeakX + rightAnchorX) * 0.5;
    const midY = (peakY + anchorY) * 0.5 + sagY;

    const clipBoundY = Math.min(
      height,
      this.clipY[startN] ?? height,
      this.clipY[anchorN] ?? height,
    );
    if (peakY >= clipBoundY && anchorY >= clipBoundY) return;

    const minCX = -width;
    const maxCX = width * 2;
    const minCY = -height * 2.5;
    const maxCY = height * 1.75;
    const tBackL = clipQuadraticAscentT(leftAnchorX, anchorY, lMidX, midY, leftPeakX, peakY, minCX, maxCX, minCY, maxCY);
    const tBackR = clipQuadraticAscentT(rightAnchorX, anchorY, rMidX, midY, rightPeakX, peakY, minCX, maxCX, minCY, maxCY);

    let drewBackstay = false;
    ctx.beginPath();
    if (tBackL > 0) {
      let sx = leftPeakX;
      let sy = peakY;
      let cx = lMidX;
      let cy = midY;
      const ax = leftAnchorX;
      const ay = anchorY;
      if (tBackL < 0.999) {
        const c0x = leftAnchorX + (lMidX - leftAnchorX) * tBackL;
        const c0y = anchorY + (midY - anchorY) * tBackL;
        const c1x = lMidX + (leftPeakX - lMidX) * tBackL;
        const c1y = midY + (peakY - midY) * tBackL;
        sx = c0x + (c1x - c0x) * tBackL;
        sy = c0y + (c1y - c0y) * tBackL;
        cx = c0x;
        cy = c0y;
      }
      if (clipBoundY < height && (ay > clipBoundY || cy > clipBoundY)) {
        if (sy < clipBoundY) {
          if (ay <= clipBoundY) {
            cy = Math.min(cy, 2 * clipBoundY - 0.5 * (sy + ay));
            ctx.moveTo(sx, sy);
            ctx.quadraticCurveTo(cx, cy, ax, ay);
            drewBackstay = true;
          } else {
            const tCrest = clipQuadraticAscentT(sx, sy, cx, cy, ax, ay, -width * 2, width * 3, -height * 3, clipBoundY);
            if (tCrest > 0.001) {
              const q0x = sx + (cx - sx) * tCrest;
              const q0y = sy + (cy - sy) * tCrest;
              const q1x = cx + (ax - cx) * tCrest;
              const q1y = cy + (ay - cy) * tCrest;
              ctx.moveTo(sx, sy);
              ctx.quadraticCurveTo(q0x, q0y, q0x + (q1x - q0x) * tCrest, q0y + (q1y - q0y) * tCrest);
              drewBackstay = true;
            }
          }
        }
      } else {
        ctx.moveTo(sx, sy);
        ctx.quadraticCurveTo(cx, cy, ax, ay);
        drewBackstay = true;
      }
    }
    if (tBackR > 0) {
      let sx = rightPeakX;
      let sy = peakY;
      let cx = rMidX;
      let cy = midY;
      const ax = rightAnchorX;
      const ay = anchorY;
      if (tBackR < 0.999) {
        const c0x = rightAnchorX + (rMidX - rightAnchorX) * tBackR;
        const c0y = anchorY + (midY - anchorY) * tBackR;
        const c1x = rMidX + (rightPeakX - rMidX) * tBackR;
        const c1y = midY + (peakY - midY) * tBackR;
        sx = c0x + (c1x - c0x) * tBackR;
        sy = c0y + (c1y - c0y) * tBackR;
        cx = c0x;
        cy = c0y;
      }
      if (clipBoundY < height && (ay > clipBoundY || cy > clipBoundY)) {
        if (sy < clipBoundY) {
          if (ay <= clipBoundY) {
            cy = Math.min(cy, 2 * clipBoundY - 0.5 * (sy + ay));
            ctx.moveTo(sx, sy);
            ctx.quadraticCurveTo(cx, cy, ax, ay);
            drewBackstay = true;
          } else {
            const tCrest = clipQuadraticAscentT(sx, sy, cx, cy, ax, ay, -width * 2, width * 3, -height * 3, clipBoundY);
            if (tCrest > 0.001) {
              const q0x = sx + (cx - sx) * tCrest;
              const q0y = sy + (cy - sy) * tCrest;
              const q1x = cx + (ax - cx) * tCrest;
              const q1y = cy + (ay - cy) * tCrest;
              ctx.moveTo(sx, sy);
              ctx.quadraticCurveTo(q0x, q0y, q0x + (q1x - q0x) * tCrest, q0y + (q1y - q0y) * tCrest);
              drewBackstay = true;
            }
          }
        }
      } else {
        ctx.moveTo(sx, sy);
        ctx.quadraticCurveTo(cx, cy, ax, ay);
        drewBackstay = true;
      }
    }
    if (drewBackstay) {
      ctx.stroke();
    }

    // Two vertical suspenders anchoring back-stay directly onto intermediate bridge parapets (clipped to crest)
    for (let i = 1; i <= 2; i++) {
      const t = i / 3;
      const sampleN = Math.round(startN + (anchorN - startN) * t);
      const sSeg = this.visible[sampleN];
      if (!sSeg || sSeg.env !== 'bridge') continue;
      const sNearP1 = sampleN === this.nearClippedSegN ? this.nearClipP1 : sSeg.p1;
      if (sNearP1.cameraZ <= cameraDepth) continue;
      let sX = sNearP1.screenX;
      let sY = sNearP1.screenY;
      let sW = sNearP1.screenW;
      if (sY > height && sSeg.p2.screenY < sY) {
        const sClipT = clamp01((height - sSeg.p2.screenY) / (sY - sSeg.p2.screenY));
        sX = sSeg.p2.screenX + (sX - sSeg.p2.screenX) * sClipT;
        sY = sSeg.p2.screenY + (sY - sSeg.p2.screenY) * sClipT;
        sW = sSeg.p2.screenW + (sW - sSeg.p2.screenW) * sClipT;
      }
      const sR = sW / Math.max(6, 2 * LANES);
      const sParTopY = sY - sW * 0.16;
      const omt = 1 - t;
      const cy = omt * omt * peakY + 2 * omt * t * midY + t * t * anchorY;
      const sClipY = Math.min(height + 20, this.clipY[sampleN] ?? height);
      if (sParTopY > cy && cy < sClipY && sParTopY >= 0) {
        const topYClamped = Math.max(0, Math.round(cy));
        const botYClamped = Math.min(sClipY, Math.round(sParTopY));
        if (botYClamped > topYClamped) {
          const dropH = botYClamped - topYClamped;
          const lDropX = Math.round(sX - sW - sR * 0.5);
          const rDropX = Math.round(sX + sW + sR * 0.5);
          if (lDropX >= -20 && lDropX <= width + 20) {
            ctx.fillRect(lDropX, topYClamped, 1, dropH);
          }
          if (rDropX >= -20 && rDropX <= width + 20) {
            ctx.fillRect(rDropX, topYClamped, 1, dropH);
          }
        }
      }
    }
  }

  private handleBridgeTowerCables(
    ctx: CanvasRenderingContext2D,
    sx: number,
    sy: number,
    propPpu: number,
    variant: number,
    beatPulse: number,
    fogBand: number,
    passN: number,
    wireMaxN: number,
    horizonDepth: number,
    cameraDepth: number,
    width: number,
    height: number,
    legacy: boolean,
    activeAlpha: number,
  ): number {
    const spanW = Math.max(18, Math.round(5000 * propPpu));
    const towerH = Math.max(22, Math.round(9200 * propPpu));
    const legW = Math.max(3, Math.round(420 * propPpu));
    const topY = Math.round(sy - towerH);
    const leftPeakX = Math.round(sx - spanW * 0.5) + legW * 0.5;
    const rightPeakX = Math.round(sx + spanW * 0.5 - legW) + legW * 0.5;

    const cableColor = this.getBridgeCableColor(variant, beatPulse, fogBand);
    const lineW = Math.min(3, Math.max(1, Math.round(90 * propPpu)));

    if (!this.bridgeTowerActive) {
      // Farthest visible tower on this bridge: sweep forward cables down onto the bridge parapet ahead
      if (passN < wireMaxN && typeof ctx.quadraticCurveTo === 'function') {
        const spanAlpha = legacy
          ? 1
          : smoothstep(clamp01((wireMaxN - passN) / Math.max(1, horizonDepth * 0.2)));
        if (spanAlpha > 0.04) {
          if (!legacy && Math.abs(spanAlpha - activeAlpha) > 0.02) {
            ctx.globalAlpha = spanAlpha;
            activeAlpha = spanAlpha;
          }
          ctx.strokeStyle = cableColor;
          ctx.fillStyle = cableColor;
          ctx.lineWidth = lineW;
          this.drawBridgeParapetBackstay(
            ctx,
            leftPeakX,
            rightPeakX,
            topY,
            passN,
            1,
            horizonDepth,
            cameraDepth,
            width,
            height,
          );
        }
      }
    } else if (this.bridgeTowerFarN - passN <= 120) {
      // Longitudinal main suspension cables between consecutive bridge towers (anchored along bridge deck)
      const farN = this.bridgeTowerFarN;
      const canDraw = legacy || passN < wireMaxN;
      const tGrow =
        legacy || farN <= wireMaxN
          ? 1
          : clamp01((wireMaxN - passN) / Math.max(1, farN - passN));
      if (canDraw && (legacy || tGrow > 0.02) && typeof ctx.quadraticCurveTo === 'function') {
        const spanAlpha = legacy
          ? 1
          : smoothstep(clamp01((wireMaxN - passN) / Math.max(1, horizonDepth * 0.2))) *
            Math.min(1, tGrow * 1.4);
        if (spanAlpha > 0.04) {
          const farLeftX = this.bridgeTowerLeftPeakX;
          const farRightX = this.bridgeTowerRightPeakX;
          const farPeakY = this.bridgeTowerPeakY;

          const midN = Math.min(horizonDepth - 1, Math.max(0, (farN + passN) >> 1));
          const midSeg = this.visible[midN];
          let cpLeftX = (leftPeakX + farLeftX) * 0.5;
          let cpRightX = (rightPeakX + farRightX) * 0.5;
          let cpY = Math.max(topY, farPeakY) + 18;
          if (midSeg && midSeg.env === 'bridge' && midSeg.p1.cameraZ > cameraDepth) {
            const mW = midSeg.p1.screenW;
            const mR = mW / Math.max(6, 2 * LANES);
            const mParTopY = midSeg.p1.screenY - mW * 0.16;
            const lowPeakY = Math.max(topY, farPeakY);
            const targetMidY = Math.max(lowPeakY + 4, lowPeakY + (mParTopY - lowPeakY) * 0.78);
            const targetMidLeftX = midSeg.p1.screenX - mW - mR * 0.5;
            const targetMidRightX = midSeg.p1.screenX + mW + mR * 0.5;
            cpLeftX = 2 * targetMidLeftX - 0.5 * (leftPeakX + farLeftX);
            cpRightX = 2 * targetMidRightX - 0.5 * (rightPeakX + farRightX);
            cpY = 2 * targetMidY - 0.5 * (topY + farPeakY);
          }

          const spanClipY = Math.min(
            height,
            this.clipY[passN] ?? height,
            this.clipY[farN] ?? height,
          );
          if (topY < spanClipY || farPeakY < spanClipY) {
            if (!legacy && Math.abs(spanAlpha - activeAlpha) > 0.02) {
              ctx.globalAlpha = spanAlpha;
              activeAlpha = spanAlpha;
            }
            ctx.strokeStyle = cableColor;
            ctx.fillStyle = cableColor;
            ctx.lineWidth = lineW;
            const minCX = -width;
            const maxCX = width * 2;
            const minCY = -height * 2.5;
            const maxCY = height * 1.75;
            const tClipL = clipQuadraticAscentT(farLeftX, farPeakY, cpLeftX, cpY, leftPeakX, topY, minCX, maxCX, minCY, maxCY);
            const tClipR = clipQuadraticAscentT(farRightX, farPeakY, cpRightX, cpY, rightPeakX, topY, minCX, maxCX, minCY, maxCY);

            let nearLX = leftPeakX;
            let nearLY = topY;
            let midLX = cpLeftX;
            let midLY = cpY;
            if (tClipL > 0 && tClipL < 0.999) {
              const c0x = farLeftX + (cpLeftX - farLeftX) * tClipL;
              const c0y = farPeakY + (cpY - farPeakY) * tClipL;
              const c1x = cpLeftX + (leftPeakX - cpLeftX) * tClipL;
              const c1y = cpY + (topY - cpY) * tClipL;
              nearLX = c0x + (c1x - c0x) * tClipL;
              nearLY = c0y + (c1y - c0y) * tClipL;
              midLX = c0x;
              midLY = c0y;
            }

            let nearRX = rightPeakX;
            let nearRY = topY;
            let midRX = cpRightX;
            let midRY = cpY;
            if (tClipR > 0 && tClipR < 0.999) {
              const c0x = farRightX + (cpRightX - farRightX) * tClipR;
              const c0y = farPeakY + (cpY - farPeakY) * tClipR;
              const c1x = cpRightX + (rightPeakX - cpRightX) * tClipR;
              const c1y = cpY + (topY - cpY) * tClipR;
              nearRX = c0x + (c1x - c0x) * tClipR;
              nearRY = c0y + (c1y - c0y) * tClipR;
              midRX = c0x;
              midRY = c0y;
            }

            let drewMainSpan = false;
            ctx.beginPath();
            if (tClipL > 0) {
              const nx = nearLX;
              const ny = nearLY;
              let mx = midLX;
              let my = midLY;
              let fx = farLeftX;
              let fy = farPeakY;
              if (tGrow < 0.999) {
                const lq0x = nearLX + (midLX - nearLX) * tGrow;
                const lq0y = nearLY + (midLY - nearLY) * tGrow;
                const lq1x = midLX + (farLeftX - midLX) * tGrow;
                const lq1y = midLY + (farPeakY - midLY) * tGrow;
                mx = lq0x;
                my = lq0y;
                fx = lq0x + (lq1x - lq0x) * tGrow;
                fy = lq0y + (lq1y - lq0y) * tGrow;
              }
              if (spanClipY < height && (ny > spanClipY || my > spanClipY || fy > spanClipY)) {
                if (ny < spanClipY && fy < spanClipY) {
                  my = Math.min(my, 2 * spanClipY - 0.5 * (ny + fy));
                  ctx.moveTo(nx, ny);
                  ctx.quadraticCurveTo(mx, my, fx, fy);
                  drewMainSpan = true;
                } else if (ny < spanClipY) {
                  const tCrest = clipQuadraticAscentT(nx, ny, mx, my, fx, fy, -width * 2, width * 3, -height * 3, spanClipY);
                  if (tCrest > 0.001) {
                    const q0x = nx + (mx - nx) * tCrest;
                    const q0y = ny + (my - ny) * tCrest;
                    const q1x = mx + (fx - mx) * tCrest;
                    const q1y = my + (fy - my) * tCrest;
                    ctx.moveTo(nx, ny);
                    ctx.quadraticCurveTo(q0x, q0y, q0x + (q1x - q0x) * tCrest, q0y + (q1y - q0y) * tCrest);
                    drewMainSpan = true;
                  }
                } else if (fy < spanClipY) {
                  const tCrest = clipQuadraticAscentT(fx, fy, mx, my, nx, ny, -width * 2, width * 3, -height * 3, spanClipY);
                  if (tCrest > 0.001) {
                    const q0x = fx + (mx - fx) * tCrest;
                    const q0y = fy + (my - fy) * tCrest;
                    const q1x = mx + (nx - mx) * tCrest;
                    const q1y = my + (ny - my) * tCrest;
                    ctx.moveTo(fx, fy);
                    ctx.quadraticCurveTo(q0x, q0y, q0x + (q1x - q0x) * tCrest, q0y + (q1y - q0y) * tCrest);
                    drewMainSpan = true;
                  }
                }
              } else {
                ctx.moveTo(nx, ny);
                ctx.quadraticCurveTo(mx, my, fx, fy);
                drewMainSpan = true;
              }
            }
            if (tClipR > 0) {
              const nx = nearRX;
              const ny = nearRY;
              let mx = midRX;
              let my = midRY;
              let fx = farRightX;
              let fy = farPeakY;
              if (tGrow < 0.999) {
                const rq0x = nearRX + (midRX - nearRX) * tGrow;
                const rq0y = nearRY + (midRY - nearRY) * tGrow;
                const rq1x = midRX + (farRightX - midRX) * tGrow;
                const rq1y = midRY + (farPeakY - midRY) * tGrow;
                mx = rq0x;
                my = rq0y;
                fx = rq0x + (rq1x - rq0x) * tGrow;
                fy = rq0y + (rq1y - rq0y) * tGrow;
              }
              if (spanClipY < height && (ny > spanClipY || my > spanClipY || fy > spanClipY)) {
                if (ny < spanClipY && fy < spanClipY) {
                  my = Math.min(my, 2 * spanClipY - 0.5 * (ny + fy));
                  ctx.moveTo(nx, ny);
                  ctx.quadraticCurveTo(mx, my, fx, fy);
                  drewMainSpan = true;
                } else if (ny < spanClipY) {
                  const tCrest = clipQuadraticAscentT(nx, ny, mx, my, fx, fy, -width * 2, width * 3, -height * 3, spanClipY);
                  if (tCrest > 0.001) {
                    const q0x = nx + (mx - nx) * tCrest;
                    const q0y = ny + (my - ny) * tCrest;
                    const q1x = mx + (fx - mx) * tCrest;
                    const q1y = my + (fy - my) * tCrest;
                    ctx.moveTo(nx, ny);
                    ctx.quadraticCurveTo(q0x, q0y, q0x + (q1x - q0x) * tCrest, q0y + (q1y - q0y) * tCrest);
                    drewMainSpan = true;
                  }
                } else if (fy < spanClipY) {
                  const tCrest = clipQuadraticAscentT(fx, fy, mx, my, nx, ny, -width * 2, width * 3, -height * 3, spanClipY);
                  if (tCrest > 0.001) {
                    const q0x = fx + (mx - fx) * tCrest;
                    const q0y = fy + (my - fy) * tCrest;
                    const q1x = mx + (nx - mx) * tCrest;
                    const q1y = my + (ny - my) * tCrest;
                    ctx.moveTo(fx, fy);
                    ctx.quadraticCurveTo(q0x, q0y, q0x + (q1x - q0x) * tCrest, q0y + (q1y - q0y) * tCrest);
                    drewMainSpan = true;
                  }
                }
              } else {
                ctx.moveTo(nx, ny);
                ctx.quadraticCurveTo(mx, my, fx, fy);
                drewMainSpan = true;
              }
            }
            if (drewMainSpan) {
              ctx.stroke();
            }

            // Vertical suspenders anchored directly onto the bridge deck parapets (clipped to crest)
            const minSuspT = 1 - Math.max(tClipL, tClipR);
            for (let i = 1; i <= 3; i++) {
              const t = (i / 4) * tGrow;
              if (t < minSuspT) continue;
              const sampleN = Math.round(passN + (farN - passN) * t);
              const sSeg = this.visible[sampleN];
              if (!sSeg || sSeg.env !== 'bridge') continue;
              const sNearP1 = sampleN === this.nearClippedSegN ? this.nearClipP1 : sSeg.p1;
              if (sNearP1.cameraZ <= cameraDepth) continue;
              const sW = sNearP1.screenW;
              const sR = sW / Math.max(6, 2 * LANES);
              const sParTopY = sNearP1.screenY - sW * 0.16;
              const omt = 1 - t;
              const cy = omt * omt * topY + 2 * omt * t * cpY + t * t * farPeakY;
              const topSuspY = Math.max(0, Math.round(cy));
              const sClipY = Math.min(height + 20, this.clipY[sampleN] ?? height);
              if (sParTopY > topSuspY && topSuspY < sClipY) {
                const botSuspY = Math.min(sClipY, Math.round(sParTopY));
                if (botSuspY > topSuspY) {
                  const dropH = botSuspY - topSuspY;
                  const lDropX = Math.round(omt * omt * leftPeakX + 2 * omt * t * cpLeftX + t * t * farLeftX);
                  const rDropX = Math.round(omt * omt * rightPeakX + 2 * omt * t * cpRightX + t * t * farRightX);
                  const lParX = Math.round(sNearP1.screenX - sW - sR * 0.5);
                  const rParX = Math.round(sNearP1.screenX + sW + sR * 0.5);
                  if (1 - t <= tClipL) {
                    const lx = Math.round((lDropX + lParX) * 0.5);
                    if (lx >= -20 && lx <= width + 20) ctx.fillRect(lx, topSuspY, 1, dropH);
                  }
                  if (1 - t <= tClipR) {
                    const rx = Math.round((rDropX + rParX) * 0.5);
                    if (rx >= -20 && rx <= width + 20) ctx.fillRect(rx, topSuspY, 1, dropH);
                  }
                }
              }
            }
          }
        }
      }
    }

    this.bridgeTowerActive = true;
    this.bridgeTowerFarN = passN;
    this.bridgeTowerLeftPeakX = leftPeakX;
    this.bridgeTowerRightPeakX = rightPeakX;
    this.bridgeTowerPeakY = topY;

    // Queue near-side backstay at exact Z anchor index so foreground crests/roads/props occlude it naturally!
    if (!legacy && passN < wireMaxN) {
      const nearAnchorN = this.findBridgeBackstayAnchor(passN, -1, horizonDepth, cameraDepth);
      if (nearAnchorN >= 0) {
        this.pendingBackstayActive = true;
        this.pendingBackstayStartN = passN;
        this.pendingBackstayAnchorN = nearAnchorN;
        this.pendingBackstayLeftPeakX = leftPeakX;
        this.pendingBackstayRightPeakX = rightPeakX;
        this.pendingBackstayPeakY = topY;
        this.pendingBackstayVariant = variant;
        this.pendingBackstayBeatPulse = beatPulse;
        this.pendingBackstayFogBand = fogBand;
        this.pendingBackstayLineW = lineW;
      }
    }

    return activeAlpha;
  }

  private flushPendingBridgeBackstay(
    ctx: CanvasRenderingContext2D,
    cameraDepth: number,
    width: number,
    height: number,
    wireMaxN: number,
    horizonDepth: number,
    legacy: boolean,
  ): void {
    this.pendingBackstayActive = false;
    if (legacy || this.pendingBackstayStartN < 0 || this.pendingBackstayStartN >= wireMaxN) {
      return;
    }
    if (typeof ctx.quadraticCurveTo !== 'function') return;
    const spanAlpha = smoothstep(
      clamp01((wireMaxN - this.pendingBackstayStartN) / Math.max(1, horizonDepth * 0.2)),
    );
    if (spanAlpha <= 0.04) return;
    const cableColor = this.getBridgeCableColor(
      this.pendingBackstayVariant,
      this.pendingBackstayBeatPulse,
      this.pendingBackstayFogBand,
    );
    if (spanAlpha < 0.98) {
      ctx.globalAlpha = spanAlpha;
    }
    ctx.strokeStyle = cableColor;
    ctx.fillStyle = cableColor;
    ctx.lineWidth = this.pendingBackstayLineW;
    this.drawBridgeParapetBackstay(
      ctx,
      this.pendingBackstayLeftPeakX,
      this.pendingBackstayRightPeakX,
      this.pendingBackstayPeakY,
      this.pendingBackstayStartN,
      -1,
      horizonDepth,
      cameraDepth,
      width,
      height,
      this.pendingBackstayAnchorN,
    );
    if (spanAlpha < 0.98) {
      ctx.globalAlpha = 1;
    }
  }

  private extrapolateNearestPylonWires(
    ctx: CanvasRenderingContext2D,
    width: number,
    height: number,
    horizonY: number,
    legacy = false,
  ): void {
    ctx.strokeStyle = '#2d1c4a';
    ctx.lineWidth = 1;

    for (let s = 0; s < RoadRenderer.MAX_CHAIN_SLOTS; s++) {
      if (this.chainSlotMeta[s * 6 + 1] !== 1) continue;
      const variant = this.chainSlotMeta[s * 6 + 2];
      // Skip terminal (1) and crossing (2): lines do not continue past terminal
      if (variant === 1 || variant === 2) continue;

      const wiredCount = this.chainSlotMeta[s * 6 + 4]!;
      const towerY = this.chainSlotPos[s * 2 + 1]!;

      // Do not shoot extrapolated wires from a lone distant tower peeking over the horizon
      if (wiredCount === 0 && towerY < height * 0.6) continue;

      const pOffset = s * 10;
      const vpX = width * 0.5;
      const vpY = horizonY;

      if (!legacy) {
        ctx.beginPath();
      }
      let drewAny = false;

      for (let k = 0; k < 5; k++) {
        const xNear = this.chainSlotPoints[pOffset + k * 2]!;
        const yNear = this.chainSlotPoints[pOffset + k * 2 + 1]!;
        if (!Number.isFinite(xNear) || !Number.isFinite(yNear)) continue;

        let vx = wiredCount > 0 ? this.chainSlotPointVec[pOffset + k * 2]! : 0;
        let vy = wiredCount > 0 ? this.chainSlotPointVec[pOffset + k * 2 + 1]! : 0;
        if (vx === 0 && vy === 0) {
          // Single near tower visible: follow true radial perspective outward from vanishing point
          vx = xNear - vpX;
          vy = yNear - vpY;
        }
        const vLen = Math.hypot(vx, vy) || 1;
        const dirX = vx / vLen;
        const dirY = vy / vLen;

        // Slab ray-box clip against viewport margin [-24, width + 24] x [-24, height + 24]
        const minX = -24;
        const maxX = width + 24;
        const minY = -24;
        const maxY = height + 24;
        let tEnter = 0;
        let tExit = width + height;

        if (Math.abs(dirX) < 1e-6) {
          if (xNear < minX || xNear > maxX) continue;
        } else {
          const tx1 = (minX - xNear) / dirX;
          const tx2 = (maxX - xNear) / dirX;
          tEnter = Math.max(tEnter, Math.min(tx1, tx2));
          tExit = Math.min(tExit, Math.max(tx1, tx2));
        }

        if (Math.abs(dirY) < 1e-6) {
          if (yNear < minY || yNear > maxY) continue;
        } else {
          const ty1 = (minY - yNear) / dirY;
          const ty2 = (maxY - yNear) / dirY;
          tEnter = Math.max(tEnter, Math.min(ty1, ty2));
          tExit = Math.min(tExit, Math.max(ty1, ty2));
        }

        if (tExit <= tEnter || tExit <= 0) continue;

        const startX = xNear + dirX * tEnter;
        const startY = yNear + dirY * tEnter;
        const exitX = xNear + dirX * tExit;
        const exitY = yNear + dirY * tExit;
        const extLen = Math.max(40, tExit - tEnter);
        const sag = Math.min(height * 0.14, Math.max(1.5, extLen * 0.09));

        drewAny = true;
        if (legacy) {
          ctx.beginPath();
          ctx.moveTo(startX, startY);
          ctx.quadraticCurveTo((startX + exitX) * 0.5, (startY + exitY) * 0.5 + sag, exitX, exitY);
          ctx.stroke();
        } else {
          ctx.moveTo(startX, startY);
          ctx.quadraticCurveTo((startX + exitX) * 0.5, (startY + exitY) * 0.5 + sag, exitX, exitY);
        }
      }

      if (!legacy && drewAny) {
        ctx.stroke();
      }
    }
  }

  private flushBgRun(
    ctx: CanvasRenderingContext2D,
    width: number,
    horizonY: number,
    sunNorm: number,
    kind: number,
    stripe: number,
    band: number,
    topY: number,
    botY: number,
    shimmer: boolean,
  ): void {
    const h = botY - topY;
    if (h <= 0) return;
    if (kind === 1) {
      ctx.fillStyle = stripe === 0 ? this.fogWater0[band]! : this.fogWater1[band]!;
      ctx.fillRect(0, topY, width, h);
      if (shimmer && h >= 1) {
        const depthT = clamp01((topY - horizonY) / Math.max(1, width * 0.28));
        const shimmerW = Math.max(8, Math.round(width * (0.045 + depthT * 0.08)));
        const shimmerX = Math.round(width * 0.5 + sunNorm * width * 0.22 - shimmerW * 0.5);
        const cx0 = Math.max(0, shimmerX);
        const cx1 = Math.min(width, shimmerX + shimmerW);
        if (cx1 - cx0 >= 1) {
          ctx.fillStyle = this.fogWaterShimmer[band]!;
          ctx.fillRect(cx0, topY, cx1 - cx0, h);
        }
      }
      return;
    }
    ctx.fillStyle =
      kind === 2
        ? stripe === 0
          ? this.fogUrban0[band]!
          : this.fogUrban1[band]!
        : kind === 3
          ? stripe === 0
            ? this.fogIndustrial0[band]!
            : this.fogIndustrial1[band]!
          : stripe === 0
            ? this.fogGrass0[band]!
            : this.fogGrass1[band]!;
    ctx.fillRect(0, topY, width, h);
  }

  private renderSegment(
    ctx: CanvasRenderingContext2D,
    width: number,
    height: number,
    seg: RoadSegment,
    palette: StagePalette,
    beatPulse = 0,
    forkZoneStartZ?: number,
    trackLength = 1,
    forkChoice?: 'left' | 'right',
    segClipY = Number.POSITIVE_INFINITY,
    isCameraInTunnel = false,
    prevEnv: RoadSegment['env'] = 'standard',
    nextEnv: RoadSegment['env'] = 'standard',
    horizonY = 180,
    grooveIntensity = 0.5,
    legacy = false,
    overrideTopY?: number,
    isCoalesced = false,
    fogBand = 0,
    drawRoadFloor = true,
    overrideFarX2?: number,
    overrideFarW2?: number,
    basePlaneY = height,
    farShoreBlend = 0,
    groundOccluderY = height,
    isBayPalette = true,
    nearP1X?: number,
    nearP1Y?: number,
    nearP1W?: number,
    rampNear = 0,
    rampFar = 0,
  ): void {
    const { p1, p2, stripe } = seg;
    const grassColor = stripe === 0 ? this.fogGrass0[fogBand]! : this.fogGrass1[fogBand]!;
    const roadColor = stripe === 0 ? this.fogRoad0[fogBand]! : this.fogRoad1[fogBand]!;
    const rumbleColor = stripe === 0 ? this.fogRumble0[fogBand]! : this.fogRumble1[fogBand]!;
    const laneColor = this.fogLane[fogBand]!;
    const origX1 = nearP1X !== undefined ? nearP1X : p1.screenX;
    const origY1 = nearP1Y !== undefined ? nearP1Y : p1.screenY;
    const origW1 = nearP1W !== undefined ? nearP1W : p1.screenW;
    let x1 = origX1;
    let y1 = origY1;
    let w1 = origW1;
    const x2 = overrideFarX2 !== undefined ? overrideFarX2 : p2.screenX;
    const topScreenY = overrideTopY !== undefined ? overrideTopY : p2.screenY;
    const isBridge = seg.env === 'bridge';
    const isViaduct = seg.env === 'viaduct';
    const isTunnel = seg.env === 'tunnel';
    const y2 = isBridge || isViaduct ? topScreenY - 1.25 : topScreenY - 1;
    const w2 = overrideFarW2 !== undefined ? overrideFarW2 : p2.screenW;

    // Clip near edge to segClipY along the projected edge (works uniformly for near-clipped p1 & standard p1)
    let clipT = 1;
    if (!isTunnel && y1 > segClipY) {
      const spanY = origY1 - p2.screenY;
      if (spanY > 0.0001) {
        clipT = clamp01((segClipY - p2.screenY) / spanY);
        x1 = x2 + (origX1 - x2) * clipT;
        w1 = w2 + (origW1 - w2) * clipT;
      }
      y1 = segClipY;
    }

    const clampedGroove = Math.max(0, Math.min(1.15, grooveIntensity));
    const pulseScale = 1 + beatPulse * tuning.bpmPulseStrength * 0.28 * (0.75 + clampedGroove * 0.55);
    const r1 = (w1 / Math.max(6, 2 * LANES)) * pulseScale;
    const r2 = (w2 / Math.max(6, 2 * LANES)) * pulseScale;

    if (isTunnel) {
      const tunBand =
        legacy || this.cachedFogStrength <= 0
          ? 0
          : Math.min(RoadRenderer.TUNNEL_FOG_BANDS - 1, Math.floor(fogBand / 3));
      const tunRoadColor =
        stripe === 0 ? this.tunnelFogRoad0[tunBand]! : this.tunnelFogRoad1[tunBand]!;
      const tunRumbleColor =
        stripe === 0 ? this.tunnelFogRumble0[tunBand]! : this.tunnelFogRumble1[tunBand]!;
      const tunLaneColor = this.tunnelFogLane[tunBand]!;
      this.renderTunnelSegment(
        ctx,
        width,
        height,
        seg,
        palette,
        fogBand,
        grassColor,
        tunRoadColor,
        tunRumbleColor,
        tunLaneColor,
        x1,
        y1,
        w1,
        r1,
        x2,
        y2,
        w2,
        r2,
        beatPulse,
        isCameraInTunnel,
        prevEnv !== 'tunnel',
        nextEnv !== 'tunnel',
        segClipY,
        drawRoadFloor,
        isCoalesced,
      );
      return;
    }

    this.extTunnelActive = false;

    const sliceH = y1 - y2;
    const rawDy = origY1 - p2.screenY;
    const useFastSliceRect =
      !isBridge &&
      !isViaduct &&
      (legacy
        ? w1 < 20 && rawDy < 2.2
        : isCoalesced || (rawDy <= 1.6 && Math.abs(w1 - w2) <= 4.5 && Math.abs(x1 - x2) <= 5.5));

    // Crest-grazing bridge/viaduct segments (back-facing asphalt over hill crest): render top parapets cleanly above segClipY
    if ((isBridge || isViaduct) && !drawRoadFloor) {
      const baseY1 = Math.min(y1, segClipY);
      const baseY2 = Math.min(y2, segClipY);
      if (isBridge) {
        this.renderBridgeParapets(ctx, seg, fogBand, segClipY, x1, baseY1, w1, r1, x2, baseY2, w2, r2, 1, 1);
      } else {
        this.renderViaductParapets(ctx, seg, palette, fogBand, segClipY, x1, baseY1, w1, r1, x2, baseY2, w2, r2, 1, 1);
      }
      return;
    }

    // Environment-coherent pseudo-3D terrain, harbor bridge approach aprons (shoreMode = 3), piers & viaducts.
    const shoreMode = seg.shoreMode ?? 0;
    const arch = seg.archetype;
    const isBayWaterScene = isBayPalette && (isBridge || shoreMode === 3);
    const terrainSliceH = sliceH;
    const blend1 = seg.shoreBlend ?? 0;
    const blend2 = farShoreBlend;

    if (isBayWaterScene && !isViaduct) {
      // Bay water surface & shimmer already painted by Pass 2A behind vertical piers/seawalls.
      if (!isBridge && shoreMode === 3 && terrainSliceH > 0) {
        // Screen-space apron interpolation: [0, width] at shoreBlend=0 -> exact bridge parapet width at shoreBlend=1.
        // Guarantees zero vertical cliffs, voids, or curve disconnects on any distance or bend.
        const parThick1 = Math.max(0.75, w1 * 0.085);
        const parThick2 = Math.max(0.5, w2 * 0.085);
        const targetL1 = x1 - w1 - r1 - parThick1;
        const targetR1 = x1 + w1 + r1 + parThick1;
        const targetL2 = x2 - w2 - r2 - parThick2;
        const targetR2 = x2 + w2 + r2 + parThick2;
        const quayL1 = targetL1 * blend1;
        const quayR1 = width + (targetR1 - width) * blend1;
        const quayL2 = targetL2 * blend2;
        const quayR2 = width + (targetR2 - width) * blend2;

        const apronCol =
          arch === 'urbano'
            ? isCoalesced
              ? this.fogUrbanMid[fogBand]!
              : stripe === 0
                ? this.fogUrban0[fogBand]!
                : this.fogUrban1[fogBand]!
            : arch === 'semiurbano_industriale'
              ? isCoalesced
                ? this.fogIndustrialMid[fogBand]!
                : stripe === 0
                  ? this.fogIndustrial0[fogBand]!
                  : this.fogIndustrial1[fogBand]!
              : isCoalesced
                ? this.fogGrassMid[fogBand]!
                : grassColor;

        if (quayL1 <= 0 && quayL2 <= 0 && quayR1 >= width && quayR2 >= width) {
          ctx.fillStyle = apronCol;
          ctx.fillRect(0, y2, width, terrainSliceH);
        } else {
          const qMinX = Math.min(quayL1, quayL2);
          const qMaxX = Math.max(quayR1, quayR2);
          if (qMaxX >= -2 && qMinX <= width + 2) {
            if (useFastSliceRect) {
              const ql = Math.max(0, Math.round((quayL1 + quayL2) * 0.5));
              const qr = Math.min(width, Math.round((quayR1 + quayR2) * 0.5));
              if (qr > ql) {
                ctx.fillStyle = apronCol;
                ctx.fillRect(ql, y2, qr - ql, terrainSliceH);
              }
            } else {
              ctx.fillStyle = apronCol;
              polygon(ctx, quayL1, y1, quayR1, y1, quayR2, y2, quayL2, y2);
            }

            // 3D vertical concrete seawall dropping from quay rim to water plane + coping lip
            const waterBaseY1 = Math.min(
              groundOccluderY,
              Math.max(y1 + Math.max(2, w1 * 0.2), basePlaneY),
            );
            const waterBaseY2 = Math.min(
              groundOccluderY,
              Math.max(y2 + Math.max(1.5, w2 * 0.2), basePlaneY),
            );
            const leftWallVisible =
              (blend1 > 0.05 || blend2 > 0.05) &&
              ((quayL1 >= -4 && quayL1 <= width + 4) || (quayL2 >= -4 && quayL2 <= width + 4));
            const rightWallVisible =
              (blend1 > 0.05 || blend2 > 0.05) &&
              ((quayR1 >= -4 && quayR1 <= width + 4) || (quayR2 >= -4 && quayR2 <= width + 4));

            if ((leftWallVisible || rightWallVisible) && waterBaseY1 > y1 + 0.5) {
              if (useFastSliceRect || w1 < 32) {
                const wallW = Math.max(2, Math.round((w1 + w2) * 0.5 * 0.22));
                const wallH = Math.max(1, Math.round(waterBaseY1 - y2));
                const copingH = Math.max(1, Math.round(terrainSliceH));
                ctx.fillStyle = this.fogSeawall0[fogBand]!;
                if (leftWallVisible) {
                  ctx.fillRect(Math.round((quayL1 + quayL2) * 0.5 - wallW * 0.5), y2, wallW, wallH);
                }
                if (rightWallVisible) {
                  ctx.fillRect(Math.round((quayR1 + quayR2) * 0.5 - wallW * 0.5), y2, wallW, wallH);
                }
                ctx.fillStyle = this.fogSeawall1[fogBand]!;
                if (leftWallVisible) {
                  ctx.fillRect(Math.round((quayL1 + quayL2) * 0.5 - wallW * 0.5), y2, wallW, copingH);
                }
                if (rightWallVisible) {
                  ctx.fillRect(Math.round((quayR1 + quayR2) * 0.5 - wallW * 0.5), y2, wallW, copingH);
                }
              } else {
                const wallInset1 = Math.max(2, w1 * 0.14);
                const wallInset2 = Math.max(1.5, w2 * 0.14);
                ctx.fillStyle = this.fogSeawall0[fogBand]!;
                ctx.beginPath();
                if (leftWallVisible) {
                  const lwOut1 = Math.min(quayL1, quayL2 - 1);
                  ctx.moveTo(quayL1, y1);
                  ctx.lineTo(quayL2, y2);
                  ctx.lineTo(quayL2, waterBaseY2);
                  ctx.lineTo(lwOut1, waterBaseY1);
                  ctx.closePath();
                }
                if (rightWallVisible) {
                  const rwOut1 = Math.max(quayR1, quayR2 + 1);
                  ctx.moveTo(quayR1, y1);
                  ctx.lineTo(quayR2, y2);
                  ctx.lineTo(quayR2, waterBaseY2);
                  ctx.lineTo(rwOut1, waterBaseY1);
                  ctx.closePath();
                }
                ctx.fill();

                ctx.fillStyle = this.fogSeawall1[fogBand]!;
                ctx.beginPath();
                if (leftWallVisible) {
                  ctx.moveTo(quayL1, y1);
                  ctx.lineTo(quayL1 + wallInset1, y1);
                  ctx.lineTo(quayL2 + wallInset2, y2);
                  ctx.lineTo(quayL2, y2);
                  ctx.closePath();
                }
                if (rightWallVisible) {
                  ctx.moveTo(quayR1 - wallInset1, y1);
                  ctx.lineTo(quayR1, y1);
                  ctx.lineTo(quayR2, y2);
                  ctx.lineTo(quayR2 - wallInset2, y2);
                  ctx.closePath();
                }
                ctx.fill();

                if (stripe === 0 && w1 >= 14) {
                  const tickH = Math.max(1, Math.round(terrainSliceH * 0.6));
                  const tickW = Math.max(2, Math.round(wallInset1 * 0.85));
                  ctx.fillStyle =
                    seg.index % 6 < 3
                      ? this.fogBridgeLightAmber[fogBand]!
                      : this.fogBridgeRail[fogBand]!;
                  if (leftWallVisible) {
                    ctx.fillRect(Math.round((quayL1 + quayL2) * 0.5), Math.round(y2), tickW, tickH);
                  }
                  if (rightWallVisible) {
                    ctx.fillRect(Math.round((quayR1 + quayR2) * 0.5 - tickW), Math.round(y2), tickW, tickH);
                  }
                }
              }
            }
          }
        }
      }
    } else if (arch === 'urbano') {
      if (!isViaduct && terrainSliceH > 0) {
        const groundCol = isCoalesced
          ? this.fogUrbanMid[fogBand]!
          : stripe === 0
            ? this.fogUrban0[fogBand]!
            : this.fogUrban1[fogBand]!;
        ctx.fillStyle = groundCol;
        ctx.fillRect(0, y2, width, terrainSliceH);

        // Continuous concrete sidewalks & curbs all the way to the horizon (no w1=18 cutoff)
        if (w1 >= 1.5) {
          const swIn1 = w1 + r1;
          const swIn2 = w2 + r2;
          const swOut1 = w1 * 1.56;
          const swOut2 = w2 * 1.56;
          if (w1 < 64 || useFastSliceRect) {
            const mx = (x1 + x2) * 0.5;
            const mIn = (swIn1 + swIn2) * 0.5;
            const mOut = (swOut1 + swOut2) * 0.5;
            const swW = Math.max(1, Math.round(mOut - mIn));
            ctx.fillStyle = this.fogCoastalVerge0[fogBand]!;
            ctx.fillRect(Math.round(mx - mOut), y2, swW, terrainSliceH);
            ctx.fillRect(Math.round(mx + mIn), y2, swW, terrainSliceH);
            if (w1 >= 3 && (isCoalesced || stripe === 0)) {
              const cw = Math.max(1, Math.round(w1 * 0.045));
              ctx.fillStyle = this.fogSeawall1[fogBand]!;
              ctx.fillRect(Math.round(mx - mIn - cw), y2, cw, terrainSliceH);
              ctx.fillRect(Math.round(mx + mIn), y2, cw, terrainSliceH);
            }
          } else {
            const curbW1 = Math.max(1.5, w1 * 0.045);
            const curbW2 = Math.max(1, w2 * 0.045);
            ctx.fillStyle = this.fogCoastalVerge0[fogBand]!;
            ctx.beginPath();
            ctx.moveTo(x1 - swOut1, y1);
            ctx.lineTo(x1 - swIn1, y1);
            ctx.lineTo(x2 - swIn2, y2);
            ctx.lineTo(x2 - swOut2, y2);
            ctx.closePath();
            ctx.moveTo(x1 + swIn1, y1);
            ctx.lineTo(x1 + swOut1, y1);
            ctx.lineTo(x2 + swOut2, y2);
            ctx.lineTo(x2 + swIn2, y2);
            ctx.closePath();
            ctx.fill();

            if (stripe === 0) {
              ctx.fillStyle = this.fogSeawall1[fogBand]!;
              ctx.beginPath();
              ctx.moveTo(x1 - swIn1 - curbW1, y1);
              ctx.lineTo(x1 - swIn1, y1);
              ctx.lineTo(x2 - swIn2, y2);
              ctx.lineTo(x2 - swIn2 - curbW2, y2);
              ctx.closePath();
              ctx.moveTo(x1 + swIn1, y1);
              ctx.lineTo(x1 + swIn1 + curbW1, y1);
              ctx.lineTo(x2 + swIn2 + curbW2, y2);
              ctx.lineTo(x2 + swIn2, y2);
              ctx.closePath();
              ctx.fill();
            }
          }
        }
      }
    } else if (arch === 'semiurbano_industriale') {
      if (!isViaduct && terrainSliceH > 0) {
        const groundCol = isCoalesced
          ? this.fogIndustrialMid[fogBand]!
          : stripe === 0
            ? this.fogIndustrial0[fogBand]!
            : this.fogIndustrial1[fogBand]!;
        ctx.fillStyle = groundCol;
        ctx.fillRect(0, y2, width, terrainSliceH);

        // Continuous industrial dockside kerb all the way to the horizon (no w1=18 cutoff)
        if (w1 >= 1.5) {
          const jbIn1 = w1 + r1 * 1.06;
          const jbIn2 = w2 + r2 * 1.06;
          const jbOut1 = jbIn1 + Math.max(1, w1 * 0.08);
          const jbOut2 = jbIn2 + Math.max(0.75, w2 * 0.08);
          const jbH1 = Math.max(0.75, w1 * 0.06);
          const jbH2 = Math.max(0.5, w2 * 0.06);
          ctx.fillStyle = isCoalesced
            ? this.fogSeawall0[fogBand]!
            : stripe === 0
              ? this.fogSeawall1[fogBand]!
              : this.fogSeawall0[fogBand]!;
          if (w1 < 64 || useFastSliceRect) {
            const mx = (x1 + x2) * 0.5;
            const mIn = (jbIn1 + jbIn2) * 0.5;
            const mOut = (jbOut1 + jbOut2) * 0.5;
            const bw = Math.max(1, Math.round(mOut - mIn));
            const bh = Math.max(1, Math.round(terrainSliceH + jbH1));
            ctx.fillRect(Math.round(mx - mOut), Math.round(y2 - jbH2), bw, bh);
            ctx.fillRect(Math.round(mx + mIn), Math.round(y2 - jbH2), bw, bh);
          } else {
            ctx.beginPath();
            ctx.moveTo(x1 - jbOut1, y1);
            ctx.lineTo(x1 - jbIn1, y1 - jbH1);
            ctx.lineTo(x2 - jbIn2, y2 - jbH2);
            ctx.lineTo(x2 - jbOut2, y2);
            ctx.closePath();
            ctx.moveTo(x1 + jbOut1, y1);
            ctx.lineTo(x1 + jbIn1, y1 - jbH1);
            ctx.lineTo(x2 + jbIn2, y2 - jbH2);
            ctx.lineTo(x2 + jbOut2, y2);
            ctx.closePath();
            ctx.fill();
          }
        }
      }
    } else if (!isViaduct && terrainSliceH > 0) {
      ctx.fillStyle = isCoalesced ? this.fogGrassMid[fogBand]! : grassColor;
      ctx.fillRect(0, y2, width, terrainSliceH);
    }

    const isForkSeg =
      forkZoneStartZ !== undefined && p2.worldZ > forkZoneStartZ && trackLength > forkZoneStartZ;

    // Horizontal frustum cull for curved road slices completely outside [0, width]
    const cullMult = isForkSeg ? FORK_PEAK_OUTER_LIMIT : 1;
    const minRoadX = Math.min(x1 - w1 * cullMult - r1, x2 - w2 * cullMult - r2);
    const maxRoadX = Math.max(x1 + w1 * cullMult + r1, x2 + w2 * cullMult + r2);
    if (maxRoadX < -2 || minRoadX > width + 2) return;

    // OutRun attached dual-carriageway fork geometry in the final outro segments when forkZoneStartZ is active
    if (isForkSeg) {
      this.renderForkSegment(
        ctx,
        seg,
        rumbleColor,
        roadColor,
        laneColor,
        fogBand,
        x1,
        y1,
        w1,
        r1,
        x2,
        y2,
        w2,
        r2,
        forkZoneStartZ,
        trackLength,
        forkChoice ?? 'right',
        legacy,
        clipT,
      );
      return;
    }

    // Painter's Algorithm order for bridges & viaducts:
    // 1. Under-deck piers, T-piers, girders, and under-deck abutment footings (strictly below y1)
    // 2. Opaque structural deck slab spanning outer-to-outer parapet width (zero see-through slits!)
    // 3. Road rumble, asphalt, expansion joints, lanes
    // 4. True 3D perspective parapets on top
    if (isBridge && !legacy && w1 >= 4) {
      const deckThick = Math.max(1, Math.round(w1 * 0.13));
      const girderBotY = Math.min(segClipY, groundOccluderY, Math.round(y1) + deckThick);
      const overhangW = Math.max(2, Math.round(r1 * 0.85));
      if (girderBotY > Math.round(y1) && w1 >= 10) {
        ctx.fillStyle = this.fogBridgeWall1[fogBand]!;
        ctx.fillRect(
          Math.round(x1 - w1 - r1 - overhangW * 0.4),
          Math.round(y1),
          overhangW,
          girderBotY - Math.round(y1),
        );
        ctx.fillRect(
          Math.round(x1 + w1 + r1 - overhangW * 0.6),
          Math.round(y1),
          overhangW,
          girderBotY - Math.round(y1),
        );
      }

      if (seg.index % 8 === 0) {
        const pierTop = Math.round(y1);
        const fallbackBot = pierTop + Math.max(6, Math.round(w1 * 0.45));
        const targetBot =
          seg.basePlaneWorldY !== undefined
            ? Math.max(pierTop + Math.max(4, Math.round(w1 * 0.14)), Math.round(basePlaneY))
            : fallbackBot;
        const pierBot = Math.min(height, groundOccluderY, targetBot);
        if (pierBot > pierTop) {
          const pierW = Math.max(2, Math.round(r1 * 0.95));
          const capH = Math.max(1, Math.round(deckThick * 0.8));
          const lpX = Math.round(x1 - w1 * 1.06 - pierW * 0.5);
          const rpX = Math.round(x1 + w1 * 1.06 - pierW * 0.5);
          const pierH = pierBot - pierTop;
          ctx.fillStyle = this.fogSeawall0[fogBand]!;
          ctx.fillRect(lpX, pierTop, pierW, pierH);
          ctx.fillRect(rpX, pierTop, pierW, pierH);
          ctx.fillStyle = this.fogSeawall1[fogBand]!;
          ctx.fillRect(lpX - 1, pierTop, pierW + 2, capH);
          ctx.fillRect(rpX - 1, pierTop, pierW + 2, capH);
          if (w1 >= 16 && pierH >= 4) {
            const footH = Math.max(1, Math.min(pierH, Math.round(w1 * 0.06)));
            ctx.fillRect(lpX - 1, pierBot - footH, pierW + 2, footH);
            ctx.fillRect(rpX - 1, pierBot - footH, pierW + 2, footH);
          }
        }
      }

      if (prevEnv !== 'bridge' || nextEnv !== 'bridge') {
        this.renderBridgeAbutment(
          ctx,
          fogBand,
          x1,
          y1,
          w1,
          r1,
          horizonY,
          height,
          groundOccluderY,
          false,
          basePlaneY,
        );
      }
    } else if (isViaduct && !legacy && w1 >= 4) {
      if (seg.index % 8 === 0) {
        const pierTop = Math.round(y1);
        const fallbackBot = pierTop + Math.max(6, Math.round(w1 * 0.48));
        const targetBot =
          seg.basePlaneWorldY !== undefined
            ? Math.max(pierTop + Math.max(4, Math.round(w1 * 0.14)), Math.round(basePlaneY))
            : fallbackBot;
        const pierBot = Math.min(height, groundOccluderY, targetBot);
        if (pierBot > pierTop) {
          const pierH = pierBot - pierTop;
          const capH = Math.max(1, Math.min(pierH, Math.round(w1 * 0.12)));
          const capLeft = Math.round(x1 - w1 * 1.12);
          const capSpan = Math.max(4, Math.round(w1 * 2.24));
          const stemW = Math.max(2, Math.round(w1 * 0.28));
          const stemX = Math.round(x1 - stemW * 0.5);

          ctx.fillStyle = this.fogViaductWall1[fogBand]!;
          ctx.fillRect(stemX, pierTop, stemW, pierH);
          if (w1 >= 22) {
            const strutW = Math.max(2, Math.round(r1 * 0.85));
            ctx.fillRect(Math.round(x1 - w1 * 0.98 - strutW * 0.5), pierTop, strutW, pierH);
            ctx.fillRect(Math.round(x1 + w1 * 0.98 - strutW * 0.5), pierTop, strutW, pierH);
          }

          ctx.fillStyle = this.fogViaductJoint[fogBand]!;
          ctx.fillRect(capLeft, pierTop, capSpan, capH);
          if (w1 >= 16 && pierH > capH + 2) {
            const footH = Math.max(1, Math.min(pierH - capH, Math.round(w1 * 0.06)));
            ctx.fillRect(stemX - 1, pierBot - footH, stemW + 2, footH);
          }
        }
      }

      if (prevEnv !== 'viaduct' || nextEnv !== 'viaduct') {
        this.renderBridgeAbutment(
          ctx,
          fogBand,
          x1,
          y1,
          w1,
          r1,
          horizonY,
          height,
          groundOccluderY,
          true,
          basePlaneY,
        );
      }
    }

    // Opaque structural deck slab spanning outer parapet width (prevents any water/under-bridge bleed through seams)
    if ((isBridge || isViaduct) && !legacy) {
      const parThick1 = Math.max(0.75, w1 * 0.085);
      const parThick2 = Math.max(0.5, w2 * 0.085);
      const deckBotY = Math.min(height, y1 + 0.75);
      ctx.fillStyle = isBridge ? this.fogBridgeWall1[fogBand]! : this.fogViaductWall1[fogBand]!;
      polygon(
        ctx,
        x1 - w1 - r1 - parThick1,
        deckBotY,
        x1 + w1 + r1 + parThick1,
        deckBotY,
        x2 + w2 + r2 + parThick2,
        y2,
        x2 - w2 - r2 - parThick2,
        y2,
      );
    }

    if (useFastSliceRect) {
      // Distant thin-slice fast path: separate non-overlapping curb & asphalt fillRects avoid both
      // path tessellation and sub-pixel rumble color bleed across the asphalt surface.
      const mx = (x1 + x2) * 0.5;
      const mw = (w1 + w2) * 0.5;
      const mr = (r1 + r2) * 0.5;
      const roadLeft = Math.round(mx - mw);
      const roadRight = Math.round(mx + mw);
      const roadSpan = Math.max(1, roadRight - roadLeft);
      const curbW = Math.max(1, Math.round(mr));

      ctx.fillStyle = isCoalesced ? this.fogRumbleMid[fogBand]! : rumbleColor;
      ctx.fillRect(roadLeft - curbW, y2, curbW, sliceH);
      ctx.fillRect(roadRight, y2, curbW, sliceH);

      ctx.fillStyle = isCoalesced ? this.fogRoadMid[fogBand]! : roadColor;
      ctx.fillRect(roadLeft, y2, roadSpan, sliceH);

      if (mw >= 2.2 && (isCoalesced || stripe === 0)) {
        ctx.fillStyle = isCoalesced ? this.fogLaneCoalesced[fogBand]! : laneColor;
        const lw = Math.max(1, mw / Math.max(32, 8 * LANES));
        const laneStep = roadSpan / LANES;
        let lx = roadLeft + laneStep;
        for (let lane = 1; lane < LANES; lane++) {
          ctx.fillRect(lx - lw * 0.5, y2, lw, sliceH);
          lx += laneStep;
        }
      }

      // Overdrive outer curb neon rail continuous to horizon
      if (clampedGroove >= 0.85 && (isCoalesced || stripe === 0) && mw >= 2.0) {
        ctx.fillStyle = fogBand === 0 ? palette.mountainRim : this.fogLane[fogBand]!;
        ctx.fillRect(roadLeft - curbW, y2, 1.5, sliceH);
        ctx.fillRect(roadRight + curbW - 1.5, y2, 1.5, sliceH);
      }
    } else {
      ctx.fillStyle = rumbleColor;
      drawRumblePair(ctx, x1, y1, x2, y2, w1, w2, r1, r2);

      ctx.fillStyle = roadColor;
      polygon(ctx, x1 - w1, y1, x1 + w1, y1, x2 + w2, y2, x2 - w2, y2);

      if ((isBridge || isViaduct) && stripe === 0 && w1 >= 14 && seg.index % 8 === 0) {
        ctx.fillStyle = isBridge ? this.fogBridgeJoint[fogBand]! : this.fogViaductJoint[fogBand]!;
        polygon(ctx, x1 - w1, y1, x1 + w1, y1, x2 + w2, y2, x2 - w2, y2);
      }

      if (stripe === 0 && w1 >= 2.2) {
        ctx.fillStyle = laneColor;
        drawLanes(ctx, x1, y1, x2, y2, w1, w2);
      }

      // Zero-GC high-Groove / OVERDRIVE outer curb neon edge rails continuous to horizon
      if (clampedGroove >= 0.85 && stripe === 0 && !isBridge && !isViaduct && w1 >= 2.0) {
        const mx = (x1 + x2) * 0.5;
        const mw = (w1 + w2) * 0.5;
        const mr = (r1 + r2) * 0.5;
        ctx.fillStyle = fogBand === 0 ? palette.mountainRim : this.fogLane[fogBand]!;
        ctx.fillRect(mx - mw - mr, y2, 1.5, sliceH);
        ctx.fillRect(mx + mw + mr - 1.5, y2, 1.5, sliceH);
      }
    }

    // 3D perspective parapets (bridges, viaducts, and smooth rising approach/exit parapet ramps)
    if (isBridge && (legacy ? w1 >= 18 : w1 >= 1.2)) {
      this.renderBridgeParapets(ctx, seg, fogBand, segClipY, x1, y1, w1, r1, x2, y2, w2, r2, 1, 1);
    } else if (isViaduct && (legacy ? w1 >= 18 : w1 >= 1.2)) {
      this.renderViaductParapets(ctx, seg, palette, fogBand, segClipY, x1, y1, w1, r1, x2, y2, w2, r2, 1, 1);
    } else if (!legacy && w1 >= 2.5) {
      if (rampNear > 0.02 || rampFar > 0.02) {
        this.renderViaductParapets(
          ctx,
          seg,
          palette,
          fogBand,
          segClipY,
          x1,
          y1,
          w1,
          r1,
          x2,
          y2,
          w2,
          r2,
          rampNear,
          rampFar,
        );
      } else if (isBayPalette && (shoreMode === 3 || prevEnv === 'bridge' || nextEnv === 'bridge')) {
        const bRampNear = prevEnv === 'bridge' ? 1 : clamp01((blend1 - 0.45) / 0.55);
        const bRampFar = nextEnv === 'bridge' ? 1 : clamp01((blend2 - 0.45) / 0.55);
        if (bRampNear > 0.02 || bRampFar > 0.02) {
          this.renderBridgeParapets(
            ctx,
            seg,
            fogBand,
            segClipY,
            x1,
            y1,
            w1,
            r1,
            x2,
            y2,
            w2,
            r2,
            bRampNear,
            bRampFar,
          );
        }
      }
    }
  }

  private renderForkSegment(
    ctx: CanvasRenderingContext2D,
    seg: RoadSegment,
    rumbleColor: string,
    roadColor: string,
    laneColor: string,
    fogBand: number,
    x1: number,
    y1: number,
    w1: number,
    r1: number,
    x2: number,
    y2: number,
    w2: number,
    r2: number,
    forkZoneStartZ: number,
    trackLength: number,
    choice: 'left' | 'right',
    legacy = false,
    clipT = 1,
  ): void {
    const { p1, p2, stripe } = seg;
    const span = Math.max(1, trackLength - forkZoneStartZ);
    const z1 = clipT < 1 ? p2.worldZ + (p1.worldZ - p2.worldZ) * clipT : p1.worldZ;
    const t1 = clamp01((z1 - forkZoneStartZ) / span);
    const t2 = clamp01((p2.worldZ - forkZoneStartZ) / span);
    const rawDy = p1.screenY - p2.screenY;
    const useFastForkRect =
      !legacy && rawDy <= 1.6 && Math.abs(w1 - w2) <= 4.5 && Math.abs(x1 - x2) <= 3.5;
    const sliceH = y1 - y2;
    const baseLaneStep = Math.max(32, 8 * LANES);

    // Attached dual-carriageway width profile (zero central grass divider — always crossable at x = 0)
    const outLim1 = getForkOuterLimit(t1);
    const outLim2 = getForkOuterLimit(t2);
    const outerW1 = w1 * outLim1;
    const outerW2 = w2 * outLim2;

    // Guide lane offset smoothly transitions 1/3 -> 0.5*FORK_PEAK_OUTER_LIMIT (0.75) -> 1/3
    const wideSpanFrac1 = clamp01((outLim1 - 1) / Math.max(0.01, FORK_PEAK_OUTER_LIMIT - 1));
    const wideSpanFrac2 = clamp01((outLim2 - 1) / Math.max(0.01, FORK_PEAK_OUTER_LIMIT - 1));
    const guideOff1 = 1 / 3 + (outLim1 * 0.5 - 1 / 3) * wideSpanFrac1;
    const guideOff2 = 1 / 3 + (outLim2 * 0.5 - 1 / 3) * wideSpanFrac2;
    const leftGuide1 = x1 - guideOff1 * w1;
    const leftGuide2 = x2 - guideOff2 * w2;
    const rightGuide1 = x1 + guideOff1 * w1;
    const rightGuide2 = x2 + guideOff2 * w2;

    // Flush painted double-line divider along x = 0 (fades in smoothly over t < 0.08, fades out over taper)
    const entryEase = smoothstep(clamp01(t1 / 0.08));
    const taperFade =
      t2 > FORK_TAPER_START_T
        ? Math.max(0, 1 - clamp01((t2 - FORK_TAPER_START_T) / FORK_CONVERGE_SPAN_T))
        : 1;
    const showCenterDivider = w1 >= 4 && entryEase > 0.05 && taperFade > 0.05;
    const cyanCol = choice === 'left' ? this.fogForkCyan[fogBand]! : this.fogForkCyanDim[fogBand]!;
    const amberCol =
      choice === 'right' ? this.fogForkAmber[fogBand]! : this.fogForkAmberDim[fogBand]!;

    if (useFastForkRect) {
      const mx = (x1 + x2) * 0.5;
      const ow = (outerW1 + outerW2) * 0.5;
      const mr = (r1 + r2) * 0.5;
      const roadLeft = Math.round(mx - ow);
      const roadRight = Math.round(mx + ow);
      const roadSpan = Math.max(1, roadRight - roadLeft);
      const curbW = Math.max(1, Math.round(mr));

      ctx.fillStyle = rumbleColor;
      ctx.fillRect(roadLeft - curbW, y2, curbW, sliceH);
      ctx.fillRect(roadRight, y2, curbW, sliceH);

      ctx.fillStyle = roadColor;
      ctx.fillRect(roadLeft, y2, roadSpan, sliceH);

      if (showCenterDivider) {
        const mw = (w1 + w2) * 0.5;
        const divGap = Math.max(1, mw * 0.014 * entryEase * taperFade);
        const divBase = Math.max(1, mw / baseLaneStep);
        const lW = divBase * (choice === 'left' ? 1.55 : 0.95) * taperFade;
        const rW = divBase * (choice === 'right' ? 1.55 : 0.95) * taperFade;
        if (lW >= 0.4) {
          ctx.fillStyle = cyanCol;
          ctx.fillRect(mx - divGap - lW, y2, Math.max(1, lW), sliceH);
        }
        if (rW >= 0.4) {
          ctx.fillStyle = amberCol;
          ctx.fillRect(mx + divGap, y2, Math.max(1, rW), sliceH);
        }
      }

      if (stripe === 0 && w1 >= 2.2) {
        const mw = (w1 + w2) * 0.5;
        const baseLw = Math.max(1, mw / baseLaneStep);
        const activeLw = baseLw * (1 + 0.65 * wideSpanFrac1);
        const leftMid = (leftGuide1 + leftGuide2) * 0.5;
        const rightMid = (rightGuide1 + rightGuide2) * 0.5;
        ctx.fillStyle = choice === 'left' ? this.fogForkCyan[fogBand]! : laneColor;
        const lW = choice === 'left' ? activeLw : baseLw;
        ctx.fillRect(leftMid - lW * 0.5, y2, lW, sliceH);
        ctx.fillStyle = choice === 'right' ? this.fogForkAmber[fogBand]! : laneColor;
        const rW = choice === 'right' ? activeLw : baseLw;
        ctx.fillRect(rightMid - rW * 0.5, y2, rW, sliceH);
      }
      return;
    }

    // Continuous outer rumble strips enclosing both attached carriageways
    ctx.fillStyle = rumbleColor;
    drawRumblePair(ctx, x1, y1, x2, y2, outerW1, outerW2, r1, r2);

    // Unified contiguous asphalt surface across both left & right branches
    ctx.fillStyle = roadColor;
    polygon(ctx, x1 - outerW1, y1, x1 + outerW1, y1, x2 + outerW2, y2, x2 - outerW2, y2);

    // Flush painted double-line center seam at x = 0 (zero physical median — drive across anytime)
    if (showCenterDivider) {
      const gap1 = Math.max(1, w1 * 0.014 * entryEase * taperFade);
      const gap2 = Math.max(1, w2 * 0.014 * entryEase * taperFade);
      const base1 = Math.max(0.8, w1 / baseLaneStep);
      const base2 = Math.max(0.8, w2 / baseLaneStep);
      const lw1 = base1 * (choice === 'left' ? 1.55 : 0.95) * taperFade;
      const lw2 = base2 * (choice === 'left' ? 1.55 : 0.95) * taperFade;
      const rw1 = base1 * (choice === 'right' ? 1.55 : 0.95) * taperFade;
      const rw2 = base2 * (choice === 'right' ? 1.55 : 0.95) * taperFade;

      if (lw1 >= 0.4) {
        ctx.fillStyle = cyanCol;
        polygon(
          ctx,
          x1 - gap1 - lw1,
          y1,
          x1 - gap1,
          y1,
          x2 - gap2,
          y2,
          x2 - gap2 - lw2,
          y2,
        );
      }
      if (rw1 >= 0.4) {
        ctx.fillStyle = amberCol;
        polygon(
          ctx,
          x1 + gap1,
          y1,
          x1 + gap1 + rw1,
          y1,
          x2 + gap2 + rw2,
          y2,
          x2 + gap2,
          y2,
        );
      }
    }

    // Dashed lane guide down each carriageway branch
    if (stripe === 0 && w1 >= 2.2) {
      const baseHalf1 = Math.max(0.5, w1 / (baseLaneStep * 2));
      const baseHalf2 = Math.max(0.5, w2 / (baseLaneStep * 2));
      const activeHalf1 = baseHalf1 * (1 + 0.65 * wideSpanFrac1);
      const activeHalf2 = baseHalf2 * (1 + 0.65 * wideSpanFrac2);

      const lHalf1 = choice === 'left' ? activeHalf1 : baseHalf1;
      const lHalf2 = choice === 'left' ? activeHalf2 : baseHalf2;
      ctx.fillStyle = choice === 'left' ? this.fogForkCyan[fogBand]! : laneColor;
      polygon(
        ctx,
        leftGuide1 - lHalf1,
        y1,
        leftGuide1 + lHalf1,
        y1,
        leftGuide2 + lHalf2,
        y2,
        leftGuide2 - lHalf2,
        y2,
      );

      const rHalf1 = choice === 'right' ? activeHalf1 : baseHalf1;
      const rHalf2 = choice === 'right' ? activeHalf2 : baseHalf2;
      ctx.fillStyle = choice === 'right' ? this.fogForkAmber[fogBand]! : laneColor;
      polygon(
        ctx,
        rightGuide1 - rHalf1,
        y1,
        rightGuide1 + rHalf1,
        y1,
        rightGuide2 + rHalf2,
        y2,
        rightGuide2 - rHalf2,
        y2,
      );
    }
  }

  private renderBridgeAbutment(
    ctx: CanvasRenderingContext2D,
    fogBand: number,
    x1: number,
    y1: number,
    w1: number,
    r1: number,
    horizonY: number,
    height: number,
    segClipY: number,
    isViaduct = false,
    basePlaneY = height,
  ): void {
    // Strictly under-deck concrete abutment support pier (y1 -> botY); zero above-deck rectangular blocks or 2D wing-walls.
    const pierW = Math.max(2, Math.round(r1 * 1.15));
    const topY = Math.round(y1);
    const botY = Math.min(
      height,
      segClipY,
      Math.max(
        Math.round(basePlaneY),
        Math.round(y1 + Math.max(8, w1 * 0.55)),
        horizonY + Math.max(6, Math.round(w1 * 0.22)),
      ),
    );
    if (botY <= topY) return;
    const pierH = Math.max(2, botY - topY);
    const lx = Math.round(x1 - w1 - r1 - pierW * 0.65);
    const rx = Math.round(x1 + w1 + r1 - pierW * 0.35);

    ctx.fillStyle = isViaduct ? this.fogViaductWall0[fogBand]! : this.fogSeawall0[fogBand]!;
    ctx.fillRect(lx, topY, pierW, pierH);
    ctx.fillRect(rx, topY, pierW, pierH);

    const capH = Math.max(1, Math.min(pierH, Math.round(w1 * 0.08)));
    ctx.fillStyle = isViaduct ? this.fogViaductJoint[fogBand]! : this.fogSeawall1[fogBand]!;
    ctx.fillRect(lx - 1, topY, pierW + 2, capH);
    ctx.fillRect(rx - 1, topY, pierW + 2, capH);
  }

  private flushParapetLights(ctx: CanvasRenderingContext2D): void {
    const count = this.parapetLightCount;
    if (count <= 0) return;
    let lastColor = '';
    for (let i = 0; i < count; i++) {
      const col = this.parapetLightColor[i]!;
      if (col !== lastColor) {
        ctx.fillStyle = col;
        lastColor = col;
      }
      const sz = this.parapetLightSize[i]!;
      const y = this.parapetLightY[i]!;
      ctx.fillRect(this.parapetLightLX[i]!, y, sz, sz);
      ctx.fillRect(this.parapetLightRX[i]!, y, sz, sz);
    }
    this.parapetLightCount = 0;
  }

  private renderBridgeParapets(
    ctx: CanvasRenderingContext2D,
    seg: RoadSegment,
    fogBand: number,
    segClipY: number,
    x1: number,
    y1: number,
    w1: number,
    r1: number,
    x2: number,
    y2: number,
    w2: number,
    r2: number,
    heightScale1 = 1,
    heightScale2 = 1,
  ): void {
    if (heightScale1 <= 0 && heightScale2 <= 0) return;
    const stripe = seg.stripe;
    const parH1 = w1 * 0.16 * heightScale1;
    const parH2 = w2 * 0.16 * heightScale2;
    const inL1 = x1 - w1 - r1;
    const inR1 = x1 + w1 + r1;
    const inL2 = x2 - w2 - r2;
    const inR2 = x2 + w2 + r2;
    const thick1 = Math.max(0.75, w1 * 0.085);
    const thick2 = Math.max(0.5, w2 * 0.085);
    const outL1 = inL1 - thick1;
    const outR1 = inR1 + thick1;
    const outL2 = inL2 - thick2;
    const outR2 = inR2 + thick2;

    const topL1Y = y1 - parH1;
    const topL2Y = y2 - parH2;
    const baseY1 = y1 + 0.5;

    // 1. Solid outer structural silhouette backing (zero hollow slivers in curves/ramps)
    ctx.fillStyle = this.fogBridgeWall1[fogBand]!;
    ctx.beginPath();
    ctx.moveTo(outL1, baseY1);
    ctx.lineTo(outL1, topL1Y);
    ctx.lineTo(outL2, topL2Y);
    ctx.lineTo(inL2, topL2Y);
    ctx.lineTo(inL2, y2);
    ctx.lineTo(inL1, baseY1);
    ctx.closePath();
    ctx.moveTo(inR1, baseY1);
    ctx.lineTo(inR2, y2);
    ctx.lineTo(inR2, topL2Y);
    ctx.lineTo(outR2, topL2Y);
    ctx.lineTo(outR1, topL1Y);
    ctx.lineTo(outR1, baseY1);
    ctx.closePath();
    ctx.fill();

    // 2. Inner road-facing 3D parapet wall in true unrounded perspective
    ctx.fillStyle = stripe === 0 ? this.fogBridgeWall0[fogBand]! : this.fogBridgeWall1[fogBand]!;
    ctx.beginPath();
    ctx.moveTo(inL1, baseY1);
    ctx.lineTo(inL1, topL1Y);
    ctx.lineTo(inL2, topL2Y);
    ctx.lineTo(inL2, y2);
    ctx.closePath();
    ctx.moveTo(inR1, baseY1);
    ctx.lineTo(inR1, topL1Y);
    ctx.lineTo(inR2, topL2Y);
    ctx.lineTo(inR2, y2);
    ctx.closePath();
    ctx.fill();

    // 3. Continuous sloped 3D perspective top chrome coping rail on EVERY segment (no flat 2D bars)
    ctx.fillStyle = this.fogBridgeRail[fogBand]!;
    ctx.beginPath();
    ctx.moveTo(outL1, topL1Y);
    ctx.lineTo(inL1, topL1Y);
    ctx.lineTo(inL2, topL2Y);
    ctx.lineTo(outL2, topL2Y);
    ctx.closePath();
    ctx.moveTo(inR1, topL1Y);
    ctx.lineTo(outR1, topL1Y);
    ctx.lineTo(outR2, topL2Y);
    ctx.lineTo(inR2, topL2Y);
    ctx.closePath();
    ctx.fill();

    // Flush reflector studs anchored strictly along the inner wall perspective face
    const midParH = (parH1 + parH2) * 0.5;
    if (stripe === 0 && (w1 + w2) * 0.5 >= 4 && midParH >= 2.2) {
      const reflSize = Math.max(1, Math.min(3, Math.round(midParH * 0.28)));
      const baseAnchorY = (y1 + y2) * 0.5;
      const reflY = Math.round(baseAnchorY - midParH * 0.55 - reflSize * 0.5);
      if (reflY + reflSize <= segClipY && this.parapetLightCount < MAX_DRAW_DISTANCE) {
        const idx = this.parapetLightCount++;
        this.parapetLightLX[idx] = Math.round((inL1 + inL2) * 0.5);
        this.parapetLightRX[idx] = Math.round((inR1 + inR2) * 0.5 - reflSize);
        this.parapetLightY[idx] = reflY;
        this.parapetLightSize[idx] = reflSize;
        this.parapetLightColor[idx] =
          seg.index % 4 === 0 ? this.fogBridgeLightCyan[fogBand]! : this.fogBridgeLightAmber[fogBand]!;
      }
    }
  }

  private renderViaductParapets(
    ctx: CanvasRenderingContext2D,
    seg: RoadSegment,
    palette: StagePalette,
    fogBand: number,
    segClipY: number,
    x1: number,
    y1: number,
    w1: number,
    r1: number,
    x2: number,
    y2: number,
    w2: number,
    r2: number,
    heightScale1 = 1,
    heightScale2 = 1,
  ): void {
    if (heightScale1 <= 0 && heightScale2 <= 0) return;
    const stripe = seg.stripe;
    const parH1 = w1 * 0.22 * heightScale1;
    const parH2 = w2 * 0.22 * heightScale2;
    const inL1 = x1 - w1 - r1;
    const inR1 = x1 + w1 + r1;
    const inL2 = x2 - w2 - r2;
    const inR2 = x2 + w2 + r2;
    const thick1 = Math.max(0.85, w1 * 0.095);
    const thick2 = Math.max(0.55, w2 * 0.095);
    const outL1 = inL1 - thick1;
    const outR1 = inR1 + thick1;
    const outL2 = inL2 - thick2;
    const outR2 = inR2 + thick2;

    const topL1Y = y1 - parH1;
    const topL2Y = y2 - parH2;
    const baseY1 = y1 + 0.5;

    // 1. Solid outer silhouette backing
    ctx.fillStyle = this.fogViaductWall1[fogBand]!;
    ctx.beginPath();
    ctx.moveTo(outL1, baseY1);
    ctx.lineTo(outL1, topL1Y);
    ctx.lineTo(outL2, topL2Y);
    ctx.lineTo(inL2, topL2Y);
    ctx.lineTo(inL2, y2);
    ctx.lineTo(inL1, baseY1);
    ctx.closePath();
    ctx.moveTo(inR1, baseY1);
    ctx.lineTo(inR2, y2);
    ctx.lineTo(inR2, topL2Y);
    ctx.lineTo(outR2, topL2Y);
    ctx.lineTo(outR1, topL1Y);
    ctx.lineTo(outR1, baseY1);
    ctx.closePath();
    ctx.fill();

    // 2. Inner Shuto-style concrete sound-barrier face in true perspective
    ctx.fillStyle = stripe === 0 ? this.fogViaductWall0[fogBand]! : this.fogViaductWall1[fogBand]!;
    ctx.beginPath();
    ctx.moveTo(inL1, baseY1);
    ctx.lineTo(inL1, topL1Y);
    ctx.lineTo(inL2, topL2Y);
    ctx.lineTo(inL2, y2);
    ctx.closePath();
    ctx.moveTo(inR1, baseY1);
    ctx.lineTo(inR1, topL1Y);
    ctx.lineTo(inR2, topL2Y);
    ctx.lineTo(inR2, y2);
    ctx.closePath();
    ctx.fill();

    // 3. Continuous sloped 3D top rail on EVERY segment
    ctx.fillStyle = fogBand === 0 ? palette.mountainRim : this.fogLane[fogBand]!;
    ctx.beginPath();
    ctx.moveTo(outL1, topL1Y);
    ctx.lineTo(inL1, topL1Y);
    ctx.lineTo(inL2, topL2Y);
    ctx.lineTo(outL2, topL2Y);
    ctx.closePath();
    ctx.moveTo(inR1, topL1Y);
    ctx.lineTo(outR1, topL1Y);
    ctx.lineTo(outR2, topL2Y);
    ctx.lineTo(inR2, topL2Y);
    ctx.closePath();
    ctx.fill();

    const midParH = (parH1 + parH2) * 0.5;
    if (stripe === 0 && (w1 + w2) * 0.5 >= 4 && midParH >= 2.2) {
      const reflSize = Math.max(1, Math.min(3, Math.round(midParH * 0.24)));
      const baseAnchorY = (y1 + y2) * 0.5;
      const reflY = Math.round(baseAnchorY - midParH * 0.55 - reflSize * 0.5);
      if (reflY + reflSize <= segClipY && this.parapetLightCount < MAX_DRAW_DISTANCE) {
        const idx = this.parapetLightCount++;
        this.parapetLightLX[idx] = Math.round((inL1 + inL2) * 0.5);
        this.parapetLightRX[idx] = Math.round((inR1 + inR2) * 0.5 - reflSize);
        this.parapetLightY[idx] = reflY;
        this.parapetLightSize[idx] = reflSize;
        this.parapetLightColor[idx] =
          seg.index % 4 === 0 ? this.fogViaductLightAmber[fogBand]! : this.fogRumble1[fogBand]!;
      }
    }
  }

  private renderTunnelSegment(
    ctx: CanvasRenderingContext2D,
    width: number,
    height: number,
    seg: RoadSegment,
    palette: StagePalette,
    fogBand: number,
    grassColor: string,
    roadColor: string,
    rumbleColor: string,
    laneColor: string,
    x1: number,
    y1: number,
    w1: number,
    r1: number,
    x2: number,
    y2: number,
    w2: number,
    r2: number,
    beatPulse: number,
    isCameraInTunnel: boolean,
    isTunnelEntry: boolean,
    isTunnelExit: boolean,
    segClipY = Number.POSITIVE_INFINITY,
    drawRoadFloor = true,
    isCoalesced = false,
  ): void {
    const stripe = seg.stripe;
    // Beat-stable tunnel walls (anchored strictly to road width, independent of beatPulse)
    const wallL1 = x1 - w1 * 1.24;
    const wallR1 = x1 + w1 * 1.24;
    const wallL2 = x2 - w2 * 1.24;
    const wallR2 = x2 + w2 * 1.24;

    const tunnelH1 = Math.max(4, w1 * 1.16);
    const tunnelH2 = Math.max(3, w2 * 1.16);
    const wallBot1 = Math.min(y1, segClipY);
    const wallBot2 = Math.min(y2, segClipY);
    const rawCeilY1 = y1 - tunnelH1;
    const rawCeilY2 = y2 - tunnelH2;
    const rawDadoY1 = y1 - tunnelH1 * 0.3;
    const rawDadoY2 = y2 - tunnelH2 * 0.3;
    const rawHaunchY1 = y1 - tunnelH1 * 0.76;
    const rawHaunchY2 = y2 - tunnelH2 * 0.76;
    const ceilY1 = Math.min(rawCeilY1, wallBot1);
    const ceilY2 = Math.min(rawCeilY2, wallBot2);
    const dadoY1 = Math.min(rawDadoY1, wallBot1);
    const dadoY2 = Math.min(rawDadoY2, wallBot2);
    const haunchY1 = Math.min(rawHaunchY1, wallBot1);
    const haunchY2 = Math.min(rawHaunchY2, wallBot2);
    const crownL1 = wallL1 + w1 * 0.24;
    const crownR1 = wallR1 - w1 * 0.24;
    const crownL2 = wallL2 + w2 * 0.24;
    const crownR2 = wallR2 - w2 * 0.24;

    if (
      isCameraInTunnel &&
      !isTunnelExit &&
      this.tunnelMaskEmitted &&
      wallL2 + w2 * 0.06 <= 0 &&
      wallR2 - w2 * 0.06 >= width &&
      haunchY2 + w2 * 0.06 <= 0 &&
      wallBot2 >= height &&
      wallL1 + w1 * 0.06 <= 0 &&
      wallR1 - w1 * 0.06 >= width &&
      haunchY1 + w1 * 0.06 <= 0 &&
      wallBot1 >= height
    ) {
      this.boreMinX = 0;
      this.boreMaxX = width;
      this.boreMinY = 0;
      this.boreMaxY = height;
      this.boreBoundsInit = true;
      return;
    }

    const outerPad1 = Math.max(2, w1 * 0.26);
    const outerPad2 = Math.max(1, w2 * 0.26);
    const outerL1 = wallL1 - outerPad1;
    const outerR1 = wallR1 + outerPad1;
    const outerL2 = wallL2 - outerPad2;
    const outerR2 = wallR2 + outerPad2;
    const outerCeilY1 = Math.min(rawCeilY1 - outerPad1 * 0.85, wallBot1);
    const outerCeilY2 = Math.min(rawCeilY2 - outerPad2 * 0.85, wallBot2);

    // Clip near floor edge along p2 -> p1 to segClipY without distorting upper 3D wall/ceiling geometry
    const topFloorY = y2 + 1;
    const hasFloorClip = y1 > segClipY && topFloorY < segClipY && y1 - topFloorY > 0.0001;
    let roadX1 = x1;
    let roadW1 = w1;
    let roadR1 = r1;
    let roadY1 = Math.min(y1, segClipY);
    let roadWallL1 = wallL1;
    let roadWallR1 = wallR1;
    if (hasFloorClip) {
      const floorClipT = clamp01((segClipY - topFloorY) / (y1 - topFloorY));
      roadX1 = x2 + (x1 - x2) * floorClipT;
      roadW1 = w2 + (w1 - w2) * floorClipT;
      roadR1 = r2 + (r1 - r2) * floorClipT;
      roadY1 = segClipY;
      roadWallL1 = roadX1 - roadW1 * 1.24;
      roadWallR1 = roadX1 + roadW1 * 1.24;
    }

    // 1. Exterior surround / approach terrain + zero-leak curve/crest occlusion (zero ctx.clip)
    if (isCameraInTunnel) {
      let darkFillSet = false;
      if (!this.tunnelMaskEmitted) {
        ctx.fillStyle = '#070510';
        darkFillSet = true;
        // Emit the full-viewport surround mask once per frame on the farthest visible slice of
        // the current tunnel so outdoor sky/horizon stay visible strictly through the octagonal exit mouth.
        const topH = Math.max(0, Math.min(height, ceilY2));
        if (topH > 0) {
          ctx.fillRect(0, 0, width, topH);
        }
        const botY = Math.max(topH, Math.min(height, wallBot2));
        const spanY = botY - topH;
        const leftW = Math.max(0, Math.min(width, wallL2));
        if (leftW > 0 && spanY > 0) {
          ctx.fillRect(0, topH, leftW, spanY);
        }
        const rightX = Math.max(0, Math.min(width, wallR2));
        if (rightX < width && spanY > 0) {
          ctx.fillRect(rightX, topH, width - rightX, spanY);
        }
        if (botY < height) {
          ctx.fillRect(0, botY, width, height - botY);
        }
        // Chamfered corner spandrels framing the octagonal exit mouth
        if (w2 >= 4) {
          ctx.beginPath();
          ctx.moveTo(wallL2, ceilY2);
          ctx.lineTo(crownL2, ceilY2);
          ctx.lineTo(wallL2, haunchY2);
          ctx.closePath();
          ctx.moveTo(crownR2, ceilY2);
          ctx.lineTo(wallR2, ceilY2);
          ctx.lineTo(wallR2, haunchY2);
          ctx.closePath();
          ctx.fill();
        }
        this.tunnelMaskEmitted = true;
      }

      const exitRimPad =
        isTunnelExit && w2 >= 6 && rawCeilY2 < wallBot2 ? Math.max(1, Math.round(w2 * 0.065)) : 0;
      const occludeL = Math.max(0, Math.min(width, Math.min(wallL1, wallL2 - exitRimPad)));
      const occludeR = Math.max(0, Math.min(width, Math.max(wallR1, wallR2 + exitRimPad)));
      const occludeTop = Math.max(0, Math.min(height, Math.min(ceilY1, ceilY2 - exitRimPad)));
      const occludeBot = Math.max(0, Math.min(height, Math.max(wallBot1, wallBot2)));

      if (!this.boreBoundsInit) {
        this.boreMinX = occludeL;
        this.boreMaxX = occludeR;
        this.boreMinY = occludeTop;
        this.boreMaxY = occludeBot;
        this.boreBoundsInit = true;
      } else {
        // Occlude farther curved/crest bore pixels that swing outside this nearer slice's rock walls
        let tightened = false;
        if (occludeL > this.boreMinX && this.boreMaxY > this.boreMinY) {
          const fillW = Math.min(this.boreMaxX, occludeL) - this.boreMinX;
          if (fillW > 0) {
            if (!darkFillSet) {
              ctx.fillStyle = '#070510';
              darkFillSet = true;
            }
            ctx.fillRect(
              this.boreMinX,
              this.boreMinY,
              fillW,
              this.boreMaxY - this.boreMinY,
            );
            tightened = true;
          }
          this.boreMinX = Math.min(this.boreMaxX, occludeL);
        }
        if (occludeR < this.boreMaxX && this.boreMaxY > this.boreMinY) {
          const startX = Math.max(this.boreMinX, occludeR);
          const fillW = this.boreMaxX - startX;
          if (fillW > 0) {
            if (!darkFillSet) {
              ctx.fillStyle = '#070510';
              darkFillSet = true;
            }
            ctx.fillRect(
              startX,
              this.boreMinY,
              fillW,
              this.boreMaxY - this.boreMinY,
            );
            tightened = true;
          }
          this.boreMaxX = Math.max(this.boreMinX, occludeR);
        }
        if (occludeTop > this.boreMinY && this.boreMaxX > this.boreMinX) {
          const fillH = Math.min(this.boreMaxY, occludeTop) - this.boreMinY;
          if (fillH > 0) {
            if (!darkFillSet) {
              ctx.fillStyle = '#070510';
              darkFillSet = true;
            }
            ctx.fillRect(
              this.boreMinX,
              this.boreMinY,
              this.boreMaxX - this.boreMinX,
              fillH,
            );
            tightened = true;
          }
          this.boreMinY = Math.min(this.boreMaxY, occludeTop);
        }
        if (occludeBot < this.boreMaxY && this.boreMaxX > this.boreMinX) {
          const startY = Math.max(this.boreMinY, occludeBot);
          const fillH = this.boreMaxY - startY;
          if (fillH > 0) {
            if (!darkFillSet) {
              ctx.fillStyle = '#070510';
              darkFillSet = true;
            }
            ctx.fillRect(
              this.boreMinX,
              startY,
              this.boreMaxX - this.boreMinX,
              fillH,
            );
            tightened = true;
          }
          this.boreMaxY = Math.max(this.boreMinY, occludeBot);
        }
        if (tightened && w1 >= 14) {
          if (!darkFillSet) {
            ctx.fillStyle = '#070510';
          }
          const spandrelTopY = Math.min(ceilY1, ceilY2);
          ctx.beginPath();
          ctx.moveTo(wallL2, spandrelTopY);
          ctx.lineTo(crownL2, spandrelTopY);
          ctx.lineTo(wallL2, haunchY2);
          ctx.closePath();
          ctx.moveTo(crownR2, spandrelTopY);
          ctx.lineTo(wallR2, spandrelTopY);
          ctx.lineTo(wallR2, haunchY2);
          ctx.closePath();
          ctx.fill();
        }
        if (occludeL < this.boreMinX) this.boreMinX = occludeL;
        if (occludeR > this.boreMaxX) this.boreMaxX = occludeR;
        if (occludeTop < this.boreMinY) this.boreMinY = occludeTop;
        if (occludeBot > this.boreMaxY) this.boreMaxY = occludeBot;
      }
    } else {
      // Approaching from outside: paint ground terrain strictly outside the tunnel shell so grass never bleeds inside the bore
      if (drawRoadFloor && wallBot1 > wallBot2) {
        const terrainSpanH = wallBot1 - wallBot2;
        const leftGrassW = Math.max(0, Math.min(width, Math.min(outerL1, outerL2) + 1));
        const rightGrassX = Math.max(0, Math.min(width, Math.max(outerR1, outerR2) - 1));
        ctx.fillStyle = grassColor;
        if (leftGrassW > 0) {
          ctx.fillRect(0, wallBot2, leftGrassW, terrainSpanH);
        }
        if (rightGrassX < width) {
          ctx.fillRect(rightGrassX, wallBot2, width - rightGrassX, terrainSpanH);
        }
      }

      ctx.fillStyle = stripe === 0 ? this.fogTunnelOuter0[fogBand]! : this.fogTunnelOuter1[fogBand]!;
      ctx.beginPath();
      // Left outer casing flank (reaches inner wall at p2 so curves never leak sky)
      ctx.moveTo(outerL1, wallBot1);
      ctx.lineTo(outerL1, outerCeilY1);
      ctx.lineTo(outerL2, outerCeilY2);
      ctx.lineTo(crownL2, ceilY2);
      ctx.lineTo(wallL2, haunchY2);
      ctx.lineTo(wallL2, wallBot2);
      if (hasFloorClip) ctx.lineTo(roadWallL1, wallBot1);
      ctx.closePath();
      // Right outer casing flank
      ctx.moveTo(outerR1, wallBot1);
      ctx.lineTo(outerR1, outerCeilY1);
      ctx.lineTo(outerR2, outerCeilY2);
      ctx.lineTo(crownR2, ceilY2);
      ctx.lineTo(wallR2, haunchY2);
      ctx.lineTo(wallR2, wallBot2);
      if (hasFloorClip) ctx.lineTo(roadWallR1, wallBot1);
      ctx.closePath();
      // Top outer roof slab + far brow fascia (strictly above ceilY2 — never occludes bore opening)
      ctx.moveTo(outerL1, outerCeilY1);
      ctx.lineTo(outerR1, outerCeilY1);
      ctx.lineTo(outerR2, outerCeilY2);
      ctx.lineTo(outerL2, outerCeilY2);
      ctx.closePath();
      if (ceilY2 > outerCeilY2) {
        ctx.moveTo(outerL2, outerCeilY2);
        ctx.lineTo(outerR2, outerCeilY2);
        ctx.lineTo(crownR2, ceilY2);
        ctx.lineTo(crownL2, ceilY2);
        ctx.closePath();
      }
      ctx.fill();

      // Cap only the farthest visible slice of a horizon-clipped tunnel with no exit behind it
      if (!this.extTunnelActive && !isTunnelExit) {
        ctx.fillStyle = '#070510';
        ctx.beginPath();
        ctx.moveTo(wallL2, wallBot2);
        ctx.lineTo(wallL2, haunchY2);
        ctx.lineTo(crownL2, ceilY2);
        ctx.lineTo(crownR2, ceilY2);
        ctx.lineTo(wallR2, haunchY2);
        ctx.lineTo(wallR2, wallBot2);
        ctx.closePath();
        ctx.fill();
      }
      this.extTunnelActive = true;
    }

    // 2. Interior octagonal vaulted surfaces (full-height & full-depth LOD-tiered for 60 FPS)
    const isRibSeg = seg.index % 12 === 0;
    const hasCeilingLight = seg.tunnelLight !== undefined ? seg.tunnelLight : seg.index % 16 === 0;
    if (w1 < 28) {
      // Far/Mid LOD: 1 batched wall+haunch path + ceiling crown (preserves silhouettes at low GPU cost)
      ctx.fillStyle = isRibSeg && w1 >= 16 ? '#1f1a33' : '#181429';
      ctx.beginPath();
      ctx.moveTo(wallL1, wallBot1);
      ctx.lineTo(wallL1, haunchY1);
      ctx.lineTo(crownL1, ceilY1);
      ctx.lineTo(crownL2, ceilY2);
      ctx.lineTo(wallL2, haunchY2);
      ctx.lineTo(wallL2, wallBot2);
      if (hasFloorClip) ctx.lineTo(roadWallL1, wallBot1);
      ctx.closePath();
      ctx.moveTo(wallR1, wallBot1);
      ctx.lineTo(wallR1, haunchY1);
      ctx.lineTo(crownR1, ceilY1);
      ctx.lineTo(crownR2, ceilY2);
      ctx.lineTo(wallR2, haunchY2);
      ctx.lineTo(wallR2, wallBot2);
      if (hasFloorClip) ctx.lineTo(roadWallR1, wallBot1);
      ctx.closePath();
      ctx.fill();

      ctx.fillStyle = '#0d0a1a';
      polygon(ctx, crownL1, ceilY1, crownR1, ceilY1, crownR2, ceilY2, crownL2, ceilY2);
    } else {
      // Near/Foreground LOD (w1 >= 28): lower tiled dado + paneled upper wall/haunch + ceiling crown
      ctx.fillStyle = isRibSeg ? '#1f1a33' : stripe === 0 ? '#231e38' : '#1e1a30';
      ctx.beginPath();
      ctx.moveTo(wallL1, wallBot1);
      ctx.lineTo(wallL1, dadoY1);
      ctx.lineTo(wallL2, dadoY2);
      ctx.lineTo(wallL2, wallBot2);
      if (hasFloorClip) ctx.lineTo(roadWallL1, wallBot1);
      ctx.closePath();
      ctx.moveTo(wallR1, wallBot1);
      ctx.lineTo(wallR1, dadoY1);
      ctx.lineTo(wallR2, dadoY2);
      ctx.lineTo(wallR2, wallBot2);
      if (hasFloorClip) ctx.lineTo(roadWallR1, wallBot1);
      ctx.closePath();
      ctx.fill();

      ctx.fillStyle = isRibSeg
        ? '#120e20'
        : hasCeilingLight && w1 >= 34
          ? '#241e3e'
          : stripe === 0
            ? '#1b1630'
            : '#161226';
      ctx.beginPath();
      ctx.moveTo(wallL1, dadoY1);
      ctx.lineTo(wallL1, haunchY1);
      ctx.lineTo(crownL1, ceilY1);
      ctx.lineTo(crownL2, ceilY2);
      ctx.lineTo(wallL2, haunchY2);
      ctx.lineTo(wallL2, dadoY2);
      ctx.closePath();
      ctx.moveTo(wallR1, dadoY1);
      ctx.lineTo(wallR1, haunchY1);
      ctx.lineTo(crownR1, ceilY1);
      ctx.lineTo(crownR2, ceilY2);
      ctx.lineTo(wallR2, haunchY2);
      ctx.lineTo(wallR2, dadoY2);
      ctx.closePath();
      ctx.fill();

      ctx.fillStyle = isRibSeg ? '#090713' : stripe === 0 ? '#0c0918' : '#090714';
      polygon(ctx, crownL1, ceilY1, crownR1, ceilY1, crownR2, ceilY2, crownL2, ceilY2);

      // Foreground architectural details (conduit, panel rib, ceiling runners, handrail)
      if (w1 >= 52 && (rawHaunchY1 < wallBot1 || rawHaunchY2 < wallBot2)) {
        const conduitH1 = Math.max(1, w1 * 0.022);
        const conduitH2 = Math.max(1, w2 * 0.022);
        const condTop1 = Math.min(wallBot1, haunchY1 - conduitH1 * 0.5);
        const condBot1 = Math.min(wallBot1, haunchY1 + conduitH1 * 0.5);
        const condTop2 = Math.min(wallBot2, haunchY2 - conduitH2 * 0.5);
        const condBot2 = Math.min(wallBot2, haunchY2 + conduitH2 * 0.5);
        ctx.fillStyle = stripe === 0 ? '#302850' : '#262040';
        ctx.beginPath();
        ctx.moveTo(wallL1, condBot1);
        ctx.lineTo(wallL1, condTop1);
        ctx.lineTo(wallL2, condTop2);
        ctx.lineTo(wallL2, condBot2);
        ctx.closePath();
        ctx.moveTo(wallR1, condBot1);
        ctx.lineTo(wallR1, condTop1);
        ctx.lineTo(wallR2, condTop2);
        ctx.lineTo(wallR2, condBot2);
        ctx.closePath();
        ctx.fill();

        if (w1 >= 60 && stripe === 0) {
          const midWallY1 = Math.min(wallBot1, (dadoY1 + haunchY1) * 0.5);
          const midWallY2 = Math.min(wallBot2, (dadoY2 + haunchY2) * 0.5);
          const jointH1 = Math.max(1, w1 * 0.016);
          const jointH2 = Math.max(1, w2 * 0.016);
          ctx.fillStyle = '#262042';
          ctx.beginPath();
          ctx.moveTo(wallL1, midWallY1 + jointH1 * 0.5);
          ctx.lineTo(wallL1, midWallY1 - jointH1 * 0.5);
          ctx.lineTo(wallL2, midWallY2 - jointH2 * 0.5);
          ctx.lineTo(wallL2, midWallY2 + jointH2 * 0.5);
          ctx.closePath();
          ctx.moveTo(wallR1, midWallY1 + jointH1 * 0.5);
          ctx.lineTo(wallR1, midWallY1 - jointH1 * 0.5);
          ctx.lineTo(wallR2, midWallY2 - jointH2 * 0.5);
          ctx.lineTo(wallR2, midWallY2 + jointH2 * 0.5);
          ctx.closePath();
          ctx.fill();

          if (rawCeilY1 < wallBot1 && rawCeilY2 < wallBot2) {
            const runW1 = w1 * 0.06;
            const runW2 = w2 * 0.06;
            ctx.fillStyle = '#1a152e';
            ctx.beginPath();
            ctx.moveTo(crownL1 + w1 * 0.14, ceilY1);
            ctx.lineTo(crownL1 + w1 * 0.14 + runW1, ceilY1);
            ctx.lineTo(crownL2 + w2 * 0.14 + runW2, ceilY2);
            ctx.lineTo(crownL2 + w2 * 0.14, ceilY2);
            ctx.closePath();
            ctx.moveTo(crownR1 - w1 * 0.14 - runW1, ceilY1);
            ctx.lineTo(crownR1 - w1 * 0.14, ceilY1);
            ctx.lineTo(crownR2 - w2 * 0.14, ceilY2);
            ctx.lineTo(crownR2 - w2 * 0.14 - runW2, ceilY2);
            ctx.closePath();
            ctx.fill();
          }
        }
      }

      // Safety dado handrail & flush wall-mounted cat's-eye reflectors
      if (w1 >= 52 && stripe === 0 && (rawDadoY1 < wallBot1 || rawDadoY2 < wallBot2)) {
        const railH1 = Math.max(1, w1 * 0.024);
        const railH2 = Math.max(1, w2 * 0.024);
        const railTop1 = rawDadoY1 < wallBot1 ? dadoY1 - railH1 : wallBot1;
        const railTop2 = rawDadoY2 < wallBot2 ? dadoY2 - railH2 : wallBot2;
        ctx.fillStyle = '#383058';
        ctx.beginPath();
        ctx.moveTo(wallL1, dadoY1);
        ctx.lineTo(wallL1, railTop1);
        ctx.lineTo(wallL2, railTop2);
        ctx.lineTo(wallL2, dadoY2);
        ctx.closePath();
        ctx.moveTo(wallR1, dadoY1);
        ctx.lineTo(wallR1, railTop1);
        ctx.lineTo(wallR2, railTop2);
        ctx.lineTo(wallR2, dadoY2);
        ctx.closePath();
        ctx.fill();

        const reflW = Math.max(1, Math.round(w1 * 0.032));
        const reflH = Math.max(1, Math.round(w1 * 0.026));
        if (rawDadoY1 < wallBot1 && rawDadoY2 < wallBot2 && wallBot1 - dadoY1 >= reflH) {
          const reflY = Math.round((dadoY1 + wallBot1 + dadoY2 + wallBot2) * 0.25 - reflH * 0.5);
          if (reflY + reflH <= segClipY) {
            const midWallL = (wallL1 + wallL2) * 0.5;
            const midWallR = (wallR1 + wallR2) * 0.5;
            ctx.fillStyle = '#ffaa00';
            ctx.fillRect(Math.round(midWallL + 1), reflY, reflW, reflH);
            ctx.fillRect(Math.round(midWallR - reflW - 1), reflY, reflW, reflH);
          }
        }
      }
    }

    // 3. Flush wall-mounted curve chevron panels on outer tunnel walls (zero freestanding poles)
    if (Math.abs(seg.curve) >= 2.2 && seg.index % 8 === 0 && w1 >= 24) {
      const isRightTurn = seg.curve > 0;
      const wNearX = isRightTurn ? wallL1 : wallR1;
      const wFarX = isRightTurn ? wallL2 : wallR2;
      const topNearY = Math.min(y1 - tunnelH1 * 0.68, wallBot1);
      const botNearY = Math.min(y1 - tunnelH1 * 0.36, wallBot1);
      const topFarY = Math.min(y2 - tunnelH2 * 0.68, wallBot2);
      const botFarY = Math.min(y2 - tunnelH2 * 0.36, wallBot2);

      const qx0 = wNearX + (wFarX - wNearX) * 0.15;
      const qx1 = wNearX + (wFarX - wNearX) * 0.85;
      const qt0 = topNearY + (topFarY - topNearY) * 0.15;
      const qb0 = botNearY + (botFarY - botNearY) * 0.15;
      const qt1 = topNearY + (topFarY - topNearY) * 0.85;
      const qb1 = botNearY + (botFarY - botNearY) * 0.85;

      if (Math.abs(qx1 - qx0) >= 4 && qb0 - qt0 >= 7 && qb1 - qt1 >= 2) {
        ctx.fillStyle = '#0b0816';
        polygon(ctx, qx0, qt0, qx1, qt1, qx1, qb1, qx0, qb0);

        const dxQ = qx1 - qx0;
        const dtQ = qt1 - qt0;
        const dbQ = qb1 - qb0;
        const xA = qx0 + dxQ * 0.22;
        const xB = qx0 + dxQ * 0.48;
        const xC = qx0 + dxQ * 0.82;
        const xD = qx0 + dxQ * 0.56;
        const tA = qt0 + dtQ * 0.22;
        const bA = qb0 + dbQ * 0.22;
        const tB = qt0 + dtQ * 0.48;
        const bB = qb0 + dbQ * 0.48;
        const tC = qt0 + dtQ * 0.82;
        const bC = qb0 + dbQ * 0.82;
        const tD = qt0 + dtQ * 0.56;
        const bD = qb0 + dbQ * 0.56;

        ctx.fillStyle = '#00f5d4';
        ctx.beginPath();
        ctx.moveTo(xA, tA + (bA - tA) * 0.18);
        ctx.lineTo(xB, tB + (bB - tB) * 0.18);
        ctx.lineTo(xC, (tC + bC) * 0.5);
        ctx.lineTo(xB, tB + (bB - tB) * 0.82);
        ctx.lineTo(xA, tA + (bA - tA) * 0.82);
        ctx.lineTo(xD, (tD + bD) * 0.5);
        ctx.closePath();
        ctx.fill();
      }
    }

    // 4. Mitered 3D perspective concrete arch ribs (flush with chamfered bore, visible down to w1 >= 24)
    if (isRibSeg && w1 >= 24) {
      const rib = Math.max(1.5, w1 * 0.055);
      const inWallL1 = wallL1 + rib;
      const inWallR1 = wallR1 - rib;
      const inCeilY1 = Math.min(rawCeilY1 + rib * 0.85, wallBot1);
      const inHaunchY1 = Math.min(rawHaunchY1 + rib * 0.35, wallBot1);
      const inCrownL1 = crownL1 + rib * 0.45;
      const inCrownR1 = crownR1 - rib * 0.45;

      ctx.fillStyle = '#2e274b';
      ctx.beginPath();
      ctx.moveTo(wallL1, wallBot1);
      ctx.lineTo(wallL1, haunchY1);
      ctx.lineTo(crownL1, ceilY1);
      ctx.lineTo(crownR1, ceilY1);
      ctx.lineTo(wallR1, haunchY1);
      ctx.lineTo(wallR1, wallBot1);
      ctx.lineTo(inWallR1, wallBot1);
      ctx.lineTo(inWallR1, inHaunchY1);
      ctx.lineTo(inCrownR1, inCeilY1);
      ctx.lineTo(inCrownL1, inCeilY1);
      ctx.lineTo(inWallL1, inHaunchY1);
      ctx.lineTo(inWallL1, wallBot1);
      ctx.closePath();
      ctx.fill();
    }

    // 5. Roadway surface & full-bore dark concrete base inside tunnel (zero ground bleed at all distances)
    if (drawRoadFloor && roadY1 > y2) {
      const tunR1 = Math.min(roadR1, roadW1 * 0.21);
      const tunR2 = Math.min(r2, w2 * 0.21);
      const floorBotY = Math.min(segClipY, roadY1 + 0.75);
      const sliceH = floorBotY - y2;
      const rawDy = seg.p1.screenY - seg.p2.screenY;
      const useFastTunnelRoad =
        roadW1 < 44 &&
        Math.abs(roadW1 - w2) <= 7.5 &&
        Math.abs(roadX1 - x2) <= 5.5 &&
        (isCoalesced || rawDy <= 2.8);

      if (useFastTunnelRoad) {
        const mx = (roadX1 + x2) * 0.5;
        const mw = (roadW1 + w2) * 0.5;
        const mr = (tunR1 + tunR2) * 0.5;
        const boreLeft = Math.round(Math.min(roadWallL1, wallL2));
        const boreRight = Math.round(Math.max(roadWallR1, wallR2));
        const roadLeft = Math.round(mx - mw);
        const roadRight = Math.round(mx + mw);
        const roadSpan = Math.max(1, roadRight - roadLeft);
        const curbW = Math.max(1, Math.round(mr));

        // Full-bore concrete base seals any gap between curbs and tunnel walls
        ctx.fillStyle = '#1b162e';
        ctx.fillRect(boreLeft, y2, Math.max(1, boreRight - boreLeft), sliceH);

        ctx.fillStyle = isCoalesced ? this.tunnelFogRumble0[RoadRenderer.TUNNEL_FOG_BANDS - 1]! : rumbleColor;
        ctx.fillRect(roadLeft - curbW, y2, curbW, sliceH);
        ctx.fillRect(roadRight, y2, curbW, sliceH);

        ctx.fillStyle = isCoalesced ? this.tunnelFogRoad0[RoadRenderer.TUNNEL_FOG_BANDS - 1]! : roadColor;
        ctx.fillRect(roadLeft, y2, roadSpan, sliceH);

        if (!isCoalesced && stripe === 0 && roadW1 >= 8) {
          ctx.fillStyle = laneColor;
          const lw = Math.max(1, mw / Math.max(32, 8 * LANES));
          const laneStep = roadSpan / LANES;
          let lx = roadLeft + laneStep;
          for (let lane = 1; lane < LANES; lane++) {
            ctx.fillRect(lx - lw * 0.5, y2, lw, sliceH);
            lx += laneStep;
          }
        }
      } else {
        // Always fill full-bore concrete base across [wallL, wallR] so outdoor ground/fog never leaks beside/under asphalt
        ctx.fillStyle = '#1b162e';
        polygon(ctx, roadWallL1, floorBotY, roadWallR1, floorBotY, wallR2, y2, wallL2, y2);

        ctx.fillStyle = rumbleColor;
        drawRumblePair(ctx, roadX1, floorBotY, x2, y2, roadW1, w2, tunR1, tunR2);

        ctx.fillStyle = roadColor;
        polygon(
          ctx,
          roadX1 - roadW1,
          floorBotY,
          roadX1 + roadW1,
          floorBotY,
          x2 + w2,
          y2,
          x2 - w2,
          y2,
        );

        if (stripe === 0 && roadW1 >= 8) {
          ctx.fillStyle = laneColor;
          drawLanes(ctx, roadX1, floorBotY, x2, y2, roadW1, w2);
        }
      }
    }

    // 6. Perspective ceiling light fixtures along crown
    if (hasCeilingLight && w1 >= 6 && (rawCeilY1 < wallBot1 || rawCeilY2 < wallBot2)) {
      const lightScale = 0.32 + beatPulse * 0.04;
      if (w1 < 18) {
        const glowW = Math.max(3, (w1 + w2) * lightScale);
        const barH = Math.max(1, Math.min(3, Math.abs(ceilY2 - ceilY1) * 0.55));
        const midCeilX = (x1 + x2) * 0.5;
        const midCeilY = Math.min(ceilY1, ceilY2) + Math.abs(ceilY2 - ceilY1) * 0.2;
        if (midCeilY + barH <= segClipY) {
          ctx.fillStyle = palette.horizonGlow ?? '#fff3cc';
          ctx.fillRect(
            Math.round(midCeilX - glowW * 0.5),
            Math.round(midCeilY),
            Math.round(glowW),
            Math.round(barH),
          );
        }
      } else {
        const halfW1 = w1 * lightScale;
        const halfW2 = w2 * lightScale;
        const ceilSpanY = ceilY2 - ceilY1;
        const absCeilSpan = Math.abs(ceilSpanY);
        const t0 = 0.22;
        const t1 =
          absCeilSpan > 1.5
            ? Math.min(0.68, t0 + Math.max(1.5, Math.min(6, absCeilSpan * 0.45)) / absCeilSpan)
            : 0.68;
        const cyA = Math.min(wallBot1, ceilY1 + ceilSpanY * t0);
        const cyB = Math.min(
          wallBot2,
          absCeilSpan > 1.5
            ? ceilY1 + ceilSpanY * t1
            : cyA + (ceilSpanY >= 0 ? 1 : -1) * Math.max(1.5, Math.min(3, w1 * 0.02)),
        );
        const cxA = x1 + (x2 - x1) * t0;
        const cxB = x1 + (x2 - x1) * t1;
        const hwA = halfW1 + (halfW2 - halfW1) * t0;
        const hwB = halfW1 + (halfW2 - halfW1) * t1;

        if (cyA <= segClipY && cyB <= segClipY) {
          ctx.fillStyle = palette.horizonGlow ?? '#fff3cc';
          polygon(ctx, cxA - hwA, cyA, cxA + hwA, cyA, cxB + hwB, cyB, cxB - hwB, cyB);

          if (w1 >= 20) {
            const tMid = (t0 + t1) * 0.5;
            const tHalf = (t1 - t0) * 0.34;
            const tCoreA = tMid - tHalf;
            const tCoreB = tMid + tHalf;
            const coreA = (halfW1 + (halfW2 - halfW1) * tCoreA) * 0.68;
            const coreB = (halfW1 + (halfW2 - halfW1) * tCoreB) * 0.68;
            const cyCoreA = Math.min(
              wallBot1,
              absCeilSpan > 1.5 ? ceilY1 + ceilSpanY * tCoreA : cyA + (cyB - cyA) * 0.16,
            );
            const cyCoreB = Math.min(
              wallBot2,
              absCeilSpan > 1.5 ? ceilY1 + ceilSpanY * tCoreB : cyA + (cyB - cyA) * 0.84,
            );
            const cxCoreA = x1 + (x2 - x1) * tCoreA;
            const cxCoreB = x1 + (x2 - x1) * tCoreB;
            ctx.fillStyle = '#ffffff';
            polygon(
              ctx,
              cxCoreA - coreA,
              cyCoreA,
              cxCoreA + coreA,
              cyCoreA,
              cxCoreB + coreB,
              cyCoreB,
              cxCoreB - coreB,
              cyCoreB,
            );
          }
        }
      }
    }

    // 7. Monumental Entrance Portal & Chamfered Exit Rim (gradual distance LOD down to w1 >= 3)
    if (
      isTunnelEntry &&
      !isCameraInTunnel &&
      w1 >= 3 &&
      rawCeilY1 - outerPad1 * 0.85 < wallBot1
    ) {
      const portalTop = outerCeilY1;
      const portalBot = wallBot1;
      const lintelH = Math.max(1.5, ceilY1 - outerCeilY1);

      // Sloped concrete wing-walls grounding entrance into roadside terrain
      if (w1 >= 6 && rawDadoY1 < wallBot1) {
        const wingPad = outerPad1 * 0.9;
        ctx.fillStyle = this.fogTunnelWing[fogBand]!;
        ctx.beginPath();
        ctx.moveTo(outerL1 - wingPad, portalBot);
        ctx.lineTo(outerL1, dadoY1);
        ctx.lineTo(outerL1, portalBot);
        ctx.closePath();
        ctx.moveTo(outerR1 + wingPad, portalBot);
        ctx.lineTo(outerR1, dadoY1);
        ctx.lineTo(outerR1, portalBot);
        ctx.closePath();
        ctx.fill();
      }

      // Chamfered concrete portal fascia around octagonal bore
      ctx.fillStyle = this.fogTunnelPortal[fogBand]!;
      ctx.beginPath();
      ctx.moveTo(outerL1, portalBot);
      ctx.lineTo(outerL1, portalTop);
      ctx.lineTo(outerR1, portalTop);
      ctx.lineTo(outerR1, portalBot);
      ctx.lineTo(wallR1, portalBot);
      ctx.lineTo(wallR1, haunchY1);
      ctx.lineTo(crownR1, ceilY1);
      ctx.lineTo(crownL1, ceilY1);
      ctx.lineTo(wallL1, haunchY1);
      ctx.lineTo(wallL1, portalBot);
      ctx.closePath();
      ctx.fill();

      // Hazard warning stripe & illuminated lane status beacons above bore (gradual mist blend, no pop at w1=18)
      if (w1 >= 10 && rawCeilY1 < wallBot1) {
        const stripeH = Math.max(1, Math.round(lintelH * 0.16));
        const stripeY = Math.round(ceilY1 - Math.max(1.5, lintelH * 0.25));
        if (stripeY + stripeH <= wallBot1) {
          ctx.fillStyle = this.fogTunnelHazard[fogBand]!;
          ctx.fillRect(
            Math.round(crownL1),
            stripeY,
            Math.max(1, Math.round(crownR1 - crownL1)),
            stripeH,
          );
        }

        if (w1 >= 14) {
          const beaconSize = Math.max(1, Math.round(lintelH * 0.24));
          const beaconY = Math.round(portalTop + lintelH * 0.32);
          if (beaconY + beaconSize <= wallBot1) {
            ctx.fillStyle = this.fogBridgeLightCyan[fogBand]!;
            ctx.fillRect(Math.round(x1 - w1 * 0.45 - beaconSize * 0.5), beaconY, beaconSize, beaconSize);
            ctx.fillRect(Math.round(x1 + w1 * 0.45 - beaconSize * 0.5), beaconY, beaconSize, beaconSize);
          }
        }
      }
    }

    if (isTunnelExit && w2 >= 6 && rawCeilY2 < wallBot2) {
      // Bright backlit chamfered portal arch rim framing the sky opening at the end of the tunnel
      const rimThick = Math.max(1, Math.round(w2 * 0.065));
      ctx.fillStyle = palette.horizonGlow ?? palette.skyHorizon;
      ctx.beginPath();
      ctx.moveTo(wallL2 - rimThick, wallBot2);
      ctx.lineTo(wallL2 - rimThick, haunchY2 - rimThick * 0.4);
      ctx.lineTo(crownL2 - rimThick * 0.5, ceilY2 - rimThick);
      ctx.lineTo(crownR2 + rimThick * 0.5, ceilY2 - rimThick);
      ctx.lineTo(wallR2 + rimThick, haunchY2 - rimThick * 0.4);
      ctx.lineTo(wallR2 + rimThick, wallBot2);
      ctx.lineTo(wallR2, wallBot2);
      ctx.lineTo(wallR2, haunchY2);
      ctx.lineTo(crownR2, ceilY2);
      ctx.lineTo(crownL2, ceilY2);
      ctx.lineTo(wallL2, haunchY2);
      ctx.lineTo(wallL2, wallBot2);
      ctx.closePath();
      ctx.fill();
    }
  }
}

function computeNearClipT(
  xFar: number,
  yFar: number,
  dx: number,
  dy: number,
  minX: number,
  maxX: number,
  minY: number,
  maxY: number,
): number {
  if (
    !Number.isFinite(xFar) ||
    !Number.isFinite(yFar) ||
    !Number.isFinite(dx) ||
    !Number.isFinite(dy)
  ) {
    return 0;
  }
  let t0 = 0;
  let t1 = 1;
  if (Math.abs(dx) < 1e-6) {
    if (xFar < minX || xFar > maxX) return 0;
  } else {
    let r = (minX - xFar) / dx;
    if (dx < 0) {
      if (r < t1) t1 = r;
    } else if (r > t0) {
      t0 = r;
    }
    r = (maxX - xFar) / dx;
    if (dx > 0) {
      if (r < t1) t1 = r;
    } else if (r > t0) {
      t0 = r;
    }
  }
  if (Math.abs(dy) < 1e-6) {
    if (yFar < minY || yFar > maxY) return 0;
  } else {
    let r = (minY - yFar) / dy;
    if (dy < 0) {
      if (r < t1) t1 = r;
    } else if (r > t0) {
      t0 = r;
    }
    r = (maxY - yFar) / dy;
    if (dy > 0) {
      if (r < t1) t1 = r;
    } else if (r > t0) {
      t0 = r;
    }
  }
  return t0 <= t1 ? t1 : 0;
}

/**
 * Clips a parabolic quadratic Bezier curve `B(t)` (`t = 0` inside clip box, `t = 1` near tower)
 * against `[minX, maxX] x [minY, maxY]` using 8-step zero-GC binary search.
 */
function clipQuadraticAscentT(
  p0x: number,
  p0y: number,
  p1x: number,
  p1y: number,
  p2x: number,
  p2y: number,
  minX: number,
  maxX: number,
  minY: number,
  maxY: number,
): number {
  if (
    !Number.isFinite(p0x) ||
    !Number.isFinite(p0y) ||
    !Number.isFinite(p1x) ||
    !Number.isFinite(p1y) ||
    !Number.isFinite(p2x) ||
    !Number.isFinite(p2y)
  ) {
    return 0;
  }
  if (p2x >= minX && p2x <= maxX && p2y >= minY && p2y <= maxY) {
    return 1;
  }
  const b5x = 0.25 * p0x + 0.5 * p1x + 0.25 * p2x;
  const b5y = 0.25 * p0y + 0.5 * p1y + 0.25 * p2y;
  const b5In = b5x >= minX && b5x <= maxX && b5y >= minY && b5y <= maxY;
  let lo = b5In ? 0.5 : 0;
  let hi = b5In ? 1 : 0.5;
  for (let i = 0; i < 8; i++) {
    const mid = (lo + hi) * 0.5;
    const omt = 1 - mid;
    const bx = omt * omt * p0x + 2 * omt * mid * p1x + mid * mid * p2x;
    const by = omt * omt * p0y + 2 * omt * mid * p1y + mid * mid * p2y;
    if (bx >= minX && bx <= maxX && by >= minY && by <= maxY) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  return lo;
}

function polygon(
  ctx: CanvasRenderingContext2D,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  x3: number,
  y3: number,
  x4: number,
  y4: number,
): void {
  ctx.beginPath();
  ctx.moveTo(x1, y1);
  ctx.lineTo(x2, y2);
  ctx.lineTo(x3, y3);
  ctx.lineTo(x4, y4);
  ctx.closePath();
  ctx.fill();
}


function drawRumblePair(
  ctx: CanvasRenderingContext2D,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  w1: number,
  w2: number,
  r1: number,
  r2: number,
): void {
  ctx.beginPath();
  ctx.moveTo(x1 - w1 - r1, y1);
  ctx.lineTo(x1 - w1, y1);
  ctx.lineTo(x2 - w2, y2);
  ctx.lineTo(x2 - w2 - r2, y2);
  ctx.closePath();
  ctx.moveTo(x1 + w1 + r1, y1);
  ctx.lineTo(x1 + w1, y1);
  ctx.lineTo(x2 + w2, y2);
  ctx.lineTo(x2 + w2 + r2, y2);
  ctx.closePath();
  ctx.fill();
}

function drawLanes(
  ctx: CanvasRenderingContext2D,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  w1: number,
  w2: number,
): void {
  const l1 = w1 / Math.max(32, 8 * LANES);
  const l2 = w2 / Math.max(32, 8 * LANES);
  const laneW1 = (w1 * 2) / LANES;
  const laneW2 = (w2 * 2) / LANES;
  let lx1 = x1 - w1 + laneW1;
  let lx2 = x2 - w2 + laneW2;

  ctx.beginPath();
  for (let lane = 1; lane < LANES; lane++) {
    ctx.moveTo(lx1 - l1 * 0.5, y1);
    ctx.lineTo(lx1 + l1 * 0.5, y1);
    ctx.lineTo(lx2 + l2 * 0.5, y2);
    ctx.lineTo(lx2 - l2 * 0.5, y2);
    ctx.closePath();
    lx1 += laneW1;
    lx2 += laneW2;
  }
  ctx.fill();
}
