// Note-record oracle (packages/shared/src/record.ts).
//
// Pure Node gate — no dev server, no browser. Imports the REAL @hkl/shared modules through the
// repo's TS loader and checks, on all 48 layouts (the eight presets and every other valid
// (division, shear, invert)), in all eight tunings, banded and unbanded, at anchors 0, 1 and −2:
//   A  nominal MIDI: a cell's record gives its `coordToMidi` (57 + 12·e2 + 19·e3 + 28·e5 + 34·e7
//      for a just note; an Equal note is its MIDI note)
//   B  color is a function of the record: the three color outputs for a record equal the cell's
//      own (keyColorHex, lightSourceHex, inkColorHex), and no two cells anywhere with the same
//      pitch and orientation differ in any of them
//   C  comma arrows: a record and its spelling's place on the line of fifths give the cell's own
//      `hejiCommasFor`
//   F  frequency: a record's is the cell's `freqAt`
//   D  the inverse (`cellOfRecord`): asked near a cell for that cell's record, it returns the
//      cell; asked near the origin, the key a brute-force search of the note's line finds
//      nearest; a key 150 steps down the line is still found; a pitch the layout does not hold
//      gives null (a 5-limit vector in Pythagorean, a just note in Equal, an Equal note in a
//      just layout); in Equal, the nearest key of the MIDI note
//   M  the rules on records: a just note matches on vector and orientation, an Equal note on its
//      MIDI note alone, and the two kinds never match; `pitchKey` round-trips; a comma shift is
//      ×81/80, which in Ptolemaic Euler is the lattice's (−7, +4) hop wherever that hop keeps the
//      note's name; an octave shift is 2/1
// Run: node --import ./test/orchestrator-smoke/register-ts.mjs test/note-record/oracle.mjs

import { allMappings, MAPPINGS, layoutOf } from '../../packages/shared/src/mapping.ts';
import { coordExps, coordToMidi, freqAt, TUNING_MODES } from '../../packages/shared/src/freq.ts';
import { sameNoteStep } from '../../packages/shared/src/convert.ts';
import { noteName, fifthIndex } from '../../packages/shared/src/notes.ts';
import { keyColorHex, lightSourceHex, inkColorHex, recordKeyHex, recordLightHex, recordInkHex } from '../../packages/shared/src/keycolor.ts';
import { hejiCommasFor, hejiCommasOfRecord } from '../../packages/shared/src/heji.ts';
import {
  recordAt, recordMidi, recordFreq, recordsMatch, samePitch, pitchKey, recordFromKey, shiftComma,
  shiftOctave, cellOfRecord, cellsOfRecord, hexSteps, isEqualRecord,
} from '../../packages/shared/src/record.ts';

let checks = 0, fails = 0;
function check(label, got, want) {
  checks++;
  if (got !== want) { fails++; if (fails <= 40) console.log(`FAIL ${label}: got ${got}, want ${want}`); }
}
const JI = TUNING_MODES.filter((m) => m !== 'E');
const ALL = allMappings();
const ANCHORS = [0, 1, -2];
const CELLS = []; for (let q = -18; q <= 18; q++) for (let r = -9; r <= 9; r++) CELLS.push([q, r]);
const k = (e) => e.join(',');
const frames = (L, modes) => {
  const out = [];
  for (const mode of modes) for (const banded of [true, false]) for (const anchor of ANCHORS) out.push({ mode, mapping: L, anchor, banded });
  return out;
};
const tag = (f) => `${f.mapping} ${f.mode} ${f.banded ? 'banded' : 'unbanded'} anchor ${f.anchor}`;

check('48 layouts', ALL.length, 48);

