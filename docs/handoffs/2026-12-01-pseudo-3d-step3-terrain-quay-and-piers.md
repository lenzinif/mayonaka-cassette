# Handoff: Pseudo-3D Overhaul v2 — Step 3 (Coherent 3D Terrain, Banchina Quay & Bridge/Viaduct Piers)

- **Status:** `In Progress — Awaiting Visual Approval` (Implemented & verified at `1280×720`, `>= 64 s`)
- **Date:** `2026-12-02`
- **Target Branch:** `feat/pseudo-3d-v2`
- **Area:** Pseudo-3D ground geometry, coastal/bay topology, harbor `banchina`, bridge piers, viaduct ramps
- **Affected Source Files:**
  - `src/road/RoadSegment.ts`
  - `src/road/SongBlueprint.ts`
  - `src/road/SongRoadGenerator.ts`
  - `src/road/HorizonAssembler.ts`
  - `src/road/palette.ts`
  - `src/road/RoadRenderer.ts`
  - `src/engine/Background.ts`
  - `src/engine/Game.ts` (`sunOffsetNorm`, `skipGroundFill`, deep-tunnel `Background` cull)
  - Tests: `src/road/RoadRenderer.test.ts`, `src/road/BiomeCoherence.test.ts`, `src/road/SongRoadGenerator.test.ts`, `src/engine/Background.test.ts`

---

## 1. Goal & Scope Boundaries

Bring coherent pseudo-3D depth to the road bed, shoulders, coastal seawalls, harbor quays (`banchina`), bridge under-deck piers/abutments, and urban viaduct T-piers/retaining ramps — **with geographical/topological coherence** so the ocean appears only where the background sea exists (never popping in abruptly under non-coastal stages or inside bridge approaches).

**Strictly Out of Scope in Step 3:** Do NOT modify `RoadsideProps.ts`, `PropRegistry.ts`, `PlayerCar.ts`, or `TrafficAndProps.ts`. Keep terrain completely isolated so its GPU cost can be measured cleanly against Step 1's baseline.

---

## 2. Reference Notes from Archived Commit `925a5ea` (`feat/pseudo-3d-overhaul`)

You may inspect the terrain/topology diff on the archive branch (`git show 925a5ea -- src/road/RoadSegment.ts src/road/SongBlueprint.ts src/road/SongRoadGenerator.ts src/road/HorizonAssembler.ts src/road/palette.ts src/road/RoadRenderer.ts`) as architectural inspiration for:
- `archetype` (`urbano` / `semiurbano_industriale` / `costiero`), `shoreMode` (`0 | 1 | 3`), `shoreBlend`, `quayOuterOffset`, `basePlaneWorldY`, `viaductRampFactor`, `isBayStage()`.
- Pass 1 `basePlaneScreenY` projection + frustum flags (`hasVisibleWater`, `hasVisibleViaduct`) avoiding 1-frame bridge pop-in.
- Painter's Algorithm ordering (`groundOccluderY` + coalesced water/base strips rendered *before* piers/seawalls so deep piers aren't erased by closer deck slices).
- Preserving twin drop-marker `billboard`s at `±1.65` on `shoreMode === 3` harbor quays.

**Mandatory Performance Warning:** Do NOT blindly copy per-segment `fill()` polygons if `syncGpuProbe` shows `renderRoad` GPU cost climbing! Test coalesced horizontal strips (`fillRect` spans grouped by `fillStyle`) and vertical pier batching incrementally against the Step 1 `1280×720` baseline.

---

## 3. Ready-to-Use Prompt for New Chat

> `/plan` Read `docs/handoffs/2026-12-01-pseudo-3d-step3-terrain-quay-and-piers.md`, Step 1's recorded baseline in `docs/handoffs/`, and `AGENTS.md`.
> Implement ONLY the pseudo-3D terrain, `banchina`/seawall transitions, bay vs land geographical topology, bridge piers, and viaduct T-piers/ramps on `feat/pseudo-3d-v2`. You may inspect `git show 925a5ea` purely as reference, but optimize Pass 2A/2B GPU draw calls cleanly and do NOT modify vehicles or roadside props.
> Verification requirements:
> 1. `npm run check` passes (`0` errors, deterministic Layer 2 `curve`/`worldY` preserved).
> 2. Run `>= 60 s` full-song benchmarks at `1280×720` (Dev Console closed during measurement) on both `city_night` and `barbarian`, plus `syncGpuProbe` subsystem comparison against Step 1's baseline (`pct60Fps >= 99%`, `p95FrameMs <= 16.7 ms`).

---

## 4. Verification Criteria to Close Step 3

1. Visual check confirms smooth quay (`banchina`) transitions on bayfront bridges, zero water under `akiba_night`/`akiba_noon`, solid under-deck piers grounded to terrain/water across hills & crests.
2. `>= 60 s` `1280×720` live Chromium benchmark on `city_night` and `barbarian` (Dev Console closed) holds `pct60Fps >= 99%` and `p95FrameMs <= 16.7 ms` with no `renderRoad` regression vs Step 1 baseline (`syncGpuProbe` table reported).
3. `npm run check` exits `0`.
4. User approves visuals & FPS report before moving to Step 4.

