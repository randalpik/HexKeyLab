// Per-scenario orchestration. Resets the page to a fresh composer document,
// runs the fixture's setup snippet, then runs each requested invariant
// against the resulting state. Returns a structured result for the runner
// to aggregate.

import { CURSOR_TRACE_FN } from './cursor-trace.mjs';
import { ASSERTION_LIB } from './assertions.mjs';
import { SCROLL_SETTLE } from './scroll-helpers.mjs';

/** Reset Composer to a blank document. Replaces the document with a
 *  fresh empty MEI seed (faster than reloading), then walks through the
 *  ambient state machines that aren't owned by the model:
 *    - input.ts's mode / cursorMode / pending hairpin / pending tuplet
 *    - main.ts's lastHeldKeys (cleared via a held-keys: [] bridge event)
 *    - the score's scroll position (#score scrollLeft/scrollTop)
 *  Without these resets, state leaks across fixtures: a prior fixture
 *  pressing the Insert key leaves `mode='overwrite'` set for the next,
 *  and a prior bridge held-keys event leaves notes "held" indefinitely. */
export const RESET_SNIPPET = `
(() => {
  /* Close any modal <dialog> a fixture opened (Setup, etc.). showModal()
   * traps focus + overlays the page, so an unclosed dialog blocks keyboard
   * input for every subsequent fixture (the page is not reloaded between
   * fixtures). close() fires the dialog's 'close' handler, detaching its
   * listeners cleanly. */
  document.querySelectorAll('dialog[open]').forEach((d) => { try { d.close(); } catch (e) {} });

  /* Un-poison SVGTSpanElement.prototype.getBBox. engr_titleBlockWithoutTspanBBox
   * makes it throw to reproduce Gecko, where a tspan has no usable getBBox —
   * the defect that let the composer credit land on the title's own line. The
   * page is shared between fixtures and the override would outlive a setup
   * that threw before restoring, so the reset owns it (same reasoning as the
   * dialog close above). */
  if (window.__hklOrigTspanBBox) {
    SVGTSpanElement.prototype.getBBox = window.__hklOrigTspanBBox;
    delete window.__hklOrigTspanBBox;
  }

  /* Fresh model. */
  const old = window.__hkl_composer.model;
  const cls = old.constructor;
  const fresh = new cls();
  old.replaceDocument(fresh.serialize());
  /* HEJI accidentals are ON by default in a fresh document (2026-10-05). The
   * fixtures and their visual baselines were authored when the default was
   * off — a note at a comma-bearing cell in the default Ptolemaic mode would
   * otherwise grow an arrow in ~45 baselines that are not about HEJI. Pin
   * the shared document off; HEJI fixtures opt in with setHejiEnabled(true),
   * and heji_default_on probes the real default on a fresh instance. */
  old.setHejiEnabled(false);
  old.setVoice(1);
  old.setCursor(0);

  /* Reset input state (the input.ts module-private \`state\` object is
   * the same reference returned by inputState() — runtime-mutable). */
  const inp = window.__hkl_composer.inputState();
  inp.mode = 'insert';
  inp.cursorMode = 'voice';
  inp.duration = '4';
  inp.pendingHairpin = null;
  inp.pendingTuplet = null;
  inp.pendingSlur = null;
  inp.exprCursor = { index: 0, stops: [] };
  inp.chordInternalSel = null;
  inp.selection = null;

  /* Clear undo/redo history between fixtures so cross-fixture state doesn't
   * survive Ctrl+Z and pollute later assertions. */
  if (window.__hkl_composer.history) window.__hkl_composer.history.clear();

  /* Reset main.ts module state (isPlaying, hklConnected, etc.) that we can't
   * reach via the model or input handles. Fixtures that start playback or
   * fire sendHklHello() would otherwise leak that state into every
   * subsequent fixture. */
  if (window.__hkl_composer.__testReset) window.__hkl_composer.__testReset();
  /* __testReset ends playback only when main.ts is playing; a fixture that
   * drives the cursor directly (c.setPlaybackMode(true) to pin a playback-bar
   * render) bypasses that, and would hide the editing cursor in every later
   * fixture. Clear the cursor's own playback mode unconditionally. */
  if (window.__hkl_composer.cursor) window.__hkl_composer.cursor.setPlaybackMode(false);

  /* Clear held keys via a bridge broadcast — main.ts's bridge.on
   * handler is the only writer to lastHeldKeys. The test-side mock
   * channel is a different BroadcastChannel instance, so its sends
   * reach Composer's listener like real HKL traffic. */
  if (window.__bridgeMock) {
    window.__bridgeMock.setLayout(); /* the mock HKL back in its default layout */
    window.__bridgeMock.sendHeldKeys([]);
  }

  /* Reset score scroll. */
  const score = document.getElementById('score');
  if (score) { score.scrollLeft = 0; score.scrollTop = 0; }

  /* Reset the renderer's full-engrave duration memory: predictNextRenderHeavy
   * gates render DEFERRAL (badge + double-rAF) on the PREVIOUS render's
   * duration, so one heavy fixture would flip every subsequent fixture's
   * renders from synchronous to deferred — changing their timing against
   * recorded visual baselines and breaking read-right-after-reRender
   * assertions. Each fixture starts with a clean (synchronous) slate; its own
   * renders may still earn deferral within the fixture. */
  window.__hkl_composer.renderer['lastFullMs'] = {};

  /* Reset renderer view mode + theme AND the #score view/theme CSS classes so
   * a fixture that switches to scroll or dark/transparent doesn't leak its
   * rendering into later fixtures (their visual baselines + cursor-trace pixel
   * reads would otherwise drift). The renderer mode and the #score class are
   * tracked separately (handlers normally keep them in sync), so reset must
   * restore both. Also clear the persisted view/theme keys, since fixtures that
   * exercise the dropdown handlers write localStorage, which would otherwise
   * make Composer boot in scroll/dark on the next page load. */
  if (window.__hkl_composer.renderer) {
    window.__hkl_composer.renderer.setViewMode('page');
    window.__hkl_composer.renderer.setTheme('light');
    /* Zoom too: a fixture that zooms left the next one at its zoom, and a
       zoom fixture then saw its setZoom as a no-op (2026-10-09). */
    if (window.__hkl_composer.renderer.getZoom() !== 100) window.__hkl_composer.renderer.setZoom(100);
  }
  if (score) {
    score.classList.add('view-page');
    score.classList.remove('view-scroll', 'theme-transparent');
  }
  try {
    localStorage.removeItem('hkl.composer.viewMode');
    localStorage.removeItem('hkl.composer.theme');
  } catch { /* ignore */ }

  window.__hkl_composer.reRender();
  return true;
})()
`;

