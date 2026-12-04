# HKL Composer — Architecture Reference

A keyboard-driven score editor that uses HKL as its input device. MEI is the
document and Verovio engraves it; Composer owns everything Verovio does not —
the cursor model, the line partition and pagination, engraving rules applied
before and after the engrave, and incremental re-rendering. How to *use* it is
in the [Composer guide](../guide/composer.md); tuning and coordinates are in
[architecture.md](../architecture.md), audio in [engine.md](engine.md). This
document describes what is. Why it is that way, and every dead end, is in
[decisions.md](../decisions.md) and [lessons.md](../lessons.md).

## Overview

Composer and HKL run as two tabs on one origin and share nothing but the
`@hkl/bridge` `BroadcastChannel`. Composer holds the score; HKL holds tuning,
audio and the Lumatone. Composer works standalone (open, edit, save); entering
held chords and playback need HKL. Composer depends on `@hkl/bridge`,
`@hkl/notation` and `@hkl/shared` only — never on HKL's audio, MIDI, state or
Lumatone code (`pnpm check:boundaries`).

One edit, end to end:

1. **Input** (`input.ts`) turns a key into a model command, wrapped in an undo
   entry.
2. **Model** (`model/`) mutates the live MEI `Document`, normalizes it
   (placeholders, ties) and records the measures it dirtied.
3. **Serialize for render** clones the document and applies render-only
   transforms — accidental display, HEJI, beaming, clef relocation, part
   filtering, engraving conventions. The saved document never sees them.
4. **Engrave**. Scroll view splices the changed measures into one persistent
   system. Page view re-engraves the changed lines, re-places the touched
   pages and re-paginates from one page before them. Nothing else is
   re-engraved.
5. **Post-process**: the DOM passes (HEJI glyphs, text and mark layout,
   instrument gaps, slur and tie re-draws), then placement.
6. **Overlays**: cursor, selection and padlocks redraw.

Playback is a separate path: `buildPlayback` turns the model into timed events
and sends them to HKL.

### Module map

Paths are under `apps/composer/src/` unless noted.

| Area | Modules |
|---|---|
| Wiring | `main.ts` (startup, the `window.__hkl_composer` handle, render orchestration, injected page text, transport), `input.ts` (key dispatch, `InputState`), `click.ts`, `keybindings.ts` (help catalog) |
| Model | `model/index.ts` (`ComposerModel`), `cursor-location.ts`, `voice-index.ts`, `insertion-plan.ts`, `placeholders.ts`, `ties.ts`, `tuplet-ops.ts`, `measure-ops.ts`, `clef-slot.ts`, `clef-seats.ts`, `empty-flags.ts`, `multirest.ts`, `note-elements.ts`, `restfill.ts`, `ticks.ts` |
| Control events | `expressions.ts` (dynamics, hairpins, text, tempo, tstamp math, `<hkl:config>`), `pedal.ts`, `slurs.ts`, `articulations.ts` |
| Render-clone rules | `notation/`: `accidentals.ts`, `beams.ts`, `measurerests.ts`, `restlayout.ts`, `parts.ts`, `sectionRestart.ts`, `slurSides.ts`, `slurStems.ts`, `unstack.ts`, `staffpos.ts`, `staffclefs.ts`; edit helper `scTranspose.ts` (the comma adjustment); `retune.ts` (unreachable, kept: Notation features) |
| Renderer | `render/render.ts` (`Renderer`: toolkits, both views, post-processing, mounting) |
| Scroll view | `render/splice.ts` (`ScrollSplicer`), `render/scrollbox.ts` |
| Page view | `render/linebreaks.ts` (`PageLineBreaks`), `balance.ts`, `sigranges.ts`, `pagesplice.ts` (`PageSystemSplicer`), `pagefit.ts` (placement, `ExtentsStore`), `pageassembly.ts` (`PageAssembler`), `systemrender.ts`, `pageshell.ts`, `pageheader.ts`, `hiddenstaves.ts`, `lockmarks.ts` |
| DOM layout passes | `render/textlayout.ts`, `instrgap.ts`, `barlines.ts`, `tupletnums.ts`, `slurlayout.ts`, `tielayout.ts`, `curves.ts` |
| Overlays | `cursor/cursor.ts`, `cursor/expressionCursor.ts`, `cursor/refNote.ts`, `selection/selection.ts`, `selectionOverlay.ts`, `clipboard.ts` |
| Playback | `render/playback.ts`, `render/performance.ts` |
| Files | `save.ts` (`.hkc`, MusicXML export, PDF), `importMusicXml.ts`, `files.ts` |
| Dialogs | `setupDialog.ts`, `instrumentsDialog.ts`, `sigDialog.ts`, `clefDialog.ts`, `tempoDialog.ts`, `tupletDialog.ts`, `pickupDialog.ts`, `helpDialog.ts`, `ui/textEntryModal.ts` |
| Undo | `history.ts` |
| `packages/notation/src` | `mei-build.ts` (the `.hkc` dialect), `heji-render.ts`, `render-presets.ts`, `music-font.ts`, `notation-theme.ts`, `verovio.ts`, `chord-mei.ts`, `scroll-follow.ts`, `accidentals.ts`, `coord-spelling.ts` |

## Bridge

`packages/bridge/src/protocol.ts` is the source of truth for both message
unions (with doc comments). The channel is `'hkl-composer-bridge'`
(`PROTOCOL_VERSION` 1), built on `BridgeChannel` by `createHklBridge()` /
`createComposerBridge()`. HKL also runs `'hkl-analyzer-bridge'` and
`'hkl-orchestrator-bridge'`; all three are created in
`apps/hkl/src/bridge/hkl-side.ts`.

- **HKL → Composer**: `hkl-hello`/`hkl-bye`; `held-keys` (`{keys, layout}`:
  an array of `ResolvedNote` and the layout state they are held in);
  `player-note-struck` (performance mode); `playback-position`
  (`{meiId, timeMs, voice?}` — a null `meiId` with a voice clears that voice's
  bar); `playback-finished` (`{refused?}`: with a reason, HKL did not play the
  score); `request-cursor-layout` (the Sync layout button);
  `restart-performance` (a pedal in its Perform role was pressed);
  `import-score` (a transcription handed to Composer).
- **Composer → HKL**: `composer-hello`/`composer-bye`/`request-state`;
  `play-score` (`{events, pedalEvents?}`; a note of an event is a pitch,
  `PitchRef` `{pitch, invert?}`) / `stop-playback`;
  `start-performance`/`stop-performance`; `set-reference-note` (`{pitch}`);
  `score-layout` (`{layout, reason}`: a layout state stored on a note, for one
  of the two syncs);
  `composer-active-instrument` / `composer-instruments`; `composer-score` /
  `composer-cursor` / `composer-playback` / `composer-zoom` (HKL's read-only
  Composer-view frame).
- **Notes cross as pitches, never as cells.** A cell means nothing without its
  layout, and a score holds notes from any layout, so no message carries a
  coordinate and neither side converts one.
- **`ResolvedNote`** `{pitch, invert, fifth, pname, accid, oct, midi, colorHex,
  lightColorHex, velocity}` is a key of HKL's live layout, fully resolved by
  HKL, so Composer never needs the tuning to store or render it. `pitch` and
  `invert` are the note record (architecture.md → The note record) and `fifth`
  the spelling's place on the line of fifths. `accid` is count-form (`''`,
  `'s'`, `'ss'`, `'f'`, …, `'n'`), unclamped. `colorHex` is the ink variant
  (light theme), `lightColorHex` the light-source variant (dark theme).
- **The layout state** rides on `held-keys` (`LayoutState`: tuning mode,
  mapping, banding, alignment, home ref). It is what Composer stamps on a note
  it enters and everything Composer is told about HKL's layout: HKL sends
  `held-keys` on a layout change even with no key held, and on every hello.
  Composer keeps the last one (`heldLayout`, `main.ts`) and never compares it
  with anything.
- **Handshake**: Composer answers `hkl-hello` with `composer-hello` only on a
  fresh connection (answering every hello loops). The `#connStatus` badge
  reads `no HKL`, `HKL connected`, or `standalone` after 1 s without a hello.
- **HKL's broadcasts are event-driven**, from the effects fan-outs, and
  signature-diffed; `held-keys` is not sent while HKL is playing Composer's
  score. (HKL's playback no longer lights keys through the held set, so it
  could not echo; the gate stays until note entry is checked against input
  arriving mid-playback.)
- **The reference note**: `set-reference-note` carries the pitch of the note
  before the cursor (sent only when there is one, and diff-gated:
  `cursor/refNote.ts`). In HKL it fills the cursor slot of the selection, on
  the key of the live layout that sounds it (the one nearest the home ref when
  several do; a pitch the layout has no key for sets nothing). In the `piano`
  outline it is the ref when newer than the manual slot; elsewhere it is
  ignored (a cursor move never displaces a Ctrl+click). Composer sets no other
  ref: a key signature sends HKL nothing (until 2026-12-03 its tonic was HKL's
  home ref, `set-score-ref`).
- **Sync**: HKL's layout follows a score in two ways only, each a layout state
  stored on a note and applied through HKL's one `applyLayoutState`
  (`score-layout`; *Sync*, under Playback and performance).
- **Composer view in HKL**: `composer-score` carries the cursor instrument's
  MEI; `composer-cursor` carries a render-agnostic `VoiceCursorAnchor` that
  both sides draw with the shared `computeVoiceCursorRect`
  (`@hkl/shared/cursor-geom`), so HKL's cursor matches Composer's exactly;
  `composer-playback` does the same for playback bars.

**HKL-side playback** (`hkl-side.ts`): a lookahead scheduler plays `play-score`
through the engine. Every note is a pitch: its voice is filed under the pitch and keeps it
whatever HKL's layout does afterwards, and the key that sounds it lights
through `selection.playbackKeys`, apart from the keys the player holds
(hkl.md → Composer playback: pitches and lights). A light is counted per pitch
(`playbackLights`), and every hold is released exactly once, even when a later
event re-articulated the voice's audio.
Finish and abort sweep whatever is still held (`sweepOrphanedVoices`, which
warns — reaching it means a scheduling bug).

