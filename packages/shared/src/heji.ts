// Pure HEJI (Extended Helmholtz-Ellis JI) glyph + comma math, shared between
// HKL's lattice renderer (src/tuning/heji.ts wraps this) and the shared score
// renderer (src/notation/heji-render.ts, used by both Composer and HKL's live
// staff inset). No runtime state, no DOM, no Web Audio — pure data, per the
// src/shared/ contract.
//
// Two responsibilities:
//   1. hejiCommasFor(mode, q, r, mapping, anchor, banded) — the signed syntonic/septimal
//      comma counts for a lattice cell, derived from coordExps (the one place
//      the per-mode tuning lives).
//   2. hejiChain(accVal, syn5, sept7) — the ordered SMuFL glyph chain that
//      follows the letter: stacked accidentals carrying syntonic-comma arrows,
//      then standalone septimal hooks. This is hejiLabel() steps
//      1-4 with the readability "collapse" step removed (Composer always draws
//      the full chain).
//
// Sign convention (matches src/tuning/heji.ts):
//   syn5 > 0 → cell is BELOW its Pythagorean nominal → down-arrows.
//   syn5 < 0 → up-arrows.
//   sept7 > 0 → down-hooks; sept7 < 0 → up-hooks.

import { coordExps, solveCommas, type TuningMode } from './freq.js';
import type { Mapping } from './mapping.js';
import { isEqualRecord, recordMidi, type NoteRecord } from './record.js';

/* ── glyph tables ──────────────────────────────────────────────────────────
 * Each row indexed by [bare, 1-down, 1-up, 2-down, 2-up]. Column 0 is the
 * standard accidental (U+E260–E26F); columns 1-4 are the "Extended
 * Helmholtz-Ellis accidentals (just intonation)" combined glyphs (U+E2C0–E2FF).
 * Confirmed against w3c/smufl glyphnames.json. */
const CODES_FLAT      = [0xE260, 0xE2C1, 0xE2C6, 0xE2CB, 0xE2D0] as const;
const CODES_NATURAL   = [0xE261, 0xE2C2, 0xE2C7, 0xE2CC, 0xE2D1] as const;
const CODES_SHARP     = [0xE262, 0xE2C3, 0xE2C8, 0xE2CD, 0xE2D2] as const;
const CODES_DBL_SHARP = [0xE263, 0xE2C4, 0xE2C9, 0xE2CE, 0xE2D3] as const;
const CODES_DBL_FLAT  = [0xE264, 0xE2C0, 0xE2C5, 0xE2CA, 0xE2CF] as const;

/* Standalone septimal hooks (no Pythagorean carrier). Banded layouts only
 * produce |sept7| ≤ 1; the unbanded Septimal layout stacks one per band. The
 * two-comma glyphs were confirmed by rendering BravuraText.otf (2026-10-29). */
export const SEPT_DOWN_1 = 0xE2DE; // accidentalLowerOneSeptimalComma
export const SEPT_UP_1   = 0xE2DF; // accidentalRaiseOneSeptimalComma
export const SEPT_DOWN_2 = 0xE2E0; // two septimal commas down
export const SEPT_UP_2   = 0xE2E1; // two septimal commas up

export type HejiGlyphFamily =
  | 'flat' | 'natural' | 'sharp' | 'doubleSharp' | 'doubleFlat' | 'septimal';
type AccKind = Exclude<HejiGlyphFamily, 'septimal'>;

function accTable(kind: AccKind): readonly number[] {
  switch (kind) {
    case 'flat':        return CODES_FLAT;
    case 'natural':     return CODES_NATURAL;
    case 'sharp':       return CODES_SHARP;
    case 'doubleSharp': return CODES_DBL_SHARP;
    case 'doubleFlat':  return CODES_DBL_FLAT;
  }
}

/** Combined-glyph codepoint for an accidental + signed arrow count.
 *  `arrows` positive = down arrows, negative = up arrows; ±2 max per glyph. */
export function combinedCode(kind: AccKind, arrows: number): number {
  const t = accTable(kind);
  if (arrows === 0) return t[0];
  if (arrows === 1) return t[1];
  if (arrows === -1) return t[2];
  if (arrows === 2) return t[3];
  if (arrows === -2) return t[4];
  return t[0];
}

/** A single Bravura glyph in the chain after the letter. `family` carries the
 *  underlying accidental kind (or 'septimal') so renderers can apply per-family
 *  vertical offsets. */
export interface HejiGlyphInfo {
  ch: string;
  family: HejiGlyphFamily;
}

/* ── comma math ─────────────────────────────────────────────────────────── */

export interface HejiCommas {
  syn5: number;
  sept7: number;
}

