# obs-trim — loop-ready video from an OBS recording

`trim.py` cuts one take out of an OBS recording of an HKL performance into an
`.mp4` that loops seamlessly on the beat: a vertical short or a horizontal
clip that a looping player (YouTube Shorts, mpv) repeats with no gap or click
at the seam. It is made for recordings that show the HKL overlay
([docs/guide/overlay.md](../../docs/guide/overlay.md)): note onsets are read
off the overlay's lattice.

## Requirements

- Python 3; `trim.py` uses only the standard library.
- `ffmpeg`, `ffprobe` and `ffplay` on your `PATH`.
- Optional: aubio (`aubioonset`), only for `--audio-onsets`.

## What the recording needs

- **HKL's audio, alone, on one track.** HKL's output is digital silence
  whenever nothing sounds, and `trim.py` relies on that to find takes and
  attacks (threshold −60 dBFS, `--noise`). It reads OBS audio track 0; if the
  recording also carries a microphone, put HKL on a separate track and select
  it with `--audio-track N`.
- **Takes separated by at least 0.5 s of silence.** One `.mkv` can hold a whole
  session; each stretch of sound is a take.
- **The overlay's lattice in the frame, with its white outline.** `trim.py`
  finds the lattice by that outline, so the scene may put it anywhere (moved
  up to make room for a tall score, say). Onsets are read from the outline's
  bounding box. For an overlay with no outline, pass `--lattice W:H:X:Y`
  (ffmpeg crop order: width, height, left, top) and check it with
  `--onsets --crop-png crop.png`. The rectangle should cover the whole lattice
  and nothing else that moves; a "crop noise" warning means it caught camera.

## Workflow

```sh
T=tools/obs-trim/trim.py; S=path/to/session.mkv
$T $S out.mp4 --list                    # the takes in the file, with the silence before each
$T $S out.mp4 --onsets                  # onset table of the last take
$T $S out.mp4 --end last+0.5 --preview  # audition the seam: tail + head, looped
$T $S out.mp4 --end last+0.5            # encode
```

1. **Pick the take.** `--take` defaults to the last one (`-1`); `--take N`
   picks one from `--list` (negative counts from the end), `--take 1-2` spans
   takes and `--take all` uses the whole file.
2. **Find the end.** `--end` is the loop *downbeat* in source time: the moment
   the take's first note should recur when the player wraps around. Take it
   from the onset table, or find it by ear (Audacity's selection bar shows
   seconds).

   | form | meaning |
   | --- | --- |
   | `446.20` | absolute source time |
   | `+20.3` | onset + 20.3 s, i.e. an explicit loop length |
   | `last+0.5`, `last-0.1` | relative to the last detected onset of the take |

3. **Audition** with `--preview`. It writes `clip.wav` (the trimmed, faded
   audio) and `seam.wav` (the last `--seam` s and first `--seam` s, repeated
   `--loops` times) to a temp dir (`--workdir` to choose) and plays the seam
   with `ffplay`; `--no-play` only writes the files. Adjust `--end` (or
   `--fade-out`, under Notes) until the seam sounds right. Ctrl+C stops the
   playback.
4. **Encode** once: the same command without `--preview`.

## Loop model

- **Start** = the first onset of the chosen take, found by `silencedetect`
  (−60 dBFS). HKL's output is digital silence before the first note, so the
  crossing sits within ~2 ms of the attack.
- **Seam margins.** The clip is `[onset − pre, end − pre]` with `--pre` =
  25 ms of digital zero before the attack, *taken from the tail* so the loop
  period is unchanged. One AAC (21.3 ms) or Opus (20 ms) frame of player slop
  at the stream start — a late seek, an edit list applied twice — then still
  lands in silence instead of mid-attack (the first Shorts upload clicked at
  the start with a 5 ms margin). `--tail-silence` adds zeros after the
  fade-out for players that flush the tail at the loop seek (Haruna/mpv do;
  Shorts did not). The video track starts at 0 and is CFR, so the container,
  video and audio durations are all exactly the loop period.
- **End (`--end`)** = the loop *downbeat* in source time: where the first onset
  should recur when the player wraps. Everything after it — the decay — is
  truncated. **Loop period = end − onset**, snapped to the video frame grid so
  the audio and video streams have identical durations (≤ ½ frame of drift).
- **Fades are declick ramps only** (5 ms raised-cosine in and out, `--fade-in`
  / `--fade-out` / `--curve`). They are not musical fades: at the loop point
  the tail ramps to zero over 5 ms and the attack starts from zero, which is
  short enough to repeat seamlessly at 16th-note rates.
- The video is re-encoded (libx264 crf 18, AAC 256k) because OBS keyframes are
  ~2 s apart and a stream-copy cut would snap to one. ~8 s per 20 s clip at
  1080×1920@60.

## Onsets come from the lattice video, not the audio

`--onsets` (and `--end last±D`) read key events off the overlay's lattice. The
crop (the bounding box of the overlay's outline; `--lattice` overrides,
`--crop-png` shows it) is reduced to a grid of 24 px cells, mean
luma each, so a hex spans two or three cells. Per cell, a lightening is a
key-down. A darkening that is re-lit within 6 frames is HKL's re-strike flash —
a re-struck key is painted unselected for 60 ms (`KEY_FLASH_MS`,
`apps/hkl/src/render/key-flash.ts`) and re-lit — and is a key-down at the
darkening frame, which is the note-on. A darkening not re-lit in time is a
key-up. (Timing re-strikes at the re-light instead was worth ~60 ms and
produced what looked like a bimodal overlay lag; merging each flash into a
"burst" lost a final re-strike whenever the release followed within a few
frames.) The lattice is pixel-static otherwise: a key changes a cell mean by
tens of levels against a floor of ~1. Audio onset detectors (aubio) swallow
soft notes under a ringing decrescendo — on one take aubio put the last onset
at 19.8 s, the lattice at 21.8 s.