**A refused playback.** HKL refuses a score it cannot sound (its Audio off, or
its audio context not running: hkl.md → Composer playback) by answering
`playback-finished` with `refused`, having played nothing. Composer then leaves
playback mode as at any end and shows the reason in the status bar as an error
(`REFUSAL_STATUS`, `main.ts`). The decision is HKL's, made when the score
arrives: Composer holds no copy of HKL's audio state and sends `play-score`
whenever HKL is connected. A refusal that arrives after Composer stopped the
playback itself is counted as that stop's answer (`pendingStopAcks`) and shows
nothing, and so does one that answers a note-entry preview. Fixtures:
`playback_refused_reports_why`, `playback_refusal_after_stop_is_swallowed`.

## Document model

`ComposerModel` (`model/index.ts`) holds a live MEI `Document` (DOMParser XML)
and mutates it directly. A new document (`mei-build.ts`) is one measure, a
braced grand staff (staff 1 treble, 2 bass), two layers per staff, a `<tempo>`
in measure 1, and `<meiHead><extMeta><hkl:config>` (namespace
`https://hexkeylab.com/ns/mei`) holding the table of layout states its notes
name (`<hkl:layouts>`), the dynamic →
velocity map and the document flags (`heji`, `ignore-color`, `page-scale`).
A new document's velocity map is generated from `DEFAULT_DYNAMIC_MAP`
(`@hkl/shared/dynamics`), never copied; loading a document only fills in
missing levels (`seedDefaults`, `expressions.ts`), so an existing `.hkc`'s map
is never rewritten. `.hkc` is this MEI, saved as is.

**Identity.** Every `<note>` carries its pitch record (`data-pitch`, plus
`data-inv` from an inverted layout), its spelling's place on the line of fifths
(`data-fifth`) and the layout state it was entered in (`data-layout`, a row of
`<hkl:layouts>`): architecture.md → The note record. The record is the pitch's
source of truth, in every tuning; no note holds a lattice cell and the score
has no layout of its own. `@pname`, `@oct`, `@accid` and the two colors are
what the record and the spelling give, stored so the file reads in any MEI
viewer. `@hkl/notation/note-record.js` is the only code that knows the
attribute names (`noteRecord`, `noteFifth`, `noteMidi`, `noteIdentity`).
Every note, staff and measure has an `xml:id`, set
with `setAttributeNS(XML_NS, …)` so `[*|id]` selectors resolve. MEI ignores
unknown attributes, so `.hkc` opens in other viewers.

**Entering a note.** A held key arrives resolved (`ResolvedNote`) and is
stored as it is, with the layout state the `held-keys` carried
(`heldKeysForEntry` in `main.ts` adds it as `ScoreNote.state`; `specOf` in
`model/note-elements.ts` interns it). Nothing is checked against the score
first: there is no layout to match. Two notes of a chord are the same note
when their pitch, orientation and spelling are equal (`noteIdentity`), and a
chord is ordered by nominal MIDI note (`noteMidi`).

**Legacy files.** A `.hkc` written before 2026-12-03 holds each note as a
lattice cell (`data-q`/`data-r`) of one layout pinned in the header
(`<hkl:layoutReq>`), with the Syntonic and Polysyntonic home band taken per
measure from the key signature. `migrateLegacyCells` (run by the constructor
and by `replaceDocument`) turns each cell into the record it sounded there,
with the layout state of the file's mode, mapping and banding and the ref at
its measure's key tonic (`findTonicCoord`); a note with no cell (an import's)
becomes an Equal note from its spelling, with no state. It is the one place
key-signature anchoring survives, once, and the cells and the header block are
gone afterwards.

**Instruments and voices.** `Voice` is a flat index over all instruments.
`instrumentTable()` (cached) walks the head `<staffGrp>`: a root group with
direct `<staffDef>`s is one implicit "Piano"; otherwise each nested group is
an instrument of one or two staves whose `<label>` is its name and sole
identity (HKL resolves the name against its instrument dropdown, falling back
to Piano). Each staff has two voices (layers 1, 2); staff `@n` is global.
Everything routes through `staffForVoice`, `layerForVoice`, `instrumentOf`,
`voicesForInstrument`, `totalVoices`, `totalStaves`. `addInstrument` promotes
the implicit shape to nested groups and `removeInstrument` demotes back; the
staged Instruments dialog applies its edits on Setup Save
(`reconcileInstruments`). Single-instrument documents are byte-identical to
before multi-instrument support.

**Loading** (`replaceDocument`) normalizes: braces and `bar.thru` only on
groups of two or more staves (`normalizeStaffGroupConventions`), mark places
(`normalizeMarkPlaces`), expression defaults, placeholders (which strips any
stored `<mRest>`), ties.

### Cursor and stops

Each voice has a cursor into its **flat stream**, `flatChildren(voice)`
(cached, invalidated by DOM mutation): every stop across all measures. Cursor
`c` means "past `flat[c]`" — the insert bar draws at `flat[c]`'s right edge.
Stops are the layer's `chord`/`note`/`rest`/`fTrem`/`bTrem`, a tuplet's wrapper
plus its inner stops, and the measure **wrapper** (the `<measure>` element):

| Measure k, for this voice | Stops |
|---|---|
| empty | `[wrapper]` |
| has content; k = 0, or measure k−1 empty or partial | `[wrapper, …content]` |
| has content; measure k−1 full | `[…content]` |
| past the end | one synthetic stop, only when the last measure is not full |

Placeholders (`<space data-placeholder>`), inline `<clef>`s and rests drawn by
the renderer are never stops. A partial measure's fill point is "past its last
content"; extending a measure vs entering the next is the user's choice
between two visibly different stops. `locateCursor` / `locateFlatElement`
(`model/cursor-location.ts`) resolve a cursor to `{measureIdx, layer,
withinIdx, inTuplet}`; past the end, the first returns a location in a
measure about to be appended.

Navigation reads a per-voice index (`model/voice-index.ts`: stops, ticks,
measure boundaries), rebuilt lazily after a structural change. Under
`HKL_INDEX_CHECK` every index is checked against the uncached computation.

A grace note is an ordinary stop with no ticks of its own. A tick never
resolves to the position just past a grace — `findCursorByTickPosition`, the
measure boundaries and `beatBoundariesInVoice` skip it — so a tick lands
before a grace run: a range [lo, hi) holds lo's graces and not hi's, and voice
switches and bar jumps land before a bar's leading graces.

**Backspace** deletes the element before the cursor and never auto-removes a
measure it empties: at an empty measure's wrapper it deletes the measure
(never the last one; never one holding a clef; a multimeasure-rest run only
whole and only if every member is empty on every staff); at a placeholder or
other wrapper it moves left; at an empty tuplet it deletes the tuplet.

### Mutation pipeline

- **Placeholders** (`normalizePlaceholders`): each layer's trailing `<space>`
  sums to the measure's budget minus its content. Idempotent (no id churn);
  also drops the empty-cell flags from a cell that gained content.
- **Clef seats** (`normalizeClefSeats`, `model/clef-seats.ts`): the last step
  of `normalizePlaceholdersAll`, over the staff cells of the layers the edit
  touched, once those have settled. A clef's moment is its measure plus an
  exact tick, or the tail (the trailing clef run: the barline clef as
  stored). (1) Stay or move: a clef whose moment differs from the one
  remembered at the last pass was carried by the edited voice; if another
  voice of the staff has a boundary at the remembered moment — a position its
  cursor reaches outside a tuplet: in front of a note, chord, rest, tremolo or
  tuplet, the fill point, or the tail — the clef is put back there, otherwise
  it stays where the edit left it. (2) Canonical seat: the clef moves to the
  lowest-numbered layer with a boundary at its moment (across layers only; it
  is never repositioned inside its own layer). (3) Identical adjacent clefs
  collapse. (4) The moments are remembered in a `WeakMap` by element, so a
  load, undo or redo starts with nothing to compare. A write that places
  clefs on purpose (the clef dialog and range command) runs the pass with
  `deliberate`, which skips step 1. Under `HKL_INDEX_CHECK` a whole-document
  dry pass after each scoped one must find nothing to do.
- **Insertion** (`planInsert`, `model/insertion-plan.ts`): a note longer than
  what remains splits at the barline into tied pieces (`decomposeTicks`); the
  cursor measure's later items and the next measure's items are repacked whole
  (ids and ties kept), a grace run with its main note. Overflow reaches only
  the next measure: "Doesn't fit in next measure.", "Tuplet too large for
  measure.", "Doesn't fit.".
  `canInsertHere` runs the same planner dry so the status line matches.
- **Ties** (`model/ties.ts`): a note's **intent** (`@tie` `i`/`m`, or
  `data-pending-tie`) is persisted; its **realization** — `@tie` `i`/`m`/`t`
  (never compound), a forward `data-tie-partner`, and an `<lv>` stub when no
  same-pitch successor exists — is rebuilt by `normalizeTies` after every
  structural mutation. The walk follows a time-ordered event sequence that
  descends into tuplets; a measure with no content in the voice breaks a
  chain. A stub ends half a beat after its note, in that measure's meter.
  `=` flips intent (one chord member under a chord-internal selection).
  Deletion just removes and re-normalizes.
- **Dirty range** (`renderDirty`): `'all'` by default — every structural
  mutation resets it — and narrowed only by converted mutations, so a missed
  mark can only over-render. Ties are re-realized in the dirty range ±1
  measure, checked against a full pass under `HKL_INDEX_CHECK`.
- **Autofill** is off. Setup's *Fill incomplete measures* pads every partial
  non-empty layer with beat-aligned rests.

### Tuplets

