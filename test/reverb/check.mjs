// Reverb room gate (docs/architecture/hkl.md → Reverb).
//
// The room is an impulse response synthesized by buildRoomImpulse
// (apps/hkl/src/audio/reverb.ts). This gate measures the response itself, with
// no audio and no browser, against what its parameters say:
//
//   - the decay time at 500 Hz, 4 kHz and 8 kHz (a line fitted to the level of
//     a narrow band over time)
//   - the level: a power gain of 1 between the low cut and 1 kHz
//   - the low cut, the pre-delay, the length
//   - two uncorrelated channels, identical from one build to the next
//   - the slider law (wetGainFor) and the amount clamp
//
// It does not judge how the room sounds. The nodes (initReverb,
// setReverbAmount) need an AudioContext: test/reverb/nodes.mjs.
//
//   node --import ./test/orchestrator-smoke/register-ts.mjs test/reverb/check.mjs
//
// Exits non-zero on any failure.

import {
  DEFAULT_ROOM, REVERB_MAX, buildRoomImpulse, clampReverbAmount, decayAt, wetGainFor,
} from '../../apps/hkl/src/audio/reverb.ts';

let checks = 0;
const failures = [];
function check(name, ok, detail) {
  checks++;
  if (!ok) failures.push(`${name}: ${detail}`);
}
const dB = (x) => 10 * Math.log10(x);

/* |DFT|² of x[from, from+n) at `freq`, optionally Hann-windowed. */
function powerAt(x, from, n, freq, sr, hann) {
  const w = 2 * Math.PI * freq / sr;
  const cw = Math.cos(w), sw = Math.sin(w);
  let cr = 1, ci = 0, re = 0, im = 0;
  for (let i = 0; i < n; i++) {
    const v = hann ? x[from + i] * (0.5 - 0.5 * Math.cos(2 * Math.PI * i / n)) : x[from + i];
    re += v * cr; im -= v * ci;
    const nr = cr * cw - ci * sw;
    ci = cr * sw + ci * cw;
    cr = nr;
  }
  return re * re + im * im;
}

/* Mean power gain over [lo, hi] Hz: the mean of |H(f)|² at evenly spaced
   frequencies, the response taken whole. */
function meanGain(x, sr, lo, hi, count) {
  let sum = 0;
  for (let i = 0; i < count; i++) sum += powerAt(x, 0, x.length, lo + (hi - lo) * i / (count - 1), sr, false);
  return sum / count;
}

/* Decay time (RT60) around `freq`: the level of a narrow band in Hann-windowed
   frames, in dB over time, and the slope of the line through it. Fitted from
   `startS` after the pre-delay until the band has fallen `spanDb`. */
function decayTime(x, sr, freq, preSamples, spanDb = 40) {
  const N = 2048, hop = 512, around = 8;
  const t = [], level = [];
  for (let at = preSamples + Math.round(0.06 * sr); at + N <= x.length; at += hop) {
    let p = 0;
    for (let k = -around; k <= around; k++) p += powerAt(x, at, N, freq + k * 2 * sr / N, sr, true);
    t.push(at / sr); level.push(dB(p));
  }
  let n = 0;
  while (n < level.length && level[n] > level[0] - spanDb) n++;
  let st = 0, sl = 0, stt = 0, stl = 0;
  for (let i = 0; i < n; i++) { st += t[i]; sl += level[i]; stt += t[i] * t[i]; stl += t[i] * level[i]; }
  const slope = (n * stl - st * sl) / (n * stt - st * st);
  return -60 / slope;
}

function correlation(a, b) {
  let ab = 0, aa = 0, bb = 0;
  for (let i = 0; i < a.length; i++) { ab += a[i] * b[i]; aa += a[i] * a[i]; bb += b[i] * b[i]; }
  return ab / Math.sqrt(aa * bb);
}

