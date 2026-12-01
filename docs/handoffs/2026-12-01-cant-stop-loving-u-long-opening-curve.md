# Handoff: "Cant Stop Loving U" Perceived Infinite Opening Curve

- **Status:** Open (Diagnosis Complete — Fix Pending)
- **Date:** 2026-12-01
- **Target Track:** `test-tracks/Cant_Stop_Loving_U_晴子赤木_KLICKAUD.mp3` (`110.35 BPM`, `150.024 s`, `68` bars)
- **Affected Modules:**
  - `src/audio/analysis.worker.ts`
  - `src/road/RoadChunks.ts`
  - `src/road/SongBlueprint.ts`
  - `src/road/HorizonAssembler.ts`
  - `src/core/AutopilotDriver.ts` (secondary amplifier under `?autopilot`)

---

## 1. Symptom

When playing `"Cant Stop Loving U"`, the track feels like an **infinite curve** right from the start line: the road bends continuously to the left with no visible straightaway ahead for over 20 seconds (even longer with `?autopilot` or slow shifting).

Note: There is **no mathematical infinite loop** — `HorizonAssembler`, `BeatClock`, and `Game` do advance through all `68` bars and reach the stage fork cleanly (`~146–148 s` in full simulation). The "infinite curve" sensation is caused by four compounding behaviors.

---

## 2. Verified Root Cause

1. **60-bar uninterrupted `groove` opening section (`src/audio/analysis.worker.ts`):**
   - `Cant_Stop_Loving_U` opens with a 1-bar pickup followed by immediate sustained groove (`firstDropSec = 2.7`, `meanEnergy = 0.747`), a filtered breakdown at bars `32..38` (`spectralSpans: [{ startBar: 32, endBar: 38, kind: 'lpf_muffled' }]`), and `phraseBars = [32, 40]`.
   - In `computeBarEnergyAndSections` (`lines 1369–1427`), `hasOrthogonalArticulation` (`lines 1373–1381`) evaluates `true` due to the `lpf_muffled` span and `>= 2` phrase bars, so the plateau-splitting loop leaves bars `0..59` as a single 60-bar block.
   - Phase 2 (`lines 1559–1566`) then converts `startBar === 0` (`!contrasting`) to `role: 'groove'`, yielding:
     `[{ startBar: 0, bars: 60, role: 'groove' }, { startBar: 60, bars: 4, role: 'breakdown' }, { startBar: 64, bars: 4, role: 'outro' }]`.
   - Among the 18 tracks in `test-tracks/`, this is the only track whose opening section is a multi-chunk `groove` plateau.

2. **`drop-wangan-double-apex-8` chosen as Chunk #0 (`src/road/SongBlueprint.ts` & `src/road/RoadChunks.ts`):**
   - Because `sections[0]` has `role: 'groove'` and `60 >= 8` bars, `compileSongBlueprint` (`SongBlueprint.ts:444`) rolls `chunkBars = 8`.
   - `getChunksForRole('groove')` includes `drop-wangan-double-apex-8` (`RoadChunks.ts:404-422`, `secondaryRoles: ['groove']`, `energyRange: [0.5, 1.0]`).
   - All 3 maneuvers of `drop-wangan-double-apex-8` (`2 + 3 + 3` bars) have the **same curve sign** and chain via `blendToNext: true` (`CURVE.EASY * 0.85` → `CURVE.MEDIUM * 0.95` → `CURVE.EASY * 0.6`), never returning to `0` across all 8 bars.
   - With `Cant_Stop_Loving_U`'s SHA-256 seed, `selectBlueprintChunk` selects:
     - **Chunk #0 (`bars 0..8`):** `drop-wangan-double-apex-8` (mirrored left: `-1.70 → -3.80 → -1.20`)
     - **Chunk #5 (`bars 24..32`):** `groove-neon-boulevard-8` (6 consecutive right-curve bars)
     - **Chunk #8 (`bars 44..52`):** `drop-wangan-double-apex-8` (right: `+1.70 → +3.80 → +1.20`)

3. **Slow BPM (`110.35`) × standing start × horizon prefill (`src/road/SongBlueprint.ts` & `src/road/HorizonAssembler.ts`):**
   - At `110.35 BPM` (`barDurationSec = 2.175 s`) and `referenceSpeed = 11040` (`12000 * 0.92`), `nominalSegmentsPerBar = 120` (`SongBlueprint.ts:364`).
   - Chunk #0 spans `960` segments (`921` consecutive same-sign curved segments from `bar 0.14` to `bar 7.81`) — nearly **3× `tuning.drawDistance` (`320` segments)**. The exit straight at bar `8` is completely beyond the visible horizon from `t = 0`.
   - `HorizonAssembler.resetAtBar(0)` (`HorizonAssembler.ts:413-416`) pre-fills `320 + 64 = 384` segments (`bars 0..3.2`) at `1.0×` length before the car moves. Accelerating from `0 km/h` through gears 1–6 (even with `autoShift = true`) takes **`22.1 s`** to clear Chunk #0.

