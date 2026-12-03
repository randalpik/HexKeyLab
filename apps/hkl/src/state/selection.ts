import type { KeyId } from '../types.js';

// Per-frame selection state. drawnKeys is rebuilt every animation frame from
// selectedKeys + the current layout-shift delta — see lessons.md (selection
// state is per-frame, recomputed via layout-shift delta).
//
// hoverKey is the lattice key under the mouse cursor (or null). Updated by
// the canvas mousemove handler; read by draw() for the hover lightening pass.
//
// flashUntil holds "q,r" -> performance.now() expiry timestamps for keys that
// should paint as UNSELECTED even though they are lit (litKeys), producing a
// brief off-on blink. It is a modifier on the lit set, which is why it lives
// here and why draw() reads both in the same pass. Written only through
// render/key-flash.ts. (It lived in state/audio.ts until 2026-09-15 — a
// render instruction stranded among AudioContext/GainNode fields, which is
// what kept the OBS overlay, audio-free by design, from mirroring the blink.)

export interface DrawnKey {
  q: number;
  r: number;
  /** unrotated lattice space x-offset from view center */
  ux: number;
  uy: number;
  /** screen-space (rotated) center, including kbOffY shift */
  sx: number;
  sy: number;
  /** true if this key is part of the physical Lumatone footprint at the
      current layout shift (vs. an extended-pattern ghost key). */
  isKb: boolean;
}

export const selection: {
  /** The keys the player holds or has selected (Lumatone, QWERTY, piano input,
   *  mouse, `.hkr` playback). The audio reconciliation, the pedals, Clear and
   *  the transpose buttons act on this set. */
  selectedKeys: Set<KeyId>;
  /** The keys a Composer playback is sounding in the live layout. Written only
   *  by the playback scheduler (bridge/hkl-side.ts), which owns their voices.
   *  They light like selected keys (`litKeys`) and are nothing else: no
   *  live-input path reads this set, so a playback never changes what a key
   *  press, a release or a pedal does. */
  playbackKeys: Set<KeyId>;
  drawnKeys: DrawnKey[];
  hoverKey: KeyId | null;
  flashUntil: Record<KeyId, number>;
} = {
  selectedKeys: new Set(),
  playbackKeys: new Set(),
  drawnKeys: [],
  hoverKey: null,
  flashUntil: {},
};

/** Every key that shows as lit: the player's and the playback's. For what is
 *  drawn or mirrored (the lattice, the analysis box, the staff inset, the OBS
 *  overlay, Piano output); what the player holds is `selection.selectedKeys`. */
export function litKeys(): ReadonlySet<KeyId> {
  if (selection.playbackKeys.size === 0) return selection.selectedKeys;
  const all = new Set(selection.selectedKeys);
  selection.playbackKeys.forEach((k) => all.add(k));
  return all;
}
