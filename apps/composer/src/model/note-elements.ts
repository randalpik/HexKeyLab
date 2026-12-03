/* Element builders + extractors for MEI notes, chords, rests, and tuplet
 * placeholders. Pure functions: take `doc` as input, return a freshly built
 * Element (no model state mutation). Counterparts: `extract*` and
 * `elementHasTie*` read from existing elements. */

import type { ResolvedNote } from '@hkl/bridge/protocol.js';
import type { LayoutState } from '@hkl/shared/layout-state.js';
import { noteAlter } from '@hkl/notation/accidentals.js';
import { noteRecord, noteFifth } from '@hkl/notation/note-record.js';
import { internLayoutState, layoutStateOfNote } from '@hkl/notation/layout-table.js';
import {
  buildNoteElement as meiBuildNote,
  buildChordElement as meiBuildChord,
  buildRestElement as meiBuildRest,
  noteSpecOf,
  type NoteSpec,
} from '@hkl/notation/mei-build.js';
import {
  el,
  newId,
  TUPLET_PLACEHOLDER_ATTR,
  ticksOf,
  decomposeTicks,
  type ChordInput,
  type RestInput,
  type Duration,
  type Dots,
} from './index.js';

/** A note Composer writes into a score: the spelled note HKL resolved (its
 *  record, spelling and colors), and the layout state it was entered in, when
 *  it has one. The state travels with the note: a held key's is HKL's layout
 *  at that moment, a note re-built from the score keeps the one it had. */
export type ScoreNote = ResolvedNote & { state?: LayoutState | null };

/* The note/chord/rest builders live in @hkl/notation/mei-build (shared with
   HKL's transcription emitter). These wrappers pin the Composer-facing
   signatures (ChordInput / RestInput / ScoreNote) and intern each note's layout
   state in the document's table, so the element names its row. The
   tuplet-placeholder and extract* helpers below stay Composer-side — they lean
   on the cursor/tuplet machinery and tick math that don't belong in the shared
   package. */

function specOf(doc: Document, n: ScoreNote): NoteSpec {
  const { state, velocity: _velocity, ...spec } = n;
  return state ? { ...spec, layout: internLayoutState(doc, state) } : spec;
}

export function buildChordElement(doc: Document, input: ChordInput): Element {
  return meiBuildChord(doc, { ...input, notes: input.notes.map((n) => specOf(doc, n)) });
}

export function buildNoteElement(
  doc: Document,
  n: ScoreNote,
  dur: Duration,
  dots: Dots,
  inChord = false,
): Element {
  return meiBuildNote(doc, specOf(doc, n), dur, dots, inChord);
}

export function buildRestElement(doc: Document, input: RestInput): Element {
  return meiBuildRest(doc, input);
}

/** Build a single tuplet-internal placeholder: a `<rest>` with the
 *  `data-tuplet-placeholder="true"` marker. Verovio draws the bracket
 *  over these (because rests count as content) but renders the rest
 *  glyph too. We hide that glyph in CSS via the data attribute (which is
 *  propagated to the SVG by `svgAdditionalAttribute` in render.ts).
 *  MEI's @visible="false" would be the spec-correct way, but Verovio
 *  doesn't honor it on rests (rism-digital/verovio#202, still open). */
export function buildTupletPlaceholder(
  doc: Document,
  dur: Duration,
  dots: Dots = 0,
): Element {
  const sp = el(doc, 'rest', {
    'xml:id': newId('sp'),
    dur,
    dots: dots > 0 ? dots : undefined,
  });
  sp.setAttribute(TUPLET_PLACEHOLDER_ATTR, 'true');
  return sp;
}

/** Regenerate the trailing placeholders of a tuplet to cover
 *  `remainingTicks` written ticks. Prefers N atomic-sized rests (per the
 *  tuplet's recorded `data-tuplet-atomic-dur`) so that fill+delete is
 *  perfectly reversible; falls back to `decomposeTicks` for any awkward
 *  leftover (e.g. a written-dotted-8th inserted into a triplet-of-8ths
 *  leaves 4 of 12 ticks not divisible by atomic). Returns built elements
 *  for the caller to append. */
export function regenTupletPlaceholders(
  doc: Document,
  tuplet: Element,
  remainingTicks: number,
): Element[] {
  const out: Element[] = [];
  if (remainingTicks <= 0) return out;
  const atomicDurStr = tuplet.getAttribute('data-tuplet-atomic-dur') as Duration | null;
  let r = remainingTicks;
  if (atomicDurStr) {
    const atomicTicks = ticksOf(atomicDurStr, 0);
    while (r >= atomicTicks) {
      out.push(buildTupletPlaceholder(doc, atomicDurStr, 0));
      r -= atomicTicks;
    }
  }
  if (r > 0) {
    for (const p of decomposeTicks(r)) {
      out.push(buildTupletPlaceholder(doc, p.dur, p.dots));
    }
  }
  return out;
}

export function extractNoteElements(elem: Element): Element[] {
  if (elem.localName === 'note') return [elem];
  if (elem.localName === 'chord') {
    return Array.from(elem.children).filter((c) => c.localName === 'note');
  }
  return [];
}

/** The notes of a <note> / <chord> as Composer writes them, for re-building
 *  the element elsewhere (a duration change, a grace toggle, a move): each
 *  with its record, spelling, colors and layout state as stored. A note with
 *  no record (none exists after load) is skipped. */
export function extractResolvedFromElement(elem: Element): ScoreNote[] {
  const out: ScoreNote[] = [];
  for (const n of extractNoteElements(elem)) {
    const rec = noteRecord(n), fifth = noteFifth(n);
    if (!rec || fifth === null) continue;
    const spec = noteSpecOf(rec, fifth);
    /* What the element shows wins over what its record derives, so a re-build
       never changes a note on the page: its letter and octave as stored, and
       its colors (an import's plain black notehead is not its record's). */
    const alter = noteAlter(n);
    const colorHex = n.getAttribute('color') ?? spec.colorHex;
    out.push({
      ...spec,
      invert: rec.invert,
      pname: (n.getAttribute('pname') ?? spec.pname) as ResolvedNote['pname'],
      oct: parseInt(n.getAttribute('oct') ?? String(spec.oct), 10),
      accid: alter === 0 ? '' : (alter > 0 ? 's' : 'f').repeat(Math.abs(alter)),
      colorHex,
      lightColorHex: n.getAttribute('data-light-color') ?? colorHex,
      velocity: 80,
      state: layoutStateOfNote(n),
    });
  }
  return out;
}

/** True when any inner note has an outgoing tie ('i' or 'm'). */
export function elementHasTieInitial(elem: Element): boolean {
  const notes = extractNoteElements(elem);
  return notes.some((n) => {
    const t = n.getAttribute('tie');
    return t === 'i' || t === 'm';
  });
}

/** True when any inner note has an incoming tie ('t' or 'm'). */
export function elementHasTieTerminal(elem: Element): boolean {
  const notes = extractNoteElements(elem);
  return notes.some((n) => {
    const t = n.getAttribute('tie');
    return t === 't' || t === 'm';
  });
}
