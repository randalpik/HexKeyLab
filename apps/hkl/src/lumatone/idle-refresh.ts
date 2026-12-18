// Idle refresh: while no Lumatone key is being played, send the current colors
// again once a second.
//
// Every other frame HKL sends answers a color that changed. This one repeats
// what the device was last sent, and exists for a unit whose LED chain drops
// data: each board's 56 key LEDs are one serial chain (docs/architecture/hkl.md
// → Lumatone internals → Key LEDs), so an LED that loses its supply comes back
// dark and leaves every LED after it holding whatever the chain last carried,
// until that board's chain is next written. The firmware rewrites every board's
// chain for any frame it receives, changed or not, so a repeated frame repairs
// all of that once the LED is back.
//
// Why idle only: a frame that arrives while the LED is out reaches none of the
// LEDs after it, and the LED drops out when its key moves, so a frame sent
// while keys are being played is the one most likely to be lost. A frame that
// lands as the LED returns is made good by the next one. "Idle" is no Lumatone
// key down and IDLE_REFRESH_QUIET_MS since the last note-on or note-off; mouse
// and computer-keyboard playing do not count, since neither moves a Lumatone
// key. The Lumatone reports nothing for a key that moves without completing a
// press, so a brush against a key is not seen here: the refresh after it is
// what repairs it.
//
// The frame goes through the normal sync (syncLumatoneColors, cause 'refresh'),
// so it needs a connected device and Auto-sync on, and nothing is sent during
// the built-in calibration. Off by default (pref lumatoneIdleRefresh, the
// Calibration panel's "Refresh lights when idle").

import { lumatone } from '../state/lumatone.js';
import { savePrefs } from '../state/persistence.js';
import { sysex } from './sysex.js';
import { syncLumatoneColors } from './sync.js';

/** How long after the last Lumatone note-on or note-off the keyboard counts as idle. */
export const IDLE_REFRESH_QUIET_MS = 2000;
/** The time between refresh frames while it stays idle. */
export const IDLE_REFRESH_PERIOD_MS = 1000;

/* Physical keys now down, by index (board group × 56 + key). Kept here and not
   read from input/held.ts: that registry holds notes, so it leaves out a press
   the ref-edit modifier or a game took, and the Clear button empties it with
   keys still down. */
const down = new Set<number>();
let lastTouch = -Infinity;
let timer: ReturnType<typeof setInterval> | null = null;

/** Every Lumatone note-on and note-off, whatever became of it (midi/handler.ts). */
export function lumatoneKeyTouched(index: number, isDown: boolean, now: number = performance.now()): void {
  if (isDown) down.add(index); else down.delete(index);
  lastTouch = now;
}

/** The device is gone and its note-offs with it: no key is down anymore. */
export function forgetLumatoneTouches(): void {
  down.clear();
}

/** One timer tick: send the refresh frame if the setting is on, the keyboard is
 *  idle and the SysEx queue is empty (a setup, a color frame or a calibration
 *  read under way is left alone; the next tick tries again). */
export function idleRefreshTick(now: number = performance.now()): void {
  if (!lumatone.idleRefresh) return;
  if (down.size > 0 || now - lastTouch < IDLE_REFRESH_QUIET_MS) return;
  if (sysex.isInProgress) return;
  syncLumatoneColors('refresh');
}

/** Take the setting without saving it (startup, from the saved pref). */
export function applyIdleRefresh(on: boolean): void {
  lumatone.idleRefresh = on;
  if (on && timer === null) timer = setInterval(() => idleRefreshTick(), IDLE_REFRESH_PERIOD_MS);
  else if (!on && timer !== null) { clearInterval(timer); timer = null; }
}

/** The Calibration panel's checkbox. */
export function setIdleRefresh(on: boolean): void {
  applyIdleRefresh(on);
  savePrefs({ lumatoneIdleRefresh: on });
}
