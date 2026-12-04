# AGENTS.md — HexKeyLab project context

The entry point for any coding agent working on HexKeyLab. Read it first. It holds what every session needs; detail lives in the doc it belongs to, with a pointer here. **If `AGENTS.local.md` exists next to this file, read it too**: it holds the maintainer's machine, hardware and working preferences, and takes precedence where it is more specific.

## What HexKeyLab is

A browser-based visualizer, audio engine, and Lumatone controller for hexagonal isomorphic keyboards with arbitrary tuning systems. It:

1. **Visualizes** the hex lattice with band/seam structure, colored by pitch
2. **Plays audio** through sample-based instruments and oscillators in just intonation
3. **Drives the Lumatone**: MIDI in from physical play; SysEx out for key colors, key layout and calibration
4. **Analyzes intervals and chords** with comma-decomposition naming and JI ratios
5. **Records and plays back** performances as coordinates (`.hkr`), with a deterministic MPE `.mid` round-trip for DAWs
6. **Transcribes recordings** into Composer-native `.hkc` scores
7. **Documents tuning theory** through interactive exploration

Sibling apps in the same repo: **HKL Composer** (`apps/composer/`), a keyboard-driven, Verovio-backed score editor that uses HKL as its input device over a same-origin `BroadcastChannel` bridge; the **Analyzer** (`apps/analyzer/`), which builds sample instruments (loop points, gains); the **Orchestrator** (`apps/orchestrator/`), which samples a MIDI device into a velocity-layered `.hki`; the **Guide** (`apps/guide/`), the user guides as an app; and the **overlay host** (below).

## Stack and repo

TypeScript + Vite + vanilla DOM. **No React, no Redux** — HKL is mostly engine code (audio, MIDI, render, SysEx state machines). React was considered and rejected; if the toolbar ever needs a framework, Lit or Solid are the candidates.

A pnpm monorepo (layout, exports map and build details: [docs/architecture.md](docs/architecture.md) → Repo layout):
- **`apps/{hkl,composer,analyzer,orchestrator,guide}/`** — the five Vite apps, each with its own dev server.
- **`apps/overlay-host/`** — a Node server, not a Vite app: the OBS-overlay WebSocket relay plus Composer's local file bridge (`/fs/*`), on `127.0.0.1:5190`. One host per port (a second exits on `EADDRINUSE`; tests bind their own ports), and edits to `apps/overlay-host/src/` take effect only after the host restarts.
- **`packages/{shared,engine,notation,bridge,analysis}/`** — the libraries. DAG: `@hkl/shared ← {engine, notation, bridge} ← apps`, plus `@hkl/analysis` (zero deps) ← {analyzer, orchestrator}. `pnpm check:boundaries` enforces it: `@hkl/shared` is pure data (no DOM/state/runtime), `@hkl/engine` imports only `@hkl/shared`, Composer imports only `@hkl/{bridge,notation,shared}` (never HKL audio/MIDI/state/lumatone), and no app imports another app's `src/`.

### Running and verifying

- **`pnpm dev`** runs the five app servers behind `vite/dev-proxy.mjs` at **one origin, `http://localhost:5170`** (`/`, `/composer/`, `/analyzer/`, `/orchestrator/`, `/guide/`). The single origin is mandatory: the `BroadcastChannel` bridges and the `IndexedDB` instrument registry are per-origin.
- **pnpm, not npm.**
- Before claiming a change works: `pnpm typecheck` (one root `tsc --noEmit` over `apps` + `packages`), `pnpm check:boundaries`, and a build of each touched app (`pnpm --filter @hkl/<app> build`).
- Then the module's own tooling under `test/` (and `tools/` for hardware), before AND after the change: model-only verification has repeatedly missed visual and behavioral regressions the tooling catches in one pass.

### Composer verification

