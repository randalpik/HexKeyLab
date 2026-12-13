// Audio engine: voice lifecycle, sustain/aftertouch, waveform switching.
//
// Two voice paths:
//   • sample-based (piano + FluidR3 instruments) — delegates to SampleEngine
//     which owns the real complexity (loop scheduling, ramp sync, etc.).
//     See lessons.md for SampleEngine's invariants — never source.loop=true,
//     all wraps via scheduleSegmentSwitch, commitRampSync integrates in-flight.
//   • oscillator (sine/square/triangle) — direct Web Audio nodes here.
//
// Polyphonic aftertouch: handover ramp on first message anchored on strike
// velocity; thereafter short smoothing ramps track pressure. Decaying
// instruments (piano, harp) ignore aftertouch entirely.

import { audio } from '../state/audio.js';
import { pedal } from '../state/pedal.js';
import { selection } from '../state/selection.js';
import { savePrefs } from '../state/persistence.js';
import { keyFreq } from '../tuning/frequency.js';
import { SampleEngine, inflightExpRampValue } from './samples.js';
import { initCapture } from './capture.js';
import { initReverb } from './reverb.js';
import {
  AFTERTOUCH_RAMP_S,
  aftertouchTargetGain, velocityBaseVol,
} from './aftertouch.js';
import * as InstrumentRegistry from '../state/instrumentRegistry.js';
import { recordSeamEvent } from './diagnostics/loopOverlay.js';
import { onSelectionChanged } from '../effects/onSelectionChanged.js';
import {
  recordOn, recordOff, recordPa, recordDamper, recordSostenuto,
} from '../recording/capture.js';
import { DEFAULT_DYNAMIC_MAP } from '@hkl/shared/dynamics.js';
import { voiceId, isLiveVoice } from '../types.js';
import type { KeyId, Voice, VoiceId } from '../types.js';

/* Damper smoothing time-constant for setTargetAtTime. CC4 arrives as 0–127
   integer steps (~127 distinct values); ~25ms exponential smoothing tracks
   without zipper noise and avoids scheduling fights with cancelScheduledValues. */
const DAMPER_SMOOTH_TAU = 0.025;
/* Damper-contact threshold. Depth multiplies voice gain LINEARLY, so 0.05 is
   about -26 dB — and by the time a pedal change happens the note has already
   decayed well below that in absolute terms. Below this the damper is treated
   as having landed on the string: sustained voices release via the normal
   noteOff path, so syncAudio + draw + LED sync + the Composer bridge all stay
   consistent and the key unlights.

   This is a MUSICAL threshold, not a float epsilon — do not compare against it
   as though small values were numerical noise. It exists because a partial
   pedal release (the pedal never returning to true rest) otherwise leaves notes
   inaudibly ringing but fully lit, which reads as a wash of stuck keys on the
   lattice during video capture.

   Deliberately NOT applied as an input clamp on the expression jack's position
   (pedal.position.expr): that value must
   keep reporting the pedal's real position (see lessons.md — the at-rest ADC
   quirk was fixed at the input boundary precisely so the position reads honestly).
   The threshold is a sustain-semantics decision, so it lives here. */
export const DAMPER_RELEASE_FLOOR = 0.05;

export function instrIsSample(wf?: string): boolean { return !!SampleEngine.INSTRUMENTS[wf ?? audio.activeWaveform]; }
/* The four built-in oscillator waveforms. Guards the osc note path so a stale /
   invalid activeWaveform (e.g. '' before an instrument has resolved) never
   reaches `osc.type` — Web Audio logs "not a valid enum value of type
   OscillatorType" for anything else. Mirrors setActiveWaveform's isOsc check. */
const OSC_TYPES: readonly OscillatorType[] = ['sine', 'square', 'sawtooth', 'triangle'];
function isOscType(wf?: string): wf is OscillatorType {
  return OSC_TYPES.includes((wf ?? '') as OscillatorType);
}
export function instrDecays(wf?: string): boolean {
  const i = SampleEngine.INSTRUMENTS[wf ?? audio.activeWaveform];
  return i ? !!i.decays : false;
}
/* Combined predicate for transpose-style coordinate shifts: either the
   instrument decays naturally, or it's opted into stop+retrigger via
   replayOnTranspose (sustained keyboards whose looping samples sound
   phasey under crossfade). */
export function instrReplaysOnTranspose(wf?: string): boolean {
  const i = SampleEngine.INSTRUMENTS[wf ?? audio.activeWaveform];
  if (!i) return false;
  return !!i.decays || !!i.replayOnTranspose;
}

