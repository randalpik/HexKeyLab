// Composer test fixtures — the note record: a score holds notes from any layout.
// docs/architecture.md → The note record; docs/architecture/composer.md.
// Fixture spec: { setup?: string, setupKeys?: string[], ...flags };
// ASSERTIONS maps fixture name → [{ name, expr }]. See ../README.md.
//
// A stored note is its pitch (`data-pitch`), the orientation of the layout it
// came from (`data-inv`), its spelling's place on the line of fifths
// (`data-fifth`) and the layout state it was entered in (`data-layout`, a row
// of the header's <hkl:layouts>). No note holds a lattice cell, and a score
// has no tuning or mapping of its own.
//
// Expected pitches, inks and cells were computed from the shared functions
// (@hkl/shared/record.js, keycolor.js). A pitch is "e2,e3,e5,e7" from A3:
// "0,0,0,0" is A3, "-2,0,1,0" the C#4 a 5:4 above it, "-1,1,0,0" the E4 a 3:2
// above it.

/* In-page helpers: each note as "pitch[i]:pname/accid/oct", each note's layout
   state as "mode|mapping|banded|alignment|ref" (null when it has none), and
   the header table's rows the same way. */
const HELPERS = `
  const HKL_NS = 'https://hexkeylab.com/ns/mei';
  const rowText = (row) => ['mode', 'mapping', 'banded', 'alignment', 'ref'].map((f) => row.getAttribute(f) ?? '').join('|');
  window.__recRows = () => [...m.getDoc().getElementsByTagNameNS(HKL_NS, 'layout')].map(rowText);
  window.__recNotes = () => [...m.getDoc().querySelectorAll('note')].map((n) =>
    n.getAttribute('data-pitch') + (n.getAttribute('data-inv') === '1' ? 'i' : '') + ':' + n.getAttribute('pname')
    + '/' + (n.getAttribute('accid') ?? '') + '/' + n.getAttribute('oct'));
  window.__recStates = () => [...m.getDoc().querySelectorAll('note')].map((n) => {
    const id = n.getAttribute('data-layout');
    const row = id === null ? null : [...m.getDoc().getElementsByTagNameNS(HKL_NS, 'layout')].find((x) => x.getAttribute('id') === id);
    return row ? rowText(row) : null;
  });
  window.__recInks = () => [...m.getDoc().querySelectorAll('note')].map((n) => [n.getAttribute('color'), n.getAttribute('data-light-color')]);
  /* the real note of key (q, r) of a layout, carrying that layout as its state */
  const K = (q, r, layout) => ({ ...__key({ q, r }, { mode: '5', mapping: 'euler', banded: true, ...layout }), state: { mode: '5', mapping: 'euler', banded: true, ...layout } });
  window.__recAsked = [];
`;

const WH_LEFT = `{ mode: '5', mapping: 'wickiHayden', banded: true, alignment: 'left', ref: { q: 2, r: 0 } }`;

/* A legacy score: notes as cells of one layout pinned in the header, anchored
   per measure by the key signature. Built from a current document by putting
   the old attributes back, then loaded. Three whole notes: C4 at Wicki-Hayden
   (12,−3) in C major and again in G major, and an E4 that has no cell (an
   import's note). */