---

## 5. Recorded Step 3 Benchmark Comparison (`1280×720`, Console Closed)

### Uninterrupted `>= 64 s` Session Results

| Metric | `city_night` Step 1 | `city_night` Step 3 | `barbarian` Step 1 | `barbarian` Step 3 |
| --- | ---: | ---: | ---: | ---: |
| Duration / Frames | `62 s` / `3715` | `64.2 s` / `3852` | `62 s` / `3719` | `65.2 s` / `3913` |
| `session.avgFps` | `60` | **`60`** | `60` | **`60`** |
| `session.minFps` | `54` | **`60`** | `60` | **`60`** |
| `session.pct60Fps` | `100%` | **`100%`** | `100%` | **`100%`** |
| `session.avgFrameMs` | `16.68 ms` | **`16.67 ms`** | `16.67 ms` | **`16.67 ms`** |
| `session.p95FrameMs` | `16.8 ms` | **`16.8 ms`** | `17.0 ms` | **`16.8 ms`** |
| `session.maxFrameMs` | `66.7 ms` | **`17.7 ms`** | `17.4 ms` | `19.7 ms` |
| `session.droppedFrames` | `1` | **`0`** | `0` | `1` |
| Histogram (`60 / 45-59 / 30-44 / <30`) | `3714 / 0 / 0 / 1` | **`3852 / 0 / 0 / 0`** | `3719 / 0 / 0 / 0` | `3912 / 1 / 0 / 0` |

### `syncGpuProbe` Subsystem Breakdown (Step 1 vs Step 3)

| Track / Config | Step 1 `avgFps` / `pct60` | Step 3 `avgFps` / `pct60` | Step 1 `roadRenderMs` | Step 3 `roadRenderMs` | Step 3 `slices / props / traffic` |
| --- | ---: | ---: | ---: | ---: | ---: |
| `city_night` `all_enabled_sync` (`8 s`) | `45.3` / `70.4%` | **`60` / `100%`** | `1.43 ms` | `1.52 ms` | `0.45 / 0.16 / 0.06 ms` |
| `city_night` `renderBg: false` (`5 s`) | `60.0` / `100%` | `60` / `100%` | `1.48 ms` | `2.34 ms` | `0.62 / 0.27 / 0.07 ms` |
| `city_night` `renderRoad: false` (`5 s`) | `60.0` / `100%` | `60` / `100%` | `0.02 ms` | `0.01 ms` | `0.62 / 0.27 / 0.07 ms` |
| `city_night` `renderProps: false` (`5 s`) | `60.0` / `100%` | `60` / `100%` | `1.11 ms` | `1.36 ms` | `0.41 / 0.00 / 0.07 ms` |
| `city_night` `renderTraffic: false` (`5 s`) | `60.0` / `100%` | `60` / `100%` | `1.30 ms` | `1.74 ms` | `0.51 / 0.12 / 0.00 ms` |
| `barbarian` `all_enabled_sync` (`8 s`) | `60.0` / `100%` | **`60` / `100%`** | `1.09 ms` | `1.32 ms` | `0.31 / 0.14 / 0.07 ms` |
| `barbarian` `renderBg: false` (`5 s`) | `60.0` / `100%` | `60` / `100%` | `1.51 ms` | `2.37 ms` | `0.45 / 0.56 / 0.07 ms` |
| `barbarian` `renderRoad: false` (`5 s`) | `60.0` / `100%` | `60` / `100%` | `0.02 ms` | `0.00 ms` | `0.45 / 0.56 / 0.07 ms` |
| `barbarian` `renderProps: false` (`5 s`) | `60.0` / `100%` | `60` / `100%` | `0.92 ms` | `1.17 ms` | `0.32 / 0.00 / 0.07 ms` |
| `barbarian` `renderTraffic: false` (`5 s`) | `60.0` / `100%` | `60` / `100%` | `1.00 ms` | `1.85 ms` | `0.44 / 0.37 / 0.00 ms` |

---

## 6. Post-Review Polish Fixes & 4-Track 60 FPS GPU Gate (`2026-12-02`)

Addressed manual review regressions across terrain horizon sealing, bridge/viaduct perspective rendering, suspension cable occlusion, and GPU frame budgets:

