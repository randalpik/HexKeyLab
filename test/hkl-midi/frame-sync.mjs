// Hardware-free gate for whole-keyboard 55h color sync (Lumatone firmware 1.5.0, which HKL requires).
// Run with the repo's .js → .ts resolution hook:
// node --import ./test/orchestrator-smoke/register-ts.mjs test/hkl-midi/frame-sync.mjs
//
// Drives the real lumatone/sync.ts + lumatone/sysex.ts against a scripted device that
// ACKs only when told to, which is how the firmware behaves: a frame's ACK arrives
// once every board has its colors, and nothing else is in flight meanwhile.
import assert from 'node:assert/strict';

globalThis.window = globalThis;
globalThis.document = { getElementById: () => null };
globalThis.location = { search: '' }; // savePrefs reads it (the ?overlay build saves nothing)
// The slide runs on Date.now and requestAnimationFrame: both are driven by hand.
let now = 1_000_000;
Date.now = () => now;
let rafCb = null;
globalThis.requestAnimationFrame = (cb) => { rafCb = cb; return 1; };
globalThis.cancelAnimationFrame = () => { rafCb = null; };
const tick = () => { const cb = rafCb; rafCb = null; if (cb) cb(); };
const storage = new Map();
globalThis.localStorage = {
  getItem: (k) => (storage.has(k) ? storage.get(k) : null),
  setItem: (k, v) => storage.set(k, String(v)), removeItem: (k) => storage.delete(k),
};

const { midi } = await import('../../apps/hkl/src/state/midi.ts');
const { lumatone } = await import('../../apps/hkl/src/state/lumatone.ts');
const { selection } = await import('../../apps/hkl/src/state/selection.ts');
const { sysex } = await import('../../apps/hkl/src/lumatone/sysex.ts');
const { syncLumatoneColors, syncLumatoneKeyEffects, barycentric, sampleField,
        beginLumatoneSlide, cancelLumatoneSlide, REF_DIM_LED } = await import('../../apps/hkl/src/lumatone/sync.ts');
const { view } = await import('../../apps/hkl/src/state/view.ts');
const { setBoards34Swapped, sysexBoardFor, buildFrameSysEx, buildBoardRequestSysEx } =
  await import('../../apps/hkl/src/lumatone/protocol.ts');
const { lumatoneCell, lumatoneCells } = await import('../../apps/hkl/src/layout/physical.ts');
const { keyColorHex, lightenHex, HOVER_LIGHTEN } = await import('../../apps/hkl/src/render/colors.ts');
const { hexToOklab, oklabToHex } = await import('../../apps/hkl/src/lumatone/oklab.ts');
const { FIFTHS_CYCLE, FOURTHS_CYCLE } = await import('../../packages/shared/src/colors.ts');
const { setRefEditSource } = await import('../../apps/hkl/src/input/ref-edit.ts');
const { coordToMidi } = await import('../../packages/shared/src/freq.ts');
const { tuning } = await import('../../apps/hkl/src/state/tuning.ts');

let sent = [];
midi.midiOut = { send: (m) => sent.push(m) };
midi.midiIn = {}; // present, so the queue waits for real ACKs

const reply = (m, status = 1, extra = []) =>
  sysex.handleResponse(new Uint8Array([0xF0, 0x00, 0x21, 0x50, m[4], m[5], status, ...extra, 0xF7]));
const ackInFlight = (status = 1) => { const m = sysex.inFlight; assert(m, 'something in flight'); reply(m, status); return m; };
const drain = () => { while (sysex.inFlight) ackInFlight(); };
const cmds = (list) => list.map((m) => m[5]);
const isFrame = (m) => m[5] === 0x55;
const keyOf = (i) => { const [q, r] = lumatoneCell(i); return q + ',' + r; };
const base = () => Array.from({ length: 280 }, (_, i) => { const [q, r] = lumatoneCell(i); return keyColorHex(q, r); });
const lit = (hex) => lightenHex(hex, HOVER_LIGHTEN); // the canvas hover rule

function fresh(firmware) {
  cancelLumatoneSlide();
  sysex.cancel(); sent = [];
  selection.hoverKey = null;
  lumatone.autoSyncEnabled = true;
  lumatone.deviceColors = null;
  lumatone.fixedLayoutSent = false;
  lumatone.firmware = firmware;
  lumatone.keyEffects = true;
}

function checkFrame(m, colors) {
  assert.equal(m.length, 847, 'frame is exactly 847 bytes');
  assert.deepEqual([...m.slice(0, 6)], [0xF0, 0x00, 0x21, 0x50, 0x00, 0x55]);
  assert.equal(m[846], 0xF7);
  for (let i = 0; i < 280; i++) {
    const at = 6 + ((sysexBoardFor(Math.floor(i / 56)) - 1) * 56 + i % 56) * 3;
    const want = [1, 3, 5].map((a) => parseInt(colors[i].slice(a, a + 2), 16) >> 1);
    assert.deepEqual([...m.slice(at, at + 3)], want, `key ${i} at its SysEx board slot`);
  }
}