const LEGACY = (layoutReqAttrs) => `
  ${HELPERS}
  m.setCursor(0, 1);
  for (let i = 0; i < 3; i++) {
    if (i) { m.appendMeasure(); m.setCursor(m.getMeasureStartCursor(1, i), 1); }
    if (!m.insertChordAtCursor({ notes: [__key({ q: 0, r: 0, pname: i === 2 ? 'e' : 'c', accid: '', oct: 4, midi: 60, colorHex: '#9405d1', lightColorHex: '#C94CFF', velocity: 80 })], duration: '1', dots: 0 })) throw new Error('legacy fixture: note ' + i + ' was not inserted');
  }
  m.setKeySigAt(1, '1s', 'major');
  m.setKeySigAt(2, '0', 'major');
  const doc = m.getDoc();
  const notes = [...doc.querySelectorAll('note')];
  notes.forEach((n, i) => {
    for (const a of ['data-pitch', 'data-inv', 'data-fifth', 'data-layout']) n.removeAttribute(a);
    if (i < 2) { n.setAttribute('data-q', '12'); n.setAttribute('data-r', '-3'); }
  });
  notes[0].setAttribute('data-hkl-trill-q', '14');
  notes[0].setAttribute('data-hkl-trill-r', '-3');
  for (const t of [...doc.getElementsByTagNameNS(HKL_NS, 'layouts')]) t.remove();
  ${layoutReqAttrs === null ? '' : `
  const cfg = doc.getElementsByTagNameNS(HKL_NS, 'config')[0];
  const lr = doc.createElementNS(HKL_NS, 'hkl:layoutReq');
  for (const [k, v] of ${JSON.stringify(Object.entries(layoutReqAttrs))}) lr.setAttribute(k, v);
  cfg.appendChild(lr);`}
  window.__recLegacyText = new XMLSerializer().serializeToString(doc);
  m.replaceDocument(window.__recLegacyText);
  r();
`;

