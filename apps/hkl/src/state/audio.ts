import type { KeyId, Voice } from '../types.js';
import { DEFAULT_PREFS } from './persistence.js';

// Audio engine state. Mutate `audio.x` directly from any module.
//
// activeOscs maps "q,r" → { type: 'sample' | 'osc', ... } for currently sounding
// voices; each voice carries the velocity it was struck at (`vel`), which
// aftertouch anchors on. keyVelocity belongs to LIVE input alone: the velocity
// a held or sustained Lumatone / QWERTY / piano key strikes with, written at
// strike and cleared on release. Playback (Composer, .hkr) passes its velocity
// to noteOn and never writes or reads it — an entry it left behind became the
// velocity of the next mouse click on that cell.
// sustainedKeys is the subset of keys held by either pedal — released when the
// damper depth falls below the damper-contact threshold (DAMPER_RELEASE_FLOOR
// in audio/engine.ts) AND the key isn't sostenuto-locked. Note that threshold
// is musical, not zero: a partial pedal release that never returns the pedal to
// true rest still damps and unlights the notes.
//
// damperDepth (0..1) is the current damper position — driven by CC4 (continuous)
// and CC64-in-sustain-mode (binary). sustainPedalDown mirrors
// damperDepth > DAMPER_RELEASE_FLOOR for the keep-or-release decision at
// note-off time; it tracks that same threshold rather than > 0 so there is no
// depth band where a released key is added to sustainedKeys but the release
// loop would never claim it. sostenutoLockedKeys is the
// snapshot of selectedKeys at sostenuto-on; locked keys ride through damper
// changes (their per-voice damperGain holds where it was). The damper never
// raises a voice: each voice's damperLevel ratchets down only (applyDamperToVoice).
//
// aftertouchSnapshot is "q,r" → latest pressure value, for debug polling.
// (The re-articulation blink used to live here as rearticulateFlashUntil; it is
// render state, and now sits in state/selection.ts — see render/key-flash.ts.)

export const audio: {
  audioCtx: AudioContext | null;
  oscGain: GainNode | null;
  squareGain: GainNode | null;
  /* Master chain (built in initAudio): all source buses route through
     masterBus → highShelf → limiter → destination. Defaults are neutral
     (shelf 0 dB, limiter threshold −3 dB) so behavior matches pre-chain
     output for a single voice. Dialed in via the ?loopdiag=1 overlay. The
     reverb's nodes hang off highShelf and limiter and live in audio/reverb.ts. */
  masterBus: GainNode | null;
  highShelf: BiquadFilterNode | null;
  limiter: DynamicsCompressorNode | null;
  audioEnabled: boolean;
  activeWaveform: string;
  wfLoadingKey: string | null;
  activeOscs: Record<KeyId, Voice>;
  keyVelocity: Record<KeyId, number>;
  sustainPedalDown: boolean;
  sustainedKeys: Set<KeyId>;
  damperDepth: number;
  sostenutoActive: boolean;
  sostenutoLockedKeys: Set<KeyId>;
  aftertouchSnapshot: Record<KeyId, number>;
  /* Per-key PA pre-processing state used by aftertouch.filterPA():
     hysteresis gate (open/close at separate thresholds — rejects the 0/1
     onset oscillation) plus an EWMA smoother (rejects step quantization).
     `v` is the filtered PA value fed downstream into aftertouchTargetGain.
     `t` is the audioCtx time of the last filter update, used to make the
     EWMA alpha time-based so the smoothing constant doesn't depend on
     incoming MIDI rate. Cleared on full key release. */
  paFilter: Record<KeyId, { open: boolean; v: number; t: number }>;
} = {
  audioCtx: null,
  oscGain: null,
  squareGain: null,
  masterBus: null,
  highShelf: null,
  limiter: null,
  audioEnabled: false,
  activeWaveform: DEFAULT_PREFS.waveform,
  wfLoadingKey: null,
  activeOscs: {},
  keyVelocity: {},
  sustainPedalDown: false,
  sustainedKeys: new Set(),
  damperDepth: 0,
  sostenutoActive: false,
  sostenutoLockedKeys: new Set(),
  aftertouchSnapshot: {},
  paFilter: {},
};
