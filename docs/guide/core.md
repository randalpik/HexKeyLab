# HexKeyLab Guide

HexKeyLab (HKL) is a hexagonal keyboard for just intonation, in the browser. You play it with the mouse, the computer keyboard, a MIDI keyboard or a Lumatone. It sounds every note at its exact just pitch, colors each key by that pitch, and names the chords and intervals you play. It also records what you play, and it is the keyboard for [HKL Composer](composer.md).

---

## Quick start

1. Open HKL. Audio is on by default, though your browser may wait for your first click before it plays anything.
2. Click a hex to sound it, and click it again to stop it. Or play the computer keyboard: **H** is A3.
3. The panel below the keyboard names the chord you're holding and every interval in it.
4. Pick another tuning in the **Tuning** dropdown and listen to the same chord again.

The toolbar's tabs each show or hide a group of controls, and you can have several open: **Layout** (tuning, mapping and how the keyboard looks), **Playback** (sound, instruments and transposition), **Analysis** (the panel below the keyboard), **Recording**, **Lumatone**, and **Piano** (a MIDI keyboard). **Reset** returns every setting to its default.

---

## What you're seeing

The keyboard is an **isomorphic** hexagonal layout: each direction always steps by the same interval, so a chord or scale has the same shape in every key. In the default Euler mapping, a step to the right is a major third (5:4), a step up-right a perfect fifth (3:2), and a step up-left a minor third (6:5), so a major or minor triad is three touching keys.

**A3** (220 Hz) is at the center. Each key's color comes from its exact pitch, so two versions of a note a comma apart have different colors (the Accordion, Randal and Park, built on pure fourths, use five colors where the other layouts use seven, and step the other way as you go up a band: from the purple keys, the next octave's keys are blue rather than pink); a light or dark shade marks a white-key or black-key note name. In Equal tuning, the same colors cycle by octave instead.

In the Euler mapping the keyboard is divided into **bands** three keys wide, and every key sounds exactly an octave above the key three places to its left. The boundaries between bands are **seams**, drawn as dark wedges. Turning **Banded layout** off removes the bands (below).

### Display options (Layout tab)