interface WebkitWindow extends Window {
  webkitAudioContext?: typeof AudioContext;
}

export function initAudio(): void {
  if (audio.audioCtx) return;
  /* Force 44.1 kHz to match native mp3 sample rate; avoids Web Audio resampling
     (which would skew period calculations in prepareLoop on 48kHz systems). */
  const ACtor = window.AudioContext || (window as WebkitWindow).webkitAudioContext!;
  try { audio.audioCtx = new ACtor({ sampleRate: 44100 }); }
  catch (e) { audio.audioCtx = new ACtor(); } /* fallback if sampleRate option unsupported */
  if (audio.audioCtx.sampleRate !== 44100) {
    console.warn('AudioContext sampleRate is ' + audio.audioCtx.sampleRate + ' (requested 44100). '
      + 'Precomputed loop points were generated for 44100Hz; sample splices may click '
      + 'because loop-point times will map to non-zero-crossing samples after resampling.');
  } else {
    console.log('AudioContext sampleRate: 44100 ✓');
  }
  /* Master chain: all source buses → masterBus → highShelf → limiter → destination,
     with the reverb (reverb.ts) as a second path from highShelf into the limiter.
     Defaults are tuned to be near-bypass for a single voice (shelf 0 dB; limiter
     threshold −3 dB with hard knee — single voices at the −3 dBFS sample peak
     ceiling won't push it). The limiter prevents dense-chord clipping at the
     source; the high-shelf is opt-in tone-tilt for residual recorded HF hiss.
     Both params are dialed in live via the ?loopdiag=1 overlay (no persistence). */
  audio.masterBus = audio.audioCtx.createGain(); audio.masterBus.gain.value = 1.0;
  audio.highShelf = audio.audioCtx.createBiquadFilter();
  audio.highShelf.type = 'highshelf';
  audio.highShelf.frequency.value = 5600;
  audio.highShelf.gain.value = -12;
  audio.limiter = audio.audioCtx.createDynamicsCompressor();
  audio.limiter.threshold.value = -3;
  audio.limiter.ratio.value = 20;
  audio.limiter.attack.value = 0.003;
  audio.limiter.release.value = 0.25;
  audio.limiter.knee.value = 0;
  audio.masterBus.connect(audio.highShelf);
  audio.highShelf.connect(audio.limiter);
  audio.limiter.connect(audio.audioCtx.destination);
  /* The reverb hears what the listener hears dry (after the shelf), and its
     wet sound joins before the limiter, so the capture tap records it too. */
  initReverb(audio.audioCtx, audio.highShelf, audio.limiter);
  /* Bus gains are pass-through (1.0). Per-waveform target amplitudes are baked
     into the per-note `vol` in noteOn so that single-note RMS lands at the same
     target (−18 dBFS) as sample-based instruments. The buses remain so future
     global mix tweaks have a single attachment point. */
  audio.oscGain = audio.audioCtx.createGain(); audio.oscGain.gain.value = 1.0; audio.oscGain.connect(audio.masterBus);
  audio.squareGain = audio.audioCtx.createGain(); audio.squareGain.gain.value = 1.0; audio.squareGain.connect(audio.masterBus);
  SampleEngine.init(audio.audioCtx, audio.masterBus, {
    instrumentProvider: (key) => InstrumentRegistry.getAudio(key),
    velocityToGain: velocityBaseVol,
    onSeamEvent: recordSeamEvent,
  }); /* sampleMaster at 0.9 */
  /* Fire-and-forget worklet load for the audio-capture tap. Best-effort:
     a load failure leaves capture unsupported but doesn't affect the engine.
     Kept off the synchronous init path so existing callers (toggleAudio,
     on-demand instrument load) don't need to await anything. */
  void initCapture(audio.audioCtx);
}

/* Start one voice at `freq` under `vid`, on the instrument `instrumentKey` (a
   per-event instrument of a multi-instrument playback) or, absent, on HKL's
   active instrument. `q`, `r`: the cell of a live voice, which a layout change
   retunes it by; absent for a playback voice, which keeps its pitch. No-op when
   `vid` is already sounding. Returns the voice it started, if any.
   `startAt` (AudioContext seconds, optional): anchor the attack on the audio
   clock instead of "now" (the playback lookahead scheduler in hkl-side.ts, so
   score-driven notes time on the sample-accurate audio clock rather than on
   JS-timer firing). */
