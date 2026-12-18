# HexKeyLab Lessons Learned

Hard-won truths that aren't obvious from reading the code. Anti-patterns that burned us. Subtle behaviors that look like bugs but aren't. Read this before debugging anything that smells familiar, and add to it whenever something costs more than 30 minutes to figure out.

**About these lessons.** They were learned on one development setup — one Lumatone unit (whose boards 3 and 4 are physically swapped), a Korg SP-250 digital piano, Firefox and Chromium on Arch Linux, and the developer's own scores, recordings and sample libraries — and some are specific to it: a figure measured on that unit or score, or a path, file or document that was local to that machine and isn't in the repository. The general lesson usually stands; the specifics are evidence from that setup, not guarantees for yours.

---

## Hardware

**Firmware baseline.** The Lumatone firmware facts in this file were established on firmware 1.4.0. 1.5.0 (installed 2026-11-08) kept every SysEx and PIC command code, the per-board memory layout and the `files/` formats; entries whose behavior it changed carry a 1.5.0 note, and the full list is in architecture/hkl.md → Lumatone internals.

### The Lumatone expression jack is wired Roland-style

The expression jack expects the wiper signal on the **ring** of a TRS plug. Korg-style pedals (DS-1H, DS-2H, switch sustain pedals) put the pot between tip and sleeve and leave the ring unconnected. Plugged into the Lumatone, those pedals look like a floating ADC pin — slow capacitive drift downward, mechanical perturbations spiking to rail, no actual position information.

Two pedals with completely different electrical signatures producing identical behavior is the diagnostic tell. Calibration and sensitivity adjustments cannot rescue this — there is no signal on the read pin.

**Working pedals**: Roland DP-10 (with body switch in "Continuous" mode), Roland EV-5, Yamaha FC7 (with Invert Pedal toggle).

### Boards 3 and 4 are physically swapped on Max's unit

This is a per-unit hardware quirk, not a firmware feature, so it's a **persisted toggle** (*Calibrate Keys → "Swap boards 3 ↔ 4"*, pref `swapBoards34`, **off by default**). The HKL SysEx path routes through `sysexBoardFor(group)` (`lumatone/protocol.ts`): identity `[1,2,3,4,5]` when off, `[1,2,3,5,4]` when on — never hardcode either at a call site. With the swap off on a transposed unit (or on with a standard one), key colors and remappings land on the wrong physical boards. (The `tools/lumatone-cal/` Python scripts, which poke device memory directly, encode the swap separately — see lumatone-calibration.md.)

### CC numbers for the pedal jacks are firmware-hardcoded

Sustain jack → CC 64 (binary). Expression jack → CC 4 (continuous). There is **no SysEx command to remap these**. The Editor doesn't expose it because the firmware doesn't support it. Don't waste time looking. HKL adapts by routing CC 4 → continuous damper handler internally.

### The Lumatone expression jack quantizes during calibration mode

While CMD 0x38 calibration is active, the firmware suppresses CC 4 emission and instead emits spontaneous CMD 0x3E status packets every ~100ms. CC 4 only resumes after calibration is exited. UI design: don't try to show "live CC 4" inside the calibration panel; either hide it during calibration or only update outside cal mode. We picked "remove it entirely" — a CC4 number in the cal panel was previously interpreted as broken when it stayed blank during a sweep, but the panel only renders during cal mode, so the field could never update. Better to leave the cal panel as ADC bounds + valid flag only.

### Calibrated CC 4 ceiling may not reach 127 in normal use

Calibration captures the *peak* ADC value during a sweep, then commits it as the upper bound. The firmware linearly maps live ADC to 0–127 against those bounds. If your steady-state full-press reading is a few counts below the peak you reached during cal (very common — pedals have a bit of mechanical "slam" headroom), the runtime CC 4 will top out at 124–126, not 127.

Two ways to deal with it: (1) recalibrate with softer max-press so the learned ceiling matches steady-state; (2) accept it. With the depth-as-gain damper model in HKL, gain=0.984 vs 1.0 is imperceptible — no need to tail-clamp in software. If a future feature genuinely needs the exact endpoint, the cheapest fix is `d2 ≥ 124 → 127` in the CC 4 handler.

### CC 4 at-rest sometimes emits 1 instead of 0 — causes intermittent stuck-sustain

The *bottom* of the calibrated range is symmetric to the top: the pedal's mechanical at-rest position can occasionally read one ADC count above the calibrated minimum, producing CC 4 = 1 as the final value of a release sweep instead of CC 4 = 0. With `pedal.cc4Depth = 1/127 ≈ 0.0078` and `DAMPER_RELEASE_FLOOR = 0.005`, that's above the floor — `setDamperDepth` keeps notes in `sustainedKeys` and held-but-released notes ring on indefinitely.

Manifests as intermittent stuck-sustain: notes hang after release until the next pedal press generates a fresh release-to-0 sweep. Diagnosed via the pedal HUD (`?pedaldiag=1`) + `pedal.dumpRecent()`: a stuck occurrence showed the tail of `recentEvents` ending with `value=1`, no `value=0` arriving.

Fix lives in `src/midi/handler.ts`: clamp `d2 <= 1` to `cc4Depth = 0`. We chose the input-boundary clamp over raising `DAMPER_RELEASE_FLOOR` because (a) the quirk is specifically about the bottom-of-travel reading, not a general "small depths are noise" issue; and (b) it makes the displayed `pedal.cc4Depth` correctly read 0 at rest rather than 0.0078.

**Amended 2026-09-15**: `DAMPER_RELEASE_FLOOR` was subsequently raised 0.005 → 0.05 — but for the reason (a) explicitly carved out above, not by reversing this decision. That was a general "partial pedal release leaves notes inaudible but lit" requirement (video capture), which is a musical threshold rather than an ADC-noise question. Reason (b) still holds and still binds: the threshold lives in the engine, NOT as a second input clamp, so `pedal.cc4Depth` keeps reporting the pedal's true position for the HUD. The `d2 <= 1` clamp is now redundant for stuck-sustain (0.0078 is far under 0.05) but is kept because it remains correct at the input boundary. **If you raise the floor again, `audio.sustainPedalDown` must move with it** — see the next entry.

### The damper release floor and `sustainPedalDown` are one threshold, not two

`audio.sustainPedalDown` is what the three note-off sites (`midi/handler`, `input/keyboard-notes`, `midi/piano`) consult to decide whether a released key is deferred into `sustainedKeys`. `setDamperDepth` sets both it and the release-loop condition. While `sustainPedalDown` was `depth > 0` and the release loop was `depth > 0.005`, the mismatched band was unreachable — the `d2 <= 1` input clamp meant the next representable depth was `2/127 ≈ 0.0157`.

Raising the floor makes that band real and turns it into a stuck-note generator: with the pedal resting anywhere in `(0, floor]`, every note-off defers the key into `sustainedKeys`, and **nothing calls `setDamperDepth` again while the pedal sits still** — there is no polling, only CC-driven evaluation — so the note hangs lit and inaudible indefinitely. Exactly the failure mode the floor was raised to eliminate, reintroduced by the half of the change that is easy to miss.

The general shape: when one threshold decides *enter this deferred set* and another decides *drain it*, any gap between them is a leak, and it is invisible until an unrelated change widens it.

### Web MIDI in Firefox requires a secure context

`file://` URLs do NOT work in Firefox. localhost or HTTPS only. Chromium permits `file://` for testing. Max develops with both browsers; the deployment target needs to assume Firefox + secure context.

### Firefox's `MIDIAccess` is a snapshot — no statechange events, no live port updates

Firefox does not dispatch `MIDIAccess.onstatechange` on hotplug, AND the existing port references in `access.outputs` / `access.inputs` don't update their `port.state` either. The access object is effectively a frozen snapshot of the moment `requestMIDIAccess` was called. Polling `findLumatone` against the existing access does nothing. Chromium dispatches statechange and updates port.state as the spec describes.

The only way to see a newly-plugged device in Firefox is to **re-call `navigator.requestMIDIAccess({sysex:true})`** and replace `midi.midiAccess`. Subsequent calls don't re-prompt for permission once granted. A fresh access yields fresh port state — and possibly fresh port *objects* with the same `id` — so identity checks in `findLumatone` must compare `port.id`, not JS object identity, or every refresh falsely fires the new-connection path.

**Swapping to the fresh object means detaching the old one.** Both objects stay open on the same physical port, and the browser delivers each message to every object with a handler. `findLumatone`'s same-id branch once wired the new object without nulling the old, so after any re-check every message was handled twice — and `markLumatoneGone`, which detaches only `midi.midiIn`, left the stale object feeding the rest of a power-off burst into the guard, where a trailing note opened a fresh hold that flushed and latched (2026-10-01). Gate: `test/hkl-midi/departure.mjs` section H.

**A fresh access can still list a dead device.** After a self-declared departure, the hotplug poll's fresh `MIDIAccess` listed the powered-off Lumatone as `connected` (its USB link outlives the firmware's ability to answer) and re-adopted it ~100ms after it went silent; the badge then read "connected" indefinitely, because the poll stops once `midiOut` is set. So port presence is not liveness: after a self-declared departure `findLumatone` treats a reappearing port as a candidate that must answer a ping before adoption (decisions.md 2026-10-02).

**Don't refresh while connected.** A `requestMIDIAccess` call is heavy enough in Firefox to audibly glitch playback and disrupt outbound SysEx. We therefore poll-refresh ONLY while `midi.midiOut === null` (looking for connection). Once connected, the poll suspends; the user manually re-checks via a click on the `lumaStatus` indicator (`cursor: pointer`, tooltip wired in `requestMidi`) — or just refreshes the page — if they unplug. Chromium gets unplug-while-connected for free via `statechange`.

Poll cadence is `HOTPLUG_POLL_MS` in `src/midi/engine.ts`.

### Per-board threshold/sensitivity SysEx values are 4-bit, not 8-bit

Commands `0x29`, `0x2A`, `0x2B`, `0x2C`, `0x32` (per-board max/AT thresholds, min hysteresis, CC/AT sensitivity, CC active threshold) are documented in the Terpstra Editor source as taking 8-bit values (`0..0xFE`) packed as two nibbles. **The shipping firmware on Max's unit only honors the low nibble** — sending any non-zero high nibble breaks that board (notes stop registering until a reset). The clamp in HKL's `protocol.ts` builders is therefore 4-bit, and the lumadiag sliders are 0..15.

The read-back commands `0x3A` / `0x3B` still return the full byte (`hi<<4 | lo`), but in practice all valid stored values have hi=0 — useful as a sanity check that a board hasn't been corrupted.

Don't "fix" the clamp upward without first verifying empirically on the device — this was discovered the hard way.

`ThresholdData_N` holds these per-board values, one per line, in the order `storeKeyThresholds` writes them: max, AT max, min hi, min lo, CC sens, AT sens, CC-active threshold, AT trigger, Lumatouch off-delay, Lumatouch threshold. Factory defaults (`createKeyThresholds`, 1.5.0): `8 10 15 3 2 3 7 15 800 9`. Those defaults are the same in 1.4.0 (read from its `createKeyThresholds` on 2026-11-22). Max's unit, all five boards (2026-11-08 backup, unchanged on 2026-11-11): `15 10 15 14 2 10 7 15 800 9`, so `max` (8 → 15), `min lo` (3 → 14) and AT sens (3 → 10) are not stock.

**These per-board values sat under every piece of velocity work, unrecorded, and cost 18 counts of every key's timing window** (traced 2026-11-22). The sliders that set them (lumadiag, commit `92e99d3`) date from 2026-05-11: four days before the per-key tooling (05-15) and a week before the first velocity curve (05-17/18). The firmware mirror in `/home/max/lumatone/`, copied from the device on 2026-05-14, holds `8 0 3 1 2 0`, `8 10 3 1 2 3`, `15 10 3 1 2 3`, `15 0 3 1 2 0` and `15 10 3 1 2 3` for boards 1–5 (first six values): already not stock three days after the sliders existed (`min hi` 3 and `min lo` 1 everywhere, `max` 15 on three boards, the aftertouch values zeroed on two), and not yet the later uniform set. So `min hi` 15, `min lo` 14 and `max` 15 on all five boards were set between 2026-05-14 and 2026-11-08. Nothing records the session. The likely one (an inference from the dates and from what the docs of that week advised) is 2026-05-15…18: the guidance written on 05-17 for a key that "can't play loud" was to raise MIN, the per-board sliders were the only MIN control that needed no SSH, and 15, 15 and 14 are the top of their 4-bit range (`min lo` one under `min hi`). They were never written down because a slider talks to the device, the firmware saves it (`storeKeyThresholds`), and HKL keeps no copy; every document tracked the per-key `KeyData` and the curves instead.
- **What it cost**: a key's window is MAX − MIN − (`max` + `min lo`), so 29 counts of overhead where stock has 11. On the 2026-11-16 calibration that is windows of 13…78 (median 49) where stock thresholds give 31…96 (median 67); the largest per-key scale is 3.77 where stock gives 2.16, and ten keys need a scale above 1.5 where stock leaves four. The findings recorded since May about this unit's "narrow swing", its compressed velocity range and its dead keys at a raised MAX were all measured with those 18 counts missing.
- **Confirmed on the device** (Max, 2026-11-22): lowering `min lo` on the board holding (9, 0), the narrowest key, "fixes it immediately": the ≤1-tick bin became "much more difficult to reach on that key and near impossible on neighbors".
- **Since 2026-11-22 the device holds `min lo` 3 on all five boards** (`15 10 15 3 2 10 7 15 800 9`; saved in `tools/lumatone-cal/backups/keydata-20261122-220310/`, the slider change written to the files by the firmware, the key data unchanged). Windows are now 24…89, median 60, and the per-key scales regenerated from that save run 0.67…2.50 with five keys above 1.5.
- **`max` is not safe to return to 8 as things stand**: the note-on fires at MAX − `max`, and with the firm-level median in the files the ten narrowest keys' note-on points sit only 7–10 counts under what a gentle press reaches. Seven counts deeper leaves 0–3.
- **Since 2026-12-04 the device holds `min lo` 8 on all five boards** (`15 10 15 8 2 10 7 15 800 9`; it replaced 3; saved in `tools/lumatone-cal/backups/keydata-20261204-165519/`, key data unchanged from 2026-11-22). At 3 some keys had become unusable (Max, 2026-12-04): the touch that read 3 ticks every time on (3, 1) read anywhere from 6 to 55 on (3, 2), with several of its neighbors near the top of boards 3 and 4 behaving alike and getting worse over the preceding days, while the device's ten files were still identical to the 2026-11-22 save. Raising `min lo` to 14 on that board restored the key; 8 on every board is "much better". So the cause lies in the first counts above a key's stored rest, where the timer starts at MIN + `min lo`. Which cause is not established: a rest reading that sits at the start line (the one raw rest reading on record, PIC 1 key 0 on 2026-11-11, ran 0–7 against a stored MIN of 1) or first counts that a light touch or mechanical play crosses. Most keys were fine at 3, so it is particular keys, not a floor common to all. Windows at 8: 19…84, median 55; per-key scales 0.65…2.89, eight keys above 1.5. `min lo` is a trade: every count comes out of every key's window, and too few leave the timer start exposed on some keys. Only 3, 8 and 14 have been played.
- **Rule**: a setting that lives only on the device gets written down the day it is changed, with its previous value. `keydata-backup.sh save` captures `ThresholdData_N`; diff it against the defaults above before reasoning about windows.

### Per-KEY thresholds (via cmdSetMax/cmdSetMin) ARE full 8-bit

The 4-bit clamp above applies *only* to the per-board SysEx commands. The per-key threshold writes that happen when the controller starts (`setMaxPic` / `setMinPic` / `setAftertouchMaxPic` sending PIC commands `cmdSetMax`=67, `cmdSetMin`=68, `cmdSetAftertouchMax`=89) are full 0..254. Values in the `KeyData_N` files routinely reach 70+ and work fine. Don't conflate the two layers.

### MAX threshold direction: HIGH = stricter, not more permissive

"Abs. distance from MAX ADC to trigger" means how far the sensor reading has to move from its rest value before the key event fires. The PIC's reading is low at rest and rises with the press: its calibration routine learns a key once the running maximum exceeds the entry baseline by more than 22, and the key diagnostic display shows resting keys at the bottom of its scale. (This entry used to say rest = high, pressed = low; the rules below never depended on the direction.) So:
- **Higher MAX value → key must travel farther from rest before triggering** → if larger than the key's physical ADC swing, the key appears dead.
- **Lower MAX → light touch triggers**, at the cost of velocity compression toward fortissimo (shorter press-time measurement window).

For dead/weak keys, lower MAX. To recover compressed velocity range on weak-swing keys, *raise MIN* so the MIN-to-MAX gap shrinks proportionally. The gap is the press-time measurement budget.

### The PIC's calibration mode (0x24) can't be exited without hardware macro buttons

`sysexCallibrateKeys` (0x24) puts each PIC microcontroller into cal mode. Through firmware 1.4.x the PIC commits and exits cal mode only on its own hardware macro-button signal — not on anything the BBB sends over UART. There was no PIC command for "end calibration" in that firmware's command enum (1.5.0 adds one; see below). We verified this exhaustively (full disassembly of `decodePicMessage`, `setKeyboardMode`, `writeToPic`). When macro buttons are broken or disconnected, 0x24 calibration is unusable for that board and any subsequent SysEx threshold query for that board returns `STATE` (0x04) error until power-cycle.

Through 1.4.x the path forward with broken macro buttons was to skip 0x24 entirely and write per-key calibration directly into the running controller with `tools/lumatone-cal/keydata-live.py`. That script was tied to 1.4.0's binary and was retired on 2026-11-11, once 1.5.0 made the built-in routine completable (below); per-key numbers are now set by editing the saved `KeyData` files. See `docs/lumatone-calibration.md`.

**Firmware 1.5.0 (2026-11-08)** adds SysEx `0x52` (ConfirmCalibration), which sends the PICs a new UART command `0x6a` (`cmdCalibrationButton`): a macro-button press in software. With 1.5.0 on both the BBB and the PICs, 0x24 calibration can be completed without the buttons (exercised on Max's unit on 2026-11-11; next entry). Completing the built-in routine commits touch-learned values over hand-set KeyData, so back up `files/` first.

**What the 1.5.0 binaries say about `0x52` and the key diagnostic display (2026-11-09).** Read from `LumatoneController` (gdb) and the octave-board image (a PIC18F6xK22; disassembled with `tools/lumatone-cal/pic18dis.py`). Confirmed on Max's unit (2026-11-11): a macro button pressed and released takes its board out of calibration; holding one while pressing a key opens the diagnostic display; HKL's Cancel leaves a board in the display until both of its buttons are pressed. Confirm was exercised on 2026-11-11 (a full recalibration from HKL): all five `KeyData_N` were rewritten and `ThresholdData_N` stayed byte-identical. MAX came back as per-key learned values (36–101, median 72, against the old uniform 70), MIN as 0–8 (188 keys at 0), validity 1 for all 280 keys, and AT-MAX as 254 for every key (was 200): the key routine's threshold computation writes `0xFE` into a per-key array for each key (`0x1906`), so a confirmed key calibration resets that row, and an aftertouch calibration has to come after it to survive. The five keys Max had lowered by ear (PIC 4 keys 4 and 18; PIC 5 keys 12, 18 and 30) are five of the seven weakest keys by the firmware's own measurement (36–51). Pre-recalibration files: `tools/lumatone-cal/backups/lumatone-backup-20261108/`; the recalibrated set: `tools/lumatone-cal/backups/keydata-20261111-194608/` (a gitignored folder on Max's machine).

- **Starting**: `0x24` (keys) and `0x0F` (aftertouch; `0x25` is DemoMode, not aftertouch calibration), `F0 00 21 50 00 <cmd> 00 00 00 00 F7`: 11 bytes, board byte 0, anything else is answered ERROR. Both mark every responding board for its PIC's calibration routine.
- **The mode gate**: in key or aftertouch calibration mode `decodeMidiMessage` answers every command except `0x52` with STATE (4) before dispatch — pings, GETs and color frames included. (Demo mode passes only `0x25`, pitch/mod calibration only `0x26`, expression-pedal calibration only `0x38`.) The mode returns to normal in `checkKeyboardModeDone`, once every board has sent its calibration-done message, so a `0x52` ACK is not yet the end of the mode.
- **Ending**: `F0 00 21 50 <board> 52 <value> 00 00 00 F7`, 11 bytes exactly. Board 0 = every responding board, 1–5 = one PIC. Value 0 = cancel, 1 = confirm; any other value or board is answered ERROR (3), and outside key/aftertouch calibration mode the answer is NACK (0).
- **PIC side**: the key-calibration routine (`0x121C`) ends on one of two things, each checked once per scan pass: a UART `0x6a` (`0x4392`), or a button event from the PIC's own interrupt handler (`0x4E54`). In calibration mode the handler posts an event when a macro button is **released** after at least 5 timer ticks down, carrying the button's id: 1 for the button on PORTE bit 4, 2 for the one on bit 2. Id 1 returns before the threshold computation with the save flag clear (cancel); id 2 computes and saves (confirm). `0x6a` maps onto the same two results (flag 0 = id 1, flag 1 = id 2). So each board's two macro buttons are that board's own cancel and confirm, and a tap takes that board alone out of calibration (Max, 2026-11-11: pressing either exits the board). The aftertouch routine reads the same two sources (`0x208C`, `0x2256`) and treats them the same.
- **BBB side** (`decodePicMessage`, same logic in 1.4.0): a PIC's calibration-done message with a zero save flag only leaves cal mode. A non-zero flag queues GetMax, GetMin, a third query (flag bit `0x200`, not identified) and GetAftertouchMax, and the replies are copied into `boardId[]` and written by `storeKeySetting`: `KeyData_N`'s MAX and MIN rows, and the AT-MAX row, are rewritten. Nothing on the calibration path writes `ThresholdData_N`.
- **The diagnostic display is an inner loop of the key routine**, in 1.4.0's PIC image too, and only a *held* button reaches it. At the moment a key first registers (its swing passes 22 and it is marked learned), the routine reads the two button pins directly (PORTE bits 2 and 4); if either is down, it enters a loop that repaints every key from its ADC value. That is the release notes' "hold down either preset button and press any key". A button pressed and released with no new key registering meanwhile is a cancel or confirm instead (above). The flag that allows the loop is set unconditionally at entry, whether the routine was entered by holding both macro buttons at power-up or by `0x24` (PIC command `0x5E`). The loop ends only when both pins are down together, which clears the save flag; the button releases that follow are ordinary end-of-calibration events, so the board then leaves calibration with nothing saved. `0x6a` can neither enter nor leave the loop, and a board in it does not poll the UART: a `0x52` sent meanwhile is not seen by that board. A board with exactly one working macro button can enter the display and never leave it (power-cycle). The first reading (2026-11-09) said a button press alone opens the display: it had not traced the interrupt handler, and Max's hardware observation corrected it.
- **What the diagnostic colors mean** (`0x3264`): the color is a function of the key's raw 8-bit sensor reading alone (an 8-sample average, `0x48D0`); no threshold, `KeyData` value or baseline enters it. 0 exactly is purple (red + blue); 1–62 runs blue → cyan, 63–126 cyan → green, 127–190 green → yellow, 191–254 yellow → red; 255 exactly is white. The reading is low at rest and rises with the press. A resting key that flickers between blue and purple is a reading toggling between 0 and 1: its rest level sits at the very bottom of the ADC's range. About half the keys on the two boards Max can reach do this (2026-11-11). The color a key reaches at full press is its usable swing.
- **What the key routine stores, and how play mode uses it** (read from the 1.5.0 PIC image and `LumatoneController`, 2026-11-16). At entry the routine fills a per-key rest array (`0x1A8`) with a 32-sample average of each key's reading and copies it into a peak array (`0x597`). On every scan pass it takes an 8-sample average of each key (capped at 253) and keeps the running maximum in the peak array; a key is learned once peak − rest exceeds 22. Confirm (`0x178C`) stores the two arrays unchanged: **the MAX row is the highest reading the key reached at any moment of the routine, and the MIN row is its rest reading when the routine started**, with validity 1 when peak − rest is at least 23. No margin is applied and nothing is averaged over presses, so one hard squeeze sets a key's MAX. In play mode (`0x1916`) the press timer starts when the smoothed reading reaches MIN + `min lo`, the note-on fires when it exceeds MAX − `max`, and the note is released below MIN + `min hi`: the per-board values of `ThresholdData_N`, which `setMinThresholdPic` and `setMaxThresholdPic` send to the PIC unscaled. The note-on carries the number of scan passes between the two crossings. A key's timing window is therefore MAX − MIN − (`max` + `min lo`) sensor counts: 29 counts of overhead on Max's unit (15 + 14), 11 with the factory values (8 + 3). The overhead is absolute, so a key with a small swing times a smaller share of its travel and reads louder at the same touch: with the 2026-11-11 values the window runs from 7 counts (PIC 5 key 18) to 71, median 42. The five MAX values Max had set by ear on the old uniform calibration sit 9–14 counts above those keys' learned peaks, which put their note-ons 1–6 counts below the peak.
- **A run's key-to-key pattern is repeatable; its overall level is not** (three confirmed runs on Max's unit, 2026-11-11 and two on 2026-11-16; `tools/lumatone-cal/keydata-compare.py`). MAX correlates at 0.96–0.97 between any two runs over the 280 keys, and the rest readings never moved by more than 2. The third run read 5.4 counts above the second on average, by about the same amount on every board and at every swing size (a fit of run 3 on run 2 has slope 1.02), and 7.1 above the first. With each run's mean removed, a key's spread over the three runs has a median of 2.6 counts and a 90th percentile of 5.6, against a spread between keys of about 10: the pattern is 97% of the variance. The twelve keys with the smallest timing windows were the same in all three runs, and each key's distance from the same slot on the other four boards correlates at 0.92–0.94 between runs. Slot position alone explains about half of the variance in MAX. **The level is how firmly the keys are pressed**: runs 1 and 2 bottomed each key as gently as possible, runs 3 and 4 (the fourth saved the same evening, made to replicate the third) used a firmer, consistent force, and the two firm runs landed at mean MAX 78.9 and 78.4 against 71.8 and 73.5. Pressing technique changes little else: with levels removed, two runs disagree by 2.4 counts (standard deviation of the per-key difference) gentle against gentle, 2.9 firm against firm and 2.5–3.2 across techniques, and two independent estimates of the firm-minus-gentle difference per key correlate at only 0.17–0.19. A handful of keys do respond differently to force in both firm runs (board 1 (−11, 3): 99 / 102 / 117 / 113; board 4 (4, 0): 71 / 70 / 72 / 70). A single key can still jump in one run: board 5 (12, 0) read 49 / 46 / 53 / 72.
- **SysEx `0x35` (`sysexSetSampling`) streams one key's raw sensor reading, in normal mode, on any board** (traced and exercised 2026-11-11; no macro buttons involved). `F0 00 21 50 <board 1–5> 35 <key 0–55> <state> 00 00 F7`: `SetKeySampling` stores `rawsamplinginfo = {board, key, state}` and sets bit 0 of `picMessage1Flag` for all five boards; `writeToPic` then sends each PIC command `0x66` with on = 1 only for the named board when state is 1. While on, that PIC's per-key routine (`0x1916`, run once per scan for note-type keys) sends `[0x66, key, reading]` whenever its transmit path is free — the same 8-bit reading the diagnostic colors are computed from. The controller does not return the value over MIDI: `decodePicMessage` passes it to `writeKeySample`, which prints the value alone (`"%i\n"`) to standard output, which is the systemd journal (`journalctl -u lmtn_gpiosetup`, readable by `debian`; RAM-only, 8M cap). That output is block-buffered and reaches the journal in irregular bursts whose trigger was not found, and it carries no key label, so it suits one key at a time. Labeled values are in the controller's receive buffer instead: `fromPicBuffer` (`0x9e780` in 1.5.0, a static non-PIE address) holds `30 66 <key> <reading> FF` between messages, readable through `/proc/<pid>/mem` as root; polling it every 0.5 ms caught about 16 samples a second. Only one key samples at a time (the last `0x35` wins), and state 0 stops it. First real reading: PIC 1 key 0 rests at 0–7, median 4. No scan tool was built: Max deferred it (2026-11-11) until there is a concrete need for per-key sensor diagnostics; it would be a more direct version of the per-key velocity statistics in Calibrate Keys. An earlier note here said nothing in the SysEx dispatch triggers this path; that looked only for callers of `setRawSamples` and missed the setter.

HKL drives all of this from Calibrate Keys (`lumatone/keycal.ts`, architecture/hkl.md → Built-in calibration); `tools/lumatone-cal/keydata-backup.sh` saves, verifies and restores `KeyData_N` / `ThresholdData_N`. `restore` was first run against the device on 2026-11-11, with files identical to the device's: the ten files came back with fresh modification times, unchanged owner and mode, and matching checksums. It has not yet been followed through a power cycle with changed values.

### Macro buttons in normal mode: a tap is reported on release, a 240-tick hold saves the preset, and a Program Change only accompanies a preset switch

Read from the 1.5.0 binaries on 2026-11-11 (`LumatoneController` with gdb, the octave-board image with `pic18dis.py`); the timings below are computed, not measured. On Max's unit (2026-11-11) HKL's re-push on the end marker, below, was confirmed to work after a preset-button press; nothing else here was exercised on hardware. The question was whether firmware 1.5.0's Program Change setting (`0x53`) lets the macro buttons act as host controllers, such as hold a button and press a key.

- **The PIC decides tap or hold, and reports neither while the button is down.** Its Timer1 handler (`0x0128`) counts ticks per button while the pin is low. On release with 5 ≤ ticks < 240 it posts a tap, sent to the BBB as UART `0x4F` (`cmdSetProgram`) plus the button id; at exactly 240 ticks still held it posts a long press, UART `0x50` (`cmdStoreProgram`). A release under 5 ticks, or after the long press, sends nothing. There is no press message and no release message. While both buttons are down, a button's counter advances only while it is at least the other's. Tick length is computed, not measured: `T1CON = 0x37` (Fosc/4, 1:8), reload `0x9E57` (25,001 counts), `OSCCON = 0x70`, `OSCTUNE = 0x40`, config `FOSC = INTIO`, `PLLCFG = 1`, which is 12.5 ms at 64 MHz, so a tap is 62.5 ms to 3 s and the long press fires at 3 s.
- **BBB, tap (`decodePicMessage`, type `0x4F`)**, handled only when `lmtn_state` is normal: preset = `(PIC − 1) × 2 + id − 1`. If it differs from `currentProgram`: `changePreset(preset)`, then, if `progchange_flags` bit 0 is set, `SendMidiProgramChange(progchange_channel, preset)` (`Cn pp`), the binary's only call to it. If it equals `currentProgram`: nothing, except that with `presetColoursOverridden` set (by `presetLightsOff`, which every `0x55` frame calls; `changePreset` clears it) the preset is reloaded through the same `changePreset`; no Program Change either way. So the Program Change always follows a preset switch, never replaces one, and a second tap of the same button is silent.
- **Ten taps in a row on preset 0's button toggle demo mode** (`demo_manualentry` counts them, and any other button's tap resets the count), in normal and demo mode alike.
- **BBB, long press (type `0x50`)**: sets `currentProgram` to that slot and writes the live configuration into it (`storeProgram` per board, the four lookup tables, `PresetSettings`, `PresetPeriph`, `CurrentProgram`). Nothing is sent to the host.
- **`changePreset`** clears `presetColoursOverridden`, writes `CurrentProgram` (the device then starts in the tapped preset), reloads that preset's velocity, fader, aftertouch and Lumatouch tables, `PresetSettings` and `PresetPeriph` from disk, syncs the directory, and sets flag `0x400` (set program) for every board. It touches no key map and no color. The Program Change, when enabled, is written to MIDI as soon as it returns, before any PIC has been told.
- **The switch, per board.** `writeToPic` sends one command per board at a time, the highest-priority pending flag first: … one light `0x100000`, one key type `0x200000`, red `8`, green `0x10`, blue `0x20`, types `4`, lights `0x40`, set program `0x400`, macro lights `0x1000`, …, app init `0x800`. The PIC's set-program handler (`0x0A92`) switches off its scan and button timer interrupts and clears its key tables, then acks. On that ack `AckBitClear` calls `loadProgram(currentProgram, board)`, which overwrites the board's notes, channels, types and colors in `boardId[]` from the preset's `Program` file, and queues types, red, green, blue, lights, macro lights, the interaction and aftertouch flags and `cmdAppInit` (`0x52`), whose PIC handler (`0x0AC8`) restarts the timers. A board's keys are dead from its set-program to its app-init.
- **End marker.** When the last responding board acks app-init, `programResetMidi` sends `B0 7B 00` (All Notes Off) then `B0 79 00` (Reset All Controllers), once, on channel 1. After a tap the host sees `Cn pp` (if enabled) at the start of the switch and this pair at its end. HKL re-pushes its layout, flags and colors on the pair (`watchPresetSwitch`, `lumatone/sync.ts`; architecture/hkl.md → Auto-sync); before 2026-11-11 it ignored both, so a preset-button tap left it out of sync with the device until a reconnect.
- **Host writes during the switch race it.** No host command is refused while `0x400` is pending (the only BUSY is `midibuffer.status == system_busy`), and everything a host can queue for a PIC (a `0x55` frame's red, green, blue and lights, `0x01`'s one light, `0x00`'s one type) outranks set-program in `writeToPic`. A frame or key write that reaches a board before its program ack is applied, ACKed, and then overwritten by `loadProgram`; one that arrives after the ack sticks. No ACK is ordered behind the switch, so the `7B`/`79` pair is the only signal that every board has finished.
- **Incoming Program Change** (`receiveChannelByte`): with `progchange_flags` bit 1 set, a `Cn pp` on `progchange_channel` with `pp` ≤ 9 and ≠ `currentProgram`, in normal mode, calls `changePreset(pp)`. It sends no Program Change back.
- **`0x53`** (`setProgramChange`): flags 0–3 and channel 0–15, anything else ERROR; stored and persisted (`storeProgramChangeSettings`). There is no flag that suppresses the preset switch.

**Implication**: the host can see a tap (on release) and can never see a hold. A host that re-pushes its own state after a tap can do so reliably only after the `7B`/`79` pair, which means the preset's colors are on the keys, and the preset's key map is live, from each board's load until that re-push lands. Durations are unmeasured.

### In-memory per-board state (`boardId[5]`) is indexed by PIC number, NOT spatial board

Two related quirks compound:
1. Boards 3 and 4 are physically swapped on Max's unit, so spatial position ≠ PIC number. The swapped mapping `[1, 2, 3, 5, 4]` translates spatial→PIC (in HKL, gated by the `swapBoards34` toggle; the Python scripts take `--swap-boards-34`).
2. The controller's in-memory per-board state (`boardId[5]`, one 638-byte `board_properties` each; earlier notes called it `kbd_preset_params`, which is really a 5-byte flags struct) and the on-disk `KeyData_N` files are indexed by **PIC number** (the BBB doesn't know about the physical swap; it only sees electrical wiring). Memory slot `i` (0..4) corresponds to `KeyData_(i+1)` and to PIC `i+1`.

When poking memory for a key at HKL coords (q, r): compute `sysex_board = [1,2,3,5,4][board_group]`, then memory slot = `sysex_board - 1`. Using `board_group` as the slot index reads the WRONG board (the one physically swapped with the intended one).

### `writeToPic` doesn't clear bits — clearing happens in AckBitClear, and only for SET commands

The controller's `writeToPic` dispatches based on bits in `picMessage0Flag[board]` but never clears them. Bit-clearing happens when the PIC acks the command, dispatched by `AckBitClear` keyed on the cmd byte. For GET commands (`cmdGetMax`=76, `cmdGetMin`=77, `cmdGetAftertouchMax`=96), `AckBitClear`'s case is the default no-op — the GET response is data, not a simple ack, and is handled by a different path in `decodePicMessage`.

Practical consequence: setting bit `0x4000000` (the cmdGetAftertouchMax dispatch bit) to spoof "calibration complete" causes the BBB to send the query repeatedly until something else clears it. Don't assume bit persistence means writeToPic isn't running; check by other means.

**Firmware 1.5.0:** one more path clears bits. `markBoardNotResponding` drops every pending bit of a board it marks dead (> 3 s with commands pending and no reply, or a data line stuck high), after answering the host's in-flight `0x00`/`0x01` with ERROR (3).

### Velocity randomness is NOT a noise-floor problem

Plausible theory that turned out wrong: with MIN=0, rest-position sensor noise crosses the MIN threshold randomly before the real press starts, jittering the press-time measurement and producing random-looking velocity output. The theory predicted "raising MIN above each key's noise floor will eliminate the randomness."

Empirically refuted: Max's keyboard with MIN=0 across all 280 keys shows **zero keys with CV > 0.3**. The "random velocity" symptom Max originally reported was actually a different problem masquerading — keys with constrained velocity range (Cluster B: p5≈50, p95≈90) feel inconsistent because the *narrow* range gets stretched across the user's intended dynamics. CV is low; range is what's wrong.

Don't chase the noise hypothesis. Diagnose with p5/p95, not CV.

### Velocity = inverse press-time; MIN and MAX are independent monotonic knobs

> **2026-11-22**: the mechanics below are right, the advice built on them was not. Shortening a key's window to raise its velocities throws away press-time resolution, and doing it board-wide through the `min lo` slider cost this unit 11 counts of every window for six months (the `ThresholdData_N` entry above). Keys are evened out by HKL's per-key press-time scale, and the response by the Lumatone curve (architecture/engine.md → Velocity architecture). There is no per-key gain any more.

`press_time = time(ADC reaches rest+MAX) − time(ADC reaches rest+MIN)` (the reading rises with the press). Press-time → bin → velocity LUT lookup. With identity LUT: shorter press-time = higher velocity.

- **Raise MIN** → timer starts later (smaller ADC traversal) → press-time *shorter* → velocity *higher*
- **Raise MAX** → timer ends later (larger ADC traversal) → press-time *longer* → velocity *lower*

Opposite directions. Both apply per-key (0..254 each in KeyData_N). Use MAX to drop the floor (p5), use MIN to raise the ceiling (p95). They cannot independently expand both ends — you're scaling and shifting a monotonic transform of press-time. The intrinsic dynamic range of any key is bounded by its physical ADC swing × the user's hand-speed range; threshold tuning only positions the velocity distribution within that envelope. Residuals beyond that are HKL's job (per-key gain + global curve in `velocityCal.ts`).

### Use p5/p95 to diagnose per-key calibration, not mean/CV

> **2026-11-24**: the per-key statistics this entry reads from (the scatter, the outlier lists, the Collect switch) were removed from HKL with the rest of the Calibration panel's rework: nothing was derived from them, and the per-key scales come from the calibration alone (decisions.md 2026-11-24). What follows is history.

> **2026-11-22**: p5/p95 remain the right statistics, but the target zone and the three failure modes below were defined on the tables and thresholds of May 2026 (and on a unit that from the next power cycle ran its preset's tables). On the one-tick table a raw velocity is 128 − ticks; a key that sits apart from the rest in the scatter has a different timing window, and its fix is the per-key scale, not MAX or MIN.

The natural metrics for "what's this key's realistic velocity range during normal play" are the outlier-rejecting percentiles, not the moments. lumadiag's per-key velocity statistics scatter plots (p5, p95) per key. The target zone is upper-left (p5 ≤ 30, p95 ≥ 100). Three failure modes diagnose directly from position:

| Position | Symptom | Action |
|---|---|---|
| Right of p5=30 line | Can't play quiet | Raise MAX |
| Below p95=100 line | Can't play loud | Raise MIN (or raise MAX if also right of floor line) |
| Near the y=x diagonal | Narrow range | Raise MAX; accept hardware ceiling; HKL gain/curve compresses low end |
| Top-right corner | Saturated high (Cluster A) | Raise MAX |
| Mid-diagonal (Cluster B) | Stuck middle | Raise MAX or MIN depending on which end matters more |

### Per-key calibration converges in 3-4 passes of bulk-raise + per-key rescue

> **2026-11-22**: kept for the mechanics of editing many keys at once. The goal it served, raising MAX across the board to widen the velocity range, was pursued with `max` 15 and `min lo` 14 on every board, 18 counts short of the stock window.

When raising MAX globally to widen the velocity range, *some* keys (with small physical sensor swing) go dead at the new threshold. The cheap convergence pattern is asymmetric: raise globally, find casualties, rescue individually. `tools/lumatone-cal/keydata-live.py --bulk-raise <section> <value>` only writes keys whose current value is below the target, preserving prior per-key rescues across iterations.

Typical sequence: `--bulk-raise 1 100` → play → rescue ~10 keys → `--bulk-raise 1 130` → play → rescue ~3-5 keys → `--bulk-raise 1 160` → play → fewer rescues. Stop when further raises stop helping the "Can't play quiet" outlier list. ~1 hour total, vs. days of per-key bottom-up.

Do NOT use `--bulk` (without `-raise`) once you have rescues — it's unconditional and will clobber them.

`keydata-live.py` was retired on 2026-11-11 (it wrote the 1.4.0 controller's memory; git history has it). The pattern still holds for edits to the saved `KeyData` files, at one power cycle per pass instead of a live change, and the same warning applies to replacing a whole row once single keys have been rescued.

### Blending LED colors linearly makes a moving pattern pulse; blend in OKLab (2026-11-09)

The Lumatone ref slide first blended each key's three neighboring cell colors linearly in LED values. That conserves the board's total light exactly, yet Max saw the brightness pulse, worst where dark and light keys meet. Perception is compressive: the same light spread over two or three mid-level keys reads brighter than one bright key beside a dark one, so every moment the key centers sat on cell boundaries read as a flash, once per lattice step crossed. The palette makes it large: dark variants top out at 0x59 against 255, and the halfway blend read +3 to +5 L* above the resting pair. It was not the LEDs being brightest at key centers — each key's light shape never changes; only the number of keys sharing the light does.

Blend in a perceptual space: OKLab, treating LED values as linear light, held every hue at 0.0 L* (per-channel gamma 2.2 over-corrected pink and purple to −2.4). Whether LED values are linear in light was an assumption until checked: neither octave-board PIC image has a brightness lookup table. Any future animation that blends LED colors (rotations, fades) should use the same OKLab blend (`apps/hkl/src/lumatone/oklab.ts`).

### OKLab distances from `lumatone/oklab.ts` model the LEDs, not the screen, and are unproven for hue (2026-11-10)

`hexToOklab` reads a hex as linear light, the LED model of the slide work above. A contrast figure computed with it is therefore an estimate for the Lumatone, not for the canvas, and it assumes the LEDs have sRGB primaries; the hardware check behind the model was about lightness in blends, never hue discrimination. Evidence that it is not what Max's eye optimizes: the seven LED-tuned hues come out uneven under it (0.092 green→teal against 0.166 teal→blue). An "equal contrast" pair solved with it (the fourths cycle's amber and aquamarine, 2026-11-10) was implemented and Max rejected it at sight, on the Lumatone and on screen: aquamarine was 3° from teal, nothing sat in yellow or green, and the two new neighbors read as complementary.
- **Equal color distance is not even hue spacing.** OKLab distance mixes lightness with hue, and the palette's lightness varies a lot (pink is far darker than yellow or teal). The three "equal" steps pink → amber → aquamarine → blue were 71°, 103° and 75° of hue apart; read as sRGB they were not even equal (0.190, 0.279, 0.328; 48°, 108°, 92°). To smooth a hue wheel, space the hue angles.
- **A solve that lands on an existing color is a warning.** The answer sat 7° from orange and 3° from teal, which is "drop yellow and green", the hole the design was avoiding; it was reported as familiarity.
- **The palette is the ruler, not a color model.** The seven hues are equal steps by Max's eye on the LEDs, so "even" means even in their own step count: pink → blue is five steps, and its thirds are 2/3 of the way from orange to yellow and 1/3 of the way from green to teal (what shipped: dandelion and spring green, derived in `hueC`). A second attempt, even OKLCH hue angles, was still wrong, because the models disagree with the palette most in exactly that stretch: they put green → teal at 21° and teal → blue at 95° where the palette has one step each, which pushed the second hue past teal toward blue and left nothing near green. Interpolate between the hues he tuned; do not re-derive their spacing.

A hue also has one angle: the dark variant is derived from the light variant's hue, never solved separately (pink's dark, 15° off its light, is a standing exception nobody can account for; leave it).

### Cutting the Lumatone's power right after a write can leave the file zero-filled (2026-11-08)

The BBB's root filesystem is ext4 on eMMC with ordinary writeback: a file written over SSH sits in the page cache until the kernel flushes it. On 2026-11-08 the 1.5.0 firmware package was `scp`'d to `/home/debian/` and the Lumatone power-cycled seconds later; the file came back at its full 562,805 bytes, every one of them zero. The installed 1.4.0 `lmtn_launcher.sh` runs under `sh -e`, so its `tar` failure aborted the launcher before it started the application, and every boot stalled with all five boards frozen mid-rainbow (the PICs never got their init). The same package re-uploaded and followed by `sync` on the device survived the identical power cycle and installed cleanly.

Before cutting power after any write to the device — a firmware package, a hand-copied KeyData file — run `sync` over SSH (no sudo needed) or use `sudo reboot`, which flushes. `tools/lumatone-cal/keydata-backup.sh restore` runs `sync` itself before it reports done. The firmware's own settings writes (`storeKeySetting`, `storeKeyThresholds`) fsync.

---

## Tuning math

### r is the fifths axis, NOT the minor-thirds axis

Easy to misremember because the layout is called "Harmonic Table" and minor thirds have a natural place in harmonic tables. The r axis is **fifths** (3:2). Minor thirds are a derived direction (−1, +1) in (q, r). Verified empirically: lattice (0, 1) produces a frequency ratio of 3/2 above A3, i.e., a perfect fifth — not a minor third.

### Uniform-septimal qm=2 = B-d1-upper: derivation gotcha

The 7-limit (`tuning='7'`) mode makes every `qmod3=2` cell B-region with `(aDepth=1, aUpper=true)`. The non-obvious payoff: this places the harmonic 7th (7/4) of every qm=0 Pythag-spine cell exactly **two rows up in qm=2 at the same `r`** (the qm=2 cell at r=R+2 is 7/4 of the qm=0 cell at r=R, octave-equivalent). The geometry works because the qm=2 B-d1-upper syntonic adjustment cancels against the (q+1) major-third stack relative to the qm=0 reference.

Common confusion when reasoning about chord shapes in this mode:
- Half-diminished 7th = dom7-with-9th-replacing-root. Rooted at qm=1, NOT qm=0. From qm=1 r=R the four tones live at `qm=1 r=R (5)`, `qm=0 r=R+1 (6)`, `qm=2 r=R+2 (7)`, `qm=0 r=R+2 (9)` — gives 5:6:7:9 exact.
- Major triad still 5-limit-pure (4:5:6) via qm=0 + qm=1 of the same r. Septimal adjustment only touches qm=2 cells.
- 5-limit minor triad (10:12:15) is unreachable on a three-wide band. Minor in this mode is Pythagorean (32:27, via qm=0) or septimal subminor (7:6, via qm=2). Use `'5'` mode when you want 5-limit minor. On six- and twelve-wide bands the original qm=2 column is 5-limit and only its copy is septimal (2026-11-19, docs/architecture.md → Septimal's copy rule), so both kinds of minor are there.

### Octave-consistency in the 88-cell picker requires octave-normalized tiebreak

`compute88PianoCoords(refQ, refR)` walks MIDI 21..108 and picks the (q, r) per MIDI that minimizes TH to the ref. TH ties happen often (especially in 7-limit, where a B-region cell can tie TH=0 with the natural-lineage cell because the syntonic adjustment cancels against the (7,−4) shift's comma). The tiebreak has to keep each pitch class on its own ref-aligned octave lineage, otherwise Eb3 and Eb4 end up at different enharmonic spellings.

Correct tiebreak: `|proj − PROJ_PER_OCT · round((midi − refMidi) / 12)|` where `proj = 7(q − refQ) − 4(r − refR)` and `PROJ_PER_OCT = 21`. At the ref's MIDI this is `|proj|` (target = 0). At ref+12 it's `|proj − 21|`. Each pitch class collapses toward its own ref-aligned octave lineage.

Three earlier attempts that failed:
- **Zero-centered `|proj|` tiebreak**: works at the ref's octave; at others, the picker can pick a syntonic sibling and visually relocate the ref outside its own 88-cell footprint. Broke the "ref ∈ footprint" invariant.
- **Largest-`proj` tiebreak**: monotone, broke 469 octave-consistency cases empirically.
- **Minimum-`|proj|` Manhattan**: same as zero-centered at the ref's octave; same breakage.

The picker is `apps/hkl/src/tuning/picker.ts` (wrapped by `compute88PianoCoords` in `render/draw.ts`).

### A constraint copied from another app outlives its reason (2026-10-30)

HKL's ref validator required every cell of the 88-cell footprint to spell within ±3 accidentals, "matching Composer's own clamp" (2026-05-21). Five days later Composer lifted that clamp, a Verovio-collision workaround rather than a musical limit (decisions.md, 2026-05-26), but HKL's copy stayed five months. It brought an 11-minute offline probe, an 862 KB generated table (≈683 KB of the minified bundle, for a dotted outline) and an outline clipped at the probe's scan edge. A limit mirrored from another app needs a pointer to its source, and the source's change needs a sweep for its mirrors. The rule is now the piano range (decisions.md 2026-10-30).

### Brute force over refs hid a finite symmetry (2026-10-30)

The piano canvas height came from a hand-pasted table: the footprint's extent over W × 7 sampled refs (one band × refR ∈ [−3, 3], a range nothing enforced). Against every ref it was short in 45 of 144 entries, by up to 246 px. But the footprint relative to its ref depends only on the mapping, mode, banding and the ref's position in band, so W stitched footprints cover every ref exactly: 2W picker runs at runtime, no probe (docs/architecture.md → Piano canvas height). Before sampling a space, look for the symmetry that makes it finite.

### Pre-distribution code is allowed to break its own intermediate states

While HKL is unreleased, prefs / `.hkr` schema migrations from the user's *own* intermediate experiments are dead weight. The whole-codebase purge in 2026-05 deleted: the `'7-legacy'` tuning mode (`septimalMode='global'`, septimal seam-shift UI, 6-shift V7-legacy intersection cache), the 3-layout system (`curLayout`, `setLayout`, `applyLayoutImmediate`, `layoutShifts`, ♭/♮/♯ button group, ArrowLeft/Right cycle, QWERTY transpose ▲/▼), the `migrateTuningMode` / `normalizeRotation` / `isLayoutId` validators, and the `qwertyTranspose` snapshot field. Replaced with strict-validation persistence: any unrecognized scalar pref reverts to default; any unrecognized pref key is dropped.

This wouldn't be acceptable in a distributed app. Pre-release it's the right tradeoff: every retained migration is one more bit of state you have to keep working forever, and the only existing user is also the developer.

### `reduce()` on large ratios loses precision past 2^53

JS numbers are 64-bit floats; integer precision breaks at 2^53. Several reference intervals (Pythagorean comma 531441/524288) and any compound interval crossing many octaves can hit this. Solution: use the exact prime exponent vector `e = [e2, e3, e5, e7]` returned by `reduce()` rather than dividing num/den. Trial-dividing num/den silently produces wrong results.

### Octave-multiple naming uses ET-style ordinals when commas are absent

Pure octave multiples (no reference interval, no commas) render as "perfect octave" / "perfect 15th" / "perfect 22nd" etc., matching ET conventions. Compound forms with commas like "2 octaves − syntonic comma" use `octStr` instead. Don't unify these — they reflect different musical situations.

### Interval naming must be spelling-driven, not ratio-driven

`intervalName(num, den)` — the prior ratio-only API — picked its base interval by Tenney-height ranking against a REF table. That collapsed enharmonic spellings: F#→D in V mode (rings near Pythag m6 + schisma) printed as "augmented 5th + syntonic comma" because aug 5th (25:16, TH ~8.6) outranks Pythag m6 (128:81, TH ~13.3) and both decompose to one comma. Same cents, same exponents, but two valid spellings; the scorer chose the wrong one.

Fix: feed coordinates to the naming function (`intervalNameFromCoords`), classify the spelling first (`classifyDiatonic` → `(ord, qual, extraOct)`), look up the Pythagorean reference exp from the spelling (`pythagRefExp` — closed-form, no table), then decompose the residual into commas. The spelling is the ground truth; the ratio is downstream. Side benefit: any niche Pythagorean ratio (Pythag d4 = 8192:6561 etc.) self-names via the algorithmic default `"Pythagorean <bare>"` for free — no per-class table entry needed.

Corollary: callers that only have `num:den` cannot do spelling-driven naming. There are none in the codebase now, and adding one would silently regress to the old bug. If a future caller appears, it must thread coords through, not invoke a ratio-only shortcut.

### Equal mode interval naming must use letter distance, not lattice displacement

`equalIntervalName()` computes intervals from actual `noteName() + keyOctave()`, NOT from raw lattice displacement `(2·dq + 4·dr)`. Band structure means lattice displacement and letter distance can diverge in Equal mode (where the band concept doesn't apply). Use the letter-distance path or you'll mislabel d2 vs A1 etc.

### Equal mode "rational interval" coloring uses `semis % 12`, not the ratio

In Equal mode, only octave-equivalent intervals are rational (unisons, octaves, and their enharmonic spellings: d2, A7, dd3, AA6, …). The check is `semis % 12 === 0` — green if true, red otherwise. The ratio-based TH coloring used in 5/7-limit doesn't apply because every other ET interval is irrational.

### `TuningMode` is dual-defined and exhaustive-Records propagate

`TuningMode` is declared in **two places** that must stay in sync: `src/state/persistence.ts` (HKL-side full app state) and `src/shared/freq.ts` (shared with Composer, kept self-contained so Composer-side modules don't pull in HKL state). When adding a new mode, you must update both type aliases AND the `TUNING_MODES` array in `freq.ts` — TypeScript won't catch the mismatch in `freq.ts` because nothing imports both definitions in a way that compares them.

Adding a mode also requires extensions in every `Record<TuningMode, …>` site (typecheck WILL catch these as exhaustiveness errors). Known sites: `MODE_LABELS` in `composer/notation/retune.ts`; `TUNING_LABELS` in `composer/setupDialog.ts` and `@hkl/shared/freq.js` (HKL's, moved out of `bridge/hkl-side.ts` on 2026-11-17). Plus `isTuningMode` guards in `persistence.ts`, `recording/hkr.ts`, `composer/main.ts`, and `bridge/hkl-side.ts` (these are runtime guards, not exhaustive Records — typecheck won't flag missing entries). The selector `<option>` in `index.html` and `tuningDescription()` in `bridge/hkl-side.ts` are also required for the mode to be selectable and bridge-broadcasted.

### V mode dispatches diverge from Pythagorean in three non-obvious places

V mode reuses Pythagorean's region structure (same A_D1_LOWER for qm=1, A_D1_UPPER for qm=2) but diverges in three handlers that *don't* go through `regionInfoWithState`:

1. **`freqAt`** (`src/shared/freq.ts`) multiplies by `Math.pow(SCHISMA, b)` — the per-band schisma drift, separate from the qm shifts.
2. **`jiRatioWithState`** (`src/tuning/ratios.ts`) adds `db × (−15, +8, +1, 0)` to the prime-exponent vector after the standard region adjustments — the schisma's prime decomposition (3^8·5/2^15). Without this, cross-band intervals would compute incorrect ratios and the analyzer wouldn't surface "octave + schisma" annotations.
3. **`keyColorVariant`** (`src/render/colors.ts`) computes a dedicated V-mode index — `chainStep = floor((2q+1)/3)`, `idx = (5 − midiOct − 2·chainStep) mod 7` in `hueCycle`. V mode is the *only* mode that bypasses the SC-sibling redirect, because octave invariance is broken; color tracks M3-chain position instead. The chain crosses bands: qm=1 of band b pairs with qm=2 of band b+1.

If you add a V-like mode in the future, mirror all three. Region info alone isn't enough.

---

## Audio engine

### `commitRampSync` must integrate in-flight ramps before starting new ones

Rapid `sRampFreq` calls (e.g., during fast transposition) will race if the new ramp doesn't first integrate the in-flight ramp's current position into the source anchors. Symptom: voices snap back to old frequencies mid-ramp. Solution: `pendingRamp` identity check; cancel stale re-anchors; position-based wrap check.

### Wrap-aligned segment switching: never use `source.loop = true`

All sample wraps go through `scheduleSegmentSwitch`. Native looping doesn't compose with crossfade scheduling, ramp races, or the `validStartsByEnd` graph. If you find yourself wanting `loop = true`, you're solving the wrong problem.

### Polyphonic aftertouch handover needs velocity anchoring

When the first AT message arrives for a voice, you can't just snap voiceGain to the AT value — you'd discontinuously change loudness mid-note. Solution: store the velocity-implied initial gain at note-on, ramp from current gain to AT-implied target with `AFTERTOUCH_RAMP_S` smoothing.

### Sustain re-articulation requires explicit noteOff

Striking a key that's currently sustained (held only by the pedal) needs `noteOff(key)` to stop the old voice cleanly, then create a fresh voice with the new velocity. Without the explicit noteOff, the old voice continues indefinitely. The flash (`triggerRearticulateFlash` / `rearticulateFlashUntil`) is the visual confirmation that re-articulation happened.

### `ampStepDev` is orthogonal to `xfadeDev`

In the analyzer, two loop points can be phase-coherent (low `xfadeDev`) but volume-mismatched (high `ampStepDev`). Trombone is the canonical case — vibrato keeps phase reasonably aligned but envelope drifts. Both gates must pass to admit an edge in the validStartsByEnd graph. Thresholds: 0.08 for trombone, 0.15 for reed_organ, 0.25 default.

### Soundfont and real-instrument oboe/horn share a single wall

Tested 5 oboe sources (FluidR3, MusyngKite, FatBoy, VSCO-2-CE Sus, SSO peastman) and 3 french horn sources (FluidR3, MusyngKite, FatBoy). All eight failed default analyzer gates with the same `clique filter reduced to 0 pts (picks=N)` pattern, N=2–8.

Root cause: `filterToBackwardClique`'s pre-clique forward-stability prefilter (`fwdStabilityThreshold`, default ±10% RMS dev in 300ms forward window). Brass and double-reed samples — soundfont-rendered or anechoic-studio — carry breath/embouchure micro-variation in the post-onset window. The gate documents this exact case ("Brass onsets are the canonical case…").

Loosening (`fwdStabilityThreshold: 0.4` or higher) admits picks but produces audible boop/swell artifacts at loop seams. Audited MusyngKite oboe at 0.40 (still wobbly) and VSCO-2-CE Sus at default 0.10 (clean analyzer-side, still wobbly to the ear because the anechoic recording exposes every breath inflection). Both confirm the gate's verdict.

**Implication**: oboe and french horn are unattainable through the current macro-period algorithm regardless of source. Proper handling requires envelope slope-matching at the loop seam — currently only done in the `vibrato` path, and only for *periodic* modulation. v1.x algorithm task. See `decisions.md` for the v1 deferral entry.

### Default `gateOpts` are surprising; check the `||0.25` defaults before tuning

`cliqueThreshold` default is **0.25**, NOT 0.97 or any near-1.0 number. Higher values are *looser* (admit more pairs at higher midpoint-RMS deviation); lower values are *tighter*. `reed_organ` uses 0.15 because reed-organ samples are unusually steady, allowing tighter mid-crossfade tolerance.

Misreading the direction once cost an entire oboe iteration: set `cliqueThreshold: 0.15` thinking it was loose, it was tighter than default and failed harder. Always look at the `||0.25` fallback in `filterToBackwardClique` (`analyzer/HexKeyLab-analyzer.html`) before guessing.

Same convention for `fwdStabilityThreshold`: default 0.10 is *strict*; 0.30/0.40 are *looser*; 10 (or `Infinity`) effectively disables.

### Loop pathway needs ≥0.45s steady region (`minBackwardSec` + `minForwardSec`)

Even with permissive clique gates, every viable pick must satisfy `backward seam ≥ minBackwardSec` (default 0.15s) AND have a forward partner `≥ minForwardSec` (default 0.30s) = 0.45s minimum loop pathway.

FluidR3 french horn at loose gates passed the clique filter but failed every sample with `no usable loop pathway: no b has both a clean backward seam (≥0.15s) and a forward partner (≥0.3s)`. Brass samples often have steady regions shorter than 0.45s. Independent of clique-filter quality, not gate-tunable without compromising runtime loop quality (audible repetition at very short loops).

### Analyzer measures actual freq, never trusts source labels

Source-label tuning offsets don't matter to the pipeline. The analyzer's autocorrelation refines the fundamental within a search window seeded by `labeledFreq / cfg.transpose`, then emits `freqActual` as the canonical pitch in samples.ts. Runtime plays at `rate = target / nearest.freq` — labels are not in this path.

Tested:
- SSO peastman oboe (5–15¢ flat per its SFZ tune corrections): autocorrelation finds actual pitch transparently.
- VCSL Renaissance Organ 8' (octave-shifted): with `transpose: 0.5`, autocorrelation searches at 2× label and finds the true fundamental.
- Salamander piano (Railsback +22¢ at top): autocorrelation captures the stretched tuning baked into the recording.

**Implication**: don't disqualify a candidate source for "labels are off" or "tuning is non-standard." The analyzer handles it. The label is only a search seed.

### Iowa MIS (theremin.music.uiowa.edu) has no CORS headers

`Access-Control-Allow-Origin` is not returned for cross-origin requests. Disqualifies it as a direct browser-fetch source. To use Iowa samples in HKL, they must be mirrored to a CORS-friendly location (GitHub raw, our own static host) or transcoded into the repo as binary assets.

### `DEFAULT_PREFS.waveform` must be a real `#waveform` `<option>` value

`applyPrefsToDom` (`ui/init.ts`) does `$<HTMLSelectElement>('waveform').value = p.waveform`. If that value isn't one of the select's `<option>`s, the assignment **silently fails** — the select's `.value` becomes `''` — and the bootstrap `changeWaveform()` then reads `''`, sets `audio.activeWaveform = ''`, and persists it. The first note plays through the oscillator branch with `osc.type = ''`, which Web Audio rejects with a console warning ("`''` is not a valid enum value of type OscillatorType") and produces no sound. This bit us: the default was `"splendid_piano"` (a valid `INSTRUMENTS` key, but **not** a menu option — the menu's "Piano" is `maestro_piano`), so every fresh profile booted with an empty waveform until the user manually picked an instrument.

Two guards now exist: (1) the default is a real option (`splendid_piano`, the menu's "Piano"); (2) the osc note path is gated by `isOscType(wf)` (`audio/engine.ts`) so a stale/invalid waveform never reaches `osc.type` — it just produces silence until a real instrument resolves. Rule: any pref mirrored into a `<select>` via `applyPrefsToDom` must be a value the select can actually hold, or it falls back to `''` silently. (Same class of bug the imported-`.hki` optgroup comment at `ui/init.ts:112` already warns about.)

---

### A context the browser holds back never starts its clock, and a wall-clock driver runs anyway (2026-12-03)

HKL creates its audio context at page load (`toggleAudio()` in `ui/init.ts`, from the saved Audio pref) and calls `resume()` on it. Until the page is clicked or typed in, the browser keeps it `suspended`: in headless Chromium with no gesture `currentTime` stays 0 and the `resume()` promise stays pending. A check for "is there a context" passes in that state. The Composer playback scheduler (`bridge/hkl-side.ts`) passed it, and since its driver, lights and `playback-position` messages run on `performance.now()` while only the attacks are on the audio clock, a score played to a freshly opened HKL tab moved Composer's bars over silence with every attack queued at an audio time that had not come. Whether HKL can sound is `audio.audioEnabled` and `audioCtx.state === 'running'`, read at the moment it matters (`playbackRefusal`).

The same check found two more silent states: Audio switched off with the context left in place (the playback note-on returns early), and the active instrument still loading (`audio.activeWaveform` names a set with no buffers, so no voice starts).

**The page gates had been running in that state.** `playback-voices.mjs` and `velocity-owners.mjs` enable audio and call `initAudio()` with no gesture, so every `play-score` they sent before this date ran over a suspended context, and they passed, because they assert on bookkeeping (`audio.activeOscs`, lights), which the scheduler fills in either way. A gate that drives audio and never reads `audioCtx.state` says nothing about sound. Both now take a user gesture from their driver (`Runtime.evaluate` with `userGesture: true`; the launcher's `--mute-audio` keeps it off the speakers) and check the state.

**`loadInstrument` does not share a load in flight.** It returns at once only when the key's buffers exist; called for a key that is still loading it fetches and decodes again. To wait for a load someone else started, hold that load's promise (`activeInstrumentLoad`, `apps/hkl/src/audio/engine.ts`).

## Rendering

### Seam endpoints must snap to outline vertices

`snapVtx(px, py)` searches for the nearest outline vertex within 6 pixels. Use vertex search only — no segment projections, no flanking-hex logic. The simpler approach is correct here; cleverness produces visual artifacts at corners.

### Selection highlights live outside the offscreen build

Hex/text canvases are rebuilt on dirty flags (layout extent, septimal shift, note name visibility). Selection state is per-frame because it changes constantly. Don't try to bake selections into the offscreen canvases — the rebuild cost will dominate.

### Layout switches are zero-cost via offset change — BUT ref shifts can exceed the static pad

The offscreen canvases are built at a fixed reference (`gridRef`) with padding covering layout travel distances. A small-range layout shift (e.g. the old ♭/♮/♯ system's `(±7, ∓4)` travel) is just a blit offset; no rebuild.

The ref-driven shift can move the view to ANY (q, r) — well beyond the static pad's coverage. For those shifts, `buildHexLayerForTween(startQ, startR, endQ, endR)` is called BEFORE the tween fires; `sizeGridCanvases` then sets `gridRef` at the midpoint of the tween range and adds half the tween distance to the pad. The hex layer covers both endpoints, no cut-off borders mid-tween. Applies to all outline modes (piano has always done this; Lumatone / QWERTY now do too because the ref-driven shift can move them anywhere).

That layer is the bounding box of both views, so its cost grows with the slide's length, and nothing shrank it afterward: `draw()` rebuilds only when a layer is dirty, and building the tween layer clears both flags. Once refs could sit hundreds of keys out (2026-10-30, the ±3-accidental rule dropped), clearing one built a 6958×791 layer, and every frame blitted from it until the next mode change: a lag spike, then a low framerate. Now a target beyond one canvas width or height snaps, and a landed tween marks both layers dirty (`syncViewToOutline`, `animateLayout`; gated by `test/hkl-midi/ref-centering.mjs` C15–C16).

If you find yourself debugging "cut-off lattice borders during a tween", check that `buildHexLayerForTween` was called before `tweenTo` for that outline mode. The piano path has had it forever; the Lumatone/QWERTY path was added when ref-driven shifts replaced the 3-layout buttons.

### Fixing a malformed font cmap = round-trip through fontTools (don't hand-edit, don't re-fetch blindly)

`public/BravuraText.woff2` (loaded via the `@font-face` in `apps/hkl/index.html`) shipped with **two `0xFFFF` terminators** in each of its two format-4 `cmap` subtables, which Firefox's OTS sanitizer flags ("`downloadable font: cmap: multiple 0xffff terminators found`"). The font still loads — it's a warning, not a rejection — but the fix is to ship a clean binary. fontTools normalizes the cmap on *read*, so a decompile-then-save round-trip recompiles a canonical single-terminator cmap while leaving every other table byte-identical:

```
woff2_decompress BravuraText.woff2        # -> .ttf (brotli not needed for this CLI)
# /usr/bin/python + fontTools: TTFont(ttf); touch f['cmap'].tables; f.save(out.ttf)
woff2_compress out.ttf                     # -> clean .woff2
```

Verify by parsing the raw cmap (endCode arrays) for the `0xFFFF` count before/after, and assert the unicode coverage set is identical (19,179 codepoints here) so no glyphs were dropped. **You cannot verify this via the HKL console scanners** — OTS font warnings are DevTools-console-internal (see Process/workflow), so confirmation requires a human reload in Firefox. Only `public/BravuraText.woff2` is tracked; the `overlay-host/embedded` + `dist-overlay` copies are gitignored artifacts that regenerate from it.

---

## CSS / DOM

### Class sharing across handler types is a footgun

`querySelectorAll('.tpab')` matched both transpose AND seam-shift buttons because both used `.tpab` for styling. Seam-shift buttons lacked `data-dq/data-dr`, so the transpose handler hit `+undefined = NaN`, then `keyFreq(NaN) = NaN`, then `setValueAtTime(NaN, …)` threw. Symptom was a vague audio breakage on seam shift.

**Rule**: when a handler depends on specific attributes, qualify selectors with attribute filters: `.tpab[data-dq]`. Don't rely on the class alone if other elements share it for styling.

### `:has()` is fine to use; we already do

`.ctrls label:has(input){cursor:pointer}` is in the existing CSS. Browser support is universal as of 2024. Don't waste time avoiding it.

### Offscreen-measured DOM does NOT inherit container-scoped CSS — mounting can shift geometry

The virtualized scroll renderer measures each chunk's `<svg>` in an offscreen `host` div appended to `document.body` (`chunk-render.ts`), then moves the live svg into a clip wrapper inside `#score`. Geometry read offscreen (`getBoundingClientRect`, wrapper width, the index's per-measure x) is taken in a context where **`#score`-scoped CSS does not apply** — so any rule like `#score.view-scroll svg { margin-left: 24px }` silently shifts the content the moment it's mounted, *after* the measurements that positioned the clip and the index were taken.

This caused the whole "piece-end barline clipped + past-end cursor unreachable" class of bug (issues 1–3 of the virtualization handoff): a stray legacy margin shifted every chunk +24px past its `overflow:hidden` clip and past the canvas/scroll extent. Symptom was maddening because the barline element *was* present in the DOM at the "right" coordinates — the coordinates just didn't match where CSS finally painted it.

**Rules**: (1) Anything measured offscreen and then mounted into a scoped container must not be subject to layout-affecting container CSS (margins/padding/transform on the measured element). Keep such offsets on a *wrapper the renderer owns and accounts for*, not on the measured element. (2) When DOM coordinates "look right" but the visual is wrong, suspect a CSS offset applied at mount that the measurement frame didn't see — compare a render-time `getBoundingClientRect` against the same element's live rect (they should be identical; a constant delta is the smoking gun). (3) `#score.view-scroll` breathing room now lives on the ribbon canvas via JS (`VirtualRibbon.leftMargin`), and the cursor overlay is sized to match (`render.ts scrollOverlayWidth`) — keep those two in lockstep.

---

## SysEx / MIDI plumbing

### CMD 0x3E packets are spontaneous, not ACK responses

Calibration packets from the Lumatone are NOT replies to a sent message; they're emitted automatically every ~100ms while calibration mode is active. The standard ACK-matching logic in `sysexHandleResponse` will silently drop them because there's no waiting message to match against. Route them separately from `handleMidiMessage` BEFORE calling `sysexHandleResponse`.

### `pushSilent` flag separates UI-affecting pushes from control-path pushes

Color sync should show progress in the status badge. Firmware queries and calibration commands shouldn't. Both share the queue infrastructure. The `pushSilent` flag toggles UI updates without forking the queue. When adding a new control-path command, set `pushSilent = true`.

### In-flight messages finish naturally on queue swap

When a new sync starts mid-push, the in-flight message is NOT canceled. It finishes, ACKs, then the new queue takes over. The `predicted` snapshot folds the in-flight message's intended state into the diff so the new queue accounts for it. Don't try to abort the in-flight message — that creates ACK/timeout races.

### Interleave Lumatone boards before optimizing anything else (2026-09-22)

The apparent ~100-key/s LED limit was not a global transport ceiling. Standalone
USB MIDI measurements reached ~121 changed-key updates/s on one board and ~318/s
with interleaving. Two boards already provide the full gain; more boards are not
required. Max repeated the benchmark while playing and observed the same timing.
These are measured ACK rates on his unit under firmware 1.4.0, not proof of the ultimate hardware limit; 1.5.0's changed BBB→PIC write path has not been re-measured.

Always serve a different board when another useful update is pending. Interleaving
even makes the next visit to the original board faster than immediately repeating
it. An age override that forced same-board writes hurt the animation simulation;
age or visual sweep order should rank candidates only after board eligibility.
Repeat a board only when no other board has pending work. Unchanged-color ACKs
are not evidence of changed-LED throughput; do not pad the queue with no-op writes.

Since 2026-12-03 HKL sends no per-key colors (one `55h` frame carries all 280, and
firmware 1.5.0 is required), so this is a fact about the `01h` command for the tools
that still send it (`tools/lumatone-bench`), not about HKL's color sync.

HKL's full color sync now sweeps physical rows from top to bottom (`2q + 7r`,
descending), with no consecutive same-board writes across all 280 keys. Seed
replacement ordering from the in-flight board as well as predicting its color.
Max confirmed the new sweep works flawlessly on the device. Benchmark commands,
animation queue rules and simulation caveats live in
[`tools/lumatone-bench/README.md`](../tools/lumatone-bench/README.md).

---

### A query whose answer chooses behavior needs a path for no answer (2026-12-03)

The connect-time firmware query (`0x31`) chose the color transport, and `lumatone.firmware` started as `null`, which every check read as "older than 1.5.0". `sysex.queryFirmware` had callbacks for a version and for a refusal and none for silence: when the query got no reply the queue's 2 s timeout moved on (`onTimeout` logs and sends the next message) and nothing ever set the version, so the whole connection ran the per-key fallback, with no ref slide, no key effects and Calibrate refusing. Max saw it when a Lumatone connected to an HKL that was already open; the trigger for the missing reply was not captured.

The queue drops an unanswered message without telling its sender (`keycal.ts` keeps its own longer timer for that reason). So a control query whose answer decides something must define what "no answer" means, and a default that silently selects the degraded path is the wrong one. Here the fix was to stop asking: HKL requires 1.5.0 and nothing it sends depends on the query (decisions.md 2026-12-03). Gate: `test/hkl-midi/frame-sync.mjs`, the unanswered-query case, with the ACK timer fired by hand.

## Process / workflow

### Stop and ask when hitting circular reasoning

If a problem keeps not yielding to attempts, stop guessing and ask. Examples that should have triggered earlier asks: the descending-once-per-second pedal behavior (turned out to be hardware wiring, not firmware), the band/region distinction in 7-limit (turned out to need careful reading of LTN files). Cheap ask, expensive guess.

### Run `npm run typecheck` and `npm run build` before claiming a change works

Cheap, deterministic, catches the regression before Max does. The build also surfaces import-resolution failures that strict TypeScript alone misses.

### Re-Read files between edits when other tool calls may have modified them

If `Edit` fails with "file modified since read", re-Read the file and re-attempt the same change before moving on. Skipping the re-Read is how silent edit losses happen — the failure looks final but isn't.

### Design before code on complex features

For anything touching the audio engine, sample loop logic, SysEx state machines, or coordinate systems: propose the design first. Simple tweaks can be implemented directly. The cost of reverting a wrong implementation is much higher than the cost of a design discussion.

### Refactor, don't rewrite

The audio engine especially has subtle, well-tested behavior (segment switching, ramp races, sustain semantics) that's expensive to reproduce. Move things between modules, add types, but don't redesign internals. Mixing mechanical refactor with internal redesign is the standard rewrite-doom failure mode.

### Headless console capture (CDP or BiDi) can't see DevTools-console-internal warnings

The HKL console scanners (`test/hkl-inspect/`) drive headless **Chromium via CDP** and headless **Firefox via WebDriver BiDi**. Both protocols surface only **console-API calls** (`console.warn/error/...`) **and JS exceptions** (CDP additionally surfaces browser-level `Log.entryAdded` entries — e.g. Verovio's own logging; BiDi does not even do that). Neither exposes warnings emitted by the browser's *internal subsystems* straight to the DevTools console UI:

- **source-map errors** — the source map is only fetched when DevTools is open, so headless (no DevTools) never triggers the warning at all. Verified: a `source-map-loader` worker error like "URL constructor: is not a valid URL" for `wasm:…verovio-toolkit-wasm.js` only appears with the console open.
- **downloadable-font (OTS) warnings** and the **WASM `'try'` deprecation note** — emitted by Firefox's font / JS-engine subsystems via the internal console service, bypassing the console API.

Empirically, those three categories produce **nothing** in either scanner even after a full Verovio render — while the scanners *did* catch the MEI "No header" warning and the empty-`OscillatorType` error (both real console-API output). Practical consequence: a console-clean scanner run does **not** mean a clean Firefox DevTools console. To debug an internal-subsystem warning, get the exact text pasted from a human's interactive Firefox session; you can't capture it programmatically. (And note: warnings baked into **Verovio's CDN WASM** — the `try` deprecation, the empty `sourceMappingURL` — aren't fixable from HKL source anyway without self-hosting + patching the binary, which the CDN-load architecture deliberately avoids.)

---

## Architectural decisions

Settled choices that shouldn't be re-litigated without a strong new reason. Recorded here so that future sessions don't waste cycles re-evaluating them. (For decisions made *during* the v0.9→v1.0 migration, see `decisions.md`.)

### Single static Lumatone mapping; HKL interprets layout in software

**Old approach** (deprecated): three LTN files (`5_limit_natural.ltn`, `5_limit_flat.ltn`, `5_limit_sharp.ltn`) each encoding a different MIDI mapping for the same physical keys, plus a shared SCL/KBM tuning loaded into Surge XT. Layout switches required swapping the LTN file in the Lumatone Editor; tuning lived externally in Surge.

**Current approach**: one static LTN file configures the Lumatone with a fixed (channel, note) address per physical key. HKL receives MIDI from the Lumatone, maps the address to a lattice position based on the current layout, computes the frequency from the active tuning system, and renders audio directly. Layout switching is pure software state in HKL.

**Why we changed it**:
- Layout switching at the Editor level was a workflow break — physical interaction with a laptop mid-session
- Tuning and layout were coupled across two tools (Lumatone Editor + Surge), creating sync hazards
- The SCL format couldn't represent 7-limit's full pitch space (118 unique pitches > 79-note SCL ceiling), forcing compromises
- Once HKL had its own audio engine, going through an external synth was redundant signal path
- One static Lumatone configuration is one less thing to keep in sync across machines

**Implications for new code**:
- HKL is the synth. Don't add code paths assuming an external synth will receive MIDI.
- The fixed MIDI layout is the only Lumatone addressing scheme. Don't add per-layout MIDI mappings.
- Tuning math runs at HKL runtime, not at LTN-build time.

---

## Stereo-to-mono downmix conventions disagree by 3 dB

ffmpeg's `-ac 1` and Web Audio's `AnalyserNode` (default `channelInterpretation = "speakers"`) use *different* downmix formulas, and they disagree by exactly 3 dB on mono content packed into a stereo container:

- **ffmpeg `-ac 1`**: energy-preserving, effectively `(L+R)/sqrt(2)`. For correlated channels (mono content), RMS is `sqrt(2) * per_channel_rms` = +3 dB above either channel alone.
- **Web Audio AnalyserNode "speakers" downmix**: amplitude-averaging, `0.5 * (L+R)`. For correlated channels, RMS = `per_channel_rms`.

Most CDN instrument samples (FluidR3, FatBoy, Salamander) are mono recordings packed into stereo MP3s. The two channels are nearly identical, so this 3 dB gap shows up directly: the analyzer's measured RMS is +3 dB above what `loopOverlay` would have read with the default single-tap AnalyserNode setup. Symptom we hit: `loopOverlay` was reading 3 dB low across every instrument vs. the analyzer's normalization target.

Fix in `src/audio/diagnostics/loopOverlay.ts`: tap `sampleMaster` into a `ChannelSplitter`, give each channel its own AnalyserNode, and combine via energy-summed RMS (`sqrt(rmsL^2 + rmsR^2)`) in `tick()`. This matches ffmpeg's downmix and the LUFS / ITU-R BS.1770 channel-summation convention, both of which approximate perceived loudness rather than amplitude average.

Lesson: when normalizing audio levels, the measurement convention is half the answer. Always check that your analyzer and your meter agree on what "the level" means, especially for stereo content.

---

## Recording / MIDI

### Capture point is the audio engine, not the MIDI handler

The "post-MIDI-translation" framing for the recording capture point is right in spirit (record `(q, r)`, not `(channel, note)`) but the actual implementation should hook one step further downstream: inside `audio.noteOn`/`noteOff`/`handleAftertouch`/`setDamperDepth`/`sostenuto*`. The audio engine is the convergence point for every input source — Lumatone, QWERTY, mouse-click — and any future input source will pass through it too. Hooking at `midi/handler.ts` after `fixedMidiToKey` would silently drop QWERTY and click input from recordings. Hooks short-circuit when `isRecording()` is false; cost is essentially zero when idle.

### Splitting modules to break import cycles beats dynamic imports

`recording/snapshot.ts` originally contained both `captureSnapshot` (used by `capture.ts`, hence `audio/engine.ts`) and `applySnapshot` (used by `ui/recorder.ts`, which calls `ui/controls.ts`, which transitively re-enters `audio/engine.ts` and back into `recording/capture.ts`). The cycle was broken with dynamic `await import('../ui/controls.js')` inside `applySnapshot`. It worked, but Vite emitted chunking warnings and the indirection was hard to follow.

Fix: split into `snapshot.ts` (leaf, read-side: `captureSnapshot`, `snapshotMatchesLive`) and `apply.ts` (write-side: `applySnapshot`, imports `ui/controls.ts` statically). The split lets `recording/snapshot.ts` stay leaf-position, which is what makes the engine-side hook chain clean. Module-graph hygiene is worth a small file split.

### Dynamic-import `.ts` and `.js` URLs give different module instances

`await import('../foo.ts')` and `await import('../foo.js')` resolve to the SAME source file under Vite's TypeScript→JS transform, but the module registry caches them under their literal specifier strings. Two dynamic imports with different extensions yield two distinct module instances with independent module-level state. State you mutate in one is invisible to the other.

Surfaces when refactoring an inline initializer into a dynamic-import-bound module setter: code path A imports `'foo.js'` (static), code path B imports `'foo.ts'` (dynamic), they see different `tuning` / `selection` / etc. exports. Workaround we used in the 7-limit revamp: prefer plain dropdown change events (which call the same statically-imported module everyone else uses) over dynamic-import state mutation. Don't mix extensions across dynamic and static import call sites.

### Voice migration: physical inputs follow the lattice, mouse clicks anchor

When the lattice shifts under the outline (ref change, layout change in the old system, etc.), voices originating from PHYSICAL inputs migrate with the shift. Mouse-click voices stay where they were clicked.

The distinction is input identity: a Lumatone key has a persistent `(ch, note)` identity that survives the lattice shift; the user is still pressing the same physical key, so they expect the same physical-key-relative pitch. Same for QWERTY (`e.code` is the identity). A mouse click is one-shot — the click event has no identity beyond the lattice cell it produced.

If you migrate clicks too, you have to invent a synthetic identity for them ("phantom click on cell X moves to cell Y"), which doesn't match anything the user actually did. If you don't migrate physical inputs, held chords on the Lumatone jump pitches mid-press when the ref shifts.

The fan-out in `src/effects/onRefChanged.ts` calls `migrateHeldQwertyVoices()` + `migrateHeldLumatoneVoices()` AFTER the ref mutation. All physical sources share one registry (`apps/hkl/src/input/held.ts`) keyed by source + input identity (`"ch,note"`, `e.code`, MIDI note), and each entry records the KeyId it struck: release resolves through that record, never through the current anchor, so an anchor change that skips migration cannot orphan a voice (2026-10-25).

### Outline polygon stays static; the lattice slides

The Lumatone/QWERTY/none outline polygons are precomputed from `baseKeys` and `qwertyKeys` at fixed lattice coords. They never translate on screen. The lattice cells underneath them translate when kbAnchor changes.

Canvas bounds depend on the outline's pixel extent, NOT on kbAnchor's possible range. The ref-driven shift adds zero bounds dependency. If you find yourself recomputing canvas bounds on ref change for a non-piano outline, you're doing something wrong — the outline is visually static.

Piano outline is the exception: it's computed per-ref via `compute88PianoCoords` and IS recomputed on ref change.

### Collapsing N mechanisms into one: enumerate what each old state reached

The 2026-05-22 ref-driven shift replaced the ♭/♮/♯ layout buttons, and its deprecation table said `refSpine` "fully subsumes" them. It did not: their shifts were `(±7, ∓4)`, and 7 ≡ 1 (mod 3), so each button put the band seams on a different physical column, while `refSpine` always centered a qm0 cell and so pinned one **seam alignment**. The loss went unnoticed until 2026-11-09, by which time the fixed seams read as a design choice the record never argued for (decisions.md 2026-11-09). When one mechanism replaces several, list every distinct state the old ones could reach, including invariants nobody named (here, position modulo the band width), and check the new one reaches each.

### `midi-file` library conventions: pitch bend is signed, channel is 0-indexed

The `midi-file` npm package uses two conventions that bite if you don't read its source:

- **Pitch bend value is signed in [-8192, +8191]**, not unsigned 14-bit. The writer adds 0x2000 internally. So pass `bend14 - 8192` when constructing a pitchBend event, where `bend14 ∈ [0, 16383]` is the raw 14-bit value.
- **Channel field is 0-indexed**. MIDI channel 1 (the MPE manager) is `channel: 0`; channels 2–16 (MPE members) are `channel: 1` through `channel: 15`. Easy to off-by-one because the SysEx/MPE specs talk in 1-indexed terms.

Both verified in the package's `lib/midi-writer.js` and `lib/midi-parser.js`. Worth keeping the conversion explicit at the boundary (e.g., the `MpeAllocator` returns 1-indexed channels and `export.ts` subtracts 1 at the write call).

### MPE pitch-bend range must precede the first note-on per channel

MPE export emits pitch bend BEFORE noteOn for every voice event, not just at the start. Reason: per-channel RPN bend range = 48 semitones is set in the t=0 preamble, but each subsequent note-on on that channel needs a fresh pitch-bend value because the previous voice's bend is still latched. The stable-sort `(t, ord)` in `export.ts` preserves the pitchBend-before-noteOn invariant within a single timestamp window — don't reorder events by note number or channel inside a tick.

### Web Audio's `audioCtx.currentTime` keeps ticking even when the context is suspended

Used as the timestamp source for recording (via `clock.ts:nowSec()`) so recorded times align with what the engine ramps schedule against. The clock advances monotonically regardless of `suspend()`/`resume()` calls — which is correct for recording, but worth knowing if you ever read `currentTime` thinking it pauses with audio playback. It doesn't.

Not true of a context that has never started (measured 2026-12-03, headless Chromium, no user gesture): it reads `suspended`, `currentTime` stays at 0 over 600 ms, and `resume()` stays pending. On what browser and after which calls the paragraph above was observed is not recorded, so check before relying on either. See "A context the browser holds back" under Audio engine.

### Recording capture short-circuits when audio is disabled — by design

Capture hooks live inside `audio.noteOn`/`noteOff`, which both early-return when `audio.audioEnabled === false`. So pure-selection clicks (no sound) don't record. This is intentional: recording without audio is meaningless. Documented in `src/recording/capture.ts` and surfaced in the UI as "Enable Audio first" when the user clicks Record with audio off.

### Sample normalization can't fix source-level mismatch when the peak ceiling is tight

The decay-path gain normalizer (now K-weighted LUFS via `analyzer/k-weighting.js`) targets a fixed RMS-equivalent loudness with a −3 dBFS per-sample peak ceiling. When a source's individual samples already sit near that ceiling — Maestro grand piano is the prompting case, many of its notes peak at −3 dBFS direct from the recording — the peak ceiling clamps the gain before RMS-targeting completes. Adjacent notes with matched peaks but different sustained loudness will then play back at different integrated LUFS levels, despite the normalizer's best effort.

K-weighting reduces the mismatch (Maestro: ~8 dB → ~3–4 dB across the keyboard) but doesn't eliminate it. Iowa piano, which is recorded with substantial headroom, normalizes cleanly to within ~0.5 dB.

Diagnostic: if `analyzer/out/<key>-report.md` shows a `Peak (dBFS)` column clustered at −3 with non-uniform LUFS, the peak ceiling is binding. The fix isn't a different normalizer — it's a better-mastered source recording. Don't reach for the headroom by raising `TARGET_PEAK_DBFS` (allows single-note clipping) or lowering `TARGET_DBFS` (makes the whole instrument quiet relative to others).

## Composer / Verovio / engraving

### Verovio's `svgViewBox: true` is what makes the SVG scale to its container

The most important fact about Verovio's `svgViewBox` option, learned the hard way:

- **`svgViewBox: true`** → emitted SVG carries only `viewBox`, no intrinsic `width`/`height`. Browser scales the SVG to fill its containing block's width while preserving aspect ratio. Rendered staff size depends on the viewport width.
- **`svgViewBox: false`** (or omitted) → emitted SVG has explicit `width="X" height="Y"` pixel attributes. Browser renders at exactly those dimensions, no scaling. Container scrollbars handle overflow.

For an editor where staff lines need to land on stable pixels regardless of viewport, you want it OFF. For a "fit the score to whatever width is available" viewer, you want it ON. We tried both during the HKL Composer launch; OFF was the right call for live editing.

Knock-on effect: with `svgViewBox: false`, the SVG's intrinsic size = `pageWidth × scale/100` by `pageHeight × scale/100`. So `scale` is a true zoom on output dimensions, and `pageWidth` directly controls the canvas pixel width. With `svgViewBox: true`, `scale` only affects internal coordinate density, which browsers normalize away during fit-to-container — the visible size doesn't change with `scale` adjustments. This led to "scale doesn't do anything" confusion across several iterations.

### Verovio justifies content to `pageWidth` when `breaks: 'none'`

With `breaks: 'none'` and a `pageWidth: 100000`, a single measure of content gets stretched across 100000 tenths of canvas. The justified content + `svgViewBox: true`'s browser scaling = one measure across the entire viewport. The fix isn't to make pageWidth small (then content overflows / clips); it's to drop `svgViewBox` so the SVG renders at intrinsic pixel size and the user scrolls horizontally through the natural-width content.

For scroll-style mode: `breaks: 'none'`, `pageWidth: 100000` (Verovio clips the emitted SVG width to the actual content extent, so a huge pageWidth is fine — it just gives layout headroom), `svgViewBox: false`, `scale: 100`.

### Staff line spacing must be an integer multiple of the output pixel density for crisp lines

At Verovio's default `unit: 9` and `scale: 50`, staff space = 4.5 px (non-integer). Every other staff line falls on a half-pixel y-coordinate; `shape-rendering: crispEdges` rounds those inconsistently → 1px/2px alternation across the five staff lines.

Fix: pick `unit × scale/100` to land on an integer. At `scale: 50`, `unit: 8` gives 4 px between lines. At `scale: 100`, `unit: 9` (default) gives 9 px (integer) — also crisp.

Apply `shape-rendering: crispEdges` via CSS only to linear elements (`.staff path`, `.barLine path`, `.stem rect`, `.ledgerLines path`). Notehead and accidental glyphs are SMuFL font outlines rendered via `<use>` — they need `geometricPrecision` (the default) for shape quality. Applying `crispEdges` globally makes glyphs blocky.

### Frescobaldi does not auto-reload changed files; LilyPond compile is too slow for live preview

Researched during the HKL Composer pivot. Frescobaldi (Wilbert Berendsen, active but slow, latest 4.0.4 Aug 2025) has no documented `QFileSystemWatcher` integration. External writes to an open `.ly` file are either silently ignored or show a Qt "file changed on disk" prompt at focus-in — neither produces a live update.

LilyPond binary compile times are ~1–3 s on small scores (Guile startup dominates even on empty input). Not "live" by keystroke standards.

`frescobaldi --line=N --column=M file.ly` does drive the cursor in a running single-instance Frescobaldi, but only the text cursor, not the PDF preview. PDF-side highlighting from outside isn't exposed.

Net: Frescobaldi is a great editor for hand-tweaking `.ly` source, but cannot serve as a live preview surface for a streamed-write workflow. HKL Composer uses Verovio in-app for live. (Historical: this informed dropping LilyPond entirely — the `.hkr` → sheet-music path now emits a Composer-native `.hkc` and opens directly in Composer for editing, rather than writing `.ly` for an external tool. See decisions.md "Transcription emits `.hkc` … not `.ly`".)

### Stale DOM refs across `innerHTML` rewrites are the most insidious overlay bug

The HKL Composer cursor disappeared after the first user interaction. Trace: `cursor.attach()` set `this.svg = newOverlay` but `ensureNodes()` checked `if (!this.barRect)` — the ref still pointed to the previous overlay's `<rect>` (which had just been GC-eligible because Verovio's `loadData() + renderToSVG()` wrote a fresh `innerHTML` on `#score`, destroying the previous overlay along with the Verovio SVG). The check evaluated falsy and the new overlay never got its `<rect>` appended. Subsequent attribute writes went into the orphan node.

Lesson: any code that caches references to DOM elements inside a container whose `innerHTML` is rewritten externally must reset those refs at the rewrite boundary. The cleanup belongs in the function that handles the rewrite (here, `cursor.attach()`), not in the next-frame logic.

Sister pitfall on the same overlay: if you also override the overlay's width/height in `attach()` to a fixed value (e.g. `100%`), you fight the caller's careful work to size the overlay to match the underlying SVG's pixel dimensions — and the overlay's coordinate system stops aligning with the content. Either size from the caller or size in attach, not both.

### BroadcastChannel feedback loops require explicit suppression

HKL Composer dispatches `play-score` to HKL via the bridge. HKL plays via its audio engine — which adds the playing keys to `selection.selectedKeys` so they highlight on the lattice via the existing `draw()` path. But HKL's bridge also broadcasts `held-keys` whenever `selectedKeys` changes — so Composer would see its own playback as held-key input, treat them as candidate notes for the next duration-key entry, and loop.

Fix: `playbackActive` boolean in `src/bridge/hkl-side.ts`. Set true at play-chord / play-score start; false at finish / abort. While true, `broadcastHeldKeysIfChanged()` returns early. Composer's view of held-keys is unchanged from before playback; when playback ends, the broadcast picks up the real selectedKeys delta.

Sister tracker: `playbackOwnedKeys: Set<KeyId>` to record which selectedKeys entries were added BY playback dispatch (vs. keys the user was already holding via mouse/Lumatone). The noteOff path only removes keys that playback owns — so user-held keys survive a playback that happens to play the same coord.

### MEI's `@color` attribute paints the entire note tree by default

Setting `<note color="#abc">` in MEI propagates the color to descendants in Verovio's SVG output: notehead, stem, flag, accidental, even the dot. To color only the notehead, we override stem/flag/accid back to black via CSS `!important`:

```css
#score svg .stem, #score svg .stem *,
#score svg .flag, #score svg .flag *,
#score svg .accid, #score svg .accid *,
#score svg .ledgerLines, #score svg .ledgerLines *
  { color: #000 !important; fill: #000 !important }
```

Both `color` and `fill` need !importanting because Verovio uses CSS `color: ...` on the group with `fill: currentColor` on children (and occasionally direct `fill` on others). The cascade is finicky; targeting the descendants and forcing both properties is the reliable path.

### Verovio's `edit()` API is experimental and supports only `drag`/`insert`

Looked at this during planning. Documented at book.verovio.org as "experimental code not to rely on." Only two action types in the codebase. No high-level operations like "change pitch", "add note to chord", "change duration", "insert measure", "change time signature".

Implication: a Verovio-based editor maintains MEI in its own model layer, mutates the XML/DOM directly, and calls `tk.loadData(newMei) + tk.renderToSVG(1)` to refresh. Verovio is the engraver, not the editor. HKL Composer's `src/composer/model.ts` is the editor.

### Verovio's `@accid="ss"` renders ## (two single sharps), `@accid="x"` renders × (canonical double sharp)

Both are valid MEI 5 double-sharp tokens but they map to different SMuFL glyphs:
- `ss` → U+E269 `accidentalSharpSharp` (precomposed `##`).
- `x`  → U+E263 `accidentalDoubleSharp` (the canonical × croix).

HKL Composer wants `x` for the conventional appearance. `replaceDocument` migrates legacy `@accid="ss"` to `x` on load. Triple-sharp is `ts` (U+E265, Verovio renders it visually as `×♯`); triple-flat is `tf`. Double-flat has no equivalent confusion — `ff` is canonical.

**The GESTURAL token is the opposite** (2026-10-20): `@accid.ges` takes `data.ACCIDENTAL.GESTURAL`, which has `ss` and no `x` — a gestural value draws no glyph, so the × / ## choice does not exist there. The display pass used to hide a carried double sharp as `@accid.ges="x"` (and the load migration above rewrote a correct `"ss"` into `"x"`); Verovio warned "Unsupported value 'x' for data.ACCIDENTAL.GESTURAL" on every one. `gesturalTokenFromAlter` (`@hkl/notation/accidentals.ts`) writes `ss`, and the load migration repairs `accid.ges="x"` to `"ss"`. Readers (`alterFromToken`) accept both.

### Verovio's multi-`<accid>` children overlap exactly — no horizontal layout allocation

MEI 5 explicitly allows multiple `<accid>` children on a single `<note>` for compound alterations (quadruple-sharp etc.). Verovio source has comments like `// Reduce spacing for successive accidentals` in `AdjustAccidXFunctor`, suggesting it handles the case. **It doesn't, in practice** — verified by headless inspection: two `<accid accid="x"/>` children rendered both at viewport left=164.6 right=183.1, identical bbox, total overlap.

Implication: HKL Composer can't faithfully render `|alter| > 3`. Choices were (a) hand-position glyphs and reserve layout space (would require patching Verovio or doing complex SVG post-processing), or (b) clamp at ±3 and filter higher-alter input. Picked (b); the lattice positions that produce ±4+ are extreme enough that the user can re-spell by transposing.

### `@tie="ti"` / `"it"` is not a valid MEI 5 value

We initially merged tie flags into compound forms when a note was both medial-terminus and medial-initial in a chain. Verovio rejects: `Unsupported data.TIE 'ti'`. MEI 5's `data.TIE` enum is `i | m | t | n` — `m` already means "medial" (both incoming and outgoing). Always use `m` for medial pieces.

### Verovio renders `<tie>` / `<lv>` only when both endpoints resolve

Verovio's `<lv>` (laissez vibrer) inherits from `Tie` and goes through `View::DrawTimeSpanningElement` → `HasValidTimeSpanningOrder`, which returns false if `start` OR `end` is null. With only `@startid` (no `@endid`, no `@tstamp2`), the element renders nothing silently — no warning, no glyph.

MEI 5's spec says `<lv startid="#x"/>` alone is valid (only one of startid/tstamp.* required), but Verovio implements the older MEI 4 stricter rule (`one of {dur, dur.ges, endid, tstamp2}` also required). `@dur` is NOT consulted; only `@endid` or `@tstamp2` create the second endpoint. For HKL Composer stub ties, we ended up using `data-pending-tie="true"` as a private flag (no Verovio rendering at all, just auto-resolution into a real `@tie` pair when a partner appears).

### Verovio's "Unable to match @tie of note" warning vs "Expected median or terminal"

Two distinct Verovio messages on the same family of problem:
- **"Expected median or terminal in note '%s', skipping it"** (`src/convertfunctor.cpp:1204`): fired during analytical `@tie` → `<tie>` element conversion when a same-pitch follower lacks an expected `@tie="m"` or `@tie="t"`.
- **"Unable to match @tie of note (n), skipping it"**: lives in the compiled WASM (verified via `strings`) but is harder to locate in source. Fires under related conditions when the tie pair-up fails.

When you see either, root cause is usually a stale `@tie="i"` on a note whose downstream partner has been removed (auto-tie chain orphaning bug) or where compound `"ti"`/`"it"` slipped in. The fix is `orphanTiePartners()` on every removal path + single-letter `@tie` values only.

### Manually-set xml:id without setAttributeNS

`element.setAttribute('xml:id', 'foo')` stores the attribute with local name literally `"xml:id"` in the NULL namespace. Subsequent `element.getAttribute('xml:id')` works (qualified-name lookup), but `querySelector('[*|id="foo"]')` does NOT match (`*|id` matches local name `"id"` in any namespace, not `"xml:id"` in null namespace).

For HKL Composer, this hid a bug in tie-partner cleanup: the partner lookup used `querySelector('[*|id="…"]')` and silently returned null for any element whose xml:id was set via the wrong API.

Fix: always use `element.setAttributeNS('http://www.w3.org/XML/1998/namespace', 'xml:id', value)`. The `el()` helper in `model.ts` has a special case for the `xml:id` key.

### `Document.getElementById` doesn't see `xml:id` in XML-parsed docs

Even when `xml:id` is set correctly (via `setAttributeNS` in the XML namespace), `Document.getElementById('foo')` on a doc parsed with `DOMParser.parseFromString(s, 'application/xml')` returns `null`. `getElementById` only recognizes attributes declared as ID type in a DTD — `xml:id` doesn't count without explicit DTD support, which our MEI docs lack.

This bit the per-note tie playback fix: the `data-tie-partner` chain walker used `mei.getElementById(partnerId)` which silently returned null, so partial-tie chords were never coalesced and the all-tied case lost its extended duration.

Fix: build a `Map<string, Element>` index over `mei.getElementsByTagName('note')` keyed by `getAttribute('xml:id')`, or use `querySelector('[xml\\:id="…"]')` (note the escaped colon). For repeated lookups, the map is faster and clearer.

### Save → load round-trip with the accidental-display pass

The display pass runs on the SERIALIZE clone, not the live doc. Output MEI has `@accid.ges` for hidden notes (and `@accid` for visible ones). On load, the live doc has whichever form was saved.

If the display pass on the next render only reads `@accid` (and not `@accid.ges`), a previously-hidden sharp would be misread as natural and the pass would spuriously emit `@accid="n"` to "cancel" a non-existent prior sharp. The fallback in `accidentals.ts:getNoteAlter`:

```ts
const a = note.getAttribute('accid');
if (a !== null) return alterFromToken(a);
const g = note.getAttribute('accid.ges');
if (g !== null) return alterFromToken(g);
return 0;
```

…makes the round-trip idempotent. The same falls-through-to-ges pattern must exist in any code that derives pitch from a note — save.ts, model.ts's `extractResolvedFromElement`, etc.

### Verovio renders `<space>` as a 0×0 invisible group; `<mSpace>` doesn't reserve width

For HKL Composer empty-voice layout, we want a layer with no real content to still take up its measure's full horizontal space (so the bar line aligns with the staff lines). Three candidates were tested via headless:
- `<mSpace/>`: marker for "tacit measure". **No effect on layout.** Same bar-gap as truly-empty.
- `<rest dur="1"/>` (whole rest): proper width allocation, but draws a visible rest glyph (and `@visible="false"` is NOT honored by Verovio).
- `<space dur="1"/>`: proper width allocation, draws nothing. **The winner.**

`<space>` requires `@dur` — without it, behavior is undefined per spec and Verovio doesn't allocate width. For irregular meters (5/4 etc.), use `decomposeTicks(measureTicks)` to express the duration as one or more `<space>` children whose ticks sum to one measure.

The rendered `<g class="space">` has degenerate bbox (left=30 width=0 in our SVG coordinate space), so the cursor overlay falls back to staff-anchored positioning when its target is a placeholder.

### Verovio's "play-chord" entry-time monitor cuts held Lumatone notes short

Original design: on each duration keypress, Composer sent `play-chord` to HKL with the entered notes + a calculated duration in ms. HKL would `noteOn` + scheduled `noteOff`. Problem: the user is still holding the Lumatone keys for those notes. HKL's scheduled `noteOff` fires after the calculated duration and CANCELS the user's held note (their physical key press → MIDI → noteOn registered the note; HKL has no way to distinguish "released by user" from "scheduled noteOff timer"). Result: notes drop out mid-hold.

Removed entirely. Composer only sends playback during explicit `play-score` (Play button). For audible feedback during entry, the user already hears their held Lumatone keys live via HKL's regular audio path.

### Sub-pixel stroke widths and `crispEdges` / `geometricPrecision`

Verovio emits stems with `stroke-width="18"` in internal coordinates, which at our scale comes out to ~1.8 viewport pixels. With `shape-rendering: crispEdges`, that gets snapped to either 1 or 2 pixels depending on the stroke's sub-pixel x-position parity. The same applies to bar lines (`stroke-width=27` ≈ 2.7 px) and any horizontally-positioned stroke.

`shape-rendering: geometricPrecision` anti-aliases instead — every stroke renders to the same visual weight regardless of position. Also degrades gracefully at high zoom-out: a 1-px line that `crispEdges` would round to 0 (invisible) stays visibly faint with `geometricPrecision`. HKL Composer uses `geometricPrecision` on staff lines, ledger lines, bar lines, and stems — everything that's a `<path>` stroke. SMuFL glyphs (notehead, accidental, etc.) keep the default rendering since they're filled `<use>` references, not strokes.

### Expression-layer tstamp anchoring trade-off

Dynamics and hairpins anchor by `@tstamp` (and `@tstamp2`) instead of `@startid`/`@endid` (see decisions.md). Slurs and articulations stay note-attached. Different anchoring rules for different element classes is intentional — the semantics differ (time-anchored vs note-anchored).

**Watch for**: a meter change with `setTimeSig` does NOT migrate tstamp positions. A dynam at `tstamp="3.5"` in 4/4 stays at `tstamp="3.5"` after switching to 3/4 — which is now past the bar line. Verovio handles this gracefully (the dynam either disappears or wraps depending on version), but the user's intent is lost. If this becomes a real source of confusion, add a `truncateOrMigrateExpressions(prevMeter, newMeter)` pass alongside `truncateOverflowingMeasures` that either drops out-of-range expressions or wraps them into the next measure. The infrastructure (`expressionMoments`, `formatTstamp2`) is in place — only the migration policy needs deciding.

### Verovio doesn't honor `@visible="false"` on rests; `<space>` doesn't trigger the tuplet bracket

For invisible tuplet placeholders we wanted "rest that takes layout width but draws no glyph AND counts as content so Verovio renders the bracket over it". MEI's spec-correct form is `<rest visible="false">` — but Verovio doesn't implement `@visible` (issue rism-digital/verovio#202 from 2016, still open as of v6.1). Set it on a rest, the glyph still draws.

The other MEI invisible-rest form is `<space>` — but Verovio's tuplet-bracket-rendering pass only fires when the tuplet contains "content" children (notes/chords/rests). `<space>` is layout-only and excluded; an all-`<space>` tuplet renders no bracket.

Workaround used in HKL Composer: tuplet placeholders are real `<rest>` elements marked with `data-tuplet-placeholder="true"`. Verovio draws the bracket because they're rests; the rest glyph is hidden in CSS:

```css
#score svg g.rest[data-data-tuplet-placeholder="true"] { visibility: hidden }
```

`visibility: hidden` preserves the layout slot (so the bracket spans the right range); `display: none` would collapse it. See the next entry for the `data-data-` prefix.

### Verovio's `svgAdditionalAttribute` always prepends `data-` to attribute names

The option is `svgAdditionalAttribute: ['note@data-q', 'note@data-r', 'note@color', 'rest@data-tuplet-placeholder']`. Verovio reads each entry as `element@attribute` and copies the named MEI attribute onto the rendered `<g>` group. But it ALWAYS prepends `data-` to the SVG output attribute name — `data-q` becomes `data-data-q`, `color` becomes `data-color`, etc.

For HKL Composer's CSS selector hiding tuplet placeholder rest glyphs: the MEI attribute is `data-tuplet-placeholder`, the SVG attribute is `data-data-tuplet-placeholder`. The CSS targets the double-prefixed form. Internal HKL code that reads from the MEI doc (not the SVG) uses the single-prefix MEI form — only CSS / SVG-selecting code sees the double prefix.

### `TICK_TABLE` decomposition entries were wrong for dotted/double-dotted ranks

`src/composer/model.ts`'s `TICK_TABLE` is the greedy-decomposition lookup used by `decomposeTicks(n)`. Original entries had dur values off by one rank for the dotted/double-dotted rows — e.g. `{ ticks: 24, dur: '2', dots: 1 }` claimed "24 ticks = dotted half", but dotted half is actually 48 ticks (dotted quarter = 24). The dur values for ticks `{56, 48, 28, 24, 14, 12, 7, 6, 3}` were all one rank too coarse.

This was latent in the existing code because the only consumer was the cross-measure split logic in `insertWithSplit`, which is rarely exercised (user typically enters notes left-to-right without overflow). Tuplet placeholder regeneration via `decomposeTicks` surfaced it — fill+delete should yield a dotted-quarter placeholder for 24 written ticks, but the buggy table emitted a dotted half (48 ticks claimed; the live MEI then had a 48-tick rest representing a 24-tick budget, which is incoherent).

Fix: lines 127-142 of model.ts. Every value in the table now satisfies `ticksOf(dur, dots) === ticks` so `decomposeTicks` and `ticksOf` are mutually consistent. Anything that calls `decomposeTicks(n)` on a non-pow2 tick count benefits from the fix.

### Cursor stop semantics: forward-facing locator vs backward-facing user-perceived target

`locateCursor(v, c)` in `model.ts` is FORWARD-facing — it returns information based on `flat[c]` (the next element after the cursor's logical position). This is correct for INSERTION (the new element goes BEFORE `flat[c]`).

But the user-perceived "current note" in insert mode is BACKWARD-facing — `getCurrentElement(voice, 'insert')` returns `flat[c-1]` (the previous element). This is what dots/ties/Backspace operate on. Visually, the cursor anchors at `flat[c-1]`'s right edge.

The two perspectives mostly agree, but they diverge at element boundaries inside compound containers like `<tuplet>`. With an iter3 "between rule" (we tried it first), the cursor at "before F1 of a tuplet" was reinterpreted as layer-level "before tuplet" so insertions wouldn't false-fire as in-tuplet inserts. But that hid the legitimate "before F1 inside tuplet" position the user needs for prepending into the tuplet. The iter4 fix is to give every user-intent position a distinct flat-index: the tuplet wrapper itself is added to `navigableChildren` as a layer-level stop, separate from its in-tuplet stops. Cursor "before tuplet at layer level" (flat[c]=tuplet wrapper) and cursor "before F1 inside tuplet" (flat[c]=F1, flat[c-1]=tuplet wrapper) are now two adjacent flat-indices at the same visual x — and `locateCursor`'s forward-facing rule naturally distinguishes them.

Takeaway: if your cursor model has compound containers (tuplets, beams, repetitions), the flat-index list must expose ALL boundary positions, not just element positions. The default "before each element" cursor stops handle the simple case; container boundaries need explicit pseudo-stops (in our case, the wrapper itself is also a stop).

### `<dynam>` / `<hairpin>` insertion order in `<measure>` doesn't matter for Verovio rendering

I put expression elements as the LAST children of their `<measure>` (after both `<staff>`s and any `<lv>` stub-tie elements). Verovio doesn't care about MEI element order within a measure — it reads the control events by their `@tstamp`/`@tstamp2` and lays them out in time-order regardless of XML position. This mirrors the existing `<lv>` placement convention (lv elements also appended after the staffs).

If you ever need to query "all expressions in document order", do it by walking the measures first and then their `<dynam>`/`<hairpin>` children — not by DOM-order across the whole `<section>`, since `<measure>`s come in document order but their inner children don't have a meaningful order.

### Verovio's `@place="between"` works on a single `@staff` — and a probe column must be clear of stems

`between` is not a two-staff-only attribute in the loaded build (6.3.0): a dynam, hairpin or dir on `staff="1"` is centered between its staff and the next one down, regardless of instrument grouping (which is why it is wrong under a one-staff instrument — sonata m. 19, the viola's mp halfway to the piano). It centers the mark's REFERENCE POINT, so a glyph box sits ~0.3 space below true center, and it reserves the gap (a crowded gap grew 6.03 → 8.0 spaces for a 1.72-space mark) but keeps only a quarter space from the mark's own staff when the lower staff's overflow is tall, where `below` holds `dynamDist` and widens the gap further. The first probe (2026-10-07) concluded `between == below` for every variant, and was wrong: the treble line's first note (b4, stem down) overflowed the staff under the mark's tstamp, so Verovio pushed the `below` mark down onto the `between` position and masked the difference. Put a probe's mark under a column with no stem or notehead outside either staff (f4/g4 stems up above; e3–g3 stems down below), and only then read the numbers. The DOM centering in `render/textlayout.ts` that this replaced had re-implemented the built-in because the May helpers defaulted to `between` while Finale imports said `below` — see decisions.md 2026-10-07.

### Verovio grace notes: the slash comes from the note's own `@grace`, and never inside a beam

Read from source and confirmed on the loaded build (6.3.0, 2026-10-27):
- **The acciaccatura slash is drawn only when the note or chord ITSELF carries `@grace="unacc"` and its stem is not in a beam** (`view_element.cpp`: `stem->GetGrace() == GRACE_unacc && !stem->IsInBeam()`; the stem copies the note/chord's own `att.graced`, never a `<graceGrp>`'s). There is no slashed-beamed-group rendering anywhere. `@stem.mod="1slash"`, which Verovio's own MusicXML importer adds, changes nothing visible on a single grace.
- **A grace inside a regular `<beam>`** is filtered out of the beam's geometry (`Beam::FilterList`) and drawn as its own flagged note (slash included); a grace `<beam>` nested in a regular one renders as its own beam. Breaking the regular beam at the grace instead leaves its notes flagged.
- **Default stems**: single and beamed graces go up; a grace CHORD is stemmed by pitch (down when high).
- **`@grace.time` needs the `%`** (`data.PERCENT`): `"25"` silently clamps to 5 % in the timemap, with nothing in the log.
- **`@attach="pre"` means a TRAILING grace** (attached to the preceding event, a Nachschlag) — per the MEI spec and Verovio's timemap. The MEI-MuseScore doc's "leading graces use `attach="pre"`" is wrong.
- **Verovio's own timemap** (not used by Composer): acc takes `grace.time` % (default 50, clamped 5–95) of the main note regardless of the written value; unacc takes ~29 ms before the beat — except at a measure start, where its measure-relative score time makes it delay the main note instead.


### Page-view pagination is Verovio's castoff count transplanted by line index — the castoff IS a second authority

The derive casts off with Verovio (`breaks:'smart'`, full staves, Verovio's OWN line breaks), adopts its lines and page starts, re-balances the LINES (so the castoff's lines are never painted), then re-maps the page starts BY LINE INDEX onto the balanced partition (`balanceInitialBand`: `pageStartIds = pageLines.map((li) => newStarts[li])`). So the systems-per-page counts come from a layout nobody sees: on the sonata the castoff's lines run m66–69, 70–73, 74–77, 78–80 … while the balanced ones run m64–67, 68–71, 72–75, 76–79 …, and the castoff's counts [4,4,4,4,3,3,4,…] decide which balanced systems share a page. Two consequences (2026-10-08, Max's "pagination changed" after a save):
- A minor edit can flip a page boundary through the castoff while the screen shows nothing: during a session the owner carries the page starts (edits only repair lines; the cascade only pushes overfull pages), and the next load re-derives. Removing the `<dir>` "cresc." in m76 — Max's edit the night before — turns the castoff's counts from [4,4,3,3,4] back to [4,4,4,4,4] over pages 4–8: that single mark decides whether the balanced system m76–79 sits on page 5 or 6, and the three hide-empty one-staff systems (m90–98) then land on one page together.
- Hide-empty systems are substituted AFTER the castoff (render/hiddenstaves.ts re-renders them alone), so a page the castoff filled with three-staff systems ends up holding 216-px one-staff ones with a 700-px hole, and nothing pulls the next page's first system back (the cascade repairs overflow only). Page 7 of the sonata: 738 px of slack with a 606-px system on page 8.
Probe: `test/composer-inspect` scratch `probe-castoff2.js` pattern — `new verovio.toolkit()` with `renderer['buildOptions'](renderer['castoffPlan'](model.serialize(...)).strategy)`, read `getMEI({scoreBased:false})` for the castoff's lines/pages, compare with `pageBreaks.startIds` / `pageStartIds`. The fix is to paginate from the balanced lines with Composer's own measured extents (post hide-empty) and a pull-back step — not designed yet.


## Transcription quantization

### `TIE_COST` calibration matters more than `BOUNDARY_WEIGHT`

The duration Viterbi DP in `src/transcription/quantize.ts` balances three costs: atom complexity, ties (cost per non-final atom in a chain), and boundary penalty (crossing a stronger metric position). At `TIE_COST: 0.15`, the DP fragmented well-aligned durations: a 3-beat rest at bar start preferred `r4 r2` (cost 0.20) over `r2.` (cost 0.35). At `TIE_COST: 0.40` the dotted-half wins (cost 0.35 vs 0.45).

The ranking under-the-hood:
- 3-beat rest at bar start, dotted-half: complexity 0.35, boundary 0, ties 0 → total 0.35.
- 3-beat rest at bar start, quarter+half: complexity 0.05, boundary 0, ties 0.40 → total 0.45.
- 3-beat rest at beat 2 of 4/4, dotted-half: complexity 0.35, boundary `(50-25)*0.05 = 1.25` (crosses bar middle, weight 50) → total 1.60.
- 3-beat rest at beat 2, quarter+half: complexity 0.05, ties 0.40, boundary 0 → total 0.45.

Both "starts on beat 1" and "starts on beat 2" produce idiomatic notation. With TIE_COST too low (0.15), the beat-1 case wrongly fragments; with TIE_COST too high (0.60+), ties stop winning when they should (e.g., half note from beat 2 in 4/4 should be quarter+quarter tied, not single half).

### Lumatone has TWO velocity tables, not one

The firmware splits velocity processing into two independent SysEx-controllable tables:

- **CMD `0x08 SET_VELOCITY_CONFIG`** — 128 × 7-bit. **Output relabeling**: bin index N → MIDI velocity. HKL's table is the identity (slowest bin sent as 1); from May to November 2026 it reached the device only when a button was clicked, and since 2026-11-22 it is sent with every setup (next entry). The factory default (Terpstra's "EmptyVelocityCurveTable") is identity 0,1,2,…,127.
- **CMD `0x20 SET_VELOCITY_INTERVALS`** — 127 × 12-bit. **Press-time bin boundaries**: tick-count thresholds that determine which press-time ranges merge into which bin. Factory default has fine granularity at fast presses (1, 2, 3, …, 58) and accelerates at slow presses (170, 175, …, 310).

The two are entirely independent. External software (HKL, a DAW) can replicate CMD 0x08 by leaving the firmware LUT at identity and shaping its own MIDI velocity — *but it cannot replicate CMD 0x20*. By the time MIDI velocity reaches the host, the firmware has already binned press_time and the high-precision information is gone. CMD 0x20 is therefore the only lever that can increase the number of distinct velocities a given keyboard can physically emit.

The wire format for CMD 0x20 splits each 12-bit value into two 6-bit nibbles, totaling 254 payload bytes. Natural order on the wire (no reversal — unlike 0x08).

Sources: `TerpstraSysEx.2014/Source/TerpstraMidiDriver.cpp:366–380` (the Lumatone editor's source) (sendVelocityIntervalConfig), `KeyboardDataStructure.cpp:49` (DefaultVelocityIntervalTable).

### The device ran its preset's velocity tables, not HKL's, from May to November 2026

Found 2026-11-22 by reading `myVelocityTable` (128 bytes at `0x9e068`) and `myVelocityInterval` (127 × 16-bit at `0x9e0e8`; both addresses from `readelf -s` on 1.5.0's `LumatoneController`) out of the running controller through `/proc/<pid>/mem`. Both were byte-for-byte preset slot 5's `files/VelocityLookUp_5`: the factory interval table (1…58 in single ticks, then widening to 310) and a non-identity LUT (bin 0 → 127, 124, 121, 119, 117, 114, 112, 110, 108, 105, … reaching 1 at bin 97). Slots 0 and 2–9 hold the same two lines; slot 1 holds the identity-from-1 LUT with the factory intervals.

- **Why**: CMD 0x08 and 0x20 change RAM only, a power cycle or preset button reloads both tables from the preset file, and HKL sends them only from the two Push buttons in Calibrate Keys (`pushIdentityVelocityLut`, `pushVelocityIntervalTable` in `lumatone/lumadiag.ts`; nothing sends them on connect). Max pushed them in May 2026 and not again, so everything played, recorded and calibrated since then ran on slot 5's tables under the HKL curve tuned for the recipe (floor 0.10, γ 13.9).
- **What that response is** (computed from the saved file, the target curve and the house curve): press times of 1–22 ticks carry the whole dynamic range, in 19 distinct musical velocities (127, 103, 84, 73, 64, 52, 46, 41, 36, 31 for ticks 1–10), and every slower press sits on the floor (−20 dB, musical velocity 18). Max played it for months and calls it good enough, but it is not the baseline: he ruled the same day that the identity LUT and the linear interval table are (decisions.md 2026-11-22). The preset files as found are saved in `tools/lumatone-cal/backups/velocity-tables-20261122/` (gitignored).
- **Pushing the recipe tables onto that curve is not playable** (Max, 2026-11-22): the same touch reads 5–8 dB louder at 4–16 ticks, the range above the floor runs to 44 ticks, and a key that times half the ticks of its neighbors is 6–7 dB louder at 24–32 ticks, where on slot 5's tables both sit on the floor.
- **The Diagnostics overlay's `vN (Mt)` labels are not press times.** They reverse-map the voice's velocity (`audio.activeOscs[k].vel`), which since the velocity-domain split is the musical velocity after per-key gain and the input curve, through HKL's own parametric interval table. With floor 0.10 every slow press labeled as v18, "110–111t". Fixed 2026-11-22: the label's press time is decoded from the strike's raw velocity (`velocityCal.pressTicks`); tick numbers read off the overlay before that date are not press times.
- **The PIC does not cap the press timer near there**: in play mode (`0x1916` in the 1.5.0 image) the per-key counter starts at 0 when the reading enters the zone between the two thresholds, counts one per scan pass up to `0x800`, and rides the note-on (and, from re-entry on the way up, the note-off). A board sounds at most 20 keys at once (`0x1D54`).
- **A preset button held for 3 s saves the RAM tables over that slot's file** (StoreProgram), so a long press while pushed tables are live replaces the baseline on disk.

- **Fixed 2026-11-22**: both tables are part of the connect-time setup batch and of the re-push after a preset switch (`lumatone/sync.ts`; gate `test/hkl-midi/velocity-tables.mjs`). Read back from the controller's memory after a push, the tables were the linear thresholds and the identity LUT, so the two commands do land.

Rule: before reasoning about velocity, read what the device holds. A table HKL pushed once is not a table the device runs.

### Press time follows the timing window, in sensor counts

Measured by Max on 2026-11-22, on the identity LUT and one-tick interval table, with the overlay's tick labels reading raw velocity: the same soft touch (the median of several consistent presses per key) took 26 ticks on (−13, 2), 11 on (5, −2) and 6 on (9, 0). Their timing windows, MAX − MIN − 29 in the calibration the device was running (`median-firm-20261116`, verified in the controller's memory), are 78, 34 and 13 counts.

- **Ticks ∝ window counts** fits: scaled from the first key, 11.3 and 4.3 ticks. A line through the three is ticks = 0.31 × window + 1.3.
- **Ticks ∝ the window's share of the key's swing** does not: 19.2 and 11.0. (The shares are 0.73, 0.54 and 0.31.) That model was proposed first and was wrong; so was an earlier reading of the same test taken from labels that were not ticks (previous entry).
- So for one touch every key's reading climbs at about the same counts per scan pass, and a narrow key simply has fewer counts to cross. Across the 280 keys of that calibration the windows run 13…78 (10th percentile 37, median 49, 90th percentile 60), which at that touch is 4 to 26 ticks, 12 to 20 for the middle 80%.
- Three keys, one touch, one player. The narrowest key reads 6 where proportionality says 4.3, so scaling it to the median over-corrects it (22.6 ticks against 16.3 and 15.9 for the other two).
- **Until the built-in calibration of 2026-11-11 the device's windows were equal.** The pre-recalibration files (`tools/lumatone-cal/backups/lumatone-backup-20261108/`) hold MAX 70 and MIN 0 on 275 keys, with the same 15 + 14 overhead: a 41-count window on every one of them (the five keys lowered by ear: 31, 31, 31, 31 and 21). By the proportionality above that is the same press time for the same touch on all 275, and the built-in routine, which stores each key's own peak, replaced it with windows of 7…71 (13…78 after the firm median). What a uniform MAX costs is the note-on depth: it sits at reading 55 on every key, half-way down a key that peaks at 110 and out of a soft press's reach on a key that peaks near 55. The tick figures in decisions.md's 2026-05-18 entries (fastest reliable press 3 ticks, natural range 3…50) are not measurements to build on: Max, 2026-11-22: "the ticks shown at the time were computed, not real data, and that computation was apparently wrong".
- **The proportionality holds to the top of the range** (Max, 2026-11-22, raw tick labels, with the scales imported). On (9, 0), the narrowest key (13 counts, scale 3.77), the force that reads 1 tick reads 5–6 on its neighbors, and the force that reads 2 reads 8–9; its force-to-velocity matches theirs everywhere except at dynamics a typical key reads under 5 ticks, which it cannot resolve. So its ceiling below 127 is correct, not a defect: "If we allowed 1t to translate to a velocity any faster on that key, it would stick out more." His verdict on the per-key scale as built: "the best we can get in terms of per-key consistency". An observation the same day that every key *can* show ≤1, 2 and 3 ticks does not contradict this (the efforts differ), and a correction that scaled only the press time above 2 ticks, proposed from it, was wrong and was not built.

- **The proportionality is across keys at one setting of the thresholds, not across settings.** With `min lo` at 14 Max's ppp, p and f sat at about 21, 6 and 2 scaled ticks; with `min lo` at 3 (the median window 49 → 60 counts, +22%) he read them at more than 48, 23 and 5. The first counts of a key's travel take far longer than the rest, so starting the timer 11 counts earlier lengthens every press time by much more than the window grows, and by more for a soft press. (Approximate figures from two sittings the same day.)

HKL's per-key press-time scale (`velocityCal.applyKeyScale`; architecture/engine.md → Velocity architecture) is built on this: scale = median window ÷ the key's window, written by `tools/lumatone-cal/keydata-compare.py --scales`. The per-key *gain* it replaced multiplied velocity, which under a one-tick table is 128 − ticks: a gain fitted at one dynamic is wrong at the others.

### The per-key calibration can be read over SysEx

Found on 2026-11-24, when Max asked what it would take for HKL to make the per-key press-time scales by itself after a calibration. Until then every doc here said the per-key values could only be reached over SSH.

- **The commands**: `0x19` answers with a board's 56 per-key MAX values and `0x1A` with its 56 MIN values (`F0 00 21 50 <board> <cmd> 00 00 00 00 F7`; the reply is 120 bytes, each value two nibbles, high first). `0x1C` answers with the 56 validity flags, one byte each, not nibble pairs. `0x1B` (aftertouch MAX) is in the same enum and was not probed. Read only: the firmware has no command that sets one of them.
- **Where the answer comes from**: the controller's RAM copy (`boardId[board − 1]` at `+0x118` for MAX and `+0x150` for MIN, read in the 1.4.0 binary's `decodeMidiMessage`), which is the layer hkl.md already documented for the retired `/proc/<pid>/mem` scripts.
- **RAM is filled before the file is written.** In the 1.5.0 binary `storeKeySetting`, the `KeyData_N` writer, is called after boot from two places in `decodePicMessage`, each directly after a copy of the board's report into those same offsets. So a read is never older than the file. Not yet checked on hardware: a read made directly after Confirm against a fresh SSH save.
- **Checked on Max's unit** (1.5.0, 2026-11-24): MAX and MIN from all five boards equal the save of 2026-11-22, 280 keys of 280 in both rows, and the scales computed from the read equal the table the tool wrote from that save.
- **How it was missed**: the getters are in the firmware's command enum, which gdb prints by name (`gdb -batch -ex "print/x sysexGetMax" <binary>`; the names show in `strings`, and `info address` calls each "constant"). Nobody had listed the `sysexGet*` names against what HKL reads over SSH. Before writing that the device cannot report something, list that enum.
- **Finding callers without an ARM `objdump`**: read `.text`'s address and offset from `readelf -S`, scan it for `BL` words (`(word >> 24) & 0xF == 0xB`, target = address + 8 + the signed 24-bit offset × 4), and name each hit with gdb's `info symbol`. That is how `storeKeySetting`'s callers were found.
- **A probe can share the port with a running HKL**: mido over RtMidi goes through the ALSA sequencer (the bench tool's virtualenv has both), and HKL drops any reply that does not match the command it is waiting on.
- **A control message queued before a setup goes out ahead of it**: `sysex.replaceQueue` keeps unsent non-color messages in front of the new batch. The calibration read is therefore queued after `replaceQueue`, or a preset switch's re-push would wait behind fifteen reads (`test/hkl-midi/departure.mjs`, case F2, caught it).

### The window rule misses keys the calibration cannot identify

Found on 2026-11-25, from Max's report after the automatic key scales: (3, −1) "is the main key that reads as a problem, consistently. Its neighbors read fine relative to each other and their other neighbors." It plays too loud across the whole range.

- **The table was not at fault.** The device's ten calibration files were byte-identical to the save of 2026-11-22 (`keydata-backup.sh verify`), and HKL's `computeKeyScales` on them gives (3, −1) a scale of 0.789 (MAX 94, MIN 0, window 76, reference 60): a 2 dB boost. Its MAX in the four calibration runs is 87 / 88 / 94 / 95, 14.5 to 16.6 counts above each run's mean, so the median is not a bad one either. The calibration measured a high peak on this key consistently; the high peak does not mean a longer press time the way the rule assumes.
- **The rule was established with `min lo` at 14 and is applied with it at 3.** Every measurement in "Press time follows the timing window" used windows of MAX − MIN − 29. When `min lo` went back to 3 the same day, the scales were recomputed with 18 and the cross-key proportionality was not measured again.
- **Nothing stored marks the key.** (2, 0), next to it, has MAX 98 and MIN 0 (scale 0.75) and is fine by ear. Rest and peak say where a key's reading starts and ends, not how fast it gets from one to the other, and neither the four runs, the firm-minus-gentle difference, the slot's values on the other boards nor the board separates the two.
- **A scale is still the right form.** In two-finger presses of two nearby keys with one downward hand motion, logged passively, the ratio of the two keys' raw press times stayed within 0.11 from the hardest third of the presses to the softest in every pair played across the range (0.45 / 0.44 / 0.38, 0.51 / 0.54 / 0.50, 0.95 / 0.95 / 0.92, 0.64 / 0.66 / 0.61, 0.94 / 0.88 / 0.98, 0.52 / 0.54 / 0.43; 3 to 65 ticks).
- **The pair test gets a direction, not a size.** Eight pairs, first ÷ second, window rule against measured median: (1, 1) ÷ (2, 0) 0.60 / 0.62; (3, −1) ÷ (2, 0) 0.95 / 0.88; (9, 0) ÷ (9, −1) 0.48 / 0.42; (6, −5) ÷ (7, −4) 0.57 / 0.53; (6, −5) ÷ (5, −5) 0.59 / 0.50; (3, −1) ÷ (3, 0) 1.25 / 0.91; (4, −1) ÷ (3, −1) 0.59 / 0.97; (4, −1) ÷ (5, −1) 0.62 / 0.91. After the scales, (3, −1) comes out louder than each neighbor it was paired with, by 0.7, 2.7 and 4.3 dB. The three sizes disagree, and Max hears those neighbors as even with each other, so the difference is the test's own error: a steady bias per pairing of fingers and hand position, which a tight press-to-press ratio (the middle half of a pair's presses spans 0.06 to 0.14) does not reveal. Max: "I don't trust the evenness of my presses enough to apply this data directly."
- **A ratio says two keys differ, not which one is off.** Reading the pairs with (2, 0) as the fixed point made (3, 0) and (4, −1) the wrong keys and (3, −1) a sound one, the opposite of what Max hears. "If the pairs test and the detection don't show that, then they are invalid measurements." His ear is the fixed point.
- **An inference that was wrong**: that the slow first counts of travel, now inside every window, make the scales over-correct in both directions. The pairs that follow the rule come out slightly further from 1 than it predicts, not closer.
- **Play data understates what it finds.** In a 17-minute session (4,463 presses, 101 keys, ten of them with 100 or more) the per-key press times put (4, −1) ÷ (3, −1) at 0.84 and (3, −1) ÷ (3, 0) at 1.09, each between the pair test and the rule. Max: "It's likely that I subconsciously compensate for weak keys by playing them stronger, and vice versa." Compensation moves a measured ratio toward whatever the scales in force assert (complete, it would reproduce the table), so it shrinks an error without changing its sign. One piece in one layout also ties each key to one musical role. A key's presses spread by about 40% around its typical value, so 100 presses place it to 4–5%.
- **Not usable**: asking Max for the same force on many keys ("I'm not capable of the level of constant force that would be needed"); a dropped or released weight (it limits the range of force); the firmware's raw sensor stream for timing (about 16 samples a second).
- **The capture**: `aseqdump -p <Lumatone port>` beside a running HKL only listens. A note-on's channel and note are the physical key ((channel − 1) × 56 + note, channels counted from 1; `aseqdump` prints them from 0) and 128 − its velocity is the raw press time, while the device holds HKL's two tables.
- **What was built**: an override by ear for single keys (Calibration → Overrides; decisions.md 2026-11-25), whose collected values are the data for a better rule.

### A tick is one scan of the board, about 1.25 ms, and it is a firmware choice

Read from the 1.5.0 octave-board image on 2026-11-23 (computed from the code, not measured on the device).

- **The scan is paced by Timer0.** Setup at `0x5212`: `T0CON = 0xC4` (8-bit, instruction clock, 1:32 prescaler), reload `0xBC`, low-priority interrupt. That is 68 × 32 instruction cycles = 136 µs at the board's 64 MHz (62.5 ns per cycle).
- **Each interrupt reads one group of 8 keys** (handler from `0x0074`): for each of the 8 channels it selects the channel (`0x4824`) and stores one byte from PORTD into the readings array (`0x5CF`), then queues the group for the main loop (`0x4D00`), steps to the next of 7 groups (`0x5272`), and only then reloads the timer. The handler runs about 700 cycles (44 µs) before the reload, so groups are about 180 µs apart and a full scan of the 56 keys takes 7 of them: **about 1.25 ms, 800 scans a second**. The main loop takes each queued group and runs the per-key routine (`0x1916`) on its keys, which is where a press's counter advances by one: a tick is one scan.
- **The sensor is read through an external 8-bit converter on a parallel port**, not the PIC's own ADC, and in play mode each key gets a single sample per scan (the per-key routine then averages it with the previous one while the key is off). The 8-sample and 32-sample averages (`0x4692`) are the calibration routine's only.
- **If the main loop falls behind, a group's event is not queued** (`0x4D00` returns when the queue is full), and those keys' counters miss a scan. Whether that happens in play (during a color push, for instance) has not been checked; it would make a press read shorter than it was.
- **So whole ticks are not a clock limit.** The time base is a scan the firmware schedules, and the two readings on either side of each threshold crossing are already in memory (the previous reading is kept per key at `0x78F`), so the crossing times could be interpolated to a fraction of a scan. In real time Max's dynamics of 2026-11-22 are about 7.5 ms (f, count 5), 30 ms (p, 23) and 61 ms (ppp, 48) across the timed part of the travel (count + 1 scans, next bullet; first written here as 6, 29 and 60).
- **The count is zero-based: the scans seen in the zone, minus one** (read 2026-11-23, same image). On the first scan whose value lies between the two thresholds the routine sets the key's counter to 0 (`0x1E6A`); each later scan in the zone adds one (`0x1EC0`); the scan that passes the upper threshold sends the counter as it stands (`0x1D24` → `0x4700`). A transit of T scans is seen in the zone on ⌊T⌋ or ⌈T⌉ scans, T on average, so the count averages T − 1: a count of c is a transit of c to c + 2 scans, c + 1 on average. Count 1 is about 2.5 ms (1.25 to 3.75), count 2 about 3.75 ms, count 5 about 7.5 ms. The 1.4.0 controller uses the count unchanged (`SendMidiKeyStroke` rebuilds the 12 bits and calls `binary_search(table, count, 0, 126)`; 1.5.0's controller has not been read for this), and `binary_search` returns bin 0 for any count under the first threshold, so on a table that starts at 1 the counts 0 and 1 share the top bin: the overlay's "≤1" until 2026-11-23. Until that date HKL's curve took the count as the time, which made the line's steps larger than the piano law on real time: 3.5 dB against 2.5 from count 2 to 3, 2.5 against 1.9 from 3 to 4, 1.6 against 1.3 from 5 to 6 (and 6.0 against 3.5 from 1 to 2, which the default `full` hides under the ceiling). **Fixed 2026-11-23**: the default interval table is 0…126, and `velocityCal.pressTicks` and `velocityForTicks` add and remove the one, so a press time anywhere in HKL is the count plus one and, on that table, 128 − the velocity (decisions.md 2026-11-23). Tick figures read off the overlay before that date are counts, and input velocities from before it are one high. 1.4.0's `setMyVelocityInterval` stores the 127 thresholds unchecked and sorts them, so it takes a 0; whether 1.5.0's does is to be confirmed on the device (the hardest presses should split between velocities 127 and 126).
- **A press that crosses the whole zone between two scans never resets the counter** (same reading; not observed on the device). The note-on then carries whatever the counter last held, which after an ordinary release is that release's count.

### A board's key LEDs are one serial chain, rewritten whole on every keystroke (2026-12-13)

Read from the 1.5.0 octave-board image and `LumatoneController` on 2026-12-13 (copies of both in `tools/lumatone-cal/backups/lumatone-fw150-20261213/`), after the same structure was read in 1.4.0's.

- **One data pin, 56 LEDs.** The frame-out routine (`0x3BC6`) turns interrupts off and shifts 56 × 24 bits out of LATC bit 4, most significant bit first, a long high for a 1 and a short high for a 0: for chain position 0…55, one byte each from the arrays at `0x242`, `0x27A` and `0x20A`. The controller's red, green and blue commands (PIC `0x46`, `0x47`, `0x48`) fill `0x27A`, `0x242` and `0x20A`, so the wire order is green, red, blue. That is the protocol of the WS2812 family (the part itself has not been identified): each LED keeps the first 24 bits it receives in its own latch and passes the rest on. A second copy of the routine (`0x3CC2`) drives the two macro-button LEDs on LATE bit 0.
- **Key *k*'s LED is chain position 55 − *k*.** Data enters at key 55 and ends at key 0, so the keys downstream of key *k* are the ones with a lower index.
- **Light-on-keystrokes rewrites the whole chain at every note-on and every release.** With the interaction flag set (`0x037`; SysEx `0x07` → `setinteractkeyflag` → PIC `0x56`), the per-key routine doubles the key's three color bytes at note-on (`0x1DD0`) and halves them at release (`0x1C52`), in place, and sets a dirty mark (`0x207`); the main loop then sends all 56 LEDs (`0x530A`). Nothing touches an LED when a key enters the timing zone (`0x1E6A`).
- **A color frame is never compared with the last one.** `setOctaveColours` (SysEx `0x55`) copies the frame into `boardId[]` and queues red, green, blue and lights for every responding board; the PIC's color handlers copy all 56 bytes, and its lights command (`0x49`, at `0x54E`) calls the frame-out. A frame equal to the colors already showing still rewrites every chain it addresses.
- **The flag is one for the whole keyboard.** `setinteractkeyflag` takes a value and no board (body read in 1.4.0: one global byte, queued for all five boards; the same signature in 1.5.0).
- **A board reads its number from three pins** (PORTB bits 1–3, `0x518C`); the image uses no EEPROM.
- **The chain is write-only.** The image reads PORTB bits 0–3, PORTD (the sensor converter) and PORTE bits 2 and 4 (the macro buttons), and never PORTC; the frame-out reads no pin and calls nothing. The firmware cannot tell whether an LED is there, so a dead LED cannot hold up a board's start, its key scan, its replies to the controller or the ACK of a color frame.

**What a fault in the chain looks like** (Max's unit, 2026-12-13: (0, 0), key 27 of PIC 3, chain position 28). The key's LED goes dark at a slight press and stays dark after the key is let go, until the next rewrite of that board's chain: any key's note-on or release, or a color frame. While the key is held, the keys downstream of it ((−1, 0), (−2, 0) and every row with r ≥ 1) get no updates: a downstream key pressed before it keeps its highlight, and now and then downstream keys latch random colors that stay until the next rewrite. Key sensing is unaffected, and it happens during the boot animation too. That is what an LED that loses its supply while the key is down does: it loses its latched color, forwards nothing, and comes back blank. The cause inside the key has not been seen (the LED cannot be reached from outside). Software cannot prevent it, since the host hears nothing of a press before its note-on. A color frame sent after that key's release would clear what the fault left behind, and was not built: it does nothing while the key is held, and for a recording any flash is too many (Max, 2026-12-13). What takes the keystroke rewrites away is the firmware's own flag, for the whole keyboard: the Calibration panel's **Light on keystrokes** checkbox, added that day to try it (architecture/hkl.md → On-connect setup). Its effect on the fault has not been tried on the device yet. By the end of the same day the key relit after a full press only about half the time with the keystroke light on (Max), where earlier it had done so every time: the fault was getting worse within hours, and he stopped using the key. By 2026-12-17 a brush against the key was enough to put its light out, sometimes for a long time with the key at rest, and for as long as it was out the keys downstream showed no color change (Max): the LED's supply now drops with the key up, the intermittent form of the permanent failure. Half a board then stays stale after a ref change until the LED returns and something rewrites the chain. For that, HKL got the **Refresh lights when idle** checkbox that day (architecture/hkl.md → Lumatone output → Idle refresh): with no Lumatone key down and none touched for 2 seconds, the current colors are sent again once a second. It is latency-bounded, not a cure: nothing is repaired while the LED is out, and after it returns the lights are wrong for up to a second if the keyboard is idle, or until 2 to 3 seconds after the last note if it is being played. Not yet tried on the device.

### The Lumatone curve does not stack with the house curve, but a layered instrument's layer gains stack with it

Checked 2026-11-22, after the curve became the piano law. The engine's note-on gain is three factors: the house curve at the musical velocity, the instrument's range fade, and the picked layer's own gain (`samples-engine.ts`: `velocityToGain(v) * rangeAttenuation * blendedGain(layer)`).

- **House curve**: no stacking. The Lumatone curve's gain becomes a musical velocity through the house curve's inverse, so played back it sounds at that gain, within the rounding of a whole velocity (at most 0.006 of gain; `test/hkl-midi/lumatone-curve.mjs` checks every tick). Under the house curve's floor it sounds as velocity 1, −25.9 dB.
- **Layer gains**: read from the manifest of the re-gained Korg SP-250 bundle (`korg-sp-250-5layer-regain.hki`, 2026-09-13; layers at reference velocities 24, 48, 72, 96, 120, picked by nearest, so the boundaries are 36, 60, 84 and 108). `gainLevel` makes a note's layers equal in level, so at that end of the Layer loudness match slider amplitude follows the curve exactly. `gain` makes them equal in sones, which takes more level for the duller soft layers: against the level match, +5.7, +1.6, −1.0, −3.0 and −3.1 dB from the softest layer to the loudest (medians over the notes). At the sones end, the default, the level span from the softest press to the loudest is therefore about 17 dB where the curve says 26.
- **Where the dynamics fall**: on the default curve of that date (`full at` 125.6) Max's ppp and p (musical velocities 1 and 19) play the softest layer, his f (75) the middle one, and the two brightest layers come in only above f, at press times under about 4 ticks. (Unchanged by the rounded corner of 2026-11-23, which moves only the levels at two and three ticks.)
- **A layer switch is a step down in level and a large step up in the top of the spectrum** (measured 2026-11-23 from the bundle's audio, after Max heard a gap between 5 and 6 ticks on a key sounding G4; `full` 125.0, corner 1.5, the table at 0…126). The engine plays one layer, the nearest reference velocity, with no blend (`pickLayer`), so the switches are at musical velocities 36, 60, 84 and 108: with those settings 15.3, 8.2, 5.2 and 3.3 ticks after the key's scale, the same force on every key. On that key 5 ticks is musical velocity 87 (layer 96) and 6 ticks is 77 (layer 72), 1.4 dB apart on the curve. As played at the sones end (G4 uses the F♯4 samples; first 0.5 s and 2 s), the harder press is 1.5 dB lower in peak and RMS and about 1 dB lower A-weighted, 1.1 to 1.4 dB lower under 1.5 kHz, but 6.6 dB higher from 1.5 to 4 kHz and 16 dB higher above 4 kHz. Max hears it as "considerably louder". A press near the switch reads either tick, so one touch alternates between the two samples. The manifest's `trimStart` is not the playback start for a decaying instrument (the engine finds the onset at load, `findPerceptualOnset`): measured from `trimStart` the layers appear to start 1 to 50 ms late, which is an artifact of the measurement.
- **The Korg's own level per layer is close to velocity squared, and HKL plays every layer louder than that** (2026-11-23, from the manifest: `gainLevel` flattens the captured level, checked on F♯4 where all layers come out within 0.1 dB, so the captured level is 1 ÷ `gainLevel`). Medians over the notes, relative to layer 120: −27.4, −16.2, −9.3 and −3.8 dB for layers 24 to 96 (velocity squared gives −28.0, −15.9, −8.9, −3.9). The house curve plays those musical velocities at −17.2, −10.6, −6.1 and −2.7 dB, and the sones gains raise the lower layers further. So at a given loudness HKL uses a lower, darker layer than the Korg does (Max, by ear: "it already sounds darker than the Korg, if anything"); with `full` 125.0 a press at −6 dB plays layer 72 where the Korg at that level is nearer 86, and one at −18 dB plays layer 24 where the Korg is near 43.
- **Adjacent layers mix cleanly only when time-aligned to each other** (2026-11-23; C2, F♯4 and C6, each pair level-matched and mixed half and half). Started at the engine's own onsets (`findPerceptualOnset`) the pairs sit 0.02 to 1.8 ms apart, the phase between them growing with the partial number, and a mix combs: F♯4 layers 96 + 120 lose 18 dB at the 4th partial, and 24 + 48 comes out 3 dB under the power sum. Shifted to the lag of best cross-correlation (±3 ms searched; correlation 0.85 to 1.00), all twelve pairs mix at +2.2 to +3.0 dB over the power sum, which is how one signal adds to itself. Three notes of thirty for the mix itself.
- **The five captures of a note are one waveform, progressively brightened, and the brightening has stopped by layer 96 on most notes** (inventory of all 144 samples, 2026-11-23, after Max objected to "fewer samples than five layers": the Orchestrator's Discover curve was smooth, and his impression is that the Korg shapes its sound continuously across velocity; the inventory agrees with him). For every note, each pair of layers at its best alignment: correlation medians 0.972 (24–48), 0.980 (48–72), 0.993 (72–96) and 0.999 (96–120), the phases of partials 1 to 6 agreeing at 0.99 to 1.00 on a scale where 1 is identical, so the layers are not separate recordings. The captured level is the same curve on every note from A0 to A5 (about −27, −16, −9.2 and −3.8 dB for layers 24 to 96 against 120; the soft layers fall further in the top two octaves). The share of energy in partials 7 and up rises layer by layer: at A3 −38.5, −27.4, −18.2, −13.0, −13.1 dB for layers 24 to 120; at F♯4 −56.8, −39.9, −29.3, −19.4, −19.4; at C2 −11.2, −7.8, −7.3, −7.4, −7.5; under C2 it barely moves (A0: −3.6 to −3.2). Layers 96 and 120 are the same waveform (correlation ≥ 0.995) on 24 of the 30 notes; the exceptions are C5 to A5, where 120 is 1 to 6 dB brighter again, and the top octave. So five evenly spaced captures put two points on the flat top and one on each large step of the soft and middle range. What the Korg does between two captures cannot be read from the bundle; that needs captures at intermediate velocities. Per-pair figures: the inventory script's CSV (session scratch, not kept).
- **Each layer is the note's top layer through one 12 dB/oct lowpass that does not track pitch, plus a gain** (2026-11-23; `apps/analyzer/cli/hki-timbre.mjs` is the measurement, on 1/6-octave bands clear of each capture's own noise floor). One setting per layer for all 30 notes, fitted over the first half second: layer 24 cutoff 431 Hz and passband gain −24.9 dB, layer 48 863 Hz and −15.3 dB, layer 72 1690 Hz and −9.1 dB, layer 96 5510 Hz and −3.8 dB (velocity squared would give −28.0, −15.9, −8.9, −3.9); layer 120 is the open waveform. Rebuilt against the real captures over the first second, medians over all notes: correlation 0.990, 0.994, 0.996, 0.999 for layers 24 to 96; level error −0.4, −0.3, −0.3, 0.0 dB (worst about −2 dB, in the top octaves); spectrum error 2.7, 1.4, 0.8, 0.3 dB rms. The fixed cutoff also accounts for the soft layers' extra drop in the top octaves (layer 72 at C8 was captured 24 dB under layer 120, where it is 9 dB lower on the rest of the keyboard). Of the shapes one filter node can make, a one-pole lowpass and a 24 dB/oct lowpass fit worse (median error on layer 72, fitted per note: 3.1 and 2.8 dB against 1.4), a high shelf about as well. Fitting on A0–C5 alone gives the same cutoffs within 5 %; per-note fits above C5 are ill-posed, the fundamental being above the cutoff. Layer 24 fits worst, and its captures are the ones nearest the noise floor. **The window matters**: fitted over the first second the cutoffs come out about 12 % lower (364, 795, 1514, 5007 Hz, my first figures), because the filter is already closing (next entry).
- **The Korg's shaping closes during the note, more on soft notes** (same analysis, each layer against the top layer in later windows): the fitted cutoff at 0.5–1.5 s is about 0.88 of its early value for layers 72 and 96, 0.78 for 48 and 0.60 for 24, and at 1.5–3 s about 0.75, 0.59 and 0.56; the attack (first 60 ms) matches the early value. A filter fixed at note-on is right for the first second and leaves the tail of a soft note brighter than the Korg's. The late figures for the soft layers rest on few bands.
- **`findPerceptualOnset` is not a level-independent onset.** It scales the capture by the sample's stored gain and starts its search at −54 dBFS of that; a capture the gain leaves quieter than that returns 0, the start of the pre-roll. A tool that measures layers against each other must find its own start (hki-timbre.mjs: the first sample at a tenth of the capture's peak, then cross-correlation). Found when the tool's synthetic gate put a "note" window on pre-roll and fitted a soft layer 2 dB and 35 % off.
- **An offline-render gate must schedule on whole samples that are exact in binary.** `sNoteOn` snaps a start time UP to the next sample (`Math.ceil(t · sampleRate)`), so a time like 0.1 + 1.6 k seconds, not exact in floating point, lands a sample late for some k and a sample-for-sample comparison fails by the same large amount in unrelated checks. Multiples of 1/128 s are exact and whole at 48 kHz (`test/hki-timbre/webaudio.mjs`).
- **The curve instrument's lowpass takes level from a note, and nothing puts it back** (2026-11-23, after Max played it: "the entire dynamic range feels like a cliff somewhere in the middle of my expressive playing range between p and f. The soft end falls away to the point that a moderate p-pp dynamic is barely audible"; and then: "Our entire machinery relies on the amplitude of each sample's input being identical. If the filters are changing the amplitude, this needs to be accounted for and counteracted"). Measured per note as the tools measure a sample's level (K-weighted, 400 ms from the engine's onset), at the cutoff the curve gives each musical velocity under the house curve: below A4 the loss is 0.5 to 2.4 dB at musical velocity 23 (his p) and 1.4 to 4.3 dB at velocity 1; from A4 to C6 it is 2.8 to 8.0 dB at 23; in the top two octaves 10.8 to 24.6 dB at 23 and still up to 2.2 dB at 87 (his f). The build paired level with brightness "the Korg's way" and left this loss in on purpose; my question to Max about it mentioned only quiet soft notes at the top of the keyboard, so his approval did not cover it. **A wrong reading of mine, withdrawn**: I first explained the change by comparing against the five-layer instrument at the sones end of Layer loudness match (its level moves 4.5 dB between his f and p there) and suggested lowering the Lumatone curve's gamma. Max does not use sones on this instrument (he turned it off with the curve instrument, which was built on the conclusion that sones has no part in it), and the Lumatone curve is the piano law, calculated, not something tuned against an instrument: its form and gamma are not a lever here.
- **Put back on 2026-11-24** (decisions.md → "The curve instrument's notes keep their level"): the tool measures the K-weighted level the lowpass takes from each note at each cutoff and the engine multiplies it back, so the figures above are now the amounts restored, not lost. Three things learned on the way.
  - **The range Max was used to was the sones end's.** He had been playing the five-layer instrument with Layer loudness match at 1, where the soft layers are raised and the loud ones lowered (about 17 dB of range for the law's 26). The curve instrument is matched in level, so part of "the soft end falls away" was the missing sones lift and stays by design; the rest was the filter's loss. Establish which end of that slider a remembered loudness came from before explaining a change in it.
  - **Equal peak does not make notes equally loud, and this bundle had already shown it**: the September audit found 127 of 144 samples at the peak ceiling and their loudness spread over 10.8 LUFS. I recommended peak as the measure because the piano law is stated in peak amplitude, and Max had to point back at that. The law is a gain applied on top of a level; the level needs an energy measure.
  - **A repitched source loses level to Chromium's linear interpolation, the brighter the note the more**, which makes a filtered voice and an unfiltered one disagree by that amount. On the gate's synthetic tone (partials at k^-0.7 up to 18 kHz) 1.5 semitones takes 0.03 dB (A2), 0.2 dB (A4) and 0.44 dB (A6) of K-weighted level from the unfiltered note and nothing from the filtered one; on the SP-250 bundle 0.22 dB at most (C8) and 0.01 dB at the median note. Found when the browser gate's repitched notes were 0.55 dB off and the same notes at their own pitch 0.03 dB: the error had one sign for both bend directions, which a measure moving with pitch would not give, and a Node model with linear interpolation reproduced the browser's figures to 0.01 dB where a windowed sinc gave 0.18 dB at most. Firefox's resampler has not been measured.
- **Rebuilt in sones the same day** (decisions.md → "Correction the same day"). The level match did not play: no `full at` and `corner` pair gave an audible bottom and a top that did not feel like a cliff, and Max found nothing since the curve "remotely as playable as the best iteration of the layered instrument with sones".
  - **The sones match had two jobs.** Smoothing the hard layer switch was one. Making loudness independent of brightness, so that the velocity curve alone sets how loud a note sounds, was the other, and it does not depend on there being layers. I named only the first, twice (2026-11-23 and that morning), and told Max the level match was the physical one. A harder press on a level-matched instrument is higher in level and brighter, and both read as louder.
  - **A curve accepted by ear is a curve of loudness as it was heard.** The piano law was tuned on 2026-11-22 with the layers matched in sones. Before changing how an instrument is matched, ask which match every by-ear setting upstream of it was judged on.
  - **The diagnostic graph is absolute and the curve is relative.** The overlay's trace is the master's RMS over about 43 ms in dBFS; on the level-matched bundle a full-level SP-250 note reads about −11 dBFS on one channel (−16 to −8 over the notes), so a press at the house floor (−26 dB) reads near −37, or −34 with both channels summed (computed from the bundle; master volume taken as 1). "−35 dB on the graph" is a floor press, not something under the floor.
  - **At a large `corner` the curve stops being the law over most of the range**: going from `full at` 121.5 / `corner` 5.8 to 120.0 / 6.0 lifts an 80-tick press by about 2 dB and no more, because a corner that size pulls the whole line down.
  - **Accepted by ear the same day, and the complaint that looked like a hardware limit was the instrument's match.** On the level-matched bundle Max had concluded: "it really seems like the Lumatone isn't sensitive enough to handle it. Ticks are too noisy even with corrections at the slow end. Whatever I do at the fast end feels like some sort of cliff." On the sones-matched bundle: "a substantial improvement in playability and consistency over the previous best configuration with the layered instrument", at `full at` 125.0, now the default (decisions.md 2026-11-24, last entry). Between the two judgments the changes were the bundle and his own curve settings: nothing in the engine's code, in the curve's form or, by anything done in that session, on the device. A tick is as coarse as it was. When a playing complaint points at the device's resolution, check first what changed in the instrument since the last setting that played well.
- Max plays at full sones, "which is definitely the smoothest", and accepted the result as it stands (decisions.md 2026-11-22). The piano measurement behind the curve is of amplitude, so the level end is where "amplitude proportional to speed" literally holds; that is a fact about the two settings, not a recommendation.
- **The SP-250's pianos are stretch-tuned, so a capture's nominal `freq` is not its pitch** (2026-11-25; decisions.md → "The Korg piano's stretch is taken out"). Korg's manual says so ("About stretched tuning": PIANO 1 and PIANO 2 are tuned slightly flat of equal temperament in the low range and slightly sharp in the high range), with no amount and no way to turn it off. The Orchestrator stores the claimed 12-TET frequency, so every key played the stretch on top of its JI pitch: closed chords locked, a chord with its bass several octaves down did not. Read from the 144 captures and removed with one curve: none from C4 to F♯5, +0.4 cent per semitone above F♯5 (+12 at C8), −0.3 cent per semitone below C4 (−12 at A0). The engine repitches by target ÷ `freq`, so the correction is a new `freq` per sample and nothing else. What the measuring taught:
  - **A spectral line that repeats to a tenth of a cent is still not the pitch that is heard.** My first readings took partial 1 from 30 ms after the strike. They agreed to 0.0–0.3 cents across the five recordings of a note, and an estimator check on synthetic notes was within 0.1 cent, and on that I reported C6 as 9 cents flat of its neighbors. Max heard the intervals around C6 as pure and read the numbers as "a gentle stretch across the range behind a whole lot of noise". He was right: C6's fundamental is a loud burst that is gone in 40–60 ms, and the reading was of the residue 20–30 dB under it. Weighted by the fundamental's own energy from the strike, C6 is on the curve. A reading is of the part of the note the window weights; check a pitch claim against an interval he can hear before reporting it.
  - **What is left around the curve**: about ±2 cents from A5 up, where the pitch itself moves a few cents between attack and sustain, and up to 5 cents below C3. Max: "2 cents of scatter is not concrete", so no sample is labeled from its own reading.
  - **In the bass the fundamental cannot be read directly**: at A0 and C1 partial 1 is too weak (the five recordings disagree by 42 and 65 cents), and from D♯1 to A2 it sits up to 5 cents from where the other partials put it. The bass readings are a fit of partials 2–16 to a stiff string (f_n = n·F·√(1 + B·n²)), which holds to 0.3–0.5 cents; B runs from about 5 × 10⁻⁵ at A1 to 4 × 10⁻³ at F♯6. A3's partial 1 is a composite line and reads anywhere from −22 to +14 cents by window: use the fit.
  - **By ear against a sine confirms the stretch and its size, not cents** (the tuning-check page of 2026-11-25, a loop of each sample with a sine on a ±20 cent slider): the timbres are too different, there is no control sample, and the piano drifts after the attack. "Chords stay locked because their notes' drift happens together" (Max).
  - **The soft layers' loudness can be had from the 120 layer alone** (2026-11-26; analyzer.md → Brightness curve). Filter the top layer, bring it back to its own K-weighted level, and compare sones: that reproduces what the five real layers' two gains said within about a dB, change of sign in the top octaves included. It is what lets a single-layer capture stand on its own, and it is a second confirmation of "each layer is the top layer through one lowpass".
  - **Every capture carries the same narrow notches** from the Orchestrator's de-whine stage: the documented 1502 Hz comb and 15.6 kHz tone, and 16 more between 507 and 2820 Hz, 12 of them at exact odd multiples of 60 Hz (my inference: mains hum taken up by the whine calibration). None sits on a fundamental from C6 up. Max: "not relevant as they make up part of the sound's inherent tone"; do not treat them as a defect of the bundle. That held for the 30-note capture, where no notch met a fundamental; on the 88-key capture of 2026-11-26 one did (below).
- **The 88-key capture of 2026-11-26 (one layer at 120 on every key) showed what the 30-note ones could not** (scripts and tables: local, not in the repo).
  - **The SP-250's piano is about 22 recordings, each played at several rates over 3 to 5 keys.** Inside a run the lower key repitched onto the upper matches it waveform for waveform (correlation 0.95 to 0.998), and the inharmonicity is flat across the run to about 1 % (A0 to C1 all read 1.17 × 10⁻⁴). The runs: A0–C1, C♯1–E1, F1–A1, A♯1–C♯2, D2–E2, F2–A2, A♯2–C♯3, D3–F♯3, G3–A♯3, B3–D4, D♯4–F♯4, G4–A♯4, B4–D5, D♯5–F♯5, G5–A♯5, B5–D6, D♯6–F♯6, G6–A♯6, B6–D7, D♯7–F7, F♯7–G♯7, A7–C8 (from B6 up the notes are near enough to sines that the waveform test separates recordings poorly, so the top three boundaries are probable, not certain). Level, decay, brightness and the weight of the knock step at each boundary. **A♯6 | B6 is one of them**: the step Max hears ("much less pure and more noisy") is two Korg recordings meeting, with the tone about 9 dB lower and the knock about 6 dB higher on the upper side. The run B5–D6 is the old C6 sample's: a fundamental that collapses within 0.1 s, on all four keys.
  - **The per-key pitch readings of 2026-11-25 were right, and the Korg's tuning is not smooth.** Inside a run, the repitch that matches best is the interval the Korg puts between two keys, with no partial estimated at all. For F1–A1 it gives 98.67, 100.00, 104.58 and 98.59 cents; the stiff-string fits give 98.7, 100.0, 104.6 and 98.6. The fits also repeat the 30-note capture of July within 0.1 to 0.3 cents (A1 −3.1 against −3.2, D♯1 −7.5 against −7.4). So the scatter Max and I had put down to measurement is the instrument: against the accepted curve it is 2.9 cents rms below C4, 0.9 from C4 to F♯5 and 2.1 above, with G♯1 6.7 cents sharp and A♯0 5.8 flat. The curve itself holds as the trend (slopes refitted on 81 keys: −0.287 and +0.414 cents per semitone, against −0.3 and +0.4). What was wrong on 2026-11-25 was one reading, C6's, taken after its attack had gone; the lesson above about where a reading is weighted stands, the conclusion that all the scatter was noise does not.
  - **A de-whine notch on a mains harmonic takes a note's partial with it, and it took E5's fundamental.** The whine calibration picked up odd multiples of 60 Hz again (540, 660, 780, 1140, 1380, 1740 Hz in this capture), and the 12 Hz zero-phase notch at each is cut from every take. 660 Hz is 0.7 Hz from E5's fundamental and 780 Hz is 4 to 5 Hz from G5's: E5 came out with its fundamental 11 dB under its run-mates' and gone in 0.08 s, G5 3 dB under. 660 Hz is also E4's second partial, A3's third and E3's fourth, and 780 Hz is G4's second and G3's fourth; those takes keep their level and match their run-mates less well (0.76 to 0.88 where clean ones give 0.98). The signs in a take: its raw peak is 1.5 to 4 dB under its run-mates', it does not match the keys on either side while those match each other across it (D♯5 → F5 0.994), and before the strike there is sound at the note's own pitch, the notch ringing backward in time. I first read that last sign as a retake recorded over the first take's tail, and Max guessed the previous key's decay; neither is it (the job list runs low to high, and the pre-strike sound is on the note's own partials, 74 %, not the previous key's, 1 %). A recapture with the same calibration would have cut the same notes; since 2026-11-26 the Orchestrator notches only tones above the capture's highest note (decisions.md), so a fundamental can no longer be hit, though an upper partial of a high note still can. Before building from a capture, list which low partials sit within 6 Hz of a notch; a key left out costs nothing, since the engine plays it from the neighbor as the Korg does.
  - **`hki-regain.mjs` on single layers does not reproduce the five-layer instrument's balance.** It levels a note by its one capture, where a layered note is leveled by the mean of its layers. On the 30 keys both sample, the single-layer build is 2.6 to 3.9 dB louder from A0 to D♯4, about 2 dB at A5, level at C7 and 3.9 dB quieter at C8. A smooth trim across the keyboard (the tool's own smoother, fitted to those 30 differences) brings it within 0.8 dB. Which balance is wanted is Max's by ear.
  - **One sample per recording: every key has to come from its own recording, and one take per run cannot do it.** The engine serves a pitch from the sample nearest in pitch, so the boundary between two kept takes is midway between their labels. Keeping the middle key of every run puts the top key of a run of four exactly two semitones from both its own sample and the next run's, and the labels' few cents decide it (7 of 88 keys went to the neighbor). I then chose takes that kept every boundary off the equal-tempered pitches and left 5 keys to a neighboring recording, calling that minor. It is not: adjacent recordings differ far more than a key's worth. E♭4 moved from the D♯4–F♯4 recording (partials 2 and 3 at −4 and −7 dB) to the B3–D4 one (−12 and −14 dB, and 8.5 dB less above), and Max heard it at once as "extremely tinny"; A1 and C♯2 lost about 20 dB of upper partials against the fundamental. With one take per run the boundaries land on the Korg's own only with takes at the edges of runs (3 semitones of repitch), and not at all once notch-hit takes are excluded. Two takes in the runs that need them does it: 28 takes for the 22 runs, every boundary where the Korg has it, repitch within 2 semitones (built 2026-11-26: all 88 keys from their own recording, and from A0 to B6 each within 0.2 to 0.4 dB of its own take at the median, 5 dB at the worst).
  - **The 30-sample instrument had the same fault, and the two captures agree.** Its samples sat a minor third apart with no regard for the Korg's runs, so 13 keys played from a neighboring recording (C♯1, A♯1, A♯2, G3, D4, G4, D5, G5, D6, G6, D7, F7, G♯7): D4, for one, came from the fuller D♯4–F♯4 recording, where the Korg's own D4 is the thin B3–D4 one. The audio itself is the same in both captures on the 30 shared keys: waveform match 0.976 at the median, pitch within 0.5 cents, the same decay, the spectrum within 1 dB of the fundamental through the middle. The new capture is 6.4 dB lower at the recorder and quieter before the strike by 6 to 28 dB; each has its own notches (22 then, 15 now), which is most of what separates two takes of a key (the old A1 matches the new one only 0.36, with three partials on its notches).
  - **Still open in the high range**: the C7 sample (keys B6–C♯7) sounds "much less pure and more noisy" than the A6 sample below it (Max). Measured: its fundamental is about 8 dB under A6's from 30 ms on, and at a click's velocity (55, lowpass 1554 Hz) the tone of every key from B6 up is under its own knock. The C6 sample's fundamental collapses 20 dB within 60 ms in all five captures; its level does not sound out of place to him. All of this was measured on the mono mix (next entry): in the Korg's sum the B5–D6 recording keeps about 1 dB less than its two channels' energy and the G4–A♯4 one 6 dB less, so part of what was measured here is the mix, not the piano. Not judged again in stereo.
- **Every capture up to the evening of 2026-11-26 was the SP-250's mono mix, and no repair of that mix survived Max's ear; the instrument is stereo now** (decisions.md → "The Korg piano is a stereo instrument"). Scripts and tables: local, not in the repo.
  - **One cable in L/MONO with nothing in the R jack records left plus right.** With a dummy plug in R, L/MONO is the left channel alone. Two single-channel passes at identical settings (left, then right) and the earlier mix capture settle it: at the right timing between the two passes, g·(L + R) reproduces the mix take key by key, with a residual a median 28 dB under the mix and one gain for both channels (−4.3 dB). The comparison has to leave out the mix's own de-whine notch bands, or the takes those notches damaged (E5, G5, A3) cannot be timed; those were timed from a run-mate instead, since within one recording the phase between the channels at each partial is the same on every key (the two methods agree to 0.04 ms where both exist).
  - **The mix cancels, differently for each of the 22 recordings, and that is where the "seams" came from that Max never hears at the keyboard.** Two speakers add the channels' energy; a wire adds their waveforms. Per low partial the Korg's sum keeps anywhere from 3 dB more than the two channels' energy to 8 dB less, on every recording; on G4–A♯4 it keeps 9 to 15 dB less of the fundamental. The channels are time-coincident (the hammer knock above 1 kHz arrives within 0.12 ms on 27 of 28 takes), so this is phase that differs from partial to partial, not a delay between two distant microphones.
  - **Three mono repairs, all rejected by ear.** (1) Each partial from the channel with more of it, scaled to the energy of both, with a one-channel attack crossfaded in: steps between neighboring recordings fell (level 2.8 → 2.3 dB rms, fundamental 8.2 → 6.9 dB, spectral weight 0.48 → 0.32 octaves) and Max found the seams practically inaudible and the timbre "terrible, and nothing like the original piano" (muffled attacks, a harsh and dull decay, chords out of tune). (2) One time shift per recording: it restores a canceled fundamental (7 keys under −3 dB → none) and breaks another partial (−13.5 dB on D♯4–F♯4); applied to G4–A♯4 alone, that recording stood out more than before. (3) Nothing: the Korg's own sum. His conclusion: the SP-250 cannot be played back evenly in mono. A phase move between the channels is a change of timbre in their sum, by definition.
  - **In stereo the pan lives in the attack, and a gain per channel cannot center a recording.** Left minus right of the first 20 ms follows one line across the keyboard (−2.2 dB per octave, +8.6 dB at A0, −7.2 dB at C8; median 1.3 dB off it, three takes over 5 dB); the body of the note (20 to 400 ms) is irregular from recording to recording (median 2.8 dB off its line, nine takes over 5 dB). Setting the channels to equal whole-note energy therefore scrambled the attack, and the pan came out random by ear. Setting the first 20 ms equal came close to centered and "ruins consistency on its own": a recording's two channels are not one sound at two levels, and raising the quieter one brings up whatever it holds (on D♯5–F♯5 the hammer: its highs went from centered to 14 dB left).
  - **A small pan move on one take is safe; a large one is not.** D♯5–F♯5 was the one recording that stood out by pan (12 dB right of the line in the attack). Moved 14 dB: a hammer in the left ear. 7 dB: the hammer back, and an outlier to the left. 3.5 dB (left +3.1 dB, right −0.4 dB, total energy kept): no hammer, and within the tolerance of the rest. Max: this may be used to refine other takes later.
  - **Every key from its own recording holds in stereo too, and the second take in six recordings is what keeps a boundary quiet.** With one take per recording and the D♯5–F♯5 take removed (21 takes), E5 played from the C5 take 4 semitones up and F5 from the G♯5 take 3 down: "far worse than the pan discrepancy was". G♯2 | A2 (2 up against 2 down, across two recordings) was noticeable as well, where the 28-take boundary beside it is 1 up against 1 down. Everything fixed in a recording (knock, body resonances, decay, stereo balance) moves with the repitch, in opposite directions on the two sides of a boundary.
  - **The device's whine comb drifts between sessions**: 12056.6 Hz in the left pass and 12046.3 Hz in the right an hour later, against a 12 Hz notch. Two passes are each notched with their own profile before they are put together, never after.
  - **The numbers did not predict his ear, repeatedly.** Evenness of per-partial energy predicted a better instrument (it was the worst); a restored fundamental predicted a closer match to the neighbors (it stood out); equal channel energy predicted a centered image (random); a list of takes "made worse" by attack balancing named four, and he heard one, not on the list's top. What did hold each time was a mechanism stated after his report. For work only an ear can judge: the first candidate goes to him with the minimum checks that it is well formed, and one variable at a time.

### Lumatone velocity pipeline: PIC measures, BBB binarizes + relabels

(Corrects an earlier-and-now-deleted lesson that claimed the BBB was a pure MIDI proxy.)

The architecture, verified by disassembling the firmware binary (`TerpstraController/TerpstraController` 1.4.0, from a local mirror of the device) (1.4.0 offsets `0x11d30 binary_search`, `0x11e78 SendMidiKeyStroke`, `0x9c84 decodePicMessage`, `0x15f00 setMyVelocityInterval`; the same functions, with the same callees, in 1.5.0's `LumatoneController` at other addresses):

1. **PIC** (5 per-board microcontrollers) measures press-time as a 12-bit tick count and emits a UART message `[0x30, cmd, key, hi_byte, lo_nibble_byte, 0xFF]` to the BBB. `press_time = (hi_byte << 4) | (lo_nibble_byte & 0x0F)`.
2. **BBB** (the controller program) decodes the message, then in `SendMidiKeyStroke`:
   - Runs `binary_search(myVelocityInterval, press_time, 0, 126)` → bin index 0..127.
   - Reads `myVelocityTable[bin]` → MIDI velocity 0..127.
   - Looks up per-key channel/note from `boardId[board-1]` (`board_properties`, 638 bytes per board).
   - Sends the 3-byte MIDI message via `writeToMidi`.
3. **Host** (HKL) receives the final 3-byte MIDI note-on.

So `myVelocityInterval` (CMD 0x20, 127 × 12-bit) and `myVelocityTable` (CMD 0x08, 128 × 7-bit) live on the **BBB**, not the PIC. They're consumed at runtime by every keypress. We have full read/write access via `/proc/<pid>/mem` and full edit power via the documented SysEx commands.

Implications:
- **Press-time precision is integer-tick** (12-bit, 0..4095) — the PIC's timer resolution. Anything finer is unreachable.
- **The BBB's `binary_search` semantics matter**: on a threshold table with duplicate values, it returns one specific bin (the bisection-tree midpoint where the exact match is found), not all of them. This creates an irregular reachable-bin pattern that can stutter the dB-per-tick response — see the "binary_search on duplicates" lesson below.
- **Anything we want to change about velocity** can be done from the BBB without touching the PIC.

### Velocity resolution is exactly `high − low + 1 + 2` reachable bins (one per integer threshold, plus the two open-ended boundary bins)

(Corrects an earlier-and-now-deleted lesson that claimed sub-tick firmware resolution. That conclusion came from a flawed simulation that fed fractional keys to my binary_search reproduction — but the PIC only emits integer 12-bit ticks, so fractional keys are physically unreachable.)

Empirically validated: with γ_int=1, low=3, high=50, integer keys 0..4095 produce exactly 49 distinct bin outputs from binary_search. Add the two boundary bins (0 for key < low, 127 for key ≥ high) and that's 48 distinct integer thresholds + 1 = 49 reachable. The user observes ~47–48 in practice (depending on whether they ever reach the open-ended bins at both extremes during play).

This means **widening the integer range** is the only way to increase reachable velocity count. Tightening `low/high` to the user's actual press-time range maximizes information density (every velocity bin corresponds to an achievable physical press-time), but tightening *below* the range hardware can produce wastes bins and clips the dynamic range.

### Binary_search on duplicate thresholds produces an irregular reachable-bin pattern

> **2026-11-22**: the fix below is off by one. The table has 127 entries, so `low` … `low` + 126 (1…127) is the span with one threshold per tick; `low` + 127 skips one (with 1…128, 64 and 65 ticks share a bin). The "natural range 3..50" and the steep audio gamma it mentions belong to the superseded recipe. `velocityCal.pressTicks` decodes any bin of a run of equal thresholds to the same tick, whichever one the bisection lands on.

When the CMD 0x20 integer threshold range is narrower than 127 entries (e.g. low=3, high=50 spans 48 integers across 127 entries), each integer value occupies a run of 2–3 adjacent table indices. The BBB's `binary_search` returns the index where an exact match is found via bisection — which lands at a specific mid in each run, not the first or last. Result: adjacent integer keys produce bin-index jumps that alternate between Δ=2 and Δ=4 (one extra step every ~3 ticks). After the CMD 0x08 identity LUT, this becomes alternating dB-step sizes (e.g., 0.31 / 0.31 / 0.31 / 0.65 / 0.31 / 0.31 / 0.31 / 0.65 / ... at γ_audio=2.3).

**Fix**: widen `high` so the integer threshold count equals 127 (e.g., for low=3, set high=130 → 128 distinct integers fill the table with no duplicates). Every integer key then exact-matches at a unique index, and the reachable bins become contiguous 1:1 with tick count. Costs nothing on the user's natural play range (they still emit ~48 distinct velocities for 48 distinct press-times), but eliminates the structural step-doubling.

Trade-off: full-range vels compress into the loud half of MIDI velocity space (vel ≈ 80..127 for press-times 3..50, with vel ≈ 1..79 for press-times the user doesn't physically produce). Compensate downstream with a much steeper audio γ (≈14 for full 30 dB range under high=130, vs ≈2.3 for the same range under high=50).

### "Match audio gamma" intuition is wrong for the CMD 0x20 curve

Tempting reasoning: if the audio curve is γ=2, setting CMD 0x20's γ_int=2 should "cancel" and give a uniform perceptual ramp. Empirically wrong — power-law composed with power-law is still a power law, not uniform in dB.

What's actually correct: γ_int = 1 (linear), regardless of γ_audio. With γ_int = 1 the velocity output is a 1:1 monotonic function of press-time tick count, and the audio curve's shape is then the only thing affecting per-tick dB stepping. Any γ_int ≠ 1 just adds confusion about the bin distribution without changing the reachable-velocity count.

For "uniform dB per tick" the press-time → gain composition would need to be exponential. Power laws can't produce that, so accept a residual taper: bigger dB steps at the loud end, smaller at the soft end. This is a property of `gain = floor + (1−floor)·(v/127)^γ`, not a defect.

### Hardware MAX is not a reliable dynamic-range lever for narrow-ADC-swing keyboards

> **2026-11-22**: "narrow-ADC-swing" described this unit with `max` 15 and `min lo` 14 on every board, which took 18 counts more than stock out of every key's window. The swings themselves are what the calibration files say (42…110 counts at a firm press); what was narrow was the part of them being timed.

The MAX-raising workflow under "Per-key calibration converges in 3-4 passes" assumes the dead-key rate climbs gracefully as MAX rises. On Max's unit it doesn't — `MAX=70` produces ~3 dead keys, `MAX=80` produces 20+. The casualty distribution is unit-specific; some keyboards have so tight a physical ADC swing distribution that any meaningful MAX bump kills 5–10% of the keyboard. And even on surviving keys, p5 doesn't drop when MAX climbs, because the firmware's press-time → velocity mapping is insensitive to where the measurement window sits within Max's compressed swing range.

Before assuming the iterative `--bulk-change` / rescue loop will work on a given unit, *diagnose first*: bump MAX by ~10 counts once, count dead keys. If the count jumps from a handful to 20+, the hardware lever is exhausted. Pivot to software input-curve shaping (`docs/decisions.md` → "Velocity shaping: software input curve over hardware MAX raising"). The Phase 3 MIN tuning (raising MIN selectively for keys with p95 < 100) still works — it's independent of the hardware envelope and addresses a different failure mode.

### Rest consolidation in voicing fixes the "mirroring" bug

When `voicing.ts` splits a chord across staves via the middle-C threshold, the off-hand staff gets a rest of identical atom structure to the original chord. For a treble passage of 8 eighth notes, the bass would emit 8 eighth-rests mirroring the rhythm — visually wrong (an all-rest bar should be a single whole rest).

Fix: after the voice split, walk each voice's stream; consecutive rests merge into one duration, slice at bar boundaries, re-fed through `splitDuration` (the duration DP). A treble bar of 8 eighth notes against an empty bass voice → bass gets a single `r1` after consolidation. A treble + a single quarter-note pickup in the bass → bass gets `quarter + half-rest` (the user's specific example).

The re-fed DP runs per-bar slice so rests don't tie across bars (rests don't carry ties — a tie between rests is meaningless in any notation, and `meiEmit` only assigns `@tie` to note/chord atoms, never rests).

### Asymmetric cross-references silently fail on the "rare" direction

`data-tie-partner` had two writers with different conventions: `toggleTieOnCurrent` set it bidirectionally on each pair; `insertWithSplit` (auto-tie-on-overflow) set it backward-only (each `m`/`t` piece pointed at its predecessor; the `i` initiator had no back-reference). The orphan-cleanup code walked `data-tie-partner` from the deleted note to find the partner — which worked for `toggleTieOnCurrent`-created pairs (either side knew the other) but missed cases when the `i` side of an `insertWithSplit`-created chain was deleted. The downstream `m`/`t` survivors were left with `data-tie-partner` pointing at a deleted xml:id, and Verovio emitted "Expected @tie median or terminal in note 'X'".

The asymmetry was latent for months because typical use (toggle on adjacent notes; delete the second) hit the symmetric path; the bug only fired when a chain's initiator was deleted, which the user reached via "tie a note, then backspace into the chain head". When a single attribute has multiple writers with different invariants, expect the rare direction to be wrong. Fix here: split persisted INTENT from derived REALIZATION, and centralize realization in one idempotent pass (`normalizeTies`) — see decisions.md.

### State machines outside the model leak across automated tests

`tools/composer-test/run.mjs`'s first cut reset Composer between fixtures by calling `model.replaceDocument(emptyMei)`. That works for the MEI document but NOT for the input.ts module-private `state` object (entry mode, cursor mode, pending hairpin/tuplet), `main.ts`'s `lastHeldKeys`, the score scroll position, or the renderer's view mode. A prior fixture pressing the `Insert` key left `mode='overwrite'` set for the next; a prior bridge test left A3 "held"; page mode left the viewport scrolled into a corner of empty paper.

The toolbar gave it away the moment the visual baselines were inspected — "OVR" mode and "held: A3" both shown despite a fresh model. Fix: `RESET_SNIPPET` now explicitly clears every ambient state machine that lives outside the model — `getInputState()` returns a runtime-mutable reference (`Readonly<>` is a TS type only), `lastHeldKeys` clears via a `held-keys: []` bridge broadcast, `score.scrollLeft/scrollTop` zero directly, `renderer.setViewMode('scroll')` forces deterministic layout. Whenever new global state is added to Composer, the reset path needs the same treatment.

### ASI bit me in a template-literal-injected IIFE

`runner-core.mjs` initially wrote
```js
const INJECT_LIB = `(() => { window.__cursorTrace = ${CURSOR_TRACE_FN}; return ${ASSERTION_LIB}; })()`;
```
where `ASSERTION_LIB` was itself `(() => { ... })()`. After interpolation the embedded text started with a newline followed by `(...)`, and Automatic Semicolon Insertion parsed `return\n(() => { ... })()` as `return;` followed by an unreachable expression statement. `window.__test` never got defined; every assertion threw `Cannot read properties of undefined`.

The injection LOOKED right and the surrounding eval succeeded — the result just came back `undefined`. Defeat ASI by always parenthesizing interpolated expressions in JS-string templates: `return (${EXPR});`. Same trap applies to any code generator that embeds expression text into a function body.

### Headless Chromium leaks on parent-shell kill

`lib/chromium.mjs` spawns Chromium and exposes a `stop()` callback that the runner's `main()` calls in a `finally`. That works for the normal exit path. It does NOT work when the parent shell of a background bash invocation gets killed mid-task — the `finally` doesn't run, and Chromium plus its `/tmp/hkl-composer-test-*` profile directory leak. Several hours of background-shell test runs left ~30 zombie processes pinning ~3 GB of memory and disk.

Since 2026-11-01 `launchChromium()` handles SIGINT, SIGTERM and SIGHUP: each stops the browser, removes the profile and exits 128 + signal, so a Ctrl-C'd or stopped run cleans up. Only SIGKILL of the runner still leaks. If it happens, kill only the leaked Chromium's own PID — never by name or pattern (a pattern also matches a browser you're using) — and delete its stale `$TMPDIR/hkl-composer-test-*` profile. Long runs still go in the background with output captured to a file (test/composer-test/README.md).

### Visual screenshots in page mode capture mostly empty paper

CDP `Page.captureScreenshot` with `clip` set to the rendered SVG's `getBoundingClientRect()` should give a tight crop of the music. In page mode the rendered SVG IS the paper page — full-toolbar width by ~A4 height — with the music tucked into the top-left corner. The clip rect was correct (matched the SVG bbox); visible content occupied < 5% of the clip area; any visual regression would be lost in the white expanse.

Earlier fix (since superseded): force scroll mode in `RESET_SNIPPET`. That avoided the empty-paper problem but produced screenshots that didn't match live behavior (Max uses page mode), defeating the purpose of pixel tests.

Current fix in `tools/composer-test/lib/visual.mjs`: compute the clip bbox as the union of `<g class="system">` elements + selection overlay rects + any non-zero-opacity cursor overlay child, plus 16 px padding. The tests now render in the same view mode as live use, and the screenshot is still a tight crop of the content.

Generalizable rule: don't force the page into a test-only render mode to make visual tests work — that bakes a "tests don't reflect live behavior" assumption into the suite. Compute a content-based crop instead.

### Test invariants that mutate render state pollute later invariants' pixel reads

The composer-test suite runs invariants in sequence per fixture: model assertions, then cursor-trace, then visualCheck. The cursor-trace helper walks every cursor position and calls `cursor.update(model, { cursorMode: 'voice', … })` to repaint the cursor at each position. It hardcoded `'voice'` because that was the cursor's only mode at the time it was written.

When selection mode was added, this turned into a bug: a fixture that ends in selection mode (cursor hidden) would have its hidden state OVERWRITTEN by the cursor-trace pass's voice-mode repaint right before visualCheck took the screenshot. The DOM at screenshot time correctly showed `opacity="0"`, but the painted pixels were from the cursor-trace's forced voice-mode paint — depending on exactly when Chromium committed each paint to its frame buffer. Visually the cursor appeared in the baseline even though the assertion checking `opacity` passed.

Fix: cursor-trace's `refresh()` now reads `cursorMode` from the live `inputState()` rather than hardcoding voice mode. Generalizable rule: any test invariant that touches render state must read the same state the production code reads — or be made fully read-only (e.g. snapshot bboxes without re-issuing renders). When invariants mutate state, the order in which they run becomes a load-bearing implementation detail, and adding a new state (like selection mode) silently breaks the suite.

### `visualCheck` clip bbox is scoped to `#score` only — overlays don't capture

`tools/composer-test/lib/visual.mjs:visualCheck` computes its screenshot clip rect from `#score`-internal targets: `g.system` elements, selection-overlay rects, and the cursor overlay. The clip fits tight around music content (and is unaffected by Verovio's paper-sized SVG canvas; see §"Visual screenshots in page mode…").

The consequence: fixtures whose primary visual target is a **top-level overlay** — `<dialog>`, popover, toast — won't be captured. The dialog lives outside `#score`, so the bbox routine treats its presence as invisible and the resulting baseline screenshots only the (probably empty) score area beneath. Adding `visualBaseline: '…'` to a help-modal / setup-modal / popover fixture produces a passing but useless baseline: the modal is shown, but the saved PNG doesn't include it.

Two paths if you want overlay-aware visual coverage: (a) extend `visualCheck` with an explicit clip-mode arg (e.g. `bboxFrom: '#helpDialog' | 'viewport' | 'score'`), or (b) write a one-off screenshot via `Page.captureScreenshot` without a clip. The "just add `visualBaseline:`" path will silently produce a wrong baseline; resist it.

### Test/live divergence: diff the flows before hypothesizing

When a test produces output that doesn't match live behavior on the same code: the *first* move should be to enumerate the concrete differences between the test flow and the live flow — every command the test runner issues that the live browser doesn't, in order. Speculation about caching, animations, paint timing, or framework quirks tends to be wrong and burns hours.

Concrete things to compare:
- What JS does the test harness inject into the page that a live browser doesn't? (assertion libs, mock channels, helper functions.)
- What does the test harness call between the user's last input and the screenshot/observation? (cursor traces, model walks, RAF waits.)
- Does the test harness force any mode/setting that production doesn't? (view modes, fixed window sizes, disabled GPU.)

If those four questions don't surface the divergence, the actual cause is rare. Don't reach for rare causes first.

### Verify file writes by checking mtime/size, not exit code

`node run.mjs scenario X --update-baselines` exited cleanly multiple times while doing nothing, because scenario tier silently skipped the visual invariant. The fix was a one-line check (`mode === 'scenario'` doesn't satisfy `mode === 'visual' || mode === 'full'`), but it cost an hour because "the command succeeded" was treated as proof the file was rewritten. Always `stat` or `ls -la` the output file when verifying a write — the runtime didn't lie, it just wasn't asked to do anything.

### Composer cursor convention split: `getTickPositionAt` vs `getTimeAt`

`model.ts` has two functions for "what tstamp does cursor c sit at" that disagree by one element:

- `getTickPositionAt(voice, c)` uses `locateCursor`'s anchor-on-`flat[c]` view: cursor c sits "past flat[c]". This is the convention used by `insertChordAtCursor`, `deleteAtCursor`, `replaceChordAtCursor`, and the rest of the user-facing mutation API.
- `getTimeAt(voice, c)` sums `realTicks` of `flat[0..c-1]`: implicitly "cursor c sits past flat[c−1]" (= one element earlier). Paired with `findCursorAtOrBefore` in `switchVoice` for cursor preservation across voice switches.

The two are internally consistent in `switchVoice`'s round-trip (both sides use `getTimeAt`'s convention so the offset cancels). But mixing them — computing a tstamp via `getTickPositionAt` and then converting back to a cursor via `findCursorAtOrBefore` — yields a cursor that's one element to the right of the locateCursor-convention answer. In a paste path, that meant `insertChordAtCursor` anchored on the wrong element and inserted AFTER the next surviving element instead of into the just-deleted slot.

Fix: `findCursorByTickPosition(voice, t)` uses the locateCursor convention (walks via `getTickPositionAt`). New code that pairs tstamps with `insertChordAtCursor`-style mutations uses it.

Generalizable rule: when a model has two conventions for indexing into the same sequence (here: nav stops), don't paper over it by silent conversion. The off-by-one bug spent time hiding because each side of the pairing was internally consistent and produced plausible values when looked at in isolation. Naming the helpers after the conventions they obey (`findCursorByTickPosition` vs `findCursorAtOrBefore`) makes the call sites self-documenting.

**Follow-up (2026-05): tick-self-consistency was the wrong invariant for `switchVoice`.** The earlier conclusion that `switchVoice` was safe with `getTimeAt` + `findCursorAtOrBefore` ("self-consistent round-trip") held for *absolute tick*, but the user-visible invariant is *visual measure* — switching voices should never change the measure the cursor renders in. These come apart at measure boundaries because wrapper stops (`<measure>` anchors emitted by `shouldEmitWrapper`) have zero `realTicks`, so the same absolute tick maps to cursor stops in different visual measures: "past last content of M_n" and "wrapper of M_{n+1}" alias. `findCursorAtOrBefore` resolves the ambiguity by picking the largest cursor with cumulative ≤ target, which lands in whichever measure happens to come first in the target voice's flat stream — usually the wrong one when the two voices have different content shapes (e.g. V_1 empty M_1 + content M_2, V_2 full M_1 + empty M_2 → switching from V_1 M_2 lands in V_2 M_1).

Fix: `model.setVoicePreservingMeasure(tgtV)` translates by `(visualMeasure, withinMeasureTicks)` — read `cursorMeasureIdx` and the within-measure offset, then `findCursorByTickPosition` on the target voice with a `cursorVisualMeasureAtIndex` guard that falls back to `getFirstVisualCursorInMeasure` if the candidate lands in the wrong measure (the placeholder invariant guarantees this fallback succeeds). Both `switchVoice` and the expr-layer exit path now go through this helper. `getTimeAt` / `findCursorAtOrBefore` are still used by playback and selection — their tick convention is correct *for those callers*; just don't reach for them for voice translation.

Generalizable rule for cursor models with structural anchors (wrappers, sentinels, zero-duration stops): any cross-axis translation needs to preserve the *structural coordinate* the user perceives (here: measure), not the derived scalar (here: tick). "Self-consistent round-trip in scalar X" is not the same as "preserves invariant Y" unless Y is a function of X alone — and at boundary anchors, it usually isn't.

### Verovio measure bbox includes the barLine glyph (= "right edge" is past the visible bar line)

Each Verovio `<g class="measure">` renders its right barLine as a child element, INSIDE the measure group. So `measureGroup.getBoundingClientRect().right` extends past the visible bar line center by half the barLine glyph's width.

For a mid-system bar line (= a bar line that has a next measure on the same system), `M_{k+1}.bbox.left` is a better proxy for the visible bar line position — the next measure's content starts right where the barLine ends. For the last measure on a system (or the last measure of the score), there's no next measure to query and `M_k.bbox.right` IS the visible position (it's the system-ending bar line).

Surfaces specifically as "selection rect ends a few pixels past the bar line when growing TO it (from the left), but looks correct when shrinking back TO it (from the right)" — because the left edge of the selection used `M_{k+1}.left` (correct) while the right used `M_k.right` (past).

Fix lives in `src/composer/selectionOverlay.ts:measureRightEdge`. Generalizable rule: when aligning UI to musical-glyph boundaries, the glyph's own bbox isn't the visual edge — the adjacent glyph's start is more reliable.

### SMuFL HEJI syntonic-comma arrows are combined glyphs, not standalone arrows

The SMuFL "Extended Helmholtz-Ellis accidentals (just intonation)" range
(U+E2C0–E2FF) provides ONLY combined "accidental + N arrows" glyphs —
e.g. U+E2C2 is a *natural sign with one down-arrow* as a single composite
glyph, not a standalone arrow. There is no SMuFL codepoint for a bare
syntonic-comma arrow; HEJI treats the arrows as inseparable from a
Pythagorean carrier. (Standalone septimal hooks DO exist —
`accidentalLowerOneSeptimalComma` U+E2DE and Raise U+E2DF — because those
aren't conventionally combined with Pythagorean accidentals.)

Practical consequence: you can't render "C#" in sans-serif followed by a
Bravura arrow next to it. The whole accidental glyph must be replaced by
the combined Bravura glyph. HKL's HEJI label-builder (`src/tuning/heji.ts`)
distributes syntonic commas across the Pythagorean accidental chain (up to
2 per glyph), then spills extras onto appended natural-sign carriers — so
the only situation where a label has no full accidental glyph is the
bare-letter Pythagorean-spine case (no accidentals, no commas, no hooks).

Verify codepoints against `w3c/smufl/gh-pages/metadata/glyphnames.json`,
NOT against ChatGPT-style summaries — both my first two guesses (0xE2C2 as
a "standalone up arrow" and 0xE2D8–E2DB as septimal hooks) were wrong;
0xE2D8 is "DoubleSharpThreeArrowsDown" and 0xE2C2 is the natural+1-down
combined glyph. The canonical table is the spec JSON.

### Bravura WOFF2 lives in `redist/woff/`, not `redist/woff2/`

The steinbergmedia/bravura repo's `redist/` directory has `otf/`, `svg/`,
and `woff/` subdirectories. The WOFF2 files (`Bravura.woff2`,
`BravuraText.woff2`) live INSIDE `woff/` alongside the WOFF1 versions.
There's no `redist/woff2/` directory. Don't guess the path. Also: the
default branch is `master`, not `main`, so jsdelivr URLs need `@master`
or an unversioned form.

Working: `https://cdn.jsdelivr.net/gh/steinbergmedia/bravura@master/redist/woff/BravuraText.woff2`

For HKL we host a local copy in `public/BravuraText.woff2` (Vite copies to
`dist/` at build time) and keep the jsdelivr URL as a `src:` fallback.

### Rendering HEJI / >±3 accidentals in Verovio: the four hard facts

Spiked against Verovio 6.2.0 (the Composer's CDN build) while adding HEJI
accidentals to the score editor. These cost a full investigation phase to
discover; check them before re-deriving:

1. **`@glyph.num` / `@glyph.name` on `<accid>` are silently ignored.** The
   `book.verovio.org` SMuFL-codepoint path (`<accid glyph.auth="smufl"
   glyph.num="U+E2D0"/>`) parses but emits an empty `<g class="accid">` with
   zero reserved width — every format (`U+E2D0`, `0xE2D0`, `E2D0`, with/without
   `glyph.auth`, and `<symbol>`) is a no-op in the WASM build. Dead path.
2. **Verovio's native MEI accidental vocabulary is rich and correctly spaced.**
   `s/f/n/x/ff/ts/tf` plus Gould quarter-tone arrows `su/sd/fu/fd/nu/nd`
   (U+E270 block) and `1qs/1qf/3qs/3qf` all render with correct horizontal
   space. We use these only as **width-reservation placeholders** and then swap
   the rendered glyph in post-processing.
3. **Multiple `<accid>` children: same token collapses, distinct tokens space.**
   Two `<accid accid="x"/>` siblings render at the SAME x (overlap) — distinct
   `xml:id`/`type` does NOT break the dedup; Verovio keys on the `accid` VALUE.
   But `<accid accid="x"/>` + `<accid accid="su"/>` (different tokens) get
   separate reserved slots, side by side. **MEI order is reversed from visual
   order**: the MEI-first sibling renders rightmost (nearest the notehead).
   This is the mechanism behind both the septimal hook (a 2nd distinct
   placeholder) and arbitrary >±3 stacks (N distinct placeholders, glyph-swapped
   to the real codepoint). `@ho` nudges a glyph but reserves no layout space.
4. **`font: 'Bravura'` restyles EVERYTHING, not just accidentals.** Verovio's
   default font is Leipzig. Setting the global `font` option to Bravura changes
   rests, clefs, noteheads — the Bravura rests in particular look worse and it
   re-baselines every visual fixture. Do NOT set the global font merely to make
   native accidentals match injected BravuraText glyphs. Instead the injector
   re-draws *every* accidental as BravuraText `<text>` (plain ones at their own
   SMuFL codepoint parsed from the `<use>` href; HEJI ones at the U+E2C0+
   combined codepoint) — so accidentals are uniformly Bravura while rests,
   clefs, and noteheads stay on Leipzig. "Bravura accidentals only."
   (Since 2026-10-18 the C-clef family is Bravura too, by a per-glyph custom
   font rather than the global option — see "Mixing music fonts per glyph"
   below.)

Tagging for the post-process swap: put the target in `@type` — Verovio emits it
both as `data-type` AND as a CSS class on the rendered `<g class="accid …">`,
and `xml:id` survives as `id`. (See also §"`svgAdditionalAttribute` always
prepends `data-`".) Injected `<text font-family="BravuraText">` needs the font
loaded first or it renders tofu — gate injection on `document.fonts.load`.
Glyph size: Verovio renders accidentals at `scale(0.72)` on 1000-unit symbols =
em 720 user units = 4 staff spaces (the SMuFL standard); read the placeholder
`<use>`'s transform for the per-note scale + staff-Y baseline.

### Mixing music fonts per glyph in Verovio: a custom font + fallback (2026-10-18)

**Leipzig's C clef is designed that way.** Its bowls end flat and two straight
arms meet at the center line, leaving 0.84 staff spaces between the bowls
(Bravura 0.42, Leland 0.33). The outline Verovio 6.3 emits is the upstream
`rism-digital/leipzig` `uniE05C` coordinate for coordinate, at the same scale as
every other font — nothing in Verovio or HKL distorts it.

**Verovio falls back per glyph.** `Resources::GetGlyph(code)` looks in the
current font, then in `fontFallback` (Leipzig or Bravura; default Leipzig). A
custom font holding a handful of glyphs, set as `font`, therefore swaps exactly
those glyphs, and LAYOUT uses their own bounding boxes. Facts that cost probing:
- In the WASM build `fontAddCustom` takes **base64 zip data**, not a path
  (`ZipFileReader::Load` decodes it under `__EMSCRIPTEN__`). The font's name is
  the stem of the zip's root `.xml` (bounding boxes); glyphs are
  `<name>/<code>.xml`; `<name>.css` is the `@font-face` Verovio embeds for SMuFL
  text in that font. Format = Verovio's own `data/` directory.
- The font stays loaded in the toolkit across `setOptions`, `loadData` and
  `resetOptions` — but `resetOptions()` sets the CURRENT font back to stock
  Leipzig, so `font` has to be in every option set that follows a reset.
- **`<rend glyph.auth="smufl">` never falls back** (`view_text.cpp` DrawRend:
  `SetSmuflWithFallback(false)`): the text is tagged with the CURRENT font's
  family even when that font lacks the glyph. Every other SMuFL-text path
  (dynamics, symbols) does fall back and is tagged `Leipzig`. So a custom font
  must carry a text face for whatever `<rend>` glyphs it will be asked for — ours
  ships Leipzig's woff2 under its own family name.
- Swapping a glyph's `<defs>` path in the rendered SVG instead is NOT
  equivalent: Verovio reserved the old glyph's width (Bravura's C clef is 0.37
  space wider, so the clef–key-signature gap would drop from 1.0 to ~0.63
  space), and every measuring post-pass would have to run after the swap.

**A music-text `@font-face` lives only in the window that drew the text.**
Verovio writes two `<style>`s per SVG: the scoped CSS rules, then (only when
that render draws SMuFL text) the `@font-face`. `styleTextOf`
(`render/systemrender.ts`) copies only the first into a page shell, and a splice
imports only systems — so a metronome mark's note glyph drew in no font at all,
blank: "( = 96)" (page view since the Composer-drawn shells of 2026-10-08; scroll
view too when the mark arrived by a splice into a render that had no such text).
Fixed 2026-10-19: `adoptFontFaces` (`render/splice.ts`, called by
`mergeGlyphDefs`, which every window→page path goes through) copies each
window's face rules into `<head>` once per family, recorded as
`style[data-hkl-font-face]`. A drawn glyph has real ink, so the text and gap
passes measure it differently from the blank — re-check layout baselines that
contain a metronome mark. HKL's frame keeps Verovio's whole SVG and never had
the problem.

### Bravura SMuFL glyphs render much smaller than Unicode equivalents at the same px size

Bravura's accidental glyphs are engraved to fit a 5-line music staff —
roughly 1 staff-space tall (= 1/4 em). At the same font-size, a Bravura ♯
appears noticeably smaller than the Unicode ♯ rendered in a sans-serif
font. BravuraText (compiled with text-style metrics) helps but doesn't
fully close the gap.

In HKL's `drawHejiLabel`, the Bravura glyph font size is set to 1.8× the
letter font size to match the visual weight of the conventional path
(sans-serif Unicode ♯/♭). Without that scale-up, HEJI labels look tiny
next to the conventional ones. Tune for legibility, not formal metric
correctness — these are lattice cell labels, not staff notation.

### `actualBoundingBoxAscent` is relative to the current textBaseline, not the alphabetic baseline

`TextMetrics.actualBoundingBoxAscent` reports the distance from the **current** `ctx.textBaseline` to the top of the rendered bbox — not from the alphabetic baseline as the MDN doc skim might suggest. With `textBaseline='middle'` (used in `drawNoteName` so the y coordinate refers to the glyph's visual center), the same accidental's reported ascent is roughly half what it would be with `textBaseline='alphabetic'`.

This matters when computing superscript positions for the exponent-collapse renderer (`drawHejiLabel` in `src/render/keys.ts`): the digit is positioned via `cy + yOff - collapseAscent + collapseAscent × EXP_ASCENT_FRAC`. Switch textBaseline mid-routine without remembering this and the superscript floats wildly off the glyph.

If you need a baseline-stable measurement, set textBaseline='alphabetic' for the measurement, then restore. But for the common HKL pattern of "measure-and-draw at the same textBaseline", the value is internally consistent — just don't import it as a normalized ascent.

### Headless CDP doesn't synthesize clipboard events from keystroke dispatch

`Input.dispatchKeyEvent` fires keyboard events at the renderer-input level but does NOT synthesize the `copy` / `cut` / `paste` DOM events that real browsers fire on Ctrl+C / X / V. So when copy/cut/paste behavior is split across keydown (model side-effects) and DOM events (OS clipboard I/O), only the keydown half is exercised by CDP tests.

Workaround in HKL: the keydown handler keeps doing the model side-effects (selection serialize, deletion, etc.) AND stashes the serialized clipboard text in a module-level variable. The DOM event handler (real-browser-only) picks it up to write the OS clipboard. CDP tests observe model state via the keydown path; OS-clipboard round-trip is verified manually in real browsers.

Generalizable rule: when splitting a user gesture's effects across multiple event types, ensure each individually testable path is observable. A test that drives Ctrl+C and asserts model state should pass even if the OS clipboard write requires a DOM event that the test harness doesn't synthesize.

### Handshake feedback loop: symmetric hello-echo + reply-on-hello = infinite ping-pong

The Composer ↔ HKL bridge has two `hello` lifecycle messages (`composer-hello`, `hkl-hello`) and HKL's `composer-hello` handler calls `announce()`, which broadcasts `hkl-hello`. That's fine as long as Composer's `hkl-hello` handler doesn't broadcast `composer-hello` in reply — but it's natural to want exactly that, so HKL can learn Composer is alive when HKL boots second (Composer's load-time `composer-hello` was lost to a then-absent listener).

Wire that naively and you get: `hkl-hello` → `composer-hello` → `announce()` → `hkl-hello` → `composer-hello` → … forever. Each iteration also re-invalidates Composer's broadcast caches and re-fires `maybeBroadcastSongKey` etc., so the storm includes payload messages — `set-song-key` and friends get sent every cycle. Symptom: ref-tier updates appear to "stop working" because the channel is saturated.

The cure isn't to drop the reply (you still need it for late-HKL-boot), it's to gate it on a *state change*: only echo `composer-hello` when Composer transitions from "no HKL" to "connected". A `wasConnected` snapshot taken before flipping `hklConnected = true` is enough:

```ts
const wasConnected = hklConnected;
hklConnected = true;
if (!wasConnected) {
  bridge.send({ type: 'composer-hello', version: PROTOCOL_VERSION });
}
```

`composer/main.ts:hkl-hello`. Generalizable rule: in any pub/sub handshake where receipt triggers a reply AND the reply triggers a re-receipt, gate the reply on a state transition — never on the event itself.

### Vite's default build target is es2020 — top-level `await` needs `target: 'es2022'`

The Vite default `build.target` rolls up to roughly `chrome87 / firefox78 / safari14 / es2020`. ES2020 doesn't have top-level await; trying to ship a module-level `await foo()` from src/ produces a cryptic build error:

```
[vite:esbuild-transpile] Transform failed with 1 error:
ERROR: Top-level await is not available in the configured target environment
```

Fix is one line in `vite.config.ts`:
```ts
build: { target: 'es2022', /* ... */ }
```

That moves the floor to Firefox 89 / Chrome 89 / Safari 15 — all ≥4 years old at time of writing, so probably fine for any HKL feature. If a future feature has stricter compat requirements, the alternative is to wrap the async init in a Promise chain instead of top-level await (see `src/ui/init.ts` before 2026-05-25 for the synchronous-bootstrap pattern). Both work; top-level await reads cleaner when the rest of the file is sequential.

`vite.config.ts:build.target` (set to `'es2022'` 2026-05-25 for the `InstrumentRegistry.init()` await in `src/ui/init.ts`).

### Don't re-encode lossy audio

When bundling audio files into any container, dispatch on source format: keep already-lossy sources verbatim (MP3, OGG, Opus, AAC, M4A), only encode lossless sources (WAV, AIFF, FLAC) to a lossy target codec. Transcoding e.g. MP3→Opus compounds quantization noise; the result sounds worse than either the original MP3 or a fresh Opus encode from the lossless original.

This applies to the `.hki` bundler (`analyzer/bundle.js`), to any future preview-encoding pass, and to the eventual orchestrator (HKLO) which will capture audio output from MIDI keyboards — the orchestrator records to a lossless intermediate format BEFORE handing samples to the analyzer for `.hki` packaging, specifically so the encoder downstream has a clean source to work from.

The pragmatic exception: when the user explicitly opts into a "re-encode everything to opus" mode (smaller bundle for distribution), document the audible cost. Default is preservation.

`analyzer/bundle.js:LOSSY_EXTS` / `LOSSLESS_EXTS` / `targetExt()`.

### `Proxy` over a typed Record is read-transparent but not iterable by default

`INSTRUMENTS` in `src/audio/samples-data.ts` is a `Proxy` over the static map that falls through to the imported-bundle registry on miss. Consumers using `obj[key]` and `key in obj` work transparently because both go through the `get` / `has` traps. But `for..in`, `Object.keys`, `Object.entries`, `JSON.stringify` only enumerate keys reported by the `ownKeys` trap — which defaults to the target's own keys, not the Proxy's virtual ones.

So adding a Proxy-backed virtual-key namespace to an existing typed `Record<string, T>` is safe for accessors but silently changes the iteration semantics: virtual keys vanish from any `for..in` loop. If iteration matters for the consumer, either (a) add an `ownKeys` trap (and a matching `getOwnPropertyDescriptor` — `ownKeys` alone won't enumerate properly), or (b) expose a separate enumeration function that hits the underlying source directly.

HKL chose (b) — `InstrumentRegistry.listImported()` for the dropdown's `<optgroup>` populator, no `ownKeys` trap on `INSTRUMENTS`. There's currently no other consumer that iterates instruments. Adding one in the future would need to opt into the registry list explicitly.

`src/audio/samples-data.ts` (Proxy definition), `src/ui/instrumentBundles.ts:refreshDropdown` (enumeration via `listImported`).

### Firefox `decodeAudioData` refuses some File-derived ArrayBuffers as "unknown content type"

When the Analyzer reads a dropped local audio file via `file.arrayBuffer()` and passes the result straight to `AudioContext.decodeAudioData()`, Firefox **sometimes** throws `EncodingError: The buffer passed to decodeAudioData contains an unknown content type` — for byte-identical content that decodes fine when fetched from a URL. Chromium decodes either path silently, which masks the issue during headless testing.

The root cause is empirical: certain `ArrayBuffer`s produced by the File API don't carry the format metadata Firefox's decoder dispatcher reads, even when the bytes themselves are valid MP3. The workaround is to route the bytes through a Blob URL + `fetch()` instead — `fetch` populates the response with a Content-Type derived from the Blob's `type` field, which the decoder accepts:

```ts
const url = URL.createObjectURL(file);
try {
  const r = await fetch(url);
  return await r.arrayBuffer();
} finally {
  URL.revokeObjectURL(url);
}
```

The Analyzer's `src/analyzer/pipeline.ts` uses a fast-path (`file.arrayBuffer()` + structured copy into a fresh `Uint8Array`, mirroring `samples-engine.ts:213-215`) and falls back to the Blob URL route only when the first `decodeAudioData` call throws. CDN paths don't hit this — `fetch(url).arrayBuffer()` already produces a "good" ArrayBuffer.

`src/analyzer/pipeline.ts:readLocalBytesFast` + `readLocalBytesViaBlobUrl` + `ensureAudioBuffer` (Phase 1 fallback wiring).

### Stacked-canvas overlay: dialog/section CSS background applies to ALL inner canvases

The analyzer's per-sample diagnostic view stacks two canvases: a diag canvas (HKLViz plot) on the bottom, a playhead canvas (transparent, position:absolute overlay) on top. A naive CSS rule like `#sampleTable .inspect-pane canvas { background: #0a0a0a }` paints BOTH canvases with the dark background, making the playhead canvas opaque and OCCLUDING the diag content underneath — even though the diag bytes are correctly drawn (pixel-count probes confirm).

The fix: scope the background by class. Diag canvas gets `.diag-canvas`, playhead canvas gets `.playhead-canvas`. CSS targets `.diag-canvas` only. The overlay stays transparent and the chart shows through.

Same principle applies anywhere a section-level CSS rule targets a generic element type (canvas, div, etc.): if you later add a second element of the same type with different layering intent, the rule will silently break the new element. Default to class-scoped selectors for layered UI.

`src/analyzer/sampleTable.ts` (canvas class assignment), `analyzer.html` (CSS rule for `.diag-canvas`).

### Firefox Web MIDI: outputs need an explicit `open()`; inputs don't (Linux/ALSA)

Symptom: Piano output produced no sound while Piano *input* worked fine, and `amidi -p hw:X,Y -S '90 3C 7F'` from the shell played the synth — so the hardware and cable OUT path were fine, but the browser's sends went nowhere. `aconnect -l` showed the `WebMIDI output` seq client present but with **no `Connecting To:`** line — connected to nothing — while `WebMIDI input` was correctly `Connected From` the device.

Cause: on Linux/ALSA, an input port wires its sequencer subscription the instant you assign `onmidimessage`; an **output** port is not routed to hardware until `MIDIOutput.open()`. **Chrome opens eagerly** (it subscribes every output to every hardware dest at `requestMIDIAccess`), so implicit-open via `send()` works there. **Firefox does not** — without an explicit `open()`, every `send()` is silently dropped. A second trap: orphaned `WebMIDI output` seq clients from prior tabs/processes linger in `aconnect -l` (owned by dead PIDs) and add confusion; restarting the browser clears them, but the real fix is `open()`.

Fix: call `port.open()` when binding an output (`rebindPianoOut` in `src/midi/piano-out.ts`). Don't rely on implicit-open. Diagnose MIDI-routing issues with `amidi -l` / `aconnect -l` / `aseqdump -p '<name>'` to split browser-side from hardware before hypothesizing.

Bonus (same session): the cheap **CH345** USB-MIDI cable (QinHeng) has a flaky MIDI OUT — drops bytes under burst load and can't send SysEx — though simple sparse sends get through. Keep per-note message bursts minimal (we mirror Program Change to all 16 channels *outside* note bursts, never per-note) and don't send SysEx through it.

### Orchestrator (HKLO) capture/discovery gotchas (2026-05-30)

These bit during the orchestrator build; all are about verifying audio-capture code.

**Headless realtime audio is fine for plumbing, too noisy for outcomes.** A realtime
`AudioContext` in headless Chromium delivers worklet quanta *unevenly* across rapid sequential
captures (a velocity sweep), so identical inputs can yield fingerprints that differ enough to
flip a boundary-detection result run-to-run. Don't assert detection OUTCOMES on a
loopback-through-headless harness. Decompose: unit-test the pure logic deterministically
(`detectBins`, `runGates` on synthesized PCM) and let the loopback smoke assert only that the
PLUMBING runs (a sweep returns N fingerprints, a capture returns audio). `test/orchestrator-smoke/`
is split exactly this way.

**Node's native TS runner does NOT rewrite relative `.js`→`.ts` imports.** Node v22+ strips TS
types on import, but only the package-`exports` map (for bare `@hkl/*` specifiers) and Vite
rewrite a `.js` specifier to a `.ts` file. A relative `import './foo.js'` that points at `foo.ts`
(the repo's bundler-mode convention) throws `ERR_MODULE_NOT_FOUND` under `node file.mjs`. So an
app-module node unit test works ONLY if that module's imports are all type-only (erased at
runtime) — `bins.ts` is node-testable, `gates.ts` (real runtime `../analysis/shim.js` import) is
not, and must be exercised in-browser (via a `window.__hklo.*` hook through the CDP smoke).

**Don't pitch-detect to set a sample's frequency when you already know it — trust the claimed
pitch.** When the source plays a commanded MIDI note, the target frequency is *given* (MIDI→12-TET).
Period-detection then only *adds* error: on piano it reads systematically **sharp** (string
inharmonicity pulls the autocorrelation toward the stretched upper partials — a real, register-
dependent bias, ~16 ¢ in practice) and scatters at low SNR (±30 ¢), both worse than a digital
instrument's own equal-temperament accuracy. So `buildHki` stores the claimed freq, not the detected
one (mirrors the analyzer's `trustLabeledPitch`, default-on for local sources). Corollary: an octave
guard is a dead end — autocorrelation can't tell a weak-fundamental high note from a real octave-up
(both have energy at 2F, little at F), so any guard (absolute or `rHalf` vs `rFull` ratio) false-
fails real high notes. Two attempts proved it; we removed octave detection entirely (the device plays
the note we send, so the octave is given). The cents reading is kept as a display-only sanity number.

**Capture/level gates must be SNR / noise-floor relative, not absolute dBFS.** A real input chain is
padded (e.g. a cable's lo switch keeps loud notes from clipping the ADC, parking everything ~15–20 dB
low) and every sample is later normalized — so absolute thresholds (peak < −24 dBFS = "quiet",
< −60 dBFS = "stop") mis-fire: good padded samples read as silent/quiet, and tails never reach a
fixed floor. Measure the noise floor from each capture's pre-attack pre-roll and judge in SNR (which
survives normalization): quiet = SNR < 12 dB, stop = within ~1 dB of the floor, audible length =
time above floor+margin. The scaffold's absolute thresholds (tuned against a clean full-level
loopback) all had to be reworked the first time real padded audio hit them.

**Sparse pure-sine spectra make normalized band fingerprints jitter.** A few-harmonic synth tone
puts almost all energy in a handful of FFT bins; tiny capture/onset differences migrate a partial
between adjacent log-bands and swing the *normalized* band vector wildly (distances near 1.0 for
identical inputs). Fix that hardened the real detector: a **triangular (mel-style) overlapping
filterbank + log compression** (a partial near a band edge splits smoothly across neighbors).
Test fixtures (the loopback) should also use a dense `1/nᵏ` harmonic series, not a few sines.

**A velocity sweep's first probe is a systematic outlier** unless you (a) warm up with a discarded
capture (the first capture of a cold `AudioContext` can be near-silent) and (b) gap longer than the
instrument's ring-out (every probe but the first otherwise captures its predecessor's decay tail;
the unpolluted first probe then reads as a false low-end boundary). `runSweep` does both.

### Capturing a hardware instrument's audio — the input chain is the fragile part (2026-05-31)

When HKLO "won't see the input," the bug is almost always the analog/USB input device, not the code.
Hard-won facts from sampling a Korg into a Framework laptop:

**A combo headset jack is not a line input, and its capture is conditional + fragile.** Max's
Framework **Audio Expansion Card** exposes its (mono, mic-level) capture endpoint *only* when its
jack-detect senses a mic/headset plug; it failed three distinct ways across one project: (1) the input
never enumerated with the wrong cable; (2) after a USB event it silently flipped to an *output-only*
profile (`pactl` Active Profile `output:analog-stereo`, all profiles `sources: 0`); (3) after a
suspend/resume it dropped the capture **USB interface entirely** (`/proc/asound/cardN/stream0` showed
`Playback:` only, no `Capture:`; the USB descriptor had a Headphones output terminal and no input
terminal). No PipeWire/profile/`pactl set-card-profile` action can route a capture endpoint the device
isn't presenting.

**Diagnose top-down to localize OS-vs-firmware:** `arecord -l` (is there a capture device at all?) →
`pactl list cards` (active profile + `sources:` count + port availability) → USB descriptor
(`lsusb -v`) / `/proc/asound/cardN/stream*` (Playback vs Capture endpoints). If the capture endpoint is
absent at the `/proc/asound` / descriptor level, it's a device/firmware decision — stop poking PipeWire.

**Recovery that actually worked:** a full **reboot + reseat the cable into the jack while the source is
sounding**. Software re-enumeration (`echo 0/1 > .../authorized`, `usbreset`, driver unbind/rebind) and
even a physical *card* reinsert were NOT enough on their own — the jack-detect needs to fire at
enumeration with a signal present on the mic contact. (A cold reinsert that *fails* tells you it's the
detection conditions/contact, not a stuck state a reset clears.)

**Gain staging:** the source's hot output overloads a mic-style ADC; pad it (the cable's lo switch) so
the loudest layer peaks near −3 dBFS without clipping — that's also the best SNR point since the noise
floor is fixed. `tools/audio-noise-scan.mjs <wav>` reports RMS/peak/clipping + tonal-vs-broadband noise
(uses the discovery FFT) for dialing this and identifying hum/whine.

**The durable fix:** a dedicated class-compliant **USB line-in interface** presents a fixed stereo
capture endpoint that survives suspend/resume and doesn't depend on jack-detect. The combo-jack path
*can* work (Max shipped a Korg `.hki` from it) but is high-maintenance; everything downstream of a
stable capture device "just works."

### Diagnosing a sampled instrument's whine — post-gain noise, not gain; notch, not subtract (2026-07-12)

Hard-won from cleaning up the SP-250's high register:

**A device's own tonal whine (DAC/switching-clock artifact) scales with its master volume and is
identical in every note.** So you can't out-record it (louder = proportionally louder whine, no SNR
gain — and it costs inter-layer data), and coherent copies **stack** across a chord (+6 dB per
doubling of notes). Because it's a *pure fixed tone*, spectral subtraction can't touch it cleanly;
**notch** it, calibrated from an idle recording (it's absent from a silence-only NR profile only if
you never recorded idle — record idle and it's right there). See `analysis/dewhine.ts`.

**The predictor of an audible whine on a boosted layer is the POST-GAIN noise floor
(`gain × cleaned pre-roll floor`), NOT the gain.** A clean high note that needs 167× is fine
(−100 dBFS floor → −56 dBFS boosted); a noisy one at 224× is not (−77 → −30). Ranking by gain alone
mis-orders them. The reliable skip metric is post-gain noise > −45 dBFS.

**When a note "whines," localize it before assuming broadband noise.** Measure the *pre-roll* floor
AND the *tail* separately, boosted by the gain. Broadband-floor whine (elevated pre-roll → boosted
hiss, e.g. A6) is a skip candidate; a tail full of the note's own closely-spaced partials beating
(e.g. A4's 439/445/434 Hz at 105× — piano multi-string detuning) is a *natural artifact of the boost*,
not a bad capture — retry it (it's a local gain outlier), don't skip it.

**A quiet note going silent is often `computeGain` returning null**, not a capture miss: a fast decay
has too few momentary windows above the K-weighting −70 LUFS gate → null → caller defaults gain to
1.0 → inaudible. The fix is a loudest-window RMS fallback in `measureDecay`, not touching the capture.

## Composer: mid-measure clef vs the leading-signature region (cursor anchor)

`renderer.findSigEndXForStaff` (render/render.ts) finds the right edge of a measure's **leading**
clef/key/meter signatures so the start-of-measure cursor (`anchorAtMeasureLeft` in cursor/cursor.ts)
sits just past them. It collected ALL `g.clef`/`g.keySig`/`g.meterSig` within the staff's bbox and
took the rightmost — which, once mid-measure clef changes (Phase 4.3 inline `<clef>`) exist, wrongly
included a clef change and dragged the cursor-0 anchor rightward past it. **Fix:** only count sig
groups left of the staff's first notehead (`g.note`/`g.chord`/`g.rest`) — the leading region is, by
definition, everything before the first note. A clef change sits after notes, so it's excluded; a
measure that legitimately *starts* with a sig change (mid-score key/meter, or a start-of-measure
clef) is still left of the first note, so it's kept. Fixture: `phase4_clef_cursor_start`.

## Widening `Voice` to a `number`: the `1..4` all-voices loops are silent caps

Phase 5 changed `Voice` from `1|2|3|4` to `number` and added the instrument table, but the many
**"iterate all voices" loops** scattered across the model (`findElement`, `fillIncompleteMeasures`,
`normalizeTies`, `measure-ops`, deletion-ripple, `scTranspose.gatherSoundingAt`, `history.snapshotCursors`)
kept their hard-coded `for (v = 1; v <= 4; …)` / `if (v === 4) break;`. These compile fine and are
**correct for single-instrument docs**, so the full suite stayed green — but they're silent caps that
only bite once a doc actually has voices ≥ 5. The first symptom was subtle: an added instrument played
audio but showed **no playback cursor**, because `findElement(meiId)` (which maps the `playback-position`
echo's meiId → voice) stopped at voice 4 and returned null for the new instrument's notes. Fix: every
all-voices loop must bound on `this.totalVoices()` / `model.totalVoices()`. **Lesson:** when you widen a
union type to an open one, grep for *every* loop/break that hard-codes the old bound — they won't
typecheck-fail and won't suite-fail until the new range is exercised. (Deferring them "until the owning
step" only works if the owning step actually revisits them; here several were missed until hands-on
multi-instrument testing surfaced the playback-cursor gap.)

## A new `Alt+<letter>` voice-mode handler must precede the catch-all modifier bail

The Composer keydown handler (`input.ts`) has a catch-all `if (e.ctrlKey || e.metaKey || e.altKey)
return;` partway down — everything below it is unreachable for any modified key. Adding the `Alt+H`
string-harmonic handler in the natural spot (next to the plain-`H` hide-rest block, which is *below*
that bail) made it dead code: the model method worked when called directly, the keystroke did nothing,
and **nothing flagged it** (typecheck passes, and the suite had no fixture yet). The fix is to place any
new `Alt+`/`Ctrl+` voice-mode handler **above** that bail (the existing Alt+arrow and Ctrl+↑/↓ handlers
are there for the same reason — they even say "must precede the catch-all"). **Lesson:** before wiring a
modified-key handler, find the bail line and insert above it; when a keystroke silently no-ops but the
underlying model op works in isolation, suspect an earlier `return` in the dispatch chain, not the op.

## Composer test visual baselines capture POST-cursor-trace state, not the fixture's end state

A single-part-view fixture asserted (and confirmed) `getCurrentVoice() === 5`, yet its `visualBaseline`
screenshot showed the cursor labeled "V1". Not a bug: the visual invariant runs AFTER the cursor-trace
invariant, which walks the cursor and leaves it at voice 1. The screenshot reflects that post-trace
state, not the state the fixture set up. (Cross-checking live via `composer-inspect` showed the correct
"V5".) **Lesson:** a baseline PNG proves the *rendering* (here: only the violin staff shows) but its
cursor position is whatever the last state-mutating invariant left — don't read fixture-end cursor state
off the baseline; assert it in the fixture's `expr` and confirm interactive behavior with `inspect.mjs`.
See "Test invariants that mutate render state pollute later invariants' pixel reads."

## svg-to-pdfkit ignores Verovio's embedded `<style>` — stroke-only lines vanish in PDF

Verovio strokes staff lines, barlines, and stems via an embedded
`<style>… #<svgid> path,rect,ellipse,polygon,polyline {stroke:currentColor}</style>` block, NOT inline
`stroke` attributes — the line paths carry only `d` + `stroke-width`. The browser applies that scoped
stylesheet on screen, but **svg-to-pdfkit does not process `<style>` selector blocks** (it reads
presentation attributes + inline `style=` only). Result after the PDFKit migration: glyphs (noteheads,
clefs — *fill*-based paths) rendered fine, but every *stroke-only* element (staff/bar lines, stems)
was invisible in the exported PDF. Fix (`inlineComputedStroke` in `save.ts`): with the page SVG parsed
into an **attached** off-screen host (so the scoped style + `currentColor` actually resolve),
`getComputedStyle(el).stroke` yields the concrete rgb per element — write it back as an explicit
`stroke` attribute that svg-to-pdfkit honors. Must run AFTER `forceNonNoteheadBlack` so the resolved
stroke picks up its `color` overrides (non-noteheads → black, colored noteheads → their color).

**Gate the inlining on `stroke-width`, or every glyph grows a gray outline.** The embedded style
strokes ALL `path/rect/…`, but only staff lines / barlines / stems / ledger lines / hairpins are meant
to be *stroke-drawn* — exactly the elements Verovio gives an explicit `stroke-width` (13/18/27/90…).
Noteheads/accidentals/clefs are `<use>` of FILLED `<path>`s in `<defs>` with no stroke-width; inlining
a stroke on them (or the shared defs path) gives every glyph a hairline that antialiases to a visible
gray edge in the PDF (on screen it's sub-pixel and unnoticed). So `inlineComputedStroke` skips any
element lacking a `stroke-width` attribute.

**Lesson:** when porting Verovio SVG to a non-browser renderer, inline what it pulls from the embedded
`<style>` (stroke, font-style/weight on dir/dynam/tempo) from computed style on an attached element —
but inline stroke ONLY where Verovio intended it (`stroke-width` present), or filled glyphs get
spurious outlines.

**Verovio draws `@tstamp` at the NOTE GLYPH for that beat, not the bar-grid x.** A dynam/hairpin at
`tstamp=N` lands exactly on the note at beat N — even in a clef-less measure. The trap that cost a whole
detour: in measure 1 a `tstamp=1` mark coincides with the first note *because the leading clef/time-sig
pushes the beat-1 grid to the note*; in measure 2+ there's no leading block, so it's easy to *assume*
`tstamp=1` renders on the bar line. It doesn't. If a mark looks like it's on the bar line, the bug is
the stored MOMENT being in the wrong measure (`{prevMeasure, beat count+1}` instead of `{thisMeasure, 1}`
— see decisions.md "Expression moments anchor to the cursor's visual measure"), not the `@tstamp`→x
mapping. Measure first with `inspect.mjs` (compare the rendered mark's left to the note's left and the
bar line's left) before "fixing" placement; a render-time inset hack built on the wrong premise just
moved the mark somewhere else wrong.

**Headless Chromium never gives its window OS focus, so `:focus` never matches.** A programmatically
`.focus()`'d element IS `document.activeElement`, but `el.matches(':focus')` is `false` and no `:focus`
CSS (yours or the UA ring) renders — `getComputedStyle` shows `outline-style: none`. So focus rings
**cannot be screenshot/computed-style verified** in `inspect.mjs`/the test harness. Verify the rule is
present and unopposed instead (enumerate `document.styleSheets` for rules targeting the element); it'll
render in a real (window-focused) browser. Don't chase a "missing" focus ring as a CSS bug under headless.

**Verovio emits a leading zero-size positioning `<text>` per control event; read the LATER tspans for
font weight/style.** Inspecting a `<g class="tempo">`/`g.dir`, the first `<text>` is an empty/`font-size:0`
placeholder that reports the element's *default* weight (e.g. 700); the actually-rendered glyphs are the
subsequent `<tspan>`s. Querying `text,tspan` and reading `[0]` gives a misleading bold/normal answer —
filter to elements with real `textContent` and check those.

**Inline `<clef>` changes persist forward across measures (Verovio renders them so), but the model only
tracked the current layer.** `clefAtCursor` scanned just the cursor's measure/layer, so after a clef
change in an earlier bar it fell back to the staffDef default (staff 1 → treble) — wrong for the modal
seed AND any diff-aware redundancy/removal logic. Resolving a clef "in effect" must walk every prior
measure's clefs in the voice's layer (`effectiveClefForVoice`), not just the current one.

**Verovio renders a short measure correctly when `@metcon="false"` is set; no padding, no error (2026-06-03).**
For pickup/anacrusis bars (content summing to less than the meter), set `@metcon="false"` on the `<measure>`
so Verovio skips its meter-conformance check. Spiked before building the API: a 4/4 measure holding a single
quarter note rendered as a narrow bar with the note adjacent to the barline (not padded to full width), and
Verovio raised nothing. The reduced budget itself lives in `hkl:pickup-ticks`, honored by `meterTable.budgetByEl`
so autofill/truncation/placeholder-normalization all use it — don't add a parallel budget path.

**Don't import the model into `notation/beams.ts` — it's a cycle (2026-06-03).** `model/index.ts` imports
`regroupBeams`/`readTimeSig` from `beams.ts`, so `beams.ts` importing the model back (e.g. to reuse
`parseBeatGroups`) is circular. Keep a small local copy of such pure helpers in `beams.ts` (it already has
its own `MEI_NS`; the HKL ns + a 3-line beat-group parser are cheap to duplicate).

**Two playback clocks must agree on per-measure budget — pickups exposed the gap (2026-06-03).** Composer
resolves ticks two ways: the NOTE clock walks element durations + `model.measureStartTick` (budget-aware
via `meterTable.prefix`), while the CONTROL-EVENT clock (tempo/dynamics/hairpins/pedal) uses the doc-based
`absoluteTickForMoment` → `measureTickInfo` in `expressions.ts`. That second walk summed `count*(64/unit)`
per measure and ignored `hkl:pickup-ticks`, so after a pickup the two clocks disagreed by the pickup's
missing ticks — a tempo marked on the first real downbeat applied a beat or two late on playback even
though it rendered in the right place. Fix: `measureTickInfo` honors `hkl:pickup-ticks` too. Lesson: any
new per-measure budget concept must be threaded through BOTH the model budget table AND the doc-based
moment→tick walk, or the audio drifts while the engraving looks correct.

**`getBBox`/`getBoundingClientRect` on an SVG `<text>` returns the font em-box, not the glyph ink
(2026-06-03).** While empirically centering injected accidentals (`heji-render.ts`), measuring a
BravuraText `<text>` glyph's vertical center with `getBBox()` gave a box whose height was exactly the
font-size (the 1em ascent+descent envelope) — its center is unrelated to where the sharp/flat/natural ink
actually sits, so the numbers said "slightly low" while the glyph was visibly HIGH. For glyph-positioning
work, measure from rendered PIXELS instead: screenshot via `test/composer-inspect`, find the colored
notehead centroid (= its staff line) and the accidental's BLACK ink centroid in the column beside it
(excluding the full-width staff-line rows), and compare. Also: in Composer essentially every accidental
goes through the BravuraText injection swap (even plain ±1 sharps with HEJI off), and Verovio's own native
placement of accidentals reads slightly high — so "centered on the line" is a deliberate house offset, not a
bug (see decisions.md). When a screenshot and a measured number disagree, trust the pixels.

**Verovio prepends `data-` to `svgAdditionalAttribute` names (2026-06-03).** A MEI attribute exposed via
`svgAdditionalAttribute: ['note@data-light-color']` surfaces in the rendered SVG as `data-data-light-color`
(and `data-q` → `data-data-q`, `color` → `data-color`). Reading it back off a `g.note` with
`getAttribute('data-light-color')` returns null. When this fed a notehead recolor (`applyNotationTheme`),
the null silently triggered a brightness-filter FALLBACK that looked plausibly bright — so the dark-theme
screenshot looked "fine" while never using the real light color. When you bake an MEI attr to read back off
the SVG, expect the double `data-` prefix; verify by dumping `[...g.attributes]`, not by eyeballing.

**Composer-test fixtures that write `localStorage` pollute later runs via boot state (2026-06-03).** The
`viewModeDropdownSwitch` fixture dispatched a real `change` on `#viewModeSelect`, whose handler persists
`viewMode='scroll'` to `localStorage`. Composer reads that at boot, so EVERY subsequent page load (and the
next full suite run in the same Chromium profile) booted in scroll mode — and `RESET_SNIPPET` reset the
renderer's view mode but not the separately-tracked `#score` `view-*` CSS class, so ~29 visual baselines
silently rendered on the wrong background (`#fafafa` vs the page card `#fff`) and failed with a 93%-pixel
diff that LOOKED identical to the eye (whole-background tint). Fix: `RESET_SNIPPET` now restores the view
class AND clears the persisted view/theme keys. Lesson: when a fixture exercises a handler with a
persistence side effect, reset must undo BOTH the in-memory state and the persisted key, and any state with
two parallel representations (renderer mode + DOM class) must reset both.

**Recolor a Verovio SVG with THREE structural rules, not a per-class list — and never `!important`
(2026-06-03).** Verovio emits an in-SVG `<style>` of the form `#musXXXX path,polygon,polyline,rect,ellipse
{ stroke: currentColor }` (an **ID** selector, so it outranks class rules for `stroke`), sets NO
`color`/`fill` rules itself, renders SMuFL glyphs as `<g class="…"><use></g>`, the brace as `<g><path></g>`,
and lots of structural marks (the system-bracket line, bar lines, …) as **bare `<path>`s directly under
`g.system`/etc with NO distinguishing class**. A per-class recolor list is therefore whack-a-mole — every
review surfaces another unclassed stroked element. The robust recolor is three rules on
`[data-notation-theme="dark"] svg:not(#cursorOverlay)`:
1. `{ color: var(--notation-ink) }` (+ the same on `g.note *`, which re-asserts over the note's own
   `@color` attribute). Verovio strokes everything via `currentColor`, so this recolors EVERY stroke at
   once — staff/ledger/bar lines, the bare system line, stems, braces, slurs, beams, hairpins, tuplet/octave
   brackets — with nothing to keep in sync. Recoloring a stroke can never create a fill artifact, so it's
   always safe and needs no `!important` (Verovio sets no `color` rule to fight).
2. `use, text { fill: … }` — universal glyph + text fill. `<use>` = every SMuFL glyph (notehead, clef,
   accid, rest, flag, sigs, fermata, …), `<text>` = titles/measure-numbers/labels/dynamics/tuplet numbers.
   Neither is ever an open shape, so filling is always safe; no per-glyph class list.
3. `.grpSym, .slur, .tie, .beam, .dots { fill: … }` (+ `*`) — the COMPLETE set of Verovio's filled
   non-glyph shapes (filled `<path>`/`<polygon>`/`<ellipse>`). Every other bare shape is an open stroked
   path, intentionally left out so it shows only its now-ink stroke (rule 1), never a filled triangle/box.
- **Noteheads:** `applyNotationTheme` gives them an INLINE `color`+`fill` (the light-source color, NO
  `!important`). Inline beats the ordinary rules, so they keep their color even though `use`/`g.note *`
  match them; matching inline `color` to fill means their own currentColor stroke draws no ink outline. The
  earlier `!important` stylesheet version was the bug — it overrode the inline notehead fill, so **beamed
  noteheads** (matched by `.beam *`) lost their color. `!important` here is a lazy fix that creates more
  problems than it solves.

**Click-to-select must run the SAME post-move path as arrow nav (2026-06-04).** The click handler
(`click.ts`) moved the model cursor then called a *minimal* `onChange` (reRender + scroll + reference
broadcast only), bypassing the keyboard's `onStateChange`. Two bugs resulted: (1) a click didn't broadcast
`composer-cursor`, so HKL's Composer-view frame cursor didn't follow click-to-select (arrows worked); (2) a
click didn't clear an active range / chord-internal selection or exit to voice mode, so a stale
"alt-selection" lingered (arrows clear it). Fix: extract the keyboard hooks into shared
`composerOnContentChange()` + `composerOnStateChange()` and have BOTH the keyboard and click handlers call
them; the click handler also calls `resetToVoiceMode()` when it places a voice cursor (glyph / empty staff —
NOT when selecting a dynam/pedal/tempo layer element). Lesson: when two input paths (keyboard, click,
drag, …) mutate the same cursor/selection state, route their post-mutation refresh through ONE shared
function — a parallel "lite" version silently drifts (missed broadcasts, uncleared selection).

**A mirrored view's cursor must SHARE geometry code, not reconstruct it (2026-06-04).** HKL's "Composer
view" frame must be pixel-identical to Composer's 50%-scroll view, cursor included. Re-deriving the cursor
geometry HKL-side (anchor edge + staff span) kept drifting from Composer's `cursor.ts` — wrong by the fixed
HPAD/VPAD offsets, wrong height (Composer's insert bar spans the NOTE's box, not the staff), and missing the
sig-end / tuplet / past-end / overwrite-box cases. The fix: extract a single pure geometry function
`computeVoiceCursorRect(anchor, query)` + `computePlaybackBarRect` into `@hkl/shared/cursor-geom.ts`. The
CASE DECISION (which element/edge — needs the model) stays in Composer as `resolveVoiceCursorAnchor`, ships
over the bridge as a render-agnostic `VoiceCursorAnchor`, and BOTH sides compute geometry from it: Composer's
own `cursor.ts` calls the shared fn too (so its drawn bar IS the shared output — verified by the
cursor-trace suite), and HKL's frame calls it with a query over its identical re-render. Because the renders
are pixel-identical and the geometry code + fixed-px constants are the same, the cursors match exactly.
Lesson: to keep two views' overlays identical, share the geometry function and pass a resolved,
render-agnostic spec — never reconstruct the geometry on the second side. (The fixed-px offsets are also why
you can't just scale one render's cursor coords into another: HPAD/VPAD are constant px at any zoom, so the
cursor at 50% ≠ scale(cursor at 100%) — you must recompute at the target render.)

**A mirrored render must use byte-identical Verovio options AND land on an integer pixel (2026-06-04).**
For HKL's Composer-view frame to be pixel-identical to Composer's 50%-scroll view, two things beyond the
score data must match: (1) the Verovio options — the frame's scroll geometry was drifting (pageHeight 60000 +
adjustPageHeight vs Composer's 400, margins 60/40 vs 30, a missing `note@hkl-paren-caut` attr); making
`SCROLL_OPTIONS` byte-identical to Composer's SCROLL_GEOM+BASE_OPTIONS+scale-50 gave the SAME svg dimensions
and element positions. (2) Device-pixel alignment — staff lines looked blurry only in HKL because the frame
box sat on a fractional device-pixel row (`top=…​.594`), so the 1px horizontal lines (anti-aliased under
`shape-rendering:geometricPrecision`) straddled two rows. Root cause was a toolbar button using
`line-height:1.8` (12px×1.8 = 21.6px, rendering to a sub-pixel 21.594), which made that toolbar row 23.594px
tall and offset everything below by 0.594. Fix = integer px line-height on the button (→ integer row →
integer panel top → integer staff rows → crisp). The WRONG fix (which I tried first) was an after-render JS
`transform: translate` snap on the SVG — never patch layout after render; fix the element whose fractional
size shifts the panel. Also mirror Composer's `geometricPrecision` line-rendering CSS on the frame.

**BroadcastChannel drops messages posted before the peer channel exists (2026-06-05).**
`BroadcastChannel` does no buffering or replay — `postMessage` reaches only channels that exist
at post time, and a message arriving before a peer registers its `bridge.on` handler iterates an
empty handler set (also dropped). The HKL↔Composer bridge worked for sequential tab loads (the
later loader's hello reaches the earlier, which replies; even a lost first-hello self-heals via
the reply) but wedged on near-SIMULTANEOUS load — when both tabs post their one-shot hello during
the other's pre-existence window, BOTH are lost and neither re-announces, so the apps sit
disconnected until one is reopened. The common trigger is shared-package HMR (`@hkl/bridge`,
`@hkl/shared`, `@hkl/notation`), which full-reloads HKL + Composer at the same instant. Don't
diagnose this as "the handshake is broken" — it's specifically the double-loss race. Fix without a
retry loop: re-announce on `focus`/`visibilitychange` (debounced), so any drop heals the moment a
tab is focused. → decisions.md "Bridge handshake self-heals on focus, not via retry loop".

**Composer test fixtures leak module state the runner's reset must clear — pendingStopAcks (2026-06-05).**
A new playback fixture passed in `scenario` mode but failed in the `full` suite with `captured=[]`.
Cause: `space_stops_playback` (an earlier fixture) sends `stop-playback`, which increments
`pendingStopAcks`; the test mock never sends the matching HKL `playback-finished` ack, so the
counter leaks. The next fixture's `playback-finished` then hit the `pendingStopAcks-- ; break`
guard and never called `finalizePlaybackEnd` — so no `composer-cursor` was broadcast. `__testReset`
cleared `isPlaying`/`hklConnected` but not `pendingStopAcks`. Lesson: any main.ts module counter a
fixture can leave non-zero (here `pendingStopAcks`) must be reset in `__testReset`, and a
scenario-pass / full-fail split is the tell for cross-fixture state leak — diff the fixture order,
not the code.

### Chromium LNA prompts only AFTER a connection establishes — a closed port is silent

Chrome's Local Network Access (Chrome 142+ for fetch/subresource/subframe; **147+ for WebSockets**)
gates a public/loopback origin reaching loopback behind a permission prompt ("…wants to access other
apps and services on this device"). The non-obvious part, verified against the WICG spec
(https://wicg.github.io/local-network-access/): the permission check is inserted **right after the
connection is obtained and found not-failure** — so a **refused / closed-port connection never reaches
the prompt**. Only an actually-listening endpoint prompts.

Consequences that bit us on the OBS overlay (see decisions.md "drop the off-by-default checkbox"):
- A bare `new WebSocket('ws://127.0.0.1:5190')` is **already a silent presence-probe**. No relay →
  silent connection-refused (a couple of un-catchable `WebSocket … failed` console lines, nothing
  more). Relay up → one prompt, exactly when warranted. So you do **not** need a checkbox/opt-in gate
  to keep non-users from being prompted — just dial unconditionally and keep `giveUpAfter` low.
- A `fetch()`/HTTP **probe is strictly worse**, not safer: it's the one thing that triggers the prompt
  on a *closed* port too. Never "probe first, then connect."
- Firefox doesn't LNA-gate loopback at all; a localhost *origin* → localhost is loopback→loopback and
  exempt. So the whole concern is Chromium-on-a-remote-origin only.
- `navigator.permissions.query({name:'local-network-access'})` reads grant state **without** prompting
  (returns `prompt`/`granted`/`denied`; always `denied` on HTTP) — available if you ever want to gate
  on an existing grant, but unnecessary given closed-port silence.

## Verovio control events (fermata/dynam/hairpin) must follow `<staff>`s in the measure

When building MEI for Verovio, a measure's control events (`<fermata>`, `<dynam>`, `<hairpin>`, `<slur>`, `<lv>`) must be appended **after** the `<staff>` children, not before. Appending a `<fermata>` as an early child of `<measure>` (e.g. while still building the layers) makes Verovio emit *"N time pointing element(s) could not be matched in measure …"* and silently drop the symbol — even though `@startid` resolves to a valid note. Collect control events during the walk and append them in a post-pass once the staves exist (Composer's own `addSibling`/`addSlur`/`addDynam` all append after staves). Surfaced during MusicXML import (`importMusicXml.ts`): fermatas were appended inside the layer loop and warned until moved to the post-pass.

## MusicXML import gotchas (reference: a Finale v25 export)

- **`<divisions>` is per-part and can differ** (viola=24, piano=240 in the Sonata). Drive MEI note values from `<type>`+`<dot>` (divisions-independent), not `<duration>`; only use `<duration>`/divisions for tstamp positions and pickup-tick budgets.
- **Measure `number` attributes are not positional** — Finale emits non-numeric ids like `number="X4"` (split measures / number resets). Index measures by document position, never by the `number` string.
- **Dangling ties exist in real exports** — the Sonata has 260 `<tie type="start">` vs 259 `<tie type="stop">` (one unterminated tie). That correctly renders as a single `<lv>` laissez-vibrer stub; it's faithful to the source, not an import bug. Don't chase the lone `lv` warning it produces.
- **Ties cross tuplet boundaries** (a note tied into/out of a triplet). The model's tie realization had to be extended to descend tuplets — see decisions.md "Tie engine: normalizeTies realizes ties across tuplet boundaries".

## Scroll splice: a full render wipes #score's innerHTML (and the old cursor overlay); a splice does not

`main.ts` re-attaches `#cursorOverlay` after every `reRender` but never removed the prior one — it relied on the full-render path resetting `#score.innerHTML` (which deletes the old overlay). The Phase-B2 scroll **splice** edits `g.measure`s in place and does NOT reset innerHTML, so each spliced reRender stacked a NEW overlay on stale ones (the "double cursor overlay" — and the cursor-trace then read a stale, non-moving overlay → `Δ=0,0` violations). Fix: explicitly remove existing `#cursorOverlay`s before appending. Any in-place renderer (no innerHTML reset) must own this cleanup. (`apps/composer/src/main.ts`, reRender overlay block.)

## Verovio defines glyphs as `<g id="E0A4-…">` in `<defs>`, NOT `<symbol>` — and the id salt is per-render

Noteheads/rests/clefs are `<use xlink:href="#E0A4-<salt>">` referencing a `<g id>` glyph def (the id prefix is the SMuFL codepoint; the `-<salt>` suffix is regenerated EACH render). When splicing measures from a sub-render into the persistent SVG, the sub's `<use>` hrefs carry the sub's salt and won't resolve against the persistent defs → the glyphs render **blank** (stems/beams/ledgers, drawn as inline `<path>`, still appear — a telltale "noteheads and rests missing, everything else present"). Merge by **codepoint** (`id.split('-')[0]`): remap each spliced `<use>` to the persistent glyph when the codepoint exists, else copy the sub's `<g>` def over. Querying `<symbol>` finds nothing. (`apps/composer/src/render/splice.ts` `mergeDefs`.)

## Splice spike: measuring invisible `<use>` elements gives garbage geometry

While debugging the blank-notehead bug, the headless metric reported noteheads "off by 440–730 px" — because it `getBoundingClientRect`'d `<use>` glyphs whose href didn't resolve (zero-size/garbage rects). The staff lines + stems were actually fine. Lesson: when a position metric reports wild outliers, check the elements are actually RENDERED (resolve to visible geometry) before theorizing about layout math. The screenshot (opened for Max) showed the truth in seconds where the numbers misled.

## Placeholder normalization must be idempotent — id churn defeats incremental rendering

`normalizePlaceholders` (`apps/composer/src/model/placeholders.ts`) runs on EVERY layer in the doc on EVERY edit (via `normalizePlaceholdersAll`, the choke point ~40 mutation sites reach). It originally stripped and re-appended each layer's trailing `<space data-placeholder>` with a fresh `newId('sp')` unconditionally — so every measure's serialization changed on every edit even when its content didn't. That's invisible while full-rendering, but it **broke the scroll spot-splicer**: its per-measure signature diff saw the whole 446-bar score as dirty on a single-note edit → run exceeded the cap → full re-engrave (~6.3 s, the exact "every edit takes seconds" symptom). Fix: make it idempotent — compute the desired trailing-placeholder decomposition and SKIP the layer if its existing placeholders already match (count + dur/dots + trailing), leaving their ids untouched. Lesson: any document-wide normalization on the hot path must be a no-op when nothing changed — regenerating ids/structure for unchanged content silently defeats anything downstream that diffs by serialized content (splice, undo coalescing, broadcast deltas). (The walk stays O(total) but cheap; the killer was the mutation + downstream re-engrave.)

## Splice: expanding the new run must mirror onto the old run, or measures duplicate

In `ScrollSplicer.splice`, the dirty diff yields a new-index run `[lo..hiNew]` and an old-index run `[oldLo..oldHi]`. `expandForSpanners` then grows `[lo..hiNew]` so whole ties/slurs are re-rendered together — and the OLD run must grow the SAME way: measures before the run align 1:1 (`oldLo = lo`), measures after align 1:1 shifted by the measure-count delta (`oldHi = hiNew + (oldCount − newCount)`). Updating `oldLo` but leaving `oldHi` stale inserts more measures than it removes → a DUPLICATE measure rendered at the same x (looked like "duplication + misalignment in either direction"). The sonata trips this on nearly every mid-score edit because it's dense with slurs/ties. (`apps/composer/src/render/splice.ts`.)

## normalizeTies ran two O(n²) prunes on every edit (the real large-score edit-latency culprit)

`normalizeTies` runs after every structural mutation and calls `pruneDanglingSlurs` + `pruneDanglingArticControls`. Both resolved each spanner/control's anchor by a FULL-doc `querySelectorAll('note,chord[,rest]')` scan **per element** — O(slurs × notes) and O(controls × notes). On the 446-bar sonata (hundreds of slurs/ties/fermatas × thousands of notes) that's quadratic; DevTools showed `normalizeTies` eating ~2.2 s of a 2.7 s main-thread hang on every keystroke-edit. Fix: build the note/chord(/rest) xml:id `Set` ONCE per call (O(n)), then anchor lookups are O(1). (`slurs.ts` `pruneDanglingSlurs`, `articulations.ts` `pruneDanglingArticControls`.) Lesson: this was invisible to render-side profiling — the cost was in the MODEL MUTATION (before reRender), not the renderer. When an edit is slow, profile the whole keystroke (mutation + render), and grep post-mutation hooks for per-element full-doc scans. `normalizeTies` is still O(total) linear per edit (strips/rebuilds all tie state); making it incremental (scoped to the edited region) is the next lever if needed.

## `display:none` on the persistent SVG to skip layout BACKFIRES (full relayout on restore)

Attempt (Phase B3): the splice's `postProcess` runs snap passes on the offscreen host; each `getScreenCTM`/`getBBox` forces a layout flush that (in Firefox) re-lays-out the 190k-px persistent `#score` SVG (`snapBarlines` was ~19% of a ~150 ms delete). Idea: `display:none` the persistent SVG across `postProcess`, restore before `spliceDom`'s bbox reads — the host is `position:absolute` so its geometry is unaffected, and tests confirmed pixel-identical splices. **It ballooned the delete to ~600 ms in Firefox.** Toggling `display` invalidates the ENTIRE subtree's layout, so `display:''` forces a from-scratch relayout of the whole giant SVG; `spliceDom`'s `getBBox` then pays that full layout instead of the cheap incremental one it had. Net far worse (bbx in spliceDom jumped to ~30%). Lesson: never toggle `display` (or anything that drops/re-adds a node from the layout/render tree) on a huge persistent subtree to "save" a flush — the re-add costs a full relayout that dwarfs the incremental flushes you avoided. `contain: layout` set once (never toggled) was tried as well and had no measurable effect in Firefox; Chromium can't see this cost at all (it lays the giant SVG out cheaply), so any layout-isolation idea needs Firefox to confirm. Reverted; `getScreenCTM` remains the biggest single delete cost.

## Splice must anchor on the LEFT context, and dy must add the anchor's ty (getBBox excludes own transform)

The scroll splicer places the re-engraved run with one `translate(dx,dy)` keyed off an UNCHANGED context measure. Two bugs in the anchor math (`apps/composer/src/render/splice.ts spliceDom`):

1. **Anchored on the RIGHT context** when a measure followed the run. The right-context measure was BOTH the anchor AND the cascade's shift reference, so `delta` computed to exactly 0 → the cascade never fired. The edited run's RIGHT edge was pinned to the (unmoved) right neighbor and its LEFT edge floated: a width-changing edit (delete/insert) opened a gap or overlap with the LEFT neighbor, and nothing after the edit moved. Fix: always anchor on the LEFT context (`anchorIdx = lo>0 ? lo-1 : 0`) so the run's left edge stays joined to its unchanged left neighbor, and the width delta cascades RIGHTWARD. This needs 2 left-context measures (`leftCtx = min(2, lo)`) so the anchor `lo-1` isn't the sub-render's system-first measure (which carries a spurious system-initial clef → wrong width/x). A run at measure 0 is genuinely system-first in both renders, so anchoring there is consistent.

2. **`dy` omitted the anchor's `ty`** while `dx` correctly added its `tx`. `SVGGraphicsElement.getBBox()` returns the LOCAL box (EXCLUDING the element's own transform), so to align to a measure's on-screen position you must add its translate on BOTH axes. The cascade only ever sets `tx`, so a never-spliced measure has `ty=0` and the omission was invisible — until you edited next to a PREVIOUSLY-SPLICED measure (nonzero `ty`, which happens when the sub-render baseline differs from the full render, i.e. varied vertical content), giving vertical misalignment. Fix: `dy = bbx(perAnchor).y + ty(anchor) − bbx(subAnchor).y`.

Guard: `test/composer-test` fixture `scrollWidthChangeCascadesRight` — fills empty mid-score bars (large width change) via the splice path, then asserts every bar's x/y matches a full re-engrave of the same model (≥3px diff fails). Caught the right-anchor bug at 1260px. Lesson: the splice's job is to reproduce the full-render layout exactly; the strongest test is "spliced measure positions == full-re-engrave positions," and the universal invariants (cursor/tie/roundtrip) don't cover splice GEOMETRY.

## Finale encodes string harmonics as diamond noteheads, not `<technical><harmonic>`

When auditing MusicXML import gaps against a Finale v25 export (`sonataBr1.musicxml`), "string harmonics are ignored" turned out NOT to be a `<technical><harmonic>` parsing gap — Finale doesn't emit `<harmonic>` at all (count: 0). It writes the harmonic as `<notehead>diamond</notehead>` on the note. The importer (`importMusicXml.ts`) now reads `<notehead>` and maps `diamond` → `@head.shape="diamond"`+`@head.fill="void"`+`@data-hkl-harmonic` (matching `ComposerModel.toggleHarmonicAtCursor`). Consequence: there's no touched/sounding-pitch metadata to recover — only the notehead shape; the diamond renders, but the artificial-harmonic sounding-pitch inference happens in playback from chord geometry, not from the source. General lesson for import audits: don't assume the *semantic* MusicXML element is present — diff the actual export first; notators often encode an idea through a different, more presentational element than the spec's dedicated one.

## MusicXML beam grouping is reproduced by diffing against our auto-beamer, not by importing `<beam>` verbatim

Composer's live doc is flat (no `<beam>`); beams are recomputed at serialize time by beat (`notation/beams.ts`). To honor a source file's beaming WITHOUT abandoning the auto-beamer, the importer diffs: for each adjacent beamable pair it compares the source's "starts a new beam" (`<beam number="1">` begin/continue/end) against our natural beat boundary (`naturalBeatGroupStarts`) and stamps `@hkl-beam-break` only where they disagree. The key mechanic that makes this work for BOTH breaks and joins: `regroupOneLayer` computes `startsNew = (natural !== marker)` — the marker is XORed with the natural boundary, so a marker at a beat boundary *dissolves* it (cross-beat join), and a marker mid-beat *creates* a break. (Initial misread: that the marker was break-only. It is not.) The result is editable with `/` afterward because it's expressed in the same marker the `/` hotkey toggles.

## spacedPick tie-breaking: a stable sort silently walked S−1, not S

When `pickSamples` gained a configurable spacing, decay-path picks landed every 2 semitones instead of the configured 3 (49 analyzed → 25 picked instead of ~17). Cause: within each `±HALF` window the picker sorts by `tiebreak` (tier, then segment count, then steady seconds) — and on the decay path **every metric ties** (no segments, no steady stats), so the stable sort preserved midi order and always chose the *lowest* midi in the window, i.e. `target − 1`. The walk then advanced from `best.midi + S` = `target + S − 1`. Fix: break full ties by distance-to-target, then midi. Loop-path outputs are unaffected in practice (float `steadyDurSec` almost never ties) — verified byte-identical on the regression baselines. Lesson: any "pick best in window, advance from pick" walk needs an explicit distance tie-break, or systematic bias in the candidates compounds into a different effective stride.

## Analysis `transpose` ≠ runtime `transpose` — don't let the label convention reach the engine

The analyzer config's `transpose` is *filenameLabel ÷ audioFundamental* (2 = files labeled an octave above their audio, à la FatBoy drawbar / MQ double bass; 0.5 = the inverse, à la Splendid piano). It steers the pitch-detector seed and the emitted `freq` (= actual fundamental). The engine's `instr.transpose` is a *rate multiplier* (`rate = freq·transpose/nearest.freq`). `bundle.js` used to copy the former into the manifest, and `manifestToInstrument` feeds manifest.transpose straight into the engine — so any bundled config with transpose ≠ 1 would play whole octaves off. It never fired only because every previous local/bundled config had transpose 1; `emitBlock` (samples-data path) never emitted transpose at all, which is why shipped CDN instruments were immune. The tell that labels are octave-off: mass `no fundamental at labeled freq ±5%` fails on an instrument whose neighbors analyze fine.

## `link:` deps into a git-ignored `dist/` break fresh-clone recursive builds

`test/react-consumer` depends on `"@hexkeylab/engine": "link:../../packages/engine/dist"` — a symlink into a build artifact that only exists after the engine's tsup build. Locally that's invisible (the dist is usually built); on any fresh clone (Netlify) the link points at nothing and the package's `vite build` dies with `Rollup failed to resolve import "@hexkeylab/engine"`. pnpm gives `link:` deps no topology edge either (the name `@hexkeylab/engine` isn't a workspace package), so build order can't save it. Fix: test packages don't belong in the production recursive build at all — root `build` is now `pnpm -r --filter='!./test/**' build`; the react-consumer gate stays self-contained (`run.mjs` builds the engine, then itself). General rule: anything `link:`ing a git-ignored artifact must own the build of that artifact in its own entry point, and must not be reachable from a deploy's `pnpm -r`.

## Firefox fractional-rate sources emit pre-ring BEFORE their scheduled start — never create a crossfade gain node at the default value

Symptom: every segment-looped instrument clicked at loop seams in Firefox ("crackling on chords"), including analyzer-green instruments, while Chromium was clean — and the same seams rendered click-free from the analyzer's PCM. Cause chain, isolated by rendering the exact engine schedule in both browsers' OfflineAudioContext: at `playbackRate ≠ 1`, Firefox's `AudioBufferSourceNode` emits ~3–4 samples of resampler pre-ring *before* its scheduled `start(when)` moment; a freshly created GainNode has the default value **1** until its first automation event (`setValueAtTime(0, switchTime)`) takes effect, so the ring passes at full level and is then truncated to zero at the seam — a discontinuity proportional to the waveform amplitude at the seam entry point ("clicks of varying loudness"). Sample-rate conversion alone (44.1k buffer on a 48k context at rate 1) does NOT trigger it; only fractional `playbackRate` does — which HKL/MQ playback uses on essentially every note (JI + minor-third-thinned samples). Fix: initialize every future-scheduled gain to silence at creation (`g.gain.value = 0` before the events) — applied at all five sites (sNoteOn segGain, scheduleSegmentSwitch, doImmediateSwitch, sNoteOnFaded, segmentLooper). Verified: worst Firefox seam went from +13.4 dB above baseline to 0.0 dB.

Debugging lesson: when "the analyzer must be wrong" — first render the analyzer's own output through the exact runtime schedule *outside* the runtime. Here that exonerated the data in one pass (all seams clean in Node and Chromium) and turned the hunt from a discriminator audit into a two-variable browser bisection (browser × playbackRate), which converged in three experiments.

## Loopability is predicted by vibrato + solo, not by instrument family

The oboe wall (all 8 sources failed, per the earlier entry) turned out to be a property of the *recordings*, not the instrument: every failed source was straight-tone (Iowa ff, VSCO-2-CE "Sus" = explicit no-vibrato) or soundfont-rendered. The MQ english horn — also a double reed — loops green *because* its samples have vibrato: periodic FM gives the vibrato path's phase matching something to lock onto, while straight-tone double reeds expose only aperiodic breath-noise micro-variation. Probing VSCO-2-CE's untried **Vib** articulations confirmed it across the board (2026-07-09, all under the −10 dB residual gate): oboe 8G/1Y, solo violin 12G, flute 10/10G, solo contrabass 9G. The complementary failure: **section/ensemble recordings are unloopable regardless of vibrato** — VSCO's Cello Section susvib went 12/13 red (decorrelated multi-player phase never repeats), the same class as the MQ cello. Philharmonia's *solo* cello (arco-normal, 1.5s bucket ≈ 2.1s files) passes with 16 picks. Sourcing rule of thumb: **solo player + natural vibrato + ≥2s sustains = loopable; straight-tone, ensemble, or synthesized = expect red.** License note: VSCO-2-CE is CC0; Philharmonia is free-for-commercial-work but forbids redistribution "as is (as samples or as a sampler instrument)" — a hosted .hki of their samples is a gray area to resolve before shipping.

## Wet (reverberant) vibrato is unloopable — the missing clause in the loopability rule

The SSO solo violin's low-mid reds (A#3/C#4/G4, the 2026-07-09 regen's G3→E4 hole) were fully diagnosed by a scratchpad harness that imported `@hkl/analysis` directly and reproduced the shipped picks byte-identically (2026-07-10). The gates were vindicated end-to-end: every surviving pair in every vibrato sample sits at an integer multiple of the vibrato period (the 5¢ pitch-step gate doing its phase-alignment job), and the phase-matched pairs that get killed *deserve* it — their hypothetical seam residuals sit at **+1…+2 dB** (vs the −10 dB gate), so no threshold relaxation rescues them. Vibrato in the failing notes is textbook-regular (5.0 Hz, period CV 0.07–0.11), killing the "irregular vibrato" hypothesis.

Root cause, proven by same-take comparison: SSO's published Violin folder is the raw ldk1609 takes **mastered with wide decorrelated stereo reverb** (steady-region L/R Pearson: raw take **0.961**, published C#4 **−0.025**) plus a ~4.5 dB HF boost. Reverb is LTI, so a straight-tone input still yields a periodic output — which is why SSO's non-vib G3 loops green under the identical mastering — but with 5 Hz FM the ~0.5 s reverb memory superimposes the recent pitch trajectory onto every instant, and since vibrato period jitters 7–11% cycle-to-cycle, the waveform never repeats even at matched vibrato phase: adjacent-cycle residuals are p50 **+1.7…+3.4 dB** published vs **−19.4 dB** raw. The same performance loops 6-segment green from the raw file (`Violin 2/violin_arco_vib_c#3.wav` → 6 seg, −14.1 dB @ 8 ms; full chromatic probe of the raw folder: 33G/3Y/5R).

Refined sourcing rule: **solo + natural vibrato + ≥2s sustains + DRY.** Quick wetness probe before committing to a source: steady-region L/R correlation — near 1.0 = mono-compatible/dry (loopable), near 0 = decorrelated reverb (vibrato notes will red out). Fallback for a lopsided-reverb source: single-channel decode of the drier channel (published C#4 R-only: 2→4 segments) — inferior to finding dry samples. Secondary observation from the same probe round: Philharmonia's solo violin 1.5s bucket (files 1.6–2.8 s, steady 1.1–1.7 s) went 36/49 red where their solo cello at the same bucket passes — at violin register the short bucket leaves too little steady material; don't assume a source family that worked for one instrument transfers to its siblings.

## MusicXML clef-change import: before the barline = end of the PREVIOUS measure, and it must be in every content layer

Two non-obvious Verovio facts, found reproducing a Finale import bug (measure 75: bass clef shown but notes drawn as if treble, ledger-line explosion):

1. **An inline `<clef>` in ONE layer does not reposition notes in the OTHER layer.** If a staff's notes are in layer 2 (voice 2) but the clef change is inserted only in layer 1, Verovio draws the new clef glyph yet keeps the layer-2 notes at their old-clef staff positions. Fix: insert the clef into *every content layer* of the staff (duplicate glyphs at the same x coincide into one). An in-section `<scoreDef><staffDef>` change also governs all layers, but the Composer model (`effectiveClefForVoice`) only tracks head-`staffDef` + inline clefs, not in-section `staffDef` changes — so inline-in-all-layers keeps model and render consistent.

2. **A clef change effective at a measure boundary renders BEFORE the barline only if the `<clef>` is at the END of the outgoing measure's layer.** A clef at the *head* of the new measure's layer — and an in-section `staffDef` between the measures — both render *after* the barline (Verovio's default). The engraving convention (Gould) is before the barline. Rather than special-case this in the importer, it's a **global render-clone pass** `relocateInitialClefs` (model/index.ts, run in both serialize paths): the live doc keeps clefs at measure heads (natural for cursor/editing), and on render each measure-initial `<clef>` moves to the end of the previous measure's same staff+layer. Global → native clef edits get it too. Verified by rendered clef-x vs barline-x in the headless harness. Invariant: a barline is never immediately followed by a clef.

## An `<mRest>` needs the placeholder-fill and placeholder-invariant to treat it as a full measure, or it renders as a double-whole (breve) rest

**Superseded 2026-09-28**: the document no longer stores `<mRest>` at all (the importer writes an empty layer; `normalizePlaceholders` scrubs stored ones), so this accommodation is gone — see the lesson "A render concern stored in the document goes stale". Kept for the SMuFL gotcha below.

An empty imported bar (`<rest measure="yes"/>`) becomes a single `<mRest>` — Verovio's centered whole rest, meter-agnostic (the conventional empty-bar glyph). But the Composer model's tick math doesn't count `<mRest>` (it's not in `contentChildren`, and `realTicks` has no case for it → 16-tick fallback). So `normalizePlaceholders` saw the layer as underfull and appended a `<space>` placeholder next to the mRest — and Verovio, seeing `mRest` + a `space`, sized the bar as a **double-whole (breve) rest** ("double whole rest destroying alignment"). Fix: `normalizePlaceholders` treats a layer containing an `<mRest>` as full (no placeholder), and the composer-test `assertPlaceholderInvariant` skips mRest layers (full by definition). `<mRest>` isn't a cursor stop (not in `layerStops`/`contentChildren`), so an mRest layer is treated as an empty voice — consistent with the existing empty-measure nav model (the measure wrapper is the stop). (SMuFL gotcha that cost time here: `E4E3` is `restWhole`, `E4E2` is `restDoubleWhole` — off-by-one in the codepoint table sent me chasing a phantom breve.)

## MusicXML slur/wavy pairing is per-PART, not global-by-number

Slur `number` (and `<wavy-line>` number) is unique only within a part — it's reused across instruments. Pairing open/close globally by number across the whole document mismatched a piano-staff slur start with a viola slur close (a slur that "crossed to the viola part, which makes no sense"). Cross-*staff* slurs (piano treble↔bass) ARE real and must pair across a part's staves/voices — so pairing is scoped per part (composite key `partIdx*1000 + number`), global within a part but never across parts. Same for trill-extender wavy-lines.

## "Does this layer have content?" must count `<tuplet>`/`<fTrem>`/`<bTrem>`, not just note/chord/rest

A mid-measure clef change over a tripleted voice (sonata m193: piano staff 2 switches to treble on beat 2, a voice made entirely of triplets) silently vanished. Cause: the importer's `layerHasContent` — used to pick which layers a clef is inserted into — tested only `note|chord|rest`, so a layer whose only children are `<tuplet>` wrappers read as "empty" and was excluded, dropping the clef. Fix: include `tuplet`, `fTrem`, `bTrem` (mirror `contentChildren` / the placeholder-invariant's tick list). General rule: any "is this layer/measure empty?" predicate in Composer must treat tuplets and tremolo wrappers as content — their notes are nested, so a shallow `note|chord|rest` scan misses them.

## Finale encodes a hidden rest as `<forward>`, not `<note print-object="no"><rest/>`

A voice that enters mid-bar (sonata m.65: piano upper staff voice 2 starts on beat 3) is written by Finale as a `<backup>` to the bar start followed by a **`<forward>`** (a bare `<duration>`+`<voice>` with no notehead/rest glyph) — an *invisible* time advance. `print-object="no"` in this export only ever appears on `<staff-details>`, never on a rest, so "hidden rests" don't come through as rests at all. The importer's `buildEvents` originally iterated `children(measureEl, 'note')` and so **ignored `<forward>` entirely**, collapsing the gap: the voice's real notes shifted to beat 1 (displacement). Fix: walk the measure's children in document order and translate a voiced `<forward>` into a **hidden rest** (`<rest visible="false">`, beat-decomposed via `beatAlignedRestEvents`) — the Composer's existing hidden-rest form (the `H` toggle; Verovio ignores `@visible`, CSS hides it). Occupies ticks, draws nothing, keeps the following notes in place. Gotchas: the forward's `<duration>` is in the part's MusicXML divisions (convert `dur*16/divisions` to MEI ticks — needs the *effective* per-measure divisions, not `part.divisions`); a `<forward>` without a `<voice>` is ambiguous per-voice, so skip it (all real ones in the sonata carry a voice). This file has only **4** `<forward>` elements total — rare, easy to miss, but each one silently corrupts a measure. Explicit `<rest>` elements are `<note>` children and were always imported fine (as *visible* rests) — only the invisible `<forward>` gaps were lost.

## Finale movement boundaries are final barlines, not double bars

Importing the viola+piano sonata, the intuitive assumption ("a double bar separates the movements") is backwards. In Finale's MusicXML the four movement ends are `<bar-style>light-heavy</bar-style>` (**final** barlines) — accompanied by `<print new-page="yes">` + a displayed measure-number reset (`text="1"`) + a Roman-numeral `<credit>`. `light-light` (**double**) barlines are used ~18×/part as *internal* section dividers **within** movements. So the importer puts a movement/section break at each mid-piece **final** barline, not at double bars; double bars import as plain `@right="dbl"`. Distinguishing signals: a `light-heavy` that also carries `<repeat direction="backward">` is a repeat end (`rptend`), not a movement boundary; the very last `light-heavy` is just the piece's final bar (no break after it). Also: Finale writes the movement-ending bar as a short `implicit="yes"` "X" measure containing a mid-measure `light-light` immediately followed by the terminal `light-heavy` — `scanMeasureBarlines` takes the terminal right barline, so the movement end reads as `end`, not `dbl`. (Consequence: the raw `dbl` count after import is *source double bars minus the movement-end ones* — 18→15 in this file, which is correct, not a dropped-barline bug.)

### Arch's npm package can silently lose `npm publish` (missing bundled `sigstore`)

`npm publish` failing with `Cannot find module 'sigstore'` is NOT a project problem: `libnpmpublish/lib/publish.js` top-level-requires `./provenance` → bare `require('sigstore')`, and Arch's npm package (seen on npm 12.0.0-1, 2026-07-24; recalled once before) prunes bundled deps and dropped bare `sigstore` while keeping scoped `@sigstore/*`. Every publish crashes, provenance flags or not, and `pacman -Qkk npm` reports 0 altered files because the package itself is broken. It recurs with system npm package updates and clears when Arch ships a fixed one. Workaround that avoids npm entirely: `cd packages/engine/dist && pnpm publish --no-git-checks` (pnpm's own publish path; the publishable manifest is `dist/package.json` — the workspace `@hkl/engine` is private). One-off alternative: `npx npm@latest publish`. Related: the published version comes from the workspace `package.json` (`tsup.config.ts` reads it since 2026-10-28; before that a `VERSION` constant there was the real source and the workspace field had drifted to 2.4.2 while 2.4.3 was published).

## AudioParam `.value =` is dead the moment the timeline has (or will get) events — deferred-setter hosts resolve the pre-event region from the CONSTRUCTOR default

HKLE is bring-your-own-`AudioContext`, and react-native-audio-api 0.13.2 diverges from the spec twice: the `.value` setter is deferred (queued to a control thread, not applied), and evaluation at times before the first scheduled event resolves from the param's *constructor default* (1.0 for gain/playbackRate) — never the intrinsic value. So the born-silent idiom `g.gain.value = 0; g.gain.setValueAtTime(0, futureT)` renders the source's first sample at unity gain: one raw-buffer sample injected per source start (note-on + every seam). Audibility tracks how far the segment entry sits from a zero crossing, which disguised an all-instruments bug as a one-instrument bug (winds enter at ~±0.0005 → inaudible; cello at ~−0.06 → click per seam). **No browser reproduces this** — Firefox/Chromium implement the spec's intrinsic-value fallback — so no web test can catch the class; it was found and verified on-device via Intonalogy (fixed in engine 2.4.1, ~50 defects/10s → 0). The rule now enforced across the engine: every `.value = x` write where `x` can differ from the param's default gets a paired `setValueAtTime(x, 0)` — the t=0 seed is always the earliest event, so the timeline is authoritative from birth; harmless on spec hosts. Writes intended at the default (voiceGain etc. = 1.0) are exempt — the wrong lookup returns the right value there. Same-class trap to watch for in review: a param created with only `.value = x` that *later* receives future-scheduled events (segmentLooper's `g0` fade-out was this — the whole pre-switchTime region would have rendered at 1.0, not one sample). Sibling lesson: "Firefox fractional-rate sources emit pre-ring BEFORE their scheduled start" — the two host quirks together are why born-silent gains need BOTH the intrinsic write and the t=0 timeline seed.

## segGain carries BOTH the voice's attack and the seam events — never anchor a cancel/restore on it at `now`

A voice's `segGain` timeline holds two unrelated event families: the birth attack (sNoteOn's 4ms `ATTACK_FADE_S` ramp / sNoteOnFaded's 100ms equal-power `setValueCurveAtTime` at `[startT, startT+dur]`) and the pre-scheduled seam events (`setValueAtTime(v.vol)` + ramp-to-0 at `[switchTime, switchTime+xfDur]`, always later). Every looping voice carries a `pendingSwitch` from birth, so "the voice is surely in sustain by now" is false for any voice released, retuned, or slurred within its attack window — and with lookahead scheduling, for *every* future-scheduled voice at the moment of a retune sweep, no matter how far ahead its onset is (the damage anchors at `now`, not at the voice's `startT`). `cancelPendingSwitch` did `cancelScheduledValues(now)` + restore-to-`v.vol` and thereby deleted or corrupted pending attacks from every teardown path (`sNoteOff`/`sHardStop`/`sRampFreq`/`sSlideAndFadeOut`/`scheduleSegmentSwitch`) — fixed in 2.4.2 by canceling at `p.switchTime` (removes exactly the seam events) and skipping the restore when the crossfade never began. The rule: to undo *specific* future events on a shared param, cancel at *their* anchor time; `cancelScheduledValues(now)` is only safe on a param whose timeline you own exclusively (e.g. `voiceGain`, which carries only the release).

## Hosts diverge on `cancelScheduledValues` vs an in-flight `setValueCurveAtTime` — strict hosts throw, Chromium silently snaps

Firefox (152) and react-native-audio-api keep a curve event whose start time is before the cancel time, and then *any* event scheduled inside its `[T0, T0+dur)` span throws `NotSupportedError` ("Can't add events during a curve event" / "conflicts with an existing curve event"). Chromium removes the in-flight curve entirely, so the same code doesn't throw — the value just snaps to the pre-curve level. Consequence for testing: one engine bug can present as a hard throw on Firefox/native and as a silent audible defect on Chromium (this is exactly how hkle-cancel-pending-switch-attack showed two symptoms). A Chromium-only harness proves the audio damage but can NEVER catch the throw class — verify anything that schedules events near a live curve on Firefox too. Also Gecko still lacks `OfflineAudioContext.suspend()`, so Firefox-side checks need a real-time `AudioContext` (the scratch repro's `-rt` scenarios) rather than offline suspend-point driving.


## Perceptual audio gates: measure what the ear hears, at the ear's scale (2026-08-18)

Condensed from the Intonalogy cello rebuild (full story: docs/architecture/analyzer.md → Perceptual seam selection; decisions.md 2026-08-17/18). The recurring failure shape was optimizing a proxy the ear doesn't use:

- A click metric (crossfade residual) cannot see bumps/wahs — energy redistributed BETWEEN partials is invisible to a waveform difference.
- Phase metrics are blind to PRESENCE: a flat trajectory has no phase (pre-vibrato seams passed every Δφ gate). Depth/ratio is its own dimension.
- Correlation cannot distinguish vibrato from bow jitter (both common-mode across harmonics); RATE AGREEMENT across independent harmonics can. Depth = sinusoid-amplitude-at-rate, never track std (tracker noise inflates std).
- Envelope windows must respect the carrier (≥4 periods or you sample per-cycle ripple), partial windows must resolve the partial SPACING (≥3 cycles of f0 or "per-partial" is band mush), and fundamental-locked pitch tracking dies on weak-h1 strings (lock to the strongest harmonic; cents are harmonic-invariant).
- Normalize against the LOCAL context the ear compares against (an onset's own p90, a neighbor median) — steady-region references are apples-to-oranges for onset defects, and single-window admission samples beating partials at their dip (measure max over the span, A-weighted).
- Some defects exist only set-relatively (a 5 ms attack among 70 ms swells; ±2¢ vibrato among ±7¢ neighbors): no single-sample scalar finds them.
- Gate architecture: admission bars only catastrophes, ordering + pruning minimize, and thresholds that never touched an ear are suspect — the legacy 1% amp gate (0.09 dB!) silently caused a years... months-long 3-segment ceiling.

## A ranking signal folded into a shared helper becomes a gate (analyzer pick bar, 2026-08-18)

`pickSamples`'s `worstSeamSeverity` once folded `_setOutlierSev` in "so the tiebreak sees it" — but the same helper fed the sub-red pick BAR and the coverage pass, so sub-demotion set-deviation (including the source-LEVEL term that is inaudible post-normalization and must never gate) hard-barred notes from picking, directly contradicting the comment three lines above it and perception-handoff §7. Caught on FluidR3 trombone, where engineered loops make pure seam severity ~0.02–0.07 set-wide: G3/C2/Bb2 were barred purely on set-deviation (0.30–0.39). The design intent — deviation ranks, only its own ≥0.4 demotion deletes — needs the gating path and the ordering path to read *different* values; when a helper serves both, every signal added to it silently becomes a gate. `HKL_PICK_DEBUG=1` now prints the blip/setdev/attack/brightness/vibrato decomposition per note, which is also the cheap screening readout for candidate soundfont coherence.

## Tail-less sources: segment selection must own the end-of-file margin (trombone Db2, 2026-08-18)

FluidR3 renders run hot to the very last sample — no decay tail — so the steady region extends to ~EOF and perception mode's quality-first ordering (which favors LONG segments) placed five trombone picks' seam `b` within 33–47 ms of the physical end. The engine needs audio past `b` for the crossfade tail, and decode lengths legitimately disagree across decoders (mp3 frame granularity ~26 ms, the +529-sample stream-copy cut shift, gapless-header handling) — Db2's wrap landed past the browser's decoded end and the loop died permanently. Two compounding holes: (1) no admission constraint tied `b` to the buffer end — the bundler's tail cut carries a 100 ms margin *past the last playable point*, which silently assumed selection had left room it never promised; (2) the xfade-residual gate returns −Infinity ("nothing to compare") when the window runs off the buffer — a gate that answers "can't measure" with a PASS is a hole exactly where measurement matters most. Fix: `rejectByTailMargin` in `selectSegmentsCore` bars any refined `b` above `len − (crossfade + 100 ms)`. The legacy pipeline never surfaced the class (v1 shipped set: zero segments within 150 ms of EOF) — the throttling gates it retired were accidentally load-bearing here too. Long-tailed sources (Philharmonia cello: every pick ≥150 ms margin) never exercise this; audit any tail-less/rendered source for it.

## A bounded-band fraction measure degenerates when the energy lives outside the band; a fallback that returns plausible units is worse than null (attackTonalLagMs, 2026-08-18)

`attackTonalLagMs` ("time until harmonics hold >60% of total energy") capped its harmonic sum at k ≤ 6. At trombone Eb2 (f0 78 Hz) that band spans 78–467 Hz, where a bright forte note keeps ~30% of its energy — the fraction never crossed 0.6 *even in sustain*, and the metric silently fell back to reporting the steady-region start (~600 ms). Every low-zone note "measured" a huge attack lag; the set-relative gate then manufactured a 585-vs-135 ms attack cliff at the zone boundary that Max's ear correctly contradicted (the low-zone onsets are FAST and aggressive). Two generalizable rules: (1) any fraction-of-total measure with a bounded band must scale the band with the material — cap harmonics by FREQUENCY (k·f0 up to ~3 kHz, min 6), never by count, or the measure means different things at different pitches; (2) when a measure cannot produce its answer, emit null — the fallback returned a number in the right units with a plausible magnitude, indistinguishable downstream from a real measurement. Nulls are skipped by the set-relative median and gate; masquerading numbers poison them. (Same principle the onset-blip gate already followed: onsets too short to have a middle emit null.)

## Under command-cadence retuning, the seam scheduler's now+5ms clamp splices past the validated pair — a dip class no step detector sees (inflight-crossfade-cut repro, 2026-08-25)

Every `sRampFreq` call cancels + reschedules the pending seam; `scheduleSegmentSwitch` clamps `switchTime = now + 5ms` when the natural wrap is closer than that. A retune call landing within 5ms of a wrap therefore starts the crossfade AFTER the old source has played past its validated `b` — the fade splices phase-unvalidated content against an `a` that was validated for `b`. Measured on strings.hki (Chromium, real-time 44.1k): seam-dip floor (30ms fade RMS vs ±flanks) degrades from 0.807 on an undisturbed hold to 0.553 at 20ms call cadence and 0.500 at Intonalogy's 40ms cadence, and the ten deepest dips all sit at call→fade gap = exactly 5.0ms; one long ramp per gesture shows zero degradation (0.807 = clean floor). Two consequences: (1) the audible "clicks while tuning" on web are this dip class, not the stale-gate stop() race the handoff hypothesized — host-independent, rate ∝ command cadence, which is why the consumer's 40ms throttle workaround makes it worse; (2) a single-sample step/impulse detector is BLIND to it (energy redistribution, the perception-work lesson again) — measure it as seam-local RMS dip vs flanking windows, keyed off `onSeamEvent` commit times. Repro + measurement: `test/ramp-stress/run.mjs` (`cadence-*` scenarios) and the seam-dip comparison in decisions.md 2026-08-25.

## Desktop Chromium closes the JS-clock-vs-render race at seam boundaries; hammering a boundary defers it instead of hitting it (2026-08-25)

Two hard-won facts about racing `ctx.currentTime` against pre-scheduled seam events. (1) The hypothesized race — JS reads `now < switchTime`, takes the cancel path, `stop(0)` cuts a fade the render thread already started — did not occur ONCE on desktop Chromium across 60 single-shot snipes (19 of them with the clock read inside the final quantum before switchTime, down to 0.03ms), 3000 blind 20ms-cadence calls, and sub-ms hammering: a stop command posted while JS still reads pre-switchTime reliably beats the fade block's render (currentTime publishes only after a block renders, and control messages drain before rendering — the danger window is at most the callback's compute span). Treat the race class as HOST-DEPENDENT: a deferred-command host (react-native-audio-api queues even `.value=` writes) can hold a wide window where Chromium holds none — a web null is not a native null. (2) Hammering calls across a boundary to force the race is self-defeating in this engine: every pre-boundary call reschedules the seam and the now+5ms clamp shoves the boundary ahead of the hammer, so the fade never starts under it (and each shove IS the dip bug above). The maximal-odds probe is one phase-aligned call per seam, fired one quantum after an observed currentTime flip (`r2-snipe` in test/ramp-stress).

## Verovio setOptions + redoLayout does not reliably re-apply layout options — loadData is the only trustworthy relayout (Composer zoom/view-switch, 2026-08-29)

The documented resize idiom (`setOptions(newOpts)` then `redoLayout()`) looked like a free win for option-only re-renders on an unchanged document (zoom presets, view-mode switches): skip the MEI parse/convert (~1.25 s of the sonata's 4.5 s page render) and relayout in place. Disproven by the headless probe the same day it was written: after a scroll-mode layout, `setOptions(page geometry)` + `redoLayout()` produced **2 pages instead of 37** — the relayout kept scroll's 100000-unit page rectangle, so the new `pageWidth`/`pageHeight` never took; and a zoom-preset relayout (`scale`+`unit` change) returned in **0 ms**, i.e. a silent no-op, while the drawn output scaled anyway — meaning `scale` is applied at draw time but the crisp preset's `unit` change (which must reflow spacing) likely never re-laid-out. No error, no console output either way — the failure is only visible by asserting on the OUTPUT (page count, SVG width), which is why the probe asserts those alongside timings. Verdict: on the CDN build ("latest"), treat `redoLayout` as unreliable for any cross-geometry or preset change; every option change that should reflow must go through `loadData`. The shortcut was reverted (see the DEAD END comment in `apps/composer/src/render/render.ts`); zoom's real fix is drawing fewer pages (T2.1), not skipping the parse.

## Deferred renders tear the UI unless every visible flip travels with the content swap (Composer view switch, 2026-08-29)

T2.2 made heavy renders deferred (badge paints, engrave follows a frame later). The first regression it exposed was not in the new code but in an OLD call site's ordering assumption: `applyViewMode` flipped the `#score` view-mode CSS class synchronously and "then" rendered — fine when the render was synchronous, torn when it wasn't: the container restyled to the scroll layout around the still-page DOM for the entire multi-second engrave. The fix is a rule, not a patch: once any render path can defer, **no user-visible state (CSS classes, container attrs, visible geometry) may change at request time — every visible flip moves into the render body, in the same synchronous block as the DOM swap**, so the browser commits them as one paint. Audit for this class whenever a new eager mutation precedes `reRender()`: the tell is "set visible thing, then reRender" in a handler. (Theme escaped it only because T1.1 made theme changes render-free; zoom escapes because stale-but-consistent old content is acceptable behind the badge.)

## Two measure coordinate systems — allMeasures vs section-direct-children — and <ending> splits them: silent stale scroll-splices (2026-08-30)

The model (allMeasures(), voice index, cursor machinery, dirty ranges) counts measures in DOCUMENT ORDER — `querySelectorAll('measure')`, volta measures included. The scroll splicer and `serializeRangeForRender` count DIRECT `<section>` children — `<ending>`-wrapped measures excluded. On the sonata (2 volta measures at doc indices 36/37, so a constant skew of 2 after them), this produces two confirmed silent-staleness classes, probed live 2026-08-30:

1. **Post-ending edits splice stale.** A B3-converted mutation (insert/delete) reports its dirty range in model coords; the splice consumes it in direct-children coords, re-serializes the WRONG window, reuses the cached signature for the measure that actually changed, and concludes "nothing changed" — zero toolkit calls, SVG untouched, no warning. Confirmed by flipping `__HKL_INDEX_CHECK` in-page: the dirty-coverage gate throws `dirty-range too tight` for any converted edit past the voltas, and stays silent before them. Unconverted mutations escape only because they reset dirty to `'all'`. No fixture has an ending + post-ending converted edit, which is why 328/328 never caught it.
2. **Edits inside a volta measure splice stale unconditionally** — the measure isn't in the splicer's order/sig maps at all, so even dirty `'all'` can't surface it (confirmed: real model deletion in the volta, splice did zero work). Implied by the same code path, untested: the width-change cascade iterates the direct-children order, so volta measures would also SKIP the x-translate and overlap their shifted neighbors.

**FIXED 2026-08-30** exactly along that line: one document-order coordinate system (splicer order/sigs/cascade via `sectionMeasures`, `serializeRangeForRender`/`cloneRangeStructure` with ending-aware wrapper cloning, `runningScoreDefContext` doc-order walk), runs expanded to whole endings incl. context slots (`expandForEndings`), and — found by the new fixture — Verovio's `g.ending` bracket group is a SYSTEM-level glyph the measure imports never carry, so the splicer now reconciles it by id (replace from sub, drop orphans, cascade downstream with its measures). Regression fixtures `scrollSpliceAfterEnding` / `scrollSpliceInsideEnding` fail on the pre-fix code and pass now; probe-confirmed on the sonata. The Phase C page-splice index must adopt the same convention from day one — and reconcile `g.ending` groups too. Note the model side was never broken: navigation and editing inside voltas work (an earlier "unreachable" diagnosis was a probe bug).

## tstamp-anchored spanning elements are invisible to expandForSpanners — an edit at a hairpin's host measure deletes the wedge from the spliced SVG (2026-08-30)

`expandForSpanners` grows the splice run by resolving `@startid`/`@endid`; our expression layer deliberately anchors dynamics/hairpins by `@tstamp`/`@tstamp2`, which resolve to nothing — so a multi-measure hairpin never expands the run. Confirmed with a synthesized 3-measure crescendo: editing its HOST measure re-renders a sub-range whose `tstamp2` target lies beyond the range — Verovio logs only a console WARNING ("time spanning element(s) with timestamps could not be matched", below the test suite's error-level CONSOLE invariant) and drops the wedge, and the un-reserved spacing also collapses the host measure's width (1176 → 379 units) — the splice transplants both errors into the persistent SVG. The complementary case (edit under the wedge's TAIL with the host outside the run) reproduced cleanly only because the available probe edits were width-neutral; a width-changing tail edit would cascade the measures under a wedge glyph that never moves. **FIXED 2026-08-30**: expandForSpanners resolves `tstamp2="Nm+B"` (host measure index + N, clamped) and treats the element as spanning [host, host+N]; `pedal` added to the spanner selector for future spans. Regression fixture `scrollSpliceHairpinHostEdit` fails on the pre-fix code and passes now. The sonata itself contains only `0m` wedges — Composer-authored cross-measure hairpins are where this bit.

## Verovio smart castoff silently ignores an <sb> directly after an <ending> wrapper — place it INSIDE the wrapper (2026-08-30)

Discovered while validating partition pinning (page-splice spike 3): baking `<sb>` before every system-start measure reproduced the auto render's 118-system partition EXACTLY except at the one boundary whose preceding sibling was an `</ending>` — that pin was ignored (the following measure merged into the previous system, and castoff re-wrapped a bar later). Moving the `<sb>` inside the `<ending>` as its LAST CHILD makes smart honor it, restoring exact parity (max width delta 3 units over the whole document). Two related placement facts from the same session: an `<sb>` adjacent to a mid-piece `<scoreDef>` is suspect too (the one refill self-consistency failure, k=87, involves a pin moved next to a key-change scoreDef — ordering rule to be established during Phase C implementation), and an early "breaks:'encoded' is a dead end" verdict (118 systems exploding to 154) was WRONG — the probe had double-pinned page starts with BOTH `<sb>` and `<pb>` (118+36=154); with `<pb>` REPLACING `<sb>` at page starts, encoded reproduces the pinned partition and pagination exactly and, unlike smartSb0, never overrides a pin (smartSb0 can auto-wrap a pinned line it deems overfull — its fit threshold carries context state, the k87 class). Encoded's intra-line justification distribution differs from smartSb0 by up to ~516 units (~52 px) on the sonata — partition-identical, spacing slightly redistributed.

## Verovio breaks:'line' honors every <sb> VERBATIM and still auto-paginates — 'smart' does neither reliably, 'encoded' kills pagination (2026-08-30)

The three-way trade discovered while implementing Phase C-A line-break ownership, all probed on the sonata: `breaks:'smart'` (+breaksSmartSb:0) honors sbs but its castoff can RE-WRAP any pinned line it deems overfull by its own context-dependent internal fit metric — not reproducible from breaks:'none' natural widths (refilled lines at naturals-fill ~1.0–1.1 got wrapped wholesale, and historical smart lines span naturals-fills 0.71–1.43, so no FIT_MAX tuning can match it). `breaks:'encoded'` honors sb AND pb verbatim but paginates ONLY at encoded `<pb>` — no height-based page breaking at all (an sb-only 446-bar doc = one 121-system page; an overfull page stays overfull/clipped). **`breaks:'line'` is the missing middle: every `<sb>` verbatim (a deliberately merged 8-measure line renders unwrapped) + automatic height-true pagination, and with pins at Verovio's own partition it reproduces the smart render pixel-exactly (max measure x/width delta 0.0).** One gotcha: 'line' with ZERO `<sb>` in the data logs a Verovio warning and silently falls back to auto castoff — never send it a pin-less document (single-line docs should just derive).

## The model's renderDirty cannot be trusted as "what changed since the last render" — reset-then-narrow swallows 'all' under batch-mutate-then-render flows (2026-08-30)

renderDirty's lifecycle is per-MUTATION: invalidateMeterCache resets it to 'all', the mutation then narrows. So when several mutations land before one render (T2.2 burst coalescing, fixture setups, the composer-test runner's doc RESET via bare replaceDocument), the range read at render time describes only the LAST mutation — an earlier 'all' (or an earlier narrow range) is silently gone. The scroll splicer survives this because it never trusts the hint: its own per-measure sig maps + structural prefix/suffix diff are the truth, and dirty only bounds the serialization cost (with the HKL_INDEX_CHECK gate cross-checking). The page line-break owner initially consumed an accumulated union of renderDirty readings (renderer-side, fed per reRender()) — refuted by the runner's reset flow leaking a stale partition into a refill of a foreign document (pageViewMultiSystemCrisp visual regression). The fix (and the rule): **any incremental consumer keeps its own per-measure serialization baseline from its last commit and diffs against it; the hint is at most a cost optimization, never a correctness input.** Cost check before rejecting: a full per-measure XMLSerializer pass over the 446-bar sonata is ~13 ms.

## An adopted layout truth must be tied to the document state it was read from — capture the baseline in the same synchronous block as the render (2026-08-30)

The page-partition adoption reads system starts from the toolkit lazily (idle-chunked renderToSVG), but the doc can be edited before the idle work completes. Capturing the owner's sig baseline AT ARM TIME (the derive render's synchronous block) keeps "partition ↔ document state" consistent by construction: a later refill diffs the current doc against the state the partition actually describes, so edits made during the idle window are seen as dirty. Generalizes: whenever derived state is computed asynchronously from a snapshot-in-a-toolkit, snapshot the IDENTITY (sigs) synchronously with it.

## The virtualized page rebuild clamped #score's scroll on EVERY edit — zero-height placeholders + a forced layout mid-swap (2026-08-30, FIXED)

renderPage's virtualized path swapped #score.innerHTML to page 1 + EMPTY placeholder divs, then measured page 1 via getBoundingClientRect to size them — forcing layout while the scrollable extent was collapsed to ~one page. The browser clamps scrollTop at that moment and the clamp survives the re-sizing: probe-confirmed on the sonata, scrollTop 25392 → 2744 across a content-identical edit (2744 = one-page extent minus viewport, exactly). Every page-view edit therefore parked the scroll near page 1 and the afterRender scroll-into-view yanked it back — the "every edit shifts scroll then corrects" symptom Max reported after Phase C-A made edits semantically surgical (the jump had been hiding inside the full-re-render experience before). Fix: capture scrollTop/scrollLeft before the swap and restore them in the SAME synchronous block, after placeholders are sized and BEFORE mountVisiblePages (so the pages at the restored position are what mount). A genuinely shorter document re-clamps naturally. Fixture: pageEditPreservesScroll. Rule: any innerHTML rebuild of a scroll container must treat the scroll position as state to preserve explicitly — no intermediate layout may see the collapsed extent.

## Screenshot-capture truths from the composer-test visual rework (2026-08-30)

Three hard-won facts about CDP captures of content inside an inner scroll container (#score):
1. **A clip larger than the raster surface returns dark FILL inside the image.** `captureBeyondViewport: true` expands the DOCUMENT surface only — an `overflow: auto` container's hidden overflow is never rasterized, so clipping to a page card wider/taller than the window produced captures with dark right/bottom bands that look like the app cutting content off (it isn't the app — Max spotted it; two of us mis-attributed it first). To capture such content, temporarily resize the viewport via Emulation.setDeviceMetricsOverride so the content actually rasterizes, then restore.
2. **A fixed post-resize delay captures relayouts mid-flight** (the pagescale-140 baseline shot unscaled content in the corner of the grown page). Settle by POLLING: re-measure the geometry each frame until two consecutive frames agree, then shoot.
3. **Frame the clip to the fixture's intent, and never derive it from mutable overlay state.** The old clip united systems + visible cursor-overlay rects, silently coupling every baseline's framing to cursor state and run context (the phase3_section_header full-run-vs-isolation flake). Now: compact content-union by default (glyph-level fixtures), full page-card union as an explicit `visualFullPage: true` opt-in (page-level fixtures), and every capture reports meta (card dims, zoom, pageScale, scroll) into summary.json so the next framing discrepancy is a numbers lookup, not screenshot archaeology.

## Test-runner state that silently couples fixtures (2026-08-30)

Two more members of the "invariants that mutate state pollute later fixtures" family, both found chasing one visual flake:
1. **predictNextRenderHeavy's duration memory (`lastFullMs`)**: one heavy fixture flips every SUBSEQUENT fixture's renders from synchronous to deferred (badge + double-rAF), changing screenshot timing against recorded baselines and breaking read-right-after-reRender assertions. The runner reset now clears it per fixture. **Update 2026-09-14 — the same trap fires WITHIN one fixture**, where the per-fixture reset cannot help: a fixture whose own setup derives (adding a section header, say) leaves `lastFullMs.page` near the 250 ms threshold, so whether its next `reRender()` is synchronous or deferred comes down to machine jitter on the preceding engrave — measured 221–298 ms on the same box, flipping `pageSystemSpliceCourtesyBehindSectionBreak` between pass and fail at 2-in-6. On the deferred path `reRender()` RETURNS BEFORE RENDERING, so the assertion samples the PREVIOUS render's `lastOutcome`/`lastDeriveReason` and reports a splice failure that never happened; worse, the still-queued render escapes the assertion and can be superseded by a full engrave, which then shows up as an `(unattributed)` full render in the splice ledger. Two defenses, both shipped: the predictor no longer extrapolates the path (see decisions.md), and **`await window.__waitForRender()` after any `reRender()` whose outcome you then read** — it is free on the synchronous path, so there is no reason to omit it. Tell-tale: ledger length unchanged across the edit (no render happened at all), and failing runs costing ~one extra engrave more than passing ones.
2. **Lazy partition adoption is timing-dependent BY DESIGN** (idle-chunked; bail → derive → re-arm is legal and self-healing), so a fixture must ENGAGE ownership explicitly — render in a small settle loop until `ownershipActive()` — before asserting refill behavior. Asserting after a fixed number of renders means asserting on whichever intermediate the idle scheduler happened to produce; the pageLineBreaks fixtures flaked exactly this way (`lastDeriveReason` on the owner now names the bail cause in the failure detail).

## A windowed sub-render's last measure draws the END-OF-SCORE final barline — absorb it with a synthetic trailer line (2026-08-30)

Found by the Phase C-B sonata battery's context check, as a stubborn `dW=52, dRelX=0.0` on exactly the LAST measure of every window: the sub-document ends there, so Verovio draws the thick final barline (~5 px wider bbox) where the live line has a normal one — every other geometry byte matches. Mirror of the score-START artifacts the synthetic leader already absorbed (spike 2). Fix: when the window ends before the true document end, append a pinned synthetic mRest measure (`hkl-splice-trail`, its own `<sb>` line, discarded) — the trailer eats the final barline and the real last window line renders mid-score. Windows that DO reach the doc end must NOT add it (the live line legitimately carries the final barline; that's why doc-end edits spliced cleanly all along). Rule of thumb: a windowed render diverges at BOTH document edges — every artifact class needs its synthetic absorber, leader and trailer.

## Mid-piece section-level <scoreDef>s are invisible to per-measure signature diffs (2026-08-30)

A key/meter change lives as a `<section>`-level sibling BETWEEN measures, so a consumer that diffs per-measure serializations sees "nothing changed" when one is edited. Phase C-A got away with it (its refill still loadData'd the whole doc — output correct regardless); Phase C-B's system splice and the new no-op skip would have kept stale signature glyphs on screen. Guard shipped: `computeInteriorSig` (section-level non-measure/non-break elements serialized with measure-count positions) bails the refill to a derive render on any change; composer/footer credits joined `headSig` for the same reason (their page injections are mount-only). Rule: a sig-diff over measures covers ONLY measures — anything Verovio renders from outside them (head, interior scoreDefs, credits) needs its own explicit guard the moment a consumer stops re-rendering the whole document.

## A probe that edits the model directly cannot test undo — withHistory never runs, so Ctrl+Z silently no-ops (2026-08-30)

Chasing "does undo restore the layout exactly?", a sonata probe called `model.deleteAtCursor()` and then dispatched Ctrl+Z. Result looked alarming: the post-undo geometry equaled the post-EDIT geometry, and repeated cycles drifted monotonically (a measure's width grew 7194 → 7211 → 7380 units). The real story: only the INPUT layer wraps mutations in `withHistory`, so a direct model call pushes nothing on the undo stack — Ctrl+Z popped an unrelated entry (or nothing) and the probe quietly deleted one more chord per cycle (measure source 2834 → 2652 → 2397 bytes). The spot-splice doc already warned "drive through the input layer (keystrokes) to include withHistory"; it applies to any probe or fixture testing undo/redo, history labels, or edit reversibility. Two tells that should have redirected the diagnosis faster: `afterUndo` diffs byte-identical to `duringEdit` diffs (undo changed nothing at all), and the live DOM matching a fresh full render within 4 units (the RENDERER was right; the document was wrong). Rule: any reversibility test dispatches real keystrokes and asserts a content invariant (e.g. note count) after BOTH the edit and the undo, so a no-op undo fails loudly instead of proving a phantom bug.

## Verovio spaces the SAME document differently per breaks algorithm — and page-based getMEI hands you the castoff layout 18× cheaper than rendering it (2026-08-30)

Two findings from Max's challenge "I have not seen any evidence that smartSb0 and encoded justification actually differ. And if they do, they shouldn't."

**They do, and it is the mode alone.** On byte-identical data (same `<sb>` pins, only the `breaks` option changed), `line` vs `encoded` moved 409 of 446 measures — median 26 units (~2.6 px), p90 121, max 515 (~52 px) — with identical pagination and identical measures-per-system. Adding the `<pb>` elements on top changed **0** measures (max 1 unit), so the page-break elements are inert and the break ALGORITHM is the whole cause. The differences are not concentrated at section breaks either: 85 of 118 lines have no encoded break or mid-piece scoreDef anywhere near them and still average 77 units of drift (worst 340). `line` ≡ `smartSb0` exactly, which is why C-A's parity claim held while this went unnoticed. Consequence for any splice architecture: **windows must render in the same breaks mode as the live page**, or spliced systems carry the other mode's spacing.

**`getMEI({scoreBased:false})` returns PAGE-BASED MEI** — `<page>`/`<system>` wrappers encoding exactly what castoff decided (37 pages / 118 systems on the sonata) in ~47 ms, vs ~1830 ms to learn the same thing by rendering every page to SVG and reading `g.system > g.measure`. The partition it yields is byte-identical to the SVG walk's. Two gotchas: `getMEI({pageNo: N, scoreBased: false})` returns an EMPTY string (ask for the whole document, not a page), and Verovio echoes our `hkl:` metadata elements without their `xmlns:hkl` declaration, so its output is not well-formed XML until you re-declare the prefix on the root. Also note the default `getMEI()` is score-based and does NOT contain the castoff breaks — it is essentially the input back.

Together these turn "make every render use one break algorithm" from unaffordable into routine: cast off once (loadData only, never painted), read the partition via page-based getMEI, then paint the pinned `encoded` render.

## A derived-state cache invalidated by call discipline is unsound here — use a MutationObserver, whose takeRecords() is synchronous (2026-08-30)

Phase D's biggest win was caching the two whole-document enumerations every keystroke rebuilds (`flatChildren`, `allMeasures`) plus the refill's per-measure signature baseline. The obvious invalidation point — `invalidateMeterCache()`, which the model already documents as "reached by every structural/content/meter mutation" and already uses for `voiceIndexCache` — is **not sufficient**, and the `HKL_INDEX_CHECK` assert caught it on the first suite run (286 failures, all one message): `insertWithSplit` reads `flatChildren` in the MIDDLE of its mutation, between its own DOM writes and its closing `normalizePlaceholdersAll()`. Any "invalidate when the operation finishes" scheme serves that read a stale list. The design doc had literally warned about this ("`flatChildren` is deliberately NOT cached — mutation code reads it mid-operation"); the warning was right and auditing call sites would not have made it safe.

What works: observe the live document with a `MutationObserver` and invalidate on actual DOM change. The load-bearing property is that **`takeRecords()` drains SYNCHRONOUSLY** — it returns everything queued right now, so a read taken mid-mutation sees the writes that preceded it in the same task. Two details are required for correctness: (1) the observer's own callback drains the queue on its microtask, so a `fired` flag must record that path too — check `takeRecords().length || fired`; (2) undo/redo/load replace the document object entirely, so compare document identity and re-arm (treating the swap as "everything changed"). With those, invalidation is exact by construction rather than by audit, and it is strictly safer than the discipline it replaces.

The same mechanism gives an incremental *per-measure* baseline: fold each record's target up to its containing `<measure>` and dirty that measure; a record whose target is ABOVE measure level (a `<section>` childList insert/remove, a mid-piece `<scoreDef>`, the head) means the measure SET or the shared context moved, so nothing may be assumed clean. Keeping element identity alongside each cached signature (`sigEl`) closes the last hole — a measure that is still the same object AND was never mutated cannot serialize differently. Result on the sonata: `XMLSerializer` 495 → 54 calls per keystroke, `querySelectorAll` 31 969 → ~3 400, `cursor.update` 62.6 → 1.8 ms.

Keep the verifications permanent, not one-shot: the model re-enumerates and compares on the first cache hit at each document version under `HKL_INDEX_CHECK` (originally on EVERY hit — see the 2026-09-01 entry on why that went quadratic on large edits and why once-per-version is the same guarantee), and the owner re-serializes the whole document and compares every string. The 339-fixture suite then stands as a gate on the mechanism itself, and it costs nothing in production. (Measured: the suite's wall time was unchanged at ~190 s with the asserts in.)

## A probe that RECORDS a result without ASSERTING it hides a broken test indefinitely (2026-08-31)

The Phase C-B sonata battery recorded `editOk` per edit and never checked it, so two of its eight edits had not been applying **for months**: `reinsert-mid-line` deleted a 16th (freeing 4 ticks) then inserted a QUARTER, and `insert-rest-ripple` deleted one 8th (freeing 8) then inserted an 8th rest — which alone refilled the measure — followed by an 8th chord. Both inserts were correctly refused by the planner, so those entries were really only testing their delete. The battery still reported `allReferenceOk: true` and "7 of 8 spliced", which looked like a pass.

Two rules follow. **(1) Any diagnostic a probe bothers to compute should be asserted or deleted** — an unasserted field is worse than no field, because it reads as coverage. The battery now aggregates `allEditsApplied` / `editsNotApplied`. **(2) When a probe's edit doesn't apply, check the documented rule before theorizing.** The insertion contract is settled and written down (architecture/composer.md, planner invariants): *"Measures never exceed length. Content landing past the cursor's measure requires that target layer EMPTY, else reject."* Bounded overflow crosses ONE barline and only into an empty layer. Measuring the next measure (`cb-editok.js`) showed bar 101 and bar 151 both completely full, so refusal was exactly specified — no model bug, no ambiguity. Do not call settled, documented behavior a "design question": look it up, then measure the case against it.

## Verovio's page-view zoom is NOT pure magnification — zoom 75 breaks differently from 50 and 100 (2026-08-31)

While caching the page-view line partition per (zoom, pageScale), a round-trip probe showed zoom 50 and zoom 100 producing an IDENTICAL 118-line partition via two INDEPENDENT castoffs. The tempting inference — page rectangle and content scale by the same factor, so zoom is pure magnification and can leave the cache key, making even the first zoom change skip the castoff — is WRONG. Forcing a real castoff at every preset: **zoom 50 → 118 lines, zoom 75 → 134 lines, zoom 100 → 118 lines.** The crisp presets pick scale values that land staff lines on the device-pixel grid, so the content-to-page ratio is not uniform across levels and 50/100 agreeing is a coincidence of that quantization. Any per-zoom cache must key on zoom. Generalizes: two samples agreeing is not invariance — sweep the whole discrete domain before removing a key, especially when the "obvious" model of the mechanism predicts the agreement.

## `breaks:'line'` honors OUR `<pb>` pins but did not honor a lone user `<pb>` over sb-baked data (2026-08-31)

`cb-linepb.js` established that `breaks:'line'` honors `<pb>` — pagination followed the pins exactly. That finding holds for a FULLY PINNED document (our `<sb>` at every line start, our `<pb>` at every page start). It does not generalize: casting off the sonata with 117 baked `<sb>` plus ONE user `<pb>` under `'line'` produced 37 height-derived pages with the break measure sitting **mid-page-4** (`breakIsAPageStart: false`), while the same data painted under `'encoded'` broke there correctly (38 pages). So `'line'` paginates by height and treats a sparse user `<pb>` as something less than a hard boundary in that configuration.

Practical consequence for page-view ownership: a height-derived castoff cannot be trusted to report user page breaks as page starts — they must be UNIONED into our page-start list explicitly, which requires our own page-fit loop (walk lines accumulating height, start a page at a user break or at overflow). Until that exists, a document with a user `<pb>` renders correctly (because the painted `'encoded'` render honors the break from the data) but its pagination is not owned: our page list is one short, `paginationHeld` fails near the break, and edits there fall back to a full render. Verified stable — no warning loop, no clipping — but not owned.

The general rule: a "does Verovio honor X?" finding is only valid for the exact break-mode AND data configuration it was measured in. Re-measure before relying on it in a different one.

## Verovio's `scale` is layout-neutral; `unit` is not — and no page size compensates for a unit change (2026-08-31)

Two facts, both measured on the sonata, that together settle how zoom interacts with page-view line breaking.

**`scale` has no layout effect.** Zoom 50 and zoom 100 differ only in `scale` (50 vs 100) — identical `unit: 9`, identical page rectangle — and produce byte-identical 118-line partitions. So magnification is free: any number of zoom levels can share a layout as long as their other options match.

**`unit` does, and it cannot be compensated by page size.** HKL's crisp presets are not uniform in `unit` (50 → 9, 75 → **10**, 100 → 9), and `scalePageGeom` scales the page by `pageScale` only. So zoom 75 renders ~11 % larger music against the same paper and re-breaks the score: 118 → 134 lines, against the documented intent that "zoom is pure magnification and does not change music-per-page" (decisions.md, "Score size relative to page"). The obvious fix — grow the paper by `unit / 9` so the music:paper ratio is restored — is a **DEAD END**: it matched `contentWidth / unit` to five digits (208.79 vs 208.78) and still gave 113 lines where 118 was wanted. Verovio's horizontal spacing contains terms that do not scale with `unit`, so there is no paper size that reproduces another unit's layout, and searching for the factor empirically is just reverse-engineering the spacing model.

**"Just use one `unit` everywhere" is the RIGHT answer — at the right unit.** My first attempt (`unit: 9` at a fractional `scale: 77.78`) was correctly refuted by the `render-presets.ts` header: staff-space (`unit × scale / 50` device px) must be an integer, and a fractional scale also breaks the whole-device-px stroke rule and re-opens Verovio's root-`<svg>` ceil drift. But the header's "only scales that are multiples of 50 work" is specific to unit 9. The general rule is **`gcd(unit, 50)`**: a scale must be a multiple of `50/gcd(unit,50)`. Unit 9 (gcd 1) → multiples of 50, so nothing between 50 % and 100 %. **Unit 8 (gcd 2) → multiples of 25, so 50/75/100 are all crisp at ONE unit** (staff-space 8/12/16 px, strokes 1.0/0.975/2.0 px). Constant unit ⇒ zoom is layout-neutral by construction, and the page-view partition cache collapses to a single entry for every zoom.

Two process lessons on top of the technical one. **Unit 9 was never chosen** — it is Verovio's default, inherited; the 50/75/100 ladder predated the presets; unit 10 arrived in a grab-bag commit solely to rescue 75 %. And decisions.md asserted the opposite of the defect ("zoom is pure magnification and does not change music-per-page"), so nobody weighed the cost. **When a co-tuned constant looks wrong, search for the derivation first (it may refute you) — but check whether its stated constraint is general or specific to the value it was derived at.** Mine was specific, and reading it as general cost a dead end.

Rules: to make a layout invariant across a UI control, make the layout INPUTS identical and let only `scale` vary — never try to cancel one layout input with another. Key a layout cache on the layout inputs (`unit`), never on the UI label (`zoom`) — two labels sharing a unit can share the entry, and one label can silently change the layout. And before "fixing" a co-tuned constant, find the derivation: this one cost two dead ends, the second of which was already written down.

## A page can only begin where a LINE begins — so a user `<pb>` must be merged into the line partition, and no single Verovio mode paginates by height while honoring it (2026-08-31)

The user-page-break defects (a break before a page's last line leaving a page with just that line; a mid-system break not reflowing measures) were one root cause with two faces, and the fix needed two facts about Verovio's break modes:

**No mode does both jobs.** `breaks:'line'` paginates by height but treats `<pb>` as a SYSTEM break — measured on the sonata, a document with one Ctrl+B returns the *same* page count as with no break at all and the break measure is not a page start. `breaks:'encoded'` honors `<pb>` as a page break but never paginates by height (that is the old 37 → 2 giant pages). So taking `'line'`'s page starts and painting `'encoded'` layered the break ON TOP of pins computed as if it did not exist: an extra boundary with nothing after it re-packed. The fix is to segment the castoff at user breaks and paginate each segment independently — Verovio stays the page-fit engine, we only choose where to cut, and no height model is needed.

**And the break measure must be merged into the LINE partition first.** A page begins with a new system, so the break measure has to start one — but the whole-document castoff runs under smartSb0, which IGNORES `<pb>`, so that measure is generally mid-line and absent from the partition. Omitting the merge is self-inconsistent in a way that is easy to miss: the segment document *begins* at that measure, so Verovio necessarily starts a line there, and a partition-equality check between "what I pinned" and "what came back" refuses. Keeping that check is what turned a silent wrong-pagination into a clean bail (it fell through to the old path rather than painting a layout the page list did not describe). The same merge is what makes a mid-system break reflow its measures: the measures before it finish the now-shorter previous line.

Two smaller traps in the same change: `injectPins` deliberately emits no pin for the FIRST line, so a single-line segment hands `'line'` data with no encoded break — Verovio warns ("Requesting layout with line breaks but nothing provided in the data") and silently falls back to castoff; short-circuit such a segment instead (one line cannot overflow a page). And the composer suite treats any console warning as a failure, which is exactly how that surfaced — two unrelated-looking fixtures failing on an identical warning string is the tell that a shared render path started warning.

## Verovio's system placement does not match the rendered bbox — so read a position from a page you reproduced, never model it (2026-08-31)

The Phase C-B v1 vertical gate refused to splice whenever a system would move,
and B1's job was to compute the movement instead. For systems stacked WITHIN a
page the window already predicts it exactly (probe `cb-window.js`: delta 0.0).
The one that resisted was a page's FIRST system, modeled as *"a page's first
system anchors its content top at the margin, so its staff lands at
margin + hanging extent"*. Measured against real full renders, that model was
exact on some pages and **~85 units (≈8 px) wrong on others**.

**Two independent causes, both invisible from the model side.**

1. **`getBBox` is not the overflow Verovio counted.** Reading the topmost
   descendant of every page-first system on the sonata: pages whose bbox top
   sat at the common anchor (~419) were all predicted correctly, and the
   outliers (335, 340, 347, 577) were all `<text>` — `g.dir`, `g.tempo`, and
   HKL's own HEJI `g.accid`. Verovio places systems from its INTERNAL metrics;
   for text those disagree with what the browser actually paints, so a bbox
   hang over-counts by however far the text overflows. There is no "counted"
   element set worth enumerating, and enumerating one would be a model that
   silently mis-positions systems when it drifts.
2. **`header: 'auto'` reserves a band on every page.** The live page options
   use it; the splice window overrode it to `'none'` (inherited from the
   tall-page trick that `breaks:'line'` needed). That band is precisely what
   anchors a page's first system — suppressing it put every window-page-first
   system **~419 units too high, uniformly**. A constant offset is the easiest
   error to miss: it satisfies every *relative* check.

**The fix is structural, not arithmetical.** The window carries `<pb>` pins at
the live page starts, so it paginates exactly where the mounted document does
and a page-first system is page-first in the window too; its position is then
READ (both coordinate systems are page-margin relative), not derived. With the
window also using the live page options verbatim — `'encoded'` paginates only
at encoded breaks, so the tall page was never needed once pagination was owned
— the worst prediction error over 19 samples fell from **425 units to 8**.

**Guard against the constant.** A dy-cascade that shifts a whole page by a
constant passes every consecutive-spacing assertion. Both the inline
`HKL_INDEX_CHECK` reference gate and `cb-splice-battery.js` now compare
**absolute** staff tops against the reference render, not just spacings
(sonata: ≤6 units over 30 pages, pure snap noise).

**And apply a measured plan all-or-nothing.** The plan is accurate to ~±8
units, so "applying" a 3-unit movement adds error rather than removing it, and
re-snaps every system on the page for a sub-pixel edit — it showed up
immediately as a visual-baseline diff on an edit that used to move nothing.
A splice now either pins systems to their live positions exactly (v1 behavior,
when nothing moves by more than EPS) or applies the whole plan.

## A mount-time DOM injection is invisible to every layout model that runs later — and exempting it from a gate is how it goes wrong silently (2026-08-31)

Section titles are injected by `injectSectionHeaders` (main.ts) when a page
MOUNTS: it translates the header's system and every later system on that page
down by `SECTION_HEADER_RESERVE`, then appends the title `<text>` to the
page-margin at an **absolute** y derived from that system's bbox. Verovio knows
nothing about any of it. Once the B1 dy-cascade started MOVING systems after
the mount, that produced two defects at once — and only one of them was
visible:

1. **The title stayed behind.** It is a page-margin child, not a child of the
   system it labels, so nothing moved it. Measured: the header's system moved
   149 px down and the title moved 0, clearance 40.7 → 189.7 px. In the other
   direction (an edit that SHRINKS a line above the header) the music slides up
   over the words — the symptom Max reported.
2. **The cascade distance was wrong by the whole reserve.** The plan chains
   live staff tops, and the live spacing across a header boundary contains the
   900-unit displacement that the splice window does not. So `dyFollow` came out
   900 units short (1536.9 where 2436.9 was right) — a mis-placed system, not
   just a mis-placed word.

**Both are the same root cause and have one fix**: reason in the coordinate
space the layout engine actually produced. The plan now subtracts each system's
accumulated reserve before chaining and adds it back afterwards, and the
cascade moves a title whenever it moves the system that title labels.

**Read the injected value; do not duplicate the constant.** The injector records
what it applied on the title element (`data-reserve`), and the splicer reads it
back. A title with no readable reserve refuses the splice rather than guessing —
guessing is what produced the overlap.

**The gate exemption is the real lesson.** Both the inline `HKL_INDEX_CHECK`
reference gate and the sonata battery *skipped the vertical checks on
section-header pages*, on the reasonable-sounding grounds that the reserve is a
main.ts injection the raw reference render lacks. That exemption is exactly why
a 900-unit misplacement and a stranded title passed every gate. Subtracting a
known offset is a comparison; skipping the comparison is a blind spot. Both
gates now verify header pages like any other (sonata: max absolute staff-top
delta 6 units over all 30 pages, 3 of them header pages), and the reference gate
additionally asserts each title still sits inside its own reserve band.

Rule: when a post-render pass moves rendered geometry, either fold it into the
render or make it *measurable* from the DOM — and never let a verification gate
skip the pages where it applies.

## A placeholder must be sized to the box the page will BECOME, not the box it has now (2026-08-31)

Every deletion appeared to nudge the score down a few pixels. It was not the
splice: page-view virtualization renders page 1, measures it, and gives every
other page a placeholder of those dimensions; `mountPage` then drops the
explicit dims and lets the page size to its own content. Two mismatches made
that swap change the document height:

1. it measured the **inner SVG** (2794 px) while a mounted page is the
   **`.score-page` div** (2796 px), and
2. it measured **before `finishPageMount`**, so page 1's crisp pinning and the
   main.ts injections had not run yet.

So every page grew exactly 2 px the moment it mounted — 56 px across the
sonata. A splice never touches the page grid, but a FULL render rebuilds it,
which is why the drift tracked fallbacks: 34 of 42 full renders moved the
document, versus 3 of 65 splices. Measuring page 1's div after
`finishPageMount` takes the per-page error to 0.

Two general rules. **A predicted size must be measured on the same element, in
the same state, as the thing it predicts** — an inner box is not the outer box,
and "before post-processing" is not "after". And **when a symptom says "a few
pixels", suspect a whole-number layout discrepancy repeated per element**, not
an accumulation of rounding: the tell here was that the drift came in exact
multiples of 2.

## A gate that verifies the CONTENTS of a box never notices the box (2026-08-31)

The splice's reference comparisons — the inline `HKL_INDEX_CHECK` gate and
`cb-splice-battery.js` — check per-measure x/width, consecutive-system spacing
and absolute staff tops, all **page-margin relative**. A page whose own box
changes leaves every one of those deltas at 0.0. The 2 px drift was therefore
invisible to every gate the project had, on every run, for as long as it
existed. Same shape as the section-header exemption a day earlier: verifying
inside a frame says nothing about the frame. `cb-sweep.js` now records
`scrollTop`, container `scrollHeight`, and each page's `offsetHeight` /
`viewBox` around every edit.

## A test that pre-mounts everything cannot see a lazy-mount bug — and reports worst-case latency (2026-08-31)

`cb-splice-battery.js` calls `mountAll()` before each of its 8 edits. That is
one line, and it made two whole classes of behavior unobservable: every
`changed line not mounted` / `context line below not mounted` refusal (B5), and
any measurement of what an edit costs with a realistic 2–6 pages mounted rather
than all 30. Driving the real `IntersectionObserver` instead (scroll the
container, wait for the placeholder to resolve — never call `mountPage`) moved
the measured hit rate from "7 of 8" to **56.5% of 116 lines**, and splice
latency from ~400 ms to a 245 ms median.

Corollary worth generalizing: **a hand-picked sample reports a pass/fail, never
a rate.** "7/8 spliced" and "56.5% of lines splice" describe the same build.
When coverage is the property under test, sweep the document and emit a
histogram of the failure REASONS — that histogram is what turns "many systems
refuse" into a ranked work list.

## A fixed point over spanners is a chain walk; one containment pass is the rule (2026-08-31)

`expandForSpanners` grows a measure range until every spanner overlapping it is
contained, re-scanning after each growth — a transitive closure over the
interval graph of spanners. The page splicer then wrapped that in a second loop
that rounded out to line boundaries and re-expanded, feeding newly-added
CONTEXT lines' spanners back in. Result on the sonata: `window too many lines`
was the single biggest splice refusal, firing even on edits that replaced ONE
line.

Nothing pathological was in the document. It holds **926 spanners, 922 of them
slurs, none longer than 3 measures, and not one crossing more than a single
line boundary** — but ordinary legato phrasing puts each slur's end on the
downbeat where the next begins, so the closure hands off from slur to slur.
One seed walked **17 slurs deep, 24 measures, 6 lines**, entirely through lines
nobody was re-rendering.

The correct rule (Max): **a spanner with one end inside the replaced set needs
the window to cover its other end.** That is one containment pass, not a fixed
point — a spanner lying wholly outside the replaced set cannot change how those
lines draw, and one dangling out of a *context* line is harmless because
context lines are only measured for per-measure x/width. Measured over all 446
measures: replaced set max 5 → 2 lines, window max 14 → 6, and the 52 seeds
that blew `MAX_WINDOW_LINES` became 0. Both caps stopped binding.

The general trap: **a transitive closure is the right tool for "must be whole",
and the wrong tool for "must be visible".** Ask what the range is FOR at each
step; here the replaced set and the window wanted different closures, and
sharing one iteration conflated them. Truncating a spanner at the window edge
(anchoring it to the synthetic leader/trailer) remains the answer for a
genuinely document-long spanner — the sonata has none, so it stays unbuilt.

## Mount-on-demand without eviction is an accumulator, and it leaks into edit latency (2026-08-31)

Page-view virtualization mounted pages lazily and never un-mounted them:
`mountPage` only added to `pageVirt.mounted`, and the only thing that removed
pages was a full render rebuilding the grid. So the mounted set was monotonic
between full renders and converged on "every page you have visited" — 2 → 9
across a sweep, 30 under the battery's `mountAll`. Because every `getBBox` in a
splice flushes layout across all mounted pages (the A6 finding: ~400 ms per
splice at 30 pages vs ~245 ms at 2–6, +260 % from 1 page to 37), the accumulator
was a slow leak in edit latency that got worse the longer you worked.

The perverse part: **improving the splice hit rate made it worse**, because full
renders were the only thing collecting the garbage. A cache with no eviction
policy plus a change that reduces cache flushes equals unbounded growth.

Three things worth carrying forward:

- **Give a lazily-populated set an eviction rule at the same time you give it a
  population rule.** The mount band and the evict band must differ (here: one
  viewport vs two) or the boundary churns, and a re-mount costs as much as the
  original mount (~138 ms).
- **Match the eviction band to whatever else mounts.** The IntersectionObserver
  arms at `rootMargin: 100%`; evicting inside that band would have the observer
  and the policy fighting each other every scroll.
- **Un-mounting is only safe if a placeholder is exactly the size of the page it
  replaces.** Ours was 2 px short until the same day, so eviction would have
  shifted the document under the reader — the identical defect that pass had
  just fixed. A reversible representation has to be *dimensionally* reversible.

And the estimate lesson: the B5 note said a mount costs "~50 ms"; measured, it
is ~138 ms — `mountPage` is a `renderToSVG` *plus* the entire per-page post pass
(crisp pinning, barline and right-edge snapping, notehead reordering, HEJI
injection, theme tagging, header/footer, section headers, volta styling,
`snapSystems`). An estimate written next to an unimplemented item is a guess;
re-measure it the moment it becomes load-bearing.

## A sub-document cannot know about the context that generated its edges (2026-08-31)

The splice's last remaining large refusal class was a context line whose measure
widths differed from live by 43–347 units, always with `dRelX=0.0` — same
positions, different width. The cause: Verovio draws an **end-of-line courtesy
signature** because of the line that FOLLOWS, and a windowed sub-document does
not contain that line, so it renders the boundary without a courtesy the live
page has. The window must include the line that *generates* the artifact, not
merely the line the artifact appears on.

This is the same shape as two artifacts the window already handled — the
score-start treatment (absorbed by a synthetic leader) and the end-of-score
final barline (absorbed by a synthetic trailer). The general rule: **a windowed
re-render must contain every element whose PRESENCE changes how the window's own
edges draw, which is not the same set as the elements that appear inside it.**

Two process notes. The design doc had recorded this item as "a boundary MOVING
next to a clef/key change, fixed by re-splicing k−1" — but every measured
refusal had `refillLines: 0`, i.e. no boundary moved at all. A plausible
mechanism written down before it was measured sat unchallenged for a day and
pointed at the wrong fix. And correlating before implementing (`cb-courtesy.js`:
does a signature change begin the line just beyond the window?) explained 9 of
11 refusals up front, which is what made the fix a three-line change instead of
a search.

## A boundary-condition fixture must be run against the UNFIXED build (2026-08-31)

The first version of the B3 fixture put a key change at a line start and edited
the line directly before it. It passed — on both code states. The reason is
exactly the subtlety the fix is about: editing the line *directly* before the
change makes the generating line the context line, which is already inside the
window, so the divergence never arises. Moving the edit one line further back
posed the real case, and the fixture then failed pre-fix with the expected
`dW=101.0`.

A fixture written from a description of a bug tests the description. Run it
against the code before the fix: if it still passes, it is not a regression guard, whatever its
name says.

## An intervention that reproduces the previous total to the unit has not done what it claims (2026-09-01)

Retargeting the coverage sweep was meant to convert 8 of 115 lines from
"performed a cursor move" into real deletions. It reported **exactly** the same
102/115 splices as before. Max's reaction — *"it's literally the same number,
which shows literally none of the newly real edits are being accepted. This is
suspicious"* — was the right instinct, and my first explanation of it ("the 8 all
refused") was wrong too.

The cause: the selector stopped at each voice's first in-line note. That note is
the earliest in DOCUMENT order, which was the WORST rank in the mid-line-first
ordering it was supposed to honor, and it falls in the line's first measure in
the common case. So the mid-line preference was dead code and **all 115** lines
were silently retargeted onto their first measure, not the 8 that needed it. Two
opposing effects — 8 lines gaining real edits, ~107 lines moving to a harder
target — canceled in the total. Fixing it gave 109/115.

Three transferable points:

- **A suspiciously stable aggregate is evidence, not reassurance.** Changing a
  sample and reproducing the statistic exactly means either nothing happened or
  two effects canceled; both need explaining before the number is quoted.
- **Report what changed per item, not just the summary.** A per-line diff of
  target measure between the two runs would have shown the retarget touching
  every row in one glance. The summary could not.
- **`break` on "the first match" is only correct when document order IS the
  preference order.** Here the preference was explicitly the reverse, so the
  early exit inverted it while looking like an optimization — and the comment
  next to it asserted the opposite of what it did.

A fourth point, learned by getting it wrong twice in a row. I explained the
88.7 % vs 94.8 % gap as "first-measure edits move boundaries" — checked
afterwards, `refillLines > 0` in **zero** of 115 rows in either run, so no
boundary moved anywhere and the mechanism I named does not exist. What the data
does support, measured directly per position (`cb-seedreach.js`): a line's FIRST
measure is an endpoint of a boundary-crossing slur or tie **47.4 %** of the time
against **0.9 %** for a middle measure (last measures: 49.1 % forward), so it
replaces 1.47 systems on average against 1.01. The splice replaces whole
systems, but HOW MANY comes from a MEASURE-level closure rounded to lines — the
replaced set is position-sensitive even though the window, seeded from the
replaced LINES, is not. And the hit-rate
gap itself is weak evidence — only 9 lines flip, one in the opposite direction,
and they cluster onto four or five shared causes (three of them the same
divergent context line). **A mechanism that explains the direction of an effect
is not thereby the cause of it, and a percentage-point gap computed from a
handful of clustered flips should be quoted as counts, not rates.**

**Epilogue (2026-09-01): the effect itself was not real.** Editing all 446
measures gives first 92.7 %, middle 91.5 %, last 92.6 % — position does not
change the outcome rate at all. The closure-reach difference IS real (47.4 % vs
0.9 %), so edge edits genuinely replace more systems (1.47 vs 1.01); that extra
system is simply almost always fine. So I proposed two mechanisms for a
difference that 115 clustered samples had manufactured, and the user's first
instinct — "more likely random variance based on the targets themselves" — was
correct before either mechanism was examined. **When someone challenges an
effect rather than its explanation, test the effect first; explaining a
difference presumes it exists.**

## A gate whose throw is caught is not a gate — `doReRender` swallowed every render error into the status bar (2026-09-01)

The page splicer's acceptance gate (`verifyAgainstReference`, under
`HKL_INDEX_CHECK`) full-renders the same pinned MEI offscreen and **throws** on
any divergence. It works: fed a real bug — a page-first system placed 650 units
too high — it produced
`[page-splice] page 1 system 0: staff top diverged from reference (1373.0 vs 730.0)`.

Nothing ever saw it. `doReRender` (main.ts) wrapped the whole render path in
`catch (e) { setStatus('render error: ' + e.message, 'error') }`, and
`setStatus` only writes `textContent` on a `<span>`. No console, so devtools
showed nothing and the composer-test suite — which fails on console errors —
could not see it either. The splice was recorded as `spliced`, the fixture's
seven non-visual invariants passed, and only the pixel comparison objected. Two
compounding factors: `pnpm test:composer` is `run.mjs full` with no
`HKL_INDEX_CHECK`, so the gate was usually off entirely; and when it WAS on, it
was silent. Every "verified against a full reference render" claim in
composer-page-splice-design.md rested on this.

Fixed by always `console.error`-ing in that catch and RE-THROWING under
`__HKL_INDEX_CHECK`, verified by reintroducing the bug and watching the suite
fail with the divergence text. The three user-action catches (save / MusicXML /
PDF export) keep their status messages — that is the right UX there — but they
now log too.

- **An error path that terminates in a UI string is a silence.** A status bar is
  for the user; it is not an error channel, and nothing automated reads it.
- **A gate is not verified by the fact that it exists.** Make it fail on purpose
  once. "The gate passed" and "the gate did not run" are indistinguishable from
  a green result — I asserted the former about a run where the latter was true.
- **An opt-in gate that the standard command does not set is off.** Check what
  the script actually runs before citing it.

## Two window recipes, and the large-document battery only exercises one (2026-09-01)

The page splicer builds its offscreen window differently depending on whether
the line-break owner has taken pagination: `paginationOwned()` uses the live
page options verbatim, and the unowned path adds a tall page so `'line'` cannot
paginate. That second branch also carried `header: 'none'` — which removed
Verovio's page-1 `pgHead` band (600 units on a titled document) from the window.
`verticalPlan` reads a page-FIRST system's position **absolutely** from the
window, so line 0 landed 650 units high and slid the whole page up underneath
its own title.

Two things kept it hidden. Line 0 is the ONLY line that can reach the page-first
branch in the unowned path — a mid-score window's first system is the synthetic
leader, so no real line is window-page-first — and line 0 was excluded by a
separate guard until the day this was found. And the sonata, which every
large-scale probe uses, has pagination OWNED, so `cb-splice-battery.js` and
`cb-sweep.js` cannot execute the unowned branch at all: both reported identical
numbers before and after the fix. The only documents that exercise it are the
small synthetic ones in composer-test.

This is the same lesson as "Verovio's system placement does not match the
rendered bbox" (2026-08-31), one path over: the owned branch had already learned
that suppressing the header hides a ~419-unit anchor band. A fix applied to one
of two parallel recipes is half a fix.

- **When a code path forks on a mode, ask which mode your battery is in.** A
  probe suite on one large document may never enter the other branch.
- **An absolute anchor read from a sub-render is only valid if the sub-render
  reproduces everything above it.** Any option that removes vertical furniture
  from a window invalidates every absolute reading taken from it.

## The first mismatch a comparator names is where drift became VISIBLE, not where it started (2026-09-01)

`profilesMatch` compares a window context line to its live counterpart measure
by measure and returns on the first x/width delta past `EPS`. Six divergent
lines on the sonata sat in the START HERE list for two sessions described by
that string alone — `m-5o3: dRelX=0.0 dW=347` — and every hypothesis built on it
was about the FIRST measure of the line. Wrong measure. A line is justified, so
whatever changes at its END (a courtesy signature that is or is not drawn)
redistributes across every measure, and the first measure is simply the first
place the redistribution exceeds 25 units. With the whole per-measure diff in
hand (`lastContextDiff`, `cb-ctxdiverge.js`) the last measure read
`dW=-956, census {keySig:[0,3], keyAccid:[0,9], meterSig:[0,3], clef:[0,1]}` —
the live page draws a courtesy key+meter+clef the window lacks — and the cause
took minutes.

The same census answered the positional cases too: `clefs [["E05C","E062",
"E062"],["E05C","E050","E062"]]` says "the window drew staff 2 in an F clef
where live has a G clef" without a screenshot.

- **A gate that reports one number is a detector, not a diagnostic.** On the
  refusal path — which is never hot — record the full comparison and a census of
  what was drawn. The cost is nothing; the alternative is guessing from a
  summary that points at the wrong place by construction.
- **Justified lines smear an edge defect across every measure.** Any width-only
  divergence with `dRelX=0.0` at the FIRST measure should be read as "something
  at either END of the line", never as "something about the first measure".

## A render-time pass that moves content across measures is a dependency the sig-diff cannot see (2026-09-01)

`relocateInitialClefs` draws a measure-initial clef at the END of the PREVIOUS
measure (the change glyph before the barline). So the RENDER of measure i−1
depends on the CONTENT of measure i — and the page splicer's changed run comes
from a per-measure content signature. Deleting the chord ahead of a mid-measure
clef in the sonata's last measure made the clef measure-initial; a full render
moved it onto the line above and re-justified that line by up to 329 units; the
sig-diff said only the last measure changed; the context check refused
("unchanged context that changed"), correctly, at the cost of a full render.

Two separate holes fell out of the same pass. The range serializer DROPS a
range-initial leading clef (its glyph belongs to the out-of-range predecessor)
but `runningScoreDefContext` stopped BEFORE the target measure, so the head kept
the OLD clef and the whole sub-render — context lines and the replaced line
alike — drew staff 2 in the wrong clef. Eleven units of ledger-line drift on a
context line is all that stopped one such window from being spliced in.

- **Every render-time pass that reads a neighbor is a hidden edge in the
  dependency graph.** When a splice is scoped by "which measures changed",
  enumerate the passes that make measure i's picture depend on measure i±1
  (relocated clefs; end-of-line courtesies; ties to the next measure) and
  widen the run for each.
- **A sub-document that drops an element must reproduce its EFFECT.** Dropping
  the clef without folding it into the head is the same bug as `header:'none'`
  hiding the anchor band: the window no longer reproduces the state the full
  render has at that point.
- **The context check is load-bearing for correctness, not only for fidelity.**
  It caught a wrong-clef window by a margin that could easily have been inside
  EPS. When a refusal looks like "small drift, tighten nothing", look for what
  the drift is a SYMPTOM of before touching the tolerance.

## Document order at a section boundary is `scoreDef > sb > measure` — a "previous sibling" check walks past it (2026-09-01)

`beginsSignatureChange` asked whether the measure beyond the window begins a
signature change by testing `previousElementSibling.localName === 'scoreDef'`.
Both the MusicXML importer and `setSectionHeaderAt` put the section break
BETWEEN the scoreDef and the measure, so at every movement boundary the check
saw an `<sb>` and said no — and it also scanned only the first staff, so a
piano right hand changing clef at a line start was invisible. Two of the six
remaining refusal signatures (dW 347 and 604) and part of a third (dW 49).

- **Walk siblings until a measure-bearing element, not one step.** Break
  elements (`sb`, `pb`) are inert for content but real for adjacency.
- **"The first staff" is never a proxy for "any staff"** in a check about what
  Verovio draws — it draws per staff.

## Prevailing state is a document-wide dependency; a per-measure signature diff cannot see it (2026-09-01)

An inline `<clef>` governs every following measure of its staff until the next
one. The page refill finds "what changed" by diffing per-measure serializations,
so inserting a clef marked ONE measure dirty; the splice re-engraved that line
and left every line after it in the old clef — a wrong render, not a refusal,
and invisible to every gate that looks only at the edited line. It surfaced
because a new fixture set a clef and then made a splice-verified edit under the
reference gate, which compares EVERY mounted system: lines 4 and 5 were 960
units shorter than the reference and drew a G clef where it drew an F.

Mid-piece key/meter changes never had this problem because they live in a
section-level `<scoreDef>`, and `computeInteriorSig` already derives on any
change to those. Inline clefs are the same kind of state stored in a different
place. Fixed by folding every layer clef (position + staff + attributes, not
id) into that signature, and by refusing a scroll splice whose run's clef SET
changed.

- **Ask of every element the sig-diff treats as local: what does it govern
  beyond its measure?** Clefs, key/meter changes, octave displacements — any
  "until further notice" state must route to the whole-document path.
- **The reference gate is the only gate that checks what the edit did NOT
  touch.** Keep it wide (every mounted system) and keep running the suite under
  `HKL_INDEX_CHECK=1` — the standard command does not set it.
- **A guard that compares the old and new run measure-by-measure breaks the
  moment the runs differ in length.** The first version of the scroll guard
  joined one separator per measure; a past-end append creates a measure, so an
  empty old run compared unequal to a one-measure new run with no clefs in
  either, and every measure-count-changing scroll edit full-rendered. Compare
  the SET (concatenated tags), never the per-measure shape.

## The cursor is "past flat[c]", and fixtures that place clefs by arithmetic get it wrong (2026-09-01)

`locateCursor` anchors on `flat[c]` and inserts AFTER it. So `setClefAtCursor(v,
getMeasureStartCursor(v, k))` puts the clef after the measure's FIRST chord, not
before it; `+1` lands after the second; and the cursor at the barline (past the
previous measure's last chord) stores the clef at the END of the previous
measure — which renders identically to a measure-initial clef (Verovio draws
both before the barline) but is a different model form, and the range
serializer's leading-clef path is only reachable through the importer's
measure-initial form. The only public-API route to that form is: set the clef
past the first chord, then delete that chord. Three fixtures were written on the
wrong arithmetic and reported "cannot pose the case" until a probe printed the
layer after each candidate cursor.

Also found in passing: a clef set on an EMPTY layer (only a placeholder space)
does not roundtrip — `<clef/><space/>` loads back as `<space/><clef/>`, which
would render the clef at the end of the measure. Not fixed.

- **When placing anything by cursor in a test, print the layer afterwards once.**
  The convention is documented, but "measure start" and "before the first
  chord" are different cursors under it.
- **A 50-measure fixture must declare `skipCursorTrace: true`.** The trace
  scrolls every stop into view; on a multi-page document that is minutes per
  fixture, and four such fixtures read as a hung suite.

## A geometry gate cannot see a same-width glyph swap — and a running context must not clear what it does not carry (2026-09-01)

Max's smoke test: any edit on the sonata's first line turned its cut-time
signature into "2/2"; remounting the page restored it. The window's range head
had lost `meter.sym`. `stampRunningCtx` wrote the running meter's symbol with
`if (sym) set; else remove` — unconditionally — and a range opening at measure
0 has an EMPTY running context (nothing precedes the target), so the head's own
`cut` was removed while its 2/2 stayed. Every mid-score window had the same
hole, hidden because the meter is only drawn on the discarded leader.

Nothing caught it because every gate we have compares GEOMETRY: per-measure
x/width and staff tops in the context check, `verifyAgainstReference`, and
`cb-startzone.js`. The cut-time glyph and the stacked "2/2" numerals differ by
a few units — inside `EPS` 25 — so a wrong glyph of the right width is invisible
to all of them, and no test document had a meter symbol to lose. The one thing
that DOES see it is the glyph census the refusal path now records
(`lastContextDiff`): `E08B` versus `E082 E082` in `g.meterSig`. Line 0 also
became spliceable only the day before, so the first render to expose the head
stamp to a visible meter was Max's.

- **A running context may only overwrite what it carries.** "No override seen"
  and "override with no symbol" are different states; collapsing them clears
  document truth. Guard every clear on the corresponding value being present.
- **Add a glyph-identity signal to the reference gate.** Geometry is necessary,
  not sufficient: clefs, key signatures and meter signatures can swap form at
  equal width. Codepoints per `g.clef`/`g.keySig`/`g.meterSig` per measure cost
  no layout flush and are exact.
- **Every test document is 4/4 without a symbol.** A fixture corpus with one
  shape of everything cannot catch a bug in the other shapes; when a feature has
  an attribute the corpus never sets, set it once somewhere.
- **"Nothing may change X on this path" needs its exceptions enumerated before
  it becomes a refusal.** Promoting the glyph check to the replaced lines
  ("a splice never changes a line's signatures — clef/key/meter edits derive")
  refused a legitimate splice within minutes: a relocated clef changes no clef
  yet redraws two lines' clef glyphs. The exemption (clef glyphs on clef-bearing
  lines) was cheap once named; the rule as first stated was one exemption short.
  Run the fixture set immediately after promoting any diagnostic to a gate.

## A fallback is not an invariant, and the replaced set is never a baseline (2026-09-01)

Two framing errors in one afternoon, caught by Max. First: mid-piece key and
meter changes had always derived, so when inline clefs turned out to leave
later lines stale I made them derive too, and then wrote "clef/key/meter edits
derive" as if it were a law of the system. It was a fallback with a date on it,
and each such fallback is an O(document) render the user did not ask for. The
correct model is that a signature change GOVERNS a range — to the next change
of the same kind on the same staff — and the edit path must be O(that range).
Second: on top of that "invariant" I compared the REPLACED lines' glyphs against
the pre-edit page, then exempted the case where the invariant failed. The
replaced set is by definition what Verovio was told to redraw; its post-edit
look is unknowable live, so any live comparison of it is a category error, and
the exemption was patching the error rather than the code.

- **When you find yourself writing "X always falls back to a full render",
  stop and ask what X actually governs.** The answer is a range; compute it.
- **Live gates compare only what the edit must leave unchanged.** Context lines,
  yes. Replaced lines, never — they belong to the reference gate, which compares
  them against a fresh full render under `HKL_INDEX_CHECK`.
- **An exemption bolted onto a new gate on its first run is a sign the gate's
  premise is wrong**, not that the world has an edge case.
- **The scroll splicer could not see a section-level scoreDef at all**, so a
  mid-piece key change in scroll view rendered nothing. A per-measure diff is
  blind to everything that lives between measures; enumerate those elements
  explicitly.
- **A refill that changes pagination full-renders WITHOUT consulting the page
  splicer and leaves no diagnostic** (`paginationHeld` false in
  `renderPageComposer`): `lastOutcome`/`lastSkipReason`/`lastDeriveReason` all
  keep their previous values. A fixture that read them after such a render saw
  the PREVIOUS render's "spliced" and passed the wrong assertion. Clear the
  splicer's diagnostics before an edit under test, and read
  `pb.lastRefillLines` + the line count when a verdict is missing. (A 4/4 → 2/4
  change halves every fill and merges lines — that is B2's class, so the meter
  fixture uses the width-neutral 4/4 → 2/2.)

## A verification that runs on every cache hit costs O(calls), and calls are O(edit range) (2026-09-01)

Under `HKL_INDEX_CHECK` the model re-enumerates `flatChildren` and re-checks
`allMeasures` on every cache hit — the right gate for the caching mechanism,
which was the risk when they were introduced. A one-note edit hits them a few
dozen times. A key change governing 17 lines hit them 4 751 and 25 121 times,
and the edit took 44 s in test mode against 1.2 s without the flag. Nothing was
wrong; the gate's cost model was written for small edits and never re-examined
when edits got large.

- **Verify a cache once per document version, not once per hit.** The
  guarantee is the same; the cost stops scaling with how often callers ask.
  (Done 2026-09-01: `measuresVerifiedVer` / `flatVerified` in the model. Sound
  because `ver` is drained from the MutationObserver at the top of the call —
  two hits at one version have zero records between them and read the same
  DOM.)
- **When a test-mode run is 30× slower than production, attribute it before
  reading it as a production problem** — the probe that wrapped the candidates
  found the answer in one run.

Second finding, same day: once-per-version took the key case from 45 s to 27 s,
not to ~2 s. `cb-checkcost.js` (wrap every flag-gated verifier with a timer, run
the edit flag-off then flag-on) attributed 24 of the remaining 25 s to ONE
`assertVoiceIndexConsistent` call: its per-stop helpers went through
`locateCursor`, which called the module-level `flatChildren` IMPLEMENTATION —
a fresh whole-document enumeration, 2.3 ms on the sonata — on every call, so
one cross-check of ~5 000 stops was 10 000 × O(document). `locateCursor` now
reads the model's cached stops (exact by the same MutationObserver; the cache
itself is verified on its first hit per version), and the cross-check is
0.8 s, of which 0.7 s is `getMeasureStartCursorUncached` (O(measure index) ×
447 measures — the known residual). Lesson: a cross-check "against the
original computation" inherits the original's cost model; when the original
was O(document) per query, calling it once per stop is O(document²). Check the
helpers a verifier calls, not only the verifier.

## Verovio's per-measure cost is the DRAW, and the first draw after a load carries the layout (2026-09-01)

Measuring the naturals window (`cb-naturalsalt.js`, 100 measures): `loadData`
64 ms, `renderToSVG` 335–453 ms. The design doc had framed the cost as
"`loadData` on one giant system" and hypothesized superlinear layout; pinned
lines cost the same. Two things follow for any Verovio timing here: (1) the
first `renderToSVG` after a `loadData` is 30–40% slower than a repeat on the
same data (460 vs 330 ms; 56 vs 43) — layout is lazy and lands in the first
draw, so a probe that times repeats under-reports production, which always
pays the first; (2) SVG string formatting is not where the draw time goes:
`svgFormatRaw` halves the bytes and cuts the DOM parse 36% but leaves
`renderToSVG` within noise. The lever on Verovio time is the number of measures
drawn, nothing else.

## A synthetic context element can be gate-only — check before pricing its removal (2026-09-01)

The splice window's leader (an mRest system absorbing score-start treatment)
looked like a cost worth cutting. `cb-windowalt.js` showed the replaced line
and the line below are geometrically identical without it (every measure
x/width, staff top, spacing, height: delta 0); only the context-ABOVE line
changes, i.e. the leader exists purely so the above-line gate can compare.
And leader + trailer together cost ~3 ms. Two lessons: a synthetic element's
job is either geometry or verification — establish which with a delta table
before assuming it is expensive — and measure its cost in isolation; the
earlier variant run had attributed 14 ms to them, which a second run showed to
be noise.

## Count forced layout flushes by timing the reads, not by counting calls (2026-09-01)

A6 had reduced `getBBox` calls 199 → 169 and measured no change, concluding
"flush-bound". `cb-splicecost.js` makes that operational: wrap every geometry
read with a timer and treat a call over 0.5 ms as a flush, recording its stack
frame. One steady-state edit has five flushes (naturals host 8 ms, first live
read 5.3, window-host profiles 3.5, post-surgery snap 4.5, overlay-height read
5.5 — the last is paint layout brought forward, not extra work) and ~230
sub-millisecond reads that cost nothing. The 5.3 ms live flush exists only
because the naturals host was attached to and removed from `<body>`, which
dirties the live page's layout — a host that is never attached (A7) removes
two flushes for one change. When a cost is "flush-bound", the design question
is which WRITES precede each expensive read, not how many reads there are.

## A bbox-based width includes whatever overhangs; the layout width is the staff-line span (2026-09-01)

Replacing the naturals window's `getBBox` reading with the staff-line path
extent was expected to be identical, and it was — except for a window's first
measure, whose bbox began 144 units left of its staff line because the
system-start brace/barline is drawn there. The old natural for measure 0
therefore included the brace, which Verovio does not count as measure width.
When a geometry read is defined by a bounding box, list what else can fall
inside that box before treating it as "the" width; and when replacing it,
prove equality over the whole document (`cb-naturalspath.js`), because the
exceptions will be structural (first/last of something), not random.

## A "could it differ?" trigger must key on the input that determines the value, not on things nearby (2026-09-01)

A7's first cut re-measured `sigW` whenever a naturals window contained a
scoreDef or an inline clef anywhere in its section — reasonable-sounding, and
on the sonata true for essentially every window (left-hand clef changes are
everywhere), so the cost the change was meant to remove stayed. The leading
clef+key is determined entirely by the folded head the range serializer writes
before `<section>`; keying the re-measure on that string is exact and fires
only when the leading context actually changes. When gating an expensive
recompute, find the exact input the value is a function of and compare THAT.

## Scoping work on an offscreen SVG host saves nothing while any read still forces its first layout (2026-09-01)

A8 cut the window host's post-processing from 20 measures to the 6 imported
ones and saved 6 ms of 30. The pass timings showed `snapBarlines` on ONE system
at ~22 ms: the first `getScreenCTM` on a freshly parsed page-sized host is that
host's initial layout, and every subsequent read is free. The cost of an
offscreen host is therefore roughly "one layout" regardless of how much of it
you touch — the only way to remove it is to read nothing that needs layout
(path data, `use` x/y, transforms; A7 did exactly this for the naturals
window). When timing DOM work on a host, look for the single expensive first
read before optimizing what follows it. Corollary for probes: wrap
`getScreenCTM` as well as `getBBox` — it forces layout just the same and the
first attribution pass missed it.

## A lazy snapshot is sound only while nothing can change what it snapshots — enumerate the change points, and assert (2026-09-01)

Making the history AFTER serialization lazy looked like a thunk. The hazard is
that the thunk serializes whatever the document IS when forced, so it must be
forced before ANY later document change: the next edit's BEFORE snapshot, an
undo/redo swap, a load. In Composer those are exactly `snapshotState` /
`snapshotStateReusing`, `restoreSnapshot*`, `replaceDocument` — every mutation
path goes through one of them first — plus an idle prefetch. Two design points
worth reusing: (1) put the materialization hooks in the OWNER of the state (the
model), not in the consumers, so a new mutation path inherits them; (2) assert
the invariant with the exact version the model already has (throw under the
test flag when the version moved), so the suite catches a path that bypasses
it. And the comparison that would have forced the thunk (no-op detection by
string equality) can be deferred to the moment the thunk is forced anyway,
with a retraction — the version test handles the common no-op cheaply and
exactly.

## An idle-sliced task that is finished synchronously must also be disarmed — its queued continuation will run (2026-09-01)

`finishAdoptionNow` completed a pending adoption walk on demand and cleared the
owner's task reference, but the task's `scheduleIdle(step)` callback was
already queued. It fired later, saw nothing left to walk, and re-committed the
task's stale result over a newer partition. Any "finish now" path for a sliced
background task has to do what cancellation does — mark the task so the
queued continuation returns — or the commit must verify the task is still the
current one (both are now in place). The symptom class is a state write from a
stack that has no business writing at that moment; the diagnostic that found it
in one reproduction was a setter trap on the field (`Object.defineProperty`
with a recording setter, installed by the fixture and removed after) — far
cheaper than reasoning about every writer, of which there were four and the
right one was the least likely.

## Fixture assertions are template literals — backslashes in injected JS are template escapes (2026-09-01)

Instrumenting a fixture assertion with a regex (`/\(?https?:\/\/…/`) produced
three "no detail" failures and no other signal: the assertion `expr` is a
backtick template literal, so `\(` and `\s` were consumed as template escapes
and the evaluated code was a syntax error. When injecting code into
`fixtures.mjs` assertions, avoid backslashes entirely (`String.fromCharCode(10)`
for a newline, plain string methods instead of regexes), and treat a sudden
"no detail" across every instrumented fixture as your own syntax error, not
a product failure.

## A visual-baseline mismatch of a few thousand pixels traced along glyph edges is a fractional device-pixel shift (2026-09-01)

`pageSystemSpliceEdit` differed from its baseline once in full-suite order:
5 450 pixels (0.09%), all inside one system's band, following notehead and
brace outlines; identical on re-run. Max read it as a sub-pixel shift of the
spliced system; the candidates are a non-static vertical plan applying a
fractional `dy` (staff lines are re-snapped, the brace is not inside a staff
group) or a fractional `dx` un-snapping host-frame barline snaps. The visual
check now appends `window.__visualDiag` (the plan's static flag and each
replaced system's applied translate in user units and device px, recorded by
the fixture) to a mismatch's detail, so the next occurrence explains itself.
Pixel-diff a mismatch before reasoning about it: byte size and sha1 tell you
nothing; a highlighted diff and its row histogram told the whole story.

## Replace a layout-dependent read with a text read by proving BOTH sides equivalent on every real case, not by reasoning about one (2026-09-02)

A11 swapped `getBBox` geometry for staff-line path geometry in the page
splicer. The reasoning ("a measure's bbox starts at its staff line") was
wrong in two systematic ways — spanners overhanging into neighbors, and the
brace on system-first measures — and it did not matter, because the context
gate compares window against live and both carried the same pollution. That
is exactly the kind of fact you only learn by measuring: the proof probe
computed BOTH readings on BOTH sides for 117 real splices across every sonata
line and reported the gate verdicts, the staff tops and the placement dx/dy
under each basis side by side. Identical everywhere (Δ 0; the only nonzero
delta, ≤ 3 units, was the live right-edge snap, seen by both readings because
the snap rewrites the path). The method generalizes: when changing what a
verification gate measures, run the old and new measurements together over
the whole corpus and diff the VERDICTS, not just the values — and keep the
probe, because the next change to what the snaps rewrite needs it again.

## The cost of an offscreen SVG host is its first layout; the way out is to read only text (2026-09-02)

Three steps taught this in order: A7 (naturals window: read staff-line spans
from a never-attached parse), A8 (scoping the passes on an attached host saved
6 of 30 ms because the first `getScreenCTM` still laid the whole host out),
A11 (the splice window itself never attached; the imported systems are
post-processed in the live page, sharing the one layout the post-surgery snap
needs). Rule: an offscreen host that anything measures costs one full layout
regardless of how much of it you touch; a `DOMParser` document that nothing
measures costs a parse. Design the reads first, then decide whether the host
needs to exist at all.

## A diff hunk with an EMPTY side is not an unchanged partition — two representation traps in one hour (2026-09-02)

B2 turned the page splicer's replaced set into a line hunk: prefix/suffix diff of
old vs new start ids, `(pre, suf)`, then union with the changed run. Two bugs
came straight out of the representation, both caught by the suite in one run:

- **Identical partitions read as "no suffix".** With `suf` clamped by
  `min(N, M) − pre`, an unchanged partition (pre = N = M) gives `suf = 0`, which
  is the same value as "the whole tail changed". Unioning the changed run then
  extended the replaced set to the END of the document: seven fixtures failed in
  seven different-looking ways (`run overshoots the reset`, `courtesyExt=0`,
  `dyFollow 0`, a "full render" verdict, two visual diffs) that were one bug.
- **An empty NEW side taken as "unchanged".** A whole deleted line leaves the
  new side empty (`a > bNew`) while the old side still holds the vanished line.
  Testing "unchanged" as `a > bNew` skipped the boundary rule and imported the
  successor line without removing its old system — the reference gate caught it
  as `rendered partition diverged`.

Rule: hold the hunk as explicit bounds on BOTH sides, test "unchanged" as
`N === M && pre === N`, and remember the old side is non-empty whenever the
partition changed at all (the line above a moved boundary joins the hunk). When
several fixtures fail at once in unrelated-looking ways after one change to a
shared computation, suspect the computation's degenerate case before any of the
symptoms.

## Carrying pagination by start ID moved a remnant line onto the previous page (2026-09-02)

The page carry in `tryRefill` kept a page's start ID while it still began a
line, else jumped to the next surviving old START. Delete only the first
measure of a page-start line and the id vanishes while the line survives (its
start moves to the next member): the carry skipped the remnant and the page
began one line later — the remnant landed on the PREVIOUS page, a pagination
change no edit asked for, and one that can overflow that page. Pages are runs of
LINES; carry them by line index through the membership carry and the repair
loop (`repartition` now returns both), and a surviving line can never change
page because of an edit. Only a page whose every line vanished collapses.

## Verovio warns about lines the legality band admits (2026-09-02)

`[Warning] Justification is highly compressed (ratio smaller than 0.8: …)` plus
three follow-up lines (`System full width`, `Non-justifiable width`, `Drawing
justifiable width`) is Verovio's `console.warn` on any render — window or live —
of a system it compresses below 0.8. Our legality band (`FIT_MAX 1.45`) admits
lines Verovio draws at ~0.69–0.73, so composing at the end of a score sits in
the warning zone one measure at a time, and a whole-note-per-measure fixture
sits there permanently. It is not an error and not a splice defect: the band
was set to contain the castoff's own envelope by OUR naturals model, whose
fill runs above Verovio's ratio on dense measures and below it on sparse ones.
The suite's console capture allowlists exactly this family
(`test/composer-test/lib/console-capture.mjs`); a fixture that hooks
`console.warn` itself must skip `^\[Warning\]` too, or it fails on the same
notice the runner already lets through. Whether the band should shrink is a D2
question for Max (design doc → Open work).

## Scripting a whole-measure deletion: switch the voice, and drift — never re-anchor (2026-09-02)

Three model facts bit the sonata battery's `delete-whole-line` edit in a row.
`setCursor(c, v)` moves voice v's cursor but `deleteAtCursor` acts on the
CURRENT voice — without `setVoice(v)` first, the voice-2 deletes landed in
voice 1 at voice-2 indices (the edit "succeeded", the document was wrong, and
every gate stayed green because the result was still self-consistent). A
deleted note is replaced by a `space` placeholder, so a "content count" never
moves. And a delete whose target is a placeholder is a skip-left by design, so
a cursor re-anchored at the measure's start or end stalls on the first
placeholder it meets. What works: per voice, park the cursor past the
measure's last stop and backspace WITHOUT re-anchoring until the cursor's
measure index drops below the target; once every voice has drifted through,
one delete at the (now empty) wrapper drops the measure. Verified over two
sonata lines (446 → 436 measures). The battery asserts `allEditsApplied` for
exactly this reason — an edit that silently did not apply reads as a passing
splice.

## A post-mount injection that grows a page's viewBox makes every later `pinExactScale` a 90 px jump — and header pages have been drawn 3 % small (2026-09-02)

Found by re-reading `cb-sweep.js`'s viewport counters after B2 (they had been
0/0 on 2026-08-31 and nobody had read them since): `pageBoxChanged 3`,
`scrollHeightChanged 6`, next-page anchor moved 90 px on exactly the sonata's
three movement-start lines. Mechanism, in order: `finishPageMount` runs
`pinExactScale` (root svg box = viewBox × device scale), THEN
`injectSectionHeaders` grows the inner viewBox by the 900-unit reserve. The
injector's own root-height update targets the inner `svg.definition-scale`,
which has no height attribute, so it has never run — a header page mounts with
a 28840-unit viewBox in a 2794 px box, i.e. drawn ~3 % smaller than its
neighbors (uniform `meet` scaling, slight horizontal inset), invisible to every
gate because they all compare user units. Since A8 (2026-09-01) moved
post-processing onto the LIVE page, the first splice on such a page re-ran
`pinExactScale`, which now saw the grown viewBox and resized the page by the
reserve: +90 px, every page below shifted, exactly the class of drift Max called
out on 2026-08-31.

Resolution (same day, Max): the growth itself was the hack. The paper is fixed
and the scale pinned at the box; a header is a component with a reserved height
in the page's budget, so the injector no longer touches the viewBox and a page
that no longer fits below its headers overflows into B2's cascade (decisions.md
2026-09-02, "Section headers are page budget"). The interim `data-hkl-vb-base`
stabilizer was reverted — and, it turned out, had never been served (see the
`packages/` dev-server lesson below). Two rules: read a gate's EVERY counter after a change,
not just the headline; and a post-mount injection must leave whatever a
later pass recomputes from either reproducible or recorded.

## The running dev server does not pick up edits under `packages/` (2026-09-02)

An afternoon of gates — scenarios, the full suite, the sweep — ran against a
`render-presets.ts` transform twelve hours older than the edit under test, and
the "fix" they were verifying was never in the page. The composer app's Vite
resolves `@hkl/notation` through the workspace symlink to `/@fs/…/packages/
notation/src/…` — outside the app root — and did not invalidate that module
when the file changed; `curl` of the file's other URL showed the new text,
which made the staleness invisible. Edits under `apps/composer/src` reload
fine. Rules: after editing anything under `packages/`, the dev server must be
restarted (ask Max) before any browser-based verification counts; and when a
change has no effect, read what the page actually loaded —
`performance.getEntriesByType('resource')` for the module URL, then `fetch` it
and grep for the change — before theorizing about the code.

## An inventory of a component's jobs must be checked against the code that READS it, not the comment above it (2026-09-02)

The design doc priced the splice window's context lines as "the live fidelity
test plus the courtesy the following line generates" (~60 ms of Verovio) and
framed shrinking the window as a gate question. `verticalPlan` reads the
window's L−1 and L+1 as the two ends of the spacing chain — geometry, not
verification — and the 2026-08-30 entry had said so; two later summaries
dropped the third job and the doc's START HERE inherited the loss. The
correction came from reading the consumer (`verticalPlan`, `dyFollow`) rather
than the producer's comment. Rule: before pricing the removal of anything a
splice renders, list every reader of it in the code and name each reader's
purpose; a comment that enumerates purposes is a claim, not the inventory.
Corollary from the same afternoon: the leader/trailer delta-table method
(`cb-windowalt.js`) answers "is this element geometry or verification" for a
SYNTHETIC element; for a REAL line the same table would have shown the
replaced system's staff top moving without the context line — run it before
believing an element is gate-only.

## A multi-page window's SVGs are one DOMParser document PER PAGE; ids do not compare across runs (2026-09-02)

Two probe faults found while proving the courtesy stub, both silent:
- Concatenating `renderToSVG(1) + renderToSVG(2)` into one string and parsing
  it with `DOMParser('image/svg+xml')` is not XML (two roots); the parser
  returns a document that still answers `querySelectorAll('g.system')` — with
  only the FIRST page's systems. 98 of 107 sonata windows are two or three
  pages, so the first proof run compared truncated system lists on both builds
  and looked clean. Parse each page separately (`spliceDom` already does).
- Measure ids are `m-<seq>-<rand>`: the suffix is regenerated on every import,
  so a hash of the window MEI, or any id equality, is meaningless across two
  runs of the same probe. Compare by position, or by the id's stable prefix.
Both are the kind of fault that makes a "delta 0.0" table lie in the direction
of agreement; a proof probe's first run should include one case that MUST
differ (here: the extension line present on one build, absent on the other)
and fail if it does not.

## A calibrated constant you cannot derive is a component you have not named (2026-09-02)

Calibrating Composer's page-placement rule against Verovio's pages left one
number with no derivation: every page's first system sat 5.25 units below
where `max(above, F)` put it, on all 29 header-less-looking pages, exactly. It
went in as `C0` and the first owned build crowded every score title — because
the 5.25 units were Verovio's autogenerated page-number header (bottom at 255
units + a 2-unit `bottomMarginHeader` = 415 ≈ 420), and page 1's header is the
title, taller. The constant was a component (the page header) measured on
pages where it happened to have one height. Rule: when a fit needs an
unexplained constant, look for the element whose size it is before shipping
the number; `cb-pghead.js`-style, list the page-margin group's non-system
children and their bboxes. Corollary: Max found it in the screenshots in
seconds ("anywhere there is a score title") — the two-images rule earned its
keep again.

## Verovio's paper frame is the INNER svg's viewBox; the outer one is in tenths (2026-09-02)

A Verovio page is `<svg viewBox="0 0 2159 2794"><svg class="definition-scale"
viewBox="0 0 21590 27940"><g class="page-margin" transform="translate(1400,
1400)">…`. Everything inside the margin group — staff lines, transforms,
extents — is in the inner frame. `pageEl.querySelector('svg')` returns the
OUTER one; reading its viewBox height as the paper bottom made the predicted
fold ten times too small and every page "overflowed" at its first system. Use
`margin.closest('svg')` for any frame arithmetic, and keep the measured fold
cross-check under the flag — it is what caught this in the first fixture run.

## Verovio's commented-out code is a drift hazard for anything that models its layout (2026-09-02)

Composer's placement rule restates Verovio 6.3's page stacking (`max(below,
F) + G + max(above, F)`, F = 6 units, G = 4). Reading `AlignSystemsFunctor::
VisitSystem` for it turned up the overflow-aware inter-system variant PRESENT
in the source and commented out — one uncomment away from every gap on every
page changing under a Verovio upgrade. A model of a library's layout must
record which branch of the source it restates (decisions.md "Composer owns
height" does), and any Verovio upgrade must re-run the calibration probe
(`cb-placement.js` on both builds) before the rule is trusted again. More
generally: when modeling behavior from a library's source, note the
commented-out alternatives next to the constants they would change — they are
the most likely future diff.

## A fixture that returns "no detail" has a SyntaxError, not a missing detail (2026-09-02)

The composer-test runner evaluates an assertion as `JSON.stringify(await
Promise.resolve(<expr>))` inside an in-page try/catch. A parse error in
`<expr>` never reaches that catch — the wrapper itself fails to parse — so
`Runtime.evaluate` returns an error OBJECT, which the runner used to stringify
and report as `no detail`. Two fixtures showed it after a scripted edit wrote
`'page 2\'s'` where the template literal needed `'page 2\\'s'`; the raw
value only came out through `inspect.mjs`, which printed the SyntaxError.
`lib/cdp.mjs` now returns `exceptionDetails` as `__error`, so the failure names
itself. Rules: "no detail" from an assertion is a broken expression, look at
the last edit to it first; and when a script writes fixture code into
`fixtures.mjs`, use raw strings — every backslash in the `expr` template
literal must arrive doubled.

## The universal invariants mount every page — a fixture about placeholders must unmount first (2026-09-02)

The cursor trace and the other universal invariants run BEFORE
`FIXTURE_ASSERTIONS`, and the cursor walk calls `ensureMeasureMounted` on every
position, so by the time an assertion runs the whole document is mounted and
the extents job (armed at render time) has usually finished in the RAF waits
between invariants. `pageExtentsJobScrollDuring` first read "page 3 is not a
placeholder (pending: [])" and "extents job not armed" for exactly this
reason. A fixture about unmounted pages or an in-flight idle job must build
its own state: disconnect the IntersectionObserver, `unmountPage` what it
needs pending, clear the store it is testing, re-place the mounted pages and
arm the job itself — then assert.

## Adding a section header is a DERIVE, not a splice — spill a page with content edits (2026-09-02)

`setSectionHeaderAt` changes the user-break signature (`computeUserBreakSig`),
so `tryRefill` bails with `user breaks changed` and the render derives.
`pageSectionHeaderOverflow` never asserted a splice, which is why nobody
noticed; `pageCascadeArithmeticPastMount` did and got `noop`/`derive`. To make
a page spill inside a splice, grow its systems with content edits (the
c0..g7 chord of `pageSystemSpliceCascadeOverflow`), not with headers.

## A signature that encodes POSITION cannot answer a question about IDENTITY (2026-09-02)

`computeUserBreakSig` guarded the refill against user-break changes by walking
the section stream and recording each `sb`/`pb` as a running MEASURE COUNT plus
its tag, giving strings like `230sb`. The question it exists to answer is "did
the user's break structure change", which is about WHICH MEASURES start lines.
Encoding it by count aliased position onto identity: inserting a blank measure
anywhere above a break shifted every later count, so Ctrl+M insert-measure
tripped the guard and derived. On the sonata that was 2.8 s for an edit whose
break structure had not changed at all, and it went unnoticed because no gate
asserted that a command splices. Now keyed on the `xml:id` of the measure each
break precedes, which is invariant under insertions elsewhere and still changes
when a break is added, removed or moved. Rule: when a signature guards a
STRUCTURAL question, key it on the identities the structure is made of, never
on ordinals; an ordinal signature reports every edit above it as a change.

## O(spanners × measures) attribute queries: the third instance of one shape (2026-09-02)

`insertMeasureAt` found the measure of each slur endpoint with
`measures.findIndex((m) => m.querySelector('[*|id="..."]'))`. On the sonata,
922 slurs over 446 measures came to 432 154 `querySelector` calls, 406 ms of a
523 ms mutation, and it was most of why inserting a blank measure cost about
four times a note edit. One pass that maps the wanted ids to measure indices
took it to 450 queries and 57 ms.

This is the same defect as `expandForSpanners`' growth loop, which re-queried
every measure's subtree on each iteration and accounted for the bulk of ~32 000
DOM queries per keystroke, and as the naturals `sigW` measurement before it was
made conditional. The shape to watch for: a per-element lookup written as a
`find`/`findIndex` over a container list with a query in the predicate. It
reads as O(n) and is O(n × m). Whenever the answer is "which measure holds this
id", build the id map once. `cb-splicecost.js` counts `querySelector` and
`querySelectorAll` per phase, so this shape is one probe run away from being
visible; a mutation phase with six-figure query counts is the tell.

## "Localized edit" has two halves: what must RE-FLOW and what must RE-DRAW (2026-09-02)

The page refill computed ONE changed run and used it for both the partition
repair (with its naturals width measurement) and the splice's replaced set.
Those answer different questions. Inserting a measure renumbers every measure
to the end of its section, and measure numbers ARE rendered, so all of those
lines must be redrawn — but a number is an overlay label above the staff, so
none of their widths or fills move and the partition cannot change. Conflating
the two spent 675 ms measuring 134 naturals that could not have differed.
Whenever an edit's dirty set looks too wide, ask which half each member belongs
to before trying to shrink it: the answer here was not "dirty fewer measures"
(they really did change) but "re-flow fewer than you re-draw".

## Work proportional to the DOCUMENT hiding inside work proportional to the EDIT (2026-09-02)

Page view mounts a handful of pages, and every deferral mechanism for the rest
existed — stale pages, lazy mount, the cascade's arithmetic steps. The splice
still computed its replaced set in line space over the whole document and then
called `ensurePageMounted` on every page that set touched, drawing eight
off-screen pages (834 ms) so one window could re-engrave 146 measures (650 ms),
on the keystroke. It was written when a missing page meant a refusal and a full
render, so mounting at ~50 ms was strictly better; when the splice learned to
do partial work the tradeoff inverted and nothing revisited the call site.
Rule: an eager fetch justified by "the alternative is the slow path" must be
re-examined every time the slow path changes. And when a latency number scales
with the document rather than the edit, look for a call that materializes
something off-screen before assuming the algorithm is wrong.


## Two hand-maintained lists that must agree WILL drift — derive one from the other (2026-09-03)

`render/splice.ts` held `SPANNER_NAMES`, the set of MEI control events the
window-expansion pass understands. `model/index.ts` held
`CONTROL_EVENT_NAMES`, the set the model understands. The second was a
superset, and nothing checked. `tempo` was in the model's list and not the
window's — and a GRADUAL tempo (accel./rit.) carries `@tstamp2`, so it spans
measures exactly like a hairpin. The window vocabulary is now DERIVED from the
model's set, which makes the drift unrepresentable rather than merely fixed.
Point events (fermata, artic, breath, reh, caesura, the ornaments) come along
and cost nothing: they resolve to one measure and can never grow a window.
Rule: when a second list exists because the first "has extra entries we don't
need", derive and let the extras be inert — the review that keeps two lists in
step does not happen.

## Prove a suspected gap is a real DEFECT before reporting it as one (2026-09-03)

Finding `tempo` missing from the window vocabulary, the obvious inference was
the 2026-08-30 wedge defect: window fails to reach `@tstamp2`, Verovio warns
and drops the mark, the splice transplants the loss. It reads as certain and it
was wrong — `cb-spangaps.js` probe A shows Verovio draws no extension line for
a gradual tempo, so the host measure renders identically whether or not the
`@tstamp2` target is in range, and a short window lost nothing. The sibling gap
found the same way WAS live: `@tie="m"` (the medial note of a 3+-note chain)
set neither tie edge, and probe B shows the medial measure rendered alone draws
no tie where the full render draws one. Same investigation, same shape of
argument, opposite verdicts. Rule: a coverage hole in a list is a hypothesis
about rendering, not an observation of it. Render both sides and diff before
writing "this drops the spanner" anywhere.

## A censusing gate must count what a system draws OUTSIDE its measures (2026-09-03)

The reference gate gained a per-measure glyph-class census so an equal-width
content loss (a dropped slur segment, a missing articulation) could not pass a
geometry-only comparison. Per-measure alone would have missed the very defect
it was built for: Verovio draws the CONTINUATION segment of a spanner that
crosses a system break as a direct child of `g.system`, outside every
`g.measure` — 4 slurs and 9 ties on the sonata's mounted pages. A too-small
window drops exactly those. The census is therefore per-measure PLUS a
per-system residue, and `pb`/`sb` are excluded because `injectPins` upgrades a
page start's `<sb>` to `<pb>` in the render copy, so the two sides
legitimately disagree on that one class. That exclusion was measured, not
assumed: before it, it was the ONLY divergence reported across all 377
fixtures, which is also what says the census is tight rather than noisy.

## A fallback that refuses for the WRONG reason hides real defects behind a green suite (2026-09-03)

The page splice compared the edited line's neighbors against the mounted page
and refused when they diverged. Removing it (Phase 3) immediately surfaced two
pre-existing defects the reference gate had never been able to see, because on
those documents the splice always refused and fell back to a full render — so
the gate, which only runs after a splice LANDS, never ran: the splice window
and the gate's own reference were built with different Verovio options than the
pages were painted with, and last-system justification was governed by
Verovio's 0.8 default rather than by our `MIN_FILL`. Neither had a failing
test. Rule: a fallback whose trigger is broader than its stated purpose is not
a safety net, it is a mask — and the tests that pass because of it are not
evidence. Ask what a guard is preventing you from OBSERVING, not just what it
is preventing.

## Identical output hashes across two option values do not exonerate the option (2026-09-03)

Three visual baselines changed. Their diff hashes were byte-identical between a
run at `minLastJustification: 0` and one at `0.65`, and the conclusion drawn —
"justification is ruled out for all three" — was wrong for one of them. Before
either run the option was unset, i.e. Verovio's default 0.8, and a final line
whose fill sits in [0.65, 0.8) justifies at both 0 and 0.65 while staying
unjustified at 0.8. Identical hashes at two values are exactly what that looks
like. Comparing two candidate values says nothing about the value that was
actually in effect. Rule: A/B against the state you are replacing, not between
two states you are choosing among — reverting the suspected change and
re-running is one command and it settles what inference cannot.

## When a gate fires on your change, measure the quantity's EXISTING distribution first (2026-09-03)

The page-splice reference gate threw on one position out of 115 after the Phase 3
window change, and an hour went into "what did I break". The first move should
have been one census run over the UNCHANGED build asking "how exact is the
splice normally?" — which, when finally run, showed 328 of 338 (edit, page)
pairs deviating on BOTH code states, a median around 9 units, and the
pre-change build worse at the extreme (76.3 units against 57.6). The change had
not introduced anything; it relocated which page carried the outlier. A gate
firing tells you a threshold was crossed, not who crossed it, and the cheapest
way to find out is always the baseline, never the mechanism. Establish the
before-distribution of the exact quantity the gate measures before forming a
single hypothesis about your own diff.

## A tolerance gate cannot certify exactness — know what your instrument can say (2026-09-03)

`verifyAgainstReference` compares placed staff tops with `TOL = 30` units. That
gate can report exactly one thing: "nothing exceeded 30." It was read, for a
long stretch, as "the spliced page equals a full re-engrave" — and separately a
throw was read as "this edit changed something". Neither is a statement the
instrument can make: "exact" and "29 units off on every system of every page"
are identical to it, and they turned out to be the difference between the
contract holding and the contract never having held. Two structural blind spots
compounded it: the tolerance itself, and the fact that the gate verifies only
`touchedPages`, so whether a large deviation is even LOOKED at depends on which
pages an edit happened to touch — which is why one build looked clean and
another did not while their deviation distributions were identical. Before
citing a check as evidence, state what it can distinguish; if the question is
about magnitude or distribution, a pass/fail threshold is the wrong tool no
matter how it is squinted at.

## In an A/B, the control must cover the same population as the treatment (2026-09-03)

The treatment was swept over all four chunks of the document (115 edits); the
control was run over one chunk (28 edits), came back clean, and was reported as
"this is new with the change". The control build's own outlier lived at lines
83-87, in a chunk that was never run. Partial controls do not produce weaker
conclusions, they produce confidently wrong ones — the missing 75 % is exactly
where the counter-evidence was sitting. Sample the control over the same range,
the same positions and the same conditions as the treatment, or do not claim an
attribution at all.

## A measurement harness is unvalidated code — prove it on a known case first (2026-09-03)

Diagnosing the above produced three bespoke screenshot harnesses and every one
was wrong in a way that published a confident false claim: a synthetic panel
whose page height was derived arithmetically from two panel offsets (a constant
misalignment that reported "13.8 % of the page differs, whole page shifted"); a
capture that set `container.scrollTop = 0` and so photographed page 1 while
claiming to show page 28; and a capture taken after the sweep's restore had
already run, so both images were of the restored document rather than the
diverging state. A fourth error compared measured absolute tops against
`placeFor` output, which lives in a different coordinate origin, and reported a
constant 1395-unit "drift". The project already had a working capture-and-diff
path; the correct comparison needed no cropping or alignment at all — capture
the spliced state, force a full re-engrave, capture again, same container and
same code path. Rule: new measurement code earns trust by reproducing something
already known before it is allowed to report something new, and existing
verification tooling is preferred over anything invented mid-investigation.

## "Minor, triage it separately" is not available before the cause is known (2026-09-03)

A ~1.6 px placement deviation was twice proposed for deferral — once as
"negligible, 0.03 staff spaces", once as "log it and close the phase" — before
anyone understood it. Max: *"This is a minor divergence and the effect is
minimal, but it is a canary... Reseed is the safety valve in case something
changed for a good reason. That may be what we end up doing here, but not
before the reason is established."* Deferral and baseline reseeds are for
changes whose cause is understood and accepted; reaching for them to turn a red
gate green is precisely how a systemic defect survives — in this case one where
the splice had never satisfied its own correctness contract and no test could
say so. The size of a symptom is not evidence about the size of its cause.

## A correction computed against the SCREEN is not a property of the music (2026-09-03)

Composer's staff crisping asked "what nudge puts this staff line on the device
grid?" — a question whose answer depends on where the render happens to sit. A
system engraved in a splice window sits at a different raw `y` than the same
system in a full page render (measured: `lineY` 6255 vs 6812, different
residues mod the pixel grid), so the two computed different corrections for
identical music. The correction then landed in `staffTop`, `measureExtents`
folded it into `above`, and placement — which consumes `above` — put the system
a whole pixel off. The fix was to make the correction relative to the system's
own first staff row, which is intra-system geometry and therefore identical in
any render, and to let the system's placement carry the screen-dependent phase.
Rule: anything a layout DECISION consumes must be a function of the content,
not of where the content was drawn. If a measured input carries the render's
origin, every decision downstream of it inherits that origin.

## "Displaced but still crisp" is the signature of a snap that is not canonical (2026-09-03)

Whole systems on page 4 sat one to two device pixels from where a full
re-engrave put them — every element in them visibly displaced — while an audit
of all 150 staves found ZERO off the pixel grid. Both facts were true: each
staff had been snapped, but the two renders had snapped to DIFFERENT grid
points, because "nudge to the nearest grid line from wherever you are" is not a
canonical function. It admits many valid answers, and independent renders pick
different ones. Max, on seeing the diff: *"the problem is that this means one
of the staves is not being snapped to the grid... am I wrong?"* — the right
instinct, and the reason the search moved from placement arithmetic to the snap
itself. Rule: a snap must be a pure function of the thing being snapped, not of
its current position; and "everything is on the grid" does not imply "everything
is on the SAME grid point".

## Optimizing the diagnostic instead of the deliverable (2026-09-03)

Several hours went into driving one census number — `placeFor(reference)` vs
`placeFor(live)` — up and down by ±10 with changes whose only justification was
that the number moved. That census re-derives where systems WOULD go from the
live page's extents; it is a useful diagnostic but it is not the contract, and a
page can be perfectly correct while it disagrees. The contract is the
reference's placement against where the systems ACTUALLY sit, and the ground
truth beneath both is the rendered pixels. Two changes that "improved" nothing
(quantizing every term; quantizing `above`) were only exposed as regressions
once the pixel comparison was run. Rule: identify which number IS the
deliverable before tuning any number, and keep a ground-truth check — here, a
screenshot diff — in the loop, so a metric that drifts away from reality is
caught in one step rather than five.

## Anything running after the pass that MEASURES geometry must not change geometry (2026-09-03)

Composer's page pipeline is `postProcess → placePage → injections`. `placePage`
measures each system's extents (`above`/`below`/`span`) and consumes them to
decide where every system goes, so a system's extents feed the position of every
system below it. Three separate defects turned out to be the same mistake — a
pass that mutates geometry running after that measurement:

1. `snapStaffLinesToGrid` moved `g.staff` by ≤ ½ device pixel for crispness,
   after placement. A page ended up at `snap(place(x))` while re-measuring said
   `place(snap(x))`. Every page was 0-10.6 units off its own rule.
2. `styleVoltaNumbers` restyles a tspan inside `g.voltaBracket` — font-size,
   family, weight, and appending a '.' — which changes the bracket's bbox. A
   volta is content ABOVE the staff, so it changes `above`, and the mount path
   ran it after `placePage` while the SPLICE path ran it before. The mounted
   page sat 20 units low from the volta system down; the gate then read that as
   a splice defect, and it was nearly "fixed" by widening the tolerance.
3. The reference gate's own offscreen host was aligned under a premise
   (`sysTy` is a whole number of pixels) that is true for a placed live page and
   false for a raw render — so the comparison measured the harness.

The invariant, now stated at both call sites: **anything running after
`placePage` may only write OUTSIDE `g.system`.** The two surviving injections
qualify — they append `text` as direct children of `g.page-margin` — so this is
checkable rather than remembered. When adding a pass to a render pipeline, the
question is not "does this look cosmetic" but "does anything downstream MEASURE
what I am touching"; a ½-pixel restyle of a volta number moved four systems.

## An edit during a probe run is a corrupted run, not a flaky probe (2026-09-03)

Two census chunks failed mid-sweep with unparseable output. The cause was
editing `apps/composer/src` while the run was in flight: Vite HMR reloaded the
module under the running browser. CLAUDE.md's standing trap says exactly this
("no `apps/composer/src` edits while anything runs against the dev server") and
it was still easy to violate while iterating quickly, because the failure looks
like probe flakiness rather than self-inflicted. Partial results from such a run
are also stale in a subtler way: they were produced by a mix of two code states.
Re-run from scratch; never reason from the surviving chunks.

## Verovio's `renderToSVG` is not idempotent for the running page header (2026-09-03)

Rendering a page a SECOND time from the same loaded document moves its `pgHead`
text. Measured (`cb-hdrdet.js`, sonata, one pinned MEI, one options object):
pages 1-5 render at y 371/195/194/194/197 on the first pass and
371/197/197/197/197 on the second. A fresh `loadData` followed by a single
render is perfectly deterministic (194 five times running). It is NOT order
dependence — page 3 reads 194 whether it is rendered first, after pages 1-2, or
after page 5 — and not toolkit-instance specific.

This matters because Composer's `firstContentTop` measures that header's bbox
and places every system on the page relative to it, and pages go through a
variable number of renders (initial mount, re-mount, the reference gate's own
render). So a live page's header can sit ~3 units from a freshly rendered one,
and the device-grid quantization turns that into a clean whole-pixel shift of
the entire page. It presents as a residual that is always EXACTLY one pixel, on
a stable set of pages, and that does not respond to ANY change in our own
placement code — which is the tell: when a deviation is invariant under every
local change, stop editing local code and check whether the renderer is
deterministic.

Pre-existing and not Composer-specific — a re-render has always shifted the
header fractionally; owning vertical placement only made it visible as a whole
pixel. Accepted rather than worked around (`TOL` = 10, one device pixel). The
fix, if it is ever worth it, is to stop feeding a renderer-measured header into
layout: treat the page header as a fixed reserve like `SECTION_HEADER_RESERVE`.

Two false trails on the way, both plausible and both wrong: a stale mounted page
(the edit provably changes no header y — identical before and after on every
page), and a page borrowing another page's header (197 also being page 5's value
is coincidence). The decisive experiment was the cheap one nobody had run:
render the same page twice and compare.

## Record the PROCESS corrections, not just the technical findings (2026-09-03)

One session produced sixteen lessons entries — every one about the code
(placement, tolerances, Verovio determinism) — and not a single line about how
Max had asked me to work, despite five separate corrections on exactly that:
show a diff HEATMAP rather than side-by-sides, surface the image before the
numbers, diff self-consistency rather than baseline-vs-output, stop cropping and
shifting, stop narrating instead of showing. Worse, the existing memory on that
topic still told a future session to "open BOTH files" — the superseded form —
so the next agent would confidently repeat the thing I had just been corrected
for three times. A different agent on another thread noticed the gap before I
did.

The asymmetry has a cause worth naming: a technical finding feels like a
discovery and gets written up, while a process correction feels like being told
off and gets *obeyed* instead of recorded. Obedience lasts one session; the
record is what survives it. CLAUDE.md already routes this class to memory as
`feedback` — the rule was there, the discipline was not.

Rule: when a correction arrives about HOW to work — what to surface, in what
form, in what order — write it down in the same turn, and check whether an
existing memory now contradicts it. A convention repeated twice in one session
is a convention that was never recorded.

## Rule v2 made placement non-local within a page (2026-09-04)

Vertical distribution changed the SHAPE of the placement dependency, not just
its arithmetic, and that is the part that bit. Under rule v1 a system's top was
a running sum down the page: it depended only on the systems ABOVE it. So a
code path could add, remove or resize a system near the bottom of a page and
the systems above it were still correct without re-placing anything. Under rule
v2 the page solves one water level over all of its gaps, so every system's
position depends on EVERY system on the page — including the ones below it.

Four paths change a mounted page's system set. Three re-placed the page already
(the splice's "place every touched page", the cascade's transplant, the
last-page spill). The fourth, `lazyMoveOut` — the arithmetic step that empties
a block off a mounted page when the receiving page is a placeholder — did not,
because under v1 it provably did not need to. It became a page-wide defect the
moment the level existed: the reference gate reported the spilling page's
systems each shifted down by a bit more than the one above it, which is what a
disagreeing LEVEL looks like (a per-gap constant), as distinct from a page
shifted by a constant (a frame error) or one system out of place (an extents
error). Reading that staircase off the heatmap is what identified it.

Rule: when a placement rule stops being a running sum — when any per-page
quantity is solved over the whole page — re-audit every mutation path, not just
the arithmetic. "This path didn't need to re-place" is a claim about the OLD
rule's locality and it expires with it.

Corollary, learned the expensive way in the same session: that one missing
re-placement also produced a symptom nowhere near itself. Eight unrelated
glyph-level visual fixtures started failing with a pure 8-pixel HORIZONTAL
translation (zero residual after the shift, both 8-pixel bands free of ink),
which is impossible for a vertical change to cause directly. It was the
mis-placed page changing the content bounding box that `visualCheck` derives
its capture clip from, in a later fixture, in the full tier only. Two symptoms,
one cause. Before theorizing about the harness, check whether a known defect
upstream explains the framing — and note that the fixtures passed in `scenario`
and `visual` tiers and failed only in `full`, which was the tell that state was
carrying rather than rendering changing.

The framing record now names its own inputs: `visualMeta` carries `clip`,
`vpW`/`vpH` and `leftEl` (the element that sets the content box's left edge),
because a content-derived clip that moves is indistinguishable from a rendering
bug without them.

## Snapping is an output transform, never an input (2026-09-04)

The accepted one-device-pixel residual in placement is nondeterministic
sub-pixel geometry (Verovio places content ~2 units differently between a
windowed render and a full one) snapped ONCE to the crisp grid. That is fine as
long as the snap is the last thing that happens. It was not: `layoutSystems`
accumulated the next system's position from the previous system's SNAPPED top
(`y = top + …`), and `distributionExtras` solved the page's water level from
snapped tops and content bottoms. A system's ≤½-pixel rounding was therefore
the next system's premise, and the level — shared by every system on the page —
was a function of one system's rounding. Two units of noise in one `above`
became a 20-unit (2-pixel) displacement of two systems on sonata page 18, and
a staircase of per-system shifts the reference gate could see.

Two attempts to fix it by rounding BETTER both failed, and both were the same
mistake: quantizing `above` (Phase 3.5, measured 280 exact → 212) and
quantizing the level (this session: 7 deviating pairs at most 20 units → 13 at
most 40). Rounding a noisy input near a boundary amplifies it. The defect was
never the rounding; it was that a rounded value was an INPUT at all. Max's
statement of the rule: *"A snapped position should NEVER inform other
positions. Snapping should be done at the very end of the positioning, and
ONLY be used in the last phase of visual output, NEVER as a cascade input."*

The fix is one line of intent: accumulate on `rawTop`, solve the level on
unsnapped geometry, emit the snapped `ty` and nothing else. Measured: battery
deviations 7 → 4 and max 20 → 10 (every survivor a single system at the
accepted residual), the gated sweep 4/25 → 0/25 and then 0/115 on the first
fully reference-checked pass.

Phase 3.5 had already found and fixed exactly this shape one level down —
`alignStaffRows` makes staff-row corrections RELATIVE so a render's arbitrary
origin cannot leak into `above` — and the same mistake was sitting one level up
in the system accumulator. When a rounding step exists anywhere in a pipeline,
audit every consumer of its output: if anything downstream computes a position
from it, the pipeline is rounding twice.

Related, from the same session: three sonata probes had each reconstructed the
gate's reference preparation by hand and each had drifted from it (undistributed
placement; no `alignStavesIn`; no `decorateHost`). Every drift reported rule v2
as a product defect. A probe that re-implements a gate step will diverge from it
eventually; prefer calling the gate's own helper.

## Two harness traps from the same afternoon (2026-09-04)

**`TMPDIR` breaks the test runner's Chromium.** Both `run.mjs` and the phasec
runner launch headless Chromium with `--user-data-dir` under `os.tmpdir()`;
Chromium ALSO honors `TMPDIR` for its own sockets, and with it pointed at the
session scratchpad the debug endpoint never comes up. The runner reports exit 2
for every fixture — an infra failure that reads exactly like "the fixture did
not run", and cost two rounds of looking for orphaned browsers and stale ports.
Confirmed by running the fixed source with and without the override. Do not set
`TMPDIR` for these; their defaults are already under /tmp.

**`run-unfixed.sh` proves less than it says when a fix rides a same-tree
feature.** It stashes all of `apps/composer/src`, so "unfixed" means HEAD. The
`lazyMoveOut` re-place is only wrong under rule v2; on HEAD (rule v1) skipping
it is correct, so its fixture passes on the "unfixed" build legitimately, while
`pagePlacementOwned`'s snap-as-output assertion fails there as it should. Prove
such a fixture by reverting the single line on the current tree and running the
scenario — which is what was done.

## Verovio courtesy signatures: what suppresses them and what does not (2026-09-04)

Verovio 6.3 draws a cautionary key + meter at the end of a system whenever the
next system's first measure carries a new `<scoreDef>` — the condition in
`ScoreDefSetCurrentFunctor::VisitMeasure` is `m_currentSystem &&
m_upcomingScoreDef.m_setAsDrawing && m_previousMeasure && !m_restart`. There is
no option (221 options grepped for caut/court: none). Probed against the live
toolkit, all on a two-staff doc with a key + meter change over an `<sb>`:

- `keysig.visible="false"` / `meter.visible="false"` on the scoreDef: IGNORED —
  the signatures and the cautionaries draw exactly as without them.
- Layer-level `<keySig>`/`<meterSig>` in the first measure INSTEAD of a
  scoreDef: no cautionary, drawn right after the clef — but they do not
  persist: the section's later systems show the OLD key. Not a substitute.
- `<section restart="true">`: the scoreDef must be the FIRST thing after the
  section start (`ScoreDef::IsSectionRestart` looks at its previous sibling;
  an `<sb>` in between defeats it). It drops the KEY cautionary only —
  `SetCautionaryScoreDefFunctor(…, restart=true)` calls `SetDrawKeySig(false)`
  and nothing for the meter — and it redraws clef + key + meter at the restart
  measure (`REDRAW_ALL`) and draws the full staff labels (`m_drawLabels`), so
  the system is indented like the score's first.
- `meter.form="invis"` on the scoreDef blanks EVERY meter drawn from it — the
  courtesy and the restart's redraw — as a zero-width `g.meterSig` that still
  reserves about half a staff space; it does not leak into a later meter
  change (a following `<scoreDef meter.count…>` draws normally). A layer-level
  `<meterSig>` in the first measure then draws the visible one in the right
  spot (clef, key, meter).
- A content-less nested `<section restart="true"><scoreDef/></section>` inside
  the one big `<section>` works — Verovio's milestone conversion makes the
  section start the scoreDef's previous sibling — and leaves every measure a
  direct child of the outer section, which is what the whole break/splice
  pipeline assumes.

Composer's recipe is the sum: restart wrapper + invisible meter + layer
meterSig, on the render clone (`notation/sectionRestart.ts`). The upstream fix
would be two lines in `SetCautionaryScoreDefFunctor::VisitStaff` (also disable
the meter under restart).

## Verovio rests: `@visible` is ignored, `@loc` is honored, and twins at one `@loc` do not collide (2026-09-04)

Extends "Verovio doesn't honor `@visible="false"` on rests": a hidden rest not
only draws, it DISPLACES the other layer's rest exactly like a drawn one
(visible quarter rest in layer 1 pushed to center-y 245 above a staff at
560–1200 by a hidden layer-2 rest). `@loc` on `<rest>` and `<mRest>` is
honored as a raw staff-line location (0 = bottom line, 4 = middle, 8 = top);
the single-layer defaults are loc 4 for everything except whole rests and
`<mRest>` (loc 6 — they hang from the fourth line; pinning a whole rest to 4
hangs it from the middle line, wrong). Two identical rests pinned to the same
`@loc` at the same moment render at the same x with no horizontal collision
shift — one glyph on top of the other. A rest pinned to `@loc` against a NOTE
in the other layer at the same moment simply collides with it, so pin only
when the other layer is void or an identical rest (`notation/restlayout.ts`).

## Verovio `spacingStaff` floors EVERY staff pair; `staffDef@spacing` is the per-pair lever (2026-09-04)

Raising `spacingStaff` (12 → 16 → 20) widened the viola→piano gap AND the
piano's inner gap identically; `spacingBraceGroup` only ever raises the inside
of a brace. There is no option that separates instruments more than a grand
staff's staves. MEI's `staffDef@spacing` — "distance to the preceding staff" —
is honored per staff as that pair's minimum, in Verovio units (`"16"` and
`"20vu"` work; `"10mm"` is ignored), and leaves the other pairs alone. Hence
`notation/instrumentSpacing.ts`.

## Verovio `dynamDist` has a dead zone below 2 and never governs `<dir>` or hairpins' stacking (2026-09-04)

Glyph top of a "p" below the bottom line at unit 8, by `dynamDist`: 1 → 40,
2 → 40, 3 → 72, 4 → 152, 6 → 312 user units — i.e. `80·d − 168` once past the
floor, 40 below it (a staff space is 160). `<dir>` text does not move with it
at all (its bbox top even sits ABOVE the staff line, −33, because the text box
carries the ascent), so a `<dir>` under a staff needs its own nudge
(`render/textlayout.ts`).

## Verovio slur side: layer rule in a multi-layer staff, stem rule in a single-layer one (2026-09-04)

With two layers, a layer-1 slur goes ABOVE regardless of the notes' `stem.dir`
(probed both ways on sonata m. 82's material); with one layer it goes opposite
the stems (stems up → slur below, stems down → above). So in a two-voice
passage whose upper voice Verovio stems UP by default, beams, tuplet brackets
and the slur all land above — the "doubly wrong" m. 82. Finale had stems DOWN
there (the lower voice is a stemless whole-note chord), slur above the
noteheads, brackets below; importing `<stem>` as `@stem.dir` reproduces that.
Verovio's layer rule is defensible two-voice engraving (Gould), so no
render-time override was added; `curvedir` can flip a slur but in m. 82 the
flipped side is occupied by the layer-2 chord.

## Tie stubs render as `g.lv`, not `g.tie` (2026-09-04)

Composer's pending-tie stub is an `<lv>`; Verovio's SVG class is `lv`. The
dark-theme fill rule listed `.tie` and `.slur` but not `.lv`, so the stub arc
stayed black on the dark surface. Any class list that enumerates Verovio's
filled shapes needs all three.

## Verovio's autogenerated page header on pages 2+ is "– N –" (2026-09-04)

`header: 'auto'` gives pages 2+ a `g.pgHead.autogenerated` holding
`<text font-size="0px"><tspan class="rend" x=center y=195 text-anchor="middle">`
with three children: `tspan.text` ("– "), `tspan.num` (which nests a hidden
`<title class="labelAttr">page</title>` before its digit — `textContent`
reads "page2"), and `tspan.text` (" –"). Composer's `styleRunningHeader`
moves the rend's x/anchor to the outer corner and drops the dash tspans; the
number's baseline is untouched so the header band the placement measures
does not move. Read the visible number from `tspan.text` descendants, never
from `textContent`.

## Anything that touches the page header changes placement — record the original ink bottom first (2026-09-04)

`Renderer.headBottomOf` feeds rule v2 (`firstContentTop`, the top-gap origin)
from the live `g.pgHead` bbox. The running-header restyle moved the page number
to a corner and dropped the "–" tspans; the restyled header's bbox bottom read
255 where Verovio's "– 2 –" read 254 (the dash glyph cells sit one unit
differently). One unit in the header bottom shifts the distributed slack, and
the whole-pixel quantization then flipped system 2 on some pages by exactly
10 units — but only on RE-placed pages (a splice re-places the live page,
whose header is restyled) while the reference gate's fresh render kept the
original header and did not move. Presentation: gated sonata sweep, 6 rows,
all "staff top diverged … expected X, live X+10" with identical extents and
identical first tops; 0 on the pre-change tree (stash + rerun of the same
chunks). Fix: `styleRunningHeader` records `data-hkl-head-bottom` (bbox bottom
+ group translate) BEFORE restyling and `headBottomOf` prefers it, so every
host — initial mount, re-placement, reference — measures the same header. Rule
for the future: any injector that edits Verovio's header or anything else
placement reads must leave placement's inputs unchanged, and the gated sweep
(chunks with `check=1`) is the check that finds it; the fixture suite did not.

## A DOM pass that feeds placement must measure in SVG user space, not screen pixels (2026-09-04)

The below-staff text layout first read every rect with getBoundingClientRect
and converted through the system CTM. That is host-DEPENDENT: the live page and
the splice/reference hosts sit at different sub-pixel screen phases, so the
same music produced shifts differing by a fraction of a unit, a `<dir>` nudged
under a system's last staff changed that system's `below` extent by that
fraction, and rule v2's whole-pixel quantization flipped a system by 10 units
on re-placed pages while the reference gate's fresh render did not (gated
sonata sweep: page 4 system 2, page 22 systems 0/1 — extents printed equal to
the unit because the message rounds them). Measured in the SVG's own user
space (`getBBox()` mapped through `getCTM()` to the inner `definition-scale`
viewport, shifts rounded to whole units) the pass is identical on every host.
Same family as the alignStaffRows lesson ("relative, not absolute"): anything
whose output becomes a placement input must not depend on where the render
happens to sit on screen.

**Follow-up (same day)**: after the header-bottom stash and the user-space
text-layout rewrite, three one-pixel divergences remained (page 4 system 2,
page 22 system 1). Instrumenting `measureAndPlace` on both hosts during the
sweep's own edit showed identical extents to three decimals and identical
phase, but the live header bottom at 252.00000763 (its first-pass render,
stashed) against the reference's fresh 254 — the accepted Verovio header
non-determinism of the 2026-09-03 entry, shifting every raw top by two units
so quantization flips one system. Those flips were REJECTED only by float
noise: the reference top came out as 15259.999999999998, so the difference
was 10.000000000002 and the strict `> 10` read it as more than a pixel. The
new layout (dynamics clearance, instrument spacing, restart labels) merely
moved raw tops onto new rounding boundaries. Fix: `TOL = 10 + 1e-6` in the
gate — the tolerance is still one device pixel, the comparison now says so.
Lesson within the lesson: when a gate at an exact-boundary tolerance starts
failing after a layout change, print both sides at full precision before
touching anything else; two of the three "causes" fixed on the way were real
but were not the cause.

## `git stash`/`pop` under a running `pnpm dev` can kill an app's watch on an out-of-root file (2026-09-04)

To baseline the gated sweep on the pre-change tree I stashed the working tree
(`git stash push -u`), ran the sweep, and popped. Afterwards the COMPOSER
Vite server kept serving `packages/notation/src/notation-theme.ts` from
before the pop — the `@fs/…` module had 0 occurrences of the new `.lv` rule
while the file on disk had 2 and the HKL server (:5173) served the fresh copy.
`touch` and a real content change did not invalidate it either: the module is
outside the composer app's root, Vite watches such files individually, and
git's rename-replace gave the file a new inode the old watch no longer sees.
Only a dev-server restart clears it (not mine to do — Max's). The dark
tie-stub fixture therefore fails under the running server although the rule
is on disk and in the build. Lessons: (1) never stash/checkout the live tree
under Max's dev server — baseline a gate BEFORE changing code, or compare on a
copy; (2) when a fixture passes in isolation right after an edit and fails
later with the same code, `curl` the served module and grep for the change
before debugging the code.

## Verovio two-voice engraving rules, probed exactly (2026-09-05)

Bare-toolkit probes on 6.3, chord stems read from `g.chord > g.stem` (a chord's
stem is NOT under `g.note` — the first probe read "none" for every chord):
- **Stems**: with two layers, a slot's stem follows its layer (1 up, 2 down)
  whenever the other layer holds any element WITH A DURATION at that moment —
  note, chord, rest, hidden rest (`visible="false"`) alike; it follows the
  pitch rule only when the other layer holds `<space>`/`<mSpace>` there (the
  source: `Layer::GetDrawingStemDir` → `GetLayerCountForTimeSpanOf(element) <
  2 ? NONE : m_drawingStemDir`).
- **Tuplet bracket**: on the side of the majority stem direction of its notes
  (`Tuplet::CalcDrawingBracketAndNumPos`); `@bracket.place`/`@num.place`
  override it.
- **Slur**: single voice → opposite the stems; two voices → by layer (1 above,
  2 below) regardless of stems; `@curvedir` overrides it.
So in a two-voice staff the upper voice's default slur sits on its own beams
and brackets, and the lower voice's on its own — the m. 82 / m. 84 defect.
Measurement gotcha behind a wrong reading on the way: Verovio nests the beamed
notes INSIDE `g.beam`, so the group's bbox is the notes' (accidentals
included), not the beam polygon's — measure `g.beam > polygon`.

## A Verovio section restart restates the instrument labels — unless a matching `@n` staffGrp replaces them (2026-09-05)

`<section restart="true">` sets `m_drawLabels` and draws the FULL labels
(indenting the system like the first), and `ReplaceDrawingValues` never
touches labels — so a restart scoreDef with `<staffGrp><label/></staffGrp>`
children, bare `<staffDef n>`s, or an empty `<labelAbbr>` in the head all still
labeled (probed in the morning). What the morning probe missed, found in the
6.3.0 source: `ScoreDefSetCurrentFunctor::VisitStaffGrp` calls
`ScoreDef::ReplaceDrawingLabels(staffGrp)` under a restart, which swaps the
drawing label of the head staffGrp with the SAME `@n` (`GetStaffGrp(n)` —
Composer's groups had no `@n`, so the empty label landed on the outer group)
and `View::DrawLabels` returns before `SetDrawingLabelsWidth` for an empty
label. So: `@n` on the head groups + a matching `<staffGrp n><label>ABBR</label>`
gives a restart system that draws exactly what a continuation system draws.
Three traps on the way, each costing a probe:
- the loader rejects a `<staffGrp>` without a `<staffDef>` ("Each <staffGrp>
  must contain at least one <staffDef>", `loadData` returns 0, no log);
- a staffDef with no `@n` or an unused one draws a console warning per render
  (`No @n on <staffDef>` / `StaffDef with xml:id … could not be found`, from
  `ReplaceDrawingValues(const StaffDef*)`), and a staffDef naming a REAL staff
  inside the restart scoreDef puts that staff in `SetCautionaryScoreDefFunctor`'s
  `m_staffNs` — the key courtesy comes back for exactly those staves
  (`SetDrawKeySig(false)` only for staves NOT named);
- `ScoreDef::IsSectionRestart` is "the nearest PRECEDING section milestone has
  `@restart`" (`GetPrevious(this, SECTION)`), so a second scoreDef anywhere
  after the restart start — inside the wrapper or right after it — is a
  restart too, staffNs and all.
The recipe that satisfies all three: restart wrapper holding ONLY the boundary
scoreDef (childless → empty staffNs → no key courtesy anywhere), then a second
plain nested `<section>` holding a second scoreDef with the label staffGrps
whose staffDefs name the group's real first staff (found → no warning, nothing
to replace; not a restart → no courtesy). `m_restart` is cleared only at the
next measure, so the second scoreDef's staffGrps are still visited with it set
and the labels are replaced. Verified: 6.3.0 probes with console capture, the
sonata's three movement boundaries (no courtesy, no labels, continuation
indent, zero Verovio warnings on a full re-render), fixture
`engr_sectionRestartMatchesContinuationSystems`.

## `defaultBottomMargin`, not `defaultTopMargin`, is the cross-staff overflow clearance (2026-09-05)

Verovio widens a staff distance only as far as the colliding boxes plus their
margins. Probed viola-dynamic-below vs piano-high-notes-above at the same x:
`defaultBottomMargin` 0.5/1.0/1.5/2.5 → clearance 39/79/119/199 user units
(80 per unit), the uncollided piano pair fixed at 960 throughout;
`defaultTopMargin` 1.5 alone → no change (only the upper element's bottom
margin counts in that direction). The margin is the one every element without
a dedicated `bottomMargin*` option gets, so it acts everywhere two boxes
collide vertically and nowhere else — the direct lever for "elements that
overflow between instruments", where `staffDef@spacing` (a floor on the LINE
distance) only separated empty staves.

## Verovio erases `bar.thru` barlines under dynamics/dirs/tempi — at draw time only, with no option (2026-09-05)

Sonata m. 89|90: the barline between the piano staves had a hole just below
the upper staff and the piano's "p" sat on the barline further down. Cause:
`View::DrawBarLine` (view_page.cpp) calls
`SystemAligner::FindAllIntersectionPoints(line, box, {CPMARK, DIR, DYNAM,
TEMPO}, unit/2)` for the between-staff stretch of a `bar.thru` barline and
draws the barline as segments around any overlapping mark — skipped for the
bbox device context, so it never touches layout, and none of the 221 options
governs it. Then Composer's text-layout pass moved the mark (centering it in the
grand-staff gap), so the erasure marked where the mark USED to be. Two
consequences: (1) any post-render pass that moves marks must also repair
barlines, and it can — the erased segment leaves a (possibly zero-length)
`M x y L x y` path inside the gap, so the gap is recoverable from the barline's
own `d` attributes without a layout read (`render/barlines.ts`); (2) a dynamic
at tstamp beats+1 is centered exactly ON the barline by Verovio (Finale exports
end-of-measure dynamics like that), which is where the erasure came from in
the first place — the mark now moves inside its own measure first
(`render/textlayout.ts`). Probe technique worth keeping: a whole-document
inventory needs every page mounted — `r.setMountWindowEnabled(false)` then
`r['mountPage'](n)` for each `.score-page-pending` (cb-splice-battery.js);
`ensureMeasureMounted` alone leaves the lazy window to evict pages behind the
cursor, and a per-measure `setCursor` walk ends with only the last page mounted.

## A minimum-variance line partition is globally unstable under one-bar edits (2026-09-05)

The section balancer's first formulation — the DP that minimizes Σ(fill−mean)²
over a section at a fixed line count — gives beautifully even fills (sonata
movement sd 0.13 → 0.05) and rewrites the whole section on the smallest edit:
deleting one bar at the end of movement I changed 70 of 35 boundaries, because
the optimum is an interleaving of 3-bar and 4-bar lines and the interleaving
pattern flips when the total shifts by a fraction of a bar. Discreteness, not a
bug. Two additions make it local on the same widths: a change penalty per line
start absent from the current partition (λ = 0.02 — a boundary moves only when
it buys more than λ of variance; 0.005 still rippled), and a merge rule before
the DP (a sparse final line folds into its predecessor while the merged fill
stays ≤ 1.2; at ≤ 1.0 merges never fired and a section under deletion thinned
toward MIN_FILL instead of dropping a line). With both, delete-at-section-end
alternates "pull one bar back" (2 boundaries) and "fold the last line" (1). The
penalty is dropped (λ = 0) only when nothing of the section is mounted — then
the even optimum costs nothing visible. (`test/balance/run.mjs` replayed this on
the sonata's measured widths until the pre-F balancer and its cases were
removed, 2026-10-20 — decisions.md "Partition F clean-up".)

## Our line fill and Verovio's justification ratio are not the same number (2026-09-05)

`minLastJustification` was set to MIN_FILL (0.65) so a final line is justified
exactly when the owner considers it legal. On a 9-bar document-final section
the balancer produced two lines at 0.80 and 0.657 by OUR fill (naturals sum
over the justified budget) — and Verovio drew the second UNJUSTIFIED, 12710 of
19010, because its ratio (its own justifiable width) came out under 0.65. The
two yardsticks disagree by a few percent both ways (lessons 2026-09-02: ours
runs above on dense lines, below on sparse). One rule expressed in two
measurements needs slack in the direction that keeps the VISIBLE rule true: the
option now sits `LAST_JUSTIFY_SLACK` (0.05) below MIN_FILL, so a line the
balancer kept legal is always drawn justified and a stub it kept (far below by
both yardsticks) is not. Related discreteness fact from the same session: with
~0.27-wide bars (sonata movement IV) only 5 of 215 adjacent pairs form a legal
2-bar line at 0.65, so the DP's freedom is quantized at a third of a line and a
1-bar stub can be genuinely infeasible to absorb — rule 2 (keep the stub) is
reachable in large documents too, not only small ones.

## An idle job that can throw must catch, and a partition-only splice must not mount pages (2026-09-05)

The balance job's first sonata run stalled after movement II: `balanceJobActive()`
stayed true for the whole 120 s wait, movements III/IV were never measured, and
no console notice explained it — an exception inside an idle callback is an
uncaught error, not a `console.error` call, so the probe's console hook saw
nothing. Two fixes, both structural: every job slice runs inside try/catch
(cancel + `console.warn`, rethrow under HKL_INDEX_CHECK) so a throw can never
leave a zombie job holding the partition-cache flag; and the splicer's B5
ensure-mount is skipped for partition-only requests — it had mounted the pages
around movement II's hunk (far from the viewport) and spliced them, which is
where the throw came from and is exactly the work a balance of unmounted lines
must not do. A partition-only hunk whose first line is unmounted is deferred
whole (pins committed, pages stale); only lines the reader can see are spliced.

## A page-first line's target page is its page NUMBER, not where its start measure sits (2026-09-05)

The splicer found the page element for a new page made entirely of hunk lines
by asking where that page's first measure currently sits. Right for every edit
it had seen — a page carried by line keeps its start measure on that page unless
the measure was deleted — and wrong the moment a page-start boundary moves BACK
onto a measure that sits on the previous page: the balancer does that routinely
(a bar or two pulled back at a movement end), and an edit does it when a push
lands on a single-line last page. The line then went to the previous page, the
real page was emptied and removed, and `repairPagination` refused a page whose
systems disagreed with the pins ("spilled systems do not match the pinned
lines") — surfaced by `pageSpliceNewPageAtEnd` only when the idle balance job
happened to finish after the fixture's cascade had created page 4. When a
request keeps the page count, nothing collapses inside the splice, so new page p
IS the element numbered p (`sameGrid` in `spliceDom`); the "measure sits here
now" rule remains for collapses. Timing-dependent failures in a suite are a
gift: this one existed on the edit path before the balancer, unexercised.

## A synthetic measure must have the HEAD scoreDef's staves — label-replacement staffDefs are not staves (2026-09-05)

The splice window's mRest leader/trailer took its staff count from every
`staffDef` in the window MEI. The movement-break restart (sectionRestart.ts,
same day) adds a second scoreDef whose `<staffGrp n><label/><staffDef n/>`
entries replace drawing labels — two more `staffDef`s that are not staves. A
window containing a movement boundary therefore got a 5-staff leader for a
3-staff score, and Verovio's loadData died with `RuntimeError: null function`
(a null staffDef dereferenced through a vtable). The battery's
section-header-zone edit caught it only after the section balancer made its
hunk start exactly at the boundary; the pre-change window shape (one line
earlier, boundary inside) crashes identically when rebuilt by hand, so the bug
was hours old and unexercised. Two lessons: a synthetic element that mirrors
document structure must read that structure from the HEAD definition, never
from a count over the whole document; and a WASM "null function" from Verovio
on load is a malformed-input symptom — bisect the input on a fresh toolkit
(here: strip leader/trailer/pins/stub together, then singly) before suspecting
toolkit state. Fixture: `pageSpliceLeaderAtSectionRestart`.


## 2026-09-05 — Fixture `expr` strings are template literals: backslashes vanish

A regex written inside a `test/composer-test/fixtures.mjs` assertion `expr` (a backtick template) loses its escapes before the browser sees it — `\/` became `//` and commented out the rest of the line (the runner reported "Unexpected token 'const'" on the NEXT line), and `\s` / `\d` become `s` / `d` silently, which is worse: a regex that still parses and matches nothing. Write such regexes without backslashes (`[/]`, `[^]`, `[0-9]`, literal spaces), or build them with `new RegExp` and doubled escapes.

## 2026-09-05 — Anything that walks the live page DOM across an `await` races the mount window

`mountAllPages()` leaves every page mounted, but the next idle tick can run `updateMountWindow` (a pending IntersectionObserver callback schedules it even when its mounts were no-ops) and evict everything beyond two viewports with `innerHTML = ''`. The sonata PDF probe read `pending: 29` right after an export that had collected 31 SVGs. A detached SVG keeps its subtree, so the clones happened to be complete — but the guarantee has to be structural: snapshot (clone) before the first `await`, as `downloadPdf` now does. The same applies to any future export or gate that reads `.score-page` contents asynchronously.

## 2026-09-05 — The text half of the svg-to-pdfkit lesson was never implemented

The 2026-06 entry above ("svg-to-pdfkit ignores Verovio's embedded `<style>`") already named font-style/weight on dir/dynam/tempo as the other thing to inline from computed style — and only the stroke pass was ever written. Verovio's stylesheet is the ONLY source of a tempo's bold (`#<svgid> g.ending, g.fing, g.reh, g.tempo {font-weight:bold}`) and of dir/dynam/mNum italics; the `<tspan>` carries `font-size` alone. Every tempo printed regular for three months; it showed on the sonata heatmap as the brightest spot — two renderings of "Moderato con passione" at different widths — and Max read it as "bold in the app, not in the export" before I did (I had filed it under font metrics). `inlineComputedTextStyle` in save.ts now stamps computed `font-weight`/`font-style` on every text run. Lesson: when a lesson lists N things to do, check that the code does all N — and a heatmap's brightest spot deserves a qualitative read (what differs), not a category (font metrics).

## 2026-09-05 — Composer on its own dev port silently exports PDFs with no accidentals

Every PDF Max exported for months had no accidentals, in Firefox and Chromium alike, while the same code in headless Chromium embedded BravuraText and drew them. The cause was the tab's origin: Composer was open at `localhost:5174/composer/` (its own Vite server) instead of the proxy `localhost:5170/composer/`. Under the proxy, `fetch('/BravuraText.otf')` routes to the HKL server, whose base is `/`, and gets the font; on the composer's own port the app's base is `/composer/`, so its public assets live under `/composer/…` and the root path returns Vite's 404 text. The export never checked the response, PDFKit registered the 404 body as the font, fontkit threw on first use, and svg-to-pdfkit caught that per text run and skipped it — leaving a valid PDF with everything except the BravuraText runs, i.e. every accidental (they are all HEJI-injected `<text>`). The screen looked fine throughout because the `@font-face` for BravuraText falls back to the jsDelivr woff2 when `/BravuraText.woff2` 404s.

Two lessons. (1) The single-origin rule (CLAUDE.md: `pnpm dev` → everything through `localhost:5170`) is not only about BroadcastChannel and IndexedDB: any absolute-path asset an app fetches from another app's public dir depends on it too, and the direct ports keep working well enough to hide the mistake. If a symptom appears in every real browser but not in headless probes against the same server, ask which URL the real tabs are on before anything else. (2) A fetch whose body is handed to a parser must check `ok` (and here the `OTTO` magic); `downloadPdf` now refuses loudly and names the proxy port, and svg-to-pdfkit's warnings go to `console.error` instead of the default `console.warn`.

## Verovio hides a tuplet bracket under one beam only when `@bracket.visible` is unset (2026-09-05)

Probed on 6.3: a tuplet whose children are ONE beam gets its number alone; a
beam over part of the tuplet, a rest outside the beam, or unbeamed notes all
draw the bracket. `bracket.visible="true"` — which Composer wrote on every
tuplet it created, and the importer on every source `bracket="yes"` — forces
the bracket onto the beam. Writing an attribute "for clarity" can override an
engraving default you wanted; omit what you do not mean to decide.

## `dynamDist` is for dynamics only; a lone hairpin hugs the staff (2026-09-05)

Bare-toolkit probe at unit 8: a lone hairpin's top sits 5 px (0.3 space)
below the bottom line at dynamDist 1 AND 4.5; a dynamic's top moves 4 → 19 px.
Verovio aligns a hairpin to a dynamic only when they share a moment (the
hairpin's top then 2 px above the dynamic's) — a crescendo ending at the bar
before an `f` was aligned to something lower, a decrescendo before a `p` not
at all. Also probed: dynamDist does not stack on low notes (a dynamic under a
note below the staff sits at the same y at 1 and 4.5); the note-to-dynamic gap
is `defaultBottomMargin`, the same knob as the inter-instrument clearance.

## Theme tags live on the page wrappers, not only on `#score` (2026-09-05)

`postProcessRendered` runs per mounted page (and per spliced system) and tags
each with `data-notation-theme`; the theme CSS matches any tagged ancestor. A
theme switch that retags only the container leaves every page mounted under
the old theme tagged — and once the inline notehead paint is removed, the
still-live dark rules paint those noteheads white. Anything a per-page pass
sets, the container-level reversal must also reverse per page.

## The scroll-follow anchor is the ACTIVE layer's cursor (2026-09-05)

`visualCursorMeasure()` answered with the voice cursor even in the expression
/ pedal / tempo layers, so every layer action that re-rendered scrolled to the
parked voice cursor — "the scroll jumps to the first page". A virtual layer
with its own cursor needs every cursor-derived anchor (scroll-into-view, page
mounting, the mount window) to ask the layer, not the voice.

## Verovio starts a slur below the OTHER layer's noteheads in its start column (2026-09-05)

A `curvedir="below"` slur on an upper-voice note whose downbeat column also
holds the lower voice's chord is drawn from UNDER that chord — 8 units below
its own notehead in sonata m. 83 — even with a full staff space free between
the voices. Probed on the extracted staff: it follows the chord's noteheads,
not its stem; `slurEndpointFlexibility` 0 still shifts; `@bezier` and `@bulge`
are ignored by 6.3; `@startvo`/`@endvo` are honored (units, negative = down)
but must be known before the render. When Verovio's routing cannot be steered
by input, redraw the output: the rendered DOM has every box the decision needs
(render/slurlayout.ts). Two probe lessons on the way: a measure number is not
unique across movements (`n="31"` exists in I and III — select by page or id),
and a bounding-box overlap test against a sloped beam polygon flags every
numeral on the page; measure at the polygon's edge under the numeral.

## A pitch-based gate is the wrong tool for a routing problem (2026-09-05)

Verovio's displaced m. 83 slur looked like "no room on the notehead side", so a
gate skipped the flip when the other voice came within N steps. It read the
wrong cause (the endpoint rule, not the space) and, tuned to spare m. 82/84,
still un-flipped every p. 17 bass slur onto its tuplet brackets — the exact
violation the flip exists to prevent. Max: "there is room for it". A
counterfactual render (one attribute removed) attributes a defect; it does not
by itself say WHY the routing failed — probe the variations (remove the chord,
strip its stem, drop it an octave) before choosing a rule.


## A synthetic staff needs the head's staff NUMBERS, not a count (2026-09-05)

Follow-up to the staff-count lesson above: the splice window's mRest leader
built staves `1..n` from the head scoreDef's staffDef count. Under single-part
view the filtered clone keeps a part's own `@n` (the viola alone is staff 3),
so a leader numbered 1 has no staffDef — read the numbers off the staffDefs
and mirror them. Same family as every "reconstruct from the definition" rule:
copy the definition's identifiers, never regenerate them.

## A test edit must be an edit the model accepts (2026-09-05)

`insertRestAtCursor` into a FULL bar is refused (no change, no render), so a
probe that "edits bar 10" of the sonata measured a no-op — `docChanged: false`
is the tell, and every edit probe should report it. Compose past the end
(a new bar) or delete something instead.

## Verovio parks a broken slur's open end at the staff edge (2026-09-05)

A slur across a system break is drawn as two segments (the continuation has
`class="slur id-<id> spanning"` and no id — group by the class token, not by
id, or a DOM inventory reports zero broken slurs). Each open end goes to a
fixed staff-relative spot: for `curvedir="below"` just under the bottom line,
whatever the covered notes do. In the sonata's bass the first segment dived
two spaces to get there and the continuation climbed 5.4 spaces through the
staff and the lower voice. An open end is still an endpoint: anchor it to the
covered notes on that system and route the segment like any slur.

## Three ways a DOM slur re-draw silently gives up (2026-09-05)

Debugging the broken-slur pass on the sonata: (1) the far note of a segment
lives on another page that may not be mounted — resolve within the segment's
own system and require only the near note; (2) ledger lines listed as
obstacles put a slur's own endpoint inside a padded box whenever the note
sits beyond the staff — no bulge can fix an endpoint, so every such slur was
"kept"; (3) anchoring an open end to the extreme covered head anywhere in the
segment, rather than the head nearest the break, started a stub under the
lower voice. Each looked like "the solver found no curve"; a geometry dump of
the segment (path start/end, every glyph box in its x-range, in staff spaces)
found each in one read. Dump before tuning constants.

## Verovio's restart cautionary runs at the restart scoreDef — a later scoreDef in the same run escapes it (2026-09-06)

`ScoreDefSetCurrentFunctor::VisitScoreDef` handles `<section restart>` by
running `SetCautionaryScoreDefFunctor(…, restart=true)` on the previous
measure IMMEDIATELY, with the upcoming scoreDef as it stands at that moment
(and it only clears the key). The system-break cautionary in `VisitMeasure`
is gated on `!m_restart`, and `m_restart` stays set until that measure is
visited. So a scoreDef that follows the restart scoreDef inside the same run
(a plain nested `<section>` — the labels trick already lives there) can carry
a CLEF change: `ReplaceDrawingValues` sets `DrawClef` on the upcoming
staffDef, no cautionary pass ever sees it, and the restart's `REDRAW_ALL`
draws it as the new system's clef. Put the clef in the restart scoreDef itself
and the restart's own cautionary pass draws it as a courtesy; leave it in the
layer and it draws after the barline behind the old system clef. Recipe in
`notation/sectionRestart.ts`; probed on the live 6.3.0 toolkit (sonata II→III,
zero console output).

## Verovio's autogenerated header steps the subtitle by the OUTER rend's line height (2026-09-06)

`PgHead::GenerateFromMEIHeader` puts the title (`x-large`, 540 px at the crisp
presets) and the subtitle (`small`, 288 px, after an `<lb/>`) in one
`<rend halign="center" valign="middle">`. The `<lb/>` advances the baseline by
the enclosing rend's line height — 347 user units on the sonata — which is less
than the title's own size, so the subtitle's text box (baseline − 0.9 × 288)
starts above the title's box bottom (baseline + 0.22 × 540): the two lines
overlap vertically and only clear horizontally when the title is short. No
option governs the header's line height; the fix is a DOM pass on the rendered
`g.pgHead` BEFORE placement (`render/pageheader.ts`), since the header's bbox
is what `firstContentTop` anchors the first system under.

## Verovio's two-voice rest offset is keyed to the other note's duration, not its ink (2026-09-06)

Sonata III, piano bass staff: m. 30's voice-1 eighth rest against a LOW half
note in voice 2 sat in the staff's upper half (loc 6); m. 35's identical rest
against a low QUARTER was lifted clear of the staff (bottom at the top line)
into its tuplet bracket, although the quarter's ink is no higher. Verovio's
`Rest::GetOptimalLayerLocation` looks the offset up by the other element's
duration, so "is there room on the staff" is not a question it asks. Pin
`@loc` from a prediction of the other layer's ink instead
(`notation/restlayout.ts`); `@loc` is honored inside tuplets too.

## `getBBox()` of a placed system omits its translate (2026-09-06)

Composer's placement moves every `g.system` with a `transform="translate"`.
`getBBox()` reports the box in the element's OWN frame, so an anchor computed
from a system's `bb.y` is wrong by exactly that translate — invisible while
page 1's first system sat where Verovio put it (translate ≈ 0), and 200 units
off the moment the title block grew and placement pushed the system down (the
composer credit stayed at the old height). Add `translateOf(el).ty`, or read
through `getCTM()` as `svgBox` does.

## A fixture clef via `setClefAt` needs the cursor ON the measure's first note; otherwise build the element (2026-09-06)

`m.setCursor(4, 1)` in a voice of whole notes resolved to the END of measure
3 (the clef was appended there — a courtesy-position clef, which the render
then drew identically to the old behavior), and the flat index of measure 4's
note (5) resolved to AFTER that note. `setClefAtCursor` inserts before "the
content child at the cursor's tick", and a cursor index is not a
`flatChildren` index. For a layer-initial clef in a fixture, create the
`<clef>` element and `insertBefore(layer.firstChild)` — the shape the importer
and a correctly placed `setClefAt` both produce (`engr_sectionBreakNoCourtesyClef`).

## A notehead's ink box is 1.1 staff locations above and below its center; Verovio's two-voice rest anchor is location 8 (2026-09-06)

Bare-toolkit measurements for the rest pass: a head centered on the middle
line (location 4) has its bbox top at 5.1, one at −1 tops out at 0.1 — the
glyph is 2.2 locations tall, not the 1.0 its nominal "one space" suggests, so
a clearance rule built on ±0.5 leaves a rest TOUCHING the head (Max's
regression: voice-1 eighth rest pinned at location 7 against a voice-2 chord
topping at the middle line). Verovio's own placements for reference: the
top-layer default anchor when the other layer has content is location 8 for
quarter AND eighth rests ([5, 11] and [6, 9.5] — three, resp. 1.5, locations
above the top line), a half rest goes to 8 (on the line), and its gaps to the
head range 0.8–1.9 locations; it also draws a top-layer whole rest OVER a
middle-line chord ([5, 6] against a head top of 5.06). Measure glyph extents
from a render before writing a table from font metrics.

## Firefox gives no usable `getBBox()` on a `<tspan>`; Chromium answers with the font's em-box, rounded to whole CSS pixels (2026-09-06)

Max, on the page-1 title block: "This one actually is a Chromium vs Firefox
issue. Your screenshots look correct, and I can reproduce that on Chromium as
well. On Firefox, no gap is honored at all." Two separate traps, both in the
same call:

**1. Gecko doesn't answer it.** `render/pageheader.ts` derived every gap in
the title block from `getBBox()` on the title/subtitle `<tspan>`s. On Firefox
that throws, so `styleTitle` hit its `catch`, returned `null`, and the credit
fell to its `blockBottom === null ? 0` branch — box top at the header band's
origin, i.e. on the title's own line — while the title stayed at Verovio's
540 px. Every gap constant was dead code on Gecko. Three rounds of "it's a
full line clear now" were all verified in Chromium and all false on the
browser Max actually uses. `<g>` and `<text>` bboxes are fine in both engines;
`<tspan>` is the one to avoid. The fix is arithmetic, not measurement — a
nominal em-box from (baseline, font-size) — which also works in detached hosts
where `getBBox` throws outright. Guard it with a fixture that poisons
`SVGTSpanElement.prototype.getBBox` to throw
(`engr_titleBlockWithoutTspanBBox`); a Chromium-only suite can absolutely
cover a Gecko-only defect that way.

**2. What Chromium returns isn't ink.** Its tspan bbox heights were 660/600,
360/320, 400/360 user units — all ≈1.107 × font-size regardless of which
glyphs are present, i.e. the font's ascent+descent (Times 0.891/0.216), not
the glyph extents the code's comments claimed. And it resolves those metrics
at WHOLE-pixel granularity: with Verovio's `definition-scale` making 1 CSS px
= 10 user units, ascent came back as 480 and 530 at font-size 540 and 600 —
`round(0.891 × 54)` and `round(0.891 × 60)` × 10, never the unrounded 481.1 /
534.6. Reimplementing the metric unrounded put the title baseline 3 units low,
which grew the header band 551 → 554, crossed a device-grid snap in
`headBottomOf` → `firstContentTop`, and pushed every system and section header
on the page down a whole 10-unit pixel — surfacing as two unrelated-looking
visual-baseline failures (`phase3_section_header`, `phase5_musicxml_barlines`)
whose diffs started at the section headers and had nothing to do with titles.
Quantizing ascent/descent to whole pixels ourselves reproduces the measured
geometry EXACTLY on all six of the header's readings, on every engine, with no
baseline reseed. When replacing a browser measurement with arithmetic, match
its rounding, not just its ratio.

## Verovio emits zero-size `g.accid` groups; a degenerate bbox is not geometry (2026-09-08)

`getBBox()` on some `g.accid` groups returns **0×0 at the element's local
origin**. Mapped into the page-margin frame those land at **(0, 0)**, so any
pass that treats every glyph box as ink sees "ink" at the top-left of every
system. The first run of `cb-instrgap.js` reported 90 cross-instrument
ink-floor violations and 96 of 113 systems needing a shift; **78 of the 90 had a
gap of exactly 0**, which is the tell — real ink does not touch to the unit
across three quarters of a document.

The guard belongs at the **consumers** (`!(box.right > box.left) || !(box.bottom
> box.top)`), which is exactly where `textlayout.ts` already puts it — **not**
in the box helper itself: a staff **line** is a horizontal path with zero bbox
height by construction, so rejecting zero-height boxes centrally deletes every
staff row and silently zeroes the whole measurement (observed: the same census
went from 96 systems to 0).

Corollary for any new geometry pass: a suspiciously round extremum (a gap of
exactly 0, a distance of exactly the frame origin) is a measurement artifact
until proven otherwise. Check the DISTRIBUTION of the outliers before reporting
a count — the shape of the 78 zeros identified the cause in one look, where the
headline "90 violations" read as a real finding.

## A stem's `getBBox` is zero-wide: stroked lines have no fill geometry (2026-09-29)

Verovio draws a stem as `<path d="M x y1 L x y2" stroke-width="20">`, and
`getBBox()` is FILL geometry — it ignores the stroke — so a stem measures
**zero wide** (144 of 164 stems on sonata p. 6). Every obstacle loop drops
width-less boxes (the guard the entry above calls for), so stems were silently
not obstacles anywhere. A single note's stem still counted through its `g.note`
box, which unions notehead and stem; a **chord's** stem hangs off `g.chord`,
which no obstacle selector names, so it counted nowhere. Symptom: the piano's
"cresc." centered in the grand-staff gap by `textlayout.ts` ran straight through
the left hand's up-stem (sonata p. 6, third system, m. 90: centered to the gap
midpoint, 430 user units down, onto a stem the clamp should have stopped at 149).
Deleting and re-entering the mark changed nothing — the tell that it was layout,
not import.

Fix shape: `strokedBox` (textlayout.ts) widens a box degenerate in ONE axis by
half its paths' `stroke-width`, at the obstacle consumers only (textlayout,
tielayout, instrgap). Not in `svgBox`: staff lines and barlines are the same
kind of stroked path, and every row and barline measurement is built on their
fill boxes — widening them centrally would shift every row by half a stroke.
A 0×0 box (the `g.accid` case) stays degenerate and stays dropped.

Open: `slurlayout.ts` has the same blind spot — its `OBSTACLE_SEL` names
`g.stem` and uses `g.notehead`, not `g.note`, so slurs skip EVERY stem — but it
excludes only the endpoint noteheads, not their stems, so counting stems there
needs an endpoint-stem rule first. Not changed.

Corollary: when a geometry pass "ignores" a glyph class, check that class's
bbox dimensions before checking the selector — `g.stem` was in every selector.

**A collision inventory built on bounding rectangles is a false-positive
generator (2026-09-30).** After the stem fix, `cb-markplace.js` still reported
11 mark collisions on the sonata; Max checked every one — none real. Four
over-reports compounded: a `g.note` box unions notehead and stem (the empty
corner beside the stem reads as ink); a sloped beam's box covers the triangle
under it; a `<text>` mark's box is its character cell (full ascent + descent);
and the x-test admitted obstacles a quarter unit to the SIDE of a mark as
overlapping. The rebuilt inventory measures exact convex shapes — glyph boxes
per `<use>`, per-character ink for text, the beam polygon itself, every
stroked segment widened by half its stroke — clipped to each ink rect's x-slab,
which gives the exact vertical gap or overlap for a flat-edged rect. Result on
Max's sonata: 0 collisions in 332 marks, closest approach 30 user
units; on the unfixed p. 6 it flags exactly the one real stem collision. Before
handing Max a collision list, run the true-positive check (the inventory must
flag a known collision on unfixed code) — a list he has to refute item by item
costs more than the bug.

## Wait for the PARTITION to stop changing, not for a busy flag (2026-09-08)

`pb.balanceJobActive()` is false **before the balance job is armed**, so
`waitFor(() => !pb.balanceJobActive())` satisfies instantly and hands back a
pre-settle layout. On the sonata the partition is still **31 pages / 115 lines
at t=0** and only reaches its final **30 / 113 at ~5.7 s**. Every early
measurement of a whole-document layout is therefore fiction, and it fails in a
way that looks like a real bug: mounts race a partition that is about to change
under them, leaving a stale extra page div and an apparently dropped system.
Four messages of this session went into "measures are vanishing" before Max
recognized the output as a state he had seen before HIS render settled.

Wait on the thing you care about instead — poll `pageStartIds` + `lineStarts`
until the signature is unchanged for several seconds AND `renderBusy` is hidden
AND `balanceJobActive()` is false AND `extentsJobState()` is null. The committed
probes (`cb-instrgap.js`, `cb-pagegrowth.js`) carry a `settleFully()` helper and
report a `settled` flag so a rushed number cannot be quoted again.

Corollary: a probe that mounts pages is not a passive observer. Mounting one
page alone, from a settled state, is the only reading shown not to perturb the
layout; `mountAllPages` both drives the repair cascade and exposes any
disagreement between the page-div count and the settled pins.

## The page-div count is frozen at the initial castoff (2026-09-08)

Page divs come from `this.tk.getPageCount()` at `loadData`, before any
post-process runs and before the partition settles. If the settled partition
ends up with FEWER pages than that castoff, the extra div stays and
`mountAllPages` renders one line short — the stale div sits empty. Ordinary
reading never notices (mounting the last page alone draws it correctly), but
**PDF export mounts all pages**, so it would export a system short. Found while
enabling `render/instrgap.ts`, whose taller systems shrink the sonata's settled
partition from 31 pages to 30.

## A deferred transform must be MEASURED in the frame it will be written in (2026-09-09)

`render/instrgap.ts` shifts an instrument down. For a `g.staff` it writes the
translate directly; for a `g.dynam`/`g.dir`/`g.hairpin`/`g.tempo` it cannot,
because `render/textlayout.ts` owns a mark's transform — so it records the
amount as `data-hkl-ishift` and lets textlayout re-run and compose
`translate(dx, dy + ish)`. That split is sound. What was not is that textlayout
kept measuring with plain `svgBox`: a tag is **not** a transform, so its staff
rows (real transforms) read POST-shift while the mark's own box read PRE-shift.
Every `dy` it derived across that mismatch already contained the shift, and the
write then added it a second time.

Result: every mark on a shifted instrument landed a whole shift low — on the
sonata, **79 of 115** grand-staff marks off center with a median error of 130
user units, and **27 collisions**, the worst putting a `pp` on the staff below
it and a `dim.` inside a tuplet bracket, both with the room they had asked for
sitting unused above them. The tell was exact: `cErr == ish` on every affected
mark (331 vs 330, 349 vs 350, 387 vs 390). **When a deviation equals a known
constant of the system to the unit, it is that constant being applied twice —
look for the second application, not for a placement rule that is subtly
wrong.** After the fix: 31 off center (median 2), 9 collisions, and the shift
DECISIONS unchanged (identical `ishValues`), which is what proves the fix
touched the composition and not the measurement policy.

Two corollaries, both cheap and both load-bearing:

- **A reset must restore ONE frame, not most of one.** `resetSystem` dropped
  the tag and subtracted the shift from staff transforms but left it baked into
  mark transforms, so a re-run measured shifted marks against unshifted bands:
  `dOwn` came out a shift too large and `dOther` a shift too small, the demand
  came out lower than the first run's, and the shift decayed across re-mounts.
  If a pass owns a term in someone else's transform, it owns removing it too.
- **Read a deferred tag with the same parser everywhere.** textlayout used
  `parseInt`, `pagefit`'s `alignStaffRows` `parseFloat`, on the same attribute.
  At zoom 75 the device grid is 40/3 user units, so the shift is fractional and
  the two would disagree by up to a unit — a mark drifting off its own staff at
  one zoom only.

Fixture `engr_instrGapCenteredDynamic` holds it: a single-staff instrument above
a grand staff (instrgap only shifts instruments BELOW a boundary, so the shape
matters), asserting both that the shift HAPPENED — otherwise the fixture passes
vacuously — and that the grand staff's own dynamic stays centered. The
whole-document inventory that found it was a mark-placement census; the
instrument-gap census could not see
this class of defect at all, because it only measures marks at an instrument
BOUNDARY and these were mis-placed inside their own grand staff.

## Verovio reserves an inter-staff row at ENGRAVE time; no DOM move gives it back (2026-09-09)

Two control events sharing `@tstamp`, `@staff` and `@place` are drawn by
Verovio at one x, stacked vertically, and **the inter-staff gap is sized to
hold that stack**. `render/textlayout.ts` had been un-stacking them in the DOM
since 2026-09-08 — correct horizontally, and completely powerless vertically:
the reserved row stays, so the sonata's p. 21 m. 99 kept a piano gap of 13.25
staff spaces where 7.75 does (Max: "far too much vertical space within the
grand staff").

What was probed on that system, each after a full re-render:

| change | inter-staff gap |
|---|---|
| `@ho=4`, `@ho=8` on the `<dir>` | 2120 → 2120 (glyph moves, gap does not) |
| `@vgrp=1` on both | 2120 → 2120 (nothing moves at all) |
| merged into one `<dynam>` | 2120 → 1710, bbox **1910 units tall** |
| the `<dir>` deleted | 2120 → 1160 ← the ceiling |
| `@tstamp` 1 → 1.25 | 2120 → **1240** |

**`@ho` is a draw-time offset and `@tstamp` is the layout-time anchor.** The row
reservation is computed from the anchor, so `@ho` moves the glyph out from
under a row that stays reserved. That distinction is the whole lesson: to
change what Verovio RESERVES you must change what it LAYS OUT, which means
touching the render clone before the engrave, not the SVG after it.

Two traps found on the way:

- **`@vgrp` did nothing at all** — not "aligned them imperfectly", nothing
  moved. Do not reach for it to co-locate control events in this Verovio build.
- **Merging into one `<dynam>` is a false economy.** `<dynam>p dim.</dynam>`
  does render as one row with the SMuFL glyph plus italic words (and `<rend>`
  changes nothing — plain text gives byte-identical output), but the group's
  bbox comes back **1910 units tall** where a plain dynamic is 275: the box
  spans the glyph font's em box and the text font's together. Every downstream
  measurement — centering, ink floors, extents — reads that box.

Corollary for fixtures: a minimal document does NOT reproduce a spacing
inflation. `engr_unstackReclaimsGrandStaffGap` measured 8.69 staff spaces with
the pass on AND off with one dynamic + one word, and 11.81 both ways after
squeezing the staves with ledger lines — Verovio's `spacingStaff` floor already
holds two rows, so nothing was gated. Only a FOUR-row stack exceeded the floor
(14.56 stacked vs 8.69 separated). When a fixture for a spacing bug passes
identically with the fix reverted, the document is too small — check the
counterfactual before believing the gate.

## Verovio's "hide empty staves" is note-driven and global; `condense` defaults to a heuristic (2026-09-11)

Verovio's `condense` option (`none | auto | encoded`, default `auto`) does NOT
give per-region control of empty-staff hiding. Read from `develop`:
`Score::ScoreDefNeedsOptimization` optimizes when `scoreDef@optimize="true"`,
or — `auto` with no `@optimize` — whenever the scoreDef has more than one
`grpSym`; `ScoreDefOptimizeFunctor::VisitStaff` then hides a staffDef on a
system unless some measure's staff contains a `<note>` (or a `<clef>`, or —
only with `condenseTempoPages` — the measure has a tempo/fermata, which forces
ALL staves visible, the reverse of what the option name suggests). `encoded`
differs from `auto` only by skipping the grpSym heuristic; `staff@visible=
"false"` is consumed elsewhere (`ScoreDefSetCurrentFunctor::VisitMeasure`) as
barline-drawing flags and never frees the vertical slot. Consequences: (1) a
Composer scoreDef with two group symbols would have silently started hiding
rest-only staves — `condense` is now pinned `'none'`; (2) per-region hiding has
to be done by re-rendering a system with the staves filtered out
(render/hiddenstaves.ts).

## A single-system window cuts spanners: expand it like the splicer does

Rendering one system alone (leader stub + its measures + trailer stub) drops
any tie/slur whose other end is in a neighboring system — Verovio warns
"Unable to match @tie of note …" and omits the segment. The composer-test
CONSOLE invariant counts that warning as an error, which is how it surfaced.
Any window render must run `expandForSpannersOnce` + `expandForEndings` over
its measure range (extra measures on the right pinned as their own line so the
target system keeps exactly its measures), as `pagesplice.trySplice` does.

## Fixture durations are MEI `@dur` strings, not the entry-key digits

`insertChordAtCursor({ duration: '5' })` is not a quarter — the keyboard digit
5 means quarter, but the model API takes the MEI value (`'4'`). A `'5'` yields
odd tied rhythms whose ties then cross window boundaries and trip the CONSOLE
invariant three fixtures away from the cause.


## A status line is not evidence the overlay drew anything (2026-09-11)

Composer's beat selection printed `Sel: V1 M1 (1 beat, …)` while the score
showed nothing: the status is formatted from `state.selection` in
`setStateAfterSelectionChange` BEFORE any drawing, and `selectionOverlay.update`
silently returned `[]` for the same state. The voice cursor is hidden in select
mode by design, so the user saw a mode with no indicator at all — reported as
"a selection was completed, but no box appears and the cursor is also
invisible." Two lessons:

- **`<space>` placeholders and `<mRest>` are not cursor stops**
  (`model/cursor-location.ts layerStops`). Any code that scans `flat[a..b]` for
  content — the overlay's `selectionMeasureRange` did — meets an EMPTY span on
  every empty bar, every empty voice, every imported whole-measure rest, and
  the remainder of every partially entered bar. That is the common case while
  composing, not a degenerate one; it needs a tick-based fallback, not `null`.
  Relatedly, a `g.space` renders with an empty bbox, so a placeholder can never
  anchor geometry — anchor on the previous element's right edge (what the voice
  cursor does).
- **Fixtures for a visual affordance must assert the pixel half.** Every prior
  `sel_*` fixture asserted `state.selection` and started from a filled beat;
  the two `visualSel*` fixtures were the only ones counting
  `rect[data-selection-rect]`, and both used a full measure. A feature with a
  state half and a drawn half needs at least one fixture per entry path that
  counts the drawn elements and checks their geometry against the rendered
  score (`sel_beat_enter_*`, `sel_beat_lastNote_hugsNote`).

## IntersectionObserver entries are DOM-order snapshots — the callback must not do the work (2026-09-11)

The page-view lazy mount used to run `mountPage` for every intersecting entry
inside the observer callback. Two things about those entries made that the
whole "3 s to mount a page" complaint: they describe intersection AT
OBSERVATION TIME, and they arrive in registration (= DOM) order. So a clean
jump to page 5 mounted page 4 first (its bottom edge 20 px inside the ±100 %
margin, and earlier in the DOM) and the visible page waited 166 ms behind it;
a scrollbar drag from page 20 to 3 mounted 15 pages — every one that had swept
through the band, all still `isIntersecting` in the delivered batch — for
2.75 s before drawing page 3, and the idle window then evicted 16 of them.
Rule: an observer callback only WAKES a scheduler. The scheduler re-reads
geometry against the CURRENT scroll position, does ONE unit of work per
animation frame (so a paint lands between units), visible-first, and drops
candidates that have left the band (they stay observed, so the observer
re-wakes it if they return). `render.ts pumpMounts`.

Corollary — **sample scroll velocity from the `scroll` event, not from the
consumer's own frames.** The first cut stored scrollTop per pump frame and
reset it when the pump went idle; the pump goes idle after every frame of a
drag, and the idle mount window ALSO runs between drag frames (idle time
exists there), so both consumers saw a "fresh jump" every frame and the drag
got WORSE (9–15 mounts). One shared source (`viewportMoving`: event samples,
displacement over 400 ms, settled 120 ms after the last event), consulted by
every consumer that can mount.

## A synchronous warm followed by a pass that can mark pages stale leaves them unwarmed (2026-09-11)

`settlePaginationForAdoptedPartition` ran the extents job synchronously (its
first slice is the toolkit warm) and THEN `repairAtMount` over every page; on
the sonata the repair's cascade re-paginated from page 15 on and marked
15–31 stale (`markPagesStaleFrom`). Nothing warmed after that, so the user's
first scroll into the back half paid the whole-document serialize + pin +
`loadData` (+784 ms) on top of the mount — invisible to every fixture (small
docs never spill) and to the battery (it `mountAll`s). Rule: after ANY pass
that can add to `stalePages` (repair, cascade, partition commit), re-check
"is some UNMOUNTED page stale?" and re-arm the idle warm
(`rearmWarmIfStaleUnmounted`); `mount-drag.js` reports `staleAtStart` so the
sonata catches the next such gap. Found by wrapping the renderer's methods in
a page and re-importing the sonata — the trace showed `runExtentsJobNow` at
stale=0 followed by `repairAtMount` at stale=17, which no amount of reading
the code had made obvious.

## A failing non-visual assertion makes the composer-test runner re-engrave — read the splice invariant after fixing the assertion (2026-09-11)

When a fixture fails any non-visual check, `run.mjs` shoots the live page
AND a full re-engrave of the same document for the diff heatmap. That
re-engrave lands in the render ledger BEFORE the splice invariant reads it,
so the report also says `1 full render(s) during the fixture's own edits:
(unattributed)`. The full render is an artifact of the failure, not a
second defect: the manual-line-break visual fixture reported exactly this
while its only real problem was an assertion reading `renderLedger()` after
the runner's post-setup `clearRenderLedger()` (setupKeys renders happen
BEFORE that clear — assert the owner's `lastDeriveReason` instead). Fix the
first failure, re-run, and only then believe a splice-invariant failure.

## A cached-partition restore must carry the width caches — zoom emptied them and the balancer went silent (2026-09-12)

Symptom: at zoom 50 %, a lock after a system's first measure left the bar
orphaned on its own stretched line; at 100 %, or when the score was imported
already at 50 %, it folded into the previous system. `lastBalance.reasons`
said `naturals incomplete` and `pageBreaks.naturals.size` was 4 of 446.
Cause: a zoom round-trip hits the renderer's partition cache and restores the
lines through `adoptPartition`, whose `invalidate()` also emptied `naturals`
and `sigWByCtx`; the cached entry was already `balanced`, so the idle warm
job was not re-armed, and the edit-path balancer — which correctly refuses to
work on partial data — declined every section-final defect until reload. The
widths are in Verovio's logical units, identical across zoom presets (`unit`
is constant) and independent of the page rectangle, so the cache entry now
carries them (`OwnerWidths`) and the restore hands them back. General rule:
any path that restores owner state without a derive must restore ALL of it —
a partial restore is a silent downgrade the gates do not see, because every
gate the suite runs starts from a fresh derive. Fixture:
`page_zoom_roundtrip_keeps_widths`, `lock_after_zoom_reflows`.

## An amplitude gate is not an onset detector — sampled pianos carry a pre-strike plateau (2026-09-12)

Symptom: playing the Korg SP-250 `.hki` on the Lumatone felt laggy and uneven,
worse when playing loud. No single factor was conclusive by ear. A
whole-instrument audit (every sample, one table — never a "worst" sample)
showed the engine's load-time trim landed 10–50 ms BEFORE the strike, with the
delay growing with velocity and differing by up to 47 ms between notes of the
same layer. Every sample has a low-level pre-strike segment (~−23 dB rel. the
attack peak, harmonic to the note, ramping up into the strike) that a fixed
amplitude gate cannot distinguish from the attack. Lessons: (1) trim to a level
RELATIVE to the sample's own attack peak, on a short envelope, never to an
absolute amplitude — see `findPerceptualOnset`; (2) the manifest `trimStart`
HKLO writes for decay samples is ignored by the engine, so fixing it in the
orchestrator alone would have changed nothing audible; (3) before blaming a
processing stage, reproduce it synthetically — the Wiener denoiser was the
obvious suspect and a 20-line tone-burst run through the real `wiener.ts`
cleared it in one pass (pre-echo ≤15 ms at −40 dB, nowhere near the plateau);
(4) constant latency and variable latency are different problems — the
variable part (per-note, per-layer) is what destroys evenness, so measure the
per-sample spread, not the mean. Verification is the audit re-run from the
new start point: time to −12 dB rel. peak per sample should sit at 1–2 ms with
a spread under 5 ms across the set.

## A gain ramp on the automation timeline does not protect a source whose start can be clamped (2026-09-12)

Symptom: after the perceptual-onset trim landed, occasional clicks on note
onsets that were not there before. `sNoteOn` schedules `source.start(startT)`
and the attack ramp `setValueAtTime(0, startT) → linearRamp(vol, startT+4ms)`
at the same instant, 5 ms ahead for decay instruments. Web Audio clamps a
past-dated `start` to "now" and begins reading from the offset — it does not
skip into the buffer — while the automation timeline is evaluated at true
time, so under a late delivery the ramp has already run when the first PCM
sample renders: a full-gain step. The race was always there; the old
−34 dBFS gate kept the step 24 dB smaller and inaudible, and the tighter trim
made it audible. Lesson: anything that must be true at the FIRST rendered
sample of a source (silence, a fade-in) belongs in the PCM, not on the
automation timeline, unless the start is anchored on the audio clock with a
lead that can never be missed. `bakeOnsetFade` puts a 3 ms raised-cosine into
the decoded buffer at the onset; the ramp stays as belt-and-braces. Corollary
for future onset work: tightening a trim can expose every downstream
assumption that the first sample is quiet.

## A peak-normalization target is a convention, not a ceiling — don't lower the set to defend it (2026-09-12)

The analyzer's −18 dBFS / −3 dBFS-peak gain finder is two rules in one, and
on a percussive sample set the peak rule wins on nearly every sample
(127/144 on the SP-250), so the "normalized" loudness is really the crest
factor. When a perceptual re-gain then needs to BOOST a quiet note, the
reflex is to keep every sample under the old peak target by shifting the
whole set down — which trades 143 notes' consistency for one transient that
may never even reach the limiter at the velocities its layer actually plays.
Evaluate the PLAYED peak at the top of the layer's velocity zone, report it,
and let the master limiter own the edge case (Max's ruling). Related: when
you correct with one loudness exponent (phon rule, 10 dB per doubling) and
re-measure with a model that has another (the lite Bark model's gain^0.46),
you will see a residual that is not a bug — state which exponent the
prediction uses and expose the strength as the ear-trim knob.


## A fixture that sets up in the wrong ORDER tests the wrong code path (2026-09-13)

Every scroll-view fixture in `test/composer-test/` built its document in **page view** and switched to scroll afterwards. A view switch full-engraves, so each one asserted against a freshly correct SVG and the **splice path was never live when it looked**. Two defects hid behind that for months — including one (`scrollPieceEndReachable`) whose assertions were *exactly right*: it already checked that the final barline and past-end cursor fit inside `scrollWidth` and the overlay. It just never ran them against a spliced render.

The tell is setup ordering, not assertion content. When a fixture covers an incremental path, **the state it is incremental from has to be established first, and the edits made after**. Reversing those two lines is the difference between watching a splice and watching a full engrave — and the fixture passes either way, so nothing tells you.

Corollary: a fixture that means to exercise a splice must **pin the SVG root element's identity across the edits**. Without it the fixture silently becomes vacuous the moment anything forces a full re-engrave. `scrollTypingGrowsBounds` does this via `window.__scrollRootStable`.

## A scroll-mode visual baseline was only ever its first window (2026-09-14)

`captureBeyondViewport` expands the **document**, never an inner scroller. `#score` is `overflow:auto`, so anything past the browser window is dark capture fill. Page mode has resized the viewport since 2026-08-30 for exactly this reason; **scroll mode was deliberately left alone** on the reasoning that a continuous system can be ~190 000 px wide — and the cost of that exemption is that every scroll baseline was a shot of its first ~1600 px with the remainder fill.

That is worse than no baseline. The shot is the right *size* (the clip is the content union), so it looks like whole-score evidence, and it looks **identical whether or not the geometry past the window is correct** — which is precisely the thing a scroll-bounds fixture exists to check. Caught by Max eyeballing a baseline I had surfaced as proof the fix worked.

Scroll captures now resize like page captures, clamped to `SCROLL_VP_MAX_W/H`, and a capture that hits the clamp sets `meta.truncated` so a partial shot is never silently read as full coverage.

General form: **when a capture path carries a documented exemption, check whether the exemption also disables the evidence.** An unbounded dimension is a reason to clamp and say so, not a reason to skip the resize.

## Assert the RENDERED layer, not just the model or the internal coordinates (2026-09-14)

`assertScrollSystemCoherent` originally checked the SVG `viewBox` against the content — in SVG user units. That is one indirection short of the symptom. The bug users actually hit was in px: the root `<svg>` kept a stale `width`, so `#score` had **no scrollable extent** and the content was *unreachable*, not merely clipped. A regression breaking only the `viewBox` → `pinExactScale` link would have satisfied every user-unit check and still shipped a cut-off score.

The assertion now also checks the root `<svg>`'s rendered right edge, `#score.scrollWidth`, and the cursor-overlay width against the content's right edge in content coordinates. Same family as the fixture-ordering lesson above: a check one layer above the symptom passes for the wrong reason.

Related: assert **every step**, not the end state. `scrollTypingGrowsBounds` probes after each of its 12 inserts and asserts the tightest one; an end-state check passes a splicer that is wrong for eleven edits and right on the twelfth.

## Regex escapes are eaten inside the test libs' template literals (2026-09-13)

`test/composer-test/lib/assertions.mjs` and the `setup:` bodies in `fixtures.mjs` are **untagged template literals** injected into the page as strings. `\s`, `\d`, `\(` are NonEscapeCharacters there: they are not a syntax error, they silently become `s`, `d`, `(`. A regex written the obvious way —

```js
/translate\(\s*(-?[\d.]+)[\s,]+(-?[\d.]+)\s*\)/
```

reaches the page as `/translate(s*(-?[d.]+)[s,]+(-?[d.]+)s*)/`, which matches nothing and fails silently. Double every backslash (`\\s`, `\\d`, `\\(`), or avoid the regex entirely (`viewBox.trim().split(' ')` rather than `.split(/\s+/)`).

No helper used an escaped regex before this, so there was no precedent in the file to copy. Verify with:

```
node -e "import('./test/composer-test/lib/assertions.mjs').then(m => new Function(m.ASSERTION_LIB))"
```

which catches a parse break, and then eyeball the emitted regex — a *silently wrong* regex still parses.

## A terminal give-up turns a start-order mistake into a phantom routing bug (2026-09-15)

The overlay publisher dials the relay with `giveUpAfter: 3` and 500/1000 ms backoff, and give-up sets `closed = true` **permanently** — no focus retry, no revival when the relay finally appears. So an HKL tab loaded with no relay listening stops publishing ~1.5 s in, for the life of that page, and the only cure is a reload.

What makes this expensive is the shape of the symptom, not the mechanism. The subscriber retries forever and reconnects on its own, so the overlay half always looks healthy; only the performing half dies, silently, with a connection-refused that Chromium doesn't even surface. And the tab most likely to predate the host is a **dev** one left open across restarts, while production gets opened fresh at stream time. The result reads as "the overlay only mirrors production, not localhost:5170" — a routing story. `resolveOverlayWsUrl` sends both origins to `ws://127.0.0.1:5190` by exactly the same branch; there was never a dev/prod split to find.

Two things kept the wrong story alive: the file header in `overlay-ws.ts` still described a *local page → same-origin* rule the code had stopped implementing (and since the dev proxy has no relay, that rule would have explained the symptom perfectly), and both the architecture doc and the user guide asserted that "the relay being up is what activates it" — stating the false model outright. Stale comments don't merely fail to help; they supply a plausible cause and stop the search.

General form: **when a client gives up permanently, the start order becomes part of the contract — document it where the user reads, not only where the constant is defined.** And when a hypothesis needs a code path to exist, read the path before believing the story; a comment is not the path.

## `scrollTo({behavior:'smooth'})` is not portable for a follow-the-music scroller (2026-09-15)

The two engines disagree about what a **second** smooth scroll means while a first is still running, and the disagreement is invisible until something retargets at note rate.

- **Firefox** models smooth scrolling as a mass-spring-damper and *preserves the current velocity* when the destination moves. A stream of destinations arriving a note apart reads as one continuous glide.
- **Chromium** replaces the running animation with a fresh ease-in-out curve starting **from rest**, whose duration scales with the remaining distance. Measured: 42 ms for 10 px, 131 ms for 80 px, 565 ms for 1200 px — roughly √delta.

Retargeting 60 px every 120 ms in headless Chromium, the per-frame deltas are:

```
3 23 19 7 5 2 1 0 0 | 3 23 19 7 5 2 0 | 3 23 19 8 4 3 0 | ...
```

An accelerate-from-rest/decelerate-to-rest burst of 5–7 frames, then dead frames. **31–50 % of all frames do not move**, and per-frame velocity has a coefficient of variation near 1.0. That is the whole "extremely jerky OBS scroll" — not a dropped animation, just a fast hop with a stall behind it.

Two things made this hard to attribute. OBS *looks* like the culprit because a Browser Source drives rAF at the source FPS, so at 30 fps the 5-frame burst becomes 2–3 frames and reads as a pure jump — it amplifies without causing. And the natural first guess, "the animation is being canceled between notes", is wrong in a way that survives casual inspection: the animation completes every time, it is just short and followed by dead air.

**No browser exposes smooth-scroll duration or easing** — no CSS property, no API option. So matching Firefox means not using the native animation at all. The fix is a hand-rolled velocity-continuous animator (`@hkl/notation/scroll-follow.ts`).

One trap inside that fix: the obvious semi-implicit Euler spring step is **unstable at exactly the frame rate that matters**. With spring constant 1000 (ω = 31.6) and dt = 1/30 s the update matrix has an eigenvalue of −1.83, so a 30 fps OBS source would oscillate and diverge rather than glide — a bug that would never appear on a 60 fps desktop. Critical damping has an exact closed-form solution for a target held constant across the frame; use it and the problem disappears at any dt.

General form: **when animation is driven by an external event stream rather than a single gesture, the engine's retarget policy — not its easing curve — is what you are actually depending on.** And verify a timing fix at the frame rate of the slowest consumer, not the fastest.

## Verify a scroll/animation fix by per-frame deltas, not by watching it (2026-09-15)

"Looks smoother" does not separate a fix from a placebo, and the failure mode here is specifically *sub-100 ms* structure that the eye integrates into a general impression of jerkiness. Two numbers settle it, sampled per rAF over a steady retarget stream:

- **zero-frame fraction** — frames where the scroll offset did not change at all. Native Chromium: 31–50 %. Spring animator at note rate: **0 %**.
- **velocity CV** (stdev/mean of per-frame movement, over moving frames). Native: 0.86–1.02, i.e. per-frame speed varies as much as its own mean. Spring: 0.32–0.39.

Both are cheap to collect headlessly with a throwaway page and CDP (`Runtime.evaluate` + a rAF sampler); no dev server and no OBS needed to reproduce or to prove the fix. Measure the **real module**, not a re-typed copy of the algorithm — transpile the actual source and inline it, or the probe drifts from what ships.

## State filed by what triggers it, not by what it is, breaks the consumer that has only one of the two (2026-09-15)

The re-strike blink lived in `state/audio.ts` as `rearticulateFlashUntil`, set from `audio/engine.ts`.
Both choices were locally reasonable — a MIDI strike triggers it, and the helper sat next to its
caller — and the field is pure render state: "paint this key unselected for 60 ms." It was the only
member of that module with no audio in it, and the audio engine's only reason to import the renderer.

Nothing was wrong until a second consumer appeared with exactly the opposite shape. The OBS overlay
renders keys and excludes the audio engine **by design** (that exclusion is what keeps the lean
bundle lean), so it could reach neither the state nor its setter, and re-strikes silently never
blinked there. The misfiling *was* the bug; the missing feature was a symptom.

The trap on the way out is that the shortest fix follows the existing shape. Publishing the blink
from the audio engine and moving the duration constant into `state/audio.ts` works, is a smaller
diff, and would have left an audio-free renderer writing into audio-engine state to make a key blink.
Moving the state to `state/selection.ts` (beside the `selectedKeys` it modifies) and putting the one
entry point in `render/key-flash.ts` made the overlay handler three lines with no audio import, and
cost the lean bundle +80 bytes.

Two tells that generalize. **A field that is the only one of its kind in a module is misfiled** —
here, one plain `Record<KeyId, number>` among `AudioContext` / `GainNode` / `BiquadFilterNode`.
And **a module whose sole import of another layer serves one function is pointing at that function** —
`engine.ts` imported `draw` for nothing else, and removing the flash removed the import entirely.

## A blink that leaves the model unchanged needs a pixel assertion, not a state assertion (2026-09-15)

A re-struck key never leaves `selection.selectedKeys` — the flash is subtracted at paint time. So
every natural model-state check ("is the key lit?", "did the lit set change?") passes identically
whether or not anything is drawn. That is why the overlay went so long without mirroring the blink:
the state it mirrors was, correctly, never out of sync.

`test/overlay-inspect/flash-mirror.mjs` samples `canvas.toDataURL()` every frame across the blink and
asserts the lattice changes and then changes back. No coordinate knowledge is needed — an exact pixel
signature per frame catches "state moved, pixels didn't" regardless of where the key is. It spawns
its own overlay-host on a throwaway `HKL_OVERLAY_PORT` and its own Chromium, so it can't overwrite
the retained state a live OBS source is reading on `:5190`.

**Verify a gate by breaking it.** Stubbing the subscriber's `flash` case out and rebuilding made it
fail with "canvas NEVER changed after the flash message" — which is what separates a gate from a test
that would have passed all along. Do this once for any invariant asserted over pixels; the cost is
one rebuild and it is the only proof the assertion is load-bearing.

## System-initial furniture belongs to the POSITION, not to the measure (2026-09-17)

Verovio draws the system-initial clef, key and meter **inside the first measure's `g.staff`**, and
gives that measure the staff lines that reach back to the system origin. Every later measure is drawn
without any of it. So "the score start" is not a property of a particular measure — it is a property
of *being first*, and it moves whenever a different measure becomes first.

The scroll splicer's diff is a prefix/suffix comparison over `(id, signature)` pairs, which describes
a measure deletion perfectly and says nothing about position. Deleting a pickup (backspace at the very
beginning) produced old run `[0..0]` / new run EMPTY — remove one measure, import none — so the
promoted measure kept the mid-system rendering it already had: no clef, no meter, and staff lines
starting a measure-width in. The brace and the system's left line are `g.system`-level children that
measure surgery never touches, so they stayed at the origin, and the symptom read as "the staff
heading disappeared" rather than "a measure was not re-engraved."

Two rules follow for any splicer whose unit is the MEASURE:
- a run that starts at index 0 must be widened to **contain** the incoming first measure, in both
  directions (a prepend demotes the old first measure, which must lose its furniture);
- the anchor splits in two. The sub-render's anchor is its own first measure, whose frame sits at the
  origin; the persistent anchor must be whichever measure is first **today**. They are the same id for
  an ordinary content edit at measure 0 and different ones exactly when the edit changes which measure
  starts the score — the case that needs it. Using the new id on both sides anchors the incoming first
  measure on the position it occupies while still *second*, which reproduces the same blank run-up.

Page view was never affected: its splice unit is the SYSTEM, so the first line is re-engraved whole
and the furniture comes along for free. **A per-measure splicer and a per-system splicer do not have
the same correctness conditions** — a rule proven for one does not transfer.

`assertScrollSystemCoherent` had passed throughout, because every check in it was a Y check (staff-row
agreement, brace and left-line y, box coverage) and the entire defect was in X. When a helper is the
shared gate for a whole class of fixtures, ask which AXIS it actually constrains before trusting it.


## A self-consistency capture must fix the viewport BEFORE building the state under test

Diffing a spliced page against a full re-engrave of the same document produced a heatmap full of
red — every barline shifted by a fraction of a pixel and the cursor had moved — which reads exactly
like a layout defect. It was the capture. `setDeviceMetricsOverride` was applied before the first
screenshot and was still active when the re-engrave ran, so the "before" state had been built at
1600px and the "after" was engraved at ~2200px. A re-engrave at a different width re-justifies every
system and re-anchors the cursor to the new geometry.

Fix the viewport once, before the state under test exists, and the same pair came back **diff = 0**.

Two tells that it was the harness and not the code, both available without a screenshot: the scroll
delta was 0, and the `g.barLine` rects were 0-delta in *viewport* coordinates. If the pixels disagree
but the measured geometry agrees, suspect the camera. (The earlier "diff the flows before
hypothesizing" lesson is the same shape — this is its capture-side twin.)

## The system bbox is not the justification budget

`getBBox()` on `g.system` returns ink extent, which includes ~222 SVG units of stroke overhang that
the per-measure naturals do not carry (measure bboxes sum to the content width, 220 short of the
system's). Dividing naturals by a budget measured that way makes every fill ~1.2 % too small — enough
to push a legal line under MIN_FILL and collapse a section. The budget is page geometry:
`(pageWidth − marginLeft − marginRight) × 10`, constant-verified across six page sizes and margins.
**Do not mix a bbox-derived denominator with bbox-derived numerators taken at a different level.**

## The first measure already contains the leading clef/key/meter

In an unwrapped render, measure 0's bbox starts at x = 0 and the clef sits at x ≈ 99 *inside* it
(3963 units against 2930 for a plain measure). Adding a separately-measured `sigW` on top counts that
block twice and costs the first line a measure. Later lines genuinely do get a block no natural
contains, so the two cases are not symmetric.

**The instrument-name indent is a different quantity again, and is measured from the staff's left
edge** — not by differencing first-measure offsets between systems, because later systems carry a
measure number that hangs left of the staff (system bbox x = −220). Differencing gave 1690 where the
truth was 2009.

## `run.mjs` with no arguments is the FAST tier, not the gate

`node test/composer-test/run.mjs` runs 54 fixtures; the gate is `run.mjs full` (496), which is what
`pnpm test:composer` invokes. A clean fast-tier run says nothing about the page-view balancer fixtures,
which all live in the full tier. Related: piping the suite through `timeout … | tail` hides its exit
status — the run prints `N/M passed` and `[ELIFECYCLE] … exit code 1`, so read the counts, never the
shell's status.

## Backticks inside a fixture assertion break `fixtures.mjs`

Assertion bodies are template literals, so a backticked identifier in a *comment* inside one closes the
string and the whole module fails to parse with something unrelated-looking ("Unexpected identifier").
Hit twice in one session. Write `applied >= 1`, not the backticked form, inside an assertion.

## One predicate answering two different questions — page-view pagination could never grow past page 1 (2026-09-18)

`PageLineBreaks.paginationOwned()` (`pageStartIds.length > 1`) was written for the PIN question: are we
emitting `<pb>`, or is Verovio paginating? It was then reused as the gate on the pagination REPAIR
(`Renderer.repairPagination`, `repairAtMount`), where the question is different: is this partition's
overflow ours to fix? On a ONE-page owned document the two answers diverge — no `<pb>` is pinned
(`pageSet()` is null), but the painted strategy is still `'encoded'`, which does no height-based
pagination at all, so nobody paginates it unless we do. The cascade therefore returned `true`
("landed, nothing to repair") without ever calling `foldOf`, and because the cascade is the ONLY thing
that can add a page on the splice path (`overflowingPage()` runs on the full-render branches alone),
this was a **self-perpetuating trap**: growing to two pages needed the cascade, and the cascade needed
two pages. Composing into an empty score piled every system past the bottom of page 1 forever, silently,
with `lastCascade` all zeros and not one console warning. Measured: 161 appended measures rendered as
1 page / 21 systems live, against 4 pages for the same document full-rendered — so live composition and
import disagreed, which is the contract the whole splice architecture exists to keep. The fix is to stop
overloading the predicate (`paginationRepairable()` = `ownershipActive() && pageStartIds.length >= 1`),
not to loosen the old one, because `pageSet()` still needs the strict answer. Generalizes: when a
predicate's NAME and its USE ask different questions, the gap is a silent behavior hole, and the tell is
a boolean whose doc comment has to explain two things.

## A fixture that asserts its own precondition cannot see the state that breaks it (2026-09-18)

`pageSpliceNewPageAtEnd` is the fixture for "composing past a full last page creates a new page", and it
passed throughout the year the bug above was live. Its third line is
`if (!st0 || !pb.paginationOwned()) return { ok: false, ... }` — it pre-builds a 400-chord multi-page
score and bails unless pagination is already owned, i.e. it asserts the absence of the very state that
fails. It could only ever test N→N+1 for N≥2. A precondition that narrows a fixture to the healthy case
is invisible in a green suite; the only signal was the *starting* state nobody had written a fixture for.
When a mechanism has a bootstrap case (zero→one, one→two, empty→populated), the fixture must START there
rather than arrange its way past it. The replacement (`pageGrowFromOnePage`) begins at the BLANK document
and was confirmed to fail without the fix ("step 13: page 1 drawn past its paper") before being kept —
a regression test never verified to fail is a regression test you do not have.

## Verovio can paginate past the owner's page index on documents with user `<pb>`s (2026-09-18)

Exposed the moment the repair started covering one-page documents: `pageVirt.pageCount` (from
`tk.getPageCount()`) can exceed `pageStarts().length`, because a user `<pb>` in the model paginates the
render whether or not the owner adopted a page start for it. The cascade indexes pages through
`pageStarts()`, so page 2 of such a document resolved to `pFirst === undefined` and the whole cascade
hard-failed with "page start is not a partition line" — making `repairAtMount` warn on two documents
(`phase3_pagebreak`, `phase3_cursor_across_pagebreak`) that were laid out perfectly well. A page BEYOND
the owner's index is not corruption, it is simply not ours; it is skipped. A page INSIDE the index whose
start is not a line start still fails, because that one really is corruption.

## `breaks:'line'` silently discards `<pb>` — so anything that repaints with it deletes the user's page break (2026-09-18)

Measured on byte-identical data holding one user `<pb>`: `'line'` → 1 page, `'encoded'` → 2, `'auto'` and
`'smartSb0'` → 1. Only `'encoded'` honors `<pb>` at all. The refill picked `'line'` whenever the owner held
≤ 1 page start, so Ctrl+B painted two pages on the derive and the very next note repainted one — with the
`<pb>` still in the model and still in the pinned MEI. The tell was that `paintedBreaks()` reported
`'encoded'` while the render showed one page: the strategy that actually paints a refill is
`refill.strategy`, not `paintedBreaks()`, and they disagreed. When a render contradicts the mode you think
it used, find every place that chooses a mode before concluding Verovio is at fault.

## A tolerance expressed in USER UNITS is zoom-dependent in pixels — `TOL 10` is half a pixel at zoom 50 (2026-09-18)

The splice reference gate's `TOL` is 10 SVG user units, documented as "one device pixel". That holds at
zoom 100, where `scale` 100 gives 0.1 px per unit. At zoom 50 the measured ratio is **0.05 px per unit**
(`getBoundingClientRect().width / getBBox().width` on a live measure, dpr 1), so the same constant is a
HALF-pixel tolerance — the gate is twice as strict, in visual terms, at the zoom where Verovio's spacing is
least like zoom 100's. A 15-unit width divergence there is 0.75 device px, which is why the pixel heatmap of
the same pair came back diff=0. Read a units-based tolerance as a pixel budget only at the scale it was
calibrated for.

## The `lock_after_zoom_reflows` gate failure is a STAFF-LINE OVERSHOOT in the reference host at zoom 50 (2026-09-18, FIXED)

Run to ground. The gate throws on the first divergence, which made it look like a single measure on system 0;
a whole-document inventory shows it is **the last measure of EVERY system**, uniformly, and nothing else
(14 of 18 measures exact, `dRelX` 0 everywhere, music content edge identical, final barline at the same x in
both). The element that sets the divergent edge is `g.staff`, and the paths say it outright — same measure,
same id, both sides through the gate's own postProcess → decorate → alignStaves pipeline:

    live  M14353 1373 L18785
    ref   M14353 1373 L18800.000000000116     (barline in BOTH: M18783 ... L18783)

So the music, the spacing and the bar line agree exactly; the REFERENCE simply runs its staff lines ~17
units past the final bar line where the live page stops 2 units past it, and the float residue marks the
reference value as computed rather than snapped. It is **zoom-50-only** — the same inventory at zoom 75 and
zoom 100 reports zero divergences — and it is **not the splice**: a full re-engrave into the live container
still measures 18785, so the pair that disagrees is live-container vs offscreen-host, not spliced vs fresh.
At 0.05 px per unit (zoom 50) the 15 units are 0.75 device px, which is why a pixel heatmap of the pair is
empty.

**The cause is `snapSystemRightEdge` (render-presets.ts) snapping to the ABSOLUTE device grid.** It ends
with `const ctm = ref.getScreenCTM(); const deviceX = ctm.e + staffEnd * ctm.a; const deltaUser =
(Math.round(deviceX) - deviceX) / ctm.a;` — `ctm.e` is the element's position ON SCREEN, so the snap target
depends on where the host sits in the viewport. Measured at zoom 50: the live page has `ctm.e` 322.75 and a
staff end already at device-x 1262.0 (fraction .0, delta 0), while the gate's reference host at
`left:-99999px` has `ctm.e` −99928.75 and lands on fraction .9 (delta +2 from a different raw end). Two
hosts therefore snap the same staff end to two different pixels.

**Why zoom 50 and not zoom 100** falls straight out of the arithmetic. One snap moves at most half a device
pixel, so two hosts can disagree by at most a whole one — `1 / ctm.a` user units: **10 units at zoom 100,
13.3 at zoom 75, 20 at zoom 50**. TOL is 10 (one device pixel at scale 100). So at zoom 100 the worst case
EQUALS the tolerance and the gate can never trip; at zoom 50 it is twice the tolerance and trips whenever the
phases differ enough (observed 15). Zoom 75 is borderline at 13.3 and should be expected to fail
intermittently, by phase luck, rather than never.

**There was already a precedent for the fix, on the other axis.** `Renderer.originPhaseOf` reads
`((ctm.f % 1) + 1) % 1` — the fractional device Y — from the LIVE page's `g.page-margin` and the gate hands
it to `alignStaves(refHost, phase)`, with the comment "aligning the reference by its own (offscreen,
unscrolled) phase instead leaves a residue of up to a device pixel per system". That was this bug, verbatim,
for vertical staff ROWS; the horizontal edge snap had never got the same treatment.

**Fixed** by building the horizontal twin: `originPhaseXOf` (same `g.page-margin`, `ctm.e` instead of
`ctm.f`), threaded through `postProcessRendered` into an optional `snapSystemRightEdge(..., originPhaseX)`
that re-bases the host's own margin phase onto the supplied one. Only `frac(deviceX)` feeds
`Math.round(x) - x`, so that is sufficient; omitted, the behavior is unchanged, which matters because a
real on-screen page MUST snap by its own position to be crisp. Exactly one call site needed it — the gate's
reference host. The splice WINDOW does not: the splicer post-processes imported systems inside the live page
(`ctx.postProcess(pageEl, imported)`), so they already carry the live phase, which is why a spliced page had
always agreed with a full re-engrave and only the offscreen reference disagreed. After: the whole-document
inventory reports 0 diverging measures at zoom 50, 75 and 100 (was 4 at zoom 50, one per system), and the
flagged gate is 499/499.

## The splice reference gate's offscreen host can be the outlier, not the splice (2026-09-18)

`lock_after_zoom_reflows` fails the gate at zoom 50 with one measure's width 15 units off
(`relX` d=0.0 exactly, `w` live 4432 vs ref 4447). The live spliced page and a FULL re-engrave **in the real
container** both measure 4432 — byte-identical bboxes, and a heatmap of the two is empty. Only the gate's
offscreen reference host says 4447. So the geometry the splice produced is reproducible and the reference is
the odd one out, which inverts the usual reading of that failure. The gate throws without any numbers, which
is why this looked like an opaque splice defect for as long as it did; it now prints both values, both
deltas and the tolerance. When a self-consistency gate fires, measure the THIRD render (an in-container full
re-engrave) before believing either side.

## `castoffSegmentedByUserBreaks` bails before it merges the breaks in (2026-09-18, OPEN)

`if (baked.lines.length <= 1) return null;` is evaluated on the RAW castoff, twenty lines above the merge
that adds the user break measures to the line set. A short document whose natural castoff is one line — two
measures, say — therefore never gets segmented pagination, falls through to the ordinary castoff (which runs
`'line'`, which ignores `<pb>`), and the owner adopts ONE page start for a document the paint gives two
pages. Hence `pageVirt.pageCount` > `pageStarts().length`, which the overflow cascade then has to tolerate.
Testing the MERGED line set instead looks like a one-line fix, but it changes castoff for every user-break
document, so it is written down rather than done.

## The single-line bail in `castoffSegmentedByUserBreaks` was tested on the wrong set (2026-09-18, FIXED)

`if (baked.lines.length <= 1) return null` sat twenty lines ABOVE the merge that folds the user's break
measures into the line set — so it judged the RAW castoff. Two measures are one natural line, so a short
score could never have its page break adopted: the segmented path bailed, the ordinary castoff ran
`breaks:'line'` (which ignores `<pb>`), and the owner took ONE page start for a document the paint gave TWO
pages. The same document at 18 bars worked, which is what made it look like a pagination problem rather than
a guard problem. Moved onto `mergedLines`, where the break measures are already counted. Before/after on the
same 2-measure document, cache cleared so the derive actually reaches the branch: `pageStarts` 1 → 2,
`paginationOwned` false → true; the 18-bar control is 2/true either way. Rule: a guard that exists to say
"too small to be worth owning" must run on the set the decision will actually use, not on an input to it.

## `forceFullRerender()` does not clear the partition cache, so a derive can keep a partition that is wrong (2026-09-18, OPEN)

Found while before/after-testing the above: with a user `<pb>`, the refill path never adds a page start, and
`rememberPartition` then caches that one-page partition against the current docVersion. A later
`forceFullRerender()` clears `pageBreaks` and `modeCache` but deliberately NOT `partitionCache`, so the
derive takes the cache-hit branch, restores the stale one-page partition, repaints — and the user's `<pb>`
keeps the page from overflowing, so `overflowingPage() === 0` and it returns before ever reaching the
segmented castoff that would have fixed it. The cache's only correctness guard is the overflow check, which
cannot see a partition that is wrong without being overfull. Reproduced by clearing `partitionCache` in the
probe, which is what made the guard fix measurable at all.

## A derived value read through a cache needs every writer to invalidate it (2026-09-18)

Making Composer's ref note derive from `keySigAt(cursorMeasure)` immediately failed with the ref pinned to
C major. Cause: `keySigAt`/`keyModeAt` resolve through the cached meter table, but the head setters
`setKeySig`/`setKeyMode` never called `invalidateMeterCache()` — only the positional `setKeySigAt` did. The
bug had been latent for months because the only prior reader of the head key was `getKeySig()`, which reads
the DOM attribute directly and so never saw the stale cache. The tell was the *value*: the ref reported the
document default rather than a garbled value, which points at a stale snapshot rather than bad math.

Adjacent, same commit: `setKeySigAt` diff-elided on `sig` alone, so a D major → B minor flip (both `'2s'`)
wrote nothing at all. An elision keyed on what *renders* silently drops a change to anything that doesn't
render — here `@mode`, which has no glyph but does pick the tonic.

## Confirm an A/B probe is sensitive before trusting "identical output" (2026-09-18)

Checking whether a key-center change perturbed MusicXML import, the before/after Sonata import hashed
identically — which is exactly what a probe that *never reloaded the edited module* would also print. The
result only became evidence after a control run (forcing the center's `r = 0`) produced a completely
different hash, proving the probe actually saw the file. Any "no change" result from a hand-rolled A/B is
worthless until a deliberately-wrong variant shows the measurement can move.

## Bridge fixtures must read `captured()` behind a frame wait (2026-09-18)

`BroadcastChannel` delivery is asynchronous, so `window.__bridgeMock.captured()` read synchronously right
after the action that triggers a send returns nothing — the message is genuinely sent, just not delivered
yet. A performance-mode fixture failed this way while the identical clock-playback fixture passed, purely
because the latter already awaited frames. Confirmed by wrapping `bridge.send` in a probe and watching the
send happen. Also: both ref tiers are diff-gated by module-global snapshots, so `__testReset` has to clear
them or one fixture's last broadcast suppresses the next fixture's first.

## A per-event light and a per-voice note-off are different lifetimes (2026-09-18)

Composer playback left keys lit on the HKL lattice after the score ended — silently, since the *audio*
teardown was correct. Cause: HKL's playback highlight is a per-coord refcount (`playbackVoiceCount`), and
the off handler's `voiceSeq` guard in `scheduleOffVisualAt` skipped the whole teardown — not just the audio
part — whenever a later event had re-articulated the same voice. That guard is right about the audio (the
successor owns the live voice; note-offing it there would cut the fresh note), but the *light* is taken
per-EVENT: the successor's visual-on called `lightPlaybackKey` again. Two lights, one unlight, so the count
never returned to 0 and the coord stayed in `selectedKeys` forever.

The trigger window is what made it look intermittent: the successor's `voiceSeq` bump happens at driver-tick
time, up to `LOOKAHEAD_MS` (100 ms) *before* its onset, while the predecessor's off fires at its own off
time. So the guard mismatches on any same-coord re-attack landing within ~100 ms of the predecessor's
release — i.e. essentially every contiguous repeated note, while a repeat separated by a real gap
(staccato, a rest) releases cleanly. A probe that spaces the repeats by 1.2 s shows nothing wrong.

Two general shapes worth keeping:

- **When one guard protects two resources with different owners, it can't be a single `continue`.** Audio
  ownership transferred to the successor; the highlight refcount did not. Ask per resource, not per branch.
- **Teardown that trusts per-step bookkeeping needs a sweep at the end.** `abortActive` had always
  force-offed everything left in `pb.heldKeys`; natural finish did not, so any voice whose off never fired
  (a `noOff` glide predecessor whose successor's `canGlide` re-check failed, or an off handler that threw
  into `logPlaybackError` — which deliberately keeps the transport alive) rang and stayed lit permanently.
  Permanently is literal: finish sets `active = null`, so a later stop-playback early-returns in
  `abortActive` and can never reach it. `sweepOrphanedVoices` now runs in finish's `finally` and warns.

Method note: the repro was a CDP probe driving `play-score` over the BroadcastChannel and reading HKL's
post-finish `held-keys` broadcast — the leak is externally observable, no internals needed. The first
version of that probe emitted a broken template literal and "proved" the opposite; it only became evidence
after a same-coord/distinct-coord control pair moved in opposite directions. Cf. "Confirm an A/B probe is
sensitive before trusting 'identical output'".

## A derived stream's items do not zip 1:1 with the source element's children (2026-09-20)

`PerformanceMatcher` read each expected note's `@color` positionally — `extractResolvedFromElement(el)[i]`
against `buildPlayback` event's `notes[i]` — on the assumption that both walk the same `<note>` children in
the same order. They don't, in two independent ways: a tie continuation (`@tie="t"/"m"`) emits **no attack**,
so it is absent from `event.notes` while still present among the children; and a partial-tie chord is split
into several **same-onset** events by coalesced duration, each of which restarts at index 0. Either one
shifts the zip, the note gets its neighbor's color, its identity key then matches no strike, and the voice
wedges forever — Max's report was "no input can advance past a chord where not all notes have a leading tie",
and the actual block was one step *earlier* than it looked.

It survived a year of fixtures because every performance-mode fixture used `colorHex: '#888'` for every note,
so a mis-keyed color was indistinguishable from a correct one. **A fixture whose inputs are all identical
cannot detect a mis-indexing bug** — give each input a distinguishable value when the thing under test is an
association between two lists.

The fix is to key the lookup by identity rather than position (here: octave-invariant lattice class
`(q mod 3, r)`, since an octave is `q ± 3` and key color is octave-invariant, so a post-8va *sounding* coord
still finds its *written* note's color). Generally: when a pipeline stage filters, splits or reorders, any
downstream stage that re-associates its output with the original source must do so **by identity, not by
index** — and should have a defined answer for "no source item corresponds", which positional code silently
lacks. Here that answer is `color: null` = *any color*, so an underdetermined color degrades to a weaker
match rather than an impossible one.

## Pitch-only score following cannot resolve a trill into its own resolution (2026-09-20)

Performance mode matches strikes to score position with no clock, by design. That is decidable for ordinary
notes and **undecidable** for the note after a trill when it is one of the trill's own pitches: the strike
stream carries nothing that separates "still trilling" from "moved on" — a human listener uses timing. Every
pitch-only rule fails here, including the tempting ones (collapse the ornament and match normally → matched
early; absorb the trill's pitches until something else arrives → the resolution *is* something else, stall).

The escape is not a better matching rule but a **deferred** one: match provisionally, and let a later,
unambiguous event collapse it. Two design points made it work. First, when a system's output is a *position
indicator*, its two error directions are not symmetric — this bar trails by design, so lagging is the
documented semantic while running ahead points the player at a note they haven't played. Resolve ambiguity
toward the benign direction and the worst case is a delay, not a wrong answer. Second, an **existential over
match events** ("some voice matched a non-P note at or after the owed onset") beats a **universal over voice
states** ("all other voices have passed it"): the universal is vacuously true in a single-voice score, which
fires the lift immediately — precisely the case it was meant to protect — and it makes two simultaneously
deferred voices corroborate each other circularly. The event form has neither failure.

Also: `∀` over a possibly-empty set is a live bug, not a corner case. Any quorum rule needs a non-empty
witness, or a reformulation that can't be satisfied by emptiness.

## The Lumatone's PIC→BBB link is terminator-framed with no integrity check (2026-09-21)

Reverse-engineered from `TerpstraController` 1.4.0 (in 1.5.0's `LumatoneController`, `extractPicmsg` keeps the same callees; ARM, unstripped, full DWARF — `gdb -batch -ex "disassemble X"`
works; Arch's binutils has no ARM target so `objdump -d` does not). Source file `MidiPicCommunication.c`.

`readFromPic(pic)` waits on a per-board GPIO (P8 pins 12–16 for PICs 1–5), flushes the tty, asserts CTS, spins
until the PIC drops the line, clears CTS, sleeps 10µs, then `extractPicmsg`. (Since 1.5.0 that spin is bounded;
see "`readFromPic` spins on a GPIO with no timeout" below. The framing is unchanged.) `extractPicmsg` reads **one byte at
a time** into a global `fromPicBuffer`; **the instant a byte reads `0xFF` it calls `decodePicMessage(pic, len)`
and resets the index**. There is no checksum, no length field and no sync word — `0xFF` is purely a terminator.

`decodePicMessage` gates on: `buf[0] == 0x30` (`'0'`); `buf[1]` dispatched through a jump table at `buf[1] - 'A'`
(range ≤ 111); and an exact length. The command byte is a **MIDI status byte**: `0x90` note-on and `0x80`
note-off both require `len == 6`, `0xA0` aftertouch requires `len == 5`. `isValidBoardAndKey` then gates key ≤ 55.
So a note-on frame is exactly `30 90 <key> <b3> <b4> FF`.

**Velocity is not transmitted.** `SendMidiKeyStroke` reconstructs it from a 12-bit key-travel timing value,
`raw = (b3 << 4) | (b4 & 0x0F)` (0–4095), through `binary_search` against the 127-entry ascending threshold table
in `files/VelocityLookUp_N`. Channel and note come from `boardId[board-1]` — `channel[key] & 0x0F` and `note[key]`
(the `note` array sits 56 bytes after `channel`). Note that `b3`/`b4` can never be `0xFF` in a decoded frame, since that byte would
have terminated it early and failed the length gate.

**Consequence: the power-off note burst cannot be filtered after the fact.** Faking a spurious note would need
two fixed magic bytes, a terminator landing at exactly offset 5, and key ≤ 55 — roughly 2⁻²⁴ per alignment, so
line noise is not the source. A dozen stuck notes means a dozen well-formed frames: these are genuine key events
from a browning-out scanner, byte-for-byte indistinguishable from real playing. Anything downstream trying to
recognize them by content is guessing. See decisions.md "Pitch bend is the Lumatone's departure tell" for what
is used instead, and why the wheel's I2C read is structurally guaranteed to come out first.

**Confirmed on hardware (2026-10-02): the burst goes through the CMD 0x08 velocity LUT like any real strike.**
With an identity LUT capped at 126 (bins 126 and 127 → 126), the power-off burst arrived at 126, not 127. So
the burst notes come out of the normal keystroke path and land in the fastest interval bin, and 0x08 can't
reserve a velocity for them. That also kills the velocity-127 guard on its own terms: in normal play, v127 pairs
are common enough that the guard disconnected the Lumatone every few seconds. Velocity was then abandoned
entirely as a signal — see decisions.md 2026-10-02 (the burst is cleared by a ping heartbeat instead).

**Measured power-off timeline (2026-10-02, `lumaprobe.watch()` at 50ms):** last ACK 45ms before the burst;
the burst itself was 5 note-ons within 1ms, at velocities **127, 122, 117, 109, 127** — so it is *not* all
v127, contrary to the earlier captures' summary; and every probe from ~100ms after the burst onward timed
out. The BBB goes silent almost immediately, which is what makes "stopped answering pings" a usable
departure signal.

## A device-loss path must release the pedal, not just the notes (2026-09-21)

The obvious half of "the Lumatone vanished" is releasing its held notes. The half that is easy to miss: **CC 4 and
CC 64 come from the Lumatone's own jacks too.** If the damper is down when the device dies, the release CC can
never arrive, so `audio.sustainPedalDown` stays true forever and every subsequent note-off defers into
`sustainedKeys` — notes hang lit and sounding exactly as if the note-offs had been lost. `releaseLumatoneInput`
therefore forces `cc4Depth`/`cc64Depth` to 0 and calls `setDamperDepth()` + `sostenutoOff()`. This is the same
failure shape as the stuck-sustain entries above, reached by a different route. Mouse and computer-keyboard
voices are deliberately left alone (they have their own release paths), but forcing the damper released does drop
whatever *it* was sustaining, which is correct — the pedal is a Lumatone peripheral.

Related gap, closed 2026-10-25: `clearSelection()` (`ui/controls.ts`) did not clear held-input tracking, so the
Lumatone's held set went stale after the Clear button and migration could chase voices that were no longer held.
Held inputs now live in one registry (`input/held.ts`) and Clear calls `clearAllHeld()` — see decisions.md
"Physical inputs record the key they struck".

## A Web MIDI round trip cannot measure device health — it measures your own main thread (2026-09-21)

A SysEx probe (send a query, time the ACK) looks like a clean liveness test for the Lumatone. It is not,
and the reason is structural rather than a matter of picking a better threshold.

`t0` is taken when `send()` is called, but the response arrives via `onmidimessage`, **dispatched on the main
thread**. If the main thread is busy the dispatch waits, and the measured round trip is device latency *plus*
our own event-loop delay, with no way to separate them. Measured on an idle HKL the round trip is 0–3ms; under
load it reaches **hundreds of ms** — with the device perfectly healthy. So the probe degrades exactly when you
most need it, and any "slow ACK means dying device" threshold is really "slow ACK means HKL was busy".

There is no fix: **Web MIDI is not available in workers**, so the clock cannot be moved off the blocked thread.

Two corollaries found alongside it:

- **No SysEx command can test whether the octave boards are alive.** `getMaxPic`/`getMinPic`/`getValidPic`
  are reachable only from `writeToPic`, which only `main`'s poll loop calls; every `sysexResponse*` handler
  answers from the BBB's own memory (`boardId[]`). A probe only ever proves the BBB's MIDI thread is running,
  and the BBB can outlive the keybed. **Firmware 1.5.0** adds a partial exception: SysEx addressed to a board
  the BBB has marked not-responding is answered ERROR (3). The mark needs a data line stuck high or > 3 s of
  unanswered pending commands, though, so a dead board with nothing pending still answers ACK from memory.
- **Polyphonic aftertouch is the only PIC-sourced liveness signal** — it originates at the octave board, not
  the BBB — but there is a **~250ms engagement window** between key-down and the first aftertouch, so it
  cannot confirm anything inside a low-latency window.

Consequence for the power-off guard: confirmation-by-probe was abandoned entirely in favor of a pure timing
rule (decisions.md, "The power-off note guard is a 25ms hold on velocity 127"). The instrument that produced
these numbers is kept at `apps/hkl/src/lumatone/probe.ts` (`lumaprobe.latency()`, `lumaprobe.watchGuard()`).

**What a round trip CAN still tell you (2026-10-02): total silence.** The jank problem is that a *slow* reply
is ambiguous. A *missing* reply is not, provided you can show the main thread was free for the whole wait:
tick the wait in short steps, and treat a wait where any tick ran late as inconclusive rather than a miss.
That is what the Lumatone heartbeat does (`midi/heartbeat.ts`): useless as a 25ms verdict, sound as a
~250ms departure detector. Measured: the BBB stops answering within ~100ms of a power-off burst.

## `readFromPic` spins on a GPIO with no timeout, so a dying PIC stalls the whole BBB loop (2026-09-21)

`readFromPic` does `while (is_high(gpio)) ;` waiting for the octave board to drop its data line — unbounded,
no timeout. A PIC browning out with that line stuck high stalls the BBB's entire main loop, which is why
probe responses degraded to ~18ms shortly before the device stopped answering altogether: the device does not
fall off a cliff, it gets progressively slower first. That made "response latency as a continuous health
signal" look attractive — until the main-thread lesson above showed we cannot measure it from HKL anyway.

**Fixed in firmware 1.5.0.** The spin now times out after 50 ms: the BBB drops CTS, flushes, marks the board
not-responding ("RTS stuck high") and moves on. A board already marked is re-probed at most every 5 s with a
5 ms limit, so a stuck line costs the main loop at most 50 ms once, then 5 ms every 5 s. Read from the
1.5.0 binary; the brownout timing above was measured on 1.4.0 and has not been re-measured.

## Verovio ties avoid nothing outside their own note (2026-09-22)

Read in `src/tie.cpp` at 6.3.0-425dd7b, so it doesn't have to be re-derived:
- **Side**: `Tie::GetPreferredCurveDirection` — `@curvedir` first, then the LAYER's drawing stem direction
  (layer 1 up → tie above), then chord position, then the note's stem.
- **Shape**: fixed. Control points sit at ¼ and ¾ of the span, a constant `(1.6 − staffLineWidth)` units off
  the endpoints, whatever the length.
- **Obstacles**: `UpdateTiePositioning` searches only the start element's own `DOT`/`DOTS`/`FLAG`
  descendants. The only other adjustments are the staff-line-aware height and `AdjustEnharmonicTies`.
- **What reaches the tie code from MEI**: `@curvedir` only. `@bulge`, `@bezier`, `@startvo` / `@ho` are
  not read.
- **The slur-adjust functor never touches ties**: every "tie" in `adjustslursfunctor.cpp` is `std::tie`.

So another voice crossing the tie's pitch is drawn straight through, and no Verovio option or MEI attribute
changes that. The fix lives in the DOM (`render/tielayout.ts`, decisions.md 2026-09-22).

## `getBBox` on SVG `<text>` is the character cell, not the ink (2026-09-22)

A `<text>` element's `getBBox` (and `getBoundingClientRect`) covers the whole cell: the font's ascent plus
descent, times the advance. In Composer every accidental becomes a BravuraText `<text>` once
`injectHejiGlyphs` has run, plain accidentals included. A sharp's cell is 4 staff spaces tall while its ink
is 2.3, so any collision logic that trusts the box sees contacts that aren't there. That cost a round with
Max: two "collisions" on the sonata that weren't. Measure text ink per character with canvas
`measureText(ch)` (`actualBoundingBox*`) in the computed font, at `getStartPositionOfChar(i)`
(`render/tielayout.ts` `inkBox`). Geometry (`<use>`, `<path>`, `<polygon>`) is fine: its `getBBox` is tight.

Two companions from the same census:
- **A curve's box is the region under its arc.** Test against its outline instead.
- **Post-render passes can't assume one frame per system.** `render/instrgap.ts` translates an
  instrument's staves and ties, so map each element through its own CTM.

## The barline of a full measure is ONE position with two cursors and two model spellings (2026-09-27)

Max's minimal repro: empty doc → add M2 → bass clef at M2's wrapper → back to
M1's wrapper → whole rest → alto clef. Two overlapping clef glyphs. `setClefAtCursor`
found "the clef here" by `previousElementSibling` of its insertion reference:
at "past the whole rest" (full M1, no reference, no placeholder) it looked at
M1's last child, saw no clef, computed the inherited clef as treble because it
only walked M1, and appended alto to M1's tail — while the bass sat at M2's
head, one barline, two cursors ("past last of full M" and "M+1 wrapper"), two
spellings (M's tail; M+1's head), treated as two places. The same blindness
made the clef unremovable from that cursor, and made the dialog pre-select
treble when bass was in force. `model/clef-slot.ts` now resolves both cursors
to one slot that lists both spellings; `effectiveClefForVoice` walks up to the
slot's reference, so at a barline it sees M's tail run AND M+1's head run.

- **Never rediscover a positional annotation by sibling adjacency at more than
  one call site.** One resolver, every reader and writer through it.
- **"Clef on an empty layer does not roundtrip" (2026-09-01) was placeholder
  ordering, not the clef code.** `serialize()` writes the courtesy spelling
  `[space, clef]`; `normalizePlaceholders` rebuilt by stripping the space and
  APPENDING a fresh one — after the clef — so a reload produced `[clef, space]`
  (a head clef, one bar early), and the next save relocated it again. A clef
  in an empty bar walked one bar toward the score start per save/load cycle.
  Any "strip and re-append at the tail" rebuild must respect trailing
  non-content siblings.
- **A cursor that "inserts into the next measure" addresses the next measure**
  for anything positional, not the measure whose stop it is.
- **`beatBoundariesInVoice` already deduped these two cursors** ("keep the
  later one") — the selection code knew the fact the clef code didn't.
- Fixture harness gotcha: setup snippets run with `m`, `c`, `r`, `bridge` in
  scope — `const c = …` in a snippet is a SyntaxError reported as
  `Identifier 'c' has already been declared`.
- `Shift+→` from cursor `c` selects the beat to the cursor's RIGHT (the beat
  starting at `c`), and each further press extends by one beat; a range
  fixture that assumes "the beat just passed" lands one note early.

## A render concern stored in the document goes stale — and carving it out of a later contract keeps it alive

The whole-bar rest was two things at once: a stored `<mRest>` from the MusicXML importer, and (from
2026-09-22) a render-clone rest for empty cells. The render pass explicitly left cells "already drawing an
`<mRest>`" alone, so the stored one kept every property the contract was meant to rule out. It could not
track its cell: once the other voice got content it stayed drawn beside it, and a note typed into its own
voice was appended after it (the model counted it as zero ticks, so a whole bar of notes still "fit"),
producing an overfull bar. Each earlier symptom had been fixed by teaching one more module about the stored
element (placeholder fill, `Alt+V`'s destination test, playback's full-bar advance) while the cursor and
insertion code still treated it as nothing. Rules:
- **If a glyph is a function of content, never store it.** A stored copy is a cache with no invalidation.
- **When a new contract lands, migrate the old representation; don't grandfather it.** "The importer
  already does X" in a design note is a TODO, not a justification.
- **Patching a symptom by making one more module tolerate a foreign element spreads the inconsistency.**
  Count how many modules disagree about the element before adding another special case — here it was five.
Resolved 2026-09-28 by scrubbing stored `<mRest>` in `normalizePlaceholders` (decisions.md).

## A hairpin broken across systems: only the first piece carries the id (2026-09-30)

Verovio draws a `<hairpin>` that crosses a system break as `<g class="hairpin" id="<xml:id>">` (under
its start measure) plus one id-less piece per later system: `<g class="hairpin id-<xml:id> spanning">`,
a child of that system's `<g class="system">`, not of any measure. `#id` finds only the first piece, so
anything that wants the END of a wedge — the layer cursor's end stop, a highlight, a click target —
must take the LAST of `#id, g.id-<xml:id>` in document order. Both pieces carry `data-staff` /
`data-place`. Probed in page view (24 measures, a `tstamp2="1m+2"` wedge from the last bar of system
1); fixture `lc_hairpinEndAcrossSystems`. Presumably the same for any spanner (slur, octave, pedal
line); only the hairpin was probed.

## Two walks over one structure drift apart — derive the second from the first (2026-09-30)

The expression layer's moment list walked each layer through `<beam>` and `<tuplet>` children; the
cursor renderer found "the note at this moment" with its own walk over the layer's DIRECT children,
which skipped both wrappers without even counting their duration. Every tuplet onset was therefore a
stop the renderer could not place: the cursor vanished there (Max: "sometimes pressing an arrow key
causes the cursor to disappear entirely"), and every onset after a wrapper in that layer was looked up
at the wrong tick. The same duplication hid a second drift — the list computed tstamps from the head
meter's beat unit long after `absoluteTickForMoment`/`momentForCursor` went per-measure. Fix shape: the
one walk records what the consumer needs (each stop carries its onset's xml:id), and the second walk is
deleted. When a fix to one site of a shared computation lands ("the mapping is now per-measure"), grep
for every other site of that computation, not just its callers.

## `cycleVoice` skips an expression layer with nothing in the cursor's measure (2026-09-30)

`↑`/`↓` into a layer is skipped when `measureHasExpression(doc, cursorMeasure)` is false — a fixture
that parks the voice cursor in m. 1 and puts its only mark in m. 2 never enters the layer, and fails
with "never selected" for a reason unrelated to what it tests. An empty voice (V2 with nothing entered)
can report a different cursor measure than V1 after `setVoicePreservingMeasure`. Park the cursor in the
mark's measure, in the voice adjacent to the layer stop (`setVoice(2); setCursor(getMeasureStartCursor
(mi, 2), 2)` + one `↓`), and assert `cursorMode` in the failure detail.

## The line-break owner's signature window warns on a spanner leaving it (2026-09-30, fixed 2026-10-08)

`PageLineBreaks.measureAllSigCtx` renders a two-measure window at each signature context's first
measure (m. 1–2 for a one-meter piece) to measure the leading clef+key width. A hairpin hosted in the
window's second measure that ends beyond it cannot be matched, and Verovio logs "1 time spanning
element(s) with timestamps could not be matched" — a console WARNING, which the composer-test CONSOLE
invariant counts. Harmless to that measurement (only the signature width is read), but any page-view
document with a wedge leaving m. 2 logs it on load. Not the splice path's version of the same warning
(`expandForSpanners`, fixed 2026-08-30): this window is built by `serializeRangeForRender` directly.
The `lc_hairpinEndAcrossSystems` fixture keeps its wedges from m. 3 on for this reason.

Fixed 2026-10-08, when the seed (`seedPartition`) started measuring every context on the FIRST render
and `mrest_other_staff_slur_keeps_run` (a slur m. 2 → m. 4) logged it on every load: the window's tail
now grows through `expandForSpanners` + `expandForEndings` exactly as `measureWindow`'s does, head
pinned at the context's first measure (the one that draws the signature), bare window past `WINDOW_CAP`.

## Pagination is a function of the extents, so a repagination starts one page BEFORE the touched page (2026-10-08)

`PageAssembler.repaginateFrom(touched)` first-fits from the first touched page. A line that grew spills
onto the next page and becomes its FIRST line; the same line shrinking back is then an edit on that
next page, and a first-fit from there can never offer the line back to the page it left — page 1
stayed at 5 systems with room for the 6th (`pageSectionHeaderOwnLine`'s grow/shrink; the universal
`assertPaginationFirstFit` caught it as "p1 under-full"). Pagination must come out the same for the
same extents whatever the edit history (Max's rule: no layout state the document can't reproduce), so
the first-fit now starts at `firstTouched − 1`: the page before can only be affected through the
touched page's first line, never further back. The rebuild window is then trimmed by MEMBERSHIP — a
page is unchanged when its start AND its end (next start / document end) match — on both ends of the
old and new tails, so a page is rebuilt only when its line set changed, and kept pages are renumbered
when the window's count changed. Comparing starts alone at the same index (the first cut) stopped at
a page whose start held while its content had overflowed (compose-past-end never split page 3), and
could not recognize a kept page once a page had been inserted or removed before it. Fixture:
`pag_spillThenPullBack` (grow the last line of page 1 at both extremes, shrink it back: page counts
must return to what they were).

## A line window is not a system until it carries the NEXT line's signature change (2026-10-08)

The assembly's first line recipe (`renderLineSystem`) took the splicer's window — leader / trailer
stubs, spanner and ending closure, the view's staff subset — but not its courtesy rule (B3), and
the sonata's fresh load came out 8 of 31 pages off the full-engrave reference: six lines whose
last measure was 69–227 units narrower than the reference's (m. 47 → 48, two flats to five
sharps: 681 units in that one measure) and two whose last measure lacked three meter signatures.
All one defect: Verovio draws the end-of-line courtesy clef / key / meter in the measure BEFORE a
signature change, generated by the line that follows — a window that ends at the line's own last
measure never sees the change. The fix is the splicer's: when `beginsSignatureChange` holds for the
measure after the line, that measure rides along as a pinned one-measure stub (`buildWindowMei`'s
`stubId`), discarded after the render. The two "meterSig: reference 3, live 0" gate messages named
the line's LAST measure, not its first — the courtesy, not a missing meter change — read the
measure id against the system before guessing which signature is missing. Gate for this class:
`verifyAgainstReference` over every mounted page of a fresh load (`cb-refgate2.js`: page ELEMENTS,
not page numbers — passing numbers checks nothing and reports every page clean), and the suite's
`pag_courtesyAtLineEnd` (a line lock pins the boundary, since the courtesy's own width would
otherwise move it).

## A system prepared ahead is only as fresh as the document it came from (2026-10-09)

The chunked window renders six lines at a time and keeps the five it has not consumed in
`job.prepared`. An edit while the assembly was in flight (the hide-empty toggle in
`pag_shrinkPulls`) then had `renderPageComposer` finish that assembly against the NEW model with
systems rendered from the OLD one: a three-staff system for a line whose staves were now hidden.
Two things went wrong at once. The hide-empty substitution replaced the stale system in the DOM
— correct — but `step()` went on to align and measure the reference it had imported, now
detached: "line … has no readable extents", a page folded without that line's extents. The host's
`postProcess` now RETURNS the systems in the DOM after substitution and the step measures those;
and a prepared chunk is dropped when the document version has moved on. A mirror of the step
written after the edit could not reproduce it — it rendered from the current model. Reproduce
with the fixture's own sequence, and hook the warning with a stack and the assembler's state.

## Profile the DOM calls, not the functions: a sonata load was half layout queries (2026-10-08)

Max measured a full sonata load at 20+ s in Firefox after the assembly landed, against ~8 s
before. The Chromium profile (10 s) by function said "Verovio 3.3 s, post passes 2.6 s"; the
profile by DOM CALL said what to fix:
- `getPointAtLength`: 105 000 calls, 1.4 s. The tie outline, the text-layout obstacle curves and
  the slur pass sampled every curve through the DOM API (Gecko re-flattens the path on each
  call). Verovio's curves are `M` + two cubics in absolute coordinates; `render/curves.ts` parses
  the path data and samples by arc length in JS — same parametrization, no layout.
- `getScreenCTM`: 769 calls, 913 ms — 115 of them 7 ms each: `originPhaseXOf` read the page
  margin's screen matrix once per LINE, right after a system import, which forced the browser to
  lay the new system out then and again for the snap passes. Cached per page card (keyed on the
  container width).
- `getCTM`: 96 000 calls. `svgBox` asked every element for its matrix; an element's CTM is the
  product of the transforms on its ancestor chain, so `ctmOf` memoizes by (viewport, chain
  string), read live from the attributes — nothing can go stale, one real `getCTM` per chain.
- One Verovio window per line: 115 `loadData` + `renderToSVG` where the castoff had done one.
  `renderLineSystems` renders `CHUNK_LINES` (6) lines per window, each on its own pin, never
  across a change in the hidden-staff set: 20 windows, Verovio 3.3 s → 2.1 s.
- `requestIdleCallback` slices: ~2 s of waiting for idle across a load with one 68 ms line per
  40 ms slice. A MessageChannel macrotask hop with a 60 ms budget still lets input and paint
  through.
Result in Chromium: 10.0 s → 5.6 s for the whole document, first page 0.65 s → 0.16 s;
fresh-load reference gate exact on all 31 pages throughout. The engraving passes still make
82 000 `getBBox` calls (79 ms here); a cross-pass box memo would need write invalidation and is
the next lever if Gecko is still slow. What a profile by function hides, a profile by DOM call
shows. The measurements are in `docs/architecture/composer.md` → Render cost.

## A lazy assembly must show its page cards and hide its open page (2026-10-08)

The first landing of the assembled page view grew the document one card at a time (the open
page's card appeared when the previous one closed) and painted the open page while systems were
still being appended across idle slices. Two visible defects: the scroll position collapsed to
the top on every load and zoom (one card to scroll in), and scrolling into the cascade showed
systems at the origin overlapping. Both were invisible to the suite because every fixture's
cursor sat at the END of the document it had just typed, so the synchronous burst (to the
cursor's page) built everything before the first read — `pag_loadCardsUpFront` passed twice on
the unfixed code until its cursor went to measure 0. The fix: placeholders for every expected
page at `begin` (previous count, cached count, or page 1's estimate inside the burst), the open
page hidden by CSS, the count corrected only when the total is known. Also found on the way:
`rememberPartition` ran after every render and stored the in-flight PREFIX as the pagination,
so a zoom read "1 page" from the cache; it now stores page starts only when the assembly is
complete. The partition cache is zoom-independent by design (`unit` is constant across presets),
so a zoom round trip legitimately restores the same lines — do not read that as a wrong-zoom
partition.

## A fixed repair step cap turns a long governed range into a derive (2026-10-08)

`MAX_REPAIR_STEPS = 64` guarded the repartition's push/pull loop against oscillation, but each
illegal line costs at least one step, so a HEAD meter change on the sonata — governing every
measure to the next change at m. 226, ~56 lines — ran out of steps, returned null, and the
renderer re-seeded the whole document: `repartition window/cap exhausted` at 9.8 s for an edit
whose honest cost is the range (785 ms once the cap scales with the lines examined; the `pushed`
guard still forbids oscillation). Found through a misnomer: `cb-commands`' "time-sig mid-piece"
called `model.setTimeSigAt`, which does not exist, and fell back to `setTimeSig` — the head meter.
The real mid-piece API is `setMeterAt(mi, count, unit)` (172 ms, spliced); the probe now runs
both. Check what a probe's fallback actually calls before trusting its label.

## The section balance reaches back as far as you let it (2026-10-08)

`balanceTouched` re-laid every section an edit touched from the section's FIRST line, and the
balance is a pure function of the section's content and boundaries — so a page break or section
header inserted on page four (a new hard start = a new section boundary) or a meter change that
re-measured a section's tail re-laid the section from scratch, moving lines on page one. A splice
then re-engraved those lines: "page 1 was re-rendered" on every structural edit, with no full
render in the ledger to point at it. The balance is now bounded to each touched section's suffix
from the first line of the PAGE the edit examined first: inside the edit's page a section is still
balanced whole (one-page documents behave exactly as before — every lock fixture holds), and no
page before the edit moves. Bounding to the edit's LINE instead was too tight: `lock_down_splits`
and friends assert the whole-section fixed point on a one-page document. When a balance shrinks
the line count, `linesReplaced` can collapse a page whose first line was in the removed tail —
the owner's page list then names fewer pages than the DOM holds, and `applyPartition` must tear
down every built page past its rebuild window when nothing is kept (a stale page 2 survived with
its old number and sat first in the DOM: "page 2 starts at m-7nb, pb before m-7bt").

## An assembly in flight is a PREFIX: read nothing from the owner's page starts before finishing it (2026-10-08)

With pages assembled in idle slices, `PageLineBreaks.pageStarts()` holds only the pages that have
closed, and nothing beyond them exists in the DOM — not even a placeholder, since the page count
is not known until the lines are measured. Two consumers read that prefix as if it were the whole
document and failed at every chunk start of the gated sweep (a cursor placed deep in the sonata
right after a load):
- the refill carries page starts by MEMBERSHIP, so a line past the prefix landed on a provisional
  page the DOM did not agree with and the splice refused (`DOM partition drift above`), costing a
  full re-assembly. `renderPageComposer` now finishes the assembly BEFORE `tryRefill`, not merely
  before the splice;
- the mount window pinned `pageOfMeasure(cursor) ± 1`, which is 0 for an unbuilt page, so it
  mounted whatever placeholders were in band (pages 1–4 for a cursor on page 7). It now calls
  `ensureMeasureMounted` first when the assembly is pending — the synchronous build to the cursor's
  page is exactly the document-order cost the design accepts.
Also: `verifyRenderedPartition` must skip a page the assembler is still BUILDING
(`.score-page-building`: systems present, start not yet committed) — it read as a page with an
unpinned start and threw "rendered partition diverged" after every such refusal. Probes that wait
for `badgeHidden` are not waiting for the assembly; `renderPending()` is.

## The reference gate renders on the splice toolkit, and so does hide-empty substitution (2026-10-08)

`verifyAgainstReference` loads the pinned reference once on `ctx.toolkit` (the splice toolkit)
and renders each touched page from it. Post-processing a reference page runs
`substituteHiddenStaffSystems`, which engraves a one-line window for every hidden-staff system —
on the same toolkit. After the first touched page with a viola-solo system, the toolkit held a
one-page window and the second touched page threw `reference lost page 8` (chunk 25 of the gated
sweep; sonata p. 7 → 8, three one-staff systems). The gate now reloads the reference before each
page after a post-process. Pre-existing hazard, not the rewrite's; it needed a two-page touched set
whose first page carries hidden staves.

## The splice ledger's derive reason was stale for forced renders, and the harness read it too late (2026-10-08)

Three harness defects surfaced at once when the pagination rewrite started attributing unowned
derives honestly, and each had been masking the others:

- `renderPageComposer`'s "nothing owned" branch never set `lastDeriveReason`, so a render after
  `forceFullRerender()` (new document, Setup apply, view-staff change, zoom, page scale) was logged
  under whatever the PREVIOUS bail had said — usually `single-line partition`, which the suite
  exempts. The file-load, page-scale and MusicXML fixtures passed on that accident. Now
  `forceFullRerender(cause)` carries its caller's cause and the branch logs `forced full render
  (<cause>)`, which the runner's `byDesign` exempts by prefix (an explicit decision, never a command
  quietly deriving); an invalidation nobody asked for is still `no owned partition` and still fails.
- `run.mjs` took its failure shots (`forceFullRerender()` + `reRender()` for the re-engrave PNG)
  BEFORE reading the ledger and draining the console, so every failing fixture also reported a
  bogus unowned full render and the re-engrave's own console. Both are read first now.
- The runner cleared the ledger one double-rAF after setup; a setup render the heavy-render badge
  DEFERRED (double-rAF + setTimeout) landed after the clear and was charged to the fixture's edits.
  It awaits `__waitForRender` first now. The splice failure detail also prints the render SEQUENCE
  (`F:<reason>@ms` / outcome), which is what finally placed the stray renders among the steps —
  "29 full render(s): no owned partition" was two deferred setup renders plus 27 by-design
  single-line derives, not 29 of anything.

## Visual baselines can drift by a one-level anti-aliasing flip after a render-path change — establish determinism, mark the pixels binary, reseed (2026-10-09)

After the 2026-10-08 profiling round (`render/curves.ts`: JS arc-length path sampling and the
chain-keyed CTM memo replacing `getPointAtLength` / `getCTM` in the tie, slur and text passes;
six-line Verovio windows; the cached origin phase) and the 2026-10-09 zoom rescale, three visual
fixtures failed their baselines (seeded 2026-10-08 14:14–14:19): `page_balance_section_final`
38 px and `page_system_splice_edit` 20 px (both max channel delta 1), `hide_staff_system` 34 px
(max 3). Max read the pixels as the ends of certain ledger lines and a few on the final system's
brace. **Established**: deterministic — two full-tier runs of each fixture seconds apart differ by
0 px, and each run differs from its baseline by exactly the same pixels as the suite's capture
hours earlier. **Not root-caused**, by Max's decision (decisions.md 2026-10-09 "Three visual
baselines reseeded…"). Plausible origins, most likely first:

1. `curves.ts` — its values are correct to well under 0.01 unit but not bit-identical to what the
   DOM API returned, so any coordinate a pass writes from them can move by float noise.
2. The chunked window (`CHUNK_LINES` 6) — a system now arrives with a different y offset inside
   its window, and the translate Composer writes to place it starts from a different value.
3. The cached origin phase (`originPhaseXOf`) — least likely: it would move every vertical edge
   alike, and most edges did not change.

A shift of a few thousandths of a pixel flips the 8-bit coverage only on edges that sit at a
rounding boundary, which is what ~30 one-level pixels look like; the ledger ends and the brace are
where the boundary fell, not elements anything targeted. **If it recurs, the discriminator is a
DOM attribute dump of the rendered page** (every `transform` / `x` / `y` / `d`), looking for values
that are not the clean integers the snap writes — never another screenshot. Baselines reseeded
2026-10-09 09:35, byte-identical to the deterministic captures; `visualCheck` stays sha1-exact.

Two procedure traps met on the way:

- **`--only` matches fixture KEYS, not baseline names.** `--only page_balance_section_final` ran
  "1 fixtures" — only `hide_staff_system`, whose key equals its baseline; the other two are
  `pageBalanceSectionFinal` / `pageSystemSpliceEdit`. The tell is the runner's `N fixtures` line
  and the `out/` png mtimes. A self-consistency "0 px" computed from two copies of a stale capture
  proves nothing — check that the fixture RAN before diffing.
- **A 6× amplified heatmap is invisible for a channel delta of 1–3** (Max saw nothing on it). For
  small deltas render binary marks: the differing pixel in yellow with a red halo over a dimmed
  copy — `test/composer-test/heatmap.py` picks that mode automatically below a max delta of 20.
  The approved variance threshold is a max channel delta of 4 (2026-09-03); the gate does not
  implement it, so any one-level flip fails a fixture and the decision is always Max's.

## A test that imports app modules by bare path can get a second instance after HMR (2026-10-02)

In-page gates such as `test/hkl-midi/*.mjs` import app modules straight from the dev server
(`import('/src/midi/engine.ts')`) to drive the same singletons the app uses. That only holds until the module
is hot-reloaded. From then on, Vite serves its *importers* a `?t=<stamp>` URL (`/src/midi/engine.ts?t=1790…`),
and keeps doing so on fresh page loads until the dev server restarts. A bare-path import then evaluates a
**second module instance** with its own private state. Here, the test's `markLumatoneGone` ran on an engine
with no release handler registered, so B/D "held voices released" failed. The same release passed when the
heartbeat triggered it via the app's own engine instance.

The failure looks like a real regression, and it only appears after you have edited the module, which is
exactly when you're running the gate. Fix: import the dependency by the URL its importer uses, read from the
importer's transformed source (`departure.mjs` has a `depUrl(from, dep)` helper for this). Shared state
modules that haven't been edited are unaffected, which is why the split can look partial.

## Ctrl+Shift+digit bindings must match on `e.code` — Shift+3 arrives as `#` (2026-10-05)

The Composer's `Ctrl+Shift+3` tuplet modal matched nothing until the branch tested
`e.code === 'Digit3'`: with Shift held, a US layout reports `e.key === '#'`, not `'3'`, so a
digit test on `e.key` (the form the plain `Ctrl+2..7` branch uses) never fires. The same holds
for every Ctrl+Shift+digit (`!@#$%^&*`), and the character varies by layout, so match the
physical key and keep `e.key` as a fallback: `e.code === 'Digit3' || e.key === '#' || e.key === '3'`.
Place such a branch BEFORE the plain Ctrl+digit branch, which on a layout where Shift+3 still
yields `'3'` would otherwise swallow it. The suite's keystroke driver already maps `'#'` to
`Digit3` (`lib/keystroke.mjs` `KEY_CODE`), and a synthetic `KeyboardEvent` in a fixture must pass
`code` explicitly. Related: the Alt+V branch in `input.ts` matches on `e.code` for the macOS
compose reason (`'√'`).

While wiring it, a comment in `createTupletAtCursor` claimed the cursor is seated "past the
tuplet wrapper"; it is seated AT the wrapper's flat index, which `isCursorInTuplet` reads as
inside, and that misled a fixture assertion into expecting one stop later. When writing a
cursor assertion for a model mutation, probe the existing path first
(`test/composer-inspect/inspect.mjs`) instead of trusting the comment — see the probe in the
tuplet-modal session: flat `[measure, tuplet, rest[ph]]`, cursor `1`, `isCursorInTuplet()` true.

## Verovio reads a note's pitch from its FIRST `<accid>` child — HEJI placeholders can change it (2026-10-05)

`Note::GetMIDIPitch` → `GetChromaticAlteration` →
`TransPitch::GetChromaticAlteration(accid->GetAccidGes(), accid->GetAccid())` on
`FindDescendantByType(ACCID)`, i.e. the first `<accid>` child (a `@accid` / `@accid.ges` attribute
becomes one at load). `transformDocForHeji` replaces `@accid` with a row of placeholder `<accid>`
children whose tokens are chosen by WIDTH (`TOKEN_POOL`), so the first child can carry `su` (a
septimal hook), `s` (ANY flat-family glyph — `s` precedes `f` in the pool at equal width) or `n`.
Nothing we draw depends on that pitch (`injectHejiGlyphs` swaps the glyphs), but Verovio's
cross-layer unison test does (`LayerElement::CalcElementHorizontalOverlap`: `IsUnisonWith(prev,
false)` compares MIDI pitch), as does its tie "enharmonic partner" detection. Two voices on one
written pitch therefore merged or split by token luck whenever only one of them carried the row
(the carry-state pass hid the other as redundant); the fix was symmetric encoding — both notes carry
the row — not repairing the pitch. Verovio facts worth keeping: identical accidentals (same
`GetSymbolStr`, same drawing Y) across layers are superimposed via `SetDrawingUnisonAccid`
(`accid.cpp` AdjustX) and the second is aligned to the first's X in `AdjustAccidXFunctor`; a
quarter-against-quarter unison merges only when the dot counts match, and half-against-half /
whole-against-whole each have their own branch. Open edge: two voices a COMMA apart (F♯ / F♯↑) are
different pitches that Verovio sees as unison or not by the same token luck; if it ever matters, give
their rows deliberately distinct first tokens rather than `@accid.ges`. Sources read at `develop`
(6.x): `layerelement.cpp`, `accid.cpp`, `adjustaccidxfunctor.cpp`, `note.cpp`.

## Sonata measure numbers restart per movement — always write the movement (2026-10-17)

The 2026-09-05 slur entries say "sonata m. 82 / 83 / 84, bass staff". There are four
m. 83s. Max looked on p. 20 (III m. 83), found nothing like it, and asked which one I meant;
I had repeated the number from the log without checking. The fixture built from that
measure identifies it as today's I m. 79 — and the first movement's numbering has shifted
by four since, so even the right movement's number can go stale. Write `I m. 79` (movement
numeral + measure), add the page when you have it, and when you build a fixture from a
sonata measure, say so in the fixture comment so the geometry stays findable after a
renumbering. The slur census (`cb-slurstems.js`) learned this on 09-05 for the same reason;
the prose did not.

## A forced slur side is where slur collisions come from; Verovio's own side never collides (2026-10-17)

Every slur collision chased in Composer — I m. 79's scooped start, the system-break dives,
III mm. 71–72 through the lower voice — was a slur we had flipped with `@curvedir`. Verovio
routes a slur it places itself around everything on that side; a forced side gives it only
the other voice's heads to route around, and its endpoint rule then shoves the endpoint past
them. So a flip gate must prove the flip side CLEAR, not prove the natural side bad, and a
test that can only be checked after rendering (the re-draw's curve search) is the wrong
place to discover a side was impossible. Max's rule: pitches and onsets only, global, a
fourth's margin, and the residue goes to `Shift+L`. Do not re-propose a second render pass
or a pre-render geometry solver for this; both were rejected on 2026-10-17 (decisions.md).

## `doc.querySelector('scoreDef')` is the HEAD meter, not the meter in effect (2026-10-17)

Any `@tstamp` computed from ticks must divide by the beat unit of the measure it lands in. The sonata's head `<scoreDef>` is cut time while its movements run 3/4, 4/4, 5/8 and 9/8, so a head-meter read put every breath mark in the 4/4 finale near beat 3 (half the true beat offset) and would be 4× off in the compound movements. Use `beatTicksForMeasure(measure)` (`expressions.ts`, DOM-local) or `model.meterAt(mi)`; `readMeter(doc)` / `getTimeSig()` are the head by design and only seed a walk. Second half of the same bug: a flat scan of `layer.children` for "ticks before this slot" never finds a slot nested in a `<tuplet>` (live doc) or in a `<beam>` / `<bTrem>` / `<fTrem>` (saved and importer documents) and silently sums the whole layer — descend with `contains()` and sum `realTicks` per preceding child. A fresh fixture document can't catch the meter half (its head IS 4/4): set the head elsewhere first (`setTimeSig(2, 2)` then `setMeterAt(1, 4, 4)`), as `breath_endOfBarUsesEffectiveMeter` does. The `<lv>` stub (`computeStubTstamp2`, `model/ties.ts`) had both halves too and was fixed the same day; its tell was Verovio's load-time warning "lv … is ignored, since start … does not occur temporally before end" — a `@tstamp2` that precedes its own `@startid` is this bug until proven otherwise. The suite's console invariant catches that warning, so a fixture that exercises the stub in a non-head meter fails on it even before the model assertion.

## Verovio's "Unable to match @tie" / "slur … could not be matched" on a load are window artifacts, not missing ties (2026-10-18)

The sonata prints 22 of these on every load (9 `@tie`, 13 slur) and they look like lost notation. They are not: a monolithic render of the same `.hkc` through a fresh toolkit (`breaks:'auto'`, whole document) emits none and draws every one of the warned slurs, and on the live pages every warned slur is drawn and each warned measure has as many `g.tie` arcs as tie-start notes. Two render paths cut a spanner on purpose: (1) `renderLineSystems` (systemrender.ts) closes its chunk window over spanners ONCE — a slur from the chunk's last line that ends in the next line's first measure pulls that measure in as an extra pinned line, and that measure's OWN outgoing ties/slurs (into a measure outside the window) are dropped by Verovio in that window; its system is never taken from that window (the chunk that owns the line renders it whole), so nothing is lost. Every warned measure was such a line start. (2) `measureAllSigCtx` (linebreaks.ts) renders two-measure windows per signature context to measure only the leading clef+key width; spanners leaving the second measure are cut and do not affect that width. The tell for a REAL defect is the monolithic render: if it also warns, the document is wrong. Probing recipe: capture `console.warn` around `__composerLoadHkc`, and for each warning read `globalThis.__hklLastWindowMei` (set by `renderLineSystems` before `loadData`) to see the window's measure ids — every warning had the start measure in the window and the end measure outside. A per-measure census (MusicXML `<tied type="start">` / `<slur type="start">` per part vs the fresh import's `@tie` i/m notes and `<slur>` elements per staff) showed 922/922 slurs and 259/260 tie starts carried 1:1; the one gap is Finale's dangling `<tied type="start">` on the A4 of III m. 89's right-hand chord with no A4 after it, which the importer encodes as the `data-pending-tie` + `<lv>` stub — the stub the 2026-10-17 LV fix repaired.

## A post-process re-run must measure what run 1 measured — and a zoom IS a re-run (2026-10-18)

`rescaleForZoom` runs `postProcessRendered` + `placePage` again on every mounted page. Three things made run 2 differ from run 1, and every one of them was invisible to the suite because a one-line fixture document full-renders on zoom instead of rescaling: (1) `injectHejiGlyphs` ran last, so run 1 measured Leipzig `<use>` accidentals and run 2 BravuraText `<text>` cells 8 units tall — the slur re-draw's `collides` test fired on accidentals the curve clears and bulged the slur to pass the phantom (III m. 24 LH), and the instrument gap's ink floor grew the viola/piano gap by 3.5 units per zoom; (2) the gap pass's undo ran after `textlayout` had measured against the widened gap, so the clamp it records (the gap pass's "unmet" term) went unwritten and the shift decayed; (3) the undo left `alignStaffRows`' device-grid phase in the staff transform, so run 2 measured the rows a few units lower than run 1 and rounded a grid step lower, once. Rules: a pass measures the glyph that will be drawn (inject first, measure ink, `inkBox` in `textlayout.ts`); undo EVERYTHING of a previous run before the first measurement of the next (not at the pass's own turn — a slur is an obstacle to the next slur, a shift is an input to the text pass); and "idempotent" is a claim to test, not assert: call `renderer['postProcessRendered'](pageDiv, systems, renderer['originPhaseXOf'](pageDiv))` then `renderer['placePage'](pageDiv)` on a mounted sonata page three times and diff every `data-hkl-*` tag, transform and bbox — a change on run 2 that stops on run 3 is an input difference, one that continues is a drift. Also: `renderer.setZoom(z)` alone only flags the forced render; a probe must call `reRender()` after it or it measures the old zoom (two "zoom experiments" here measured nothing). And a fixture for anything zoom-adjacent must assert, via `renderLedger()`, that the zoom was the in-place rescale and not a full render — otherwise it tests nothing (`pag_zoomRerunKeepsSlursAndGaps` passed on the broken code until its document had several lines).


## A run closure over the post-edit document cannot see what the edit removed (2026-10-18)

A control event lives in ONE measure (a slur or hairpin in its start measure), so removing it shows up in a signature diff as a change to that measure alone, and closing the run over spanners read from the live document finds nothing to follow, because the spanner is gone. Its other segments are still on screen. Symptom: deleting a slur that crosses a system break, or undoing its add, cleared the first segment and left the continuation. Rule: any closure that decides what to REPLACE must consider what is DRAWN (the pre-edit state) as well as what will be drawn. The splicers do this through `Renderer`'s per-render `SpannerSnapshot` and `expandForRenderedSpanners` (decisions.md, same date). The page splicer's reference gate (residue census) catches the stale segment, but only on touched pages and only when a fixture exercises the removal. Additions never reveal this; test removals and undos of cross-line structures explicitly.

## Recorded 2026-10-19: lessons moved out of the architecture docs

Written during the 2026-10-19 rewrite of `docs/architecture/composer.md` and the retirement of the Composer design docs; each lived only in one of those documents or in a code comment.

## A tie's end zone excuses Verovio's endpoint, not contact in general (2026-09-22, recorded 2026-10-19)

Contact near a tie's endpoint is Verovio's endpoint placement, which raising the arch cannot change; testing it made ties unsolvable — a tie whose start note also starts a slur, and a chord's nested ties, which meet at their ends (4 of the sonata's 9 "kept"). Excusing ALL contact inside the zone overcorrected: a raise could carry a chord's inner tie into its sibling. The rule (`render/tielayout.ts`, `END_ZONE` 1.5 units / `END_ZONE_FRAC` 0.2 of the span, `EPS`): inside the zone a raised arch may never bring an edge nearer an obstacle than Verovio's original was at that sample (commit defc3b5).

## "A pitch-based gate is the wrong tool" is narrowed, not withdrawn (2026-10-17, recorded 2026-10-19)

The 2026-09-05 lesson rejected a near-voice pitch gate on the slur flip because it un-flipped p. 17's bass slurs onto their tuplet brackets. The 2026-10-17 gate is pitch-based again (global, a fourth, onsets within the span) and accepts that a refused flip leaves a slur on Verovio's beam or bracket side, because Verovio's own side never collides and a forced side may. What still holds from 09-05: don't diagnose a routing failure (Verovio's endpoint rule) as a space failure. Read the two entries together.

## Profile Composer latency on the sonata, through keystrokes, and confirm layout in Firefox (2026-06-22, recorded 2026-10-19)

A synthetic document (appended measures, sparse inserts) splices in ~30 ms and does not reproduce the cost; the sonata (9 099 notes, 446 bars, ~920 slurs) does. Drive edits through the input layer (keystrokes), not the model API, so `withHistory` and its snapshots are counted. Chromium lays the 190k-px scroll SVG out cheaply and under-reports the forced-layout costs (`getScreenCTM`, `getBBox`) that dominate in Firefox: profile JS passes in Chromium, confirm layout-bound items in Firefox.

## Natural widths cannot come from a justified render (recorded 2026-10-19)

The line partition needs each measure's natural width; a justified line stretches its measures to fill the line, so a width read from it depends on the line's membership — circular for the partition being built from it. Naturals come from the unjustified `breaks:'none'` window. (Pinned-lines naturals were also measured and rejected: no cheaper, and system-first measures need clef/key corrections — decisions.md 2026-09-01 "A thread measured…".)

## Don't run a build or a second Chromium job alongside the suite (recorded 2026-10-19)

A visual fixture was once shot mid-relayout while a `pnpm build` ran, and the sonata probe runner's 300 s eval deadline expires under a concurrent suite. Run long gates alone, and chunk long probes with `from=`/`limit=` rather than sampling them.

## The keybindings catalog drifts from the dispatcher (2026-10-19)

`keybindings.ts` is documentation-as-data, not a dispatch table, and the 2026-06 decision called the drift risk low. It drifted: `Ctrl+L` (slur) and `Alt+H` (string harmonic) are dispatched by `input.ts` but missing from `KEYBINDINGS`, and the expression-mode Delete entry still describes the old moment-wide delete (it now removes the selected mark only). When changing a binding, edit both files in the same change.

## Verovio `select` (measureRange) cannot serve as a page-view window (2026-08-29, recorded 2026-10-19)

Laying out a selection re-breaks its lines, so the selection's systems and page boundaries do not match the full document's — unusable for a pixel-stable window. Revisit only if Verovio gains layout-preserving selection.

## V8 precise coverage: functions appear only once compiled, and block ranges leave gaps (2026-10-19)

Two traps found building the composer suite's coverage map. (1) `Profiler.takePreciseCoverage` reports only functions V8 has compiled so far, so function extents taken from the first snapshot miss every lazily compiled function — a changed line inside one read as module scope and selected every fixture. Take function extents from the source (the TypeScript AST over the snapshot), not from V8. (2) Block ranges are exact where reported but not complete: the code after a conditional expression inside an early-returning function was left inside the function's own count-1 range with no count-0 range covering it, so it read as executed. Painting ranges innermost-wins can therefore only over-approximate; selection built on it errs toward running more fixtures, which is the safe direction. Also: `takePreciseCoverage` with `callCount: true` resets counters, so module top-level code (run once at load) is never attributed to a later snapshot.

**Addendum (same day)**: the catalog was fixed against a full audit of `input.ts` (7 bindings added, 17 descriptions corrected), and fixture `help_catalog_matches_dispatcher` pins what was found. It cannot catch the next drift by itself — the rule stands: edit both files in the same change.

## "Keys current" had come to mean "contexts measured" — a keys-only refresh broke it (2026-10-20)

`PageLineBreaks.ensureSigCtx` returned early when the per-measure signature-context keys were current for the document version, because keys had only ever been recomputed together with measuring every context (`measureAllSigCtx`). Adding a read-only path that refreshes the keys without measuring (`refreshSigKeys`, for `finalSystemJustified` / `partitionOfDocument` after a partition-cache restore emptied them) made the keys current while a new context stayed unmeasured, so the next `ensureSigCtx` skipped the measurement and every lookup in that context missed ("no leading-signature width for context … — refusing", 4 suite fixtures, all with a clef or key change after a section break). Fix: track the version whose contexts were measured (`sigCtxMeasuredVer`) separately. General rule: when a cache's "is fresh" check is shared by two kinds of work, a path that does only one of them needs its own flag.

## A page-view measure's getBBox y is local to the window it was engraved in (2026-10-20)

`g.measure.getBBox()` reports coordinates in its system's own space, which depend on where that line sat in the Verovio window that engraved it (a 6-line load chunk vs a 1-line rebuild): the same measure on the same page read y 4417 after a load and 27007 after a rebuild, while drawing at the same place. A system's placement is a transform above it. Compare on-page geometry with client rects relative to the page card (`getBoundingClientRect` minus the card's), or x/width only from getBBox (the older undo fixtures do the latter for this reason).

## A partition that is a function of the content re-flows tails, so "local edit" contracts go (2026-10-20)

With F (render/balance.ts), an inserted or deleted bar shifts every later line of its section and a width change can re-break past a governed range or onto an earlier page; fixtures that asserted the old repair loop's locality ("no line start moved on a renumber", "the run stops at the reset", "page 1 untouched") encoded the defect's mechanism, not a requirement. Restate them as: the partition is F of the document, and every line F did NOT change keeps its system node. Knock-on that only showed up here: heights are cached per line MEMBERSHIP (start id), so a re-flowed tail on unmounted pages has no heights at all — first-fit used to abort there (decisions.md "Partition F lands").

## Firefox: a spliced system's crisp right edge follows the page's fractional horizontal scroll (2026-10-20)

Found running the undo gate in headless Firefox (`run-probe.mjs --firefox`): with a 1600 px window narrower than the 2161 px page card, the cursor's scroll-into-view scrolls `#score` horizontally, and Firefox scrolls by FRACTIONAL pixels (the page's left read 0, −17.25, −183.233, −125.633 across edits; Chromium scrolls whole pixels). `snapSystemRightEdge` lands a system's right edge on an ABSOLUTE device pixel at the page's current phase, so a system re-engraved by a splice is snapped at a different phase than its neighbors were at assembly: the last measure's width wandered 6750 → 6752.33 / 6747.5 / 6753.33 (≤ 0.35 device px) and an undo did not restore it exactly. In a window wide enough that the page never scrolls horizontally, the same gate is exact (0 changed on all sites). Pre-existing (the snap predates the partition work); real wherever the page is wider than the viewport in Firefox. Run Firefox gates with `--window 2600x1400` unless this is what is being measured.

**Ruled (Max, 2026-10-21)**: not relevant; Firefox tolerance-gate failures of this kind are accepted for now.

## Firefox: `placeFor`'s first-content top differs from the assembler's fit by a few units (2026-10-20)

The pagination fold check in Firefox flagged sonata p. 8 as overflowing by 21 units against a 20-unit tolerance; the assembler's own fit had closed the page at 17.75 over (within its tolerance, by design). Stored extents equal the live ones exactly; the difference is the page's first-content top — `renderer.placeFor` computed 892.83 where the assembler's `firstContentTop` gave 900 (p. 5: 992.83 vs 990), sub-pixel header measurement in Firefox. A check whose threshold equals the fit's tolerance then fails on a page the fit placed legally near the edge. Chromium reads both the same.

**Ruled (Max, 2026-10-21)**: not relevant; Firefox tolerance-gate failures of this kind are accepted for now.

## The width model must follow what is DRAWN, not the live document's form (2026-10-20)

Reload ≡ live failed on the sonata (a reload re-broke two lines of movement III) after a delete made a mid-measure clef measure-initial (m. 313). `relocateInitialClefs` draws a measure-initial clef at the END of the previous measure, and `serialize` SAVES that form, so the live document (clef at the head of 313) and its reload (clef at the tail of 312) are different documents that draw identically — while F's inputs followed the document form: measure 312's natural was never re-measured (the edit's dirty range was 313), and the signature-context key at 313 ignored a clef at the head of its own layer. Fixed: layer-initial clefs key from their own measure, and an edit re-measures one measure to the left (fixture `partF_clefInitialReload`, proven failing without the fix: bar 10 natural 2930 live vs 2998 reloaded). **Resolved 2026-10-21** (next entries): a context's leading-block width was measured from its first measure's bbox x, which includes the system-start bar number, so it depended on the bar it was measured under; it is now measured from the staff line's start.

## Verovio draws a measure-initial clef before the barline when the measure holds an `mRest` (2026-10-20)

Probed on the live toolkit: a layer-initial `<clef>` in a measure with notes, or with a `<space>`, draws AFTER the opening barline; the same clef in a measure whose staff holds an `<mRest>` or `<multiRest>` (in any layer) draws BEFORE it, at the previous measure's end — where it collides with a clef actually stored there. An in-section `<scoreDef>` clef change before the measure draws after the barline with the rest centered, but full size (E062) rather than as a change clef (E07C). Composer renders every empty bar as an `mRest`, so any design that draws a head clef after the barline breaks on exactly the empty bar. (Also: a layer-initial clef at a pinned SYSTEM start draws as a second clef after the system clef, and a `<scoreDef>` clef change at a system break draws a FULL-size courtesy at the end of the previous system.)

## Appending past a layer's last note put content after a barline clef (2026-10-20)

`insertAt` (model/insertion-plan.ts) appended whenever the insertion point was past the last content child, so in an empty layer `[space, clef]` — a barline clef stored at the bar's end, the form every reload produced since the 2026-09-27 placeholder fix — entering a rest gave `[space, clef, rest]`, and the placeholder pass then left `[clef, rest]`: the clef had moved from the bar's END to its START, a whole bar early. Past the last content the insertion now lands at the fill point (before the first placeholder after it), else before a trailing clef run. Fixture `clef_tailStaysOnFill`.

## A system's first `g.measure` bbox includes the bar number; the brace is not in it (2026-10-21)

Verovio draws the system-start bar number (`g.mNum autogenerated`) INSIDE the first `g.measure`, centered on the staff start (−72…72 for one digit, −144…144 for two, −133…133 for "11"); it is the only thing in the measure left of the staff. So anything measured from the first measure's `getBBox().x` carries half the number's width: `measureLeadingSigW` did, and every signature context first measured under a numbered bar was +72/+144 wide (16 of the sonata's 19 contexts, +0.0077 fill per line) — and depended on the bar's number, so a renumber made a live session and a reload disagree (fixture `partF_sigWidthIgnoresBarNumber`: 616.75 under "9", 688.70 under "10"). Measure from the staff line's start (`staffLine`). The brace (`g.grpSym`) sits at −220…−60 under `g.system`, in the page margin on every system but the first; on the first, the instrument names and the brace push the staff to x = 1342, which line 0 pays as `labelIndentW`. Every later system's staff runs from 0 to exactly `pageBudgetW`; the ~222 "ink overhang" constant in that comment is the brace's −220.

## A re-fit judged against pins, not the DOM, keeps stale pages whenever the pins happen to be right (2026-10-21)

The refill carried page starts by line INDEX; when F re-laid a section containing a page start, the index stayed put and now named another line (page 2 "starting" at measure 30 instead of 35). The splicer placed the lines it re-engraved by those pins and left every other system where the DOM had it; the follow-up first-fit compared its result with the PINS — and when the placeholder pin happened to equal the correct answer, it reported "identical pagination" and rebuilt nothing, leaving page 1 with seven systems the fit gave six (`pageKeyChangeSplicesGovernedRange`). Max: "every repartition must repaginate; no path should allow pagination to be stale on mounted lines." Fixed by structure, not by a better carry: the refill carries no page starts; the splicer only engraves; `applyPartition` is the one landing and compares the fit with each page's actual systems. A pins/DOM divergence is now a console error in every mode, so the suite catches it after every refill.

## Moving voices between keys must be two-phase — chained moves orphan a voice (2026-10-26)

`moveVoices` (ref-change migration, and since 2026-10-26 the mapping switch) used to move each
`(oldKey → newKey)` pair in one pass: `activeOscs[newKey] = voice; delete activeOscs[oldKey]`. A **chain**
— A→B while B→C — overwrites B's entry with A's voice before B moves, so B's oscillator is orphaned (it
rings until Clear) and A's voice ends up at C. Chains are not exotic: an octave-sized ref shift with two
keys held an octave apart produces one, and a mapping switch produces them systematically (Euler
`(1,0)→(2,0)` while `(2,0)→(4,0)`). The sample path had the same bug in its final bookkeeping loop; replay
instruments had it through `noteOff`/`noteOn`. Fix: detach every old key first (velocity, voice entries,
selection/sustain membership), then attach every new key. Any future "rename these keys" routine over
state keyed by `KeyId` needs the same two phases.

## A coordinate-frame change is invisible to the typechecker inside arithmetic (2026-10-26)

Making the shared primitives take a required `mapping` enumerated ~100 call sites — but not the inline
Euler geometry: `57 + 4*q + 7*r` (14 sites, Composer included), octave steps `q ± 3`, the syntonic step
`(q + 7, r − 4)`, `(q % 3)` lineage keys, and Q-range constants. Those compile fine and are silently wrong
in another frame (wrong chord sort order, wrong harmonic pitch, wrong SC target). After any change to what
a coordinate means, grep for these patterns as well as following the type errors.

## An evenodd "everything outside" mask must surround the view, not the origin (2026-10-26)

The Ctrl-held valid-ref darkening and the piano outline's out-of-bounds mask both fill a big rect plus the
region's polygons with `evenodd`, in a context translated by the lattice scroll. The rect was
`rect(−diag, −diag, 2·diag, 2·diag)` — centered on the lattice ORIGIN, sized by the canvas diagonal. Once the
view is more than one diagonal from `(0, 0)` the visible canvas falls outside the rect, every pixel loses
one parity flip, and the mask inverts (valid cells dimmed, invalid ones clear). Euler never got that far;
the Wicki-Hayden mapping (whole-tone columns, twice the q range) put valid refs ~1 900 px out (e.g.
`(74, −14)`). Center the cover rect on the view: `(viewQ·dxH + viewR·dxH/2, −viewR·dyH)`. Diagnosis path
that found it: the cell set was right (live validator = table, 11 713 cells), and a port of the outline
tracer reproduced membership exactly under evenodd — so the fault had to be the cover rect.

## Tools outside the typecheck drift silently when a shared signature grows (2026-10-26)

`pnpm typecheck` covers `apps` + `packages` only. The `test/` tools that import app or shared modules
directly (run through `register-ts.mjs`, which strips types without checking them) keep calling an old
signature without complaint: after the note-name mapping became a required argument, `test/interval-names/
smoke.ts` passed none, so `noteName`/`classifyDiatonic` got `undefined` and its spelling and class columns
printed nonsense ("A3 D#4", "AAAAAAA") while the ratio column stayed right. Found only when the Syntonic
work made someone read the output. When a required parameter is added to a shared function, grep
`test/` and `tools/` for its callers too — the compiler enumerates only half of them.

## Live-module harnesses: a missed import edge silently loads a second module instance (2026-10-26)

The `test/hkl-midi/` harnesses reach HKL's live modules through `depUrl(importer, '/src/x.ts')`, which
reads the importer's Vite-transformed source for the dependency's `?t=…` URL — and falls back to the
bare path when the importer doesn't import it. The bare path is a *different URL*, so the browser loads a
fresh copy of the module with its own state: reads look plausible and are disconnected from the app
(`draw.ts` doesn't import `tuning/frequency.ts`; `engine.ts` does). Workspace packages are served as
`/@fs/<abs path>?t=…`, which `depUrl`'s forward slice truncates. Before trusting a new harness, curl the
importer (`curl -s localhost:5170/src/x.ts | grep dep`) for every edge it resolves.

A bare `import('/src/x.ts')` has the same failure, deferred: it works until that module is hot-reloaded,
then the app holds `x.ts?t=…` and the harness a second copy. On 2026-10-29, after edits to `handler.ts` and
`state/midi.ts`, `departure.mjs` dropped from 56/56 to 24/56 with nothing wrong in the app — its fake port was
wired into copies the app never read. It now walks every module from `/src/ui/init.ts` through the app's
own import edges, and its `depUrl` throws on a missing edge instead of falling back to the bare path.
The same day the fallback hid more dead edges. Three gates resolved `state/view.ts` through
`midi/engine.ts` after a refactor removed that import, and `view.ts` had been hot-reloaded, so their anchor
changes went into a copy (held-inputs 24/30, mapping-switch 28/33, velocity-owners 20/22, nothing wrong in
the app). Making `depUrl` strict then exposed two gates resolving `state/tuning.ts` through `engine.ts`,
whose `tuning` import had gone the day before — latent only because `tuning.ts` hadn't been hot-reloaded.
Every `test/hkl-midi` `depUrl` now throws on a missing edge; resolve a state module through the module that
actually reads it.

## Headless HKL pages publish into the live OBS overlay (2026-10-27)

Every HKL page dials the overlay relay at `127.0.0.1:5190` unless `?obsrelay=<port>` says otherwise, so each headless gate run (`test/hkl-midi/*`, the console scans, the transcription round-trip) published its own ref, pan and lit keys into Max's live overlay — and the relay *retained* them, so the overlay kept showing test state after the run ended, until his HKL next sent a snapshot. Any harness that loads HKL itself goes through `isolatedHklUrl()` (`test/composer-test/lib/private-relay.mjs`): the real relay in-process on an ephemeral port. A dead port is no substitute — the refused WebSocket logs a console error the gates count.

## Replaying retained state: the full snapshot first, and it supersedes older deltas (2026-10-27)

A relay that retains last-value-per-type and replays a snapshot *after* the deltas newer than it rewinds the subscriber to the snapshot's moment — invisible in a live session (messages arrive in order) and only on a reconnect. HKL's snapshot of a Ctrl+click slide carries the slide's first frame, so the overlay landed on the old pan with keys still correct (the keys delta re-corrects within a frame; the pan waits for the next ref change). Order is not enough on its own: a delta retained from *before* a later snapshot would then win, so retaining a snapshot must also drop the deltas it carries.

## `apps/hkl/src/types.ts` holds a literal NUL — grep and Edit skip it (2026-10-27)

`VOICE_SEP = '\0'` is a raw NUL byte, so ugrep (this machine's `grep`) treats the file as binary and prints nothing for a match, and the Edit tool refuses it. A codebase-wide `grep` silently misses every declaration in it (`AnimationModule`, `VoiceId`, …). Search it with `grep -a` or Python, and edit it with a byte-preserving script.

## On a fifth-axis lattice, a column fact read on one row is not a pitch fact (2026-10-27)

Every column of the Euler / Wicki-Hayden / chromatic lattice holds all 12 pitch classes, one per row, because rows step by fifths. Structural properties (a column's spelling offset, which boundaries are chromatic or diatonic, where the spelling window wraps, which columns a mapping borrows) belong to **column positions**. Naming them by the pitches on one row turns a positional fact into a false pitch fact.

The chromatic tritone-axis octave census was reported as "every non-pure octave is G#→Ab or D#→Eb". Those were only row 0's spellings of band positions 3 and 10; Max found non-pure octaves above every chromatic pitch. Likewise, "the As with Ab to their left" is a row-dependent subset of every pitch class.

State such results by position (or by interval class: "an enharmonic augmented 7th"), give one row's spellings only as an example, and spot-check another row before generalizing.

## Evidence for a construction rule must be a consequence, not its definition (2026-10-27)

Arguing for the chromatic "carry" rule (an unadjusted copy keeps its source band's comma), I cited "the copy relation then holds exactly in every mode, 72,625 cells". Max: that *is* carry. Copying a cell exactly makes the copy match it, and a check of it only exercises the implementation.

Before calling something evidence, ask whether the alternative could have passed the same check. Real evidence turned up afterwards, unplanned:
- Carry puts both of the band's spelling-window wraps on a pitch-band boundary.
- So every Polysyntonic tritone-axis octave is pure or 2/1·schisma (188 + 35 on the Lumatone).
- Without carry: 170 pure, 16 schisma, 19 +PC, 18 −SC.

Search a design's consequences, not its definition. Censuses over the real footprint find properties no one designed (docs/architecture.md → Chromatic, "Tritone-axis octaves").

## An overlay must live in the frame its marks measure; a capture that resizes the viewport shows the drift (2026-10-27)

Page view centered the cards with `margin: auto` while `#cursorOverlay` kept the pixel coordinates it was drawn at, so every change of `#score`'s width slid the notes under a stationary cursor. It went unnoticed because every page-view baseline was captured after `visual.mjs` widened the viewport (1600 → ~2185 px): each one recorded the cursor ~12 px left of its note, consistently, so diffs never flagged it — a baseline seeded from a wrong render pins the wrong render. Two rules: (1) anything drawn in measured coordinates belongs in the same positioned element as what it measures (now `div.score-content`; decisions.md 2026-10-27); (2) when a screenshot disagrees with what Max sees live, list what the capture does that a browser doesn't — here a device-metrics override after the cursor was drawn — before measuring anything in it. `test/composer-inspect/inspect.mjs --screenshot` does the same override (and probes that call `renderer.setZoom` directly bypass the app's zoom path): its images showed the bar on a grace's notehead, a state no user can reach, and several rounds went into "fixing" that. Screenshots come from fixture `visualBaseline`s.

## Firefox pads a stroked SVG path's box by stroke-width × miter-limit / 2 (2026-10-28)

`getBoundingClientRect()` on a stroked `<path>` in Firefox is an estimate, not the ink: under the default `stroke-linejoin: miter` (miter-limit 4) it pads by 2 × the stroke width on every side, even on a single straight segment that has no join. A Verovio stem (20 units) came back 8 px wide around ~1 px of ink; a grace slash (24 units, inside `g.stem`) pushed its grace's box 4.6 px past the flag tip. Chromium reports geometry (a vertical stem is 0 px wide), so Chromium fixtures never see it. It mattered where a stem is the edge of a box the cursor measures from and the spacing is tight: a flagless up-stem grace or a slashed grace put the bar on the main note in Firefox only. Fix: `stroke-linejoin: round` on `.stem path` in Composer's and HKL's notation CSS — invisible on single segments, and Firefox's pad drops to half the stroke width (measured: quarter grace box 281.8 → 279.22 vs notehead ink 278.88; slashed 294.62 → 291.5 vs flag 290.05). Measure Firefox geometry with `run-probe.mjs --firefox` (DOM numbers, no screenshot); the fixture runner is Chromium-only.

## Headless-Chromium gates leak the browser and its profile unless they stop it (2026-10-28)

`launchChromium()` (`test/composer-test/lib/chromium.mjs`) returns `{ port, profileDir, proc, stop }`. The `test/hkl-midi` gates ended with `try { chrome.kill?.(); } catch {}`: there is no `kill`, so the optional call did nothing, and Node does not kill a spawned child when it exits. Every run left a headless Chromium (≈0.5 GiB with HKL loaded) and its `--user-data-dir` profile (≈300 MB once a page has run). Where /tmp is tmpfs, that profile is RAM: 120 of them (10 GB) had piled up over five days, and seven gate runs in a row then tipped the machine into an OOM kill that took VS Code and pipewire with it (and anything started from a VS Code terminal, such as a dev server). `stop()` now removes the profile again once Chromium and its network-service child are down, and returns a promise; a gate must `await chrome.stop()` before `process.exit`, or the later removals never run. After a run, `pgrep chromium` and `ls /tmp/hkl-composer-test-*` should both come back empty.

**Removing the profile right after SIGTERM still leaks an empty one (2026-11-01).** Chromium writes `Local State` and `Default/` while it shuts down, from the browser and from helpers that outlive it by about 20 ms, so a removal right after SIGTERM is undone. The Composer runner itself called the async `stop()` without awaiting it before `process.exit`, and eleven other harnesses did the same synchronously (SIGTERM, `rmSync`, exit). Each run left a few KB, and 36 were in /tmp. Waiting a fixed time after the main process exits only narrows the window. The deterministic condition is that no process runs on the profile: every Chromium process names it with `--user-data-dir=<dir>`, and a Firefox names it with `--profile <dir>`. `stopBrowser(proc, profileDir)` (`lib/chromium.mjs`) waits for that, about 35 ms after SIGTERM, SIGKILLs anything left after 10 s, then removes the profile. It is synchronous, so `stop()` is too, and every harness that spawns its own browser calls it. **Trap:** Chromium rewrites its process title, so `/proc/<pid>/cmdline` is one space-joined string, not NUL-separated argv. An exact-argument match finds no process at all and removes the profile at once.

## An omitted boolean argument reads as false in an untyped caller (2026-10-29)

Adding the required `banded` to `coordExps` / `noteName` / `keyColor` / `hejiCommasFor` let `tsc` find every TypeScript caller (52), but the `.mjs` oracles under `test/` get no arity check. An omitted trailing argument arrives as `undefined`, which is falsy, and `false` is the *new* branch (unbanded), so a missed call would have tested a different layout and still passed its own checks.

- Sweep `test/` and `tools/` with grep and pass the new argument explicitly at every call.
- Diff every gate's full output against a pre-change baseline. Here all eight were byte-identical apart from Node's PID.
- Found on the way: `test/wh-layout/oracle.mjs` had called `coordExps` without `anchor` since Syntonic landed. That was harmless only because it tests band-uniform modes.

## Max's dev server hot-reloads every save, half-finished ones included (2026-10-29)

Mid-change, `draw.ts` read a banding-keyed `VALID_REF_TABLE` while the generated table still had the old shape (its probe hadn't run yet). Vite hot-reloaded the pair into Max's open HKL and the lattice stopped rendering (`(intermediate value)[b] is undefined`). The typecheck would have caught it, but it runs only when I run it, and the page reloads on every save.

- Order edits so every save leaves the app running: generated data, or a placeholder of the new shape, before its consumers.
- Run `pnpm typecheck` before moving on from a shape change, not at the end of the phase.

## Two caches blitted with one geometry must be rebuilt at the same geometry (2026-10-29)

HKL's hex and text layers are separate offscreen canvases, but `draw()` blits both with one module-level geometry (`gridRef`, pad, size). A sliding Ctrl+click built both at the tween's midpoint geometry. A later Note names toggle rebuilt only the text layer, and `sizeGridCanvases()` moved the shared geometry to the final view, so the hex layer blitted out of place: the lattice desynced from the labels and the outline (Max). The dirty flags were correct per layer. The bug was that geometry is shared state neither flag owned.

- Where caches share a geometry, record the geometry they were built at (`builtGridKey`) and rebuild every cache when it moves.
- The gate compares the frame with a from-scratch rebuild (`test/hkl-midi/layer-sync.mjs`): a pixel identity catches any drift without knowing its cause.

## Fifths-layout assumptions hide in the gates too (2026-10-30)

Widening `Mapping` to the nine presets surfaced the assumptions the compiler can't see, and most were in gates rather than app code:
- the Syntonic oracle took "the first column of band b" as `b·W − W/3`, fractional for the Accordion's W = 4;
- it also took a band step's comma change from the band index. But a cell carries its pitch band's offset (`pitchBandOf`), an odd chromatic column carries the band five columns left, and the Accordion's bands start on one;
- the unbanded oracle expected spelled twins only from the mapping named `'chromatic'`. Bass has them too, as does every c = 1 layout;
- the alignment gate asserted rows are 3:2, which holds only where r is the pure line of a plain layout;
- the layout-presets oracle's "old closed forms" section iterated `MAPPINGS`, meaning the three.

Derive such facts from `layoutOf(mapping)` (`⌊4/c⌋`, `pitchBandOf`, `c`, `s`, `invert`): the rule AGENTS.md sets for app code applies to tests as well. A gate that names a mapping, or uses `W/3` or 7, is the same bug in a place no typecheck reaches.

One survived in app code since before the presets: Composer's ottava playback added Euler's 3 columns per octave in every mapping, which is a tritone in Wicki-Hayden and three semitones in chromatic. Only a fixture in a new layout's mapping category caught it (`map_ottava_band_width`, 2026-10-30). Playback now shifts by `bandWidth` per octave.

## An unpinned dependency is an unreviewed change (2026-10-30)

Composer loaded Verovio from `verovio.org/javascript/latest`. The morning 6.4.0 shipped, 62 of 63 visual baselines failed with nothing changed here.
- **Cause:** a new hidden `<g class="… placeholder">` at every `sb`, `pb`, `scoreDef` and `section` is `visibility: hidden` and so stays inside `getBBox`. That raised every system's box, which Composer's page fit reads.
- **Foreseen in principle:** decisions.md 2026-09-02 had already called a model of Verovio's stacking "exact today and one release from wrong".
- **The remedy is the pin:** `VEROVIO_URL` names an exact release (decisions.md "Pin Verovio").
- **Triage when visuals drift uniformly with no local change:** check every runtime-fetched dependency's version first; Composer logs `Verovio <version>` at startup. Then bisect by pinning: the old version should pass everything, and the new one plus a fix should too.

## Key distance on the lattice is not |Δq| + |Δr| (2026-11-01)

The six neighbors of a cell are (±1, 0), (0, ±1) and (±1, ∓1), so the key steps between two cells are `(|Δq| + |Δr| + |Δq + Δr|) / 2` (`picker.ts`). |Δq| + |Δr| counts each step along the (−1, +1) diagonal twice: a minor third is one key, not two.
- **What it cost:** the interval-names enumerate tool used |Δq| + |Δr| in 2026-05. Its "81:56 at 4, 10:7 at 7" bound the septimal tritone names to 81:56 / 112:81 for five months. In key steps the figures were 2 and 5, and the diminished 5ths ran the other way (decisions.md, "Septimal tritones are 10:7 and 7:5").
- **Before a reach argument decides a name:** measure in key steps, fold octaves and complements, and compare both members of each complement pair. A single entry names both, so one side's distance is half the evidence.

## "Every other term keeps its sign" is a rule nobody derived (2026-11-09)

The inverted-layout color rule (2026-10-30) mirrored one term and declared that the rest kept their sign. The list named comma offsets nobody had worked out on the fourths spine, and it was wrong for all but the syntonic comma: for ten days the Accordion, Randal and Park were off by 2 hue steps per band when unbanded or in Schismatic (decisions.md, "Color is the spine rule; no comma terms").
- **Derive from the generating rule, not from a base plus corrections.** Color is the spine rule (docs/architecture.md → Color scheme); a per-comma hue step is a consequence to compute, never an input.
- **An equality that holds in Euler may be a coincidence of fifths.** 12 fifths span 7 octaves and there are 7 hues, so a Pythagorean comma keeps its hue; 12 fourths span 5. (Since 2026-11-10 the fourths spine has its own 5-hue cycle, so the comma keeps its hue there too: the 7 was never a free choice, it is the spine step in semitones.)
- **A gate that recomputes the implementation's formula pins the code, not the intent.** The oracle and the color gate both agreed with the bug. Section L now states the rule in the spine's terms and checks a consequence in Max's words (unbanded Ptolemaic is one stripe per octave).
- **Test a conceptual description against the code as a hypothesis.** The bug surfaced only when Max's one-sentence rule was implemented literally and compared cell by cell; reading the code's own terms back as "rules" had hidden it.

## A headless browser is not a silent one (2026-11-09)

Headless Chromium plays to the machine's default audio output. An HKL page stays quiet at boot only because the audio context waits for a user gesture, and an input event injected over CDP (`Input.dispatchMouseEvent`, `Input.dispatchKeyEvent`) is one. The layout-builder tray gate pressed the mouse on the lattice to prove clicks pass under the tray, left that key selected, and then switched layouts and tunings about 60 times: the selected key re-pitched through Max's speakers on each of three runs.
- **Mute at launch, at every launch site.** `--mute-audio` for Chromium (the shared launcher `test/composer-test/lib/chromium.mjs` and every standalone spawn); for Firefox, which has no flag, `media.volume_scale` `"0.0"` in the profile's `user.js`. Muting the output device changes nothing the page's audio graph computes, so gates that assert on audio state are unaffected.
- **What the audit found:** 13 launch sites, one of them muted (`test/react-consumer/run.mjs`). A rule that lived in one gate's comment protected one gate.
- **A gate releases what it presses**, and asserts that it did, before driving the app through anything else.

## Two tests of "inside" need one geometry (2026-11-12)

With Extend pattern off, a click near the rim of the outline could select and sound a key just outside it, which the overlay hides. Max found it while playing Snake on the canvas. `hexAtPoint` asked two questions with two geometries: is the point inside the outline polygon, and which drawn key center is nearest. The polygon's edges sit `outR = hexR + 1` from a rim key's center (17 px at medium size) so the white stroke clears the keys, while the midpoint to the next key is about 0.89 `hexR` (14.2 px). The 2.8 px between them, mostly under the inner half of the stroke, was inside the polygon and nearest to a hidden key, because the keys just outside the outline are drawn too (the margin a layout slide needs). It was not a corner case: at medium size, 3.9% of the clickable area on the Lumatone outline, 7.8% on the QWERTY outline and 9.4% on the Piano outline, and every hex size was affected.
- **The fix is one set of candidates, not a narrower polygon.** When the overlay hides the outside keys, only the outline's keys can be the answer, and the strip goes to the rim key it borders. Shrinking the polygon to the key edges would have left a dead band under the stroke.
- **When two conditions are meant to agree, ask where they do not.** Each was right by itself; the bug was the region between their boundaries.
- **A whole-canvas scan found it in one pass** (`test/hkl-midi/outline-clicks.mjs`): every point must resolve to nothing or to a key of the outline. Checking a handful of clicks at key centers never would have.

## "The first one past this line" finds something else when the line is wrong (2026-11-15)

`trim.py` found the overlay's outline as the topmost always-white pixel below the top of a fixed crop, per column. With the lattice moved 29 px up for a tall score, the crop's top row was already inside the lattice in a quarter of the columns, and there the first white pixel was a note label, or the bottom outline. The camera mask swallowed those columns of the overlay and shifted them 10 frames with the camera; the cut showed stripes.
- **A search bounded by an assumed position does not fail when the assumption does; it returns the next thing that matches.** Identify the object by what it is (here: the one large, thin, connected white shape in the frame) and let the position be a result.
- **The guard counted the wrong thing.** "Outline found in at least 90% of the columns" counted columns with any white pixel, so labels satisfied it. A sanity check has to test a property the wrong answer lacks.
- **The run printed the evidence**: `outline top y 950-1301`, where a zigzag spans about 40 rows. A range that should be narrow is worth a threshold or at least a second look.
- **Every earlier session was fine by luck of direction**: the lattice had been moved before, but only downward, where the top-down search still met the outline first.

## A box that scrolls one way scrolls both (2026-11-18)

The Guide's tab bar had a scrollbar that moved it by one pixel, on every tab, since the bar was written (2026-06-07).

- **`overflow-x: auto` makes `overflow-y` `auto` too.** CSS does not allow one axis to scroll while the other stays `visible`, so a bar meant to scroll across when its tabs do not fit is a scroll box down as well.
- **Then a 1px overhang is 1px to scroll.** The active tab reached over the bar's bottom border with `margin-bottom: -1px`. Inside a scroll box that overhang is clipped, so the effect it was for never showed, and it is scrollable content, so a scrollbar did.
- **Fix at the cause**: nothing sticks out. The bar's bottom line is an inset shadow inside the bar, and the active tab covers it with its own ground (`apps/guide/src/guide.css`). `overflow-y: hidden` would have hidden the scrollbar and kept the overhang.
- `test/shapes/guide-tab.mjs` holds the bar to nothing to scroll, down or across (`scrollHeight − clientHeight`); it read 1 before the fix.

## The same thing drawn in two places is not the same picture until it is measured from itself (2026-11-18)

The lattice shape guide's solver gave identical shapes from every starting note, and the pictures still differed: 444 device pixels wide from E♭, 448 from C.

- **Rounding a bounding box takes in where the thing is.** The painter floored and ceiled the picture's bounds from the keys' absolute lattice positions. The same shape somewhere else has the same extent and other fractions, so it rounds to another whole size, and its edges fall on other sub-pixels.
- **A pixel was enough to matter**: the page decides how many entries share a row by picture width.
- **Fix**: lay the shape out from one of its own keys (its bass). Then where it lies cannot reach the picture.
- **The data comparison could not see it.** The roots gate compares keys; only the page gate, comparing rendered sizes entry for entry against the C page, did.

A second one from the same day: **a per-key cache in a pure module is a leak in a sweep.** The solver keeps its lookups per reference, which is right for a page (one reference) and took a 2 GB heap for fifteen roots over forty-eight layouts in one process. `forgetShapes()` clears them; the roots gate calls it after each root.

## Verovio's clefs are per layer; a `sameas` clef is the carrier that draws nothing (2026-11-18)

An eighth rest sat inside a half-note chord in the last bar of a two-voice bass staff (mazeppa.hkc m. 8). The upper voice hopped to treble and back and ended the bar on a G clef; the lower voice held half notes. The rest pass (`notation/restlayout.ts`) was right; its clef input was not.

- **`middleSteps` (`notation/staffpos.ts`) wrote an inline clef into the staff's running clef at once**, so a layer walked later in document order was read in the earlier layer's LAST clef of the bar. Its own comment said "from the next measure on". The lower voice's a3 was read as treble (four locations under the staff), and both rests were pinned to loc 6.
- **It had been right by luck**: every earlier bar ended in the clef it began in. A rule that is only tested where two readings agree is not tested. In the sonata it misread one chord (a closing barline clef in an otherwise empty layer), with no consumer.
- **Fix**: a layer with no clef of its own in a measure reads the staff's clef as of the measure's start. Fixture `engr_twoVoiceRestUnderOtherVoiceClef`.

Measured on the bare toolkit, Verovio 6.3.0:

- An inline `<clef>` sets ITS layer for the rest of the measure. Another layer of the staff keeps the old clef until the barline, then every layer starts in the last clef of the measure in document order.
- A plain second `<clef>` in the other layer at the same moment overprints the first; before a later onset it draws a second glyph at that onset.
- **`<clef sameas="#id">` in the other layer draws no glyph and takes no space, puts that layer's notes in the clef, and leaves the next system's leading clef alone.** It works inside a `<tuplet>`, a `<beam>`, a beam in a tuplet and a tuplet in a beam: the later members are drawn in the new clef, the number, bracket and beam stay whole.
- `visible="false"` on a clef is honored (unlike on a rest) and does the same, **but when it is the last clef of the measure in document order the next system's leading clef is not drawn.**
- A drawn clef inside one `<beam>` is drawn between the notes under a single beam.

**A wrong reading from the same probes**: in the one-layer case the two voices' notes on a beat stood 4 px apart, and I reported it as the clef misaligning the layers. The test pitches made the voices CROSS once one of them changed clef, and Verovio offsets crossing voices on purpose. A probe that varies one thing has to keep the rest of the picture ordinary; a fixture with the same crossing failed its alignment check and showed it.

## "Changed since I last looked" cannot tell who changed it (2026-11-18)

The clef seat pass (`model/clef-seats.ts`) decides that an edit carried a clef by comparing its moment with the one remembered at the previous pass, and puts a carried clef back when the staff's other voice still holds the old moment.

- **The range command moved a clef on purpose and the pass undid it.** It respells an existing barline clef from the next measure's head to this measure's tail, where it is drawn. To the pass that was a clef that had left its moment with another voice able to hold it, so it went back to the head. `clef_range_barlineEnd`, written weeks earlier for another bug, failed on it.
- **A detector built on a remembered state needs to be told about deliberate writes**, or every command that places the thing itself has to be seen as an accident. The clef writers run the pass with `deliberate`, which seats and remembers without judging.
- **Where the pass runs decided what it saw.** `normalizeTies` looked like the shared post-mutation hook, but on the insert path it runs before placeholder normalization, and that is the step that shifts a layer's content after a delete. Judged there, a clef had not moved yet; it would have been judged one edit late. The pass belongs after the last step that moves what it measures.

A second one from the same day: **an A/B of two SVGs must not be order-sensitive when the change moves an element between groups.** Moving a clef from one layer to another reorders the `<use>` elements Verovio writes without moving a glyph; comparing the lists position by position reported a clef where a rest had been. Sorted, the 15,264 placements were identical.

## A render-only document flag is invisible to every splice (2026-11-21)

Max opened a score saved with HEJI off, ticked *HEJI accidentals* in Setup, and nothing changed until he saved and reloaded. The flag lives on `<hkl:config>` and is applied to the render clone (`model.serialize`), so flipping it changes no measure: page view's refill found an identical signature diff and took its no-op, and the scroll splicer returned "nothing changed". *Ignore color* is applied the same way and failed the same way.

- **It had worked by accident.** A Setup apply used to call `forceFullRerender('setup apply')` for the sake of the title block. When the page shells took the headers over (2026-10-09) that call went, and with it the only thing that made the two flags reach the screen; no gate noticed, and it was reported six weeks later. When a blanket invalidation is removed, list everything it was covering for, not only the reason it was added.
- **Fix**: the renderer owns the question. `renderer.setDisplayFlags(heji, ignoreColor)` is idempotent, like `setPageScale`, and forces a full engrave when either flag differs from the last render's; `reRender` calls it before the heaviness prediction, so the cause no longer matters (Setup, undo, redo, load) and a large score keeps its badge. Any future state that changes the engraving without changing a measure needs the same treatment or a place in the signatures.
- **A one-line score cannot show a stale page render.** The first page-view fixtures (one measure) passed against the broken code: a single-line partition is never adopted, so page view derives on every render (`single-line partition` in the splice ledger). A fixture about page view's no-op or splice needs a score of several lines, and should assert that ownership was active before the step under test (`heji_setup_toggle_page`).
- **The fixtures had always set the flag before entering notes**, so the note edits dirtied the measures and carried the flag with them. A flag is only tested when it is flipped on a score that is already on screen.

## A set that means "lit" and "held" at once makes every writer an input source (2026-12-03)

Composer playback lit its keys by adding them to `selection.selectedKeys`, the set that holds the keys the player is holding. Everything that reads that set as "held" then treated the score's notes as the player's.

- **A key press reconciles audio against the whole set.** `syncAudio` starts a voice for every member with no voice under the bare key. Single-instrument playback filed its voice under the key, so it escaped. An instrument-tagged voice is filed under `instr\0key`: one key press during such a playback started a second voice on every key the playback had lit. Reproduced on the state the scheduler leaves (a voice under `viola\0` + `1,0`, `1,0` selected, then a press of `2,0`: three voices).
- **The escape was its own bug.** Sharing the voice id meant the player and the score shared a voice on a common key: `pressHeld` stopped the score's voice, and the score's note-off then released the player's note and deselected the key.
- **A sostenuto locked the score's keys**, and the score's pedal parked its voices in `audio.sustainedKeys`.
- **The guards were per call site** (`coordOf(k) === k` in seven places, `playbackOwnedKeys`, the scheduler setting the damper flags by hand to stay out of `onSelectionChanged`), and each new id form needed them all revisited.
- **Fix**: one set per meaning. The playback lights through `selection.playbackKeys` and files every voice under its pitch; what is drawn reads `litKeys()`; live-input code reads the player's sets and `isLiveVoice`. Gate: `test/hkl-midi/playback-voices.mjs` (5 of 49 checks passed before).
- **The source file hid part of it**: `types.ts` held a literal NUL byte (the id separator), so grep read the file as binary and printed nothing for it. It is the escape `'\0'` now.

## Every note has a record, so anything that builds or reads a note by hand has to know it (2026-12-03)

When a note became its pitch record (`data-pitch`; architecture.md → The note record), the model took on one invariant: every `<note>` has a record. `migrateLegacyCells` enforces it on load, turning a cell into the record it sounded and a note with neither into an Equal note from its spelling.

- **A fixture that builds a `<note>` with `createElementNS` and gives it only `pname` and `oct`** now fails the universal round-trip (serialize → load → serialize): the load adds `data-pitch` and `data-fifth`. Found by the full suite in `engr_slurStemsFollowForcedVoice`, the only fixture that built notes that way. Give a hand-built note its record (`'m' + MIDI note` and its place on the line of fifths), or enter it through the model with `__key`.
- **A cell in a fixture is a name, not data.** Fixtures still say `{ q, r }`; the mock turns it into the note that key sounds (`__key`) and an assertion turns a note back into the default layout's key (`__cell`), both through the shipped modules. An assertion that reads `data-q` off a note reads nothing.
- **Tools that parse a `.hkc` outside the app read the old attributes until they are ported.** A local script that pairs a score with its video took each note's key from `data-q` / `data-r`. A file on disk keeps its cells until Composer saves it again, so such a tool fails on the first re-saved score, not on the day of the change.
- **A page script that declares `const URL`** (the hkl-midi gates do, for the page address) cannot also call `new URL(...)`: the declaration shadows the global for the whole module and the call throws before initialization. Use `node:path` for a repo-relative path there.

## Look at the shape before choosing its invariant (2026-12-03)

`trim.py` was to find the overlay's outline in one frame instead of eight, and 2 of 648 single frames gave a wrong outline. Claude reported that only the box height told them apart, which would have meant a hardcoded size. Max: the wrong frames had been identified without any stored size, so the shape itself had to show it.
- **"Nothing separates them" covered only the numbers the survey had saved** (fill, pixel count, box). A claim that no test exists is a claim about every test, and three columns of a results file cannot carry it.
- **The first shape test was a guess about the picture, and wrong.** Point symmetry failed on good frames, because one scene cuts the lattice off at the frame's edges. Rendering the detected group took one command and showed the answer at a glance: a line drawing of one stroke width, with filled blobs attached in the wrong frames. The test that followed (no filled square wider than two strokes) needs no size at all.
- **Measure where the time goes before designing around it.** The search was slow because of eight separate seeks (1.69 of 1.79 s); the analysis was 20 ms a frame. The first response to the slowness had been a cache.
