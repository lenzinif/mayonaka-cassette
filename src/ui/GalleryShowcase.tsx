import { RENDER_HEIGHT, RENDER_WIDTH } from '@src/config/constants';
import { DEFAULT_TUNING } from '@src/config/tuning';
import { drawPlayerCar, PlayerCar } from '@src/entities/PlayerCar';
import { drawKeiTruck } from '@src/entities/TrafficAndProps';
import { lerpHexColor, STAGE_PALETTES, type StagePalette } from '@src/road/palette';
import { ALL_PROP_KINDS, PROP_REGISTRY } from '@src/road/PropRegistry';
import type { PropKind } from '@src/road/RoadSegment';
import { drawProp, setPropAtmosphere, setPropTheme } from '@src/road/RoadsideProps';
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';

type GalleryTab = 'vehicles' | 'props';
type PropsViewMode = 'lineup' | 'three-tier' | 'closeup';
type YawState = -2 | -1 | 0 | 1 | 2;
type DistancePresetId = 'far' | 'mid' | 'near' | 'close';

interface DistancePreset {
  readonly id: DistancePresetId;
  readonly label: string;
  readonly ppu: number;
  readonly hint: string;
}

const LINEUP_PRESETS: readonly DistancePreset[] = [
  { id: 'far', label: 'FAR 0.006', ppu: 0.006, hint: 'Vista lontana (ppu 0.006).' },
  { id: 'mid', label: 'MID 0.018', ppu: 0.018, hint: 'Media distanza (ppu 0.018).' },
  { id: 'near', label: 'NEAR 0.035', ppu: 0.035, hint: 'Primo piano (ppu 0.035).' },
];

const CLOSEUP_PRESETS: readonly DistancePreset[] = [
  ...LINEUP_PRESETS,
  { id: 'close', label: 'CLOSE 0.055', ppu: 0.055, hint: 'Zoom ravvicinato (ppu 0.055).' },
];

const YAW_STATES: readonly YawState[] = [-2, -1, 0, 1, 2];

const PLAYER_BASE_Y = RENDER_HEIGHT - 26;
const PLAYER_DRAW_BASE_W = 72;
const PLAYER_DRAW_BASE_H = 46;
const KEI_TRUCK_WORLD_W = 1050;
const KEI_TRUCK_WORLD_H = 1180;

const PLAYER_PLANE_SCALE =
  (PLAYER_BASE_Y - RENDER_HEIGHT * 0.5) / (RENDER_HEIGHT * 0.5 * DEFAULT_TUNING.cameraHeight);
const PLAYER_PLANE_PPU =
  PLAYER_PLANE_SCALE * (RENDER_WIDTH * 0.5) * (DEFAULT_TUNING.roadWidth / 2000);

interface PropLineupSlot {
  readonly kind: PropKind;
  readonly slotWidth: number;
  readonly centerX: number;
}

interface OverlayLabel {
  readonly id: string;
  readonly x: number;
  readonly y: number;
  readonly title: string;
  readonly subtitle?: string;
  readonly onClick?: () => void;
  readonly tone?: 'default' | 'ref';
}

interface RulerTick {
  readonly y: number;
  readonly label: string;
}

function buildLineupPages(ppu: number): readonly (readonly PropLineupSlot[])[] {
  const refReserveW = Math.max(96, Math.round(KEI_TRUCK_WORLD_W * ppu) + 56);
  const usableW = RENDER_WIDTH - refReserveW - 18;
  const pages: PropLineupSlot[][] = [];
  let current: { kind: PropKind; slotWidth: number }[] = [];
  let usedW = 0;

  const flush = () => {
    if (current.length === 0) return;
    let cursorX = refReserveW + 8;
    const finalized: PropLineupSlot[] = current.map((item) => {
      const centerX = Math.round(cursorX + item.slotWidth * 0.5);
      cursorX += item.slotWidth;
      return { ...item, centerX };
    });
    pages.push(finalized);
    current = [];
    usedW = 0;
  };

  for (const kind of ALL_PROP_KINDS) {
    const spec = PROP_REGISTRY[kind];
    const estW = Math.max(40, Math.round(spec.worldWidth * ppu));
    const slotW = Math.min(usableW, Math.max(78, estW + 18));
    if (current.length > 0 && (usedW + slotW > usableW || current.length >= 6)) {
      flush();
    }
    current.push({ kind, slotWidth: slotW });
    usedW += slotW;
  }
  flush();
  return pages;
}

function drawStageBackdrop(
  ctx: CanvasRenderingContext2D,
  palette: StagePalette,
  baselineY: number,
): void {
  const skyGrad = ctx.createLinearGradient(0, 0, 0, baselineY);
  skyGrad.addColorStop(0, palette.skyTop);
  skyGrad.addColorStop(0.55, palette.skyMid);
  skyGrad.addColorStop(1, palette.skyHorizon);
  ctx.fillStyle = skyGrad;
  ctx.fillRect(0, 0, RENDER_WIDTH, baselineY);

  ctx.fillStyle = palette.grass[0];
  ctx.fillRect(0, baselineY, RENDER_WIDTH, RENDER_HEIGHT - baselineY);

  ctx.fillStyle = palette.mountainRim;
  ctx.fillRect(0, baselineY, RENDER_WIDTH, 1);
}

