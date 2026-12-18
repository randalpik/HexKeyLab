// User-preference persistence layer. localStorage-backed, schema-versioned.
//
// Covers musical state (tuning, layout, outline, audio, pedal mode, auto-sync)
// and view toggles. Transient state (selection, MIDI port handles, animation,
// calibration runtime) is intentionally not persisted.
//
// Schema is versioned via the storage key (hkl.prefs.v1). Bump the suffix at
// breaking schema changes and stale prefs are simply ignored.

import { isMapping, type Mapping } from '@hkl/shared/mapping.js';
import { TUNING_MODES } from '@hkl/shared/freq.js';
import { PEDAL_ROLES, type PedalRole } from './pedal.js';
import { clampReverbAmount } from '../audio/reverb.js';

const STORAGE_KEY = 'hkl.prefs.v1';

export type OutlineMode = 'lumatone' | 'qwerty' | 'piano' | 'none';
/* Tuning system. Numeric codes ('5', '7', 'E') retained as persistence values
   for back-compat with existing prefs and .hkr recordings; new modes use
   single-letter mnemonics:
     'E' Equal · '5' Ptolemaic · 'P' Pythagorean · 'D' Semiditonal · '7' Septimal
     'V' Schismatic (experimental: PM3+M3+PM3 per band, ~2c octave drift —
         every band sums to octave + schisma, hence the name; this is a
         layout-level schisma stacking, NOT the historical schismatic
         temperament of fifths)
     'S' Syntonic · 'Y' Polysyntonic — Pythagorean bands shifted by whole
         syntonic commas around the always-unaltered home band (the anchor):
         Syntonic 0,+1,0,−1 per band, Polysyntonic stacking without bound */
export type TuningMode = 'E' | '5' | 'P' | 'D' | '7' | 'V' | 'S' | 'Y';
/* Note-name mapping ('euler' | 'wickiHayden' | 'chromatic'), orthogonal to the tuning mode.
   Single definition in @hkl/shared/mapping.js (no dual-definition here). */
export type { Mapping };
export type RotationMode = 'verticalFreq' | 'lumatone' | 'piano';
/* How the physical layout (Lumatone, QWERTY) sits on the lattice: the fifths
   axis up its 60° diagonal (vertical), or the layout turned 60° so the fifths
   run up the other diagonal (left) or along the key rows (right). See
   layout/physical.ts. */
export type Alignment = 'vertical' | 'left' | 'right';
/* Hex-size preset. Scales hex geometry, text, and stroke widths uniformly;
   display-only (does not affect recordings, audio, or Composer).
   Maps to inradius px in layout/geometry.ts (small 12 · medium 16 · large 24). */
export type HexSize = 'small' | 'medium' | 'large';

export interface ToolbarVisibility {
  layout: boolean;
  playback: boolean;
  analysis: boolean;
  recording: boolean;
  lumatone: boolean;
  piano: boolean;
  /** The Secrets toolbar (ui/secrets.ts). Never true while `secretGames` is
   *  empty: loadPrefs enforces that, so the toolbar and its button exist only
   *  once a game has been discovered. */
  secrets: boolean;
}

/* Velocity calibration (the house curve, the per-key press-time scale and the
   Lumatone curve).
   Set by src/audio/velocityCal.ts.
   Absent = defaults. */
