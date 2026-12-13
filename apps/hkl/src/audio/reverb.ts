// ============================================================================
// REVERB — one fixed room on the master chain, with one amount control
// ============================================================================
//
//   masterBus → highShelf ─┬─────────────────────→ limiter → destination
//                          └→ convolver → wetGain ┘
//
// The room is an impulse response synthesized here (no file): noise whose
// decay time is set per frequency, convolved by a ConvolverNode. A convolution
// is linear and does not move in time, so the tail holds the pitch of what
// feeds it; nothing in it is modulated.
//
// The dry path is never touched. The toolbar's Reverb slider (0…100) sets only
// the wet level; at 0 the convolver is not fed, and the chain is the one above
// without its lower branch.
//
// The top half of this file (the impulse response and the slider law) is pure:
// no DOM, no AudioContext. test/reverb/check.mjs runs it under Node.

/** The room. Times in seconds unless named otherwise. */
export interface RoomParams {
  /** Decay time (RT60) at and below 1 kHz. */
  decayS: number;
  /** Decay time at 8 kHz as a fraction of `decayS`. The decay rate rises
   *  linearly with frequency from 1 kHz through that point. */
  hfRatio: number;
  /** Silence before the tail starts, in milliseconds. */
  preDelayMs: number;
  /** Corner of the 12 dB/octave low cut on the tail, in Hz. */
  lowCutHz: number;
  /** Wet level at amount 100, in dB relative to the dry sound (see
   *  `buildRoomImpulse` for what the level is measured on). */
  topDb: number;
}

/* The room, accepted by ear by Max on 2026-12-13 as first proposed
   (docs/decisions.md). Tuned for piano: a pre-delay that keeps the hammer attack
   clear of the tail, a recital-hall decay, a shorter decay in the treble so
   the tail does not hiss, and a low cut so the bass register and pedaled
   passages stay clear. */
export const DEFAULT_ROOM: Readonly<RoomParams> = {
  decayS: 1.8,
  hfRatio: 0.5,
  preDelayMs: 20,
  lowCutHz: 180,
  topDb: -8,
};

/** The largest amount (the slider's right end). */
export const REVERB_MAX = 100;
/* Wet level at amount 1, in dB. Amounts 1…100 are linear in dB from here to
   the room's `topDb`. */
const FLOOR_DB = -36;
/* The room is the same for everyone and every session. */
const ROOM_SEED = 0x484b4c52;

/* Synthesis frame: 1024 samples with a Hann window at 75% overlap, where the
   squared windows of independent frames sum to a constant. */
const FRAME = 1024;
const HOP = FRAME / 4;

/** Clamp an amount to an integer in 0…REVERB_MAX; anything else is 0. */
export function clampReverbAmount(n: unknown): number {
  if (typeof n !== 'number' || !Number.isFinite(n)) return 0;
  return Math.min(REVERB_MAX, Math.max(0, Math.round(n)));
}

/** The wet gain (linear) of an amount: 0 at 0, then linear in dB from
 *  FLOOR_DB at 1 to `topDb` at REVERB_MAX. */
export function wetGainFor(amount: number, topDb: number): number {
  const a = clampReverbAmount(amount);
  if (a === 0) return 0;
  const db = FLOOR_DB + (topDb - FLOOR_DB) * (a - 1) / (REVERB_MAX - 1);
  return Math.pow(10, db / 20);
}

/** The room's decay time (RT60, seconds) at a frequency. */
export function decayAt(freqHz: number, room: RoomParams): number {
  if (freqHz <= 1000) return room.decayS;
  const rateMid = 1 / room.decayS;
  const rate8k = 1 / (room.decayS * room.hfRatio);
  return 1 / (rateMid + (rate8k - rateMid) * (freqHz - 1000) / 7000);
}