function drawMetricGridLines(
  ctx: CanvasRenderingContext2D,
  baselineY: number,
  stepPx: number,
): void {
  for (let x = 0; x < RENDER_WIDTH; x += stepPx) {
    ctx.fillStyle = 'rgba(224, 251, 252, 0.14)';
    ctx.fillRect(x, 0, 1, RENDER_HEIGHT);
  }
  for (let y = baselineY - stepPx; y >= 0; y -= stepPx) {
    ctx.fillStyle = 'rgba(224, 251, 252, 0.16)';
    ctx.fillRect(0, y, RENDER_WIDTH, 1);
  }
  ctx.fillStyle = 'rgba(5, 217, 232, 0.65)';
  ctx.fillRect(0, baselineY, RENDER_WIDTH, 1);
}

function buildRulerTicks(
  baselineY: number,
  stepPx: number,
  unitLabel: 'px' | 'car',
): readonly RulerTick[] {
  const ticks: RulerTick[] = [];
  for (let y = baselineY - stepPx; y >= 12; y -= stepPx) {
    const mult = Math.round((baselineY - y) / stepPx);
    ticks.push({
      y,
      label: unitLabel === 'px' ? `${mult * stepPx}px` : `${mult}x`,
    });
  }
  return ticks;
}

function drawReferenceVehiclesAtPpu(
  ctx: CanvasRenderingContext2D,
  refCar: PlayerCar,
  startX: number,
  baselineY: number,
  ppu: number,
): void {
  const scaleRatio = ppu / PLAYER_PLANE_PPU;
  const carW = PLAYER_DRAW_BASE_W * scaleRatio;
  const carH = PLAYER_DRAW_BASE_H * scaleRatio;
  const carCenterX = Math.round(startX + Math.max(8, carW * 0.5));

  if (carW >= 6) {
    ctx.save();
    ctx.translate(carCenterX, baselineY);
    ctx.scale(scaleRatio, scaleRatio);
    ctx.translate(-RENDER_WIDTH * 0.5, -PLAYER_BASE_Y);
    drawPlayerCar(ctx, refCar, RENDER_WIDTH, RENDER_HEIGHT, 1);
    ctx.restore();
  } else {
    const rw = Math.max(2, Math.round(carW));
    const rh = Math.max(2, Math.round(carH));
    ctx.fillStyle = '#ff2a6d';
    ctx.fillRect(Math.round(carCenterX - rw * 0.5), baselineY - rh, rw, rh);
    if (rh >= 3) {
      ctx.fillStyle = '#180c30';
      ctx.fillRect(
        Math.round(carCenterX - rw * 0.4),
        baselineY - Math.round(rh * 0.85),
        Math.max(1, Math.round(rw * 0.8)),
        Math.max(1, Math.round(rh * 0.35)),
      );
    }
  }

  const truckW = Math.max(4, Math.round(KEI_TRUCK_WORLD_W * ppu));
  const truckCenterX = Math.round(carCenterX + Math.max(10, carW * 0.5 + truckW * 0.5 + 6));
  drawKeiTruck(ctx, truckCenterX, baselineY, ppu, 0, 0, false, 0);
}

interface TipProps {
  readonly text: string;
  readonly align?: 'left' | 'center' | 'right';
  readonly children: ReactNode;
}

function Tip({ text, align = 'center', children }: TipProps) {
  const posClass =
    align === 'left'
      ? 'left-0'
      : align === 'right'
        ? 'right-0'
        : 'left-1/2 -translate-x-1/2';

  return (
    <span className="group relative inline-flex items-center" title={text}>
      {children}
      <span
        role="tooltip"
        className={`pointer-events-none absolute top-full z-50 mt-1.5 hidden w-max max-w-[240px] rounded border border-cyan-400/60 bg-[#050713] px-2.5 py-1.5 text-[11px] leading-snug font-normal whitespace-normal text-cyan-50 shadow-xl group-hover:block group-has-[:focus-visible]:block ${posClass}`}
      >
        {text}
      </span>
    </span>
  );
}

/**
 * Dev-only `?gallery` visual inspection gate.
 * Renders pure pixel art on the `640x360` canvas with minimal, high-contrast HTML controls and overlays.
 */
