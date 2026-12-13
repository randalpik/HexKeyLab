// Reverb node gate (docs/architecture/hkl.md → Reverb).
//
// check.mjs measures the impulse response; this gate runs the other half of
// apps/hkl/src/audio/reverb.ts, the nodes, in a browser's own Web Audio. Each
// case loads a fresh copy of the module, feeds a one-sample impulse through
// initReverb into an OfflineAudioContext (rendered to memory; no audio device
// is involved, and the launcher mutes Chromium besides), and compares what
// comes out, sample by sample, with the response the module itself builds,
// times the slider law, times the wet gain's glide from 0.
//
//   - an amount set before, and after, the audio exists
//   - amount 0: silence, and back to 0 after being on
//   - a one-channel input stays in its channel
//   - a level change (no rebuild) and a room change (a rebuild, after its delay)
//
// Needs no dev server: the module has no imports, so its source is handed to
// the page as text. It does not cover the toolbar slider or initAudio's wiring.
//
//   node test/reverb/nodes.mjs
//
// Exits non-zero on any failure.

import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { fileURLToPath } from 'node:url';
import { launchChromium, newTabWsUrl } from '../composer-test/lib/chromium.mjs';
import { openPage } from '../composer-test/lib/cdp.mjs';

const SOURCE = stripTypeScriptTypes(
  readFileSync(fileURLToPath(new URL('../../apps/hkl/src/audio/reverb.ts', import.meta.url)), 'utf8'),
);

/* Runs in the page. Returns one row per case: { name, ok, detail }. */
async function inPage(source) {
  const SR = 44100, SECONDS = 2.5, GLIDE_S = 0.02;
  let copies = 0;
  /* A new URL is a new module instance, with its own nodes and amount. */
  const load = () => import('data:text/javascript;charset=utf-8,' + encodeURIComponent(source + '\n// copy ' + (++copies)));

  async function render(left, right, setup) {
    const m = await load();
    const ctx = new OfflineAudioContext(2, SR * SECONDS, SR);
    const click = ctx.createBuffer(2, 8, SR);
    click.getChannelData(0)[0] = left;
    click.getChannelData(1)[0] = right;
    const src = ctx.createBufferSource();
    src.buffer = click;
    const feed = ctx.createGain(); /* stands in for highShelf; the dry path is left out */
    src.connect(feed);
    src.start(0);
    await setup(m, ctx, feed);
    const out = await ctx.startRendering();
    return { m, L: out.getChannelData(0), R: out.getChannelData(1) };
  }

  /* Largest difference between `got` and response × gain × glide, as a
     fraction of the expected peak. */
  function mismatch(got, response, gain) {
    let worst = 0, peak = 0;
    for (let i = 0; i < got.length; i++) {
      const want = (i < response.length ? response[i] : 0) * gain * (1 - Math.exp(-(i / SR) / GLIDE_S));
      worst = Math.max(worst, Math.abs(got[i] - want));
      peak = Math.max(peak, Math.abs(want));
    }
    return worst / peak;
  }
  const loudest = (x) => { let p = 0; for (let i = 0; i < x.length; i++) p = Math.max(p, Math.abs(x[i])); return p; };

  const rows = [];
  const row = (name, ok, detail) => rows.push({ name, ok, detail });
  const TOL = 2e-3;
  const matches = (name, r, room, amount) => {
    const [irL, irR] = r.m.buildRoomImpulse(SR, room);
    const g = r.m.wetGainFor(amount, room.topDb);
    const eL = mismatch(r.L, irL, g), eR = mismatch(r.R, irR, g);
    row(name, eL <= TOL && eR <= TOL, `L ${eL.toExponential(1)}, R ${eR.toExponential(1)} of peak (limit ${TOL})`);
  };

  {
    const r = await render(1, 1, (m, ctx, feed) => { m.setReverbAmount(100); m.initReverb(ctx, feed, ctx.destination); });
    matches('amount 100 set before the audio exists', r, r.m.DEFAULT_ROOM, 100);
  }
  {
    const r = await render(1, 1, (m, ctx, feed) => { m.initReverb(ctx, feed, ctx.destination); m.setReverbAmount(40); });
    matches('amount 40 set after the audio exists', r, r.m.DEFAULT_ROOM, 40);
  }
  {
    const r = await render(1, 1, (m, ctx, feed) => { m.initReverb(ctx, feed, ctx.destination); });
    const p = Math.max(loudest(r.L), loudest(r.R));
    row('amount 0 is silent', p === 0 && r.m.reverbAmount() === 0, `peak ${p}`);
  }
  {
    const r = await render(1, 1, (m, ctx, feed) => { m.setReverbAmount(100); m.initReverb(ctx, feed, ctx.destination); m.setReverbAmount(0); });
    const p = Math.max(loudest(r.L), loudest(r.R));
    row('back to 0 is silent', p <= 1e-6, `peak ${p}`);
  }
  {
    const r = await render(1, 0, (m, ctx, feed) => { m.setReverbAmount(100); m.initReverb(ctx, feed, ctx.destination); });
    const [irL] = r.m.buildRoomImpulse(SR, r.m.DEFAULT_ROOM);
    const e = mismatch(r.L, irL, r.m.wetGainFor(100, r.m.DEFAULT_ROOM.topDb));
    const p = loudest(r.R);
    row('a left-only input stays left', e <= TOL && p <= 1e-6, `L ${e.toExponential(1)} of peak, R peak ${p}`);
  }
  {
    const r = await render(1, 1, (m, ctx, feed) => { m.setReverbAmount(100); m.initReverb(ctx, feed, ctx.destination); m.setRoomParams({ topDb: -20 }); });
    matches('a level change applies at once', r, { ...r.m.DEFAULT_ROOM, topDb: -20 }, 100);
  }
  {
    const r = await render(1, 1, async (m, ctx, feed) => {
      m.setReverbAmount(100); m.initReverb(ctx, feed, ctx.destination);
      m.setRoomParams({ decayS: 0.5, preDelayMs: 40 });
      await new Promise((res) => setTimeout(res, 250)); /* past the rebuild delay */
    });
    matches('a room change rebuilds, and only the new room sounds', r, { ...r.m.DEFAULT_ROOM, decayS: 0.5, preDelayMs: 40 }, 100);
  }
  return rows;
}

const chrome = await launchChromium();
let rows = null, error = null;
try {
  const cdp = await openPage(await newTabWsUrl(chrome.port), 'data:text/html,<title>reverb nodes</title>', { waitMs: 200 });
  const res = await cdp.send('Runtime.evaluate', {
    expression: `(${inPage.toString()})(${JSON.stringify(SOURCE)})`,
    awaitPromise: true,
    returnByValue: true,
  });
  if (res.exceptionDetails) error = res.exceptionDetails.exception?.description ?? JSON.stringify(res.exceptionDetails);
  else rows = res.result.value;
  cdp.close();
} finally {
  await chrome.stop();
}

if (error || !rows) {
  console.log(`reverb-nodes: FAIL — the page threw: ${error}`);
  process.exit(1);
}
for (const r of rows) console.log(`  ${r.ok ? 'ok  ' : 'FAIL'} ${r.name} — ${r.detail}`);
const failed = rows.filter((r) => !r.ok).length;
if (failed) {
  console.log(`reverb-nodes: FAIL — ${failed} of ${rows.length} cases`);
  process.exit(1);
}
console.log(`reverb-nodes: PASS — ${rows.length} cases`);
