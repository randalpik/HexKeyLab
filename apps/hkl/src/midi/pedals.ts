// The Lumatone's pedal jacks and what each one does.
//
// Two jacks, each with a role of its own (state/pedal.ts): the expression jack
// (CC 4, continuous) and the sustain jack (CC 64, binary). A role is None,
// Sostenuto, Sustain (the damper), Ctrl (the ref-edit modifier,
// input/ref-edit.ts) or Perform (a press restarts Composer's Performance mode).
// Both jacks may share a role: dampers combine by max, sostenuto and Ctrl are
// held while either pedal is down.
//
// Everything a jack HOLDS is derived here, in one place, from two facts: the
// jack's position and its role. applyJacks runs whenever either changes — a CC
// from the device (midi/handler.ts), a dropdown (ui/init.ts), the device
// leaving — so a role changed while the pedal is down is re-read from the
// pedal's position at once, with no transition written by hand.
//
// A role that ACTS (Perform) holds nothing and has no state to derive: it acts
// on the pedal moving. The one move listener (ui/init.ts registers it, so this
// module stays loadable without a DOM or the bridge) is told when a pedal
// crosses the down threshold, either way, and decides by the jack's role what
// that does. Only a pedal moving is a move: a role changed under a held pedal
// reports nothing, and the device leaving reports a held pedal coming up.
//
// A binary role (Sostenuto, Ctrl, Perform) reads a pedal as down from CC 64 up,
// which is the sustain jack's own threshold. On the continuous expression jack
// that is one threshold with no hysteresis: a pedal resting exactly at its
// midpoint can chatter between down and up.

import { pedal, type PedalJack, type PedalRole } from '../state/pedal.js';
import { setDamperDepth, sostenutoOn, sostenutoOff } from '../audio/engine.js';
import { setRefEditSource } from '../input/ref-edit.js';

const JACKS: readonly PedalJack[] = ['expr', 'sus'];
const DOWN = 64 / 127;

/* Whether the jacks are holding the sostenuto: what they last asked of it, so
   the engine is told only when that changes. A sostenuto engaged by recording
   playback is not theirs to release, and one pedal going further down, or a
   second pedal joining, must not snapshot the held keys again. */
let sostenutoHeld = false;

let onMove: ((jack: PedalJack, down: boolean) => void) | null = null;

/** Register the one listener told when a pedal crosses the down threshold:
 *  `down` true for a press, false for a release (the device leaving included). */
export function setJackMoveListener(fn: (jack: PedalJack, down: boolean) => void): void { onMove = fn; }

/* Put `jack` at `position`; whether that crossed the down threshold. */
function moveJack(jack: PedalJack, position: number): boolean {
  const was = pedal.position[jack] >= DOWN;
  pedal.position[jack] = position;
  return was !== (position >= DOWN);
}

function downAs(jack: PedalJack, role: PedalRole): boolean {
  return pedal.roles[jack] === role && pedal.position[jack] >= DOWN;
}

/* Let go of what the jacks no longer hold, then engage what they hold now. The
   order matters only when a role changes under a pedal that is down: a damper
   turned sostenuto first releases the notes it was sustaining and then catches
   only the keys still held, and a sostenuto turned damper first releases its
   caught notes and then damps from there. */
function applyJacks(): void {
  const sostenuto = JACKS.some((j) => downAs(j, 'sostenuto'));
  if (!sostenuto && sostenutoHeld) { sostenutoHeld = false; sostenutoOff(); }
  for (const j of JACKS) pedal.damper[j] = pedal.roles[j] === 'sustain' ? pedal.position[j] : 0;
  setDamperDepth();
  if (sostenuto && !sostenutoHeld) { sostenutoHeld = true; sostenutoOn(); }
  for (const j of JACKS) setRefEditSource(j, downAs(j, 'ctrl'));
}

/** The pedal on `jack` moved to `position` (0..1). */
export function setJackPosition(jack: PedalJack, position: number): void {
  const crossed = moveJack(jack, position);
  applyJacks();
  if (crossed && onMove) onMove(jack, position >= DOWN);
}

/** `jack` now has `role`. Its pedal's current position is re-read under it. */
export function setJackRole(jack: PedalJack, role: PedalRole): void {
  pedal.roles[jack] = role;
  applyJacks();
}

/** Both pedals read as released: the device is gone and can never send the
 *  release, or the user forced it (ui/pedalHud.ts). */
export function releaseJacks(): void {
  const released = JACKS.filter((j) => moveJack(j, 0));
  applyJacks();
  if (onMove) for (const j of released) onMove(j, false);
}

/** Whether a jack is holding the ref-edit modifier (for the liveness heartbeat:
 *  a dead port would leave it held). */
export function jacksHoldRefEdit(): boolean {
  return JACKS.some((j) => downAs(j, 'ctrl'));
}
