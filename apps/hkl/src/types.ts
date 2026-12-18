// Shared domain types for HexKeyLab.
//
// Imported across modules for the cross-cutting concepts:
//   • lattice coordinates (KeyCoord)
//   • tuning system selection (TuningSystem)
//   • JI ratio with prime-exponent vector (JiRatio)
//   • Lumatone SysEx command IDs (KeyType, SysexCmd)
//
// Note: state/* modules use plain objects with inline shapes — those `State*`
// types live here too for documentation, but the state modules export the
// actual values, not the types.

// ── lattice coordinates ────────────────────────────────────────────────────

/** Lattice coordinate in (q, r). q = major thirds (5:4); r = fifths (3:2). */
export interface KeyCoord {
  q: number;
  r: number;
}

/** "q,r" string key (e.g. "0,0" for A3). Used as Map/Set/object keys throughout.
 *  This is the LATTICE / visual identity (selection highlight, coloring). */
export type KeyId = string;

/** Physical Lumatone key in the fixed layout: "ch,note" (channel 1-5, note
 *  0-55), as MIDI input names it. The KEY's identity, independent of the
 *  lattice cell the current anchor puts under it; per-key velocity
 *  calibration is keyed by this. */
export type LumatoneKeyId = string;

/** Audio-voice identity: what `audio.activeOscs` and the SampleEngine's voice
 *  map key by. Two kinds, which never share an id:
 *   - a LIVE voice (a key the player holds, `.hkr` playback) is its KeyId, the
 *     bare "q,r";
 *   - a Composer PLAYBACK voice sounds a pitch, not a key: `~` + the pitch
 *     (`pitchKey`, @hkl/shared/record.js), prefixed `instr\0` when the event
 *     names an instrument, so two instruments can sound one pitch at once.
 *  Live-input code reconciles only live voices (`isLiveVoice`); the playback
 *  scheduler (bridge/hkl-side.ts) owns the rest. Visual state is keyed by
 *  KeyId. */
export type VoiceId = string;

const VOICE_SEP = '\0';

/** First character of a playback voice's key (`~` + pitchKey). No KeyId
 *  starts with it. */
export const PITCH_PREFIX = '~';

/** Build a VoiceId. Absent/empty `instrumentKey` → `key` itself (live input,
 *  single-instrument playback). */
export function voiceId(key: KeyId, instrumentKey?: string): VoiceId {
  return instrumentKey ? instrumentKey + VOICE_SEP + key : key;
}

/** Whether a voice is the player's: a bare "q,r". False for every Composer
 *  playback voice (a pitch key, with or without an instrument prefix). */
export function isLiveVoice(id: VoiceId): boolean {
  return id.indexOf(VOICE_SEP) < 0 && !id.startsWith(PITCH_PREFIX);
}

/** A VoiceId without its instrument prefix: the "q,r" of a live voice, the
 *  pitch key of a playback voice. */
export function coordOf(id: VoiceId): KeyId {
  const i = id.indexOf(VOICE_SEP);
  return i < 0 ? id : id.slice(i + 1);
}

// ── tuning ─────────────────────────────────────────────────────────────────

export type TuningSystem = 'equal' | '5-limit' | '7-limit';

/** A 7-limit septimal region: A bands (syntonic-only) vs B bands (×63/64). */
export interface RegionInfo {
  type: 'A' | 'B';
  /** Distance from r=0 to the corresponding A band, ÷2. */
  aDepth: number;
  /** Whether the corresponding A band is above r=0. */
  aUpper: boolean;
}

/** A JI ratio with both rounded numerator/denominator and an exact prime-
 *  exponent vector [e2, e3, e5, e7]. Consumers that need to factor the
 *  interval should prefer `e` — `num/den` may overflow float precision for
 *  large exponents (e.g. 3^36 / 2^57 from stacked Pythagorean commas). */
export interface JiRatio {
  num: number;
  den: number;
  e: [number, number, number, number];
}

/** Tier of harmonic complexity, used for color-coding intervals in the info panel. */
export type IntervalTier = 'green' | 'yellow' | 'red';

// ── Lumatone SysEx ─────────────────────────────────────────────────────────

/** Lumatone key behavior. typeByte format: (faderUpIsNull << 4) | keyType. */
export const KeyType = {
  Disabled: 0,
  NoteOnNoteOff: 1,
  ContinuousController: 2,
  /** Continuous fader, NOT poly aftertouch. */
  LumaTouch: 3,
} as const;
export type KeyTypeValue = (typeof KeyType)[keyof typeof KeyType];

/** SysEx command IDs (the byte at offset 5 of a Lumatone message). */
export const SysexCmd = {
  ChangeKeyNote: 0x00,
  SetColor: 0x01,
  SetFootControllerSensitivity: 0x03,
  InvertFootController: 0x04,
  SetLightOnKeystrokes: 0x07,
  SetAftertouchFlag: 0x0E,
  GetFirmwareRevision: 0x31,
  CalibrateExpressionPedal: 0x38,
  ResetExpressionPedalBounds: 0x39,
  /** Spontaneous status packet — NOT an ACK. Route before sysex.handleResponse. */
  PeripheralCalibrationData: 0x3E,
} as const;
export type SysexCmdValue = (typeof SysexCmd)[keyof typeof SysexCmd];

/** SysEx response status byte (offset 6). */
export const SysexStatus = {
  Nack: 0x00,
  Ack: 0x01,
  Busy: 0x02,
} as const;
export type SysexStatusValue = (typeof SysexStatus)[keyof typeof SysexStatus];

/** Annotated SysEx message — Uint8Array with optional color-sync and
 *  one-shot-response metadata attached as ad-hoc properties (the SysEx queue
 *  uses these to update lumatone.deviceColors on ACK and to dispatch firmware-
 *  revision callbacks). */
