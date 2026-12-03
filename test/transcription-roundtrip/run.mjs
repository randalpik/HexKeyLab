#!/usr/bin/env node
// End-to-end round-trip for the .hkr → .hkc transcription pipeline.
//
// Faithful two-page test in one headless Chromium:
//   1. HKL page (/?hklrec=1): inject a synthetic recording, run the REAL
//      emitter via window.__hkl_rec.transcribe() → a .hkc MEI string.
//   2. Composer page (/composer/): load that string the way the import path
//      does (model.replaceDocument, which runs normalizeTies + normalizePlaceholders)
//      and assert the structural invariants a hand-edited score must satisfy.
//
// This is the regression guard for the emitter's measure/tie/note-record assembly and
// for the Composer-side import — neither is covered by the keystroke-driven
// Composer suite. Requires the dev proxy running (`pnpm dev`) at
// http://localhost:5170.
//
// Usage: node test/transcription-roundtrip/run.mjs

import { launchChromium, newTabWsUrl } from '../composer-test/lib/chromium.mjs';
import { openPage } from '../composer-test/lib/cdp.mjs';
import { INJECT_LIB } from '../composer-test/lib/runner-core.mjs';
import { isolatedHklUrl } from '../composer-test/lib/private-relay.mjs';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url)).replace(/\/$/, '');

const BASE = process.env.HKL_URL ?? 'http://localhost:5170';
const WAIT_MS = Number(process.env.WAIT_MS ?? 2500);

/* A small recording exercising chords, a treble/bass split, a note sustained
   across a bar line (→ a tie), and a trailing rest. bpmHint pins the tempo so
   the DP result is stable run-to-run. */
/* mapping: the recording's layout; at: Euler (q, r) → that layout's cell (Janko
   (2q + 3r, r), Randal (q + 3r, −r): the same note). A recording comes out as the
   pitches its keys sounded in its own layout, a custom one included, each note
   naming that layout as its state. */
const BUILD_AND_TRANSCRIBE = (mapping = 'euler', at = '(q, r) => [q, r]') => `
(() => {
  const snapshot = { tuning:'5', septimalEnabled:false, equalEnabled:false,
    septimalW:0, instrument:'piano', pedalMode:'sustain', refHz:220, mapping:'${mapping}', anchor:0, banded:true };
  const at = ${at};
  const N = (t,q0,r0,dur,v=90) => { const [q, r] = at(q0, r0); return [ {t,k:'on',q,r,v}, {t:t+dur,k:'off',q,r} ]; };
  const events = [].concat(
    N(0.0, 0,  1, 0.45), N(0.0, 0, -1, 0.45),  /* chord: treble + bass */
    N(0.5, 0,  0, 0.45),
    N(1.0, 1,  0, 0.45),
    N(1.5, 0,  1, 1.00),                        /* beat 4 → bar 2 beat 2: ties across the bar line */
    N(2.5, -1, 1, 0.45),
    N(3.0, 0,  0, 0.90)
  ).sort((a,b) => a.t - b.t);
  const session = { format:'hkr', version:1, createdAt:new Date().toISOString(),
    durationSec:4.0, timing:{ unit:'audioCtxSec', epoch:0 }, snapshot, events };
  if (!window.__hkl_rec) return { __error: '__hkl_rec hook missing (need ?hklrec=1)' };
  window.__hkl_rec.setSession(session);
  const res = window.__hkl_rec.transcribe({ numerator:4, bpmHint:120, title:'Round Trip' });
  return res && res.hkc ? res.hkc : { __error: 'transcribe returned no hkc' };
})()
`;

