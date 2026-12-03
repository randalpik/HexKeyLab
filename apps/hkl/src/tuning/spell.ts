// Resolve a lattice coordinate to a fully-spelled note: pitch name, accidental
// (MEI count-form), octave, MIDI, and dark notehead color. This is the pure
// spelling/color core shared by the Composer bridge (which adds per-voice
// velocity) and the live-chord staff inset (which doesn't need velocity).
//
// Kept in tuning/ (not bridge/) so render-layer code can import it without
// pulling in the bridge's audio/MIDI/state dependencies.

import { accToVal } from '@hkl/shared/notes.js';
import { noteSpecAt, type NoteSpec as SpelledNote } from '@hkl/notation/mei-build.js';
import { tuning } from '../state/tuning.js';

/** A key of the live layout as a spelled note: its cell, plus what the cell
 *  sounds and how it is written (the record, the spelling, both colors:
 *  `NoteSpec`, @hkl/notation/mei-build.js). */
export interface NoteSpec extends SpelledNote {
  q: number;
  r: number;
  /** Bright on-screen "light source" lattice color — readable in dark theme. */
  lightColorHex: string;
}

/** HKL's internal accidental count string (`#`/`b`) → MEI count string
 *  (`s`/`f`). Empty alteration becomes `''`. No clamping — downstream renders
 *  decompose arbitrary depth. */
export function accToMei(acc: string): string {
  const v = accToVal(acc);
  if (v === 0) return '';
  return (v > 0 ? 's' : 'f').repeat(Math.abs(v));
}

/** Resolve (q, r) of the live layout to its spelled note + color. Velocity-free;
 *  callers that need velocity (the bridge) layer it on top. */
export function resolveNoteSpec(q: number, r: number): NoteSpec {
  const spec = noteSpecAt(q, r, { mode: tuning.mode, mapping: tuning.mapping, anchor: tuning.anchor, banded: tuning.banded });
  return { ...spec, q, r, lightColorHex: spec.lightColorHex! };
}