export interface VelocityCalPrefs {
  /** Schema version. v3 = canonical-musical-velocity architecture (gentle house
   *  curve + Lumatone gain-space target curve in inputCurve); v4 = `stats` keyed
   *  by physical Lumatone key ("ch,note") instead of lattice cell; v5 =
   *  `keyScale` (a multiplier on press time) in place of `perKey` (a gain on
   *  velocity, no longer read); v6 = `inputCurve.gamma` is an exponent on
   *  finger speed (1 / press time), where it was one on the velocity number;
   *  v7 = `inputCurve` is `{ full, gamma, corner }`, the piano law (no floor or
   *  ceiling; `corner` was added later and defaults when absent); v8 = the
   *  press time is the device's count plus one; v9 = no `intervalCurve` (the
   *  table on the device is the constant 0…126) and no per-key statistics, and
   *  `keyScale` is the last table read from the device's calibration.
   *  Older versions get a one-time migration in velocityCal.ts.
   *  `keyOverride` (the scales set by ear in Calibration → Overrides) was added
   *  later without a new version: absent means none. */
  version?: number;
  floor: number;
  ceiling: number;
  gamma: number;
  keyScale: Record<string, number>;
  keyOverride?: Record<string, number>;
  /** The Lumatone velocity curve (velocityCal.ts → InputCurveState), applied to
   *  Lumatone-source MIDI velocity at the midi/handler.ts entry point before
   *  storage, audio and recording. */
  inputCurve?: { full?: number; gamma: number; corner?: number };
}

export interface PrefsV1 {
  showNotes: boolean;
  showBands: boolean;
  extendPattern: boolean;
  showAnalysis: boolean;
  showCoords: boolean;
  showFactors: boolean;
  shortIvl: boolean;
  outline: OutlineMode;
  rotation: RotationMode;
  /** Physical-layout alignment (toolbar "Alignment:"). Default 'vertical'. */
  alignment: Alignment;
  tuning: TuningMode;
  /** Note-name mapping (toolbar "Mapping:"). Default 'euler'. */
  mapping: Mapping;
  /** Banded layout. Default true; false = unbanded (tuning.banded). */
  banded: boolean;
  /** Hex-size preset (display-only). Default 'medium' (the historical fixed
   *  size). 'small'/'large' rescale the whole lattice + text + strokes. */
  hexSize: HexSize;
  audioEnabled: boolean;
  waveform: string;
  /** Reverb amount (toolbar "Reverb:"), an integer 0…100; 0 is off
   *  (audio/reverb.ts). */
  reverb: number;
  /** What each Lumatone pedal jack does (state/pedal.ts): the expression jack
   *  (CC 4) and the sustain jack (CC 64). */
  pedalExpr: PedalRole;
  pedalSus: PedalRole;
  autoSync: boolean;
  /** Show the canvas's key effects on the Lumatone: the hover lightening, and the
   *  dimming of invalid refs while Ctrl is held (firmware 1.5.0+ frame sync only). */
  lumatoneKeyEffects: boolean;
  /** Light on keystrokes: the Lumatone's firmware brightens a key while it is held
   *  (the Calibration panel's checkbox). On by default. */
  lumatoneLightOnKeystrokes: boolean;
  /** Refresh lights when idle: with no Lumatone key being played, HKL sends the
   *  current colors again once a second (the Calibration panel's checkbox). Off
   *  by default. */
  lumatoneIdleRefresh: boolean;
  toolbars: ToolbarVisibility;
  /** Ids of the hidden games discovered so far by playing their motifs
   *  (games/discovery.ts). Empty by default; the Secrets toolbar's Hide empties
   *  it again. Treated as immutable: writers save a new array. */
  secretGames: ReadonlyArray<string>;
  showDiagnostics: boolean;
  calibrateKeys: boolean;
  /** Route SysEx to boards 3 & 4 swapped (for units with those boards
   *  physically transposed). Off by default — standard units need no swap. */
  swapBoards34: boolean;
  captureAudio: boolean;
  velocityCal?: VelocityCalPrefs;
  /** Piano-toolbar input. Selected device is a Web MIDI input id (stable per
   *  port across reloads in modern browsers). */
  pianoInputDeviceId: string | null;
  pianoEnabled: boolean;
  /** When on, mirror HKL playback to an external MIDI synth (the selected
   *  pianoIn device's matching output port) using per-channel RPN fine-tuning
   *  for just-intonation pitches. Independent of audioEnabled. Off by default. */
  pianoOutputEnabled: boolean;
  /** Show a dotted outline marking the valid ref-note placement region
   *  (the piano range, A0–C8). Off by default. */
  validRefBounds: boolean;
  /** User's manual reference-note selection (set via Ctrl+click on a hex).
   *  Absent if the user has never set one, or if they cleared it by
   *  Ctrl+clicking the current effective ref. Persists across reloads;
   *  composer-set selections + song-key tier do NOT persist (they're
   *  re-broadcast on the next composer-hello). */
  manualRef?: { q: number; r: number };
  /** When on, HKL aggressively applies any Composer-broadcast layout
   *  requirement (tuning mode + ref). When off, mismatches trigger a prompt
   *  at playback start (no prompt for note entry — that lives Composer-side). */
  syncToComposer: boolean;
  /** Decorate each lattice cell label with HEJI (Helmholtz-Ellis Just
   *  Intonation) comma-arrow / septimal-hook glyphs alongside the
   *  conventional letter+accidental. Off by default; auto-flips on when the
   *  user switches to Schismatic ('V') mode and back off when leaving V,
   *  unless the user has explicitly toggled the checkbox themselves. */
  hejiEnabled: boolean;
  /** Show the live staff-notation inset (Verovio-rendered grand-staff chord of
   *  the currently-held notes) in the bottom-right. Off by default; Verovio's
   *  WASM is loaded lazily only when this is enabled. */
  showStaffNotation: boolean;
  /** Render the staff-notation inset dark (dark surface, light staff/ink,
   *  bright on-screen lattice noteheads). Distinct from Composer's theme.
   *  Off by default. */
  staffNotationDark: boolean;
  /** Replace the bottom analysis/staff area with a read-only scrollable frame
   *  mirroring the current HKL Composer score (cursor instrument's part),
   *  auto-scrolling to follow the Composer cursor + playback. Off by default. */
  composerView: boolean;
}

