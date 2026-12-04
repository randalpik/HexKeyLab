// HKL-side bridge. Lives in the main HKL app (index.html). Three jobs:
//
//   1. Broadcast held-keys to Composer whenever the held notes or the layout
//      change. Driven event-style from the existing effects/* fan-outs
//      (broadcastHeldKeys is exported and called from onSelectionChanged /
//      onTuningChanged / onRefChanged / the alignment setter). A note crosses
//      as its pitch record, fully resolved (spelling, MIDI note, colors,
//      velocity), never as a cell, and the message carries the layout state
//      the keys are held in, which Composer stamps on a note it enters. So
//      Composer imports none of HKL's tuning logic and is told nothing else
//      about the layout. The broadcast bails on an unchanged signature, so
//      callers can fire it liberally.
//
//      Why event-driven, not requestAnimationFrame: browsers throttle rAF to
//      ~1 Hz or suspend it entirely in background tabs (HTML spec, Firefox +
//      Chromium + Safari). With HKL in a background tab and Composer focused,
//      a polled bridge stalls while audio keeps playing — Composer never sees
//      the held notes. Event-driven dispatch runs in the same call stack as
//      the input handler that fired noteOn, so it survives tab-throttling.
//
//   2. Respond to Composer handshake / state requests with hkl-hello plus
//      a fresh held-keys broadcast.
//
//   3. Receive play-chord / play-score / stop-playback. Dispatch to the
//      audio engine; emit playback-position acks as each chord onset fires.
//
//   4. The two layout syncs (`score-layout`): a layout state stored on a note
//      of the score, applied through ui/layout-state.ts. HKL's layout follows
//      a score in no other way.

import { createHklBridge, createAnalyzerHklBridge, createOrchestratorHklBridge, PROTOCOL_VERSION, ANALYZER_PROTOCOL_VERSION, ORCHESTRATOR_PROTOCOL_VERSION } from '@hkl/bridge/channel.js';
import type {
  ComposerEvent, PlaybackEvent, PlaybackRefusal, PitchRef, PedalEvent, ResolvedNote,
} from '@hkl/bridge/protocol.js';
import type { AnalyzerEvent } from '@hkl/bridge/analyzer-protocol.js';
import type { OrchestratorEvent } from '@hkl/bridge/orchestrator-protocol.js';
import * as InstrumentRegistry from '../state/instrumentRegistry.js';
import * as CdnConfigRegistry from '../state/cdnConfigRegistry.js';
import { selection } from '../state/selection.js';
import { audio } from '../state/audio.js';
import { tuning } from '../state/tuning.js';
import { view } from '../state/view.js';
import { resolveNoteSpec } from '../tuning/spell.js';
import { noteOnPitch, noteOff, stopAllNotes, instrReplaysOnTranspose, glideVoices, setActiveWaveform, initAudio, activeInstrumentLoad } from '../audio/engine.js';
import { SampleEngine } from '../audio/samples.js';
import { syncPianoOut, restrikePianoOut, sendSustainPedal, isPianoOutEnabled } from '../midi/piano-out.js';
import { pedal } from '../state/pedal.js';
import { draw, requestDraw, validateRefNoteCandidate } from '../render/draw.js';
import { setComposerScore, setComposerCursor, setComposerPlaybackBars, clearComposerFrame } from '../render/composer-frame.js';
import { publishComposerScore, publishComposerPlayback, publishComposerZoom } from './overlay-publish.js';
import { DEFAULT_DYNAMIC_MAP } from '@hkl/shared/dynamics.js';
import { setSelectionFromComposer, onComposerBye, referenceNote } from '../state/reference.js';
import { loadPrefs } from '../state/persistence.js';
import type { NoteFrame } from '@hkl/shared/convert.js';
import { recordFromKey, recordFreq, pitchKey, cellOfRecord, type NoteRecord } from '@hkl/shared/record.js';
import { isLayoutState, layoutStateKey } from '@hkl/shared/layout-state.js';
import { currentLayoutState, applyLayoutState } from '../ui/layout-state.js';
import { flashInfoLine } from '../render/info.js';
import { voiceId, coordOf, PITCH_PREFIX } from '../types.js';
import type { KeyId, VoiceId } from '../types.js';
import { flashKey } from '../render/key-flash.js';

const bridge = createHklBridge();
const analyzerBridge = createAnalyzerHklBridge();
const orchestratorBridge = createOrchestratorHklBridge();

/* ── resolution helpers ──────────────────────────────────────────────────── */

/** The live layout as a note frame. */
function liveFrame(): NoteFrame {
  return { mode: tuning.mode, mapping: tuning.mapping, anchor: tuning.anchor, banded: tuning.banded };
}

/** Key (q, r) of the live layout as a bridge ResolvedNote: the spelled note
 *  (record, spelling, colors) plus this key's most recent velocity. The cell
 *  itself is not sent. */
function resolveKey(q: number, r: number): ResolvedNote {
  const { q: _q, r: _r, ...note } = resolveNoteSpec(q, r);
  return { ...note, invert: !!note.invert, velocity: audio.keyVelocity[q + ',' + r] ?? DEFAULT_DYNAMIC_MAP.mf };
}

/* ── held-keys polling ───────────────────────────────────────────────────── */

let lastHeldSerialized = '';

/* Held keys are not broadcast while a playback runs. A playback lights its
   keys through its own set (selection.playbackKeys, below), so it no longer
   echoes into the held keys; the gate stays because Composer's note entry has
   not been checked against input arriving mid-playback. The end of a playback
   re-broadcasts. */
let playbackActive = false;

/* ── playback notes and lights ───────────────────────────────────────────────
 *
 * A note of a playback is a pitch (its record), not a key. Its voice is filed
 * under the pitch, and while it sounds it holds a LIGHT: the key of the live
 * layout that sounds that pitch (the one nearest the home ref when several do),
 * or none when the layout has no key for it. The search is the whole lattice,
 * solved from the tuning (`cellOfRecord`).
 *
 * Lights live in selection.playbackKeys, never in the player's
 * selection.selectedKeys, and playback voices never enter audio.sustainedKeys:
 * the two sets every live-input path acts on stay the player's, so a playback
 * cannot change what a key press, a release, a pedal or Clear does. */

/** A note of a playback as HKL sounds it. `key` is what its voice and its
 *  light are filed under: `~` + the pitch. */
interface PlayNote {
  rec: NoteRecord;
  key: KeyId;
  freq: number;
}

function playNote(rec: NoteRecord): PlayNote {
  return { rec, key: PITCH_PREFIX + pitchKey(rec), freq: recordFreq(rec) };
}

/** One pitch's light. Several events, and several instruments, can sound one
 *  pitch at once, so it is counted: lit from the first hold to the last. */
interface PlaybackLight {
  rec: NoteRecord;
  count: number;
  cell: KeyId | null;
}
const playbackLights = new Map<KeyId, PlaybackLight>();

function cellOfPitch(rec: NoteRecord): KeyId | null {
  const c = cellOfRecord(rec, liveFrame(), referenceNote.q, referenceNote.r);
  return c ? c[0] + ',' + c[1] : null;
}

/* selection.playbackKeys is exactly the cells of the lights. */
function syncPlaybackKeys(): void {
  selection.playbackKeys.clear();
  for (const l of playbackLights.values()) if (l.cell) selection.playbackKeys.add(l.cell);
}

/** Take one hold on a note's light. */
function lightPlayback(n: PlayNote): void {
  const l = playbackLights.get(n.key);
  if (l) { l.count++; return; }
  playbackLights.set(n.key, { rec: n.rec, count: 1, cell: cellOfPitch(n.rec) });
  syncPlaybackKeys();
}

/** Release one hold on the light filed under `key` (a PlayNote's key). */
function unlightPlayback(key: KeyId): void {
  const l = playbackLights.get(key);
  if (!l || --l.count > 0) return;
  playbackLights.delete(key);
  syncPlaybackKeys();
}

/** The key a sounding playback pitch lights now, if the live layout has one. */
function litCellOf(key: KeyId): KeyId | null {
  return playbackLights.get(key)?.cell ?? null;
}

/** Find every light's key again in the live layout. Called when the tuning,
 *  mapping, banding or anchor changes (onTuningChanged) and when the ref does
 *  (onRefChanged): the voices keep their pitch, and the lights move to the
 *  keys that sound it now. The caller redraws. */
export function relightPlayback(): void {
  if (playbackLights.size === 0) return;
  for (const l of playbackLights.values()) l.cell = cellOfPitch(l.rec);
  syncPlaybackKeys();
  syncPianoOut();
}