/* mulberry32: a small seeded generator, uniform in [0, 1). */
function seededRandom(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/* In-place inverse FFT (radix 2, unscaled) of FRAME complex points. */
function inverseFft(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const tr = re[i]; re[i] = re[j]; re[j] = tr;
      const ti = im[i]; im[i] = im[j]; im[j] = ti;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = 2 * Math.PI / len;
    const wr = Math.cos(ang), wi = Math.sin(ang);
    const half = len >> 1;
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < half; k++) {
        const a = i + k, b = a + half;
        const xr = re[b] * cr - im[b] * ci;
        const xi = re[b] * ci + im[b] * cr;
        re[b] = re[a] - xr; im[b] = im[a] - xi;
        re[a] += xr; im[a] += xi;
        const nr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = nr;
      }
    }
  }
}

/** Synthesize the room's stereo impulse response at `sampleRate`.
 *
 *  Each channel is its own noise (so the two tails are uncorrelated), built
 *  from overlapping frames whose spectrum is set directly: every frequency
 *  starts at the low cut's gain and falls at its own rate (`decayAt`). The
 *  response is silent for the pre-delay, builds over the first frames, and
 *  ends where the slowest band has fallen 60 dB.
 *
 *  Level: each channel is scaled so that the power gain is 1 where the decay
 *  is `decayS` and the low cut has no effect (between the low cut and 1 kHz).
 *  A steady sound there comes out of the convolver at the level it went in,
 *  so a wet gain of g puts the wet 20·log10(g) dB from the dry. Above 1 kHz
 *  the tail is shorter, so the wet is lower. Deterministic for a given seed. */
export function buildRoomImpulse(
  sampleRate: number,
  room: RoomParams,
  seed: number = ROOM_SEED,
): [Float32Array, Float32Array] {
  const pre = Math.max(0, Math.round(room.preDelayMs * sampleRate / 1000));
  const frames = Math.max(1, Math.ceil(room.decayS * sampleRate / HOP));
  const length = pre + (frames - 1) * HOP + FRAME;
  const bins = FRAME / 2;

  /* Per bin: the low cut's gain, and the factor the magnitude falls by per hop. */
  const start = new Float64Array(bins);
  const perHop = new Float64Array(bins);
  for (let k = 1; k < bins; k++) {
    const f = k * sampleRate / FRAME;
    const x = (f / room.lowCutHz) ** 2;
    start[k] = room.lowCutHz > 0 ? x / Math.sqrt(1 + x * x) : 1;
    perHop[k] = Math.pow(10, -3 * HOP / (sampleRate * decayAt(f, room)));
  }
  const refPerHop = Math.pow(10, -3 * HOP / (sampleRate * room.decayS));

  const win = new Float64Array(FRAME);
  for (let i = 0; i < FRAME; i++) win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / FRAME);

  const rand = seededRandom(seed);
  const re = new Float64Array(FRAME);
  const im = new Float64Array(FRAME);
  const mag = new Float64Array(bins);
  const out: Float32Array[] = [];

  for (let ch = 0; ch < 2; ch++) {
    const acc = new Float64Array(length);
    mag.set(start);
    /* Expected energy as built, and as it would be with every bin at the
       reference: no low cut, the decay of `decayS`. Their ratio turns the
       measured energy into the reference's, which the scale is set on. */
    let expected = 0, reference = 0, ref = 1;
    for (let j = 0; j < frames; j++) {
      re.fill(0); im.fill(0);
      for (let k = 1; k < bins; k++) {
        const m = mag[k];
        const phase = 2 * Math.PI * rand();
        const r = m * Math.cos(phase), i = m * Math.sin(phase);
        re[k] = r; im[k] = i;
        re[FRAME - k] = r; im[FRAME - k] = -i;
        expected += m * m;
        mag[k] = m * perHop[k];
      }
      reference += (bins - 1) * ref * ref;
      ref *= refPerHop;
      inverseFft(re, im);
      const at = pre + j * HOP;
      for (let i = 0; i < FRAME; i++) acc[at + i] += re[i] * win[i];
    }
    let energy = 0;
    for (let i = 0; i < length; i++) energy += acc[i] * acc[i];
    /* A reference response's energy is its power gain times the share of the
       spectrum it fills, (bins − 1) of the `bins` up to Nyquist. */
    const target = (bins - 1) / bins;
    const scale = Math.sqrt(target * expected / (reference * energy));
    const data = new Float32Array(length);
    for (let i = 0; i < length; i++) data[i] = acc[i] * scale;
    out.push(data);
  }
  return [out[0], out[1]];
}

