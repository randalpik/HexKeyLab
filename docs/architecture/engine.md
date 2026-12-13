# Audio engine — `@hkl/engine`

The sample playback library: voice lifecycle, loop scheduling, and segment crossfades. Host-injected and self-contained — owns no HKL app/state/MIDI/UI. Part of [the HexKeyLab architecture](../architecture.md).

## Package shape

`packages/engine/src/`:

- `samples-engine.ts` — voice lifecycle + loop/segment scheduling.
- `segmentLooper.ts` — single-voice multi-segment crossfade chain helper.

Depends **only** on `@hkl/shared`. The HKL app wires it up through the barrel `apps/hkl/src/audio/samples.ts`.

**Library vs. host boundary.** This doc covers the audio engine as a whole, but two layers are involved: the **library** (`packages/engine` — sample-voice lifecycle, loop scheduling, segment crossfade) and the **HKL host audio layer** (`apps/hkl/src/audio/engine.ts`) that drives it. Oscillator synthesis (sine/square/triangle), the damper/pedal model, polyphonic-aftertouch shaping, and the layout/tuning/transpose frequency-ramp orchestration are all **host-side** — their constants (`DAMPER_SMOOTH_TAU`, `AFTERTOUCH_RAMP_S`, the oscillator amplitudes, the ramp durations) live in `apps/hkl/src/audio/engine.ts` and `effects/`, not in `packages/engine`. The library exposes the per-voice primitives those features call; it has no oscillators and no pedal/AT logic of its own.

## Host injection (DI)

`init(ctx, dest, config?)` takes the `AudioContext`, a destination `AudioNode`, and an optional `SampleEngineConfig`:

| Field | Purpose | Default |
|---|---|---|
| `instrumentProvider(key)` | `Promise<{file → bytes}>` for imported (`hki`) instruments | none |
| `velocityToGain(v)` | musical velocity (0–127) → linear gain | bare `v/127` |
| `onSeamEvent(ev)` | sink for loop-seam crossfade diagnostics | none |
| `audioFetch(url)` | `Promise<ArrayBuffer>` for CDN sample URLs + shipped `.hki` bundle URLs | global `fetch` |

`audioFetch` is the last I/O seam: the engine never references a bundler-specific global (the old Vite `import.meta.env.DEV` Iowa-rewrite is gone — see decisions.md "Iowa runtime fetch removed"). A non-browser/RN host can inject byte loading (e.g. resolving expo-asset URIs) without the engine assuming `fetch`. `loadInstrument` also accepts typed `InstrumentDef` / `SampleDef` (exported) instead of `any`.

**Host AudioParam contract.** Because the `AudioContext` is host-injected, the engine must not assume spec-exact intrinsic-value semantics. On deferred-setter hosts (react-native-audio-api 0.13.2), `param.value =` is queued rather than applied, and evaluation at times before the first scheduled event resolves from the param's *constructor default* — never the intrinsic value. Engine convention (2.4.1): every `.value = x` write where `x` can differ from the param's default is paired with `param.setValueAtTime(x, 0)` — a t=0 timeline seed that is unconditionally the earliest event, making the timeline authoritative from birth on every host. Writes intended at the default (`voiceGain` etc. = 1.0) are exempt: there the wrong lookup returns the right value. Rationale + the on-device evidence: the canonical comment at `scheduleSegmentSwitch` and decisions.md "t=0 timeline seed".

`loadInstrument(key, instrDef, onProgress?)` takes the instrument **definition** — the host injects it. The barrel passes `INSTRUMENTS[key]` (the HKL-side Proxy merging shipped + imported bundles); the engine never reaches into the registry itself. Loaded instruments coexist in a keyed `buffers` map — there is no "current instrument".

**Instrument is per-voice, not global.** `sNoteOn(voiceKey, freq, velocity, instrumentKey, startAt?)` (and `sNoteOnFaded(..., instrumentKey, ...)`) take the instrument explicitly; each voice records it (`v.instr`), so `sNoteOff`/aftertouch/ramp resolve the *voice's* instrument. Multiple instruments therefore sound simultaneously with no mode-setting — the HKL host tracks its own `audio.activeWaveform` (what live input plays) and per-voice `activeOscs[vid].instr`, and passes the key in at each trigger. (There is no `setInstrument`/`isLoaded`; a former global-`currentInstrument` design required set-before-every-note — see decisions.md "instrument per-voice".)

