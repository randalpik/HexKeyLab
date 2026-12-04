// In-page bridge mock. Simulates the HKL side of the bridge by opening a
// second BroadcastChannel on the same name and using it to:
//   - Send held-keys / playback-position / playback-finished events to
//     Composer (which already has a bridge.on listener).
//   - Capture play-score / stop-playback / composer-hello / request-state
//     events that Composer sends.
//
// Exposed in-page as window.__bridgeMock with methods:
//   setLayout(state), layout(), sendHeldKeys(notes, layout?),
//   sendPlayerNoteStruck(note), sendRequestCursorLayout(),
//   sendRestartPerformance(),
//   sendPlaybackPosition(meiId, timeMs), sendPlaybackFinished(refused?),
//   sendHklHello(), captured(), all(), drain(), reset().
//
// The mock HKL has a layout, as the real one does: `setLayout({ mode, mapping,
// banded, alignment, ref })` (fields left out keep the default: Ptolemaic,
// Euler, banded, home A3). It is the layout the fixture's keys are keys of and
// the state `sendHeldKeys` carries. The runner's reset restores the default.
//
// Notes cross the bridge as pitch records, never as lattice cells. Fixtures
// still say which key they mean by its cell, so two helpers translate, both
// through the shipped modules (loaded from the dev server, not reimplemented):
//
//   window.__key(note, frame?)   A note as HKL sends it for key (q, r) of a
//       layout: `{ q, r }` alone is the real note of that key (pitch, spelling,
//       colors, velocity 80). Fields given beside the cell (pname, accid, oct,
//       midi, colorHex, velocity …) are kept as written, which is how most
//       fixtures name a note; then the pitch is the key's and the alteration
//       is the key's, under the fixture's letter. (That is what a stored cell
//       meant before notes were records: the cell gave the sound and the
//       accidental, the attributes the letter and octave.) `frame` (a layout
//       state) defaults to the mock HKL's layout.
//   window.__cell(x, frame?)     The inverse, for assertions: the key
//       `{ q, r }` of the layout that sounds a <note> element or a
//       `{ pitch, invert }` (a play-score note, a held key, a
//       set-reference-note), nearest (0, 0); `{ q: null, r: null }` when the
//       layout has none. `frame` defaults to HKL's DEFAULT layout, whatever
//       the mock is in, so an assertion names a pitch the same way in every
//       fixture: in the default layout every pitch has exactly one key.
//
// The runner injects MOCK_BRIDGE_LIB once after page load (after the
// page's own bridge has been created). Composer's own bridge.on handler
// will receive the events as if they came from real HKL.

import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url)).replace(/\/$/, '');

