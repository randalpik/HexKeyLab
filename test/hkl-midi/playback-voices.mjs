// HKL Composer-playback gate: a playback voice is a pitch, and playback and
// live input do not touch each other's state.
//   • A note of a `play-score` sounds its pitch (its record, @hkl/shared/
//     record.js) whatever the layout does afterwards, and its voice is filed
//     under that pitch (`~` + pitchKey), never under a lattice cell.
//   • The key that sounds the pitch in the live layout lights, through
//     selection.playbackKeys. Playback never writes selection.selectedKeys or
//     audio.sustainedKeys, which are the player's, so a live key press, release,
//     Clear or sostenuto behaves the same with or without a playback running.
//
// Same harness as velocity-owners.mjs: the REAL modules imported live from the
// dev server, playback through the live bridge channel, live input through
// input/held.ts (the body every input source calls). Voices are oscillators
// (no sample load). Headless and muted (lib/chromium.mjs: --mute-audio).
//
// Requires `pnpm dev` running (umbrella proxy at :5170).
//
//   node test/hkl-midi/playback-voices.mjs     # exits non-zero on any failure
//
// Covers:
//   V   the live-voice predicate (types.ts isLiveVoice)
//   A   a note sent as the pitch of a key (every note of a play-score is a
//       pitch; until 2026-12-03 a cell was accepted too): voice filed by pitch,
//       at the key's frequency, its key lit in playbackKeys, the live sets
//       untouched, all gone at the end
//   B   live input during playback: holding the key playback sounds (the note
//       survives the score's note-off), pressing another key (no extra voice
//       on a playback-lit key), release, Clear, sostenuto
//   C   a note sent by pitch: on the lattice, off it (a 7-limit pitch in
//       Ptolemaic), an Equal note in a just layout and in Equal, a just note
//       in Equal; several keys → the one nearest the ref
//   D   a layout change mid-note: the pitch holds, the light follows the key
//   E   the score's pedal: a deferred voice keeps sounding and lit, without
//       entering the live sustain set
//   F   a slur glide: one voice, re-filed under the new pitch, light handed on
//   G   the same pitch twice in a row: one voice, the light released once both ended
//   H   stop-playback mid-note
//   R   (runs first) a play-score HKL cannot sound is refused with the reason
//       and nothing runs: the audio context suspended (the page has had no user
//       gesture, as a freshly opened HKL tab), Audio off; a stop after a
//       refusal; Piano output on, which runs the score. The driver then grants the
//       page a user gesture, and every other section sounds on a running context
//   L   a score waits for the active instrument's load in flight, and starts no
//       second load

import { launchChromium, newTabWsUrl } from '../composer-test/lib/chromium.mjs';
import { CDP } from '../composer-test/lib/cdp.mjs';
import { isolatedHklUrl } from '../composer-test/lib/private-relay.mjs';