function measure(label, sr, room) {
  const t0 = performance.now();
  const [L, R] = buildRoomImpulse(sr, room);
  const ms = performance.now() - t0;
  const pre = Math.round(room.preDelayMs * sr / 1000);
  const report = { label, ms: ms.toFixed(0), seconds: (L.length / sr).toFixed(3) };

  check(`${label} length`, L.length === R.length
    && L.length / sr >= room.preDelayMs / 1000 + room.decayS
    && L.length / sr <= room.preDelayMs / 1000 + room.decayS + 0.05,
    `${(L.length / sr).toFixed(3)} s for pre-delay ${room.preDelayMs} ms + decay ${room.decayS} s`);

  [['L', L], ['R', R]].forEach(([name, x]) => {
    let silent = true;
    for (let i = 0; i < pre; i++) if (x[i] !== 0) { silent = false; break; }
    check(`${label} ${name} pre-delay`, silent, 'a sample before the pre-delay is not 0');
    let early = 0;
    for (let i = pre; i < pre + 1024; i++) early += x[i] * x[i];
    check(`${label} ${name} tail starts at the pre-delay`, early > 0, 'silent after the pre-delay');
    let finite = true;
    for (let i = 0; i < x.length; i++) if (!Number.isFinite(x[i])) { finite = false; break; }
    check(`${label} ${name} finite`, finite, 'a sample is not finite');

    /* Level: power gain 1 (0 dB) on the reference band. */
    const plateau = dB(meanGain(x, sr, 500, 1000, 500));
    check(`${label} ${name} level`, Math.abs(plateau) <= 0.6, `${plateau.toFixed(2)} dB on 500–1000 Hz, want 0 ± 0.6`);
    report[`${name} level dB`] = plateau.toFixed(2);

    /* Low cut: an octave below the corner, a 12 dB/octave cut is 12.3 dB down. */
    if (room.lowCutHz > 0) {
      const f = room.lowCutHz / 2;
      const low = dB(meanGain(x, sr, f * 0.85, f * 1.15, 120)) - plateau;
      check(`${label} ${name} low cut`, low <= -9 && low >= -16, `${low.toFixed(1)} dB at ${f} Hz re the reference band, want −12.3 (−16…−9)`);
      report[`${name} low cut dB`] = low.toFixed(1);
    }

    /* Decay time per band, against the room's own rule. */
    for (const f of [500, 4000, 8000]) {
      const want = decayAt(f, room);
      const got = decayTime(x, sr, f, pre);
      check(`${label} ${name} decay ${f} Hz`, Math.abs(got / want - 1) <= 0.08, `${got.toFixed(3)} s, want ${want.toFixed(3)} ± 8%`);
      report[`${name} RT60 ${f}`] = `${got.toFixed(2)}/${want.toFixed(2)}`;
    }
  });

  const rho = correlation(L, R);
  check(`${label} channels uncorrelated`, Math.abs(rho) <= 0.05, `correlation ${rho.toFixed(3)}, want within ±0.05`);
  report.correlation = rho.toFixed(3);
  return { L, R, report };
}

/* The room as shipped, at the context's rate. */
const shipped = measure('default 44.1k', 44100, DEFAULT_ROOM);
console.log(shipped.report);

/* Times are in seconds, whatever the sample rate. */
console.log(measure('default 48k', 48000, DEFAULT_ROOM).report);

/* A different room: the parameters are what set the result. */
console.log(measure('long dark 44.1k', 44100, { decayS: 3, hfRatio: 0.3, preDelayMs: 45, lowCutHz: 300, topDb: -8 }).report);

/* The 8 kHz decay rule itself. */
check('decayAt 8 kHz', Math.abs(decayAt(8000, DEFAULT_ROOM) - DEFAULT_ROOM.decayS * DEFAULT_ROOM.hfRatio) < 1e-12, 'not decayS × hfRatio');
check('decayAt below 1 kHz', decayAt(200, DEFAULT_ROOM) === DEFAULT_ROOM.decayS && decayAt(1000, DEFAULT_ROOM) === DEFAULT_ROOM.decayS, 'not decayS');

/* Same room every build; a different seed is a different noise. */
{
  const [L2, R2] = buildRoomImpulse(44100, DEFAULT_ROOM);
  let same = L2.length === shipped.L.length;
  for (let i = 0; same && i < L2.length; i++) if (L2[i] !== shipped.L[i] || R2[i] !== shipped.R[i]) same = false;
  check('deterministic', same, 'two builds of the default room differ');
  const [L3] = buildRoomImpulse(44100, DEFAULT_ROOM, 12345);
  let differs = false;
  for (let i = 0; i < L3.length; i++) if (L3[i] !== shipped.L[i]) { differs = true; break; }
  check('seed changes the noise', differs, 'a different seed gave the same response');
}

/* The slider law. */
{
  const top = DEFAULT_ROOM.topDb;
  const gdb = (a) => 20 * Math.log10(wetGainFor(a, top));
  check('amount 0 is off', wetGainFor(0, top) === 0, `gain ${wetGainFor(0, top)}`);
  check('amount 1', Math.abs(gdb(1) - -36) < 1e-9, `${gdb(1)} dB, want −36`);
  check('amount max', Math.abs(gdb(REVERB_MAX) - top) < 1e-9, `${gdb(REVERB_MAX)} dB, want ${top}`);
  let steps = true;
  const step = (top - -36) / (REVERB_MAX - 1);
  for (let a = 2; a <= REVERB_MAX; a++) if (Math.abs(gdb(a) - gdb(a - 1) - step) > 1e-9) steps = false;
  check('linear in dB', steps, 'a step between amounts is not constant in dB');
  check('clamp', clampReverbAmount(-5) === 0 && clampReverbAmount(250) === REVERB_MAX && clampReverbAmount(41.6) === 42
    && clampReverbAmount(NaN) === 0 && clampReverbAmount('50') === 0 && clampReverbAmount(undefined) === 0,
    'clampReverbAmount let an out-of-range or non-numeric value through');
}

if (failures.length) {
  console.log(`reverb-check: FAIL — ${failures.length} of ${checks} checks`);
  for (const f of failures) console.log('  ' + f);
  process.exit(1);
}
console.log(`reverb-check: PASS — ${checks} checks`);