`<tuplet num numbase data-tuplet-atomic-dur>`, a direct child of `<layer>`,
never nested, never across a barline. Its unfilled slots are
`<rest data-tuplet-placeholder="true">` hidden by CSS (Verovio only brackets
tuplets with visible content; `<space>` and `@visible` don't work), regrown
as atomic-sized rests after every change so fill and delete are reversible.
`@bracket.visible` is left unset, so Verovio brackets only tuplets not wholly
under one beam.

- **Creation**: `Ctrl+2..7` then a duration digit uses a fixed ratio table;
  `Ctrl+Shift+3` opens a modal for any count over any span (in eighths) with
  every valid written value listed and the numbase nearest the count
  pre-selected. Both call `createTupletAtCursor`.
- **Placement** (`resolveTupletTarget`): a tuplet lands whole in one measure.
  The stop at the end of a FULL measure is read as the head of the next (it
  has no capacity otherwise); a partial measure never spills. The fit test
  counts content after the cursor. A tuplet that an insert *displaces* may
  move whole into the next measure — displacement is not creation, and the two
  paths stay separate.
- **Stops**: the wrapper ("before the tuplet") and one stop per filled child
  plus the first placeholder ("inside"). Inserting inside consumes
  placeholders; overflow is refused.

### Signatures, clefs, pickups

- **Per-measure meter and key** live in in-section `<scoreDef>` overrides.
  `meterTable()` backs `measureTicksAt`, `measureStartTick`, `meterAt`,
  `keySigAt`. Anything computing a tstamp or a beat from ticks must use the
  meter in effect at that measure, never the head `<scoreDef>`.
- **Signature modal** (`Ctrl+Shift+S`, also Setup's Time/Key button at
  measure 0): diff-aware `setMeterAt`/`setKeySigAt` (an unchanged submit
  writes nothing; a mode-only change writes `@mode` alone). It sets `meter.sym`
  (common/cut) and `hkl:beat-groups` (an additive grouping for beaming only).
  In select mode it applies to the selected span with a bounded restore after
  it. Shrinking a meter truncates overflowing content per measure (shorten the
  first overflowing element, drop the rest, drop an overflowing tuplet whole);
  there is no reflow.
- **Clefs** belong to the staff: a clef governs every voice of its staff
  from its moment to the next clef (Serialize for render → A clef belongs to
  the staff). It is stored as one inline `<clef>` layer child (zero ticks,
  never a stop, a natural beam break) in its SEAT, the lowest-numbered layer
  of the staff with a cursor position at its moment (Mutation pipeline → Clef
  seats), and written only through the clef dialog (`Ctrl+Shift+C`) — no
  delete path removes one. The clef in force at a cursor
  (`effectiveClefForVoice`) is the staff's, from either voice. `clefSlotAt`
  (`model/clef-slot.ts`) resolves every read and write, and the voice only
  supplies the moment: a slot's `existing` lists the clefs at that moment in
  every layer of the staff, so a clef is read, replaced and removed from
  either voice and entering one from either voice writes the same document.
  The barline after a full measure is ONE slot reachable from two cursors,
  and a clef there is stored at the end of the previous measure, where it is
  drawn (Clefs before the barline). The range command (`applyClefRange`)
  clears every clef of the staff strictly inside its span, whichever voice
  holds it. Choosing the inherited clef removes the change; the dialog
  pre-selects the clef in force at the slot (`clefDialog.ts`).
- **Pickup** (`Ctrl+Shift+A`, length in eighths): a dedicated measure 0 with
  `hkl:pickup-ticks` and `@metcon="false"`, numbered 0. Every budget-aware
  path honors it, including the clock for control events. An instant
  downbeat tempo moves onto the pickup. The time signature still shows in
  full on it.

### Empty cells

`Ctrl+H` (hide empty staff) and `Ctrl+M` (multimeasure rest) set
`data-hkl-hide-empty` / `data-hkl-multirest` on a measure's `<staff>`
(`model/empty-flags.ts`). Only an empty cell — no content and no clef in any
layer — carries one; content entering it drops both. One command, two flags:
each target cell takes the state the fewest already hold. Both are
render-only: playback, the flat cursor and the saved structure ignore them.
Rendering: see Hidden staves and Multimeasure rests below.

### Undo

`history.ts`: full-state snapshots (the MEI plus cursors and the active
voice) before and after each user action, the AFTER snapshot taken lazily; a
cut followed by a paste merges into one entry. No entry carries layout: the
page-view partition is F of the document, so undo and redo restore it exactly,
line-break commands included.

## Input

`input.ts` dispatches keys (Speedy-Entry flow, Finale-style bindings); the
canonical list is `keybindings.ts`, rendered by the help modal. Highlights:

- **Entry**: digits `1`–`7` are durations (5 = quarter); held HKL keys make a
  chord, none a rest; any accidental magnitude is accepted. `.` cycles dots
  (overflow ties across the bar), `=` ties, `Insert` toggles insert/overwrite.
- **↑/↓** step a stop list built from the instrument table: tempo, then per
  instrument its voices, its expression layer and (two-staff instruments) its
  pedal layer — one piano: `tempo → 1 → 2 → expr → 3 → 4 → pedal`. It is
  limited to the viewed instrument in single-part view and skips empty layer
  stops and hidden staves. A voice switch lands on the note sounding at the
  current note's onset (`setVoicePreservingMeasure`); entering a layer lands
  on the nearest mark.
- **Transport**: `Space` stops whichever transport runs, else starts
  playback; `Shift+Space` starts performance mode when neither runs. The Play
  and Perform buttons switch transports. During a transport, plain ←/→ stop
  at the playhead and `Ctrl+←/→` seek by measure.
- **Files**: `Ctrl+S`, `Ctrl+O`.
- **Status line** (`#composerStatus`): four kinds by intent — `error`,
  `state` (persistent context: held notes, pending prompts, selection span),
  `action` (only with an undoable edit), `info`. Every keydown clears all but
  `state`. Voice switches post nothing; the toolbar's `#voiceIndicator` shows
  the voice or layer.
- **Pending states**: a hairpin, a slur (`Ctrl+L`) and a `Ctrl+N` tuplet wait
  for their second key; any other key cancels and falls through.

**Click** (`click.ts`): one listener on `#score` resolves every click to the
nearest of three target kinds by box distance — a note/chord/rest (cursor on
it, or before it if left of its left edge), an empty staff region (that
measure's start), or a control event (selects it in its layer). Clicks are
ignored during a transport.

### Selection and clipboard

Selection is a cursor mode (`'select'`, `selection/selection.ts`):

- **Beat mode** (`Shift+←/→`): one voice, contiguous beats, at least one;
  `{voice, origin, first, last, lastMoved}` with `first ≤ origin ≤ last`,
  growing from one side at a time. Entry on a beat boundary is
  direction-aware. `Ctrl+Shift+←/→` jumps to the barline.
- **Measure mode** (`Shift+↑/↓`, or promoting a beat selection, one way):
  contiguous measures over a range of staves.
- **Delete / cut**: a measure the span covers entirely becomes an empty cell;
  a partial span is refilled with rests. Clefs are never removed.
- **`Alt+V`** moves wholly selected measures to the staff's other voice,
  all or nothing, and the selection follows the music (so it is its own
  inverse).
- **Clipboard**: an `<hkl:clipboard>` MEI fragment (beat kind: content and
  duration; measure kind: measures, their meters, and their dynamics and
  hairpins), written and read only through DOM `copy`/`cut`/`paste` events —
  `navigator.clipboard` is unreliable in Firefox. Paste snaps to a beat (or
  replaces whole measures — each copied bar only onto a bar of the same
  meter), clears the destination and reselects what was pasted; measures are
  appended when a paste runs past the end of the score.
- **Overlay** (`selectionOverlay.ts`): one rect per system the selection
  touches; beats over empty space fall back to staff-height rects at the
  cursor's edge.

## Rendering

`Renderer` (`render/render.ts`, singleton `renderer`) loads Verovio WASM from
the CDN by script injection and keeps two toolkits: `tk` for full renders and
`spliceTk` for every window (splices, line windows, naturals, the reference
gate). Options are `buildOptions(strategy, geomMode)`: base options +
geometry + breaks + the zoom preset (`CRISP_PRESETS`: scale 50/75/100, `unit`
8 at every zoom) + line widths. Every per-mode option is set explicitly on
every render, because `setOptions` persists what it is not told.

- **Page geometry**: US Letter (`pageWidth` 2159, `pageHeight` 2794, 1/100 mm),
  scaled by the document's **page scale** (60–160 %, Setup "Page size") — the
  paper grows relative to the notation, so bars per system change while the
  notation keeps its on-screen size. Zoom sizes the notation; page scale sizes
  the paper.
- **Scroll geometry**: Verovio's maxima (100 000 × 60 000), `breaks:'none'`,
  one system; about 500 bars fit at 100 % before it would wrap.
- `condense` is `'none'` (Composer hides staves itself); `defaultBottomMargin`
  2.0 widens a staff gap only where content collides with the next staff;
  `dynamDist` 4.5.

`renderComposer(model, viewStaves)` is the entry point for both views; a full
engrave happens only on a forced cause (`forceFullRerender`: new document,
view staves, zoom, page scale, display flags). The display flags are the
document's two render-only ones, `heji` and `ignore-color`: they live on
`<hkl:config>` and reach the engraving through the render clone alone, so no
measure signature changes when one flips. `reRender` (`main.ts`) hands both to
`renderer.setDisplayFlags` ahead of every render, and a change there forces
the engrave — whatever flipped the flag (Setup apply, an undo or redo of one,
a document load). A render predicted heavier than 250 ms
(`predictNextRenderHeavy` — in page view, whether a local refill is possible)
defers one frame so the `#renderBusy` badge paints first, and requests
arriving meanwhile coalesce into one render of the latest state. Post-render
readers use `afterRender()`.

### Serialize for render

`model.serialize(forRender)` and `serializeRangeForRender` (the windows) build
the clone Verovio sees: `computeAccidentalDisplay` → `transformDocForHeji` →
ignore-color strip → `duplicateTempiAcrossParts` → `filterToStaves`
(single-part view) → `relocateInitialClefs` → `regroupBeams` →
`projectStaffClefs` → `applyRenderConventions`. The saved form
(`serialize()` with no render flag) stops after `regroupBeams`. Every render path goes through it, so a full render
and a splice agree by construction. `filterToStaves` keeps the original staff
numbers (the cursor resolves staves by them) and drops a brace from a group
reduced to one staff.

`applyRenderConventions` (one module each, in this order):

| Pass | Rule |
|---|---|
| `unifySlurStems` (`slurStems.ts`) | In a single-voice staff, one stem direction under a slur: longest slur first, majority of the covered units' natural directions (predicted from pitch with Verovio's rule); fixed votes — an explicit `@stem.dir`, a longer slur's choice, a direction forced by a second voice — decide. Skipped when the minority would need stems more than `CAP_STEPS` (5) off the middle line. Runs first: the rest pass reads its `@stem.dir`. |
| `fillEmptyMeasureRests` (`measurerests.ts`) | Every content-free staff cell gets a rest in its lowest layer: `<mRest>` for a full bar in any meter, pickup-sized rests in a pickup (marked `data-hkl-cosmetic`, which click skips). The only source of a whole-bar rest; the cursor never stops on one. |
| `settleRestLocations` (`restlayout.ts`) | Two-layer staves: a rest meeting nothing visible in the other layer, or an identical rest, is pinned to its single-layer `@loc` (twins draw as one); a rest against notes stays on the staff above (voice 1) or below (voice 2) the other layer's predicted ink, half a space clear, else Verovio decides. Pinning `@loc` keeps every rest's element and id. |
| `applySectionRestarts` (`sectionRestart.ts`) | A section (movement) break draws no courtesy key, meter or clef and restates no instrument names; the new section starts in its own signatures. Built from a `<section restart>` wrapper plus plain nested sections for abbreviated labels and the section's clef (Verovio mechanics: lessons.md). |
| `settleSlurSides` (`slurSides.ts`) | A two-voice slur is flipped to its notehead side only when provably clear: every other-layer head in its span lies more than a fourth (`BLOCK_STEPS` 3) beyond the slur's farthest own head, by position on the staff (each head read in its clef). Otherwise Verovio's side stays — it never collides; forced sides do. |
| `settleFermataSides` (`parts.ts`) | On a grand staff the top staff's fermata goes above, the bottom staff's below. |
| `separateSameMomentMarks` (`unstack.ts`) | A `<dir>` sharing tstamp, staff and place with a `<dynam>` moves `NUDGE_BEATS` (0.25) past it, so Verovio engraves one row instead of a stack and reserves space for one. |
| `collapseMultiRests` (`model/multirest.ts`) | Multimeasure-rest runs, one-staff views only. |

#### A clef belongs to the staff

`notation/staffclefs.ts` is the one reading of a clef (decisions.md,
2026-11-18). `layerTimeline` gives a layer's events and clefs with exact
onsets (`realTicksExact`, fractions: `realTicks` is floating point through a
tuplet, and "the same moment in the other voice" is an equality);
`staffClefs` lists the clefs of one measure's `<staff>` in time order,
whichever layers hold them; `lastStaffClef` is the clef the staff is left in.
Their readers: `effectiveClefForVoice`, the range render's running context,
the line-start keys (`render/linebreaks.ts`), the MusicXML export, the beam
pass, and `projectStaffClefs`.

Verovio's clefs are per layer: an inline clef sets its own layer for the rest
of the measure, and from the next measure every layer starts in the measure's
last clef in document order. So `projectStaffClefs` gives every other layer of
the staff a **carrier**, `<clef sameas="#seat">`, in front of its first note
or rest at or after the clef's moment (in front of the `<beam>` or `<tuplet>`
that event opens, inside one otherwise; at the layer's head for a leading
clef, which `applySectionRestarts` lifts out of every layer together), skipped
where the layer is already in that clef, plus one at the end of the layer
holding the measure's last clef in document order when that is not the staff's
last clef in time. A `sameas` clef draws no glyph and takes no space
(lessons.md, 2026-11-18). Carriers exist on the render clone only. Each comes
back from Verovio as an empty `<g class="clef">`; the renderer wraps both its
toolkits in `dropClefCarriers`, which removes them from every SVG string, so
no DOM pass sees one. After the pass each layer holds the clefs it is drawn
in, which is what `middleSteps` (`staffpos.ts`) reads for the rest, slur-stem
and slur-side passes.