/* Performance mode (Composer-driven): when active, every live note-on is
   forwarded to Composer as a `player-note-struck` event so Composer's
   input-driven playback cursor can advance. Gated so the strike stream stays
   silent otherwise. Suppressed during playbackActive (a play-score in flight
   would otherwise echo its own audio as player input). */
let performanceMode = false;

/** Broadcast the current held-keys set if its signature changed. Safe to
 *  call from any state-mutation site; no-op when nothing changed or when
 *  playback is suppressing echoes. */
export function broadcastHeldKeys(): void {
  if (playbackActive) return;
  const keys: ResolvedNote[] = [];
  for (const keyId of selection.selectedKeys) {
    const parts = keyId.split(',');
    const q = parseInt(parts[0], 10);
    const r = parseInt(parts[1], 10);
    if (Number.isFinite(q) && Number.isFinite(r)) {
      keys.push(resolveKey(q, r));
    }
  }
  keys.sort((a, b) => a.midi - b.midi);
  /* The signature is what Composer keeps: of each note its pitch, inversion,
     spelling and velocity, and the layout state it stamps on an entered note.
     So a layout change is sent even with no key held, and a retune that
     changes what a held key sounds is sent with the new pitch. */
  const layout = currentLayoutState();
  const sig = layoutStateKey(layout) + ' ' + keys.map((k) => k.pitch + (k.invert ? 'i' : '') + '|' + k.fifth + ':' + k.velocity).join(' ');
  if (sig !== lastHeldSerialized) {
    lastHeldSerialized = sig;
    bridge.send({ type: 'held-keys', keys, layout });
  }
}

/** Forward a single live note strike to Composer for Performance mode. Called
 *  from the MIDI note-on path. No-op unless Performance mode is active and no
 *  play-score is in flight. Reuses `resolveKey` so the strike's identity
 *  (pitch, spelling, color) is exactly what held-keys resolves. */
export function broadcastPlayerNote(q: number, r: number): void {
  if (!performanceMode || playbackActive) return;
  bridge.send({ type: 'player-note-struck', note: resolveKey(q, r) });
}

/* ── instrument resolution (Composer sends a NAME; HKL owns the timbre) ──────
 * Composer identifies each instrument only by its user-facing name (its score
 * `<label>`). HKL maps that name to a sample-set key by matching it CASE-
 * SENSITIVELY against the live #waveform dropdown option TEXT — so user-imported
 * instruments participate automatically — falling back to the key of the option
 * labeled "Piano" (guaranteed present as the default base instrument) when
 * nothing matches. Same live-DOM idiom as controls-core's outlineFromDom(). */
function resolveInstrumentLabel(name: string): string {
  const sel = document.getElementById('waveform') as HTMLSelectElement | null;
  let pianoValue: string | undefined;
  if (sel) {
    for (const opt of Array.from(sel.options)) {
      const text = (opt.textContent ?? '').trim();
      if (text === name) return opt.value;
      if (text === 'Piano') pianoValue = opt.value;
    }
  }
  /* splendid_piano is the value behind the static "Piano" option; the fallback
     here only bites if the dropdown is somehow missing (never in practice). */
  return pianoValue ?? 'splendid_piano';
}

/* Pizzicato sample-set variants, keyed by resolved HKL sample-set key. A pizz
 * cue sounds the instrument's own shipped variant, else ANY library pizz (Max:
 * "I'd rather hear viola pizz than no pizz for any other string"). Moved here
 * from Composer — HKL owns the sample registry, so the base→pizz mapping does
 * too. Extend this map (and ship the matching `<key>_pizz`) for a true pizz. */
const ARTIC_VARIANTS: Readonly<Record<string, string>> = { viola: 'viola_pizz' };
const PIZZ_VARIANTS: ReadonlyArray<string> = [...new Set(Object.values(ARTIC_VARIANTS))];
function pizzVariantFor(baseKey: string): string | null {
  return ARTIC_VARIANTS[baseKey] ?? PIZZ_VARIANTS[0] ?? null;
}

/** Resolve a wire PlaybackEvent's instrument to a sample-set key: name → key
 *  (dropdown match, Piano fallback), then the pizzicato variant when the event
 *  carries a pizz cue. Absent name ⇒ undefined (play through HKL's active
 *  instrument — the historic single-instrument behavior). */
function resolveEventInstrument(ev: { instrumentName?: string; pizz?: boolean }): string | undefined {
  if (ev.instrumentName == null) return undefined;
  let key = resolveInstrumentLabel(ev.instrumentName);
  if (ev.pizz) { const pz = pizzVariantFor(key); if (pz) key = pz; }
  return key;
}

/* ── playback dispatch ───────────────────────────────────────────────────── */

/* Internal scheduler shapes: the wire events/pedals carry an instrument NAME;
   the scheduler works with the resolved sample-set `instrumentKey` (computed
   once at playScore ingestion), so every downstream helper keeps reading
   `.instrumentKey` exactly as before. */
/** A playback event with its notes as HKL sounds them. */
type PlayEvent = Omit<PlaybackEvent, 'notes'> & { notes: ReadonlyArray<PlayNote> };
type SchedEvent = PlayEvent & { instrumentKey?: string };
type SchedPedal = PedalEvent & { instrumentKey?: string };

interface ActivePlayback {
  canceled: boolean;
  pending: Set<number>; /* visual setTimeout handles, so stop-playback can clear them */
  /* VoiceIds we noteOn'd, for force-off on stop. Keyed by VoiceId (not coord)
     so two instruments sounding the same (q, r) are tracked independently. */
  heldKeys: Set<VoiceId>;
  /* Monotonic per-VOICE tag. Each audio-scheduled noteOn bumps the voice's
     seq; each off-visual snapshot captures the seq it owns and only tears
     down if it still matches. This is how back-to-back same-pitch events
     avoid the previous event's off handler killing the fresh voice. */
  voiceSeq: Map<VoiceId, number>;
  nextSeq: number;
  /* Recursive setTimeout for the lookahead driver. Separate from `pending`
     so the driver lifecycle is clear in cancellation. */
  driverHandle?: number;
  /* Voices whose scheduled note-off was DEFERRED because the score's pedal was
     down at the time, each with the instrument whose pedal holds it. They keep
     ringing, and keep their light, until a pedal-up event releases them (or
     playback ends / aborts). This map is the one record of them: they are not
     in audio.sustainedKeys, which is the player's. Their voiceSeq/heldKeys
     entries are left intact so abort still tears them down. */
  pedalSustained: Map<VoiceId, string | undefined>;
  /* True once any pedal-down event has fired in this run — gates the teardown
     reset (release global damper flags + external CC 64) on stop/finish. */
  pedalEngaged: boolean;
  /* Which instruments currently have their pedal DOWN (per-instrument damper;
     keyed by instrumentKey, undefined = the single-instrument / global pedal).
     A per-instrument pedal-up releases only its own deferred voices; the global
     damper flags + CC 64 reset only when this set empties. */
  pedalEngagedInstr: Set<string | undefined>;
}

let active: ActivePlayback | null = null;

function newPlayback(): ActivePlayback {
  return {
    canceled: false, pending: new Set(), heldKeys: new Set(), voiceSeq: new Map(),
    nextSeq: 0, pedalSustained: new Map(), pedalEngaged: false, pedalEngagedInstr: new Set(),
  };
}

/** Release any pedal-deferred playback voices and reset the global damper
 *  state this run engaged. Used by both natural finish and abort. Uses the
 *  playback teardown idiom (direct noteOff) rather than the live damper-
 *  release machinery, so it stays consistent with the rest of the scheduler
 *  and avoids re-entering onSelectionChanged mid-playback. */
/** Note-off one pedal-deferred voice (by VoiceId) + drop its bookkeeping. */
function releaseDeferredKey(pb: ActivePlayback, vid: VoiceId): void {
  pb.voiceSeq.delete(vid);
  noteOff(vid);
  pb.heldKeys.delete(vid);
  unlightPlayback(coordOf(vid));
}

/** Reset the GLOBAL damper flags + external CC 64 (only meaningful once no
 *  instrument's pedal is still down). Flags set DIRECTLY — NOT via
 *  setDamperDepth(), which runs onSelectionChanged → syncAudio (the live-input
 *  reconciliation that would clip a fresh same-moment attack). Playback owns
 *  its voices via explicit noteOff; the global engine never reconciles them. */
function resetGlobalDamperFlags(pb: ActivePlayback): void {
  if (!pb.pedalEngaged) return;
  pb.pedalEngaged = false;
  pedal.damper.composer = 0;
  audio.sustainPedalDown = false;
  audio.damperDepth = 0;
  sendSustainPedal(false);
}

/** Release every pedal-deferred voice (finish / abort), regardless of which
 *  instrument held it, and reset the global damper state. */
