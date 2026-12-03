// HKL layout screenshots: one full-page PNG per toolbar combination, for
// before/after comparison of a change that must not move a pixel (or must move
// exactly the expected ones). Pair with compare-shots.py.
//
// Requires `pnpm dev` running (umbrella proxy at :5170). One headless Chromium,
// on a private overlay relay (isolatedHklUrl), closed with stop() at the end.
//
//   node test/hkl-inspect/layout-shots.mjs <outDir>
//   python3 test/hkl-inspect/compare-shots.py <dirA> <dirB> [<heatmapDir>]
//
// Matrix: every outline × rotation × Extend pattern at the default reference
// (A3), then the physical outlines (and None) under a shifted ref, which
// moves the keyboard anchor off (0, 0), then Vertical Freq under the other two
// mappings, then the Alignment views: the Lumatone and QWERTY outlines under
// every rotation with Left and Right, and the Piano / None outlines with Right
// (which must look as at Vertical), then the six sheared and inverted presets
// (shots 42-53: Lumatone and Piano outlines, Vertical Freq, at A3). Order
// matters: the ref, mapping and alignment steps change state that later
// shots inherit; shots 0-27 never set an alignment, so they compare against a
// run from before Alignment existed, and 0-41 against a run from before the
// presets.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { launchChromium, newTabWsUrl } from '../composer-test/lib/chromium.mjs';
import { CDP } from '../composer-test/lib/cdp.mjs';
import { isolatedHklUrl } from '../composer-test/lib/private-relay.mjs';

const outDir = process.argv[2];
if (!outDir) { console.error('usage: node test/hkl-inspect/layout-shots.mjs <outDir>'); process.exit(2); }
mkdirSync(outDir, { recursive: true });

const URL = await isolatedHklUrl(process.env.HKL_URL ?? 'http://localhost:5170/');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const OUTLINES = ['lumatone', 'qwerty', 'piano', 'none'];
const ROTATIONS = ['verticalFreq', 'lumatone', 'piano'];
const shots = [];
for (const outline of OUTLINES)
  for (const rotation of ROTATIONS)
    for (const extend of outline === 'none' ? [true] : [true, false])   /* None forces Extend on */
      shots.push({ outline, rotation, extend });
for (const outline of ['lumatone', 'qwerty', 'none'])
  for (const extend of outline === 'none' ? [true] : [true, false])
    shots.push({ outline, rotation: 'lumatone', extend, ref: [6, -3] });
shots.push({ outline: 'lumatone', rotation: 'verticalFreq', extend: true, ref: [6, -3], mapping: 'wickiHayden' });
shots.push({ outline: 'lumatone', rotation: 'verticalFreq', extend: true, ref: [6, -3], mapping: 'chromatic' });
for (const outline of ['lumatone', 'qwerty'])
  for (const rotation of ROTATIONS)
    for (const alignment of ['left', 'right'])
      shots.push({ outline, rotation, extend: true, alignment, mapping: 'euler', clearRef: true });
for (const outline of ['piano', 'none'])
  shots.push({ outline, rotation: 'lumatone', extend: true, alignment: 'right' });
for (const mapping of ['gerhard', 'janko', 'accordion', 'randal', 'park'])
  for (const outline of ['lumatone', 'piano'])
    shots.push({ outline, rotation: 'verticalFreq', extend: true, alignment: 'vertical', mapping, clearRef: true });

const chrome = await launchChromium();
const cdp = new CDP(await newTabWsUrl(chrome.port));
await cdp.ready;
await cdp.send('Page.enable');
await cdp.send('Runtime.enable');
const errors = [];
cdp.on('Runtime.exceptionThrown', (p) => errors.push(p?.exceptionDetails?.text ?? 'exception'));

const loaded = new Promise((res) => { const off = cdp.on('Page.loadEventFired', () => { off(); res(); }); });
await cdp.send('Page.navigate', { url: URL });
await loaded;
await cdp.evalJSON('document.fonts.ready.then(() => true)');
await sleep(2500);

/* Apply one shot's state through the toolbar (change events, as a user would)
   and the Composer bridge, then let the view settle. The ref is set the one way
   a page script can without a pointer: a layout sync (\`score-layout\`), whose
   ref goes to the manual slot like a Ctrl+click. It is a cell of the live
   mapping, so it is sent only under Euler; the shots that switch the mapping
   afterwards inherit it, carried to the new frame like any Ctrl+click. (Until
   2026-12-03 this was Composer's score-ref tier, \`set-score-ref\`; the file
   names keep "-ref6_-3".) clearRef sets it back to A3, which draws as no ref. */
const apply = (s) => `(async () => {
  const s = ${JSON.stringify(s)};
  const sel = (id, v) => { const e = document.getElementById(id); if (e.value !== v) { e.value = v; e.dispatchEvent(new Event('change')); } };
  const tick = (id, on) => { const c = document.getElementById(id); if (c.checked !== on) { c.checked = on; c.dispatchEvent(new Event('change')); } };
  if (s.mapping) sel('selMapping', s.mapping);
  const syncRef = (q, r) => {
    const ch = new BroadcastChannel('hkl-composer-bridge');
    ch.postMessage({ type: 'score-layout', reason: 'sync', layout: {
      mode: document.getElementById('selTuning').value, mapping: document.getElementById('selMapping').value,
      banded: document.getElementById('cbBanded').checked, ref: { q, r } } });
    ch.close();
  };
  if (s.clearRef) syncRef(0, 0);
  if (s.alignment) sel('selAlignment', s.alignment);
  sel('selOutline', s.outline);
  sel('selRotation', s.rotation);
  tick('cbExtend', s.extend);
  if (s.ref && document.getElementById('selMapping').value === 'euler') syncRef(s.ref[0], s.ref[1]);
  await new Promise((r) => setTimeout(r, 900));
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  return true;
})()`;

const manifest = [];
for (let i = 0; i < shots.length; i++) {
  const s = shots[i];
  await cdp.evalJSON(apply(s));
  const name = String(i).padStart(2, '0') + '-' + s.outline + '-' + s.rotation + '-' + (s.extend ? 'ext' : 'noext')
    + (s.ref ? '-ref' + s.ref.join('_') : '-a3') + (s.mapping ? '-' + s.mapping : '')
    + (s.alignment ? '-al_' + s.alignment : '') + '.png';
  const m = await cdp.send('Page.getLayoutMetrics');
  const { width, height } = m.cssContentSize;
  const shot = await cdp.send('Page.captureScreenshot', {
    format: 'png', captureBeyondViewport: true, clip: { x: 0, y: 0, width, height, scale: 1 },
  });
  writeFileSync(join(outDir, name), Buffer.from(shot.data, 'base64'));
  manifest.push({ name, ...s });
}
writeFileSync(join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 1));
console.log(`${manifest.length} shots → ${outDir}`);
if (errors.length) console.log('PAGE ERRORS:\n  ' + errors.join('\n  '));
await chrome.stop();
process.exit(errors.length ? 1 : 0);
