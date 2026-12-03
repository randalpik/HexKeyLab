// Composer MEI model. In-memory MEI 5 DOM with mutation operations for
// keyboard-driven step entry. Serializes to a string for Verovio's loadData().
//
// Structure:
//   1 mdiv / 1 score / 1 section
//   <scoreDef> carries key.sig, meter.count, meter.unit
//   <section> contains a flat ordered list of <measure> elements
//   The head <scoreDef>'s root <staffGrp> declares the instruments (see the
//   instrument table, instrumentTable()): the default doc is one implicit
//   2-staff "Piano" instrument; multi-instrument docs nest one <staffGrp> per
//   instrument (each 1–2 staves, 2 layers per staff). Each <measure> carries a
//   <staff> for every staff @n, each with its <layer>s.
//   A flat voice index maps to (instrument, staff, layer) via the table. For
//   the default piano: v1→s1l1, v2→s1l2, v3→s2l1, v4→s2l2.
//   Per voice, per measure: an ordered list of <chord>, <note>, or <rest>
//   elements as immediate children of the layer.
//
// The "linear cursor" abstraction (per voice) indexes into the concatenation
// of all (measure × layer-children) so callers never see measure boundaries.
// Inserts overflowing a measure are split via `decomposeTicks` and connected
// with `@tie` so notation stays representable.
//
// Each <note> carries its note record and spelling as data-* attributes
// (@hkl/notation/note-record.js): what the key it was entered from sounded,
// whatever layout that was. Nothing about a note is read from a lattice cell,
// and the score pins no layout. MEI ignores unknown attributes.

import { regroupBeams, readTimeSig, measureTimeSigs, type TimeSigInfo } from '../notation/beams.js';
import { settleRestLocations } from '../notation/restlayout.js';
import { projectStaffClefs, staffClefs, lastStaffClef, layerTimeline } from '../notation/staffclefs.js';
import { normalizeClefSeats, clefMomentOf } from './clef-seats.js';
import { fillEmptyMeasureRests } from '../notation/measurerests.js';
import { duplicateTempiAcrossParts, settleFermataSides } from '../notation/parts.js';
import { applySectionRestarts } from '../notation/sectionRestart.js';
import { settleSlurSides } from '../notation/slurSides.js';
import { unifySlurStems } from '../notation/slurStems.js';
import { separateSameMomentMarks } from '../notation/unstack.js';
import { decomposeBeatAlignedRests } from './restfill.js';
import { computeAccidentalDisplay, keySigToTonic } from '../notation/accidentals.js';
import { findTonicCoord } from '@hkl/shared/tonic.js';
import { alterFromCount, alterFromToken, tokenFromAlter, getNoteAlter } from '@hkl/notation/accidentals.js';
import {
  el,
  newId,
  MEI_NS,
  XML_NS,
  emptyMeiDoc as buildSkeletonDoc,
  noteSpecOfSpelling,
  type Duration,
  type Dots,
} from '@hkl/notation/mei-build.js';
import { ensureExpressionDefaults, takeLegacyLayout, getHejiEnabled, setHejiEnabled, getIgnoreColor, setIgnoreColor, getPageScale, setPageScale, HKL_NS, type Moment } from '../expressions.js';
import { toggleArticulation, toggleTrill, type ArticKind } from '../articulations.js';
import { transformDocForHeji } from '@hkl/notation/heji-render.js';
import { anchorOf, readsAnchor } from '@hkl/shared/freq.js';
import { recordInkHex, recordLightHex } from '@hkl/shared/keycolor.js';
import { recordAt, pitchKey } from '@hkl/shared/record.js';
import { noteName, fifthIndex } from '@hkl/shared/notes.js';
import type { LayoutState } from '@hkl/shared/layout-state.js';
import { noteRecord, setNoteRecord, FIFTH_ATTR, LAYOUT_ATTR, PITCH_ATTR, TRILL_PITCH_ATTR, noteIdentity, identityOf, noteMidi } from '@hkl/notation/note-record.js';
import { internLayoutState, pruneLayoutTable } from '@hkl/notation/layout-table.js';
import { sanctionedLightForInk } from '@hkl/shared/colors.js';
import { realTicks, writtenTicks, decomposeTicks, isGrace, fracCmp, FRAC_ZERO, type Frac } from './ticks.js';
export { decomposeTicks };
import {
  buildChordElement,
  buildNoteElement,
  buildRestElement,
  buildTupletPlaceholder,
  regenTupletPlaceholders,
  extractNoteElements,
  extractResolvedFromElement,
  elementHasTieInitial,
  elementHasTieTerminal,
  type ScoreNote,
} from './note-elements.js';
export type { ScoreNote };
import { isPlaceholder, normalizePlaceholders } from './placeholders.js';
import { clefSlotAt, sameClefSlot, type ClefSlot } from './clef-slot.js';
import {
  flatChildren as flatChildrenImpl,
  layerIsFull,
  shouldEmitWrapper,
  layerStops,
  tupletNavStops,
  locateCursor,
  locationForAnchor,
  measureStopCount,
  locateFlatElement,
  type CursorLocation,
} from './cursor-location.js';
import { buildVoiceIndex, type VoiceIndex } from './voice-index.js';
import { normalizeTies, setTieFlag, clearTieFlag, clearTieState } from './ties.js';
import {
  isCursorInTuplet as isCursorInTupletImpl,
  cursorTupletRemainingWrittenTicks as cursorTupletRemainingWrittenTicksImpl,
  canInsertHere as canInsertHereImpl,
  createTupletAtCursor as createTupletAtCursorImpl,
  resolveTupletTarget,
} from './tuplet-ops.js';
import {
  planInsert,
  insertWithSplit,
  insertAt,
} from './insertion-plan.js';
import {
  clearBeatRange as clearBeatRangeImpl,
  clearMeasureRange as clearMeasureRangeImpl,
  moveFullMeasuresToSiblingVoice as moveFullMeasuresToSiblingVoiceImpl,
  type VoiceMoveResult,
} from './measure-ops.js';
import {
  emptyCellsIn as emptyCellsInImpl,
  cellIsEmpty as cellIsEmptyImpl,
  cellHasFlag as cellHasFlagImpl,
  toggleEmptyFlagOnCells,
  type Cell,
  type EmptyFlag,
  type FlagToggleResult,
} from './empty-flags.js';
import { collapsibleRuns, collapseMultiRests, identityUnits, RenderUnitIndex } from './multirest.js';

/* ── public types ────────────────────────────────────────────────────────── */

/** A flat voice index, 1-based. For the default single-piano doc the range is
 *  1..4 (the historic v1→s1l1 … v4→s2l2 grand-staff mapping); with multiple
 *  instruments it extends to `totalVoices()`. The voice→(instrument, staff,
 *  layer) mapping is owned by the instrument table — never recompute it from a
 *  `voice<=2?1:2` ternary; route through `staffForVoice`/`layerForVoice`. */
export type Voice = number;

/** Inline clef attributes (MEI @shape / @line / @dis / @dis.place). */
export interface ClefSpec { shape: string; line: string; dis: string | null; disPlace: string | null }
/** What a clef write/remove did — or why it was refused (see clef-slot.ts). */
export type ClefOutcome = 'inserted' | 'replaced' | 'removed' | 'noop' | 'pastEnd' | 'inTuplet';
export type ClefRangeResult =
  | { ok: true; start: ClefOutcome; end: ClefOutcome | null }
  | { ok: false; endpoint: 'start' | 'end'; reason: 'pastEnd' | 'inTuplet' };
function sameClefSpec(a: ClefSpec, b: ClefSpec): boolean {
  return a.shape === b.shape && a.line === b.line
    && (a.dis ?? '') === (b.dis ?? '') && (a.disPlace ?? '') === (b.disPlace ?? '');
}
/* Duration / Dots / el / newId / MEI_NS now live in @hkl/notation/mei-build
   (single source of truth for the .hkc dialect). Re-exported here so the many
   Composer modules that import them from './index.js' stay zero-touch. */
export { el, newId, MEI_NS };
export type { Duration, Dots };

/** One instrument in the score: a (possibly nested) `<staffGrp>` owning 1–2
 *  staves, 2 layers each. `instrumentTable()` derives these from the head
 *  `<scoreDef>`'s root staffGrp and maps the flat voice index onto
 *  (instrument, staff, layer). The historic single-piano doc is one implicit
 *  2-staff instrument. See docs/architecture/composer.md "MEI model". */
export interface InstrumentEntry {
  /** 0-based position in the score. */
  index: number;
  /** The instrument's name from `<label>`, else a default ("Piano" for index 0).
   *  This is the sole instrument identity: HKL resolves it against its live
   *  instrument dropdown (case-sensitive, "Piano" fallback) to pick the timbre. */
  name: string;
  /** The owning `<staffGrp>` (the root staffGrp for the implicit single instrument). */
  staffGrp: Element;
  /** Global `<staff>` @n of this instrument's staves, in order (length 1 or 2). */
  staffNs: number[];
  /** Flat voice index (1-based) of this instrument's first voice. */
  voiceBase: number;
  /** Number of voices: 2 (single-staff) or 4 (grand staff). */
  voiceCount: number;
}

export interface ChordInput {
  notes: ReadonlyArray<ScoreNote>;
  duration: Duration;
  dots?: Dots;
}

export interface RestInput {
  duration: Duration;
  dots?: Dots;
}

/** Meter-symbol display: `null` = plain numeral, `'common'` = C (4/4),
 *  `'cut'` = ¢ (2/2). Rendered by Verovio via `meter.sym`; the tick budget
 *  still comes from count/unit (common=64t, cut=64t), so symbols never affect
 *  measure capacity. */
export type MeterSym = 'common' | 'cut' | null;

/** Optional extras carried alongside a meter (count, unit): the display symbol
 *  and an additive beat-group pattern (e.g. `[2,2,3]` for a 7/8 grouped 2+2+3).
 *  Beat groups are beaming-only — `meter.count` stays the sum so the displayed
 *  numeral is unchanged. Both ride the `<scoreDef>` (head or in-section). */
export interface MeterOpts {
  sym?: MeterSym;
  beatGroups?: number[] | null;
}

/** A fully-resolved meter descriptor at a measure. */
export interface MeterInfo {
  count: number;
  unit: number;
  sym: MeterSym;
  beatGroups: number[] | null;
}

const BEAT_GROUPS_ATTR = 'beat-groups';

/** Parse a `"2+2+3"` beat-group string into `[2,2,3]`. Returns null for
 *  empty/malformed input (any non-positive-integer token rejects the whole). */
export function parseBeatGroups(s: string | null | undefined): number[] | null {
  if (!s) return null;
  const parts = s.split('+').map((t) => t.trim());
  const out: number[] = [];
  for (const p of parts) {
    if (!/^\d+$/.test(p)) return null;
    const n = parseInt(p, 10);
    if (n <= 0) return null;
    out.push(n);
  }
  return out.length > 0 ? out : null;
}

/** Serialize `[2,2,3]` → `"2+2+3"`; null/empty → null (clear the attr). */
export function formatBeatGroups(g: number[] | null | undefined): string | null {
  if (!g || g.length === 0) return null;
  return g.join('+');
}

const PICKUP_TICKS_ATTR = 'pickup-ticks';

/** Ticks in an eighth note. The tick grid is 64 = a whole note, so a beat is
 *  `64 / unit` ticks and an eighth is always 8 of them regardless of meter.
 *  A pickup's LENGTH IS COUNTED IN EIGHTHS (Max, 2026-09-17): the old field
 *  counted denominator beats, which cannot express a half-beat anacrusis in
 *  4/4 (the commonest kind there is) and could not express one at ALL in 2/2,
 *  where the only sub-bar beat is a half note. Eighths cover every case those
 *  did plus every half-beat one, at the cost of typing a larger number. The
 *  STORAGE is unchanged — `hkl:pickup-ticks` was always absolute ticks — so
 *  documents written before this read back identically. */
const EIGHTH_TICKS = 8;

/** Read an explicit reduced tick budget (`hkl:pickup-ticks`) off a measure, or
 *  null when the measure uses its meter's full budget. */
function readPickupTicks(measure: Element): number | null {
  const v = measure.getAttributeNS(HKL_NS, PICKUP_TICKS_ATTR);
  if (!v) return null;
  const n = parseInt(v, 10);
  return isFinite(n) && n > 0 ? n : null;
}

/** Read `meter.sym` off a scoreDef element, normalized to MeterSym. */
function readMeterSym(sd: Element | null): MeterSym {
  const v = sd?.getAttribute('meter.sym');
  return v === 'common' || v === 'cut' ? v : null;
}

/** Read the `hkl:beat-groups` attr off a scoreDef element. */
function readBeatGroups(sd: Element | null): number[] | null {
  return parseBeatGroups(sd?.getAttributeNS(HKL_NS, BEAT_GROUPS_ATTR) ?? null);
}

/** Write/clear `meter.sym` + `hkl:beat-groups` on a scoreDef from MeterOpts.
 *  Only mutates an attr when the corresponding opt key is PRESENT (undefined
 *  leaves it untouched; null/falsy clears). */
function applyMeterOpts(sd: Element, opts: MeterOpts | undefined): void {
  if (!opts) return;
  if ('sym' in opts) {
    if (opts.sym === 'common' || opts.sym === 'cut') sd.setAttribute('meter.sym', opts.sym);
    else sd.removeAttribute('meter.sym');
  }
  if ('beatGroups' in opts) {
    const s = formatBeatGroups(opts.beatGroups);
    if (s) sd.setAttributeNS(HKL_NS, 'hkl:' + BEAT_GROUPS_ATTR, s);
    else sd.removeAttributeNS(HKL_NS, BEAT_GROUPS_ATTR);
  }
}