export const MOCK_BRIDGE_LIB = `
(async () => {
  const SRC = '/composer/@fs' + ${JSON.stringify(REPO_ROOT)} + '/packages';
  const [rec, build, freq] = await Promise.all([
    import(SRC + '/shared/src/record.ts'),
    import(SRC + '/notation/src/mei-build.ts'),
    import(SRC + '/shared/src/freq.ts'),
  ]);
  const DEFAULT_LAYOUT = { mode: '5', mapping: 'euler', banded: true };
  let live = DEFAULT_LAYOUT;
  /* a layout state as the frame its cells are read in: the home band is the
     band of its home ref (A3 when it names none) */
  const frameOf = (l) => {
    const ref = l.ref || { q: 0, r: 0 };
    return { mode: l.mode, mapping: l.mapping, banded: l.banded, anchor: freq.anchorOf(ref.q, ref.r, l.mapping) };
  };
  const LETTER_FIFTH = { f: -4, c: -3, g: -2, d: -1, a: 0, e: 1, b: 2 };
  const alterOf = (accid) => { let v = 0; for (const ch of accid || '') { if (ch === 's') v++; else if (ch === 'f') v--; } return v; };

  window.__key = (o, frame) => {
    if (o.pitch !== undefined) return o;
    const { q, r, ...rest } = o;
    const spec = build.noteSpecAt(q, r, frameOf(frame || live));
    if (rest.pname === undefined) return { ...spec, velocity: 80, ...rest };
    return { ...rest, pitch: spec.pitch, invert: spec.invert, fifth: LETTER_FIFTH[rest.pname] + 7 * alterOf(spec.accid) };
  };
  window.__cell = (x, frame) => {
    let pitch = null, inv = false;
    if (x && typeof x.getAttribute === 'function') { pitch = x.getAttribute('data-pitch'); inv = x.getAttribute('data-inv') === '1'; }
    else if (x && x.pitch !== undefined) { pitch = x.pitch; inv = !!x.invert; }
    const record = pitch === null ? null : rec.recordFromKey(pitch, inv);
    const c = record && rec.cellOfRecord(record, frameOf(frame || DEFAULT_LAYOUT), 0, 0);
    return c ? { q: c[0] + 0, r: c[1] + 0 } : { q: null, r: null }; /* + 0: no −0 */
  };

  const CHANNEL = 'hkl-composer-bridge';
  const ch = new BroadcastChannel(CHANNEL);
  const captured = [];
  /* every message Composer sent, of any type: for asserting that something
     was NOT sent, which the allowlist below cannot show */
  const everything = [];
  ch.addEventListener('message', (e) => {
    const m = e.data;
    if (m && typeof m.type === 'string') everything.push(m);
    /* Only capture Composer→HKL events. Composer's own listener will get
     * the events we send. We filter by an explicit allowlist to avoid
     * recording the HKL→Composer events the mock itself emits. Keep this
     * in sync with ComposerEvent in packages/bridge/src/protocol.ts — new
     * types silently drop otherwise. */
    if (m && typeof m.type === 'string' &&
        (m.type === 'play-score' || m.type === 'stop-playback' ||
         m.type === 'composer-hello' || m.type === 'composer-bye' ||
         m.type === 'request-state' || m.type === 'set-reference-note' ||
         m.type === 'score-layout' || m.type === 'composer-active-instrument' ||
         m.type === 'composer-instruments' || m.type === 'composer-score' ||
         m.type === 'composer-cursor' ||
         m.type === 'start-performance' || m.type === 'stop-performance')) {
      captured.push(m);
    }
  });

  window.__bridgeMock = {
    /* Put the mock HKL in a layout; no argument → the default. Sends nothing:
       the next sendHeldKeys carries it, as HKL's own held-keys does. */
    setLayout(state) {
      live = state ? { ...DEFAULT_LAYOUT, ...state } : DEFAULT_LAYOUT;
    },
    layout() { return live; },
    /* layout: the layout state the keys are held in, which Composer stamps on
       a note it enters; omitted → the mock HKL's layout. A note given by its
       cell is a key of that layout. */
    sendHeldKeys(notes, layout) {
      const l = layout || live;
      ch.postMessage({ type: 'held-keys', keys: notes.map((n) => window.__key(n, l)), layout: l });
    },
    /* The Sync layout button: HKL asks for the state of the note at the cursor. */
    sendRequestCursorLayout() {
      ch.postMessage({ type: 'request-cursor-layout' });
    },
    /* A pedal in its Perform role was pressed in HKL. */
    sendRestartPerformance() {
      ch.postMessage({ type: 'restart-performance' });
    },
    sendPlaybackPosition(meiId, timeMs, voice) {
      const msg = { type: 'playback-position', meiId, timeMs };
      if (voice != null) msg.voice = voice;
      ch.postMessage(msg);
    },
    /* refused ('audio-off' | 'audio-suspended'): HKL did not play the score */
    sendPlaybackFinished(refused) {
      ch.postMessage(refused ? { type: 'playback-finished', refused } : { type: 'playback-finished' });
    },
    sendHklHello() {
      ch.postMessage({ type: 'hkl-hello', version: 1 });
    },
    sendPlayerNoteStruck(note, layout) {
      ch.postMessage({ type: 'player-note-struck', note: window.__key(note, layout) });
    },
    captured() { return captured.slice(); },
    all() { return everything.slice(); },
    drain() { const s = captured.slice(); captured.length = 0; everything.length = 0; return s; },
    reset() { captured.length = 0; everything.length = 0; },
  };
  return 'ready';
})()
`;
