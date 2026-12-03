// NOT REACHABLE since 2026-12-03, and kept on purpose (Max: the code that
// converts a score between layouts stays). A score's notes are records now
// (@hkl/notation/note-record.js) and the score pins no layout, so Setup no
// longer offers a tuning or a mapping and nothing calls this module. It works
// on lattice cells (`data-q` / `data-r`), which a loaded score no longer has:
// a later conversion (an Equal score to just intonation) would first place
// each note on a cell from its spelling and its key (`coordForSpelling`,
// @hkl/notation/coord-spelling.js), then relocate it as below.
//
// Retune score content from one layout (tuning mode and/or note-name mapping)
// to another. Frequency is the invariant: each note's old freq
// (computed under the previous tuning mode at its (q, r)) is preserved as
// closely as possible by relocating the note to a different (q, r) under
// the new mode.
//
// Each note goes to the cell of the new layout that sounds its MIDI note at the
// closest pitch, however far, and among equally close ones the nearest its
// structural counterpart (`convertNote`, @hkl/shared/convert.js; Max,
// 2026-11-19). Enharmonics are allowed: a harmonic seventh may become an
// augmented sixth. The whole lattice is searched, and no note is ever dropped
// for want of a key.
//
// Edge cases:
//   - Chord collapse: two notes in the same <chord> retune to the same
//     (q, r). The lower-MIDI one (in the OLD mode) survives; the higher
//     is dropped. Dropped count is reported in the plan.
//   - Tie partner of a dropped note: data-tie-partner reference is cleared;
//     @tie="i" loses its endpoint and is removed; @tie="m" downgrades to "t".

import type { ComposerModel } from '../model/index.js';
import { freqAt, coordToMidi, type TuningMode } from '@hkl/shared/freq.js';
import { mappingLabel, type Mapping } from '@hkl/shared/mapping.js';
import { convertNote } from '@hkl/shared/convert.js';
import { noteName, parseNote, accToVal, keyOctave } from '@hkl/shared/notes.js';
import { tokenFromAlter } from '@hkl/notation/accidentals.js';
import { pruneDanglingSlurs } from '../slurs.js';

export interface RetuneNoteEntry {
  noteEl: Element;
  oldQ: number;
  oldR: number;
  newQ: number;
  newR: number;
  /** Absolute cents deviation between old freq and new freq. 0 = exact match. */
  cents: number;
  /** True iff this note will be dropped due to a chord-internal collision
   *  with a same-target sibling. */
  drop: boolean;
}

/** The layout fields a retune relocates across. */
export interface RetuneLayout { tuningMode: TuningMode; mapping: Mapping; banded: boolean }

export interface RetunePlan {
  from: RetuneLayout;
  to: RetuneLayout;
  notes: ReadonlyArray<RetuneNoteEntry>;
  /** Notes within 0.001¢ of their original frequency. */
  exactCount: number;
  /** Worst-case cents deviation across all (non-dropped) notes. */
  maxCents: number;
  /** Number of notes dropped due to chord collapse. */
  dropCount: number;
}

const CENTS_EPS = 0.001;

/** Compute the retune plan for changing this document's layout. Pure
 *  inspection — does not mutate the doc. `anchorOf` gives a note's anchor
 *  under a mapping (the model's anchorOfNote — derived from its measure's key);
 *  banded, every mode but Syntonic / Polysyntonic ignores it. */