/** HEJI comma counts for cell (q, r) under `mode` / `anchor` / `banded`.
 *  Every cell's lattice spelling is Pythagorean exactly under mode 'P' with the
 *  same anchor and banding (unbanded, P's +Pythagorean comma per band matches
 *  the 12-fifth respelling), so the arrows and hooks are the syntonic /
 *  septimal commas between the cell's pitch and its 'P' pitch. A schisma
 *  (Schismatic's band stacking) isn't notated — it re-spells, and color
 *  carries it. Equal returns {0, 0}. */
export function hejiCommasFor(mode: TuningMode, q: number, r: number, mapping: Mapping, anchor: number, banded: boolean): HejiCommas {
  if (mode === 'E') return { syn5: 0, sept7: 0 };
  const e = coordExps(q, r, mode, mapping, anchor, banded);
  const p = coordExps(q, r, 'P', mapping, anchor, banded);
  /* every mode's cells differ from 'P' by whole commas, so this always solves */
  const [s, z] = solveCommas(e.map((x, i) => x - p[i]))!;
  return { syn5: 0 - s, sept7: 0 - z };
}

/** HEJI comma counts for a note record (record.ts) spelled `fifth` fifths
 *  from A (`fifthIndex`, notes.ts): the commas between its pitch and the
 *  spelled note's Pythagorean pitch, which is 3^fifth with the octaves that
 *  give it the record's nominal MIDI note. The same counts `hejiCommasFor`
 *  gives the cell the note came from (test/note-record/oracle.mjs). An Equal
 *  note has none; null when the pitch is not whole commas from the spelling. */
export function hejiCommasOfRecord(rec: NoteRecord, fifth: number): HejiCommas | null {
  if (isEqualRecord(rec)) return { syn5: 0, sept7: 0 };
  const e = rec.exps, e2 = (recordMidi(rec) - 57 - 19 * fifth) / 12;
  if (!Number.isInteger(e2)) return null;
  const c = solveCommas([e[0] - e2, e[1] - fifth, e[2], e[3]]);
  return c ? { syn5: 0 - c[0], sept7: 0 - c[1] } : null;
}

/* ── glyph chain ────────────────────────────────────────────────────────── */

/** Build the ordered glyph chain (left to right, as drawn after the letter)
 *  for a conventional alteration `accVal` plus HEJI commas. No collapse — the
 *  full chain is always returned, so this also serves plain accidental stacks
 *  of arbitrary size when syn5 = sept7 = 0.
 *
 *  Rules (HKL design, src/tuning/heji.ts steps 1-4):
 *   1. Stack double accidentals, single accidental prepended if odd:
 *      accVal=+3 → [#, x]; accVal=+4 → [x, x].
 *   2. Distribute syntonic commas across the chain, ≤2 per glyph, balanced
 *      (one pass of singles left-to-right, then a second pass).
 *   3. Overflow spills onto natural-sign carriers (≤2 arrows each).
 *   4. Septimal hooks append at the end, stacked like step 1: a single hook
 *      first if |sept7| is odd, then two-hook glyphs. */
export function hejiChain(accVal: number, syn5: number, sept7: number): HejiGlyphInfo[] {
  type ChainItem = { kind: AccKind; arrows: number };
  const chain: ChainItem[] = [];

  if (accVal !== 0) {
    const n = Math.abs(accVal);
    const isSharp = accVal > 0;
    if (n % 2 === 1) chain.push({ kind: isSharp ? 'sharp' : 'flat', arrows: 0 });
    const doubles = Math.floor(n / 2);
    for (let i = 0; i < doubles; i++) {
      chain.push({ kind: isSharp ? 'doubleSharp' : 'doubleFlat', arrows: 0 });
    }
  }

  const arrowSign = syn5 > 0 ? +1 : -1;
  let remaining = Math.abs(syn5);
  for (let pass = 0; pass < 2 && remaining > 0; pass++) {
    for (let i = 0; i < chain.length && remaining > 0; i++) {
      chain[i].arrows += arrowSign;
      remaining -= 1;
    }
  }
  while (remaining > 0) {
    const here = Math.min(remaining, 2);
    chain.push({ kind: 'natural', arrows: here * arrowSign });
    remaining -= here;
  }

  const glyphs: HejiGlyphInfo[] = chain.map(c => ({
    ch: String.fromCodePoint(combinedCode(c.kind, c.arrows)),
    family: c.kind,
  }));

  const hooks = Math.abs(sept7);
  if (hooks % 2 === 1) glyphs.push({ ch: String.fromCodePoint(sept7 > 0 ? SEPT_DOWN_1 : SEPT_UP_1), family: 'septimal' });
  for (let i = 0; i < Math.floor(hooks / 2); i++) {
    glyphs.push({ ch: String.fromCodePoint(sept7 > 0 ? SEPT_DOWN_2 : SEPT_UP_2), family: 'septimal' });
  }

  return glyphs;
}