export function GalleryShowcase() {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const [controlsVisible, setControlsVisible] = useState(true);
  const [showLabels, setShowLabels] = useState(true);
  const [tab, setTab] = useState<GalleryTab>('vehicles');
  const [paletteIndex, setPaletteIndex] = useState(0);
  const [showGrid, setShowGrid] = useState(true);

  // Vehicles tab state
  const [yawState, setYawState] = useState<YawState>(0);
  const [braking, setBraking] = useState(false);
  const [truckVariant, setTruckVariant] = useState(0);

  // Props tab state
  const [propsMode, setPropsMode] = useState<PropsViewMode>('lineup');
  const [distancePreset, setDistancePreset] = useState<DistancePresetId>('mid');
  const [closeupPpu, setCloseupPpu] = useState(0.035);
  const [propPage, setPropPage] = useState(0);
  const [selectedPropKind, setSelectedPropKind] = useState<PropKind>('palm');
  const [propSide, setPropSide] = useState<-1 | 1>(1);
  const [propVariant, setPropVariant] = useState(0);
  const [fogFactor, setFogFactor] = useState(0);

  const palette = STAGE_PALETTES[paletteIndex] ?? STAGE_PALETTES[0]!;
  const lineupPpu =
    LINEUP_PRESETS.find((p) => p.id === distancePreset)?.ppu ?? LINEUP_PRESETS[1]!.ppu;
  const pages = useMemo(() => buildLineupPages(lineupPpu), [lineupPpu]);
  const safePage = Math.min(propPage, Math.max(0, pages.length - 1));

  const openPropCloseup = (kind: PropKind) => {
    setSelectedPropKind(kind);
    setPropsMode('closeup');
  };

  const stepProp = (delta: number) => {
    setSelectedPropKind((prev) => {
      const idx = ALL_PROP_KINDS.indexOf(prev);
      return ALL_PROP_KINDS[(idx + delta + ALL_PROP_KINDS.length) % ALL_PROP_KINDS.length]!;
    });
  };

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.code === 'KeyH') {
        e.preventDefault();
        setControlsVisible((prev) => !prev);
      } else if (tab === 'props' && e.code === 'ArrowLeft') {
        e.preventDefault();
        if (propsMode === 'lineup') {
          setPropPage((prev) => (prev - 1 + pages.length) % pages.length);
        } else {
          stepProp(-1);
        }
      } else if (tab === 'props' && e.code === 'ArrowRight') {
        e.preventDefault();
        if (propsMode === 'lineup') {
          setPropPage((prev) => (prev + 1) % pages.length);
        } else {
          stepProp(1);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [tab, propsMode, pages.length]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.imageSmoothingEnabled = false;
    ctx.clearRect(0, 0, RENDER_WIDTH, RENDER_HEIGHT);

    const silhouetteCol = lerpHexColor(palette.mountain, palette.fog, 0.45);
    const accentCol = lerpHexColor(palette.mountainRim, palette.fog, 0.55);
    setPropTheme(palette.scenery);
    setPropAtmosphere(palette.fog, silhouetteCol, accentCol);

    const car = new PlayerCar();
    car.bouncePhase = 0;
    car.prevBouncePhase = 0;
    car.braking = braking;

    if (tab === 'vehicles') {
      const yawMap: Record<YawState, number> = {
        [-2]: -0.95,
        [-1]: -0.45,
        [0]: 0,
        [1]: 0.45,
        [2]: 0.95,
      };
      const mappedYaw = yawMap[yawState];
      car.yaw = mappedYaw;
      car.prevYaw = mappedYaw;
      car.driftDir = yawState === -2 ? -1 : yawState === 2 ? 1 : 0;

      const baselineY = PLAYER_BASE_Y;
      drawStageBackdrop(ctx, palette, baselineY);
      if (showGrid) {
        drawMetricGridLines(ctx, baselineY, PLAYER_DRAW_BASE_W);
      }

      const playerCenterX = 180;
      ctx.save();
      ctx.translate(playerCenterX - RENDER_WIDTH * 0.5, 0);
      drawPlayerCar(ctx, car, RENDER_WIDTH, RENDER_HEIGHT, 1);
      ctx.restore();

      const truckCenterX = 445;
      const truckTilt = yawState * 0.08;
      const roadCurve = yawState * 2.5;
      drawKeiTruck(
        ctx,
        truckCenterX,
        baselineY,
        PLAYER_PLANE_PPU,
        truckVariant,
        truckTilt,
        false,
        roadCurve,
      );
      return;
    }

    const baselineY = RENDER_HEIGHT - 44;
    drawStageBackdrop(ctx, palette, baselineY);
    if (showGrid) {
      drawMetricGridLines(ctx, baselineY, 36);
    }

    car.yaw = 0;
    car.prevYaw = 0;
    car.driftDir = 0;
    car.braking = false;

    if (propsMode === 'lineup') {
      drawReferenceVehiclesAtPpu(ctx, car, 12, baselineY, lineupPpu);
      const pageSlots = pages[safePage] ?? [];
      for (const slot of pageSlots) {
        drawProp(
          ctx,
          slot.kind,
          slot.centerX,
          baselineY,
          lineupPpu,
          propSide,
          propVariant,
          0,
          0,
          Number.POSITIVE_INFINITY,
          fogFactor,
        );
      }
      return;
    }

    if (propsMode === 'closeup') {
      const propX = 370;
      const spec = PROP_REGISTRY[selectedPropKind];
      const propHalfPx = Math.round(spec.worldWidth * closeupPpu * 0.5);
      const truckSpan = Math.round(KEI_TRUCK_WORLD_W * closeupPpu);
      const refStartX = Math.max(18, Math.min(200, propX - propHalfPx - truckSpan - 44));
      drawReferenceVehiclesAtPpu(ctx, car, refStartX, baselineY, closeupPpu);
      drawProp(
        ctx,
        selectedPropKind,
        propX,
        baselineY,
        closeupPpu,
        propSide,
        propVariant,
        0,
        0,
        Number.POSITIVE_INFINITY,
        fogFactor,
      );
      return;
    }

    const tiers: readonly { ppu: number; x: number }[] = [
      { ppu: 0.006, x: 105 },
      { ppu: 0.018, x: 260 },
      { ppu: 0.035, x: 475 },
    ];
    for (const tier of tiers) {
      const refOffset = Math.max(
        24,
        Math.round(PROP_REGISTRY[selectedPropKind].worldWidth * tier.ppu * 0.5) + 12,
      );
      const refX = Math.max(
        10,
        tier.x - refOffset - Math.round(KEI_TRUCK_WORLD_W * tier.ppu * 0.6),
      );
      drawReferenceVehiclesAtPpu(ctx, car, refX, baselineY, tier.ppu);
      drawProp(
        ctx,
        selectedPropKind,
        tier.x,
        baselineY,
        tier.ppu,
        propSide,
        propVariant,
        0,
        0,
        Number.POSITIVE_INFINITY,
        fogFactor,
      );
    }
  }, [
    tab,
    palette,
    showGrid,
    yawState,
    braking,
    truckVariant,
    propsMode,
    lineupPpu,
    closeupPpu,
    pages,
    safePage,
    selectedPropKind,
    propSide,
    propVariant,
    fogFactor,
  ]);

  const keiTruckPxW = Math.round(KEI_TRUCK_WORLD_W * PLAYER_PLANE_PPU);
  const keiTruckPxH = Math.round(KEI_TRUCK_WORLD_H * PLAYER_PLANE_PPU);
  const selectedSpec = PROP_REGISTRY[selectedPropKind];

  const baselineY = tab === 'vehicles' ? PLAYER_BASE_Y : RENDER_HEIGHT - 44;
  const rulerTicks = useMemo(() => {
    if (!showGrid || !showLabels || !controlsVisible) return [];
    return tab === 'vehicles'
      ? buildRulerTicks(PLAYER_BASE_Y, PLAYER_DRAW_BASE_W, 'car')
      : buildRulerTicks(RENDER_HEIGHT - 44, 36, 'px');
  }, [tab, showGrid, showLabels, controlsVisible]);

  const overlayLabels: readonly OverlayLabel[] = useMemo(() => {
    if (!showLabels || !controlsVisible) return [];

    if (tab === 'vehicles') {
      return [
        {
          id: 'player-car',
          x: 180,
          y: PLAYER_BASE_Y + 5,
          title: 'PlayerCar',
          subtitle: `${PLAYER_DRAW_BASE_W}x${PLAYER_DRAW_BASE_H}px`,
        },
        {
          id: 'kei-truck',
          x: 445,
          y: PLAYER_BASE_Y + 5,
          title: 'KeiTruck',
          subtitle: `${keiTruckPxW}x${keiTruckPxH}px (${(keiTruckPxW / PLAYER_DRAW_BASE_W).toFixed(2)}x)`,
        },
      ];
    }

    const labelY = RENDER_HEIGHT - 40;
    if (propsMode === 'lineup') {
      const labels: OverlayLabel[] = [
        {
          id: 'ref-vehicles',
          x: 42,
          y: labelY,
          title: 'REF',
          subtitle: `ppu=${lineupPpu.toFixed(3)}`,
          tone: 'ref',
        },
      ];
      const pageSlots = pages[safePage] ?? [];
      for (const slot of pageSlots) {
        const spec = PROP_REGISTRY[slot.kind];
        labels.push({
          id: `prop-${slot.kind}`,
          x: slot.centerX,
          y: labelY,
          title: slot.kind,
          subtitle: `${Math.round(spec.worldWidth * lineupPpu)}x${Math.round(spec.worldHeight * lineupPpu)}px`,
          onClick: () => {
            setCloseupPpu(lineupPpu);
            openPropCloseup(slot.kind);
          },
        });
      }
      return labels;
    }

    if (propsMode === 'closeup') {
      const propHalfPx = Math.round(selectedSpec.worldWidth * closeupPpu * 0.5);
      const truckSpan = Math.round(KEI_TRUCK_WORLD_W * closeupPpu);
      const refStartX = Math.max(18, Math.min(200, 370 - propHalfPx - truckSpan - 44));
      return [
        {
          id: 'closeup-ref',
          x: refStartX + 26,
          y: labelY,
          title: 'REF',
          subtitle: `ppu=${closeupPpu.toFixed(3)}`,
          tone: 'ref',
        },
        {
          id: 'closeup-prop',
          x: 370,
          y: labelY,
          title: selectedPropKind,
          subtitle: `${Math.round(selectedSpec.worldWidth * closeupPpu)}x${Math.round(selectedSpec.worldHeight * closeupPpu)}px`,
        },
      ];
    }

    return [
      {
        id: 'tier-far',
        x: 105,
        y: labelY,
        title: 'FAR 0.006',
        subtitle: `${Math.round(selectedSpec.worldWidth * 0.006)}x${Math.round(selectedSpec.worldHeight * 0.006)}px`,
      },
      {
        id: 'tier-mid',
        x: 260,
        y: labelY,
        title: 'MID 0.018',
        subtitle: `${Math.round(selectedSpec.worldWidth * 0.018)}x${Math.round(selectedSpec.worldHeight * 0.018)}px`,
      },
      {
        id: 'tier-near',
        x: 475,
        y: labelY,
        title: 'NEAR 0.035',
        subtitle: `${Math.round(selectedSpec.worldWidth * 0.035)}x${Math.round(selectedSpec.worldHeight * 0.035)}px`,
      },
    ];
  }, [
    showLabels,
    controlsVisible,
    tab,
    keiTruckPxW,
    keiTruckPxH,
    propsMode,
    lineupPpu,
    pages,
    safePage,
    selectedPropKind,
    selectedSpec,
    closeupPpu,
  ]);

  return (
    <main className="relative flex h-screen w-screen flex-col overflow-hidden bg-[#060714] font-sans text-xs text-[#e0fbfc]">
      {!controlsVisible ? (
        <button
          type="button"
          onClick={() => setControlsVisible(true)}
          title="Mostra barra ed etichette (H)"
          className="fixed top-2 right-2 z-40 cursor-pointer rounded border border-cyan-500/50 bg-[#0b0d1f]/90 px-2.5 py-1 text-xs font-medium text-cyan-100 shadow hover:bg-cyan-500/20"
        >
          Mostra UI
        </button>
      ) : (
        <header className="z-30 flex flex-col gap-2 border-b border-cyan-500/30 bg-[#0b0d1f] px-4 py-2">
          {/* Row 1 */}
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <div className="flex items-center gap-1.5">
              <Tip
                align="left"
                text="Confronta PlayerCar e KeiTruck alla stessa profondita Z della camera."
              >
                <button
                  type="button"
                  onClick={() => setTab('vehicles')}
                  className={`cursor-pointer rounded px-2.5 py-1 text-xs font-semibold ${
                    tab === 'vehicles'
                      ? 'bg-cyan-400 text-[#060714]'
                      : 'border border-cyan-500/40 text-cyan-200 hover:bg-cyan-500/15'
                  }`}
                >
                  Veicoli
                </button>
              </Tip>
              <Tip
                align="left"
                text="Esplora i 22 prop, zooma da vicino o confronta le 3 distanze."
              >
                <button
                  type="button"
                  onClick={() => setTab('props')}
                  className={`cursor-pointer rounded px-2.5 py-1 text-xs font-semibold ${
                    tab === 'props'
                      ? 'bg-cyan-400 text-[#060714]'
                      : 'border border-cyan-500/40 text-cyan-200 hover:bg-cyan-500/15'
                  }`}
                >
                  Props
                </button>
              </Tip>
            </div>

            <Tip text="Cambia la palette dello stage (cielo, nebbia e alberi).">
              <label className="flex items-center gap-1.5">
                <span className="text-[11px] text-cyan-300/80">Palette</span>
                <select
                  value={paletteIndex}
                  onChange={(e) => setPaletteIndex(Number(e.target.value))}
                  className="cursor-pointer rounded border border-cyan-500/40 bg-[#060714] px-2 py-1 text-xs text-cyan-100"
                >
                  {STAGE_PALETTES.map((p, idx) => (
                    <option key={p.id} value={idx}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </label>
            </Tip>

            <Tip text="Mostra o nasconde la griglia metrica sul canvas.">
              <button
                type="button"
                onClick={() => setShowGrid((prev) => !prev)}
                className={`cursor-pointer rounded border px-2.5 py-1 text-xs ${
                  showGrid
                    ? 'border-emerald-400 bg-emerald-400/20 text-emerald-200'
                    : 'border-cyan-500/30 text-cyan-200/70'
                }`}
              >
                Griglia
              </button>
            </Tip>

            <Tip text="Mostra o nasconde le etichette sovrapposte al canvas.">
              <button
                type="button"
                onClick={() => setShowLabels((prev) => !prev)}
                className={`cursor-pointer rounded border px-2.5 py-1 text-xs ${
                  showLabels
                    ? 'border-cyan-400 bg-cyan-400/20 text-cyan-100'
                    : 'border-cyan-500/30 text-cyan-200/70'
                }`}
              >
                Etichette
              </button>
            </Tip>

            {tab === 'vehicles' ? (
              <>
                <Tip text="Inclinazione orizzontale in curva o drift (-2 sinistra, 0 dritto, +2 destra).">
                  <div className="flex items-center gap-1">
                    <span className="text-[11px] text-cyan-300/80">Yaw</span>
                    {YAW_STATES.map((y) => (
                      <button
                        key={y}
                        type="button"
                        onClick={() => setYawState(y)}
                        className={`cursor-pointer rounded px-2 py-1 font-mono text-xs ${
                          yawState === y
                            ? 'bg-pink-500 text-white'
                            : 'border border-cyan-500/30 text-cyan-100 hover:bg-cyan-500/15'
                        }`}
                      >
                        {y > 0 ? `+${y}` : y}
                      </button>
                    ))}
                  </div>
                </Tip>

                <Tip text="Accende gli stop posteriori della PlayerCar.">
                  <button
                    type="button"
                    onClick={() => setBraking((prev) => !prev)}
                    className={`cursor-pointer rounded border px-2.5 py-1 text-xs ${
                      braking
                        ? 'border-rose-400 bg-rose-500/25 text-rose-200'
                        : 'border-cyan-500/30 text-cyan-200/70'
                    }`}
                  >
                    Freno
                  </button>
                </Tip>

                <Tip text="Seleziona il carico sul cassone del KeiTruck (0, 1 o 2).">
                  <div className="flex items-center gap-1">
                    <span className="text-[11px] text-cyan-300/80">Carico</span>
                    {[0, 1, 2].map((v) => (
                      <button
                        key={v}
                        type="button"
                        onClick={() => setTruckVariant(v)}
                        className={`cursor-pointer rounded px-2 py-1 font-mono text-xs ${
                          truckVariant === v
                            ? 'bg-amber-400 text-[#060714]'
                            : 'border border-cyan-500/30 text-cyan-100'
                        }`}
                      >
                        {v}
                      </button>
                    ))}
                  </div>
                </Tip>
              </>
            ) : (
              <>
                <div className="flex items-center gap-1">
                  <Tip text="Catalogo paginato dei 22 prop. Clicca un prop per aprirlo in Zoom.">
                    <button
                      type="button"
                      onClick={() => setPropsMode('lineup')}
                      className={`cursor-pointer rounded px-2.5 py-1 text-xs font-semibold ${
                        propsMode === 'lineup'
                          ? 'bg-pink-500 text-white'
                          : 'border border-cyan-500/30 text-cyan-100 hover:bg-cyan-500/15'
                      }`}
                    >
                      Catalogo
                    </button>
                  </Tip>
                  <Tip text="Esamina un prop singolo al centro con zoom PPU continuo.">
                    <button
                      type="button"
                      onClick={() => setPropsMode('closeup')}
                      className={`cursor-pointer rounded px-2.5 py-1 text-xs font-semibold ${
                        propsMode === 'closeup'
                          ? 'bg-pink-500 text-white'
                          : 'border border-cyan-500/30 text-cyan-100 hover:bg-cyan-500/15'
                      }`}
                    >
                      Zoom
                    </button>
                  </Tip>
                  <Tip text="Confronta un prop alle distanze FAR, MID e NEAR insieme.">
                    <button
                      type="button"
                      onClick={() => setPropsMode('three-tier')}
                      className={`cursor-pointer rounded px-2.5 py-1 text-xs font-semibold ${
                        propsMode === 'three-tier'
                          ? 'bg-pink-500 text-white'
                          : 'border border-cyan-500/30 text-cyan-100 hover:bg-cyan-500/15'
                      }`}
                    >
                      3 Distanze
                    </button>
                  </Tip>
                </div>

                <Tip text="Lato della strada del prop (sinistra o destra).">
                  <div className="flex items-center gap-1">
                    <span className="text-[11px] text-cyan-300/80">Lato</span>
                    <button
                      type="button"
                      onClick={() => setPropSide(-1)}
                      className={`cursor-pointer rounded px-2 py-1 text-xs ${
                        propSide === -1
                          ? 'bg-cyan-400 text-[#060714]'
                          : 'border border-cyan-500/30 text-cyan-100'
                      }`}
                    >
                      Sinistra
                    </button>
                    <button
                      type="button"
                      onClick={() => setPropSide(1)}
                      className={`cursor-pointer rounded px-2 py-1 text-xs ${
                        propSide === 1
                          ? 'bg-cyan-400 text-[#060714]'
                          : 'border border-cyan-500/30 text-cyan-100'
                      }`}
                    >
                      Destra
                    </button>
                  </div>
                </Tip>

                <Tip text="Variante visiva del prop (0, 1 o 2).">
                  <div className="flex items-center gap-1">
                    <span className="text-[11px] text-cyan-300/80">Var</span>
                    {[0, 1, 2].map((v) => (
                      <button
                        key={v}
                        type="button"
                        onClick={() => setPropVariant(v)}
                        className={`cursor-pointer rounded px-2 py-1 font-mono text-xs ${
                          propVariant === v
                            ? 'bg-cyan-400 text-[#060714]'
                            : 'border border-cyan-500/30 text-cyan-100'
                        }`}
                      >
                        {v}
                      </button>
                    ))}
                  </div>
                </Tip>

                <Tip
                  align="right"
                  text="Intensita della nebbia atmosferica verso l'orizzonte (0..0.80)."
                >
                  <label className="flex items-center gap-2">
                    <span className="text-[11px] text-cyan-300/80">
                      Fog <span className="font-mono text-cyan-100">{fogFactor.toFixed(2)}</span>
                    </span>
                    <input
                      type="range"
                      min={0}
                      max={0.8}
                      step={0.05}
                      value={fogFactor}
                      onChange={(e) => setFogFactor(Number(e.target.value))}
                      className="w-20 cursor-pointer accent-cyan-400"
                    />
                  </label>
                </Tip>
              </>
            )}

            <Tip align="right" text="Nasconde barra ed etichette (scorciatoia: tasto H).">
              <button
                type="button"
                onClick={() => setControlsVisible(false)}
                className="ml-auto cursor-pointer rounded border border-cyan-500/30 px-2.5 py-1 text-xs text-cyan-200 hover:bg-cyan-500/15"
              >
                Nascondi UI
              </button>
            </Tip>
          </div>

          {/* Row 2 (Props only) */}
          {tab === 'props' ? (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-2 border-t border-cyan-500/15 pt-2">
              {propsMode === 'lineup' ? (
                <>
                  <div className="flex items-center gap-1">
                    <span className="text-[11px] text-cyan-300/80">PPU</span>
                    {LINEUP_PRESETS.map((preset) => (
                      <Tip key={preset.id} align="left" text={preset.hint}>
                        <button
                          type="button"
                          onClick={() => {
                            setDistancePreset(preset.id);
                            setPropPage(0);
                          }}
                          className={`cursor-pointer rounded px-2 py-1 font-mono text-[11px] ${
                            distancePreset === preset.id
                              ? 'bg-amber-400 font-semibold text-[#060714]'
                              : 'border border-cyan-500/30 text-cyan-100 hover:bg-cyan-500/15'
                          }`}
                        >
                          {preset.label}
                        </button>
                      </Tip>
                    ))}
                  </div>

                  <Tip text="Cambia pagina del catalogo (frecce sinistra e destra).">
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => setPropPage((p) => (p - 1 + pages.length) % pages.length)}
                        className="cursor-pointer rounded border border-cyan-500/40 px-2 py-1 text-xs hover:bg-cyan-500/15"
                      >
                        Prec
                      </button>
                      <span className="px-1.5 font-mono text-xs text-cyan-100">
                        {safePage + 1}/{pages.length}
                      </span>
                      <button
                        type="button"
                        onClick={() => setPropPage((p) => (p + 1) % pages.length)}
                        className="cursor-pointer rounded border border-cyan-500/40 px-2 py-1 text-xs hover:bg-cyan-500/15"
                      >
                        Succ
                      </button>
                    </div>
                  </Tip>
                </>
              ) : (
                <>
                  <Tip align="left" text="Scorre i 22 prop (frecce sinistra e destra).">
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => stepProp(-1)}
                        className="cursor-pointer rounded border border-cyan-500/40 px-2 py-1 text-xs hover:bg-cyan-500/15"
                      >
                        Prec
                      </button>
                      <select
                        value={selectedPropKind}
                        onChange={(e) => setSelectedPropKind(e.target.value as PropKind)}
                        className="cursor-pointer rounded border border-cyan-500/40 bg-[#060714] px-2 py-1 font-mono text-xs text-cyan-100"
                      >
                        {ALL_PROP_KINDS.map((k, idx) => (
                          <option key={k} value={k}>
                            {idx + 1}/22 {k}
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        onClick={() => stepProp(1)}
                        className="cursor-pointer rounded border border-cyan-500/40 px-2 py-1 text-xs hover:bg-cyan-500/15"
                      >
                        Succ
                      </button>
                    </div>
                  </Tip>

                  {propsMode === 'closeup' ? (
                    <div className="flex flex-wrap items-center gap-2">
                      <Tip text="Scala prospettica PPU (Pixel Per Unit): piu alta = prop piu vicino.">
                        <label className="flex items-center gap-2">
                          <span className="text-[11px] text-cyan-300/80">
                            PPU <span className="font-mono text-amber-300">{closeupPpu.toFixed(3)}</span>
                          </span>
                          <input
                            type="range"
                            min={0.004}
                            max={0.06}
                            step={0.001}
                            value={closeupPpu}
                            onChange={(e) => setCloseupPpu(Number(e.target.value))}
                            className="w-28 cursor-pointer accent-amber-400"
                          />
                        </label>
                      </Tip>
                      {CLOSEUP_PRESETS.map((preset) => (
                        <Tip key={preset.id} text={preset.hint}>
                          <button
                            type="button"
                            onClick={() => setCloseupPpu(preset.ppu)}
                            className={`cursor-pointer rounded px-2 py-0.5 font-mono text-[11px] ${
                              Math.abs(closeupPpu - preset.ppu) < 0.001
                                ? 'bg-amber-400 font-semibold text-[#060714]'
                                : 'border border-cyan-500/30 text-cyan-100 hover:bg-cyan-500/15'
                            }`}
                          >
                            {preset.label}
                          </button>
                        </Tip>
                      ))}
                      <span className="ml-2 font-mono text-[11px] text-cyan-200/80">
                        world {selectedSpec.worldWidth}x{selectedSpec.worldHeight} | bande{' '}
                        {selectedSpec.allowedBands.join(',')} | {selectedSpec.groundingMode}
                      </span>
                    </div>
                  ) : null}
                </>
              )}

              <div className="flex w-full flex-wrap items-center gap-1 pt-0.5">
                {ALL_PROP_KINDS.map((kind) => {
                  const isActive =
                    propsMode === 'lineup'
                      ? (pages[safePage] ?? []).some((s) => s.kind === kind)
                      : selectedPropKind === kind;
                  return (
                    <button
                      key={kind}
                      type="button"
                      title={`Apri ${kind}`}
                      onClick={() => {
                        if (propsMode === 'lineup') {
                          setCloseupPpu(lineupPpu);
                          openPropCloseup(kind);
                        } else {
                          setSelectedPropKind(kind);
                        }
                      }}
                      className={`cursor-pointer rounded px-1.5 py-0.5 font-mono text-[11px] ${
                        isActive
                          ? propsMode === 'lineup'
                            ? 'border border-cyan-400/70 bg-cyan-400/20 text-cyan-100'
                            : 'bg-pink-500 font-semibold text-white'
                          : 'border border-cyan-500/20 bg-[#060714]/70 text-cyan-200/75 hover:border-cyan-400/60 hover:text-white'
                      }`}
                    >
                      {kind}
                    </button>
                  );
                })}
              </div>
            </div>
          ) : null}
        </header>
      )}

      <div className="flex min-h-0 flex-1 items-center justify-center p-2">
        <div className="relative aspect-video max-h-full max-w-full w-full overflow-hidden border border-cyan-500/25 bg-black">
          <canvas
            ref={canvasRef}
            width={RENDER_WIDTH}
            height={RENDER_HEIGHT}
            className="h-full w-full"
            style={{ imageRendering: 'pixelated' }}
          />

          {controlsVisible && showLabels ? (
            <div className="pointer-events-none absolute inset-0 overflow-hidden">
              {rulerTicks.map((tick) => (
                <div
                  key={tick.label}
                  style={{ top: `${(tick.y / RENDER_HEIGHT) * 100}%` }}
                  className="absolute left-1.5 -translate-y-1/2 rounded border border-cyan-500/30 bg-[#060714]/80 px-1.5 py-0.5 font-mono text-[11px] leading-none text-cyan-200/90"
                >
                  {tick.label}
                </div>
              ))}

              <div
                style={{ top: `${(baselineY / RENDER_HEIGHT) * 100}%` }}
                className="absolute right-1.5 -translate-y-full rounded border border-cyan-500/35 bg-[#060714]/80 px-1.5 py-0.5 font-mono text-[10px] leading-none text-cyan-300"
              >
                baseline
              </div>

              {overlayLabels.map((item) => {
                const toneClass =
                  item.tone === 'ref'
                    ? 'border-emerald-400/50 bg-[#041712]/90 text-emerald-200'
                    : 'border-cyan-500/40 bg-[#060714]/90 text-cyan-50';

                const commonStyle = {
                  left: `${(item.x / RENDER_WIDTH) * 100}%`,
                  top: `${(item.y / RENDER_HEIGHT) * 100}%`,
                };

                if (item.onClick) {
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={item.onClick}
                      title="Apri in Zoom"
                      style={commonStyle}
                      className={`pointer-events-auto absolute -translate-x-1/2 cursor-pointer rounded border px-2 py-0.5 text-center shadow hover:border-pink-400 hover:bg-[#190a24]/95 ${toneClass}`}
                    >
                      <div className="font-mono text-[11px] font-semibold leading-tight whitespace-nowrap">
                        {item.title}
                      </div>
                      {item.subtitle ? (
                        <div className="font-mono text-[10px] leading-tight whitespace-nowrap text-cyan-200/80">
                          {item.subtitle}
                        </div>
                      ) : null}
                    </button>
                  );
                }

                return (
                  <div
                    key={item.id}
                    style={commonStyle}
                    className={`absolute -translate-x-1/2 rounded border px-2 py-0.5 text-center shadow ${toneClass}`}
                  >
                    <div className="font-mono text-[11px] font-semibold leading-tight whitespace-nowrap">
                      {item.title}
                    </div>
                    {item.subtitle ? (
                      <div className="font-mono text-[10px] leading-tight whitespace-nowrap opacity-85">
                        {item.subtitle}
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          ) : null}
        </div>
      </div>
    </main>
  );
}