function startVoice(vid: VoiceId, freq: number, q: number | undefined, r: number | undefined,
  velocity: number | undefined, startAt: number | undefined, instrumentKey: string | undefined): Voice | undefined {
  if (!audio.audioCtx) return undefined;
  if (audio.activeOscs[vid]) return undefined;
  /* Per-event instrument (multi-instrument playback): play ONLY with the
     requested instrument — never fall back to a DIFFERENT timbre. If its
     sample-set isn't loaded (load failed, or somehow not awaited), skip the
     note entirely rather than sound the wrong instrument. A note with no
     instrumentKey (single-instrument scores / live input) uses HKL's active
     instrument. */
  let wf: string;
  if (instrumentKey) {
    if (!SampleEngine.isInstrumentLoaded(instrumentKey)) return undefined;
    wf = instrumentKey;
  } else {
    wf = audio.activeWaveform;
  }
  /* `velocity` is the canonical musical velocity (per-device input normalization,
     incl. the Lumatone's per-key gain + decompression, already happened at input).
     The house curve (velocityBaseVol / SampleEngine) maps it to gain. */
  const adjVel = velocity ?? DEFAULT_DYNAMIC_MAP.mf;
  if (instrIsSample(wf) && SampleEngine.isInstrumentLoaded(wf)) {
    /* Velocity drives initial volume (via baseVol in segGain); pressureGain stays
       at 1.0 until the first aftertouch message for a sustained instrument, then
       ramps to the aftertouch-dictated gain. Instrument is passed per-voice — the
       engine tags the voice with it, so noteOff/aftertouch/damper resolve correctly
       even with other instruments sounding simultaneously. */
    SampleEngine.noteOn(vid, freq, adjVel, wf, startAt);
    audio.activeOscs[vid] = { type: 'sample', freq, instr: wf, q, r, vel: adjVel };
  } else if (isOscType(wf)) {
    const type = wf;
    const osc = audio.audioCtx.createOscillator();
    const gain = audio.audioCtx.createGain();
    osc.type = type; osc.frequency.value = freq;
    const simple = (type === 'sine' || type === 'triangle');
    /* Target single-note RMS = −18 dBFS, matching the per-sample normalization
       baked into sample instruments. Peak amplitude derives from the
       waveform's RMS-to-peak ratio: sine = 1/√2, triangle = 1/√3, square = 1.
       (TARGET_RMS = 10^(−18/20) ≈ 0.1259) */
    let vol = (type === 'sine')     ? 0.1779   /* 0.1259 × √2  */
            : (type === 'triangle') ? 0.2179   /* 0.1259 × √3  */
            :                         0.1259;  /* square (RMS = peak) */
    /* Velocity scaling — mirrors SampleEngine's curve so oscillator dynamics
       line up with sample instruments, and so PA's baseVol(eqVel)/baseVol(strikeVel)
       ratio (handleAftertouch) lands voices at matching peak loudness regardless
       of strike velocity. velocityBaseVol consults velocityCal's user curve. */
    vol *= velocityBaseVol(adjVel);
    /* Low-frequency perceptual loudness compensation (Fletcher-Munson). Pure
       tones lose perceived loudness below ~440 Hz; recorded instrument samples
       don't need this because their natural recordings already capture the
       right spectral character. Capped at 3× to avoid clipping at the bottom
       of the range. Square excluded — its harmonic richness already lifts
       perceived bass. */
    if (simple) { const boost = Math.min(3, Math.sqrt(440 / freq)); vol *= boost; }
    const atk = simple ? 0.02 : 0.04;
    /* `startAt` (lookahead playback): schedule the attack on the audio clock
     *  at the requested future moment. Floor against currentTime so a stale
     *  target doesn't try to schedule in the past. */
    const now = startAt != null
      ? Math.max(startAt, audio.audioCtx.currentTime + 0.001)
      : audio.audioCtx.currentTime;
    gain.gain.setValueAtTime(0, now);
    gain.gain.linearRampToValueAtTime(vol, now + atk);
    const dest = (type === 'square') ? audio.squareGain! : audio.oscGain!;
    /* damperGain sits between envelope and pressureGain — modulated while the
       key is in sustainedKeys to attenuate ringing under partial damper.
       Defaults to 1.0; pinned to 1.0 for sostenuto-locked keys. */
    const damperGain = audio.audioCtx.createGain(); damperGain.gain.value = 1.0;
    /* pressureGain sits between damperGain and bus — modulated by poly aftertouch.
       Initialized to 1.0 so the note plays at its envelope-driven volume until
       the first aftertouch message arrives (if any). */
    const pressureGain = audio.audioCtx.createGain(); pressureGain.gain.value = 1.0;
    osc.connect(gain); gain.connect(damperGain); damperGain.connect(pressureGain); pressureGain.connect(dest);
    osc.start(now);
    audio.activeOscs[vid] = { type: 'osc', q, r, osc, gain, damperGain, pressureGain, vol, vel: adjVel, startTime: now };
  }
  return audio.activeOscs[vid];
}

