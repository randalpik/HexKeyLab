# test/hkl-midi

## Whole-keyboard frame sync (hardware-free)

```sh
node --import ./test/orchestrator-smoke/register-ts.mjs test/hkl-midi/frame-sync.mjs
```

Drives the real `lumatone/sync.ts` and `lumatone/sysex.ts` against a scripted
device that ACKs on command, the way firmware 1.5.0 defers a `55h` frame's ACK.
Checks that the version a device reports chooses nothing (one frame and the
hover mirror for 1.5.0, 1.4.0 and 2.0.0 alike; no per-key color message
exists); that the connect sequence (version query first, the sync not waiting
for it) sends all layout setup and one frame, and the same when the query is
never answered (the case that failed before 2026-12-03, when an unanswered
query left the connection on per-key colors); the frame's payload under both
board maps; latest-wins; that hover returning to the in-flight state drops the stale
queued frame; that a control query survives a re-sync; that an ERROR frame is
not counted and is resent; the Key effects checkbox gating; the barycentric sampler
(exact cells, edges, the m3 diagonal, partition of unity, linear reproduction);
the ref slide on a hand-driven clock — no jump at the start, the mid frame
equal to the field at the eased anchor, an exact landing, a redirect continuing
from the interpolated anchor, a snap mid-slide, hover riding the field, and no
slide without a device; and the invalid-ref dimming while the ref-edit modifier is
held — the out-of-range keys at the device's own level (`REF_DIM_LED`, which the
gate reads and requires to be darker than the canvas's 50% cover; the piano range
is stated independently in the gate), hover composing with it, the dim following a ref change and riding the
slide, release, two sources holding the modifier, and the checkbox gating; and a hidden game's scene (`games/display.ts`, `games/scene.ts`) — white,
dimmed and untouched keys in one frame, riding a ref slide, and restored when the
game goes; and
a ball on a key and halfway to the next, each key blended toward white in
OKLab by the share of its tile under it; and the idle refresh
(`lumatone/idle-refresh.ts`), its ticks driven by hand — nothing while it is off,
the unchanged colors as one frame per tick while it is on and the keyboard idle,
none behind a frame still awaiting its ACK, none while a key is down or within
2000 ms of the last note-on or note-off, a departure forgetting the keys that
were down, silence with Auto-sync off, during a calibration and with no device,
and the setting saved with one 1000 ms timer running while it is on. No
dev server or MIDI device is needed. **Run it
before declaring any change to `lumatone/sync.ts`, `lumatone/sysex.ts` or the
frame builder done.**

## Re-sync after a preset switch (hardware-free)

```sh
node --import ./test/orchestrator-smoke/register-ts.mjs test/hkl-midi/preset-resync.mjs
```

Drives the real `lumatone/sync.ts` and `lumatone/sysex.ts` against the same
kind of scripted device. A preset button on the Lumatone reloads its key map
and colors, and the firmware ends the switch with All Notes Off then Reset All
Controllers on channel 1. Checks that the pair re-pushes exactly what a connect
pushes (the velocity tables included); that nothing but `B0 7B 00`
directly followed by `B0 79 00` triggers; that a frame awaiting its ACK at the
pair is not recorded and is followed by a fresh one; that a second pair
mid-push writes every key again; and that with Auto-sync off, or a calibration
running, nothing is sent and the next sync is a full one. No dev server or MIDI
device is needed. The wiring through the input handler is case F2 of
`departure.mjs`. **Run it before declaring any change to `watchPresetSwitch`,
`resyncLumatoneDevice` or `sysex.voidInFlight` done.**

## Velocity tables (hardware-free)

```sh
node --import ./test/orchestrator-smoke/register-ts.mjs test/hkl-midi/velocity-tables.mjs
```

The device reloads its velocity LUT (`08h`) and press-time interval table
(`20h`) from the preset file on a power cycle or a preset button, so HKL sends
both with its setup. Drives the real `lumatone/sync.ts` and `lumatone/sysex.ts`
against the scripted device and checks that a connect carries each table once,
after the layout and the flags and before the colors, on both firmware paths;
that the LUT on the wire is the identity (bins 126 and 127 at 1) and the
intervals are thresholds 0…126, a constant with no setting; that the setup also
reads the calibration back for the key scales (three reads per board); that a
color-only sync sends neither; that the preset-switch pair sends
both again; and that Auto-sync off sends nothing. Then the decode the
Diagnostics overlay prints (`velocityCal.pressTicks`), against a model of the
device's count and binning (the count starts at 0, so the press time is the
count plus one): every count from 0 to 400 lands in the range its velocity
decodes to, and each count has its own velocity, the press time being 128 − the
velocity. No dev server or MIDI device is needed. **Run it before declaring
any change to the setup batch, the two table builders or the tick label done.**