function releasePlaybackPedal(pb: ActivePlayback): void {
  for (const k of pb.pedalSustained.keys()) releaseDeferredKey(pb, k);
  pb.pedalSustained.clear();
  pb.pedalEngagedInstr.clear();
  resetGlobalDamperFlags(pb);
}

/** Force-off any voices still held when a run ends normally. Every scheduled
 *  off has fired by lastEndMs+50, so anything still in heldKeys at that point
 *  is an ORPHAN — an event whose off was never scheduled (a `noOff` glide
 *  predecessor whose successor fell back to a plain attack, because the
 *  predecessor's voice was gone from activeOscs at tick time) or whose off
 *  handler threw and was swallowed by logPlaybackError. Without this sweep the
 *  voice rings on and stays lit forever, and UNRECOVERABLY: finish clears
 *  `active`, so a later stop-playback early-returns in abortActive and can
 *  never reach it. Abort has always swept; natural finish did not.
 *
 *  Reaching this with a non-empty set means a scheduling bug upstream, not
 *  ordinary teardown, so it warns with the offending voices — the hkl-inspect
 *  console scanners surface that. */
function sweepOrphanedVoices(pb: ActivePlayback): void {
  if (pb.heldKeys.size === 0) return;
  const orphans = Array.from(pb.heldKeys);
  pb.heldKeys.clear();
  for (const vid of orphans) {
    try {
      pb.voiceSeq.delete(vid);
      noteOff(vid);
      unlightPlayback(coordOf(vid));
    } catch (err) {
      logPlaybackError('finish-sweep', { vid }, err);
    }
  }
  /* The sweep changed both the sounding set and the highlight, and it runs
     AFTER the finish handler's own syncPianoOut — so re-mirror + redraw. */
  try { syncPianoOut(); requestDraw(); } catch { /* teardown must not throw */ }
  console.warn('[playback] finish: released ' + orphans.length
    + ' orphaned voice(s) whose note-off never fired', orphans);
}

/** Release only the voices held by ONE instrument's pedal (a per-instrument
 *  pedal-up). The global damper flags reset only once no instrument's pedal
 *  remains down. */
function releaseInstrumentPedal(pb: ActivePlayback, instrumentKey: string | undefined): void {
  for (const [k, owner] of Array.from(pb.pedalSustained)) {
    if (owner !== instrumentKey) continue;
    releaseDeferredKey(pb, k);
    pb.pedalSustained.delete(k);
  }
  pb.pedalEngagedInstr.delete(instrumentKey);
  if (pb.pedalEngagedInstr.size === 0) resetGlobalDamperFlags(pb);
}

/** Apply one pedal transition at its scheduled (wall-clock) moment. Down →
 *  engage the damper (the score's later note-offs defer into pb.pedalSustained;
 *  the damper is HKL's one damper, so a key the player releases meanwhile is
 *  sustained too, as under any other damper source) + CC 64 = 127. Up → release the deferred voices + CC 64 = 0. Binary sustain,
 *  so ~driver-tick jitter on the transition is inaudible (matches the note-off
 *  jitter tolerance documented above). */
function applyPedalTransition(pb: ActivePlayback, dir: PedalEvent['dir'], instrumentKey: string | undefined): void {
  if (pb.canceled) return;
  if (dir === 'down') {
    pb.pedalEngaged = true;
    pb.pedalEngagedInstr.add(instrumentKey);
    /* Global hardware flags engage on any instrument's pedal-down (external CC
       64 mirroring stays global — per-instrument external routing is out of
       scope for this prerequisite). Set directly; see resetGlobalDamperFlags. */
    pedal.damper.composer = 1;
    audio.sustainPedalDown = true;
    audio.damperDepth = 1;
    sendSustainPedal(true);
    return;
  }
  releaseInstrumentPedal(pb, instrumentKey);
  syncPianoOut();
  requestDraw();
}

function abortActive(): void {
  if (!active) return;
  active.canceled = true;
  if (active.driverHandle != null) {
    clearTimeout(active.driverHandle);
    active.driverHandle = undefined;
  }
  for (const h of active.pending) clearTimeout(h);
  /* heldKeys contains every voice the lookahead driver has scheduled but
     not yet released. For voices already sounding, noteOff schedules a
     normal release; for voices whose source.start is still in the future,
     the engine's source.stop schedules a stop time before the start, which
     the Web Audio spec specifies as producing no output. Either way the
     voice is silenced. */
  for (const vid of active.heldKeys) {
    noteOff(vid);
    unlightPlayback(coordOf(vid));
  }
  /* Release any pedal-deferred voices and reset the damper flags + external
     CC 64 this run engaged. */
  releasePlaybackPedal(active);
  active = null;
  playbackActive = false;
  syncPianoOut(); /* stop any external-synth voices the aborted playback left sounding */
  draw();
  /* Send Composer the keys the player holds now (input that arrived during
     playback was not broadcast). */
  broadcastHeldKeys();
}

/** Slur legato overlap: a slurred note's release is delayed this fraction of
 *  its own duration past the next note's onset, so the tail blends into the
 *  next attack. Note-proportional (longer notes get longer tails). Used for
 *  decay + replay-on-transpose instruments. */
const SLUR_OVERLAP_FRACTION = 0.12;

/** Slur glide ramp (ms) for sustained instruments — a brief boundary
 *  portamento, then hold. Clamped to half the predecessor's duration. */
const SLUR_GLIDE_MS = 70;

/* ── lookahead playback scheduler ────────────────────────────────────────────
 *
 * Composer pre-computes a sorted PlaybackEvent[] with absolute atMs onsets;
 * HKL's job is to hand those onsets to the audio thread with timing locked
 * to the audio clock, not the JS event-loop clock. Previously each event got
 * its own window.setTimeout, so attack timing absorbed any main-thread
 * jitter (canvas redraws, GC, layout) directly into the audible sound.
 *
 * The standard Web Audio remedy (Chris Wilson, "A Tale of Two Clocks") is a
 * lookahead scheduler: a slow JS driver scans events inside a small
 * lookahead window and hands each one to the audio engine with an explicit
 * future audio-clock time. The audio thread then renders the onset
 * sample-accurately regardless of when the driver itself fires. The 100ms
 * lookahead × 25ms driver interval gives ~4× redundancy on any single
 * driver tick missing its target — plenty for a busy main thread.
 *
 * What's audio-clock and what's JS-clock:
 *   • Attacks (noteOn): audio-clock, sample-accurate via `startAt`. THE FIX.
 *   • Releases (noteOff): JS-clock, fired by a setTimeout at score-off time
 *     (same as before). Release ramps are slow enough that ~10ms of JS
 *     jitter on the release start is inaudible; trying to make them
 *     sample-accurate runs into activeOscs lifecycle issues (the entry has
 *     to stay populated through the release for sustain/aftertouch/syncAudio
 *     to see the voice). Worth revisiting if the off jitter turns out to be
 *     audible after the on jitter is gone.
 *   • Visuals (cursor highlight, ack, draw, syncPianoOut): JS-clock at
 *     score-on / score-off time. A few ms of jitter here is invisible since
 *     the audio has already played. `draw()` is rAF-coalesced via
 *     `requestDraw()` so multiple events firing in the same frame collapse
 *     into one canvas blit.
 *   • Glides (sustained-instrument slur portamento): JS-clock from the
 *     visual-on track. The audio engine's sRampFreq anchors at currentTime,
 *     so plumbing audio-clock timing through that path is a separate
 *     change. With slurs short (≤70ms ramps), inheriting the ~10ms visual
 *     jitter is acceptable.
 */

const LOOKAHEAD_MS = 100;
const DRIVER_INTERVAL_MS = 25;

/** Schedule the audio attacks (and the pb-side voice bookkeeping) for an
 *  event at driver tick time. Pure audio scheduling — no DOM, no canvas, no
 *  MIDI mirror. voiceSeq / heldKeys are populated here so cancellation in
 *  abortActive and the seq-based off-skip check in scheduleOffVisualAt see
 *  consistent state from the moment the event is scheduled.
 *
 *  For canGlide (sustained-instrument slur): the audio handoff runs HERE,
 *  not in scheduleOnVisualAt, with `atTime = audioOnSec` so the rate ramp +
 *  voiceGain crossfade are anchored on the audio clock at the planned slur
 *  boundary. The previous design did the glide in the visual-on setTimeout
 *  (anchored at ctx.currentTime), which worked at slow tempos but lost
 *  notes in fast trills: two consecutive visual-on fires inside each
 *  other's ramp windows had their setValueCurveAtTime sequences collide
 *  and skip pitches. Doing it at tick with sample-accurate atTime lets the
 *  audio thread render each glide boundary precisely regardless of when
 *  the JS callbacks fire. */