The overlay leads the captured audio by a per-session constant of roughly
70–120 ms (first lit key vs first audio sample above −60 dBFS; it is OBS's
audio-capture path, not jitter). So the lattice decides **which** events exist
and the audio decides **when**: each key-down is refined to the attack rise of
a first-difference (high-pass) 10 ms RMS envelope within the lag window after
it, when no other key-down is within 150 ms; crowded events are shifted by the
take's median lag. The probe is local, so it finds soft notes under a loud
decay that global detectors miss (on that take's last five notes aubio finds
nothing even at threshold 0.05; they rise 2–5 dB in the high-passed envelope).

A lattice change with no sound — a hover or a feather touch after the last
note — is a *trailing ghost*: it is dropped when its rise is under 2.5 dB and
the sound dies within 150 ms of it. `--audio-onsets` falls back to aubio alone.

Checked against 31 takes cut by hand: the last detected onset falls 0.08–10.3 s
before the hand cut (the long ones are final chords held to the end of their
decay; on a loop cut it is 80 ms). Where aubio finds the last attack the two
agree to within a few ms; on the takes where it doesn't, aubio is 0.4–3.1 s
early.

## Camera shift

A webcam reaches OBS later than the overlay's browser source, so a press shows
on camera several frames after the overlay lights the key — and, since the
overlay already leads the audio (above), after the note sounds.
`--cam-shift N` takes the camera part of every frame from N frames later; the
overlay and anything else below it stay as recorded. The overlay is the
reference because it is what the audio is heard against, and it can't be moved
without re-breaking that.

- **The camera part** is, per column, everything above the overlay's white
  outline. The outline is found by shape, anywhere in the frame, in one frame:
  the first of the cut (of the take, when the onsets were read from it too).
  Of that frame's white pixels (min RGB ≥ 200) it is the largest connected
  group, which must be a line drawing: thin (it covers about 5% of its
  bounding box; a solid shape covers most of its own, and note labels are
  small) and nowhere filled (no filled square wider than two of its own
  stroke widths fits inside it, which is what something white on camera
  touching the line adds). A frame that fails is skipped and another is
  tried, four in all across the cut. The outline's topmost pixel in a column is that
  column's boundary, so no part of the overlay can land on the camera side.
  The lattice's top edge zigzags, so the boundary follows it rather than a
  straight line; three rows above the outline, and ±2 columns along its
  slopes, stay unshifted so its antialiased edge never mixes two frames.
  Columns past the lattice's ends take the nearest column's boundary (the
  backdrop there is static), however many there are: a lattice narrower than
  the frame leaves margins, and since its two ends sit at different heights
  the two margins get different boundaries. The scene has to have the camera
  above the lattice; a camera beside it is not detected.
  The encode prints the outline's top range (`outline top y 967-1008`): it
  spans one zigzag, a few dozen rows.
- **Frame-exact.** Both branches of one decode are rebased to a one-frame
  timebase and the camera branch is delayed by exactly N frames
  (`trim` + `setpts`), then merged through the mask (`maskedmerge`); a
  dropped source frame stays a gap rather than shifting everything after it.
  On a 4 s test cut the camera band matched the source N frames later on every
  frame where the camera moved, the lattice band matched it unshifted, and the
  clip kept its exact frame count and duration.
- **The source must extend N frames past the cut end** (it is refused
  otherwise) and be `yuv420p`.
- **Measuring N.** HKL turns on the Lumatone's light-on-keystroke, so a pressed
  key lights in firmware with no round trip through HKL. On a single note after
  a rest, step frames (mpv `.`) from the frame where the overlay lights the key
  to the first camera frame where the physical key turns whiter: that count is
  N. Hand motion is a poor marker: the finger's descent peaks about two frames
  before the flash. On one rig N was 9–11 frames at 60 fps (150–183 ms) across
  ten sessions, stable within a session; its webcam delivered 30 fps, so any
  single reading is ±1 frame. Default 0 (off).

## Notes

- **A rest of more than `--gap` seconds (0.5 s) of digital silence inside one
  piece shows up as two takes**; span them with `--take A-B` or `--take all`.
  `--list` prints the silence before each take, and `trim.py` prints a hint
  when the chosen take borders a gap under 3 s. The gate is short on purpose:
  takes restarted in quick succession sit about a second apart (1.07 s, the
  closest in one session), and no threshold separates those from a long rest.
  Of 62 finished videos, four hold a silence longer than 0.5 s (0.62, 0.71,
  1.12 and 1.93 s) and each splits in two. Lowering `--gap` further does not
  help: under 0.4 s, staccato pieces split into many takes.
- A click at the loop seam in one player but not in Audacity is the player,
  not the file: Audacity loops the wav sample-accurately. Raise `--pre` if the
  click is on the head side, `--tail-silence` (try 0.02) if on the tail side.
- A thump at the seam on bass-heavy endings means the ramp is shorter than a
  quarter period of the lowest partial: raise `--fade-out` to 10–20 ms.
