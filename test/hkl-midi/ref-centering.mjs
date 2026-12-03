// HKL ref-centering gate (state/reference.ts → effects/onRefChanged).
//
// The keyboard anchor (view.kbAnchorQ/R) is derived in ONE place from the home
// ref (manual Ctrl+click ?? A3) and every tier change fans out through one
// listener. This walks every path that moves a ref tier — a real Ctrl+click on
// the canvas, and Composer's messages posted on the live bridge channel (the
// cursor note, and the two layout syncs, whose ref goes to the manual slot) —
// and checks after each that the effective ref is the one the tiers call for
// and the view is centered on it: in a non-piano outline view = kbAnchor = the
// ref, banded or not; in the piano outline view = the piano center for the
// ref, with kbAnchor where the step says.
//
// Composer's messages name notes by pitch and layouts by state (bridge
// protocol since 2026-12-03); until then a key signature's tonic was a third
// ref tier (`set-score-ref`), which this gate used to walk.
//
// Requires `pnpm dev` running (umbrella proxy at :5170). The page is pinned to
// a private overlay relay (never the live :5190).
//
//   node test/hkl-midi/ref-centering.mjs        # exits non-zero on any failure
//
// Covers (Euler, Ptolemaic, Lumatone outline unless noted):
//   C1  Ctrl+click re-centers (slide)
//   C2  a Composer cursor note never displaces a Ctrl+click outside the piano
//       outline (it used to clobber it, leaving the view on the old anchor)
//   C3  Sync automatically off: a loaded score's layout state changes nothing
//   C4  composer-bye keeps the Ctrl+click
//   C5  Ctrl+click on the current ref clears it → A3
//   C6  Sync layout (the button's answer) sets the state's ref, in the manual
//       slot; C7 so composer-bye keeps it
//   C8  Sync automatically on: a loaded score's state replaces a Ctrl+click
//   C9  a sync during a Ctrl+click slide redirects the slide (a stale slide
//       target never wins)
//   C10 turning Sync automatically on applies nothing by itself
//   C11 piano outline: the newer of Ctrl+click / cursor note is the ref; the
//       cursor never moves kbAnchor; a pitch the layout has no key for is
//       ignored
//   C12 leaving the piano outline resurfaces the Ctrl+click under the cursor
//   C13 a mapping round-trip keeps the view centered
//   C14 a sync applies the state's tuning with its ref; a state without a ref
//       leaves the ref; a null answer changes nothing; a ref outside the
//       88-key range is not set
//   C15 clearing a far ref (214 keys out) snaps instead of sliding, layer at
//       normal size; C16 a nearby Ctrl+click still slides and the layer is
//       rebuilt at normal size when it lands
//   C17 banded: a Ctrl+click off its band's spine (either side) is centered
//       exactly, not on the spine (decisions.md 2026-11-09)
//   C18 the Sync layout button sends request-cursor-layout
//   C19 held-keys carries the live layout state (the only layout channel)

import { launchChromium, newTabWsUrl } from '../composer-test/lib/chromium.mjs';
import { CDP } from '../composer-test/lib/cdp.mjs';
import { isolatedHklUrl } from '../composer-test/lib/private-relay.mjs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

/* (this file names its page address URL, so no `new URL` here) */
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