Which layer holds a clef, and what an edit does to it, is the model's side:
Mutation pipeline → Clef seats.

`duplicateTempiAcrossParts` (`parts.ts`) copies each `<tempo>` onto every
instrument's top staff (ids `<src>-p<staffN>`); it runs before
`filterToStaves` so a part view keeps its tempo marks. The model keeps one
`<tempo>`.

`svgAdditionalAttribute` surfaces the MEI attributes the DOM passes read —
note color and coordinates, `staff@n`, `layer@n`, control events' `@staff`,
`@place`, `@tstamp`, `@startid`/`@endid`, `slur@curvedir`, the `hkl-*`
markers — as `data-*` attributes. Verovio prefixes `data-`, so
`data-tuplet-placeholder` arrives as `data-data-tuplet-placeholder`.

### Accidentals and HEJI

`computeAccidentalDisplay` (`notation/accidentals.ts`) decides which
accidentals show, per measure and staff with all layers merged in time order.
The alteration comes from the note's spelling (`data-fifth`, its place on the
line of fifths: `noteAlter`, `@hkl/notation/accidentals`), not `@accid` (which
is a ±3 display cache only — there is no clamp anywhere in capability), and
the commas from its record (`noteCommas`: the record's distance from the
Pythagorean note of that spelling; an Equal note has none). Carry state is keyed by
`pname:oct` on the full HEJI identity `{alter, syn5, sept7}`, so with HEJI on,
F♯ and F♯↑ are different accidentals. Rules, in order: a parenthesized
cautionary (`P`) always shows; a tie destination hides but updates the carry;
two different identities at one position and tick (a chromatic cluster) both
show; a repeated identity hides — except on a unison partner drawn by another
layer at the same tick, after a clash, and after a tie into the bar whose
identity differs from the key. A clef change does not reset the carry. A
grace note is an earlier note of its bar, not a simultaneous one:
`notesInLayer` places a grace run just before its main note's tick, so the
carry runs through it (a grace's F♯ carries to an F♯ main note, which then
shows none) and the same-tick rules don't apply between them.

HEJI glyphs are render-only (`packages/notation/src/heji-render.ts`). Verovio
cannot draw them and collapses repeated identical `<accid>`s, so
`transformDocForHeji` gives each note needing a comma or more than ±3 distinct
placeholder `<accid>` tokens tagged with the glyph to draw, and
`injectHejiGlyphs` redraws every accidental (key signatures and parentheses
included) as BravuraText text at the SMuFL codepoint, with a deliberate
downward house offset (`ACCID_BASELINE_CORRECTION_SPACES`). The score is
Leipzig; accidentals are Bravura; the C-clef family comes from Bravura through
the custom font `LeipzigHkl` (`music-font.ts`). HEJI is a document flag, on by
default.

### Beaming

