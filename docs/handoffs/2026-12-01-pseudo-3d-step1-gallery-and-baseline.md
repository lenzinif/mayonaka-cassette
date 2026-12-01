# Handoff: Pseudo-3D Overhaul v2 — Step 1 (`?gallery` Visual Gate + 60s Live FPS Baseline)

- **Status:** `Open`
- **Date:** `2026-12-01`
- **Target Branch:** `feat/pseudo-3d-v2` (branched cleanly off `develop` at `2862780`)
- **Area:** Dev visual showcase (`?gallery`) & real-browser performance baseline
- **Affected Source Files:**
  - `src/App.tsx` (query param routing for `?gallery` alongside `?analyze` / `?debug`)
  - New: `src/ui/GalleryShowcase.tsx` (dev-only metric gallery on a `640×360` pixelated canvas)
  - Read-only targets rendered inside the gallery: `src/entities/PlayerCar.ts` (`drawPlayerCar`), `src/entities/TrafficAndProps.ts` (`drawKeiTruck`), `src/road/RoadsideProps.ts` (`drawProp`), `src/road/PropRegistry.ts` (`ALL_PROP_KINDS`, `PROP_REGISTRY`), `src/road/palette.ts`

---

## 1. Goal / Symptom Addressed

On the earlier experimental branch `feat/pseudo-3d-overhaul` (archived at `925a5ea`), visual defects and performance regressions slipped through because:
1. Changes were judged only inside fast-moving gameplay screenshots partially obscured by the HUD, visor photos, and the `?debug` overlay.
2. Performance baselines were captured on short `14–18 s` intro snippets at `833×768` rather than full-song `>= 60 s` runs at `1280×720` with the Dev Console closed.

Step 1 establishes **both** the static side-by-side inspection tool (`?gallery`) and an exact empirical `develop` performance baseline **before** changing any rendering, terrain, vehicle, or prop code.

---

## 2. Requirements & Design Spec

### Part A — Dev Query Route `?gallery`
When `window.location.search` contains `gallery` (`?gallery`):
- Render a dedicated clean dev view in `src/App.tsx` (bypassing `MainMenu`, gameplay `HUD`, `AutopilotDriver`, and `CRTOverlay` by default so pixels are unobstructed).
- Mount a crisp `640×360` canvas (`image-rendering: pixelated`, scaled cleanly into the viewport) plus a minimal external control strip (outside the `640×360` canvas or toggleable with a key so screenshots of the canvas stay 100% clear):
  1. **Vehicles Tab (Equal `z` Comparison):**
     - Render `PlayerCar` and traffic vehicles side-by-side on the same ground baseline and **at the exact projected `ppu` of the player car's plane (`playerPlanePpu`)** so any width/height disproportion is immediately obvious in pixels.
     - Controls to step/cycle horizontal steering/yaw state (`-2, -1, 0, +1, +2`), braking toggle, and stage palette selector.
     - Draw subtle metric grid ticks (1m / car-width reference lines) toggleable on/off.
  2. **Props Tab (`far / mid / near` Comparison):**
     - Paginated or scrollable horizontal lineup of all 22 `PropKind`s (`ALL_PROP_KINDS`) standing on a common ground line, with a **real vehicle silhouette (`PlayerCar` / `kei-truck`) anchored right beside them** at the same `ppu` for instant human-scale comparison.
     - Preset distance selector buttons: `FAR (ppu = 0.006)`, `MID (ppu = 0.018)`, `NEAR (ppu = 0.035)`, plus `side (-1 / +1)`, `variant (0 / 1 / 2)`, `fogFactor (0..0.8)` slider, and a **3-tier side-by-side comparison mode** showing a single selected `PropKind` at `far / mid / near` simultaneously (to catch asymmetric LOD/pop-in bugs immediately).

### Part B — Empirical `develop` 60s+ Baseline (`1280×720`, Console Closed)
Run the unmodified `feat/pseudo-3d-v2` (identical to `develop`) in Chromium at viewport **`1280×720`** for **at least 60 continuous seconds** (or full song) with the **Dev Console closed during measurement**, on both:
1. `http://localhost:5173/?autostart&autopilot&track=city_night`
2. `http://localhost:5173/?autostart&autopilot&track=barbarian`

After each run completes, query `window.__MAYONAKA_DIAG__.getFullReport()` and capture a `syncGpuProbe` per-subsystem breakdown (`window.__MAYONAKA_DIAG__.setIsolation({ syncGpuProbe: true, ... })` toggling `renderBg`, `renderRoad`, `renderProps`, `renderTraffic`). Record the exact baseline numbers in `docs/handoffs/2026-12-01-pseudo-3d-v2-baseline.md` (or append directly into a dedicated Baseline section linked by Steps 3 and 4).

---

## 3. Ready-to-Use Prompt for New Chat

> Read `docs/handoffs/2026-12-01-pseudo-3d-step1-gallery-and-baseline.md` and `AGENTS.md`.
> We are on branch `feat/pseudo-3d-v2`. Implement ONLY Step 1 (`?gallery` dev showcase and the `>= 60 s` `1280×720` live performance baseline on `city_night` and `barbarian` with console closed + `syncGpuProbe` breakdown).
> Do not modify gameplay terrain, vehicle artwork, or prop artwork in this task. Do not use `/goal` — stop once `?gallery`, `npm run check`, and the baseline measurements are complete so I can inspect `?gallery` visually.

---

## 4. Verification Criteria to Close Step 1

1. `npm run check` (`eslint .`, `vitest run`, `tsc --noEmit && vite build`) exits `0` with zero React imports inside pure core folders.
2. Live Chromium baseline recorded for **`>= 60 s`** on both `city_night` and `barbarian` at `1280×720` (Dev Console closed during timed window) including `sessionAvgFps`, `sessionMinFps`, `pct60Fps`, `p95FrameMs`, `maxFrameMs`, and `syncGpuProbe` subsystem timings.
3. User inspects `http://localhost:5173/?gallery` and explicitly approves the gallery layout before starting Step 2 or Step 3.
