// Single source of truth for every toolbar control's hover tooltip.
//
// All toolbar `title=` text lives here (not inline in index.html) so it can be
// copy-edited in one place. `applyTooltips()` is called once at startup (from
// init.ts, right after the toolbar selector is wired) and stamps each `title`
// onto the correct host element.
//
// House style: every tooltip is exactly one sentence that starts with a verb
// and ends with a period. It expands on the visible label to say what the
// control does; it does not list the control's options, name what implements
// it, or state its requirements. Held keys are "the held notes" and the box
// below the keyboard is "the analysis panel". Readouts with no interaction
// (sync progress, recording status, device status, the secrets count) have no
// tooltip.
//
// Two toolbar titles are stamped elsewhere, with their text still here: the
// Lumatone status badge (`LUMA_STATUS_TOOLTIP`, set in `midi/engine.ts` once
// the click that it describes is wired) and the Secrets game buttons
// (`SECRET_GAME_TOOLTIP`, set in `ui/secrets.ts` as each button is made).
//
// Out of scope: dialogs and panels (the Import and Export to Composer dialogs,
// the pedal calibration panel, the Lumatone Calibration panel), and the
// per-port piano device `<option>`s (`midi/piano.ts`), which carry the port's
// own name.

/** Tooltip text keyed by element id. */
export const TOOLTIPS: Record<string, string> = {
  // ── Toolbar selector ────────────────────────────────────────────────
  tbLayout: 'Show or hide the Layout toolbar: tuning, mapping and how the keyboard is drawn.',
  tbPlayback: 'Show or hide the Playback toolbar: sound, instruments and transposition.',
  tbAnalysis: 'Show or hide the Analysis toolbar: what the panel below the keyboard displays.',
  tbRecording: 'Show or hide the Recording toolbar: record, play back and export what you play.',
  tbLumatone: 'Show or hide the Lumatone toolbar: connection, lights, pedals and calibration.',
  tbPiano: 'Show or hide the Piano toolbar: a MIDI keyboard or synth as input and output.',
  tbSecrets: 'Show or hide the Secrets toolbar: the secrets you have found.',
  btnResetPrefs: 'Return every setting to its default.',

  // ── Companion apps ──────────────────────────────────────────────────
  lnkComposer: 'Engrave just-intonation scores from your HKL playing.',
  lnkAnalyzer: 'Build instrument samples from audio files or a soundfont URL.',
  lnkOrchestrator: 'Sample a physical MIDI instrument into an HKL instrument.',
  lnkGuide: 'How-to guides for HKL and its companion apps.',

  // ── Secrets ─────────────────────────────────────────────────────────
  btnHideSecrets: 'Hide the Secrets toolbar and forget the secrets you have found, until a motif is played again.',

  // ── Layout ──────────────────────────────────────────────────────────
  selTuning: 'Choose the tuning system, which sets the pitch of every key.',
  selMapping: 'Choose where the notes sit on the keys.',
  selHexSize: 'Set the size of the keys on screen.',
  cbNotes: 'Draw each key’s note name.',
  cbBanded: 'Divide the keyboard into octave bands separated by seams.',
  cbBands: 'Draw the seams between octave bands.',
  cbExtend: 'Color the keys outside the outline too.',
  selOutline: 'Choose which instrument’s key footprint is outlined on the lattice.',
  selRotation: 'Choose how the lattice is turned on screen, without changing any notes.',
  selAlignment: 'Choose how the Lumatone and QWERTY keys sit on the lattice, which changes the note each key plays.',

  // ── Playback ────────────────────────────────────────────────────────
  waveform: 'Choose the instrument that plays the notes.',
  cbAudio: 'Turn HKL’s sound on or off.',
  cbShowDiag: 'Show a developer view of the output level and sample-loop seams.',
  btnHkiManage: 'Import and manage your own instruments.',
  reverbAmt: 'Set how much room reverb is added to HKL’s sound.',
  btnClear: 'Turn off every key and silence every sounding note.',

  // ── Analysis ────────────────────────────────────────────────────────
  cbAnalysis: 'Name the held notes, their chord and the intervals between them in the panel below the keyboard.',
  cbCoords: 'Show each held note’s lattice coordinates in the analysis panel.',
  cbFactors: 'Write ratios as prime factors in the analysis panel (5:2² for 5:4).',
  cbShortIvl: 'Abbreviate interval names in the analysis panel (M3 for major 3rd).',
  cbStaff: 'Show the held notes on a grand staff in the corner.',
  cbStaffDark: 'Draw the staff notation and the Composer view light on dark.',
  cbComposerView: 'Replace the analysis panel with a read-only view of the score open in Composer.',
  cbHeji: 'Spell note names exactly, with Helmholtz-Ellis comma arrows and septimal accidentals.',

  // ── Recording ───────────────────────────────────────────────────────
  btnRecord: 'Start or stop recording what you play.',
  btnPlay: 'Play or stop the current recording.',
  btnSaveHkr: 'Save the recording as an .hkr file, HKL’s own format.',
  btnLoadHkr: 'Load an .hkr recording.',
  btnExportMidi: 'Export the recording as an MPE .mid file for a DAW.',
  btnImportMidi: 'Import an edited .mid back onto the keys of the loaded .hkr recording.',
  btnExportComposer: 'Transcribe the recording into a Composer score.',
  cbCaptureAudio: 'Also save the sound of each recording or playback as a .wav file.',

  // ── Lumatone ────────────────────────────────────────────────────────
  cbAutoSync: 'Set up the Lumatone’s keys and keep its lights matching the screen.',
  pedalExpr: 'What the pedal in the Lumatone’s expression jack does.',
  pedalSus: 'What the pedal in the Lumatone’s sustain jack does.',
  cbLumaKeyEffects: 'Mirror the screen’s key highlighting and dimming on the Lumatone’s lights.',
  cbCalibrateKeys: 'Open the panel that sets how the Lumatone’s key presses become loudness (Shift+\\).',
  btnCalibPedal: 'Learn the travel of the pedal in the expression jack.',

  // ── Piano ───────────────────────────────────────────────────────────
  selPianoDevice: 'Choose the MIDI keyboard or synth to play from and to.',
  cbPianoEnabled: 'Play HKL from the MIDI keyboard, each note at its simplest just ratio to the reference note.',
  cbPianoOutput: 'Play HKL’s notes on the selected synth at their exact pitches.',
  cbValidRefBounds: 'Outline the keys that can be the reference note.',

  // ── Composer (hidden group, shown when Composer connects) ────────────
  cbSyncToComposer: 'Take the layout of a score’s first note when it loads, and follow the score’s instruments.',
  btnSyncLayout: 'Take the layout of the note at Composer’s cursor.',
};