/** Strike the key `key` (a live note: Lumatone, QWERTY, piano input, mouse,
 *  `.hkr` playback) at its frequency in the live layout. `startAt`
 *  (AudioContext seconds, optional) anchors the attack on the audio clock;
 *  live-input paths omit it and attack immediately. */
export function noteOn(key: KeyId, velocity?: number, startAt?: number): void {
  if (!audio.audioEnabled || !audio.audioCtx) return;
  if (audio.activeOscs[key]) return;
  const parts = key.split(','), q = +parts[0], r = +parts[1];
  const v = startVoice(key, keyFreq(q, r), q, r, velocity, startAt, undefined);
  /* Seed PA from the held filter state when a voice is recreated under a
     still-pressed key — e.g. instrument switch via changeWaveform, or any
     other noteOff→noteOn while paFilter[key] is live. Lumatone fires PA only
     on change, so a held-steady key emits no fresh PA after the rebuild;
     without this, the new voice plays at velocity volume forever. We use
     the gated+smoothed value (filt.v) rather than the raw snapshot so that
     a held key whose pressure is currently below the gate threshold doesn't
     get spuriously seeded from sensor noise. Mark aftertouchSeen=true so
     the next incoming PA uses the short AFTERTOUCH_RAMP_S smoothing rather
     than the longer first-arrival handover ramp. Decaying instruments are
     skipped via handleAftertouch's instrDecays() early return. */
  const filt = audio.paFilter[key];
  if (v && filt && filt.open && filt.v > 0) {
    v.aftertouchSeen = true;
    handleAftertouch(key, filt.v);
  }
  /* Recording hook. Capture the velocity actually used by the audio engine, so
     playback reproduces the same dynamics. */
  recordOn(key, velocity ?? 100);
}

/** Sound a pitch for a Composer playback: `freq` Hz, filed under
 *  `voiceId(pitch, instrumentKey)`, where `pitch` is the playback voice key
 *  (`~` + pitchKey). The voice belongs to the scheduler: it has no cell, a
 *  layout change does not retune it, no aftertouch reaches it, the live-input
 *  reconciliation (syncAudio) skips it, and a recording does not capture it (a
 *  `.hkr` records keys, and a pitch need not have one). */
export function noteOnPitch(pitch: KeyId, freq: number, velocity?: number, startAt?: number, instrumentKey?: string): void {
  if (!audio.audioEnabled || !audio.audioCtx) return;
  startVoice(voiceId(pitch, instrumentKey), freq, undefined, undefined, velocity, startAt, instrumentKey);
}

/** Release the voice `vid`: a key for a live voice, a playback voice's full id
 *  for the scheduler. `releaseAt` (AudioContext seconds, optional): anchor the
 *  release on the audio clock instead of "now" (the playback lookahead
 *  scheduler); live-input paths omit it. */
export function noteOff(vid: VoiceId, releaseAt?: number): void {
  const e = audio.activeOscs[vid]; if (!e) return;
  if (e.type === 'sample') {
    SampleEngine.noteOff(vid, releaseAt);
  } else {
    /* Schedule the release on the audio clock at `releaseAt`; floor against
       currentTime so a stale target doesn't try to schedule in the past.
       Anchor at the voice's known steady-state `vol` (not e.gain.gain.value,
       which reads as the AudioParam's base value, not the automation-curve
       projection — wrong for the lookahead path where the attack ramp is
       scheduled but hasn't fired yet). */
    const ctxNow = audio.audioCtx!.currentTime;
    const now = releaseAt != null ? Math.max(releaseAt, ctxNow + 0.001) : ctxNow;
    e.gain.gain.cancelScheduledValues(now);
    e.gain.gain.setValueAtTime(e.vol, now);
    e.gain.gain.linearRampToValueAtTime(0, now + 0.06);
    e.osc.stop(now + 0.08);
  }
  delete audio.activeOscs[vid];
  /* aftertouchSnapshot is NOT deleted here — its lifecycle parallels
     keyVelocity's: it persists until the user fully releases the key
     (handler.ts unsustained note-off, releaseSustainedKey). Deleting on
     every voice teardown would wipe held-pressure state across instrument
     switches and leave the new voice playing at PA=0 forever. */
  if (isLiveVoice(vid)) recordOff(vid);
}

export function stopAllNotes(): void { for (const k in audio.activeOscs) noteOff(k); }