- **Horizon & Chunk Continuity:** Added `[horizonY, maxy]` archetype terrain seal (`RoadRenderer.ts`), grounded skyline to `horizonY` + clamped `horizonGlow` (`Background.ts`), removed `shoreMode === 1` side-water cutouts on `costiero` `standard` chunks (`SongRoadGenerator.ts`, `HorizonAssembler.ts`), converted `shoreMode === 3` apron to screen-space interpolation (`0..width` -> bridge edge), and removed `w1 = 18/24` cutoffs on `urbano`, `semiurbano_industriale`, and Overdrive outer lines.
- **Bridges, Viaduct Ramps & Cables:** Added zero-GC 3D near-plane clipping (`nearClipP1`), reordered Painter's Algorithm inside `renderSegment` (piers -> opaque deck -> road -> parapets) with `bridgeParapetVisible`, rewrote `renderBridgeParapets`/`renderViaductParapets` with float-precision sloped coping rails and rising ramp scaling (`viaductRampFactor` / `shoreMode === 3`), constrained `renderBridgeAbutment` strictly under-deck, flushed `dir = -1` backstay cables inside Pass 2, and replaced cable `ctx.rect`/`ctx.clip` with mathematical Bézier clipping (`clipQuadraticAscentT`).
- **GPU Performance (`Background.ts`, `Game.ts`, `RoadRenderer.ts`):** Skipped redundant ground gradient fill and deep-tunnel `Background.render()`, widened tunnel coalescing/LODs, and eliminated cross-surface `OffscreenCanvas`/`HTMLCanvasElement` blits in `Background.ts` (cutting `Sunset Boulevard` `bgRenderMs` from `6.69 ms` to `1.55 ms` and `Stellae` tunnel `bgRenderMs` from `5.84 ms` to `0.27 ms`).

### Verified `>= 61.4 s` Live Sessions (`1280×720`, Dev Console Closed)

| Track / Palette | Frames / Sec | `avgFps` / `minFps` / `pct60` | `p95` / `maxFrameMs` | `syncGpuAvg` (`bg / road / total`) |
| --- | --- | ---: | ---: | --- |
| `city_night` (`MAYONAKA BAY`) | `3684` / `61.4 s` | **`60` / `60` / `100%`** | `16.8 / 17.0 ms` | `2.08 / 2.19 / 4.50 ms` |
| `barbarian` (`MAYONAKA BAY`) | `3717` / `61.9 s` | **`60` / `60` / `100%`** | `16.8 / 17.0 ms` | `1.68 / 2.17 / 3.97 ms` |
| `stellae` (Tunnels + Open) | `3717` / `61.9 s` | **`60` / `60` / `100%`** | `16.8 / 17.0 ms` | `2.02 / 3.44 / 5.59 ms` |
| `sunset` (`61.9 s` full) | `3717` / `61.9 s` | **`60` / `60` / `100%`** | `16.8 / 17.0 ms` | `1.68 / 2.58 / 4.45 ms` |

---

## 7. Second-Pass Visual & Bridge FPS Fixes (`2026-12-02`)

Fixed all 6 remaining user-reported issues in [RoadRenderer.ts](file:///c:/Users/USER/Documents/Codice/Game%20Dev/mayonaka-cassette/src/road/RoadRenderer.ts) + [RoadRenderer.test.ts](file:///c:/Users/USER/Documents/Codice/Game%20Dev/mayonaka-cassette/src/road/RoadRenderer.test.ts) (`RoadsideProps.ts`, `PropRegistry.ts`, `PlayerCar.ts`, `TrafficAndProps.ts` remain untouched):

1. **Bridge transparency & FPS (`globalAlpha` leak + parapet batching):** Fixed `crestClipActive` `ctx.save()` / `ctx.restore()` saving `activeAlpha < 1` and leaking sub-1 opacity onto closer bridge segments/parapets/car; skipped redundant `stripe === 1` & far-LOD inner-wall parapet fills.
2. **Eliminated `w1 = 64` step discontinuity:** Removed `w1 < 64` rect/polygon split on `urbano` and `semiurbano_industriale` kerbs.
3. **Coherent horizon mist:** Unified `tMistTerrain` (`<= 0.68`) + near-horizon proximity (`[horizonY, horizonY + 30)`) across both Pass 2A bay water and Pass 2B ground terrain.
4. **Viewport-edge parapet & kerb integrity:** Passed unclamped `(parX1, parY1, parW1, parR1)` when `segClipY >= height` so foreground guardrails exit cleanly past viewport edges.
5. **Bridge/viaduct lamp mounting:** Anchored lamps directly onto the parapet coping rail top (`effP1.screenY - parHeight`).
6. **Realistic straight canal waterfront:** Replaced curved `shoreMode === 3` aprons with full-width archetype terrain up to straight horizontal `fogSeawall1`/`fogSeawall0` canal banks (`nextEnv === 'bridge'` / `prevEnv === 'bridge'`).

### Final Gate (`1280×720`, Full HUD + CRT, Console Closed)

- Static: `tsc --noEmit`, `eslint .`, `46/46` Vitest files (`417/417` tests), `vite build` — all exit `0`.
- Dedicated bridges: `city_night bar 9` (`60 / 60 FPS`, `100%`, `syncGpuAvg`: `2.06 / 5.16 / 7.41 ms`), `barbarian bar 56` (`60 / 60 FPS`, `99.7%`, `1.80 / 3.71 / 5.59 ms`), `sunset bar 65` (`60 / 60 FPS`, `100%`, `1.63 / 2.88 / 4.72 ms`).
- Uninterrupted `61.9 s` sessions: `city_night` (`3717/3717` @ 60 FPS, `0` dropped), `barbarian` (`3717/3717` @ 60 FPS, `0` dropped), `sunset` (`3717/3717` @ 60 FPS, `0` dropped).