/* Defaults mirror the HTML attributes + state/*.ts initial values, so a fresh
   user (no localStorage entry) gets the same first-load behavior as today. */
export const DEFAULT_PREFS: PrefsV1 = {
  showNotes: true,
  showBands: true,
  extendPattern: true,
  showAnalysis: true,
  showCoords: false,
  showFactors: false,
  shortIvl: false,
  outline: "lumatone",
  rotation: "verticalFreq",
  alignment: "vertical",
  tuning: "5",
  mapping: "euler",
  banded: true,
  hexSize: "medium",
  /* audio defaults to ON to match the long-standing "load piano + play on
     first reload" behavior of pre-persistence HKL */
  audioEnabled: true,
  /* Must be a real #waveform <option> value, else applyPrefsToDom's
     `sel.value = p.waveform` silently falls back to '' and the first note plays
     as an empty-type oscillator. "splendid_piano" is the menu's "Piano" option
     (test/hkl-midi/fresh-profile.mjs pins every select-backed default). */
  waveform: "splendid_piano",
  reverb: 0,
  pedalExpr: "sustain",
  pedalSus: "sustain",
  autoSync: false,
  lumatoneKeyEffects: false,
  lumatoneLightOnKeystrokes: true,
  lumatoneIdleRefresh: false,
  /* Layout + Playback cover the core single-keyboard workflow; Analysis,
     Recording, and Lumatone are opt-in for users who care about those. */
  toolbars: {
    layout: true,
    playback: true,
    analysis: false,
    recording: false,
    lumatone: false,
    piano: false,
    secrets: false,
  },
  secretGames: [],
  showDiagnostics: false,
  calibrateKeys: false,
  swapBoards34: false,
  captureAudio: false,
  pianoInputDeviceId: null,
  pianoEnabled: false,
  pianoOutputEnabled: false,
  validRefBounds: false,
  syncToComposer: false,
  hejiEnabled: false,
  showStaffNotation: false,
  staffNotationDark: false,
  composerView: false,
};

