# Handoff: Pseudo-3D Overhaul v2 — Step 4 (Pre-Baked Pseudo-3D Props in 3 Focused Sub-Sessions: 4A / 4B / 4C)

- **Status:** `Open` (Blocked on Step 1 `?gallery` + baseline)
- **Date:** `2026-12-01`
- **Target Branch:** `feat/pseudo-3d-v2`
- **Area:** Roadside props pseudo-3D rendering, unified scale hierarchy, and pre-baked atlas pipeline (`4A`, `4B`, `4C`)
- **Affected Source Files:**
  - New or refactored atlas builder: e.g. `src/road/PropAtlas.ts` (or pre-rendered `public/sprites/props/*.png` + `AssetPreloader.ts` minimal fallback per `AGENTS.md §4.4`)
  - `src/road/PropRegistry.ts` (authoritative `worldWidth`, `worldHeight`, `lateralHalfWidth`, horizon fade profiles)
  - `src/road/RoadsideProps.ts` (unified 1-blit runtime draw + compact `< 14 px` far silhouette)
  - `src/road/RoadRenderer.ts` (`PROP_REGISTRY[kind].worldWidth`-based horizontal culling & crest clipping; bridge cable anchors at `towerH = 9200` and pylon anchors at `h = 10200` MUST stay exact)
  - Tests: `src/road/RoadsideProps.test.ts`, `src/road/PropConsistency.test.ts`, `src/road/RenderingUniformity.test.ts`

---

## 1. Verified Lessons & Bugs from Archived `feat/pseudo-3d-overhaul` (`925a5ea`)

1. **Progressive per-subrect procedural LOD caused pop-in bugs and wasted GPU fill:**
   - In `925a5ea`, `building` variant 1 drew `fillSideWallWindowsBatched(...)` unconditionally *before* the front facade's `h < 76` / `detailFactor(h, 82, 130)` fade, causing side-wall windows to pop in at 100% brightness while the front was still blank.
   - Emitting 30–80 `fillRect`/`drawQuad` calls per close prop inside `Game.render()` drove unstable 40–60 FPS drops on full-screen runs.
2. **Pseudo-3D was inconsistent across prop types:**
   - Only `building` had a true extruded 3D prism; most props (`kiosk`, `phonebooth`, `bus-stop`, `billboard`, `sign`, `chevron`, `bench`, `torii`, `toro`) remained essentially flat rectangles with a `1–6 px` dark edge strip.
3. **Key architectural shift (OutRun / Super Scaler model):**
   - Stop drawing complex procedural props per frame and stop complex progressive multi-tier `blendDetail` loops.
   - Instead, **pre-bake crisp pseudo-3D prop sprites once at startup** into an `OffscreenCanvas` atlas (or load pre-rendered PNG sheets from `public/sprites/props/`), with left/right perspective orientation (`side = -1 | +1`, extruded side wall + roof plane + consistent directional lighting) and **at most 1 compact silhouette fallback (`< 14 px` wide)** for horizon distance so `1 ctx.drawImage()` draws an entire detailed 3D building/kiosk/lamp cleanly with zero pop-in mismatch between faces!

---

## 2. Canonical World-Unit Scale Hierarchy (`ROAD_WIDTH = 2000`, `4000u` 3-lane width ≈ `10.5 m`, `1 m ≈ 380u`)

Ensure `PROP_REGISTRY`, pre-baked sprite aspect ratios, and `RoadRenderer` culling share ONE exact height/width table (to be verified side-by-side against the PlayerCar in `?gallery`):

- **Tier 1 — Low Roadside Furniture (< 1.5× car height):**
  `bench` (`1150×620`), `shrub` (`1100×650` / `950×950`), `toro` (`680×1400`), `chevron` (`580×1450`), `phonebooth` (`760×1650`)
- **Tier 2 — Human/Street Structures & Signage:**
  `bus-stop` (`2200×2100`), `kiosk` (`2600×2300`), `canopy` (`4400×2500`), `sign` (`720–1250×2470–2600`), `billboard` (`2800×3000`)
