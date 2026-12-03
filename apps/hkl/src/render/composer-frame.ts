// Composer-view frame. When HKL's "Composer view" mode is on, this renders the
// MEI mirrored from HKL Composer (the cursor instrument's part) as a
// horizontally-scrolling single system, and draws cursor bars that are
// PIXEL-IDENTICAL to Composer's scroll view at the frame's zoom level.
//
// Identity is structural, not reconstructed: the score is HKL's own Verovio
// re-render of the same MEI at the same options (already pixel-identical), and
// the cursor uses the SHARED computeVoiceCursorRect / computePlaybackBarRect
// (@hkl/shared) — the exact same geometry Composer's cursor.ts uses — fed the
// render-agnostic anchor Composer ships over the bridge. Composer's own cursor
// goes through the same functions (pinned by a test), so the two can't drift.
//
// Voice mode → one bar at the active voice (from composer-cursor's anchor).
// Playback mode → one bar per sounding voice at its note (HKL's scheduler knows
// the voice + element id of every event).
//
// Follows the "Dark staff notation" toggle (body.staff-dark, same as the staff
// inset); the shared @hkl/notation theming recolors staff/ink/noteheads for the
// chosen theme.

import { renderMeiToContainer } from '@hkl/notation/verovio.js';
import { resolveZoomLevel, type ZoomLevel } from '@hkl/notation/render-presets.js';
import { scrollFollow, scrollFollowTarget, cancelScrollFollow } from '@hkl/notation/scroll-follow.js';
import type { VoiceCursorAnchor } from '@hkl/bridge/protocol.js';
import {
  computeVoiceCursorRect, computePlaybackBarRect,
  type CursorRectQuery, type CursorGeom, type PlaybackBarEdge,
} from '@hkl/shared/cursor-geom.js';

const HINT = '<span class="composer-frame-hint">Composer view — open HKL Composer in another tab to mirror its score here.</span>';
/* Mirrors Composer's CURSOR_COLOR: the shared --cursor-color theme var (set on
   the themed #composerFrame container in dark mode by notation-theme.ts) with
   the light-mode purple as fallback. The cursor rects live inside the themed
   container's Verovio svg, so they inherit the var. */
const CURSOR_COLOR = 'var(--cursor-color, #7226e4)'; /* Composer CURSOR_COLOR */
const SELECTION_FILL_OPACITY = 0.18;       /* Composer SELECTION_FILL_OPACITY */
const SELECTION_STROKE_OPACITY = 0.7;      /* Composer SELECTION_STROKE_OPACITY */
const SVG_NS = 'http://www.w3.org/2000/svg';

let latestMei: string | null = null;
/** Render zoom (Verovio scale %). 50 in HKL itself — the info row has no height
 *  for more — and Composer's live zoom in the OBS overlay instance, which is a
 *  separate page with a portrait capture's worth of room. Zoom is layout-neutral
 *  (constant `unit` across the preset ladder), so this only magnifies: the
 *  mirrored score keeps Composer's exact spacing and the cursor bars, which are
 *  computed in client px and mapped through the SVG's CTM, follow for free. */
let frameZoom: ZoomLevel = 50;
let editingAnchor: VoiceCursorAnchor | null = null;
let activeVoice = 0;
/** Playback-mode per-voice positions: voice → the element its bar sits on +
 *  which edge ('left' = sounding now, 'right' = just played — Performance
 *  mode's trailing bar). */
const playbackBars = new Map<number, { meiId: string; edge: PlaybackBarEdge }>();
let playbackMode = false;
let rafScheduled = false;
let renderSeq = 0;

function frameEl(): HTMLElement | null {
  return document.getElementById('composerFrame');
}

function active(): boolean {
  return document.body.classList.contains('composer-view');
}

function verovioSvg(): SVGSVGElement | null {
  return (frameEl()?.querySelector('svg') as SVGSVGElement | null) ?? null;
}

/** Set the frame's render size from a transported zoom level (see `frameZoom`).
 *  Snapped to the nearest crisp preset, so an out-of-ladder value from an older
 *  or newer peer still renders crisply. Re-renders only on an actual change. */
export function setComposerFrameZoom(zoom: number): void {
  const next = resolveZoomLevel(zoom);
  if (next === frameZoom) return;
  frameZoom = next;
  scheduleRender();
}