const URL = await isolatedHklUrl(process.env.HKL_URL ?? 'http://localhost:5170/');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const SCRIPT = `(async () => {
  const depUrl = async (fromPath, depPath) => {
    const src = await (await fetch(fromPath)).text();
    const i = src.indexOf(depPath);
    if (i < 0) throw new Error(depPath + ' is not imported by ' + fromPath);
    let j = i + depPath.length;
    while (j < src.length && src[j] !== '"' && src[j] !== "'") j++;
    return src.slice(i, j);
  };
  /* a workspace package import, served as /@fs/<abs path>?t=… */
  const pkgUrl = async (fromPath, frag) => {
    const src = await (await fetch(fromPath)).text();
    const i = src.indexOf(frag);
    if (i < 0) throw new Error(frag + ' is not imported by ' + fromPath);
    let a = i, b = i;
    while (a > 0 && src[a - 1] !== '"' && src[a - 1] !== "'") a--;
    while (b < src.length && src[b] !== '"' && src[b] !== "'") b++;
    return src.slice(a, b);
  };
  const controlsUrl = await depUrl('/src/ui/init.ts', '/src/ui/controls.ts');
  const refUrl = await depUrl('/src/ui/init.ts', '/src/effects/onRefChanged.ts');
  const handlerUrl = await depUrl(refUrl, '/src/midi/handler.ts');
  const heldUrl = await depUrl(handlerUrl, '/src/input/held.ts');
  const hklSideUrl = await depUrl(refUrl, '/src/bridge/hkl-side.ts');
  const audioEngUrl = await depUrl(heldUrl, '/src/audio/engine.ts');
  const [controls, held, audioEng, selMod, audioMod, tuningMod, refState, freqMod, typesMod, heartbeat, rec, pianoOut, samplesMod] =
    await Promise.all([
      import(controlsUrl), import(heldUrl), import(audioEngUrl),
      depUrl(heldUrl, '/src/state/selection.ts').then((u) => import(u)),
      depUrl(heldUrl, '/src/state/audio.ts').then((u) => import(u)),
      depUrl('/src/ui/init.ts', '/src/state/tuning.ts').then((u) => import(u)),
      depUrl(controlsUrl, '/src/state/reference.ts').then((u) => import(u)),
      depUrl(heldUrl, '/src/tuning/frequency.ts').then((u) => import(u)),
      depUrl(hklSideUrl, '/src/types.ts').then((u) => import(u)),
      depUrl(handlerUrl, '/src/midi/heartbeat.ts').then((u) => import(u)),
      /* absent until HKL plays by pitch: the checks that need it then fail */
      pkgUrl(hklSideUrl, '/packages/shared/src/record.ts').then((u) => import(u)).catch(() => null),
      depUrl(hklSideUrl, '/src/midi/piano-out.ts').then((u) => import(u)),
      depUrl(audioEngUrl, '/src/audio/samples.ts').then((u) => import(u)),
    ]);
  const { selection } = selMod, { audio } = audioMod, { tuning } = tuningMod, { keyFreq } = freqMod;

  const results = [];
  const check = (name, got, want) => results.push({ name, got, want, ok: got === want });
  const near = (a, b) => typeof a === 'number' && typeof b === 'number' && Math.abs(1200 * Math.log2(a / b)) < 0.01;
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (pred, ms = 2000) => {
    const t0 = performance.now();
    while (performance.now() - t0 < ms) { if (pred()) return true; await wait(5); }
    return !!pred();
  };

  /* Oscillator voices: no sample-set load. */
  const savedWaveform = audio.activeWaveform;
  audio.activeWaveform = 'sine';
  audio.audioEnabled = true;
  audioEng.initAudio();

  const selTuning = document.getElementById('selTuning');
  const setMode = (m) => { if (tuning.mode !== m) { selTuning.value = m; controls.setTuning(); } };
  const selMapping = document.getElementById('selMapping');
  if (tuning.mapping !== 'euler') { selMapping.value = 'euler'; controls.setMapping(); }
  refState.clearSelection();
  setMode('5');
  const frame = () => ({ mode: tuning.mode, mapping: tuning.mapping, anchor: tuning.anchor, banded: tuning.banded });
  /* a play-score note: the pitch key (q, r) sounds in the live layout, as Composer sends a note */
  const P = (q, r) => ({ pitch: rec.pitchKey(rec.recordAt(q, r, frame())) });

  /* the bridge, as Composer */
  const bridgeCh = new BroadcastChannel('hkl-composer-bridge');
  let finished = 0, positions = 0, lastFinished = null;
  bridgeCh.addEventListener('message', (e) => {
    if (e.data?.type === 'playback-finished') { finished++; lastFinished = e.data; }
    if (e.data?.type === 'playback-position') positions++;
  });
  const refusedWith = () => (lastFinished && lastFinished.refused) || 'none';
  const play = (events, pedalEvents = []) => {
    bridgeCh.postMessage({ type: 'play-score', events, pedalEvents });
  };
  const playAndWait = async (events, pedalEvents) => { const f = finished; play(events, pedalEvents); await until(() => finished > f, 4000); await wait(30); };
  const stop = async () => { const f = finished; bridgeCh.postMessage({ type: 'stop-playback' }); await until(() => finished > f, 1000); await wait(30); };

  const isCell = (k) => /^-?\\d+,-?\\d+$/.test(k);
  const voices = () => Object.keys(audio.activeOscs).sort().join(' ');
  const pbVoices = () => Object.keys(audio.activeOscs).filter((k) => !isCell(k));
  const pbHz = () => { const k = pbVoices()[0]; return k ? audio.activeOscs[k].osc.frequency.value : undefined; };
  const lit = () => [...(selection.playbackKeys ?? ['(no playbackKeys set)'])].sort().join(' ');
  const live = () => [...selection.selectedKeys].sort().join(' ');
  const reset = async () => {
    await stop();
    heartbeat.stopHeartbeat();
    audioEng.stopAllNotes();
    selection.selectedKeys.clear(); audio.sustainedKeys.clear();
    held.clearAllHeld();
    if (audio.sostenutoActive) audioEng.sostenutoOff();
  };

  /* Ptolemaic, Euler: cell (1, 0) is 5/4 above A3, cell (0, 1) is 3/2 */
  const K = '1,0', K_PITCH = '-2,0,1,0', K_VOICE = '~' + K_PITCH, K_HZ = 275;
  const FIFTH_VOICE = '~-1,1,0,0';

  /* ── R: a play-score HKL cannot sound is refused (bridge/hkl-side.ts playbackRefusal) ──
     Runs first: the page has had no user gesture, so its audio context is
     suspended, which is the state of a freshly opened HKL tab. */
  await reset();
  check('R1: with no user gesture the audio context is suspended', audio.audioCtx.state, 'suspended');
  { const f = finished, p = positions;
    play([{ atMs: 0, durationMs: 300, notes: [P(1, 0)] }]);
    await until(() => finished > f, 2000);
    check('R2: the score is refused, with the reason', refusedWith(), 'audio-suspended');
    await wait(150);
    check('R3: exactly one answer', finished - f, 1);
    check('R4: no playback-position was sent', positions - p, 0);
    check('R5: no voice was started', voices(), '');
    check('R6: no key was lit', lit(), ''); }
  { const f = finished, p = positions;
    audio.audioEnabled = false;
    play([{ atMs: 0, durationMs: 300, notes: [P(1, 0)] }]);
    await until(() => finished > f, 2000);
    check('R7: with Audio off the reason is audio-off', refusedWith(), 'audio-off');
    await wait(100);
    check('R8: and nothing ran', (positions - p) + '|' + voices() + '|' + lit(), '0||');
    audio.audioEnabled = true; }
  { /* a stop sent behind a score that is refused: each is answered once, in order,
       which is what Composer's count of its own stops relies on */
    const f = finished;
    play([{ atMs: 0, durationMs: 300, notes: [P(1, 0)] }]);
    bridgeCh.postMessage({ type: 'stop-playback' });
    await until(() => finished >= f + 2, 2000);
    await wait(150);
    check('R9: a refused score and the stop behind it get one answer each', finished - f, 2);
    check('R10: the refusal first, the stop last and without a reason', refusedWith(), 'none'); }
  { /* Piano output on: an external synth can be the only sound source, so the score runs */
    const f = finished, p = positions;
    pianoOut.setPianoOutEnabled(true);
    play([{ atMs: 0, durationMs: 200, notes: [P(1, 0)] }]);
    await until(() => finished > f, 3000);
    check('R11: with Piano output on the score runs', refusedWith() + '|' + (positions - p > 0), 'none|true');
    pianoOut.setPianoOutEnabled(false);
    await reset(); }
  /* Every other section needs HKL to sound: the driver grants the page a user gesture. */
  await new Promise((granted) => { window.__gateActivate = granted; console.log('GATE:activate'); });
  await audio.audioCtx.resume();
  check('R12: after a user gesture the context runs', audio.audioCtx.state, 'running');

  /* ── V: the live-voice predicate ── */
  const isLive = typesMod.isLiveVoice;
  check('V1: a bare cell is a live voice', isLive ? isLive('1,0') : 'no isLiveVoice', true);
  check('V2: a pitch voice is not', isLive ? isLive('~-2,0,1,0') : 'no isLiveVoice', false);
  check('V3: an Equal pitch voice is not', isLive ? isLive('~m60') : 'no isLiveVoice', false);
  check('V4: an instrument-tagged voice is not', isLive ? isLive(typesMod.voiceId('~m60', 'viola')) : 'no isLiveVoice', false);

  /* ── A: a note sent by cell ── */
  await reset();
  play([{ atMs: 0, durationMs: 400, notes: [P(1, 0)] }]);
  await until(() => Object.keys(audio.activeOscs).length > 0);
  await wait(60);
  check('A1: the voice is filed under its pitch', voices(), K_VOICE);
  check('A2: at the key frequency', near(pbHz(), keyFreq(1, 0)) && near(pbHz(), K_HZ), true);
  check('A3: its key is lit by playback', lit(), K);
  check('A4: the live selection is untouched', live(), '');
  await until(() => Object.keys(audio.activeOscs).length === 0, 3000);
  await wait(80);
  check('A5: no voice after the end', voices(), '');
  check('A6: no light after the end', lit(), '');

  /* ── B: live input during playback ── */
  await reset();
  play([{ atMs: 0, durationMs: 300, notes: [P(1, 0)] }]);
  await until(() => Object.keys(audio.activeOscs).length > 0);
  await wait(60);
  held.pressHeld('qwerty', 'KeyA', K, 80);
  check('B1a: the player and the score sound the same key as two voices', voices(), K + ' ' + K_VOICE);
  { const f = finished; await until(() => finished > f, 3000); await wait(60); }
  check('B1b: the held note survives the end of the score note', voices(), K);
  check('B1c: and stays selected', live(), K);
  held.releaseHeld('qwerty', 'KeyA');
  check('B1d: until the player releases it', voices(), '');

  await reset();
  play([{ atMs: 0, durationMs: 600, notes: [P(1, 0)] }]);
  await until(() => Object.keys(audio.activeOscs).length > 0);
  await wait(60);
  held.pressHeld('qwerty', 'KeyB', '2,0', 80);
  check('B2a: a key press during playback starts one voice', voices(), '2,0 ' + K_VOICE);
  check('B2b: lit keys are both (drawing reads the union)', typeof selMod.litKeys === 'function' ? [...selMod.litKeys()].sort().join(' ') : 'no litKeys', K + ' 2,0');
  audioEng.sostenutoOn();
  check('B3: a sostenuto locks the held key only', [...audio.sostenutoLockedKeys].sort().join(' '), '2,0');
  audioEng.sostenutoOff();
  held.releaseHeld('qwerty', 'KeyB');
  check('B4: its release leaves the playback voice', voices(), K_VOICE);
  held.pressHeld('qwerty', 'KeyB', '2,0', 80);
  controls.clearSelection();
  check('B5a: Clear silences the player, not the score', voices(), K_VOICE);
  check('B5b: and leaves the playback light', lit(), K);
  await stop();

  /* ── C: a note sent by pitch ── */
  await reset();
  play([{ atMs: 0, durationMs: 300, notes: [{ pitch: K_PITCH }] }]);
  await until(() => Object.keys(audio.activeOscs).length > 0);
  await wait(60);
  check('C1a: a pitch on the lattice sounds', voices() + ' @' + near(pbHz(), K_HZ), K_VOICE + ' @true');
  check('C1b: and lights its key', lit(), K);
  await stop();

  /* 7/4 above A3: no Ptolemaic key sounds it */
  play([{ atMs: 0, durationMs: 300, notes: [{ pitch: '-2,0,0,1' }] }]);
  await until(() => Object.keys(audio.activeOscs).length > 0);
  await wait(60);
  check('C2a: a pitch off the lattice sounds', voices() + ' @' + near(pbHz(), 385), '~-2,0,0,1 @true');
  check('C2b: and lights nothing', lit(), '');
  await stop();

  play([{ atMs: 0, durationMs: 300, notes: [{ pitch: 'm60' }] }]);
  await until(() => Object.keys(audio.activeOscs).length > 0);
  await wait(60);
  check('C3a: an Equal note in a just layout sounds 12-TET', voices() + ' @' + near(pbHz(), 220 * Math.pow(2, 3 / 12)), '~m60 @true');
  check('C3b: and lights nothing', lit(), '');
  await stop();

  setMode('E');
  play([{ atMs: 0, durationMs: 300, notes: [{ pitch: 'm61' }] }]);
  await until(() => Object.keys(audio.activeOscs).length > 0);
  await wait(60);
  {
    const want = rec ? rec.cellOfRecord({ midi: 61, invert: false }, frame(), refState.referenceNote.q, refState.referenceNote.r) : null;
    check('C4a: in Equal an Equal note lights the key of its MIDI note nearest the ref', lit(), want ? want.join(',') : 'no record module');
    check('C4b: that key is ' + K + ' with the ref on A3', lit(), K);
  }
  await stop();
  play([{ atMs: 0, durationMs: 300, notes: [{ pitch: K_PITCH }] }]);
  await until(() => Object.keys(audio.activeOscs).length > 0);
  await wait(60);
  check('C5a: in Equal a just note still sounds its ratio', voices() + ' @' + near(pbHz(), K_HZ), K_VOICE + ' @true');
  check('C5b: and lights nothing', lit(), '');
  await stop();

  /* several keys sound one pitch (Pythagorean): the one nearest the ref lights */
  setMode('P');
  {
    const r0 = rec ? rec.recordAt(1, 0, frame()) : null;
    const cells = rec ? rec.cellsOfRecord(r0, frame(), 0, 0) : [];
    check('C6a: the Pythagorean pitch of (1, 0) has more than one key', cells.length > 1, true);
    if (cells.length > 1) {
      play([{ atMs: 0, durationMs: 1500, notes: [{ pitch: rec.pitchKey(r0) }] }]);
      await until(() => Object.keys(audio.activeOscs).length > 0);
      await wait(60);
      const nearA3 = rec.cellOfRecord(r0, frame(), refState.referenceNote.q, refState.referenceNote.r);
      check('C6b: the key nearest the ref lights', lit(), nearA3.join(','));
      /* move the ref onto another key of the pitch */
      const other = cells.find((c) => c.join(',') !== nearA3.join(','));
      const hz = pbHz();
      refState.setSelectionFromManual(other[0], other[1]);
      await wait(60);
      const nearNew = rec.cellOfRecord(r0, frame(), refState.referenceNote.q, refState.referenceNote.r);
      check('C6c: a ref change moves the light to the key nearest the new ref', lit(), nearNew.join(','));
      check('C6d: the ref moved (the check above is not vacuous)', refState.referenceNote.q + ',' + refState.referenceNote.r, other.join(','));
      check('C6e: and the voice keeps its pitch', pbHz(), hz);
      await stop();
      refState.clearSelection();
    }
  }
  setMode('5');

  /* ── D: a layout change mid-note ── */
  await reset();
  play([{ atMs: 0, durationMs: 2500, notes: [P(1, 0)] }]);
  await until(() => Object.keys(audio.activeOscs).length > 0);
  await wait(60);
  setMode('P');
  await wait(250);
  check('D1a: the voice keeps its pitch across a tuning change', voices() + ' @' + near(pbHz(), K_HZ), K_VOICE + ' @true');
  check('D1b: no Pythagorean key sounds 5/4, so nothing is lit', lit(), '');
  setMode('5');
  await wait(60);
  check('D1c: back in Ptolemaic its key lights again', lit(), K);
  await stop();
  check('D1d: stop leaves no voice and no light', voices() + '|' + lit(), '|');

  /* ── E: the score pedal ── */
  await reset();
  play([{ atMs: 0, durationMs: 100, notes: [P(1, 0)] }],
       [{ atMs: 0, dir: 'down' }, { atMs: 700, dir: 'up' }]);
  await until(() => Object.keys(audio.activeOscs).length > 0);
  await wait(350);
  check('E1a: the pedal holds the voice past its written end', voices(), K_VOICE);
  check('E1b: its key stays lit', lit(), K);
  check('E1c: the live sustain set is untouched', audio.sustainedKeys.size, 0);
  { const f = finished; await until(() => finished > f, 3000); await wait(60); }
  check('E1d: pedal up releases it', voices() + '|' + lit(), '|');
  check('E1e: and the damper is back up', audio.sustainPedalDown, false);

  /* ── F: a slur glide (a sustained instrument glides one voice) ── */
  await reset();
  play([
    { atMs: 0, durationMs: 300, notes: [P(1, 0)], voice: 1, slurredToNext: true },
    { atMs: 300, durationMs: 400, notes: [P(0, 1)], voice: 1 },
  ]);
  await until(() => Object.keys(audio.activeOscs).length > 0);
  await wait(450);
  check('F1a: one voice, filed under the new pitch', voices(), FIFTH_VOICE);
  check('F1b: the light moved with it', lit(), '0,1');
  { const f = finished; await until(() => finished > f, 3000); await wait(60); }
  check('F1c: nothing left at the end', voices() + '|' + lit(), '|');

  /* ── G: the same pitch twice in a row ── */
  await reset();
  play([
    { atMs: 0, durationMs: 200, notes: [P(1, 0)], voice: 1 },
    { atMs: 200, durationMs: 300, notes: [P(1, 0)], voice: 1 },
  ]);
  await until(() => Object.keys(audio.activeOscs).length > 0);
  await wait(330);
  check('G1a: the second strike is one voice', voices(), K_VOICE);
  check('G1b: still lit', lit(), K);
  { const f = finished; await until(() => finished > f, 3000); await wait(60); }
  check('G1c: nothing left at the end', voices() + '|' + lit(), '|');

  /* ── H: stop mid-note ── */
  await reset();
  held.pressHeld('qwerty', 'KeyC', '2,0', 80);
  play([{ atMs: 0, durationMs: 3000, notes: [P(1, 0), { pitch: '-2,0,0,1' }] }]);
  await until(() => pbVoices().length === 2);
  await stop();
  check('H1a: stop silences the score and leaves the held key', voices(), '2,0');
  check('H1b: no playback light', lit(), '');
  check('H1c: the held key still selected', live(), '2,0');
  held.releaseHeld('qwerty', 'KeyC');

  /* ── L: a score waits for the active instrument's load in flight ──
     The sample engine's load is replaced by one the gate ends by hand, so
     nothing is fetched. A failed load leaves the active instrument as it was. */
  await reset();
  { const SE = samplesMod.SampleEngine;
    const realLoad = SE.loadInstrument;
    let endLoad = null, loadCalls = 0;
    SE.INSTRUMENTS.__gate = { name: 'gate instrument', samples: [] };
    SE.loadInstrument = () => { loadCalls++; return new Promise((_, fail) => { endLoad = fail; }); };
    const sel = document.getElementById('waveform');
    const savedSel = sel.value;
    const opt = document.createElement('option'); opt.value = '__gate'; opt.textContent = 'gate'; sel.appendChild(opt);
    sel.value = '__gate';
    audioEng.changeWaveform();
    check('L1: a load is in flight', !!audioEng.activeInstrumentLoad() && audio.wfLoadingKey === '__gate', true);
    const f = finished, p = positions;
    play([{ atMs: 0, durationMs: 300, notes: [P(1, 0)] }]);
    await wait(250);
    check('L2: the score has not started while the instrument loads', (positions - p) + '|' + voices() + '|' + (finished - f), '0||0');
    check('L3: and it started no load of its own', loadCalls, 1);
    endLoad(new Error('ended by the gate'));
    await until(() => Object.keys(audio.activeOscs).length > 0);
    check('L4: it plays once the load has settled', voices(), K_VOICE);
    await until(() => finished > f, 3000); await wait(60);
    check('L5: no load is in flight afterwards', audioEng.activeInstrumentLoad(), null);
    SE.loadInstrument = realLoad; delete SE.INSTRUMENTS.__gate; opt.remove(); sel.value = savedSel; }

  /* leave nothing running */
  await reset();
  bridgeCh.close();
  audio.activeWaveform = savedWaveform;

  return { pass: results.every(r => r.ok), results };
})()`;