`regroupBeams` (`notation/beams.ts`) beams on the clone; the live document has
no `<beam>`. Groups, per measure's meter: an `hkl:beat-groups` pattern if
present; in 4/4, each half bar is one group only when it is exactly four
eighths, else quarters; compound meters group in threes; otherwise one beat
unit per group. Rests and quarters or longer break a run. A clef is a natural
break like a group boundary, in every voice of its staff: the first note at or
after its moment starts a new beam (`naturalStarts`, the one definition the
pass, the stem flip's `beamGroupForElement` and the importer's
`naturalBeatGroupStarts` share). `/` (`@hkl-beam-break`) inverts the natural
break at a note, so it joins a beam across a clef; the wrapper takes the whole
sibling span, clef included. Tuplets are beamed as their own group inside the
`<tuplet>`, which never holds a clef, so a tuplet's beam spans one by default. Grace notes are outside all of this: consecutive
unslashed graces of an 8th or shorter beam among themselves (`graceBeamRuns`;
a slashed or quarter grace, or `/` on a grace, splits the run), and a regular
beam runs straight through any graces between its notes, wrapping the whole
span so a grace beam nests inside it (Verovio draws a grace in a regular
`<beam>` outside the beam's geometry, and a nested grace `<beam>` as its own).

### Clefs before the barline

The engraving convention puts a measure-initial clef change before the
barline. `relocateInitialClefs` moves each measure-initial `<clef>` to the end
of the previous measure's same staff on the clone (its own layer there, or the
staff's first layer when the previous measure has no such layer), so a
rendered barline is never followed by a clef. Section starts keep their clef (the
restart pass draws it). Because of this relocation a measure's render depends
on the next measure's first clef, so both splicers widen a changed run one
measure left when its first measure holds one. Saved documents carry the
relocated spelling; `clefSlotAt` reads both. A clef written at a barline
(the clef dialog, `applyClefAt`) is STORED in that relocated spelling from the
start — at the end of the previous measure, where it is drawn and saved — and
an existing barline clef edited there moves to it, so what is shown, stored and
saved never differ (2026-10-20). A movement start keeps its head clef. Content
entered past a layer's last note lands before a trailing clef run
(`insertAt`), so filling a bar never pushes its closing barline clef to the
bar's start. The relocation pass remains for head clefs other paths still
produce (the MusicXML importer's boundary clefs, a delete that leaves a
mid-measure clef at a measure's start).

### Post-processing

`postProcessRendered` runs on every rendered system before placement measures
it: after a full render, on every window, and again on a zoom (which rescales
mounted pages through the same passes). Order:

1. `pinExactScale`; scroll view's title-block cleanup; barline snaps;
   noteheads moved last so the colored head draws over its stem.
2. `injectHejiGlyphs` — first, because every later pass must measure the
   glyph that will be drawn.
3. `repairBarLines` — redraws the stretch of a grand-staff barline Verovio
   erased under a text mark.
4. `resetInstrumentGaps` → `layoutBelowStaffText` → `layoutInstrumentGaps`
   (multi-instrument), with a second `layoutBelowStaffText` round on the
   systems it shifted.
5. `layoutTupletNums` — moves a bracketless numeral clear of a steep beam.
6. `restoreTieRedraws` → `layoutFlippedSlurs` → `liftSlursOffShiftedNumerals`
   → `layoutCollidingTies`.
7. `applyNotationTheme`.

**Every pass is a fixed point under re-run**: it undoes its previous run before
measuring (`data-hkl-orig-d` restores, cleared shift tags,
`resetInstrumentGaps`), and it measures in the SVG's own user space through
the CTM, never screen rectangles. Boxes come from `textlayout.ts`: `svgBox`,
`strokedBox` (stems, whose bbox is zero-wide) and `inkBox` (text by
per-character ink — a BravuraText accidental's `getBBox` is a whole character
cell).

| Pass | Does |
|---|---|
| `layoutBelowStaffText` (`textlayout.ts`) | Moves a text mark off a barline into its measure; under a one-staff instrument puts a `<dir>` at the dynamics' clearance and a lone hairpin on the dynamics' line (clusters holding a dynamic stay Verovio's); stops a push toward another instrument `INSTR_CLEAR` (one space) short, recording the refusal in `data-hkl-clamped`; keeps a `between` mark off its own staff; lays same-tstamp groups the clone could not separate side by side; lifts above-staff text clear of slur and tie outlines. Reads everything, then writes. |
| `layoutInstrumentGaps` (`instrgap.ts`) | Moves each lower instrument down so a mark sits nearer its own staff than the next instrument's, plus an ink floor and textlayout's refusals, quantized to the device grid and recorded as `data-hkl-ishift` for `alignStaffRows` to apply. Every glyph is attributed to a staff explicitly; a system with anything unattributable is left alone with a warning. Marks are only tagged; their transform stays textlayout's. |
| `layoutFlippedSlurs` (`slurlayout.ts`) | Re-draws a flipped slur whose endpoint Verovio displaced, and each segment of a slur broken at a system break, as a curve clear of every glyph in its span; else keeps Verovio's. |
| `liftSlursOffShiftedNumerals` | Raises an unflipped slur that now crosses a moved tuplet numeral. |
| `layoutCollidingTies` (`tielayout.ts`) | Re-arches a tie drawn through another voice: same endpoints and side, the lowest arch that clears, never taller than wide. |

### Scroll view

One persistent SVG holds the score as a single system; scrolling is native.
The full render fixes the vertical layout; an edit re-engraves only the
changed measure run (`ScrollSplicer`, `render/splice.ts`) and splices it in:

- The run is found by diffing per-measure signatures and is widened over
  spanners — those the document draws now as well as those the edit added or
  removed (`expandForRenderedSpanners`) — and over a relocated clef.
- The sub-render places the run on the left context measure; following
  measures shift in X. A **synthetic spacer** measure (one discarded measure
  whose stem length, calibrated per full render, forces each inter-staff gap)
  makes the sub-render's staff spacing match the system's.
- The splicer owns the SVG box (`scrollbox.ts`: width re-fitted from the last
  measure per splice) and the system's vertical frame (from staff-line
  geometry; adopted only when it grows).
- System-initial furniture belongs to whichever measure is first, so a run
  starting at measure 0 re-engraves the incoming first measure.
- Refused (warn, then full re-engrave): a part view, active multimeasure
  rests, and an edit that changes inter-staff spacing.

### Page view

Composer owns the line partition, the pagination and every vertical position;
Verovio is asked only to lay out **line windows** horizontally. Nothing about
layout is stored in the model except the user's own breaks, so a document
reproduces its own layout.

**Line windows** (`render/systemrender.ts`): up to `CHUNK_LINES` (6) lines per
Verovio call, never across a change in hidden staves, each window = a leader
stub + the lines (closed over spanners and endings) + a courtesy stub when the
next line begins with a signature change + a trailer, with the line's hidden
staves removed and `<sb>` pins (`hklpin-N`, render-time MEI only) at every
line start. The window's systems are imported into Composer-drawn **page
shells** (`render/pageshell.ts`), which also draw the page header.

**The partition** (`PageLineBreaks`, `render/linebreaks.ts`, with
`balance.ts`):

- A line's fill = its leading block plus the sum of its measures' natural
  widths (measured in unjustified `breaks:'none'` windows, read from the SVG
  path text), over the budget `(pageWidth − margins) × 10`. The leading block
  is the clef + key a line starting at that measure draws (measured once per
  signature context, `sigWForLine`, from the staff line's start to the last
  signature glyph — never from the measure's bbox, which holds the
  system-start bar number centered on the staff start); the document's first
  line pays the
  instrument-name indent instead, since its clef and key sit inside measure
  0's natural width.
- **The partition is one pure function of the document, F**
  (`balance.ts` `partitionSection`). Per section — the measures
  between hard starts — over atoms (render units: a multirest run is one):
  greedy lines at fill ≤ 1.00 give the line count N (no line is ever
  compressed; a measure wider than a line sits alone); the reach-back curve
  re-divides the last k greedy lines most evenly (min Σ(1−f)², one DP for
  every k = 1..N); each distinct layout is scored on the lines it changes
  plus the untouched line before them, and the pick is max(min − spread −
  0.03 × boundaries moved). No `MIN_FILL`, no legality envelope. A FINAL
  section of fewer than 3 greedy lines stays greedy.
- The load runs F over every section before the first paint; an edit carries
  the partition by line membership (which says only which sections it
  touched; pages are never carried — every refill re-fits them, below), then
  runs the same F over every touched section in full. A load and an edit therefore compute the same layout, a
  reload never changes the screen, and undo restores the layout exactly. F
  reaches as far as its pick says — including onto earlier pages — and an
  inserted or deleted bar re-flows the rest of its section (inherent to a
  partition that is a function of the content). The suite checks it on every
  fixture ("partition is F": the committed starts equal
  `PageLineBreaks.partitionOfDocument`).
- **Requirements** (Max, 2026-10-19/20). **G1** one function: the partition
  is a pure function of the document — a load and an edit compute the same
  layout, a reload never changes the screen. **G2** quality is judged against
  the section's full balance (the curve's far end) on line appearance — the
  lowest fill and the spread — never on agreement of boundaries (near ties are
  real: whole movements rearrange for a spread change of 0.004). **G3** no cap
  on reach (Max: "There cannot be a hard cap on how far a repair can reach");
  edit cost is measured, not argued. **G4** exact undo, which follows from G1.
  No line is packed past its natural width (compressed lines collide); there
  is no MIN_FILL — a stub before another section or a lock is a bug, and only
  a FINAL section of fewer than 3 lines stays greedy (the small-document
  convenience MIN_FILL was for).
- **Accepted consequences** (Max, 2026-10-20). A section just over one line
  long becomes two lines around fill 0.5–0.6, never one compressed line. A
  long uniform section can keep a sparse-ish last line when the next
  improvement needs many moves at once (a 203-bar corpus section: 1 change →
  0.57, 9 → 0.85, nothing between) — locks are the remedy. Lines outside the
  picked window keep greedy's breaks (the sonata's movement II keeps a 0.681
  line, bars 52–53, which only the full balance would lift; reviewed by Max).
  An inserted or deleted bar re-flows the rest of its section in every scheme
  measured (p90 25–33 lines in the sonata simulation), so it is inherent; a
  ±5 % width edit moved nothing at p90 there.
- **Where it lives.** `balance.ts`: `partitionSection` (greedy, curve, pick,
  final-section rule), `sectionAtoms` (render units → atoms, each line paying
  its own leading block), `greedyStarts`, `curveTable`, `reachBackCurve`,
  `distinctLayouts`, `pickLayout`; `PARTITION_CAP` 1.00, `PARTITION_GAMMA`
  0.03, `FINAL_GREEDY_BELOW` 3. `linebreaks.ts`: `balanceInitialBand` (load,
  after `seedPartition` + `warmAllNaturals`), `repartition` →
  `balanceSectionLines` (edit), `partitionOfDocument` / `partitionCurrent`
  (read-only F of the document, and whether the committed partition is for the
  current version), `finalSystemJustified` (`FINAL_JUSTIFY_FILL` 0.70).
  Tests: `test/balance/run.mjs` holds F to its independent simulation twin
  (`test/balance/partition-f.mjs` + `curve-batch.mjs`) on the sonata's dumped
  inputs (`sonata-inputs.json`) and 600 random sections; the suite's universal
  "partition is F" (`assertPartitionIsF`) and the `partF_*` fixtures
  (page-layout); the design
  record in decisions.md (2026-10-19 – 10-21, "Partition: …").
- Hard starts — locks, page breaks, section headers — split their section;
  removing one joins two sections, which F partitions whole. A page break or
  section header also re-fits pages from its page. A signature change
  re-engraves the range it governs (`render/sigranges.ts`: to the next change
  of the same kind on the same staff).
- Justification of the document's last system is the owner's call
  (`finalSystemJustified` → Verovio `minLastJustification` 0 or 1): always
  when the final section ran through F's pick, at fill ≥ 0.70 when it stayed
  greedy. A section-final line elsewhere is never Verovio's last system and
  always justifies.

**Manual line breaks** (`Alt+Shift+↓`, `linebreakCommands.ts`): a lock is a
plain `<sb>` in the document before the cursor's measure — saved in `.hkc`,
exported as `<print new-system="yes"/>`, and handled by the refill like any
hard start: it splits its section, and each side is partitioned by F (a
remainder just over a line becomes two lines, never one compressed one). The
document can say where a break must be, never where one must not — locks are
also how a user forces a layout F would not pick. A padlock
(`render/lockmarks.ts`) marks each locked break; a click unlocks, and the
joined section is re-partitioned (the layout a reload of the unlocked
document shows).

**One landing for every refill** (2026-10-21). The splicer
(`PageSystemSplicer`, `render/pagesplice.ts`) only ENGRAVES: it closes the
changed run over spanners (drawn and edited), endings and clef relocation,
clips the hunk to the band of mounted pages around the edit, and engraves
those lines in one window (no full-document `loadData`). It places nothing.
`PageAssembler.applyPartition` then lands every refill the same way: it takes
the splicer's systems (or engraves the changed lines on mounted pages one
window each when the splicer refused), re-runs first-fit from one page before
the first affected line, and compares the fit with what each page actually
holds — the systems in its DOM, mounted or parked; only a page with no DOM is
compared by its old pins. A page whose start and end the fit keeps is
refreshed in place (systems swapped, inserted or removed); a page whose
membership changes is rebuilt by moving systems between shells, or becomes a
deferred card when it is not mounted. The refill never carries page starts:
the pins stay provisional (old page starts that are still line starts) until
the fit commits. `verifyRenderedPartition` checks after every refill that each
mounted page holds exactly its pinned lines and logs an error otherwise (it
throws under `HKL_INDEX_CHECK`).

**Only mounted pages are engraved** (2026-10-20). Pagination (first-fit,
below) runs over every line, but a line on an unmounted page whose
membership F changed has no measured height yet: it counts with the height
of the line that held its first measure in the layout the pages were last
fitted for (`PageAssembler.heightOf`, assumed heights kept apart from
measured ones), so the unmounted region keeps its page count and scroll
height. Any page the re-fit rebuilds that is not mounted becomes a deferred
card, engraved from its committed lines when it mounts, after which the fit
re-runs from it (a page boundary may shift by a system then). A line the fit
lands on a mounted page with only an assumed height is engraved before the
page is shown, and the fit re-run from its page.