function scheduleAudioForEvent(
  ev: SchedEvent,
  step: LegatoStep,
  audioOnSec: number,
  pb: ActivePlayback,
  canGlide: boolean,
): void {
  if (canGlide) {
    /* step.glideFromKey is the predecessor's pitch key; the voice it names
       belongs to THIS event's instrument, so its VoiceId carries
       ev.instrumentKey. */
    const oldVid = voiceId(step.glideFromKey!, ev.instrumentKey);
    const to = ev.notes[0];
    const newVid = voiceId(to.key, ev.instrumentKey);
    /* Reconcile the pedal map for the glide TARGET, mirroring the normal
       attack path below. If this pitch was pedal-deferred earlier in the span
       (recurring note), it's now being re-voiced by the glide: stop that stale
       deferred voice (so glideVoices doesn't orphan it) and drop its deferral
       tracking, else a later pedal-up's releasePlaybackPedal would note-off the
       live glided voice — cutting the note after a pedal-off in a slur. */
    if (audio.activeOscs[newVid] && newVid !== oldVid) noteOff(newVid, audioOnSec);
    pb.pedalSustained.delete(newVid);
    /* Audio handoff on the audio clock. glideVoices re-files audio.activeOscs
       (the voice carries its velocity) synchronously here, so a same-tick successor's
       canGlide check sees the post-glide state. */
    glideVoices([{ oldKey: oldVid, newKey: newVid, newFreq: to.freq }], step.rampMs ?? SLUR_GLIDE_MS, audioOnSec);
    /* Mirror the audio re-file in pb-state. voiceSeq is the claim ledger
       checked at off-fire; heldKeys is the abort-target set. Both shift
       oldVid→newVid to match audio.activeOscs. Later canGlide events in
       the same tick that overwrite voiceSeq[newVid] are expected — see
       the off-snapshot note in scheduleOffVisualAt. */
    const seq = ++pb.nextSeq;
    pb.voiceSeq.set(newVid, seq);
    pb.heldKeys.delete(oldVid);
    pb.heldKeys.add(newVid);
    return;
  }
  for (const n of ev.notes) {
    const vid = voiceId(n.key, ev.instrumentKey);
    if (audio.activeOscs[vid]) {
      /* Back-to-back same-pitch (same instrument): release the existing voice
         at the new attack time. The engine schedules its release ramp on the
         audio clock at audioOnSec, cross-fading the old voice out as the new
         one comes in. Different-instrument voices on this pitch have distinct
         VoiceIds and are untouched. */
      noteOff(vid, audioOnSec);
    }
    /* Re-attacked while pedal-sustained → no longer a deferred voice. */
    pb.pedalSustained.delete(vid);
    /* The event's own velocity, else the house default. Never audio.keyVelocity:
       that is live input's (cleared on release). The voice keeps its velocity
       (`vel`), which is what loopdiag traces. */
    noteOnPitch(n.key, n.freq, ev.velocity ?? DEFAULT_DYNAMIC_MAP.mf, audioOnSec, ev.instrumentKey);
    const seq = ++pb.nextSeq;
    pb.voiceSeq.set(vid, seq);
    pb.heldKeys.add(vid);
  }
}

/** Visual side of the on-event: cursor highlight, slur glide (sustained-
 *  instrument path), syncPianoOut, draw, playback-position ack. Runs at
 *  score-on time via setTimeout. */
function scheduleOnVisualAt(
  ev: SchedEvent,
  step: LegatoStep,
  delayMs: number,
  pb: ActivePlayback,
  canGlide: boolean,
  rearticulatedKeys: KeyId[],
): void {
  const h = window.setTimeout(() => {
    pb.pending.delete(h);
    if (pb.canceled) return;
    try {
    if (canGlide) {
      /* Slur glide-in — purely visual. The audio handoff (rate ramp +
         voiceGain crossfade) already ran sample-accurately at tick time in
         scheduleAudioForEvent with atTime=audioOnSec. Here the light moves
         from the old pitch to the new at score-on time, so it tracks what the
         listener hears. */
      unlightPlayback(step.glideFromKey!);
      lightPlayback(ev.notes[0]);
    } else {
      for (const n of ev.notes) lightPlayback(n);
      /* External-synth restrike + visual flash for pitches that were already
         sounding at scheduling time (back-to-back same-pitch), on the key each
         lights, if it has one. These fire at score-on time so the external
         MIDI message lands roughly with the audio onset. */
      for (const k of rearticulatedKeys) {
        const cell = litCellOf(k);
        if (!cell) continue;
        restrikePianoOut(cell);
        flashKey(cell);
      }
    }
    syncPianoOut(); /* mirror this chord's attacks to the external synth */
    requestDraw();
    bridge.send({
      type: 'playback-position',
      meiId: ev.meiId ?? null,
      timeMs: ev.atMs,
    });
    } catch (err) {
      logPlaybackError('visual-on', { meiId: ev.meiId, canGlide, ...playbackStateSnapshot(pb) }, err);
    }
  }, Math.max(0, delayMs));
  pb.pending.add(h);
}

/** Schedule the off-side bookkeeping + audio release for an event. Runs at
 *  score-off time via setTimeout; voiceSeq snapshot taken at scheduling
 *  time guards against a later event re-articulating the same key (that
 *  event's own off handler will tear it down). */
function scheduleOffVisualAt(
  ev: SchedEvent,
  delayMs: number,
  pb: ActivePlayback,
  canGlide: boolean,
  deferUnderPedal: boolean,
): void {
  /* VoiceIds to release. canGlide: only the new voice has an off pending; the
     old one was handed off to the new one and its bookkeeping already moved. */
  const offVids: VoiceId[] = (canGlide ? [ev.notes[0]] : ev.notes).map((n) => voiceId(n.key, ev.instrumentKey));
  /* Snapshot seq AT SCHEDULING TIME (right after scheduleAudioForEvent /
     scheduleOnVisualAt populated it for this event). A later event
     re-articulating the same voice will increment pb.voiceSeq[vid] past our
     snapshot — we then skip the teardown so the live voice survives. */
  const ownedSeq = new Map<VoiceId, number>();
  for (const vid of offVids) {
    const s = pb.voiceSeq.get(vid);
    if (s !== undefined) ownedSeq.set(vid, s);
  }
  const h = window.setTimeout(() => {
    pb.pending.delete(h);
    if (pb.canceled) return;
    try {
    let mutated = false;
    for (const vid of offVids) {
      if (pb.voiceSeq.get(vid) !== ownedSeq.get(vid)) {
        /* A later event re-articulated this voice; IT owns the audio teardown
           (its own off handler releases the voice). But a light is held per
           EVENT: that event's visual-on took its own hold, so this event must
           still drop the one IT took, or the light's count never returns to 0
           and the key stays lit forever. Visual only — no noteOff here, which
           would kill the successor voice. */
        unlightPlayback(coordOf(vid));
        mutated = true;
        continue;
      }
      /* The score's pedal captures this note's release (decided
         deterministically from the pedal timeline at schedule time — see
         pedalCapturesNoteEndingAt): defer the off and keep the voice ringing.
         voiceSeq/heldKeys stay populated so abort tears it down; its light
         stays. A pedal-up event, re-attack, or playback end releases it. */
      if (deferUnderPedal) {
        pb.pedalSustained.set(vid, ev.instrumentKey);
        continue;
      }
      pb.voiceSeq.delete(vid);
      noteOff(vid);
      pb.heldKeys.delete(vid);
      unlightPlayback(coordOf(vid));
      mutated = true;
    }
    if (mutated) { syncPianoOut(); requestDraw(); }
    } catch (err) {
      logPlaybackError('visual-off', { offVids, deferUnderPedal, ...playbackStateSnapshot(pb) }, err);
    }
  }, Math.max(0, delayMs));
  pb.pending.add(h);
}

/** Clear a single voice's playback bar at `delayMs` from now — both the HKL
 *  Composer-view frame and (via the bridge) Composer. Scheduled at a voice's
 *  last note's written end when its content stops before the score does, so
 *  the per-voice bar disappears when the note expires instead of staying
 *  orphaned at that position for the rest of playback. */
function scheduleVoiceClearAt(voice: number, timeMs: number, delayMs: number, pb: ActivePlayback): void {
  const h = window.setTimeout(() => {
    pb.pending.delete(h);
    if (pb.canceled) return;
    try {
      bridge.send({ type: 'playback-position', meiId: null, voice, timeMs });
    } catch (err) {
      logPlaybackError('voice-clear', { voice, ...playbackStateSnapshot(pb) }, err);
    }
  }, Math.max(0, delayMs));
  pb.pending.add(h);
}

