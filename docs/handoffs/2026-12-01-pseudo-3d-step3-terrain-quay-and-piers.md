# Handoff: Pseudo-3D Overhaul v2 — Step 3 (Coherent 3D Terrain, Banchina Quay & Bridge/Viaduct Piers)

- **Status:** `Open` (Blocked on Step 1 `1280×720` `>= 60 s` baseline)
- **Date:** `2026-12-01`
- **Target Branch:** `feat/pseudo-3d-v2`
- **Area:** Pseudo-3D ground geometry, coastal/bay topology, harbor `banchina`, bridge piers, viaduct ramps
- **Affected Source Files:**
  - `src/road/RoadSegment.ts`
  - `src/road/SongBlueprint.ts`
  - `src/road/SongRoadGenerator.ts`
  - `src/road/HorizonAssembler.ts`
  - `src/road/palette.ts`
  - `src/road/RoadRenderer.ts`
  - Tests: `src/road/RoadRenderer.test.ts`, `src/road/BiomeCoherence.test.ts`, `src/road/SongRoadGenerator.test.ts`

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
