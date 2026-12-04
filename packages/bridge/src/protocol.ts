// HKL ↔ Composer bridge protocol — single source of truth for the cross-tab
// message boundary. Both sides import these types and the channel name.
//
// Direction conventions:
//   HklEvent      — HKL announces / responds; Composer receives.
//   ComposerEvent — Composer requests / commands; HKL receives.
//
// Messages are POJOs (structured-cloneable). No methods, no Dates, no class
// instances — they cross the BroadcastChannel and must survive structuredClone.
//
// Notes cross as pitches, never as lattice cells. A cell (q, r) means nothing
// without its layout, and a score holds notes from any layout, so a note is
// its record (@hkl/shared/record.js): HKL resolves a held key to one before it
// is sent, and sounds and lights a playback note from one. The only layout on
// the wire is a whole `LayoutState` (@hkl/shared/layout-state.js): the state
// HKL is in while keys are held, and the state of a score's note for HKL to
// apply. Its `ref` is a cell in its own `mapping`.

import type { VoiceCursorAnchor, PlaybackBarEdge } from '@hkl/shared/cursor-geom.js';
import type { LayoutState } from '@hkl/shared/layout-state.js';
export type { VoiceCursorAnchor, LayoutState };

export const CHANNEL_NAME = 'hkl-composer-bridge';
export const PROTOCOL_VERSION = 1;

/** A note as resolved by HKL: its record, spelling, colors and MIDI note. It
 *  carries no lattice cell: a cell means nothing without its layout, and what
 *  Composer keeps of a note is what the key sounded. */
export interface ResolvedNote {
  /** The note record (@hkl/shared/record.js): what the key sounds, whatever
   *  the layout does afterwards. `pitch` is its `pitchKey` text ("e2,e3,e5,e7"
   *  relative to A3, or "m" + MIDI note in Equal); `invert`, whether the
   *  layout it came from is inverted, which with the pitch gives the color. */
  pitch: string;
  invert: boolean;
  /** The spelling's place on the line of fifths, A = 0 (`fifthIndex`,
   *  @hkl/shared/notes.js). Unlike `accid`, it is the whole alteration, and
   *  neither it nor the pitch follows from the other: one pitch is spelled
   *  differently by different tunings. */
  fifth: number;
  /** MEI pname letter (lowercase 'a'..'g'). */
  pname: 'a' | 'b' | 'c' | 'd' | 'e' | 'f' | 'g';
  /** MEI-style count-form accidental string. Examples:
   *    ''       — no accidental
   *    's'      — single sharp     'f'       — single flat
   *    'ss'     — double sharp     'ff'      — double flat
   *    'sss'    — triple sharp     'fff'     — triple flat
   *    'ssss'+  — quadruple+       'ffff'+   — quadruple+
   *    'n'      — explicit natural (with visible sign)
   *  Composer parses the count to an integer alter and emits canonical MEI
   *  glyph(s). HKL does NOT clamp at ±2; the full alteration reaches
   *  Composer so it can decompose into the right combination of x / ff /
   *  ts / tf glyphs (with multi-`<accid>` child stacking for ±4+). */
  accid: string;
  /** Scientific octave (middle C = 4). */
  oct: number;
  /** 12-TET nominal MIDI note (`recordMidi` of the pitch). */
  midi: number;
  /** Notehead color, hex '#rrggbb'. Pre-darkened for paper readability —
   *  the ink-on-white variant, used as the notehead color in light theme. */
  colorHex: string;
  /** Notehead color, hex '#rrggbb' — HKL's bright "light source" lattice
   *  variant (the on-screen palette). Used as the notehead color in dark
   *  theme, where the ink variant would be too dark to read on a dark
   *  background. Composer bakes this alongside `colorHex` so a themed render
   *  can pick the readable variant without re-deriving it. */
  lightColorHex: string;
  /** MIDI velocity 0..127 (most recent strike). */
  velocity: number;
}

/** A note of a playback: its pitch as `pitchKey` text (@hkl/shared/record.js).
 *  HKL sounds it at that pitch whatever its layout, and lights the key that
 *  sounds it when the live layout has one. `invert` is the orientation of the
 *  layout the note came from (absent = not inverted): HKL does not read it,
 *  Composer's Performance matcher does. */
export interface PitchRef { pitch: string; invert?: boolean; }