export function planRetune(
  doc: Document, from: RetuneLayout, to: RetuneLayout,
  anchorOf: (note: Element, mapping: Mapping) => number,
): RetunePlan {
  const noteEls = Array.from(doc.querySelectorAll('note'));
  const entries: RetuneNoteEntry[] = [];
  let exactCount = 0;
  let maxCents = 0;

  for (const noteEl of noteEls) {
    const qStr = noteEl.getAttribute('data-q');
    const rStr = noteEl.getAttribute('data-r');
    if (qStr === null || rStr === null) continue;
    const oldQ = parseInt(qStr, 10);
    const oldR = parseInt(rStr, 10);
    if (!Number.isFinite(oldQ) || !Number.isFinite(oldR)) continue;
    const fromAnchor = anchorOf(noteEl, from.mapping), toAnchor = anchorOf(noteEl, to.mapping);
    const [newQ, newR] = convertNote(oldQ, oldR,
      { mode: from.tuningMode, mapping: from.mapping, anchor: fromAnchor, banded: from.banded },
      { mode: to.tuningMode, mapping: to.mapping, anchor: toAnchor, banded: to.banded })!;
    const cents = Math.abs(1200 * Math.log2(freqAt(newQ, newR, to.tuningMode, to.mapping, toAnchor, to.banded)
      / freqAt(oldQ, oldR, from.tuningMode, from.mapping, fromAnchor, from.banded)));
    if (cents <= CENTS_EPS) exactCount++;
    if (cents > maxCents) maxCents = cents;
    entries.push({ noteEl, oldQ, oldR, newQ, newR, cents, drop: false });
  }

  /* Chord collapse detection — group entries by their containing <chord> and
     mark all-but-the-lowest-original-MIDI dupes for drop. Top-level <note>s
     (single-note "chords") never collapse with each other. */
  const byChord = new Map<Element, RetuneNoteEntry[]>();
  for (const e of entries) {
    const parent = e.noteEl.parentElement;
    if (!parent || parent.localName !== 'chord') continue;
    const arr = byChord.get(parent);
    if (arr) arr.push(e);
    else byChord.set(parent, [e]);
  }
  let dropCount = 0;
  for (const arr of byChord.values()) {
    const sorted = arr.slice().sort(
      (a, b) => coordToMidi(a.oldQ, a.oldR, from.mapping) - coordToMidi(b.oldQ, b.oldR, from.mapping),
    );
    const seen = new Set<string>();
    for (const e of sorted) {
      const key = e.newQ + ',' + e.newR;
      if (seen.has(key)) {
        e.drop = true;
        dropCount++;
      } else {
        seen.add(key);
      }
    }
  }

  return { from, to, notes: entries, exactCount, maxCents, dropCount };
}

/** Build a human-readable summary of the plan for the confirmation prompt. */
export function summarizePlan(plan: RetunePlan): string {
  const total = plan.notes.length;
  const moved = total - plan.exactCount;
  const lines: string[] = [];
  const what = plan.from.mapping === plan.to.mapping
    ? `Changing tuning from "${labelForMode(plan.from.tuningMode)}" to "${labelForMode(plan.to.tuningMode)}"`
    : `Changing layout from "${labelForLayout(plan.from)}" to "${labelForLayout(plan.to)}"`;
  lines.push(`${what} will retune ${total} note${total === 1 ? '' : 's'}.`);
  if (plan.exactCount > 0) {
    lines.push(`  ${plan.exactCount} exact match${plan.exactCount === 1 ? '' : 'es'} (no pitch change).`);
  }
  if (moved > 0) {
    lines.push(`  ${moved} relocated to nearest available pitch (max deviation: ${plan.maxCents.toFixed(1)}¢).`);
  }
  if (plan.dropCount > 0) {
    lines.push(`  ${plan.dropCount} note${plan.dropCount === 1 ? '' : 's'} dropped due to chord collision.`);
  }
  lines.push('');
  lines.push('Proceed?');
  return lines.join('\n');
}

const MODE_LABELS: Record<TuningMode, string> = {
  E: 'Equal',
  '5': 'Ptolemaic',
  P: 'Pythagorean',
  D: 'Semiditonal',
  '7': 'Septimal',
  V: 'Schismatic',
  S: 'Syntonic',
  Y: 'Polysyntonic',
};

function labelForMode(m: TuningMode): string {
  return MODE_LABELS[m];
}

function labelForLayout(l: RetuneLayout): string {
  return MODE_LABELS[l.tuningMode] + ', ' + mappingLabel(l.mapping) + ' mapping';
}

/** Apply the plan to the model in-place. Rewrites lattice attrs for non-dropped
 *  notes, removes dropped notes (with tie-reference cleanup), and re-sorts any
 *  affected chord's notes by MIDI ascending. `anchorOf` as for planRetune. */
