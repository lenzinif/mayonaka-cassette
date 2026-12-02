import { lerpHexColor } from './palette';

export type PropFogBand = 0 | 1 | 2;

export interface PropSpriteFrame {
  readonly atlas: HTMLCanvasElement | OffscreenCanvas;
  readonly sx: number;
  readonly sy: number;
  readonly sw: number;
  readonly sh: number;
  readonly worldWidth: number;
  readonly worldHeight: number;
  /** Normalized horizontal anchor [0..1]: 0.5 centered; 1.0 left-side building; 0.0 right-side building. */
  readonly anchorX: number;
  /** Normalized vertical anchor [0..1]: 1.0 = ground baseline y. */
  readonly anchorY: number;
}

export interface BuildingArchSpec {
  readonly worldWidth: number;
  readonly worldHeight: number;
}

/**
 * Authoritative dimensions for the 3 monumental pseudo-3D building architectures.
 * All fit strictly inside `PROP_REGISTRY.building` (`4200 x 12200`).
 */
export const BUILDING_ARCH_DIMS: readonly [
  BuildingArchSpec,
  BuildingArchSpec,
  BuildingArchSpec,
] = [
  { worldWidth: 3900, worldHeight: 9400 }, // Arch 0: Akiba Megamart & Arcade
  { worldWidth: 3600, worldHeight: 12200 }, // Arch 1: Shinjuku Cyber-Glass Skyscraper
  { worldWidth: 4200, worldHeight: 8400 }, // Arch 2: Showa Retro Commercial Block
] as const;

export type FurniturePropKind =
  | 'lamp'
  | 'chevron'
  | 'sign'
  | 'phonebooth'
  | 'bus-stop'
  | 'kiosk'
  | 'billboard'
  | 'vms'
  | 'bench'
  | 'canopy';

export const SIGN_VARIANT_DIMS: readonly [
  BuildingArchSpec,
  BuildingArchSpec,
  BuildingArchSpec,
] = [
  { worldWidth: 820, worldHeight: 2520 }, // v0: Speed Limit 80 + subplate
  { worldWidth: 1250, worldHeight: 2600 }, // v1: Shuto Expressway Exit C1
  { worldWidth: 920, worldHeight: 2500 }, // v2: Curve Hazard Diamond
] as const;

export const FURNITURE_PROP_DIMS: Readonly<Record<FurniturePropKind, BuildingArchSpec>> = {
  bench: { worldWidth: 1150, worldHeight: 620 },
  chevron: { worldWidth: 580, worldHeight: 1450 },
  phonebooth: { worldWidth: 760, worldHeight: 1650 },
  'bus-stop': { worldWidth: 2200, worldHeight: 2100 },
  kiosk: { worldWidth: 2600, worldHeight: 2300 },
  canopy: { worldWidth: 4400, worldHeight: 2500 },
  sign: { worldWidth: 1250, worldHeight: 2600 },
  billboard: { worldWidth: 2800, worldHeight: 3000 },
  vms: { worldWidth: 3400, worldHeight: 3800 },
  lamp: { worldWidth: 950, worldHeight: 4400 },
};

const BAKE_PPU = 0.035;
const CELL_PAD = 2;
const FOG_BAND_T: readonly [number, number, number] = [0, 0.5, 1];
const MAX_ATLAS_CACHE_ENTRIES = 6;

type AtlasCanvas = HTMLCanvasElement | OffscreenCanvas;
type AtlasCtx = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

const buildingAtlasCache = new Map<string, readonly PropSpriteFrame[]>();
const furnitureAtlasCache = new Map<string, Readonly<Record<string, PropSpriteFrame>>>();

/** Quantizes continuous `fogFactor` in `[0, 1]` into 3 pre-baked atmospheric bands. */
export function quantizeFogBand(fogFactor: number): PropFogBand {
  if (fogFactor < 0.25) return 0;
  if (fogFactor < 0.68) return 1;
  return 2;
}

function createOffscreenAtlasCanvas(w: number, h: number): AtlasCanvas | null {
  if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    return canvas;
  }
  if (typeof OffscreenCanvas !== 'undefined') {
    return new OffscreenCanvas(w, h);
  }
  return null;
}

function resolveColor(
  baseHex: string,
  fogT: number,
  silhouetteColor: string,
  accentColor: string,
  isAccent: boolean,
): string {
  if (fogT <= 0) return baseHex;
  const target = isAccent ? accentColor : silhouetteColor;
  if (fogT >= 1) return target;
  return lerpHexColor(baseHex, target, fogT);
}

/**
 * Fills a 4-point convex quad on the bake context (used for 3/4 receding side walls & roofs).
 */
function fillQuad(
  ctx: AtlasCtx,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  x3: number,
  y3: number,
): void {
  ctx.beginPath();
  ctx.moveTo(x0, y0);
  ctx.lineTo(x1, y1);
  ctx.lineTo(x2, y2);
  ctx.lineTo(x3, y3);
  ctx.closePath();
  ctx.fill();
}

interface PrismLayout {
  /** Road-facing side wall outer X (toward road edge). */
  readonly sideOuterX: number;
  /** Corner X shared by receding side wall and front facade. */
  readonly cornerX: number;
  /** Outer edge X of the front facade (away from road). */
  readonly frontOuterX: number;
  /** Front facade left X. */
  readonly frontLeft: number;
  /** Front facade width. */
  readonly frontW: number;
  /** Receding side wall width. */
  readonly sideW: number;
  /** Front top Y. */
  readonly topY: number;
  /** Front bottom Y (ground baseline). */
  readonly baseY: number;
  /** Back (receding far corner) top Y (sloped toward horizon). */
  readonly backTopY: number;
  /** Back (receding far corner) bottom Y (sloped gently toward horizon). */
  readonly backBaseY: number;
}

function computePrismLayout(
  cellX: number,
  cellY: number,
  sw: number,
  sh: number,
  topReservePx: number,
  sideFrac: number,
  isLeftOfRoad: boolean,
): PrismLayout {
  const baseY = cellY + sh;
  const topY = cellY + topReservePx;
  const bodyH = sh - topReservePx;
  const sideW = Math.max(8, Math.round(sw * sideFrac));
  const frontW = sw - sideW;

  // Perspective taper on the receding road-facing side wall
  const backTopY = topY + Math.max(4, Math.round(bodyH * 0.085));
  const backBaseY = baseY - Math.max(2, Math.round(bodyH * 0.025));

  if (isLeftOfRoad) {
    // Left of road: front facade on outer left, receding road-facing side wall on right edge
    const frontLeft = cellX;
    const cornerX = cellX + frontW;
    const sideOuterX = cellX + sw;
    return {
      sideOuterX,
      cornerX,
      frontOuterX: frontLeft,
      frontLeft,
      frontW,
      sideW,
      topY,
      baseY,
      backTopY,
      backBaseY,
    };
  }

  // Right of road: receding road-facing side wall on left edge, front facade on outer right
  const sideOuterX = cellX;
  const cornerX = cellX + sideW;
  const frontOuterX = cellX + sw;
  return {
    sideOuterX,
    cornerX,
    frontOuterX,
    frontLeft: cornerX,
    frontW,
    sideW,
    topY,
    baseY,
    backTopY,
    backBaseY,
  };
}

function interpSideY(layout: PrismLayout, tDepth: number, frontY: number): number {
  // tDepth: 0 = cornerX (front), 1 = sideOuterX (far receding edge)
  const rel = (frontY - layout.topY) / Math.max(1, layout.baseY - layout.topY);
  const backY = layout.backTopY + rel * (layout.backBaseY - layout.backTopY);
  return frontY + (backY - frontY) * tDepth;
}

function drawRecedingSideBand(
  ctx: AtlasCtx,
  layout: PrismLayout,
  u0: number,
  u1: number,
  frontY0: number,
  frontY1: number,
): void {
  const x0 = Math.round(layout.cornerX + (layout.sideOuterX - layout.cornerX) * u0);
  const x1 = Math.round(layout.cornerX + (layout.sideOuterX - layout.cornerX) * u1);
  const y0Top = Math.round(interpSideY(layout, u0, frontY0));
  const y0Bot = Math.round(interpSideY(layout, u0, frontY1));
  const y1Top = Math.round(interpSideY(layout, u1, frontY0));
  const y1Bot = Math.round(interpSideY(layout, u1, frontY1));
  fillQuad(ctx, x0, y0Top, x1, y1Top, x1, y1Bot, x0, y0Bot);
}

