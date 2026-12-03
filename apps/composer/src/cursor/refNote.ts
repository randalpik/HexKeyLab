// The notes Composer reads off its cursor for HKL.
//
// `set-reference-note` carries the most recent note before the cursor in the
// cursor's voice, as a pitch: HKL's cursor-note slot (state/reference.ts), which
// places the Piano outline for piano-keyboard entry and never moves the
// keyboard. HKL finds the key that sounds the pitch in its live layout, and
// does nothing when the layout has none.
//
// Composer is purely additive there: it broadcasts only when it has a fresh
// fact to publish. When the cursor's voice has no prior note, Composer stays
// silent rather than sending a "clear" — otherwise an unrelated trigger would
// blow away a manual Ctrl+click selection the user just made on HKL.
//
// Composer sets no other ref. Until 2026-12-03 it also published the tonic of
// the key signature at the cursor as HKL's home ref (`set-score-ref`), which
// tied the keyboard's position, and in Syntonic and Polysyntonic every pitch,
// to the key signature. A note is its record now, a key signature decides
// which accidentals are drawn, and HKL's layout follows a score only through
// the two sync paths, which apply the layout state stored on a note
// (`noteNearCursor` picks the note for the Sync layout button).

import type { ComposerModel } from '../model/index.js';
import { PITCH_ATTR } from '@hkl/notation/note-record.js';

/** The first <note> child of a <chord>. Chord children are sorted ascending
 *  by MIDI (chord re-sort invariant in model.ts), so this is the bass. */
function chordBass(chord: Element): Element | null {
  for (const ch of Array.from(chord.children)) {
    if (ch.localName === 'note') return ch;
  }
  return null;
}

/* the note a flat element stands for: itself, or a chord's lowest */
function noteOf(e: Element | undefined): Element | null {
  if (!e) return null;
  if (e.localName === 'note') return e;
  if (e.localName === 'chord') return chordBass(e);
  return null; /* <measure> wrappers, <rest>, <space>, <tuplet> have no pitch */
}

/** The most recent note before the cursor in the current voice (the lowest of
 *  a chord); null if the voice has none there (cursor at start, or empty
 *  voice). */
export function notePriorToCursor(model: ComposerModel): Element | null {
  const voice = model.getCurrentVoice();
  const cursor = model.getCursor(voice);
  const flat = model.flatChildren(voice);
  /* Walk backward: under the cursor convention "cursor c means past flat[c]",
     flat[cursor] is the element to the cursor's LEFT — i.e., the most
     recent prior element. Past-end (cursor === flat.length) has no flat[c],
     so clamp the start to flat.length - 1. */
  for (let i = Math.min(cursor, flat.length - 1); i >= 0; i--) {
    const n = noteOf(flat[i]);
    if (n) return n;
  }
  return null;
}

/** The note nearest the cursor, for Sync layout (Max, 2026-12-03): the note
 *  before the cursor in the cursor's voice (the lowest of a chord), else the
 *  first after it; null in a voice with no notes. */
export function noteNearCursor(model: ComposerModel): Element | null {
  const prior = notePriorToCursor(model);
  if (prior) return prior;
  const voice = model.getCurrentVoice();
  const flat = model.flatChildren(voice);
  for (let i = Math.max(0, model.getCursor(voice) + 1); i < flat.length; i++) {
    const n = noteOf(flat[i]);
    if (n) return n;
  }
  return null;
}

/** The pitch (`pitchKey` text) of the note before the cursor, which Composer
 *  publishes as the reference note; null when there is none. Composer's call
 *  site sends `set-reference-note` only when this is non-null — see the module
 *  header for why. */
export function computePrevNotePitch(model: ComposerModel): string | null {
  return notePriorToCursor(model)?.getAttribute(PITCH_ATTR) ?? null;
}

/* ── diff filter: skip redundant broadcasts of an unchanged value ─────────── */

let lastRefPitch: string | null = null;

/** Returns true iff `pitch` differs from what was last broadcast as the
 *  reference note. Updates the snapshot. Passing null indicates "no prior note
 *  to publish"; never returns true for null (Composer doesn't broadcast a
 *  clear — see module header), and the next non-null pitch then broadcasts
 *  even if it equals the one before, because HKL's slot may have been cleared
 *  by a Ctrl+click in between. */
export function refNoteChanged(pitch: string | null): boolean {
  if (pitch === null) {
    lastRefPitch = null;
    return false;
  }
  if (lastRefPitch === pitch) return false;
  lastRefPitch = pitch;
  return true;
}

/** Force the next refNoteChanged() check to broadcast (e.g., after a
 *  composer-hello / connection event). */
export function invalidateRefNoteCache(): void {
  lastRefPitch = null;
}