export function setComposerScore(mei: string): void {
  latestMei = mei;
  scheduleRender();
}

/** Voice-mode editing cursor (from composer-cursor). Ignored while a playback
 *  is showing per-voice bars. */
export function setComposerCursor(voice: number, anchor: VoiceCursorAnchor): void {
  editingAnchor = anchor;
  activeVoice = voice;
  if (!playbackMode) { drawCursors(); scrollToActive(); }
}

/** Mirror Composer's COMPLETE playback overlay (mode + every per-voice bar).
 *  Composer is the single source of truth — it self-publishes this on any
 *  mode/bar change, so the frame stays identical across clock playback,
 *  Performance mode, and any future cursor source. Wholesale replace (a voice
 *  absent from `bars` drops its bar); scroll-follows whichever bar moved,
 *  anchored at PLAYBACK_ANCHOR of the viewport. A Performance step (a bar on
 *  an element's RIGHT edge) follows forward only while it is in view — see
 *  scrollToId's `forwardInView`. */
export function setComposerPlaybackBars(
  on: boolean,
  bars: ReadonlyArray<{ voice: number; meiId: string; edge?: PlaybackBarEdge }>,
): void {
  playbackMode = on;
  let scrollTarget: string | null = null;
  let scrollEdge: PlaybackBarEdge = 'left';
  const next = new Map<number, { meiId: string; edge: PlaybackBarEdge }>();
  for (const b of bars) {
    const edge = b.edge ?? 'left';
    next.set(b.voice, { meiId: b.meiId, edge });
    const prev = playbackBars.get(b.voice);
    if (!prev || prev.meiId !== b.meiId || prev.edge !== edge) { scrollTarget = b.meiId; scrollEdge = edge; }
  }
  playbackBars.clear();
  for (const [v, pos] of next) playbackBars.set(v, pos);
  drawCursors();
  if (on && scrollTarget) scrollToId(scrollTarget, true, scrollEdge === 'right');
  else if (!on) scrollToActive();
}

export function renderComposerFrame(): void {
  scheduleRender();
}

export function clearComposerFrame(): void {
  const el = frameEl();
  if (el) { cancelScrollFollow(el); el.innerHTML = HINT; }
  editingAnchor = null;
  playbackBars.clear();
  playbackMode = false;
}

function scheduleRender(): void {
  if (!active() || rafScheduled) return;
  rafScheduled = true;
  requestAnimationFrame(() => {
    rafScheduled = false;
    void doRender();
  });
}

async function doRender(): Promise<void> {
  const el = frameEl();
  if (!el || !active()) return;
  if (!latestMei) { el.innerHTML = HINT; return; }
  const seq = ++renderSeq;
  cancelScrollFollow(el);
  const dark = document.body.classList.contains('staff-dark');
  await renderMeiToContainer(latestMei, el, { geometry: 'scroll', theme: dark ? 'dark' : 'light', zoom: frameZoom });
  if (seq !== renderSeq) return;
  drawCursors();
  scrollToActive();
}