**Cross-measure render dependencies** — check this list when scoping any edit
(both splicers implement it):

- End-of-line courtesy signatures are drawn on line k but generated by line
  k+1's first measure (the window carries that measure as a stub).
- A measure-initial clef in measure i is drawn at the end of measure i−1
  (`relocateInitialClefs`).
- A clef, key or meter change governs every measure to the next change of
  the same kind on the same staff.
- A spanner with one end in the replaced set pulls its other end into the
  window (one pass, no fixed point); a tie pulls one neighbor; an ending is
  taken whole.

**Vertical placement** (`render/pagefit.ts`), in units of 80 SVG user units
(10 × Verovio's `unit`, constant across zoom presets):

- **Rule v1 (minimum)**: first content top = header bottom + 2 units (5.25
  without a header); between systems `max(below, 6) + G + max(above, 6)`, with
  G = 4, or 8 when the rendered score has one staff (a one-staff document or
  the part view of a one-staff instrument — keyed on the staff set, not per
  system, so hide-empty systems keep the score's spacing). A section header
  reserves a 15-unit band (`SECTION_HEADER_RESERVE`) above its system; its
  8-unit title's baseline sits 11 units in, putting the cap top ~5.7 units
  below the band top and the baseline 4 above the system's content, so the
  numeral reads with the system below it and clears a page header.
  Verovio's stacking is never read.
- **Rule v2 (distribution)**: the gaps between systems and below the last
  equalize at a level L solving `Σ max(gap_k, L) + L = C`, capped at 14 units
  so a sparse page looks sparse. The header gap opens only when the level is
  capped and the bottom gap still exceeds the cap (at most 10 units, never on
  page 1). The footer sits in the bottom margin, so it never affects
  pagination.
- Pagination is judged on v1; only then is the page distributed. Placement is
  non-local within a page, so any change to a page's systems re-places the
  whole page.
- **Staff grid**: `alignStaffRows` spaces a system's staff rows whole device
  pixels apart and `placeSystems` puts each system's first row on the grid,
  applied once as the emitted translate — positions accumulate unsnapped.
  Both run before `measureExtents`, so extents describe what is drawn.

**Pagination** (`PageAssembler`, `render/pageassembly.ts`): first-fit over
the measured extents in the `ExtentsStore` — a page's membership depends only
on the lines before it. A load creates a sized card for every expected page,
builds pages synchronously until the cursor's page closes, then in 60 ms
`MessageChannel` slices. Closing a page places it (v2), reveals it, runs the
page-mount hook and commits its page start. Every edit re-runs first-fit from
one page before the first affected line, against what the pages hold (above):
a page whose first and last line stay is refreshed in place, a page whose
first or last line changed is rebuilt, later pages are renumbered. Add instrument is the one edit
that re-assembles everything. Gate: the suite's `assertPaginationFirstFit` —
no mounted page overflows, none has room for the next page's first system.

**Page furniture**: page 1's title block, pages 2+'s outer-corner page number
and running title (`render/pageheader.ts` constants), all drawn by the shell
from nominal font metrics (no text is measured; `data-hkl-head-bottom` records
the band's bottom); the footer and section titles (`Ctrl+Shift+H`, drawn into
the band placement reserved) are injected by the page-mount hook
(`main.ts`). Injected text is positioned from the page's real column
(`pageFrameOf`), so it follows the page scale. A Setup apply redraws the
headers and re-fits from page 1 without rendering any system.

**Hidden staves** (page view only, `render/hiddenstaves.ts`): a staff is
omitted from a system when every measure on it carries the hide-empty flag
for it (the top staff stays if all would hide). Line windows are rendered
without their hidden staves; a system imported with all staves is re-rendered
alone without them before placement, so heights and pagination see the
reduced system. Navigation skips hidden cells (`isCellRendered`); a cursor
whose own staff vanishes moves to the nearest drawn staff. A hidden staff
comes back through a selection that spans its hidden cells (in page view, or
in scroll view, which always shows every staff) or by entering a note there.

**Multimeasure rests** (`model/multirest.ts`): in a view with exactly one
staff, a run of two or more flagged empty measures renders as one measure
holding `<multiRest num>` — the run's first measure, keeping its ids. Runs
break at every hard boundary and at control events concerning the staff.
`renderUnits(viewStaves)` is the single source of truth: the clone pass takes
its runs, and the cursor, selection, click, range serializer (which snaps to
unit edges), refill and balancer map measures through it.

**Mounting**: every page has a card from the first paint; a closed page
outside the mount window (the viewport ± one viewport, and the cursor's page
± 1) is
**parked** — its SVG detached — and re-attached on mount without rendering.
An `IntersectionObserver` only wakes a pump that mounts one visible page per
frame, nearest the top first, and nothing while the viewport moves fast, so a
scrollbar drag draws its landing page ~120 ms after it stops. The cursor,
scroll-into-view and playback target the active layer's measure.

**Zoom renders nothing**: the inner SVG is identical at every zoom, so
`PageAssembler.rescale` resizes the shells and re-runs post-processing and
placement on built pages (parked pages on mount). Page scale changes the
budget and re-assembles.

**Reference gate** (`HKL_INDEX_CHECK` only): every splice is checked against
an offscreen full render of the same pinned MEI — per-measure x and width,
staff tops against the placement rule, signature glyphs, and a census of glyph
classes per measure and per system (a broken spanner's continuation is drawn
outside every measure). A failure throws.

### View modes, theme, overlays

- **View mode** (`#viewModeSelect`) and **theme** (`#themeSelect`:
  light/dark/transparent) persist in `localStorage`. Switching view restores
  the other mode's stashed DOM when the document, zoom and page scale are
  unchanged; otherwise it engraves fresh, never splicing into the other mode's
  DOM.
- **Theme** repaints in place (`applyThemeToRendered`): dark and transparent
  tag the container and every page wrapper so the shared notation CSS
  recolors ink, and noteheads switch to their light-source color.
  Non-notehead ink uses `--notation-ink`; only the notehead carries lattice
  color. Strokes use `shape-rendering: geometricPrecision`.
- **Content frame**: `renderer.attach(#score)` puts one `div.score-content`
  inside `#score`; every page card / the scroll SVG and the cursor overlay live
  in it. It is the renderer's `container` (DOM root, and the frame `rectForId` /
  `findSigEndXForStaff` measure in — no scroll term), while `#score` is the
  `scroller` (scroll offsets, viewport rects, the mount observer's root, the
  theme tags). Page view centers the frame, not the cards, so a change of
  `#score`'s width (window resize, scrollbar, a capture's viewport) moves cards
  and overlay together. Scroll math converts with `renderer.contentOrigin()`.