let checks = 0;
const ok = (label) => { checks++; console.log('  ✓ ' + label); };

// ── A: the version a device reports chooses nothing: the colors are one frame and hover
//    is mirrored whatever lumatone.firmware holds (HKL requires 1.5.0 and does not check) ──
for (const reported of [[1, 5, 0], [1, 4, 0], [2, 0, 0]]) {
  fresh(reported);
  syncLumatoneColors();
  drain();
  assert.equal(cmds(sent).filter((c) => c === 0x00).length, 280);
  assert.equal(cmds(sent).filter((c) => c === 0x01).length, 0, 'no per-key color message exists');
  assert.equal(sent.filter(isFrame).length, 1, 'one frame');
  assert.deepEqual(lumatone.deviceColors, base());
  sent = [];
  selection.hoverKey = keyOf(100);
  syncLumatoneKeyEffects();
  assert.equal(sent.length, 1, 'hover is mirrored');
  drain();
}
ok('the reported version chooses nothing: one frame, hover mirrored');

// ── B: connect sequence — the version query goes out first, the sync does not wait for it ──
for (const swap of [false, true]) {
  setBoards34Swapped(swap);
  fresh(null);
  let known = 0;
  sysex.queryFirmware(() => { known++; });
  syncLumatoneColors(); // built before the version is known: setup + one frame
  assert.equal(sent.length, 1, 'firmware query goes out first');
  reply(sysex.inFlight, 1, [1, 5, 0]);
  assert.equal(known, 1);
  assert.deepEqual(lumatone.firmware, [1, 5, 0]);
  drain();
  const c = cmds(sent);
  assert.equal(c.filter((x) => x === 0x00).length, 280, 'layout setup sent');
  assert(c.includes(0x0E) && c.includes(0x07), 'setup flags sent');
  assert.equal(c.filter((x) => x === 0x01).length, 0, 'no per-key colors');
  const frames = sent.filter(isFrame);
  assert.equal(frames.length, 1, 'exactly one frame');
  checkFrame(frames[0], base());
  assert(c.indexOf(0x55) > c.lastIndexOf(0x00), 'frame after the layout');
  assert.deepEqual(lumatone.deviceColors, base(), 'deviceColors take the whole frame on ACK');
  ok(`connect: setup, one frame, payload routed (swap ${swap ? 'on' : 'off'})`);
}
setBoards34Swapped(false);

// ── B2: the connect-time query is never answered (a Lumatone that is not answering yet
//    when its port appears). Nothing waits on the version: the colors go as one frame
//    and hover is mirrored. The queue's ACK timer is fired by hand. ──
{
  const realSet = globalThis.setTimeout, realClear = globalThis.clearTimeout;
  const timers = new Map(); let timerId = 0;
  globalThis.setTimeout = (cb) => { timers.set(++timerId, cb); return timerId; };
  globalThis.clearTimeout = (id) => { timers.delete(id); };
  try {
    fresh(null);
    let known = 0;
    sysex.queryFirmware(() => { known++; });
    assert.equal(timers.size, 1, 'the query waits on the ACK timer');
    const [id, expire] = [...timers.entries()][0];
    syncLumatoneColors();
    assert.equal(sent.length, 1, 'firmware query goes out first');
    assert.equal(sent[0][5], 0x31);
    timers.delete(id); expire(); // no answer: the queue moves on
    drain();
    assert.equal(known, 0, 'the version was never reported');
    assert.equal(lumatone.firmware, null);
    const c = cmds(sent);
    assert.equal(c.filter((x) => x === 0x00).length, 280, 'layout setup sent');
    assert.equal(c.filter((x) => x === 0x01).length, 0, 'no per-key colors');
    const frames = sent.filter(isFrame);
    assert.equal(frames.length, 1, 'exactly one frame');
    checkFrame(frames[0], base());
    assert.deepEqual(lumatone.deviceColors, base());
    sent = [];
    selection.hoverKey = keyOf(100);
    syncLumatoneKeyEffects();
    assert.equal(sent.length, 1, 'hover is mirrored');
    assert(isFrame(sent[0]));
    drain();
    assert.equal(timers.size, 0, 'no timer left behind');
  } finally {
    globalThis.setTimeout = realSet; globalThis.clearTimeout = realClear;
  }
  ok('unanswered version query: one frame, hover mirrored');
}