- **Test suite** (`test/composer-test/`, ~730 fixtures; needs `pnpm dev`): `pnpm test:composer:affected` for a scoped change (read its report — untested changed lines mean a missing fixture); `pnpm test:composer:fast` for breadth; `pnpm test:composer` (every fixture, ~7 min; it also refreshes the coverage map `affected` selects from) once per broad change set. Flags, in-page hooks and debugging: `test/composer-test/README.md`.
- **Every Composer bug fix or feature lands with a fixture** in `fixtures/<category>.mjs` — with an `ASSERTIONS[name]` entry when the universal invariants don't cover the change, and `visualBaseline` for visual coverage.
- **Screenshots come from `visualBaseline` fixtures**, never `inspect.mjs --screenshot` (it resizes the viewport before capturing, so the overlay is stale). `test/composer-inspect/inspect.mjs '<expr>'` is fine for DOM/state queries.
- **Visual diffs** are presented as a heatmap (`test/composer-test/heatmap.py`), never a side-by-side; re-seed with `--update-baselines` only with the maintainer's approval.
- When test pixels disagree with live behavior on the same code, diff the flows (every command the runner issues that a live session doesn't) before hypothesizing about caching or paint timing. Verify file writes by mtime/size, not exit code.

### Verification practice

- **Prove a new fixture fails before the fix**: run it against the current, unfixed code first — without stashing or checking out anyone's files — then implement.
- **Confirm a new fixture actually ran**: find it in the suite log. Never wrap a suite run in `timeout`.
- **Heatmaps are full-page**, never cropped or shifted.
- **Before calling a restructure done**, measure its cost against the path it replaced.
- **When a change removes identifiers**, sweep the docs for them.
- **Before building a DOM post-process on Verovio's output**, probe the live build for an attribute or option that already does it.

## Design principles

- **One authority.** When two writers of a piece of state can disagree, collapse them into one.
- **Match the model to the screen.** Meet a user-visible principle by aligning what is stored with what is already shown, not by changing the display.
- **Fewest special cases wins, and numerical isomorphism is an invariant**: a lattice step means the same interval everywhere, across modes, mappings and bands.
- **Information-theoretic completeness** in naming: no lossy interval names, every distinct interval gets a unique name, and names are symmetric across complement pairs.
- **Design before code on complex features.** Simple tweaks can be implemented directly. For non-trivial changes — especially the audio engine, sample loop logic, SysEx state machines, or coordinate systems — propose the design first.

## Conventions

- **Terminology**: spell out "augmented"/"diminished" (not abbreviated). Interval naming uses a fixed-meaning adjective hierarchy — `lesser/greater`, `acute/grave`, `septimal`, `subminor/supermajor`, `wolf`, with comma decomposition when no override fits. Full semantics in [docs/architecture/hkl.md](docs/architecture/hkl.md) (interval naming); HKL-specific septimal A2/A4/d5/d7 assignments are in decisions.md.
- **American English, everywhere**: prose, comments, UI text, test labels, log output, and every identifier this repo defines (`color`, `canceled`, `neighbor`, `center`, `-ize`). The one exception is a literal external name, quoted exactly: a firmware, protocol or platform identifier (`SetOctaveColours`, `SET_KEY_COLOUR`, `AnalyserNode`). Naming our own constant, field or sentence after one does not carry its spelling over: our `SYSEX_CMD_SET_OCTAVE_COLORS` sends the firmware's `SetOctaveColours`, and the prose around it says "color frame". British spelling comes back in through sources that use it (Lumatone's firmware, release notes and documentation), so reword what is taken from them, and sweep the diff for it before calling firmware work done.
- **Look before claiming.** Search the codebase before saying something doesn't exist. Re-read a file between edits if other tools may have modified it.
- **Identifiers are copied, never recalled.** Any opaque identifier in text a person reads — an absolute path, a UUID, a hash, an `xml:id` — is copied from a tool result or looked up first, never typed from memory. A sentence that goes wrong is deleted and rewritten, never patched in-stream, and a lookup is never handed back to the user; an optional reference is dropped rather than hedged.

## Critical hardware context

Non-negotiable constraints. Protocol detail (commands, LED throughput, pedal calibration) is in [docs/architecture/hkl.md](docs/architecture/hkl.md) → Hardware integration.

