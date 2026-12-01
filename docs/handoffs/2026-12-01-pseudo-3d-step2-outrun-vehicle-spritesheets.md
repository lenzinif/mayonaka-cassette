# Handoff: Pseudo-3D Overhaul v2 — Step 2 (OutRun `5 × 1` Vehicle PNG Spritesheets & Scale Calibration)

- **Status:** `Open` (Blocked on Step 1 `?gallery` showcase + user-supplied/generated PNG strips in `public/sprites/`)
- **Date:** `2026-12-01`
- **Target Branch:** `feat/pseudo-3d-v2`
- **Area:** Vehicles (`PlayerCar`, `kei-truck`, new `wangan-coupe`)
- **Affected Source Files:**
  - Assets: `public/sprites/player-city-turbo.png`, `public/sprites/traffic-kei-truck.png`, `public/sprites/traffic-wangan-coupe.png`
  - `src/core/AssetPreloader.ts` (manifest preloading for the 3 PNG vehicle sheets, with minimal procedural fallback per `AGENTS.md §4.4`)
  - `src/entities/PlayerCar.ts` (OutRun 5-state `CarSpriteFrame = -2 | -1 | 0 | 1 | 2` deadzoned selector, zero vertical pitch rows, zero `ctx.rotate()`)
  - `src/entities/TrafficAndProps.ts` (`TrafficVehicleKind = 'kei-truck' | 'wangan-coupe'`, 50/50 deterministic spawn, 5-angle perspective selector, exact world width calibration, `ctx.rotate()` only when `isKnocked`)
  - `src/road/RoadRenderer.ts` (traffic draw hook & perspective `viewYaw`)
  - Tests: `src/entities/PlayerCar.test.ts`, `src/entities/TrafficAndProps.test.ts`, `src/entities/ArtAndAtmosphere.test.ts`, `src/ui/GalleryShowcase.tsx` (render all 3 vehicles side-by-side at equal `z`)

---

## 1. Verified Lessons & Bugs from Archived `feat/pseudo-3d-overhaul` (`925a5ea`)

1. **Procedural `drawQuad` 3/4 car sprites looked distorted ("sgorbi"):** Extruding a flat side wall via `sin(yaw) * len` from a rear sprite cannot produce cohesive 3/4 wheel arches, pillars, hood taper, or lights. Real 16-bit OutRun-quality consistency requires **raster spritesheet PNGs** (e.g., 3D low-poly/voxel models rendered cleanly without antialiasing from 5 horizontal angles + palette pass).
2. **Traffic was 2×–2.5× oversized relative to `PlayerCar`:** `PlayerCar` drew at a fixed `72 px` width (`halfW = 36`) while traffic hardcoded `baseWorldW = 1220` (`wangan-coupe`) and `1050` (`kei-truck`). At the player plane's `ppu`, `1220 * ppu` far exceeded `72 px`.
3. **Unwanted vertical pitch row (`5 × 2`):** OutRun (1986) does not use awkward underside bars on uphill; keeping **strictly `5 × 1` horizontal yaw states** per vehicle matches OutRun aesthetics cleanly.

---

## 2. Target Specification

### A. Asset Format (`public/sprites/*.png`)
Three horizontal `5 × 1` strips (columns `0..4` = `-2` hard left, `-1` slight left, `0` straight rear, `+1` slight right, `+2` hard right; explicit non-mirrored frames to preserve asymmetric driver/Motocompo/exhaust):
- **Suggested authoring workflow (outside gameplay code):**
  1. Model or adapt CC0 low-poly/voxel meshes in **Blockbench**, **MagicaVoxel**, or **Blender** for Honda City Turbo II (+ stowed Motocompo), Kei Truck, and 80s JDM fastback (`wangan-coupe`).
  2. Render 5 fixed-resolution frames (e.g. `96×64` per cell -> `480×64` strip for player; `80×64` -> `400×64` for traffic, **anti-aliasing OFF**, transparent background) rotating only around the Y axis (`-28°`, `-14°`, `0°`, `+14°`, `+28°`).
  3. Pack into `5 × 1` strips in `public/sprites/` (optional quick Aseprite/Pixilart palette cleanup).

### B. Engine Integration & Mathematical Scale Calibration
- **Zero vertical pitch rows:** `CarSpriteFrame = -2 | -1 | 0 | 1 | 2`. Deadzone keeps straight driving rock-solid on `0`, normal cornering on `±1`, sharp turning/drifting on `±2`.
- **Zero `ctx.rotate()` during normal driving:** Blit with `ctx.imageSmoothingEnabled = false`; only use `ctx.rotate()` on knocked traffic (`isKnocked === true`). Keep subtle OutRun integer `1–2 px` vertical road vibration bounce + 2-frame wheel tread/spark & dynamic brake lamp bloom overlays.
- **Exact Traffic Width Calibration (`AGENTS.md §4.11`):**
  Compute `playerPlanePpu` mathematically at the player car's screen `z` (matching `RoadRenderer` camera depth & `ROAD_WIDTH = 2000`) so that at equal `z` with `PlayerCar`:
  - `kei-truck` renders at **`~0.95×` `PLAYER_DRAW_BASE_W` (`72 px`)**
  - `wangan-coupe` renders at **`~1.05×` `PLAYER_DRAW_BASE_W` (`72 px`)**
- **Distant Traffic LOD (`drawW < 14 px`):** Crisp `1–4 rect` fog-tinted silhouette scaling smoothly with `ppu` so distant cars never alias.
- **Greybox Fallback (`AGENTS.md §4.4`):** Keep compact clean vector/rect fallbacks when `HTMLImageElement` / `ImageBitmap` hasn't finished loading (and in headless Node Vitest).

---

## 3. Ready-to-Use Prompt for New Chat

*(Run after Step 1 `?gallery` is merged on `feat/pseudo-3d-v2` and PNG strips are placed in `public/sprites/`.)*

> Read `docs/handoffs/2026-12-01-pseudo-3d-step2-outrun-vehicle-spritesheets.md` and `AGENTS.md`.
> Integrate the `5 × 1` PNG vehicle spritesheets in `public/sprites/` (`player-city-turbo.png`, `traffic-kei-truck.png`, `traffic-wangan-coupe.png`) with `AssetPreloader`, 5 discrete yaw states (`-2..+2`), zero vertical pitch rows, zero `ctx.rotate()` in normal driving, and minimal `§4.4` greybox fallbacks.
> Calibrate traffic world widths mathematically from `PLAYER_DRAW_BASE_W / playerPlanePpu` (`kei-truck ~0.95×`, `wangan-coupe ~1.05×` PlayerCar at player `z`).
> Do not touch terrain or roadside props. Verify all 3 vehicles side-by-side at equal `z` across all 5 states in `?gallery`, run `npm run check`, and pause for my visual approval.

---

## 4. Verification Criteria to Close Step 2

1. Side-by-side inspection in `?gallery` confirms all 3 vehicles look coherent across `-2..+2` and traffic scale matches `0.95×` / `1.05×` PlayerCar width at equal `z`.
2. Headless fallback passes cleanly in Node tests with zero `ctx.rotate()` on normal driving.
3. `npm run check` exits `0`.
4. User visually approves `?gallery` screenshots before proceeding.