// ---------------------------------------------------------------------------
// The nodes
// ---------------------------------------------------------------------------

let ctx: BaseAudioContext | null = null;
let feed: AudioNode | null = null;
let wet: GainNode | null = null;
/* The convolver holding the current room; made when the amount first leaves 0. */
let convolver: ConvolverNode | null = null;
let fed = false;
let stale = true;
let amount = 0;
let room: RoomParams = { ...DEFAULT_ROOM };
let rebuildTimer: ReturnType<typeof setTimeout> | null = null;

/* Time constant of a wet-level change: fast enough to follow the slider,
   slow enough that a step makes no click. */
const WET_GLIDE_S = 0.02;

/** Attach the reverb between `input` (what it hears) and `output` (where the
 *  wet sound joins the dry). Called once, from initAudio. */
export function initReverb(c: BaseAudioContext, input: AudioNode, output: AudioNode): void {
  ctx = c;
  feed = input;
  wet = c.createGain();
  wet.gain.value = 0;
  wet.connect(output);
  apply();
}

/** Set the amount, 0 (off) … REVERB_MAX. Safe before audio exists: the value
 *  is kept and applied when initReverb runs. */
export function setReverbAmount(n: number): void {
  amount = clampReverbAmount(n);
  apply();
}

export function reverbAmount(): number { return amount; }

export function roomParams(): Readonly<RoomParams> { return room; }

/** Change the room (the ?loopdiag=1 overlay's rows; not persisted). A level
 *  change applies at once; anything else rebuilds the impulse response, shortly
 *  after the last change so a drag builds once. */
export function setRoomParams(patch: Partial<RoomParams>): void {
  const next = { ...room, ...patch };
  const shape = next.decayS !== room.decayS || next.hfRatio !== room.hfRatio
    || next.preDelayMs !== room.preDelayMs || next.lowCutHz !== room.lowCutHz;
  room = next;
  if (!shape) { apply(); return; }
  stale = true;
  if (rebuildTimer !== null) clearTimeout(rebuildTimer);
  rebuildTimer = setTimeout(() => { rebuildTimer = null; apply(); }, 80);
}

function apply(): void {
  if (!ctx || !feed || !wet) return;
  const now = ctx.currentTime;
  if (amount === 0) {
    if (fed && convolver) { feed.disconnect(convolver); fed = false; }
    wet.gain.setTargetAtTime(0, now, WET_GLIDE_S);
    return;
  }
  if (!convolver || stale) rebuild();
  if (!fed && convolver) { feed.connect(convolver); fed = true; }
  wet.gain.setTargetAtTime(wetGainFor(amount, room.topDb), now, WET_GLIDE_S);
}

/* A new room gets a new convolver: the old one is dropped with its tail. */
function rebuild(): void {
  if (!ctx || !feed || !wet) return;
  if (convolver) {
    if (fed) { feed.disconnect(convolver); fed = false; }
    convolver.disconnect();
  }
  const [left, right] = buildRoomImpulse(ctx.sampleRate, room);
  const buffer = ctx.createBuffer(2, left.length, ctx.sampleRate);
  buffer.getChannelData(0).set(left);
  buffer.getChannelData(1).set(right);
  convolver = ctx.createConvolver();
  convolver.normalize = false; /* the level is set in buildRoomImpulse */
  convolver.buffer = buffer;
  convolver.connect(wet);
  stale = false;
}
