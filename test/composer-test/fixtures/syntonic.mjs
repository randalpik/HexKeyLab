// Composer test fixtures — Syntonic / Polysyntonic notes: the home band is the layout's.
// docs/architecture.md → The note record. Fixture spec: { setup?: string, setupKeys?: string[], ...flags };
// ASSERTIONS maps fixture name → [{ name, expr }]. See ../README.md.
//
// In Syntonic a key's pitch depends on the layout's home band, the band of
// HKL's home ref. A note is stored as the pitch it sounded when entered, so the
// home band reaches a score only through that pitch: the same key entered from
// two homes is two different notes, and a key signature, which until
// 2026-12-03 set the home band of the measures it governed, changes no note.
//
// Under Wicki-Hayden the C4 at (12,−3) is home band 2 and the G3 at (6,−2) home
// band 1, so the C4 key sounds a Pythagorean C with the home ref on C4 and a
// comma higher (6/5 above A3) with it on G3. Color is one function of the pitch
// (@hkl/shared/keycolor.js): blue, then pink. Expected values were computed
// from the shared functions.

const WH_HOME_C = `{ mode: 'S', mapping: 'wickiHayden', ref: { q: 12, r: -3 } }`;
const WH_HOME_G = `{ mode: 'S', mapping: 'wickiHayden', ref: { q: 6, r: -2 } }`;
const C4_HOME = { pitch: '5,-3,0,0', ink: '#055ad1', light: '#4C96FF' };  /* Pythagorean C */
const C4_UP1 = { pitch: '1,1,-1,0', ink: '#f90673', light: '#FF4C79' };   /* C·81/80 */

/* Chromatic: B3 at (23,−3) is a BORROWED column (position 3 of band 2, an
   unadjusted copy from band 1), so it carries band 1's offset. Home on C4
   ((24,−3), band 2): one comma down, C's just leading tone. Home on G3
   ((12,−2), band 1): its carried band is home, so it is Pythagorean. */
const CH_HOME_C = `{ mode: 'S', mapping: 'chromatic', ref: { q: 24, r: -3 } }`;
const CH_HOME_G = `{ mode: 'S', mapping: 'chromatic', ref: { q: 12, r: -2 } }`;
const B3_LOW1 = { pitch: '1,-2,1,0', ink: '#055ad1', light: '#4C96FF' };  /* B·80/81 */
const B3_PYTH = { pitch: '-3,2,0,0', ink: '#f90673', light: '#FF4C79' };  /* Pythagorean B */

const HELPERS = `
  window.__synNotes = () => [...m.getDoc().querySelectorAll('note')].map((n) => [n.getAttribute('data-pitch'), n.getAttribute('color'), n.getAttribute('data-light-color')]);
  window.__synAsked = [];
  /* the real note of key (q, r) of a layout */
  const K = (q, r, layout) => ({ ...__key({ q, r }, { banded: true, ...layout }), state: { banded: true, ...layout } });
`;

export const FIXTURES = {
  /* A key-signature edit changes no note: the C4 entered with the home on C4
     keeps its pitch and its color through C → G → C. */
  syn_keysig_leaves_notes: {
    setup: `
      ${HELPERS}
      m.setCursor(0, 1);
      m.insertChordAtCursor({ notes: [K(12, -3, ${WH_HOME_C})], duration: '4', dots: 0 });
      window.__synC = window.__synNotes();
      m.setKeySigAt(0, '1s', 'major');
      window.__synG = window.__synNotes();
      m.setKeySigAt(0, '0', 'major');
      window.__synBack = window.__synNotes();
      r();
    `,
  },
  /* One key, two homes, one score: the C4 key entered with the home on C4 and
     again with it on G3 is two pitches a comma apart, each with its own color. */
  syn_two_homes_one_score: {
    setup: `
      ${HELPERS}
      m.setCursor(0, 1);
      m.insertChordAtCursor({ notes: [K(12, -3, ${WH_HOME_C})], duration: '4', dots: 0 });
      m.insertChordAtCursor({ notes: [K(12, -3, ${WH_HOME_G})], duration: '4', dots: 0 });
      r();
    `,
  },
  /* The HEJI pass reads the comma off the record: C4 a comma up is a natural
     that must still show, as the natural-with-one-up-arrow glyph U+E2C7. */
  syn_heji_arrow_render: {
    setup: `
      ${HELPERS}
      m.setHejiEnabled(true);
      m.setKeySigAt(0, '1s', 'major');
      m.setCursor(0, 1);
      m.insertChordAtCursor({ notes: [K(12, -3, ${WH_HOME_G})], duration: '4', dots: 0 });
    `,
  },
  /* Chromatic: a borrowed column is the pitch its home gave it like any other
     key (home C: lowered; home G: Pythagorean), colors following. */
  syn_chromatic_borrowed_two_homes: {
    setup: `
      ${HELPERS}
      m.setCursor(0, 1);
      m.insertChordAtCursor({ notes: [K(23, -3, ${CH_HOME_C})], duration: '4', dots: 0 });
      m.insertChordAtCursor({ notes: [K(23, -3, ${CH_HOME_G})], duration: '4', dots: 0 });
      r();
    `,
  },
  /* Chromatic, home C: the borrowed B3 is one comma down — a natural that must
     show its arrow: natural-with-one-down-arrow U+E2C2. */
  syn_chromatic_borrowed_heji: {
    setup: `
      ${HELPERS}
      m.setHejiEnabled(true);
      m.setCursor(0, 1);
      m.insertChordAtCursor({ notes: [K(23, -3, ${CH_HOME_C})], duration: '4', dots: 0 });
    `,
  },
  /* The C4 entered with the home on C4 has no comma: no accidental drawn. */
  syn_heji_home_plain: {
    setup: `
      ${HELPERS}
      m.setHejiEnabled(true);
      m.setCursor(0, 1);
      m.insertChordAtCursor({ notes: [K(12, -3, ${WH_HOME_C})], duration: '4', dots: 0 });
    `,
  },
  /* Entry from a home the score's key does not suggest: HKL is Syntonic ·
     Wicki-Hayden with its home ref on G3 while the score is in C major. The
     held C4 goes straight in, as the pitch it sounds, with that layout as its
     state. Until 2026-12-03 this asked first, naming both home bands. */
  syn_entry_any_home: {
    setup: `
      ${HELPERS}
      window.__bridgeMock.setLayout(${WH_HOME_G});
      window.__bridgeMock.sendHeldKeys([{ q: 12, r: -3 }]);
      window.__synOrigConfirm = window.confirm;
      window.confirm = (msg) => { window.__synAsked.push(msg); return false; };
      m.setCursor(0, 1);
    `,
    setupKeys: ['5'],
  },
};

