// The note record on an MEI <note>: the four `data-*` attributes that say what
// a `.hkc` note is, and the only code that knows their names.
//
//   data-pitch   the pitch (`pitchKey`, @hkl/shared/record.js): "e2,e3,e5,e7"
//                for a just note, "m" + MIDI note for an Equal one
//   data-inv     "1" when the note came from an inverted layout; else absent
//   data-fifth   the spelling's place on the line of fifths, A = 0
//                (`fifthIndex`, @hkl/shared/notes.js). @pname, @oct and the
//                capped @accid follow from it and the pitch; an alteration of
//                any size is read from here
//   data-layout  the id of the note's layout state in the score's header
//                table; absent when it has none
//
// A note's sound, color and comma arrows follow from the first three. Nothing
// about a note is read from a lattice cell: a cell means nothing without its
// layout, and a score holds notes from any layout.

import { recordFromKey, recordMidi, pitchKey, type NoteRecord } from '@hkl/shared/record.js';
import { fifthName, parseNote, accToVal } from '@hkl/shared/notes.js';

export const PITCH_ATTR = 'data-pitch';
export const INV_ATTR = 'data-inv';
export const FIFTH_ATTR = 'data-fifth';
export const LAYOUT_ATTR = 'data-layout';
/** On a note with a collapsed two-note trill: the `pitchKey` of the trill's
 *  other note (which shares the kept note's orientation), so playback
 *  alternates between the two pitches that were entered. */
export const TRILL_PITCH_ATTR = 'data-hkl-trill-pitch';

/** The attributes of a <note> that carry its record and state, for copying a
 *  note's identity onto another element. */
export const RECORD_ATTRS: ReadonlyArray<string> = [PITCH_ATTR, INV_ATTR, FIFTH_ATTR, LAYOUT_ATTR];

/** The note's record; null when it has none or the text is malformed. */
export function noteRecord(note: Element): NoteRecord | null {
  const p = note.getAttribute(PITCH_ATTR);
  return p === null ? null : recordFromKey(p, note.getAttribute(INV_ATTR) === '1');
}

export function setNoteRecord(note: Element, rec: NoteRecord): void {
  note.setAttribute(PITCH_ATTR, pitchKey(rec));
  if (rec.invert) note.setAttribute(INV_ATTR, '1');
  else note.removeAttribute(INV_ATTR);
}

/** The spelling's place on the line of fifths; null when the note has none. */
export function noteFifth(note: Element): number | null {
  const f = note.getAttribute(FIFTH_ATTR);
  if (f === null || !/^-?\d+$/.test(f)) return null;
  return parseInt(f, 10);
}

/** The alteration a place on the line of fifths spells (sharps positive). */
export function alterOfFifth(fifth: number): number {
  return accToVal(parseNote(fifthName(fifth)).acc);
}

/** Everything a stored note is, as one string: its pitch, the orientation of
 *  its layout and its spelling. Two notes with equal identities are the same
 *  note, whatever keys they were entered from. */
export function identityOf(pitch: string, invert: boolean, fifth: number): string {
  return pitch + (invert ? 'i' : '') + '|' + fifth;
}

/** `identityOf` a <note>; null when it has no record or no spelling. */
export function noteIdentity(note: Element): string | null {
  const p = note.getAttribute(PITCH_ATTR), f = noteFifth(note);
  return p === null || f === null ? null : identityOf(p, note.getAttribute(INV_ATTR) === '1', f);
}

/** A <note>'s nominal MIDI note, from its record; null when it has none. */
export function noteMidi(note: Element): number | null {
  const rec = noteRecord(note);
  return rec ? recordMidi(rec) : null;
}