/** A single scheduled chord in a playback queue. An empty `notes` array
 *  represents a silent rest pulse — HKL skips audio dispatch but still
 *  acks `playback-position` with `meiId` at `atMs`, so Composer's per-voice
 *  cursor advances through rests. */
export interface PlaybackEvent {
  /** Onset time relative to playback start, in milliseconds. */
  atMs: number;
  /** Duration in milliseconds. */
  durationMs: number;
  /** Notes in the chord. Empty array = silent rest pulse. */
  notes: ReadonlyArray<PitchRef>;
  /** Optional MEI id so HKL can echo a playback-position back keyed to it. */
  meiId?: string;
  /** Optional MIDI velocity (0..127); absent ⇒ HKL plays the house default
   *  (mf). Composer's playback walker computes this from the document's
   *  dynamics + hairpin interpolation. */
  velocity?: number;
  /** Composer voice (1..4) that emitted this attack. Lets HKL group a voice's
   *  attacks into a sequence so slurs can connect consecutive notes. */
  voice?: number;
  /** True when this attack is joined under a slur to the NEXT attack in the
   *  same voice. HKL realizes the join per the active instrument: a brief
   *  pitch glide (one continuous voice) for replay-on-transpose:false
   *  instruments, or a slight note-proportional overlap for the rest
   *  (decay + replay-on-transpose). */
  slurredToNext?: boolean;
  /** User-facing name of the instrument this attack belongs to (multi-instrument
   *  scores), verbatim from the score's `<label>`. HKL resolves it against its
   *  live instrument dropdown (case-sensitive, "Piano" fallback) to a sample-set
   *  key; absent ⇒ HKL falls back to its current active instrument (the historic
   *  single-instrument behavior). */
  instrumentName?: string;
  /** True when a pizzicato articulation cue governs this attack. A notation-level
   *  flag: HKL maps the resolved instrument to its pizzicato sample-set variant
   *  (its own if shipped, else any library pizz). Only meaningful with
   *  instrumentName set (multi-instrument); ignored otherwise. */
  pizz?: boolean;
}

/** A sustain-pedal transition in a playback timeline. HKL maps `dir` to the
 *  damper engine (down → hold released notes in audio.sustainedKeys; up →
 *  release them) and mirrors it to external MIDI as CC 64 (down=127, up=0).
 *  Anchored by `atMs` on the same playback clock as PlaybackEvent. */
export interface PedalEvent {
  /** Onset time relative to playback start, in milliseconds. */
  atMs: number;
  /** Pedal transition direction. */
  dir: 'down' | 'up';
  /** User-facing name of the grand-staff instrument this pedal belongs to
   *  (verbatim from the score's `<label>`; HKL resolves it to a sample-set key).
   *  HKL captures only that instrument's note-offs (per-instrument damper).
   *  Absent ⇒ applies globally (single-instrument behavior). */
  instrumentName?: string;
}

/** Why HKL did not play a `play-score` (`playback-finished.refused`): HKL could
 *  not have sounded it. `audio-off`: its Audio switch is off and no external
 *  synth stands in. `audio-suspended`: its audio context is not running (a
 *  browser holds a page's audio until the page is clicked or typed in). */
export type PlaybackRefusal = 'audio-off' | 'audio-suspended';

/* ── HKL → Composer ───────────────────────────────────────────────────────── */

