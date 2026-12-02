# Baseline: Pseudo-3D Overhaul v2 — Step 1 (`1280×720`, `>= 60 s`, Console Closed)

- **Captured At:** `2026-12-01T21:23:23Z`
- **Branch / Commit:** `feat/pseudo-3d-v2` (unmodified engine/rendering relative to `develop` `2862780` + `?gallery` dev route only)
- **Viewport & Mode:** `1280×720` (`deviceScaleFactor: 1`), Chromium (`--headless=new --enable-webgl --ignore-gpu-blocklist`), DevTools/Dev Console closed, `?autostart&autopilot&track=<slug>`
- **Measurement Protocol:** `3 s` post-load warmup, `window.__MAYONAKA_DIAG__.resetBenchmark()`, `62 s` uninterrupted driving, followed by `window.__MAYONAKA_DIAG__.getFullReport()` and `syncGpuProbe` per-subsystem isolation (`8 s` all-enabled, `5 s` per subsystem disabled).

---

## 1. Uninterrupted `62 s` Session Baselines

| Metric | `city_night` (`SUI UZI - City Night Shadows`) | `barbarian` (`東京Barbarian`) |
| --- | --- | --- |
| BPM / Total Bars | `133.995` / `139` (reached bar `39`) | `126.995` / `114` (reached bar `36`) |
| Stage Palette | `MAYONAKA BAY` | `MAYONAKA BAY` |
| Duration / Frames | `62 s` / `3715` frames | `62 s` / `3719` frames |
| `session.avgFps` | **`60`** | **`60`** |
| `session.minFps` | **`54`** | **`60`** |
| `session.pct60Fps` | **`100%`** | **`100%`** |
| `session.avgFrameMs` | `16.68 ms` | `16.67 ms` |
| `session.p95FrameMs` | **`16.8 ms`** | **`17.0 ms`** |
| `session.maxFrameMs` | **`66.7 ms`** | **`17.4 ms`** |
| `session.droppedFrames` | `1` | `0` |
| Histogram (`60 / 45-59 / 30-44 / <30`) | `3714 / 0 / 0 / 1` | `3719 / 0 / 0 / 0` |
| Latest Frame JS (`sim / render / gap`) | `0.24 / 1.35 / 15.1 ms` | `0.10 / 1.08 / 15.5 ms` |

### Sections & Heaviest Bars (`62 s` Window)

- **`city_night` Sections:** `drop` (`38` bars, `3715` frames, `avgFps: 60`, `avgFrameMs: 16.68 ms`, `maxFrameMs: 66.7 ms`, `avgProps: 42.7`).
- **`city_night` Heaviest Bar:** Bar `14` (`drop`, `90` frames, `avgFps: 58.1`, `avgFrameMs: 17.22 ms`, `maxFrameMs: 66.7 ms`, `avgProps: 29.8`); next bars `2..12` all averaged `60` FPS (`16.67 ms`, `maxFrameMs: 16.8..17.6 ms`, peak `avgProps: 85.8` on bar `4`).
- **`barbarian` Sections:**
  - `intro`: `3` bars, `147` frames, `avgFps: 60`, `avgFrameMs: 16.67 ms`, `maxFrameMs: 17.0 ms`, `avgProps: 56.0`
  - `drop`: `32` bars, `3572` frames, `avgFps: 60`, `avgFrameMs: 16.67 ms`, `maxFrameMs: 17.4 ms`, `avgProps: 44.7`
- **`barbarian` Heaviest Bars:** All recorded bars `2..14` sustained `60` FPS (`avgFrameMs: 16.67 ms`, `maxFrameMs: 16.8..17.2 ms`, peak `avgProps: 96.5` on bar `11`).

---

## 2. `syncGpuProbe` Per-Subsystem Breakdown

Each probe ran with `syncGpuProbe: true` (synchronous GPU Canvas flush between `Background`, `RoadRenderer`, and `Car/FX`).

### `city_night`

| Isolation Config | `avgFps` | `avgFrameMs` | `p95FrameMs` | `pct60Fps` | `bgRenderMs` | `roadRenderMs` | `roadSlicesMs` | `roadPropsMs` | `roadTrafficMs` | `carOverlayMs` | `compositorGapMs` |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `all_enabled_sync` (`8 s`) | `45.3` | `22.07` | `33.4` | `70.4%` | `13.55` | `1.43` | `0.26` | `0.30` | `0.05` | `0.13` | `3.2` |
| `renderBg: false` (`5 s`) | `60.0` | `16.67` | `16.9` | `100%` | `0.27` | `1.48` | `0.20` | `0.41` | `0.04` | `0.09` | `14.7` |
| `renderRoad: false` (`5 s`) | `60.0` | `16.67` | `16.8` | `100%` | `8.11` | `0.02` | `0.20` | `0.41` | `0.04` | `0.19` | `8.2` |
| `renderProps: false` (`5 s`) | `60.0` | `16.67` | `16.8` | `100%` | `7.47` | `1.11` | `0.35` | `0.00` | `0.03` | `0.12` | `7.8` |
| `renderTraffic: false` (`5 s`) | `60.0` | `16.67` | `16.8` | `100%` | `7.88` | `1.30` | `0.33` | `0.21` | `0.00` | `0.07` | `7.3` |

### `barbarian`

| Isolation Config | `avgFps` | `avgFrameMs` | `p95FrameMs` | `pct60Fps` | `bgRenderMs` | `roadRenderMs` | `roadSlicesMs` | `roadPropsMs` | `roadTrafficMs` | `carOverlayMs` | `compositorGapMs` |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `all_enabled_sync` (`8 s`) | `60.0` | `16.67` | `16.8` | `100%` | `7.33` | `1.09` | `0.22` | `0.18` | `0.05` | `0.21` | `8.0` |
| `renderBg: false` (`5 s`) | `60.0` | `16.67` | `16.9` | `100%` | `0.22` | `1.51` | `0.33` | `0.23` | `0.07` | `0.23` | `14.4` |
| `renderRoad: false` (`5 s`) | `60.0` | `16.67` | `16.9` | `100%` | `7.65` | `0.02` | `0.33` | `0.23` | `0.07` | `0.24` | `8.5` |
| `renderProps: false` (`5 s`) | `60.0` | `16.67` | `16.8` | `100%` | `7.18` | `0.92` | `0.21` | `0.00` | `0.11` | `0.16` | `8.2` |
| `renderTraffic: false` (`5 s`) | `60.0` | `16.67` | `16.8` | `100%` | `7.68` | `1.00` | `0.25` | `0.17` | `0.00` | `0.18` | `7.6` |

---

## 3. Baseline Takeaways for Steps 2–4

1. **Both tracks currently sustain `60` FPS (`100%` `pct60Fps`)** over `62 s` at `1280×720` with the Dev Console closed.
2. **Deferred GPU cost is dominated by `Background` (`7.33–13.55 ms` under `syncGpuProbe`)**, while `RoadRenderer` total (`roadSlices + roadProps + roadTraffic`) is `0.92–1.51 ms` (`roadPropsMs` `0.17–0.41 ms`, `roadTrafficMs` `0.03–0.11 ms`).
3. **Current Vehicle Scale Disproportion Confirmed in `?gallery`:** At `playerPlanePpu = 0.2738`, `PlayerCar` renders at `72×46 px` while `KeiTruck` (`1050×1180` world units) renders at `287×323 px` (`3.99×` wider).