/* A, B, C, F — every cell of every frame */
const colorOfPitch = new Map();
for (const L of ALL) {
  for (const f of frames(L, TUNING_MODES)) {
    let midiOk = true, colorOk = true, oneColor = true, hejiOk = true, freqOk = true;
    for (const [q, r] of CELLS) {
      const rec = recordAt(q, r, f);
      if (recordMidi(rec) !== coordToMidi(q, r, L)) midiOk = false;
      const cell = keyColorHex(q, r, f.mode, L, f.anchor, f.banded) + lightSourceHex(q, r, f.mode, L, f.anchor, f.banded) + inkColorHex(q, r, f.mode, L, f.anchor, f.banded);
      if (recordKeyHex(rec) + recordLightHex(rec) + recordInkHex(rec) !== cell) colorOk = false;
      const key = pitchKey(rec) + (rec.invert ? 'i' : '');
      const seen = colorOfPitch.get(key);
      if (seen === undefined) colorOfPitch.set(key, cell);
      else if (seen !== cell) oneColor = false;
      const want = hejiCommasFor(f.mode, q, r, L, f.anchor, f.banded);
      const got = hejiCommasOfRecord(rec, fifthIndex(noteName(q, r, L, f.anchor, f.banded)));
      if (!got || got.syn5 !== want.syn5 || got.sept7 !== want.sept7) hejiOk = false;
      const hz = freqAt(q, r, f.mode, L, f.anchor, f.banded), mine = recordFreq(rec);
      if (Number.isFinite(hz) && Math.abs(mine / hz - 1) > 1e-9) freqOk = false;
    }
    check(`A ${tag(f)} nominal MIDI from the record`, midiOk, true);
    check(`B ${tag(f)} a record's color is its cell's`, colorOk, true);
    check(`B ${tag(f)} one color per pitch and orientation`, oneColor, true);
    check(`C ${tag(f)} comma arrows from the record and the spelling`, hejiOk, true);
    check(`F ${tag(f)} frequency`, freqOk, true);
  }
}

/* D — the inverse. Presets on every cell; the other 40 layouts on every fourth. */
const lineOf = (q, r, L, reach) => {
  const [dq, dr] = sameNoteStep(L), out = [];
  for (let i = -reach; i <= reach; i++) out.push([q + i * dq, r + i * dr]);
  return out;
};
for (const L of ALL) {
  const preset = MAPPINGS.includes(L);
  const cells = preset ? CELLS : CELLS.filter((_, i) => i % 4 === 0);
  for (const f of frames(L, JI)) {
    let self = true, far = true;
    for (const [q, r] of cells) {
      const rec = recordAt(q, r, f);
      const c = cellOfRecord(rec, f, q, r);
      if (!c || c[0] !== q || c[1] !== r) self = false;
    }
    check(`D ${tag(f)} a cell's record finds the cell`, self, true);
    /* far down the line: found from the origin, and found as itself */
    const [dq, dr] = sameNoteStep(L);
    for (const [q, r] of cells.filter((_, i) => i % 29 === 0)) {
      for (const n of [150, -150]) {
        const fq = q + n * dq, fr = r + n * dr, rec = recordAt(fq, fr, f);
        const c = cellOfRecord(rec, f, 0, 0), own = cellOfRecord(rec, f, fq, fr);
        if (!c || k(coordExps(c[0], c[1], f.mode, L, f.anchor, f.banded)) !== k(rec.exps)) far = false;
        if (!own || own[0] !== fq || own[1] !== fr) far = false;
      }
    }
    check(`D ${tag(f)} keys 150 steps down the line`, far, true);
  }
  /* against a brute-force search of the line, asked from the origin */
  if (preset) {
    for (const f of frames(L, JI).filter((x) => x.anchor !== -2)) {
      let nearest = true;
      for (const [q, r] of CELLS.filter((_, i) => i % 5 === 0)) {
        const rec = recordAt(q, r, f), want = k(rec.exps);
        let best = null, bestSteps = Infinity;
        for (const [cq, cr] of lineOf(q, r, L, 300)) {
          if (k(coordExps(cq, cr, f.mode, L, f.anchor, f.banded)) !== want) continue;
          const steps = hexSteps(cq, cr);
          if (steps < bestSteps) { best = [cq, cr]; bestSteps = steps; }
        }
        const c = cellOfRecord(rec, f, 0, 0);
        if (!c || hexSteps(c[0], c[1]) !== bestSteps) nearest = false;
        /* every key the search finds, the lookup finds too */
        const all = new Set(cellsOfRecord(rec, f, 0, 0).map(k));
        if (!all.has(k(best))) nearest = false;
      }
      check(`D ${tag(f)} the nearest key, against a search of the line`, nearest, true);
    }
  }
  /* Equal: the nearest key of the MIDI note, against every cell of a wide window */
  for (const banded of [true, false]) {
    const f = { mode: 'E', mapping: L, anchor: 0, banded };
    let ok = true;
    for (const [nq, nr] of [[0, 0], [5, -3], [-11, 6]]) {
      for (const midi of [21, 57, 60, 61, 78, 108]) {
        let bestSteps = Infinity;
        for (let q = nq - 40; q <= nq + 40; q++) for (let r = nr - 40; r <= nr + 40; r++) {
          if (coordToMidi(q, r, L) === midi) bestSteps = Math.min(bestSteps, hexSteps(q - nq, r - nr));
        }
        const c = cellOfRecord({ midi, invert: layoutOf(L).invert }, f, nq, nr);
        if (!c || coordToMidi(c[0], c[1], L) !== midi || hexSteps(c[0] - nq, c[1] - nr) !== bestSteps) ok = false;
      }
    }
    check(`D ${L} Equal ${banded ? 'banded' : 'unbanded'} the nearest key of the MIDI note`, ok, true);
    check(`D ${L} Equal ${banded ? 'banded' : 'unbanded'} holds no just note`, cellOfRecord({ exps: [0, 0, 0, 0], invert: false }, f, 0, 0), null);
  }
  for (const mode of JI) {
    const f = { mode, mapping: L, anchor: 0, banded: true };
    check(`D ${L} ${mode} holds no Equal note`, cellOfRecord({ midi: 57, invert: false }, f, 0, 0), null);
  }
  /* Pythagorean holds no 5-limit vector: A3 a syntonic comma low */
  check(`D ${L} Pythagorean holds no 5-limit pitch`, cellOfRecord({ exps: [4, -4, 1, 0], invert: false }, { mode: 'P', mapping: L, anchor: 0, banded: true }, 0, 0), null);
}