- **Hex size**: Small, Medium or Large.
- **Note names**: the note name on each key. Turn on **HEJI accidentals** (Analysis tab) for the exact just spelling, with comma arrows and septimal accidentals.
- **Banded layout** (on by default): turn it off to remove the octave bands. Every seam is retuned to one of the tuning's own steps, so no interval exists only at a seam, and each band is spelled twelve fifths away from its neighbor (A becomes G𝄪 one band to the right). Bands count from the reference note's band (as in Syntonic). Syntonic and Polysyntonic become Pythagorean, Schismatic keeps its pitches, Equal keeps 12-TET; Septimal's octaves become 1207.7¢, with a closed 4:5:6:7 from every key to the right of a 9:7 step. Keys stay where they are: only their pitch, name and color change, and held notes retune. Chromatic + Pythagorean is the intended playing layout.
- **Show bands**: draw the seams (banded layout only).
- **Extend pattern**: color the whole canvas rather than only the area inside the outline.
- **Outline**: the keyboard footprint drawn in white: **Lumatone** (280 keys), **QWERTY**, **Piano** (88 keys around the reference note), or **None**.
- **Rotation**: **Vertical Freq** (pitch rises straight up), **Lumatone** (the instrument's tilt) or **Piano**. Only the picture turns.
- When the lattice is taller than the space above the analysis box (the Lumatone outline under Vertical Freq or Piano with Left or Right, some None-outline mappings), it scrolls: mouse wheel or scrollbar. Touch never scrolls it, so taps always play keys.
- **Alignment**: how the Lumatone and QWERTY layouts sit on the lattice. **Vertical** is the usual layout; **Left** and **Right** turn it 60°, so the fifths run up the other diagonal (Left) or along the key rows (Right, where every row is a chain of fifths and the keyboard spans far more range). This changes which note each key plays, under every outline, and keys you're holding move with it. With the **Lumatone** rotation the lattice turns under a still outline; with **Vertical Freq** or **Piano** the outline turns instead.

---

## Playing

**Mouse**: click a hex to turn it on, and again to turn it off; **Shift+click** turns everything else off. Keys stay on until you turn them off, which is how you build a chord to study. **Clear** (Playback tab) turns everything off and silences any held or pedal-sustained note; use it if a note sticks.

**Computer keyboard**: **H** is A3, and four rows of keys play four rows of the lattice:

```
1 2 3 4 5 6 7 8 9 0 - =
 Q W E R T Y U I O P [ ]
  A S D F G H J K L ; '
   Z X C V B N M , . /
```

In the Euler mapping each row down is a minor third lower and each key to the right a major third higher: `H J` is a major third, `H U` a perfect fifth, and `H J U` a major triad. The other mappings have their own steps. Keys play at a fixed forte, and a key pressed with Shift, Ctrl, Alt or Cmd never plays a note.

**Lumatone** and **MIDI keyboard**: see [Lumatone](#lumatone) and [MIDI keyboard](#midi-keyboard-piano-tab).

---

## Tunings

The **Tuning** dropdown (Layout tab) sets how every key is tuned. The keyboard keeps its shape; only the pitches and colors change, and sustained notes glide to the new tuning.

- **Equal**: ordinary 12-tone equal temperament, for comparison.
- **Ptolemaic** (default): 5-limit just intonation, from primes 2, 3 and 5. Every interval inside a band is a pure 5-limit ratio.
- **Pythagorean**: built from fifths alone: major thirds are 81:64 and minor thirds 32:27.
- **Semiditonal**: 5-limit major thirds, with the Pythagorean minor third (the semiditone) close to the root. The most practical tuning for tonal harmony.
- **Septimal**: adds prime 7. In the Euler mapping every third column is lowered by a septimal diesis (36:35), which turns a minor seventh into the harmonic seventh (7:4): 4:5:6:7 chords and 5:6:7:9 half-diminished chords are in reach from any root. In the wider mappings (six or twelve keys to the octave), where every note has a second key, only that second key is lowered: the first keeps its 5-limit pitch, so the same layout plays 5-limit minor chords and septimal ones.
- **Schismatic**: like Semiditonal, with octaves stretched by a schisma (about 2 cents). The diminished fourth across a seam then equals the Pythagorean major third, so playing across seams is the most fluid. Choosing it turns on HEJI accidentals.
- **Syntonic** and **Polysyntonic**: made for the Wicki-Hayden and Chromatic mappings (below).

### Syntonic and Polysyntonic

- Every band is Pythagorean, so scales and octaves inside a band are pure and consistent.
- Whole bands are shifted by a syntonic comma (81:80) against their neighbors: the band left of the **home band** is lowered, the one to its right raised. A pure major third (5:4) is then the same key one band to the left, and a pure minor third (6:5) the same key one band to the right.
- **Syntonic** comes back to unaltered every second band (0, +1, 0, −1 commas going right). **Polysyntonic** keeps stacking, one more comma per band, so a note's comma variants sit side by side.
- The home band is the band holding your [reference note](#reference-note). Move the reference into another band and that band becomes home: the keys keep their notes, and the tunings, arrows and colors re-anchor around it.
- Colors follow the comma count: from a purple A, one comma up is orange, two is green, and one down is teal (dandelion, blue and spring green in the Accordion, Randal and Park).
- A MIDI keyboard plays the simplest just ratio from your reference, which is 5-limit wherever the bands offer it.

---

## Mappings

The **Mapping** dropdown (Layout tab) chooses where the notes sit on the keyboard. It works with every tuning.

- **Euler** (default): rows of major thirds, fifths up-right, minor thirds up-left; bands are 3 keys wide.
- **Wicki-Hayden**: rows of whole tones, fifths up-right, fourths up-left; bands are 6 keys wide. A scale is two compact rows, the same shape in every key. In the just tunings the whole tones alternate between 9:8 and 10:9, so some shapes land on comma variants.
- **Chromatic**: rows of semitones, fifths up-right, tritones up-left; bands are 12 keys wide, and two steps up-left is an octave. Every row is a chromatic scale:
  - In Ptolemaic, it is the just chromatic scale of your reference, with the leading tone directly to its left.
  - In Syntonic and Polysyntonic, the two keys just left of the reference's column (its major sixth and seventh) come from the lowered band next door, so the leading tone and major sixth are just and the reference's major I, IV and V chords are all just within three keys.

Three mappings lean their rows, so the seams slant and the pure interval sits a few keys along instead of straight up-right:
- **Gerhard**: Euler's keys re-arranged: rows of major thirds, minor thirds up-right, a semitone down up-left; bands are 3 keys wide. The pure fifth is one key right and one up-right. Just triads become arcs instead of triangles, and Pythagorean minor chords come closer.
- **Janko**: rows of whole tones, a semitone up to the up-right and down to the up-left; bands are 6 keys wide. The pure fifth is three keys right and one up-right. Comma alternatives of a note sit only 2 keys apart.
- **Accordion** (the chromatic button accordion, C-system): Park's keys leaned one key per row, so rows of whole tones, minor thirds up-right and a semitone up-left; bands are 6 keys wide. The pure interval is a fourth, one key right and one up-right, pure in every just tuning. A major scale is two runs of whole tones (three keys, then four) joined by semitones up-left, all in one band; on the reference, in Ptolemaic, it is the just major scale. With the Right alignment its key rows are minor thirds, with a semitone up-right.

Two mappings put fourths up-right instead of fifths. The up-right fourth is pure in every just tuning; their fifths are pure in Ptolemaic, Pythagorean, Semiditonal and Septimal:
- **Randal**: rows of major thirds, fourths up-right, semitones up-left; bands are 3 keys wide (Euler with fourths for fifths).
- **Park**: rows of whole tones, fourths up-right, minor thirds up-left; bands are 6 keys wide (Wicki-Hayden with fourths).

**Custom…**, at the bottom of the dropdown, opens the **layout builder**: a tray along the top of the window that leaves the keyboard in view and playable, so every change shows at once. A layout is three choices:
- **Octave division**: how many keys along a row make an octave (3, 4, 6 or 12). This is the band width.
- **Shear**: how many keys each row leans to the right of the row below; a negative value leans left. Its range depends on the other two choices, and a value that no longer fits moves to the nearest one that does.
- **Invert**: puts the pure fourth where the pure fifth was.

The Mapping dropdown stays in view below the tray: choosing a named mapping there shows its three values in the tray, and the dropdown names the mapping whenever your values match one; otherwise it reads Custom…. Next to the controls are the intervals of the three key directions: **Rows** (one key to the right), **Columns** (up-right in the default view) and **Diagonal** (up-left). **Close** or Esc puts the tray away and keeps the layout. A custom layout is remembered between visits and saved with a recording.

On the Lumatone, Wicki-Hayden covers about 4½ octaves. Chromatic spans MIDI notes 12–102: each board covers about five octaves top to bottom, a fifth lower than the board to its left.

A Composer score takes notes from any layout, a custom one included: each note is written as the pitch its key sounded, so you can change the mapping, or anything else about the layout, between one note and the next.

Switching mapping keeps what you're holding. Mouse and MIDI-keyboard notes move to the key of the same note whose pitch is closest to the one they had, however far away it is (in Schismatic a key within a schisma is close enough, so the note stays nearby); Lumatone and computer-keyboard notes stay on their key and glide to its new pitch. With the Lumatone outline shown, a mouse or MIDI-keyboard note moves only to a key inside the outline, and is turned off if the outline no longer has that note.

To see where chords, scales and intervals sit in a mapping, open this guide's **Layouts** tab. Choose a mapping, a tuning and a starting note (C, or any of the other key-signature roots from C♭ to C♯), and it draws each shape on the keys a Lumatone has with its reference note set to that note: the triads and seventh chords with their inversions, the suspended fourth and suspended second chords, the augmented sixth chords, the major and minor scales, and the intervals between their notes. Each chord and the major scale also has a Pythagorean tuning, which every layout can play and Pythagorean tuning plays nothing else. In Septimal tuning it adds the septimal dominant seventh, the septimal minor and diminished chords, and the septimal minor scales. Solid keys are the notes; faint keys only show the way between them. A chord and its inversions share a number (7, 7.1, 7.2) and one line in the contents. Each shape says where in its band its lowest note may sit, and a heavy line marks a band seam the shape crosses. A shape starts on the starting note wherever that note holds it as close as any other does; otherwise it starts on the nearest note by fifths that does, so a shape that is awkward from C is shown where it is easy. The key it starts from is one with no arrows or hooks wherever such a key can hold the shape. A guide is the same from every starting note; only the names on the keys and their colors change. Where a mapping repeats a pitch on several keys, the guide draws the closest arrangement, and "from" lists the places that same shape works. A layout shows only the shapes a Lumatone can play in it: every note of a shape, and the faint keys between them, must lie on the instrument's 280 keys with the reference note on the starting note; the tunings on offer are the just ones with exact ratios, so Equal and Schismatic are not among them. Set **Theme** to Dark to read the guide on a dark page, with the seams and the outlines of the shape's keys in white. **Open in new tab** opens the same guide on its own, on white and laid out for US Letter paper, ready to print.

The **Scales** tab next to it shows what it takes to play in a key on the same layout. It keeps the mapping, tuning and starting note you chose under Layouts and adds a **Key** dropdown: a major and a minor key in each of four flavors (Ptolemaic, Semiditonal, Pythagorean, Septimal), of which it lists the ones whose scale the layout can play as a run from the reference key, the starting note's unaltered key (for a minor key, one of its natural, harmonic and melodic scales). Pythagorean tuning lists only the Pythagorean keys, and the Septimal keys are listed only in Septimal tuning. The page draws the key's footprint first, within the octave of that run: the scale, then the notes added by the triads on the scale's notes, their seventh chords, the secondary dominants and the borrowed chords. A key usually needs more notes than its scale has, and some note names twice; steps that add no key share a picture, and a count such as "9 of 12 notes" means the octave has no key for the rest. Under each picture is what the layout cannot play of it. Then the page draws each chord in root position, starting from its root's key in that same octave, and under each group names the chords the layout cannot play that way. For a chord's inversions, see the Layouts tab.

---

## Reference note

The reference note is the key the outline (Lumatone, QWERTY or Piano) is centered on: **A3** by default.

- **Ctrl+click** a key (**Cmd+click** on a Mac) to make it the reference. The keyboard slides so it sits exactly at the center of the outline (it jumps instead when the new position is more than a screen away), so the key you pick also sets where the band seams fall under your hands; with Auto-sync on Lumatone firmware 1.5.0 or later, the Lumatone's lights slide with it. Lumatone and computer-keyboard notes you're holding move with it, so a held chord keeps its shape; mouse notes stay on their keys.
- **On the Lumatone, hold Ctrl and press a key** to make that key the reference, just as if you had Ctrl+clicked it on screen. A pedal can stand in for Ctrl, so you never leave the keyboard: set **Expr** or **Sus** to **Ctrl** in the Lumatone tab. The key doesn't sound; notes you were already holding keep playing and move with the keyboard.
- While Ctrl is held, keys that can't be the reference are dimmed: a reference must be in the 88-key piano range, A0–C8. With **Key effects** on, the same keys dim on the Lumatone. **Valid ref bounds** (Piano tab) outlines the allowed area permanently.
- Ctrl+click the current reference again to clear it. It goes back to A3. Switching tuning or banding keeps your reference.

A Composer score never moves your layout on its own. Every note in a score remembers the layout it was entered in (tuning, mapping, banding, alignment and reference), and the toolbar's Composer group, shown while Composer is connected, has two ways to get one back:

- **Sync automatically**: when Composer opens a score, or HKL connects to a Composer that already has one open, HKL takes the layout of its first note. With the box on, HKL also follows the score's instruments.
- **Sync layout**: HKL takes the layout of the note at Composer's cursor, now. Use it to return to the layout a passage was written in.

A synced reference is set as if you had Ctrl+clicked it. A note that came from a MusicXML import has no layout to return to, and a transcribed recording's notes bring back the tuning, mapping and banding only.
 Moving Composer's cursor doesn't move the reference, except with the Piano outline, where the note before the cursor becomes the reference.

---

## Transposition

**Transpose** (Playback tab) slides the keys you have on along five axes, each with ▲ / ▼ buttons (hold to repeat): perfect fifth (**P5**), major third (**M3**), minor third (**m3**), octave (**P8**) and syntonic comma (**SC**). Sustained instruments glide to the new pitch; struck and plucked instruments and organs strike again. A step that would push a note off the canvas is refused.

Without bands, **P8** moves by the mapping's spelled octave (Wicki-Hayden, Chromatic, Janko, Accordion and Park; Euler, Gerhard and Randal have none, so it is off there), and **SC** is off.

The **SC** step moves the chord to the keys a syntonic comma away. In Equal the pitch doesn't change. In the just tunings the result depends on the tuning and on where the chord sits, because the step crosses seams: in Ptolemaic it raises the chord by 81:80 (about 21.5 cents) or lowers it by about 19.6 cents.

---

## Instruments

The instrument dropdown (Playback tab) offers sampled instruments (keyboards, plucked and bowed strings, woodwinds, brass, organs, accordion and voices) and three oscillator waves. Piano is the default. All are matched in loudness, and sustained instruments loop seamlessly, so you can hold a note as long as you like. While an instrument loads, the dropdown turns blue and counts its samples. Untick **Audio** to silence HKL.

**Reverb** (Playback tab, under Transpose) adds the sound of a room to everything HKL plays. All the way left is off, which is where it starts; drag right for more, up to 100 (the number beside the slider). It is one room, tuned for piano, and the slider only sets how much of it you hear. The setting stays across reloads.

**Import** adds your own instrument: a `.hki` bundle made in the [Analyzer](analyzer.md) or [Orchestrator](orchestrator.md), or a CDN-config `.json`. Imported instruments appear at the bottom of the dropdown, stay across reloads, and can be removed in the same dialog.

**Diagnostics** is a developer view for checking sampled instruments' loops; you can leave it off.

---

## Analysis

With **Show analysis** on (Analysis tab), the panel below the keyboard describes the keys you have on:

- **Notes**: each key's name, octave and frequency, from low to high.
- **Chord**: three or four keys that form a known chord are named, with root, quality and inversion, and with the chord's just ratio in root position. HKL knows triads, seventh chords, added-second chords, augmented sixths (Italian, French, German) and incomplete sevenths. A chord whose ratio uses 7 is tagged *septimal* (`septimal dominant seventh 4:5:6:7`), and one built only from 2s and 3s *Pythagorean*.
- **Intervals**: every pair of keys, with its size in cents, its name and its just ratio. The color shows how complex the ratio is: green for simple ratios (unisons, octaves, fifths, thirds), yellow for moderately complex ones (commas, less common just intervals), red for very complex ones. In Equal, ratios are hidden and only unisons and octaves are green.

**Interval names**: every distinct interval gets its own name, and complementary intervals get mirrored names. A name starts from the spelling (a major 3rd, a diminished 5th) and says how the just interval differs from the Pythagorean one, in syntonic commas, septimal commas and schismas. Common combinations have names of their own (*lesser* / *greater*, *acute* / *grave*, *septimal*, *subminor* / *supermajor*, *wolf*). For example:

- 5:4: "major 3rd" (M3)
- 81:64: "Pythagorean major 3rd" (PM3)
- 81:80: "syntonic comma" (SC)
- 7:6: "septimal minor 3rd" (7m3)
- 7:4: "harmonic 7th" (7m7)

The Analysis tab's other switches:

- **Short intervals**: the short names above.
- **Show factors**: ratios as prime factors (5:4 → 5:2²).
- **Show coordinates**: each note's position on the lattice.
- **HEJI accidentals**: exact just spellings, here and on the keys.
- **Show staff notation**: the keys you have on, on a staff in the corner (**Dark staff notation** for a dark one).
- **Composer view**: the connected Composer score, read-only, in place of the analysis panel.

---

## Recording

The Recording tab captures everything you play, from any input: notes, pedals and aftertouch. It needs Audio on. It does not capture a score that Composer is playing through HKL, only what you play along with it.

- **● Rec** starts and stops a recording. Notes already held when you start are included.
- **▶ Play** plays it back, lighting the keys as it goes. You can play along.
- **Save .hkr** / **Load .hkr**: HKL's own recording format. It also stores the tuning, layout and instrument, so it plays back exactly, switching HKL to its tuning when you play it.
- **Export .mid**: an MPE MIDI file (one channel per note), which MPE-aware DAWs such as Logic, Bitwig and Ableton 11+ play at the exact just pitches.
- **Import .mid**: brings back a `.mid` you've edited in a DAW. Load the matching `.hkr` first; HKL uses it to put each note back on its key. Notes more than 25 cents from any key are skipped.
- **Capture audio**: also saves what you hear as a `.wav` file.

### Export to Composer

**Export to Composer** turns the recording into a score: HKL finds the tempo and the beats, quantizes the rhythm, and writes a Composer score with every note spelled and colored as on the keyboard. Every note is the exact pitch its key sounded in the recording's layout, a custom one included. Give it a title, a time signature (in quarter notes) and, if you like, a tempo hint. **Send to Composer** opens it in a connected Composer tab; **Download .hkc** saves it.

---

## Lumatone

Everything in this section needs a Lumatone; nothing else in HKL does.

HKL needs Lumatone firmware 1.5.0 or later. Plug the Lumatone in over USB. The status badge shows **Lumatone connected** (green) or **Lumatone Not Connected** (red); click it to check again.

- **Auto-sync**: HKL configures the Lumatone and keeps its lights matching the screen. The first sync sets up all 280 keys, polyphonic aftertouch and light-on-keystroke. After that, reference, tuning and mapping changes are sent as they happen (only the keys that change), and keys light up as you press them (unless **Light on keystrokes** is off in the Calibration panel). On Lumatone firmware 1.5.0 or later, every change reaches all 280 lights at once. If a preset button on the Lumatone is pressed, the Lumatone loads that preset, and HKL sets the keys and lights up again as soon as the switch has finished; the presets stored on the Lumatone are never changed. Without Auto-sync, the Lumatone's own preset decides what each key sends.
- **Key effects** (with Auto-sync): the Lumatone's keys show what the screen does to them. The key under the mouse pointer lightens, and while Ctrl is held the keys that can't be the reference dim. Off by default.
- **Playing**: keys play through HKL in the current tuning. Polyphonic aftertouch controls each note's volume.
- **Expr** and **Sus**: what the pedal in each of the Lumatone's two jacks does. Each has its own menu, with the same five choices, and both may be set alike.
  - **Sustain** (default for both): the damper. In the expression jack it is continuous, so half-pedaling damps ringing notes gradually; in the sustain jack it is on or off. With both set to Sustain, whichever pedal is pressed further wins. As on a piano, a note the damper has quieted never swells back, and notes stop once the pedal is all but released.
  - **Sostenuto**: holds the notes that are down at the moment you press it, and nothing you play afterwards.
  - **Ctrl**: the pedal acts as the Ctrl key. Hold it and press a Lumatone key to make that key the reference; with **Key effects** on, the keys that can't be the reference dim while it's held.
  - **Perform**: each press starts Composer's Performance mode from the top of the score, restarting it if it is already on, so you can begin a take again without leaving the keyboard. It needs Composer open in another tab; letting the pedal up does nothing.
  - **None**: the pedal is ignored.

  Sostenuto, Ctrl and Perform treat a continuous pedal in the expression jack as pressed from its halfway point.
- **Calibrate Pedal**: learns the travel of a continuous expression pedal. Run it once after plugging the pedal in; **Reset to Factory** undoes it.
- **Calibration** (shown once a Lumatone is connected; also `Shift+\`; it closes when the Lumatone disconnects and reopens when it comes back) opens the **Lumatone Calibration** panel: how the Lumatone's key presses become loudness. From top to bottom:
  - **Lumatone velocity curve**: how hard you have to play for how loud a note. HKL measures how long each press takes and follows a piano: twice as fast a press is twice the amplitude, up to full loudness. **full at** sets the press that reaches full loudness, as an input velocity (128 minus the press time in ticks, the number the Diagnostics view shows next to each note); lower it and everything is louder and full loudness is easier to reach. To set it for your instrument, play your softest reliable press, read its input velocity, and move **full at** until the graph meets the bottom there. **corner** rounds the point where the curve arrives at full loudness (0 is a sharp corner); a small value leaves the rest where it is, and a larger one makes the whole loud end rise more gently. **gamma** is 1 for a piano; raise it for a wider range from soft to loud, lower it for a narrower one. HKL sets the Lumatone's own velocity tables whenever it connects (with **Auto-sync** on); there is nothing to push. Under the sliders, **Key scales** says how many keys HKL is evening out. A key whose travel is timed over a shorter stretch than its neighbors' sounds louder at the same touch, so HKL gives every key a number that corrects its timing. It works these out by itself from the calibration stored on the Lumatone, again after every calibration, and there is nothing to set. If one key still sounds louder or softer than the keys around it at the same touch, give it its own number under **Overrides**: click **Add**, press the key on the Lumatone, and move its slider while you play it against its neighbors (to the right is softer, to the left is louder). The row shows the key's position, the number it now plays at and, dimmer, the one HKL worked out; **×** removes the override and the key goes back to HKL's number. Overrides stay as you set them when the Lumatone is calibrated again, so listen to those keys again afterward. **Copy** puts the list on the clipboard.
  - **Built-in calibration**: **Start key calibration** and **Start aftertouch calibration** run the Lumatone's own touch-learning calibration: press every key all the way down, then **Confirm** to save what it learned in place of the calibration stored on the Lumatone, or **Cancel** to leave that untouched. The key colors come back when it ends. **Reset all calibration…** asks first, then returns the Lumatone's velocity, aftertouch and Lumatouch tables and every board's thresholds and sensitivities to their factory values; what a key calibration learned is kept.
  - **Per-board thresholds** decide how much of each key's travel is timed. Leave **min lo** and **max** at the Lumatone's own values (3 and 8) unless you know why you are changing them: raising either makes every key on that board less able to tell one loud press from another. **Reset** returns a board to those values, and **Reset all 5 boards…** (it asks first) all of them.
  - **Light on keystrokes**: the Lumatone brightens a key while you hold it. Turn it off and a played key keeps its color. On by default.
  - **Refresh lights when idle**: while you are not playing the Lumatone, HKL sends its key colors again once a second (with **Auto-sync** on). Turn it on if some of its lights go dark or show wrong colors by themselves; they are put right within a few seconds of your last note. Off by default.
  - **Swap boards 3 ↔ 4**, for the few units whose boards 3 and 4 are physically swapped, which puts colors and notes on the wrong boards. Off by default.

If you switch the Lumatone off while HKL is open, it may sound a few stray notes as it powers down. HKL notices that it has stopped answering and releases them, usually within a second.

---

## MIDI keyboard (Piano tab)

- **Device**: choose your MIDI keyboard.
- **Piano input**: play HKL from it. Velocity and the sustain pedal pass through as played. It needs an **Outline** other than None, and plays only keys inside the outline (a note outside it shows "out of layout").
- **Piano output**: plays HKL's notes on an external synth in true just intonation, even one without pitch bend or MPE, by giving each note its own MIDI channel and fine-tuning that channel: up to 14 notes at once. The synth must receive on all 16 channels. While output is on, HKL turns the synth's Local Control off (and back on afterward) and copies the sound you choose on the synth to every channel. Untick **Audio** to hear only the synth.
- **Valid ref bounds**: outlines where the [reference note](#reference-note) may go.

---

## Settings and Reset

HKL remembers its settings (tuning, mapping, display, instrument and switches) between visits. **Reset** returns them all to their defaults in place, including the reference note, the Lumatone velocity calibration, the board swap and layer loudness. Imported instruments are kept.

---

## Companion apps

These run at the same address as HKL, and the tab row links to each one and to this guide:

- **HKL Composer** (`/composer/`): a notation editor that uses HKL as its keyboard. See the [Composer guide](composer.md).
- **HKL Analyzer** (`/analyzer/`): builds sampled instruments from audio files. See the [Analyzer guide](analyzer.md).
- **HKL Orchestrator** (`/orchestrator/`): samples a MIDI instrument into an HKL instrument. See the [Orchestrator guide](orchestrator.md).
- **OBS overlay**: shows the live keyboard, and the Composer score, over video in OBS. See the [Overlay guide](overlay.md).

---

## About

**About**, next to the version number under the title, shows HKL's version, the Lumatone firmware it targets, and how to reach the author.