// ── C: latest wins, and the hovered key is highlighted ──
fresh([1, 5, 0]);
syncLumatoneColors(); drain(); sent = [];
const [k1, k2, k3] = [10, 140, 270];
selection.hoverKey = keyOf(k1); syncLumatoneKeyEffects();
assert.equal(sent.length, 1, 'first hover frame goes straight out');
selection.hoverKey = keyOf(k2); syncLumatoneKeyEffects();
selection.hoverKey = keyOf(k3); syncLumatoneKeyEffects();
assert.equal(sent.length, 1, 'nothing else on the wire while a frame is in flight');
const f1 = ackInFlight();
assert.equal(lumatone.deviceColors[k1], lit(base()[k1]), 'device state = acked frame');
assert.equal(sent.length, 2, 'one queued frame after the ACK');
const want3 = base(); want3[k3] = lit(want3[k3]);
checkFrame(sent[1], want3);
assert.equal(sent[1].cause, 'hover');
ackInFlight();
assert.equal(sysex.inFlight, null, 'k2 frame was superseded, never sent');
assert.deepEqual(lumatone.deviceColors, want3);
assert.notEqual(f1, sent[1]);
ok('latest wins: k2 frame superseded; hover key lightened by the canvas rule');

// ── D: hover returns to the in-flight state — the stale queued frame must not go out ──
sent = [];
selection.hoverKey = keyOf(k1); syncLumatoneKeyEffects();           // frame A in flight
selection.hoverKey = keyOf(k2); syncLumatoneKeyEffects();           // frame B queued
selection.hoverKey = keyOf(k1); syncLumatoneKeyEffects();           // back to A before A's ACK
ackInFlight();
assert.equal(sysex.inFlight, null, 'queued B dropped');
assert.equal(sent.length, 1);
const wantA = base(); wantA[k1] = lit(wantA[k1]);
assert.deepEqual(lumatone.deviceColors, wantA);
ok('return to in-flight state drops the stale queued frame');

// ── E: control messages survive a re-sync ──
sent = [];
selection.hoverKey = null; syncLumatoneKeyEffects();                // frame in flight
const query = buildBoardRequestSysEx(3, 0x3A);
sysex.enqueueControl(query);
selection.hoverKey = keyOf(k2); syncLumatoneKeyEffects();           // replaces the colors only
ackInFlight();
assert.equal(sysex.inFlight, query, 'control query sent next');
ackInFlight();
assert(isFrame(sysex.inFlight), 'then the newest frame');
ackInFlight();
ok('replaceQueue keeps queued control messages ahead of new colors');

// ── F: a frame answered ERROR does not update device state; the next sync resends ──
sent = [];
const before = lumatone.deviceColors.slice();
selection.hoverKey = keyOf(k3); syncLumatoneKeyEffects();
ackInFlight(3);
assert.deepEqual(lumatone.deviceColors, before, 'ERROR leaves device state alone');
syncLumatoneColors();
assert(isFrame(sysex.inFlight), 'resent');
ackInFlight();
assert.equal(lumatone.deviceColors[k3], lit(base()[k3]));
ok('ERROR (03h) frame is not counted and is resent');

// ── G: Hover checkbox off — no hover frames, and normal syncs still go out as frames ──
fresh([1, 5, 0]);
lumatone.keyEffects = false;
syncLumatoneColors(); drain(); sent = [];
selection.hoverKey = keyOf(k1); syncLumatoneKeyEffects();
assert.equal(sent.length, 0, 'hover is not mirrored with the checkbox off');
syncLumatoneColors();
assert.equal(sent.length, 0, 'a sync while hovering shows no highlight either');
lumatone.keyEffects = true;
syncLumatoneColors();                                          // what toggleLumatoneKeyEffects does
assert(isFrame(sysex.inFlight)); ackInFlight();
assert.equal(lumatone.deviceColors[k1], lit(base()[k1]), 'turning it on shows the current hover');
lumatone.keyEffects = false;
syncLumatoneColors(); ackInFlight();
assert.deepEqual(lumatone.deviceColors, base(), 'turning it off clears the highlight');
ok('Hover checkbox gates the mirror; toggling re-syncs both ways');

// ── I: barycentric sampling on the hex lattice ──
const weights = (q, r) => Object.fromEntries(barycentric(q, r).filter(([, , w]) => w > 1e-12)
  .map(([a, b, w]) => [a + ',' + b, w]));