export const FIXTURES = {
  /* Entry stamps the layout: HKL in Ptolemaic · Wicki-Hayden, aligned left,
     home ref (2,0), holding a copy-column B3 at (1,0) and C#4 at (2,0). The
     notes are stored as their pitches with HKL's spelling, each naming the row
     of that layout state. Nothing asks about the layout: a score takes notes
     from any. */
  rec_entry_stamps_layout: {
    setup: `
      ${HELPERS}
      window.__bridgeMock.setLayout(${WH_LEFT});
      window.__bridgeMock.sendHeldKeys([{ q: 1, r: 0 }, { q: 2, r: 0 }]);
      window.__recOrigConfirm = window.confirm;
      window.confirm = (msg) => { window.__recAsked.push(msg); return false; };
      m.setCursor(0, 1);
    `,
    setupKeys: ['5'],
  },
  /* One score, four layouts: A3 from the default layout, the same E4 from
     Janko (3,1) and from a layout-builder custom layout "6:-2" (−2,1), and C#4
     from Randal (1,0), an inverted layout. Each note is its pitch, the Randal
     one marked inverted, and each names its own layout's row. Saving and
     loading keeps all of it. */
  rec_four_layouts_one_score: {
    setup: `
      ${HELPERS}
      m.setCursor(0, 1);
      for (const n of [K(0, 0, {}), K(3, 1, { mapping: 'janko' }), K(-2, 1, { mapping: '6:-2' }), K(1, 0, { mapping: 'randal' })])
        m.insertChordAtCursor({ notes: [n], duration: '4', dots: 0 });
      window.__recLive = [window.__recNotes(), window.__recStates()];
      m.replaceDocument(m.serialize());
      window.__recLoaded = [window.__recNotes(), window.__recStates()];
      r();
    `,
  },
  /* The table keeps a row while the live document might need it again (an undo
     brings a note back), and a saved file holds only the rows its notes name. */
  rec_saved_table_pruned: {
    setup: `
      ${HELPERS}
      m.setCursor(0, 1);
      m.insertChordAtCursor({ notes: [K(0, 0, {})], duration: '4', dots: 0 });
      const id = m.insertChordAtCursor({ notes: [K(3, 1, { mapping: 'janko' })], duration: '4', dots: 0 });
      const note = m.getDoc().querySelector('note[data-layout="2"]');
      note.removeAttribute('data-layout');
      window.__recLiveRows = window.__recRows();
      window.__recSavedRows = [...new DOMParser().parseFromString(m.serialize(), 'application/xml').getElementsByTagNameNS(HKL_NS, 'layout')].map(rowText);
      r();
    `,
  },
  /* The comma adjustment is a literal syntonic comma on the note's factors:
     Alt+→ raises A3 by 81/80 (the pitch the default layout holds at (−7, 4)).
     The keys name the pitch direction (Max, 2026-12-03); until then each kept
     the way its lattice hop had moved a note in an Euler · Ptolemaic score.
     The spelling and the layout state stay, and the ink follows the pitch
     (purple → orange). */
  rec_comma_shift_up: {
    setup: `
      ${HELPERS}
      m.setCursor(0, 1);
      m.insertChordAtCursor({ notes: [K(0, 0, { mapping: 'janko' })], duration: '4', dots: 0 });
    `,
    setupKeys: [{ key: 'ArrowRight', alt: true }],
  },
  /* Alt+← lowers it by 81/80 ((7, −4) in the default layout; purple → teal). */
  rec_comma_shift_down: {
    setup: `
      ${HELPERS}
      m.setCursor(0, 1);
      m.insertChordAtCursor({ notes: [K(0, 0, { mapping: 'janko' })], duration: '4', dots: 0 });
    `,
    setupKeys: [{ key: 'ArrowLeft', alt: true }],
  },
  /* An Equal note has no comma to move by: the adjustment leaves it alone. */
  rec_comma_shift_equal_refused: {
    setup: `
      ${HELPERS}
      m.setCursor(0, 1);
      m.insertChordAtCursor({ notes: [K(0, 0, { mode: 'E' })], duration: '4', dots: 0 });
    `,
    setupKeys: [{ key: 'ArrowLeft', alt: true }],
  },
  /* A notehead's colors are a cache of its record's color, in whatever layout
     the note came from. Four notes from Randal (inverted) in Schismatic, A3
     C#4 and the same pair one band up, all baked purple: recoloring gives the
     fourths spine's hues (the band above is 2:1 × a schisma, 3 steps of its
     five: spring green and dandelion). A note whose color is not a lattice ink
     (an import's black) is left alone. */
  rec_recolor_inverted_schismatic: {
    setup: `
      ${HELPERS}
      const V = { mode: 'V', mapping: 'randal' };
      m.setCursor(0, 1);
      for (const q of [0, 1, 3, 4]) m.insertChordAtCursor({ notes: [{ ...K(q, 0, V), colorHex: '#9405d1', lightColorHex: '#C94CFF' }], duration: '4', dots: 0 });
      m.appendMeasure();
      m.setCursor(m.getMeasureStartCursor(1, 1), 1);
      m.insertChordAtCursor({ notes: [{ ...K(3, 0, V), colorHex: '#000000', lightColorHex: '#C94CFF' }], duration: '4', dots: 0 });
      window.__recBefore = window.__recInks();
      m.recolorNotes();
      window.__recAfter = window.__recInks();
      r();
    `,
  },
  /* Loading a document refreshes the cache (replaceDocument → recolorNotes), so
     a file written under an earlier color rule opens in the current one. Equal
     A3 A4 A5 A6 baked as the pre-2026-11-10 three-hue octave cycle (purple,
     pink, blue): they load as the fifths cycle by MIDI octave (purple, pink,
     orange), and the A6, black, keeps its color. */
  rec_load_recolors_stale: {
    setup: `
      ${HELPERS}
      const E = { mode: 'E' };
      const stale = [['#9405d1', '#C94CFF'], ['#f90673', '#FF4C79'], ['#055ad1', '#4C96FF'], ['#000000', '#C94CFF']];
      m.setCursor(0, 1);
      [0, 3, 6, 9].forEach((q, i) => m.insertChordAtCursor({ notes: [{ ...K(q, 0, E), colorHex: stale[i][0], lightColorHex: stale[i][1] }], duration: '4', dots: 0 }));
      window.__recBefore = window.__recInks();
      m.replaceDocument(m.serialize());
      window.__recAfter = window.__recInks();
      window.__recPitches = window.__recNotes();
      r();
    `,
  },
  /* A legacy score in Syntonic · Wicki-Hayden: each cell becomes the pitch it
     sounded, with the home band its measure's key gave it. C4 at (12,−3) is
     Pythagorean in C major (home band 2) and a comma higher in G major (home
     band 1); the colors follow. The layout state is the file's layout with the
     ref at the key's tonic. The note with no cell becomes an Equal note from
     its spelling, with no layout state. A collapsed trill's other note is kept
     as a pitch. The cells and the header block are gone. */
  rec_legacy_migration_syntonic: {
    setup: LEGACY({ tuningMode: 'S', mapping: 'wickiHayden' }),
  },
  /* A legacy score with no header block was Ptolemaic · Euler, banded. */
  rec_legacy_migration_default: {
    setup: LEGACY(null),
  },
  /* A copied fragment carries the layout states its notes name, and a paste
     interns them in the destination: two notes from two layouts copied out of
     one score and pasted into a fresh one keep their pitches and their
     states. (The paste itself is in the assertion: it needs the clipboard
     text.) */
  rec_clipboard_carries_states: {
    setup: `
      ${HELPERS}
      m.setCursor(0, 1);
      for (let i = 0; i < 2; i++) {
        m.insertChordAtCursor({ notes: [K(0, 0, {})], duration: '4', dots: 0 });
        m.insertChordAtCursor({ notes: [K(3, 1, { mapping: 'janko', alignment: 'right', ref: { q: 3, r: 1 } })], duration: '4', dots: 0 });
      }
      m.appendMeasure();
      m.setCursor(1, 1);
      r();
    `,
    setupKeys: [{ key: 'ArrowDown', shift: true }, { key: 'c', ctrl: true }],
  },
  /* Setup has no Tuning and no Mapping: a score has neither. */
  rec_setup_has_no_layout_fields: {
    setup: `
      document.getElementById('btnSetup').click();
      window.__recSetupIds = [...document.querySelectorAll('#setupForm select, #setupForm input')].map((e) => e.id);
    `,
  },
  /* Sync automatically: when HKL connects to a Composer that has a score open,
     Composer sends the layout state of the score's first note, the note in the
     lowest voice at the first moment that has any note. Voice 1 starts with a
     rest, so that is voice 2's note. */
  sync_load_first_note_layout: {
    setup: `
      ${HELPERS}
      m.setVoice(1); m.setCursor(0, 1);
      m.insertRestAtCursor({ duration: '4', dots: 0 });
      m.insertChordAtCursor({ notes: [K(0, 0, {})], duration: '4', dots: 0 });
      m.setVoice(2); m.setCursor(0, 2);
      m.insertChordAtCursor({ notes: [K(1, 0, { mapping: 'randal', alignment: 'left', ref: { q: 1, r: 0 } })], duration: '4', dots: 0 });
      m.setVoice(1); m.setCursor(0, 1);
      r();
      window.__bridgeMock.reset();
      window.__bridgeMock.sendHklHello();
    `,
  },
  /* When both voices have a note at that moment, it is voice 1's. */
  sync_load_lowest_voice: {
    setup: `
      ${HELPERS}
      m.setVoice(1); m.setCursor(0, 1);
      m.insertChordAtCursor({ notes: [K(0, 0, { mode: 'P' })], duration: '4', dots: 0 });
      m.setVoice(2); m.setCursor(0, 2);
      m.insertChordAtCursor({ notes: [K(1, 0, { mapping: 'randal' })], duration: '4', dots: 0 });
      m.setVoice(1); m.setCursor(0, 1);
      r();
      window.__bridgeMock.reset();
      window.__bridgeMock.sendHklHello();
    `,
  },
  /* A first note with no layout state (an import's) sends nothing on load. */
  sync_load_no_state_silent: {
    setup: `
      ${HELPERS}
      m.setCursor(0, 1);
      const n = K(0, 0, {}); delete n.state;
      m.insertChordAtCursor({ notes: [n], duration: '4', dots: 0 });
      r();
      window.__bridgeMock.reset();
      window.__bridgeMock.sendHklHello();
    `,
  },
  /* Sync layout: HKL asks, and Composer answers with the state of the note
     nearest the cursor: the note before it in the cursor's voice. The cursor
     sits after the second of three notes from three layouts. */
  sync_cursor_layout_prior_note: {
    setup: `
      ${HELPERS}
      window.__bridgeMock.sendHklHello();
      m.setCursor(0, 1);
      m.insertChordAtCursor({ notes: [K(0, 0, {})], duration: '4', dots: 0 });
      m.insertChordAtCursor({ notes: [K(3, 1, { mode: 'S', mapping: 'janko', banded: false, alignment: 'right', ref: { q: 3, r: 1 } })], duration: '4', dots: 0 });
      const at = m.getCursor(1);
      m.insertChordAtCursor({ notes: [K(1, 0, { mapping: 'randal' })], duration: '4', dots: 0 });
      m.setCursor(at, 1);
      r();
    `,
  },
  /* With no note before the cursor, the first one after it. */
  sync_cursor_layout_next_note: {
    setup: `
      ${HELPERS}
      window.__bridgeMock.sendHklHello();
      m.setCursor(0, 1);
      m.insertRestAtCursor({ duration: '4', dots: 0 });
      m.insertChordAtCursor({ notes: [K(1, 0, { mapping: 'randal' })], duration: '4', dots: 0 });
      m.setCursor(0, 1);
      r();
    `,
  },
  /* A note with no layout state answers with none (HKL then changes nothing),
     and so does a voice with no notes. */
  sync_cursor_layout_none: {
    setup: `
      ${HELPERS}
      window.__bridgeMock.sendHklHello();
      m.setCursor(0, 1);
      const n = K(0, 0, {}); delete n.state;
      m.insertChordAtCursor({ notes: [n], duration: '4', dots: 0 });
      r();
    `,
  },
};