export type HklEvent =
  /** Sent on HKL load, and in response to composer-hello / request-state. */
  | { type: 'hkl-hello'; version: number }
  /** Sent on HKL unload (best-effort). */
  | { type: 'hkl-bye' }
  /** Currently-held keys, fully resolved, and the layout state HKL is in while
   *  they are held: Composer stamps it on each note it enters from them, so it
   *  travels in the same message as the keys and can never lag them. Fires on
   *  every change of either. */
  | { type: 'held-keys'; keys: ReadonlyArray<ResolvedNote>; layout: LayoutState }
  /** A single live note strike (note-on), fully resolved. Emitted ONLY while
   *  Performance mode is active (gated by start-performance / stop-performance)
   *  — one per physical note-on, including re-articulations of an already-held
   *  key. Drives Composer's input-driven playback cursor: Composer matches the
   *  note's record against each voice's current expected chord (`recordsMatch`,
   *  @hkl/shared/record.js) and advances voices that are satisfied. Distinct from
   *  held-keys (which is the set of currently-down keys, signature-diffed and
   *  blind to re-strikes). */
  | { type: 'player-note-struck'; note: ResolvedNote }
  /** Playback advance ack. meiId is the MEI element id of the chord now
   *  sounding; null when finished (clears all bars). When meiId is null AND
   *  `voice` is set, it clears ONLY that voice's bar — emitted at a voice's
   *  last note's written end so a voice that stops before the score ends
   *  doesn't leave an orphaned bar stuck for the rest of playback. */
  | { type: 'playback-position'; meiId: string | null; voice?: number; timeMs: number }
  /** Playback queue exhausted; also the answer to `stop-playback`. With `refused`,
   *  the `play-score` was not played at all: nothing was scheduled and no
   *  `playback-position` was sent, because HKL could not sound it. HKL decides
   *  that when the score arrives; Composer keeps no copy of HKL's audio state. */
  | { type: 'playback-finished'; refused?: PlaybackRefusal }
  /** The Sync layout button was pressed in HKL: asks Composer for the layout
   *  state of the note nearest its cursor. Composer answers with `score-layout`
   *  (reason 'sync'). */
  | { type: 'request-cursor-layout' }
  /** A Lumatone pedal in its Perform role was pressed in HKL: Composer stops a
   *  performance that is running and starts one from the top of the score, as
   *  its Perform button would (the button's refusals included). */
  | { type: 'restart-performance' }
  /** Import a whole score into Composer — the result of transcribing an HKL
   *  recording. `mei` is a complete `.hkc` (MEI 5) document string. Composer
   *  confirms-if-dirty, then replaceDocument(mei) + re-render. One-directional
   *  (HKL→Composer); the file-download transport carries the same string. */
  | { type: 'import-score'; mei: string };

/* ── Composer → HKL ───────────────────────────────────────────────────────── */