assert.deepEqual(weights(3, -2), { '3,-2': 1 }, 'an integer point is its own cell');
assert.deepEqual(weights(0.5, 0), { '0,0': 0.5, '1,0': 0.5 }, 'edge midpoint');
assert.deepEqual(weights(0.5, 0.5), { '1,0': 0.5, '0,1': 0.5 }, 'the m3 diagonal is a triangle edge');
assert.deepEqual(weights(0.75, 0.75), { '1,1': 0.5, '1,0': 0.25, '0,1': 0.25 }, 'upper triangle');
let seed = 7;
const rnd = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32) * 20 - 10;
for (let n = 0; n < 2000; n++) {
  const q = rnd(), r = rnd(), ws = barycentric(q, r);
  assert(ws.every(([, , w]) => w >= -1e-12), 'weights are non-negative');
  assert(Math.abs(ws.reduce((a, [, , w]) => a + w, 0) - 1) < 1e-12, 'weights sum to 1');
  const lin = (a, b) => 3 * a - 2 * b + 5;
  assert(Math.abs(ws.reduce((acc, [a, b, w]) => acc + w * lin(a, b), 0) - lin(q, r)) < 1e-9,
         'a linear field is reproduced exactly');
}
for (const [q, r] of [[0.3, 0.7], [-1.2, 2.2], [4.9, -3.9]]) {
  const lo = weights(q - 1e-9, r), hi = weights(q + 1e-9, r);
  for (const k of new Set([...Object.keys(lo), ...Object.keys(hi)])) {
    assert(Math.abs((lo[k] ?? 0) - (hi[k] ?? 0)) < 1e-6, 'continuous across the diagonal');
  }
}
const two = (q, r) => (q === 0 && r === 0 ? '#000000' : '#c8c8c8');
const ch = (h) => [1, 3, 5].map((a) => parseInt(h.slice(a, a + 2), 16));
const near = (a, b, tol) => ch(a).every((v, i) => Math.abs(v - ch(b)[i]) <= tol);
assert(near(sampleField(0.5, 0, two), '#191919', 1), 'gray midpoint halves OKLab lightness (200 / 8 = 25)');
const steps = [...FIFTHS_CYCLE, ...FOURTHS_CYCLE];
const palette = steps.flatMap((h) => [h.l, h.d, h.sl, h.sd]);
for (const hex of palette) assert(near(oklabToHex(hexToOklab(hex)), hex, 1), `OKLab round trip ${hex}`);
for (const h of steps) {
  for (const [l, d] of [[h.l, h.d], [h.sl, h.sd]]) {
    const mid = sampleField(0.5, 0, (q, r) => (q === 0 && r === 0 ? l : d));
    const want = (hexToOklab(l)[0] + hexToOklab(d)[0]) / 2;
    assert(Math.abs(hexToOklab(mid)[0] - want) < 0.004, `dark/light halfway keeps mean lightness ${l}/${d}`);
  }
}
assert.equal(sampleField(2, 3, () => '#abcDEF'), '#abcDEF', 'a cell center returns the cell string verbatim');
ok('barycentric weights: exact cells, edges, diagonal, partition of unity, linear reproduction; OKLab blend keeps lightness');

// ── J: Ctrl+click slide on the frame path ──
const plain = (q, r) => keyColorHex(q, r);
const fieldAt = (aq, ar, color = plain) =>
  lumatoneCells.map(([u, v]) => sampleField(u + aq, v + ar, color));
fresh([1, 5, 0]);
syncLumatoneColors(); drain(); sent = [];
const [q0, r0] = [view.kbAnchorQ, view.kbAnchorR];
const setAnchor = (q, r) => { view.kbAnchorQ = q; view.kbAnchorR = r; }; // what reference.ts does first
const old = base();
setAnchor(q0 + 1, r0 + 1);                                     // M3 + P5: not an octave, so colors change
assert(base().filter((c, i) => c !== old[i]).length > 100, 'the move changes most keys');
beginLumatoneSlide(1, 1);
syncLumatoneColors();                                          // the remap's sync
assert.equal(sent.length, 0, 'the slide starts where the device is: no jump to the final layout');
assert(rafCb, 'slide tick scheduled');
now += 250; tick();                                            // smoothstep(0.5) = 0.5 → anchor + (0.5, 0.5)
assert(isFrame(sysex.inFlight));
assert.equal(sysex.inFlight.cause, 'slide');
assert.deepEqual(sysex.inFlight.frameColors, fieldAt(q0 + 0.5, r0 + 0.5), 'mid-slide frame = field at the eased anchor');
assert(sysex.inFlight.frameColors.filter((c, i) => c !== old[i] && c !== base()[i]).length > 100,
       'mid-slide colors are blends');
{
  // perceived lightness is redistributed, not created: each key's OKLab L is the
  // weighted mean of its cells' L (8-bit rounding and gamut clamping aside)
  let worst = 0;
  lumatoneCells.forEach(([u, v], i) => {
    const want = barycentric(u + q0 + 0.5, v + r0 + 0.5)
      .reduce((acc, [cq, cr, w]) => acc + w * hexToOklab(keyColorHex(cq, cr))[0], 0);
    worst = Math.max(worst, Math.abs(hexToOklab(sysex.inFlight.frameColors[i])[0] - want));
  });
  console.log(`    worst per-key OKLab L error mid-slide: ${worst.toFixed(4)}`);
  assert(worst < 0.01, 'every key keeps the weighted mean OKLab lightness of its cells');
}
ackInFlight();
now += 100; tick(); ackInFlight();                             // t = 350 ms
now += 200; tick();                                            // t = 550 ms: landed
assert.equal(rafCb, null, 'tick stops after landing');
drain();
assert.deepEqual(lumatone.deviceColors, base(), 'lands exactly on the new layout');
ok('slide: no jump at start, field-sampled mid frame, exact landing');