/* M — the rules on records */
const A3 = { exps: [0, 0, 0, 0], invert: false };
check('M a just note matches itself', recordsMatch(A3, { exps: [0, 0, 0, 0], invert: false }), true);
check('M a just note of the other orientation does not match', recordsMatch(A3, { exps: [0, 0, 0, 0], invert: true }), false);
check('M … though it is the same pitch', samePitch(A3, { exps: [0, 0, 0, 0], invert: true }), true);
check('M a comma apart does not match', recordsMatch(A3, { exps: [-4, 4, -1, 0], invert: false }), false);
check('M an Equal note matches on its MIDI note alone', recordsMatch({ midi: 57, invert: false }, { midi: 57, invert: true }), true);
check('M Equal notes a semitone apart do not match', recordsMatch({ midi: 57, invert: false }, { midi: 58, invert: false }), false);
check('M a just note never matches an Equal one', recordsMatch(A3, { midi: 57, invert: false }), false);
check('M an Equal note never matches a just one', recordsMatch({ midi: 57, invert: false }, A3), false);
for (const rec of [A3, { exps: [-15, 8, 1, 0], invert: true }, { exps: [6, -2, 0, -1], invert: false }, { midi: 60, invert: false }, { midi: -3, invert: true }]) {
  const back = recordFromKey(pitchKey(rec), rec.invert);
  check(`M pitchKey round-trips ${pitchKey(rec)}`, back !== null && samePitch(back, rec) && back.invert === rec.invert && isEqualRecord(back) === isEqualRecord(rec), true);
}
check('M recordFromKey rejects other text', recordFromKey('0,0,0', false), null);
check('M recordFromKey rejects other text', recordFromKey('m', false), null);
check('M a comma up is ×81/80', Math.abs(recordFreq(shiftComma(A3, 1)) / 220 / (81 / 80) - 1) < 1e-12, true);
check('M a comma down is ×80/81', Math.abs(recordFreq(shiftComma(A3, -1)) / 220 / (80 / 81) - 1) < 1e-12, true);
check('M an Equal note has no comma', shiftComma({ midi: 57, invert: false }, 1), null);
check('M an octave up doubles a just note', recordFreq(shiftOctave(A3, 1)), 440);
check('M an octave up is twelve semitones on an Equal note', shiftOctave({ midi: 57, invert: false }, 1).midi, 69);
{
  /* The comma adjustment this replaces hopped (±7, ∓4) on the lattice. In Ptolemaic Euler that
     hop is a syntonic comma exactly where it keeps the note's name: (+7, −4) lowers by 81/80.
     Where it respells (a third of the cells), it moved the pitch by another interval. */
  const f = { mode: '5', mapping: 'euler', anchor: 0, banded: true };
  let kept = 0, hop = true, other = 0;
  for (const [q, r] of CELLS) {
    const same = noteName(q, r, 'euler', 0, true) === noteName(q + 7, r - 4, 'euler', 0, true);
    const isComma = samePitch(shiftComma(recordAt(q, r, f), -1), recordAt(q + 7, r - 4, f));
    if (same) { kept++; if (!isComma) hop = false; } else if (!isComma) other++;
  }
  check('M Ptolemaic Euler: the (+7, −4) hop that keeps the name is a comma down', hop, true);
  check('M Ptolemaic Euler: cells where the hop keeps the name', kept, 475);
  check('M Ptolemaic Euler: cells where the hop respells and is no comma', other, 228);
}

console.log(`${checks} checks, ${fails} failures`);
process.exit(fails ? 1 : 0);