const URL = await isolatedHklUrl(process.env.HKL_URL ?? 'http://localhost:5170/');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const SCRIPT = `(async () => {
  const depUrl = async (fromPath, depPath) => {
    const src = await (await fetch(fromPath)).text();
    const i = src.indexOf(depPath);
    if (i < 0) throw new Error(depPath + ' not imported by ' + fromPath);
    let j = i + depPath.length;
    while (j < src.length && src[j] !== '"' && src[j] !== "'") j++;
    return src.slice(i, j);
  };
  const root = '/src/ui/init.ts';
  const drawUrl = await depUrl(root, '/src/render/draw.ts');
  const refStateUrl = await depUrl(root, '/src/state/reference.ts');
  /* pure functions: a separate module instance is fine */
  const rec = await import('/@fs' + ${JSON.stringify(REPO_ROOT)} + '/packages/shared/src/record.ts');
  const [viewMod, tuningMod, refState, drawMod, canvasMod, animMod, geo] = await Promise.all([
    import(await depUrl(root, '/src/state/view.ts')),
    import(await depUrl(root, '/src/state/tuning.ts')),
    import(refStateUrl),
    import(drawUrl),
    import(await depUrl(drawUrl, '/src/render/canvas.ts')),
    import(await depUrl(drawUrl, '/src/render/animation.ts')),
    import(await depUrl(drawUrl, '/src/layout/geometry.ts')),
  ]);
  const { view } = viewMod, { tuning } = tuningMod, ref = refState.referenceNote;
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const SLIDE = 750; /* > the 500 ms tween */
  const ch = new BroadcastChannel('hkl-composer-bridge');
  const send = (m) => ch.postMessage(m);
  const post = async (m) => { send(m); await wait(150); };
  const sel = (id, v) => { const s = document.getElementById(id); s.value = v; s.dispatchEvent(new Event('change')); };
  const tick = (id, on) => { const c = document.getElementById(id); c.checked = on; c.dispatchEvent(new Event('change')); };
  const outline = () => document.getElementById('selOutline').value;
  const results = [];
  const fail = (name, why) => results.push({ name, ok: false, got: why, want: 'clickable cell' });

  /* a real Ctrl+click on the canvas at the cell's center */
  const clickCell = (q, r) => {
    const cv = document.querySelector('canvas');
    const want = q + ',' + r; let sx = 0, sy = 0, n = 0;
    for (let y = 0; y < view.CH; y += 3) for (let x = 0; x < view.CW; x += 3)
      if (drawMod.hexAtPoint(x, y) === want) { sx += x; sy += y; n++; }
    if (!n) return false;
    const rect = cv.getBoundingClientRect();
    const o = { bubbles: true, ctrlKey: true, clientX: rect.left + sx / n, clientY: rect.top + sy / n, button: 0 };
    cv.dispatchEvent(new MouseEvent('mousedown', o));
    window.dispatchEvent(new MouseEvent('mouseup', o));
    return true;
  };
  const ctrlClick = async (name, q, r) => { if (!clickCell(q, r)) fail(name, 'cell ' + q + ',' + r + ' not on screen'); await wait(SLIDE); };

  const centered = () => {
    if (outline() === 'piano') {
      const [m64Q, m64R] = drawMod.currentMidi64Cell();
      const [vQ, vR] = canvasMod.computePianoViewCenter(ref.q, ref.r, m64Q, m64R);
      return Math.abs(view.viewQ - vQ) < 1e-9 && Math.abs(view.viewR - vR) < 1e-9;
    }
    return view.kbAnchorQ === ref.q && view.kbAnchorR === ref.r && view.viewQ === ref.q && view.viewR === ref.r;
  };
  /* wantKb: the expected kbAnchor (piano outline); elsewhere it must be the ref itself */
  const expect = (name, wantRef, wantKb) => {
    const got = { ref: ref.q + ',' + ref.r, kbAnchor: view.kbAnchorQ + ',' + view.kbAnchorR,
      view: (+view.viewQ.toFixed(3)) + ',' + (+view.viewR.toFixed(3)), centered: centered() };
    const ok = got.ref === wantRef && got.centered && (wantKb === undefined || got.kbAnchor === wantKb);
    results.push({ name, ok, got, want: { ref: wantRef, kbAnchor: wantKb ?? 'ref', centered: true } });
  };
  const EU = 'euler';
  /* the pitch of a key of the live layout, as Composer names a note */
  const pitchOf = (q, r) => rec.pitchKey(rec.recordAt(q, r, { mode: tuning.mode, mapping: tuning.mapping, anchor: 0, banded: tuning.banded }));
  const cursorNote = (q, r) => ({ type: 'set-reference-note', pitch: pitchOf(q, r) });
  /* a layout state as a score's note carries it */
  const state = (mode, ref) => ({ mode, mapping: EU, banded: true, ...(ref ? { ref: { q: ref[0], r: ref[1] } } : {}) });
  const layout = (reason, st) => ({ type: 'score-layout', layout: st, reason });
  const also = (name, ok, got, want) => results.push({ name, ok, got, want });

  sel('selMapping', EU); sel('selTuning', '5'); sel('selOutline', 'lumatone');
  tick('cbSyncToComposer', false);
  await post({ type: 'composer-hello', version: 1 });

  await ctrlClick('C1', -3, 3);                                     expect('C1  Ctrl+click (-3,3) re-centers', '-3,3');
  await post(cursorNote(1, -1));                                    expect('C2  cursor note keeps the Ctrl+click (Lumatone outline)', '-3,3');
  await post(layout('load', state('S', [6, -3])));                  expect('C3a Sync automatically off: a loaded state keeps the Ctrl+click', '-3,3');
  also('C3b ...and the tuning', tuning.mode === '5', tuning.mode, '5');
  await post({ type: 'composer-bye' });                             expect('C4  composer-bye keeps the Ctrl+click', '-3,3');
  await ctrlClick('C5', -3, 3);                                     expect('C5  Ctrl+click on the ref clears it', '0,0');
  await post({ type: 'composer-hello', version: 1 });
  await post(layout('sync', state('5', [6, -3])));                  expect('C6  Sync layout sets the ref of the state', '6,-3');
  await post({ type: 'composer-bye' });                             expect('C7  composer-bye keeps a synced ref (the manual slot)', '6,-3');

  await post({ type: 'composer-hello', version: 1 });
  tick('cbSyncToComposer', true);
  await ctrlClick('C8', 2, -1);
  await post(layout('load', state('5', [3, -1])));                  expect('C8  Sync automatically on: a loaded state replaces the Ctrl+click', '3,-1');

  if (!clickCell(-1, 1)) fail('C9', 'cell -1,1 not on screen');
  send(layout('sync', state('5', [6, -3])));                        /* lands mid-slide */
  await wait(SLIDE);                                                expect('C9  a sync mid-slide redirects the slide', '6,-3');

  tick('cbSyncToComposer', false);
  await ctrlClick('C10', 2, -1);
  tick('cbSyncToComposer', true); await wait(150);                  expect('C10 turning Sync automatically on applies nothing', '2,-1');

  tick('cbSyncToComposer', false);
  sel('selOutline', 'piano'); await wait(150);
  await ctrlClick('C11', 0, 1);                                     expect('C11a piano: Ctrl+click is the ref', '0,1', '0,1');
  await post(cursorNote(-2, 2));                                    expect('C11b piano: a newer cursor note is the ref, kbAnchor stays', '-2,2', '0,1');
  await post({ type: 'set-reference-note', pitch: '0,0,0,1' });     expect('C11c piano: a pitch with no key here (7/4) is ignored', '-2,2', '0,1');
  sel('selOutline', 'lumatone'); await wait(150);                   expect('C12 leaving piano resurfaces the Ctrl+click', '0,1');

  sel('selMapping', 'wickiHayden'); await wait(150);
  const whOk = centered();
  results.push({ name: 'C13a Wicki-Hayden: centered after the switch', ok: whOk, got: { ref: ref.q + ',' + ref.r, kbAnchor: view.kbAnchorQ + ',' + view.kbAnchorR, view: view.viewQ + ',' + view.viewR }, want: 'view = kbAnchor = ref' });
  sel('selMapping', EU); await wait(150);                           expect('C13b back to Euler: same ref, centered', '0,1');

  await post({ type: 'composer-hello', version: 1 });
  await post(layout('sync', state('S', [6, -3])));                  expect('C14a a synced Syntonic state sets its ref', '6,-3');
  also('C14b ...and its tuning', tuning.mode === 'S', tuning.mode, 'S');
  await post(layout('sync', state('5')));                           expect('C14c a state without a ref leaves the ref', '6,-3');
  also('C14d ...and applies its tuning', tuning.mode === '5', tuning.mode, '5');
  await post(layout('sync', null));                                 expect('C14e a null answer changes nothing', '6,-3');
  also('C14f ...and says so in the info line', /no layout to sync/.test(document.getElementById('infoLine').textContent), document.getElementById('infoLine').textContent, 'the info line says so');
  await post(layout('sync', state('5', [0, 10])));                  expect('C14g a ref outside the 88-key range (MIDI 127) is not set', '6,-3');

  /* C18: the button asks Composer for the cursor note's state */
  const asked = [];
  const onMsg = (e) => { if (e.data && e.data.type === 'request-cursor-layout') asked.push(e.data); };
  ch.addEventListener('message', onMsg);
  document.getElementById('btnSyncLayout').click(); await wait(150);
  ch.removeEventListener('message', onMsg);
  also('C18 the Sync layout button sends request-cursor-layout', asked.length === 1, asked.length, 1);

  /* C19: a hello is answered with held-keys, which carries the layout state */
  const held = [];
  const onHeld = (e) => { if (e.data && e.data.type === 'held-keys') held.push(e.data); };
  ch.addEventListener('message', onHeld);
  await post({ type: 'composer-hello', version: 1 });
  ch.removeEventListener('message', onHeld);
  const l = held.length ? held[held.length - 1].layout : null;
  const gotL = l && [l.mode, l.mapping, l.banded, l.alignment, l.ref && l.ref.q + ',' + l.ref.r].join('|');
  const wantL = [tuning.mode, tuning.mapping, tuning.banded, document.getElementById('selAlignment').value, view.kbAnchorQ + ',' + view.kbAnchorR].join('|');
  also('C19 held-keys carries the live layout state', gotL === wantL, gotL, wantL);

  sel('selTuning', '5'); tick('cbSyncToComposer', false);
  refState.clearSelection();
  await post({ type: 'composer-bye' });

  /* C15–C16: a Ctrl+click slides only while the two views overlap, and the
     slide's expanded layer is rebuilt at normal size when it ends */
  const layerNormal = () => {
    const s = drawMod.hexLayerSize();
    return { ok: s.w === view.CW + 6 * geo.hexR && s.h === view.CH + 6 * geo.hexR, got: s.w + 'x' + s.h, want: (view.CW + 6 * geo.hexR) + 'x' + (view.CH + 6 * geo.hexR) };
  };
  const push = (name, ok, got, want) => results.push({ name, ok, got, want });
  refState.setSelectionFromManual(-214, 128); await wait(150);    /* MIDI 97, 214 keys from A3 */
  expect('C15a a far ref is set and centered', '-214,128');
  if (!clickCell(-214, 128)) fail('C15', 'cell -214,128 not on screen');
  await wait(50);                                                   /* well inside a 500 ms slide */
  push('C15b clearing a far ref snaps (no slide)', !animMod.animation.isAnimating, animMod.animation.isAnimating, false);
  expect('C15c ...already centered on A3', '0,0');
  const n15 = layerNormal(); push('C15d ...with the layer at normal size', n15.ok, n15.got, n15.want);
  await wait(SLIDE);                                                /* C16 stands alone, whatever C15 did */
  push('C16  starts at rest', !animMod.animation.isAnimating, animMod.animation.isAnimating, false);
  if (!clickCell(-3, 3)) fail('C16', 'cell -3,3 not on screen');
  await wait(50);
  push('C16a a nearby Ctrl+click still slides', animMod.animation.isAnimating, animMod.animation.isAnimating, true);
  await wait(SLIDE);                                                expect('C16b ...and lands centered', '-3,3');
  const n16 = layerNormal(); push('C16c ...with the layer rebuilt at normal size', n16.ok, n16.got, n16.want);
  /* C17: (-3,3) is its band's spine; its neighbors (-2,3) and (-4,3) are not */
  await ctrlClick('C17a', -2, 3);                                   expect('C17a banded: a Ctrl+click right of the spine is centered exactly', '-2,3', '-2,3');
  await ctrlClick('C17b', -4, 3);                                   expect('C17b banded: a Ctrl+click left of the spine is centered exactly', '-4,3', '-4,3');
  refState.clearSelection(); await wait(SLIDE);
  return { pass: results.every((r) => r.ok), results };
})()`;

const chrome = await launchChromium();
const cdp = new CDP(await newTabWsUrl(chrome.port));
await cdp.ready;
await cdp.send('Page.enable');
await cdp.send('Runtime.enable');

const errors = [];
cdp.on('Runtime.exceptionThrown', (p) => errors.push(p?.exceptionDetails?.text ?? 'exception'));
cdp.on('Runtime.consoleAPICalled', (p) => {
  if (p.type === 'error') errors.push(p.args.map(a => a.value ?? a.description).join(' '));
});

const loaded = new Promise((res) => { const off = cdp.on('Page.loadEventFired', () => { off(); res(); }); });
await cdp.send('Page.navigate', { url: URL });
await loaded;
await sleep(2500);
await cdp.send('Page.bringToFront'); /* the slide runs on rAF */

const out = await cdp.evalJSON(SCRIPT);
let exit = 0;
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
if (errors.length) console.log('\nCONSOLE ERRORS:\n  ' + errors.join('\n  '));
await chrome.stop();
process.exit(exit);