const expect = (got, want) => (JSON.stringify(got) === JSON.stringify(want)
  ? { ok: true } : { ok: false, detail: 'got ' + JSON.stringify(got) + ' want ' + JSON.stringify(want) });

/* Wait for the bridge (a BroadcastChannel delivers on a later task), then
   return the score-layout messages Composer sent. */
const SCORE_LAYOUTS = `
  await new Promise((res) => setTimeout(res, 60));
  const sent = window.__bridgeMock.captured().filter((c) => c.type === 'score-layout').map((c) => ({ reason: c.reason, layout: c.layout }));
`;
const ASK_SYNC = `
  window.__bridgeMock.reset();
  window.__bridgeMock.sendRequestCursorLayout();
  ${SCORE_LAYOUTS}
`;

const LEGACY_GONE = { name: 'no cell and no header block is left, in the document or in a save',
  expr: `(() => {
    const m = window.__hkl_composer.model, text = m.serialize();
    const left = ['data-q', 'data-r', 'data-hkl-trill-q', 'data-hkl-trill-r', 'layoutReq'].filter((s) => text.includes(s));
    const live = m.getDoc().querySelectorAll('[data-q], [data-r]').length;
    return (${expect.toString()})([left, live], [[], 0]);
  })()` };

export const ASSERTIONS = {
  rec_entry_stamps_layout: [
    { name: 'the notes are their pitches, with HKL\'s spelling',
      expr: `(() => { window.confirm = window.__recOrigConfirm ?? window.confirm;
        return (${expect.toString()})(window.__recNotes(), ['-3,2,0,0:b//3', '-2,0,1,0:c/s/4']); })()` },
    { name: 'each names the row of the layout it was entered in',
      expr: `(${expect.toString()})(window.__recStates(), ['5|wickiHayden|true|left|2,0', '5|wickiHayden|true|left|2,0'])` },
    { name: 'the table has that one row',
      expr: `(${expect.toString()})(window.__recRows(), ['5|wickiHayden|true|left|2,0'])` },
    { name: 'nothing asked about the layout',
      expr: `(${expect.toString()})(window.__recAsked, [])` },
    { name: 'no note holds a cell',
      expr: `(${expect.toString()})(window.__hkl_composer.model.getDoc().querySelectorAll('[data-q], [data-r]').length, 0)` },
  ],
  rec_four_layouts_one_score: [
    { name: 'each note is its pitch; the two E4s are one pitch; the Randal note is marked inverted',
      expr: `(${expect.toString()})(window.__recLive[0], ['0,0,0,0:a//3', '-1,1,0,0:e//4', '-1,1,0,0:e//4', '-2,0,1,0i:c/s/4'])` },
    { name: 'each names its own layout\'s row',
      expr: `(${expect.toString()})(window.__recLive[1], ['5|euler|true||', '5|janko|true||', '5|6:-2|true||', '5|randal|true||'])` },
    { name: 'a save and a load keep the notes and their states',
      expr: `(${expect.toString()})(window.__recLoaded, window.__recLive)` },
  ],
  rec_saved_table_pruned: [
    { name: 'the live document keeps the row no note names',
      expr: `(${expect.toString()})(window.__recLiveRows, ['5|euler|true||', '5|janko|true||'])` },
    { name: 'the saved file holds only the row in use',
      expr: `(${expect.toString()})(window.__recSavedRows, ['5|euler|true||'])` },
  ],
  rec_comma_shift_up: [
    { name: 'A3 × 81/80, still spelled A3',
      expr: `(${expect.toString()})(window.__recNotes(), ['-4,4,-1,0:a//3'])` },
    { name: 'that is the pitch the default layout holds at (−7, 4)',
      expr: `(${expect.toString()})(__cell(window.__hkl_composer.model.getDoc().querySelector('note')), { q: -7, r: 4 })` },
    { name: 'the ink follows the pitch: orange',
      expr: `(${expect.toString()})(window.__recInks(), [['#eb6200', '#FF884C']])` },
    { name: 'the layout state is unchanged',
      expr: `(${expect.toString()})(window.__recStates(), ['5|janko|true||'])` },
  ],
  rec_comma_shift_down: [
    { name: 'A3 × 80/81, still spelled A3',
      expr: `(${expect.toString()})(window.__recNotes(), ['4,-4,1,0:a//3'])` },
    { name: 'that is the pitch the default layout holds at (7, −4)',
      expr: `(${expect.toString()})(__cell(window.__hkl_composer.model.getDoc().querySelector('note')), { q: 7, r: -4 })` },
    { name: 'the ink follows the pitch: teal',
      expr: `(${expect.toString()})(window.__recInks(), [['#05c7c0', '#4CFFBA']])` },
  ],
  rec_comma_shift_equal_refused: [
    { name: 'the Equal A3 is unchanged',
      expr: `(${expect.toString()})([window.__recNotes(), window.__recInks()], [['m57:a//3'], [['#9405d1', '#C94CFF']]])` },
  ],
  rec_recolor_inverted_schismatic: [
    { name: 'before: all baked purple, the last black',
      expr: `(${expect.toString()})(window.__recBefore.map((c) => c[0]), ['#9405d1', '#9405d1', '#9405d1', '#9405d1', '#000000'])` },
    { name: 'recolored from the records: purple, blue, spring green, dandelion; the black note left alone',
      expr: `(${expect.toString()})(window.__recAfter, [['#9405d1', '#C94CFF'], ['#055ad1', '#4C96FF'], ['#38bd47', '#52FF71'], ['#cc7c0a', '#FFD34C'], ['#000000', '#C94CFF']])` },
  ],
  rec_load_recolors_stale: [
    { name: 'the notes are Equal notes',
      expr: `(${expect.toString()})(window.__recPitches, ['m57:a//3', 'm69:a//4', 'm81:a//5', 'm93:a//6'])` },
    { name: 'before the load they hold the stale colors (A5 blue)',
      expr: `(${expect.toString()})(window.__recBefore, [['#9405d1', '#C94CFF'], ['#f90673', '#FF4C79'], ['#055ad1', '#4C96FF'], ['#000000', '#C94CFF']])` },
    { name: 'loading recolors the lattice inks (A5 orange) and leaves the black note alone',
      expr: `(${expect.toString()})(window.__recAfter, [['#9405d1', '#C94CFF'], ['#f90673', '#FF4C79'], ['#eb6200', '#FF884C'], ['#000000', '#C94CFF']])` },
  ],
  rec_legacy_migration_syntonic: [
    { name: 'C4 is Pythagorean in C major and a comma higher in G major; the cell-less E4 is an Equal note',
      expr: `(${expect.toString()})(window.__recNotes(), ['5,-3,0,0:c//4', '1,1,-1,0:c//4', 'm64:e//4'])` },
    { name: 'the spellings are on the line of fifths (C = −3, E = 1)',
      expr: `(${expect.toString()})([...window.__hkl_composer.model.getDoc().querySelectorAll('note')].map((n) => n.getAttribute('data-fifth')), ['-3', '-3', '1'])` },
    { name: 'each state is the file\'s layout with the ref at its measure\'s tonic; the Equal note has none',
      expr: `(${expect.toString()})(window.__recStates(), ['S|wickiHayden|true||12,-3', 'S|wickiHayden|true||6,-2', null])` },
    { name: 'the colors follow the pitches: blue, pink, and the Equal E4 pink',
      expr: `(${expect.toString()})(window.__recInks(), [['#055ad1', '#4C96FF'], ['#f90673', '#FF4C79'], ['#f90673', '#FF4C79']])` },
    { name: 'the trill\'s other note is kept as a pitch',
      expr: `(${expect.toString()})(window.__hkl_composer.model.getDoc().querySelector('note').getAttribute('data-hkl-trill-pitch'), '-1,1,0,0')` },
    LEGACY_GONE,
  ],
  rec_legacy_migration_default: [
    { name: 'the cells are read as Ptolemaic · Euler: (12,−3) is the Pythagorean C6, in both keys',
      expr: `(${expect.toString()})(window.__recNotes().slice(0, 2).map((x) => x.split(':')[0]), ['7,-3,0,0', '7,-3,0,0'])` },
    { name: 'each state is Ptolemaic · Euler with the ref at its measure\'s tonic',
      expr: `(${expect.toString()})(window.__recStates(), ['5|euler|true||6,-3', '5|euler|true||3,-2', null])` },
    LEGACY_GONE,
  ],
  rec_clipboard_carries_states: [
    { name: 'pasted into a fresh score: the same pitches, each with its layout state',
      expr: `(async () => {
        const m = window.__hkl_composer.model;
        const dt = new DataTransfer();
        document.dispatchEvent(new ClipboardEvent('copy', { clipboardData: dt, bubbles: true, cancelable: true }));
        const text = dt.getData('text/plain');
        if (!text.includes('kind="measure"')) return { ok: false, detail: 'copy produced: ' + text.slice(0, 160) };
        if (text.includes('data-q')) return { ok: false, detail: 'the clipboard text holds a cell' };
        window.__recClipText = text;
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        m.replaceDocument(new m.constructor().serialize());
        if (window.__recRows().length !== 0) return { ok: false, detail: 'the fresh score already has rows: ' + JSON.stringify(window.__recRows()) };
        m.setCursor(0, 1);
        const dt2 = new DataTransfer();
        dt2.setData('text/plain', text);
        document.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt2, bubbles: true, cancelable: true }));
        await new Promise((res) => setTimeout(res, 50));
        return (${expect.toString()})([window.__recNotes(), window.__recStates(), window.__recRows()], [
          ['0,0,0,0:a//3', '-1,1,0,0:e//4', '0,0,0,0:a//3', '-1,1,0,0:e//4'],
          ['5|euler|true||', '5|janko|true|right|3,1', '5|euler|true||', '5|janko|true|right|3,1'],
          ['5|euler|true||', '5|janko|true|right|3,1'],
        ]);
      })()` },
    { name: 'clipboard text whose notes are cells is not pasted',
      expr: `(async () => {
        const m = window.__hkl_composer.model;
        const before = m.getDoc().querySelectorAll('note').length;
        const legacy = (window.__recClipText ?? '').replaceAll('data-pitch=', 'data-q="0" data-r="0" data-was-pitch=');
        if (!legacy.includes('data-q=')) return { ok: false, detail: 'no clipboard text to rewrite' };
        const dt2 = new DataTransfer();
        dt2.setData('text/plain', legacy);
        document.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt2, bubbles: true, cancelable: true }));
        await new Promise((res) => setTimeout(res, 50));
        return (${expect.toString()})(m.getDoc().querySelectorAll('note').length, before);
      })()` },
  ],
  rec_setup_has_no_layout_fields: [
    { name: 'the dialog has no Tuning and no Mapping control',
      expr: `(() => {
        const ids = window.__recSetupIds ?? [];
        const bad = ids.filter((id) => /tuning|mapping/i.test(id));
        return ids.length > 0 && bad.length === 0 ? { ok: true } : { ok: false, detail: JSON.stringify(ids) };
      })()` },
  ],
  sync_load_first_note_layout: [
    { name: 'one score-layout, reason load, with the state of voice 2\'s note at beat 1',
      expr: `(async () => { ${SCORE_LAYOUTS}
        return (${expect.toString()})(sent, [{ reason: 'load', layout: { mode: '5', mapping: 'randal', banded: true, alignment: 'left', ref: { q: 1, r: 0 } } }]); })()` },
  ],
  sync_load_lowest_voice: [
    { name: 'the state of voice 1\'s note',
      expr: `(async () => { ${SCORE_LAYOUTS}
        return (${expect.toString()})(sent, [{ reason: 'load', layout: { mode: 'P', mapping: 'euler', banded: true } }]); })()` },
  ],
  sync_load_no_state_silent: [
    { name: 'no score-layout is sent',
      expr: `(async () => { ${SCORE_LAYOUTS}
        return (${expect.toString()})(sent, []); })()` },
  ],
  sync_cursor_layout_prior_note: [
    { name: 'reason sync, with the whole state of the note before the cursor',
      expr: `(async () => { ${ASK_SYNC}
        return (${expect.toString()})(sent, [{ reason: 'sync', layout: { mode: 'S', mapping: 'janko', banded: false, alignment: 'right', ref: { q: 3, r: 1 } } }]); })()` },
  ],
  sync_cursor_layout_next_note: [
    { name: 'the state of the first note after the cursor',
      expr: `(async () => { ${ASK_SYNC}
        return (${expect.toString()})(sent, [{ reason: 'sync', layout: { mode: '5', mapping: 'randal', banded: true } }]); })()` },
  ],
  sync_cursor_layout_none: [
    { name: 'a note with no state answers with no layout',
      expr: `(async () => { ${ASK_SYNC}
        return (${expect.toString()})(sent, [{ reason: 'sync', layout: null }]); })()` },
    { name: 'and so does a voice with no notes',
      expr: `(async () => {
        const m = window.__hkl_composer.model;
        m.replaceDocument(new m.constructor().serialize());
        ${ASK_SYNC}
        return (${expect.toString()})(sent, [{ reason: 'sync', layout: null }]); })()` },
  ],
};