- **Cursor overlay**: a fresh `svg#cursorOverlay` per render, filling the
  content frame in CSS. Editing mode draws the voice cursor (`V<n>`) or the layer
  cursor (`EXPR`/`PED`/`TEMPO`); playback mode draws one bar per voice
  (left edge = sounding now; performance mode uses the right edge = just
  played). The anchor resolution (`resolveVoiceCursorAnchor`) and geometry
  (`computeVoiceCursorRect`) are shared with HKL's Composer view. A bar past a
  grace (editing cursor and performance-mode bar alike) scales its offset (not
  its width) by `GRACE_SCALE` (0.5, which centers the bar between the grace's
  ink and its main note — Verovio packs graces too tightly for the full
  offset); each side reads grace-ness from
  its own render (`data-grace`, via `svgAdditionalAttribute` `note@grace` /
  `chord@grace`). The horizontal offsets and the bar widths are pixels at zoom
  100 and scale with the render (`CursorRectQuery.notationScale`: Composer's
  zoom / 100, HKL's frame zoom / 100), so at 50 % a bar past a grace sits 1 px
  out and is 1 px wide, like a staff line there (2 px → 1 px; playback 3 → 1.5).
  Without the width scaling, a 2 px bar cannot fit the 3 px gap Verovio leaves
  between a grace's ink and its main note at 50 %. The vertical padding and the
  overwrite box's stroke stay fixed.
- Plain navigation and clicks move the cursor without re-rendering
  (`onCursorMove`).

### Render cost

Where the time goes on a large document: headless Chromium, 2026-10-09, a
31-page score of 115 systems, measured with whole-document cost probes. Firefox was not
re-measured after these rounds; Gecko charges more per DOM call.

- **Edit**: a one-note edit costs 118–130 ms:
  render of the hunk window 95, splice 55, refill 38, naturals 34, DOM surgery
  15, mutation 11, post passes 10 (the buckets overlap). The first edit after a
  load pays the in-flight assembly once (`finishSync`, ~7 s with the cursor
  deep in the score).
- **Structural edits** (cursor mid-score): page
  break 258 ms, section header 152, mid-piece meter change 172, key change 296,
  insert measure 178, tempo 217, pickup 1.3 s. A meter change at the head
  re-flows every measure up to the next change (785 ms, O(range) by nature);
  adding an instrument is the one full re-assembly (11.8 s).
- **Zoom**: 0.93 s, no Verovio loads, every system node kept.
- **Load** (a full re-assembly, which is also what a page-scale change costs):

| Phase | Time | Calls | Notes |
|---|---|---|---|
| Verovio `renderToSVG` | 1.6 s | 20 windows | ~80 ms per 6-line window; per-system layout dominates |
| Verovio `loadData` | 0.5 s | 20 | parse + setup per window |
| `DOMParser` (window SVG + range MEI) | 0.5 s | 60 | |
| Post passes (`postProcessRendered`) | 0.9 s | 115 systems | text 150, instrument gaps 180, slurs 80, ties 190, barline snap 100 |
| Import + align + measure + fit + close | ~0.4 s | | one layout per system is inherent |
| `model.serializeRangeForRender` | 0.16 s | 20 | |
| Slice gaps (macrotask hops) | ~0.4 s | | was ~2 s with `requestIdleCallback` |
| **Whole document** | **5.1–5.6 s** | | first page 0.17 s (synchronous to the cursor's page) |

DOM calls per load, the ones Gecko charges for: `getBBox` 82 000 (79 ms in
Chromium), `querySelector` / `querySelectorAll` 200 000 (250 ms), `closest`
73 000, `getCTM` 3 400, `getScreenCTM` 684 (97 ms). About 450 forced reflows:
the passes are already batched read-then-write, so a reflow here is mostly the
one layout a freshly imported system must get.

Measured and not worth pulling: the slice scheduler (~0.4 s of gaps; a
macrotask hop is the floor), the forced reflows (~4 per system, each inherent
to a pass boundary), and `serializeRangeForRender` (0.16 s).

Dead ends (don't retry): `display:none` on `#score` to skip layout flushes (it
forces a from-scratch relayout on restore, ~4× worse; lessons.md); chunk
virtualization of scroll view (superseded by one persistent SVG with spot
splices; decisions.md "Scroll view: one persistent SVG…"); Verovio `select`
(measureRange) as a page-view window (a selection's layout re-breaks lines;
lessons.md); naturals from pinned lines or from a justified render,
`svgRemoveXlink`, `getBBox` call-count reduction alone, leader/trailer
removal, and quantizing per-system placement terms or the distribution level
(each measured and recorded in decisions.md / lessons.md, 2026-09-01 to
09-04).

## Control-event layers

Dynamics, hairpins, expressive text, pedal marks and tempo marks are
measure-level siblings of `<staff>` anchored by `@tstamp`/`@tstamp2`, never
note-attached, so they survive deletion of nearby notes (re-barring does not
carry them). A mark at a barline is expressed as beat 1 of the cursor's visual
measure, because Verovio draws a tstamp at that beat's note; tstamps use the
measure's own meter. Slurs, fermatas, trills and octaves are note-attached
(`@startid`); a breath is time-anchored at the end of its note.

- **Layers**: expression (per instrument; dynamics `1..8` / `Shift+1..8`,
  hairpins `<`/`>` as start-then-end), pedal (`Shift+P` down, `Shift+O`
  lift), tempo (score-global, `Ctrl+Shift+T` modal: instant marks with an
  optional shown metronome, gradual rit./accel., "a tempo"), expressive text
  (`Ctrl+Shift+E`, `<dir>` always with an explicit `fontstyle`).
- **Stops** (`cursor/expressionCursor.ts`): one per mark (a hairpin
  contributes its start and its end) plus a placeholder at every note onset
  without a mark; coincident marks are ordered top to bottom as rendered. A
  stop selects exactly its own mark — a placeholder selects nothing — and the
  cursor stays on the same mark across an edit. `Ctrl+←/→` jumps mark to
  mark; Backspace/Delete remove the selected mark only. The layer bar sits
  beside the selected mark's rendered box.
- **Placement**: a mark on the upper staff of a grand staff is
  `@place="between"` and Verovio centers it; anywhere else `below`. Applied on
  entry, import and every load; `Ctrl+↑/↓` sets it explicitly. Everything
  else vertical is `textlayout.ts`.
- **Playback**: a per-tick velocity timeline — the latest dynamic at or before
  an onset (default `mf` from the document's dynamic map), and inside a
  hairpin a linear ramp to the first dynamic within its span, else ±45. Only
  new attacks pick up a ramp. Tempo marks build a piecewise-linear tempo
  timeline (`buildTempoTimeline`) that all playback timing uses. Pedal marks
  travel as `pedalEvents` and HKL defers note-offs while the damper is down.

## Notation features

- **Articulations** (`articulations.ts`), on the note at the cursor:
  staccato/accent/tenuto as `<artic>` children; fermata as a `<staff>`
  sibling on `@startid`; breath as a time-anchored sibling at the end of the
  note. Playback: staccato halves, tenuto holds full value, fermata ×1.5,
  breath shortens, accent adds velocity. Also: `P` parenthesized cautionary
  accidental, `H` hide rest, `/` beam break, `L` / `Shift+L` stem / slur
  direction.
- **Grace notes**: `@grace` on the `<note>`/`<chord>` itself — `acc`
  (appoggiatura) or `unacc` (acciaccatura, slashed) — never `<graceGrp>`
  (Verovio slashes from the note's own `@grace`, and a wrapper would be no
  cursor stop). `@dur` is the written value: `writtenTicks` reads it,
  `realTicks` is 0, so a grace takes no bar time and sits at its main note's
  tick (the next non-grace child of its layer). `G`
  (`toggleGraceOnCurrent`) toggles the note at the cursor: to a grace (its tie
  state goes — a grace is a tie barrier in `tieEventSequence`), or back, as an
  insertion of its written value through the planner (the element itself kept
  when it lands in one piece). Refused on rests, tuplet notes, tremolos and
  trilled or harmonic notes. `Shift+G` toggles the slash; on a normal note it
  is `G` then the slash (one undo step, refused where `G` is). A new note is always
  normal; entered right after a grace it becomes that grace's main note. On a
  grace: `.` cycles dots with no fit test, overwrite keeps it a grace, and
  `=`, trills and harmonics are refused. Stems are Verovio's (no forced
  direction; `L` flips a grace beam as a whole). A grace with no note after it
  in its bar is legal (mid-entry); it renders as Verovio draws it and plays
  against whatever comes next in the voice.
- **Slurs** (`slurs.ts`, `Ctrl+L` twice): `<slur @startid @endid>` between two
  slots. `Ctrl+L` deletes a slur only where the cursor bisects it (an interior
  slot) or from its first slot with nothing pending; on its last slot it starts
  a new slur, and with a slur pending it closes it there — so one slot can end
  a slur and begin the next (`input.ts` `slurContactAt`); closing onto an
  existing slur's two slots is refused. Slurs whose endpoint
  disappeared are pruned with the ties. Playback (HKL's `computeLegatoPlan`): an
  overlapping release on instruments that replay on transpose, a glide
  handoff on sustained ones, an overlap when the pedal is down.
- **Structure**: repeats `{`/`}`, endings `Ctrl+E` (a 1st ending on a
  measure ending in `}`, a 2nd on the measure after one; next to an existing
  ending it extends it; anywhere else refused with a status), double bar `]`
  (refused on the last measure, which is locked to `@right="end"`), insert
  measure `M` (at the next barline after the cursor, or at the cursor when it
  sits on one), ottava
  `Ctrl+8` (each octave doubles or halves the sounding pitch: `shiftOctave` on
  the note's record; the stored record and `oct` stay the written pitch, and
  playback and performance acceptance shift each note of the staff whose onset
  tick lies in `[data-hkl-t0, data-hkl-t1)`), trill/tremolo `Ctrl+R` (a tremolo
  occupies one wrapped note's value; playback alternates), page break
  `Ctrl+B`, section header `Ctrl+Shift+H` (measure numbering restarts).
  Playback expands repeats and endings (`expandPlayOrder`).
- **Instruments**: single-part view (`viewInstrSelect`) renders one
  instrument's staves; it is owned and balanced like the full score (its own
  partition and widths) and exported to PDF as that part. "pizz."/"arco" text
  switches playback to a pizzicato sample set. `Alt+H` marks a string
  harmonic (diamond head; sounds at the harmonic's pitch, an exact multiple of
  the reference note's or the diamond's record; which harmonic it is comes
  from the two notes' nominal MIDI notes, 5 semitones or 4, so it does not
  depend on a layout or on which comma variant was written:
  `harmonicSoundingRecord`). *Ignore color* drops notehead color on the render
  clone.
- **A score has no layout**: a note is its record (Document model →
  Identity), so no property of a score is a tuning mode, a mapping, a banding
  or a home band, and nothing retunes a score. Setup offers none of them.
  Every reader takes the record: spelling and MIDI note (`data-fifth`, `pname`,
  `oct`), the accidental and HEJI passes (the comma count is the record's
  distance from the Pythagorean note of its spelling), harmonics, an ottava's
  shift, playback and the performance matcher. A layout enters in three places
  only: HKL's, when a key is held (the record and the state arrive made); the
  layout state a note names, which sync reads and nothing else does; and the
  legacy migration, once. Notes from any number of layouts, a layout-builder
  custom one included, sit in one score, and a paste carries records and their
  layout states into whatever score it lands in (`carryLayoutStates` /
  `adoptLayoutStates`, `@hkl/notation/layout-table`). MusicXML import makes
  Equal notes (the MIDI note of the spelling, no state); an HKL transcription
  writes each note's record under the recording's layout and names that layout
  (mode, mapping, banding; a take records no ref and no alignment) as its
  state.
- **`notation/retune.ts` is unreachable**, and kept on purpose (Max,
  2026-12-03): it relocates lattice cells from one layout to another by the
  shared pitch search (`convertNote`, docs/architecture.md → Note conversion),
  which a loaded score no longer has. A later conversion (an Equal score to
  just intonation) would start from it; its header says how.
- **Color** is baked on the note (`@color` ink, `data-light-color`) and is a
  cache of one function of the record, its pitch and the orientation of the
  layout it came from (`recordInkHex` / `recordLightHex`,
  `@hkl/shared/keycolor.js`). `model.recolorNotes()` rewrites it on load
  (`replaceDocument`), so a file written under an earlier color rule opens in
  the current one. A note whose `@color` isn't a lattice ink (an import's
  black) keeps it.
- **Comma adjustment** (`Alt+→` raises, `Alt+←` lowers; `notation/scTranspose.ts`):
  the selected note's record is multiplied by 81/80 or 80/81 (`shiftComma`).
  The spelling stays; the arrow and the color follow from the new record.
  Nothing bounds it: no layout takes part, so it can make a pitch no layout
  has a key for. An Equal note has no comma and is refused with a status
  message.
- **Syntonic / Polysyntonic**: the home band is HKL's (the band of its home
  ref) and reaches a score only through the pitch a key sounded when it was
  entered, and through the `ref` of that note's layout state. The same key
  entered from two homes is two notes a comma apart, each with its own arrow
  and color, in one score. A key signature changes no note (`setKeySigAt`
  writes the signature and nothing else) and sends HKL nothing. Until
  2026-12-03 a key signature set the home band of the measures it governed
  and HKL's home ref with it; that survives only in the legacy migration.

## Playback and performance

`buildPlayback(model, startMs)` (`render/playback.ts`) produces per-voice
events: tie chains coalesce, trills and tremolos expand into alternations,
visible rests emit silent events (so the playback bars step through them),
repeats expand, and events before the start are dropped. Playback starts at
the cursor; each `playback-position` moves that voice's bar (overlay only);
the end restores the editing cursor. The transport sends `playbackRun`'s
notes and pedals together, shifted by one lead-in (below).

**Grace timing.** Every grace is its own event, in order, before its main
note's attack. A run splits at its last slashed grace: those up to it play
before the beat, the rest on it (any other split would reorder the run).
On the beat (acc), the written values take at most half the main note, which
starts that much later (its end unchanged). Before the beat (unacc), they take
at most half the way back to the previous attack in the voice — onset to
onset, after that attack's own delay — and this voice's notes still sounding
there are cut, since HKL keys voices by pitch and an overlapping same-pitch
release would end the grace. Over a cap, the values scale together. Context
(velocity, 8va, pizz.) is read at the main note's tick. A before-the-beat
grace whose main note is at or after the start point is kept and opens a
**lead-in** (everything, pedals included, shifts later by it) — at the start
of the score too. The cap uses written order, not repeat-played order.

**Performance mode** (`render/performance.ts`) is input-driven playback for
filming a performance: the player plays the part on the Lumatone and each
voice's bar advances as its notes are struck (one instrument only; no audio is
sent).