- **Lumatone is 5 boards × 56 keys = 280 keys.**
- **Some units have boards 3 and 4 physically swapped** — a runtime toggle (*Calibration → "Swap boards 3 ↔ 4"*, pref `swapBoards34`, off by default). All SysEx board bytes go through `sysexBoardFor(group)` (`apps/hkl/src/lumatone/protocol.ts`); never hardcode a board map at a call site. The tools under `tools/` take `--swap-boards-34` for the same purpose.
- **The MIDI channel map is 0-indexed in SysEx**: `fixedMidiChannelMap = [0,1,2,3,4]`, independent of the board swap.
- **SysEx envelope**: `F0 00 21 50 <board> <cmd> <data1-4> F7`. HKL requires firmware 1.5.0 and does not check the version: colors go as whole-keyboard `0x55` frames, one in flight at a time, and nothing HKL sends waits for the connect-time version query (hkl.md → Lumatone output; decisions.md 2026-12-03).
- **A3 = 220 Hz** is the central reference of the tuning system.
- **Pedals**: the expression jack is Roland-wired and fixed to CC 4; the sustain jack is CC 64 (binary). Neither is remappable via SysEx. Korg-style expression pedals read as noise — a wiring mismatch, not a software bug.
- **Velocity is press time, and part of its setup lives only on the device.** The Lumatone reports how long a press took. HKL keeps the identity LUT and a one-tick interval table on it (sent with every setup, never assumed), scales each key's press time by a number it computes from the device's calibration (read over SysEx with every setup and after every calibration), and applies a piano-law curve tuned in input velocity (docs/architecture/engine.md → Velocity architecture). The per-board thresholds and the per-key calibration exist only on the device (`ThresholdData_N`, `KeyData_N`): read them before reasoning about velocity, and write down any change to them the day it is made, with the value it replaced (lessons.md → the `ThresholdData_N` entry).
- **Power-off emits a burst of protocol-valid spurious note-ons**; the liveness heartbeat (`apps/hkl/src/midi/heartbeat.ts`) clears it rather than filtering it — don't re-propose filters (decisions.md 2026-10-02).
- **Calibration and firmware work** (SSH into the unit, per-key KeyData, a local mirror of the device's firmware): read [docs/lumatone-calibration.md](docs/lumatone-calibration.md) and hkl.md → Lumatone internals first.

## Critical tuning context

- **Coordinate axes**: q = major thirds (5:4), r = **fifths** (3:2). The r axis is fifths, NOT minor thirds — minor thirds are the derived direction (-1, +1). Easy to misremember.
- **Band structure**: 3 keys wide along the q-axis; in the (default) banded layout every key is exactly 2:1 above the key 3 positions to its left. Band index = `floor((q+1)/3)`, position-in-band = `((q+1) % 3 + 3) % 3`. The unbanded layout (`banded` false) retunes every seam and respells each band 12 fifths from the ref's: docs/architecture.md → Unbanded layout.
- **Origin**: A3 sits at (q=0, r=0) with bandOf=0, posInBand=1.
- **Modes**: `TuningMode = 'E' | '5' | 'P' | 'D' | '7' | 'V' | 'S' | 'Y'` = Equal · Ptolemaic · Pythagorean · Semiditonal · Septimal · Schismatic · Syntonic · Polysyntonic (the persisted codes predate the labels; `'V'` is Schismatic). The per-mode tuning lives in exactly one place, `coordExps(q, r, mode, mapping, anchor)` (`@hkl/shared/freq.js`); frequency, ratios, HEJI and color all derive from it. `TuningMode` is declared twice — adding a mode follows the checklist in docs/architecture.md → Tuning system → Adding a tuning mode.
- **Color is the spine rule**, one function of the pitch and the layout's orientation, for every JI mode, banded and unbanded (Equal's octave cycle and Septimal's half steps are the only separate rules): the spine of pure fifths from A3 — of pure fourths, the cycle reversed, in an inverted layout — holds one color per octave, purple in octave 3, on a cycle as long as the spine step has semitones (7 hues on fifths, 5 on fourths, so a Pythagorean comma never changes the hue), and a note chained from it by 5:4 takes the spine's color at its octave (`keycolor.ts`). Equal reads the same cycle by MIDI octave. Never add a per-mode, per-mapping or per-comma color term: what a comma does to the hue is a consequence of the rule, never an input. `test/color-gate/` pins every mode × mapping and `test/layout-presets/oracle.mjs` (section L) the rule.
- **Note-name mapping** (`Mapping`: eight presets — Euler, Wicki-Hayden, Chromatic, Gerhard, Janko, Accordion, Randal, Park — plus a custom id for every other valid `(division, shear, invert)`; `@hkl/shared/mapping.js`) is orthogonal to the mode: a `(q, r)` means nothing without its mapping, so the mapping travels with every coordinate and shared primitives take it as a **required** argument. Never write Euler arithmetic (`57 + 4q + 7r`, octave `q ± 3`, SC `(±7, ∓4)`) against a frame coordinate — use `coordToMidi(…, mapping)` / `vecFromEuler`. Never branch on `mapping === 'wickiHayden'` (a ternary silently turns any other mapping into Euler) — derive from `layoutOf(mapping)` (a layout's chromatic-frame matrix `(c, s, invert)`) / `bandWidth`; a table keyed by name cannot hold a custom layout. Only in Euler, Wicki-Hayden and Chromatic is `r` the fifth; the other five are sheared or inverted (docs/architecture.md → The layout matrix), so derive a layout's band position, spine column (`⌊4/c⌋`) and row step (`coordToMidi(0, 1) − 57`) instead of assuming `W/3` or 7. HKL exposes all eight; a Composer score has no mapping (its notes are pitch records from whatever layouts they were entered in).
- Per-mode behavior, the Syntonic/Polysyntonic anchor, the ref-driven layout shift, ref validation, the 88-cell picker and the two band functions are in **[docs/architecture.md](docs/architecture.md) → Tuning system**, the source of truth.

## Architecture & app docs

The "what it is / how it works" reference lives under [`docs/architecture/`](docs/architecture/): the overview ([docs/architecture.md](docs/architecture.md): tuning, color, coordinates, file formats, cross-app flows) plus per-app deep-dives ([hkl.md](docs/architecture/hkl.md), [composer.md](docs/architecture/composer.md), [analyzer.md](docs/architecture/analyzer.md), [orchestrator.md](docs/architecture/orchestrator.md), [engine.md](docs/architecture/engine.md), [overlay.md](docs/architecture/overlay.md)). The philosophy in one line each:

- **Self-contained audio**: all tuning/layout interpretation + synthesis happen in HKL via `@hkl/engine`; the Lumatone sends fixed `(channel, note)`, no external synth / Scala / per-layout mappings.
- **Recording = coordinates, not pitch**: `.hkr` (layout snapshot + coordinate-event stream) is canonical; `.mid` is a deterministic MPE round-trip. Capture hooks live inside the audio-engine note path so every input source records identically.
- **Composer is decoupled**: separate tab, talks to HKL only through `@hkl/bridge`; imports none of HKL's audio/MIDI/state. Engraving is Verovio (MEI in / SVG out); `.hkc` = MEI + a pitch record per note (`data-pitch`, with the layout state it was entered in; docs/architecture.md → The note record). A score has no tuning or mapping of its own.
- **OBS overlay = one local relay + read-only mirror**: the performing HKL publishes render state over a localhost WebSocket; a `?overlay` instance (lean, audio/MIDI-free build) renders it transparent in OBS. `apps/overlay-host` is the only relay.

## Browser/runtime context

- **Primary browser**: Firefox. Run Firefox gates headless.
- **Web MIDI** needs a secure context (localhost or HTTPS); `file://` does NOT work in Firefox — use Chromium for `file://` testing.

## Documentation map

- **`docs/architecture.md`** + **`docs/architecture/*.md`** — the developer architecture reference (above).
- **`docs/guide/{core,composer,analyzer,orchestrator,overlay}.md`** — the user-facing guides (how to *use* each app), served by the Guide app.
- **`docs/architecture/analyzer.md` → Perceptual seam selection** — the analyzer's perceptual gate methodology. Read before touching analyzer gates or building instrument sets.
- **`docs/lessons.md`** — gotchas, dead-ends, hard-won truths. Read before debugging anything that smells familiar.
- **`docs/decisions.md`** — append-only log of non-obvious design choices.
- **`docs/lumatone-calibration.md`** — Lumatone key calibration: the built-in routine from HKL, and saving, restoring and editing the per-key values by number over SSH with `tools/lumatone-cal/`.
- **`README.md`** — contributor-facing repo description.

## Workflow patterns

- **Feature work**: AGENTS.md → the relevant architecture doc → lessons.md for related gotchas → propose a design if non-trivial → implement → verify (above).
- **Debugging**: reproduce the symptom → check lessons.md → narrow scope → propose a hypothesis → test it before pursuing.
- **New modules** go in the owning app's `src/` or library package per the DAG; keep them focused, with a small exported surface and private internal state.

## What to update when

- **Behavior changes** → the relevant `docs/architecture/<app>.md` (or `docs/architecture.md` if cross-cutting); if it changes what a user *does* (a control, keystroke or workflow), also the matching `docs/guide/<app>.md`.
- **Constraints discovered** → lessons.md.
- **Non-obvious choices** → decisions.md.
- **Hardware/protocol facts** → docs/architecture/hkl.md → Hardware integration (or docs/lumatone-calibration.md); AGENTS.md only for a constraint every session must respect.

When in doubt about whether something is worth recording: yes — in the doc it belongs to.
