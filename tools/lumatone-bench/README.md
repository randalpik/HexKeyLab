# Lumatone USB LED benchmark

Standalone Python/RtMidi scratch harness. No HKL app, dev server, firmware edits,
or shared repo dependencies. Run on the computer connected to the Lumatone by
**USB MIDI**. Requires Python 3.10+ and Lumatone firmware 1.0.11+ with 56 keys/board.
The findings below were measured on firmware 1.4.0. 1.5.0 changed the BBB→PIC write
path and adds a batched whole-keyboard color frame (SysEx `0x55`); neither has been
measured here, and the harness still sends per-key `0x01` updates.

```sh
cd tools/lumatone-bench
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
.venv/bin/python bench.py --list
.venv/bin/python bench.py
```

Before running, turn **HKL Auto-sync OFF**, let any outgoing work finish, and
close the Lumatone Editor/other SysEx writers. HKL can remain open for audio;
avoid calibration, tuning controls that send SysEx, and reconnecting it during
the run. The protocol has no transaction/key ID in ACKs, so another writer can
invalidate measurements and restoration. The benchmark never sends note events,
changes mappings/aftertouch/pedals, or saves a preset. The timing suites leave
keystroke lighting as configured; animation playback temporarily disables it
and restores it afterward.

If auto-detection is ambiguous, copy exact names from `--list`:

```sh
.venv/bin/python bench.py --input 'Lumatone input name' --output 'Lumatone output name'
```

## What runs

### Completed findings and parked state (2026-09-22)

The rotation follow-up established ~121 changed-key updates/s on one board versus
~318/s interleaved. Alternating **two boards is sufficient** for the full gain.
Max repeated the timing benchmark while playing and observed the same results.
The earlier ~100/s estimate is not a global LED-update ceiling.

Bad Apple is working as a standalone USB animation benchmark: 30 fps source
targets, 280 physical key samples, 25% vertical compression, binary and four-level
grayscale. Max reported that binary looked very good and four-level was excellent.
The experiment is parked here; HKL animation ownership and synchronized backing
audio remain future work. HKL adopted the board-interleaving improvement for
its per-key top-to-bottom color sync, which Max confirmed worked flawlessly; since
2026-12-03 HKL sends colors as `55h` frames only and has no per-key sync.

For the 232.07-second reference clip, the constant-RTT **simulation** predicts:

| Metric | Binary | Four-level, hysteresis 6 |
| --- | ---: | ---: |
| Source key-value changes/s | 283.6 | 533.7 |
| Sent updates/s after coalescing | 187.1 | 244.3 |
| Exact target match at frame boundaries | 90.6% | 86.3% |

These are simulation results, not measured playback rates. Exact matching is
stricter with four levels; visual quality was assessed on the physical board.
Local reports: `out/apple-simulation-final/report.json` and
`out/apple-simulation-4level/report.json`. Timing runs: `out/20260922-225535-512672/`
and `out/20260922-230547-208442/`. All `out/` assets and reports are ignored local
artifacts, so a fresh checkout needs a local source video and conversion.

### Animation benchmark

The standalone animation path uses the same ACK client, snapshot, verification,
and restoration as the timing benchmark. No HKL app changes. Python standard
library plus the existing MIDI venv; conversion additionally needs `ffmpeg` and
`ffprobe`. The source video and generated artifacts stay in ignored `out/`.