- **Tier 3 — Trees & Expressway Infrastructure:**
  `street-tree` (`2200×3400`), `torii` (`3000×3800`), `vms` (`3400×3800`), `lamp` (`950×4400`, clearly towering above signs/chevrons/bus-stops/kiosks!), `pine` (`2300×4400`), `palm` (`2640×4600` trunk / `~5400` crown), `gantry` (`6800×4800`), `overpass` (`7400×6650`)
- **Tier 4 — Skyline & Monumental Landmarks:**
  `suspension-tower` (`5000×9200` — preserve `RoadRenderer.handleBridgeTowerCables` attachment!), `pylon` (`baseW 3400/3800 × 10200` — preserve `getPylonAttachmentPoints`!), `building` (3 architectures towering at `~8200–12200` within `lateralHalfWidth: 1.05`).

> **Note:** Check `RenderingUniformity.test.ts` road clearance (`keeps every generated non-overhead prop clear of the drivable road`) and `PropConsistency.test.ts` (`auditTrackProps`) after every batch. Also check `syncGpuProbe` carefully: per `AGENTS.md §5.4`, measure whether unified atlas `drawImage` improves `renderProps` GPU time (`pct60Fps >= 99%`, `p95FrameMs <= 16.7 ms`) vs Step 1 baseline.

---

## 3. Execute in 3 Separate Sessions (Never Combined!)

### Sub-Session 4A — Only `building` (3 Monumental Pseudo-3D Architectures)
- Bake true 3/4 extruded prism sprites (front + receding side facade + roof + rooftop details + directional lighting, left/right side orientations + far fog silhouette).
- Verify `?gallery` (`far / mid / near` 3-up view + lineup beside vehicles) -> `npm run check` -> `>= 60 s` `1280×720` benchmark on `city_night` & `barbarian` (`syncGpuProbe`). Wait for user visual approval.

### Sub-Session 4B — Roadside Furniture & Signage
- Scope: `lamp`, `chevron`, `sign`, `phonebooth`, `bus-stop`, `kiosk`, `billboard`, `vms`, `bench`, `canopy`.
- True 3D volume (depth flanks, soffits/roof caps, 3D posts/struts) baked cleanly into the prop atlas (preserving `billboard`/`vms`/`chevron` dynamic beat/LED overlays as 1–2 lightweight stamped rects on top of the baked sprite).
- Verify `?gallery` lineup beside vehicles (`far / mid / near`) -> `npm run check` -> `>= 60 s` `1280×720` benchmark (`syncGpuProbe`). Wait for user visual approval.

### Sub-Session 4C — Vegetation, Landmarks & Final Consistency Audit
- Scope: `palm`, `street-tree`, `pine`, `shrub`, `torii`, `toro`, `gantry`, `overpass` (plus verifying `suspension-tower` and `pylon` cable anchors remain exact).
- Add automated monotonic scale hierarchy test in `src/road/RoadsideProps.test.ts`.
- Full verification gate: `?gallery` full lineup + `npm run check` + `>= 60 s` `1280×720` benchmark on `city_night` & `barbarian` (`syncGpuProbe` report comparing final `renderTotal` vs Step 1 baseline).

---

## 4. Ready-to-Use Prompt Template (Copy & Fill `4A`, `4B`, or `4C`)

> Read `docs/handoffs/2026-12-01-pseudo-3d-step4-prebaked-pseudo-3d-props.md`, Step 1's baseline in `docs/handoffs/`, and `AGENTS.md`.
> We are on branch `feat/pseudo-3d-v2`. Implement **ONLY Sub-Session [4A / 4B / 4C]** using pre-baked sprites (`1 drawImage` per prop at mid/near range + compact `< 14 px` silhouette, zero complex per-subrect progressive `blendDetail` pop-in) and the canonical scale table.
> Mandatory verification before finishing:
> 1. Inspect the updated props in `?gallery` (`far / mid / near` beside vehicles) — share clean unobstructed screenshots of `?gallery` and stop for my visual review.
> 2. Run `npm run check` (`0` errors) AND a `>= 60 s` `1280×720` benchmark (Dev Console closed) on `city_night` & `barbarian` reporting `syncGpuProbe` vs the Step 1 baseline.