export type ComposerEvent =
  /** Sent on Composer load. HKL responds with hkl-hello. */
  | { type: 'composer-hello'; version: number }
  /** Sent on Composer unload. */
  | { type: 'composer-bye' }
  /** Ask HKL to re-broadcast hkl-hello + current held-keys + tuning. */
  | { type: 'request-state' }
  /** Play a sequence of chords with HKL-driven timing. HKL will broadcast
   *  playback-position events as it advances. `pedalEvents`, when present,
   *  is the parallel sustain-pedal timeline (down/up transitions on the same
   *  atMs clock); HKL drives its damper engine + external CC 64 from it. */
  | { type: 'play-score'; events: ReadonlyArray<PlaybackEvent>; pedalEvents?: ReadonlyArray<PedalEvent> }
  /** Stop any in-progress playback. */
  | { type: 'stop-playback' }
  /** Enter Performance mode: tell HKL to forward each live note-on to Composer
   *  as a `player-note-struck` event. Audio is the live instrument (the player
   *  plays the Lumatone) — Composer sends NO play-score in this mode. HKL keeps
   *  the strike stream quiet otherwise (no always-on per-note chatter). */
  | { type: 'start-performance' }
  /** Leave Performance mode: HKL stops forwarding strikes. */
  | { type: 'stop-performance' }
  /** Set HKL's cursor-note reference (the slot that places the Piano outline
   *  for piano-keyboard entry; it never moves the keyboard) to the key that
   *  sounds `pitch` (`pitchKey` text) in HKL's live layout. Composer derives it
   *  from its cursor: the most recent prior note, or a chord's bass. HKL does
   *  nothing when its layout has no key for the pitch. Composer broadcasts ONLY
   *  when such a prior note exists; if the voice has none it stays silent (it
   *  must not clear, or an unrelated broadcast cycle would blow away a manual
   *  Ctrl+click the user just made). Clearing happens only on HKL, via
   *  Ctrl+click of the current ref or composer-bye. */
  | { type: 'set-reference-note'; pitch: string }
  /** A layout state from the score, for HKL to apply (tuning, mapping, banding,
   *  alignment and home ref, each where the state has it). `reason` says which
   *  of the two sync paths it is:
   *    'load'  a score was loaded, or HKL connected to a Composer that has one
   *            open: the state of the score's first note. HKL applies it only
   *            when its "Sync automatically" checkbox is on. Sent once per
   *            load or connection, and not at all when that note has no state.
   *    'sync'  the answer to `request-cursor-layout`: the state of the note
   *            nearest the cursor, or null when that note has none (an import)
   *            or the voice has no note. HKL applies a non-null one at once.
   *  Nothing else of Composer's moves HKL's layout: reaching a note entered in
   *  another layout never does, and neither does a key signature. */
  | { type: 'score-layout'; layout: LayoutState | null; reason: 'load' | 'sync' }
  /** The user-facing name of the instrument the Composer editing cursor currently
   *  sits in (verbatim from `<label>`). Sent on cursor moves between instruments
   *  in voice mode (multi-instrument scores). When HKL's "Sync automatically"
   *  checkbox is on, HKL resolves the name to a sample-set key and switches its active
   *  playback instrument so note-entry preview is heard in the correct timbre;
   *  otherwise it's ignored. Empty ⇒ the score's single instrument (no follow). */
  | { type: 'composer-active-instrument'; instrumentName: string }
  /** The distinct user-facing names of EVERY instrument in the score (verbatim
   *  from `<label>`). Sent on connect and whenever the instrument set changes
   *  (add / remove / reorder). When Sync automatically is on, HKL resolves each to
   *  a sample-set key and proactively loads them all so cursor-follow during note
   *  entry is always ready in the right timbre. Empty for single-instrument
   *  scores (no per-instrument follow). */
  | { type: 'composer-instruments'; instrumentNames: ReadonlyArray<string> }
  /** The current single-instrument MEI of the instrument the editing cursor
   *  sits in — the score HKL renders in its read-only "Composer view" frame.
   *  Composer serializes only the cursor instrument's staves (grand staff is
   *  the target; multi-instrument scores degrade to showing the one part at
   *  the cursor). Re-sent only when the document or the cursor instrument
   *  changes (signature-gated), not on every cursor move. */
  | { type: 'composer-score'; mei: string }
  /** The Composer editing cursors, so HKL's Composer-view frame can auto-scroll
   *  to follow live composition AND draw read-only per-voice cursor bars. One
   *  `CursorBar` per in-use voice (each bar spans only ITS staff, not the whole
   *  grand staff): `anchorId` + `edge` give the horizontal position (the bar
   *  sits at the left/right edge of that element — a note/chord/rest/tuplet/
   *  measure), and `staffId` gives the vertical extent (the voice's `<staff>`).
   *  All ids are resolved in HKL's OWN render of the same MEI, so positions are
   *  exact regardless of scale/justification. `voice` is the active editing
   *  voice (highlighted + scroll target); `meiId`/`measureIdx` are its measure
   *  (scroll target). Throttled / diff-gated. The playback head needs no
   *  message — HKL drives playback and already knows the sounding meiId. */
  | { type: 'composer-cursor'; meiId: string | null; measureIdx: number; voice: number; anchor: VoiceCursorAnchor }
  /** The complete per-voice PLAYBACK overlay, so HKL's Composer-view frame draws
   *  the exact same bars Composer does — in EVERY mode (clock playback,
   *  Performance mode, and any future cursor source), with no per-feature
   *  wiring. Composer's `Cursor` is the single owner: it self-publishes this on
   *  every playback-mode / per-voice-bar change. `on` = playback overlay active
   *  (editing cursor hidden, bars shown); `bars` = one entry per sounding voice
   *  (its current meiId), plus the `edge` of that element the bar sits on:
   *  'left' = sounding now (clock playback), 'right' = just played (Performance
   *  mode). Absent → 'left'. HKL renders it via the shared
   *  `computePlaybackBarRect` and never derives bars itself. */
  | { type: 'composer-playback'; on: boolean; bars: ReadonlyArray<{ voice: number; meiId: string; edge?: PlaybackBarEdge }> }
  /** Composer's current zoom level, as the Verovio scale percent it names
   *  (50 / 75 / 100 — the crisp-preset ladder in @hkl/notation/render-presets).
   *  Sent on connect and on every zoom step. HKL's OWN Composer-view frame
   *  ignores it (pinned at 50 — the info row has no room to grow); it exists so
   *  HKL can forward it to the OBS overlay, whose frame renders the mirrored
   *  score at the size the composer is actually reading it at (a portrait
   *  capture has the height for it). A plain number, not the ladder's union:
   *  the ladder lives in @hkl/notation, which the bridge must not depend on,
   *  and the receiver snaps it with `resolveZoomLevel`. */
  | { type: 'composer-zoom'; zoom: number };

export type BridgeMessage = HklEvent | ComposerEvent;