/** Deep-equal for beat-group arrays (null-safe). */
function beatGroupsEqual(a: number[] | null, b: number[] | null): boolean {
  if (a === null || b === null) return a === b;
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

export type CurrentRef = { index: number; id: string; elem: Element } | null;

/** A single placement emitted by `planInsert`. `inserted` actions describe
 *  pieces of the newly-typed note (split into chunks on bar lines, with
 *  ties wired during apply); `reuse` actions describe existing post-cursor
 *  elements that move wholesale (the element keeps its identity, attrs,
 *  and any pre-existing ties). */
export interface SetupDefaults {
  title?: string;
  composer?: string;
  keySig?: string;           /* "0" | "1s".."7s" | "1f".."7f" */
  meterCount?: number;
  meterUnit?: number;
  tempoBpm?: number;
  tempoUnit?: '1' | '2' | '4' | '8';
  tempoDots?: 0 | 1;
  tempoText?: string;
}

/* ── XML namespace + utilities ───────────────────────────────────────────── */

/** Custom attribute marking an element inside a <tuplet> that represents
 *  unfilled written-ticks (the "fill anchor" chain). Distinct from the
 *  measure-level PLACEHOLDER_ATTR — these live as direct children of
 *  <tuplet>, never of <layer>. Concretely the element is
 *  `<rest visible="false">` (Verovio reserves layout width AND draws the
 *  tuplet bracket over it, while suppressing the rest glyph). */
export const TUPLET_PLACEHOLDER_ATTR = 'data-tuplet-placeholder';

/** Element-name-agnostic tuplet-placeholder predicate. Matches the canonical
 *  `<rest visible="false" data-tuplet-placeholder="true">` form as well as
 *  any legacy `<space data-tuplet-placeholder="true">` that might survive
 *  in older docs. */
export function isTupletPlaceholder(el: Element): boolean {
  return el.getAttribute(TUPLET_PLACEHOLDER_ATTR) === 'true';
}

/* ── tick math ──────────────────────────────────────────────────────────── */

/* Tolerance for tstamp-equality comparisons in tick math (used by
   measureBoundaryCursors). 1e-6 is the same tolerance selection.ts uses. */
const TICK_EPS = 1e-6;

export function ticksOf(dur: Duration, dots: Dots = 0): number {
  const denom = parseInt(dur, 10);
  const base = 64 / denom;
  if (dots === 1) return base * 1.5;
  if (dots === 2) return base * 1.75;
  return base;
}

/** Element duration in 64th-note ticks (real / sounding ticks). Tuplet-aware:
 *  for a <tuplet> wrapper this returns the total real span (sum of children's
 *  written ticks scaled by numbase/num); for an element inside a tuplet, this
 *  returns its scaled (real) duration. Atomic non-tuplet elements get plain
 *  writtenTicks. See src/composer/ticks.ts for the shared implementation. */
function elementDurationTicks(el: Element): number {
  return realTicks(el);
}

/* ── initial empty document ─────────────────────────────────────────────── */

/* Composer's SetupDefaults is structurally a superset of the shared
   ScoreSkeletonSetup, so it passes straight through to the shared builder. */
function emptyMeiDoc(setup: SetupDefaults = {}): Document {
  return buildSkeletonDoc(setup);
}

/* ── model class ─────────────────────────────────────────────────────────── */

/* When set (e.g. by the test runner), every freshly-built VoiceIndex is
   verified against the original per-query computations — a missed cache
   invalidation or a build divergence fails a test, not Max's session. Off in
   production (zero overhead). Read at call time so a running page can toggle
   `globalThis.__HKL_INDEX_CHECK = true` and have it take effect immediately. */
/** MEI control events: they live at MEASURE level (a slur is
 *  `<measure><slur/></measure>`, not a layer child) and contribute NO ticks, so
 *  adding, removing or editing one cannot change any layer's tick budget or
 *  content sum. This matters because `normalizeTies` prunes dangling slurs and
 *  articulation controls on EVERY edit, and `setBarlines` rewrites measure
 *  barline attributes — all outside any `<layer>`. Without this list the
 *  scoped placeholder normalization escalated to "every layer in the document"
 *  on essentially every edit, which is most of what it exists to avoid. */
export const CONTROL_EVENT_NAMES = new Set([
  'slur', 'tie', 'hairpin', 'dynam', 'dir', 'tempo', 'fermata', 'trill',
  'octave', 'lv', 'phrase', 'gliss', 'bracketSpan', 'pedal', 'artic', 'breath',
  'harm', 'mordent', 'turn', 'arpeg', 'beamSpan', 'reh', 'caesura',
]);
/** `<measure>` attributes that cannot affect a layer's tick budget. Kept
 *  DELIBERATELY narrow — anything not listed escalates to the full pass. */
const BUDGET_SAFE_MEASURE_ATTRS = new Set(['right', 'left']);

/** Can this mutation, which landed OUTSIDE any `<layer>`, be ignored by the
 *  scoped placeholder normalization? Only for the provably tick-neutral cases;
 *  everything else (a measure added or removed, a `<scoreDef>` meter change, a
 *  new `<staff>`/`<layer>`, an unrecognized measure attribute) must force the
 *  full pass, because it can move some layer's budget. Verified empirically by
 *  the HKL_INDEX_CHECK gate in `normalizePlaceholdersAll`: after the scoped
 *  pass, a full pass must find nothing left to rebuild. */
function cannotChangeLayerBudget(r: MutationRecord, target: Element | null): boolean {
  if (!target) return false;
  /* Attributes or text on a control event itself. */
  if (CONTROL_EVENT_NAMES.has(target.localName)) return true;
  if (r.type === 'attributes') {
    /* Empty-cell flags live as data-hkl-* attributes on <staff> (empty-flags.ts)
       and never move a tick budget. */
    if (target.localName === 'staff') return (r.attributeName ?? '').startsWith('data-hkl-');
    return target.localName === 'measure'
      && BUDGET_SAFE_MEASURE_ATTRS.has(r.attributeName ?? '');
  }
  if (r.type === 'childList') {
    /* Control events being added to / removed from a measure. */
    if (target.localName !== 'measure') return false;
    const touched = [...Array.from(r.addedNodes), ...Array.from(r.removedNodes)];
    return touched.length > 0 && touched.every(
      (n) => n.nodeType === 1 && CONTROL_EVENT_NAMES.has((n as Element).localName));
  }
  return false;
}

function indexCheckEnabled(): boolean {
  return typeof globalThis !== 'undefined' &&
    (globalThis as { __HKL_INDEX_CHECK?: boolean }).__HKL_INDEX_CHECK === true;
}

/** requestIdleCallback with a setTimeout fallback (for the lazy snapshot; the
 *  timeout bounds how long a snapshot can stay unserialized even when the tab
 *  never goes idle). */
function scheduleIdleSnapshot(fn: () => void): void {
  const ric = (globalThis as { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => void }).requestIdleCallback;
  if (ric) ric(fn, { timeout: 300 });
  else setTimeout(fn, 50);
}

/** Render-clone pass enforcing the global invariant that a barline is NEVER
 *  immediately followed by a clef. A clef change effective at the start of a
 *  measure (an inline `<clef>` at the head of a layer) must render BEFORE the
 *  barline — the standard engraving convention — but Verovio draws a
 *  measure-initial clef AFTER the barline. So on the render clone we move each
 *  measure-initial `<clef>` to the end of the same staff in the PREVIOUS
 *  measure (a courtesy clef change) — its own layer there, or the staff's
 *  first layer when the previous measure has no such layer: a clef belongs to
 *  the staff, the layer is only where it sits (notation/staffclefs.ts). The live doc keeps clefs at measure heads
 *  (natural for the cursor/editing); this runs only for rendering, so it applies
 *  uniformly to native clef edits and imports. `dropFirstMeasure`: in a range
 *  sub-render the first measure's leading clef belongs to the out-of-range
 *  (already rendered) previous measure — drop it to match the full render. */
function relocateInitialClefs(doc: Document, dropFirstMeasure = false): void {
  const measures = Array.from(doc.querySelectorAll('measure'));
  for (let i = 0; i < measures.length; i++) {
    /* A section (movement) start keeps its leading clef: `applySectionRestarts`
       folds it into the boundary scoreDef, so the new movement simply begins
       in its clef and no courtesy clef precedes the final barline (2026-09-06,
       Max). The range render's first measure still drops it — the
       head scoreDef carries it there (runningScoreDefContext). */
    if (i > 0 && measures[i].hasAttribute('data-hkl-section-title')) continue;
    for (const staff of Array.from(measures[i].children)) {
      if (staff.localName !== 'staff') continue;
      const g = staff.getAttribute('n');
      for (const layer of Array.from(staff.children)) {
        if (layer.localName !== 'layer') continue;
        const first = layer.firstElementChild;
        if (!first || first.localName !== 'clef') continue;
        if (i === 0) { if (dropFirstMeasure) layer.removeChild(first); continue; }
        const prevStaff = Array.from(measures[i - 1].children).find(
          (s) => s.localName === 'staff' && s.getAttribute('n') === g);
        const ln = layer.getAttribute('n');
        const prevLayers = prevStaff ? Array.from(prevStaff.children).filter((l) => l.localName === 'layer') : [];
        const prevLayer = prevLayers.find((l) => l.getAttribute('n') === ln) ?? prevLayers[0];
        if (!prevLayer) continue;   // no previous staff → leave (can't relocate)
        layer.removeChild(first);
        prevLayer.appendChild(first);
      }
    }
  }
}

/** Running clef-per-staff + key/meter context as of some measure, folded into a
 *  sub-render's head scoreDef (see serializeRangeForRender). */
interface RunningScoreDefCtx {
  keySig: string | null; mode: string | null;
  meterCount: string | null; meterUnit: string | null; meterSym: string | null;
  clefByStaff: Map<string, { shape: string; line: string; dis: string | null; disPlace: string | null }>;
}

/** Stamp a (cloned) head scoreDef with running context: top-level key/meter and
 *  per-staff clef. Mirrors what serialize() would have at that point in the doc. */
function stampRunningCtx(sd: Element, ctx: RunningScoreDefCtx): void {
  if (ctx.keySig !== null) sd.setAttribute('key.sig', ctx.keySig);
  if (ctx.mode !== null) sd.setAttribute('mode', ctx.mode);
  if (ctx.meterCount !== null) sd.setAttribute('meter.count', ctx.meterCount);
  if (ctx.meterUnit !== null) sd.setAttribute('meter.unit', ctx.meterUnit);
  /* meter.sym travels WITH a running meter: only a context that carries a meter
     override may set or clear it. With no override (a range opening at the score
     start, or a document with no mid-piece meter change) the head's own symbol
     stands. Clearing it unconditionally turned the sonata's cut time into "2/2"
     on every line-0 splice (Max, 2026-09-01) — same width, so no geometry gate
     saw it; fixture pageScoreStartSpliceKeepsMeterSym. */
  if (ctx.meterCount !== null || ctx.meterUnit !== null) {
    if (ctx.meterSym) sd.setAttribute('meter.sym', ctx.meterSym); else sd.removeAttribute('meter.sym');
  }
  for (const staffDef of Array.from(sd.querySelectorAll('staffDef'))) {
    const sn = staffDef.getAttribute('n') ?? '1';
    const c = ctx.clefByStaff.get(sn);
    if (c) {
      staffDef.setAttribute('clef.shape', c.shape);
      staffDef.setAttribute('clef.line', c.line);
      if (c.dis) { staffDef.setAttribute('clef.dis', c.dis); if (c.disPlace) staffDef.setAttribute('clef.dis.place', c.disPlace); }
      else { staffDef.removeAttribute('clef.dis'); staffDef.removeAttribute('clef.dis.place'); }
    }
  }
}

/** Deep-clone a doc's structure into `outDoc` but include ONLY the section's
 *  measures in [loIdx..hiIdx] (plus interior scoreDefs/sb/pb within the range);
 *  out-of-range measures are skipped entirely (never cloned). Everything outside
 *  <section> is small and cloned whole. Preserves namespace + attributes via
 *  importNode. Used by serializeRangeForRender to avoid an O(total) whole-doc
 *  clone on every edit.
 *
 *  Measure indices are DOCUMENT ORDER — the model's coordinate system
 *  (allMeasures/cursor/dirty ranges), INCLUDING measures inside `<ending>`
 *  wrappers. A wrapper is cloned when any member is in range, carrying only
 *  its in-range members (the scroll splicer expands its runs to whole endings,
 *  so it never actually requests a partial wrapper — see lessons.md
 *  "Two measure coordinate systems", 2026-08-30). */
function cloneRangeStructure(src: Node, outDoc: Document, loIdx: number, hiIdx: number): Node {
  if (src.nodeType === 1 && (src as Element).localName === 'section') {
    const sec = outDoc.importNode(src, false);
    let seen = 0;
    /* Interior scoreDef/sb/pb inclusion is `seen >= loIdx` — an element sitting
       DIRECTLY BEFORE measure loIdx (a boundary key/meter change, a section
       break) is cloned INLINE rather than folded away: the full render draws
       its signature-change glyphs at that exact spot, and a sub-render missing
       them re-fills the line with a signature's worth of extra width (page
       spike 2, d59). runningScoreDefContext commits scoreDefs to the head ctx
       only once a measure FOLLOWS them, so boundary defs are never
       double-applied (head stamp + inline would make Verovio draw no change
       glyph at all — same bug, other direction). */
    for (const child of Array.from((src as Element).children)) {
      if (child.localName === 'measure') {
        if (seen >= loIdx && seen <= hiIdx) sec.appendChild(outDoc.importNode(child, true));
        seen++;
      } else if (child.querySelector('measure')) {
        /* Measure-bearing wrapper (<ending>): count members in document order;
           clone the wrapper with only the in-range ones. */
        const wrap = outDoc.importNode(child, false);
        let kept = 0;
        for (const wc of Array.from(child.children)) {
          if (wc.localName === 'measure') {
            if (seen >= loIdx && seen <= hiIdx) { wrap.appendChild(outDoc.importNode(wc, true)); kept++; }
            seen++;
          } else if (seen >= loIdx && seen <= hiIdx) {
            wrap.appendChild(outDoc.importNode(wc, true));   // interior element inside the wrapper
          }
        }
        if (kept > 0) sec.appendChild(wrap);
      } else if (seen >= loIdx && seen <= hiIdx) {
        sec.appendChild(outDoc.importNode(child, true));   // interior scoreDef/sb/pb
      }
    }
    return sec;
  }
  const c = outDoc.importNode(src, false);   // shallow (preserves ns + attrs)
  for (const child of Array.from(src.childNodes)) c.appendChild(cloneRangeStructure(child, outDoc, loIdx, hiIdx));
  return c;
}

/** Brace + `bar.thru` exactly where a grand staff is: on the root group of an
 *  implicit two-staff document, or on each nested two-staff instrument group;
 *  never on the root of a multi-instrument score (barlines must not run
 *  between instruments), never on a one-staff group (Verovio draws a brace on
 *  any group that asks, a lone staff included). Idempotent; runs on load. */
export function normalizeStaffGroupConventions(doc: Document): void {
  const root = doc.querySelector('scoreDef > staffGrp');
  if (!root) return;
  const kids = Array.from(root.children);
  const directDefs = kids.filter((c) => c.localName === 'staffDef');
  const nested = kids.filter((c) => c.localName === 'staffGrp');
  const setGrand = (g: Element, grand: boolean): void => {
    if (grand) {
      if (!g.hasAttribute('symbol')) g.setAttribute('symbol', 'brace');
      if (!g.hasAttribute('bar.thru')) g.setAttribute('bar.thru', 'true');
    } else {
      g.removeAttribute('symbol');
      g.removeAttribute('bar.thru');
    }
  };
  if (nested.length === 0) { setGrand(root, directDefs.length >= 2); return; }
  setGrand(root, false);
  for (const g of nested) {
    setGrand(g, Array.from(g.children).filter((c) => c.localName === 'staffDef').length >= 2);
  }
}

/** The render-only engraving conventions applied to a serialize clone after
 *  every other render pass (2026-09-04): rests that coincide or stand alone at
 *  their single-layer place, section boundaries without a courtesy meter, one
 *  stem direction under a slur, and slurs on the notehead side in two-voice
 *  passages, and a whole-bar rest in every content-free staff cell
 *  (2026-09-22). Each is documented in its
 *  module; none touches the saved document. */
function applyRenderConventions(clone: Document, units: RenderUnitIndex | null = null): void {
  unifySlurStems(clone);   // first: the rest pass reads the explicit @stem.dir it writes; unified stems put a single-voice slur on the notehead side by themselves
  /* Whole-bar rests in content-free cells (notation/measurerests.ts). BEFORE
     the rest pass, which pins them at their single-layer place when a second
     layer holds only placeholders. */
  fillEmptyMeasureRests(clone);
  settleRestLocations(clone);
  applySectionRestarts(clone);
  settleSlurSides(clone);
  /* Independent of the rest: it only writes @place on fermatas, which nothing
     above reads. Runs AFTER the single-part filter deliberately — a viewed
     instrument keeps its own staffGrp, so its grand staff is still a pair. */
  settleFermataSides(clone);
  /* Last: it only moves floating control events, so nothing above depends on
     it, and it must run BEFORE the engrave — Verovio reserves an inter-staff
     row per stacked mark and no DOM move afterwards can give that space back
     (render/textlayout.ts used to try; notation/unstack.ts has the probe
     table). */
  separateSameMomentMarks(clone);
  /* Last (2026-09-11): collapse multimeasure-rest runs — a single-staff view
     only (model/multirest.ts). Takes the model's unit index rather than
     recomputing, so the render and everything that maps measures to rendered
     ids agree by construction. Strict under the index check: a range serialize
     that cut a run is a bug (serializeRangeForRender snaps to unit edges). */
  if (units && units.active) collapseMultiRests(clone, units.runs, indexCheckEnabled());
}

export class ComposerModel {
  private doc: Document;
  private currentVoice: Voice = 1;
  private cursors: Record<Voice, number> = { 1: 0, 2: 0, 3: 0, 4: 0 };
  /** Cached per-measure tick budgets + cumulative prefix sums. Built lazily by
   *  meterTable(); cleared by invalidateMeterCache() on any structural/meter
   *  change. Depends only on the measure set + meter overrides, NOT on note
   *  content — so it survives the content mutations that dominate the call
   *  sites and only rebuilds when measures are added/removed or meter changes
   *  (every such path runs through normalizePlaceholdersAll, which invalidates
   *  first). See docs/architecture/composer.md "Mid-piece time/key signatures & clefs". */
  private meterCache:
    | {
        measures: Element[];
        perMeasure: number[];
        prefix: number[];
        budgetByEl: Map<Element, number>;
        meterByEl: Map<Element, MeterInfo>;
        keyByEl: Map<Element, { sig: string; mode: 'major' | 'minor' }>;
      }
    | null = null;
  /** Cached instrument table: the flat-voice ↔ (instrument, staff, layer) map
   *  derived from the head `<scoreDef>`'s root staffGrp. Mirrors meterCache —
   *  built lazily by instrumentTable(), cleared by invalidateInstrumentCache()
   *  on any change to the staffGrp set (add/remove instrument). Depends only on
   *  the staffGrp structure, NEVER on note content. See roadmap §12. */
  private instrCache:
    | {
        instruments: InstrumentEntry[];
        staffForVoice: number[];   // [voiceIdx] → global staff @n (1-based; idx 0 unused)
        layerForVoice: number[];   // [voiceIdx] → layer @n (1|2)
        instrForVoice: number[];   // [voiceIdx] → instrument index
        staffNToInstr: Map<number, InstrumentEntry>;
        totalVoices: number;
        totalStaves: number;
      }
    | null = null;
  /** Cached per-voice navigation/tick index (see voice-index.ts). Built lazily
   *  by voiceIndex(); shares meterCache's lifecycle — cleared by
   *  invalidateMeterCache() (which every structural/content/meter mutation
   *  reaches via normalizePlaceholdersAll). Makes getTickPositionAt /
   *  measureBoundaryCursors / cursor-measure lookups O(1) after one O(n) build,
   *  instead of the prior O(n²). */
  private voiceIndexCache: Map<Voice, VoiceIndex> = new Map();

  /** Cached per-voice cursor-stop enumeration (`flatChildren`), invalidated
   *  EXACTLY by DOM mutation rather than by call discipline. See flatChildren
   *  and `docMutatedSinceLastCheck`. */
  private flatCache: Map<Voice, Element[]> = new Map();
  /** Cached whole-document measure list, keyed on the same document version. */
  private measuresCache: Element[] | null = null;
  private measuresCacheVer = -1;
  /** Version the flat cache was built at. */
  private flatCacheVer = -1;
  /** Test-mode (HKL_INDEX_CHECK) bookkeeping: the document version at which
   *  `measuresCache` was last verified against the live DOM, and the voices
   *  whose `flatCache` entry has been verified at `flatCacheVer`. Each cache is
   *  checked ONCE per document version, not once per hit — see `allMeasures`. */
  private measuresVerifiedVer = -1;
  private flatVerified = new Set<Voice>();
  /** Live-document mutation tracker backing both caches. */
  private flatMo: MutationObserver | null = null;
  private flatMoDoc: Document | null = null;
  /** Set by the observer callback when it drains records before we do. */
  private flatMoFired = false;
  /** Bumped once per drain that saw any DOM mutation. */
  private docVer = 0;
  /** Layers mutated since the last placeholder normalization (see
   *  `normalizePlaceholdersAll`). `dirtyLayersAll` means the attribution failed
   *  or a budget-changing mutation landed — do every layer. */
  private dirtyLayers = new Set<Element>();
  private dirtyLayersAll = true;

  /** Render dirty-measure tracking (Phase B3). The scroll splicer re-renders
   *  only the measures changed since the last render; this is that range, in
   *  measure indices.
   *
   *  SAFE BY DEFAULT. `invalidateMeterCache()` — reached by every structural /
   *  meter mutation, directly or via `normalizePlaceholdersAll()` — resets this
   *  to `'all'`. A mutation that knows its full extent NARROWS it by calling
   *  `markDirtyMeasures(lo, hi)` AFTER its final `normalizePlaceholdersAll()`.
   *  An unconverted mutation never narrows, so it stays `'all'` and the splicer
   *  falls back to the full per-measure signature diff (the pre-B3 behavior).
   *  A missing/under-tight `markDirtyMeasures` can therefore only ever
   *  OVER-render — never silently corrupt the SVG. The test-mode consistency
   *  gate (HKL_INDEX_CHECK) cross-checks the trusted range against the full diff
   *  in the splicer. */
  private renderDirty: 'all' | { lo: number; hi: number } = 'all';

  /** Narrow the render dirty-range to measures [lo..hi] (clamped to the current
   *  measure set). Call AFTER the final normalizePlaceholdersAll() of a mutation
   *  that knows the full extent of what it touched — it overrides the
   *  conservative 'all' that invalidateMeterCache set, and unions with any prior
   *  narrow in the same edit. See `renderDirty`. */
  markDirtyMeasures(lo: number, hi: number): void {
    /* Clamp only the low end to 0; an over-large `hi` is harmless — the splicer
       bounds its sig-reuse window by the measure-array length. Deliberately
       avoids an allMeasures() (querySelectorAll) call on the hot edit path. */
    const a = Math.max(0, Math.min(lo, hi));
    const b = Math.max(0, Math.max(lo, hi));
    this.renderDirty = this.renderDirty === 'all'
      ? { lo: a, hi: b }
      : { lo: Math.min(this.renderDirty.lo, a), hi: Math.max(this.renderDirty.hi, b) };
  }

  /** Content edits (note/rest/chord insert, replace, delete, in-place toggles)
   *  touch the cursor's measure and — via bounded overflow and cross-boundary
   *  tie realization — at most its immediate neighbors. Marks [mi-1, mi+1]. */
  markEditAround(mi: number): void {
    this.markDirtyMeasures(mi - 1, mi + 1);
  }

  /** The render dirty-range as of now (the splicer reads this, then calls
   *  resetRenderDirty after a successful render/capture). */
  renderDirtyRange(): 'all' | { lo: number; hi: number } {
    return this.renderDirty;
  }

  /** Reset to the conservative default after a full render/capture, so the next
   *  edit starts from 'all' and an unconverted mutation full-renders. */
  resetRenderDirty(): void {
    this.renderDirty = 'all';
  }

  /** Get (build + cache) the navigation index for a voice. */
  private voiceIndex(voice: Voice): VoiceIndex {
    let idx = this.voiceIndexCache.get(voice);
    if (!idx) {
      idx = buildVoiceIndex(this, voice);
      this.voiceIndexCache.set(voice, idx);
      if (indexCheckEnabled()) this.assertVoiceIndexConsistent(voice, idx);
    }
    return idx;
  }

  /** Test-only: verify a freshly-built VoiceIndex matches the original
   *  per-query computations (catches a missed invalidation or a build
   *  divergence). Enabled by INDEX_CONSISTENCY_CHECK. Throws on mismatch. */
  private assertVoiceIndexConsistent(voice: Voice, idx: VoiceIndex): void {
    const EPS = 1e-6;
    const fail = (msg: string): never => {
      throw new Error(`VoiceIndex inconsistency (voice ${voice}): ${msg}`);
    };
    /* Enumerate FRESH (not through the cached accessor) so this stays a real
       cross-check of the index against the document, not against the cache. */
    const slow = flatChildrenImpl(this, voice);
    if (slow.length !== idx.stops.length) fail(`stop count ${idx.stops.length} vs ${slow.length}`);
    for (let c = 0; c < slow.length; c++) {
      if (idx.stops[c] !== slow[c]) fail(`stop[${c}] element mismatch`);
      if (Math.abs(idx.tickPos[c] - this.getTickPositionAtUncached(voice, c)) > EPS)
        fail(`tickPos[${c}] ${idx.tickPos[c]} vs ${this.getTickPositionAtUncached(voice, c)}`);
      const info = this.getFlatStopInfoUncached(voice, c);
      if (!info) fail(`getFlatStopInfoUncached null at ${c}`);
      else {
        if (idx.measureIdx[c] !== info.measureIdx) fail(`measureIdx[${c}] ${idx.measureIdx[c]} vs ${info.measureIdx}`);
        if ((idx.inTuplet[c] === 1) !== info.inTuplet) fail(`inTuplet[${c}] mismatch`);
      }
    }
    if (Math.abs(idx.tickPos[slow.length] - this.getTickPositionAtUncached(voice, slow.length)) > EPS)
      fail(`total tick ${idx.tickPos[slow.length]} vs ${this.getTickPositionAtUncached(voice, slow.length)}`);
    const slowB = this.measureBoundaryCursorsUncached(voice);
    if (slowB.length !== idx.boundaries.length || slowB.some((v, i) => v !== idx.boundaries[i]))
      fail(`boundaries [${idx.boundaries}] vs [${slowB}]`);
    const measureCount = idx.measureStopPrefix.length - 1;
    for (let mi = 0; mi <= measureCount; mi++) {
      if (idx.measureStopPrefix[mi] !== this.getMeasureStartCursorUncached(voice, mi))
        fail(`measureStopPrefix[${mi}] ${idx.measureStopPrefix[mi]} vs ${this.getMeasureStartCursorUncached(voice, mi)}`);
    }
  }

  constructor(initialMei?: string) {
    if (initialMei) {
      this.doc = new DOMParser().parseFromString(initialMei, "application/xml");
      if (this.doc.querySelector("parsererror")) {
        throw new Error("Failed to parse initial MEI");
      }
      this.stripBeamsInLiveDoc();
    } else {
      this.doc = emptyMeiDoc();
    }
    ensureExpressionDefaults(this.doc);
    this.normalizePlaceholdersAll();
    this.ensureCursorSlots();
    this.migrateLegacyCells();
  }

  /** Replace the entire document in-place (used by Load .hkc to preserve
   *  bindings held by other modules). */
  replaceDocument(meiXml: string): void {
    this.materializePendingSnapshot();   // A10: a history entry may still need the old document
    const newDoc = new DOMParser().parseFromString(meiXml, "application/xml");
    if (newDoc.querySelector("parsererror"))
      throw new Error("Invalid MEI in load");
    this.doc = newDoc;
    this.invalidateInstrumentCache();
    this.currentVoice = 1;
    this.cursors = { 1: 0, 2: 0, 3: 0, 4: 0 };
    this.stripBeamsInLiveDoc();
    /* Staff-group conventions (2026-09-04): a brace + through-barlines belong
       to a GRAND STAFF only. Older files (and the pre-fix MusicXML importer)
       put them on the root group — which on a multi-instrument score braced
       every staff together and ran barlines between instruments, and on a
       solo one-staff part braced a lone staff. Also the older migration that
       added bar.thru to the (implicit, two-staff) root. Idempotent. */
    normalizeStaffGroupConventions(this.doc);
    /* Migrate older .hkc files that lack xml:id on <staff> (cursor.ts looks
       these up to position the empty-voice cursor on the right staff). */
    for (const staff of Array.from(this.doc.querySelectorAll("staff"))) {
      if (!staff.getAttribute("xml:id")) {
        staff.setAttributeNS(XML_NS, "xml:id", newId("s"));
      }
    }
    /* Likewise control events: the expression / pedal / tempo layer cursors
       select and locate a mark by its xml:id. The new-document template's
       tempo carried none until 2026-09-30, so most older files have one. */
    for (const el of Array.from(this.doc.querySelectorAll("dynam, dir, hairpin, pedal, tempo"))) {
      if (!el.getAttribute("xml:id")) el.setAttributeNS(XML_NS, "xml:id", newId(el.localName));
    }
    /* Migrate older .hkc files that used @accid="ss" for double sharps —
       Verovio renders that as a precomposed "##" glyph, not the canonical
       × (which is @accid="x"). Rewrite for visual consistency. The GESTURAL
       token goes the other way: data.ACCIDENTAL.GESTURAL has `ss` and no `x`,
       so files the display pass wrote with @accid.ges="x" (until 2026-10-20)
       are repaired to "ss". */
    for (const note of Array.from(this.doc.querySelectorAll("note"))) {
      if (note.getAttribute("accid") === "ss") note.setAttribute("accid", "x");
      if (note.getAttribute("accid.ges") === "x")
        note.setAttribute("accid.ges", "ss");
    }
    /* Tuplet brackets follow Verovio's default — drawn unless the tuplet is
       wholly under one beam (Max, 2026-09-05: numbers alone on full beams).
       Files written before then carry an explicit bracket.visible="true" that
       forced the bracket onto beams; drop it. An explicit "false" (an imported
       bracket="no") stays. Idempotent. */
    for (const t of Array.from(this.doc.querySelectorAll("tuplet"))) {
      if (t.getAttribute("bracket.visible") === "true") t.removeAttribute("bracket.visible");
    }
    /* Migrate older .hkc files that emitted <accid> child elements for
       quadruple+ accidentals. Verovio's layout doesn't reserve space for
       extra accid children (they overlap), so we no longer use them.
       Collapse them into a single @accid clamped to ±3. */
    for (const note of Array.from(this.doc.querySelectorAll("note"))) {
      const accidChildren = Array.from(note.children).filter(
        (c) => c.localName === "accid",
      );
      if (accidChildren.length === 0) continue;
      let alter = 0;
      for (const c of accidChildren) {
        alter += alterFromToken(c.getAttribute("accid") ?? "");
        note.removeChild(c);
      }
      const token = tokenFromAlter(alter);
      if (token) note.setAttribute("accid", token);
    }
    /* Migrate older .hkc files that used right="dbl" for the final barline. */
    this.setBarlines();
    /* Restart measure numbering at each section header (idempotent; a doc with
       no headers is unchanged). Imported movements thus count from 1. */
    this.renumberMeasures();
    /* Seed <extMeta>/<hkl:config> defaults if the loaded doc lacks them. */
    ensureExpressionDefaults(this.doc);
    normalizeTies(this);
    this.normalizePlaceholdersAll();
    this.ensureCursorSlots();
    /* A legacy file's notes are cells of the layout it pinned: make them
       records, once. */
    this.migrateLegacyCells();
    /* A note's baked colors are a cache of its record's color: refresh it, so
       a file written under an earlier color rule opens in the current one
       (Max, 2026-11-10). Idempotent. */
    this.recolorNotes();
  }

  /** Strip any <beam> wrappers from the live doc so cursor/mutation code
   *  always sees flat layer children. Beams are re-added at serialize() time
   *  by the beams.ts module. Safe no-op when there are no beams. */
  private stripBeamsInLiveDoc(): void {
    const beams = this.doc.querySelectorAll("beam");
    for (const b of Array.from(beams)) {
      const parent = b.parentNode;
      if (!parent) continue;
      while (b.firstChild) parent.insertBefore(b.firstChild, b);
      parent.removeChild(b);
    }
  }

  /* ── accessors ──────────────────────────────────────────────────────────── */

  /** Returns the raw (unbeamed) MEI doc. The renderer wraps this in a clone +
   *  regroupBeams pass before handing it to Verovio. */
  getDoc(): Document {
    return this.doc;
  }

  /** Serialize to MEI. Pass `forRender` to apply the HEJI / arbitrary-stack
   *  accidental transform (render path only — save/snapshot leave it off so
   *  the stored doc stays clean conventional MEI; the note record is the
   *  truth). */
  serialize(forRender?: { hejiEnabled: boolean }, viewStaves?: number[] | null): string {
    /* Render-time passes operate on a clone so the live doc stays flat
       (cursor/mutation invariant). All passes are idempotent. Order:
       accidentals first (operates on flat notes), then the HEJI/stack
       placeholder transform (reads the visible @accid the prior pass set),
       then beams (wraps them). */
    const clone = this.doc.cloneNode(true) as Document;
    /* A written-out document holds only the layout states its notes name; the
       live one keeps every row, since an undo can bring a note back. */
    if (!forRender) pruneLayoutTable(clone);
    computeAccidentalDisplay(clone, this.getKeySig(),
      forRender ? { enabled: forRender.hejiEnabled } : undefined);
    if (forRender) {
      transformDocForHeji(clone, forRender.hejiEnabled);
      /* Ignore-color (render-only): drop the lattice @color so noteheads draw
         plain black. Stays on the render clone — the saved doc keeps the note
         record and its color. Export (save.ts) blacks output via forceNonNoteheadBlack. */
      if (getIgnoreColor(clone)) {
        for (const n of Array.from(clone.querySelectorAll('note'))) n.removeAttribute('color');
      }
      /* Restate the score-global tempo above every part. BEFORE the filter:
         the copies are what keeps a tempo marking in a single-part view of
         anything but the first instrument. */
      duplicateTempiAcrossParts(clone);
    }
    /* Single-part view (render/PDF only): keep only the viewed instrument's
       staves. Orthogonal to forRender (PDF filters without the HEJI pass). The
       model/snapshot doc is untouched; staff @n are preserved (not renumbered)
       so the cursor's xml:id lookups still resolve. */
    if (viewStaves) filterToStaves(clone, new Set(viewStaves));
    relocateInitialClefs(clone);
    regroupBeams(clone, readTimeSig(clone));
    if (forRender) {
      /* Render only, and after beaming: the saved form passes through the two
         passes above and must never hold a carrier. */
      projectStaffClefs(clone);
      applyRenderConventions(clone, this.renderUnits(viewStaves));
    }
    return new XMLSerializer().serializeToString(clone);
  }

  /** Render-serialize ONLY measures [loIdx..hiIdx] — used by the scroll
   *  spot-splicer so a single-measure edit doesn't pay the O(total) cost of
   *  transforming the whole document (the dominant per-edit latency on large
   *  scores). Produces byte-identical output to serialize() for the kept
   *  measures: a whole-doc clone is trimmed to the range (interior scoreDefs
   *  preserved, pre-`lo` ones folded into the head as running context), then the
   *  SAME accidental/HEJI/beam passes run — they reset accidental carry-state at
   *  each barline and seed the per-measure key from the head, so a range starting
   *  at `lo` reproduces the full render for those measures.
   *  `loIdx`/`hiIdx` are DOCUMENT-ORDER measure indices (= allMeasures() /
   *  cursor / dirty-range coordinates), `<ending>`-wrapped measures included. */
  serializeRangeForRender(
    loIdx: number, hiIdx: number,
    forRender: { hejiEnabled: boolean },
    viewStaves?: number[] | null,
  ): string {
    if (!this.doc.querySelector('section')) return this.serialize(forRender, viewStaves);
    /* A multimeasure-rest run is ONE rendered measure: never cut one. Callers
       look the result up by id, so the superset is harmless (2026-09-11). */
    const units = this.renderUnits(viewStaves);
    [loIdx, hiIdx] = units.snap(loIdx, hiIdx);
    const ctx = this.runningScoreDefContext(loIdx);
    /* Build the sub-doc by cloning ONLY the head structure + the [loIdx..hiIdx]
       section children — out-of-range measures are never cloned (cloning the
       whole 446-bar doc then trimming was itself O(total) per edit). Everything
       outside <section> (meiHead, scoreDef, wrappers) is small and deep-cloned
       as-is; interior scoreDefs within the range are kept, pre-`lo` ones folded
       into the head below. */
    const clone = this.doc.cloneNode(false) as Document;
    clone.appendChild(cloneRangeStructure(this.doc.documentElement!, clone, loIdx, hiIdx));
    const headSd = clone.querySelector('scoreDef');
    if (headSd) stampRunningCtx(headSd, ctx);
    /* identical passes to serialize(), now over only the kept measures */
    computeAccidentalDisplay(clone, ctx.keySig ?? this.getKeySig(), { enabled: forRender.hejiEnabled });
    transformDocForHeji(clone, forRender.hejiEnabled);
    if (getIgnoreColor(clone)) {
      for (const n of Array.from(clone.querySelectorAll('note'))) n.removeAttribute('color');
    }
    duplicateTempiAcrossParts(clone);
    if (viewStaves) filterToStaves(clone, new Set(viewStaves));
    relocateInitialClefs(clone, true);   // range: first measure's leading clef lives in the out-of-range prev
    regroupBeams(clone, readTimeSig(clone));
    projectStaffClefs(clone);
    applyRenderConventions(clone, units);
    return new XMLSerializer().serializeToString(clone);
  }

  /** Running clef-per-staff + key/meter as of the `target`-th measure, by
   *  walking the section's in-order scoreDef/measure nodes (the same context the
   *  scroll splicer folds into a sub-render's head scoreDef). */
  private runningScoreDefContext(target: number): RunningScoreDefCtx {
    const ctx: RunningScoreDefCtx = {
      keySig: null, mode: null, meterCount: null, meterUnit: null, meterSym: null,
      clefByStaff: new Map(),
    };
    const section = this.doc.querySelector('section');
    if (!section) return ctx;
    const targetEl = this.allMeasures()[target];
    /* Walk in DOCUMENT ORDER, descending into measure-bearing wrappers
       (<ending>) — a clef change inside a volta measure is prevailing state
       for everything after it, and the target itself may be volta-wrapped
       (the old direct-children walk never matched a wrapped target and
       silently consumed the whole section). */
    const stream: Element[] = [];
    for (const node of Array.from(section.children)) {
      if (node.localName !== 'measure' && node.localName !== 'scoreDef' && node.querySelector('measure')) {
        stream.push(...Array.from(node.children));
      } else {
        stream.push(node);
      }
    }
    /* scoreDefs COMMIT to the head ctx only once a measure FOLLOWS them: a
       scoreDef sitting directly before the target (a boundary key/meter change
       at the range start) is cloned INLINE by cloneRangeStructure instead —
       folding it into the head erased the signature-change glyphs the full
       render draws at that spot (page spike 2, d59), and stamping the head AND
       keeping it inline would make Verovio draw no change glyph at all. */
    const pendingSd: Element[] = [];
    const applySd = (node: Element): void => {
      const ks = node.getAttribute('key.sig'); if (ks !== null) ctx.keySig = ks;
      const md = node.getAttribute('mode'); if (md !== null) ctx.mode = md;
      const mc = node.getAttribute('meter.count'); if (mc !== null) ctx.meterCount = mc;
      const mu = node.getAttribute('meter.unit'); if (mu !== null) ctx.meterUnit = mu;
      const ms = node.getAttribute('meter.sym'); if (mc !== null || mu !== null) ctx.meterSym = ms;
      for (const sd of Array.from(node.querySelectorAll('staffDef'))) {
        const sn = sd.getAttribute('n') ?? '1';
        const shape = sd.getAttribute('clef.shape');
        if (shape) ctx.clefByStaff.set(sn, {
          shape, line: sd.getAttribute('clef.line') ?? '2',
          dis: sd.getAttribute('clef.dis'), disPlace: sd.getAttribute('clef.dis.place'),
        });
      }
    };
    const clefOf = (c: Element) => ({
      shape: c.getAttribute('shape') ?? 'G', line: c.getAttribute('line') ?? '2',
      dis: c.getAttribute('dis'), disPlace: c.getAttribute('dis.place'),
    });
    for (const node of stream) {
      if (node === targetEl) break;
      if (node.localName === 'scoreDef') {
        pendingSd.push(node);
      } else if (node.localName === 'measure') {
        for (const sd of pendingSd.splice(0)) applySd(sd);
        for (const staff of Array.from(node.querySelectorAll('staff'))) {
          const sn = staff.getAttribute('n') ?? '1';
          const c = lastStaffClef(staff);   // the last in TIME, whichever layer holds it
          if (c) ctx.clefByStaff.set(sn, clefOf(c));
        }
      }
    }
    /* The target's OWN leading clefs are prevailing state too. In the full
       render `relocateInitialClefs` moves a measure-initial clef into the
       previous measure's end, so the measure begins IN the new clef (and a line
       beginning there draws the new clef as its system clef, with the change
       glyph on the line before). The range clone drops that clef
       (`relocateInitialClefs(clone, true)` — there is no previous measure to
       carry it), so unless the head says the new clef, the whole range renders
       in the OLD one. Found 2026-09-01 by the page splicer's context check: a
       window opening at a measure whose staff 2 turns G→F drew every line of
       the window in G, and the replaced line with it — 11 units of ledger-line
       drift on the context line was all that stopped it landing
       (a since-deleted probe). Mirror relocateInitialClefs exactly: a clef that is
       the FIRST child of a layer. */
    if (targetEl) {
      for (const staff of Array.from(targetEl.children)) {
        if (staff.localName !== 'staff') continue;
        const sn = staff.getAttribute('n') ?? '1';
        for (const layer of Array.from(staff.children)) {
          if (layer.localName !== 'layer') continue;
          const first = layer.firstElementChild;
          if (first && first.localName === 'clef') ctx.clefByStaff.set(sn, clefOf(first));
        }
      }
    }
    return ctx;
  }

  /* ── undo/redo snapshots ────────────────────────────────────────────────── */

  /** Capture editable state (live MEI + voice + four cursors) for the history
   *  stack. Serializes the live doc directly — no render passes — so the
   *  output is round-trip-stable through restoreSnapshot. */
  snapshotState(): { mei: string; voice: Voice; cursors: Record<Voice, number> } {
    return this.snapshotStateReusing(null);
  }

  /** AFTER-snapshot for `withHistory` (A10): the MEI is serialized LAZILY — on
   *  idle, or synchronously before the next thing that could change the
   *  document. Sound because every mutation path in Composer takes a BEFORE
   *  snapshot first (`snapshotState` / `snapshotStateReusing`), and those, like
   *  `restoreSnapshot*` and `replaceDocument`, materialize any pending lazy
   *  snapshot before proceeding. Under HKL_INDEX_CHECK, materializing after the
   *  document version moved throws instead of recording the wrong document.
   *  Takes the ~12 ms full-document XMLSerializer off the keystroke path; a
   *  second edit before idle pays it at its own start instead (no double work). */
  snapshotStateLazy(): { mei: string; voice: Voice; cursors: Record<Voice, number>; docVer: number } {
    this.materializePendingSnapshot();
    const ver = this.documentVersion();
    const voice = this.currentVoice;
    const cursors = { ...this.cursors };
    let mei: string | null = null;
    const pend = {
      materialize: (): string => {
        if (mei === null) {
          if (this.pendingSnapshot === pend) this.pendingSnapshot = null;
          if (this.documentVersion() !== ver) {
            const msg = '[snapshotStateLazy] materialized after the document changed — a mutation path took no BEFORE snapshot';
            if (indexCheckEnabled()) throw new Error(msg);
            console.warn(msg);
          }
          mei = new XMLSerializer().serializeToString(this.doc);
        }
        return mei;
      },
    };
    this.pendingSnapshot = pend;
    scheduleIdleSnapshot(() => { if (this.pendingSnapshot === pend) pend.materialize(); });
    return { get mei() { return pend.materialize(); }, voice, cursors, docVer: ver };
  }

  /** The lazy snapshot not yet serialized, if any (see snapshotStateLazy). */
  private pendingSnapshot: { materialize: () => string } | null = null;

  /** Serialize a pending lazy snapshot NOW — called by every entry point after
   *  which the document may change. No-op when nothing is pending. */
  private materializePendingSnapshot(): void {
    const p = this.pendingSnapshot;
    if (p) { this.pendingSnapshot = null; p.materialize(); }
  }

  /** Diagnostics (fixtures): is a lazy snapshot still unserialized? */
  hasPendingSnapshot(): boolean { return this.pendingSnapshot !== null; }

  /** snapshotState, but if `reuseMei` is supplied use it instead of
   *  re-serializing the doc (Phase B3). The full-doc XMLSerializer is ~13ms on
   *  the 446-bar sonata and `withHistory` captures BEFORE + AFTER on every edit;
   *  the BEFORE state equals the previous push's AFTER (the doc is unchanged
   *  between committed edits), so the HistoryManager hands that MEI back here to
   *  serialize once per edit instead of twice. Voice/cursors are always read
   *  fresh (cheap, and they may have moved via navigation since the last push).
   *
   *  SAFETY: reuse is sound only while the live doc still matches `reuseMei`. In
   *  HKL_INDEX_CHECK mode this asserts that — catching any doc mutation that
   *  reached the DOM without funneling through history.push (which would leave
   *  HistoryManager's cached MEI stale). */
  snapshotStateReusing(reuseMei: string | null): { mei: string; voice: Voice; cursors: Record<Voice, number>; docVer: number } {
    /* A BEFORE snapshot precedes a mutation: any lazy AFTER still pending must
       be serialized while the document is still that state (A10). */
    this.materializePendingSnapshot();
    let mei: string;
    if (reuseMei !== null) {
      if (indexCheckEnabled()) {
        const fresh = new XMLSerializer().serializeToString(this.doc);
        if (fresh !== reuseMei) {
          throw new Error('[snapshotState] reused MEI is stale — a doc mutation bypassed history.push');
        }
      }
      mei = reuseMei;
    } else {
      mei = new XMLSerializer().serializeToString(this.doc);
    }
    return { mei, voice: this.currentVoice, cursors: { ...this.cursors }, docVer: this.documentVersion() };
  }

  /** Restore a snapshot in full (MEI + voice + cursors). Fast path — snapshots
   *  are already in live form (beams stripped, accidentals normalized), so
   *  the replaceDocument migrations are skipped; we still re-normalize ties
   *  and placeholders defensively. */
  restoreSnapshot(snap: { mei: string; voice: Voice; cursors: Record<Voice, number> }): void {
    this.materializePendingSnapshot();   // A10: before the document swaps
    const newDoc = new DOMParser().parseFromString(snap.mei, 'application/xml');
    if (newDoc.querySelector('parsererror')) throw new Error('Invalid MEI snapshot');
    this.doc = newDoc;
    this.currentVoice = snap.voice;
    this.cursors = { ...snap.cursors };
    ensureExpressionDefaults(this.doc);
    normalizeTies(this);
    this.normalizePlaceholdersAll();
    this.clampAllCursors();
  }

  /** Restore the MEI portion of a snapshot but keep the caller-supplied
   *  voice/cursors (clamped). Used when the cursor-position-match check
   *  fails and we want to leave the user's focus where they moved it. */
  restoreSnapshotMeiOnly(
    snap: { mei: string },
    voice: Voice,
    cursors: Record<Voice, number>,
  ): void {
    this.materializePendingSnapshot();   // A10: before the document swaps
    const newDoc = new DOMParser().parseFromString(snap.mei, 'application/xml');
    if (newDoc.querySelector('parsererror')) throw new Error('Invalid MEI snapshot');
    this.doc = newDoc;
    this.currentVoice = voice;
    this.cursors = { ...cursors };
    ensureExpressionDefaults(this.doc);
    normalizeTies(this);
    this.normalizePlaceholdersAll();
    this.clampAllCursors();
  }

  /** Seed a 0 cursor for every voice 1..totalVoices() that lacks one. Cheap;
   *  idempotent. Called after any doc swap / instrument change so voices added
   *  by a new instrument have a valid cursor slot (reads default-type to
   *  `number`, so an unseeded slot would be NaN in arithmetic). */
  private ensureCursorSlots(): void {
    const n = this.totalVoices();
    for (let v = 1; v <= n; v++) {
      if (typeof this.cursors[v] !== 'number') this.cursors[v] = 0;
    }
  }

  private clampAllCursors(): void {
    this.ensureCursorSlots();
    for (let v = 1; v <= this.totalVoices(); v++) {
      const len = this.getVoiceLength(v);
      if (this.cursors[v] < 0) this.cursors[v] = 0;
      else if (this.cursors[v] > len) this.cursors[v] = len;
    }
  }

  getCurrentVoice(): Voice {
    return this.currentVoice;
  }

  getCursor(voice?: Voice): number {
    return this.cursors[voice ?? this.currentVoice];
  }

  /** Voice length = max reachable cursor index (cursor range is `[0, len]`
   *  inclusive). `cursor === flatChildren.length` is the synthetic past-end
   *  stop — but it ONLY exists when the last measure's voice-layer has room
   *  for more content. When the last measure is FULL in this voice, the
   *  rightmost real flat stop (cursor at `flat.length - 1` = past last
   *  content) already inserts into the next measure via bounded-overflow
   *  cascade, so a separate past-end position would render at the same
   *  visual x and produce a stuck-cursor pair. In that case `voiceLen =
   *  flat.length - 1` and there is no past-end position to navigate to. */
  getVoiceLength(voice?: Voice): number {
    const v = voice ?? this.currentVoice;
    const flatLen = this.flatChildren(v).length;
    if (flatLen === 0) return 0;
    const measures = this.allMeasures();
    const lastMeasure = measures[measures.length - 1];
    if (lastMeasure) {
      const lastLayer = this.layerInMeasure(lastMeasure, v);
      if (lastLayer && layerIsFull(this, lastLayer)) return flatLen - 1;
    }
    return flatLen;
  }

  /** True iff this voice's cursor is at the past-end synthetic stop. With
   *  the conditional-past-end rule, past-end exists only when the last
   *  measure's voice-layer has room — so this check requires both
   *  `cursor === flat.length` AND the last layer not being full. */
  isCursorAtPastEnd(voice?: Voice): boolean {
    const v = voice ?? this.currentVoice;
    const flatLen = this.flatChildren(v).length;
    return this.cursors[v] >= flatLen;
  }

  /** Returns the MEI xml:id of the element at the given linear cursor. */
  getElementIdAt(voice: Voice, cursor: number): string | null {
    const flat = this.flatChildren(voice);
    if (cursor < 0 || cursor >= flat.length) return null;
    return flat[cursor].getAttribute("xml:id");
  }

  /** Find which voice + index contains the element with the given xml:id.
   *  Used by playback to advance the cursor to the currently-sounding chord. */
  findElement(meiId: string): { voice: Voice; index: number } | null {
    for (let voice = 1; voice <= this.totalVoices(); voice++) {
      const flat = this.flatChildren(voice);
      for (let i = 0; i < flat.length; i++) {
        if (flat[i].getAttribute("xml:id") === meiId) {
          return { voice, index: i };
        }
      }
    }
    return null;
  }

  /** Measure index containing the given xml:id's element. -1 if not found. */
  getMeasureIdxForId(meiId: string): number {
    const measures = this.allMeasures();
    for (let i = 0; i < measures.length; i++) {
      const m = measures[i];
      if (m.querySelector(`[*|id="${meiId}"]`) || m.getAttribute("xml:id") === meiId) {
        return i;
      }
    }
    return -1;
  }

  /** Measure index of the cursor for `voice` (defaults to current voice).
   *  -1 if the score has no measures. */
  getCursorMeasureIdx(voice?: Voice): number {
    const v = voice ?? this.currentVoice;
    const loc = locateCursor(this, v, this.cursors[v]);
    return loc ? loc.measureIdx : -1;
  }

  /** Flat-children cursor index of the first navigable stop in `measureIdx`
   *  for `voice` (the wrapper if emitted, else the first layer stop). */
  getMeasureStartCursor(voice: Voice, measureIdx: number): number {
    const idx = this.voiceIndex(voice);
    const measureCount = idx.measureStopPrefix.length - 1;
    return idx.measureStopPrefix[Math.max(0, Math.min(measureIdx, measureCount))];
  }

  /** Original cumulative computation — kept for the consistency check. */
  getMeasureStartCursorUncached(voice: Voice, measureIdx: number): number {
    const measures = this.allMeasures();
    if (measureIdx <= 0) return 0;
    const cap = Math.min(measureIdx, measures.length);
    let consumed = 0;
    for (let mi = 0; mi < cap; mi++) {
      const layer = this.layerInMeasure(measures[mi], voice);
      if (!layer) continue;
      const emit = shouldEmitWrapper(this, measures, voice, mi);
      consumed += measureStopCount(this, measures, voice, mi, layer, emit);
    }
    return consumed;
  }

  /** True iff this voice's layer in `measureIdx` has no real content
   *  (only placeholders, or no layer at all). */
  isMeasureEmptyInVoice(voice: Voice, measureIdx: number): boolean {
    const measures = this.allMeasures();
    if (measureIdx < 0 || measureIdx >= measures.length) return false;
    const layer = this.layerInMeasure(measures[measureIdx], voice);
    return !layer || this.contentChildren(layer).length === 0;
  }

  /** Compute the visual measure of a hypothetical cursor at flat-index `c`
   *  in `voice` under `mode`. Under the new cursor-index convention, both
   *  INSERT and OVERWRITE refer to `flat[c]` as the anchor (the element
   *  to the cursor's left). Visual measure = anchor's containing measure.
   *  Past-end (c === flat.length): last existing measure. */
  private cursorVisualMeasureAtIndex(voice: Voice, c: number, _mode: 'insert' | 'overwrite'): number {
    const idx = this.voiceIndex(voice);
    const measureCount = idx.measureStopPrefix.length - 1;
    if (measureCount === 0) return -1;
    if (c >= idx.stops.length) return measureCount - 1; /* past-end */
    return idx.measureIdx[Math.max(0, c)];
  }

  /** Measure index of the cursor's VISUAL anchor — i.e., where the cursor
   *  renders on screen. This is the single canonical "current measure"
   *  concept used by Ctrl-nav, scroll-into-view, autofill triggers, and
   *  the cursor renderer. See `cursorVisualMeasureAtIndex` for the rules.
   *  Distinct from `locateCursor().insertMeasureIdx`, which returns the
   *  insertion-target measure (used internally by insert/replace/etc.). */
  cursorMeasureIdx(voice?: Voice, mode: 'insert' | 'overwrite' = 'insert'): number {
    const v = voice ?? this.currentVoice;
    return this.cursorVisualMeasureAtIndex(v, this.cursors[v], mode);
  }

  /** First cursor index visually inside `measureIdx` for this voice.
   *  Under the new convention, both modes refer to flat[c] as the
   *  anchor — return the smallest c where flat[c]'s measure is
   *  measureIdx. No mode-specific skip; the wrapper IS the first
   *  navigable stop of the measure (rule 2 for empty, rule 3 for
   *  non-empty with incomplete prev) and Ctrl-nav lands on it. */
  getFirstVisualCursorInMeasure(
    voice: Voice,
    measureIdx: number,
    _mode: 'insert' | 'overwrite' = 'insert',
  ): number {
    const idx = this.voiceIndex(voice);
    const measureCount = idx.measureStopPrefix.length - 1;
    if (measureIdx < 0 || measureIdx >= measureCount) return -1;
    const f = idx.firstVisual[measureIdx];
    if (f >= 0) return f;
    /* No stop visually in this measure: the past-end position maps to the LAST
       measure (matches cursorVisualMeasureAtIndex), so it answers there. */
    if (measureIdx === measureCount - 1) return idx.stops.length;
    return -1;
  }

  /** Cursor positions whose tick position is exactly a multiple of
   *  `measureTicks()` (= barlines). Always includes 0 and the past-end
   *  cursor. Tuplet-internal stops are filtered. Dedupe rule: when two
   *  cursors share a tstamp (e.g. past-last-content of full M_k and
   *  past-wrapper of M_{k+1}), the LATER one wins. Used by both
   *  Ctrl+Shift+Arrow (selection-mode bar extension) and Ctrl+Arrow
   *  (voice-mode bar jump) so the two land identically. */
  measureBoundaryCursors(voice: Voice): number[] {
    /* Fresh array (callers may mutate); the cached source stays immutable. */
    return this.voiceIndex(voice).boundaries.slice();
  }

  /** Original O(n²) boundary computation — kept for the consistency check. */
  measureBoundaryCursorsUncached(voice: Voice): number[] {
    const flat = this.flatChildren(voice);
    const candidates: Array<{ c: number; t: number }> = [];
    for (let c = 0; c <= flat.length; c++) {
      let t: number;
      if (c === flat.length) {
        t = this.measureStartTick(this.allMeasures().length);
      } else {
        const info = this.getFlatStopInfoUncached(voice, c);
        if (!info) continue;
        if (info.inTuplet) continue;
        if (isGrace(flat[c])) continue; /* never land just past a grace */
        t = this.getTickPositionAtUncached(voice, c);
      }
      const mi = this.measureIdxAtTick(t);
      const inMeas = t - this.measureStartTick(mi);
      const budget = this.measureTicksAt(mi);
      if (inMeas < TICK_EPS || budget - inMeas < TICK_EPS) {
        candidates.push({ c, t });
      }
    }
    const byT = new Map<number, number>();
    for (const { c, t } of candidates) {
      const key = Math.round(t * 1e6);
      byT.set(key, c);
    }
    return Array.from(byT.values()).sort((a, b) => a - b);
  }

  /** Absolute tick offset (in 64th-notes) of the cursor relative to the
   *  start of the score, computed as `measureIdx * measureTicks +
   *  withinMeasureTicks`. Voice-independent at the measure-index level;
   *  within-measure offset uses real (tuplet-scaled) ticks. Past-end
   *  returns the score's total tick length. */
  getCursorAbsoluteTicks(voice?: Voice): number {
    const v = voice ?? this.currentVoice;
    return this.getTickPositionAt(v, this.cursors[v]);
  }

  /** Absolute tick offset for an arbitrary flat-cursor index `c` in `voice`.
   *  Mirrors `getCursorAbsoluteTicks` but parameterized so callers (selection
   *  beat-boundary detection) can query positions without disturbing the
   *  cursor. Past-end (`c >= flat.length`) returns the score's total tick
   *  length. */
  getTickPositionAt(voice: Voice, c: number): number {
    const idx = this.voiceIndex(voice);
    return idx.tickPos[Math.max(0, Math.min(c, idx.stops.length))];
  }

  /** Original per-query tick computation — kept for the index consistency check. */
  getTickPositionAtUncached(voice: Voice, c: number): number {
    const flat = this.flatChildren(voice);
    if (c >= flat.length) {
      return this.measureStartTick(this.allMeasures().length);
    }
    const loc = locateCursor(this, voice, c);
    if (!loc) return 0;
    let t = this.measureStartTick(loc.measureIdx);
    const cc = this.contentChildren(loc.layer);
    const upto = Math.min(loc.withinIdx, cc.length);
    for (let i = 0; i < upto; i++) t += realTicks(cc[i]);
    if (loc.inTuplet) {
      const tChildren = Array.from(loc.inTuplet.tuplet.children);
      const tCap = Math.min(loc.inTuplet.tupletChildIdx, tChildren.length);
      for (let i = 0; i < tCap; i++) t += realTicks(tChildren[i]);
    }
    return t;
  }

  /** Public read-only summary of the cursor location at flat-index `c` in
   *  `voice`. `inTuplet` is true iff the cursor falls strictly inside a
   *  tuplet's body — the "exit-tuplet" stop (= visually past the tuplet)
   *  reports false, because locateCursor's anchoring treats it as a
   *  layer-level position. Past-end yields `measureIdx === allMeasures.length`
   *  (synthetic next-measure slot). */
  getFlatStopInfo(voice: Voice, c: number): { measureIdx: number; inTuplet: boolean } | null {
    const idx = this.voiceIndex(voice);
    if (c < 0) return null;
    if (c >= idx.stops.length) {
      /* Past-end: matches locateCursor's synthetic next-measure slot. */
      if (this.allMeasures().length === 0) return null;
      return { measureIdx: this.allMeasures().length, inTuplet: false };
    }
    return { measureIdx: idx.measureIdx[c], inTuplet: idx.inTuplet[c] === 1 };
  }

  /** Original per-query stop info — kept for the index consistency check. */
  getFlatStopInfoUncached(voice: Voice, c: number): { measureIdx: number; inTuplet: boolean } | null {
    const loc = locateCursor(this, voice, c);
    if (!loc) return null;
    return { measureIdx: loc.measureIdx, inTuplet: loc.inTuplet !== null };
  }

  /** Largest cursor index `c` such that `getTickPositionAt(voice, c) <=
   *  targetTime`. Uses the locateCursor convention ("cursor c is past
   *  flat[c]") — the same convention insertChordAtCursor / deleteAtCursor /
   *  etc. operate under. Distinct from `findCursorAtOrBefore`, which uses
   *  an off-by-one accounting (sum of flat[0..c-1] without anchoring on
   *  flat[c]) — keep that one for switchVoice / playback compat, but for
   *  any newer code that pairs tstamps with locateCursor-based mutations,
   *  this is the correct helper. */
  findCursorByTickPosition(voice: Voice, targetTime: number): number {
    const flat = this.flatChildren(voice);
    let best = 0;
    for (let c = 0; c <= flat.length; c++) {
      const ct = this.getTickPositionAt(voice, c);
      /* Never land just past a grace: a tick resolves to the position BEFORE
         a grace run, so graces travel with their main note in every range. */
      if (ct <= targetTime + 1e-6) { if (c === flat.length || !isGrace(flat[c])) best = c; }
      else break;
    }
    return best;
  }

  /** Returns the "current" element in the flat stream — the element to the
   *  cursor's LEFT under the new convention. Both INSERT and OVERWRITE
   *  modes refer to the same element (flat[cursor]); the difference is
   *  visual rendering only (insert bar past it, overwrite selection on it).
   *  Returns null at past-end (cursor === flat.length, flat[cursor]
   *  doesn't exist). */
  getCurrentElement(voice: Voice, _mode: "insert" | "overwrite"): CurrentRef {
    const flat = this.flatChildren(voice);
    const cursor = this.cursors[voice];
    if (cursor < 0 || cursor >= flat.length) return null;
    const elem = flat[cursor];
    if (!elem) return null;
    const id = elem.getAttribute("xml:id");
    if (!id) return null;
    return { index: cursor, id, elem };
  }

  /** Returns the element at flat-index + 1 (in the same voice's flat stream).
   *  Transparently crosses measure boundaries. */
  getNextElement(voice: Voice, index: number): CurrentRef {
    const flat = this.flatChildren(voice);
    const nextIdx = index + 1;
    if (nextIdx < 0 || nextIdx >= flat.length) return null;
    const elem = flat[nextIdx];
    const id = elem.getAttribute("xml:id");
    if (!id) return null;
    return { index: nextIdx, id, elem };
  }

  /* ── setup setters / getters ──────────────────────────────────────────── */

  getTitle(): string {
    const t = this.doc.querySelector("titleStmt > title");
    return t?.textContent ?? "Untitled";
  }

  setTitle(title: string): void {
    let t = this.doc.querySelector("titleStmt > title");
    if (!t) {
      const titleStmt = this.doc.querySelector("titleStmt");
      if (!titleStmt) return;
      t = el(this.doc, "title");
      titleStmt.insertBefore(t, titleStmt.firstChild);
    }
    t.textContent = title;
  }

  getComposer(): string {
    const p = this.doc.querySelector('titleStmt persName[role="composer"]');
    return p?.textContent ?? "";
  }

  setComposer(name: string): void {
    const titleStmt = this.doc.querySelector("titleStmt");
    if (!titleStmt) return;
    let respStmt = titleStmt.querySelector("respStmt");
    let persName = respStmt?.querySelector('persName[role="composer"]') ?? null;
    if (!name) {
      /* Empty composer: remove the respStmt entirely if it's empty. */
      if (persName) persName.parentNode?.removeChild(persName);
      if (respStmt && respStmt.children.length === 0)
        respStmt.parentNode?.removeChild(respStmt);
      return;
    }
    if (!respStmt) {
      respStmt = el(this.doc, "respStmt");
      titleStmt.appendChild(respStmt);
    }
    if (!persName) {
      persName = el(this.doc, "persName", { role: "composer" });
      respStmt.appendChild(persName);
    }
    persName.textContent = name;
  }

  /** Optional subtitle — stored as a second `<title type="subtitle">` in
   *  `<titleStmt>` next to the main title. Empty string = no subtitle. */
  getSubtitle(): string {
    const titles = Array.from(this.doc.querySelectorAll('titleStmt > title'));
    for (const t of titles) {
      if (t.getAttribute('type') === 'subtitle') return t.textContent ?? '';
    }
    return '';
  }

  setSubtitle(subtitle: string): void {
    const titleStmt = this.doc.querySelector('titleStmt');
    if (!titleStmt) return;
    let sub: Element | null = null;
    for (const t of Array.from(titleStmt.querySelectorAll(':scope > title'))) {
      if (t.getAttribute('type') === 'subtitle') { sub = t; break; }
    }
    if (!subtitle) {
      if (sub) sub.parentNode?.removeChild(sub);
      return;
    }
    if (!sub) {
      sub = el(this.doc, 'title', { type: 'subtitle' });
      titleStmt.appendChild(sub);
    }
    sub.textContent = subtitle;
  }

  /** Footer text appearing at the bottom of every page. Defaults to
   *  "Engraved with HKL Composer" — set explicitly to "" to suppress. */
  getFooter(): string {
    const cfg = this.doc.getElementsByTagNameNS('https://hexkeylab.com/ns/mei', 'config')[0];
    if (cfg && cfg.hasAttribute('footer')) return cfg.getAttribute('footer') ?? '';
    return 'Engraved with HKL Composer';
  }

  setFooter(footer: string): void {
    /* Always write the attribute so the user's explicit choice (including
       empty string = suppress) is persisted. */
    const HKL_NS = 'https://hexkeylab.com/ns/mei';
    let cfg = this.doc.getElementsByTagNameNS(HKL_NS, 'config')[0];
    if (!cfg) {
      ensureExpressionDefaults(this.doc);
      cfg = this.doc.getElementsByTagNameNS(HKL_NS, 'config')[0];
    }
    cfg?.setAttribute('footer', footer);
  }

  getKeySig(): string {
    const sd = this.doc.querySelector("scoreDef");
    return sd?.getAttribute("key.sig") ?? "0";
  }

  setKeySig(sig: string): void {
    const sd = this.doc.querySelector("scoreDef");
    if (!sd) return;
    sd.setAttribute("key.sig", sig);
    /* keySigAt()/keyModeAt() resolve through the cached meter table, whose
       keyByEl map is seeded from these head attributes — a stale cache would
       keep reporting the OLD key for every measure. */
    this.invalidateMeterCache();
  }

  /** Read whether the key signature is being used as major or relative minor.
   *  Stored as standard MEI @mode on <scoreDef>. Defaults to 'major' when
   *  absent so pre-keyMode .hkc files load unchanged. */
  getKeyMode(): 'major' | 'minor' {
    const sd = this.doc.querySelector("scoreDef");
    return sd?.getAttribute("mode") === "minor" ? "minor" : "major";
  }

  setKeyMode(mode: 'major' | 'minor'): void {
    const sd = this.doc.querySelector("scoreDef");
    if (!sd) return;
    sd.setAttribute("mode", mode);
    this.invalidateMeterCache(); /* see setKeySig */
  }

  /** The id of `state`'s row in the score's table of layout states, added
   *  when the table has none for it (@hkl/notation/layout-table.js). */
  internLayoutState(state: LayoutState): string {
    return internLayoutState(this.doc, state);
  }

  /** Document-level "show HEJI accidentals" flag. Render-only display state. */
  getHejiEnabled(): boolean {
    return getHejiEnabled(this.doc);
  }

  setHejiEnabled(on: boolean): void {
    setHejiEnabled(this.doc, on);
  }

  /** Document-level "ignore lattice color" flag. Render-only display state:
   *  when on, noteheads draw plain black. */
  getIgnoreColor(): boolean {
    return getIgnoreColor(this.doc);
  }

  setIgnoreColor(on: boolean): void {
    setIgnoreColor(this.doc, on);
  }

  /** Document-level "page size" percentage (60–160, default 100). Scales the
   *  page rectangle in Composer's page view; notation stays at the crisp zoom
   *  size, so the score's size relative to the page changes. */
  getPageScale(): number {
    return getPageScale(this.doc);
  }

  setPageScale(pct: number): void {
    setPageScale(this.doc, pct);
  }

  /** True iff the score contains at least one <note> element. Used by the
   *  retune flow to decide whether changing tuning mode needs the warn+migrate
   *  path vs. a silent overwrite. */
  hasNotes(): boolean {
    return this.doc.querySelector('note') !== null;
  }

  getTimeSig(): { count: number; unit: number } {
    const sd = this.doc.querySelector("scoreDef");
    const count = parseInt(sd?.getAttribute("meter.count") ?? "4", 10);
    const unit = parseInt(sd?.getAttribute("meter.unit") ?? "4", 10);
    return { count, unit };
  }

  /** Set the time signature. On any meter change, per-measure truncation
   *  walks each layer and shortens/drops content that doesn't fit the new
   *  measure's tick budget. Measure count is preserved; enlarging is a
   *  no-op except for re-normalizing placeholders to the new duration. */
  setTimeSig(count: number, unit: number, opts?: MeterOpts): void {
    const sd = this.doc.querySelector("scoreDef");
    if (!sd) return;
    const prevCount = parseInt(sd.getAttribute("meter.count") ?? "4", 10);
    const prevUnit = parseInt(sd.getAttribute("meter.unit") ?? "4", 10);
    sd.setAttribute("meter.count", String(count));
    sd.setAttribute("meter.unit", String(unit));
    applyMeterOpts(sd, opts);
    /* Head meter changed → the cached per-measure budgets are stale. (truncate
       below also invalidates via normalizePlaceholdersAll, but invalidate here
       too so any read between this point and truncate sees the new budget.) */
    this.invalidateMeterCache();
    if (count !== prevCount || unit !== prevUnit) {
      /* Capture look-forward anchors BEFORE truncation so the cursor can
         re-seat onto the first surviving element afterwards (truncate may
         drop content the cursor pointed at). Auto-autofill is disabled
         (see autofill docblock below); the doc-wide fill sweep that used
         to ride along on a meter change is no longer triggered here. */
      const v = this.currentVoice;
      const flat = this.flatChildren(v);
      const c = this.cursors[v];
      const lookForward: Element[] = c < flat.length ? flat.slice(c) : [];
      this.truncateOverflowingMeasures();
      normalizeTies(this);
      this.reanchorCursorAfter(v, lookForward);
    }
  }

  getTempo(): { bpm: number; unit: string; dots: number; text: string } {
    const t = this.doc.querySelector("tempo");
    const bpm = parseInt(
      t?.getAttribute("mm") ?? t?.getAttribute("midi.bpm") ?? "120",
      10,
    );
    const unit = t?.getAttribute("mm.unit") ?? "4";
    const dots = parseInt(t?.getAttribute("mm.dots") ?? "0", 10);
    const text = (t?.textContent ?? "").replace(/\s+$/, "");
    return { bpm, unit, dots, text };
  }

  setTempo(
    bpm: number,
    mmUnit: "1" | "2" | "4" | "8",
    dots: 0 | 1,
    text = "",
  ): void {
    let t = this.doc.querySelector("tempo");
    if (!t) {
      const firstMeasure = this.doc.querySelector("measure");
      if (!firstMeasure) return;
      t = el(this.doc, "tempo", { tstamp: "1", staff: "1" });
      firstMeasure.insertBefore(t, firstMeasure.firstChild);
    }
    t.setAttribute("mm", String(bpm));
    t.setAttribute("mm.unit", mmUnit);
    t.setAttribute("midi.bpm", String(bpm));
    if (dots > 0) t.setAttribute("mm.dots", String(dots));
    else t.removeAttribute("mm.dots");
    /* Tempo text rendered with a trailing space so the metronome glyph follows.
       Verovio renders text content + auto-formatted "♩ = 120" from mm/mm.unit. */
    t.textContent = text ? text + " " : "";
  }

  /* ── measure-aware structural helpers ─────────────────────────────────── */

  /** Every `<measure>` in document order, `<ending>`-wrapped ones included —
   *  the model's measure coordinate system.
   *
   *  CACHED on the same exact mutation signal as `flatChildren` (Phase D). One
   *  edit asks for this ~17–26 times, each a `querySelectorAll` over the whole
   *  document. Callers treat the result as read-only. */
  allMeasures(): Element[] {
    const ver = this.documentVersion();
    if (this.measuresCache && this.measuresCacheVer === ver) {
      if (indexCheckEnabled() && this.measuresVerifiedVer !== ver) {
        /* Verified ONCE per document version, not once per hit. `ver` was just
           drained from the MutationObserver, so two hits at the same version
           have zero mutation records between them and read the same DOM — a
           second check can only repeat the first. Per-hit checking cost
           O(n) × O(calls), and calls scale with the edit range: a 17-line key
           change on the sonata made 25 121 hits and took 44 s in test mode
           against 1.2 s in production (2026-09-01). */
        const fresh = this.doc.querySelectorAll("measure");
        if (fresh.length !== this.measuresCache.length) {
          throw new Error(
            `allMeasures cache stale: ${this.measuresCache.length} cached vs ${fresh.length} fresh`,
          );
        }
        for (let i = 0; i < fresh.length; i++) {
          if (fresh[i] !== this.measuresCache[i]) {
            throw new Error(`allMeasures cache stale at index ${i}`);
          }
        }
        this.measuresVerifiedVer = ver;
      }
      return this.measuresCache;
    }
    const built = Array.from(this.doc.querySelectorAll("measure"));
    this.measuresCache = built;
    this.measuresCacheVer = ver;
    return built;
  }

  /** Returns the xml:id of the <staff> the given voice maps to, in the
   *  first measure. Cursor overlay uses this for the pathological "no
   *  flat-children at all" fallback. */
  getStaffIdForVoice(voice: Voice): string | null {
    const measure = this.allMeasures()[0];
    if (!measure) return null;
    return this.staffIdInMeasure(measure, voice);
  }

  /** Returns the xml:id of the <staff> the cursor is currently "in" — the
   *  staff for the voice in the measure containing the element at the
   *  cursor (or just before it). When the voice is entirely empty (no
   *  placeholders even — shouldn't happen post-normalize), falls back to
   *  the first measure. */
  getStaffIdAtCursor(voice?: Voice): string | null {
    const v = voice ?? this.currentVoice;
    const c = this.cursors[v];
    const flat = this.flatChildren(v);
    let measure: Element | null = null;
    const target = c < flat.length ? flat[c] : c > 0 ? flat[c - 1] : null;
    if (target) measure = target.closest("measure");
    if (!measure) measure = this.allMeasures()[0] ?? null;
    if (!measure) return null;
    return this.staffIdInMeasure(measure, v);
  }

  private staffIdInMeasure(measure: Element, voice: Voice): string | null {
    const staffN = this.staffForVoice(voice);
    const staff = Array.from(measure.querySelectorAll("staff")).find(
      (s) => s.getAttribute("n") === String(staffN),
    );
    return staff?.getAttribute("xml:id") ?? null;
  }

  /** Total ticks in one measure under the SCORE-DEFAULT meter (the head
   *  `<scoreDef>`). Retained as the default-budget alias for the many sites
   *  that legitimately want the score default; for a SPECIFIC measure's budget
   *  use `measureTicksAt(mi)`. Under a single-meter doc the two are identical. */
  measureTicks(): number {
    const { count, unit } = this.getTimeSig();
    return count * (64 / unit);
  }

  /** Drop the cached meter table. Call after any change to the measure set or
   *  to a meter (head or in-section override). normalizePlaceholdersAll() and
   *  the meter setters call this; most callers get it for free because nearly
   *  every structural mutation ends in normalizePlaceholdersAll(). */
  invalidateMeterCache(): void {
    this.meterCache = null;
    /* The voice index depends on the measure set + meter + content; all of
       those changes reach here (directly or via normalizePlaceholdersAll), so
       this is the single invalidation point for the navigation index too. */
    this.voiceIndexCache.clear();
    /* The cursor-stop enumeration the index is built from shares that
       dependency set exactly — invalidate the two together. (Both are ALSO
       invalidated exactly, by DOM mutation; this is belt and braces.) */
    this.flatCache.clear();
    this.measuresCache = null;
    /* Safe default for the render dirty-range (Phase B3): every structural /
       meter mutation reaches here, so resetting to 'all' guarantees an
       unconverted edit full-renders. Converted mutations narrow this AFTER
       their final normalizePlaceholdersAll(). See `renderDirty`. */
    this.renderDirty = 'all';
  }

  /** Lazily build the per-measure tick table. Walks the single `<section>`'s
   *  `<scoreDef>` overrides + `<measure>` nodes in document order, tracking the
   *  meter in effect (seeded from the head `<scoreDef>`). An in-section
   *  `<scoreDef>` with `@meter.count`/`@meter.unit` changes the budget from
   *  that point forward (MEI 5 idiom — see roadmap §10). With no overrides
   *  (the only case until Phase 4.2 lands), every measure gets the head
   *  budget, so this is byte-for-byte equivalent to the old global path. */
  private meterTable(): {
    measures: Element[];
    perMeasure: number[];
    prefix: number[];
    budgetByEl: Map<Element, number>;
    meterByEl: Map<Element, MeterInfo>;
    keyByEl: Map<Element, { sig: string; mode: 'major' | 'minor' }>;
  } {
    if (this.meterCache) return this.meterCache;
    const headSd = this.doc.querySelector('scoreDef');
    const head = this.getTimeSig();
    let count = head.count;
    let unit = head.unit;
    let sym: MeterSym = readMeterSym(headSd);
    let beatGroups: number[] | null = readBeatGroups(headSd);
    let keySig = this.getKeySig();
    let keyMode = this.getKeyMode();
    const measures: Element[] = [];
    const perMeasure: number[] = [];
    const budgetByEl = new Map<Element, number>();
    const meterByEl = new Map<Element, MeterInfo>();
    const keyByEl = new Map<Element, { sig: string; mode: 'major' | 'minor' }>();
    const section = this.doc.querySelector('section');
    /* scoreDef + measure nodes in document order. The head scoreDef lives
       under <score> (outside <section>) so it is not matched here — it seeds
       count/unit/key above. An in-section <scoreDef> overrides meter and/or
       key from that point forward (MEI 5 idiom — see roadmap §10). Measures
       nested in <ending> wrappers are still matched (querySelectorAll is
       depth-agnostic) and stay in order. */
    const nodes = section
      ? Array.from(section.querySelectorAll('scoreDef, measure'))
      : this.allMeasures();
    for (const node of nodes) {
      if (node.localName === 'scoreDef') {
        const c = node.getAttribute('meter.count');
        const u = node.getAttribute('meter.unit');
        /* A scoreDef that TOUCHES meter (has count and/or unit) resets the full
           meter descriptor — count, unit, sym, and beat-groups — from this node
           (absent sym/beat-groups = cleared). A pure key-only override leaves
           the running meter (incl. sym/groups) untouched. Mirrors how the
           setters write count+unit+sym+groups together. */
        if (c !== null || u !== null) {
          if (c) count = parseInt(c, 10);
          if (u) unit = parseInt(u, 10);
          sym = readMeterSym(node);
          beatGroups = readBeatGroups(node);
        }
        const ks = node.getAttribute('key.sig');
        if (ks !== null) keySig = ks;
        const km = node.getAttribute('mode');
        if (km === 'major' || km === 'minor') keyMode = km;
      } else {
        /* Pickup/anacrusis: a measure may carry an explicit reduced tick budget
           (hkl:pickup-ticks) that overrides the meter's count*unit budget while
           the displayed meter stays full. */
        const meterTicks = count * (64 / unit);
        const ticks = readPickupTicks(node) ?? meterTicks;
        measures.push(node);
        perMeasure.push(ticks);
        budgetByEl.set(node, ticks);
        meterByEl.set(node, { count, unit, sym, beatGroups });
        keyByEl.set(node, { sig: keySig, mode: keyMode });
      }
    }
    const prefix: number[] = new Array(measures.length + 1);
    prefix[0] = 0;
    for (let i = 0; i < measures.length; i++) prefix[i + 1] = prefix[i] + perMeasure[i];
    this.meterCache = { measures, perMeasure, prefix, budgetByEl, meterByEl, keyByEl };
    return this.meterCache;
  }

  /** Tick budget of measure `mi` (its meter's ticks-per-measure). Out-of-range
   *  indices fall back to the score-default budget (used for the synthetic
   *  "one past the last measure" slot). */
  measureTicksAt(mi: number): number {
    const t = this.meterTable();
    if (mi < 0 || mi >= t.perMeasure.length) return this.measureTicks();
    return t.perMeasure[mi];
  }

  /** Absolute tick at the START of measure `mi` — the cumulative sum of all
   *  earlier measures' budgets. `measureStartTick(measureCount)` is the score's
   *  total tick length. Replaces the old uniform `mi * measureTicks()`. */
  measureStartTick(mi: number): number {
    const t = this.meterTable();
    if (mi <= 0) return 0;
    if (mi >= t.prefix.length) return t.prefix[t.prefix.length - 1];
    return t.prefix[mi];
  }

  /** Measure index whose span contains absolute tick `tAbs` (the largest `mi`
   *  with `measureStartTick(mi) <= tAbs`). Replaces `Math.floor(tAbs / W)`. */
  measureIdxAtTick(tAbs: number): number {
    const t = this.meterTable();
    const n = t.measures.length;
    if (n === 0) return 0;
    /* prefix is monotonic non-decreasing; linear scan is fine (measure counts
       are small) and avoids binary-search edge cases at exact boundaries. */
    let mi = 0;
    for (let i = 0; i < n; i++) {
      if (t.prefix[i] <= tAbs + TICK_EPS) mi = i;
      else break;
    }
    return mi;
  }

  /** The one-time migration of a legacy `.hkc`, whose notes were lattice
   *  cells (`data-q` / `data-r`) of one layout pinned in the header
   *  (`<hkl:layoutReq>`), anchored per measure by the key signature.
   *
   *  Each such note becomes its record: what that cell sounded under the file's
   *  tuning, mapping and banding, with the home band the key gave its measure
   *  (the band of the key's tonic, where the layout reads one). Its spelling is
   *  the one that layout gave the cell. Its layout state is the file's mode,
   *  mapping and banding with the ref on the key tonic of its measure, which is
   *  where the key-signature anchoring ends up: as a ref a sync can apply. A
   *  legacy file has no alignment to record.
   *
   *  Exact, and the last place a key signature decides a pitch. Idempotent: a
   *  migrated document has no cells and no `<hkl:layoutReq>`, and every note
   *  of it has a record. */
  private migrateLegacyCells(): void {
    const legacy = takeLegacyLayout(this.doc);
    const { mode, mapping, banded } = legacy ?? { mode: '5' as const, mapping: 'euler' as const, banded: true };
    const anchored = readsAnchor(mode, banded);
    this.allMeasures().forEach((measure, mi) => {
      const cells = Array.from(measure.querySelectorAll('note')).filter(
        (n) => !n.hasAttribute(PITCH_ATTR) && n.hasAttribute('data-q') && n.hasAttribute('data-r'));
      if (cells.length === 0) return;
      const tonic = findTonicCoord(keySigToTonic(this.keySigAt(mi), this.keyModeAt(mi)), mapping);
      const anchor = anchored ? anchorOf(tonic.q, tonic.r, mapping) : 0;
      const layout = internLayoutState(this.doc, { mode, mapping, banded, ref: { q: tonic.q, r: tonic.r } });
      for (const n of cells) {
        const q = parseInt(n.getAttribute('data-q')!, 10), r = parseInt(n.getAttribute('data-r')!, 10);
        if (!Number.isFinite(q) || !Number.isFinite(r)) continue;
        setNoteRecord(n, recordAt(q, r, { mode, mapping, anchor, banded }));
        n.setAttribute(FIFTH_ATTR, String(fifthIndex(noteName(q, r, mapping, anchor, banded))));
        n.setAttribute(LAYOUT_ATTR, layout);
        /* a collapsed trill keeps its upper note's cell on the lower one */
        const tq = parseInt(n.getAttribute('data-hkl-trill-q') ?? '', 10), tr = parseInt(n.getAttribute('data-hkl-trill-r') ?? '', 10);
        if (Number.isFinite(tq) && Number.isFinite(tr)) n.setAttribute(TRILL_PITCH_ATTR, pitchKey(recordAt(tq, tr, { mode, mapping, anchor, banded })));
      }
    });
    for (const n of Array.from(this.doc.querySelectorAll('note'))) {
      n.removeAttribute('data-q');
      n.removeAttribute('data-r');
      n.removeAttribute('data-hkl-trill-q');
      n.removeAttribute('data-hkl-trill-r');
      if (n.hasAttribute(PITCH_ATTR)) continue;
      /* A note that never had a cell is its spelling, as an Equal note from no
         layout (what a MusicXML import is), so that every note has a record. */
      const spec = noteSpecOfSpelling(n.getAttribute('pname') ?? 'c', getNoteAlter(n), parseInt(n.getAttribute('oct') ?? '4', 10));
      n.setAttribute(PITCH_ATTR, spec.pitch);
      n.setAttribute(FIFTH_ATTR, String(spec.fifth));
    }
  }

  /** Rewrite each note's baked colors (@color ink, data-light-color) from its
   *  record: color is one function of the pitch and the orientation of the
   *  layout it came from (@hkl/shared/keycolor.js), so the baked values are a
   *  cache. Run on load, so a file written under an earlier color rule opens
   *  in the current one. A note whose @color isn't a lattice ink (an import's
   *  plain black) keeps it. */
  recolorNotes(): void {
    for (const n of Array.from(this.doc.querySelectorAll('note'))) {
      const color = n.getAttribute('color');
      if (color === null || sanctionedLightForInk(color) === null) continue;
      const rec = noteRecord(n);
      if (!rec) continue;
      const ink = recordInkHex(rec), light = recordLightHex(rec);
      if (color !== ink) n.setAttribute('color', ink);
      if (n.getAttribute('data-light-color') !== light) n.setAttribute('data-light-color', light);
    }
  }

  /** Index of a `<measure>` element in document order, or -1. */
  measureIdxOf(measure: Element): number {
    return this.meterTable().measures.indexOf(measure);
  }

  /** The `<measure>` ancestor of an arbitrary node (layer/staff/etc.), or null. */
  measureElementOf(node: Element | null): Element | null {
    let n: Element | null = node;
    while (n && n.localName !== 'measure') n = n.parentElement;
    return n;
  }

  /** Tick budget for the measure containing `layer`. Falls back to the
   *  score-default budget if the layer has no measure ancestor (defensive). */
  measureTicksForLayer(layer: Element): number {
    const m = this.measureElementOf(layer);
    if (!m) return this.measureTicks();
    const b = this.meterTable().budgetByEl.get(m);
    return b ?? this.measureTicks();
  }

  /** Meter (count, unit) in effect at measure `mi` (nearest in-section
   *  `<scoreDef>` meter override at or before `mi`, else the head). */
  meterAt(mi: number): MeterInfo {
    const t = this.meterTable();
    if (mi < 0 || mi >= t.measures.length) return this.getMeterInfo();
    return t.meterByEl.get(t.measures[mi]) ?? this.getMeterInfo();
  }

  /** The score-default meter descriptor (head `<scoreDef>`), incl. symbol +
   *  beat-groups. The head fallback for `meterAt` out-of-range queries. */
  /** The meter in effect at measure `mi` as beaming/rest-alignment info —
   *  what anything aligning to beats must use (`readTimeSig` is the head
   *  `<scoreDef>` only). O(measures); callers looping over measures should
   *  take `measureTimeSigs(doc)` once instead. */
  timeSigAt(mi: number): TimeSigInfo {
    const m = this.allMeasures()[mi];
    return (m && measureTimeSigs(this.doc).get(m)) || readTimeSig(this.doc);
  }

  getMeterInfo(): MeterInfo {
    const headSd = this.doc.querySelector('scoreDef');
    const { count, unit } = this.getTimeSig();
    return { count, unit, sym: readMeterSym(headSd), beatGroups: readBeatGroups(headSd) };
  }

  /** Key signature in effect at measure `mi` (nearest in-section `<scoreDef>`
   *  key override at or before `mi`, else the head). */
  keySigAt(mi: number): string {
    const t = this.meterTable();
    if (mi < 0 || mi >= t.measures.length) return this.getKeySig();
    return t.keyByEl.get(t.measures[mi])?.sig ?? this.getKeySig();
  }

  /** Key mode (major/minor) in effect at measure `mi`. */
  keyModeAt(mi: number): 'major' | 'minor' {
    const t = this.meterTable();
    if (mi < 0 || mi >= t.measures.length) return this.getKeyMode();
    return t.keyByEl.get(t.measures[mi])?.mode ?? this.getKeyMode();
  }

  /** Key signature in effect for the `<measure>` element (used by the accidental
   *  pipeline, which walks measures in document order). */
  keySigForMeasure(measure: Element): string {
    return this.meterTable().keyByEl.get(measure)?.sig ?? this.getKeySig();
  }

  /* ── instrument table ─────────────────────────────────────────────────────
     The flat voice index ↔ (instrument, staff, layer) map. Mirrors the meter
     table (lazy cache + central invalidation). For the historic single-piano
     doc this is one implicit 2-staff instrument, reproducing the v1→s1l1 …
     v4→s2l2 mapping exactly — so every site routed through staffForVoice /
     layerForVoice is byte-identical on pre-multi-instrument docs. */

  /** Drop the cached instrument table. Call after any change to the head
   *  `<scoreDef>`'s staffGrp set (add/remove instrument). normalizePlaceholdersAll
   *  calls this, so most callers get it for free. */
  invalidateInstrumentCache(): void {
    this.instrCache = null;
  }

  /** Lazily build the instrument table from the head `<scoreDef>`'s root
   *  `<staffGrp>`. Two shapes are recognized:
   *   • IMPLICIT (old/default doc): the root staffGrp's direct children are
   *     `<staffDef>`s → ONE instrument ("Piano"), the root staffGrp itself.
   *     This shape is never rewritten on load (byte-identity for legacy .hkc).
   *   • EXPLICIT: the root staffGrp's children are nested `<staffGrp>`s, one per
   *     instrument; each carries a `<label>` naming the instrument (its identity).
   *  Staff @n is global-sequential across instruments in document order; each
   *  staff contributes 2 voices (layer 1 then 2). */
  private instrumentTable(): {
    instruments: InstrumentEntry[];
    staffForVoice: number[];
    layerForVoice: number[];
    instrForVoice: number[];
    staffNToInstr: Map<number, InstrumentEntry>;
    totalVoices: number;
    totalStaves: number;
  } {
    if (this.instrCache) return this.instrCache;
    const head = this.doc.querySelector('scoreDef');
    const rootGrp = head?.querySelector('staffGrp') ?? null;
    const instruments: InstrumentEntry[] = [];
    if (rootGrp) {
      const nestedGrps = Array.from(rootGrp.children).filter(
        (c) => c.localName === 'staffGrp',
      );
      /* Nested groups present → each is an instrument; else the root staffGrp
         (with its direct <staffDef>s) is the single implicit instrument. */
      const grpEls = nestedGrps.length > 0 ? nestedGrps : [rootGrp];
      let idx = 0;
      for (const grp of grpEls) {
        const staffNs = Array.from(grp.children)
          .filter((c) => c.localName === 'staffDef')
          .map((d) => parseInt(d.getAttribute('n') ?? '0', 10))
          .filter((n) => n > 0);
        if (staffNs.length === 0) continue;
        const labelEl = Array.from(grp.children).find((c) => c.localName === 'label');
        const name =
          labelEl?.textContent?.trim() ||
          (idx === 0 ? 'Piano' : `Instrument ${idx + 1}`);
        instruments.push({
          index: idx,
          name,
          staffGrp: grp,
          staffNs,
          voiceBase: 0,
          voiceCount: 0,
        });
        idx++;
      }
    }
    /* 1-based flat voice arrays (index 0 unused, matching 1-based voices). */
    const staffForVoice: number[] = [0];
    const layerForVoice: number[] = [0];
    const instrForVoice: number[] = [0];
    const staffNToInstr = new Map<number, InstrumentEntry>();
    let voice = 1;
    let totalStaves = 0;
    for (const inst of instruments) {
      inst.voiceBase = voice;
      for (const staffN of inst.staffNs) {
        staffNToInstr.set(staffN, inst);
        totalStaves++;
        for (const layerN of [1, 2]) {
          staffForVoice[voice] = staffN;
          layerForVoice[voice] = layerN;
          instrForVoice[voice] = inst.index;
          voice++;
        }
      }
      inst.voiceCount = voice - inst.voiceBase;
    }
    this.instrCache = {
      instruments,
      staffForVoice,
      layerForVoice,
      instrForVoice,
      staffNToInstr,
      totalVoices: voice - 1,
      totalStaves,
    };
    return this.instrCache;
  }

  /** The score's instruments in document order. */
  instruments(): readonly InstrumentEntry[] {
    return this.instrumentTable().instruments;
  }

  /** Global `<staff>` @n that flat voice `v` lives on (defaults to 1). */
  staffForVoice(v: number): number {
    return this.instrumentTable().staffForVoice[v] ?? 1;
  }

  /** Layer @n (1|2) that flat voice `v` lives on (defaults to 1). */
  layerForVoice(v: number): number {
    return this.instrumentTable().layerForVoice[v] ?? 1;
  }

  /** The OTHER voice on the same staff as `v` — the one sharing its staff @n on
   *  the other layer @n — or null when that staff carries only one voice.
   *  Derived from the instrument table rather than assumed to be `v ± 1`, so it
   *  stays correct for any instrument layout. */
  siblingVoiceOf(v: Voice): Voice | null {
    const staff = this.staffForVoice(v);
    const layer = this.layerForVoice(v);
    const total = this.totalVoices();
    for (let o = 1 as Voice; o <= total; o++) {
      if (o !== v && this.staffForVoice(o) === staff && this.layerForVoice(o) !== layer) return o;
    }
    return null;
  }

  /** The instrument owning flat voice `v` (defaults to the first instrument). */
  instrumentOf(v: number): InstrumentEntry {
    const t = this.instrumentTable();
    return t.instruments[t.instrForVoice[v] ?? 0] ?? t.instruments[0];
  }

  /** Flat voice indices belonging to instrument `i`, in order. */
  voicesForInstrument(i: number): number[] {
    const inst = this.instrumentTable().instruments[i];
    if (!inst) return [];
    return Array.from({ length: inst.voiceCount }, (_, k) => inst.voiceBase + k);
  }

  /** Total voices across all instruments (4 for the default doc). */
  totalVoices(): number {
    return this.instrumentTable().totalVoices;
  }

  /** Total staves across all instruments (2 for the default doc). */
  totalStaves(): number {
    return this.instrumentTable().totalStaves;
  }

  /* ── instrument mutations ──────────────────────────────────────────────────
     Add/remove an instrument: structural edits to the head <scoreDef>'s
     staffGrp set + every measure's <staff> blocks. The first add PROMOTES the
     implicit single-piano shape into nested form; a remove that leaves a sole
     default piano DEMOTES back to the implicit shape, so add-then-remove
     round-trips to byte-identical original MEI. */

  /** Append a `<staff n=N>` (2 empty layers) for each of `staffNs` to
   *  `measure`, keeping `<staff>` elements in ascending-@n document order. */
  private addStavesToMeasure(measure: Element, staffNs: number[]): void {
    for (const staffN of staffNs) {
      const staff = el(this.doc, "staff", { n: staffN, "xml:id": newId("s") });
      staff.appendChild(el(this.doc, "layer", { n: 1, "xml:id": newId("l") }));
      staff.appendChild(el(this.doc, "layer", { n: 2, "xml:id": newId("l") }));
      const after = Array.from(measure.querySelectorAll("staff")).find(
        (s) => parseInt(s.getAttribute("n") ?? "0", 10) > staffN,
      );
      const lastStaff = Array.from(measure.querySelectorAll("staff")).pop() ?? null;
      if (after) measure.insertBefore(staff, after);
      else if (lastStaff) measure.insertBefore(staff, lastStaff.nextSibling);
      else measure.appendChild(staff);
    }
  }

  /** Add a new instrument (1- or 2-staff) after the existing ones. Promotes the
   *  implicit single-piano shape to nested form on the first add. Default
   *  clefs: G/2 (+ F/4 for the bottom staff of a grand staff). */
  addInstrument(opts: { name: string; staffCount: 1 | 2 }): void {
    const head = this.doc.querySelector("scoreDef");
    let root = head?.querySelector("staffGrp") ?? null;
    if (!head || !root) return;
    /* Promote the implicit shape → nested, making the existing piano the first
       instrument. (Direct <staffDef> children ⇒ implicit shape.) The implicit
       instrument's identity is its `<label>` (default "Piano"). */
    if (Array.from(root.children).some((c) => c.localName === "staffDef")) {
      const newRoot = this.doc.createElementNS(MEI_NS, "staffGrp");
      head.replaceChild(newRoot, root);
      if (!Array.from(root.children).some((c) => c.localName === "label")) {
        const lbl = el(this.doc, "label");
        lbl.textContent = "Piano";
        root.insertBefore(lbl, root.firstChild);
      }
      newRoot.appendChild(root);
      root = newRoot;
    }
    const existingNs = Array.from(root.querySelectorAll("staffDef"))
      .map((d) => parseInt(d.getAttribute("n") ?? "0", 10));
    let nextN = (existingNs.length ? Math.max(...existingNs) : 0) + 1;
    const grp = this.doc.createElementNS(MEI_NS, "staffGrp");
    if (opts.staffCount === 2) {
      grp.setAttribute("symbol", "brace");
      grp.setAttribute("bar.thru", "true");
    }
    const lbl = el(this.doc, "label");
    lbl.textContent = opts.name;
    grp.appendChild(lbl);
    const newStaffNs: number[] = [];
    for (let s = 0; s < opts.staffCount; s++) {
      const n = nextN++;
      newStaffNs.push(n);
      const bottom = opts.staffCount === 2 && s === 1;
      grp.appendChild(el(this.doc, "staffDef", {
        n, lines: 5,
        "clef.shape": bottom ? "F" : "G",
        "clef.line": bottom ? "4" : "2",
      }));
    }
    root.appendChild(grp);
    for (const m of this.allMeasures()) this.addStavesToMeasure(m, newStaffNs);
    this.invalidateInstrumentCache();
    normalizeTies(this);
    this.normalizePlaceholdersAll();
    this.ensureCursorSlots();
  }

  /** Remove instrument `i`: drop its staffGrp + per-measure staves + its
   *  control events, renumber the survivors, then demote if a sole default
   *  piano remains. Resets the cursor (voice identity shifts on renumber). */
  removeInstrument(i: number): void {
    const insts = this.instruments();
    if (i < 0 || i >= insts.length || insts.length <= 1) return;
    const inst = insts[i];
    const drop = new Set(inst.staffNs);
    inst.staffGrp.parentNode?.removeChild(inst.staffGrp);
    for (const m of this.allMeasures()) {
      for (const s of Array.from(m.querySelectorAll("staff"))) {
        if (drop.has(parseInt(s.getAttribute("n") ?? "0", 10))) s.parentNode?.removeChild(s);
      }
    }
    for (const ce of Array.from(this.doc.querySelectorAll(
      "dynam, dir, hairpin, pedal, tempo, octave, trill, fermata, breath",
    ))) {
      const sn = parseInt(ce.getAttribute("staff") ?? "0", 10);
      if (drop.has(sn)) ce.parentNode?.removeChild(ce);
    }
    this.renumberStaves();
    this.maybeDemoteToImplicit();
    this.invalidateInstrumentCache();
    this.currentVoice = 1;
    this.cursors = {};
    normalizeTies(this);
    this.normalizePlaceholdersAll();
    this.ensureCursorSlots();
  }

  /** Reorder the instruments to `order` (a permutation of the current instrument
   *  indices, top-to-bottom). Re-sequences the nested `<staffGrp>`s, then
   *  renumbers staves + remaps `@staff` + reorders each measure's `<staff>`
   *  (content travels). Resets the cursor (voice identity shifts). No-op unless
   *  there are ≥2 instruments and `order` is a full permutation. */
  reorderInstruments(order: number[]): void {
    const head = this.doc.querySelector("scoreDef");
    const root = head?.querySelector("staffGrp");
    if (!root) return;
    const groups = Array.from(root.children).filter((c) => c.localName === "staffGrp");
    if (groups.length < 2 || order.length !== groups.length) return;
    const seen = new Set(order);
    if (seen.size !== groups.length || order.some((i) => i < 0 || i >= groups.length)) return;
    /* appendChild moves each group to the end; iterating `order` rebuilds it. */
    for (const idx of order) root.appendChild(groups[idx]);
    this.renumberStaves();
    this.invalidateInstrumentCache();
    this.currentVoice = 1;
    this.cursors = {};
    normalizeTies(this);
    this.normalizePlaceholdersAll();
    this.ensureCursorSlots();
  }

  /** Renumber all `<staffDef>` globally 1..N (document order) and remap every
   *  `<staff>` @n and control-event @staff to match. */
  private renumberStaves(): void {
    const head = this.doc.querySelector("scoreDef");
    const root = head?.querySelector("staffGrp");
    if (!root) return;
    const staffDefs = Array.from(root.querySelectorAll("staffDef"));
    const map = new Map<number, number>();
    staffDefs.forEach((d, k) => map.set(parseInt(d.getAttribute("n") ?? "0", 10), k + 1));
    staffDefs.forEach((d, k) => d.setAttribute("n", String(k + 1)));
    const remap = (n: number) => map.get(n) ?? n;
    for (const m of this.allMeasures()) {
      const updates = Array.from(m.querySelectorAll("staff"))
        .map((s) => [s, remap(parseInt(s.getAttribute("n") ?? "0", 10))] as const);
      for (const [s, n] of updates) s.setAttribute("n", String(n));
      /* Re-order the <staff> elements (content travels with them) so document
         order matches ascending @n — needed after an instrument REORDER, where
         the new @n no longer matches the existing element order. */
      const staves = Array.from(m.querySelectorAll("staff"))
        .sort((a, b) => parseInt(a.getAttribute("n") ?? "0", 10) - parseInt(b.getAttribute("n") ?? "0", 10));
      for (const s of staves) m.appendChild(s);
    }
    for (const ce of Array.from(this.doc.querySelectorAll(
      "dynam, dir, hairpin, pedal, tempo, octave, trill, fermata, breath",
    ))) {
      const a = ce.getAttribute("staff");
      if (a === null) continue;
      ce.setAttribute("staff", a.trim().split(/\s+/).map((t) => String(remap(parseInt(t, 10)))).join(" "));
    }
  }

  /** If exactly one instrument remains and it's the default 2-staff "Piano" in
   *  nested form, unwrap it back to the implicit root-staffGrp shape (strips the
   *  <label> added by promote) so add-then-remove round-trips to the byte-
   *  identical original MEI. Keyed on the label being the default "Piano"; a
   *  renamed single instrument stays in nested form (its name is meaningful). */
  private maybeDemoteToImplicit(): void {
    const head = this.doc.querySelector("scoreDef");
    const root = head?.querySelector("staffGrp");
    if (!head || !root) return;
    const nested = Array.from(root.children).filter((c) => c.localName === "staffGrp");
    if (nested.length !== 1) return;
    const only = nested[0];
    const staffDefs = Array.from(only.children).filter((c) => c.localName === "staffDef");
    if (staffDefs.length !== 2) return;
    const labelEls = Array.from(only.children).filter((c) => c.localName === "label");
    const name = labelEls[0]?.textContent?.trim() || "Piano";
    if (name !== "Piano") return;
    for (const lbl of labelEls) only.removeChild(lbl);
    head.replaceChild(only, root);
  }

  /** Ensure an in-section `<scoreDef>` override sits immediately before measure
   *  `mi` and return it. For `mi <= 0` returns the head `<scoreDef>` (the score
   *  default — no override node needed). Reuses an existing override scoreDef
   *  that is already the measure's previous section sibling. Mirrors the
   *  `<ending>`/`<sb>` ref-walk used by insertMeasureAt. */
  private ensureScoreDefBefore(mi: number): Element | null {
    const head = this.doc.querySelector('scoreDef');
    if (mi <= 0) return head;
    const measures = this.allMeasures();
    if (mi >= measures.length) return head;
    const section = this.doc.querySelector('section');
    if (!section || !head) return head;
    /* The measure may be wrapped in an <ending>; the override must precede the
       whole wrapper so it applies to the wrapper's first measure. */
    let ref: Node = measures[mi];
    while (ref.parentNode && ref.parentNode !== section) ref = ref.parentNode;
    const prev = (ref as Element).previousElementSibling;
    if (prev && prev.localName === 'scoreDef') return prev;
    const sd = this.doc.createElementNS(head.namespaceURI, 'scoreDef');
    section.insertBefore(sd, ref);
    return sd;
  }

  /** Set the time signature effective FROM measure `mi` forward (until the next
   *  existing override). `mi === 0` writes the head scoreDef (= setTimeSig).
   *  Truncates overflow only within the affected span.
   *
   *  Diff-aware: if (count, unit) equals what `mi` already INHERITS (the meter
   *  in effect at `mi-1`), no override is written — and any existing meter
   *  attributes on `mi`'s own override are cleared (so submitting an unchanged
   *  meter never renders a redundant meter change). */
  setMeterAt(mi: number, count: number, unit: number, opts?: MeterOpts): void {
    const sym: MeterSym = opts?.sym ?? null;
    const beatGroups: number[] | null = opts?.beatGroups ?? null;
    if (mi <= 0) { this.setTimeSig(count, unit, { sym, beatGroups }); return; }
    const inherited = this.meterAt(mi - 1);
    const sameAsInherited = inherited.count === count && inherited.unit === unit
      && inherited.sym === sym && beatGroupsEqual(inherited.beatGroups, beatGroups);
    /* Find an existing override sibling without creating one. */
    const existing = this.overrideScoreDefBefore(mi);
    if (sameAsInherited) {
      if (!existing || !existing.hasAttribute('meter.count')) return; /* nothing to do */
      existing.removeAttribute('meter.count');
      existing.removeAttribute('meter.unit');
      existing.removeAttribute('meter.sym');
      existing.removeAttributeNS(HKL_NS, BEAT_GROUPS_ATTR);
      this.pruneEmptyScoreDef(existing);
      this.invalidateMeterCache();
      this.normalizePlaceholdersAll();
      return;
    }
    const sd = this.ensureScoreDefBefore(mi);
    if (!sd) return;
    sd.setAttribute('meter.count', String(count));
    sd.setAttribute('meter.unit', String(unit));
    applyMeterOpts(sd, { sym, beatGroups });
    this.invalidateMeterCache();
    /* Truncate from mi up to (but not including) the next measure that carries
       its own meter override. */
    const hi = this.nextMeterOverrideIdx(mi) - 1;
    const v = this.currentVoice;
    const flat = this.flatChildren(v);
    const c = this.cursors[v];
    const lookForward: Element[] = c < flat.length ? flat.slice(c) : [];
    this.truncateOverflowingMeasuresInRange(mi, hi);
    normalizeTies(this);
    this.reanchorCursorAfter(v, lookForward);
  }

  /** Set the key signature effective FROM measure `mi` forward. `mi === 0`
   *  writes the head scoreDef (= setKeySig + setKeyMode). Notes before `mi`
   *  keep the prior key's spelling; the accidental pipeline resets carry-state
   *  to the new key at `mi` (silent switch — no courtesy naturals).
   *
   *  Diff-aware on the (sig, mode) PAIR. `sig` alone is what renders, so an
   *  unchanged sig still writes no `key.sig` (no redundant courtesy key
   *  signature at `mi`) — but a same-sig mode flip (D major → B minor, both
   *  '2s') must still be recorded: the mode is part of the key the score
   *  states (the key dialog shows it and an export writes it). Such a change
   *  writes `mode` ALONE onto the override scoreDef: `meterTable` reads the
   *  two attributes independently so the running sig is untouched,
   *  `pruneEmptyScoreDef` keeps a node that still has an attribute, and
   *  sectionRestart keys on `key.sig` so no spurious restart appears. */
  setKeySigAt(mi: number, sig: string, mode: 'major' | 'minor'): void {
    /* A key signature decides which accidentals are drawn and nothing else: a
       note's pitch, comma arrows and color are its record's, in every tuning. */
    this.applyKeySigAt(mi, sig, mode);
  }

  private applyKeySigAt(mi: number, sig: string, mode: 'major' | 'minor'): void {
    if (mi <= 0) { this.setKeySig(sig); this.setKeyMode(mode); this.invalidateMeterCache(); return; }
    const inheritedSig = this.keySigAt(mi - 1);
    const inheritedMode = this.keyModeAt(mi - 1);
    const existing = this.overrideScoreDefBefore(mi);
    if (sig === inheritedSig) {
      if (mode === inheritedMode) {
        /* Fully inherited — drop any override attrs we'd previously written. */
        if (existing && (existing.hasAttribute('key.sig') || existing.hasAttribute('mode'))) {
          existing.removeAttribute('key.sig');
          existing.removeAttribute('mode');
          this.pruneEmptyScoreDef(existing);
        }
        this.invalidateMeterCache();
        return;
      }
      /* Same rendered signature, different mode: record the mode only. */
      const sdMode = this.ensureScoreDefBefore(mi);
      if (!sdMode) return;
      sdMode.removeAttribute('key.sig');
      sdMode.setAttribute('mode', mode);
      this.invalidateMeterCache();
      return;
    }
    const sd = this.ensureScoreDefBefore(mi);
    if (!sd) return;
    sd.setAttribute('key.sig', sig);
    sd.setAttribute('mode', mode);
    this.invalidateMeterCache();
  }

  /** Set the meter over the inclusive measure span `[lo, hi]`, then restore the
   *  PRIOR meter at `hi+1` so the change is confined to the span ("bounded
   *  restore after the range"). Each call is diff-aware, so the restore at
   *  `hi+1` self-elides when the span change didn't actually alter what `hi+1`
   *  inherits. Used by selection-driven signature changes (Phase 4a). */
  setMeterRange(lo: number, hi: number, count: number, unit: number, opts?: MeterOpts): void {
    const measures = this.allMeasures();
    if (lo < 0 || lo > hi) return;
    /* Capture what hi+1 currently shows so we can pin it back after the span
       change propagates forward. */
    const after = hi + 1 < measures.length ? this.meterAt(hi + 1) : null;
    this.setMeterAt(lo, count, unit, opts);
    if (after) this.setMeterAt(hi + 1, after.count, after.unit, { sym: after.sym, beatGroups: after.beatGroups });
  }

  /** Set the key signature over the inclusive measure span `[lo, hi]`, restoring
   *  the prior key at `hi+1` (bounded restore — Phase 4a). */
  setKeySigRange(lo: number, hi: number, sig: string, mode: 'major' | 'minor'): void {
    const measures = this.allMeasures();
    if (lo < 0 || lo > hi) return;
    const afterSig = hi + 1 < measures.length ? this.keySigAt(hi + 1) : null;
    const afterMode = hi + 1 < measures.length ? this.keyModeAt(hi + 1) : 'major';
    this.setKeySigAt(lo, sig, mode);
    if (afterSig !== null) this.setKeySigAt(hi + 1, afterSig, afterMode);
  }

  /** The in-section override `<scoreDef>` immediately before measure `mi`, if
   *  one already exists (never creates). */
  private overrideScoreDefBefore(mi: number): Element | null {
    const measures = this.allMeasures();
    if (mi <= 0 || mi >= measures.length) return null;
    const section = this.doc.querySelector('section');
    if (!section) return null;
    let ref: Node = measures[mi];
    while (ref.parentNode && ref.parentNode !== section) ref = ref.parentNode;
    const prev = (ref as Element).previousElementSibling;
    return prev && prev.localName === 'scoreDef' ? (prev as Element) : null;
  }

  /** Remove an in-section override `<scoreDef>` once it carries no attributes
   *  (so reverting a measure to fully-inherited leaves no empty node). */
  private pruneEmptyScoreDef(sd: Element | null): void {
    if (!sd) return;
    if (sd === this.doc.querySelector('scoreDef')) return; /* never the head */
    if (sd.attributes.length === 0) sd.parentNode?.removeChild(sd);
  }

  /** Clef in effect for `voice` at `cursor`: the head `<staffDef>` default,
   *  then every inline `<clef>` of the voice's STAFF carried forward measure by
   *  measure, in time order, up to the cursor's slot (model/clef-slot.ts) — a
   *  clef governs the whole staff, whichever layer it sits in
   *  (notation/staffclefs.ts). In the slot's own measure a clef of this layer
   *  counts when it sits before the slot's insertion point, and a clef of
   *  another layer when its moment is at or before the slot's. Clefs sitting
   *  AT the slot count — they are what the next note typed there is drawn
   *  in — unless listed in `exclude` (the slot's own clefs, for the "what
   *  would be inherited without them" question). At a barline slot the walk
   *  covers the previous measure's tail run AND the next measure's head run
   *  (both spellings). */
  private effectiveClefForVoice(voice: Voice, cursor: number, opts?: { exclude?: ReadonlySet<Element> }): ClefSpec {
    const v = voice;
    const staffN = this.staffForVoice(v);
    let shape = staffN === 1 ? 'G' : 'F';
    let line = staffN === 1 ? '2' : '4';
    let dis: string | null = null;
    let disPlace: string | null = null;
    const headDef = Array.from(this.doc.querySelectorAll('scoreDef staffDef'))
      .find((d) => d.getAttribute('n') === String(staffN));
    if (headDef) {
      shape = headDef.getAttribute('clef.shape') ?? shape;
      line = headDef.getAttribute('clef.line') ?? line;
      dis = headDef.getAttribute('clef.dis');
      disPlace = headDef.getAttribute('clef.dis.place');
    }
    const measures = this.allMeasures();
    const slot = clefSlotAt(this, v, cursor);
    let lastMi: number;
    let limit: Element | null = null;
    if (slot.kind === 'slot') { lastMi = slot.measureIdx; limit = slot.ref; }
    else if (slot.kind === 'inTuplet') { lastMi = slot.measureIdx; limit = slot.limit; }
    else lastMi = measures.length - 1;
    const exclude = opts?.exclude;
    const take = (c: Element): void => {
      shape = c.getAttribute('shape') ?? shape;
      line = c.getAttribute('line') ?? line;
      dis = c.getAttribute('dis');
      disPlace = c.getAttribute('dis.place');
    };
    for (let mi = 0; mi <= lastMi && mi < measures.length; mi++) {
      const staff = Array.from(measures[mi].children)
        .find((s) => s.localName === 'staff' && s.getAttribute('n') === String(staffN));
      if (!staff || !staff.querySelector('clef')) continue;
      const clefs = staffClefs(staff);
      if (mi < lastMi || !limit) {
        for (const c of clefs) if (!exclude || !exclude.has(c.el)) take(c.el);
        continue;
      }
      /* The slot's measure: everything up to the slot's moment. */
      const own = this.layerInMeasure(measures[mi], v);
      /* `limit` is a timed element, or a tuplet wrapper (its first member's onset). */
      const lim: Element = limit;
      const at = own ? layerTimeline(own).items.find((it) => it.el === lim || lim.contains(it.el))?.at : undefined;
      for (const c of clefs) {
        if (exclude && exclude.has(c.el)) continue;
        const before = c.layer === own
          ? (c.el.compareDocumentPosition(lim) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
          : at !== undefined && fracCmp(c.at, at) <= 0;
        if (before) take(c.el);
      }
    }
    return { shape, line, dis, disPlace };
  }

  /** Clef in force at `cursor` INCLUDING a clef attached to its slot — what
   *  the next note typed there is drawn in (dialog pre-select; the restore
   *  value of a range change). */
  clefInEffectAt(voice: Voice, cursor: number): ClefSpec {
    return this.effectiveClefForVoice(voice, cursor);
  }

  /** Clef the slot at `cursor` would inherit if its own clef(s) were absent
   *  — the diff-aware reference: writing this value REMOVES the slot's clef. */
  clefInheritedAt(voice: Voice, cursor: number): ClefSpec {
    const slot = clefSlotAt(this, voice, cursor);
    const exclude = slot.kind === 'slot' ? new Set(slot.existing) : undefined;
    return this.effectiveClefForVoice(voice, cursor, { exclude });
  }

  /** Clef in effect at the current cursor for its staff (head staffDef + inline
   *  clef changes carried forward, including one at the cursor's own slot).
   *  Used to pre-select the clef modal. */
  clefAtCursor(): ClefSpec {
    const v = this.currentVoice;
    return this.clefInEffectAt(v, this.cursors[v]);
  }

  /** Whether an inline clef is attached to the slot at `cursor`. */
  hasClefAt(voice: Voice, cursor: number): boolean {
    const slot = clefSlotAt(this, voice, cursor);
    return slot.kind === 'slot' && slot.existing.length > 0;
  }

  /** Whether any inline clef is attached to a slot in `[start, end)`. */
  rangeHasClefs(voice: Voice, start: number, end: number): boolean {
    for (let c = start; c < end; c++) if (this.hasClefAt(voice, c)) return true;
    return false;
  }

  /** Insert (or replace) an inline `<clef>` at the current cursor — a
   *  mid-measure clef change for the cursor's staff. Zero-duration: it changes
   *  no ticks/placeholders, only notation. Returns false if the cursor is
   *  inside a tuplet (unsupported in v1) or past the end of the document.
   *  Re-running at the same spot edits the clef already there. `dis`/`disPlace`
   *  give octave clefs (treble+8 etc.). */
  setClefAt(shape: string, line: string, dis: string | null, disPlace: string | null): boolean {
    const v = this.currentVoice;
    return this.setClefAtCursor(v, this.cursors[v], shape, line, dis, disPlace);
  }

  /** Boolean form of `applyClefAt` (true = applied, replaced, removed or
   *  no-op; false = refused). Kept for callers that only need pass/fail. */
  setClefAtCursor(voice: Voice, cursor: number, shape: string, line: string, dis: string | null, disPlace: string | null): boolean {
    const o = this.applyClefAt(voice, cursor, { shape, line, dis, disPlace });
    return o !== 'pastEnd' && o !== 'inTuplet';
  }

  /** Write `spec` at the slot the (voice, cursor) addresses — see
   *  model/clef-slot.ts for how the barline of a full measure resolves from
   *  either of its two cursors. Diff-aware (mirrors setMeterAt/setKeySigAt):
   *  a spec equal to the clef INHERITED at the slot (everything before it,
   *  excluding its own clefs) is redundant, so the slot's clef is REMOVED
   *  rather than a redundant one stacked. Otherwise one clef survives at the
   *  slot with `spec`'s attributes: the one already there (kept in place,
   *  duplicates and the other spelling dropped) or a fresh one before
   *  `slot.ref`. Clefs are not content children, so nothing here shifts a
   *  flat-cursor index. */
  applyClefAt(voice: Voice, cursor: number, spec: ClefSpec): ClefOutcome {
    const slot = clefSlotAt(this, voice, cursor);
    if (slot.kind !== 'slot') return slot.kind;
    const inh = this.effectiveClefForVoice(voice, cursor, { exclude: new Set(slot.existing) });
    if (sameClefSpec(inh, spec)) {
      if (slot.existing.length === 0) return 'noop';
      for (const e of slot.existing) e.remove();
      this.settleClefSeats();
      return 'removed';
    }
    let clef: Element;
    let changed = false;
    const had = slot.existing.length > 0;
    if (had) {
      /* Keep the LAST clef in the write layer (where the slot's clef is
         stored — at a barline the previous measure's tail, where it is drawn
         and saved), else the last of the run, moved there. */
      const inLayer = slot.existing.filter((e) => e.parentElement === slot.writeLayer);
      clef = inLayer.length > 0 ? inLayer[inLayer.length - 1] : slot.existing[slot.existing.length - 1];
      for (const e of slot.existing) if (e !== clef) { e.remove(); changed = true; }
      if (clef.parentElement !== slot.writeLayer) {
        if (slot.writeRef) slot.writeLayer.insertBefore(clef, slot.writeRef);
        else slot.writeLayer.appendChild(clef);
        changed = true;
      }
    } else {
      clef = el(this.doc, 'clef', { 'xml:id': newId('clf') });
      if (slot.writeRef) slot.writeLayer.insertBefore(clef, slot.writeRef);
      else slot.writeLayer.appendChild(clef);
      changed = true;
    }
    const setAttr = (name: string, value: string | null): void => {
      if ((clef.getAttribute(name) ?? null) === value) return;
      changed = true;
      if (value === null) clef.removeAttribute(name); else clef.setAttribute(name, value);
    };
    setAttr('shape', spec.shape);
    setAttr('line', spec.line);
    if (spec.dis) {
      setAttr('dis', spec.dis);
      setAttr('dis.place', spec.disPlace ?? 'above');
    } else {
      setAttr('dis', null);
      setAttr('dis.place', null);
    }
    /* The write went to this voice's layer; the seat is the staff's. */
    this.settleClefSeats();
    return !had ? 'inserted' : changed ? 'replaced' : 'noop';
  }

  /** Remove every inline clef attached to the slot at `cursor` (both
   *  spellings at a barline). The ONLY removal path besides writing the
   *  inherited clef — clefs never go away as a side effect of deleting
   *  content (Max, 2026-09-27). */
  removeClefAt(voice: Voice, cursor: number): ClefOutcome {
    const slot = clefSlotAt(this, voice, cursor);
    if (slot.kind !== 'slot') return slot.kind;
    if (slot.existing.length === 0) return 'noop';
    for (const e of slot.existing) e.remove();
    this.settleClefSeats();
    return 'removed';
  }

  /** Boolean form of `applyClefRange`. */
  setClefRange(voice: Voice, startCursor: number, endCursor: number, shape: string, line: string, dis: string | null, disPlace: string | null): boolean {
    return this.applyClefRange(voice, startCursor, endCursor, { shape, line, dis, disPlace }).ok;
  }

  /** Set the beat span `[startCursor, endCursor)` of `voice` to `spec`, and
   *  ONLY that span (Phase 4a, selection-driven; the one bounded exception to
   *  direct-only clef changes): clefs attached to slots strictly inside the
   *  span are removed, `spec` goes at the start, and the clef in force at
   *  `endCursor` — captured BEFORE mutating, including a clef sitting exactly
   *  at the end slot — is restored there (diff-aware: a clef at the end that
   *  now equals `spec` is redundant and goes). Both endpoint slots are
   *  resolved first; a refusal (tuplet, past-end) mutates nothing. */
  applyClefRange(voice: Voice, startCursor: number, endCursor: number, spec: ClefSpec): ClefRangeResult {
    const startSlot = clefSlotAt(this, voice, startCursor);
    if (startSlot.kind !== 'slot') return { ok: false, endpoint: 'start', reason: startSlot.kind };
    /* endCursor at/after the voice end has nothing to restore onto. */
    const endSlot = endCursor < this.getVoiceLength(voice) ? clefSlotAt(this, voice, endCursor) : null;
    if (endSlot && endSlot.kind !== 'slot') return { ok: false, endpoint: 'end', reason: endSlot.kind };
    const restore = this.effectiveClefForVoice(voice, endCursor);
    for (let c = startCursor + 1; c < endCursor; c++) {
      const s = clefSlotAt(this, voice, c);
      if (s.kind !== 'slot' || s.existing.length === 0) continue;
      /* The two barline cursors resolve to one slot: never strip the start or
         end slot's clef here — the endpoint writes below own those. */
      if (sameClefSlot(s, startSlot) || (endSlot !== null && sameClefSlot(s, endSlot))) continue;
      for (const e of s.existing) e.remove();
    }
    /* The span is the STAFF's: a clef seated in another voice at a moment no
       cursor of this voice reaches (inside one of its notes) is inside the
       span too. Everything strictly between the two endpoint moments goes. */
    const keep = new Set<Element>([...startSlot.existing, ...(endSlot ? endSlot.existing : [])]);
    const lo = this.clefSlotKey(startSlot);
    const hi = endSlot ? this.clefSlotKey(endSlot) : null;
    const measures = this.allMeasures();
    const staffN = String(this.staffForVoice(voice));
    if (lo) {
      for (let mi = Math.max(0, lo.mi - 1); mi < measures.length && (!hi || mi <= hi.mi); mi++) {
        const staff = Array.from(measures[mi].children).find((x) => x.localName === 'staff' && x.getAttribute('n') === staffN);
        if (!staff) continue;
        for (const c of Array.from(staff.querySelectorAll(':scope > layer > clef'))) {
          if (keep.has(c)) continue;
          const m = clefMomentOf(c);
          if (!m) continue;
          const k = m.tail ? { mi: mi + 1, at: FRAC_ZERO } : { mi, at: m.at };
          const after = k.mi > lo.mi || (k.mi === lo.mi && fracCmp(k.at, lo.at) > 0);
          const before = !hi || k.mi < hi.mi || (k.mi === hi.mi && fracCmp(k.at, hi.at) < 0);
          if (after && before) c.remove();
        }
      }
    }
    const start = this.applyClefAt(voice, startCursor, spec);
    const end = endSlot ? this.applyClefAt(voice, endCursor, restore) : null;
    return { ok: true, start, end };
  }

  /** A clef slot's moment as a comparable key: the measure index and the
   *  tick. A barline slot (and the tail of the last measure) is the downbeat
   *  of the measure after it. */
  private clefSlotKey(slot: Extract<ClefSlot, { kind: 'slot' }>): { mi: number; at: Frac } | null {
    if (slot.barline) return { mi: slot.measureIdx, at: FRAC_ZERO };
    if (!slot.ref) return { mi: slot.measureIdx + 1, at: FRAC_ZERO };
    const ref = slot.ref;
    const it = layerTimeline(slot.layer).items.find((x) => x.el === ref || ref.contains(x.el));
    return it ? { mi: slot.measureIdx, at: it.at } : null;
  }

  /* ── pickup / anacrusis (Phase 4c) ────────────────────────────────────────
     A pickup is a dedicated measure carrying a reduced tick budget
     (hkl:pickup-ticks) + @metcon="false" (Verovio skips the meter-conformance
     check, so the short bar renders without padding). It sits as the first
     measure of a section and is numbered 0 by renumberMeasures. */

  /** First measure index of the section the cursor is in: the nearest measure
   *  at or before the cursor carrying a section title, else 0. */
  sectionStartIdxForCursor(voice?: Voice): number {
    const mi = Math.max(0, this.cursorMeasureIdx(voice));
    const measures = this.allMeasures();
    for (let i = Math.min(mi, measures.length - 1); i > 0; i--) {
      if (measures[i].getAttribute('data-hkl-section-title')) return i;
    }
    return 0;
  }

  /** Full tick budget of a bar in the meter governing `measureIdx` — the
   *  length a pickup there must stay under. */
  fullBarTicksAt(measureIdx: number): number {
    const meter = this.meterAt(measureIdx);
    return meter.count * (64 / meter.unit);
  }

  /** Largest pickup, in EIGHTHS, that is still shorter than a full bar at
   *  `sectionStartIdx`. The dialog's upper bound. */
  maxPickupEighthsAt(sectionStartIdx: number): number {
    return Math.max(0, Math.ceil(this.fullBarTicksAt(sectionStartIdx) / EIGHTH_TICKS) - 1);
  }

  /** Pickup length in EIGHTH NOTES for the section starting at
   *  `sectionStartIdx`, or 0 when the section has no pickup. The pickup, once
   *  added, IS the section's first measure.
   *
   *  A pickup SHORTER than an eighth is only reachable by import (MusicXML
   *  writes whatever duration the file had), and rounds to 1 rather than 0
   *  here: 0 is the "no pickup" value the dialog removes on, so reporting it
   *  for a bar that HAS a pickup would turn an innocent OK into a deletion.
   *  Re-applying the reported value quantizes that bar up to an eighth, which
   *  is visible and explainable; losing the measure is neither. */
  pickupEighthsForSection(sectionStartIdx: number): number {
    const measures = this.allMeasures();
    if (sectionStartIdx < 0 || sectionStartIdx >= measures.length) return 0;
    const ticks = readPickupTicks(measures[sectionStartIdx]);
    if (ticks === null) return 0;
    return Math.max(1, Math.round(ticks / EIGHTH_TICKS));
  }

  /** Add / resize / remove the pickup at the start of the section beginning at
   *  `sectionStartIdx`. `eighths` ≥ 1 sets the pickup length in EIGHTH NOTES
   *  (inserting a measure 0 if none exists), and must stay under a full bar;
   *  `eighths === 0` removes the pickup measure (no content confirmation —
   *  it's one short bar). Returns true on change. */
  setPickupAt(sectionStartIdx: number, eighths: number): boolean {
    const measures = this.allMeasures();
    if (sectionStartIdx < 0 || sectionStartIdx >= measures.length) return false;
    const startEl = measures[sectionStartIdx];
    const existing = readPickupTicks(startEl) !== null ? startEl : null;

    if (eighths <= 0) {
      if (!existing) return false;
      this.removePickupMeasure(existing);
      return true;
    }
    const budget = eighths * EIGHTH_TICKS;
    /* A full bar (or more) isn't a pickup. Stated in TICKS rather than against
       the beat count, so it holds for meters whose bar is not a whole number
       of eighths (3/16) as well as the ordinary ones. */
    if (budget >= this.fullBarTicksAt(sectionStartIdx)) return false;
    const pickup = existing ?? this.insertSectionPickup(sectionStartIdx);
    pickup.setAttributeNS(HKL_NS, 'hkl:' + PICKUP_TICKS_ATTR, String(budget));
    pickup.setAttribute('metcon', 'false');
    this.invalidateMeterCache();
    const mi = this.measureIdxOf(pickup);
    /* Truncate any content that no longer fits the reduced budget, then refill
       placeholders to the new budget. */
    this.truncateOverflowingMeasuresInRange(mi, mi);
    normalizeTies(this);
    this.renumberMeasures();
    this.setBarlines();
    this.normalizePlaceholdersAll();
    for (let v: Voice = 1; v <= this.totalVoices(); v++) {
      this.cursors[v] = Math.min(this.cursors[v], this.getVoiceLength(v));
      if (v === this.totalVoices()) break;
    }
    return true;
  }

  /** Insert a fresh empty measure at the front of the section beginning at
   *  `sectionStartIdx` (becomes the new section-first measure). If that measure
   *  carried a section title, the title moves to the pickup so the pickup heads
   *  the section. */
  private insertSectionPickup(sectionStartIdx: number): Element {
    const section = this.doc.querySelector('section');
    const measures = this.allMeasures();
    const startEl = measures[sectionStartIdx];
    const m = el(this.doc, 'measure', { 'xml:id': newId('m') });
    this.appendMeasureStaves(m);
    if (!section) return m;
    /* Section-level node for startEl (unwrap any <ending>). Insert the pickup
       right before it — i.e. after any <sb data-hkl-section> break, so the
       break still precedes the (now pickup-led) section. */
    let ref: Node = startEl;
    while (ref.parentNode && ref.parentNode !== section) ref = ref.parentNode;
    section.insertBefore(m, ref);
    const title = startEl.getAttribute('data-hkl-section-title');
    if (title !== null) {
      m.setAttribute('data-hkl-section-title', title);
      startEl.removeAttribute('data-hkl-section-title');
    }
    /* A tempo marking on the section's downbeat governs the music from its
       start — including the anacrusis — so move it onto the pickup. */
    this.moveDownbeatTempos(startEl, m);
    this.invalidateMeterCache();
    return m;
  }

  /** Move beat-1 INSTANT tempo marks from `from` to the front of `to` (keeping
   *  tstamp=1). Used when a pickup is added/removed so the score's tempo stays
   *  on the section's first sounding moment. Gradual marks (with a tstamp2 span)
   *  stay put — re-encoding their span across a short pickup is ambiguous. */
  private moveDownbeatTempos(from: Element, to: Element): void {
    for (const t of Array.from(from.children)) {
      if (t.localName !== 'tempo') continue;
      if (t.getAttribute('data-hkl-gradual')) continue;
      const ts = parseFloat(t.getAttribute('tstamp') ?? '1');
      if (Math.abs((isFinite(ts) ? ts : 1) - 1) > 1e-6) continue;
      to.insertBefore(t, to.firstChild);
      t.setAttribute('tstamp', '1');
    }
  }

  /** Remove a pickup measure, handing its section title (if any) to the next
   *  measure so the section keeps its heading. */
  private removePickupMeasure(pickup: Element): void {
    const section = this.doc.querySelector('section');
    let node: Node = pickup;
    while (node.parentNode && section && node.parentNode !== section) node = node.parentNode;
    const nextMeasure = this.allMeasures()[this.measureIdxOf(pickup) + 1] ?? null;
    const title = pickup.getAttribute('data-hkl-section-title');
    if (title !== null && nextMeasure) nextMeasure.setAttribute('data-hkl-section-title', title);
    /* Hand any downbeat tempo back to the measure that becomes the section start. */
    if (nextMeasure) this.moveDownbeatTempos(pickup, nextMeasure);
    /* Orphan any ties leaving the pickup's content so survivors re-tag. */
    for (const c of Array.from(pickup.querySelectorAll('note, chord'))) this.orphanTiePartners(c);
    (node as Element).parentNode?.removeChild(node as Element);
    this.invalidateMeterCache();
    this.renumberMeasures();
    this.setBarlines();
    normalizeTies(this);
    this.normalizePlaceholdersAll();
    for (let v: Voice = 1; v <= this.totalVoices(); v++) {
      this.cursors[v] = Math.min(this.cursors[v], this.getVoiceLength(v));
      if (v === this.totalVoices()) break;
    }
  }

  /** First measure index > `mi` that carries its OWN meter override (so a
   *  ranged truncation knows where the changed span ends), or measure count. */
  private nextMeterOverrideIdx(mi: number): number {
    const measures = this.allMeasures();
    const section = this.doc.querySelector('section');
    if (!section) return measures.length;
    for (let i = mi + 1; i < measures.length; i++) {
      let ref: Node = measures[i];
      while (ref.parentNode && ref.parentNode !== section) ref = ref.parentNode;
      const prev = (ref as Element).previousElementSibling;
      if (prev && prev.localName === 'scoreDef'
        && (prev.hasAttribute('meter.count') || prev.hasAttribute('meter.unit'))) {
        return i;
      }
    }
    return measures.length;
  }

  /** Normalize layer-level placeholders across the whole doc, each layer filled
   *  to ITS measure's budget (per-measure-meter aware). Invalidates the meter
   *  cache first so the table reflects whatever structural/meter mutation just
   *  ran. Replaces the old `normalizePlaceholders(this.doc, this.measureTicks())`
   *  pattern at every call site. */
  normalizePlaceholdersAll(): void {
    /* SCOPED (Phase D): normalize only the layers the document actually
       mutated since the last pass. The full pass walks every layer in the
       document — ~1800 on the sonata — on every edit. Attribution comes from
       the same exact mutation tracker the caches use; anything it cannot
       attribute to a layer (a new measure, a new layer, a meter change that
       moves every layer's tick budget) sets `dirtyLayersAll` and we do all of
       them. `documentVersion()` performs the drain.

       Note the ORDER: drain BEFORE invalidateMeterCache, because that clears
       the meter table this pass then rebuilds — and the drain must see every
       mutation the caller made, not just those after the invalidate. */
    this.documentVersion();
    const scoped = this.dirtyLayersAll ? null : Array.from(this.dirtyLayers);
    this.dirtyLayers.clear();
    this.dirtyLayersAll = false;
    this.invalidateMeterCache();
    this.invalidateInstrumentCache();
    normalizePlaceholders(this.doc, (layer) => this.measureTicksForLayer(layer), scoped);
    if (indexCheckEnabled() && scoped !== null) {
      /* The scoped pass must be indistinguishable from the full one: a full
         pass immediately after must find nothing left to rebuild. */
      const left = normalizePlaceholders(this.doc, (layer) => this.measureTicksForLayer(layer));
      if (left > 0) {
        throw new Error(
          `scoped normalizePlaceholders missed ${left} layer(s) (scoped ${scoped.length})`,
        );
      }
      /* The verification pass itself mutated nothing, but the drain above
         consumed the dirty set — re-seed conservatively so a mutation made
         between the two passes cannot be lost. */
      this.documentVersion();
    }
    /* Clef seats, once the layers have settled (model/clef-seats.ts): a clef
       an edit carried is put back when another voice still holds its moment,
       and every clef sits in its staff's canonical layer. Same scope as the
       placeholders — the layers this edit touched. */
    normalizeClefSeats(this.doc, scoped);
    if (indexCheckEnabled() && scoped !== null) {
      const left = normalizeClefSeats(this.doc, null, { dry: true });
      if (left > 0) throw new Error(`scoped normalizeClefSeats missed ${left} clef change(s) (scoped ${scoped.length})`);
    }
  }

  /** Settle clef seats after a write that touched only clefs (the clef
   *  dialog's paths end here; content edits end in `normalizePlaceholdersAll`). */
  private settleClefSeats(): void {
    normalizeClefSeats(this.doc, null, { deliberate: true });
  }

  /** Return the <layer> for (voice, measure). */
  /** The `<layer>` for `voice` inside `measure`, or null.
   *
   *  HOT PATH (Phase D): scans DIRECT CHILDREN rather than `querySelectorAll`.
   *  MEI nests `measure > staff > layer`, so a subtree query walks every note
   *  in the measure to find an element two levels down — and flatChildren calls
   *  this once per measure per voice, so on the sonata it was thousands of
   *  full-subtree scans per keystroke. Falls back to the subtree query if the
   *  direct scan finds no staff at all (defensive: an unexpected nesting must
   *  degrade in speed, never in correctness). */
  layerInMeasure(measure: Element, voice: Voice): Element | null {
    const staffN = String(this.staffForVoice(voice));
    const layerN = String(this.layerForVoice(voice));
    let staff: Element | null = null;
    let sawStaffChild = false;
    for (let c = measure.firstElementChild; c; c = c.nextElementSibling) {
      if (c.localName !== "staff") continue;
      sawStaffChild = true;
      if (c.getAttribute("n") === staffN) { staff = c; break; }
    }
    if (!staff) {
      /* Only worth a subtree scan when the measure has no direct staff children
         at all — otherwise the staff genuinely isn't in this measure. */
      if (sawStaffChild) return null;
      staff = Array.from(measure.querySelectorAll("staff")).find(
        (s) => s.getAttribute("n") === staffN,
      ) ?? null;
      if (!staff) return null;
    }
    let sawLayerChild = false;
    for (let c = staff.firstElementChild; c; c = c.nextElementSibling) {
      if (c.localName !== "layer") continue;
      sawLayerChild = true;
      if (c.getAttribute("n") === layerN) return c;
    }
    if (sawLayerChild) return null;
    return Array.from(staff.querySelectorAll("layer")).find(
      (l) => l.getAttribute("n") === layerN,
    ) ?? null;
  }

  /** Layers for one voice, one per measure, in measure order. */
  allLayers(voice: Voice): Element[] {
    const out: Element[] = [];
    for (const m of this.allMeasures()) {
      const l = this.layerInMeasure(m, voice);
      if (l) out.push(l);
    }
    return out;
  }

  /** Flat navigable children across all measures for voice. See
   *  cursor-location.ts for the stop-emission rules. Always recomputed fresh:
   *  mutation code (insert/tie/split) reads this MID-operation, before the
   *  end-of-mutation invalidation, so it must never be cached. The expensive
   *  per-element tick math is what the cached voice index removes, not this. */
  /** Cursor stops for `voice`, in document order (see cursor-location.ts).
   *
   *  CACHED (Phase D), sharing `voiceIndexCache`'s exact lifecycle — cleared by
   *  `invalidateMeterCache()`, which every structural/content/meter mutation
   *  reaches directly or via `normalizePlaceholdersAll()`. This is O(document)
   *  and one edit asks for it ~15 times (cursor.update resolves its anchor
   *  through five separate model queries, twice per edit; clampCursors asks
   *  once per voice), so recomputing it per call was among the largest
   *  whole-document taxes on the edit path.
   *
   *  The hazard the old always-recompute form avoided is a mutation reading
   *  stops it has already invalidated in the DOM but not yet through
   *  `invalidateMeterCache`. Under HKL_INDEX_CHECK the first cache hit at each
   *  document version is verified against a fresh enumeration and throws on
   *  divergence, so the fixture suite is the gate on that discipline (as it
   *  already is for VoiceIndex).
   *
   *  Callers treat the result as read-only; nothing mutates the array. */
  flatChildren(voice: Voice): Element[] {
    const ver = this.documentVersion();
    if (ver !== this.flatCacheVer) {
      this.flatCache.clear();
      this.flatVerified.clear();
      this.flatCacheVer = ver;
    }
    const hit = this.flatCache.get(voice);
    if (hit) {
      /* Once per (document version, voice) — same guarantee as per-hit, see
         allMeasures. A 17-line key change made 4 751 flatChildren hits. */
      if (indexCheckEnabled() && !this.flatVerified.has(voice)) {
        this.assertFlatCacheConsistent(voice, hit);
        this.flatVerified.add(voice);
      }
      return hit;
    }
    const built = flatChildrenImpl(this, voice);
    this.flatCache.set(voice, built);
    return built;
  }

  /** A counter that changes whenever the live document changed — the
   *  invalidation signal behind `flatChildren` and `allMeasures`.
   *
   *  A MutationObserver's `takeRecords()` drains SYNCHRONOUSLY, so this sees
   *  every DOM write — including ones a mutation makes between two of its own
   *  reads, which is precisely where a discipline-based cache (invalidate at
   *  the end of the operation) would serve a stale list. `insertWithSplit`
   *  really does read `flatChildren` mid-mutation, so that discipline is not
   *  available to us. The observer callback can drain the queue first, on its
   *  microtask; `flatMoFired` records that case, so neither path can be missed.
   *
   *  Also bumps (and re-arms) when the document object itself was swapped —
   *  load, undo, redo. Without a MutationObserver (non-DOM host) it bumps every
   *  call, so nothing is ever cached. */
  /** A counter that changes whenever the live document changed. Consumers
   *  outside the model use it as an exact "is my derived state still valid?"
   *  token — the page-view partition cache keys on it, so a zoom round-trip
   *  that didn't touch the document can restore its partition instead of
   *  re-running Verovio's castoff. Cheap: one synchronous `takeRecords()`. */
  docVersion(): number {
    return this.documentVersion();
  }

  private documentVersion(): number {
    if (typeof MutationObserver === 'undefined') { this.dirtyLayersAll = true; return ++this.docVer; }
    if (this.flatMoDoc !== this.doc || !this.flatMo) {
      this.flatMo?.disconnect();
      /* The callback FOLDS the records rather than just flagging: a discarded
         record is a layer we would never know had changed, which would make
         the scoped placeholder normalization unsound. */
      this.flatMo = new MutationObserver((recs) => {
        this.foldLayerMutations(recs);
        this.flatMoFired = true;
      });
      this.flatMo.observe(this.doc, {
        subtree: true, childList: true, attributes: true, characterData: true,
      });
      this.flatMoDoc = this.doc;
      this.flatMoFired = false;
      this.dirtyLayers.clear();
      this.dirtyLayersAll = true;      // fresh document: nothing may be assumed
      return ++this.docVer;
    }
    /* Always drain, so a queued batch can't fire the callback later and force a
       spurious invalidation on the next call. */
    const recs = this.flatMo.takeRecords();
    if (recs.length) this.foldLayerMutations(recs);
    const fired = this.flatMoFired;
    this.flatMoFired = false;
    if (recs.length || fired) this.docVer++;
    return this.docVer;
  }

  /** Attribute each mutation to the `<layer>` containing it, for scoped
   *  placeholder normalization. A record whose target is NOT inside a layer —
   *  a `<staff>` gaining a layer, a `<section>` gaining a measure, a meter
   *  change on a `<scoreDef>` (which moves every layer's tick BUDGET) — cannot
   *  be attributed, so it forces the full pass. */
  private foldLayerMutations(recs: MutationRecord[]): void {
    for (const r of recs) {
      let node: Node | null = r.target;
      while (node && node.nodeType !== 1) node = node.parentNode;
      const target = node as Element | null;
      let e = target;
      while (e && e.localName !== 'layer') e = e.parentElement;
      if (e) { this.dirtyLayers.add(e); continue; }
      if (cannotChangeLayerBudget(r, target)) continue;
      this.dirtyLayersAll = true;
      return;
    }
  }

  /** Test-only: a cached stop list must equal a fresh enumeration. Catches a
   *  mutation that changed the DOM without reaching invalidateMeterCache. */
  private assertFlatCacheConsistent(voice: Voice, cached: Element[]): void {
    const fresh = flatChildrenImpl(this, voice);
    if (fresh.length !== cached.length) {
      throw new Error(
        `flatChildren cache stale (voice ${voice}): ${cached.length} cached vs ${fresh.length} fresh`,
      );
    }
    for (let i = 0; i < fresh.length; i++) {
      if (fresh[i] !== cached[i]) {
        throw new Error(`flatChildren cache stale (voice ${voice}) at stop ${i}`);
      }
    }
  }

  /** Cumulative ticks for `voice` BEFORE its `withinIdx`-th content child
   *  in measure `measureIdx`. */
  timeWithinMeasure(
    voice: Voice,
    measureIdx: number,
    withinIdx: number,
  ): number {
    const layers = this.allLayers(voice);
    if (measureIdx >= layers.length) return 0;
    const kids = this.contentChildren(layers[measureIdx]);
    let t = 0;
    for (let i = 0; i < Math.min(withinIdx, kids.length); i++)
      t += elementDurationTicks(kids[i]);
    return t;
  }

  /** Filter to actual musical content at the LAYER level: chord/note/rest
   *  PLUS <tuplet> (which is atomic from the layer's POV). Used for layout /
   *  tick math and for the within-layer index returned by locateCursor.
   *  Tuplet contents are NOT included here — they're addressed via the
   *  inTuplet field on the cursor location instead. */
  contentChildren(layer: Element): Element[] {
    return Array.from(layer.children).filter(
      (c) =>
        c.localName === "chord" ||
        c.localName === "note" ||
        c.localName === "rest" ||
        c.localName === "tuplet" ||
        c.localName === "fTrem" ||
        c.localName === "bTrem",
    );
  }


  /** Append a `<staff n=…>` (with 2 empty `<layer>`s) to `measure` for every
   *  staff in the score, in global-@n order. The single source for the
   *  per-instrument measure skeleton — used by appendMeasure / insertMeasureAt.
   *  For the default single-piano doc this emits staves 1+2 exactly as before. */
  private appendMeasureStaves(measure: Element): void {
    for (const inst of this.instruments()) {
      for (const staffN of inst.staffNs) {
        const staff = el(this.doc, "staff", { n: staffN, "xml:id": newId("s") });
        staff.appendChild(el(this.doc, "layer", { n: 1, "xml:id": newId("l") }));
        staff.appendChild(el(this.doc, "layer", { n: 2, "xml:id": newId("l") }));
        measure.appendChild(staff);
      }
    }
  }

  /** Append a new empty measure with all four layers. Sets barlines. Public
   *  so paste-overflow paths and selection-mode shift-right (future) can
   *  extend the score. */
  appendMeasure(): Element {
    const section = this.doc.querySelector("section");
    if (!section) throw new Error("section element missing");
    const measures = this.allMeasures();
    const n = measures.length + 1;
    const m = el(this.doc, "measure", { n, "xml:id": newId("m") });
    this.appendMeasureStaves(m);
    section.appendChild(m);
    this.setBarlines();
    /* Fill the new measure's four empty layers with full-measure placeholders
       so the placeholder invariant holds without callers having to remember
       to normalize. */
    this.normalizePlaceholdersAll();
    return m;
  }

  /** Set @right="end" on the last measure; preserve user-set @right values
   *  ("dbl", future "rptend", etc.) on interior measures. Called whenever the
   *  measure list grows or shrinks. Removing the final-bar from a non-last
   *  measure (the measure that USED to be last) only clears @right if it was
   *  the "end" sentinel — interior measures with explicit user markers stay
   *  as the user left them. */
  setBarlines(): void {
    const measures = this.allMeasures();
    for (let i = 0; i < measures.length; i++) {
      const m = measures[i];
      const right = m.getAttribute("right");
      const isLast = i === measures.length - 1;
      const next = isLast ? null : measures[i + 1];
      const beforeSection = !!next && !!next.getAttribute("data-hkl-section-title");
      /* The final measure, and any measure immediately before a section header,
         carry a final barline (@right="end") — DERIVED from position so it's
         never orphaned when measures are inserted/deleted around it. A backward
         repeat (rptend) wins over the final bar. Everywhere else, clear a stray
         "end" sentinel but leave user markers ("dbl") and repeats alone. */
      if ((isLast || beforeSection) && right !== "rptend") {
        m.setAttribute("right", "end");
      } else if (!isLast && !beforeSection && right === "end") {
        m.removeAttribute("right");
      }
    }
  }

  /** Toggle an articulation `kind` on the current note/chord/rest. Returns
   *  `{ id, on, target: 'chord'|'note'|'rest' }` on success, null on no-op.
   *  Routing:
   *    - chord-internal sel set → applies to that single `<note>` child;
   *    - bare `<note>` → applies to the note itself;
   *    - `<chord>` (no sel) → applies to the chord wrapper (Verovio renders
   *      one glyph for the whole chord);
   *    - `<rest>` → only `kind === 'fermata'` is accepted; others no-op. */
  toggleArticulationAtCursor(
    mode: "insert" | "overwrite",
    kind: ArticKind,
  ): { id: string; on: boolean; target: 'chord' | 'note' | 'rest' } | null {
    const v = this.currentVoice;
    const ref = this.getCurrentElement(v, mode);
    if (!ref) return null;
    if (isPlaceholder(ref.elem)) return null;
    if (ref.elem.localName === 'measure' || ref.elem.localName === 'tuplet') return null;
    /* Articulations attach to the SLOT element (chord wrapper or bare
       note), not individual chord members — "staccato on the bass of a
       chord" doesn't have a notational meaning. Fermata is the only kind
       valid on a rest. */
    let target: Element | null = null;
    let kindOfTarget: 'chord' | 'note' | 'rest' = 'note';
    if (ref.elem.localName === 'rest') {
      if (kind !== 'fermata') return null;
      target = ref.elem;
      kindOfTarget = 'rest';
    } else if (ref.elem.localName === 'note') {
      target = ref.elem;
      kindOfTarget = 'note';
    } else if (ref.elem.localName === 'chord') {
      target = ref.elem;
      kindOfTarget = 'chord';
    }
    if (!target) return null;
    const on = toggleArticulation(target, kind);
    return { id: ref.id, on, target: kindOfTarget };
  }

  /** Toggle a `<trill>` ornament on the current note/chord (voice mode). The
   *  trill is diatonic (Verovio alternates with the upper neighbor). No-op
   *  on rests / placeholders / wrappers. Returns `{ id, on }` or null. */
  toggleTrillAtCursor(mode: "insert" | "overwrite"): { id: string; on: boolean } | null {
    const v = this.currentVoice;
    const ref = this.getCurrentElement(v, mode);
    if (!ref) return null;
    if (isPlaceholder(ref.elem)) return null;
    const ln = ref.elem.localName;
    if (ln !== 'note' && ln !== 'chord') return null;
    if (ref.elem.hasAttribute('grace')) return null; /* no ornament on a grace */
    const on = toggleTrill(ref.elem);
    return { id: ref.id, on };
  }

  /** Selection-mode trills + tremolos. Operates on the two
   *  note/chord slots whose onsets fall in [tLo, tHi). Requires EXACTLY two
   *  equal-duration, undotted, non-tuplet slots whose combined value is a
   *  single notehead (else returns null = no-op). Then:
   *    - already wrapped in <fTrem> → unwrap (remove tremolo);
   *    - two single notes a diatonic step apart → collapse to one
   *      combined-duration note + a <trill>;
   *    - otherwise → wrap the pair in <fTrem beams="3"> (two-note tremolo).
   *  Render-only in v1 — playback shaping is deferred. */
  toggleTrillOrTremoloOnSelection(voice: Voice, tLo: number, tHi: number):
    { kind: 'trill' | 'tremolo'; removed: boolean } | null {
    const flat = this.flatChildren(voice);
    const slots: Element[] = [];
    for (let c = 0; c < flat.length; c++) {
      const el2 = flat[c];
      if (el2.localName !== 'note' && el2.localName !== 'chord') continue;
      /* getTickPositionAt is "past flat[c]" (= its end); onset = end − dur. */
      const onset = this.getTickPositionAt(voice, c) - realTicks(el2);
      if (onset >= tLo - 1e-6 && onset < tHi - 1e-6) slots.push(el2);
    }
    /* A grace in the range would be stranded by the collapse/wrap — no-op. */
    if (slots.some((e) => e.hasAttribute('grace'))) return null;
    if (slots.length !== 2) return null;
    const [a, b] = slots;

    /* Unwrap an existing two-note tremolo. */
    const ft = a.parentElement;
    if (ft && ft.localName === 'fTrem' && b.parentElement === ft) {
      const parent = ft.parentNode;
      if (parent) {
        while (ft.firstChild) parent.insertBefore(ft.firstChild, ft);
        parent.removeChild(ft);
      }
      normalizeTies(this);
      this.normalizePlaceholdersAll();
      return { kind: 'tremolo', removed: true };
    }

    /* Validity gate: equal duration, undotted, not in a tuplet, and the
       combined value must be a single notehead. */
    if (a.closest('tuplet') || b.closest('tuplet')) return null;
    const dotsOf = (e: Element) => parseInt(e.getAttribute('dots') ?? '0', 10) || 0;
    if (dotsOf(a) !== 0 || dotsOf(b) !== 0) return null;
    const wa = writtenTicks(a);
    const wb = writtenTicks(b);
    if (wa !== wb) return null;
    const combined = decomposeTicks(wa + wb);
    if (combined.length !== 1) return null;

    /* They must be consecutive siblings to wrap/collapse cleanly. */
    if (a.parentNode !== b.parentNode) return null;

    /* Diatonic-step test (single notes only): adjacent letter names within a
       2nd, compared as a diatonic pitch number (oct*7 + letterIndex). */
    const LETTER: Record<string, number> = { c: 0, d: 1, e: 2, f: 3, g: 4, a: 5, b: 6 };
    const diatonicNum = (n: Element): number | null => {
      const p = (n.getAttribute('pname') ?? '').toLowerCase();
      const o = parseInt(n.getAttribute('oct') ?? '', 10);
      if (!(p in LETTER) || !Number.isFinite(o)) return null;
      return o * 7 + LETTER[p];
    };
    const isStep = a.localName === 'note' && b.localName === 'note'
      && (() => {
        const da = diatonicNum(a);
        const db = diatonicNum(b);
        return da !== null && db !== null && Math.abs(da - db) === 1;
      })();

    if (isStep) {
      /* Collapse to a single combined-duration note + trill. Total written
         ticks are unchanged (a grows to a+b, b is removed), so placeholders
         stay balanced. Preserve b's EXACT pitch on `a` so playback can
         alternate between the two real pitches (data-hkl-trill-pitch). */
      const bPitch = b.getAttribute(PITCH_ATTR);
      a.setAttribute('dur', combined[0].dur);
      if (combined[0].dots) a.setAttribute('dots', String(combined[0].dots));
      else a.removeAttribute('dots');
      if (bPitch !== null) a.setAttribute(TRILL_PITCH_ATTR, bPitch);
      b.parentNode?.removeChild(b);
      toggleTrill(a);
      normalizeTies(this);
      this.normalizePlaceholdersAll();
      return { kind: 'trill', removed: false };
    }

    /* Two-note tremolo: wrap the pair in <fTrem>. Each note is DRAWN at the
       combined value (two quarters → two half-notes) and the tremolo occupies
       that combined value — the standard fingered-tremolo convention. Verovio
       draws 3 tremolo beams between them. */
    for (const n of [a, b]) {
      n.setAttribute('dur', combined[0].dur);
      if (combined[0].dots) n.setAttribute('dots', String(combined[0].dots));
      else n.removeAttribute('dots');
    }
    const fTrem = el(this.doc, 'fTrem', { 'xml:id': newId('ftrem'), beams: 3, 'beams.float': 3 });
    a.parentNode!.insertBefore(fTrem, a);
    fTrem.appendChild(a);
    fTrem.appendChild(b);
    normalizeTies(this);
    this.normalizePlaceholdersAll();
    return { kind: 'tremolo', removed: false };
  }

  /** Toggle `@hkl-paren-caut="true"` on the current note/chord. When `noteId`
   *  is supplied (chord-internal selection), targets that single note; else
   *  applies to every `<note>` under the current element (bare note → that
   *  note; chord → all members). Toggle semantics: if ANY target currently
   *  lacks the flag, set on ALL; if all targets already have it, clear it
   *  from all. Returns `{ id, set, count }` on success, null on no-op. */
  toggleParenCautAtCursor(
    mode: "insert" | "overwrite",
    noteId?: string,
  ): { id: string; set: boolean; count: number } | null {
    const v = this.currentVoice;
    const ref = this.getCurrentElement(v, mode);
    if (!ref) return null;
    if (ref.elem.localName === "rest") return null;
    if (ref.elem.localName === "measure") return null;
    if (ref.elem.localName === "tuplet") return null;
    if (isPlaceholder(ref.elem)) return null;
    let targets: Element[];
    if (noteId) {
      const single = Array.from(ref.elem.localName === "note"
        ? [ref.elem]
        : Array.from(ref.elem.children).filter((c) => c.localName === "note")
      ).find((n) => n.getAttribute("xml:id") === noteId);
      if (!single) return null;
      targets = [single];
    } else if (ref.elem.localName === "note") {
      targets = [ref.elem];
    } else {
      targets = Array.from(ref.elem.children).filter((c) => c.localName === "note");
    }
    if (targets.length === 0) return null;
    const anyOff = targets.some((n) => n.getAttribute("hkl-paren-caut") !== "true");
    const set = anyOff; /* off → set true; else clear */
    for (const n of targets) {
      if (set) n.setAttribute("hkl-paren-caut", "true");
      else n.removeAttribute("hkl-paren-caut");
    }
    return { id: ref.id, set, count: targets.length };
  }

  /** Toggle `@visible="false"` on the current `<rest>` (cursor anchor element
   *  per the dynamics convention — cursor−1 in INS, cursor in OVR; both
   *  resolve to `flat[c]` under the new convention). No-op on non-rest
   *  elements (returns null). Returns `{ id, hidden }` on success. */
  toggleHideRestAtCursor(
    mode: "insert" | "overwrite",
  ): { id: string; hidden: boolean } | null {
    const v = this.currentVoice;
    const ref = this.getCurrentElement(v, mode);
    if (!ref) return null;
    if (ref.elem.localName !== "rest") return null;
    if (isPlaceholder(ref.elem)) return null;
    const cur = ref.elem.getAttribute("visible");
    if (cur === "false") {
      ref.elem.removeAttribute("visible");
      return { id: ref.id, hidden: false };
    }
    ref.elem.setAttribute("visible", "false");
    return { id: ref.id, hidden: true };
  }

  /** Toggle a string-harmonic mark on the note/chord at the cursor anchor.
   *  Sets `data-hkl-harmonic` on the slot (read by playback for the sounding-
   *  pitch shift) and `@head.shape="diamond"` on the slot's highest written
   *  note (the touched/sounding node; for a single note, the note itself).
   *  No-op on rests/placeholders. */
  /** `G`: toggle the current note/chord between grace and normal
   *  (docs/architecture/composer.md → Grace notes).
   *  Normal → grace: `@grace="acc"`; the note keeps its written value but
   *  frees its bar time (realTicks 0), so the placeholder grows; a grace is no
   *  tie event, so its tie state goes.
   *  Grace → normal: an insertion of its written value at its slot through
   *  the planner — the element itself is placed when it lands in one piece
   *  (id, articulations, slurs survive), a tied chain otherwise (the
   *  dot-overflow precedent); a refusal leaves the grace untouched. */
  toggleGraceOnCurrent(
    mode: "insert" | "overwrite",
  ): { ok: true; id: string; grace: boolean } | { ok: false; reason: string } {
    const v = this.currentVoice;
    const ref = this.getCurrentElement(v, mode);
    const el = ref?.elem ?? null;
    if (!ref || !el || (el.localName !== "note" && el.localName !== "chord") || isPlaceholder(el)) {
      return {
        ok: false,
        reason: el?.localName === "rest" ? "A rest can't be a grace note." : "Place the cursor on a note to make it a grace note.",
      };
    }
    if (el.parentElement?.localName === "tuplet") return { ok: false, reason: "A tuplet note can't be a grace note." };
    const trilled = Array.from(this.doc.querySelectorAll("trill"))
      .some((t) => t.getAttribute("startid") === "#" + ref.id);
    if (trilled || el.getAttribute("data-hkl-harmonic") === "true") {
      return { ok: false, reason: "A trilled or harmonic note can't be a grace note." };
    }
    const mi = Math.max(0, this.cursorMeasureIdx(v));

    if (!el.hasAttribute("grace")) {
      el.setAttribute("grace", "acc");
      for (const n of extractNoteElements(el)) clearTieState(n);
      normalizeTies(this, { lo: mi, hi: mi });
      this.normalizePlaceholdersAll();
      this.markEditAround(mi);
      return { ok: true, id: ref.id, grace: true };
    }

    /* Grace → normal: lift it out, then insert its written value at the slot
       it occupied (cursor just before it — `ref.index - 1`, as for the
       dot-overflow re-insert), placing the element itself. */
    const graceVal = el.getAttribute("grace") ?? "acc";
    const dur = (el.getAttribute("dur") ?? "4") as Duration;
    const dots = parseInt(el.getAttribute("dots") ?? "0", 10) as Dots;
    const notes = extractResolvedFromElement(el);
    const parent = el.parentElement!;
    const next = el.nextSibling;
    el.removeAttribute("grace");
    parent.removeChild(el);
    this.cursors[v] = Math.max(0, ref.index - 1);
    const loc = locateCursor(this, v, this.cursors[v]);
    const plan = loc && !loc.inTuplet ? planInsert(this, loc, ticksOf(dur, dots)) : null;
    if (!plan || !plan.ok) {
      el.setAttribute("grace", graceVal);
      parent.insertBefore(el, next);
      this.cursors[v] = ref.index;
      return { ok: false, reason: plan && !plan.ok ? plan.reason : "Doesn't fit." };
    }
    const id = insertWithSplit(this, { notes, duration: dur, dots }, false, el);
    normalizeTies(this, { lo: mi, hi: mi + 1 });   // a split chain may reach M+1; prunes slurs on a dropped element
    this.normalizePlaceholdersAll();
    this.cursors[v] = Math.min(this.cursors[v], this.getVoiceLength(v));
    this.markEditAround(mi);
    return { ok: true, id: id ?? ref.id, grace: false };
  }

  /** `Shift+G`: toggle the slash on the current grace (acc ↔ unacc). A slashed
   *  grace never beams, so slashing a beamed member takes it out of its beam
   *  (graceBeamRuns). On a normal note it is `G` plus the slash: a slashed
   *  grace in one step, refused where `G` is. */
  toggleGraceSlashOnCurrent(
    mode: "insert" | "overwrite",
  ): { ok: true; id: string; slashed: boolean } | { ok: false; reason: string } {
    const v = this.currentVoice;
    const ref = this.getCurrentElement(v, mode);
    if (!ref || !ref.elem.hasAttribute("grace")) {
      const r = this.toggleGraceOnCurrent(mode);
      if (!r.ok) return r;
      ref!.elem.setAttribute("grace", "unacc");
      return { ok: true, id: r.id, slashed: true };
    }
    const slashed = ref.elem.getAttribute("grace") !== "unacc";
    ref.elem.setAttribute("grace", slashed ? "unacc" : "acc");
    this.markEditAround(Math.max(0, this.cursorMeasureIdx(v)));
    return { ok: true, id: ref.id, slashed };
  }

  toggleHarmonicAtCursor(
    mode: "insert" | "overwrite",
  ): { id: string; on: boolean } | null {
    const v = this.currentVoice;
    const ref = this.getCurrentElement(v, mode);
    if (!ref) return null;
    const slot = ref.elem;
    if (slot.localName !== "note" && slot.localName !== "chord") return null;
    if (slot.hasAttribute("grace")) return null; /* no harmonic on a grace */
    if (isPlaceholder(slot)) return null;
    const notes = slot.localName === "note"
      ? [slot]
      : Array.from(slot.children).filter((n) => n.localName === "note");
    if (notes.length === 0) return null;
    if (slot.getAttribute("data-hkl-harmonic") === "true") {
      slot.removeAttribute("data-hkl-harmonic");
      for (const n of notes) { n.removeAttribute("head.shape"); n.removeAttribute("head.fill"); }
      return { id: ref.id, on: false };
    }
    slot.setAttribute("data-hkl-harmonic", "true");
    /* Diamond on the highest-pitched written note (diatonic oct·7 + step).
       `head.fill="void"` forces the OPEN diamond (SMuFL noteheadDiamondHalf)
       regardless of duration, so the harmonic is unfilled (a quarter would
       otherwise draw the filled black diamond). */
    const rank = (n: Element): number => {
      const oct = parseInt(n.getAttribute("oct") ?? "4", 10);
      const pn = (n.getAttribute("pname") ?? "c").toLowerCase();
      return (Number.isFinite(oct) ? oct : 4) * 7 + Math.max(0, "cdefgab".indexOf(pn));
    };
    let top = notes[0];
    for (const n of notes) if (rank(n) > rank(top)) top = n;
    top.setAttribute("head.shape", "diamond");
    top.setAttribute("head.fill", "void");
    return { id: ref.id, on: true };
  }

  /** Doc-level action: fill every partial-but-not-empty layer (across every
   *  measure, every voice) with beat-aligned rests using `decomposeBeatAlignedRests`.
   *  Empty layers stay empty (placeholders only — represent intentional silence);
   *  full layers stay full; partial layers get their trailing placeholders
   *  replaced with visible rests summing to the residual ticks. Cursor
   *  reanchors per voice via the look-forward survival list. */
  fillIncompleteMeasures(): { measuresAffected: number } {
    const measures = this.allMeasures();
    const tsOf = measureTimeSigs(this.doc);
    let measuresAffected = 0;
    /* Per-voice cursor preservation: snapshot the look-forward anchors
       before mutating. */
    const looks: Record<number, Element[]> = {};
    for (let v = 1; v <= this.totalVoices(); v++) {
      const flat = this.flatChildren(v);
      const c = this.cursors[v];
      looks[v] = c < flat.length ? flat.slice(c) : [];
    }
    for (let mi = 0; mi < measures.length; mi++) {
      const cap = this.measureTicksAt(mi);
      for (let v = 1; v <= this.totalVoices(); v++) {
        const layer = this.layerInMeasure(measures[mi], v);
        if (!layer) continue;
        const cc = this.contentChildren(layer);
        if (cc.length === 0) continue;          /* fully empty — leave alone */
        let total = 0;
        for (const c of cc) total += realTicks(c);
        if (total >= cap) continue;              /* full — nothing to add */
        /* Replace any trailing placeholders with beat-aligned rests of
           (cap - total) ticks, aligned to the current content's end. */
        for (const c of Array.from(layer.children)) {
          if (isPlaceholder(c)) layer.removeChild(c);
        }
        const ts = tsOf.get(measures[mi]) ?? readTimeSig(this.doc);
        for (const r of decomposeBeatAlignedRests(total, cap - total, ts)) {
          layer.appendChild(buildRestElement(this.doc, { duration: r.dur, dots: r.dots }));
        }
        measuresAffected++;
      }
    }
    this.normalizePlaceholdersAll();
    for (let v = 1; v <= this.totalVoices(); v++) {
      this.reanchorCursorAfter(v, looks[v] ?? []);
    }
    return { measuresAffected };
  }

  /** Insert a new empty measure BEFORE `beforeMeasureIdx`. The new measure
   *  carries the standard four layers, each filled with full-measure
   *  placeholders. Also breaks any slurs/ties that would now span across
   *  the new (empty) measure: slurs whose endpoints straddle the
   *  insertion are pruned outright; ties are re-realized by `normalizeTies`,
   *  which can no longer pair adjacent notes across the void and demotes
   *  them to stubs. Returns the new measure element. */
  insertMeasureAt(beforeMeasureIdx: number): Element {
    const measures = this.allMeasures();
    if (beforeMeasureIdx >= measures.length) {
      return this.appendMeasure();
    }
    const idx = Math.max(0, beforeMeasureIdx);
    /* Capture pre-insertion measure indexes for every slur endpoint so we
       can detect which slurs straddle the new measure.
       Read the DOM ONCE (2026-09-02). This used to call `measures.findIndex`
       with an attribute `querySelector` per measure for each endpoint, i.e.
       O(slurs × measures) queries: on the sonata, 922 slurs over 446 measures
       came to 432 000 `querySelector` calls and 406 ms of the 523 ms mutation,
       which was the whole reason a blank-measure insert cost ~4x a note edit
       (`edit-cost-attribution.js --arg edit=ctrlm`). Same fix, and same lesson, as the
       spanner-growth loop in splice.ts. */
    const slurs = Array.from(this.doc.querySelectorAll('slur'));
    const slurStraddle: Element[] = [];
    if (slurs.length) {
      /* Only the endpoints matter, so collect those ids first and fill the
         index map in one pass over the measures (one query each). */
      const want = new Set<string>();
      for (const slur of slurs) {
        for (const attr of ['startid', 'endid']) {
          const v = (slur.getAttribute(attr) ?? '').replace('#', '');
          if (v) want.add(v);
        }
      }
      const miOfId = new Map<string, number>();
      if (want.size) {
        for (let i = 0; i < measures.length; i++) {
          for (const el of Array.from(measures[i].querySelectorAll('[*|id]'))) {
            const id = el.getAttribute('xml:id');
            if (id && want.has(id)) miOfId.set(id, i);
          }
        }
      }
      for (const slur of slurs) {
        const sid = (slur.getAttribute('startid') ?? '').replace('#', '');
        const eid = (slur.getAttribute('endid') ?? '').replace('#', '');
        if (!sid || !eid) continue;
        const startMi = miOfId.get(sid);
        const endMi = miOfId.get(eid);
        if (startMi === undefined || endMi === undefined) continue;
        const lo = Math.min(startMi, endMi);
        const hi = Math.max(startMi, endMi);
        /* A slur straddles iff the insertion point falls strictly between
           the endpoints' measures. lo < idx <= hi means the new measure
           (which inserts BEFORE measures[idx]) lands between them. */
        if (lo < idx && idx <= hi) slurStraddle.push(slur);
      }
    }

    const section = this.doc.querySelector("section");
    if (!section) throw new Error("section element missing");
    const m = el(this.doc, "measure", { "xml:id": newId("m") });
    this.appendMeasureStaves(m);
    /* measures[idx] may be wrapped in an <ending>; insertBefore needs a node
       that is a direct child of <section>. Walk up to the section-level
       ancestor (the <ending>, if any) so we insert before the whole volta. */
    let ref: Node = measures[idx];
    while (ref.parentNode && ref.parentNode !== section) ref = ref.parentNode;
    /* If a section break (<sb data-hkl-section>) sits just before the
       reference measure, insert BEFORE the break so the break + its section
       title stay together and the new measure joins the PREVIOUS section. */
    const sbPrev = (ref as Element).previousElementSibling;
    if (sbPrev && sbPrev.localName === "sb" && sbPrev.getAttribute("data-hkl-section") === "true") {
      ref = sbPrev;
    }
    section.insertBefore(m, ref);
    /* Renumber all <measure @n> (section-aware: restarts at each header). */
    this.renumberMeasures();
    this.setBarlines();
    /* Sever the slurs that now straddle the new (empty) measure. */
    for (const slur of slurStraddle) slur.parentNode?.removeChild(slur);
    this.normalizePlaceholdersAll();
    /* Ties: re-realize with the new flat ordering. Notes that were tied
       across the old measure boundary now have the new empty measure's
       wrapper as their "next slot" — extractNoteElements returns [] for
       a wrapper, so the realized tie can't pair and is demoted to a stub. */
    normalizeTies(this);
    return m;
  }

  /** Toggle the "double bar line" marker on the measure at `measureIdx`.
   *  Sets @right="dbl" if currently unset (or any non-dbl value other than
   *  "end"); clears it if currently "dbl". No-op on the last measure (which
   *  always carries @right="end"). Returns the new state, or null on no-op. */
  toggleDoubleBarAt(measureIdx: number): 'dbl' | 'cleared' | null {
    const measures = this.allMeasures();
    if (measureIdx < 0 || measureIdx >= measures.length) return null;
    if (measureIdx === measures.length - 1) return null; /* final bar locked */
    const m = measures[measureIdx];
    const cur = m.getAttribute("right");
    if (cur === "dbl") {
      m.removeAttribute("right");
      return 'cleared';
    }
    m.setAttribute("right", "dbl");
    return 'dbl';
  }

  /** Toggle a forward (start) repeat barline on the measure at `measureIdx`.
   *  Sets @left="rptstart" if currently unset; clears it if already a repeat
   *  start. @left is otherwise unused (setBarlines never touches it), so no
   *  measure is locked. Returns the new state, or null on bad index. */
  toggleRepeatStartAt(measureIdx: number): 'rptstart' | 'cleared' | null {
    const measures = this.allMeasures();
    if (measureIdx < 0 || measureIdx >= measures.length) return null;
    const m = measures[measureIdx];
    if (m.getAttribute("left") === "rptstart") {
      m.removeAttribute("left");
      return 'cleared';
    }
    m.setAttribute("left", "rptstart");
    return 'rptstart';
  }

  /** Toggle a backward (end) repeat barline on the measure at `measureIdx`.
   *  Sets @right="rptend" if currently unset, "dbl", or "end"; clears it if
   *  already a repeat end. Allowed on the final measure (setBarlines preserves
   *  rptend there for whole-piece repeats). Returns the new state, or null on
   *  bad index. */
  toggleRepeatEndAt(measureIdx: number): 'rptend' | 'cleared' | null {
    const measures = this.allMeasures();
    if (measureIdx < 0 || measureIdx >= measures.length) return null;
    const m = measures[measureIdx];
    const isLast = measureIdx === measures.length - 1;
    if (m.getAttribute("right") === "rptend") {
      m.removeAttribute("right");
      /* Restore the final-bar sentinel if we just cleared the last measure. */
      if (isLast) m.setAttribute("right", "end");
      return 'cleared';
    }
    m.setAttribute("right", "rptend");
    return 'rptend';
  }

  /* ── empty-cell flags (hide-empty / multirest) — model/empty-flags.ts ──── */

  /** Empty (measure, staff) cells in the inclusive rectangle. */
  emptyCellsIn(mLo: number, mHi: number, sLo: number, sHi: number): Cell[] {
    return emptyCellsInImpl(this, mLo, mHi, sLo, sHi);
  }

  cellIsEmpty(measureIdx: number, staffN: number): boolean {
    const m = this.allMeasures()[measureIdx];
    return !!m && cellIsEmptyImpl(m, staffN);
  }

  cellHasFlag(measureIdx: number, staffN: number, flag: EmptyFlag): boolean {
    const m = this.allMeasures()[measureIdx];
    return !!m && cellHasFlagImpl(m, staffN, flag);
  }

  /** Render units for a view (model/multirest.ts): which measures engrave as
   *  ONE multimeasure rest. Active only when the view shows exactly one staff.
   *  Cached per (view, docVersion) — every consumer (serialize, renderer,
   *  cursor, selection, input) must read THIS so they agree by construction. */
  renderUnits(viewStaves?: number[] | null): RenderUnitIndex {
    const key = viewStaves ? viewStaves.slice().sort((a, b) => a - b).join(',') : 'all';
    const ver = this.docVersion();
    const c = this.unitsCache;
    if (c && c.key === key && c.ver === ver) return c.idx;
    const measures = this.allMeasures();
    const staves = viewStaves ?? this.instruments().flatMap((inst) => inst.staffNs);
    const idx = staves.length === 1
      ? new RenderUnitIndex(measures.length, collapsibleRuns(measures, staves[0]))
      : identityUnits(measures.length);
    this.unitsCache = { key, ver, idx };
    return idx;
  }
  private unitsCache: { key: string; ver: number; idx: RenderUnitIndex } | null = null;

  /** The staff subset the score is currently RENDERED with (null = all).
   *  Set by the renderer on every render so cursor / selection / input code
   *  can ask `unitsForView()` without threading viewStaves through. */
  setRenderView(viewStaves: number[] | null): void {
    this.renderView = viewStaves ? viewStaves.slice() : null;
  }
  renderViewStaves(): number[] | null {
    return this.renderView ? this.renderView.slice() : null;
  }
  /** renderUnits() for the current render view. */
  unitsForView(): RenderUnitIndex {
    return this.renderUnits(this.renderView);
  }
  private renderView: number[] | null = null;

  /** Set every cell to the flag state the FEWER of them hold (tie → on); see
   *  empty-flags.ts. Marks the touched measures render-dirty: the flag is an
   *  attribute on `<staff>`, so the splicer's per-measure signatures change and
   *  the affected lines re-flow / re-place like any other edit. */
  toggleEmptyFlag(cells: readonly Cell[], flag: EmptyFlag): FlagToggleResult | null {
    const r = toggleEmptyFlagOnCells(this, cells, flag);
    if (r) this.markDirtyMeasures(r.measureLo, r.measureHi);
    return r;
  }

  /** Toggle a 1st/2nd ending (volta) on the measure at `measureIdx`, one
   *  measure at a time. The MEI encoding wraps `<measure>` elements in an
   *  `<ending n="…">` inside `<section>`; Verovio draws the volta bracket.
   *
   *  Type is context-derived (Max): a measure carrying a backward repeat
   *  (`@right="rptend"`) starts a **1st** ending; the measure immediately
   *  after a backward-repeat measure starts a **2nd** ending; any other
   *  measure **extends an adjacent** ending (grows it by one measure). A
   *  measure already in an ending toggles **off** (only at the ending's edge,
   *  to keep each ending contiguous). Returns `{ n, action }` or null on
   *  no-op. */
  toggleEndingAt(measureIdx: number):
    { n: number; action: 'created' | 'extended' | 'removed' } | null {
    const measures = this.allMeasures();
    if (measureIdx < 0 || measureIdx >= measures.length) return null;
    const m = measures[measureIdx];
    const section = this.doc.querySelector("section");
    if (!section) return null;

    /* Toggle off — only at an edge (interior removal would split the volta). */
    const owner = m.closest("ending");
    if (owner) {
      const kids = Array.from(owner.children).filter((c) => c.localName === "measure");
      const isFirst = kids[0] === m;
      const isLast = kids[kids.length - 1] === m;
      if (!isFirst && !isLast) return null;
      const n = parseInt(owner.getAttribute("n") ?? "1", 10) || 1;
      if (kids.length === 1) {
        /* Last measure in the ending — unwrap and drop the ending. */
        section.insertBefore(m, owner);
        owner.parentNode?.removeChild(owner);
      } else if (isFirst) {
        section.insertBefore(m, owner); /* before the ending → order preserved */
      } else {
        section.insertBefore(m, owner.nextSibling); /* after the ending */
      }
      return { n, action: 'removed' };
    }

    /* Create or extend. */
    const right = m.getAttribute("right");
    const prev = measures[measureIdx - 1] ?? null;
    const next = measures[measureIdx + 1] ?? null;
    const prevEnding = prev?.closest("ending") ?? null;
    const nextEnding = next?.closest("ending") ?? null;

    if (right === "rptend" && !prevEnding) {
      const ending = el(this.doc, "ending", { n: "1", "xml:id": newId("ending") });
      section.insertBefore(ending, m);
      ending.appendChild(m);
      return { n: 1, action: 'created' };
    }
    if (prev?.getAttribute("right") === "rptend" && !nextEnding) {
      const ending = el(this.doc, "ending", { n: "2", "xml:id": newId("ending") });
      section.insertBefore(ending, m);
      ending.appendChild(m);
      return { n: 2, action: 'created' };
    }
    /* Extend an adjacent ending in either direction. */
    if (prevEnding) {
      prevEnding.appendChild(m); /* m sits right after prevEnding → stays in order */
      const n = parseInt(prevEnding.getAttribute("n") ?? "1", 10) || 1;
      return { n, action: 'extended' };
    }
    if (nextEnding) {
      nextEnding.insertBefore(m, nextEnding.firstChild);
      const n = parseInt(nextEnding.getAttribute("n") ?? "1", 10) || 1;
      return { n, action: 'extended' };
    }
    return null; /* no repeat context + no adjacent ending → nothing sensible */
  }

  /** Toggle a page break (`<pb>`) BEFORE the measure at `measureIdx`. The
   *  `<pb>` is a section-level sibling inserted just before the measure (or
   *  its `<ending>` wrapper). Verovio honors it under breaks:'encoded' in page
   *  view. No-op before the first measure (nothing to break onto a new page).
   *  Returns true if added, false if removed, null on bad index. */
  togglePageBreakAt(measureIdx: number): boolean | null {
    const measures = this.allMeasures();
    if (measureIdx <= 0 || measureIdx >= measures.length) return null;
    const section = this.doc.querySelector("section");
    if (!section) return null;
    /* The section-level node containing this measure (itself, or its ending). */
    let node: Node = measures[measureIdx];
    while (node.parentNode && node.parentNode !== section) node = node.parentNode;
    const prev = (node as Element).previousElementSibling;
    if (prev && prev.localName === "pb") {
      prev.parentNode?.removeChild(prev);
      return false;
    }
    section.insertBefore(el(this.doc, "pb", { "xml:id": newId("pb") }), node);
    return true;
  }

  /** The node a manual break is placed before: the measure itself, or its
   *  `<ending>` wrapper when the measure is the ending's first (a break before
   *  a volta's first bar sits at section level — where `injectPins` and
   *  `hardStartIds` look for it). An interior ending measure keeps the break
   *  inside the ending, directly before it. */
  private breakAnchorOf(measure: Element): Element {
    const parent = measure.parentElement;
    if (parent && parent.localName === "ending") {
      const first = Array.from(parent.children).find((c) => c.localName === "measure");
      if (first === measure) return parent;
    }
    return measure;
  }

  /** The manual break directly before the measure at `measureIdx` (any
   *  `<scoreDef>` between is skipped, like the MusicXML exporter does):
   *  'lock' = a plain `<sb>` (a manual line break — Alt+Shift+↑/↓, or any
   *  foreign `<sb>`), 'section' = a section header's `<sb data-hkl-section>`,
   *  'page' = `<pb>`; null when nothing breaks before it. */
  hardBreakBefore(measureIdx: number): 'lock' | 'section' | 'page' | null {
    const measures = this.allMeasures();
    if (measureIdx < 0 || measureIdx >= measures.length) return null;
    const node = this.breakAnchorOf(measures[measureIdx]);
    for (let sib = node.previousElementSibling; sib; sib = sib.previousElementSibling) {
      const ln = sib.localName;
      if (ln === "pb") return 'page';
      if (ln === "sb") return sib.getAttribute("data-hkl-section") === "true" ? 'section' : 'lock';
      if (ln === "scoreDef") continue;
      break;
    }
    return null;
  }

  /** Set or clear a MANUAL LINE BREAK — a plain `<sb>` ("lock", 2026-09-11) —
   *  before the measure at `measureIdx`. The page line-break owner treats it
   *  as a hard line start and a reflow-section boundary (render/linebreaks.ts
   *  `hardStartIds`/`sectionRanges`); it saves in the .hkc as is and exports
   *  as `<print new-system="yes"/>`. Never touches a section header's `<sb>`
   *  or a `<pb>`. Returns true when the document changed. */
  setLineLockAt(measureIdx: number, on: boolean): boolean {
    const measures = this.allMeasures();
    if (measureIdx <= 0 || measureIdx >= measures.length) return false;
    const node = this.breakAnchorOf(measures[measureIdx]);
    const parent = node.parentElement;
    if (!parent) return false;
    let lock: Element | null = null;
    for (let sib = node.previousElementSibling; sib; sib = sib.previousElementSibling) {
      const ln = sib.localName;
      if (ln === "sb" && sib.getAttribute("data-hkl-section") !== "true") { lock = sib; break; }
      if (ln === "scoreDef" || ln === "sb" || ln === "pb") continue;
      break;
    }
    if (on) {
      if (lock) return false;
      parent.insertBefore(el(this.doc, "sb", { "xml:id": newId("sb") }), node);
      return true;
    }
    if (!lock) return false;
    lock.parentNode?.removeChild(lock);
    return true;
  }

  /** Section header (movement title) at the measure `measureIdx`. Pass a
   *  non-empty `title` to set/replace, or '' to remove. A section header:
   *    - tags the measure with `data-hkl-section-title` (rendered centered,
   *      displacing the system, by the post-render injector in main.ts);
   *    - forces a system break (`<sb data-hkl-section>`) so it starts a new
   *      system (Verovio honors it under breaks:'encoded');
   *    - puts a final barline (`@right="end"`) on the preceding measure;
   *    - restarts measure numbering at this measure.
   *  No-op before the first measure (that's the title block's job). Returns
   *  true if set, false if removed, null on bad index. */
  setSectionHeaderAt(measureIdx: number, title: string): boolean | null {
    const measures = this.allMeasures();
    if (measureIdx <= 0 || measureIdx >= measures.length) return null;
    const section = this.doc.querySelector("section");
    if (!section) return null;
    const m = measures[measureIdx];
    let node: Node = m;
    while (node.parentNode && node.parentNode !== section) node = node.parentNode;
    const prev = (node as Element).previousElementSibling;
    const sectionSb = prev && prev.localName === "sb"
      && prev.getAttribute("data-hkl-section") === "true" ? prev : null;

    if (!title) {
      m.removeAttribute("data-hkl-section-title");
      sectionSb?.parentNode?.removeChild(sectionSb);
      this.setBarlines();
      this.renumberMeasures();
      return false;
    }

    m.setAttribute("data-hkl-section-title", title);
    if (!sectionSb) {
      section.insertBefore(
        el(this.doc, "sb", { "xml:id": newId("sb"), "data-hkl-section": "true" }),
        node,
      );
    }
    /* Final barline on the measure before the section (unless it's a repeat). */
    const prevMeasure = measures[measureIdx - 1];
    if (prevMeasure && prevMeasure.getAttribute("right") !== "rptend") {
      prevMeasure.setAttribute("right", "end");
    }
    this.renumberMeasures();
    return true;
  }

  /* ── navigation ─────────────────────────────────────────────────────────── */

  switchVoice(dir: "up" | "down"): Voice {
    const cur = this.currentVoice;
    const maxV = this.totalVoices();
    let next: Voice;
    if (dir === "up") next = cur > 1 ? cur - 1 : 1;
    else next = cur < maxV ? cur + 1 : maxV;
    if (next === cur) return next;
    return this.setVoicePreservingMeasure(next);
  }

  /** Switch the active voice to `tgtV` while preserving the cursor's visual
   *  measure index and within-measure tick offset. The placeholder invariant
   *  (every voice has at least one cursor stop per measure) guarantees a valid
   *  target landing exists.
   *
   *  Replaces the legacy time-based translation (`getTimeAt` +
   *  `findCursorAtOrBefore`) which silently flipped measures at wrapper-stop
   *  boundaries: zero-tick wrappers alias with "past last content of prev
   *  measure," so absolute-tick equality is structurally ambiguous and the
   *  off-by-one accounting in `findCursorAtOrBefore` resolved it to whichever
   *  measure came first in the target voice's flat stream — usually the wrong
   *  one when the two voices had different content shapes. */
  setVoicePreservingMeasure(tgtV: Voice): Voice {
    const srcV = this.currentVoice;
    if (srcV === tgtV) return tgtV;
    const measures = this.allMeasures();
    if (measures.length === 0) {
      this.setVoice(tgtV);
      return tgtV;
    }
    const srcMeasure = this.cursorMeasureIdx(srcV);
    const srcAbs = this.getCursorAbsoluteTicks(srcV);
    /* The cursor "selects" the element to its LEFT, flat[c] (cursor.ts: c is
     * "past flat[c]"). To move VERTICALLY onto the target voice's note at the
     * same moment, find the target element SOUNDING at the source note's onset
     * (onset ≤ srcOnset < onset+dur) and put the cursor PAST it (cursor = that
     * element's flat index), so it becomes the current element. Matching the
     * onset TICK instead would land the cursor at the note's left edge (= the
     * measure start when the note starts at tick 0), not on the note. */
    const srcFlat = this.flatChildren(srcV);
    const srcC = this.cursors[srcV];
    const srcDur = srcC < srcFlat.length ? realTicks(srcFlat[srcC]) : 0;
    const srcOnset = srcAbs - srcDur;
    this.setVoice(tgtV);
    let cand: number;
    if (srcDur > 0) {
      /* Real current note → select the target element covering its onset. */
      const tgtFlat = this.flatChildren(tgtV);
      cand = -1;
      for (let j = 0; j < tgtFlat.length; j++) {
        const dur = realTicks(tgtFlat[j]);
        if (dur <= 0) continue;                       // skip zero-tick wrappers/placeholders
        const end = this.getTickPositionAt(tgtV, j);  // "past flat[j]" = its end tick
        if (end - dur <= srcOnset + TICK_EPS && srcOnset < end - TICK_EPS) { cand = j; break; }
      }
      if (cand < 0) cand = this.findCursorByTickPosition(tgtV, srcOnset);
    } else {
      /* No real current element (cursor at a measure-start wrapper / past-end):
       * preserve the cursor's tick position rather than selecting a note. */
      cand = this.findCursorByTickPosition(tgtV, srcOnset);
    }
    if (this.cursorVisualMeasureAtIndex(tgtV, cand, "insert") !== srcMeasure) {
      cand = this.getFirstVisualCursorInMeasure(tgtV, srcMeasure, "insert");
    }
    this.setCursor(cand, tgtV);
    return tgtV;
  }

  /** Cumulative duration (in 64th-note ticks) of elements before `cursor`
   *  in `voice` (across all measures). */
  getTimeAt(voice: Voice, cursor: number): number {
    const flat = this.flatChildren(voice);
    const upto = Math.max(0, Math.min(cursor, flat.length));
    let t = 0;
    for (let i = 0; i < upto; i++) t += elementDurationTicks(flat[i]);
    return t;
  }

  findCursorAtOrBefore(voice: Voice, targetTime: number): number {
    const flat = this.flatChildren(voice);
    let cumulative = 0;
    let bestCursor = 0;
    for (let i = 0; i <= flat.length; i++) {
      if (cumulative <= targetTime) bestCursor = i;
      else break;
      if (i < flat.length) cumulative += elementDurationTicks(flat[i]);
    }
    return bestCursor;
  }

  setVoice(v: Voice): void {
    const oldV = this.currentVoice;
    this.currentVoice = v;
    if (this.cursors[v] > this.getVoiceLength(v)) this.cursors[v] = this.getVoiceLength(v);
    void oldV; /* cursor-leave autofill disabled — see autofill docblock */
  }

  moveCursor(dir: "left" | "right"): number {
    const v = this.currentVoice;
    const len = this.getVoiceLength(v);
    let c = this.cursors[v];
    if (dir === "left" && c > 0) c--;
    else if (dir === "right" && c < len) c++;
    this.cursors[v] = c;
    /* Cursor-leave autofill disabled — see autofill docblock. */
    return this.cursors[v];
  }

  setCursor(c: number, voice?: Voice): void {
    const v = voice ?? this.currentVoice;
    const len = this.getVoiceLength(v);
    this.cursors[v] = Math.max(0, Math.min(len, c));
    /* Cursor-leave autofill disabled — see autofill docblock. */
  }

  cursorToEnd(voice?: Voice): void {
    const v = voice ?? this.currentVoice;
    this.cursors[v] = this.getVoiceLength(v);
    /* Cursor-leave autofill disabled — see autofill docblock. */
  }

  /* ── autofill (disabled — currently unwired from automatic triggers) ───
   *
   * Automatic autofill — where leaving a partial measure with later-content
   * siblings would silently materialize beat-aligned rests in its trailing
   * placeholder space, and a meter change would run the same sweep
   * doc-wide — is intentionally NOT triggered anywhere in the model.
   * Forced fill-on-leave caused more surprise edits than it prevented;
   * the user can still re-anchor cursor position via `reanchorCursorAfter`
   * after a structural mutation (see `setTimeSig` for the only remaining
   * call site).
   *
   * The primitives below (`autofillMeasure`, `autofillAllAbandoned`,
   * `autofillAllAndReanchor`, `autofillOnLeave`) and the
   * `restfill.ts` helpers are retained because they're expected to be
   * wired up later as an EXPLICIT document-level sweep command (a "fill
   * all partial measures with rests now" action). Until then, they are
   * dead code — `autofillAllAndReanchor` is the most likely public entry
   * point for the future command.
   *
   * To re-enable per-cursor-motion autofill, restore the `autofillOnLeave`
   * calls in `switchVoice` / `setVoice` / `moveCursor` / `setCursor` /
   * `cursorToEnd` (each was capturing `prevMIdx` and dispatching on a
   * measure change); restore the `autofillAllAndReanchor` call in
   * `setTimeSig` in place of the inline reanchor. */

  /** Sweep called when the cursor leaves a (voice, measure). When the layer
   *  has real content but isn't full, AND this voice has content in some
   *  strictly-later measure, replace its trailing placeholder space with
   *  visible beat-aligned rests. The rests are plain `<rest>` elements with
   *  no special marker — once placed, they behave like manually-entered
   *  rests (extending the measure requires deleting them first). */
  private autofillMeasure(voice: Voice, measureIdx: number): void {
    const layers = this.allLayers(voice);
    if (measureIdx < 0 || measureIdx >= layers.length) return;
    const layer = layers[measureIdx];
    const cc = this.contentChildren(layer);
    if (cc.length === 0) return;
    let hasLaterContent = false;
    for (let m = measureIdx + 1; m < layers.length; m++) {
      if (this.contentChildren(layers[m]).length > 0) {
        hasLaterContent = true;
        break;
      }
    }
    if (!hasLaterContent) return;
    let total = 0;
    for (const c of cc) total += realTicks(c);
    const cap = this.measureTicksForLayer(layer);
    if (total >= cap) return;
    for (const c of Array.from(layer.children)) {
      if (isPlaceholder(c)) layer.removeChild(c);
    }
    const ts = this.timeSigAt(measureIdx);
    for (const r of decomposeBeatAlignedRests(total, cap - total, ts)) {
      layer.appendChild(buildRestElement(this.doc, { duration: r.dur, dots: r.dots }));
    }
  }

  /** Scan every measure of `voice` (except the cursor's current measure)
   *  and run `autofillMeasure` on each. Per the autofill rules, this is a
   *  no-op for measures that don't qualify (fully-empty, full, or no
   *  later-content sibling). Cheap O(measures) walk. */
  private autofillAllAbandoned(voice: Voice): void {
    const cursorMIdx = this.cursorMeasureIdx(voice);
    const layers = this.allLayers(voice);
    for (let m = 0; m < layers.length; m++) {
      if (m === cursorMIdx) continue;
      this.autofillMeasure(voice, m);
    }
  }

  /** Run the doc-wide autofill sweep and re-anchor the cursor. The sweep
   *  can vanish elements (placeholders consumed; wrappers collapsing when
   *  shouldEmitWrapper flips), so we capture an ordered list of "look-forward
   *  anchors" — the elements at or past the cursor in the OLD flat — and
   *  snap to the first one that still exists in the NEW flat. This preserves
   *  the cursor's semantic position (= "the cursor is about to enter / move
   *  past element X") across structural shifts.
   *
   *  Time-based reanchoring was rejected because wrappers have zero realTicks,
   *  so multiple consecutive cursor positions can share the same time;
   *  `findCursorAtOrBefore` then picks the rightmost, advancing the cursor
   *  on a no-op autofill (e.g. `setCursor(0)` in an empty doc snapping to
   *  cursor=1 past the wrapper). The look-forward anchor list keeps the
   *  cursor stable on a no-op sweep and advances it only when the look-forward
   *  elements actually vanish. */
  private autofillAllAndReanchor(voice: Voice): void {
    const flat = this.flatChildren(voice);
    const c = this.cursors[voice];
    const lookForward: Element[] = c < flat.length ? flat.slice(c) : [];
    this.autofillAllAbandoned(voice);
    this.reanchorCursorAfter(voice, lookForward);
  }

  /** Snap the cursor to the first survivor in `lookForward` (an ordered
   *  list of elements captured from the OLD flat before a structural
   *  change). If no survivor exists, snap to past-end. Used by both
   *  mutation paths (post-mutation cursor preservation, no autofill) and
   *  by the autofill helpers (combined autofill + reanchor). */
  private reanchorCursorAfter(voice: Voice, lookForward: Element[]): void {
    const newFlat = this.flatChildren(voice);
    for (const el of lookForward) {
      const idx = newFlat.indexOf(el);
      if (idx >= 0) {
        this.cursors[voice] = idx;
        return;
      }
    }
    this.cursors[voice] = this.getVoiceLength(voice);
  }

  /** Cursor-leave-measure helper. Autofill exactly ONE abandoned measure
   *  for `voice` (the one the cursor just left), then reanchor. Used by
   *  cursor-motion paths (moveCursor / setCursor / cursorToEnd) and voice
   *  switches (switchVoice / setVoice). prevMeasureIdx < 0 → reanchor
   *  only; no autofill target. */
  private autofillOnLeave(voice: Voice, prevMeasureIdx: number): void {
    const flat = this.flatChildren(voice);
    const c = this.cursors[voice];
    const lookForward: Element[] = c < flat.length ? flat.slice(c) : [];
    if (prevMeasureIdx >= 0) this.autofillMeasure(voice, prevMeasureIdx);
    this.reanchorCursorAfter(voice, lookForward);
  }

  /** Translate the current voice's cursor position into an MEI (measureIdx,
   *  tstamp) Moment. Used by voice-mode expression entry — the entered
   *  dynam/hairpin lands at the time of the cursor's anchor element.
   *
   *  Anchor convention: the cursor's "moment" is the onset time of the
   *  element AT the cursor (i.e., the element that would be replaced in
   *  overwrite mode, or the element you'd skip past with Right-arrow in
   *  insert mode). When the cursor is past the last element, returns the
   *  last measure's end-of-content moment. */
  momentForCursor(voice: Voice, cursor: number): Moment | null {
    const layers = this.allLayers(voice);
    if (layers.length === 0) return null;
    const loc = locateCursor(this, voice, cursor);
    if (!loc) return null;
    const ticksInMeasure = this.timeWithinMeasure(
      voice,
      loc.measureIdx,
      loc.withinIdx,
    );
    /* tstamp is in beats of the measure's OWN meter (mid-piece meter change),
       so the beat unit must be the one in effect at loc.measureIdx — not the
       head. absoluteTickForMoment uses the same local unit to invert this. */
    const { unit } = this.meterAt(loc.measureIdx);
    const ticksPerBeat = 64 / unit;
    return {
      measureIdx: loc.measureIdx,
      tstamp: 1 + ticksInMeasure / ticksPerBeat,
    };
  }

  /* ── tuplet helpers (public) ───────────────────────────────────────────── */

  isCursorInTuplet(voice?: Voice): boolean {
    return isCursorInTupletImpl(this, voice);
  }

  cursorTupletRemainingWrittenTicks(voice?: Voice): number | null {
    return cursorTupletRemainingWrittenTicksImpl(this, voice);
  }

  canInsertHere(
    duration: Duration,
    dots: Dots = 0,
  ): { ok: true } | { ok: false; reason: string } {
    return canInsertHereImpl(this, duration, dots);
  }

  /* ── mutations ──────────────────────────────────────────────────────────── */

  /** Create a new <tuplet> at the cursor and step the cursor onto its first
   *  placeholder (the fill anchor). Builds `num` placeholder slots of
   *  `atomicDur`. Rejects if the tuplet's real-time span doesn't fit in the
   *  remaining ticks of the current measure, or if the cursor is already
   *  inside a tuplet (no nesting in v1). Returns the tuplet's xml:id on
   *  success, null on rejection. */
  createTupletAtCursor(opts: {
    num: number;
    numbase: number;
    /** Optional: the span is `numbase × atomicDur` by identity; when given,
     *  checked against it (see tuplet-ops.ts). */
    spanDur?: Duration;
    spanDots?: Dots;
    atomicDur: Duration;
  }): { ok: true; id: string } | { ok: false; reason: string } {
    return createTupletAtCursorImpl(this, opts);
  }

  /** Insert a chord at the current voice's cursor; advances cursor. May
   *  split across measure boundaries with ties. Returns the first new
   *  element's xml:id, or null when an in-tuplet insert was rejected for
   *  overflow. */
  insertChordAtCursor(input: ChordInput): string | null {
    const v = this.currentVoice;
    const originalCursor = this.cursors[v];
    const mi = Math.max(0, this.cursorMeasureIdx(v));
    const id = insertWithSplit(this, input, false);
    if (id === null) return null;
    normalizeTies(this, { lo: mi, hi: mi + 1, insert: true });   // bounded overflow may touch M+1
    this.normalizePlaceholdersAll();
    this.cursors[v] = Math.min(this.cursors[v], this.getVoiceLength(v));
    this.markEditAround(mi);   // bounded overflow → M..M+1; tie realization → M±1
    return id;
  }

  /** Insert a rest at the current voice's cursor; advances cursor. May
   *  split across measure boundaries (no ties on rests). Inserting a rest
   *  does NOT resolve a pending tie (a rest has no matching pitch). */
  insertRestAtCursor(input: RestInput): string | null {
    const v = this.currentVoice;
    const mi = Math.max(0, this.cursorMeasureIdx(v));
    const id = insertWithSplit(this,
      { ...input, notes: [] as ReadonlyArray<ScoreNote> },
      true,
    );
    if (id === null) return null;
    normalizeTies(this, { lo: mi, hi: mi + 1, insert: true });
    this.normalizePlaceholdersAll();
    this.cursors[v] = Math.min(this.cursors[v], this.getVoiceLength(v));
    this.markEditAround(mi);
    return id;
  }

  /** Look up a `<note>` element by its xml:id, scanning all voices. Returns
   *  null when not present. Used by chord-internal selection operations.
   *  Uses a linear scan rather than querySelector with the `xml\\:id`
   *  attribute escape, which has had cross-environment quirks in testing. */
  private findNoteByIdAnywhere(noteId: string): Element | null {
    const notes = this.doc.querySelectorAll("note");
    for (const n of Array.from(notes)) {
      if (n.getAttribute("xml:id") === noteId) return n;
    }
    return null;
  }

  /** Delete a single `<note>` from its parent `<chord>`. The chord must
   *  exist as the note's parent and must have ≥2 note children (the typical
   *  invariant for a Composer-emitted chord). Behavior:
   *
   *    - Drops to ≥2 notes remaining: just removes the note child. Returns
   *      { collapsed: false, survivorId: null }.
   *    - Drops to 1 note remaining: collapses the chord wrapper to a bare
   *      `<note>` in the parent layer. The chord's @dur/@dots transfer to
   *      the survivor; @tie/@data-* on the chord wrapper are not used in
   *      Composer's emission so are not transferred. The survivor's xml:id
   *      is preserved (caller can migrate the chord-internal selection to
   *      it). Returns { collapsed: true, survivorId: <survivor xml:id> }.
   *
   *  Returns null when the note isn't a chord-child (caller should fall
   *  back to deleteAtCursor for bare-note deletion). After mutation:
   *  setBarlines + normalizeTies + normalizePlaceholders. Cursor untouched —
   *  the chord wrapper / bare-note replacement stays at the same flat index.
   */
  deleteNoteInChord(
    noteId: string,
  ): { collapsed: boolean; survivorId: string | null } | null {
    const note = this.findNoteByIdAnywhere(noteId);
    if (!note) return null;
    const chord = note.parentElement;
    if (!chord || chord.localName !== "chord") return null;
    const noteChildren = Array.from(chord.children).filter(
      (c) => c.localName === "note",
    );
    if (noteChildren.length < 2) return null;

    chord.removeChild(note);

    const remaining = Array.from(chord.children).filter(
      (c) => c.localName === "note",
    );
    let collapsed = false;
    let survivorId: string | null = null;
    if (remaining.length === 1) {
      /* Collapse: transfer @dur/@dots from chord wrapper to the surviving
         <note>, replace the wrapper with the note in the layer. */
      const survivor = remaining[0];
      const dur = chord.getAttribute("dur");
      const dots = chord.getAttribute("dots");
      if (dur) survivor.setAttribute("dur", dur);
      if (dots) survivor.setAttribute("dots", dots);
      const layer = chord.parentElement;
      if (layer) {
        layer.replaceChild(survivor, chord);
      }
      collapsed = true;
      survivorId = survivor.getAttribute("xml:id");
    }

    this.setBarlines();
    normalizeTies(this);
    this.normalizePlaceholdersAll();
    return { collapsed, survivorId };
  }

  /** Append `held` notes to the chord (or bare-note → chord) containing
   *  `anchorNoteId`. Used by chord-extend in INS mode. Behavior:
   *
   *    - Anchor is a chord-child note: appends each non-duplicate as a
   *      `<note>` child (inheriting chord wrapper's @dur/@dots). Re-sorts
   *      ascending by MIDI.
   *    - Anchor is a bare `<note>`: builds a new `<chord>` wrapper inheriting
   *      the bare note's @dur/@dots (stripped from the note), moves the
   *      original note into the wrapper, appends non-duplicates, sorts. The
   *      original note's xml:id is preserved (caller may keep its selection).
   *
   *  Duplicate predicate: `(q, r)` equality with any existing note in the
   *  chord (or with the bare-note anchor itself). Returns the added
   *  `<note>` xml:ids in MIDI-ascending order, plus the count of skipped
   *  duplicates. Returns null when the anchor isn't found or has no (q, r). */
  appendNotesToSelection(
    anchorNoteId: string,
    held: ReadonlyArray<ScoreNote>,
  ): { addedIds: string[]; skipped: number } | null {
    const anchor = this.findNoteByIdAnywhere(anchorNoteId);
    if (!anchor) return null;
    const parent = anchor.parentElement;
    if (!parent) return null;

    /* Determine the chord wrapper (creating one on bare-note promotion). */
    let chord: Element;
    if (parent.localName === "chord") {
      chord = parent;
    } else if (parent.localName === "layer") {
      /* Promote bare note → chord. Build a fresh wrapper with the bare
         note's @dur/@dots, strip them off the note, place it as the
         wrapper's first child, then put the wrapper where the note was. */
      const dur = anchor.getAttribute("dur");
      const dots = anchor.getAttribute("dots");
      if (!dur) return null;
      chord = el(this.doc, "chord", {
        "xml:id": newId("c"),
        dur,
        dots: dots && parseInt(dots, 10) > 0 ? dots : undefined,
      });
      anchor.removeAttribute("dur");
      anchor.removeAttribute("dots");
      parent.insertBefore(chord, anchor);
      parent.removeChild(anchor);
      chord.appendChild(anchor);
    } else {
      return null;
    }

    /* Duplicate predicate: the same note is the same pitch, orientation and
       spelling (noteIdentity), whichever key it is held on. */
    const existingKeys = new Set<string>();
    for (const child of Array.from(chord.children)) {
      if (child.localName !== "note") continue;
      const id = noteIdentity(child);
      if (id !== null) existingKeys.add(id);
    }

    const addedIds: string[] = [];
    let skipped = 0;
    const dur = chord.getAttribute("dur") as Duration | null;
    if (!dur) return null;
    const dotsAttr = chord.getAttribute("dots");
    const dots: Dots = (dotsAttr ? (parseInt(dotsAttr, 10) as Dots) : 0);

    for (const k of held) {
      const key = identityOf(k.pitch, k.invert, k.fifth);
      if (existingKeys.has(key)) {
        skipped++;
        continue;
      }
      existingKeys.add(key);
      const noteEl = buildNoteElement(this.doc, k, dur, dots, /* inChord */ true);
      chord.appendChild(noteEl);
      const id = noteEl.getAttribute("xml:id");
      if (id) addedIds.push(id);
    }

    /* Re-sort chord's note children by MIDI ascending. */
    if (addedIds.length > 0) {
      const noteChildren = Array.from(chord.children).filter(
        (c) => c.localName === "note",
      );
      const nonNotes = Array.from(chord.children).filter(
        (c) => c.localName !== "note",
      );
      const sortKey = (n: Element): number => noteMidi(n) ?? 0;
      const sorted = noteChildren.slice().sort((a, b) => sortKey(a) - sortKey(b));
      for (const n of noteChildren) chord.removeChild(n);
      for (const n of sorted) chord.appendChild(n);
      for (const o of nonNotes) chord.appendChild(o);
    }

    this.setBarlines();
    normalizeTies(this);
    this.normalizePlaceholdersAll();
    return { addedIds, skipped };
  }

  /** Rebuild all tie metadata across the document from scratch.
   *
   *  Tie state has two parts:
   *    INTENT  — per-note, persisted across mutations:
   *      `wantsForward`: this note wants to be tied to the next same-pitch
   *      note in its voice's flat order. Encoded as @tie ∈ {i,m} OR
   *      @data-pending-tie="true".
   *    REALIZATION — derived from intent + current flat order:
   *      @tie  — MEI 5 value (i|m|t) on each tied note.
   *      @data-tie-partner — forward xml:id reference (each tied note points
   *        to the next member of its chain). The terminal has none.
   *      @data-pending-tie — set only when intent exists but no partner.
   *      <lv> — visual hanging arc for pending stubs.
   *
   *  This function strips all realization, reads the intent from each
   *  note, and rebuilds the realization in a single forward walk per
   *  voice. Idempotent: re-running yields identical state.
   *
   *  Replaces the old `orphanTiePartners` (pre-deletion partner cleanup)
   *  and `resolvePendingTies` (post-insert stub resolution) — both were
   *  partial and asymmetric. Callers run this once AFTER any structural
   *  mutation; correctness no longer depends on cleanup-before-deletion.
   */
  /** Backwards-compatible alias used by call sites that still expect a
   *  pre-deletion / post-mutation cleanup hook. With the unified
   *  `normalizeTies`, both are the same operation: run AFTER the
   *  structural mutation completes. Callers that previously ran
   *  `orphanTiePartners(elem)` BEFORE removing `elem` now just remove
   *  the element and call `normalizeTies()` — the normalization picks up
   *  the survivors correctly because intent lives on the surviving notes,
   *  not in cross-references pointing AT the deleted note. */
  orphanTiePartners(_elem: Element): void {
    /* No-op — see normalizeTies. Kept as a stub so the many call sites
     * don't all need to be rewritten in this commit; they all also call
     * normalizePlaceholders / setBarlines afterward, and normalizeTies
     * is invoked by those paths. (See the routing in the mutation
     * entry points: insertChord/Rest, replaceChord, deleteAtCursor,
     * cycleDots, toggleTie, setTimeSig.) */
  }

  /** Backwards-compatible alias for the old resolvePendingTies. Calls
   *  normalizeTies which subsumes the resolution semantics. */
  private resolvePendingTies(_newFirstFlatIdx: number): void {
    normalizeTies(this);
  }

  /** Append a chord at the end of the current voice. */
  appendChord(input: ChordInput): string | null {
    this.cursorToEnd();
    return this.insertChordAtCursor(input);
  }

  /** Append a rest at the end of the current voice. */
  appendRest(input: RestInput): string | null {
    this.cursorToEnd();
    return this.insertRestAtCursor(input);
  }

  /** Replace the element at the current cursor with a new chord. Cursor
   *  remains at its original position (the caller is expected to advance
   *  if desired — matches the historical replace contract). When overflow
   *  forces a split chain, cursor stays put even though the chain may have
   *  >1 elements; this matches the simple-path semantics. Inside a tuplet,
   *  tick differences are absorbed by trailing placeholders; if the new
   *  duration grows past what's available, returns null (rejected). */
  replaceChordAtCursor(input: ChordInput): string | null {
    const v = this.currentVoice;
    const cursorAtCall = this.cursors[v];
    const flat = this.flatChildren(v);
    /* Under the new cursor convention, the overwrite target is flat[c] —
       the element the cursor sits past (and the selection box wraps).
       Past-end has no flat[c] and nothing to overwrite. */
    if (cursorAtCall >= flat.length) return null;
    const target = flat[cursorAtCall];
    /* Wrappers and layer-level placeholders aren't overwrite targets — the
     * caller (input.ts) treats a null return as a signal to fall back to
     * insert. */
    if (target.localName === 'measure') return null;
    if (isPlaceholder(target)) return null;

    const newTicks = ticksOf(input.duration, input.dots ?? 0);

    /* In-tuplet target: replace a filled child OR fill the trailing
       placeholder run (when target IS a fill anchor). */
    if (target.parentElement?.localName === 'tuplet') {
      const tuplet = target.parentElement;
      const trailingTicks = this.tupletPlaceholderTicks(tuplet);

      if (isTupletPlaceholder(target)) {
        /* Overwrite on fill anchor = fill the tuplet (same as insert). */
        if (newTicks > trailingTicks) return null;
        for (const c of Array.from(tuplet.children)) {
          if (isTupletPlaceholder(c)) tuplet.removeChild(c);
        }
        const replaced = buildChordElement(this.doc, input);
        tuplet.appendChild(replaced);
        for (const p of regenTupletPlaceholders(this.doc, 
          tuplet,
          trailingTicks - newTicks,
        )) {
          tuplet.appendChild(p);
        }
        this.resolvePendingTies(cursorAtCall);
        this.normalizePlaceholdersAll();
            return replaced.getAttribute("xml:id");
      }

      /* Replace a filled tuplet child. Tick delta absorbs into trailing
         placeholders (grow if shrinking, consume if growing). */
      const oldTicks = writtenTicks(target);
      const delta = newTicks - oldTicks;
      if (delta > trailingTicks) return null;
      this.orphanTiePartners(target);
      const replaced = buildChordElement(this.doc, input);
      tuplet.replaceChild(replaced, target);
      for (const c of Array.from(tuplet.children)) {
        if (isTupletPlaceholder(c)) tuplet.removeChild(c);
      }
      for (const p of regenTupletPlaceholders(this.doc, 
        tuplet,
        trailingTicks - delta,
      )) {
        tuplet.appendChild(p);
      }
      this.resolvePendingTies(cursorAtCall);
      this.normalizePlaceholdersAll();
        return replaced.getAttribute("xml:id");
    }

    /* Layer-level target (chord/note/rest, or a tuplet wrapper at the
       layer level — overwrite on a tuplet wrapper means atomic-replace
       the entire tuplet with a single chord). */
    const layer = target.parentElement;
    if (!layer || layer.localName !== 'layer') return null;
    const measure = layer.closest('measure') as Element | null;
    if (!measure) return null;
    const measureIdx = this.allMeasures().indexOf(measure);
    if (measureIdx < 0) return null;
    const kids = this.contentChildren(layer);
    const idxInLayer = kids.indexOf(target);
    if (idxInLayer < 0) return null;

    if (target.localName === 'tuplet') {
      /* Atomic tuplet replace: remove the tuplet, then run insertWithSplit
         at the position the tuplet used to occupy. Repositioning the cursor
         to `c - 1` (= past flat[c-1] = immediately before the tuplet) makes
         insertWithSplit's locateCursor return the correct insertion slot. */
      this.orphanTiePartners(target);
      layer.removeChild(target);
      this.cursors[v] = Math.max(0, cursorAtCall - 1);
      const id = insertWithSplit(this, input, false);
      this.cursors[v] = cursorAtCall;
      this.resolvePendingTies(cursorAtCall);
      this.normalizePlaceholdersAll();
        return id;
    }
    /* Overwriting a grace edits it: the replacement stays a grace with the
       same slash and, taking no bar time, always fits in place. */
    if (target.hasAttribute('grace')) {
      this.orphanTiePartners(target);
      const replaced = buildChordElement(this.doc, input);
      replaced.setAttribute('grace', target.getAttribute('grace') ?? 'acc');
      layer.replaceChild(replaced, target);
      this.resolvePendingTies(cursorAtCall);
      this.normalizePlaceholdersAll();
      return replaced.getAttribute("xml:id");
    }
    /* Simple in-place replace WITHIN current measure if it fits — checked
       against the post-cursor content too, since the replaced element's
       successors keep their position in the layer's child list and would
       otherwise be pushed past the barline silently. */
    const usedBefore = this.timeWithinMeasure(v, measureIdx, idxInLayer);
    let postBlockTicks = 0;
    for (let i = idxInLayer + 1; i < kids.length; i++) {
      postBlockTicks += realTicks(kids[i]);
    }
    if (usedBefore + newTicks + postBlockTicks <= this.measureTicksAt(measureIdx)) {
      this.orphanTiePartners(target);
      const replaced = buildChordElement(this.doc, input);
      layer.replaceChild(replaced, target);
      this.resolvePendingTies(cursorAtCall);
      this.normalizePlaceholdersAll();
        return replaced.getAttribute("xml:id");
    }
    /* Overflow on replace: remove old, run the planning insertWithSplit
       (which handles displacement of any remaining post-cursor content),
       restore cursor to its pre-replace position. */
    this.orphanTiePartners(target);
    layer.removeChild(target);
    this.cursors[v] = Math.max(0, cursorAtCall - 1);
    const id = insertWithSplit(this, input, false);
    this.cursors[v] = cursorAtCall;
    this.resolvePendingTies(cursorAtCall);
    this.normalizePlaceholdersAll();
    return id;
  }


  /** Delete the element immediately to the left of the cursor. Containers
   *  (tuplets, measures) require an explicit second backspace at their
   *  anchor stop to drop them — mirroring the empty-tuplet pattern.
   *
   *  Backspace cases (in priority order):
   *    1. Cursor ON the fill-anchor of an *empty* tuplet → delete tuplet.
   *    2. Cursor ON the wrapper of an *empty* measure → delete measure.
   *    3. Target is a placeholder → skip-left (no deletion).
   *    4. Target is a tuplet wrapper or measure wrapper → skip-left.
   *    5. Target is a tuplet's filled child → remove it, grow trailing
   *       placeholders to preserve the tuplet's written-tick budget.
   *    6. Otherwise → remove the target content element. Emptied measures
   *       are NOT auto-removed; the user must back into the wrapper and
   *       press backspace again to drop them (case 2). */
  deleteAtCursor(): boolean {
    const v = this.currentVoice;
    const c = this.cursors[v];
    /* Tie scope (Phase B3): a deletion stays within the cursor's measure (fixed
       measures, gap filled by placeholders); tie realization can only change in
       this measure ±1. Captured before the mutation. */
    const mi = Math.max(0, this.cursorMeasureIdx(v));
    const tieScope = { lo: mi, hi: mi };
    const flat = this.flatChildren(v);

    /* Past-end is a synthetic stop with no associated element. Backspace
       at past-end just moves the cursor left by 1; it never deletes
       anything. */
    if (c >= flat.length) {
      this.cursors[v] = Math.max(0, c - 1);
      return true;
    }

    /* The deletion target is always flat[c] — the element to the cursor's
       left under the new convention (cursor c = past flat[c]). */
    const target = flat[c];
    if (!target) return false;
    /* Clamp cursors to their voice lengths after the edit. `getVoiceLength`
       walks the (uncached) flat children — O(total) per voice — so clamping
       ALL voices costs ~nVoices full walks on every keystroke (the dominant
       remaining delete cost on the 446-bar sonata). A single-voice content
       edit only changes THAT voice's length, so pass `only` to clamp just it;
       structural edits that shift every voice (measure add/remove) clamp all. */
    const clampCursors = (only?: Voice): void => {
      if (only !== undefined) {
        this.cursors[only] = Math.min(this.cursors[only], this.getVoiceLength(only));
        return;
      }
      for (let vi = 1 as Voice; vi <= this.totalVoices(); vi++) {
        this.cursors[vi] = Math.min(
          this.cursors[vi],
          this.getVoiceLength(vi),
        );
        if (vi === this.totalVoices()) break;
      }
    };

    /* Helper: after deleting a structure that contributed N stops to flat
       starting at flat-index `structIdx`, the cursor should land at
       "past the element just before the deleted structure" = flat-index
       `structIdx - 1` (clamped). Avoids the bug where, deleting an empty
       tuplet (N=2 stops) from the fill-anchor cursor (c = structIdx + 1),
       the `c - 1` fallback only collapses ONE stop and leaves the cursor
       one position too far right. */
    const cursorPastPrevOf = (structIdx: number): number =>
      Math.max(0, structIdx - 1);

    /* Case 1: target is the fill anchor of an EMPTY tuplet. Delete the
       whole tuplet. (A non-empty tuplet's fill anchor isn't deletable as
       such — fall through to the wrapper skip-left.) */
    if (isTupletPlaceholder(target)) {
      const tuplet = target.parentElement;
      if (tuplet && tuplet.localName === "tuplet") {
        const hasFilled = Array.from(tuplet.children).some(
          (cc) => !isTupletPlaceholder(cc),
        );
        if (!hasFilled) {
          const tupletIdx = flat.indexOf(tuplet);
          tuplet.parentNode?.removeChild(tuplet);
          this.setBarlines();
          normalizeTies(this, tieScope);
          this.normalizePlaceholdersAll();
          this.cursors[v] = cursorPastPrevOf(tupletIdx);
          clampCursors(v);
          this.markEditAround(mi);
          return true;
        }
      }
      /* Partial tuplet's fill anchor: not deletable. Skip-left. */
      this.cursors[v] = Math.max(0, c - 1);
      return true;
    }

    /* Case 2: target is the wrapper of an empty measure. The wrapper IS
       the empty measure's one nav stop and doubles as the delete target.
       Skip when it's the only measure left. */
    if (target.localName === "measure") {
      /* A measure holding an inline clef change is not "empty" for deletion:
         removing it would silently drop the clef and revert every later
         measure — a cascade the direct-only clef rule forbids (Max,
         2026-09-27). Skip left, as for a non-empty wrapper, and say why.
         The clef at this measure's opening barline is stored at the END of
         the previous measure (model/clef-slot.ts, 2026-10-20) — it counts
         too: deleting the measure would leave it dangling at the end. */
      const allM = this.allMeasures();
      const ti = allM.indexOf(target);
      const barlineClef = ti > 0 && Array.from(allM[ti - 1].querySelectorAll('layer'))
        .some((l) => l.lastElementChild?.localName === 'clef');
      if (this.measureHoldsClef(target) || barlineClef) {
        this.deleteNote = 'Measure holds a clef change — remove it with Ctrl+Shift+C first.';
        this.cursors[v] = Math.max(0, c - 1);
        return true;
      }
      if (this.measureIsEmpty(target) && this.allMeasures().length > 1) {
        const measureIdx = c; /* flat[c] === target === measure wrapper */
        /* A multimeasure rest is ONE stop (model/multirest.ts): deleting it
           removes the whole run — but only when every member is empty on
           EVERY staff (in a part view the other parts may have content there)
           and something remains afterwards; otherwise skip-left like a
           non-empty wrapper. */
        const all = this.allMeasures();
        const [uLo, uHi] = this.unitsForView().unitOf(all.indexOf(target));
        const members = uHi > uLo ? all.slice(uLo, uHi + 1) : [target];
        if (members.length > 1
            && (all.length <= members.length || !members.every((mm) => this.measureIsEmpty(mm)))) {
          this.cursors[v] = Math.max(0, c - 1);
          return true;
        }
        for (const mm of members) mm.parentNode?.removeChild(mm);
        this.renumberMeasures();
        this.setBarlines();
        normalizeTies(this);
        this.normalizePlaceholdersAll();
        /* Explicitly seat the cursor "past the element before the deleted
           measure". Without this, clampCursors alone leaves the cursor
           at past-end whenever the surviving prev measure is partial/empty
           (voiceLen still ≥ c), which sits the cursor past the (now-gone)
           deleted measure's right bar rather than at the end of the
           preceding measure's content. */
        this.cursors[v] = cursorPastPrevOf(measureIdx);
        clampCursors();
        return true;
      }
      /* Wrapper of non-empty measure (or last-remaining empty measure):
         skip-left without deletion. */
      this.cursors[v] = Math.max(0, c - 1);
      return true;
    }

    /* Tuplet wrapper. Backspace at "past tuplet wrapper" (= visually entered
       at the bracket's left interior) deletes the tuplet when it's empty
       (only placeholders), matching the behavior at the fill-anchor case
       above. A non-empty tuplet just skip-lefts (out of the bracket). */
    if (target.localName === "tuplet") {
      const hasFilled = Array.from(target.children).some(
        (cc) => !isTupletPlaceholder(cc),
      );
      if (!hasFilled) {
        const tupletIdx = c; /* flat[c] === target === tuplet wrapper */
        target.parentNode?.removeChild(target);
        this.setBarlines();
        this.normalizePlaceholdersAll();
        this.cursors[v] = cursorPastPrevOf(tupletIdx);
        clampCursors(v);
        return true;
      }
      this.cursors[v] = Math.max(0, c - 1);
      return true;
    }

    /* Defensive: layer-level placeholders aren't emitted in flat after the
       clean-stop-rules refactor. Skip-left if one ever shows up. */
    if (isPlaceholder(target)) {
      this.cursors[v] = Math.max(0, c - 1);
      return true;
    }

    /* In-tuplet branch: target is a filled child of a <tuplet>. Remove it
       and grow trailing placeholders by writtenTicks(target) so the tuplet's
       total duration stays constant. */
    const tupletParent =
      target.parentElement?.localName === "tuplet"
        ? target.parentElement
        : null;
    if (tupletParent) {
      const oldTicks = writtenTicks(target);
      const trailingTicks = this.tupletPlaceholderTicks(tupletParent);
      tupletParent.removeChild(target);
      for (const cc of Array.from(tupletParent.children)) {
        if (isTupletPlaceholder(cc)) tupletParent.removeChild(cc);
      }
      for (const p of regenTupletPlaceholders(this.doc, 
        tupletParent,
        trailingTicks + oldTicks,
      )) {
        tupletParent.appendChild(p);
      }
      this.cursors[v] = Math.max(0, c - 1);
      this.setBarlines();
      normalizeTies(this, tieScope);
      this.normalizePlaceholdersAll();
      clampCursors(v);
      this.markEditAround(mi);
      return true;
    }

    /* Generic layer-level content (chord/note/rest): remove from its parent
       layer directly. Emptied measures are NOT auto-removed — once a layer
       collapses to a single wrapper nav stop (rule 2), one more backspace
       at that wrapper is the explicit confirmation that drops the measure
       (see Case 2 above). */
    const parentLayer = target.parentElement;
    if (!parentLayer || parentLayer.localName !== "layer") return false;
    parentLayer.removeChild(target);
    this.cursors[v] = Math.max(0, c - 1);
    this.setBarlines();
    normalizeTies(this, tieScope);
    this.normalizePlaceholdersAll();
    clampCursors(v);
    this.markEditAround(mi);
    return true;
  }

  /** Replace all source-voice content within the absolute-tick range
   *  [tLoAbs, tHiAbs) with beat-aligned rests. Used by Ctrl+X on a beat
   *  selection. Beat-aligned selection bounds guarantee no element is
   *  bisected — every overlapping element is fully contained — so we just
   *  remove them and fill the gap.
   *
   *  Important: this assumes the caller has already validated that [tLoAbs,
   *  tHiAbs) starts and ends at beat boundaries in the voice's flat stream.
   *  Otherwise tuplets straddling the range could be partially removed.
   *
   *  Runs normalizeTies + normalizePlaceholders at the end. */
  clearBeatRange(voice: Voice, tLoAbs: number, tHiAbs: number): void {
    clearBeatRangeImpl(this, voice, tLoAbs, tHiAbs);
  }

  /** Move `voice`'s content, in every measure the tick span [tLoAbs, tHiAbs)
   *  covers ENTIRELY, to the other voice on the same staff. All-or-nothing: it
   *  refuses unless at least one whole measure with content is covered and the
   *  destination is free in each of them. See model/measure-ops.ts. */
  moveFullMeasuresToSiblingVoice(voice: Voice, tLoAbs: number, tHiAbs: number): VoiceMoveResult {
    return moveFullMeasuresToSiblingVoiceImpl(this, voice, tLoAbs, tHiAbs);
  }

  /** Paste a list of cloned source elements (chord/note/rest/tuplet) into
   *  `voice` at absolute tick position `tLoAbs`. The destination range
   *  [tLoAbs, tLoAbs + srcDurationTicks) is cleared first (removing all
   *  fully- AND partially-overlapping layer-level elements; tuplets that
   *  partially overlap are removed atomically per spec). If the destination
   *  range extends past end-of-score, empty measures are appended. After
   *  insertion, any residual gap (from tuplet-expansion clearing) is filled
   *  with beat-aligned rests.
   *
   *  Each source element is inserted via the existing infrastructure:
   *    - chord/note: `insertChordAtCursor` (handles bar-line overflow with
   *      auto-tie-on-overflow via insertWithSplit).
   *    - rest: `insertRestAtCursor` (handles bar-line overflow).
   *    - tuplet: atomic DOM placement at layer level; rejected if it doesn't
   *      fit fully in the current measure (status warning surfaced by caller).
   *
   *  Returns the post-paste cursor index for the voice (= position right
   *  past the inserted content), or null if any insertion failed.
   */
  pasteBeatContent(
    voice: Voice,
    tLoAbs: number,
    srcElements: Element[],
    srcDurationTicks: number,
  ): { ok: true; postCursor: number } | { ok: false; reason: string } {
    let effectiveLo = tLoAbs;
    let effectiveHi = tLoAbs + srcDurationTicks;

    /* Expand effective range to swallow any tuplets in the source voice's
       layers that partially overlap [tLoAbs, effectiveHi). */
    const measures0 = this.allMeasures();
    for (let mi = 0; mi < measures0.length; mi++) {
      const mStart = this.measureStartTick(mi);
      const mEnd = this.measureStartTick(mi + 1);
      if (mStart >= effectiveHi) break;
      if (mEnd <= tLoAbs) continue;
      const layer = this.layerInMeasure(measures0[mi], voice);
      if (!layer) continue;
      let cursor = mStart;
      for (const c of this.contentChildren(layer)) {
        const dur = realTicks(c);
        const cEnd = cursor + dur;
        if (c.localName === 'tuplet') {
          const overlapsLo = cursor < tLoAbs && cEnd > tLoAbs;
          const overlapsHi = cursor < effectiveHi && cEnd > effectiveHi;
          if (overlapsLo) effectiveLo = Math.min(effectiveLo, cursor);
          if (overlapsHi) effectiveHi = Math.max(effectiveHi, cEnd);
        }
        cursor = cEnd;
      }
    }

    /* Auto-append measures so effectiveHi fits. */
    while (effectiveHi > this.measureStartTick(this.allMeasures().length)) {
      this.appendMeasure();
    }

    /* Remove all layer-level content in voice that intersects
       [effectiveLo, effectiveHi). */
    const measures = this.allMeasures();
    for (let mi = 0; mi < measures.length; mi++) {
      const mStart = this.measureStartTick(mi);
      const mEnd = this.measureStartTick(mi + 1);
      if (mStart >= effectiveHi) break;
      if (mEnd <= effectiveLo) continue;
      const layer = this.layerInMeasure(measures[mi], voice);
      if (!layer) continue;
      let cursor = mStart;
      const kids = this.contentChildren(layer);
      const take = kids.map((c) => {
        const dur = realTicks(c);
        const cEnd = cursor + dur;
        const hit = dur > 0
          ? cEnd > effectiveLo && cursor < effectiveHi
          : cursor >= effectiveLo - 1e-6 && cursor < effectiveHi - 1e-6;
        cursor = cEnd;
        return hit;
      });
      /* A grace goes with its main note (the next non-grace child). */
      for (let i = kids.length - 2; i >= 0; i--) if (isGrace(kids[i])) take[i] = take[i + 1];
      const toRemove = kids.filter((_, i) => take[i]);
      for (const r of toRemove) {
        this.orphanTiePartners(r);
        r.parentNode?.removeChild(r);
      }
      /* Strip layer-level placeholders introduced by previous normalizations
         in this layer — paste insertion is about to refill from scratch. */
      for (const c of Array.from(layer.children)) {
        if (isPlaceholder(c)) layer.removeChild(c);
      }
    }

    /* Position the cursor at effectiveLo in the source voice. Use the
     * locateCursor-convention helper since insertChordAtCursor (below) reads
     * the cursor via locateCursor — `findCursorAtOrBefore` uses an off-by-one
     * convention and would put the cursor one element too far right, causing
     * the paste to insert AFTER the next surviving element instead of in
     * the just-deleted slot. */
    const prevVoice = this.currentVoice;
    this.currentVoice = voice;
    this.cursors[voice] = this.findCursorByTickPosition(voice, effectiveLo);
    /* If the leading expansion (effectiveLo < tLoAbs) created a gap before
       the paste's source-content, fill it with beat-aligned rests first. */
    if (effectiveLo < tLoAbs) {
      const leadingTicks = tLoAbs - effectiveLo;
      /* tLo within its measure for beat alignment, in that measure's meter. */
      const measureIdxLeading = this.measureIdxAtTick(effectiveLo);
      const ts = this.timeSigAt(measureIdxLeading);
      const inMeasureLo = effectiveLo - this.measureStartTick(measureIdxLeading);
      const restPieces = decomposeBeatAlignedRests(inMeasureLo, leadingTicks, ts);
      for (const p of restPieces) {
        if (this.insertRestAtCursor({ duration: p.dur, dots: p.dots }) === null) {
          this.currentVoice = prevVoice;
          return { ok: false, reason: 'Failed to fill leading gap' };
        }
      }
    }

    /* Insert each source element. */
    for (const src of srcElements) {
      const ok = this.insertClonedAtCursor(src);
      if (!ok) {
        this.currentVoice = prevVoice;
        return { ok: false, reason: 'Failed to insert pasted element' };
      }
    }

    /* Fill trailing gap (from tuplet expansion: effectiveHi > tLoAbs + srcDuration). */
    const afterSrc = tLoAbs + srcDurationTicks;
    if (effectiveHi > afterSrc) {
      const trailingTicks = effectiveHi - afterSrc;
      const measureIdxTrailing = this.measureIdxAtTick(afterSrc);
      const ts = this.timeSigAt(measureIdxTrailing);
      const inMeasureLo = afterSrc - this.measureStartTick(measureIdxTrailing);
      const restPieces = decomposeBeatAlignedRests(inMeasureLo, trailingTicks, ts);
      for (const p of restPieces) {
        if (this.insertRestAtCursor({ duration: p.dur, dots: p.dots }) === null) {
          this.currentVoice = prevVoice;
          return { ok: false, reason: 'Failed to fill trailing gap' };
        }
      }
    }

    /* Restore voice; final post-cursor at effectiveHi. */
    const postCursor = this.findCursorByTickPosition(voice, effectiveHi);
    this.cursors[voice] = postCursor;
    this.currentVoice = prevVoice;
    this.setBarlines();
    normalizeTies(this);
    this.normalizePlaceholdersAll();
    for (let vi: Voice = 1; vi <= this.totalVoices(); vi++) {
      this.cursors[vi] = Math.min(this.cursors[vi], this.getVoiceLength(vi));
      if (vi === this.totalVoices()) break;
    }
    return { ok: true, postCursor: this.cursors[voice] };
  }

  /** Insert a single cloned source element at the current voice's cursor.
   *  Routes to insertChordAtCursor / insertRestAtCursor / atomic tuplet
   *  placement. */
  private insertClonedAtCursor(src: Element): boolean {
    const ln = src.localName;
    if ((ln === 'note' || ln === 'chord') && src.hasAttribute('grace')) {
      /* A grace takes no time: place it at the insertion point directly. The
         stop at the end of a FULL measure is read as the head of the next one
         (the tuplet-placement rule), so it lands with the main note that the
         planner will put there. */
      const v = this.currentVoice;
      const loc = locateCursor(this, v, this.cursors[v]);
      if (!loc || loc.inTuplet) return false;
      const notes = extractResolvedFromElement(src);
      if (notes.length === 0) return false;
      const g = buildChordElement(this.doc, {
        notes,
        duration: (src.getAttribute('dur') ?? '8') as Duration,
        dots: (parseInt(src.getAttribute('dots') ?? '0', 10) || 0) as Dots,
      });
      g.setAttribute('grace', src.getAttribute('grace') ?? 'acc');
      let layer = loc.layer, at = loc.withinIdx;
      if (at >= this.contentChildren(layer).length && layerIsFull(this, layer)) {
        while (this.allMeasures().length <= loc.measureIdx + 1) this.appendMeasure();
        layer = this.allLayers(v)[loc.measureIdx + 1];
        at = 0;
      }
      insertAt(this, layer, g, at);
      this.normalizePlaceholdersAll();
      this.cursors[v] = Math.max(0, this.flatChildren(v).indexOf(g));
      return true;
    }
    if (ln === 'note' || ln === 'chord') {
      const notes = extractResolvedFromElement(src);
      const dur = (src.getAttribute('dur') ?? '4') as Duration;
      const dots = (parseInt(src.getAttribute('dots') ?? '0', 10) || 0) as Dots;
      if (notes.length === 0) return false;
      return this.insertChordAtCursor({ notes, duration: dur, dots }) !== null;
    }
    if (ln === 'rest') {
      const dur = (src.getAttribute('dur') ?? '4') as Duration;
      const dots = (parseInt(src.getAttribute('dots') ?? '0', 10) || 0) as Dots;
      return this.insertRestAtCursor({ duration: dur, dots }) !== null;
    }
    if (ln === 'tuplet') {
      const v = this.currentVoice;
      const loc = locateCursor(this, v, this.cursors[v]);
      if (!loc || loc.inTuplet) return false;
      const tupletTicks = realTicks(src);
      /* Same atomic placement rule as createTupletAtCursor: one measure, free
         room required, and the end-of-full-measure stop re-read as the head of
         the next measure. */
      const target = resolveTupletTarget(this, v, loc);
      if (target.usedBefore + tupletTicks + target.postTicks > target.cap + 1e-6)
        return false;
      let targetLayer = target.layer;
      if (!targetLayer) {
        while (this.allMeasures().length <= target.measureIdx) this.appendMeasure();
        targetLayer = this.allLayers(v)[target.measureIdx] ?? null;
        if (!targetLayer) return false;
      }
      /* Clone into our doc with fresh ids. */
      const fresh = src.cloneNode(true) as Element;
      this.regenerateIds(fresh);
      insertAt(this, targetLayer, fresh, target.withinIdx);
      /* Advance cursor past the tuplet's contributed flat stops. The simplest
         way is to compute the new cursor via tstamp lookup. */
      const newTstamp = this.getCursorAbsoluteTicks(v) + tupletTicks;
      this.normalizePlaceholdersAll();
      this.cursors[v] = this.findCursorByTickPosition(v, newTstamp);
      return true;
    }
    return false;
  }

  /** Recursively regenerate xml:id on `el` and all descendants, picking
   *  prefix by localName (n, c, r, t, sp, m, s, l). Used when DOM-importing
   *  cloned content from the clipboard or another part of the document. */
  private regenerateIds(el: Element): void {
    const ln = el.localName;
    const prefix = ln === 'note' ? 'n'
      : ln === 'chord' ? 'c'
      : ln === 'rest' ? 'r'
      : ln === 'tuplet' ? 't'
      : ln === 'space' ? 'sp'
      : ln === 'measure' ? 'm'
      : ln === 'staff' ? 's'
      : ln === 'layer' ? 'l'
      : 'x';
    el.setAttributeNS('http://www.w3.org/XML/1998/namespace', 'xml:id', newId(prefix));
    for (const c of Array.from(el.children)) this.regenerateIds(c);
  }

  /** Paste a list of cloned source measures into the destination starting at
   *  measure `mDest`, replacing the staves in [firstStaff..lastStaff] of
   *  each destination measure with the corresponding source-measure's
   *  staff layers. Auto-appends measures if mDest + sourceCount exceeds
   *  current count. Source <dynam>/<hairpin> expressions (with
   *  `data-hkl-src-measure-offset`) are re-anchored to the appropriate
   *  destination measure. Returns the destination range covered.
   *
   *  Pre-check: source and destination time-signature must match (caller
   *  enforces via the clipboard's `sourceTimeSig`). */
  pasteMeasureContent(
    mDest: number,
    firstStaff: number,
    lastStaff: number,
    srcMeasures: Element[],
    srcExpressions: Element[],
  ): { ok: true; mLo: number; mHi: number } | { ok: false; reason: string } {
    const N = srcMeasures.length;
    if (N === 0) return { ok: false, reason: 'No measures to paste' };
    /* Auto-append destination measures so mDest+N-1 exists. */
    while (this.allMeasures().length < mDest + N) {
      this.appendMeasure();
    }
    const destMeasures = this.allMeasures();
    /* Clear destination range (staves + expressions). */
    this.clearMeasureRange(mDest, mDest + N - 1, firstStaff, lastStaff);
    /* For each (i, sourceMeasure): replace destination measure's selected
       staves' layers with cloned source layers. */
    for (let i = 0; i < N; i++) {
      const srcM = srcMeasures[i];
      const destM = destMeasures[mDest + i];
      for (let sn = firstStaff; sn <= lastStaff; sn++) {
        const srcStaff = Array.from(srcM.querySelectorAll('staff')).find(
          (s) => s.getAttribute('n') === String(sn),
        );
        const destStaff = Array.from(destM.querySelectorAll('staff')).find(
          (s) => s.getAttribute('n') === String(sn),
        );
        if (!srcStaff || !destStaff) continue;
        /* Replace destStaff's layers with cloned srcStaff's layers (preserving
           the destStaff's xml:id so cursor staff-lookups stay valid). */
        const srcLayers = Array.from(srcStaff.querySelectorAll('layer'));
        const destLayers = Array.from(destStaff.querySelectorAll('layer'));
        for (const dl of destLayers) destStaff.removeChild(dl);
        for (const sl of srcLayers) {
          const fresh = sl.cloneNode(true) as Element;
          this.regenerateIds(fresh);
          destStaff.appendChild(fresh);
        }
      }
    }
    /* Re-anchor source expressions to destination measures. */
    for (const expr of srcExpressions) {
      const off = parseInt(expr.getAttribute('data-hkl-src-measure-offset') ?? '0', 10) || 0;
      const targetIdx = mDest + off;
      if (targetIdx < 0 || targetIdx >= this.allMeasures().length) continue;
      const targetM = this.allMeasures()[targetIdx];
      const fresh = expr.cloneNode(true) as Element;
      fresh.removeAttribute('data-hkl-src-measure-offset');
      this.regenerateIds(fresh);
      /* Adjust @tstamp2 ("Nm+beat") if it points past the source range —
         simplification: keep tstamp2 as-is; advanced re-anchoring TBD. */
      targetM.appendChild(fresh);
    }
    this.setBarlines();
    normalizeTies(this);
    this.normalizePlaceholdersAll();
    for (let vi: Voice = 1; vi <= this.totalVoices(); vi++) {
      this.cursors[vi] = Math.min(this.cursors[vi], this.getVoiceLength(vi));
      if (vi === this.totalVoices()) break;
    }
    return { ok: true, mLo: mDest, mHi: mDest + N - 1 };
  }

  /** Empty all layers of staves [firstStaff..lastStaff] in measures
   *  [mLo..mHi] inclusive. Removes <dynam>/<hairpin> control events anchored
   *  to those measures whose staff attribute is in range. normalizePlaceholders
   *  re-fills emptied layers with placeholders so cursor navigation stays
   *  consistent. Used by Ctrl+X on a measure selection. */
  clearMeasureRange(mLo: number, mHi: number, firstStaff: number, lastStaff: number): void {
    clearMeasureRangeImpl(this, mLo, mHi, firstStaff, lastStaff);
  }

  /** Why the last `deleteAtCursor` declined to delete (shown as status by
   *  input.ts), consumed on read. */
  private deleteNote: string | null = null;
  consumeDeleteNote(): string | null {
    const n = this.deleteNote;
    this.deleteNote = null;
    return n;
  }

  private measureHoldsClef(measure: Element): boolean {
    return measure.querySelector('layer > clef') !== null;
  }

  private measureIsEmpty(measure: Element): boolean {
    for (let v: Voice = 1; v <= this.totalVoices(); v++) {
      const layer = this.layerInMeasure(measure, v);
      if (layer && this.contentChildren(layer).length > 0) return false;
      if (v === this.totalVoices()) break;
    }
    return true;
  }

  /** Renumber every `<measure @n>`, restarting at 1 wherever a section header
   *  (`data-hkl-section-title`) begins, so section-aware numbering survives
   *  inserts/deletes. */
  private renumberMeasures(): void {
    let n = 1;
    for (const mm of this.allMeasures()) {
      if (mm.getAttribute("data-hkl-section-title")) n = 1;
      /* A pickup/anacrusis measure is numbered 0 and does NOT advance the
         counter, so the section's first FULL measure stays "1". */
      if (readPickupTicks(mm) !== null) {
        mm.setAttribute("n", "0");
        n = 1;
        continue;
      }
      mm.setAttribute("n", String(n));
      n++;
    }
  }

  /** Cycle dots on the current note/chord/rest. Respects the 'insert' /
   *  'overwrite' mode for which element to target. When the new total
   *  exceeds remaining measure space, splits across the bar with ties
   *  (auto-tie-overflow behavior). Returns null when there's no current
   *  element. */
  cycleDotsOnCurrent(
    mode: "insert" | "overwrite",
  ): { id: string; newDots: Dots } | null {
    const v = this.currentVoice;
    const ref = this.getCurrentElement(v, mode);
    if (!ref) return null;
    if (isPlaceholder(ref.elem)) return null; /* nothing to dot */
    if (isTupletPlaceholder(ref.elem))
      return null; /* fill anchors aren't dottable */
    const elem = ref.elem;
    if (elem.localName === "tuplet") return null; /* whole-tuplet dotting NYI */
    if (elem.localName === "measure") return null; /* wrapper stops aren't dottable */
    /* A grace takes no bar time: its dots change only its written value. */
    if (elem.hasAttribute("grace")) {
      const cur = parseInt(elem.getAttribute("dots") ?? "0", 10);
      const nd = ((cur + 1) % 3) as Dots;
      if (nd > 0) elem.setAttribute("dots", String(nd));
      else elem.removeAttribute("dots");
      this.markEditAround(Math.max(0, this.cursorMeasureIdx(v)));
      return { id: ref.id, newDots: nd };
    }
    const isRest = elem.localName === "rest";
    const curDots = parseInt(elem.getAttribute("dots") ?? "0", 10) as Dots;
    const nextDots = ((curDots + 1) % 3) as Dots;
    const dur = (elem.getAttribute("dur") ?? "4") as Duration;
    const newTotalTicks = ticksOf(dur, nextDots);

    /* In-tuplet branch: absorb tick delta from trailing placeholders. */
    const enclosingTuplet =
      elem.parentElement?.localName === "tuplet" ? elem.parentElement : null;
    if (enclosingTuplet) {
      const oldTicks = ticksOf(dur, curDots);
      const delta = newTotalTicks - oldTicks;
      const trailingTicks = this.tupletPlaceholderTicks(enclosingTuplet);
      if (delta > trailingTicks) return null; /* doesn't fit — reject */
      if (nextDots > 0) elem.setAttribute("dots", String(nextDots));
      else elem.removeAttribute("dots");
      /* Rebuild trailing placeholders. */
      for (const c of Array.from(enclosingTuplet.children)) {
        if (isTupletPlaceholder(c)) enclosingTuplet.removeChild(c);
      }
      for (const p of regenTupletPlaceholders(this.doc, 
        enclosingTuplet,
        trailingTicks - delta,
      )) {
        enclosingTuplet.appendChild(p);
      }
      this.normalizePlaceholdersAll();
        return { id: ref.id, newDots: nextDots };
    }

    /* Determine fit within current measure. */
    const loc = locateCursor(this, v, ref.index);
    if (!loc) return null;
    const kids = this.contentChildren(loc.layer);
    const idxInLayer = kids.indexOf(elem);
    if (idxInLayer < 0) return null;
    const ticksBefore = this.timeWithinMeasure(v, loc.measureIdx, idxInLayer);
    const remaining = this.measureTicksAt(loc.measureIdx) - ticksBefore;

    if (newTotalTicks <= remaining) {
      /* Fits in measure: just set/remove @dots. */
      if (nextDots > 0) elem.setAttribute("dots", String(nextDots));
      else elem.removeAttribute("dots");
      this.normalizePlaceholdersAll();
        return { id: ref.id, newDots: nextDots };
    }

    /* Overflow: replace element with a split chain. Preserve pitches
       (for chord/note) so the chain remains pitch-identical. */
    let chordInput: ChordInput | null = null;
    let restInput: RestInput | null = null;
    if (isRest) {
      restInput = { duration: dur, dots: nextDots };
    } else {
      const notes = extractResolvedFromElement(elem);
      chordInput = { notes, duration: dur, dots: nextDots };
    }

    /* Under the new cursor convention, `ref.index = c` means "past flat[c]"
       = past the element being replaced. To make insertWithSplit insert
       AT the element's position (= replace it), reposition the cursor to
       `c - 1` (= past flat[c-1] = immediately BEFORE the target). Then
       insertWithSplit's locateCursor(c-1) returns insertion-after flat[c-1],
       which is exactly the slot the removed element occupied. */
    this.cursors[v] = Math.max(0, ref.index - 1);
    /* Remove the old element, clearing any tie partners that pointed at it. */
    this.orphanTiePartners(elem);
    loc.layer.removeChild(elem);
    /* Insert the split chain. */
    let firstId: string | null = null;
    if (restInput)
      firstId = insertWithSplit(this, { ...restInput, notes: [] }, true);
    else if (chordInput) firstId = insertWithSplit(this, chordInput, false);
    /* insertWithSplit leaves the cursor at the index of the last inserted
       piece (= past the last chain element). For insert mode that's the
       right "just-entered the chain" position; for overwrite we want the
       cursor selecting the CHAIN HEAD, which sits at the same flat-index
       the original element occupied — i.e., back at `ref.index`. */
    if (mode === "overwrite") {
      this.cursors[v] = ref.index;
    }
    this.normalizePlaceholdersAll();
    this.cursors[v] = Math.min(this.cursors[v], this.getVoiceLength(v));
    if (!firstId) return null;
    return { id: firstId, newDots: nextDots };
  }

  /** Toggle a tie on the current note/chord. Sets per-note "wants to tie
   *  forward" intent (via @data-pending-tie) or clears it; `normalizeTies`
   *  derives @tie / @data-tie-partner / <lv> from flat-order adjacency.
   *  Returns null when there's no tieable current element. */
  toggleTieOnCurrent(
    mode: "insert" | "overwrite",
    chordNoteIndex?: number,
  ): { id: string; tied: boolean } | null {
    const v = this.currentVoice;
    const ref = this.getCurrentElement(v, mode);
    if (!ref) return null;
    if (ref.elem.localName === "rest") return null;
    if (ref.elem.hasAttribute("grace")) return null; /* a grace is no tie event */
    if (ref.elem.localName === "measure") return null; /* wrapper stops aren't tieable */
    if (ref.elem.localName === "tuplet") return null; /* whole-tuplet tie NYI */
    if (isPlaceholder(ref.elem)) return null; /* placeholders aren't tieable */
    const allNotes = extractNoteElements(ref.elem);
    if (allNotes.length === 0) return null;
    /* Target a single chord member when chordNoteIndex is provided AND the
       current element is a chord. Out-of-range or non-chord cases fall back
       to the whole-element behavior (matches expectations: the caller is the
       chord-internal selection, which only sets up an index on real chords). */
    const isChord = ref.elem.localName === "chord";
    const currentNotes = (isChord && typeof chordNoteIndex === "number"
        && chordNoteIndex >= 0 && chordNoteIndex < allNotes.length)
      ? [allNotes[chordNoteIndex]]
      : allNotes;

    const alreadyTied = currentNotes.some((n) => {
      const t = n.getAttribute("tie");
      return t === "i" || t === "m" || n.hasAttribute("data-pending-tie");
    });

    if (alreadyTied) {
      /* Toggle off: drop the forward intent on each current note. If a
       * note had @tie="m" (both incoming and outgoing), downgrade to "t"
       * to preserve the incoming arc. Pending stubs lose @data-pending-tie
       * (their <lv> is rebuilt by normalize). */
      for (const n of currentNotes) {
        n.removeAttribute("data-pending-tie");
        const t = n.getAttribute("tie");
        if (t === "m") setTieFlag(n, "t");
        else if (t === "i") clearTieFlag(n);
        /* `t` or null → no outgoing intent existed; leave as-is. */
      }
    } else {
      /* Toggle on: mark each current note as wanting to tie forward.
       * Use @data-pending-tie as the intent marker — normalize will
       * upgrade to @tie="i" / "m" when a same-pitch partner is found. */
      for (const n of currentNotes) {
        n.setAttribute("data-pending-tie", "true");
      }
    }

    normalizeTies(this);
    this.normalizePlaceholdersAll();
    return { id: ref.id, tied: !alreadyTied };
  }

  /** After a time-signature change, walk each measure × voice layer in
   *  place. For each layer, find the first element that overflows the new
   *  measure's tick budget; shorten it to the largest representable dur ≤
   *  remaining ticks (or drop it if remaining is 0), then drop everything
   *  after it. Measure count is preserved; tied chains that cross the new
   *  truncation point get orphaned cleanly (orphanTiePartners demotes
   *  surviving partners back to stubs). */
  private truncateOverflowingMeasures(): void {
    this.truncateOverflowingMeasuresInRange(0, this.allMeasures().length - 1);
  }

  /** Truncate overflow in measures [miLo..miHi] only, each against ITS own
   *  meter budget. A global meter change truncates the whole doc (miLo=0,
   *  miHi=last); a future per-measure change (Phase 4.2) truncates only the
   *  span from the change point to the next override. */
  private truncateOverflowingMeasuresInRange(miLo: number, miHi: number): void {
    const measures = this.allMeasures();
    const lo = Math.max(0, miLo);
    const hi = Math.min(miHi, measures.length - 1);
    for (let mi = lo; mi <= hi; mi++) {
      const cap = this.measureTicksAt(mi);
      for (let v: Voice = 1; v <= this.totalVoices(); v++) {
        const layer = this.layerInMeasure(measures[mi], v);
        if (layer) this.truncateLayer(layer, cap);
        if (v === this.totalVoices()) break;
      }
    }
    this.normalizePlaceholdersAll();
    for (let v: Voice = 1; v <= this.totalVoices(); v++) {
      this.cursors[v] = Math.min(this.cursors[v], this.getVoiceLength(v));
      if (v === this.totalVoices()) break;
    }
    this.setBarlines();
  }

  private truncateLayer(layer: Element, cap: number): void {
    const kids = this.contentChildren(layer);
    let running = 0;
    let truncateAt = -1;
    for (let i = 0; i < kids.length; i++) {
      const ticks = elementDurationTicks(kids[i]);
      if (running + ticks > cap) {
        truncateAt = i;
        break;
      }
      running += ticks;
    }
    if (truncateAt < 0) return; /* fully fits — nothing to do */
    const overflowEl = kids[truncateAt];
    const remaining = cap - running;
    /* A grace run goes wherever its main note goes: when the overflowing
       element is dropped whole, its graces go with it. */
    const dropGracesBefore = (): void => {
      for (let i = truncateAt - 1; i >= 0 && isGrace(kids[i]); i--) {
        this.orphanTiePartners(kids[i]);
        layer.removeChild(kids[i]);
      }
    };
    /* Tuplets are atomic — never split. If a tuplet overflows the new
       budget, drop it whole (and everything after). */
    if (overflowEl.localName === "tuplet") {
      dropGracesBefore();
      this.orphanTiePartners(overflowEl);
      layer.removeChild(overflowEl);
    } else if (remaining > 0) {
      /* Shorten the overflowing element to fit. @dur (and @dots) live on
         the element itself (chord parent or bare note); inner notes of a
         chord don't carry @dur so a single setAttribute is enough.
         Pitches, ties, color, the note record, etc. are preserved. */
      const pieces = decomposeTicks(remaining);
      if (pieces.length === 0) {
        dropGracesBefore();
        this.orphanTiePartners(overflowEl);
        layer.removeChild(overflowEl);
      } else {
        const first = pieces[0];
        overflowEl.setAttribute("dur", first.dur);
        if (first.dots > 0) overflowEl.setAttribute("dots", String(first.dots));
        else overflowEl.removeAttribute("dots");
      }
    } else {
      /* Previous element exactly filled the measure — drop overflowEl. */
      dropGracesBefore();
      this.orphanTiePartners(overflowEl);
      layer.removeChild(overflowEl);
    }
    for (let i = truncateAt + 1; i < kids.length; i++) {
      this.orphanTiePartners(kids[i]);
      layer.removeChild(kids[i]);
    }
  }



  /** Sum of writtenTicks of placeholders inside a tuplet (the unfilled
   *  budget). Used by tuplet-aware insertion/replacement to decide fit. */
  private tupletPlaceholderTicks(tuplet: Element): number {
    let t = 0;
    for (const c of Array.from(tuplet.children)) {
      if (isTupletPlaceholder(c)) t += writtenTicks(c);
    }
    return t;
  }


}

/* ── helpers (module-scope) ──────────────────────────────────────────────── */

/** Render-clone single-part filter: drop every `<staff>`, `<staffDef>`, and
 *  staff-anchored control event whose `@n`/`@staff` is not in `keep`, then
 *  prune emptied `<staffGrp>`s. Operates IN PLACE on a serialize clone — never
 *  the live doc. Staff @n are NOT renumbered (the cursor resolves staves by
 *  the doc's @n → xml:id, which must stay stable). Spanning controls whose
 *  `@startid` points at a dropped note are removed too (else Verovio warns). */
function filterToStaves(clone: Document, keep: ReadonlySet<number>): void {
  /* Collect the xml:ids of notes/chords/rests on dropped staves so we can also
     drop slurs/ties/octaves/etc. that reference them via @startid/@endid. */
  const droppedIds = new Set<string>();
  for (const staff of Array.from(clone.querySelectorAll('measure staff'))) {
    const n = parseInt(staff.getAttribute('n') ?? '0', 10);
    if (keep.has(n)) continue;
    for (const e of Array.from(staff.querySelectorAll('[*|id]'))) {
      const id = e.getAttribute('xml:id');
      if (id) droppedIds.add(id);
    }
    staff.parentNode?.removeChild(staff);
  }
  /* Drop staffDefs for hidden staves, then any staffGrp left with none. */
  for (const sd of Array.from(clone.querySelectorAll('scoreDef staffDef'))) {
    const n = parseInt(sd.getAttribute('n') ?? '0', 10);
    if (!keep.has(n)) sd.parentNode?.removeChild(sd);
  }
  for (const grp of Array.from(clone.querySelectorAll('scoreDef staffGrp'))) {
    if (!grp.querySelector('staffDef')) { grp.parentNode?.removeChild(grp); continue; }
    /* A grand staff reduced to ONE staff (hide-empty-staves, render/
       hiddenstaves.ts) loses its brace and through-barline: Verovio draws a
       brace on any group that asks, a lone staff included (same rule as
       normalizeStaffGroupConventions on load; Finale's default too). */
    if (Array.from(grp.children).filter((c) => c.localName === 'staffDef').length === 1
        && !grp.querySelector(':scope > staffGrp')) {
      grp.removeAttribute('symbol');
      grp.removeAttribute('bar.thru');
    }
  }
  /* Drop control events anchored to a hidden staff or a dropped note. */
  for (const ev of Array.from(clone.querySelectorAll('measure > *'))) {
    if (ev.localName === 'staff') continue;
    const st = ev.getAttribute('staff');
    if (st != null && !keep.has(parseInt(st, 10))) { ev.parentNode?.removeChild(ev); continue; }
    const refAttr = ev.getAttribute('startid') ?? ev.getAttribute('endid');
    const refId = refAttr?.replace(/^#/, '');
    if (refId && droppedIds.has(refId)) ev.parentNode?.removeChild(ev);
  }
}


/* ── chord input builder from bridge held-keys ──────────────────────────── */

export function buildChordInput(
  resolvedNotes: ReadonlyArray<ScoreNote>,
  duration: Duration,
  dots: Dots = 0,
): ChordInput {
  return { notes: resolvedNotes, duration, dots };
}