function assertExpr(hkc) {
  return `
  (() => {
    const m = window.__hkl_composer.model;
    const hkc = ${JSON.stringify(hkc)};
    try { m.replaceDocument(hkc); } catch (e) {
      return { ok:false, stage:'replaceDocument', detail:String(e && e.stack || e) };
    }
    window.__hkl_composer.reRender();
    const doc = m.getDoc();
    if (doc.querySelector('parsererror')) return { ok:false, stage:'parse', detail:'parsererror' };
    const notes = Array.from(doc.querySelectorAll('note'));
    const missingCoord = notes.filter((n) =>
      !n.hasAttribute('data-pitch') || !n.hasAttribute('data-fifth') || !n.hasAttribute('data-layout') || !n.hasAttribute('color')).length;
    const leftoverCells = notes.filter((n) => n.hasAttribute('data-q') || n.hasAttribute('data-r')).length;
    const tieCount = notes.filter((n) => n.getAttribute('tie')).length;
    const orphan = window.__test.assertNoTieOrphans();
    const ph = window.__test.assertPlaceholderInvariant
      ? window.__test.assertPlaceholderInvariant() : { ok:true };
    /* Origin spot-check: A3 (the pitch 1/1, "0,0,0,0") must spell as pname 'a', octave 3. */
    const origin = doc.querySelector('note[data-pitch="0,0,0,0"]');
    const originOk = origin
      ? (origin.getAttribute('pname') === 'a' && origin.getAttribute('oct') === '3') : null;
    /* Round-trip stability via the suite's helper (placeholder xml:ids are
       regenerated on every load by design, so it strips them before comparing). */
    const rt = window.__test.runRoundTrip();
    return {
      ok:true,
      measures: doc.querySelectorAll('measure').length,
      noteCount: notes.length,
      missingCoord, leftoverCells, tieCount, orphan, ph, originOk,
      roundtripStable: rt.ok,
    };
  })()
  `;
}