## Per-key press-time scale (hardware-free)

```sh
node --import ./test/orchestrator-smoke/register-ts.mjs test/hkl-midi/key-scale.mjs
```

`velocityCal.applyKeyScale` multiplies a key's press time by one number per
physical key before the velocity curve. Checks, against a model of the
firmware's binning: that a key with no scale passes every velocity through
exactly; that ticks ↔ velocity round-trips on whole ticks and is continuous
between them; that one touch on keys with timing windows of 78, 49 and 13
counts lands within each key's own tick rounding once scaled (92 velocity steps
apart unscaled); that a slower press is never louder and both ends clamp; that
the fraction reaches the curve; that `setKeyScales` replaces the table and
leaves out anything that is not a key's scale; persistence under `keyScale`
(v9, with no `perKey`, interval table or statistics). Then where the numbers
come from (`lumatone/keyscales.ts`): the arithmetic (`computeKeyScales`: window
= MAX − MIN − (`max` + `min lo`), scale = the median window ÷ the key's, a key
with no window left out, a scale out of range held); the same table, on all 280
keys and under either board map, as `tools/lumatone-cal/keydata-compare.py
--scales` writes from a synthetic calibration folder; the saved table from the
saved device folder, when `tools/lumatone-cal/backups/` holds them (local
files; skipped otherwise); and the read against a scripted device
(`refreshKeyScales`: `19h`, `1Ah` and `3Ah` to every board, named by board
group under either board map, a BUSY reply retried, and the table left alone by
a refusal, by a calibration in progress and with no device). Then the
overrides set by ear (`velocityCal.keyOverride`): one replaces its key's scale
on the note path, outlasts a new table and a device read, is refused for
anything that is not a key or not a scale, is saved, is loaded by a fresh copy
of the module, and gives the key back its computed scale when removed; and the
pick that names a key by pressing it (`lumatone/keypick.ts`: the next press,
once, or none when canceled). Needs `python3`; no dev server or MIDI device.
**Run it before declaring any change to the scale, the overrides,
`keyscales.ts` or `keydata-compare.py --scales` done.**

## Lumatone velocity curve (hardware-free)

```sh
node --import ./test/orchestrator-smoke/register-ts.mjs test/hkl-midi/lumatone-curve.mjs
```

The curve is the piano's law in the device's units, run up to full loudness,
with the corner where they meet rounded: `line = (F ÷ ticks)^gamma`, and
`gain = line ÷ (1 + line^k)^(1/k)` with `k = 6.02 ÷ corner`. `full` is the input
velocity where the line reaches full, gamma 1 the measured piano, and `corner`
how many dB under the meeting point the curve passes (0 = `min(1, line)`).
Starts from saved v6 prefs holding an earlier curve (a floor, a ceiling and its
gamma) and checks the one-time reset (the three scalars to their defaults, key
scales kept, the saved interval table dropped, stored as v9 with no floor or
ceiling); then the law at every tick
from 1 to 126, the musical velocity it becomes, and that velocity sounding at
the curve's own gain when played back through the house curve (no stacking);
that only the corner is rounded (1 dB under the corner point, never above the
hard-topped line or more than the corner under it, within 0.12 dB of it once the
press time is half again longer or shorter than the corner's and 0.03 dB at
double or half, 6 dB per doubling from 8 ticks down, full at the fastest bin,
no floor, a slower press never louder); the defaults by input velocity (123 at
−4.5 dB, 105 at −17.7 dB, 69 on the quietest note) and Max's f, p and ppp of
2026-11-22 as the counts they were (5, 23 and 48: −6.0, −18.1 and −24.3 dB); the
three scalars (`corner` 0 is the
hard-topped line exactly and 3 dB a rounder corner that still leaves p on the
line; `full` places the line and its corner; gamma is an exponent on the line
under the same corner); a strike (`lumatoneVelocity`: the key's scaled press
time straight into the curve); and that `applyInputCurve` at a whole input
velocity equals the strike; and that the law runs on the
press time, the device's count plus one (counts 7 and 15 are 6 dB apart, counts 0
and 1 are separate velocities, a key's scale multiplies the ticks). No dev server
or MIDI device is needed. **Run it before declaring any change to the Lumatone curve or
the note-on velocity path done.**