function findById(root: ParentNode, id: string): Element | null {
  return root.querySelector('[id="' + id.replace(/"/g, '\\"') + '"]');
}

/** A CursorRectQuery over the frame's rendered SVG, in CLIENT px (the shared
 *  geometry only uses relative offsets, so any consistent px space works; we
 *  then map the result into SVG user coords for drawing). Mirrors Composer's
 *  renderer.rectForId / findSigEndXForStaff, but client-space. */
function frameQuery(svg: SVGSVGElement): CursorRectQuery {
  return {
    rectForId(id) {
      const el = findById(svg, id);
      if (!el) return null;
      const r = (el as SVGGraphicsElement).getBoundingClientRect();
      return { left: r.left, top: r.top, width: r.width, height: r.height, right: r.right, bottom: r.bottom };
    },
    sigEndXForStaff(staffId) {
      const staffNode = findById(svg, staffId);
      if (!staffNode) return null;
      const s = (staffNode as SVGGraphicsElement).getBoundingClientRect();
      const inside = (r: DOMRect): boolean => {
        const cy = (r.top + r.bottom) / 2, cx = (r.left + r.right) / 2;
        return cy >= s.top && cy <= s.bottom && cx >= s.left && cx <= s.right;
      };
      let firstContentLeft = Infinity;
      for (const n of Array.from(svg.querySelectorAll('g.note, g.chord, g.rest'))) {
        const r = (n as SVGGraphicsElement).getBoundingClientRect();
        if (inside(r) && r.left < firstContentLeft) firstContentLeft = r.left;
      }
      let rightmost = -Infinity;
      for (const n of Array.from(svg.querySelectorAll('g.clef, g.keySig, g.meterSig'))) {
        const r = (n as SVGGraphicsElement).getBoundingClientRect();
        if (!inside(r) || r.left >= firstContentLeft) continue;
        if (r.right > rightmost) rightmost = r.right;
      }
      return rightmost === -Infinity ? null : rightmost;
    },
    isGrace(id) {
      return findById(svg, id)?.hasAttribute('data-grace') ?? false;
    },
    notationScale() {
      return frameZoom / 100;
    },
  };
}

/** Draw a cursor bar/box from a CLIENT-px geom by mapping its corners into the
 *  SVG's user coordinate system (via the screen CTM). Drawn inside the Verovio
 *  <svg> so it scrolls with the score; inline style fill/stroke beat Verovio's
 *  `#mus… rect { stroke: currentColor }` rule (which would add a white outline).
 *  `box` mode draws Composer's translucent overwrite selection box. */
function drawGeom(svg: SVGSVGElement, inv: DOMMatrix, geom: CursorGeom, label?: string): void {
  const tl = new DOMPoint(geom.x, geom.y).matrixTransform(inv);
  const br = new DOMPoint(geom.x + geom.w, geom.y + geom.h).matrixTransform(inv);
  const x = Math.min(tl.x, br.x), y = Math.min(tl.y, br.y);
  const w = Math.max(0.5, Math.abs(br.x - tl.x)), h = Math.abs(br.y - tl.y);
  const bar = document.createElementNS(SVG_NS, 'rect');
  bar.setAttribute('data-hkl-cursor', '1');
  bar.setAttribute('x', String(x));
  bar.setAttribute('y', String(y));
  bar.setAttribute('width', String(w));
  bar.setAttribute('height', String(h));
  bar.style.fill = CURSOR_COLOR;
  if (geom.isBox) {
    bar.style.fillOpacity = String(SELECTION_FILL_OPACITY);
    bar.style.stroke = CURSOR_COLOR;
    bar.style.strokeOpacity = String(SELECTION_STROKE_OPACITY);
    bar.style.strokeWidth = String(Math.abs((new DOMPoint(geom.x + 1.5, geom.y).matrixTransform(inv)).x - tl.x));
  } else {
    bar.style.stroke = 'none';
  }
  svg.appendChild(bar);
  if (label) {
    /* Match Composer: label at x+4 (or x+w+4 for a box), y-2; ~11px font. */
    const lc = new DOMPoint(geom.x + (geom.isBox ? geom.w + 4 : 4), geom.y - 2).matrixTransform(inv);
    const fRef = new DOMPoint(geom.x, geom.y + 11).matrixTransform(inv);
    const t = document.createElementNS(SVG_NS, 'text');
    t.setAttribute('data-hkl-cursor', '1');
    t.setAttribute('x', String(lc.x));
    t.setAttribute('y', String(lc.y));
    t.style.fill = CURSOR_COLOR;
    t.style.stroke = 'none';
    t.setAttribute('font-family', 'system-ui, sans-serif');
    t.setAttribute('font-weight', '600');
    t.setAttribute('font-size', String(Math.abs(fRef.y - tl.y)));
    t.textContent = label;
    svg.appendChild(t);
  }
}

function drawCursors(): void {
  const svg = verovioSvg();
  if (!svg) return;
  for (const old of Array.from(svg.querySelectorAll('[data-hkl-cursor]'))) old.remove();
  if (!active()) return;
  const ctm = svg.getScreenCTM();
  if (!ctm) return;
  const inv = ctm.inverse();
  const q = frameQuery(svg);

  if (playbackMode) {
    for (const { meiId, edge } of playbackBars.values()) {
      /* Skip user-hidden rests (visible="false" → g.rest[data-visible="false"],
         CSS-hidden but still laid out): don't park a bar on an invisible rest.
         Mirrors Composer's positionPlaybackBar. */
      const el = findById(svg, meiId);
      if (el && el.classList.contains('rest') && el.getAttribute('data-visible') === 'false') continue;
      const geom = computePlaybackBarRect(meiId, q, edge);
      if (geom) drawGeom(svg, inv, geom);
    }
    return;
  }
  if (editingAnchor) {
    const geom = computeVoiceCursorRect(editingAnchor, q);
    if (geom) drawGeom(svg, inv, geom, 'V' + activeVoice);
  }
}

/** Scroll the active voice's cursor / a measure into view. */
function scrollToActive(): void {
  if (playbackMode || !editingAnchor) return;
  const a = editingAnchor;
  scrollToId(a.elementId ?? a.measureId ?? a.staffId ?? '');
}

/* Fraction of the viewport width the sounding moment is parked at during
   playback. The minimal-scroll path below only ever nudges a rightward-moving
   target just inside the RIGHT edge, which during playback leaves the player
   reading the note that is sounding with no lead-in visible ahead of it. */
const PLAYBACK_ANCHOR = 2 / 3;

/** `anchor` = playback follow: park the target at PLAYBACK_ANCHOR of the
 *  viewport rather than nudging it minimally into view. The clamp to
 *  [0, maxScroll] is what produces the "except near the beginning / end"
 *  behavior: over the first screenful the moment sits left of the anchor and
 *  over the last it drifts right of it, because there is nothing left to
 *  scroll. The clamp also keeps scrollFollow's own already-there check
 *  meaningful at the extremes, so a settled view stops re-aiming per onset.
 *
 *  `forwardInView` = a Performance note step: it never moves the view BACKWARD
 *  while its element is in view. Each voice's trailing bar only advances, but
 *  the voices advance in the order the player strikes them, and two voices'
 *  notes at one moment sit at different x (a displaced notehead, a wider
 *  chord), so aiming at whichever voice stepped last walked the view back and
 *  forth. An element that is off-screen to the LEFT still scrolls back: that
 *  is a repeat taking the bar to the start of its section. Clock playback
 *  does not pass this — a seek back and a repeat must both scroll back, and
 *  its bars arrive in time order. */
function scrollToId(id: string, anchor = false, forwardInView = false): void {
  const el = frameEl();
  const svg = verovioSvg();
  if (!el || !svg || !id) return;
  const target = findById(svg, id);
  if (!target) return;
  const PAD = 48;
  const tr = (target as SVGGraphicsElement).getBoundingClientRect();
  const er = el.getBoundingClientRect();
  const left = tr.left - er.left + el.scrollLeft;
  const right = left + tr.width;
  let next = el.scrollLeft;
  if (anchor) {
    /* The playback bar is drawn at the element's LEFT edge under clock playback
       (computePlaybackBarRect: left - 4), so anchoring `left` puts the BAR —
       what the player actually tracks — on the anchor point. Performance mode's
       trailing bar sits on the RIGHT edge instead, which leaves it within one
       notehead of the anchor: not worth a second scroll path. */
    next = left - el.clientWidth * PLAYBACK_ANCHOR;
  } else if (tr.width + 2 * PAD > el.clientWidth || left < el.scrollLeft + PAD) {
    next = Math.max(0, left - PAD);
  } else if (right > el.scrollLeft + el.clientWidth - PAD) {
    next = Math.max(0, right - el.clientWidth + PAD);
  }
  next = Math.max(0, Math.min(next, el.scrollWidth - el.clientWidth));
  if (forwardInView) {
    /* Against the follow's destination, not scrollLeft: mid-flight, scrollLeft
       is a point on the way there. No state of its own — a re-render or a new
       performance drops the follow, and the floor with it. */
    const cur = scrollFollowTarget(el) ?? el.scrollLeft;
    if (next < cur && left >= cur) return;
  }
  /* NOT el.scrollTo({ behavior: 'smooth' }): Chromium restarts a programmatic
     smooth scroll from rest on every retarget, so one scrollTo per note onset
     becomes a hop-stall-hop stutter there while Firefox glides. scrollFollow
     is the velocity-continuous equivalent, identical in both engines and at
     any frame rate. See @hkl/notation/scroll-follow.ts. */
  scrollFollow(el, next);
}
