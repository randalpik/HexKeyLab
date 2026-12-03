// The note record: a note as its pitch, independent of any layout.
//
// A lattice cell means nothing without its layout (mapping, tuning, anchor,
// banding). A record is what the cell sounds, and it stays true whatever the
// layout does afterwards:
//   - a just note is its prime-exponent vector [e2, e3, e5, e7] relative to
//     A3 = 220 Hz (`coordExps`, freq.ts);
//   - an Equal note is its MIDI note and nothing else: 12-TET has no vector.
// Both carry `invert`, whether the layout the note came from is inverted. It
// is the one layout property that changes how a pitch maps to a color
// (keycolor.ts: the spine of fifths, or of fourths), so a record with it has
// its color by construction.
//
// Everything a score shows or sounds for a note follows from its record and
// its spelling: frequency (`recordFreq`), nominal MIDI note (`recordMidi`),
// color (`recordKeyColor`, keycolor.ts), comma arrows (`hejiCommasOfRecord`,
// heji.ts). `cellOfRecord` goes the other way: the key of a given layout that
// sounds a record, if it has one.
//
// Pure: no DOM and no state.

import { coordExps, coordToMidi } from './freq.js';
import { layoutOf } from './mapping.js';
import { sameNoteStep, type NoteFrame } from './convert.js';

export type RecordExps = readonly [number, number, number, number];

/** A just note: its vector, and the orientation of the layout it came from. */
export interface JustRecord {
  exps: RecordExps;
  invert: boolean;
}

/** An Equal note: its MIDI note, and the orientation of the layout it came from. */
export interface EqualRecord {
  midi: number;
  invert: boolean;
}

export type NoteRecord = JustRecord | EqualRecord;

export function isEqualRecord(rec: NoteRecord): rec is EqualRecord {
  return (rec as EqualRecord).midi !== undefined;
}

/** The record of cell (q, r) in `frame`. */
export function recordAt(q: number, r: number, frame: NoteFrame): NoteRecord {
  const invert = layoutOf(frame.mapping).invert;
  if (frame.mode === 'E') return { midi: coordToMidi(q, r, frame.mapping), invert };
  return { exps: coordExps(q, r, frame.mode, frame.mapping, frame.anchor, frame.banded), invert };
}

/** Nominal 12-TET MIDI note. Every comma the tunings use vanishes in 12-TET,
 *  so a just vector's is 57 + 12·e2 + 19·e3 + 28·e5 + 34·e7, and it equals the
 *  `coordToMidi` of every cell that sounds the vector
 *  (test/note-record/oracle.mjs). */
export function recordMidi(rec: NoteRecord): number {
  if (isEqualRecord(rec)) return rec.midi;
  const e = rec.exps;
  return 57 + 12 * e[0] + 19 * e[1] + 28 * e[2] + 34 * e[3];
}

const LOG2_3 = Math.log2(3), LOG2_5 = Math.log2(5), LOG2_7 = Math.log2(7);

/** Pitch in octaves above A3 (log2 of the frequency ratio). */
export function recordLog2(rec: NoteRecord): number {
  if (isEqualRecord(rec)) return (rec.midi - 57) / 12;
  const e = rec.exps;
  return e[0] + e[1] * LOG2_3 + e[2] * LOG2_5 + e[3] * LOG2_7;
}

/** Frequency in Hz. */
export function recordFreq(rec: NoteRecord): number {
  if (isEqualRecord(rec)) return 220 * Math.pow(2, (rec.midi - 57) / 12);
  const e = rec.exps;
  return 220 * Math.pow(2, e[0]) * Math.pow(3, e[1]) * Math.pow(5, e[2]) * Math.pow(7, e[3]);
}

/** Whether two records are the same pitch: equal vectors, or equal MIDI
 *  notes. A just record and an Equal record are never the same pitch. */
export function samePitch(a: NoteRecord, b: NoteRecord): boolean {
  const ea = isEqualRecord(a), eb = isEqualRecord(b);
  if (ea || eb) return ea && eb && a.midi === b.midi;
  const x = (a as JustRecord).exps, y = (b as JustRecord).exps;
  return x[0] === y[0] && x[1] === y[1] && x[2] === y[2] && x[3] === y[3];
}

/** Whether a played note is the expected one (Performance mode; Max,
 *  2026-12-03): a just note matches on its vector and its orientation, so the
 *  colors match by construction; an Equal note on its MIDI note alone. */
export function recordsMatch(a: NoteRecord, b: NoteRecord): boolean {
  if (!samePitch(a, b)) return false;
  return isEqualRecord(a) || a.invert === b.invert;
}

/** The pitch as text, without the orientation: "e2,e3,e5,e7" for a just note,
 *  "m" + MIDI note for an Equal one. Equal strings are the same pitch. */
export function pitchKey(rec: NoteRecord): string {
  return isEqualRecord(rec) ? 'm' + rec.midi : rec.exps.join(',');
}

/** The record `pitchKey` wrote, with `invert`; null when the text is neither form. */
export function recordFromKey(key: string, invert: boolean): NoteRecord | null {
  if (/^m-?\d+$/.test(key)) return { midi: +key.slice(1), invert };
  if (!/^-?\d+(,-?\d+){3}$/.test(key)) return null;
  const p = key.split(',').map(Number);
  return { exps: [p[0], p[1], p[2], p[3]], invert };
}