/** Glide sounding playback voices to new pitches over `rampMs`, reusing the
 *  same voice (no re-attack): a slur on a sustained instrument. Osc voices ramp
 *  `frequency`; sample voices crossfade via `slideAndFadeOut` → `noteOnFaded`,
 *  the same handoff the live pitch-transpose performs. Two-pass for samples so
 *  every old voice is told to fade before any new voice starts (avoids id
 *  collisions when a pair's newKey equals another pair's oldKey). Re-files
 *  `activeOscs` old→new; the voice carries its strike velocity (`vel`) along.
 *  Pairs whose oldKey isn't sounding are skipped.
 *
 *  Only the audio voice is migrated here; the caller owns the rest (the
 *  playback light, the voice tags). */
export function glideVoices(pairs: ReadonlyArray<{ oldKey: VoiceId; newKey: VoiceId; newFreq: number }>, rampMs: number, atTime?: number): void {
  if (!audio.audioEnabled || !audio.audioCtx) return;
  /* Multi-instrument playback: a slur is within one voice = one instrument, so
     the glide's new voice (noteOnFaded below) is created from THAT instrument —
     carried per-voice on the old voice's `instr` and passed explicitly to the
     engine, so a concurrently-sounding other instrument can't steal it. */
  /* `atTime` (AudioContext seconds, optional): anchor the glide on the audio
   *  clock at a planned future moment instead of currentTime, so slur
   *  boundaries are sample-accurate even when consecutive notes pack tightly
   *  enough that the visual-on setTimeouts fire on top of each other (a trill
   *  at fast tempo). */
  const ctxNow = audio.audioCtx.currentTime;
  const anchor = atTime != null ? Math.max(atTime, ctxNow + 0.001) : ctxNow;
  const rampDur = Math.max(0.001, rampMs / 1000);
  /* `fromFreq` is the predecessor voice's current target pitch; passed to
     sNoteOnFaded so the new voice's playbackRate starts there and ramps to
     the new pitch in lockstep with sSlideAndFadeOut's ramp on the old
     voice. Two pitch-matched sources, equal-power crossfade — no chord
     artifact at fast trill tempos. */
  const sampleMoves: { oldKey: VoiceId; newKey: VoiceId; newFreq: number; fromFreq: number; instr: string; vel: number; vol?: number }[] = [];
  for (const p of pairs) {
    if (p.oldKey === p.newKey) continue;
    const e = audio.activeOscs[p.oldKey];
    if (!e) continue;
    if (e.type === 'osc') {
      e.osc.frequency.cancelScheduledValues(anchor);
      e.osc.frequency.setValueAtTime(e.osc.frequency.value, anchor);
      e.osc.frequency.exponentialRampToValueAtTime(p.newFreq, anchor + rampDur);
      audio.activeOscs[p.newKey] = e;
      delete audio.activeOscs[p.oldKey];
    } else {
      /* e.freq tracks the voice's current target pitch (set at sNoteOn /
         sNoteOnFaded creation; updated by glideVoices' own re-file for
         sample voices on completion of a prior glide). For voices that
         have just been faded-in by an earlier glide step in this same
         tick, e.freq is already the post-ramp pitch — the right "from"
         value for the next glide. */
      sampleMoves.push({ oldKey: p.oldKey, newKey: p.newKey, newFreq: p.newFreq, fromFreq: e.freq, instr: e.instr, vel: e.vel });
    }
  }
  /* `atTime` propagates to both halves so the predecessor's fade-out and the
     new voice's fade-in line up sample-accurately at the slur boundary. */
  for (const mv of sampleMoves) mv.vol = SampleEngine.slideAndFadeOut(mv.oldKey, mv.newFreq, rampDur, atTime);
  for (const mv of sampleMoves) {
    SampleEngine.noteOnFaded(mv.newKey, mv.newFreq, mv.vol!, rampDur, mv.instr, atTime, mv.fromFreq);
    audio.activeOscs[mv.newKey] = { type: 'sample', freq: mv.newFreq, instr: mv.instr, vel: mv.vel };
    delete audio.activeOscs[mv.oldKey];
  }
}