/** Await a render that `reRender()` deferred behind the heavy-render badge
 *  (double-rAF + setTimeout): on that path reRender() RETURNS BEFORE RENDERING,
 *  so a fixture reading splice/derive state straight afterwards samples the
 *  PREVIOUS render's outcome. Resolves immediately when nothing is pending, so
 *  it is free to call on the synchronous path too. Returns true if it settled,
 *  false on timeout. */
const WAIT_FOR_RENDER = `async (maxMs = 4000) => {
  const H = window.__hkl_composer;
  if (!H || typeof H.renderPending !== 'function') return true;
  const t0 = Date.now();
  while (H.renderPending() && Date.now() - t0 < maxMs) {
    await new Promise((r) => setTimeout(r, 10));
  }
  /* One rAF pair after it lands so the SVG metrics assertions read are settled
     (mirrors the runner's own post-render wait). */
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))));
  return !H.renderPending();
}`;

/** Inject the assertion library and the cursor-trace fn under fixed names.
 *  NB: parenthesize the embedded expressions to defeat ASI — a newline
 *  between `return` and a `(` would be parsed as `return;` followed by an
 *  unreachable expression statement. */
export const INJECT_LIB = `
(() => {
  window.__cursorTrace = (${CURSOR_TRACE_FN});
  window.__waitForScrollSettle = (${SCROLL_SETTLE});
  window.__waitForRender = (${WAIT_FOR_RENDER});
  return (${ASSERTION_LIB});
})()
`;

/** Build an in-page expression that runs the fixture setup AND returns
 *  setup success/failure as JSON. */
export function setupExpr(setupSnippet) {
  return `(() => {
    try {
      const m = window.__hkl_composer.model;
      const c = window.__hkl_composer.cursor;
      const r = window.__hkl_composer.reRender;
      const bridge = window.__hkl_composer.bridge;
      ${setupSnippet}
      window.__hkl_composer.reRender();
      return { ok: true };
    } catch (e) {
      return { ok: false, detail: String(e && e.stack || e) };
    }
  })()`;
}

/** Build an in-page expression that runs cursor-trace on the current voice. */
export function cursorTraceExpr(voice = 1, expectedZeroDeltaPairs = []) {
  return `window.__cursorTrace(${voice}, ${JSON.stringify(expectedZeroDeltaPairs)})`;
}