export interface SysexMessage extends Uint8Array {
  /** One-shot response handler invoked when this message's ACK/NACK arrives. */
  onResponse?: (data: Uint8Array) => void;
  /** Whole-keyboard 55h frame: the 280 colors it sets, in baseKeys
   *  order; applied to deviceColors on the frame's (deferred) ACK. */
  frameColors?: string[];
  /** performance.now() of the state change that produced this frame, and which kind. */
  causeAt?: number;
  cause?: 'hover' | 'sync' | 'slide' | 'refresh';
  /** performance.now() when the queue put this message on the wire. */
  sentAt?: number;
}

// ── Audio voices ───────────────────────────────────────────────────────────

/** dB-linear ramp state on pressureGain, tracked in JS so we can compute the
 *  in-flight value analytically when a new PA message arrives — polyfills
 *  cancelAndHoldAtTime, which isn't available in our Firefox build. */
export interface PaRampState {
  startVal: number;
  startTime: number;
  targetVal: number;
  endTime: number;
}

/** Oscillator voice (sine/square/triangle paths). */
export interface OscVoice {
  type: 'osc';
  /** Lattice coord a LIVE voice sounds: what a layout change retunes it by
   *  (rampActiveFreqs). Absent on a Composer playback voice, which sounds a
   *  pitch and keeps it whatever the layout does. */
  q?: number;
  r?: number;
  osc: OscillatorNode;
  gain: GainNode;
  /** Damper modulation node — sits between gain (envelope) and pressureGain
   *  (aftertouch). Defaults to 1.0; lowered by setDamperDepth while the key is
   *  in audio.sustainedKeys (never raised — see damperLevel), held while in
   *  audio.sostenutoLockedKeys. */
  damperGain: GainNode;
  pressureGain: GainNode;
  /** Damper ratchet: lowest depth applied to this voice (absent = 1.0). The
   *  damper only ever lowers a voice; re-pressing the pedal holds it here. */
  damperLevel?: number;
  vol: number;
  /** Musical velocity (0..127) this voice was struck at. The voice owns it:
   *  aftertouch anchors on it and loopdiag traces it, whatever the source. */
  vel: number;
  /** Audio-clock time at which `osc.start` was scheduled. Equals currentTime
   *  for live-input voices; can be a future moment for playback voices
   *  scheduled via the lookahead driver. Used by `abortActive` to stop voices
   *  whose start is still pending. */
  startTime: number;
  /** Set true on first aftertouch message after voice creation. */
  aftertouchSeen?: boolean;
  /** In-flight pressureGain ramp state (see PaRampState). */
  paRampState?: PaRampState;
}

/** Sample voice (delegates to SampleEngine internally; only freq is tracked here). */
export interface SampleVoice {
  type: 'sample';
  /** Lattice coord of a live voice; absent on a playback voice (see OscVoice.q). */
  q?: number;
  r?: number;
  freq: number;
  /** Instrument (sample-set key) this voice was attacked with. Lets per-voice
   *  ops (aftertouch gating, etc.) resolve the right instrument when multiple
   *  instruments sound at once — no reliance on a global "current instrument". */
  instr: string;
  /** Strike velocity (see OscVoice.vel). */
  vel: number;
  /** Damper ratchet (see OscVoice.damperLevel). */
  damperLevel?: number;
  aftertouchSeen?: boolean;
}

export type Voice = OscVoice | SampleVoice;

// ── Animation ──────────────────────────────────────────────────────────────

/** Ref-driven view tween. Encapsulated in render/animation.ts. */
export interface AnimationModule {
  /** ms — also referenced for audio ramp duration on tween starts */
  readonly duration: number;
  /** true while a tween is in flight */
  readonly isAnimating: boolean;
  /** normalized [0, 1] tween progress, or -1 if not animating */
  readonly progress: number;
  tweenTo(targetQ: number, targetR: number): void;
  /** drop an in-flight tween (a snap wins: its next step must not drag the
   *  view back toward the old target) */
  cancel(): void;
  /** advance the tween; returns true while still running */
  step(): boolean;
}

// ── SysEx queue (encapsulated module) ──────────────────────────────────────

export interface SysexQueueModule {
  /** in-flight message (or null) */
  readonly inFlight: SysexMessage | null;
  readonly isInProgress: boolean;
  /** Append a single control-channel message; starts a silent push if idle. */
  enqueueControl(msg: SysexMessage): boolean;
  /** Replace the queue with a new visible-progress batch (color sync). */
  replaceQueue(messages: SysexMessage[]): void;
  /** Cancel any in-flight work and clear the queue. */
  cancel(): void;
  /** The in-flight color message's ACK records nothing and predicts nothing (the device
   *  state was reloaded under it). */
  voidInFlight(): void;
  /** Route an incoming F0… SysEx response to the in-flight message. */
  handleResponse(data: Uint8Array): void;
  /** Connect-time firmware query; stores lumatone.firmware (informational), then calls
   *  onKnown. Any other answer (NACK, or STATE from a device in a calibration mode) goes
   *  to onRefused; no answer at all calls neither. */
  queryFirmware(onKnown?: () => void, onRefused?: (status: number) => void): void;
  /** Recent whole-keyboard frame timings in ms (send to ACK, cause to ACK), newest last. */
  frameTimings(): ReadonlyArray<{ rtt: number; sinceCause: number; cause: 'hover' | 'sync' | 'slide' | 'refresh' }>;
}

// ── Platform globals ───────────────────────────────────────────────────────

declare global {
  interface Window {
    AudioContext: typeof AudioContext;
    webkitAudioContext?: typeof AudioContext;
  }
}