export function handleAftertouch(key: KeyId, pressure: number): void {
  if (!audio.audioEnabled || !audio.audioCtx) return;
  const e = audio.activeOscs[key]; if (!e) return;
  /* Decay sample instruments (piano/harp/pizz) don't take aftertouch. Gate on
     THIS voice's instrument, not a global active one, so a decay voice sounding
     alongside a sustained one doesn't suppress the sustained voice's aftertouch. */
  if (e.type === 'sample' && instrDecays(e.instr)) return;
  /* Strike anchor = the musical velocity the voice was struck at (per-key gain
     already applied at input, not here). */
  const target = aftertouchTargetGain(pressure, e.vel);
  const now = audio.audioCtx.currentTime;
  /* Uniform short ramp on every PA message — the handover-duration scaling
     was producing a long pre-scheduled climb that didn't track input ("ramps
     quickly to the PA region without following actual pressure"). With each
     message getting AFTERTOUCH_RAMP_S, the gain chases the live target
     continuously: each new ramp picks up where the previous left off (via
     inflightExpRampValue), so the trajectory is continuous between messages
     and reflects the user's pressure input directly. */
  e.aftertouchSeen = true;
  const dur = AFTERTOUCH_RAMP_S;
  if (e.type === 'sample') {
    SampleEngine.setAftertouch(key, target, dur);
  } else if (e.type === 'osc' && e.pressureGain) {
    /* Same JS-tracked-ramp polyfill as sSetAftertouch — see samples.ts. */
    const tgt = Math.max(target, 0.0001);
    const anchor = e.paRampState ? inflightExpRampValue(e.paRampState, now) : e.pressureGain.gain.value;
    e.pressureGain.gain.cancelScheduledValues(now);
    e.pressureGain.gain.setValueAtTime(anchor, now);
    e.pressureGain.gain.exponentialRampToValueAtTime(tgt, now + dur);
    e.paRampState = { startVal: anchor, startTime: now, targetVal: tgt, endTime: now + dur };
  }
  recordPa(key, pressure);
}

export function replayActiveNotes(): void {
  /* Live-input reconciliation: only live voices. Playback voices are the
     scheduler's, and they are pitches, not keys to strike again. */
  const keys = Object.keys(audio.activeOscs).filter(isLiveVoice);
  keys.forEach(function (k) { noteOff(k); });
  keys.forEach(function (k) { noteOn(k, audio.keyVelocity[k]); });
}

export function syncAudio(): void {
  if (!audio.audioEnabled) { stopAllNotes(); return; }
  for (const k in audio.activeOscs) {
    /* Skip playback voices: the scheduler owns them, and their keys are lit
       through selection.playbackKeys, which this reconciliation never reads. */
    if (!isLiveVoice(k)) continue;
    if (!selection.selectedKeys.has(k) && !audio.sustainedKeys.has(k)) noteOff(k);
  }
  selection.selectedKeys.forEach(function (k) {
    if (!audio.activeOscs[k]) noteOn(k, audio.keyVelocity[k]);
  });
}

export function toggleAudio(): void {
  audio.audioEnabled = (document.getElementById('cbAudio') as HTMLInputElement).checked;
  savePrefs({ audioEnabled: audio.audioEnabled });
  if (audio.audioEnabled) {
    initAudio();
    if (audio.audioCtx!.state === 'suspended') audio.audioCtx!.resume();
    syncAudio();
  } else {
    stopAllNotes();
  }
}

function wfStartLoading(sel: HTMLSelectElement, total: number): void {
  sel.classList.add('wf-loading'); sel.disabled = true;
  const opt = sel.options[sel.selectedIndex];
  opt.dataset.origText = opt.textContent ?? '';
  opt.textContent = '0/' + total;
}
function wfUpdateLoading(sel: HTMLSelectElement, loaded: number, total: number): void {
  sel.options[sel.selectedIndex].textContent = loaded + '/' + total;
}
function wfFinishLoading(sel: HTMLSelectElement, success: boolean): void {
  sel.classList.remove('wf-loading'); sel.disabled = false;
  for (let i = 0; i < sel.options.length; i++) {
    const ot = sel.options[i].dataset.origText;
    if (ot) { sel.options[i].textContent = ot; delete sel.options[i].dataset.origText; }
  }
  if (!success) sel.value = audio.activeWaveform;
  audio.wfLoadingKey = null;
}

/* The instrument load in flight, if there is one (changeWaveform,
   setActiveWaveform). It settles, and never rejects, once audio.activeWaveform
   holds the outcome. The sample engine starts a second load for a key that is
   still loading, so whoever must wait for the active instrument (a Composer
   playback, bridge/hkl-side.ts) waits on this and loads nothing. */
let wfLoad: Promise<void> | null = null;
function trackWfLoad(load: Promise<void>): void {
  wfLoad = load;
  void load.then(() => { if (wfLoad === load) wfLoad = null; });
}
export function activeInstrumentLoad(): Promise<void> | null { return wfLoad; }

