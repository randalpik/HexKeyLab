// The comma adjustment of a single note — a chord-child note or a bare
// `<note>`: its pitch is multiplied by a syntonic comma, 81/80 or 80/81
// (`shiftComma`, @hkl/shared/record.js).
//
// It is an edit of the note's record and of nothing else. The spelling stays
// (letter, accidental, octave); the comma arrow and the color follow from the
// new record, as they do for any note, so the hue moves as it would on the
// lattice. No layout takes part: nothing bounds the shift, and it can make a
// note that no layout has a key for. An Equal note has no comma and is refused.
//
// The MIDI note does not change, so a chord's order (ascending by MIDI) stands.

import type { ComposerModel, Voice } from '../model/index.js';
import type { InputHooks, ChordInternalSel } from '../input.js';
import type { PitchRef } from '@hkl/bridge/protocol.js';
import { shiftComma, isEqualRecord } from '@hkl/shared/record.js';
import { recordInkHex, recordLightHex } from '@hkl/shared/keycolor.js';
import { sanctionedLightForInk } from '@hkl/shared/colors.js';
import { noteRecord, setNoteRecord, PITCH_ATTR } from '@hkl/notation/note-record.js';
import { realTicks } from '../model/ticks.js';

/** Outcome of a comma-adjustment attempt. */
export interface SCResult {
  ok: boolean;
  /** When ok, notes sounding at the (post-shift) chord's start moment across
   *  all voices — for a one-shot playback preview that lets the user hear how
   *  the shift changed the tuning. Empty when !ok. */
  previewNotes: ReadonlyArray<PitchRef>;
  /** When ok, the chord's own sounding duration in ticks (caller multiplies
   *  by tickMs to get a sensible preview event length). */
  previewTicks: number;
}

/** Locate the `<note>` element with `noteId` in `voice`'s flat stream
 *  (whether bare or inside a `<chord>`). Returns null when missing. */
function findNoteById(model: ComposerModel, voice: Voice, noteId: string): Element | null {
  const flat = model.flatChildren(voice);
  for (const el of flat) {
    if (el.localName === 'note' && el.getAttribute('xml:id') === noteId) return el;
    if (el.localName === 'chord') {
      for (const c of Array.from(el.children)) {
        if (c.localName === 'note' && c.getAttribute('xml:id') === noteId) return c;
      }
    }
  }
  return null;
}

/** Find the flat-index of `target` (a top-level element) in `voice`. Returns
 *  -1 when not found. */
function findFlatIdx(model: ComposerModel, voice: Voice, target: Element): number {
  const flat = model.flatChildren(voice);
  for (let i = 0; i < flat.length; i++) {
    if (flat[i] === target) return i;
  }
  return -1;
}

/** Walk every voice's flat content; collect the pitch of any note or chord
 *  whose sounding range [start, start+realTicks) contains `atTick`. This
 *  captures the full vertical slice at `atTick` — notes that begin at that
 *  moment AND notes from earlier in any voice that are still sustaining. */
function gatherSoundingAt(model: ComposerModel, atTick: number): PitchRef[] {
  const out: PitchRef[] = [];
  const EPS = 1e-6;
  const take = (n: Element): void => {
    const pitch = n.getAttribute(PITCH_ATTR);
    if (pitch !== null) out.push({ pitch });
  };
  for (let v = 1; v <= model.totalVoices(); v++) {
    const flat = model.flatChildren(v);
    for (let c = 0; c < flat.length; c++) {
      const elem = flat[c];
      if (elem.localName !== 'note' && elem.localName !== 'chord') continue;
      /* Start of flat[c] = tick at cursor c-1 (cursor c is past flat[c]).
         flat[0] is always the M_1 wrapper (realTicks=0); real notes/chords
         are always at c >= 1. */
      const startTick = c === 0 ? 0 : model.getTickPositionAt(v, c - 1);
      const dur = realTicks(elem);
      if (startTick <= atTick + EPS && atTick + EPS < startTick + dur) {
        if (elem.localName === 'note') take(elem);
        else for (const n of Array.from(elem.children)) if (n.localName === 'note') take(n);
      }
    }
  }
  return out;
}

const FAILED_SC: SCResult = { ok: false, previewNotes: [], previewTicks: 0 };

/** Move the note identified by sel.noteId by one syntonic comma. `dir` is the
 *  pitch direction: +1 (Alt+→) raises the note by a comma (×81/80), −1 (Alt+←)
 *  lowers it (×80/81) (Max, 2026-12-03). While the command was a hop on the
 *  lattice the keys ran the other way, after the axis commas stack along in
 *  Euler · Ptolemaic; a comma on the record has no axis, and in Randal they
 *  stack left to right. Handles both chord-child notes and
 *  bare notes. On success, also collects the post-shift vertical slice (every
 *  note from every voice that's sounding at the element's start tick) for the
 *  caller to feed into a one-shot playback preview. */
export function scTransposeChordNote(
  model: ComposerModel,
  hooks: InputHooks,
  sel: ChordInternalSel,
  dir: 1 | -1,
): SCResult {
  const note = findNoteById(model, sel.voice, sel.noteId);
  if (!note) {
    hooks.setStatus?.('Selected note no longer exists.', 'error');
    return FAILED_SC;
  }
  const rec = noteRecord(note);
  if (!rec) {
    hooks.setStatus?.('Note has no pitch record.', 'error');
    return FAILED_SC;
  }
  const shifted = shiftComma(rec, dir);
  if (isEqualRecord(rec) || !shifted) {
    hooks.setStatus?.('An Equal note has no comma to move by.', 'error');
    return FAILED_SC;
  }
  setNoteRecord(note, shifted);
  /* The baked colors are a cache of the record's (ComposerModel.recolorNotes);
     a notehead that is not a lattice ink keeps its color. */
  const color = note.getAttribute('color');
  if (color !== null && sanctionedLightForInk(color) !== null) {
    note.setAttribute('color', recordInkHex(shifted));
    note.setAttribute('data-light-color', recordLightHex(shifted));
  }

  /* Gather the post-shift vertical slice for an audible preview. Use the
     element's start tick (cursor at flatIdx - 1 == past it). For a bare note
     the element IS the note; for a chord child it's the chord wrapper. */
  const parent = note.parentElement;
  const startElement = parent?.localName === 'chord' ? parent : note;
  const elemIdx = findFlatIdx(model, sel.voice, startElement);
  let startTick = 0;
  if (elemIdx > 0) startTick = model.getTickPositionAt(sel.voice, elemIdx - 1);
  const previewNotes = gatherSoundingAt(model, startTick);
  const previewTicks = realTicks(startElement);
  return { ok: true, previewNotes, previewTicks };
}