**Voice identity is a `VoiceId`, not the lattice `KeyId`.** The engine's `voiceKey` (and the HKL host's `audio.activeOscs` / `sustainedKeys` keys) is a **`VoiceId`** (`apps/hkl/src/types.ts`): the bare `"q,r"` `KeyId` for live input and single-instrument playback, or a composite `instr\0q,r` for multi-instrument playback. This lets two DIFFERENT instruments sound the SAME `(q,r)` at once — they get distinct VoiceIds. The `KeyId` remains the visual/lattice identity (selection highlight, coloring), refcounted per coord during playback so a cell stays lit until every instrument's voice on it releases. Voices carry their own `q,r` so coord-needing ops read them off the voice rather than parsing the (now possibly prefixed) key. → see decisions.md "VoiceId decouples audio-voice identity from lattice KeyId".

→ see decisions.md "engine dependency injection"

## Signal path

```
sample → segGain (crossfade) → voiceGain (envelope) → [lowpass] → damperGain → pressureGain → [panNode] → master
osc    →                       gain      (envelope) → damperGain → pressureGain → dest
```

- `lowpass` — present only on a voice of an instrument with a brightness curve, sounding below the curve's top (below: Brightness curve). Set once at note-on, never automated. What it takes from the note is put back in the voice's gain.
- `damperGain` — continuous-damper node (default 1.0; ramped via `setTargetAtTime` while the key is in `sustainedKeys`; pinned to 1.0 for sostenuto-locked keys).
- `pressureGain` — polyphonic aftertouch node (default 1.0).
- `panNode` — per-voice `StereoPannerNode` (Web Audio pan −1..1; `sSetVoicePan(voiceKey, pan, rampSec?)` or the optional trailing `pan` arg on `sNoteOn`/`sNoteOnFaded`). Created **lazily, only once a pan is specified**: a panner at center is not transparent for mono sources (equal-power law → cos(π/4) ≈ −3 dB per channel vs the plain mono→stereo up-mix), so unpanned voices keep a graph byte-identical to the pre-pan engine. Outermost position → survives seam-crossfade source rotation; hosts without `createStereoPanner` no-op. HKL itself never pans; the surface exists for external consumers (Intonalogy). → see decisions.md "lazy per-voice pan"

What follows `master` belongs to the host. HKL's chain is `masterBus → highShelf → limiter`, with its reverb as a second path from the shelf into the limiter (hkl.md → Reverb); the engine has no reverb.

Both damper and pressure sit downstream of the release envelope so neither modulation fights `voiceGain`/`gain` cancel-schedule patterns.

Gain constants: `sampleMaster = 1.0`, `oscGain = squareGain = 1.0` (pass-through; per-waveform amplitude lives in per-note `vol`). Damper smoothing `DAMPER_SMOOTH_TAU = 0.025` (≈25ms τ); below `DAMPER_RELEASE_FLOOR = 0.05` depth (≈ −26 dB: the damper has landed), sustained voices not protected by sostenuto are released outright rather than left ringing inaudibly but lit.

### Per-sample gain normalization

Every sample carries a precomputed linear `gain` bringing its RMS to **−18 dBFS** with a single-voice peak ceiling of −3 dBFS. Applied once at `sNoteOn` (`vol *= nearest.gain`). Oscillator amplitudes are baked into per-note `vol` (sine ≈ 0.1779, triangle ≈ 0.2179, square ≈ 0.1259, so steady-tone RMS = TARGET_RMS); low-frequency Fletcher-Munson boost on sine/triangle preserved. Values computed by `apps/analyzer/cli/backfill-gains.js`. → see decisions.md "−18 dBFS RMS normalization"

**Layer-blend gain (re-gained layered decay bundles).** A sample may carry a second gain, `gainLevel` (its layers matched in K-weighted level) beside `gain` (matched in Bark-sones; both written by `apps/analyzer/cli/hki-regain.mjs`). At note-on the engine plays `blendedGain(sample) = gainLevel^(1−t) · gain^t` with `t` = `setLayerBlend(t)` (module-level, default 1, host-driven). HKL had a slider for it (Layer loudness match, 2026-09-13) and removed it on 2026-11-24, with its pref: HKL never calls `setLayerBlend`, so it plays such a bundle at the default, the sones end; the engine's setting is unchanged for other hosts. Samples without `gainLevel` play `gain` unchanged. Read at note-on only, so a change affects the next note, not held voices. An instrument with a brightness curve has one gain per note, so the setting does nothing there (below). Rationale: neither metric alone lands on audible smoothness at hard layer switches (decisions.md "Layer-blend slider"). The layer gain multiplies the velocity curve's gain, so the blend also sets how much level range a layered instrument has: at the level end amplitude follows the curve exactly, and toward the sones end the duller soft layers are raised against the bright loud ones (on the re-gained Korg SP-250 bundle by 8.8 dB from the softest layer to the loudest, which leaves about 17 dB of level between the softest and the loudest Lumatone press where the piano-law curve says 26; lessons.md → "The Lumatone curve does not stack with the house curve").