export function applyRetune(model: ComposerModel, plan: RetunePlan, anchorOf: (note: Element, mapping: Mapping) => number): void {
  const doc = model.getDoc();
  const affectedChords = new Set<Element>();

  const mapping = plan.to.mapping;
  /* Pass 1: rewrite kept notes. */
  for (const e of plan.notes) {
    if (e.drop) continue;
    const parent = e.noteEl.parentElement;
    if (parent && parent.localName === 'chord') affectedChords.add(parent);
    rewriteNoteCoord(e.noteEl, e.newQ, e.newR, mapping, anchorOf(e.noteEl, mapping), plan.to.banded);
  }

  /* Pass 2: remove dropped notes + clean up tie references that pointed at
     them. Done after Pass 1 so the rewritten siblings carry their new attrs
     before any tie-partner downgrade re-reads them. */
  for (const e of plan.notes) {
    if (!e.drop) continue;
    const parent = e.noteEl.parentElement;
    if (parent && parent.localName === 'chord') affectedChords.add(parent);
    cleanupTieReferences(doc, e.noteEl);
    e.noteEl.parentNode?.removeChild(e.noteEl);
  }

  /* Pass 3: sort each affected chord's notes ascending by MIDI under the
     new lattice. Sibling order matters for chord-internal cursor selection
     and for accidentals.ts's left-to-right rendering. */
  for (const chord of affectedChords) sortChordNotes(chord, mapping);

  /* Dropped notes may have been slur endpoints. Kept notes are rewritten in
     place (xml:id preserved), so their slurs survive; only drops can dangle.
     applyRetune does its own tie cleanup rather than calling normalizeTies,
     so prune slurs explicitly here. */
  pruneDanglingSlurs(doc);
}

function rewriteNoteCoord(note: Element, q: number, r: number, mapping: Mapping, anchor: number, banded: boolean): void {
  note.setAttribute('data-q', String(q));
  note.setAttribute('data-r', String(r));
  const name = noteName(q, r, mapping, anchor, banded);
  const parsed = parseNote(name);
  const alter = accToVal(parsed.acc);
  const oct = keyOctave(q, r, mapping, anchor, banded);
  note.setAttribute('pname', parsed.letter.toLowerCase());
  note.setAttribute('oct', String(oct));
  note.removeAttribute('accid.ges');
  const token = tokenFromAlter(alter);
  if (token === null) {
    note.removeAttribute('accid');
  } else {
    /* @accid is a display cache (clamped to a valid MEI token). (q, r) is the
       source of truth; the render pipeline stacks accidentals beyond ±3 from it
       (heji-render.ts). */
    note.setAttribute('accid', token);
  }
  /* The caller recolors: color is a function of the pitch under the new layout. */
}

function sortChordNotes(chord: Element, mapping: Mapping): void {
  const notes = Array.from(chord.children).filter((c) => c.localName === 'note');
  if (notes.length < 2) return;
  const nonNotes = Array.from(chord.children).filter((c) => c.localName !== 'note');
  const sorted = notes.slice().sort((a, b) => {
    const aq = parseInt(a.getAttribute('data-q') ?? '0', 10);
    const ar = parseInt(a.getAttribute('data-r') ?? '0', 10);
    const bq = parseInt(b.getAttribute('data-q') ?? '0', 10);
    const br = parseInt(b.getAttribute('data-r') ?? '0', 10);
    return coordToMidi(aq, ar, mapping) - coordToMidi(bq, br, mapping);
  });
  for (const n of notes) chord.removeChild(n);
  for (const n of sorted) chord.appendChild(n);
  for (const o of nonNotes) chord.appendChild(o);
}

function cleanupTieReferences(doc: Document, removedNote: Element): void {
  const id = removedNote.getAttribute('xml:id');
  if (!id) return;
  for (const n of Array.from(doc.querySelectorAll('note'))) {
    if (n.getAttribute('data-tie-partner') !== id) continue;
    n.removeAttribute('data-tie-partner');
    /* The partner pointed at the removed note as its outgoing target. Update
       @tie accordingly: 'i' (start) → drop entirely (its target is gone);
       'm' (middle) → downgrade to 't' (end of an existing tie chain). */
    const tie = n.getAttribute('tie');
    if (tie === 'i') n.removeAttribute('tie');
    else if (tie === 'm') n.setAttribute('tie', 't');
  }
}