// redirect mid-slide: a second Ctrl+click starts from the interpolated anchor
sent = [];
setAnchor(q0 + 2, r0 + 2);
beginLumatoneSlide(1, 1);                                      // from (q0+1, r0+1) to (q0+2, r0+2)
now += 250; tick();                                            // anchor (q0+1.5, r0+1.5), in flight
const shown = sysex.inFlight.frameColors;
assert.deepEqual(shown, fieldAt(q0 + 1.5, r0 + 1.5));
setAnchor(q0 + 2, r0 + 3);
beginLumatoneSlide(0, 1);                                      // redirect at the same instant
syncLumatoneColors();
ackInFlight();
assert.equal(sysex.inFlight, null, 'a redirect starts from what the device shows: nothing new to send');
now += 600; tick(); drain();
assert.deepEqual(lumatone.deviceColors, base(), 'the redirected slide lands exactly');
ok('redirect mid-slide continues from the interpolated anchor');

// a snap mid-slide sends the exact layout
setAnchor(q0, r0);
beginLumatoneSlide(-2, -3);
now += 200; tick(); ackInFlight();
cancelLumatoneSlide();
assert.equal(rafCb, null);
syncLumatoneColors(); drain();
assert.deepEqual(lumatone.deviceColors, base(), 'snap lands exactly');
ok('cancel (snap) mid-slide sends the exact layout');

// hover rides the field: the hovered cell's lightening moves with it
selection.hoverKey = keyOf(140);
syncLumatoneColors(); drain();
const hcell = lumatoneCell(140);
setAnchor(q0 + 1, r0);
beginLumatoneSlide(1, 0);
now += 250; tick();
const lightened = (q, r) => (q + ',' + r === hcell.join(',') ? lit(keyColorHex(q, r)) : keyColorHex(q, r));
assert.deepEqual(sysex.inFlight.frameColors, fieldAt(q0 + 0.5, r0, lightened), 'hover cell blended like any cell');
cancelLumatoneSlide(); drain(); selection.hoverKey = null;
setAnchor(q0, r0);
ok('hover highlight slides with the field');

// with no device there is nothing to slide
{
  const out = midi.midiOut;
  midi.midiOut = null;
  setAnchor(q0 + 1, r0);
  beginLumatoneSlide(1, 0);
  assert.equal(rafCb, null, 'no slide without a device');
  setAnchor(q0, r0);
  midi.midiOut = out;
}
ok('no device: no slide');

// ── K: the ref-edit modifier dims the keys whose cell cannot be a ref (Key effects) ──
// The gate's own statement of both rules: a ref is valid iff its MIDI is in A0–C8, and
// an invalid key keeps REF_DIM_LED of each channel. The level is the device's own, set by
// eye, so the gate reads it; what it pins is that it is darker than the canvas's 50% cover.
assert(REF_DIM_LED > 0 && REF_DIM_LED < 0.5, 'the Lumatone dims further than the canvas');
const inRange = (q, r) => { const m = coordToMidi(q, r, tuning.mapping); return m >= 21 && m <= 108; };
const dim = (hex) => '#' + [1, 3, 5]
  .map((a) => Math.round(parseInt(hex.slice(a, a + 2), 16) * REF_DIM_LED).toString(16).padStart(2, '0')).join('');
const dimColor = (q, r) => (inRange(q, r) ? keyColorHex(q, r) : dim(keyColorHex(q, r)));
const dimmed = () => Array.from({ length: 280 }, (_, i) => dimColor(...lumatoneCell(i)));
const held = (on, source = 'keyboard') => { setRefEditSource(source, on); syncLumatoneKeyEffects('sync'); }; // init.ts's listener
fresh([1, 5, 0]);
setAnchor(q0, r0 + 7);                                         // ref at MIDI 106: the keyboard straddles C8
syncLumatoneColors(); drain(); sent = [];
const invalid = Array.from({ length: 280 }, (_, i) => !inRange(...lumatoneCell(i)));
const nInvalid = invalid.filter(Boolean).length;
assert(nInvalid > 20 && nInvalid < 260, `some keys are out of range, some in (${nInvalid} out)`);
held(true);
assert(isFrame(sysex.inFlight), 'the modifier going down sends a frame');
assert.equal(sysex.inFlight.cause, 'sync');
assert.deepEqual(sysex.inFlight.frameColors, dimmed(), 'invalid cells dimmed to the device level, valid ones untouched');
ackInFlight();
const [kOut, kIn] = [invalid.indexOf(true), invalid.indexOf(false)];
selection.hoverKey = keyOf(kOut); syncLumatoneKeyEffects();
{ const want = dimmed(); want[kOut] = dim(lit(base()[kOut]));
  assert.deepEqual(sysex.inFlight.frameColors, want, 'hover on a dimmed key: the dim applies to the lightened cell, the canvas\'s order'); }
