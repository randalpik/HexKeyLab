// Public surface for .hkr → .hkc (Composer-native MEI) transcription. Thin
// orchestrator that runs the pipeline and returns both the emitted .hkc and the
// intermediate representations (debug). v2's correction UI consumes the debug IRs.

import type { HkrSession, TranscribeOpts, TranscribeResult } from './types.js';
import { hkrToOnsets } from './onsets.js';
import { estimateTempo } from './tempo.js';
import { trackBeats } from './beats.js';
import { findDownbeatPhase } from './meter.js';
import { groupChords } from './chords.js';
import { quantizeDurations } from './quantize.js';
import { splitVoices } from './voicing.js';
import { emitMei } from './meiEmit.js';

/* A score holds notes from any layout (a note is its record and names the
   layout state it came from), so the recording is transcribed in its own
   layout, a layout-builder custom one included, and every note is exactly the
   pitch its key sounded. Until 2026-12-03 a score's mapping was one of the
   eight presets and a custom-layout recording was first re-expressed in
   Chromatic or Park, which was not pitch-exact for every inverted layout. */

export function sessionToHkc(
  session: HkrSession,
  opts: TranscribeOpts,
): TranscribeResult {
  const onsets = hkrToOnsets(session);
  const tempo = estimateTempo(onsets, opts.bpmHint);
  const beats = trackBeats(onsets, tempo);
  const meter = findDownbeatPhase(onsets, beats, opts.numerator);
  const chords = groupChords(onsets);
  const qnotes = quantizeDurations(chords, beats, meter);
  const voiced = splitVoices(qnotes, meter);
  const hkc = emitMei(voiced, meter, tempo, {
    numerator: meter.numerator,
    title: opts.title,
  }, session.snapshot);
  return {
    hkc,
    debug: { onsets, tempo, beats, meter, chords, qnotes, voiced },
  };
}

export type {
  TranscribeOpts, TranscribeResult, HkrSession,
} from './types.js';