- A step is a voice's set of notes attacking at one onset (tied-in notes are
  absent). Identity is the note record (`recordsMatch`,
  `@hkl/shared/record.js`; Max, 2026-12-03): a strike matches an expected just
  note when their vectors are equal and their layouts' orientations are equal,
  which makes their colors equal by construction (color is never compared);
  it matches an expected Equal note when their MIDI notes are equal, whatever
  the orientation; a just note and an Equal note never match. No layout takes
  part: the strike may come from any layout that has the pitch, on any key of
  it that sounds the pitch.
- A voice advances only when its whole step is struck; voices advance
  independently; an unmatched strike changes nothing. When several voices
  would take a strike, only those at the earliest onset do.
- Voices are listened to only in the current measure (that of the earliest
  pending step); a voice's bar shows only where it has content.
- Every grace is its own step. A before-the-beat grace belongs to its main
  note's measure but sounds during the previous one, so a pending grace is
  listened to from the occurrence it sounds in through its own, and counts as
  its own for the current measure — either bar alone would ignore a correct
  strike (decisions.md 2026-10-27). Its duplicate-key pitch uses its own
  measure's anchor.
- A trill or tremolo is one step satisfied by any of its notes; when the next
  step's notes all belong to the ornament, its advance waits for the first
  strike outside them (the bar lags rather than runs ahead).
- The bar trails the player (right edge of the step just played). Each
  voice's bar only advances, except at a repeat; the voices advance in the
  order they are struck, so HKL's frame and the overlay, which follow the
  bar that moved last, hold the view rather than scroll back for a step whose
  note is in view (hkl.md → Composer view). Reaching the end does not exit.
- **Restart from HKL** (`restart-performance`, sent by a Lumatone pedal in its
  Perform role; hkl.md → Pedal roles): `if (performanceActive)
  stopPerformance(…); startPerformance();`, the Perform button's two paths in
  a row. So it stops clock playback first, always starts from the top of the
  score, starts a performance when none is running, and refuses a
  multi-instrument or empty score with the button's status message. Composer's
  own window scrolls to the editing cursor (the stop's scroll; intended, Max,
  2026-12-03); HKL's frame goes to the top.
- **Invariant**: the take is performed correctly and in order, and a deviation
  halts the follow by design. No recovery, resync or tolerance
  (decisions.md "Performance mode halts on deviation, by design").

### Sync

HKL's layout follows a score in exactly two ways, both the layout state stored
on one note (`layoutStateOfNote`, `@hkl/notation/layout-table`), sent as
`score-layout` and applied by HKL's `applyLayoutState` (hkl.md → Composer
group). Nothing else in a score moves HKL's layout: not the cursor, not
playback, not a key signature.

- **On load** (`reason: 'load'`; `applyLoadedDocument` → `sendScoreLayout`,
  and once when HKL connects to a Composer that has a score open, `hkl-hello`
  on a fresh connection): the state of the score's first note, the note of the lowest voice number at
  the first moment that has any note (`firstNoteLayout`; Max, 2026-12-03).
  HKL applies it only while its *Sync automatically* checkbox is on. Not sent
  when the score has no note or that note has no state (an import's Equal
  note), so such a load leaves HKL as it is, silently.
- **Sync layout** (`reason: 'sync'`): HKL's button sends
  `request-cursor-layout`; Composer answers with the state of the note before
  the cursor, else the first after it (`noteNearCursor`), or `null` when
  there is none or it has no state, which HKL reports in its info line. The
  checkbox does not gate it.

A state applies whatever it holds: mode, mapping and banding always, alignment
and home ref when the note has them (a transcribed note has neither). Turning
*Sync automatically* on applies nothing by itself; the next load does.

## Files and export

- **`.hkc`**: the MEI document (`save.ts` `hkcBlob` / `loadHkcFromFile`).
  Loading replaces the model, unbinds the file, clears history and forces a
  full render.
- **Where files go** (`files.ts`): with the overlay host's local file bridge
  up ([overlay.md](overlay.md)), Open and Import use native dialogs and Save
  writes in place (`write` conditioned on the file's mtime; a conflict asks
  before overwriting); a MusicXML import binds to its folder and saves a new
  `.hkc` beside it (numbered if the name is taken), never over the source. Without a host: file
  input and downloads named from the title. The binding is app state, never
  MEI. Exports always go through the save dialog, before rendering. One file
  operation at a time. A new score's first Save suggests `<title>.hkc` in the
  folder last used; Export suggests the score's own folder and name; the
  toolbar shows the bound file (full path on hover).
- **MusicXML import** (`importMusicXml.ts`) brings in notes, chords, multiple
  voices and instruments, tuplets, ties, slurs, graces, articulations,
  dynamics, hairpins, every tempo marking (verbal, metronome, and Finale's
  hidden playback tempi) and key / meter / clef changes (one `<clef>` per change, in the first content layer with an event boundary at its tick). It reads Finale's encoding of hidden
  staves and multimeasure rests into the empty-cell flags, breath marks, and
  parenthesized accidentals; it spells pitches onto lattice cells
  (`coord-spelling.ts`) and turns `<rest measure="yes">` into an empty layer.
  A file's bytes are decoded by `xmlText.ts` `decodeXmlText` (byte-order mark,
  then UTF-16's null-byte pattern, then the declared encoding; the host bridge
  decodes `/fs/read` with a twin in `fs-bridge.mjs`), so UTF-16 and single-byte
  encodings import. A part holding any `<unpitched>` note is dropped whole
  before anything reads it — Composer cannot write unpitched notes — and the
  status line names it; a score of nothing but such parts fails to import.
  Invisible playback notes (`<note print-object="no">`, e.g. Finale's
  realization of a timpani roll — Composer owns tremolo playback) are dropped
  in `buildEvents`: an invisible onset becomes hidden time, merged and emitted
  like a voiced `<forward>`, so every later note keeps its beat; an invisible
  chord member vanishes; a visible member of a chord with an invisible head
  takes its place. Slurs pair per part in source document order (`pairSlurs`):
  a note's stop before its start (a note may end slur N and begin the next
  slur N), a stop with no open start waiting for a start in its measure that
  is no later in time (a slur written end-first across voices), every pair
  oriented forward in time. A `<grace>` imports as a grace — `slash="yes"`
  as `unacc`, except in a beamed group (slashed groups import as `acc`) — with
  no ties, trills, tremolos or tuplet role; source grace-beam breaks become
  `@hkl-beam-break` markers, and graces are transparent to the regular beam
  diff.
- **MusicXML export** (`exportMusicXml`): one `<part>` per instrument, voices
  separated by `<backup>`, divisions 16 or its LCM with tuplet numbers,
  color on noteheads, every tempo written into every part (`<sound tempo>`
  always, `<metronome>` where shown), directions interleaved into the note
  stream, slur numbers assigned in document order, pickups `implicit`, ottava
  pitches written as sounding, breaks as `<print>`, graces as `<grace/>` /
  `<grace slash="yes"/>` with no `<duration>` (a grace beam keeps its own beam
  roles inside the regular beam that spans it). Also carried: beams and
  stems, breath marks, string harmonics, pedal, mid-piece key / meter / clef
  changes (cut and common time keep their symbol), voltas and double bars,
  hidden-staff ranges and multimeasure rests, instrument abbreviations. Not exported: section
  titles, HEJI commas, parenthesized accidentals; `<space>` comes back as a
  hidden rest. Parity census and probes: decisions.md "MusicXML export
  parity: the sonata census".
- **PDF** (`renderPdf`): the page view, page for page. Every page is mounted
  (`mountAllPages`), cloned synchronously, normalized for print (light theme,
  black non-notehead ink, hidden rests removed, computed stroke and text
  styles inlined — svg-to-pdfkit reads no stylesheets) and drawn with PDFKit
  with the embedded `BravuraText.otf`, so HEJI survives. Paper is US Letter;
  scroll view switches to page view for the export. Residual: `Times` text
  widths differ slightly from the screen.

## Setup and help

**Setup** (`setupDialog.ts`) edits title, subtitle, composer, footer, HEJI,
ignore color, page size, the dynamic map,
gradual-tempo percentages and instruments, applied as one undo entry. Buttons
open the signature modal and the tempo modal at measure 1 and run *Fill
incomplete measures*. The modals share `ui/textEntryModal.ts` (Enter submits
except on a focused button).

**Help** (`helpDialog.ts`) renders `KEYBINDINGS` from `keybindings.ts` —
documentation, not a dispatch table: change both together.

## Known limits

- Held notes don't follow a hairpin; only new attacks pick up its level.
- Nested tuplets and tuplets across barlines are not supported.
- Scroll view wraps past roughly 500 bars at 100 %.
- A selection's rects are per system, unconnected across a system break.
- Pizzicato sample sets beyond viola need their `.hki` and an entry in HKL's
  variant map.

## Testing

- **`test/composer-test/`** — the fixture suite (README there). For a scoped
  change: `pnpm test:composer:affected` (fixtures that execute the changed
  lines, plus the fast tier); for a broad one: `pnpm test:composer`. Every
  bug fix lands with a fixture.
- **`test/composer-inspect/inspect.mjs`** — evaluate an expression or take a
  screenshot in a headless page.
- **`HKL_INDEX_CHECK=1`** turns on the in-app verifiers: navigation index,
  scoped ties and dirty ranges, multirest unit edges, and the page-splice
  reference gate.