ackInFlight();
selection.hoverKey = keyOf(kIn); syncLumatoneKeyEffects();
{ const want = dimmed(); want[kIn] = lit(base()[kIn]);
  assert.deepEqual(sysex.inFlight.frameColors, want, 'hover on a valid key is the plain hover'); }
ackInFlight();
selection.hoverKey = null; syncLumatoneKeyEffects(); drain();
ok(`modifier held: ${nInvalid} out-of-range keys dimmed to ${REF_DIM_LED} of their color; hover composes with it`);

setAnchor(q0, r0 + 6);                                         // a ref change while held
syncLumatoneColors(); drain();
assert.deepEqual(lumatone.deviceColors, dimmed(), 'the dim stays on the cells, not the keys');
setAnchor(q0, r0 + 7);
beginLumatoneSlide(0, 1);
now += 250; tick();
assert.deepEqual(sysex.inFlight.frameColors, fieldAt(q0, r0 + 6.5, dimColor), 'mid-slide: the field of dimmed cells');
now += 300; tick(); drain();
assert.deepEqual(lumatone.deviceColors, dimmed(), 'lands on the dimmed layout');
ok('the dim follows a ref change and rides the slide');

held(false); drain();
assert.deepEqual(lumatone.deviceColors, base(), 'released: every key restored');
setRefEditSource('keyboard', true); setRefEditSource('sus', true);
held(false); drain();                                          // the keyboard lets go, a pedal still holds
assert.deepEqual(lumatone.deviceColors, dimmed(), 'held while any source holds it');
held(false, 'sus'); drain();
assert.deepEqual(lumatone.deviceColors, base());
ok('release restores the colors; the modifier is held while any source holds it');

lumatone.keyEffects = false; sent = [];
held(true);
assert.equal(sent.length, 0, 'no dim with Key effects off');
syncLumatoneColors();
assert.equal(sent.length, 0, 'a sync while held shows no dim either');
lumatone.keyEffects = true;
syncLumatoneColors(); drain();                                 // what toggleLumatoneKeyEffects does
assert.deepEqual(lumatone.deviceColors, dimmed(), 'turning it on shows the dim');
lumatone.keyEffects = false;
syncLumatoneColors(); drain();
assert.deepEqual(lumatone.deviceColors, base(), 'turning it off clears it');
lumatone.keyEffects = true;
held(false);
setAnchor(q0, r0);
syncLumatoneColors(); drain();
ok('Key effects checkbox gates the dim');

// ── H: timings, Auto-sync off ──
const t = sysex.frameTimings();
assert(t.length >= 5 && t.every((x) => x.rtt >= 0 && x.sinceCause >= x.rtt - 1e-9));
assert(t.some((x) => x.cause === 'hover') && t.some((x) => x.cause === 'sync'));
sent = []; lumatone.autoSyncEnabled = false;
selection.hoverKey = keyOf(k1); syncLumatoneKeyEffects();
assert.equal(sent.length, 0, 'nothing without Auto-sync');
ok('frame timings recorded; Auto-sync off sends nothing');

// ── L: a running game's scene has the last word on each key (games/display.ts, games/scene.ts) ──
// The gate's own statement of the rule: a key whose whole tile is a white shape is #ffffff,
// a darkened key keeps GAME_DIM_LED of each channel of what it would otherwise show (the
// level is set by eye, so the gate reads it), and a key the scene leaves alone is untouched.
// A key partly under a shape is the OKLab blend of what it would show and white, by the
// share of its tile the shape covers. Both transports show it.
const { setGameScene, gameShowing, GAME_DIM_LED } = await import('../../apps/hkl/src/games/display.ts');
assert(GAME_DIM_LED > 0 && GAME_DIM_LED < 1, 'the game dim is a fraction');
const gameDim = (hex) => '#' + [1, 3, 5]
  .map((a) => Math.round(parseInt(hex.slice(a, a + 2), 16) * GAME_DIM_LED).toString(16).padStart(2, '0')).join('');
const look = (i) => (i % 7 === 0 ? 'white' : i % 7 === 1 ? 'normal' : 'dim');
const pictured = (colors, of = look) =>
  colors.map((c, i) => (of(i) === 'white' ? '#ffffff' : of(i) === 'normal' ? c : gameDim(c)));