async function main() {
  const browser = await launchChromium();
  let exitCode = 0;
  try {
    /* 1 — emit a .hkc from a real recording on the HKL page. */
    const hklCdp = await openPage(await newTabWsUrl(browser.port), await isolatedHklUrl(BASE + '/?hklrec=1'), { waitMs: WAIT_MS });
    const hkc = await hklCdp.evalJSON(BUILD_AND_TRANSCRIBE());
    const hkcJanko = await hklCdp.evalJSON(BUILD_AND_TRANSCRIBE('janko', '(q, r) => [2 * q + 3 * r, r]'));
    const hkcRandal = await hklCdp.evalJSON(BUILD_AND_TRANSCRIBE('randal', '(q, r) => [q + 3 * r, -r]'));
    /* custom layouts from the layout builder (division 6, shear −2; division 12 inverted) */
    const hkcPlain = await hklCdp.evalJSON(BUILD_AND_TRANSCRIBE('6:-2', '(q, r) => [2 * q - 2 * r, r]'));
    const hkcInverted = await hklCdp.evalJSON(BUILD_AND_TRANSCRIBE('12:0:i', '(q, r) => [4 * q + 12 * r, -r]'));
    hklCdp.close();
    if (typeof hkc !== 'string') {
      console.error('FAIL — emit stage:', hkc && hkc.__error ? hkc.__error : JSON.stringify(hkc));
      await browser.stop();
      process.exit(1);
    }
    if (!hkc.includes('<measure') || !hkc.includes('data-pitch')) {
      console.error('FAIL — emitted .hkc missing <measure>/data-pitch');
      console.error(hkc.slice(0, 500));
      await browser.stop();
      process.exit(1);
    }

    /* 2 — load it into Composer and assert. */
    const cmpCdp = await openPage(await newTabWsUrl(browser.port), BASE + '/composer/', { waitMs: WAIT_MS });
    await cmpCdp.evalJSON(INJECT_LIB);
    const r = await cmpCdp.evalJSON(assertExpr(hkc));
    /* What each recorded key sounds, from the shared record module itself (not the
       emitter's note builder): [pitch, inverted] per Euler cell of the recording,
       for each layout. */
    const EULER_CELLS = [[0, 1], [0, -1], [0, 0], [1, 0], [-1, 1]];
    const expected = await cmpCdp.evalJSON(`(async () => {
      const rec = await import('/composer/@fs' + ${JSON.stringify(REPO_ROOT)} + '/packages/shared/src/record.ts');
      const out = {};
      for (const [mapping, at] of [['euler', (q, r) => [q, r]], ['janko', (q, r) => [2 * q + 3 * r, r]], ['randal', (q, r) => [q + 3 * r, -r]],
        ['6:-2', (q, r) => [2 * q - 2 * r, r]], ['12:0:i', (q, r) => [4 * q + 12 * r, -r]]]) {
        out[mapping] = ${JSON.stringify(EULER_CELLS)}.map(([q, r]) => { const [a, b] = at(q, r);
          const x = rec.recordAt(a, b, { mode: '5', mapping, anchor: 0, banded: true }); return rec.pitchKey(x) + (x.invert ? '|1' : '|'); });
      }
      return out;
    })()`);
    cmpCdp.close();

    const checks = [];
    const check = (name, ok, detail) => { checks.push({ name, ok, detail }); if (!ok) exitCode = 1; };
    if (!r || r.__error) {
      console.error('FAIL — assert stage threw:', r && r.__error ? r.__error : JSON.stringify(r));
      await browser.stop();
      process.exit(1);
    }
    check('replaceDocument + parse', r.ok === true, r.stage + ': ' + (r.detail ?? ''));
    if (r.ok) {
      check('measure count ≥ 2', r.measures >= 2, 'got ' + r.measures);
      check('all notes carry data-pitch/data-fifth/data-layout/color', r.missingCoord === 0, r.missingCoord + ' missing');
      check('no note carries a lattice cell', r.leftoverCells === 0, r.leftoverCells + ' with data-q/data-r');
      check('no tie orphans', r.orphan && r.orphan.ok, r.orphan && r.orphan.detail);
      check('placeholder invariant', r.ph && r.ph.ok, r.ph && r.ph.detail);
      check('origin (the pitch 0,0,0,0) spells A3', r.originOk === true, r.originOk === null ? 'no note at the origin pitch' : 'origin note mis-spelled');
      check('serialize round-trip stable', r.roundtripStable === true, 'serialize drift');
      /* Every recording (Euler; Janko, sheared; Randal, inverted; two layout-builder custom
         layouts): each note is the pitch its key sounded in the recording's own layout, with
         that layout's orientation, and names one layout state, the recording's mode, mapping and
         banding (no ref, no alignment: a take records neither). The spelled notes are the Euler
         recording's. */
      const fieldsOf = (x, fields) => (x.match(/<note\b[^>]*>/g) ?? []).map((t) => fields
        .map((a) => (t.match(new RegExp(' ' + a + '="([^"]*)"')) ?? [])[1] ?? ''));
      const spelled = (x) => fieldsOf(x, ['pname', 'accid', 'oct']).map((f) => f.join('/')).sort().join(' ');
      const pitchSet = (x) => [...new Set(fieldsOf(x, ['data-pitch', 'data-inv']).map((f) => f.join('|')))].sort().join(' ');
      for (const [name, x, mapping] of [
        ['Euler', hkc, 'euler'],
        ['Janko', hkcJanko, 'janko'],
        ['Randal', hkcRandal, 'randal'],
        ['Custom 6:-2', hkcPlain, '6:-2'],
        ['Custom 12:0:i', hkcInverted, '12:0:i'],
      ]) {
        const isText = typeof x === 'string';
        const rows = isText ? (x.match(/<hkl:layout\b[^>]*>/g) ?? []) : [];
        const row = rows[0] ?? '';
        check(name + ' recording → one layout state, its own mode, mapping and banding',
          rows.length === 1 && row.includes('mode="5"') && row.includes('mapping="' + mapping + '"') && row.includes('banded="true"')
            && !row.includes(' ref=') && !row.includes(' alignment='),
          isText ? rows.join(' ') || 'no <hkl:layout> row' : JSON.stringify(x));
        const id = (row.match(/ id="([^"]*)"/) ?? [])[1];
        const named = isText ? fieldsOf(x, ['data-layout']).every(([l]) => l === id) : false;
        check(name + ' recording → every note names that state', named, 'row id ' + id);
        check(name + ' recording → the same spelled notes', isText && spelled(x) === spelled(hkc),
          isText ? spelled(x) + ' vs ' + spelled(hkc) : JSON.stringify(x));
        const want = [...new Set(expected[mapping])].sort().join(' ');
        check(name + ' recording → the pitches its keys sounded', isText && pitchSet(x) === want,
          isText ? pitchSet(x) + ' vs ' + want : JSON.stringify(x));
      }
      if (r.tieCount === 0) {
        console.warn('  ! warning: no ties in output — tie path not exercised this run');
      }
    }

    for (const c of checks) {
      console.log((c.ok ? '  ✓ ' : '  ✗ ') + c.name + (c.ok ? '' : '  — ' + c.detail));
    }
    console.log(exitCode === 0
      ? `\nPASS  (${r.measures} measures, ${r.noteCount} notes, ${r.tieCount} tied)`
      : '\nFAIL');
  } finally {
    await browser.stop();
  }
  process.exit(exitCode);
}

main().catch((e) => { console.error(e); process.exit(1); });