// ---------------------------------------------------------------------------
// Architecture 0: Akiba Megamart & Arcade (3900 x 9400)
// ---------------------------------------------------------------------------
function bakeArch0Akiba(
  ctx: AtlasCtx,
  cellX: number,
  cellY: number,
  sw: number,
  sh: number,
  isLeftOfRoad: boolean,
  fogT: number,
  silCol: string,
  accCol: string,
): void {
  const col = (hex: string, accent = false) => resolveColor(hex, fogT, silCol, accCol, accent);
  const topReserve = Math.round(sh * 0.15);
  const layout = computePrismLayout(cellX, cellY, sw, sh, topReserve, 0.27, isLeftOfRoad);
  const bodyH = layout.baseY - layout.topY;
  const isPureSil = fogT >= 1;

  const frontCol = col('#110a26');
  const sideCol = col('#080414');
  const trimCol = col('#2b1a4f');
  const roofRimCol = col('#3c266b');
  const bladeBg = col('#ff0055', true);
  const bladeText = col('#ffffff', true);
  const winWarm = col('#ffeaa7', true);
  const winCyan = col('#00f5d4', true);
  const sideWinWarm = col('#8a7748', true);
  const sideWinCyan = col('#068074', true);
  const awningCol = col('#ff2a85', true);
  const shopGlow = col('#fff3bf', true);

  // 1. Extruded 3D volume: receding road-facing side wall + front facade
  ctx.fillStyle = sideCol;
  fillQuad(
    ctx,
    layout.cornerX,
    layout.topY,
    layout.sideOuterX,
    layout.backTopY,
    layout.sideOuterX,
    layout.backBaseY,
    layout.cornerX,
    layout.baseY,
  );
  ctx.fillStyle = frontCol;
  ctx.fillRect(layout.frontLeft, layout.topY, layout.frontW, bodyH);

  // 2. Corner bevel & roof parapet wrapping both faces
  const parapetH = Math.max(4, Math.round(bodyH * 0.045));
  ctx.fillStyle = trimCol;
  ctx.fillRect(layout.frontLeft, layout.topY, layout.frontW, parapetH);
  ctx.fillStyle = roofRimCol;
  ctx.fillRect(layout.frontLeft, layout.topY, layout.frontW, 2);
  drawRecedingSideBand(ctx, layout, 0, 1, layout.topY, layout.topY + parapetH);

  // Corner structural pilaster
  const cornerTrimW = Math.max(2, Math.round(layout.frontW * 0.06));
  const cornerPilasterX = isLeftOfRoad ? layout.cornerX - cornerTrimW : layout.cornerX;
  ctx.fillStyle = trimCol;
  ctx.fillRect(cornerPilasterX, layout.topY, cornerTrimW, bodyH);

  // 3. Rooftop mechanical penthouse + antenna & aviation beacon (inside topReserve)
  const pentW = Math.round(layout.frontW * 0.36);
  const pentH = Math.max(6, Math.round(topReserve * 0.42));
  const pentX = isLeftOfRoad
    ? layout.frontLeft + Math.round(layout.frontW * 0.16)
    : layout.frontLeft + Math.round(layout.frontW * 0.48);
  const pentY = layout.topY - pentH;
  ctx.fillStyle = sideCol;
  ctx.fillRect(pentX, pentY, pentW, pentH);
  ctx.fillStyle = trimCol;
  ctx.fillRect(pentX, pentY, pentW, 2);

  const antX = pentX + Math.round(pentW * 0.5);
  const antTop = cellY + 3;
  ctx.fillStyle = trimCol;
  ctx.fillRect(antX, antTop, 2, Math.max(4, pentY - antTop));
  ctx.fillStyle = bladeBg;
  ctx.fillRect(antX - 1, antTop - 2, 4, 3);

  // 4. Ground-floor arcade shopfront wrapping onto receding side wall
  const shopH = Math.round(bodyH * 0.19);
  const shopY = layout.baseY - shopH;
  const awnH = Math.max(4, Math.round(shopH * 0.28));
  if (!isPureSil) {
    ctx.fillStyle = col('#06030e');
    ctx.fillRect(layout.frontLeft, shopY, layout.frontW, shopH);
  }
  ctx.fillStyle = awningCol;
  ctx.fillRect(layout.frontLeft, shopY, layout.frontW, awnH);
  drawRecedingSideBand(ctx, layout, 0.04, 0.92, shopY, shopY + awnH);

  const shopWinPad = Math.max(3, Math.round(layout.frontW * 0.07));
  ctx.fillStyle = shopGlow;
  ctx.fillRect(
    layout.frontLeft + shopWinPad,
    shopY + awnH + 2,
    Math.max(4, layout.frontW - shopWinPad * 2),
    Math.max(4, shopH - awnH - 5),
  );
  drawRecedingSideBand(ctx, layout, 0.14, 0.82, shopY + awnH + 3, layout.baseY - 3);

  // 5. Aligned 6-floor upper window grid across BOTH front and receding side walls
  const upperTop = layout.topY + parapetH + 5;
  const upperH = shopY - upperTop - 4;
  const floors = 6;
  const floorStep = upperH / floors;
  const frontCols = 4;
  const padX = Math.max(4, Math.round(layout.frontW * 0.09));
  const usableFrontW = Math.max(8, layout.frontW - padX * 2 - cornerTrimW);
  const winZoneX = isLeftOfRoad ? layout.frontLeft + padX : layout.cornerX + cornerTrimW + padX;
  const winW = Math.max(3, Math.round((usableFrontW / frontCols) * 0.68));
  const colStep = (usableFrontW - winW) / Math.max(1, frontCols - 1);

  for (let f = 0; f < floors; f++) {
    const wy = Math.round(upperTop + f * floorStep + floorStep * 0.18);
    const winH = Math.max(3, Math.round(floorStep * 0.56));
    if (wy + winH >= shopY - 2) break;

    for (let c = 0; c < frontCols; c++) {
      const lit = (c * 5 + f * 3) % 4 !== 0;
      if (!lit && !isPureSil) {
        ctx.fillStyle = col('#1b1238');
      } else if (lit) {
        ctx.fillStyle = (c + f) % 2 === 0 ? winWarm : winCyan;
      } else {
        continue;
      }
      const wx = Math.round(winZoneX + c * colStep);
      ctx.fillRect(wx, wy, winW, winH);
    }

    // Aligned receding side-wall windows (2 depth bays)
    for (let sb = 0; sb < 2; sb++) {
      const u0 = sb === 0 ? 0.14 : 0.56;
      const u1 = sb === 0 ? 0.44 : 0.86;
      if ((f + sb) % 3 === 0 && !isPureSil) {
        ctx.fillStyle = col('#130c29');
      } else {
        ctx.fillStyle = (f + sb) % 2 === 0 ? sideWinWarm : sideWinCyan;
      }
      drawRecedingSideBand(ctx, layout, u0, u1, wy, wy + winH);
    }
  }

  // 6. Road-corner Vertical Neon Kanji Blade Sign (projects prominently on the corner)
  const signW = Math.max(8, Math.round(sw * 0.15));
  const signH = Math.max(20, Math.round(bodyH * 0.44));
  const signY = layout.topY + Math.round(bodyH * 0.14);
  const signX = isLeftOfRoad
    ? layout.cornerX - Math.round(signW * 0.65)
    : layout.cornerX - Math.round(signW * 0.35);

  ctx.fillStyle = trimCol;
  ctx.fillRect(signX - 1, signY - 1, signW + 2, signH + 2);
  ctx.fillStyle = bladeBg;
  ctx.fillRect(signX, signY, signW, signH);

  // Crisp pixel-kanji strokes inside blade sign
  if (!isPureSil) {
    ctx.fillStyle = bladeText;
    const glyphCount = 5;
    const glyphStep = Math.floor((signH - 8) / glyphCount);
    const gx = signX + 2;
    const gw = Math.max(3, signW - 4);
    for (let g = 0; g < glyphCount; g++) {
      const gy = signY + 5 + g * glyphStep;
      const gh = Math.max(4, glyphStep - 4);
      ctx.fillRect(gx, gy, gw, 2);
      ctx.fillRect(gx + Math.floor(gw * 0.4), gy, 2, gh);
      ctx.fillRect(gx, gy + gh - 2, gw, 2);
      if (g % 2 === 0 && gw >= 6) {
        ctx.fillRect(gx + 1, gy + Math.floor(gh * 0.45), gw - 2, 1);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Architecture 1: Shinjuku Cyber-Glass Skyscraper (3600 x 12200)
// ---------------------------------------------------------------------------
function bakeArch1Skyscraper(
  ctx: AtlasCtx,
  cellX: number,
  cellY: number,
  sw: number,
  sh: number,
  isLeftOfRoad: boolean,
  fogT: number,
  silCol: string,
  accCol: string,
): void {
  const col = (hex: string, accent = false) => resolveColor(hex, fogT, silCol, accCol, accent);
  const topReserve = Math.round(sh * 0.11);
  const layout = computePrismLayout(cellX, cellY, sw, sh, topReserve, 0.25, isLeftOfRoad);
  const bodyH = layout.baseY - layout.topY;
  const isPureSil = fogT >= 1;

  const glassFront = col('#0a1026');
  const glassSide = col('#060917');
  const cobaltTrim = col('#1e3266');
  const glassCyan = col('#00f5d4', true);
  const glassBlue = col('#3a86ff', true);
  const sideCyan = col('#058074', true);
  const sideBlue = col('#1e4a99', true);
  const beaconRed = col('#ff0055', true);
  const whiteGlow = col('#e0fbfc', true);

  // 1. Main stepped tower prism (lower 76% full width, upper 24% setback crown)
  const crownH = Math.round(bodyH * 0.24);
  const lowerTopY = layout.topY + crownH;
  const lowerBodyH = layout.baseY - lowerTopY;
  const setbackPx = Math.max(6, Math.round(layout.frontW * 0.16));

  // Lower shaft: receding side wall + front face
  const lowerLayout: PrismLayout = {
    ...layout,
    topY: lowerTopY,
    backTopY: lowerTopY + Math.max(4, Math.round(lowerBodyH * 0.07)),
  };
  ctx.fillStyle = glassSide;
  fillQuad(
    ctx,
    lowerLayout.cornerX,
    lowerLayout.topY,
    lowerLayout.sideOuterX,
    lowerLayout.backTopY,
    lowerLayout.sideOuterX,
    lowerLayout.backBaseY,
    lowerLayout.cornerX,
    lowerLayout.baseY,
  );
  ctx.fillStyle = glassFront;
  ctx.fillRect(lowerLayout.frontLeft, lowerLayout.topY, lowerLayout.frontW, lowerBodyH);

  // Upper setback crown prism
  const crownFrontW = layout.frontW - setbackPx;
  const crownFrontLeft = isLeftOfRoad ? layout.frontLeft + setbackPx : layout.frontLeft;
  const crownSideW = Math.max(6, Math.round(layout.sideW * 0.85));
  const crownSideOuterX = isLeftOfRoad
    ? layout.cornerX + crownSideW
    : layout.cornerX - crownSideW;
  const crownBackTopY = layout.topY + Math.max(4, Math.round(crownH * 0.14));
  const crownBackBotY = lowerLayout.backTopY;

  ctx.fillStyle = glassSide;
  fillQuad(
    ctx,
    layout.cornerX,
    layout.topY,
    crownSideOuterX,
    crownBackTopY,
    crownSideOuterX,
    crownBackBotY,
    layout.cornerX,
    lowerTopY,
  );
  ctx.fillStyle = glassFront;
  ctx.fillRect(crownFrontLeft, layout.topY, crownFrontW, crownH);

  // Sloped setback roof ledge
  ctx.fillStyle = cobaltTrim;
  ctx.fillRect(lowerLayout.frontLeft, lowerTopY, lowerLayout.frontW, 3);
  ctx.fillRect(crownFrontLeft, layout.topY, crownFrontW, 3);

  // Vertical corner spine
  const spineW = Math.max(2, Math.round(sw * 0.04));
  ctx.fillStyle = cobaltTrim;
  ctx.fillRect(
    isLeftOfRoad ? layout.cornerX - spineW : layout.cornerX,
    layout.topY,
    spineW,
    bodyH,
  );
  ctx.fillRect(
    isLeftOfRoad ? layout.frontLeft : layout.frontOuterX - spineW,
    lowerTopY,
    spineW,
    lowerBodyH,
  );

  // 2. 8 Continuous horizontal glass ribbon bands wrapping seamlessly onto the receding side wall
  const bands = 8;
  const padTop = Math.round(lowerBodyH * 0.05);
  const padBot = Math.round(lowerBodyH * 0.06);
  const availH = lowerBodyH - padTop - padBot;
  const bandStep = availH / bands;
  const bandMargin = Math.max(3, Math.round(layout.frontW * 0.08));
  const bandLeft = layout.frontLeft + bandMargin;
  const bandW = Math.max(6, layout.frontW - bandMargin * 2);

  for (let b = 0; b < bands; b++) {
    const by = Math.round(lowerTopY + padTop + b * bandStep);
    const bh = Math.max(3, Math.round(bandStep * 0.46));
    if (by + bh >= layout.baseY - 6) break;

    const isCyan = b % 2 === 0;
    ctx.fillStyle = isCyan ? glassCyan : glassBlue;
    ctx.fillRect(bandLeft, by, bandW, bh);

    // Subtle vertical glass mullions
    if (!isPureSil) {
      ctx.fillStyle = glassFront;
      for (let m = 1; m <= 3; m++) {
        ctx.fillRect(bandLeft + Math.round(bandW * (m / 4)), by, 1, bh);
      }
    }

    // Wrapped side-wall illuminated band aligned to front corner
    ctx.fillStyle = isCyan ? sideCyan : sideBlue;
    drawRecedingSideBand(ctx, lowerLayout, 0.06, 0.92, by, by + bh);
  }

  // 3. Crown corporate emblem, twin aviation beacons & spire (inside topReserve)
  const logoSize = Math.max(8, Math.round(crownFrontW * 0.28));
  const logoX = crownFrontLeft + Math.round((crownFrontW - logoSize) * 0.5);
  const logoY = layout.topY + Math.round((crownH - logoSize) * 0.42);
  ctx.fillStyle = glassCyan;
  ctx.fillRect(logoX, logoY, logoSize, logoSize);
  if (!isPureSil) {
    ctx.fillStyle = whiteGlow;
    ctx.fillRect(logoX + 2, logoY + 2, Math.max(2, logoSize - 4), Math.max(2, logoSize - 4));
  }

  // Crown horizontal visor bar wrapping side
  const crownBarY = layout.topY + Math.round(crownH * 0.78);
  ctx.fillStyle = glassBlue;
  ctx.fillRect(crownFrontLeft + 3, crownBarY, Math.max(4, crownFrontW - 6), 3);

  // Twin corner beacons & central spire
  ctx.fillStyle = beaconRed;
  ctx.fillRect(crownFrontLeft + 2, layout.topY - 3, 3, 3);
  ctx.fillRect(crownFrontLeft + crownFrontW - 5, layout.topY - 3, 3, 3);

  const spireX = crownFrontLeft + Math.round(crownFrontW * 0.5);
  const spireTop = cellY + 3;
  ctx.fillStyle = glassBlue;
  ctx.fillRect(spireX, spireTop, 2, Math.max(6, layout.topY - spireTop));
  ctx.fillStyle = beaconRed;
  ctx.fillRect(spireX - 1, spireTop - 2, 4, 3);
}

// ---------------------------------------------------------------------------
// Architecture 2: Showa Retro Commercial Block (4200 x 8400)
// ---------------------------------------------------------------------------
function bakeArch2Showa(
  ctx: AtlasCtx,
  cellX: number,
  cellY: number,
  sw: number,
  sh: number,
  isLeftOfRoad: boolean,
  fogT: number,
  silCol: string,
  accCol: string,
): void {
  const col = (hex: string, accent = false) => resolveColor(hex, fogT, silCol, accCol, accent);
  const topReserve = Math.round(sh * 0.25);
  const layout = computePrismLayout(cellX, cellY, sw, sh, topReserve, 0.26, isLeftOfRoad);
  const bodyH = layout.baseY - layout.topY;
  const isPureSil = fogT >= 1;

  const brickFront = col('#1c122b');
  const brickSide = col('#0e0817');
  const sillCol = col('#362452');
  const stairCol = col('#4a386e');
  const acCol = col('#524378');
  const amberA = col('#ffbe0b', true);
  const amberB = col('#ff9e00', true);
  const sideAmber = col('#9c6e0a', true);
  const neonPink = col('#ff007f', true);
  const whiteTrim = col('#ffffff', true);
  const kanjiYellow = col('#ffe600', true);

  // 1. Extruded concrete/brick prism
  ctx.fillStyle = brickSide;
  fillQuad(
    ctx,
    layout.cornerX,
    layout.topY,
    layout.sideOuterX,
    layout.backTopY,
    layout.sideOuterX,
    layout.backBaseY,
    layout.cornerX,
    layout.baseY,
  );
  ctx.fillStyle = brickFront;
  ctx.fillRect(layout.frontLeft, layout.topY, layout.frontW, bodyH);

  // Rooftop cornice parapet
  ctx.fillStyle = sillCol;
  ctx.fillRect(layout.frontLeft, layout.topY, layout.frontW, 4);
  drawRecedingSideBand(ctx, layout, 0, 1, layout.topY, layout.topY + 4);

  // 2. Floor dividing concrete sills across front and receding side wall
  const floors = 4;
  for (let f = 1; f < floors; f++) {
    const sy = layout.topY + Math.round(bodyH * (f / floors));
    ctx.fillStyle = sillCol;
    ctx.fillRect(layout.frontLeft, sy, layout.frontW, 3);
    drawRecedingSideBand(ctx, layout, 0, 1, sy, sy + 3);
  }

  // 3. Exterior steel fire escape on outer edge of front facade
  const escapeW = Math.max(10, Math.round(layout.frontW * 0.19));
  const escapeX = isLeftOfRoad
    ? layout.frontLeft + 3
    : layout.frontOuterX - escapeW - 3;
  const winZoneLeft = isLeftOfRoad ? escapeX + escapeW + 5 : layout.frontLeft + 5;
  const winZoneW = Math.max(12, layout.frontW - escapeW - 13);

  ctx.fillStyle = stairCol;
  for (let f = 0; f < floors; f++) {
    const platY = layout.topY + Math.round(bodyH * ((f + 0.72) / floors));
    ctx.fillRect(escapeX, platY, escapeW, 3);
    ctx.fillRect(escapeX, platY - 4, 2, 4);
    ctx.fillRect(escapeX + escapeW - 2, platY - 4, 2, 4);
    if (f < floors - 1 && !isPureSil) {
      const nextPlatY = layout.topY + Math.round(bodyH * ((f + 1.72) / floors));
      ctx.beginPath();
      ctx.moveTo(escapeX + 2, platY);
      ctx.lineTo(escapeX + escapeW - 2, nextPlatY);
      ctx.strokeStyle = stairCol;
      ctx.lineWidth = 2;
      ctx.stroke();
    }
  }

  // 4. Warm amber windows + AC units on front facade & receding side bays
  const cols = 3;
  const winW = Math.max(6, Math.round((winZoneW / cols) * 0.66));
  const colStep = (winZoneW - winW) / Math.max(1, cols - 1);

  for (let f = 0; f < floors; f++) {
    const floorTop = layout.topY + Math.round(bodyH * (f / floors));
    const floorH = Math.round(bodyH / floors);
    const winH = Math.max(6, Math.round(floorH * 0.42));
    const wy = floorTop + Math.round((floorH - winH) * 0.36);

    for (let c = 0; c < cols; c++) {
      const wx = Math.round(winZoneLeft + c * colStep);
      ctx.fillStyle = (f + c) % 2 === 0 ? amberA : amberB;
      ctx.fillRect(wx, wy, winW, winH);

      if (!isPureSil) {
        // Under-window AC compressor box
        const acW = Math.max(4, Math.round(winW * 0.62));
        const acH = Math.max(3, Math.round(winH * 0.4));
        ctx.fillStyle = acCol;
        ctx.fillRect(wx + Math.round((winW - acW) * 0.5), wy + winH + 1, acW, acH);
      }
    }

    // Receding side windows
    ctx.fillStyle = sideAmber;
    drawRecedingSideBand(ctx, layout, 0.16, 0.46, wy, wy + winH);
    drawRecedingSideBand(ctx, layout, 0.56, 0.86, wy, wy + winH);
  }

  // 5. Elevated Rooftop Neon Kanji Billboard on Steel Stilts (inside topReserve)
  const boardW = Math.round(layout.frontW * 0.84);
  const boardH = Math.max(16, Math.round(topReserve * 0.72));
  const boardGap = Math.max(4, topReserve - boardH - 3);
  const boardX = layout.frontLeft + Math.round((layout.frontW - boardW) * 0.5);
  const boardY = layout.topY - boardH - boardGap;

  // Steel support stilts & cross-brace
  ctx.fillStyle = stairCol;
  ctx.fillRect(boardX + 4, layout.topY - boardGap, 3, boardGap);
  ctx.fillRect(boardX + boardW - 7, layout.topY - boardGap, 3, boardGap);
  ctx.fillRect(boardX + Math.round(boardW * 0.5) - 1, layout.topY - boardGap, 2, boardGap);

  // Billboard 3D depth backing
  const depthOffset = isLeftOfRoad ? 4 : -4;
  ctx.fillStyle = brickSide;
  ctx.fillRect(boardX + depthOffset, boardY + 2, boardW, boardH);

  // Neon sign face & inner white border
  ctx.fillStyle = neonPink;
  ctx.fillRect(boardX, boardY, boardW, boardH);
  if (!isPureSil) {
    ctx.fillStyle = whiteTrim;
    ctx.fillRect(boardX + 2, boardY + 2, boardW - 4, boardH - 4);
    ctx.fillStyle = neonPink;
    ctx.fillRect(boardX + 4, boardY + 4, boardW - 8, boardH - 8);
  }

  // 3 bold pixel-kanji blocks
  ctx.fillStyle = kanjiYellow;
  const kH = Math.max(6, Math.round(boardH * 0.52));
  const ky = boardY + Math.round((boardH - kH) * 0.5);
  const k1X = boardX + Math.round(boardW * 0.14);
  const k2X = boardX + Math.round(boardW * 0.42);
  const k3X = boardX + Math.round(boardW * 0.69);
  const kW = Math.max(6, Math.round(boardW * 0.17));
  ctx.fillRect(k1X, ky, kW, 3);
  ctx.fillRect(k1X + Math.round(kW * 0.35), ky, 3, kH);
  ctx.fillRect(k1X, ky + kH - 3, kW, 3);

  ctx.fillRect(k2X, ky, kW, kH);
  if (!isPureSil) {
    ctx.fillStyle = neonPink;
    ctx.fillRect(k2X + 3, ky + 3, Math.max(2, kW - 6), Math.max(2, kH - 6));
    ctx.fillStyle = kanjiYellow;
  }

  ctx.fillRect(k3X, ky, kW, 3);
  ctx.fillRect(k3X, ky + Math.round(kH * 0.45), kW, 3);
  ctx.fillRect(k3X + Math.round(kW * 0.35), ky, 3, kH);
}

// ---------------------------------------------------------------------------
// Atlas Builder & Lookup
// ---------------------------------------------------------------------------
function buildBuildingAtlas(silhouetteColor: string, accentColor: string): readonly PropSpriteFrame[] | null {
  // 3 architectures x 2 sides = 6 columns; 3 fog bands = 3 rows
  const maxW = Math.ceil(4200 * BAKE_PPU); // 147 px
  const maxH = Math.ceil(12200 * BAKE_PPU); // 427 px
  const colStride = maxW + CELL_PAD * 2;
  const rowStride = maxH + CELL_PAD * 2;
  const atlasW = colStride * 6;
  const atlasH = rowStride * 3;

  const atlas = createOffscreenAtlasCanvas(atlasW, atlasH);
  if (!atlas) return null;

  const ctx = atlas.getContext('2d') as AtlasCtx | null;
  if (!ctx) return null;
  if ('imageSmoothingEnabled' in ctx) {
    ctx.imageSmoothingEnabled = false;
  }

  const frames: PropSpriteFrame[] = new Array<PropSpriteFrame>(18);

  for (let arch = 0; arch < 3; arch++) {
    const dims = BUILDING_ARCH_DIMS[arch]!;
    const sw = Math.max(16, Math.round(dims.worldWidth * BAKE_PPU));
    const sh = Math.max(32, Math.round(dims.worldHeight * BAKE_PPU));

    for (let sideIdx = 0; sideIdx < 2; sideIdx++) {
      const isLeftOfRoad = sideIdx === 0;
      const anchorX = isLeftOfRoad ? 1 : 0;
      const colIdx = arch * 2 + sideIdx;

      for (let fogBand = 0; fogBand < 3; fogBand++) {
        const fogT = FOG_BAND_T[fogBand]!;
        const sx = colIdx * colStride + CELL_PAD;
        const sy = fogBand * rowStride + CELL_PAD;

        if (arch === 0) {
          bakeArch0Akiba(ctx, sx, sy, sw, sh, isLeftOfRoad, fogT, silhouetteColor, accentColor);
        } else if (arch === 1) {
          bakeArch1Skyscraper(ctx, sx, sy, sw, sh, isLeftOfRoad, fogT, silhouetteColor, accentColor);
        } else {
          bakeArch2Showa(ctx, sx, sy, sw, sh, isLeftOfRoad, fogT, silhouetteColor, accentColor);
        }

        const idx = (arch * 2 + sideIdx) * 3 + fogBand;
        frames[idx] = {
          atlas,
          sx,
          sy,
          sw,
          sh,
          worldWidth: dims.worldWidth,
          worldHeight: dims.worldHeight,
          anchorX,
          anchorY: 1,
        };
      }
    }
  }

  return frames;
}

function getOrBakeBuildingFrames(
  silhouetteColor: string,
  accentColor: string,
): readonly PropSpriteFrame[] | null {
  const key = `${silhouetteColor}|${accentColor}`;
  const frames = buildingAtlasCache.get(key);
  if (frames) return frames;

  const built = buildBuildingAtlas(silhouetteColor, accentColor);
  if (!built) return null;

  if (buildingAtlasCache.size >= MAX_ATLAS_CACHE_ENTRIES) {
    const oldest = buildingAtlasCache.keys().next().value;
    if (oldest !== undefined) buildingAtlasCache.delete(oldest);
  }
  buildingAtlasCache.set(key, built);
  return built;
}

/**
 * Returns the pre-baked pseudo-3D building sprite frame for `(variant, side, fogBand)`,
 * or `null` in non-canvas environments (e.g. Node/Vitest) so callers fall back to greybox geometry.
 */
export function getBuildingSprite(
  variant: number,
  side: number,
  fogBand: PropFogBand,
  silhouetteColor: string,
  accentColor: string,
): PropSpriteFrame | null {
  const frames = getOrBakeBuildingFrames(silhouetteColor, accentColor);
  if (!frames) return null;
  const arch = ((variant % 3) + 3) % 3;
  const sideIdx = side < 0 ? 0 : 1;
  return frames[(arch * 2 + sideIdx) * 3 + fogBand] ?? null;
}

// ---------------------------------------------------------------------------
// 4B Furniture & Signage Bakers (10 Props, True 3D Extrusion)
// ---------------------------------------------------------------------------

function bakeLamp(
  ctx: AtlasCtx,
  cellX: number,
  cellY: number,
  sw: number,
  sh: number,
  isLeftOfRoad: boolean,
  fogT: number,
  silCol: string,
  accCol: string,
): void {
  const col = (hex: string, accent = false) => resolveColor(hex, fogT, silCol, accCol, accent);
  const isPureSil = fogT >= 1;
  const poleCol = col('#3d3358');
  const poleDark = col('#241c38');
  const poleHi = col('#7a6ba6', true);
  const lensCol = col('#fff3b0', true);
  const rimCol = col('#05d9e8', true);

  const baseY = cellY + sh;
  const topY = cellY;
  const poleW = Math.max(3, Math.round(sw * 0.14));
  // Anchor keeps pole base dead-center on x (anchorX = 0.14 when left, 0.86 when right)
  const poleCenterX = isLeftOfRoad
    ? cellX + Math.round(sw * 0.14)
    : cellX + Math.round(sw * 0.86);
  const poleLeft = poleCenterX - Math.floor(poleW * 0.5);
  const armEndX = isLeftOfRoad ? cellX + sw - 2 : cellX + 2;

  // Base concrete/steel plinth + flange
  const plinthW = Math.max(6, Math.round(poleW * 2.4));
  const plinthH = Math.max(6, Math.round(sh * 0.065));
  ctx.fillStyle = poleDark;
  ctx.fillRect(poleCenterX - Math.floor(plinthW * 0.5), baseY - plinthH, plinthW, plinthH);
  ctx.fillStyle = poleCol;
  ctx.fillRect(poleCenterX - Math.floor(plinthW * 0.5), baseY - plinthH, plinthW, 2);

  // Main 3D tapered vertical mast
  ctx.fillStyle = poleCol;
  ctx.fillRect(poleLeft, topY + 2, poleW, sh - 2);
  if (!isPureSil) {
    ctx.fillStyle = poleHi;
    ctx.fillRect(isLeftOfRoad ? poleLeft + poleW - 1 : poleLeft, topY + 2, 1, sh - plinthH);
    ctx.fillStyle = poleDark;
    ctx.fillRect(isLeftOfRoad ? poleLeft : poleLeft + poleW - 1, topY + 2, 1, sh - plinthH);
  }

  // Cantilevered arm extending toward the road
  const armH = Math.max(3, Math.round(poleW * 0.85));
  const armStartX = Math.min(poleCenterX, armEndX);
  const armW = Math.max(6, Math.abs(armEndX - poleCenterX));
  ctx.fillStyle = poleCol;
  ctx.fillRect(armStartX, topY + 2, armW, armH);
  if (!isPureSil) {
    ctx.fillStyle = poleHi;
    ctx.fillRect(armStartX, topY + 2, armW, 1);
  }

  // Diagonal support strut gusset
  const strutTargetX = isLeftOfRoad
    ? poleCenterX + Math.round(armW * 0.45)
    : poleCenterX - Math.round(armW * 0.45);
  const strutBotY = topY + Math.max(8, Math.round(sh * 0.09));
  ctx.strokeStyle = poleCol;
  ctx.lineWidth = Math.max(2, Math.round(poleW * 0.55));
  ctx.beginPath();
  ctx.moveTo(poleCenterX, strutBotY);
  ctx.lineTo(strutTargetX, topY + armH);
  ctx.stroke();

  // Sculpted luminaire head & glowing lens
  const headW = Math.max(8, Math.round(sw * 0.34));
  const headH = Math.max(4, Math.round(armH * 1.4));
  const headX = isLeftOfRoad ? armEndX - headW + 1 : armEndX - 1;
  ctx.fillStyle = poleDark;
  ctx.fillRect(headX, topY, headW, headH);
  ctx.fillStyle = lensCol;
  ctx.fillRect(headX + 1, topY + headH - 2, Math.max(4, headW - 2), 3);
  if (!isPureSil) {
    ctx.fillStyle = rimCol;
    ctx.fillRect(headX + 1, topY, Math.max(4, headW - 2), 1);
  }
}

function bakeChevron(
  ctx: AtlasCtx,
  cellX: number,
  cellY: number,
  sw: number,
  sh: number,
  variant: number,
  _isLeftOfRoad: boolean,
  fogT: number,
  silCol: string,
  accCol: string,
): void {
  const col = (hex: string, accent = false) => resolveColor(hex, fogT, silCol, accCol, accent);
  const isPureSil = fogT >= 1;
  const isLeftArrow = variant % 2 === 1;
  const isChaseLit = variant >= 2;

  const neonCol = col(
    isChaseLit ? '#ffffff' : isLeftArrow ? '#00f5d4' : '#ff007f',
    true,
  );
  const bgCol = col('#0b0718');
  const postCol = col('#2b2342');
  const postHi = col('#524675');

  const boardH = Math.round(sh * 0.56);
  const postH = sh - boardH;
  const frontW = sw;
  const frontX = cellX;
  const centerX = cellX + Math.round(sw * 0.5);

  // Steel post + base footing
  const postW = Math.max(3, Math.round(sw * 0.16));
  const postLeft = centerX - Math.floor(postW * 0.5);
  ctx.fillStyle = postCol;
  ctx.fillRect(postLeft, cellY + boardH, postW, postH);
  if (!isPureSil) {
    ctx.fillStyle = postHi;
    ctx.fillRect(postLeft, cellY + boardH, 1, postH);
  }
  ctx.fillStyle = postCol;
  ctx.fillRect(centerX - Math.max(3, postW), cellY + sh - 3, Math.max(6, postW * 2), 3);

  // Flat front sign panel
  ctx.fillStyle = bgCol;
  ctx.fillRect(frontX, cellY, frontW, boardH);

  // Crisp neon border
  ctx.fillStyle = neonCol;
  ctx.fillRect(frontX, cellY, frontW, 1);
  ctx.fillRect(frontX, cellY + boardH - 1, frontW, 1);
  ctx.fillRect(frontX, cellY, 1, boardH);
  ctx.fillRect(frontX + frontW - 1, cellY, 1, boardH);

  // Big Japanese chevron arrow
  const padX = Math.max(2, Math.round(frontW * 0.16));
  const padY = Math.max(3, Math.round(boardH * 0.18));
  const thick = Math.max(2, Math.round(frontW * 0.28));
  const cy = cellY + Math.round(boardH * 0.5);

  ctx.beginPath();
  if (!isLeftArrow) {
    const tipX = frontX + frontW - padX;
    const baseOuterX = frontX + padX;
    ctx.moveTo(baseOuterX, cellY + padY);
    ctx.lineTo(baseOuterX + thick, cellY + padY);
    ctx.lineTo(tipX, cy);
    ctx.lineTo(baseOuterX + thick, cellY + boardH - padY);
    ctx.lineTo(baseOuterX, cellY + boardH - padY);
    ctx.lineTo(tipX - thick, cy);
  } else {
    const tipX = frontX + padX;
    const baseOuterX = frontX + frontW - padX;
    ctx.moveTo(baseOuterX, cellY + padY);
    ctx.lineTo(baseOuterX - thick, cellY + padY);
    ctx.lineTo(tipX, cy);
    ctx.lineTo(baseOuterX - thick, cellY + boardH - padY);
    ctx.lineTo(baseOuterX, cellY + boardH - padY);
    ctx.lineTo(tipX + thick, cy);
  }
  ctx.closePath();
  ctx.fill();
}

function bakeSign(
  ctx: AtlasCtx,
  cellX: number,
  cellY: number,
  sw: number,
  sh: number,
  variant: number,
  isLeftOfRoad: boolean,
  fogT: number,
  silCol: string,
  accCol: string,
): void {
  const col = (hex: string, accent = false) => resolveColor(hex, fogT, silCol, accCol, accent);
  const isPureSil = fogT >= 1;
  const v = ((variant % 3) + 3) % 3;

  const postCol = col('#4a3e6b');
  const postDark = col('#26203a');
  const postHi = col('#7c6fa6');
  const redFace = col('#e63946', true);
  const greenFace = col('#006b47', true);
  const yellowFace = col('#ffcc00', true);
  const whiteCol = col('#ffffff', true);
  const darkInk = col('#080414');
  const navyInk = col('#0b1d3a');

  const depthPx = Math.max(2, Math.round(sw * 0.1));
  const frontW = sw - depthPx;
  const cx = cellX + (isLeftOfRoad ? Math.round(frontW * 0.5) : depthPx + Math.round(frontW * 0.5));
  const depthShift = isLeftOfRoad ? depthPx : -depthPx;

  // 3D galvanized steel post + footing
  const postW = Math.max(3, Math.round(sw * 0.1));
  const postTop = cellY + Math.round(sh * 0.25);
  ctx.fillStyle = postCol;
  ctx.fillRect(cx - Math.floor(postW * 0.5), postTop, postW, cellY + sh - postTop);
  if (!isPureSil) {
    ctx.fillStyle = postHi;
    ctx.fillRect(cx - Math.floor(postW * 0.5), postTop, 1, cellY + sh - postTop);
  }
  ctx.fillStyle = postDark;
  ctx.fillRect(cx - postW, cellY + sh - 3, postW * 2, 3);

  if (v === 0) {
    // Speed Limit 80 circular disc + lower subplate
    const diam = frontW;
    const r = Math.floor(diam * 0.5);
    const signCY = cellY + r;

    // 3D metallic backing rim
    ctx.fillStyle = postDark;
    ctx.beginPath();
    ctx.arc(cx + depthShift, signCY + 1, r, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = redFace;
    ctx.beginPath();
    ctx.arc(cx, signCY, r, 0, Math.PI * 2);
    ctx.fill();

    const innerR = Math.max(3, Math.round(r * 0.7));
    ctx.fillStyle = whiteCol;
    ctx.beginPath();
    ctx.arc(cx, signCY, innerR, 0, Math.PI * 2);
    ctx.fill();

    if (!isPureSil) {
      ctx.fillStyle = navyInk;
      const numH = Math.max(7, Math.round(diam * 0.4));
      const numW = Math.max(4, Math.round(diam * 0.2));
      const numTopY = signCY - Math.floor(numH * 0.5);
      ctx.fillRect(cx - numW - 1, numTopY, numW, numH);
      ctx.fillRect(cx + 1, numTopY, numW, numH);
      ctx.fillStyle = whiteCol;
      const holeW = Math.max(1, numW - 2);
      const midY = numTopY + Math.floor(numH * 0.5);
      // Inner holes for "8"
      ctx.fillRect(cx - numW, numTopY + 2, holeW, Math.max(1, midY - numTopY - 3));
      ctx.fillRect(cx - numW, midY + 1, holeW, Math.max(1, numTopY + numH - midY - 3));
      // Inner hole for "0" (keeps crisp top and bottom bars)
      ctx.fillRect(cx + 2, numTopY + 2, holeW, Math.max(2, numH - 4));
    }

    const subW = Math.max(8, Math.round(diam * 0.78));
    const subH = Math.max(5, Math.round(diam * 0.34));
    const subX = cx - Math.floor(subW * 0.5);
    const subY = signCY + r + 2;
    ctx.fillStyle = postDark;
    ctx.fillRect(subX + depthShift, subY + 1, subW, subH);
    ctx.fillStyle = whiteCol;
    ctx.fillRect(subX, subY, subW, subH);
    if (!isPureSil) {
      ctx.fillStyle = navyInk;
      ctx.fillRect(subX + 2, subY + Math.floor(subH * 0.35), Math.max(2, subW - 4), 2);
    }
  } else if (v === 1) {
    // Shuto Expressway Green Exit Sign
    const signW = frontW;
    const signH = Math.max(14, Math.round(sh * 0.34));
    const signLeft = isLeftOfRoad ? cellX : cellX + depthPx;
    const signTop = cellY + 2;

    ctx.fillStyle = postDark;
    ctx.fillRect(signLeft + depthShift, signTop + 1, signW, signH);

    ctx.fillStyle = greenFace;
    ctx.fillRect(signLeft, signTop, signW, signH);

    ctx.fillStyle = whiteCol;
    ctx.fillRect(signLeft, signTop, signW, 1);
    ctx.fillRect(signLeft, signTop + signH - 1, signW, 1);
    ctx.fillRect(signLeft, signTop, 1, signH);
    ctx.fillRect(signLeft + signW - 1, signTop, 1, signH);

    if (!isPureSil) {
      const shieldW = Math.max(5, Math.round(signW * 0.28));
      const shieldH = Math.max(5, Math.round(signH * 0.42));
      ctx.fillRect(signLeft + 3, signTop + 3, shieldW, shieldH);
      ctx.fillStyle = greenFace;
      ctx.fillRect(signLeft + 4, signTop + 4, Math.max(1, shieldW - 2), Math.max(1, shieldH - 2));

      ctx.fillStyle = whiteCol;
      const textX = signLeft + shieldW + 6;
      const textW = Math.max(4, signLeft + signW - textX - 3);
      ctx.fillRect(textX, signTop + 4, textW, 2);
      ctx.fillRect(textX, signTop + 8, Math.round(textW * 0.72), 2);

      const arrowY = signTop + Math.round(signH * 0.58);
      const arrowX = isLeftOfRoad ? signLeft + 4 : signLeft + signW - 7;
      ctx.fillRect(arrowX, arrowY, 2, Math.max(3, Math.round(signH * 0.28)));
      ctx.fillRect(arrowX - (isLeftOfRoad ? 0 : 2), arrowY, 4, 2);
    }
  } else {
    // Curve Hazard Yellow Diamond
    const diam = frontW;
    const r = Math.floor(diam * 0.5);
    const signCY = cellY + r;

    ctx.fillStyle = postDark;
    ctx.beginPath();
    ctx.moveTo(cx + depthShift, signCY - r);
    ctx.lineTo(cx + depthShift + r, signCY);
    ctx.lineTo(cx + depthShift, signCY + r);
    ctx.lineTo(cx + depthShift - r, signCY);
    ctx.closePath();
    ctx.fill();

    ctx.fillStyle = darkInk;
    ctx.beginPath();
    ctx.moveTo(cx, signCY - r);
    ctx.lineTo(cx + r, signCY);
    ctx.lineTo(cx, signCY + r);
    ctx.lineTo(cx - r, signCY);
    ctx.closePath();
    ctx.fill();

    const ir = Math.max(3, r - 2);
    ctx.fillStyle = yellowFace;
    ctx.beginPath();
    ctx.moveTo(cx, signCY - ir);
    ctx.lineTo(cx + ir, signCY);
    ctx.lineTo(cx, signCY + ir);
    ctx.lineTo(cx - ir, signCY);
    ctx.closePath();
    ctx.fill();

    if (!isPureSil) {
      ctx.fillStyle = darkInk;
      const turnDir = isLeftOfRoad ? 1 : -1;
      const stemW = Math.max(2, Math.round(diam * 0.14));
      const stemX = Math.round(cx - turnDir * diam * 0.08 - stemW * 0.5);
      const stemTopY = Math.round(signCY - r * 0.26);
      const stemBotY = Math.round(signCY + r * 0.45);
      ctx.fillRect(stemX, stemTopY, stemW, Math.max(3, stemBotY - stemTopY));

      const bendW = Math.max(3, Math.round(r * 0.42));
      const bendX = turnDir > 0 ? stemX : stemX + stemW - bendW;
      ctx.fillRect(bendX, stemTopY, bendW, stemW);

      const headBaseX = turnDir > 0 ? bendX + bendW - 1 : bendX + 1;
      const headTipX = headBaseX + turnDir * Math.max(3, Math.round(r * 0.34));
      const headCY = stemTopY + Math.round(stemW * 0.5);
      const headHH = Math.max(2, Math.round(r * 0.22));
      ctx.beginPath();
      ctx.moveTo(headBaseX, headCY - headHH);
      ctx.lineTo(headTipX, headCY);
      ctx.lineTo(headBaseX, headCY + headHH);
      ctx.closePath();
      ctx.fill();
    }
  }
}

function bakePhonebooth(
  ctx: AtlasCtx,
  cellX: number,
  cellY: number,
  sw: number,
  sh: number,
  isLeftOfRoad: boolean,
  fogT: number,
  silCol: string,
  accCol: string,
): void {
  const col = (hex: string, accent = false) => resolveColor(hex, fogT, silCol, accCol, accent);
  const isPureSil = fogT >= 1;
  const layout = computePrismLayout(cellX, cellY, sw, sh, 2, 0.28, isLeftOfRoad);
  const bodyH = layout.baseY - layout.topY;

  const frameFront = col('#1e2336');
  const frameSide = col('#101321');
  const roofCap = col('#2f3754');
  const headerCyan = col('#00f5d4', true);
  const glassTint = fogT >= 0.5 ? col('#07524c', true) : col('#0c3e45');
  const phoneGreen = col('#00c48c', true);
  const ceilingGlow = col('#fff6cc', true);

  // Receding glass & frame side panel
  ctx.fillStyle = frameSide;
  fillQuad(
    ctx,
    layout.cornerX,
    layout.topY,
    layout.sideOuterX,
    layout.backTopY,
    layout.sideOuterX,
    layout.backBaseY,
    layout.cornerX,
    layout.baseY,
  );
  ctx.fillStyle = glassTint;
  drawRecedingSideBand(ctx, layout, 0.18, 0.82, layout.topY + 6, layout.baseY - 4);

  // Front booth frame
  ctx.fillStyle = frameFront;
  ctx.fillRect(layout.frontLeft, layout.topY, layout.frontW, bodyH);

  // Beveled roof cap + glowing cyan TEL header
  const headerH = Math.max(3, Math.round(bodyH * 0.08));
  ctx.fillStyle = roofCap;
  ctx.fillRect(layout.frontLeft - 1, layout.topY - 1, layout.frontW + 2, 3);
  ctx.fillStyle = headerCyan;
  ctx.fillRect(layout.frontLeft + 2, layout.topY + 2, Math.max(4, layout.frontW - 4), headerH);

  // Front window + interior payphone
  const padX = Math.max(2, Math.round(layout.frontW * 0.14));
  const glassX = layout.frontLeft + padX;
  const glassY = layout.topY + headerH + 4;
  const glassW = Math.max(4, layout.frontW - padX * 2);
  const glassH = Math.max(10, Math.round(bodyH * 0.72));
  ctx.fillStyle = glassTint;
  ctx.fillRect(glassX, glassY, glassW, glassH);

  if (!isPureSil) {
    ctx.fillStyle = ceilingGlow;
    ctx.fillRect(glassX + 2, glassY + 1, Math.max(2, glassW - 4), 2);
    const shelfY = glassY + Math.round(glassH * 0.58);
    ctx.fillStyle = frameSide;
    ctx.fillRect(glassX, shelfY, glassW, 2);

    const pW = Math.max(3, Math.round(glassW * 0.55));
    const pH = Math.max(4, Math.round(glassH * 0.28));
    ctx.fillStyle = phoneGreen;
    ctx.fillRect(glassX + Math.round((glassW - pW) * 0.5), shelfY - pH, pW, pH);
  }
}

function bakeBusStop(
  ctx: AtlasCtx,
  cellX: number,
  cellY: number,
  sw: number,
  sh: number,
  variant: number,
  isLeftOfRoad: boolean,
  fogT: number,
  silCol: string,
  accCol: string,
): void {
  const col = (hex: string, accent = false) => resolveColor(hex, fogT, silCol, accCol, accent);
  const isPureSil = fogT >= 1;
  const neonTrim = col(variant % 2 === 0 ? '#ff007f' : '#00f5d4', true);
  const roofTop = col('#2b2144');
  const roofSoffit = col('#151024');
  const postCol = col('#181429');
  const glassCol = fogT >= 0.5 ? col('#07524c', true) : col('#0c3b47');
  const benchBlue = col('#0077b6', true);
  const discCyan = col('#00f5d4', true);
  const boardWarm = col('#fff4cc', true);

  // Reserve outer road-side ~18% for the bus-stop sign pole; remaining ~82% is 3/4 shelter prism
  const poleZoneW = Math.max(10, Math.round(sw * 0.18));
  const shelterW = sw - poleZoneW;
  const shelterX = isLeftOfRoad ? cellX + poleZoneW : cellX;
  const layout = computePrismLayout(shelterX, cellY, shelterW, sh, 2, 0.24, isLeftOfRoad);
  const bodyH = layout.baseY - layout.topY;

  // Back & receding side windbreak panels
  ctx.fillStyle = roofSoffit;
  fillQuad(
    ctx,
    layout.cornerX,
    layout.topY + 4,
    layout.sideOuterX,
    layout.backTopY + 4,
    layout.sideOuterX,
    layout.backBaseY,
    layout.cornerX,
    layout.baseY,
  );
  ctx.fillStyle = glassCol;
  drawRecedingSideBand(ctx, layout, 0.14, 0.86, layout.topY + 7, layout.baseY - 4);
  ctx.fillRect(layout.frontLeft + 4, layout.topY + 6, Math.max(6, layout.frontW - 8), Math.round(bodyH * 0.72));

  // Shelter structural steel pillars + interior bench
  const postW = Math.max(2, Math.round(shelterW * 0.06));
  ctx.fillStyle = postCol;
  ctx.fillRect(layout.frontLeft + 2, layout.topY + 4, postW, bodyH - 4);
  ctx.fillRect(layout.frontOuterX - postW - 2, layout.topY + 4, postW, bodyH - 4);

  const benchY = layout.baseY - Math.round(bodyH * 0.34);
  ctx.fillStyle = benchBlue;
  ctx.fillRect(layout.frontLeft + 6, benchY, Math.max(6, layout.frontW - 12), Math.max(3, Math.round(bodyH * 0.08)));
  if (!isPureSil) {
    ctx.fillStyle = postCol;
    ctx.fillRect(layout.frontLeft + 8, benchY + 3, 2, layout.baseY - benchY - 3);
    ctx.fillRect(layout.frontOuterX - 10, benchY + 3, 2, layout.baseY - benchY - 3);
  }

  // 3D cantilevered roof fascia + soffit + neon trim
  const roofH = Math.max(5, Math.round(bodyH * 0.11));
  ctx.fillStyle = roofSoffit;
  drawRecedingSideBand(ctx, layout, 0, 1, layout.topY, layout.topY + roofH);
  ctx.fillStyle = roofTop;
  ctx.fillRect(layout.frontLeft, layout.topY, layout.frontW, roofH);
  ctx.fillStyle = neonTrim;
  ctx.fillRect(layout.frontLeft, layout.topY + roofH - 2, layout.frontW, 2);

  // Roadside bus-stop timetable pole on the road-facing edge
  const poleX = isLeftOfRoad ? cellX + Math.round(poleZoneW * 0.5) : cellX + sw - Math.round(poleZoneW * 0.5);
  const poleTop = cellY + Math.round(sh * 0.08);
  ctx.fillStyle = postCol;
  ctx.fillRect(poleX - 1, poleTop, 3, cellY + sh - poleTop);

  const discR = Math.max(4, Math.round(poleZoneW * 0.38));
  ctx.fillStyle = discCyan;
  ctx.beginPath();
  ctx.arc(poleX, poleTop, discR, 0, Math.PI * 2);
  ctx.fill();

  const boardW = Math.max(5, Math.round(poleZoneW * 0.66));
  const boardH = Math.max(8, Math.round(sh * 0.28));
  ctx.fillStyle = boardWarm;
  ctx.fillRect(poleX - Math.floor(boardW * 0.5), cellY + Math.round(sh * 0.36), boardW, boardH);
  if (!isPureSil) {
    ctx.fillStyle = postCol;
    ctx.fillRect(poleX - Math.floor(boardW * 0.5) + 1, cellY + Math.round(sh * 0.36) + 2, Math.max(2, boardW - 2), 1);
    ctx.fillRect(poleX - Math.floor(boardW * 0.5) + 1, cellY + Math.round(sh * 0.36) + 5, Math.max(2, boardW - 2), 1);
  }
}

function bakeKiosk(
  ctx: AtlasCtx,
  cellX: number,
  cellY: number,
  sw: number,
  sh: number,
  variant: number,
  isLeftOfRoad: boolean,
  fogT: number,
  silCol: string,
  accCol: string,
): void {
  const col = (hex: string, accent = false) => resolveColor(hex, fogT, silCol, accCol, accent);
  const isPureSil = fogT >= 1;
  const v = ((variant % 3) + 3) % 3;

  const bodyFront = col(v === 1 ? '#1f1438' : '#160d29');
  const bodySide = col('#0b0617');
  const trimCol = col('#322254');
  const awnCol = col(v === 0 ? '#ff007f' : v === 1 ? '#00bbf9' : '#ffaa00', true);
  const awnShade = col(v === 0 ? '#9e0050' : v === 1 ? '#007099' : '#996600', true);
  const whiteCol = col('#ffffff', true);
  const winGlow = col('#fff4cc', true);
  const headerRed = col('#ff0055', true);
  const itemPink = col('#ff2a6d', true);
  const itemCyan = col('#05d9e8', true);

  const layout = computePrismLayout(cellX, cellY, sw, sh, Math.round(sh * 0.14), 0.26, isLeftOfRoad);
  const bodyH = layout.baseY - layout.topY;

  // Extruded kiosk body (side wall + front counter face)
  ctx.fillStyle = bodySide;
  fillQuad(
    ctx,
    layout.cornerX,
    layout.topY,
    layout.sideOuterX,
    layout.backTopY,
    layout.sideOuterX,
    layout.backBaseY,
    layout.cornerX,
    layout.baseY,
  );
  ctx.fillStyle = bodyFront;
  ctx.fillRect(layout.frontLeft, layout.topY, layout.frontW, bodyH);

  // Side-wall vending/poster accent
  if (!isPureSil) {
    ctx.fillStyle = trimCol;
    drawRecedingSideBand(ctx, layout, 0.22, 0.78, layout.topY + Math.round(bodyH * 0.34), layout.baseY - 6);
  }

  // Rooftop neon header sign with 3D backing
  const signW = Math.round(layout.frontW * 0.82);
  const signH = Math.max(6, Math.round(sh * 0.12));
  const signX = layout.frontLeft + Math.round((layout.frontW - signW) * 0.5);
  const signY = layout.topY - signH;
  ctx.fillStyle = bodySide;
  ctx.fillRect(signX + (isLeftOfRoad ? 3 : -3), signY + 1, signW, signH);
  ctx.fillStyle = headerRed;
  ctx.fillRect(signX, signY, signW, signH);
  if (!isPureSil) {
    ctx.fillStyle = whiteCol;
    ctx.fillRect(signX + 3, signY + 2, Math.max(3, signW - 6), Math.max(2, signH - 4));
  }

  // Front illuminated counter window + stocked shelves
  const winPad = Math.max(4, Math.round(layout.frontW * 0.1));
  const winX = layout.frontLeft + winPad;
  const winW = Math.max(8, layout.frontW - winPad * 2);
  const winY = layout.topY + Math.round(bodyH * 0.26);
  const winH = Math.max(8, Math.round(bodyH * 0.4));
  ctx.fillStyle = winGlow;
  ctx.fillRect(winX, winY, winW, winH);

  if (!isPureSil) {
    const counterH = Math.max(4, Math.round(winH * 0.3));
    ctx.fillStyle = trimCol;
    ctx.fillRect(winX - 2, winY + winH - counterH, winW + 4, counterH);
    ctx.fillStyle = itemPink;
    ctx.fillRect(winX + 3, winY + winH - counterH - 5, Math.max(3, Math.round(winW * 0.24)), 5);
    ctx.fillStyle = itemCyan;
    ctx.fillRect(winX + Math.round(winW * 0.45), winY + winH - counterH - 4, Math.max(3, Math.round(winW * 0.24)), 4);
  }

  // 3D projecting striped awning + receding side soffit
  const awY = layout.topY + Math.round(bodyH * 0.06);
  const awH = Math.max(7, Math.round(bodyH * 0.2));
  const awLeft = Math.max(cellX, layout.frontLeft - 2);
  const awW = Math.min(sw - (awLeft - cellX), layout.frontW + 4);
  ctx.fillStyle = awnShade;
  drawRecedingSideBand(ctx, layout, 0, 0.9, awY, awY + awH);
  ctx.fillStyle = awnCol;
  ctx.fillRect(awLeft, awY, awW, awH);
  if (!isPureSil) {
    ctx.fillStyle = whiteCol;
    const stripeW = Math.max(3, Math.round(awW * 0.12));
    for (let sx = awLeft; sx < awLeft + awW - stripeW; sx += stripeW * 2) {
      ctx.fillRect(sx, awY, stripeW, awH);
    }
  }
}

function bakeBillboard(
  ctx: AtlasCtx,
  cellX: number,
  cellY: number,
  sw: number,
  sh: number,
  variant: number,
  _isLeftOfRoad: boolean,
  fogT: number,
  silCol: string,
  accCol: string,
): void {
  const col = (hex: string, accent = false) => resolveColor(hex, fogT, silCol, accCol, accent);
  const isPureSil = fogT >= 1;
  const v = ((variant % 3) + 3) % 3;

  const frameCol = col('#1a0f2b');
  const steelCol = col('#3d3358');
  const faceCol = col(v === 0 ? '#ff2a6d' : v === 1 ? '#05d9e8' : '#ffd319', true);
  const floodWarm = col('#fff3b0', true);

  const boardW = sw;
  const frontX = cellX;
  const topReserve = Math.max(4, Math.round(sh * 0.07));
  const boardH = Math.round(sh * 0.45);
  const boardTop = cellY + topReserve;
  const legH = sh - topReserve - boardH;
  const legW = Math.max(3, Math.round(sw * 0.06));
  const boardCenterX = frontX + Math.round(boardW * 0.5);

  // Twin steel legs + cross-brace + footings
  const lLegX = boardCenterX - Math.round(boardW * 0.3) - Math.floor(legW * 0.5);
  const rLegX = boardCenterX + Math.round(boardW * 0.3) - Math.floor(legW * 0.5);
  ctx.fillStyle = frameCol;
  ctx.fillRect(lLegX, boardTop + boardH, legW, legH);
  ctx.fillRect(rLegX, boardTop + boardH, legW, legH);
  ctx.fillStyle = steelCol;
  ctx.fillRect(lLegX, cellY + sh - Math.round(legH * 0.55), rLegX - lLegX + legW, 2);
  ctx.fillRect(lLegX - 2, cellY + sh - 3, legW + 4, 3);
  ctx.fillRect(rLegX - 2, cellY + sh - 3, legW + 4, 3);

  // Catwalk ledge
  ctx.fillStyle = steelCol;
  ctx.fillRect(frontX - 1, boardTop + boardH, boardW + 2, 3);

  // Twin top floodlights
  ctx.fillStyle = floodWarm;
  ctx.fillRect(boardCenterX - Math.round(boardW * 0.28), boardTop - 3, 5, 3);
  ctx.fillRect(boardCenterX + Math.round(boardW * 0.22), boardTop - 3, 5, 3);

  // Main billboard cabinet + colorful face
  ctx.fillStyle = frameCol;
  ctx.fillRect(frontX, boardTop, boardW, boardH);
  const pad = Math.max(3, Math.round(boardW * 0.04));
  const ix = frontX + pad;
  const iy = boardTop + pad;
  const iw = Math.max(8, boardW - pad * 2);
  const ih = Math.max(6, boardH - pad * 2);
  ctx.fillStyle = faceCol;
  ctx.fillRect(ix, iy, iw, ih);

  if (!isPureSil) {
    if (v === 0) {
      // Melon Soda Cup
      const cupW = Math.max(6, Math.round(iw * 0.22));
      const cupH = Math.max(8, Math.round(ih * 0.72));
      const cupX = ix + Math.round(iw * 0.1);
      const cupY = iy + Math.round((ih - cupH) * 0.5);
      ctx.fillStyle = col('#00f59b', true);
      ctx.fillRect(cupX, cupY, cupW, cupH);
      ctx.fillStyle = col('#fff6d6', true);
      ctx.fillRect(cupX, cupY, cupW, Math.max(2, Math.round(cupH * 0.28)));
      ctx.fillStyle = frameCol;
      for (let i = 1; i <= 3; i++) {
        ctx.fillRect(cupX + cupW + 4, iy + Math.round(ih * (0.2 + i * 0.18)), Math.round(iw * 0.48), 3);
      }
    } else if (v === 1) {
      // Cassette EQ Bars
      const eq = [0.45, 0.8, 0.6, 0.9, 0.5];
      ctx.fillStyle = frameCol;
      const barW = Math.max(4, Math.floor((iw * 0.7) / eq.length) - 2);
      for (let b = 0; b < eq.length; b++) {
        const bh = Math.max(4, Math.round(ih * eq[b]!));
        const bx = ix + Math.round(iw * 0.15) + b * (barW + 3);
        ctx.fillRect(bx, iy + ih - bh, barW, bh);
      }
    } else {
      // Wangan Turbo Sun
      const sunS = Math.max(8, Math.round(ih * 0.65));
      ctx.fillStyle = col('#ff2a6d', true);
      ctx.fillRect(ix + Math.round(iw * 0.12), iy + Math.round((ih - sunS) * 0.5), sunS, sunS);
      ctx.fillStyle = frameCol;
      for (let i = 1; i <= 3; i++) {
        ctx.fillRect(ix, iy + Math.round(ih * (0.3 + i * 0.17)), iw, Math.max(2, i));
      }
    }
  }
}

function bakeVMS(
  ctx: AtlasCtx,
  cellX: number,
  cellY: number,
  sw: number,
  sh: number,
  variant: number,
  isLeftOfRoad: boolean,
  fogT: number,
  silCol: string,
  accCol: string,
): void {
  const col = (hex: string, accent = false) => resolveColor(hex, fogT, silCol, accCol, accent);
  const isPureSil = fogT >= 1;
  const v = ((variant % 4) + 4) % 4;

  const steelCol = col('#26203a');
  const sideCol = col('#382f54');
  const frameCol = col('#160b29');
  const darkScreen = col('#220b08');
  const amberFace = col('#ffaa00', true);
  const brightAmber = col('#ffe066', true);

  const depthW = Math.max(6, Math.round(sw * 0.1));
  const frontW = sw - depthW;
  const frontX = isLeftOfRoad ? cellX : cellX + depthW;
  const sideX = isLeftOfRoad ? cellX + frontW : cellX;
  const topReserve = Math.max(4, Math.round(sh * 0.06));
  const cabH = Math.round(sh * 0.39);
  const cabTop = cellY + topReserve;
  const legH = sh - topReserve - cabH;
  const legW = Math.max(4, Math.round(sw * 0.05));
  const cabCX = frontX + Math.round(frontW * 0.5);

  // Twin inset support columns + footings
  const lLegX = cabCX - Math.round(frontW * 0.28) - Math.floor(legW * 0.5);
  const rLegX = cabCX + Math.round(frontW * 0.28) - Math.floor(legW * 0.5);
  ctx.fillStyle = steelCol;
  ctx.fillRect(lLegX, cabTop + cabH, legW, legH);
  ctx.fillRect(rLegX, cabTop + cabH, legW, legH);
  ctx.fillRect(lLegX - 2, cellY + sh - 3, legW + 4, 3);
  ctx.fillRect(rLegX - 2, cellY + sh - 3, legW + 4, 3);

  // 3D extruded LED cabinet side wall
  ctx.fillStyle = sideCol;
  fillQuad(
    ctx,
    isLeftOfRoad ? sideX : frontX,
    cabTop,
    isLeftOfRoad ? sideX + depthW : sideX,
    cabTop + 4,
    isLeftOfRoad ? sideX + depthW : sideX,
    cabTop + cabH - 3,
    isLeftOfRoad ? sideX : frontX,
    cabTop + cabH,
  );

  // Outer casing + sun hood visor
  ctx.fillStyle = frameCol;
  ctx.fillRect(frontX, cabTop, frontW, cabH);
  ctx.fillStyle = sideCol;
  ctx.fillRect(frontX, cabTop, frontW, 2);

  // Beacon base sockets on top corners (animated dots stamped at runtime)
  ctx.fillStyle = steelCol;
  ctx.fillRect(frontX + 4, cabTop - 3, 5, 3);
  ctx.fillRect(frontX + frontW - 9, cabTop - 3, 5, 3);

  // Recessed LED screen
  const pad = Math.max(4, Math.round(frontW * 0.045));
  const ix = frontX + pad;
  const iy = cabTop + pad;
  const iw = Math.max(10, frontW - pad * 2);
  const ih = Math.max(8, cabH - pad * 2);
  ctx.fillStyle = darkScreen;
  ctx.fillRect(ix, iy, iw, ih);

  // Amber LED matrix glyphs
  const textH = Math.max(4, Math.round(ih * 0.32));
  const line1Y = iy + Math.round(ih * 0.16);
  const line2Y = iy + Math.round(ih * 0.56);
  ctx.fillStyle = amberFace;

  if (v === 0 && !isPureSil) {
    // Crisp 5x5 pixel bitmap font for "P R O V A"
    const glyphs: readonly (readonly string[])[] = [
      ['11110', '10001', '11110', '10000', '10000'], // P
      ['11110', '10001', '11110', '10010', '10001'], // R
      ['01110', '10001', '10001', '10001', '01110'], // O
      ['10001', '10001', '10001', '01010', '00100'], // V
      ['01110', '10001', '11111', '10001', '10001'], // A
    ];
    const px = Math.max(1, Math.min(2, Math.floor(textH / 5)));
    const charW = 5 * px;
    const charGap = Math.max(2, px + 1);
    const totalW = glyphs.length * charW + (glyphs.length - 1) * charGap;
    const startX = ix + Math.round((iw - totalW) * 0.5);
    const glyphY = iy + Math.round((ih * 0.5 - 5 * px) * 0.5) + 1;

    ctx.fillStyle = amberFace;
    for (let g = 0; g < glyphs.length; g++) {
      const rows = glyphs[g]!;
      const gx = startX + g * (charW + charGap);
      for (let r = 0; r < 5; r++) {
        const row = rows[r]!;
        for (let c = 0; c < 5; c++) {
          if (row[c] === '1') {
            ctx.fillRect(gx + c * px, glyphY + r * px, px, px);
          }
        }
      }
    }

    ctx.fillStyle = brightAmber;
    const barW = Math.round(iw * 0.65);
    ctx.fillRect(ix + Math.round((iw - barW) * 0.5), line2Y, barW, textH);
  } else {
    const w1 = v === 1 ? 0.74 : v === 2 ? 0.8 : 0.66;
    const w2 = v === 1 ? 0.5 : v === 2 ? 0.6 : 0.82;
    ctx.fillRect(ix + 4, line1Y, Math.round(iw * w1), textH);
    ctx.fillStyle = brightAmber;
    ctx.fillRect(ix + 4, line2Y, Math.round(iw * w2), textH);
  }
}

function bakeBench(
  ctx: AtlasCtx,
  cellX: number,
  cellY: number,
  sw: number,
  sh: number,
  variant: number,
  isLeftOfRoad: boolean,
  fogT: number,
  silCol: string,
  accCol: string,
): void {
  const col = (hex: string, accent = false) => resolveColor(hex, fogT, silCol, accCol, accent);
  const v = ((variant % 3) + 3) % 3;
  const slatCol = col(v === 1 ? '#0077b6' : v === 2 ? '#2a9d8f' : '#8d5b4c', true);
  const slatShade = col(v === 1 ? '#004e7a' : v === 2 ? '#1a665d' : '#59382f', true);
  const legCol = col('#161224');

  const depthX = Math.max(4, Math.round(sw * 0.16));
  const frontW = sw - depthX;
  const frontX = isLeftOfRoad ? cellX : cellX + depthX;
  const sideShift = isLeftOfRoad ? depthX : -depthX;

  // Cast-iron back/front leg frames
  const legW = Math.max(2, Math.round(frontW * 0.08));
  ctx.fillStyle = legCol;
  ctx.fillRect(frontX + 2 + sideShift, cellY + 2, legW, sh - 3);
  ctx.fillRect(frontX + frontW - legW - 2 + sideShift, cellY + 2, legW, sh - 3);
  ctx.fillRect(frontX + 2, cellY + Math.round(sh * 0.45), legW, Math.round(sh * 0.55));
  ctx.fillRect(frontX + frontW - legW - 2, cellY + Math.round(sh * 0.45), legW, Math.round(sh * 0.55));

  // Extruded seat plane
  const seatY = cellY + Math.round(sh * 0.52);
  const seatH = Math.max(3, Math.round(sh * 0.18));
  ctx.fillStyle = slatShade;
  fillQuad(
    ctx,
    frontX,
    seatY,
    frontX + sideShift,
    seatY - 3,
    frontX + frontW + sideShift,
    seatY - 3,
    frontX + frontW,
    seatY,
  );
  ctx.fillStyle = slatCol;
  ctx.fillRect(frontX, seatY, frontW, seatH);

  // Backrest slats (shifted slightly toward back depth)
  const backX = frontX + Math.round(sideShift * 0.65);
  const backH = Math.max(4, Math.round(sh * 0.3));
  ctx.fillStyle = slatShade;
  ctx.fillRect(backX + (isLeftOfRoad ? 2 : -2), cellY + 1, frontW, backH);
  ctx.fillStyle = slatCol;
  ctx.fillRect(backX, cellY, frontW, backH);
}

function bakeCanopy(
  ctx: AtlasCtx,
  cellX: number,
  cellY: number,
  sw: number,
  sh: number,
  variant: number,
  isLeftOfRoad: boolean,
  fogT: number,
  silCol: string,
  accCol: string,
): void {
  const col = (hex: string, accent = false) => resolveColor(hex, fogT, silCol, accCol, accent);
  const isPureSil = fogT >= 1;
  const v = ((variant % 3) + 3) % 3;

  const roofCol = col('#2b2144');
  const soffitCol = col('#161026');
  const postCol = col('#181326');
  const neonCol = col(v === 0 ? '#00f5d4' : v === 1 ? '#ff007f' : '#ffd166', true);
  const lightCol = col('#fff4cc', true);

  const depthW = Math.max(8, Math.round(sw * 0.1));
  const frontW = sw - depthW;
  const frontX = isLeftOfRoad ? cellX : cellX + depthW;
  const sideX = isLeftOfRoad ? cellX + frontW : cellX;
  const roofH = Math.max(9, Math.round(sh * 0.19));
  const soffitDrop = Math.max(4, Math.round(roofH * 0.45));

  // 3 structural steel columns with footings
  const postW = Math.max(3, Math.round(frontW * 0.035));
  ctx.fillStyle = postCol;
  const postPositions = [0.09, 0.5, 0.91];
  for (const frac of postPositions) {
    const px = frontX + Math.round(frontW * frac) - Math.floor(postW * 0.5);
    ctx.fillRect(px, cellY + roofH, postW, sh - roofH);
    ctx.fillRect(px - 1, cellY + sh - 3, postW + 2, 3);
  }

  // 3D roof underside soffit + receding depth flank
  ctx.fillStyle = soffitCol;
  fillQuad(
    ctx,
    isLeftOfRoad ? sideX : frontX,
    cellY,
    isLeftOfRoad ? sideX + depthW : sideX,
    cellY + soffitDrop,
    isLeftOfRoad ? sideX + depthW : sideX,
    cellY + roofH + soffitDrop,
    isLeftOfRoad ? sideX : frontX,
    cellY + roofH,
  );
  fillQuad(
    ctx,
    frontX,
    cellY + roofH,
    frontX + frontW,
    cellY + roofH,
    frontX + frontW + (isLeftOfRoad ? depthW : -depthW),
    cellY + roofH + soffitDrop,
    frontX + (isLeftOfRoad ? depthW : -depthW),
    cellY + roofH + soffitDrop,
  );

  // Front fascia + neon cornice + recessed under-canopy light
  ctx.fillStyle = roofCol;
  ctx.fillRect(frontX, cellY, frontW, roofH);
  ctx.fillStyle = neonCol;
  ctx.fillRect(frontX, cellY + 2, frontW, Math.max(3, Math.round(roofH * 0.34)));

  if (!isPureSil) {
    ctx.fillStyle = lightCol;
    ctx.fillRect(frontX + Math.round(frontW * 0.14), cellY + roofH + 1, Math.round(frontW * 0.72), 2);
  }
}

// ---------------------------------------------------------------------------
// 4B Shelf-Packed Atlas Builder & Lookup
// ---------------------------------------------------------------------------
interface FurnitureSlot {
  readonly kind: FurniturePropKind;
  readonly variant: number;
  readonly worldWidth: number;
  readonly worldHeight: number;
  readonly anchorXForSide: (isLeftOfRoad: boolean) => number;
}

const FURNITURE_SLOTS: readonly FurnitureSlot[] = [
  { kind: 'lamp', variant: 0, ...FURNITURE_PROP_DIMS.lamp, anchorXForSide: (l) => (l ? 0.14 : 0.86) },
  { kind: 'chevron', variant: 0, ...FURNITURE_PROP_DIMS.chevron, anchorXForSide: () => 0.5 },
  { kind: 'chevron', variant: 1, ...FURNITURE_PROP_DIMS.chevron, anchorXForSide: () => 0.5 },
  { kind: 'chevron', variant: 2, ...FURNITURE_PROP_DIMS.chevron, anchorXForSide: () => 0.5 },
  { kind: 'chevron', variant: 3, ...FURNITURE_PROP_DIMS.chevron, anchorXForSide: () => 0.5 },
  { kind: 'sign', variant: 0, ...SIGN_VARIANT_DIMS[0], anchorXForSide: () => 0.5 },
  { kind: 'sign', variant: 1, ...SIGN_VARIANT_DIMS[1], anchorXForSide: () => 0.5 },
  { kind: 'sign', variant: 2, ...SIGN_VARIANT_DIMS[2], anchorXForSide: () => 0.5 },
  { kind: 'phonebooth', variant: 0, ...FURNITURE_PROP_DIMS.phonebooth, anchorXForSide: () => 0.5 },
  { kind: 'bus-stop', variant: 0, ...FURNITURE_PROP_DIMS['bus-stop'], anchorXForSide: () => 0.5 },
  { kind: 'bus-stop', variant: 1, ...FURNITURE_PROP_DIMS['bus-stop'], anchorXForSide: () => 0.5 },
  { kind: 'kiosk', variant: 0, ...FURNITURE_PROP_DIMS.kiosk, anchorXForSide: () => 0.5 },
  { kind: 'kiosk', variant: 1, ...FURNITURE_PROP_DIMS.kiosk, anchorXForSide: () => 0.5 },
  { kind: 'kiosk', variant: 2, ...FURNITURE_PROP_DIMS.kiosk, anchorXForSide: () => 0.5 },
  { kind: 'billboard', variant: 0, ...FURNITURE_PROP_DIMS.billboard, anchorXForSide: () => 0.5 },
  { kind: 'billboard', variant: 1, ...FURNITURE_PROP_DIMS.billboard, anchorXForSide: () => 0.5 },
  { kind: 'billboard', variant: 2, ...FURNITURE_PROP_DIMS.billboard, anchorXForSide: () => 0.5 },
  { kind: 'vms', variant: 0, ...FURNITURE_PROP_DIMS.vms, anchorXForSide: () => 0.5 },
  { kind: 'vms', variant: 1, ...FURNITURE_PROP_DIMS.vms, anchorXForSide: () => 0.5 },
  { kind: 'vms', variant: 2, ...FURNITURE_PROP_DIMS.vms, anchorXForSide: () => 0.5 },
  { kind: 'vms', variant: 3, ...FURNITURE_PROP_DIMS.vms, anchorXForSide: () => 0.5 },
  { kind: 'bench', variant: 0, ...FURNITURE_PROP_DIMS.bench, anchorXForSide: () => 0.5 },
  { kind: 'bench', variant: 1, ...FURNITURE_PROP_DIMS.bench, anchorXForSide: () => 0.5 },
  { kind: 'bench', variant: 2, ...FURNITURE_PROP_DIMS.bench, anchorXForSide: () => 0.5 },
  { kind: 'canopy', variant: 0, ...FURNITURE_PROP_DIMS.canopy, anchorXForSide: () => 0.5 },
  { kind: 'canopy', variant: 1, ...FURNITURE_PROP_DIMS.canopy, anchorXForSide: () => 0.5 },
  { kind: 'canopy', variant: 2, ...FURNITURE_PROP_DIMS.canopy, anchorXForSide: () => 0.5 },
] as const;

function furnitureKey(
  kind: FurniturePropKind,
  variant: number,
  sideIdx: number,
  fogBand: PropFogBand,
): string {
  return `${kind}|${variant}|${sideIdx}|${fogBand}`;
}

function bakeFurnitureSlot(
  ctx: AtlasCtx,
  slot: FurnitureSlot,
  sx: number,
  sy: number,
  sw: number,
  sh: number,
  isLeftOfRoad: boolean,
  fogT: number,
  silCol: string,
  accCol: string,
): void {
  switch (slot.kind) {
    case 'lamp':
      bakeLamp(ctx, sx, sy, sw, sh, isLeftOfRoad, fogT, silCol, accCol);
      break;
    case 'chevron':
      bakeChevron(ctx, sx, sy, sw, sh, slot.variant, isLeftOfRoad, fogT, silCol, accCol);
      break;
    case 'sign':
      bakeSign(ctx, sx, sy, sw, sh, slot.variant, isLeftOfRoad, fogT, silCol, accCol);
      break;
    case 'phonebooth':
      bakePhonebooth(ctx, sx, sy, sw, sh, isLeftOfRoad, fogT, silCol, accCol);
      break;
    case 'bus-stop':
      bakeBusStop(ctx, sx, sy, sw, sh, slot.variant, isLeftOfRoad, fogT, silCol, accCol);
      break;
    case 'kiosk':
      bakeKiosk(ctx, sx, sy, sw, sh, slot.variant, isLeftOfRoad, fogT, silCol, accCol);
      break;
    case 'billboard':
      bakeBillboard(ctx, sx, sy, sw, sh, slot.variant, isLeftOfRoad, fogT, silCol, accCol);
      break;
    case 'vms':
      bakeVMS(ctx, sx, sy, sw, sh, slot.variant, isLeftOfRoad, fogT, silCol, accCol);
      break;
    case 'bench':
      bakeBench(ctx, sx, sy, sw, sh, slot.variant, isLeftOfRoad, fogT, silCol, accCol);
      break;
    case 'canopy':
      bakeCanopy(ctx, sx, sy, sw, sh, slot.variant, isLeftOfRoad, fogT, silCol, accCol);
      break;
  }
}

function buildFurnitureAtlas(
  silhouetteColor: string,
  accentColor: string,
): Readonly<Record<string, PropSpriteFrame>> | null {
  const atlasW = 1280;
  interface PlacedItem {
    readonly key: string;
    readonly slot: FurnitureSlot;
    readonly sideIdx: number;
    readonly fogBand: PropFogBand;
    readonly sx: number;
    readonly sy: number;
    readonly sw: number;
    readonly sh: number;
  }

  const placed: PlacedItem[] = [];
  let cx = CELL_PAD;
  let cy = CELL_PAD;
  let rowH = 0;

  for (const slot of FURNITURE_SLOTS) {
    const sw = Math.max(12, Math.round(slot.worldWidth * BAKE_PPU));
    const sh = Math.max(14, Math.round(slot.worldHeight * BAKE_PPU));
    for (let sideIdx = 0; sideIdx < 2; sideIdx++) {
      for (let fb = 0; fb < 3; fb++) {
        const fogBand = fb as PropFogBand;
        if (cx + sw + CELL_PAD > atlasW) {
          cx = CELL_PAD;
          cy += rowH + CELL_PAD * 2;
          rowH = 0;
        }
        placed.push({
          key: furnitureKey(slot.kind, slot.variant, sideIdx, fogBand),
          slot,
          sideIdx,
          fogBand,
          sx: cx,
          sy: cy,
          sw,
          sh,
        });
        cx += sw + CELL_PAD * 2;
        if (sh > rowH) rowH = sh;
      }
    }
  }

  const atlasH = cy + rowH + CELL_PAD * 2;
  const atlas = createOffscreenAtlasCanvas(atlasW, atlasH);
  if (!atlas) return null;

  const ctx = atlas.getContext('2d') as AtlasCtx | null;
  if (!ctx) return null;
  if ('imageSmoothingEnabled' in ctx) {
    ctx.imageSmoothingEnabled = false;
  }

  const lookup: Record<string, PropSpriteFrame> = {};
  for (const item of placed) {
    const isLeftOfRoad = item.sideIdx === 0;
    bakeFurnitureSlot(
      ctx,
      item.slot,
      item.sx,
      item.sy,
      item.sw,
      item.sh,
      isLeftOfRoad,
      FOG_BAND_T[item.fogBand]!,
      silhouetteColor,
      accentColor,
    );
    lookup[item.key] = {
      atlas,
      sx: item.sx,
      sy: item.sy,
      sw: item.sw,
      sh: item.sh,
      worldWidth: item.slot.worldWidth,
      worldHeight: item.slot.worldHeight,
      anchorX: item.slot.anchorXForSide(isLeftOfRoad),
      anchorY: 1,
    };
  }

  return lookup;
}

function getOrBakeFurnitureFrames(
  silhouetteColor: string,
  accentColor: string,
): Readonly<Record<string, PropSpriteFrame>> | null {
  const key = `${silhouetteColor}|${accentColor}`;
  const frames = furnitureAtlasCache.get(key);
  if (frames) return frames;

  const built = buildFurnitureAtlas(silhouetteColor, accentColor);
  if (!built) return null;

  if (furnitureAtlasCache.size >= MAX_ATLAS_CACHE_ENTRIES) {
    const oldest = furnitureAtlasCache.keys().next().value;
    if (oldest !== undefined) furnitureAtlasCache.delete(oldest);
  }
  furnitureAtlasCache.set(key, built);
  return built;
}

const FURNITURE_VARIANT_COUNTS: Readonly<Record<FurniturePropKind, number>> = {
  lamp: 1,
  chevron: 4,
  sign: 3,
  phonebooth: 1,
  'bus-stop': 2,
  kiosk: 3,
  billboard: 3,
  vms: 4,
  bench: 3,
  canopy: 3,
};

/**
 * Returns the pre-baked pseudo-3D furniture/signage sprite frame, or `null` in Node/Vitest.
 */
export function getFurnitureSprite(
  kind: FurniturePropKind,
  variant: number,
  side: number,
  fogBand: PropFogBand,
  silhouetteColor: string,
  accentColor: string,
): PropSpriteFrame | null {
  const frames = getOrBakeFurnitureFrames(silhouetteColor, accentColor);
  if (!frames) return null;
  const mod = FURNITURE_VARIANT_COUNTS[kind];
  const v = ((variant % mod) + mod) % mod;
  const sideIdx = side < 0 ? 0 : 1;
  return frames[furnitureKey(kind, v, sideIdx, fogBand)] ?? null;
}

/** Pre-bakes both prop atlases for the given atmosphere palette during startup warmup. */
export function warmupPropAtlas(silhouetteColor: string, accentColor: string): boolean {
  const b = getOrBakeBuildingFrames(silhouetteColor, accentColor) !== null;
  const f = getOrBakeFurnitureFrames(silhouetteColor, accentColor) !== null;
  return b && f;
}