// The same looks as a scene: white keys are whole-tile shapes, and every key but the
// untouched ones is darkened (under a white tile that shows nothing).
const sceneOf = (of) => () => ({
  dark: (i) => of(i) !== 'normal',
  shapes: Array.from({ length: 280 }, (_, i) => i).filter((i) => of(i) === 'white').map((key) => ({ kind: 'tile', key })),
});
const setGamePicture = (of) => setGameScene(of ? sceneOf(of) : null);
selection.hoverKey = null;
fresh([1, 5, 0]); lumatone.keyEffects = false;
setAnchor(q0, r0);
syncLumatoneColors(); drain(); sent = [];
assert(!gameShowing(), 'no game to begin with');
setGamePicture(look);
syncLumatoneColors();
assert.equal(sent.filter(isFrame).length, 1, 'the picture goes out as one frame');
assert.deepEqual(sysex.inFlight.frameColors, pictured(base()), 'white, untouched and dimmed keys');
drain(); sent = [];
syncLumatoneColors();
assert.equal(sent.length, 0, 'an unchanged picture sends nothing');
setAnchor(q0, r0 + 1);                                         // a ref change under a running game
beginLumatoneSlide(0, 1);
now += 250; tick();
assert.deepEqual(sysex.inFlight.frameColors, pictured(fieldAt(q0, r0 + 0.5)), 'mid-slide: the picture over the sliding field');
now += 300; tick(); drain();
assert.deepEqual(lumatone.deviceColors, pictured(base()), 'lands on the picture over the new layout');
setGamePicture(null);
syncLumatoneColors(); drain();
assert.deepEqual(lumatone.deviceColors, base(), 'the game gone: every key restored');
ok('a game picture: white, dimmed and untouched keys in one frame; it rides a ref slide; restored after');

setAnchor(q0, r0);

// A shape that is not a whole tile: a ball one key wide, on a key and then halfway to
// the next one. Each key blends toward white by its share, over its darkened color.
const { whiteShares } = await import('../../apps/hkl/src/games/scene.ts');
const { keyAt, keyPoint, neighbors } = await import('../../apps/hkl/src/games/board.ts');
const toWhite = (hex, w) => {
  const a = hexToOklab(hex), b = hexToOklab('#ffffff');
  return oklabToHex([0, 1, 2].map((j) => a[j] + (b[j] - a[j]) * w));
};
const shaped = (colors, share) => colors.map((c, i) => (share[i] > 0 ? toWhite(gameDim(c), share[i]) : gameDim(c)));
fresh([1, 5, 0]); lumatone.keyEffects = false;
const under = keyAt(2, 1), beside = keyAt(3, 1);
const [ux, uy] = keyPoint(under), [sx, sy] = keyPoint(beside);
const onKey = [{ kind: 'circle', x: ux, y: uy, r: 0.5 }];
const onShare = whiteShares(onKey);
assert(Math.abs(onShare[under] - Math.PI / (2 * Math.sqrt(3))) < 0.01, 'a ball on a key covers π/(2√3) = 90.7% of its tile');
assert.equal(onShare.filter((w) => w > 0).length, 1, 'and nothing of any other');
setGameScene(() => ({ dark: () => true, shapes: onKey }));
syncLumatoneColors(); drain();
assert.deepEqual(lumatone.deviceColors, shaped(base(), onShare), 'the key under the ball is blended toward white, the rest dimmed');
assert(lumatone.deviceColors[under] !== '#ffffff' && lumatone.deviceColors[under] !== gameDim(base()[under]), 'neither white nor dim');
const between = [{ kind: 'circle', x: (ux + sx) / 2, y: (uy + sy) / 2, r: 0.5 }];
const halfShare = whiteShares(between);
assert(Math.abs(halfShare[under] - halfShare[beside]) < 1e-9, 'halfway between two keys the ball is shared equally');
assert(halfShare[under] > 0.3 && halfShare[under] < 0.45 && neighbors(under).includes(beside), 'well under half each, on neighboring keys');
setGameScene(() => ({ dark: () => true, shapes: between }));
syncLumatoneColors(); drain();
assert.deepEqual(lumatone.deviceColors, shaped(base(), halfShare), 'both keys blended by their shares');
setGameScene(null);
syncLumatoneColors(); drain();
assert.deepEqual(lumatone.deviceColors, base(), 'restored');
ok('a shape between keys: each key blends toward white by the share of its tile under it');

// ── M: the idle refresh (lumatone/idle-refresh.ts) — with no Lumatone key down and none
//    touched for IDLE_REFRESH_QUIET_MS, each tick sends the current colors again, the one
//    frame HKL sends with nothing changed. The gate's own statement of "idle": the last
//    note-on or note-off is at least 2000 ms old and every key that went down came up. ──
const { lumatoneKeyTouched, forgetLumatoneTouches, idleRefreshTick, applyIdleRefresh, setIdleRefresh,
        IDLE_REFRESH_QUIET_MS, IDLE_REFRESH_PERIOD_MS } = await import('../../apps/hkl/src/lumatone/idle-refresh.ts');
assert.equal(IDLE_REFRESH_QUIET_MS, 2000); assert.equal(IDLE_REFRESH_PERIOD_MS, 1000);
fresh([1, 5, 0]); lumatone.keyEffects = false;
syncLumatoneColors(); drain(); sent = [];
assert.deepEqual(lumatone.deviceColors, base());
assert.equal(lumatone.idleRefresh, false, 'off by default');
idleRefreshTick(5_000_000);
syncLumatoneColors(); // in sync: the ordinary path has nothing to send
assert.equal(sent.length, 0);
ok('idle refresh off (the default): an idle tick sends nothing, and neither does a sync with nothing changed');