const chrome = await launchChromium();
let exit = 0;
try {
  const cdp = new CDP(await newTabWsUrl(chrome.port));
  await cdp.ready;
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');

  const errors = [];
  cdp.on('Runtime.exceptionThrown', (p) => errors.push(p?.exceptionDetails?.text ?? 'exception'));
  cdp.on('Runtime.consoleAPICalled', (p) => {
    if (p.type === 'error') errors.push(p.args.map(a => a.value ?? a.description).join(' '));
    /* section R is over: give the page the user gesture its audio context waits for */
    if (p.type === 'log' && p.args[0]?.value === 'GATE:activate') {
      cdp.send('Runtime.evaluate', { expression: 'window.__gateActivate()', userGesture: true });
    }
  });

  const loaded = new Promise((res) => { const off = cdp.on('Page.loadEventFired', () => { off(); res(); }); });
  await cdp.send('Page.navigate', { url: URL });
  await loaded;
  await sleep(2500);

  const out = await cdp.evalJSON(SCRIPT);
  if (!out || !out.results) {
    console.log('FAILED TO RUN:', JSON.stringify(out));
    exit = 1;
  } else {
    for (const r of out.results) {
      console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}  (got ${JSON.stringify(r.got)}, want ${JSON.stringify(r.want)})`);
    }
    const passed = out.results.filter(r => r.ok).length;
    console.log(`\n${passed}/${out.results.length} checks passed`);
    if (!out.pass) exit = 1;
  }
  /* the headless page has no MIDI permission; every HKL gate logs that line */
  /* and section L ends its stand-in instrument load by failing it */
  const real = errors.filter((e) => !/MIDI access denied|gate instrument load failed/.test(e));
  if (real.length) { console.log('\nCONSOLE ERRORS:\n  ' + real.join('\n  ')); exit = 1; }
} finally {
  await chrome.stop();
}
process.exit(exit);