interface LegatoStep {
  offMs?: number;
  noOff?: boolean;
  /** The pitch key (PlayNote.key) of the note this one glides from. */
  glideFromKey?: KeyId;
  rampMs?: number;
}

/** Is the sustain pedal down at moment `t` (ms)? Decided by the most-recent
 *  transition at-or-before t in a pre-sorted pedal timeline. */
function pedalDownAt(sortedPedals: ReadonlyArray<SchedPedal>, t: number, instrumentKey: string | undefined): boolean {
  let down = false;
  for (const pe of sortedPedals) {
    if (pe.instrumentKey !== instrumentKey) continue;
    if (pe.atMs <= t + 1e-6) down = pe.dir === 'down';
    else break;
  }
  return down;
}

/** Should a note whose release is at time `t` (ms) be captured (sustained) by
 *  the pedal? Boundary semantics matter: a pedal-DOWN exactly at `t` does NOT
 *  capture a note ending then (you press the pedal to catch notes still
 *  sounding, not ones releasing at that instant), and a pedal-UP exactly at `t`
 *  releases the note rather than deferring it. So: capture iff the pedal is
 *  down per transitions STRICTLY before `t`, and not lifted by an up exactly
 *  at `t`. Deciding from the timeline (not the live audio.sustainPedalDown
 *  flag at off-fire) also removes the wall-clock race between a note-off and a
 *  coincident pedal transition. */
function pedalCapturesNoteEndingAt(sortedPedals: ReadonlyArray<SchedPedal>, t: number, instrumentKey: string | undefined): boolean {
  let down = false;
  let upAtT = false;
  /* Only this note's OWN instrument's pedal can capture it (per-instrument
     damper). For single-instrument scores all events + pedals are unkeyed
     (instrumentKey undefined), so this matches everything — historic behavior. */
  for (const pe of sortedPedals) {
    if (pe.instrumentKey !== instrumentKey) continue;
    if (pe.atMs < t - 1e-6) down = pe.dir === 'down';
    else if (pe.atMs <= t + 1e-6) { if (pe.dir === 'up') upAtT = true; /* down-at-t captures future notes, not this one */ }
    else break;
  }
  return down && !upAtT;
}

/** Per-event slur realization, decided HKL-side because it depends on the
 *  active instrument. `glideMode` (sustained loopers): single-note slurred
 *  transitions hand one voice off via a pitch glide; chord-involved joins
 *  fall back to normal abutting playback. Otherwise (decay + replay-on-
 *  transpose): slurred notes get a note-proportional release overlap.
 *
 *  Pedal rule (Max): when the sustain pedal is DOWN at a slur transition,
 *  glide degrades to overlap there — the predecessor keeps ringing (and gets
 *  pedal-deferred at its overlap-off) rather than being pitch-glided into the
 *  successor. Because a glide is now never emitted while the pedal is down, a
 *  glide can never rekey a pedal-sustained voice, so the glide/pedal
 *  voice-tracking conflict is structurally impossible (deferred keys exist
 *  only while the pedal is down). */
function computeLegatoPlan(
  events: ReadonlyArray<SchedEvent>,
  sortedPedals: ReadonlyArray<SchedPedal> = [],
): LegatoStep[] {
  const plan: LegatoStep[] = events.map(() => ({}));
  const overlap = (i: number): void => {
    plan[i].offMs = events[i].durationMs * (1 + SLUR_OVERLAP_FRACTION);
  };
  /* Group each voice's events into same-onset slots (preserving the global
     atMs order events already arrive in), then glide between consecutive
     single-note slots where the earlier is slurred. Glide-vs-overlap is
     PER-INSTRUMENT: each voice's instrument (its events' instrumentKey, else
     HKL's active instrument) decides — so one run can mix glide (sustained
     loopers) and overlap (decay / replay-on-transpose). */
  const byVoice = new Map<number, number[]>();
  events.forEach((ev, i) => {
    const v = ev.voice ?? 0;
    const list = byVoice.get(v);
    if (list) list.push(i); else byVoice.set(v, [i]);
  });
  for (const list of byVoice.values()) {
    const glideMode = !instrReplaysOnTranspose(events[list[0]]?.instrumentKey);
    if (!glideMode) {
      for (const i of list) if (events[i].slurredToNext) overlap(i);
      continue;
    }
    const slots: Array<{ atMs: number; idxs: number[] }> = [];
    for (const idx of list) {
      const last = slots[slots.length - 1];
      if (last && Math.abs(last.atMs - events[idx].atMs) < 1e-6) last.idxs.push(idx);
      else slots.push({ atMs: events[idx].atMs, idxs: [idx] });
    }
    for (let s = 0; s + 1 < slots.length; s++) {
      const cur = slots[s], nxt = slots[s + 1];
      const ci = cur.idxs[0], ni = nxt.idxs[0];
      if (!events[ci].slurredToNext) continue;
      /* Pedal down at the transition → overlap the whole predecessor slot
         (works for chords too) and let it ride/defer under the pedal, instead
         of gliding. */
      if (pedalDownAt(sortedPedals, nxt.atMs, events[ci].instrumentKey)) {
        for (const i of cur.idxs) overlap(i);
        continue;
      }
      if (cur.idxs.length !== 1 || nxt.idxs.length !== 1) continue;
      if (events[ci].notes.length !== 1 || events[ni].notes.length !== 1) continue;
      plan[ci].noOff = true;
      plan[ni].glideFromKey = events[ci].notes[0].key;
      plan[ni].rampMs = Math.min(SLUR_GLIDE_MS, events[ci].durationMs * 0.5);
    }
  }
  return plan;
}

/** Snapshot of the playback voice/pedal state, attached to error logs so an
 *  intermittent throw can be diagnosed from a single repro. */
function playbackStateSnapshot(pb: ActivePlayback): Record<string, unknown> {
  return {
    activeOscs: Object.keys(audio.activeOscs).length,
    heldKeys: pb.heldKeys.size,
    pedalSustained: Array.from(pb.pedalSustained.keys()),
    sustainedKeys: audio.sustainedKeys.size,
    pedalEngaged: pb.pedalEngaged,
    sustainPedalDown: audio.sustainPedalDown,
  };
}

/** Log a playback-path exception WITHOUT killing the transport. The driver and
 *  the deferred setTimeout callbacks call this so one bad event/voice can't
 *  silently freeze the whole piece (all cursors stop, deferred notes hang).
 *  The detail bag + state snapshot pinpoint the offending note + voice state. */
function logPlaybackError(label: string, detail: Record<string, unknown>, err: unknown): void {
  try {
    console.error('[playback] ' + label + ' threw; transport kept alive.',
      { ...detail }, err);
  } catch {
    console.error('[playback] ' + label + ' threw', err);
  }
}

/** Why HKL cannot sound a playback as things stand, or null when it can. The
 *  driver below runs on the wall clock whether or not a voice starts, so a
 *  playback HKL cannot sound would light keys and move Composer's bars over
 *  silence; it is refused instead, and Composer says why. */
function playbackRefusal(): PlaybackRefusal | null {
  /* An external synth can be the only sound source (midi/piano-out.ts), so with
     Piano output on a playback runs whatever HKL's own audio is doing. */
  if (isPianoOutEnabled()) return null;
  if (!audio.audioEnabled || !audio.audioCtx) return 'audio-off';
  return audio.audioCtx.state === 'running' ? null : 'audio-suspended';
}