### Brightness curve (one sample per note, darkened as it gets softer)

An instrument may carry `timbre` (`HkiTimbre`, `@hkl/shared/hki.js`): a curve giving the cutoff of a lowpass against the level a note sounds at. It then has one sample per note, and every dynamic comes from that sample: the level from the house curve as for any instrument, the brightness from the curve. This replaces velocity layers for an instrument whose layers are one waveform through a filter that opens with velocity, which is what the Korg SP-250's piano is (lessons.md → "Each layer is the note's top layer through one 12 dB/oct lowpass"). Discrete layers of such an instrument switch sample at each boundary, and on the SP-250 one of those switches sat in the middle of forte (lessons.md → "A layer switch is a step down in level and a large step up in the top of the spectrum").

- **The rule.** At note-on the level is `velocityToGain(velocity)`: the house curve's gain, relative to full, without the instrument's volume or the sample's gain. `timbreCutoff(timbre, level)` (exported, pure) reads the cutoff: linear in log frequency against dB between the curve's points, the first segment's slope continued below the first point, and no filter at and above the last point, where the sample plays as stored. A voice below the top gets one `BiquadFilterNode` between `voiceGain` and `damperGain` (`connectVoiceGain`; both note-on paths), so every source of the voice passes through it.
- **The filter** is `lowpass12`, the only type: 12 dB/oct at linear Q 0.7071, the cutoff the same at every pitch. A `BiquadFilterNode` lowpass takes its Q in dB (`alpha = sin(w0) / (2 · 10^(Q/20))`), so the node's Q is `TIMBRE_LOWPASS_Q_DB` = −3.01. The cutoff is capped at `TIMBRE_OPEN_FRACTION` (0.45) of the sample rate and floored at `TIMBRE_MIN_HZ` (40).
- **Fixed for the length of the note.** The SP-250's own filter closes further as a soft note decays; that is left out on purpose (decisions.md 2026-11-23).
- **What the filter takes is put back.** A lowpass removes the partials above its cutoff, so a filtered note is lower in level, and at one level a duller note also sounds quieter than a brighter one. Each sample carries `timbreMakeupDb`: the dB to put back at each cutoff of the curve's `makeupHz`, a 1/6-octave list from 31 Hz to 20 kHz, written by the tool in two parts (analyzer.md): the K-weighted level the lowpass takes over the first 400 ms of what the engine plays, and, by default, the loudness that lost brightness was worth, taken from the source layers' sones-matched gains. On the SP-250 bundle, with the cutoff at 431 Hz, that is 13.9 dB at the median note: 3.7 dB of level and 8.2 dB of loudness. The voice's gain is `velocityToGain · volume · rangeAttenuation · blendedGain(sample) · timbreMakeup(makeupHz, timbreMakeupDb, cutoff ÷ playbackRate)` in both note-on paths. `timbreMakeup` (exported, pure) reads the list linearly in dB against log frequency and holds its end values; it is 1 when the voice has no filter or the sample no list. The engine applies whatever the list holds. With the default list the curve changes the brightness and the house curve alone sets how loud a note sounds: "layers carry timbre, the house curve carries all loudness", as on the layered instrument with its layers matched in sones. At each layer's cutoff the note has the level that instrument gave the layer there, within 0.18 dB on every note and layer of the SP-250 bundle (2026-11-24, from the audio of both bundles). No node is added, and the gain is fixed at note-on like the filter.
- **Cutoff ÷ playback rate**: the sample is repitched before it is filtered, so against the sample's own spectrum the filter sits at the cutoff divided by the rate, and that is where the list is read. A note 1.5 semitones from its sample is 9 % off in cutoff, worth about 1.5 dB where a note's fundamental is above the cutoff.
- **What that gives up**: the partials under the cutoff no longer sit at the house curve's gain; they sit above it by what is put back. In the top two octaves, where a soft note's fundamental is above its cutoff, the level part is large (15 to 27 dB at C8 for the three lowest of the SP-250's layer cutoffs) and raises whatever the capture holds under the cutoff; the loudness part is negative there, as the layered instrument's sones gains were (C8 at 863 Hz: 23.1 dB of level, 15.5 dB in all). The five-layer bundle did the same to its soft layers there (+37 dB on C8's layer 48 against +7 dB on its layer 120, at the sones end).
- **How exact** (2026-11-24). With the level part alone (`--match level`), at a sample's own pitch a note with the curve is within 0.03 dB of the same note without it, K-weighted, in the real engine (`test/hki-timbre/webaudio.mjs`, a synthetic bundle). A straight line between two cutoffs of the list is within 0.03 dB of the measurement on the SP-250 bundle. A repitched note is less exact, for two reasons that do not come from the list: Chromium repitches a source by linear interpolation, which takes level from a bright note unfiltered and none from it filtered, and the K-weighting itself moves with pitch. On the SP-250 bundle, 1.5 semitones either way, that is 0.04 dB at the median note and 0.26 dB at most (C8), from a Node model of the engine's chain that reproduces the browser's figures on the synthetic bundle to 0.01 dB; with an ideal resampler it would be 0.16 dB at most. Firefox's resampler has not been measured.
- **One gain per note.** A curve bundle's samples carry `gain` alone: the top layer's `gain` (its `gainLevel` in a bundle written with `--match level`). The match between a note's brightness settings is in `timbreMakeupDb`, so the layer-blend setting has nothing to choose between and `blendedGain` returns that gain at any setting.
- **Cost**: 64 voices sounding for two seconds render offline in 38 ms with a lowpass each against 25 ms without (headless Chromium, 2026-11-23).
- **Where curves come from**: `apps/analyzer/cli/hki-timbre.mjs` fits one to a layered bundle and writes the single-sample bundle, or takes one as given for a bundle captured with one layer per note (analyzer.md).
- **Gates**: `test/engine-smoke/` (both lookups, the voice wiring and the voice's gain in both note-on paths, against a stub context), `test/hki-timbre/run.mjs` (the tool and the manifest field), `test/hki-timbre/webaudio.mjs` (needs `pnpm dev`: the real engine in an `OfflineAudioContext`; the curve voice must equal the plain voice through the spec's lowpass at the curve's cutoff times the level put back, sample for sample, also for a repitched note, and a cutoff 5 % off, the Q read as linear or the list read at the cutoff itself must not match; then the tool's own output for a synthetic bundle is played through the engine and every note must have the K-weighted level of the same note without the curve).

### Range attenuation

`rangeAttenuation` tapers volume above the highest sampled note in an instrument.

### Perceptual-onset trim (decay instruments)

At load time every decaying sample is trimmed to its **perceptual onset** by `findPerceptualOnset` (exported, pure): scale by the sample's playback `gain`, take a 2 ms RMS envelope over the attack (from the first −54 dBFS crossing, 400 ms ahead), find the attack peak, and start where the envelope first reaches **−9 dB rel. that peak**, backed off 1 ms so the 4 ms attack fade-in covers the rise. Loop instruments are untouched (they use the analyzer's `trimStart` + segments). The manifest's `trimStart` on a decay sample (HKLO's amplitude-gate value) is **ignored** here. Rationale: an amplitude gate is not an onset detector — the Korg SP-250 `.hki` audit (2026-09-12) found every sample carries a low-level pre-strike segment (~−23 dB rel. peak, harmonic to the note, 10–50 ms, longer at higher velocity) that the former fixed gate (0.02 normalized) tripped on, so playback began 10–50 ms before the strike, differently per note and per layer. With the detector the time from playback start to −12 dB rel. peak is 1.0–2.0 ms across all 144 samples (was 0.2–48 ms). Tightly pre-cut sets (VCSL harpsichord etc.) land within an envelope window of sample 0, as before. A 3 ms raised-cosine fade is then **baked into the decoded PCM** from the onset (`bakeOnsetFade`): the `segGain` attack ramp is anchored at the pre-scheduled `startT`, but the live-input path gives the source only a 5 ms lead, and when the render thread has already passed `startT` the clamped `source.start` begins from the trim point while the ramp has already run — a full-gain step on a −25…−7 dB rel. peak signal, i.e. an occasional click (inaudible under the old −34 dBFS gate). A fade in the PCM starts from zero whenever the source actually starts. → see decisions.md "Perceptual-onset trim replaces the amplitude gate"; lessons.md "An amplitude gate is not an onset detector".