4. **Secondary amplifier under `?autopilot` (`src/core/AutopilotDriver.ts`):**
   - `AutopilotDriver.computeControls` (`AutopilotDriver.ts:268-278`) triggers `isDrifting = true` whenever `|curve| > 1.7` (`perfect` mode).
   - Continuous `driftDecelRate` (`0.095`) plus downshifts hold the car around `~131 km/h` (gears 3–4) across `-1.95..-4.53`, keeping `roadBarIndex` at `5` even after ~18–20 seconds of driving (`stretch` saturating around `2.3–2.5×`).

---

## 3. Reproduction & Observed Evidence

- **Browser repro URL:** `/?autostart&autopilot&track=cant` (headless Chrome against Vite dev server):
  - `BeatMap`: `bpm: 110.35`, `durationSec: 150.024`, `firstBeatOffsetSec: 0.488`, `totalBars: 68`.
  - Materialized ring-buffer curve runs at `1.0×` (`HorizonAssembler`):
    - `segs 17..937` (`bar 0.14..7.81`): `921` consecutive segments with `curve < -0.15` (`drop-wangan-double-apex-8`)
    - `segs 3071..3817` (`bar 25.59..31.81`): `747` consecutive segments with `curve > 0.15` (`groove-neon-boulevard-8`)
    - `segs 5297..6218` (`bar 44.14..51.82`): `922` consecutive segments with `curve > 0.15` (`drop-wangan-double-apex-8`)
  - Live `?autostart&autopilot&track=cant` trace: after `18 s` of driving, car remained in `drop-wangan-double-apex-8` at `roadBar = 4`, `speedKmh = 131`, `gear = 3`, `curve = -3.78`.
- **Headless `Game` simulation (`autoShift = true`, `1/120 s` step):**
  - Chunk #0 (`drop-wangan-double-apex-8`) exited at `t = 22.1 s`; stage completed and looped cleanly at `t = 146.4 s`.

---

## 4. Candidate Fix Directions (For Next Owner)

Evaluate which combination best fits `docs/DESIGN.md` and driving feel:

1. **Opening chunk choreography guard (`SongBlueprint.ts` / `SongRoadGenerator.ts`):**
   - On Chunk #0 (starting from standstill, `bar 0`), exclude 8-bar single-direction continuous curves (or disallow `drop`-primary double-apex chunks like `drop-wangan-double-apex-8` at `bar === 0`) so the player always accelerates into a readable straight/gentle opener before sustained sweepers.
2. **Physical horizon / time cap on same-sign curve runs (`RoadChunks.ts` / `SongBlueprint.ts`):**
   - For low-BPM tracks where `nominalSegmentsPerBar` is high (`>= 112`), prefer 4-bar chunks or add a brief straight/S-transition inside `drop-wangan-double-apex-8` / `groove-neon-boulevard-8` so continuous same-sign curvature never exceeds ~`1.5–2× drawDistance` (`~480–640` segments).
3. **Section segmentation (`analysis.worker.ts`) — optional:**
   - Review whether an opening `60`-bar `groove` plateau with an internal `lpf_muffled` breakdown (`32..38`) should split into `groove -> breakdown -> drop` rather than keeping `32..59` tagged `groove`. (Verify against full 18-track corpus metrics in `src/audio/TrackAnalyzer.test.ts` before changing analyzer rules.)
4. **Autopilot drift deceleration (`AutopilotDriver.ts`):**
   - Avoid pinning autopilot at `~131 km/h` in sustained medium curves by scaling drift entry threshold / braking or avoiding unnecessary `isDrifting` on `|curve| < 2.5` when the car is still accelerating up through gears 2–4.

---

## 5. Verification Criteria

- `npm run check` (`eslint .`, `vitest run`, `tsc --noEmit && vite build`) passes cleanly.
- Corpus test (`src/audio/TrackAnalyzer.test.ts`) preserves or improves all M3a exit criteria.
- Live browser run on `/?autostart&autopilot&track=cant` (and manual drive from `0 km/h`) clears Chunk #0 smoothly with a visible horizon ahead and maintains 60 FPS telemetry (`AGENTS.md §5.6`).