/** `rec` raised by `n` syntonic commas (×81/80 each; negative lowers). Null
 *  for an Equal note, which has no comma. */
export function shiftComma(rec: NoteRecord, n: number): NoteRecord | null {
  if (isEqualRecord(rec)) return null;
  const e = rec.exps;
  return { exps: [e[0] - 4 * n, e[1] + 4 * n, e[2] - n, e[3]], invert: rec.invert };
}

/** `rec` raised by `n` octaves. */
export function shiftOctave(rec: NoteRecord, n: number): NoteRecord {
  if (isEqualRecord(rec)) return { midi: rec.midi + 12 * n, invert: rec.invert };
  const e = rec.exps;
  return { exps: [e[0] + n, e[1], e[2], e[3]], invert: rec.invert };
}

/** Steps between two cells of the hex lattice. Its neighbors are ±(1, 0),
 *  ±(0, 1) and ±(1, −1), in every layout. */
export function hexSteps(dq: number, dr: number): number {
  return (Math.abs(dq) + Math.abs(dr) + Math.abs(dq + dr)) / 2;
}

/* extended Euclid: [g, x, y] with a·x + b·y = g */
function egcd(a: number, b: number): [number, number, number] {
  if (b === 0) return [a, 1, 0];
  const [g, x, y] = egcd(b, a % b);
  return [g, y, x - Math.floor(a / b) * y];
}

/* How far either side of the solved step to look for the exact pitch. The
   estimate lands within half a step's drift of the pitch, and the keys that
   sound one pitch sit together on the line; their spread is widest where the
   drift per step is smallest against the tuning's local swing (Syntonic on a
   twelve-wide band). The oracle checks the result against a search several
   times as wide, from near and far. */
const WINDOW = 64;
/* the baseline the average drift is measured over, and the solve's step cap */
const BASELINE = 96, SOLVES = 12;

/** Every key of `frame` that sounds `rec`, in order along the note's line.
 *  The keys of one MIDI note lie on one line (`sameNoteStep`), along which the
 *  pitch drifts by commas; the place on it is solved from the tuning's drift
 *  and the keys around it are then compared exactly. Empty when the layout has
 *  no key for the pitch: an Equal note in a just layout or the reverse, or a
 *  vector the tuning never reaches. In Equal every key of the MIDI note sounds
 *  it, so the keys returned are the ones nearest (nearQ, nearR). */
export function cellsOfRecord(rec: NoteRecord, frame: NoteFrame, nearQ: number, nearR: number): Array<[number, number]> {
  const equal = frame.mode === 'E';
  if (isEqualRecord(rec) !== equal) return [];
  const { c, s, invert } = layoutOf(frame.mapping), row = s + (invert ? 5 : 7);
  /* one cell of the MIDI note: c·q + row·r = midi − 57 */
  const [g, x, y] = egcd(c, row), m = recordMidi(rec) - 57;
  if (m % g !== 0) return [];
  const q0 = x * (m / g), r0 = y * (m / g);
  const [dq, dr] = sameNoteStep(frame.mapping);
  /* the step nearest (nearQ, nearR), on the plane: the axes are 60° apart, so a
     cell sits at (q + r/2, r·√3/2) */
  const px = nearQ - q0 + (nearR - r0) / 2, py = (nearR - r0) * 0.75, sx = dq + dr / 2, sy = dr * 0.75;
  let k = Math.round((px * sx + py * dr) / (sx * sx + sy * dr));
  const out: Array<[number, number]> = [];
  if (equal) {
    for (let i = k - 3; i <= k + 3; i++) out.push([q0 + i * dq, r0 + i * dr]);
    return out;
  }
  const want = (rec as JustRecord).exps, target = recordLog2(rec);
  const expsAt = (i: number): RecordExps => coordExps(q0 + i * dq, r0 + i * dr, frame.mode, frame.mapping, frame.anchor, frame.banded);
  const log2At = (i: number): number => { const e = expsAt(i); return e[0] + e[1] * LOG2_3 + e[2] * LOG2_5 + e[3] * LOG2_7; };
  /* solve for the step: the drift is steady on average, so each pass moves by what is left over it */
  for (let pass = 0; pass < SOLVES; pass++) {
    const drift = (log2At(k + BASELINE) - log2At(k - BASELINE)) / (2 * BASELINE);
    if (Math.abs(drift) < 1e-12) break;
    const move = Math.round((target - log2At(k)) / drift);
    if (move === 0) break;
    k += move;
  }
  for (let i = k - WINDOW; i <= k + WINDOW; i++) {
    const e = expsAt(i);
    if (e[0] === want[0] && e[1] === want[1] && e[2] === want[2] && e[3] === want[3]) out.push([q0 + i * dq, r0 + i * dr]);
  }
  return out;
}

/** The key of `frame` that sounds `rec`, the one nearest (nearQ, nearR) when
 *  several do (of two equally near, the first along the line); null when the
 *  layout has no key for the pitch. */
export function cellOfRecord(rec: NoteRecord, frame: NoteFrame, nearQ: number, nearR: number): [number, number] | null {
  let best: [number, number] | null = null, bestSteps = Infinity;
  for (const cell of cellsOfRecord(rec, frame, nearQ, nearR)) {
    const steps = hexSteps(cell[0] - nearQ, cell[1] - nearR);
    if (steps < bestSteps) { best = cell; bestSteps = steps; }
  }
  return best;
}