async function playScore(wireEvents: ReadonlyArray<PlayEvent>, wirePedals: ReadonlyArray<PedalEvent> = []): Promise<void> {
  abortActive();
  if (wireEvents.length === 0) {
    bridge.send({ type: 'playback-finished' });
    return;
  }
  const refusal = playbackRefusal();
  if (refusal) {
    /* Decided on the state as the score arrives, with no wait: while the browser
       holds the page's audio back (no click or key press in the HKL page yet) the
       context is suspended, its clock stands at 0 and resume() stays pending
       (measured in headless Chromium, 2026-12-03). The resume() here is for the
       next Play, should the context be free to start by now; nothing waits on it. */
    if (refusal === 'audio-suspended') void audio.audioCtx?.resume().catch(() => undefined);
    bridge.send({ type: 'playback-finished', refused: refusal });
    return;
  }
  const pb = newPlayback();
  active = pb;
  playbackActive = true;
  /* The scheduler anchors attacks on the audio clock. With Piano output on and
     Audio never switched on there is no context yet: make one (silent: with
     Audio off no voice starts) for its clock. */
  initAudio();

  /* Resolve each wire event/pedal's instrument NAME to a sample-set key ONCE
     here (against the live #waveform dropdown, + pizzicato variant for pizz
     events), so the whole scheduler below works with valid HKL keys and every
     downstream helper reads `.instrumentKey` unchanged. */
  const events: SchedEvent[] = wireEvents.map((ev) => ({
    ...ev, instrumentKey: resolveEventInstrument(ev),
  }));

  /* Sorted pedal timeline — used both to shape the legato plan (glide degrades
     to overlap under the pedal) and to drive the pedal transitions below. Pedals
     resolve on the base name (no pizz), matching a note's non-pizz key so per-
     instrument damper routing lines up. */
  const pedals: SchedPedal[] = wirePedals
    .map((pe) => ({
      ...pe,
      instrumentKey: pe.instrumentName != null ? resolveInstrumentLabel(pe.instrumentName) : undefined,
    }))
    .sort((a, b) => a.atMs - b.atMs);

  /* Load every per-event instrument (multi-instrument scores) and WAIT before
     the driver starts. noteOn never falls back to a different timbre — an
     event whose instrument isn't loaded is skipped (silent) rather than played
     wrong — so we must finish loading first or that instrument wouldn't sound
     at all. (Single-instrument scores carry no instrumentKey and use HKL's
     active instrument; nothing to load here.) */
  {
    const keys = new Set<string>();
    for (const ev of events) if (ev.instrumentKey) keys.add(ev.instrumentKey);
    for (const pe of pedals) if (pe.instrumentKey) keys.add(pe.instrumentKey);
    const loads: Promise<void>[] = [];
    /* A note with no instrument of its own plays through HKL's active one. While
       that one is still loading (page load, or a switch) no voice would start,
       so wait for the load in flight; it is not started a second time. */
    const activeLoad = activeInstrumentLoad();
    if (activeLoad && events.some((ev) => !ev.instrumentKey && ev.notes.length > 0)) loads.push(activeLoad);
    for (const key of keys) {
      if (!SampleEngine.isInstrumentLoaded(key) && SampleEngine.INSTRUMENTS[key]) {
        loads.push(SampleEngine.loadInstrument(key).catch((err: unknown) => {
          console.error('[playback] instrument load failed: ' + key, err);
        }));
      }
    }
    if (loads.length) await Promise.all(loads);
    /* A newer play-score (or a stop) during the load supersedes this run. */
    if (pb.canceled || !audio.audioCtx) {
      if (active === pb) bridge.send({ type: 'playback-finished' });
      return;
    }
  }

  /* Slur legato realization is instrument-dependent and HKL-side state, so the
     choice is made here (not in Composer): sustained loopers glide one voice
     between slurred pitches; decay + replay-on-transpose instruments overlap
     the release into the next attack. The pedal timeline overrides
     glide→overlap wherever the pedal is down. Per-instrument (multi-instrument
     scores tag each event's instrumentKey; a single voice's instrument is
     fixed for the run). */
  const plan = computeLegatoPlan(events, pedals);

  /* Two clocks anchored at playback start:
       t0Audio — base of all sample-accurate ON scheduling (audio seconds).
                 +50ms matches the SampleEngine's live-input default lead;
                 gives the audio thread headroom for the first source.
       t0Wall  — base of all visual + off setTimeout delays (performance.now).
     They drift on long playbacks (different clock sources), but for the
     duration of a score that's invisible. */
  const t0Audio = audio.audioCtx.currentTime + 0.050;
  const t0Wall = performance.now();

  /* Precompute the latest off time so the finished-broadcast setTimeout can
     be scheduled once when the driver drains. */
  let lastEndMs = 0;
  for (let i = 0; i < events.length; i++) {
    const step = plan[i];
    lastEndMs = Math.max(lastEndMs, events[i].atMs + (step.offMs ?? events[i].durationMs));
  }
  /* A pedal can hold notes past their written end; let the finished-broadcast
     wait until the last pedal transition too (a pedal-up releases the deferred
     voices; a trailing pedal-down with no up is released at finish). */
  for (const pe of pedals) lastEndMs = Math.max(lastEndMs, pe.atMs);

  /* Onset of the next event in the SAME voice for each event (Infinity if it's
     that voice's last). Lets the driver clear a voice's playback bar at its
     last note's written end when the voice stops before the score does (a gap
     or end-of-voice) — otherwise the bar stays orphaned at that note. Events
     are sorted by atMs, so a backward sweep records the next same-voice onset. */
  const nextVoiceOnset = new Array<number>(events.length).fill(Infinity);
  {
    const lastSeen = new Map<number, number>();
    for (let i = events.length - 1; i >= 0; i--) {
      const v = events[i].voice ?? 1;
      const nxt = lastSeen.get(v);
      if (nxt !== undefined) nextVoiceOnset[i] = events[nxt].atMs;
      lastSeen.set(v, i);
    }
  }

  let nextIdx = 0;
  let pedalIdx = 0;

  function tick(): void {
    if (pb.canceled) return;
    const elapsedMs = performance.now() - t0Wall;
    const horizonMs = elapsedMs + LOOKAHEAD_MS;
    /* Schedule every event whose onset falls in [now, now+lookahead]. The
       per-tick batch can be empty (driver firing between events) or hold
       many (a dense passage). */
    while (nextIdx < events.length && events[nextIdx].atMs <= horizonMs) {
      /* Advance the index BEFORE processing so a throw can't re-process (and
         re-throw on) the same event, and so the per-event guard below can skip
         it and let the driver carry on. */
      const idx = nextIdx;
      nextIdx++;
      try {
      const ev = events[idx];
      const step = plan[idx];
      const audioOnSec = t0Audio + ev.atMs / 1000;
      /* The note's WRITTEN end governs pedal capture (its musical release);
         the slur overlap tail (step.offMs) is only a legato release shape. */
      const writtenEndMs = ev.atMs + ev.durationMs;
      const overlapEndMs = ev.atMs + (step.offMs ?? ev.durationMs);
      /* Now that the audio glide runs at tick time (with sample-accurate
         atTime), audio.activeOscs is the live engine state at this point
         in the tick — earlier same-tick events that scheduled audio (noteOn
         for non-canGlide, glideVoices for canGlide) have already rekeyed
         it. Reading it here gives the correct answer for both same-tick
         and cross-tick slur chains. */
      const canGlide = step.glideFromKey != null
        && ev.notes.length === 1
        /* The predecessor voice at glideFromKey must exist FOR THIS EVENT'S
           INSTRUMENT. The VoiceId lookup enforces same-instrument inherently:
           a different instrument's voice at that pitch has a different VoiceId,
           so it can't be stolen by this slur. */
        && !!audio.activeOscs[voiceId(step.glideFromKey, ev.instrumentKey)];
      /* Capture which pitches are about to be re-articulated (this instrument
         already has a voice there and it isn't being glided). The visual-on
         track uses this to fire restrikePianoOut + the rearticulate flash at
         score-on time. Must be computed before scheduleAudioForEvent, since
         that call mutates activeOscs. */
      const rearticulatedKeys: KeyId[] = [];
      if (!canGlide) {
        for (const n of ev.notes) {
          if (audio.activeOscs[voiceId(n.key, ev.instrumentKey)]) rearticulatedKeys.push(n.key);
        }
      }
      if (ev.notes.length > 0) {
        scheduleAudioForEvent(ev, step, audioOnSec, pb, canGlide);
      }
      scheduleOnVisualAt(ev, step, ev.atMs - elapsedMs, pb, canGlide, rearticulatedKeys);
      if (ev.notes.length > 0 && !step.noOff) {
        /* Capture is evaluated at the WRITTEN end (not the overlap tail). When
           captured, fire the deferring off at the written end too: the pedal —
           not the slur tail — now governs release, and deferring at the written
           end keeps the defer coincident with the capture decision, so a pedal
           that lifts during the tail can't strand the voice. When not captured,
           keep the legato overlap tail. */
        const deferUnderPedal = pedalCapturesNoteEndingAt(pedals, writtenEndMs, ev.instrumentKey);
        const offFireMs = deferUnderPedal ? writtenEndMs : overlapEndMs;
        scheduleOffVisualAt(ev, offFireMs - elapsedMs, pb, canGlide, deferUnderPedal);
      }
      /* If no same-voice event starts by this one's written end (a gap or the
         voice's last element — note OR rest), clear the voice's bar then so it
         doesn't stay orphaned. The 1ms slack avoids clearing when the next
         note is contiguous (it repositions the bar itself). */
      if (nextVoiceOnset[idx] - writtenEndMs > 1) {
        scheduleVoiceClearAt(ev.voice ?? 1, writtenEndMs, writtenEndMs - elapsedMs, pb);
      }
      } catch (err) {
        const bad = events[idx];
        logPlaybackError('event-schedule',
          { idx, meiId: bad?.meiId, voice: bad?.voice, notes: bad?.notes,
            glide: plan[idx]?.glideFromKey ?? null, ...playbackStateSnapshot(pb) }, err);
      }
    }
    /* Schedule pedal transitions in the same lookahead window. A pedal-down
       must take effect before the note-offs it should hold; since pedal marks
       are anchored at note onsets and the offs they hold fire a full note-
       duration later, the ordering is correct in practice (see the exact-
       coincidence caveat in applyPedalTransition). */
    while (pedalIdx < pedals.length && pedals[pedalIdx].atMs <= horizonMs) {
      const pIdx = pedalIdx;
      pedalIdx++;
      try {
        const dir = pedals[pIdx].dir;
        const pedalInstrKey = pedals[pIdx].instrumentKey;
        const delay = Math.max(0, pedals[pIdx].atMs - elapsedMs);
        const h = window.setTimeout(() => {
          pb.pending.delete(h);
          try {
            applyPedalTransition(pb, dir, pedalInstrKey);
          } catch (err) {
            logPlaybackError('pedal-transition', { dir, ...playbackStateSnapshot(pb) }, err);
          }
        }, delay);
        pb.pending.add(h);
      } catch (err) {
        logPlaybackError('pedal-schedule', { pIdx, dir: pedals[pIdx]?.dir }, err);
      }
    }
    if (nextIdx < events.length || pedalIdx < pedals.length) {
      pb.driverHandle = window.setTimeout(tick, DRIVER_INTERVAL_MS);
    } else {
      /* All events scheduled. Final position + finished broadcast at
         lastEndMs+50, matching the legacy behavior. */
      pb.driverHandle = undefined;
      const finDelay = (lastEndMs + 50) - elapsedMs;
      const finHandle = window.setTimeout(() => {
        pb.pending.delete(finHandle);
        if (pb.canceled) return;
        try {
          /* Release any voices still held by a pedal that never lifted, and
             reset the damper flags + external CC 64 this run engaged. */
          releasePlaybackPedal(pb);
          syncPianoOut();
          bridge.send({ type: 'playback-position', meiId: null, timeMs: lastEndMs });
        } catch (err) {
          logPlaybackError('finish', playbackStateSnapshot(pb), err);
        } finally {
          /* Backstop BEFORE the handshake: anything still held here had no off
             fire (see sweepOrphanedVoices). In `finally` so a throw in the
             pedal release above can't strand the very voices it failed to free,
             and before broadcastHeldKeys so the corrected selection is what
             Composer receives. */
          sweepOrphanedVoices(pb);
          /* Always complete the handshake + tear down, even if release threw —
             otherwise Composer's transport hangs waiting for playback-finished. */
          bridge.send({ type: 'playback-finished' });
          playbackActive = false;
          if (active === pb) active = null;
          /* Send Composer the keys the player holds now (input that arrived
             during playback was not broadcast). */
          broadcastHeldKeys();
        }
      }, Math.max(0, finDelay));
      pb.pending.add(finHandle);
    }
  }
  tick();
}