## Voice anchors (wrap-aligned segment switching)

Per-voice: `sourceStartTime`, `sourceStartOffset`, `sourceLoopA`, `sourceLoopB`, `sourceLoopAIdx`, `sourceLoopBIdx`, `sourceRate`.

- All wraps go through `scheduleSegmentSwitch`; `source.loop = true` is **never** used.
- Switch picks `b` (next wrap), then uniformly picks `a` from `validStartsByEnd[b]`.
- Linear **30ms equal-power crossfade**. `doImmediateSwitch` is the last-resort splice
  (playhead already at/past `loopB` after an extreme JS stall) — phase-unvalidated and
  audible, tagged `kind: 'immediate'` on `SeamEvent` (clean wraps are `kind: 'wrap'`).
- **Seam scheduling is ramp-aware** (2026-07): the trajectory helpers
  (`rateAtTime`/`positionAtTime`/`timeAtPosition`) evaluate the anchor + pending ramp
  analytically — never the `playbackRate.value` getter (host-dependent mid-ramp,
  RNAA suspect) — so the switch lands on the validated `b→a` pair even mid-ramp, and
  `carryRampOnto` gives the new source the same rate trajectory (old/new stay
  phase-locked through the crossfade and the ramp survives the seam).
- **Cancellation is switchTime-anchored** (2.4.2): `cancelPendingSwitch` undoes a
  not-yet-started crossfade with `cancelScheduledValues(p.switchTime)` — removing
  exactly the events `scheduleSegmentSwitch` pre-scheduled and nothing earlier.
  `segGain` also carries the voice's own attack (4ms ramp / 100ms equal-power curve),
  which sits earlier on the same timeline; the previous now-anchored cancel+restore
  destroyed any attack still pending or in flight (full-gain onset click, or a throw
  on hosts whose `cancelScheduledValues` keeps in-flight curves). A crossfade already
  in flight still restores to `v.vol` via the 5ms ramp. → see decisions.md
  "Cancel pending switches at switchTime".