const expect = (got, want) => (JSON.stringify(got) === JSON.stringify(want)
  ? { ok: true } : { ok: false, detail: 'got ' + JSON.stringify(got) + ' want ' + JSON.stringify(want) });

const accidGlyphs = `[...document.querySelectorAll('g.note g.accid text')].map((t) => t.textContent.codePointAt(0).toString(16))`;
const row = (c) => [c.pitch, c.ink, c.light];

export const ASSERTIONS = {
  syn_keysig_leaves_notes: [
    { name: 'key C: the Pythagorean C4, blue',
      expr: `(${expect.toString()})(window.__synC, ${JSON.stringify([row(C4_HOME)])})` },
    { name: 'key G: the same pitch and colors',
      expr: `(${expect.toString()})(window.__synG, ${JSON.stringify([row(C4_HOME)])})` },
    { name: 'back to C: the same again',
      expr: `(${expect.toString()})(window.__synBack, ${JSON.stringify([row(C4_HOME)])})` },
    { name: 'nothing anchors a note: no data-anchor in the document or in a render',
      expr: `(() => { const m = window.__hkl_composer.model;
        return (${expect.toString()})([m.getDoc().querySelectorAll('[data-anchor]').length, m.serialize({ hejiEnabled: true }).includes('data-anchor')], [0, false]); })()` },
  ],
  syn_two_homes_one_score: [
    { name: 'home C: Pythagorean C4, blue; home G: a comma higher, pink',
      expr: `(${expect.toString()})(window.__synNotes(), ${JSON.stringify([row(C4_HOME), row(C4_UP1)])})` },
    { name: 'both are spelled C4',
      expr: `(${expect.toString()})([...window.__hkl_composer.model.getDoc().querySelectorAll('note')].map((n) => n.getAttribute('pname') + n.getAttribute('oct') + '|' + n.getAttribute('data-fifth')), ['c4|-3', 'c4|-3'])` },
  ],
  syn_heji_arrow_render: [
    { name: 'C4 one comma up → natural + one up-arrow U+E2C7',
      expr: `(${expect.toString()})(${accidGlyphs}, ['e2c7'])` },
  ],
  syn_chromatic_borrowed_two_homes: [
    { name: 'home C: B3 one comma down, blue; home G: Pythagorean, pink',
      expr: `(${expect.toString()})(window.__synNotes(), ${JSON.stringify([row(B3_LOW1), row(B3_PYTH)])})` },
  ],
  syn_chromatic_borrowed_heji: [
    { name: 'borrowed B3 one comma down → natural + one down-arrow U+E2C2',
      expr: `(${expect.toString()})(${accidGlyphs}, ['e2c2'])` },
  ],
  syn_heji_home_plain: [
    { name: 'C4 with no comma → no accidental drawn',
      expr: `(${expect.toString()})(${accidGlyphs}, [])` },
  ],
  syn_entry_any_home: [
    { name: 'no prompt',
      expr: `(() => { const a = window.__synAsked ?? []; window.confirm = window.__synOrigConfirm ?? window.confirm;
        return (${expect.toString()})(a, []); })()` },
    { name: 'the held C4 is stored as the pitch it sounds from that home, pink',
      expr: `(${expect.toString()})(window.__synNotes(), ${JSON.stringify([row(C4_UP1)])})` },
    { name: 'with HKL\'s layout as its state',
      expr: `(() => { const doc = window.__hkl_composer.model.getDoc();
        const rows = [...doc.getElementsByTagNameNS('https://hexkeylab.com/ns/mei', 'layout')].map((x) => ['mode', 'mapping', 'banded', 'ref'].map((f) => x.getAttribute(f)).join('|'));
        return (${expect.toString()})(rows, ['S|wickiHayden|true|6,-2']); })()` },
  ],
};