/* ── the Composer connection: toolbar group, instruments, layout syncs ──── */

let composerConnected = false;
/* The distinct sample-set keys of every instrument in the connected Composer
   score (multi-instrument), + the instrument the cursor currently sits in.
   When Sync-to-Composer is on, HKL proactively loads the whole set so that
   moving the cursor between instruments during note entry NEVER previews with
   the wrong (not-yet-loaded) instrument — it's already loaded and switches
   instantly. */
let composerInstrumentKeys: string[] = [];
let composerCursorInstr: string | null = null;

/** Proactively load every Composer-score instrument (fire-and-forget) and apply
 *  the cursor's current instrument. Called when a `composer-instruments` set
 *  arrives with Sync on, and when Sync is toggled on. */
export function preloadComposerInstruments(): void {
  for (const key of composerInstrumentKeys) {
    if (!SampleEngine.isInstrumentLoaded(key) && SampleEngine.INSTRUMENTS[key]) {
      void SampleEngine.loadInstrument(key).catch((err: unknown) => {
        console.error('[sync] preload failed: ' + key, err);
      });
    }
  }
  if (composerCursorInstr) setActiveWaveform(composerCursorInstr);
}

export function isComposerConnected(): boolean {
  return composerConnected;
}

/** Send a transcribed score to Composer for editing. The caller gates on
 *  isComposerConnected() — there is no silent fallback. */
export function importScoreToComposer(mei: string): void {
  bridge.send({ type: 'import-score', mei });
}

/** Refresh the HKL toolbar's Composer group: shown, with the connection
 *  label, while a Composer is connected. Called on composer-hello and
 *  composer-bye. */
function updateComposerToolbar(): void {
  const group = document.getElementById('tb-group-composer') as HTMLElement | null;
  if (!group) return;
  group.style.display = composerConnected ? '' : 'none';
  if (!composerConnected) return;
  const connEl = document.getElementById('composerConnStatus');
  if (connEl) {
    connEl.textContent = 'Composer connected';
    connEl.classList.remove('luma-disconnected');
    connEl.classList.add('luma-connected');
  }
}

/** The Sync layout button: ask Composer for the layout state of the note
 *  nearest its cursor. The answer is a `score-layout` with reason 'sync'. */
export function requestCursorLayout(): void {
  bridge.send({ type: 'request-cursor-layout' });
}

/** A pedal in its Perform role was pressed: have Composer stop a performance
 *  that is running and start one from the top of the score. Composer answers
 *  as its Perform button does, a refusal included (its status bar says why;
 *  HKL shows nothing). With no Composer connected a press does nothing. */
export function restartPerformance(): void {
  if (!composerConnected) return;
  bridge.send({ type: 'restart-performance' });
}

/* ── inbound message dispatch ────────────────────────────────────────────── */

function announce(): void {
  bridge.send({ type: 'hkl-hello', version: PROTOCOL_VERSION });
  /* Force a held-keys broadcast even if nothing is held: it carries the
     layout state a fresh Composer tab stamps on its first note. */
  lastHeldSerialized = 'force-resend';
  broadcastHeldKeys();
}