The reference is [Alstroemeria Records' official shadow animation](https://www.youtube.com/watch?v=i41KoE0iMYU).
The downloaded reference is `out/assets/bad-apple.mp4`; its converted 30 fps,
232.07-second animation is `out/assets/bad-apple.luma.json`. This first benchmark
plays **silent video**; it does not start backing audio or synthesize notes.

```sh
# From tools/lumatone-bench; convert any local video to a NEW output filename.
.venv/bin/python animation.py convert out/assets/bad-apple.mp4 \
  --vertical-scale .75 --out out/assets/bad-apple.luma.json

# Offline, using measured mean RTT approximations; open replay.html afterward.
.venv/bin/python animation.py simulate out/assets/bad-apple.luma.json \
  --out out/apple-simulation-final

# Physical playback (add --swap-boards-34 on a unit whose boards 3 and 4 are swapped).
.venv/bin/python bench.py --animation out/assets/bad-apple.luma.json --swap-boards-34

# Short physical excerpt from the beginning.
.venv/bin/python bench.py --animation out/assets/bad-apple.luma.json --swap-boards-34 --duration 30

# Four-level antialiasing, same geometry, frame rate and peak brightness.
.venv/bin/python animation.py convert out/assets/bad-apple.mp4 \
  --levels 4 --vertical-scale .75 --out out/assets/bad-apple-4level.luma.json
.venv/bin/python animation.py simulate out/assets/bad-apple-4level.luma.json \
  --out out/apple-simulation-4level
.venv/bin/python bench.py --animation out/assets/bad-apple-4level.luma.json --swap-boards-34
```

Four-level output uses RGB channel values **0, 32, 64, 96** with the default
`--white 96`; changing `--white` scales the entire palette. It uses the same
spatial averages as binary conversion, quantized to four equally spaced levels.
A six-point source-gray hysteresis margin around thresholds 42.5/127.5/212.5
reduces flicker from tiny crossings (`--hysteresis 0` disables it). Large changes
can jump levels immediately. No temporal dithering or extra packets per update.
The extra cost comes from more keys changing values as edges move. The converter
still defaults to binary, with zero hysteresis; existing binary files remain valid.

Disable other SysEx writers as above. Playback saves all RGB values **and** the
keystroke-lighting flag (GET 0x47), temporarily disables reactive lighting (SET
0x07), and fully initializes frame zero before starting its monotonic clock.
Musical mapping, note traffic, aftertouch and pedal configuration stay intact.
Ctrl+C finishes the outstanding exchange, then restores colors and lighting.
The existing `--restore snapshot.json` command also restores lighting from new
snapshots. It remains compatible with older RGB-only snapshots.

**Geometry:** `animation.py` reads HKL's canonical `baseKeys.ts` and applies its
Lumatone rotation, independently of musical reference/tuning. A small area at
each physical key position is averaged and quantized to two or four levels. The
default is width-fit with centered cropping and 25% vertical compression;
`--vertical-scale .35` approximately fits the whole 4:3 image height, while `.75`
preserves more vertical shape at the cost of cropping. `--zoom` >1 enlarges the
image; `--y-offset` moves the sampled source center by a fraction of image height.
`--threshold` defaults to 128 for binary conversion. Output records levels,
hysteresis, transform settings, positions and
source SHA-256. Files use logical physical indices; `--swap-boards-34` changes
only their SysEx routing at playback, exactly as HKL's setting does.

**Queue protocol:**

1. One globally outstanding SysEx transaction; ACK/error handling stays serialized.
2. At most one unsent target per key (280 total). Each video frame updates the
   desired values. Unchanged keys cost nothing. Obsolete transitions are canceled;
   no historical frame backlog is replayed.
3. A continuously outstanding key retains its first-needed frame timestamp.
   Returning to the predicted device value cancels it; becoming different again
   starts a fresh age. The pending value always comes from the latest frame.
4. Always choose a different physical board from the preceding write whenever possible.
   Within eligible keys choose oldest outstanding frame, then physical center
   distance, then key index for deterministic ties. If only one board needs work,
   use it immediately. No no-op writes are inserted as padding.
5. Age never overrides board alternation. Serving another board makes the previous
   board eligible again, where oldest-first ordering advances its waiting keys.
   An early 100 ms age override reduced simulated frame-boundary matching from
   90.6% to 86.3% by forcing slower same-board writes; all age overrides have been
   removed. Only repeat a board when no other board has a useful pending update.
6. Fold the in-flight intent into predicted state. If a frame changes that key
   while the transaction finishes, schedule the compensating value afterward.
   Never cancel an in-flight packet. A timeout/rejected write aborts and restores.
7. The video clock never waits for the queue to empty. At EOF/stop discard unsent
   animation targets, finish the active exchange, verify known RGB state, restore.

Simulation drives this scheduler with frame events and one completion event at a
time, using 8.2 ms same-board and 3.1 ms switched-board transactions by default.
It excludes preparation/restoration and assumes constant RTTs, so its prediction
is not a substitute for hardware/visual results. Override with `--same-ms` and
`--other-ms` for comparison.

Physical output adds `animation-trace.json` and a standalone `replay.html` beside
the usual report/CSV/snapshot. Replay shows target versus ACK-tracked pixels;
simulation produces the same interactive replay. Both support Play/Pause, a seek
slider and a `#30` URL fragment to inspect 30 seconds. They work as local files.
The physical keyboard itself is the live display; browser replay is generated
after playback. This is not yet an HKL canvas mode.

`report.animation` measures updates/sec across the whole clip, source change
demand, outstanding age at ACK, queue cancellations/peak size, and Hamming error
against target frames reconstructed from ACK timestamps at each frame boundary.
It also records normalized absolute brightness error: a one-level miss in the
four-level movie counts as one third of a black/white miss. Exact matching becomes
stricter with more levels; both metrics compare each run to its own target movie,
and neither establishes whether antialiasing improves perceived image quality.
Matching fraction includes easy static/black areas; inspect the replay for
recognizability. The observed maximum transport rate is higher than whole-clip
updates/sec because unchanged periods naturally leave the queue idle. Readback
and ACK replay are controller evidence, not optical verification of each LED.

For the **board-rotation follow-up**, run:

```sh
.venv/bin/python bench.py --suite rotation
```

This compares **one, two, three, and five boards**, changing colors on each visit
and cycling through all 56 key indices on each selected board. Four passes control
for test order and rotation direction:

| Pass | Test order (number of boards) | Board rotation direction |
| --- | --- | --- |
| 1 | 1 → 2 → 3 → 5 | Forward |
| 2 | 5 → 3 → 2 → 1 | Forward |
| 3 | 1 → 2 → 3 → 5 | Reverse |
| 4 | 5 → 3 → 2 → 1 | Reverse |

Default board subsets are `[1]`, `[1,2]`, `[1,2,3]`, and `[1,2,3,4,5]`.
Reversing direction reverses each subset, **without changing its membership**.
The one-board phase is `board`, two/three are `interleaved2`/`interleaved3`, and
five is `interleaved`. The default is 16 × 10 seconds = **160 seconds of timed
work**, plus verification and restoration; allow about three minutes. `--seconds`
and `--repeats` override duration and pass count. Phase order alternates each pass;
rotation direction alternates every two passes. To test different board subsets:

```sh
.venv/bin/python bench.py --suite rotation --boards 3 4 5 1 2
```

`--boards` must contain each SysEx board once; tests take the first 1/2/3/5 entries.
The rotation suite's one-board baseline uses its first entry; `--board` still
selects the single-board target in the original baseline suite.

The initial measured run reached ~316 changed keys/sec interleaved versus
~121–126/sec for same-board/grouped traffic. The completed rotation follow-up
confirmed that two-board alternation already gives the full ~318/s gain. Max
reports the same timing while playing; no extra playing-versus-idle run is needed.

The **original suite** is still the default (`bench.py` or `--suite baseline`):

The harness queries firmware, reads all 280 RGB settings, and writes an fsynced
`snapshot.json` **before the first color change**. Unsupported or malformed
readback aborts without color writes. It then runs these phases for 10 seconds each:

| Phase | Pattern |
| --- | --- |
| `single` | Repeated black/white changes to one key |
| `board` | Cycle through 56 keys on one board, changing each on every visit |
| `grouped` | All 280 keys, board 1 then 2 … 5 |
| `interleaved` | All 280 keys, cycle boards 1 … 5 for each key index |
| `unchanged` | Repeated identical color on one key: fast-ACK control only |

`--phases` can override either suite's phase list. `--repeats 4` also enables the
four-pass order/direction schedule for a custom list.

All changed-color phases guarantee a value different from the previous ACKed
value, including the first write after the snapshot. “White” is RGB (96,96,96)
by default; `--white 255` selects full white. A global scene inversion and a
single blinking key are visually different; the phase names make this explicit.
All addressing is **SysEx board 1–5 / key 0–55**, not HKL spatial board order.
The physical board swap does not affect coverage or restoration.

One request is outstanding at a time; the next is sent as soon as the previous
ACK is consumed. There is no intentional pacing delay or polling sleep. This
measures the native host/USB/firmware/PIC stop-and-wait path. It does **not** claim
to find the absolute hardware ceiling or test unsafe unacknowledged bursts.

Each phase's final RGB readback is checked outside the timing window. Readback
is controller state, not optical verification: watch or film the board as well.
The changed-write PIC-ACK path was identified in the local firmware binary;
firmware versions may differ. No-op ACK/s must not be interpreted as LED throughput.

### Whole-keyboard frames (firmware 1.5.0, SysEx 55h)

Firmware 1.5.0 adds `F0 00 21 50 <board> 55 <data> F7`: board `0` with 840 data
bytes (all five boards, 847 bytes on the wire) or boards `1`–`5` with 168. Data is
56 keys × R, G, B per board, boards 1→5, each value **7-bit**; the firmware stores
`value << 1` and pushes the colors through its normal PIC write path. The length
is checked exactly (anything else is answered ERROR, 03h). The ACK is **deferred**
until every responding board's PIC has taken its colors, so one ACK = one frame on
the LEDs. A new frame sent before that ACK replaces the pending one and its ACK is
never sent, so the harness keeps one frame in flight. (Read from the 1.5.0 binary:
`setOctaveColours`, `colourFrameStarted`, `colourFrameBoardDone`.)

```sh
# Frame-rate probe: whole-keyboard black/white frames back to back
.venv/bin/python bench.py --phases frame --seconds 10

# 8-bit gray conversion, then frame playback
.venv/bin/python animation.py convert out/assets/bad-apple.mp4 --vertical-scale .75 \
  --levels 256 --out out/assets/bad-apple-gray.luma.json
.venv/bin/python bench.py --animation out/assets/bad-apple-gray.luma.json \
  --swap-boards-34 --white 254 --gamma 2.2
```

Gray playback sends the newest due source frame after each ACK and drops any it
fell behind on, so the video clock never slows; frames identical to the last one
sent are skipped. `--white` is the 8-bit full-white level (7-bit on the wire, so
`--white 254` gives all 128 levels) and `--gamma` maps source gray to LED level.
`--frames` plays an existing 2/4-level movie the same way. The report's
`animation` block gives `sent_fps`, `frames_dropped`, `frame_rtt_ms` and
`display_lateness_ms` (ACK time minus the frame's place on the video clock);
`frames-trace.json` has every frame. `simulate` and `replay.html` cover only the
per-key 01h path.

## Suggested runs

For longer rotation measurements (four minutes timed work):

```sh
.venv/bin/python bench.py --suite rotation --seconds 15
```

Optional original-suite comparisons, with HKL Auto-sync still off:

```sh
.venv/bin/python bench.py --seconds 15 --out out/idle
.venv/bin/python bench.py --seconds 15 --out out/playing
```

Directories must be new. To compare individual boards:

```sh
.venv/bin/python bench.py --phases single board --board 1 --seconds 15
```

Repeat with boards 2–5. `--key` selects the single-key phase's index (default 28),
and `--board` defaults to 3. Allow about a minute for the default run plus snapshot,
verification, and restoration. Ctrl+C/SIGTERM stops after the outstanding exchange
and restores colors. A timeout, BUSY, NACK, or malformed readback ends testing;
the harness does not retry questionable measurements and count them as successes.

## Results and recovery

Each run produces an ignored `out/<timestamp>/` directory (or `--out`):

- `report.json`: firmware/ports/platform/settings, per-phase ACK/s, p50/p95/p99/max
  ACK latency, status counts, incoming MIDI counts, verification and restoration status.
  Version 2 includes the exact planned schedule, unique `run_id`, pass number,
  selected boards/direction, per-board RTT, same-board versus different-board RTT,
  host ACK-to-next-send gaps, and board revisit intervals (previous send/ACK to
  next send on that same board). Timing distributions include n/mean/p50/p95/p99/max
  in milliseconds, computed within each phase only. The first write has no prior
  transition/revisit sample. Compare all repeats rather than only the fastest one.
- `messages.csv`: every transaction, phase, board/key, outgoing bytes, monotonic
  send/receive timestamps, status and RTT. `run_id` distinguishes repeated phases;
  setup/readback/restore are labeled separately.
- `incoming.csv`: observed note/CC/aftertouch traffic and unrelated SysEx with callback
  timestamps. This counts observed traffic; without a known source stream it cannot
  prove absence of dropped notes or measure physical key-to-audio latency.
- `snapshot.json`: original RGB settings in SysEx board/key order, for recovery.

Normal exit, Ctrl+C, and errors attempt restoration, then verify all RGB values.
A disconnected device or killed process cannot restore itself; reconnect, stop
other SysEx writers, and run:

```sh
.venv/bin/python bench.py --restore out/PREVIOUS-RUN/snapshot.json
```

Restoration failure is explicit and returns nonzero. Re-enable HKL Auto-sync
afterward if desired. No presets are saved by this tool.

For display planning use **changed updates/sec**, its tail latency, and the
idle-versus-playing difference. At rate R, a fully changed frame takes at least
280/R seconds; a target rate F can sustain R/F changed keys/frame on average.
The completed Bad Apple simulation comparison is recorded above; use its replay
and physical playback to judge the tradeoff between update demand and clarity.

## Hardware-free checks

```sh
python3 -m unittest discover -s tools/lumatone-bench -v
```

Run that from the repo root; no MIDI dependencies required. Tests exercise
response filtering, rejection/timeout handling, changed/no-op separation, and
full-run restoration after partial writes and interruption against a fake device.
Rotation checks cover constant board membership, cyclic alternation, all 16
passes, exact timing-summary arithmetic, and restoration after the repeated suite.

MIDI API references: [Mido ports/callbacks](https://mido.readthedocs.io/en/stable/ports/index.html)
and [RtMidi backend](https://mido.readthedocs.io/en/stable/backends/rtmidi.html).
Protocol reference: local `TerpstraMidiDriver.cpp` LED read/write routines and
HKL's `apps/hkl/src/lumatone/protocol.ts`. This scratch tool imports neither.
