// A layout state: everything that decides which key sounds what, and where
// the keyboard sits on the lattice.
//
//   mode       the tuning (freq.ts)
//   mapping    the note-name layout (mapping.ts), a custom one included
//   banded     the Banded layout toggle
//   alignment  the physical keyboard's pose on the lattice
//   ref        the home reference note, a cell in `mapping`'s frame
//
// HKL applies one (the sync paths, the pedal macros). A Composer score stamps
// each note with the state it was entered in, as provenance: the note's pitch
// is its record (record.ts) and never read from its state.
//
// A state may lack `alignment` or `ref` when its source cannot know them (a
// legacy score has no alignment, a transcribed take no home ref). Applying a
// state leaves a property it lacks alone.
//
// Pure: no DOM and no state.

import { TUNING_MODES, type TuningMode } from './freq.js';
import { isMapping, type Mapping } from './mapping.js';

export type Alignment = 'vertical' | 'left' | 'right';

export interface LayoutState {
  mode: TuningMode;
  mapping: Mapping;
  banded: boolean;
  alignment?: Alignment;
  ref?: { q: number; r: number };
}

const ALIGNMENTS: ReadonlyArray<string> = ['vertical', 'left', 'right'];

export function isTuningMode(x: unknown): x is TuningMode {
  return typeof x === 'string' && (TUNING_MODES as ReadonlyArray<string>).includes(x);
}

export function isAlignment(x: unknown): x is Alignment {
  return typeof x === 'string' && ALIGNMENTS.includes(x);
}

/** The state as flat text fields, for an XML element or a table row. `ref` is
 *  "q,r". A property the state lacks has no field. */
export interface LayoutStateFields {
  mode: string;
  mapping: string;
  banded: string;
  alignment?: string;
  ref?: string;
}

export function layoutStateFields(s: LayoutState): LayoutStateFields {
  const f: LayoutStateFields = { mode: s.mode, mapping: s.mapping, banded: s.banded ? 'true' : 'false' };
  if (s.alignment) f.alignment = s.alignment;
  if (s.ref) f.ref = s.ref.q + ',' + s.ref.r;
  return f;
}

/** The state `layoutStateFields` wrote; null when a field is missing or not
 *  valid. Reads through a getter so an Element's `getAttribute` fits. An
 *  alignment or ref that is present must be valid: a state is never repaired. */
export function layoutStateFrom(get: (field: keyof LayoutStateFields) => string | null | undefined): LayoutState | null {
  const mode = get('mode'), mapping = get('mapping'), banded = get('banded');
  if (!isTuningMode(mode) || !isMapping(mapping)) return null;
  if (banded !== 'true' && banded !== 'false') return null;
  const s: LayoutState = { mode, mapping, banded: banded === 'true' };
  const alignment = get('alignment');
  if (alignment != null) {
    if (!isAlignment(alignment)) return null;
    s.alignment = alignment;
  }
  const ref = get('ref');
  if (ref != null) {
    if (!/^-?\d+,-?\d+$/.test(ref)) return null;
    const p = ref.split(',').map(Number);
    s.ref = { q: p[0], r: p[1] };
  }
  return s;
}

/** One string per distinct state: equal strings are equal states. */
export function layoutStateKey(s: LayoutState): string {
  const f = layoutStateFields(s);
  return [f.mode, f.mapping, f.banded, f.alignment ?? '', f.ref ?? ''].join('|');
}

/** Whether the value is a well-formed state (a message from another tab). */
export function isLayoutState(x: unknown): x is LayoutState {
  if (!x || typeof x !== 'object') return false;
  const s = x as Record<string, unknown>;
  if (!isTuningMode(s.mode) || !isMapping(s.mapping) || typeof s.banded !== 'boolean') return false;
  if (s.alignment !== undefined && !isAlignment(s.alignment)) return false;
  if (s.ref !== undefined) {
    const r = s.ref as Record<string, unknown> | null;
    if (!r || !Number.isInteger(r.q) || !Number.isInteger(r.r)) return false;
  }
  return true;
}