bridge.on((msg: ComposerEvent) => {
  switch (msg.type) {
    case 'composer-hello':
      composerConnected = true;
      updateComposerToolbar();
      announce();
      break;
    case 'request-state':
      announce();
      break;
    case 'composer-bye':
      /* Composer disconnected. Stop any playback in progress so we're not
         left with stuck notes, and drop the cursor-note slot. The manual ref
         (a Ctrl+click, or a sync's) survives the bye. */
      composerConnected = false;
      updateComposerToolbar();
      clearComposerFrame();
      abortActive();
      /* reference.ts re-anchors to the remaining tiers; onRefChanged snaps
         the view (structural, not navigational) and fans out. */
      onComposerBye();
      break;
    case 'play-score': {
      /* Every note is a pitch, so the playback is independent of HKL's
         layout: nothing is checked and nothing is applied before it starts. A
         note whose text is not a pitch is dropped, with a warning. */
      const toPlayNote = (n: PitchRef): PlayNote | null => {
        const rec = recordFromKey(n.pitch, !!n.invert);
        if (!rec) console.warn('[playback] note dropped: "' + n.pitch + '" is not a pitch');
        return rec ? playNote(rec) : null;
      };
      playScore(msg.events.map((e) => ({
        ...e,
        notes: e.notes.map(toPlayNote).filter((n): n is PlayNote => n !== null),
      })), msg.pedalEvents);
      break;
    }
    case 'stop-playback':
      abortActive();
      bridge.send({ type: 'playback-finished' });
      break;
    case 'start-performance':
      /* Composer-driven Performance mode: forward live note-ons. Audio is the
         live instrument (the player plays the Lumatone) — no play-score arrives
         in this mode, so the normal input path handles sound + held-keys. */
      performanceMode = true;
      break;
    case 'stop-performance':
      performanceMode = false;
      break;
    case 'score-layout':
      /* The layout state stored on a note of the score. 'load' (a score was
         loaded, or this HKL connected to a Composer that has one open) carries
         the first note's and is applied only under Sync automatically; 'sync'
         answers the Sync layout button with the state of the note nearest the
         cursor and is always applied. A note with no state changes nothing. */
      if (msg.layout !== null && !isLayoutState(msg.layout)) break;
      if (msg.reason === 'load') {
        if (msg.layout && loadPrefs().syncToComposer) applyLayoutState(msg.layout);
      } else if (msg.layout) {
        applyLayoutState(msg.layout);
      } else {
        flashInfoLine('The note at the Composer cursor has no layout to sync to.');
      }
      break;
    case 'composer-active-instrument':
      /* Follow the Composer cursor's instrument during note entry, but only
         when Sync-to-Composer is on (the user opted in to HKL tracking the
         score). The instrument set is preloaded (composer-instruments), so the
         switch is instant + correct — never previews with the wrong instrument.
         Never persists it as the user's default. */
      composerCursorInstr = msg.instrumentName ? resolveInstrumentLabel(msg.instrumentName) : null;
      if (loadPrefs().syncToComposer && composerCursorInstr) {
        setActiveWaveform(composerCursorInstr);
      }
      break;
    case 'composer-instruments':
      /* The full instrument set of the connected score (by name). Resolve each
         to a sample-set key, add pizzicato variants (a score may switch to pizz
         mid-playback), and — when Sync is on — eagerly load every one so cursor-
         follow is always ready ("never play wrong" during composition). */
      composerInstrumentKeys = msg.instrumentNames.length > 0
        ? [...new Set([...msg.instrumentNames.map(resolveInstrumentLabel), ...PIZZ_VARIANTS])]
        : [];
      if (loadPrefs().syncToComposer) preloadComposerInstruments();
      break;
    case 'composer-score':
      /* Mirror of the cursor instrument's part for the read-only "Composer
         view" frame. Cached even when the frame is off so toggling it on shows
         the current score immediately. */
      setComposerScore(msg.mei);
      /* Forward to the OBS overlay (no-op unless the overlay toggle is on). */
      publishComposerScore(msg.mei);
      break;
    case 'composer-zoom':
      /* Forwarded to the OBS overlay ONLY. HKL's own frame is pinned at 50 %:
         the info row it lives in has no height to give a larger render, and it
         would clip. The overlay is a separate page whose (often portrait)
         capture does have the room, so it mirrors the score at the size the
         composer is reading it at. */
      publishComposerZoom(msg.zoom);
      break;
    case 'composer-cursor':
      /* Editing-cursor anchor → draw a pixel-identical read-only bar + scroll.
         Deliberately NOT forwarded to the overlay: the overlay is bars-only
         (no editing caret in a performance capture). */
      setComposerCursor(msg.voice, msg.anchor);
      break;
    case 'composer-playback':
      /* Composer-owned playback overlay (clock playback, Performance mode, any
         future cursor source) → mirror its mode + per-voice bars verbatim. */
      setComposerPlaybackBars(msg.on, msg.bars);
      publishComposerPlayback(msg.on, msg.bars);
      break;
    case 'set-reference-note': {
      /* Sets the cursor slot of the selection tier from Composer — the
         selection in the piano outline when newer than the manual slot,
         ignored elsewhere (reference.ts). The note arrives as a pitch: its key
         is the one of the live layout that sounds it, nearest the home ref
         when several do, and a pitch the layout has no key for sets nothing.
         Validated against the piano range, as Ctrl+click is. The re-center
         snaps (onRefChanged): cursor-follow used to animate, but the
         multi-message reset race made even single updates land mid-tween when
         the handshake was still in flight. */
      const rec = recordFromKey(msg.pitch, false);
      const cell = rec && cellOfRecord(rec, liveFrame(), view.kbAnchorQ, view.kbAnchorR);
      if (cell && validateRefNoteCandidate(cell[0], cell[1]) === null) setSelectionFromComposer(cell[0], cell[1]);
      break;
    }
  }
});

/* ── analyzer bridge ─────────────────────────────────────────────────────── */

/** Auto-select the imported instrument in the waveform dropdown so the user
 *  hears it immediately. Same UX as the existing `+ .hki` file picker —
 *  set value + dispatch change so the engine reloads. */
function autoSelectImported(instrumentKey: string): void {
  const sel = document.getElementById('waveform') as HTMLSelectElement | null;
  if (!sel) return;
  /* Only switch if the key actually appears in the dropdown (will only after
     the registry's onChange has rebuilt the optgroup). */
  if ([...sel.options].some(o => o.value === instrumentKey)) {
    sel.value = instrumentKey;
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  }
}

function announceToAnalyzer(): void {
  analyzerBridge.send({ type: 'hkl-hello', version: ANALYZER_PROTOCOL_VERSION });
}

function announceToOrchestrator(): void {
  orchestratorBridge.send({ type: 'hkl-hello', version: ORCHESTRATOR_PROTOCOL_VERSION });
}

/* Shared .hki import path for the Analyzer and Orchestrator bridges. Receives
   bytes inline + writes to IDB ourselves (same path as the `+ .hki` file picker
   in src/ui/instrumentBundles.ts), then auto-selects and acks via the caller's
   reply. `fallbackKey` is acked on failure (when no manifest was parsed). */
function handleHkiImport(
  bytes: Uint8Array,
  fallbackKey: string,
  ack: (instrumentKey: string, ok: boolean, error?: string) => void,
): void {
  void (async () => {
    try {
      const manifest = await InstrumentRegistry.importBundle(bytes);
      /* Evict any already-loaded profile for this key so the auto-select's
         change event reloads from the fresh import instead of hitting the
         engine's isInstrumentLoaded guard (same as the file-picker path). */
      SampleEngine.unloadInstrument(manifest.instrumentKey);
      autoSelectImported(manifest.instrumentKey);
      ack(manifest.instrumentKey, true);
    } catch (err) {
      ack(fallbackKey, false, (err as Error).message);
    }
  })();
}

analyzerBridge.on((msg: AnalyzerEvent) => {
  switch (msg.type) {
    case 'analyzer-hello':
      announceToAnalyzer();
      break;
    case 'analyzer-bye':
      /* No held analyzer-side state to clean up. */
      break;
    case 'import-hki': {
      handleHkiImport(msg.bytes, msg.instrumentKey, (instrumentKey, ok, error) =>
        analyzerBridge.send({ type: 'import-ack', instrumentKey, ok, error }));
      break;
    }
    case 'import-cdn-config': {
      void (async () => {
        try {
          await CdnConfigRegistry.importConfig(msg.config);
          SampleEngine.unloadInstrument(msg.instrumentKey);
          autoSelectImported(msg.instrumentKey);
          analyzerBridge.send({ type: 'import-ack', instrumentKey: msg.instrumentKey, ok: true });
        } catch (err) {
          analyzerBridge.send({
            type: 'import-ack',
            instrumentKey: msg.instrumentKey,
            ok: false,
            error: (err as Error).message,
          });
        }
      })();
      break;
    }
  }
});

orchestratorBridge.on((msg: OrchestratorEvent) => {
  switch (msg.type) {
    case 'orchestrator-hello':
      announceToOrchestrator();
      break;
    case 'orchestrator-bye':
      /* No held orchestrator-side state to clean up. */
      break;
    case 'import-hki': {
      handleHkiImport(msg.bytes, msg.instrumentKey, (instrumentKey, ok, error) =>
        orchestratorBridge.send({ type: 'import-ack', instrumentKey, ok, error }));
      break;
    }
  }
});

/* ── lifecycle ───────────────────────────────────────────────────────────── */

window.addEventListener('beforeunload', () => {
  abortActive();
  bridge.send({ type: 'hkl-bye' });
  analyzerBridge.send({ type: 'hkl-bye' });
  orchestratorBridge.send({ type: 'hkl-bye' });
});

let initialized = false;
function announceAll(): void {
  announce();
  announceToAnalyzer();
  announceToOrchestrator();
}
export function initHklBridge(): void {
  if (initialized) return;
  initialized = true;
  announceAll();
}

/* Re-announce on focus / tab-visible. BroadcastChannel has no buffering: a
   hello posted before the peer's channel exists is dropped, and each side
   otherwise announces only once at load. When BOTH tabs (re)load together —
   e.g. HMR on a shared package reloads HKL + Composer at once — each one-shot
   hello can land in the other's pre-listener window and both are lost, leaving
   the apps wedged until one is reopened. Re-announcing whenever HKL is focused
   makes the handshake self-heal on the one action Max already performs (focus
   HKL to start the AudioContext). Debounced so focus+visibilitychange (which
   often fire together) and rapid toggles coalesce into one burst; announce()'s
   diff filters make repeats cheap regardless. */
let reannounceHandle: number | undefined;
function scheduleReannounce(): void {
  if (!initialized || reannounceHandle !== undefined) return;
  reannounceHandle = window.setTimeout(() => {
    reannounceHandle = undefined;
    announceAll();
  }, 100);
}
window.addEventListener('focus', scheduleReannounce);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') scheduleReannounce();
});

/* DevTools handle. */
(window as unknown as { __hkl_bridge: unknown }).__hkl_bridge = {
  bridge,
  resolveKey,
  abortActive,
  stopAllNotes,
  broadcastHeldKeys,
};