export function changeWaveform(): void {
  const sel = document.getElementById('waveform') as HTMLSelectElement;
  const wf = sel.value;
  sel.blur();
  if (audio.wfLoadingKey) return;
  savePrefs({ waveform: wf });
  const instr = SampleEngine.INSTRUMENTS[wf];
  if (instr && !SampleEngine.isInstrumentLoaded(wf)) {
    /* on-demand load with progress — don't touch current audio until success */
    audio.wfLoadingKey = wf;
    initAudio();
    wfStartLoading(sel, instr.samples.length);
    trackWfLoad(SampleEngine.loadInstrument(wf, function (loaded: number, tot: number) {
      wfUpdateLoading(sel, loaded, tot);
    }).then(function () {
      console.log(instr.name + ' loaded');
      wfFinishLoading(sel, true);
      audio.activeWaveform = wf;
      /* Live voices only — playback voices keep their own instrument. */
      const playing = Object.keys(audio.activeOscs).filter(isLiveVoice);
      playing.forEach(function (k) { noteOff(k); });
      playing.forEach(function (k) { noteOn(k, audio.keyVelocity[k]); });
    }).catch(function (err: unknown) {
      console.error((instr.name || wf) + ' load failed:', err);
      SampleEngine.unloadInstrument(wf); /* ensure no partial buffers linger */
      wfFinishLoading(sel, false);
    }));
    return;
  }
  /* already loaded or oscillator — switch immediately (live voices only, as
     above) */
  audio.activeWaveform = wf;
  const playing = Object.keys(audio.activeOscs).filter(isLiveVoice);
  playing.forEach(function (k) { noteOff(k); });
  playing.forEach(function (k) { noteOn(k, audio.keyVelocity[k]); });
}

/** Programmatically switch the active instrument to `wf` (a sample-set key or
 *  oscillator type) — used by Sync-to-Composer instrument-follow. Loads a
 *  not-yet-loaded sample-set on demand (switch applies on completion), updates
 *  the #waveform selector to reflect it, and — unlike changeWaveform — does NOT
 *  persist it to prefs (note-entry following shouldn't overwrite the user's
 *  chosen default). No-op for an unknown key, while another load is in flight,
 *  or when already active. */
export function setActiveWaveform(wf: string): void {
  const isOsc = wf === 'sine' || wf === 'square' || wf === 'sawtooth' || wf === 'triangle';
  if (!isOsc && !SampleEngine.INSTRUMENTS[wf]) return;
  if (audio.wfLoadingKey) return;
  if (audio.activeWaveform === wf) return;
  const sel = document.getElementById('waveform') as HTMLSelectElement | null;
  const reflect = (): void => { if (sel && sel.value !== wf) sel.value = wf; };
  if (!isOsc && !SampleEngine.isInstrumentLoaded(wf)) {
    audio.wfLoadingKey = wf;
    initAudio();
    trackWfLoad(SampleEngine.loadInstrument(wf).then(function () {
      audio.wfLoadingKey = null;
      audio.activeWaveform = wf;
      reflect();
    }).catch(function (err: unknown) {
      audio.wfLoadingKey = null;
      SampleEngine.unloadInstrument(wf);
      console.error('sync-to-composer instrument load failed: ' + wf, err);
    }));
    return;
  }
  audio.activeWaveform = wf;
  reflect();
}

/* Lower a sustained voice's damperGain toward `depth` (with smoothing). Sample
   voices delegate to SampleEngine since their damperGain lives inside the
   engine's voice closure.

   INVARIANT: the damper never raises a voice's level. `damperLevel` is a
   per-voice one-way ratchet — min(previous level, depth) — so a partial lift
   followed by re-pressing the pedal holds the note where the lift left it
   instead of swelling it back up. A real damper that has touched the string
   has already taken that energy; pressing the pedal again cannot return it.
   The ratchet lives on the Voice record, so it resets only when a fresh voice
   is created (a re-strike), never through pedal motion. */
function applyDamperToVoice(key: KeyId, depth: number): void {
  if (!audio.audioCtx) return;
  const v = audio.activeOscs[key];
  if (!v) return;
  if (depth >= (v.damperLevel ?? 1)) return;
  v.damperLevel = depth;
  if (v.type === 'sample') {
    SampleEngine.setVoiceDamperDepth(key, depth, DAMPER_SMOOTH_TAU);
  } else {
    const now = audio.audioCtx.currentTime;
    v.damperGain.gain.cancelScheduledValues(now);
    v.damperGain.gain.setTargetAtTime(depth, now, DAMPER_SMOOTH_TAU);
  }
}

/* Release a single sustained key through the normal teardown path. */
function releaseSustainedKey(key: KeyId): void {
  selection.selectedKeys.delete(key);
  delete audio.keyVelocity[key];
  delete audio.aftertouchSnapshot[key];
  delete audio.paFilter[key];
  audio.sustainedKeys.delete(key);
}