## Built-in key / aftertouch calibration (hardware-free)

```sh
node --import ./test/orchestrator-smoke/register-ts.mjs test/hkl-midi/keycal.mjs
```

Drives the real `lumatone/keycal.ts`, `lumatone/sysex.ts` and `lumatone/sync.ts`
against a scripted device that answers as firmware 1.5.0's `decodeMidiMessage`
does: `24h` / `0Fh` enter a calibration mode, every command but `52h` is then
answered STATE, `52h` is ACKed in a calibration and NACKed outside one, and the
mode returns to normal a number of requests later. Checks that a start goes out
whatever version is on record (unknown, or 1.4.0) and none without a device;
the exact start and end messages; that color sync sends nothing while a calibration runs and re-syncs
every key after it; that the end is polled until the STATE gate opens; that a
board which never reports back leaves Confirm / Cancel on offer; that a device
found already calibrating at connect is adopted and its firmware version
recorded from the mode poll; that another mode's STATE to `52h` is let go; departure; and a lost
start ACK. Takes about 10 s (it waits out real timeouts). No dev server or MIDI
device is needed. **Run it before declaring any change to `lumatone/keycal.ts`
done.**

```sh
node test/hkl-midi/keycal-overlay.mjs   # requires `pnpm dev`; exits non-zero on failure
```

The overlay around it, in headless Chromium: builds the real Lumatone
Calibration panel, uses the real controls against a fake output, and checks the
title and the order of the sections (velocity curve, built-in calibration, the
five boards with Reset all 5 boards under them, Light on keystrokes, Refresh
lights when idle, the board swap), that Refresh lights when idle sends nothing
while off and, ticked, repeats the unchanged frame on the real timer except
while a key is held through the real handler and for 2 s after, that the
controls removed on 2026-11-24 are gone, and that the scroll bar has a strip of
its own; that the two start buttons give way to Confirm / Cancel while a
calibration runs and return after it, the status line, the bytes on the wire,
the read-back of the per-board values; that the key scales are read after a calibration and after a board's
`max` is changed, and the line under the curve follows; and that Reset all
calibration and Reset all 5 boards send nothing when declined and, accepted,
the factory resets (after the first, the setup with both velocity tables
again). Last, the Overrides list under the key scales line, with presses sent
through the real note-on handler: Add waits for a key and the next press lists
it at its computed scale (a later press adds nothing, and a key already listed
keeps its scale); the row shows the key's place on the keyboard, its scale and
its computed scale; the slider runs from half to double the computed scale in
equal ratio steps; a device read leaves the override and its slider where they
were; Remove returns the key to its computed scale; a second click on Add, or
hiding the panel, ends a waiting pick; and Copy answers on its button.

## Damper never raises a voice

```sh
node test/hkl-midi/damper.mjs        # requires `pnpm dev`; exits non-zero on failure
```

Invariant gate for the per-voice damper ratchet (`applyDamperToVoice`): a
partial lift lowers a sustained voice, and nothing after it (re-press,
sostenuto on/off, a seeded random pedal walk) schedules a rise on its
`damperGain`. Uses an oscillator voice and records every value scheduled on
the AudioParam, so it holds whether or not headless Chromium runs the
AudioContext. **Run it before declaring any change to `setDamperDepth`,
`sostenutoOn/Off`, or the note-off sustain path done.**

## Pedal roles

```sh
node test/hkl-midi/pedal-roles.mjs   # requires `pnpm dev`; exits non-zero on failure
```