function isOutlineMode(s: unknown): s is OutlineMode {
  return s === 'lumatone' || s === 'qwerty' || s === 'piano' || s === 'none';
}
function isRotationMode(s: unknown): s is RotationMode {
  return s === 'verticalFreq' || s === 'lumatone' || s === 'piano';
}
export function isAlignment(s: unknown): s is Alignment {
  return s === 'vertical' || s === 'left' || s === 'right';
}
function isHexSize(s: unknown): s is HexSize {
  return s === 'small' || s === 'medium' || s === 'large';
}
function isTuningMode(s: unknown): s is TuningMode {
  return (TUNING_MODES as ReadonlyArray<unknown>).includes(s);
}
function isPedalRole(s: unknown): s is PedalRole {
  return (PEDAL_ROLES as ReadonlyArray<unknown>).includes(s);
}
function loadSecretGames(o: unknown): ReadonlyArray<string> {
  if (!Array.isArray(o)) return DEFAULT_PREFS.secretGames;
  return o.filter((g): g is string => typeof g === "string");
}
/* `anySecret`: whether a hidden game has been discovered. Without one the
   Secrets toolbar cannot be open, whatever was stored. */
function loadToolbars(o: unknown, anySecret: boolean): ToolbarVisibility {
  if (!o || typeof o !== "object") return { ...DEFAULT_PREFS.toolbars };
  const t = o as Record<string, unknown>;
  return {
    layout:
      typeof t.layout === "boolean" ? t.layout : DEFAULT_PREFS.toolbars.layout,
    playback:
      typeof t.playback === "boolean"
        ? t.playback
        : DEFAULT_PREFS.toolbars.playback,
    analysis:
      typeof t.analysis === "boolean"
        ? t.analysis
        : DEFAULT_PREFS.toolbars.analysis,
    recording:
      typeof t.recording === "boolean"
        ? t.recording
        : DEFAULT_PREFS.toolbars.recording,
    lumatone:
      typeof t.lumatone === "boolean"
        ? t.lumatone
        : DEFAULT_PREFS.toolbars.lumatone,
    piano:
      typeof t.piano === "boolean"
        ? t.piano
        : DEFAULT_PREFS.toolbars.piano,
    secrets: anySecret && t.secrets === true,
  };
}

/* Read prefs from localStorage. Missing/invalid fields fall back per-field
   to DEFAULT_PREFS — a corrupted single field doesn't wipe valid ones. */