/* Damper-pedal entry point. Combines every damper source (pedal.damper: the
   Lumatone's jacks, the piano input's pedal, the two playbacks) via max,
   updates audio.damperDepth + sustainPedalDown, walks sustainedKeys to apply
   the new depth (skipping sostenuto-locked keys), and collapses to per-key
   release when depth crosses below DAMPER_RELEASE_FLOOR.

   sustainPedalDown is gated on the SAME threshold, not on depth > 0. The two
   must move together: sustainPedalDown is what the three note-off sites
   (midi/handler, input/keyboard-notes, midi/piano) consult to decide whether a
   released key enters sustainedKeys. If it stayed `depth > 0`, every depth in
   (0, DAMPER_RELEASE_FLOOR] would become a stuck-note zone — the pedal resting
   partially depressed adds each released key to sustainedKeys, and nothing
   calls setDamperDepth again while the pedal sits still, so the note hangs lit
   and inaudible forever. Same bug class as the CC 4 = 1 stuck sustain. */
export function setDamperDepth(): void {
  const d = pedal.damper;
  const depth = Math.max(d.expr, d.sus, d.piano, d.composer, d.playback);
  audio.damperDepth = depth;
  audio.sustainPedalDown = depth > DAMPER_RELEASE_FLOOR;
  recordDamper();
  if (depth > DAMPER_RELEASE_FLOOR) {
    audio.sustainedKeys.forEach(function (k) {
      if (!audio.sostenutoLockedKeys.has(k)) applyDamperToVoice(k, depth);
    });
    return;
  }
  /* depth dropped to ~0: release sustained keys not also locked by sostenuto */
  if (audio.sustainedKeys.size === 0) return;
  const toRelease: KeyId[] = [];
  audio.sustainedKeys.forEach(function (k) {
    if (!audio.sostenutoLockedKeys.has(k)) toRelease.push(k);
  });
  if (toRelease.length === 0) return;
  toRelease.forEach(releaseSustainedKey);
  onSelectionChanged();
}

/* Sostenuto-on: snapshot currently selected keys into the locked set. Locked
   keys hold whatever damper level they already have — setDamperDepth skips
   them, so they ride through damper changes — but are never restored upward:
   a sustained note the damper had already attenuated stays attenuated (see
   applyDamperToVoice). New strikes after this point are NOT locked. */
export function sostenutoOn(): void {
  audio.sostenutoLockedKeys = new Set(selection.selectedKeys);
  audio.sostenutoActive = true;
  recordSostenuto(true);
}

/* Sostenuto-off: clear the locked set. Previously-locked keys currently in
   sustainedKeys are now subject to damper — apply current depth (ratcheted:
   only ever lowers), or release them if the damper is also up. */
export function sostenutoOff(): void {
  if (!audio.sostenutoActive) { recordSostenuto(false); return; }
  const wasLocked = audio.sostenutoLockedKeys;
  audio.sostenutoLockedKeys = new Set();
  audio.sostenutoActive = false;
  recordSostenuto(false);
  const depth = audio.damperDepth;
  if (depth > DAMPER_RELEASE_FLOOR) {
    /* damper still engaged — locked keys keep ringing under damper attenuation */
    wasLocked.forEach(function (k) {
      if (audio.sustainedKeys.has(k)) applyDamperToVoice(k, depth);
    });
    return;
  }
  /* damper is up — release any locked keys that are in sustainedKeys */
  let touched = false;
  wasLocked.forEach(function (k) {
    if (audio.sustainedKeys.has(k)) { releaseSustainedKey(k); touched = true; }
  });
  if (touched) onSelectionChanged();
}

/* ramp active voices — or retrigger for decaying instruments */
export function rampActiveFreqs(dur: number): void {
  if (!audio.audioEnabled || !audio.audioCtx) return;
  if (instrDecays()) { replayActiveNotes(); return; }
  const now = audio.audioCtx.currentTime;
  /* Retunes the live voices: each to its key's pitch in the new layout. A
     Composer playback voice has no cell and keeps its pitch. */
  for (const k in audio.activeOscs) {
    const e = audio.activeOscs[k];
    if (e.q === undefined || e.r === undefined) continue;
    const f = keyFreq(e.q, e.r);
    if (e.type === 'osc') {
      e.osc.frequency.setValueAtTime(e.osc.frequency.value, now);
      e.osc.frequency.exponentialRampToValueAtTime(f, now + dur);
    } else if (e.type === 'sample') {
      SampleEngine.rampFreq(k, f, dur);
    }
  }
}