Behavioral gate for the Lumatone's two pedal jacks, each with a role of its own
(`midi/pedals.ts`; docs/architecture/hkl.md → Pedal roles), driven through the
real dropdowns and CC 4 / CC 64 messages. The dropdowns (options, order,
defaults, saved prefs, the former single dropdown's pref carried over); each
jack in each role, the binary roles reading the expression jack from CC 64 up;
both jacks in one role (dampers by max, sostenuto and Ctrl by OR, no second
snapshot of a sostenuto); Expr = Sustain with Sus = Ctrl, where a key pressed
under the pedal picks the ref; a role changed while the pedal is down;
departure releasing what the jacks held and nothing another source holds;
recording (damper on `cc4`, sostenuto on `cc64`, `pedalMode: 'sostenuto'`,
whatever the jacks, and nothing for a Ctrl pedal); and playback (an old
Sustain-mode take's `cc64` is a damper, a new take's a sostenuto, neither
touches the dropdowns, and stopping releases both). All nine sections failed
before the feature on the missing dropdowns; with playback's pedal release and
the sostenuto's edge memory removed, 4 of 70 checks fail (2026-11-12). Two
sections for the Perform role (2026-12-03, 93 checks in all): **F**, a press
sends `restart-performance` once and only while a Composer is connected, and a
release, a repeated CC, a role changed under a held pedal and departure send
nothing (10 of its checks, and the two dropdown checks, failed before the
role); **V**, HKL's Composer view scrolls back to the top when it is told what
a restart sends, replaying the sequence the Composer fixture
`perfPedalRestart` pins (this passed before the role: it tests the frame).
**Run it
before declaring any change to `midi/pedals.ts`, `state/pedal.ts`, the pedal
dropdowns, a damper source, or the recording's pedal streams done.**

## Device departure and liveness heartbeat

Behavioral gate for HKL's **Lumatone MIDI input path** — device-departure
handling, the liveness heartbeat that detects a power-off, confirmed
re-adoption of a port that reappears, and the Calibration checkbox staying
unchecked (its overlay closed) while a disconnect hides it, including after a
reload with the pref on.

Requires `pnpm dev` running (the umbrella proxy at `:5170`).

```sh
node test/hkl-midi/departure.mjs     # exits non-zero on any failed check
```

Unlike `test/hkl-inspect/` (console *inspection*, always exits 0), this is a
pass/fail gate. **Run it before declaring any change to `midi/handler.ts`,
`midi/heartbeat.ts` or `midi/engine.ts` done.**

## Held physical inputs release the key they struck

```sh
node test/hkl-midi/held-inputs.mjs   # requires `pnpm dev`; exits non-zero on failure
```

Invariant gate for the held-input registry (`input/held.ts`): a note struck by
a physical key (Lumatone `"ch,note"`, QWERTY `e.code`) releases — and routes
aftertouch to — the `KeyId` it struck, even after an anchor change that did
**not** migrate it. Also covers ref-change migration for both sources, the Clear
button forgetting held records, QWERTY blur, and the damper handoff. Same
harness as `departure.mjs` (live modules resolved through their importers).
**Run it before declaring any change to `input/held.ts`, the Lumatone / QWERTY /
piano note paths, or `effects/onRefChanged.ts` done.**

## Velocity ownership

```sh
node test/hkl-midi/velocity-owners.mjs   # requires `pnpm dev`; exits non-zero on failure
```

Gate for who owns each velocity store (docs/architecture/engine.md → Velocity
architecture, Owners): Composer and `.hkr` playback never leave or read
`audio.keyVelocity`, so a click on a cell after playback strikes at the default
dynamic, not the score's (P, R); the Lumatone's per-key scale and stats follow
the physical key across an anchor change, and the key that slides onto a
calibrated key's old cell is not calibrated (K); v3 prefs keyed by lattice cell
migrate to physical keys under the capture anchor the saved cells prove — A3,
or a whole keyboard saved under a shifted ref — and data no single anchor
explains is dropped (M, each round a reload with seeded prefs). Voices are oscillators; a voice's `vol` is the velocity probe. The driver grants the page a user gesture first and the gate checks that the audio context runs, since HKL refuses a `play-score` it cannot sound. **Run it
before declaring any change to `velocityCal`, the playback note-on paths,
`keyVelocity`, or `Voice.vel` done.**

## Alignment

```sh
node test/hkl-midi/alignment.mjs   # requires `pnpm dev`; exits non-zero on failure
```

Behavioral gate for the Layout toolbar's Alignment select, driven through its change
event: the options and default, the saved pref; every Lumatone key and a QWERTY key play
their Right-posed cell, also under the Piano outline; held Lumatone and QWERTY keys move
with their key and release cleanly; the Lumatone rotation levels the posed outline while
Vertical Freq, Piano and the Piano outline keep the lattice; the footprint is the posed
cells. The pose math is `test/alignment/gate.mjs`. **Run both before declaring any change
to `layout/physical.ts`, `setRotation`, or the alignment fan-out done.**

## Lattice scroll box

```sh
node test/hkl-midi/lattice-scroll.mjs   # requires `pnpm dev`; exits non-zero on failure
```

Gate for the canvas's scroll box (`#cvScroll`, docs/architecture/hkl.md → Display): a
lattice that fits doesn't scroll; one that doesn't (Lumatone outline, Vertical Freq, Right)
scrolls while the analysis row keeps its 180 px and stays on the page (Composer view too); a
height change centers the scroll and a same-height redraw keeps it; mousedown clicks at the
top and bottom of a scrolled lattice select the key under the pointer; the canvas fits the
box width; touch never scrolls; and the OBS overlay page (its own private relay) keeps the
pre-scroll layout.

## Mapping switch with keys held

```sh
node test/hkl-midi/mapping-switch.mjs   # requires `pnpm dev`; exits non-zero on failure
```

Behavioral gate for the mapping switch, `applyMapping()` (docs/architecture.md → Note-name mapping). With the
reference at A4 — q ≠ 0, so the anchor moves on a switch — a held
Lumatone key keeps its `(q,r)` and retunes in place, a held mouse note converts
with its pitch kept, release leaves nothing behind, both directions, and with a
reference change between switch and release; then the same switch into each
sheared and inverted preset, the anchor landing on the converted ref.
**Run it before declaring any change to `applyMapping`, the held-input registry,
or ref anchoring done.**

## Syntonic / Polysyntonic anchor

```sh
node test/hkl-midi/anchor.mjs   # requires `pnpm dev`; exits non-zero on failure
```

Behavioral gate for the anchor (home band) the live app derives from the
reference tiers (docs/architecture.md → Tuning modes, Syntonic / Polysyntonic): a Ctrl+click re-anchors and re-pitches
in place with one deferred fan-out; a composer-source selection never moves it;
the manual selection is the only home ref besides A3; `setAnchorOverride`
pins and releases it; piano input stays in `k = 0` bands; a mid-take re-anchor
writes `a` on the next note-on; outside S/Y nothing reads it. **Run it before
declaring any change to `state/reference.ts`, the 88-cell picker, or recording
capture done.**

## Ref centering

```sh
node test/hkl-midi/ref-centering.mjs   # requires `pnpm dev`; exits non-zero on failure
```

Behavioral gate for the one-authority reference state (docs/architecture.md →
Ref-driven layout shift): walks every path that moves a ref tier — a real
Ctrl+click on the canvas and Composer's `set-reference-note` (a pitch) /
`score-layout` (a layout state, `load` and `sync`) / `composer-bye` on the live
bridge channel, Sync automatically on and off, outline and mapping switches —
and checks after each that the effective ref is what the tiers call for and the
view is centered on it (`view = kbAnchor = ref` outside the piano outline,
banded or not). It is also the gate for the two layout syncs on HKL's side: a
loaded score's state applies only with Sync automatically on, turning the box
on applies nothing, the Sync layout answer applies whatever the box says (its
ref to the manual slot; a state without a ref leaves the ref; a null answer
and an out-of-range ref change nothing), the button sends
`request-cursor-layout`, and `held-keys` carries the live layout state.
Includes a sync landing mid-slide,
a far ref change (beyond one canvas) snapping instead of sliding, and the
slide's expanded offscreen layer rebuilt at normal size when it lands.
**Run it before declaring any change to `state/reference.ts`,
`effects/onRefChanged.ts`, a ref-moving handler, or the view tween done.**

## Ref pick from the Lumatone

```sh
node test/hkl-midi/ref-press.mjs   # requires `pnpm dev`; exits non-zero on failure
```

Behavioral gate for the ref-edit modifier (`input/ref-edit.ts`) and the shared
pick body (`input/ref-pick.ts`; docs/architecture/hkl.md → Display → Ref-edit
modifier). With Ctrl held, a Lumatone key press makes its cell the ref, sliding
and persisted, and plays nothing; its note-off and aftertouch are no-ops;
pressing the ref's own key clears it; a cell outside A0–C8 is rejected. Without
Ctrl the key plays; a key held before Ctrl follows the ref change and releases
cleanly; a window blur drops the keyboard's hold; and a mouse click with the
modifier held picks the ref even when the click event carries no `ctrlKey`.
Failed 13 of 32 before the feature (2026-11-12). Section W is the Key effects
wiring against a fake device on firmware 1.5.0 that ACKs: the checkbox's
label, default and pref, and that the modifier going down and up each send one
color frame with it on and none with it off (the colors themselves are
`frame-sync.mjs`). **Run it before declaring any change to the modifier,
`pickRef`, the Lumatone note-on path, or the Key effects checkbox done.**

## Ref validity and the piano canvas

```sh
node test/hkl-midi/ref-validity.mjs    # requires `pnpm dev`; exits non-zero on failure
```

Behavioral gate for `validateRefNoteCandidate` and the runtime piano canvas
height (docs/architecture.md → Ref validation, Piano canvas height): a ref is
valid iff its MIDI is in A0–C8, so C♯𝄪4, whose footprint spells past ±3, is
accepted and survives every tuning and banding switch; MIDI 21 and 108 pass and
17, 109 and 112 don't. Under the Piano outline, in Pythagorean and
Polysyntonic, Vertical Freq and Piano rotations, refs across the range never
change the canvas height and every footprint fits it. **Run it before declaring
any change to ref validation, the picker, or `recomputeCanvasBounds` done.**

## Composer playback voices and lights

```sh
node test/hkl-midi/playback-voices.mjs   # requires `pnpm dev`; exits non-zero on failure
```

Behavioral gate for Composer playback in HKL (docs/architecture/hkl.md →
Composer playback: pitches and lights), driven through the live bridge channel
with oscillator voices. A note sent by cell is filed under its pitch, sounds at
the key's frequency and lights its key in `selection.playbackKeys`, leaving
`selection.selectedKeys` empty; a note sent by pitch sounds whether or not the
layout has a key for it (a 7-limit pitch in Ptolemaic, an Equal note in a just
layout, a just note in Equal) and lights the key nearest the ref when several
sound it; a tuning or ref change mid-note keeps the voice's pitch and moves the
light. Live input during a playback: holding the key the score sounds gives two
voices and the held one outlives the score's note-off; pressing another key
starts exactly one voice; a sostenuto locks only held keys; a release and Clear
leave the score's voice and light. Also the score's pedal (the deferred voice
stays lit and never enters `audio.sustainedKeys`), a slur glide, a repeated
pitch and stop mid-note. A console error fails the run.

Section R runs first, while the page has had no user gesture and its audio
context is suspended (the state of a freshly opened HKL tab): a `play-score`
is refused with `audio-suspended`, sends no `playback-position`, starts no
voice and lights no key; with Audio off the reason is `audio-off`; a refused
score and a stop sent behind it get one answer each, in order; with Piano
output on the score runs. The
driver then grants the page a user gesture (`Runtime.evaluate` with
`userGesture`), the gate checks that the context runs, and every other section
sounds on a running context (before 2026-12-03 they all ran over a suspended
one). Section L replaces the sample engine's load with one the gate ends by
hand: a score sent while the active instrument loads starts nothing and loads
nothing, and plays once the load has settled. On the code before
2026-12-03 5 of 49 checks passed. **Run it before declaring any change to the
playback scheduler or `playbackRefusal` in `bridge/hkl-side.ts`, to `syncAudio`,
`isLiveVoice`, `litKeys`, `relightPlayback` or `activeInstrumentLoad` done.**

The instrument-tagged voice form (`instr\0~pitch`) is covered only through
`isLiveVoice`: the gate loads no sample set, and a per-event instrument plays
only from a loaded one.

## Banded layout toggle

```sh
node test/hkl-midi/banded-toggle.mjs   # requires `pnpm dev`; exits non-zero on failure
```

Behavioral gate for `setBanded()` (docs/architecture.md → Unbanded layout): with
keys held, turning Banded layout off keeps every cell's `(q,r)` and retunes in
place (the ref band unchanged, the band to its right a Pythagorean comma up);
Show bands and the P8 / SC transposes follow; the pref and the snapshot record
it; both layouts center the ref itself, so the toggle never moves the keyboard
and a held Lumatone key keeps its cell; P8 is (−1, 2) in Wicki-Hayden and (−2, 2) in chromatic,
exact octaves; a recording snapshot restores its banding. **Run it before
declaring any change to `setBanded`, the keyboard anchor, transpose, or
`applySnapshot` done.**

## Layer sync

```sh
node test/hkl-midi/layer-sync.mjs   # requires `pnpm dev`; exits non-zero on failure
```

The hex and text layers share one blit geometry, so every frame must equal a
from-scratch rebuild of both: after a sliding Ctrl+click ref change, toggling
Note names (a text-only rebuild) must not leave the hex layer at the tween's
geometry. Failed 2/4 before the fix (2026-10-29). **Run it before declaring any
change to the layer caches, `sizeGridCanvases`, or the view tween done.**

## Fresh profile

```sh
node test/hkl-midi/fresh-profile.mjs   # requires `pnpm dev`; exits non-zero on failure
```

A first session (no saved prefs) must show every select-backed `DEFAULT_PREFS`
value in its `<select>` — assigning a value with no `<option>` silently blanks
the select, which is how the default instrument once drifted from the menu's
"Piano" and played the first note through an empty-type oscillator — and the
audio engine's starting instrument must agree with the pref. Also checks the
hotkeys: `Shift+\` opens Calibration before its overlay was ever built; a
plain `D` holds a QWERTY note but `Shift+D` doesn't (a modified key is never a
note); with Diagnostics open, `Ctrl+D` is claimed by the overlay and holds no
note. **Run it after changing `DEFAULT_PREFS`, a pref-backed menu's options,
QWERTY input, or a hotkey.**

Every gate here loads HKL through `isolatedHklUrl()`
(`test/composer-test/lib/private-relay.mjs`), so its page publishes to a private
in-process overlay relay — never the live one on `:5190`.

## Why it is shaped this way

The modules are imported live from the dev server (`/src/midi/handler.ts`), so
the test drives the same module instances the running app uses rather than a
reconstruction. Messages are delivered through a **simulated `MIDIInput`'s
`onmidimessage`**, exactly as the browser delivers them — which is what makes
"the port was detached" a meaningful assertion: after a departure the fake
port's handler is null, so a replayed burst genuinely cannot reach the app.

Web MIDI is denied in headless Chromium (the console line about it is
expected); the fake ports are what the test installs instead. The fake output
answers heartbeat pings (CMD 33h) on the fake input when "alive" and swallows
them when "dead", which is how a powered-off Lumatone behaves.

Every module is imported by the exact URL the app imports it by, walking the
app's own import edges from `/src/ui/init.ts` (read from each importer's
transformed source). Once a module has been hot-reloaded, Vite serves its
importers a `?t=<stamp>` URL, so a bare `/src/midi/engine.ts` import would be a
*second* instance with no release handler registered, and the checks would
test the wrong object. `depUrl` throws on a missing edge rather than falling
back to the bare path, so an import an app change removes surfaces as a
"not imported by" error instead of a quietly disconnected module; `damper.mjs`
still imports bare paths and is exposed to the same failure after a hot reload.

## Clicks at the outline's rim

```sh
node test/hkl-midi/outline-clicks.mjs
```

Requires `pnpm dev`. With Extend pattern off the overlay hides every key
outside the outline, and a click must never reach one. The gate scans the whole
canvas through the real `hexAtPoint` and requires every point to resolve to
nothing or to a key of the outline: at 1 px steps under the Lumatone, QWERTY
and Piano outlines at each hex size, and at half-pixel steps for the Lumatone at
medium size. It also checks, at the end of every key row, that the strip
between the midpoint to the hidden neighbor and the outline's edge belongs to
the rim key and that a point past the edge is nothing; and that with Extend
pattern on the keys outside stay clickable. Before the fix every scan failed
(7,958 of 204,441 points on the Lumatone outline at medium size). **Run it
before declaring any change to `hexAtPoint`, the outline geometry (`outR`,
`computeOutlinePaths`) or `activeFootprintSet` done.**

## Adding cases

`check(name, got, want)` inside the in-page script; scenarios are grouped by
letter with a comment banner. End with `await chrome.stop()` before
`process.exit`: without it the headless Chromium and its /tmp profile outlive
the run (docs/lessons.md, 2026-10-28). Timing-sensitive heartbeat cases derive their
waits from the exported `HEARTBEAT_*` constants rather than hardcoding them.