lumatone.idleRefresh = true;
idleRefreshTick(5_000_000);
assert.equal(sent.length, 1, 'one message');
checkFrame(sent[0], base());
idleRefreshTick(5_000_500);
assert.equal(sent.length, 1, 'nothing behind a frame still awaiting its ACK');
drain();
assert.deepEqual(lumatone.deviceColors, base());
assert.equal(sysex.frameTimings().at(-1).cause, 'refresh');
idleRefreshTick(5_001_000);
assert.equal(sent.length, 2, 'and again at the next tick');
checkFrame(sent[1], base()); drain(); sent = [];
ok('on and idle: every tick sends the unchanged colors as one frame, one in flight at a time');

lumatoneKeyTouched(139, true, 6_000_000);
idleRefreshTick(6_000_100); idleRefreshTick(6_060_000);
assert.equal(sent.length, 0, 'a key is down, however long ago it went down');
lumatoneKeyTouched(27, true, 6_060_000); lumatoneKeyTouched(139, false, 6_061_000);
idleRefreshTick(6_070_000);
assert.equal(sent.length, 0, 'another key is still down');
lumatoneKeyTouched(27, false, 6_070_000);
idleRefreshTick(6_070_001); idleRefreshTick(6_071_999);
assert.equal(sent.length, 0, 'released, but not yet quiet for 2000 ms');
idleRefreshTick(6_072_000);
assert.equal(sent.length, 1, 'quiet for 2000 ms');
checkFrame(sent[0], base()); drain(); sent = [];
ok('a key down holds the refresh off; it resumes 2000 ms after the last release');

lumatoneKeyTouched(5, true, 7_000_000);
forgetLumatoneTouches();
idleRefreshTick(7_001_999);
assert.equal(sent.length, 0, 'the touch still counts for the quiet time');
idleRefreshTick(7_002_000);
assert.equal(sent.length, 1, 'a key whose note-off went with the device no longer holds it off');
drain(); sent = [];
ok('a departure forgets the keys that were down');

lumatone.autoSyncEnabled = false;
idleRefreshTick(8_000_000);
lumatone.autoSyncEnabled = true; lumatone.keyCal = 'key';
idleRefreshTick(8_001_000);
lumatone.keyCal = 'idle';
const out = midi.midiOut; midi.midiOut = null;
idleRefreshTick(8_002_000);
midi.midiOut = out;
assert.equal(sent.length, 0);
selection.hoverKey = keyOf(7); lumatone.keyEffects = true;
idleRefreshTick(8_003_000);
assert.equal(sent.length, 1);
checkFrame(sent[0], base().map((c, i) => (i === 7 ? lit(c) : c)));
drain(); sent = [];
selection.hoverKey = null; lumatone.keyEffects = false;
syncLumatoneColors(); drain(); sent = [];
ok('it is the normal sync: silent with Auto-sync off, during a calibration and with no device; it sends what a sync would');

// The setting: saved, and a 1000 ms timer runs the tick only while it is on.
lumatone.idleRefresh = false;
const timers = [];
const realSet = globalThis.setInterval, realClear = globalThis.clearInterval;
const saved = (v) => [...storage.values()].some((x) => x.includes('"lumatoneIdleRefresh":' + v));
globalThis.setInterval = (fn, ms) => { timers.push({ fn, ms, on: true }); return timers.length; };
globalThis.clearInterval = (id) => { timers[id - 1].on = false; };
try {
  applyIdleRefresh(true);
  assert.equal(lumatone.idleRefresh, true);
  assert(!saved(true) && !saved(false), 'startup applies the saved setting without saving anything');
  applyIdleRefresh(true);
  assert.deepEqual(timers.map((x) => [x.ms, x.on]), [[1000, true]], 'one timer, however often it is applied');
  setIdleRefresh(false);
  assert.equal(lumatone.idleRefresh, false);
  assert.deepEqual(timers.map((x) => x.on), [false]);
  assert(saved(false) && !saved(true));
  setIdleRefresh(true);
  assert(saved(true) && !saved(false));
  assert.deepEqual(timers.map((x) => [x.ms, x.on]), [[1000, false], [1000, true]]);
  // The timer's own tick reads the real clock, so the last touch is put on it too.
  lumatoneKeyTouched(5, false, performance.now() - 1000);
  timers[1].fn();
  assert.equal(sent.length, 0, 'not yet quiet by the real clock');
  lumatoneKeyTouched(5, false, performance.now() - 2000);
  timers[1].fn();
  assert.equal(sent.length, 1, 'the timer runs the tick');
  checkFrame(sent[0], base()); drain(); sent = [];
  setIdleRefresh(false);
  assert.deepEqual(timers.map((x) => x.on), [false, false]);
} finally {
  globalThis.setInterval = realSet; globalThis.clearInterval = realClear;
}
ok('the setting is saved, and one 1000 ms timer runs the tick while it is on');

console.log(`frame-sync: ${checks} checks passed`);