export function loadPrefs(): PrefsV1 {
  let raw: string | null = null;
  try { raw = localStorage.getItem(STORAGE_KEY); }
  catch { /* SecurityError in sandboxed/private contexts */ }
  if (raw === null) return { ...DEFAULT_PREFS };
  let obj: unknown;
  try { obj = JSON.parse(raw); }
  catch {
    console.warn('hkl: prefs JSON parse failed; using defaults');
    return { ...DEFAULT_PREFS };
  }
  if (!obj || typeof obj !== 'object') return { ...DEFAULT_PREFS };
  const o = obj as Record<string, unknown>;
  const secretGames = loadSecretGames(o.secretGames);
  return {
    showNotes:
      typeof o.showNotes === "boolean" ? o.showNotes : DEFAULT_PREFS.showNotes,
    showBands:
      typeof o.showBands === "boolean" ? o.showBands : DEFAULT_PREFS.showBands,
    extendPattern:
      typeof o.extendPattern === "boolean"
        ? o.extendPattern
        : DEFAULT_PREFS.extendPattern,
    showAnalysis:
      typeof o.showAnalysis === "boolean"
        ? o.showAnalysis
        : DEFAULT_PREFS.showAnalysis,
    showCoords:
      typeof o.showCoords === "boolean"
        ? o.showCoords
        : DEFAULT_PREFS.showCoords,
    showFactors:
      typeof o.showFactors === "boolean"
        ? o.showFactors
        : DEFAULT_PREFS.showFactors,
    shortIvl:
      typeof o.shortIvl === "boolean" ? o.shortIvl : DEFAULT_PREFS.shortIvl,
    outline: isOutlineMode(o.outline) ? o.outline : DEFAULT_PREFS.outline,
    rotation: isRotationMode(o.rotation) ? o.rotation : DEFAULT_PREFS.rotation,
    alignment: isAlignment(o.alignment) ? o.alignment : DEFAULT_PREFS.alignment,
    tuning: isTuningMode(o.tuning) ? o.tuning : DEFAULT_PREFS.tuning,
    mapping: isMapping(o.mapping) ? o.mapping : DEFAULT_PREFS.mapping,
    banded: typeof o.banded === "boolean" ? o.banded : DEFAULT_PREFS.banded,
    hexSize: isHexSize(o.hexSize) ? o.hexSize : DEFAULT_PREFS.hexSize,
    audioEnabled:
      typeof o.audioEnabled === "boolean"
        ? o.audioEnabled
        : DEFAULT_PREFS.audioEnabled,
    waveform:
      typeof o.waveform === "string" ? o.waveform : DEFAULT_PREFS.waveform,
    reverb: clampReverbAmount(o.reverb),
    pedalExpr: isPedalRole(o.pedalExpr) ? o.pedalExpr : DEFAULT_PREFS.pedalExpr,
    /* Profiles saved by the former single Pedals dropdown: its "Sostenuto +
       Sustain" made the sustain jack the sostenuto (the expression jack was
       always the damper, which is the default here). */
    pedalSus: isPedalRole(o.pedalSus) ? o.pedalSus
      : o.pedalMode === 'sostenuto' ? 'sostenuto' : DEFAULT_PREFS.pedalSus,
    autoSync:
      typeof o.autoSync === "boolean" ? o.autoSync : DEFAULT_PREFS.autoSync,
    lumatoneKeyEffects:
      typeof o.lumatoneKeyEffects === "boolean" ? o.lumatoneKeyEffects : DEFAULT_PREFS.lumatoneKeyEffects,
    lumatoneLightOnKeystrokes:
      typeof o.lumatoneLightOnKeystrokes === "boolean"
        ? o.lumatoneLightOnKeystrokes
        : DEFAULT_PREFS.lumatoneLightOnKeystrokes,
    lumatoneIdleRefresh:
      typeof o.lumatoneIdleRefresh === "boolean" ? o.lumatoneIdleRefresh : DEFAULT_PREFS.lumatoneIdleRefresh,
    toolbars: loadToolbars(o.toolbars, secretGames.length > 0),
    secretGames,
    showDiagnostics:
      typeof o.showDiagnostics === "boolean"
        ? o.showDiagnostics
        : DEFAULT_PREFS.showDiagnostics,
    calibrateKeys:
      typeof o.calibrateKeys === "boolean"
        ? o.calibrateKeys
        : DEFAULT_PREFS.calibrateKeys,
    swapBoards34:
      typeof o.swapBoards34 === "boolean"
        ? o.swapBoards34
        : DEFAULT_PREFS.swapBoards34,
    captureAudio:
      typeof o.captureAudio === "boolean"
        ? o.captureAudio
        : DEFAULT_PREFS.captureAudio,
    velocityCal: loadVelocityCal(o.velocityCal),
    pianoInputDeviceId:
      typeof o.pianoInputDeviceId === 'string'
        ? o.pianoInputDeviceId
        : DEFAULT_PREFS.pianoInputDeviceId,
    pianoEnabled:
      typeof o.pianoEnabled === 'boolean'
        ? o.pianoEnabled
        : DEFAULT_PREFS.pianoEnabled,
    pianoOutputEnabled:
      typeof o.pianoOutputEnabled === 'boolean'
        ? o.pianoOutputEnabled
        : DEFAULT_PREFS.pianoOutputEnabled,
    validRefBounds:
      typeof o.validRefBounds === 'boolean'
        ? o.validRefBounds
        : DEFAULT_PREFS.validRefBounds,
    manualRef: loadManualRef(o.manualRef),
    syncToComposer:
      typeof o.syncToComposer === 'boolean'
        ? o.syncToComposer
        : DEFAULT_PREFS.syncToComposer,
    hejiEnabled:
      typeof o.hejiEnabled === 'boolean'
        ? o.hejiEnabled
        : DEFAULT_PREFS.hejiEnabled,
    showStaffNotation:
      typeof o.showStaffNotation === 'boolean'
        ? o.showStaffNotation
        : DEFAULT_PREFS.showStaffNotation,
    staffNotationDark:
      typeof o.staffNotationDark === 'boolean'
        ? o.staffNotationDark
        : DEFAULT_PREFS.staffNotationDark,
    composerView:
      typeof o.composerView === 'boolean'
        ? o.composerView
        : DEFAULT_PREFS.composerView,
  };
}