/** Transpose axes have no element ids — keyed by their `.tpal` axis label. */
export const TRANSPOSE_TOOLTIPS: Record<string, string> = {
  P5: 'Move the held notes up or down a perfect fifth.',
  M3: 'Move the held notes up or down a major third.',
  m3: 'Move the held notes up or down a minor third.',
  P8: 'Move the held notes up or down an octave.',
  SC: 'Move the held notes to the keys a syntonic comma up or down.',
};

/** The Lumatone status badge. Stamped in `midi/engine.ts` together with the
 *  click handler it describes, which exists only once MIDI access is granted. */
export const LUMA_STATUS_TOOLTIP = 'Click to check the Lumatone connection again.';

/** Every Secrets game button. Stamped in `ui/secrets.ts`, which makes them. */
export const SECRET_GAME_TOOLTIP = 'Start or stop this game.';

/* Resolve the element a tooltip should sit on so hovering the visible label
   (not just the tiny checkbox/select box) surfaces it: prefer an enclosing
   <label>, then a `.lsel` wrapper (label-span + select), else the element. */
function tooltipHost(el: HTMLElement): HTMLElement {
  return (el.closest('label') as HTMLElement | null)
    ?? (el.closest('.lsel') as HTMLElement | null)
    ?? el;
}

/** Stamp every tooltip onto its host. Idempotent; safe to call once at init. */
export function applyTooltips(): void {
  for (const [id, text] of Object.entries(TOOLTIPS)) {
    const el = document.getElementById(id);
    if (el) tooltipHost(el).title = text;
  }
  for (const ax of document.querySelectorAll<HTMLElement>('#transposeCtrl .tpax')) {
    const label = ax.querySelector('.tpal')?.textContent?.trim();
    const text = label ? TRANSPOSE_TOOLTIPS[label] : undefined;
    if (text) ax.title = text;
  }
}