- **In-flight/imminent crossfades are never torn down** (2.4.3): a pending switch
  within `XFADE_GUARD_S` (12ms) of its switchTime is left running by every teardown
  and retune path. `sNoteOff`/`sSlideAndFadeOut` let the fade complete under the
  closing `voiceGain` (the incoming source stops after the release/glide — a
  `stop(0)` mid-fade was a step discontinuity, Cause 1 of the
  in-flight crossfade-cut defect, decisions.md "Engine 2.4.3"); `sRampFreq` rides the both-sources
  in-flight ramp path instead of cancel+reschedule, whose `now+5ms` floor DEFERRED
  the fade past the validated wrap (old source into phase-unvalidated content —
  measured −3..−6dB seam dips under 20–40ms retune cadence, floor restored to clean
  post-fix). The floor survives as stall insurance only, and any firing is reported
  as `SeamEvent.deferredMs` — non-zero under normal load is a bug. Fine-grained
  retune command streams (Intonalogy's 40ms slider throttle) are first-class: no
  cadence-dependent seam degradation remains. → see decisions.md 2026-08-25.

## Frequency ramping

| Trigger | Duration |
|---|---|
| Layout switches (`animDuration`) | 500ms — sustained instruments glide, decaying instruments stop+retrigger |
| Tuning/seam changes (`rampActiveFreqs()`) | 150ms |
| Transpositions | 100ms |

`commitRampSync` integrates any in-flight ramp before starting a new one, and each `sRampFreq` immediately re-schedules the pending wrap under the new trajectory (every-step reschedule; a crossfade already in flight is never yanked — both sounding sources get identical ramp events instead). There is no deferred "re-anchor after settle" timer anymore: deferral starved the wrap-aligned path under continuous ramping, degrading every seam to the audible immediate splice (the Intonalogy live-retune hiccup, fixed 2026-07). → see decisions.md "ramp-aware seams"

## Polyphonic aftertouch

Per-voice `pressureGain` modulated by poly AT (0xA0), as a **continuous swell upward from the strike volume**. `aftertouchTargetGain(pressure, strikeVel)` (`audio/aftertouch.ts`) is dB-linear in pressure: `(ceilGain / baseVol(strikeVel)) ^ (pressure/127)`, where `ceilGain = baseVol(127) · 10^(AFTERTOUCH_CEIL_HEADROOM_DB/20)` is a common ceiling sitting `AFTERTOUCH_CEIL_HEADROOM_DB` (default 12 dB) **above** the loudest strike. So pressure 0 → gain 1.0 (continuous with the strike, no gate-open jump), and full press → that ceiling regardless of strike — every strike swells (a v127 strike by exactly the headroom; softer strikes more, converging to the same ceiling). The headroom is for voicing; the master limiter (−3 dBFS, ratio 20) absorbs the peak. Decaying instruments (piano/harp, `instrDecays()`) skip AT entirely.

On an AT message the gain ramps from its in-flight value to the new target with `AFTERTOUCH_RAMP_S` smoothing; `inflightExpRampValue` is exported as the host's pre-call anchor polyfill (Firefox lacks `cancelAndHoldAtTime`). The input is gated by `filterPA` (hysteresis open>5/close<2) to reject the sensor's 0↔1 onset flicker.

## Pedal semantics

A unified damper-depth model plus an optional sostenuto layer. The damper has several sources, each with its own entry in `pedal.damper` — the Lumatone's two pedal jacks, the piano-input device's pedal, Composer playback, recording playback — combined by max into `audio.damperDepth`. The Lumatone's jacks are CC 4 (expression, continuous) and CC 64 (sustain, binary); each has a role of its own, chosen in its own dropdown (HKL: `midi/pedals.ts`, hkl.md → Pedal roles):

- **Sustain** (default for both): the jack is a damper source. CC 64 alone = classic binary sustain; CC 4 = continuous damper.
- **Sostenuto**: the pedal going down snapshots `selection.selectedKeys` into `audio.sostenutoLockedKeys`; locked notes ride through subsequent damper changes.
- **Ctrl** and **None** never reach the engine (Ctrl holds HKL's ref-edit modifier).

Engine API:

- `setDamperDepth()` — recomputes `damperDepth` = the max over `pedal.damper`, updates `sustainPedalDown`, walks `sustainedKeys` applying new depth (skipping sostenuto-locked), releases keys when depth crosses below `DAMPER_RELEASE_FLOOR`.
- `sostenutoOn()` — snapshots the locked set (`audio.sostenutoLockedKeys` = the selected keys). Locked voices keep the damper level they have; nothing is raised.
- `sostenutoOff()` — clears the set; re-applies current depth or releases each previously-locked key still in `sustainedKeys`.

Continuous-damper behavior is **gain-based**, not release-time-based: `damperGain` attenuates sustained ringing by `(1 − depth)`, so half-pedaling attenuates in real time rather than deferring a decay rate. Sostenuto-locked keys are exempt from further damper changes and hold the level they had when caught (an attenuated note stays attenuated), matching the physical rod lifting dampers off locked strings. The damper never raises a voice: `Voice.damperLevel` is a one-way ratchet reset only by a fresh strike (hkl.md → pedal handling). → see decisions.md "gain-based continuous damper"

Re-articulation: striking a sustained key triggers `noteOff` + new voice + flash; the new voice gets fresh `damperGain = 1.0`, and the note-off path re-applies current `damperDepth` when it re-enters `sustainedKeys`.

(Mode-dropdown re-evaluation of held CC 64 and the Pedals UI wiring live HKL-side in `apps/hkl/src/ui/init.ts`.)

## Velocity architecture

`audio.keyVelocity[key]` holds a **canonical musical velocity (0–127)** — "how hard the player struck," device-normalized. Three stages:

1. **Input normalization → musical velocity** (per device, at input time, HKL-side):
   - Lumatone: `velocityCal.lumatoneVelocity(key, raw)`, all of it in press time. The raw velocity is read back as the ticks it stands for under the tables HKL keeps on the device (`ticksOf`; a tick is one scan of the board, and the press time is the count the device sends plus one, its counter starting at 0, which `pressTicks` and `velocityForTicks` alone account for: lessons.md → "A tick is one scan of the board"), the ticks are multiplied by the key's number (`keyTicks`: the per-key press-time scale computed from the device's calibration, or the override the player set for that key by ear, which replaces it: architecture/hkl.md → Per-key calibration over SysEx), and the Lumatone curve gives the gain that press time should sound at. The curve is the piano's law in the device's units, run up to full loudness, with the corner where they meet rounded (`targetGainForTicks`). On a piano the peak amplitude of a tone is linearly proportional to the hammer's velocity (Palmer & Brown, JASA 1991), and a press's speed is 1 / its press time, so the piano line is `line = (F / t)^gamma` with gamma 1 (the default; 6 dB per doubling of press time) and no floor. The one constant that places the line is `full`, the **input velocity** (the hardware velocity after the key's scale; 128 − ticks on the interval table HKL keeps on the device, thresholds 0…126) at which it reaches full loudness; `F` is that velocity's press time, and a faster press is full too. A third scalar, `corner`, rounds the point where the line meets that ceiling and nothing else: the gain is `line / (1 + line^k)^(1/k)` with `k = 6.02 / corner`, which passes `corner` dB under the meeting point and is within 0.12 dB of `min(1, line)` once the press time is half again longer or shorter than `F` (at the default 1 dB); `corner` 0 is `min(1, line)` itself. The gain goes through the house curve's inverse to the musical velocity (`musicalForTicks`), so `curveGain(musicalForTicks(t))` is the curve's gain within the rounding of a whole velocity, and a gain under the house curve's floor plays as its quietest note (velocity 1, −25.9 dB), which is the bottom of the Lumatone's range. Earlier shapes, replaced on 2026-11-22 and 23: a power of the velocity number (the same dB for every tick), a floor-and-ceiling power of 1 / ticks, and two attempts at a "logistic" that reshaped far more than the corner (decisions.md). `applyInputCurve(v)` is the same curve for a device velocity (the Calibration graph's x-axis; `applyKeyScale` gives a scaled key's device velocity, by `velocityForTicks`: the firmware's map on whole ticks, linear between thresholds). A key with no scale passes through exactly. Why a factor on time and not on velocity: for the same touch a key's press time follows its timing window (lessons.md → "Press time follows the timing window"), so keys differ by a factor on time, and a factor on velocity is right at one dynamic only. A narrow key's fastest press is one tick, which after scaling is several: such a key tops out below the ceiling (the narrowest key of the 2026-11-16 calibration at 3.8 ticks), which is where its neighbors are at the same force (lessons.md). With `min lo` at 8 (since 2026-12-04; 3 before it) the largest scale is 2.89. The numbers are made in HKL from the calibration the device holds, read over SysEx with every setup, after a built-in calibration and after a per-board threshold change (`lumatone/keyscales.ts`; hkl.md → Per-key calibration over SysEx); `tools/lumatone-cal/keydata-compare.py --scales` writes the same table from saved files. Gates: `test/hkl-midi/key-scale.mjs`, `test/hkl-midi/lumatone-curve.mjs`.
   - Piano / SP-250: identity (weighted keyboards already send musical velocity).
   - QWERTY / mouse / Composer / recording: `DEFAULT_DYNAMIC_MAP` / score dynamics, already musical.
2. **House curve** (audio time, device-independent): the injected `velocityToGain` (HKL's `velocityCal.curveGain` / `velocityBaseVol`, gentle — floor 0.05 / ceiling 1.0 / **γ 1.5**). No per-key prepass.
3. **External output**: `piano-out` sends `keyVelocity` unchanged so an external synth applies only its own curve — velocity round-trips.

**Owners.** `audio.keyVelocity` belongs to live input alone (Lumatone / QWERTY / piano): written at strike, cleared on release, and what a selected key strikes with when `syncAudio` (re)starts it — a mouse click has none and gets `mf`. Playback — Composer (`ev.velocity ?? mf`) and `.hkr` (`ev.v`) — passes its velocity straight to `noteOn` and never writes or reads it. Every voice carries the velocity it was struck at (`Voice.vel`): aftertouch anchors on it and loopdiag traces it. The Lumatone's per-key scale, auto-capture and stats are keyed by the **physical key** (`"ch,note"`, `LumatoneKeyId`), not the lattice cell under it, so a ref change leaves each correction on its key (`velocityCal` v4; v3 stats migrate under the capture-time anchor their saved cells prove, or are dropped when no single anchor explains them. v5 replaced the per-key gain, `perKey`, with the press-time scale, `keyScale`; saved gains are not carried over. v6 made the Lumatone curve's gamma an exponent on finger speed; v7 made the curve the piano law, `{ full, gamma }` and later `corner`, which defaults when absent; a curve saved by any earlier version takes the defaults once). → decisions.md "Velocity has one owner per store".

→ see decisions.md "velocity-domain split" — covers why decompression moved to per-device input, the SP-250 round-trip fix, the `DEFAULT_DYNAMIC_MAP` remap, and `velocityCal version: 3` migration. `.hkr` is **not** migrated (pre-refactor recordings replay with shifted dynamics).

## `.hki` sample bundles

Self-contained instrument bundle (ZIP): analyzer-precomputed metadata + encoded audio in one file. Lets users import sample sets not on a public CDN without the source-and-paste workflow.

Format (canonical schema `@hkl/shared/hki.js`):

```
manifest.json                  // HkiManifest — instrument metadata + per-sample analyzer output
samples/<sample-name>.<ext>    // one audio file per kept sample
provenance.json                // optional — source URL/path, originalFiles, generator, createdAt
```

`HkiManifest` mirrors one `INSTRUMENTS` entry minus `baseUrl`; each sample carries its archive-relative `file`. Loop instruments keep `segments`/`trend`/`trimStart` and optionally **`crossfadeSec`** — the analyzer-chosen seam crossfade duration (residual-gated window search; absent ⇒ the engine's 30 ms default; shorter for material whose seams diverge over the full window, e.g. vibrato voices). Decay instruments keep `freq`/`gain` (+ `vel` for velocity layers, or a manifest-level `timbre` curve in their place: above, Brightness curve); a decay sample's `trimStart` is informational only — the engine re-derives the start point with `findPerceptualOnset` at load. A re-gained decay sample may also carry `gainLevel` (see Layer-blend gain above). Reader/writer use `fflate` (`zipSync`/`unzipSync`), identical in Node and browser.

**Channels**: a sample's audio may be mono or two-channel. The engine decodes each file with its channels and plays the buffer as decoded; nothing in the sample path mixes channels down, so a two-channel sample plays in stereo. The onset fade is applied to every channel; the perceptual onset itself is found on the first channel. The SP-250 piano is the first two-channel instrument (2026-11-26, decisions.md), accepted by ear; no gate covers a two-channel bundle, and recording, the overlay and the per-voice pan have not been checked with one. `hki-timbre.mjs` measures a two-channel sample on its downmix, and neither it nor `hki-regain.mjs` has been run on a two-channel bundle: the SP-250's gains were worked out separately.

**Audio encoding** (`apps/analyzer/cli/bundle.js`): lossy sources (`.mp3/.ogg/.opus/.aac/.m4a`) kept verbatim; `.wav/.aiff/.flac` → OGG/Opus 128 kbps via `ffmpeg -c:a libopus`; anything else verbatim.

**Production** (analyzer CLI): a config can set `"source": "local"` + `"sourceDir"`; `generate-samples.js` runs the same pipeline regardless of source and (for local, or `--bundle` on CDN configs) invokes `bundle.js:buildBundle` to write `<key>.hki`.

**Consumption** (HKL-side, `apps/hkl/src/state/instrumentRegistry.ts`): an IndexedDB `hkl-instrument-registry` DB (separate manifest/audio stores) exposes `init`/`listImported`/`importBundle`/`removeBundle`/`getAudio`/`reload`; init is awaited top-level before `applyPrefsToDom`. The barrel passes `getAudio` to the engine as `instrumentProvider`. `loadInstrument` branches on `instr.source === 'hki'`: awaits the audio map once, then reads per-sample from memory instead of `fetch()`. Decode + metadata-overlay paths are unchanged — CDN and HKI instruments produce identical voice records once loaded.

CDN-config import is a sibling path (JSON only, no bytes): the `INSTRUMENTS` Proxy resolves HKI imports → static map → CDN config, synthesizing a runtime-shaped entry that reuses the engine's standard CDN fetch — zero engine changes. A `.hki` import deliberately *overrides* a static entry with the same key (importing is explicit user intent; removing the import restores the static), while CDN-config imports stay below static so a stale Analyzer "Send to HKL" lingering in IndexedDB can't shadow a shipped instrument. Every import/remove path evicts the key from the engine (`unloadInstrument`) so the change takes effect in-session — the engine's `isInstrumentLoaded` guard would otherwise keep serving whichever profile loaded first — and the dropdown hides static options shadowed by an HKI import.

## Standalone verification

- `test/engine-smoke/` — Node proof that `@hkl/engine` imports and runs (`init()` against a stub `AudioContext`) with only `@hkl/shared` present, no HKL app modules.
- `test/hki-timbre/` — the brightness curve: `run.mjs` (Node; the fitting tool on a synthetic layered bundle, and the manifest field's validation) and `webaudio.mjs` (headless Chromium against the dev server; the engine's lowpass voice in an `OfflineAudioContext`, and its cost).
- `test/react-consumer/` — browser proof: a React app that installs the **built** package and runs `init()` against a real `AudioContext`, decodes a synthetic sample, plays a JI triad, and retunes via `sRampFreq`. `pnpm --filter @hkl/react-consumer smoke` builds the engine, serves the app, and asserts the result in headless Chromium.

## Publishing as `@hexkeylab/engine`

The in-repo package stays `@hkl/engine` (private, raw-`.ts` subpath exports for Vite consumers). `pnpm --filter @hkl/engine build` (tsup) emits a self-contained `dist/` — ESM + CJS + `.d.ts`, with `@hkl/shared` **bundled in** and `fflate` left as the one external dependency (so each consumer's bundler picks fflate's `browser`/`node`/`react-native` build; bundling its Node ESM breaks browser/Metro). `dist/package.json` is generated by the build with the public name + a single `.` export, and takes its version from the workspace `package.json` — the one version source. To release: `pnpm version <patch|minor|major>` in `packages/engine`, add a changelog line to the comment block in `tsup.config.ts`, build, then `cd packages/engine/dist && pnpm publish --dry-run --no-git-checks` and, if the manifest is right, the same without `--dry-run` (`pnpm publish:engine` builds and runs that last step). Do NOT set `publishConfig.directory` on the workspace package — that redirects the in-repo workspace link to `dist/` and breaks the raw-`.ts` consumers. License: MIT (`packages/engine/LICENSE`, copied into `dist/` by the build).

## Other shared libraries

Dependency DAG: `@hkl/shared ← {@hkl/engine, @hkl/notation, @hkl/bridge} ← apps`.

- **`@hkl/shared`** (`packages/shared/src/`) — pure data only, no DOM/runtime state: freq/tuning math (`freq.ts`), note naming (`notes.ts`), segments, dynamics, `.hki` schema (`hki.ts`), colors, HEJI, CDN config.
- **`@hkl/notation`** — shared Verovio/MEI rendering ("spell a chord and engrave it"): WASM toolkit loader, grand-staff MEI builder, HEJI glyph passes. Used by Composer's full renderer and HKL's live staff inset.
- **`@hkl/bridge`** — the `BroadcastChannel('hkl-composer-bridge')` protocol and message types (`ResolvedNote`, `play-score`, etc.) linking HKL and Composer.