function loadManualRef(o: unknown): { q: number; r: number } | undefined {
  if (!o || typeof o !== 'object') return undefined;
  const m = o as Record<string, unknown>;
  if (typeof m.q !== 'number' || typeof m.r !== 'number') return undefined;
  if (!Number.isFinite(m.q) || !Number.isFinite(m.r)) return undefined;
  return { q: m.q, r: m.r };
}

function loadVelocityCal(o: unknown): VelocityCalPrefs | undefined {
  if (!o || typeof o !== 'object') return undefined;
  const v = o as Record<string, unknown>;
  if (typeof v.floor !== 'number' || typeof v.ceiling !== 'number' || typeof v.gamma !== 'number') return undefined;
  const keyScale: Record<string, number> = {};
  if (v.keyScale && typeof v.keyScale === 'object') {
    for (const [k, val] of Object.entries(v.keyScale as Record<string, unknown>)) {
      if (typeof val === 'number' && val > 0) keyScale[k] = val;
    }
  }
  const keyOverride: Record<string, number> = {};
  if (v.keyOverride && typeof v.keyOverride === 'object') {
    for (const [k, val] of Object.entries(v.keyOverride as Record<string, unknown>)) {
      if (typeof val === 'number' && val > 0) keyOverride[k] = val;
    }
  }
  /* `full` is absent from prefs saved before v7, whose curve had a floor and a
     ceiling instead; velocityCal's migration replaces such a curve. */
  let inputCurve: { full?: number; gamma: number; corner?: number } | undefined;
  if (v.inputCurve && typeof v.inputCurve === 'object') {
    const ic = v.inputCurve as Record<string, unknown>;
    if (typeof ic.gamma === 'number' && ic.gamma > 0) {
      inputCurve = { gamma: ic.gamma };
      if (typeof ic.full === 'number' && ic.full >= 1 && ic.full <= 127) inputCurve.full = ic.full;
      if (typeof ic.corner === 'number' && ic.corner >= 0 && ic.corner <= 12) inputCurve.corner = ic.corner;
    }
  }
  const version = typeof v.version === 'number' ? v.version : undefined;
  return { version, floor: v.floor, ceiling: v.ceiling, gamma: v.gamma, keyScale, keyOverride, inputCurve };
}

/* Merge a partial patch into the stored prefs and write back. Read-modify-write
   so concurrent saves from independent handlers don't clobber each other's fields. */
export function savePrefs(patch: Partial<PrefsV1>): void {
  /* Overlay mode (?overlay) drives state from the WS mirror via the same
     controls a user would (setTuning/setOutline/…), which call savePrefs as a
     side effect. Suppress writes so opening the overlay never clobbers the
     real instance's persisted prefs (they share an origin / localStorage). */
  if (new URLSearchParams(location.search).has('overlay')) return;
  const cur = loadPrefs();
  const next = { ...cur, ...patch };
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(next)); }
  catch { /* QuotaExceededError or SecurityError — best effort */ }
}

export function clearPrefs(): void {
  try { localStorage.removeItem(STORAGE_KEY); } catch { /* */ }
}
