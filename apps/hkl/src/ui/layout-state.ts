// HKL's layout as one value (`LayoutState`, @hkl/shared/layout-state.js), read
// and applied.
//
// `currentLayoutState` is what Composer stamps on a note entered now (it rides
// on every `held-keys`). `applyLayoutState` is the one way a stored state is
// put back: the two Composer sync paths (bridge/hkl-side.ts → `score-layout`)
// use it, and the pedal macros are to. It chains the toolbar's own setters, in
// the order a later one needs an earlier one's result, so applying a state is
// exactly the player making the same five choices by hand: persistence, held
// notes, the Lumatone's colors and the broadcasts all follow as they do there.

import type { LayoutState } from '@hkl/shared/layout-state.js';
import { tuning } from '../state/tuning.js';
import { view } from '../state/view.js';
import { alignment } from '../layout/physical.js';
import { setSelectionFromManual } from '../state/reference.js';
import { savePrefs } from '../state/persistence.js';
import { validateRefNoteCandidate } from '../render/draw.js';
import { flashInfoLine } from '../render/info.js';
import { setTuning, applyMapping, setBanded, setAlignmentFromDom } from './controls.js';

/** The live layout state. `ref` is the home ref (the keyboard anchor: the
 *  manual slot, else A3), never the cursor-note slot. */
export function currentLayoutState(): LayoutState {
  return {
    mode: tuning.mode,
    mapping: tuning.mapping,
    banded: tuning.banded,
    alignment,
    ref: { q: view.kbAnchorQ, r: view.kbAnchorR },
  };
}

/** Make the live layout `state`: tuning → mapping → banded → alignment → ref.
 *  A property the state lacks is left as it is. The ref is a cell of the
 *  state's mapping, so it is set after the mapping, and it goes to the manual
 *  slot, as a Ctrl+click does; one that fails the ref's validation is reported
 *  and not set. */
export function applyLayoutState(state: LayoutState): void {
  const selTuning = document.getElementById('selTuning') as HTMLSelectElement;
  if (selTuning.value !== state.mode) {
    selTuning.value = state.mode;
    setTuning();
  }
  applyMapping(state.mapping);
  const cbBanded = document.getElementById('cbBanded') as HTMLInputElement;
  if (cbBanded.checked !== state.banded) {
    cbBanded.checked = state.banded;
    setBanded();
  }
  if (state.alignment !== undefined && state.alignment !== alignment) {
    (document.getElementById('selAlignment') as HTMLSelectElement).value = state.alignment;
    setAlignmentFromDom();
  }
  if (state.ref !== undefined) {
    const { q, r } = state.ref;
    const reason = validateRefNoteCandidate(q, r);
    if (reason) { flashInfoLine(reason); return; }
    /* state/reference.ts re-derives the anchors and runs onRefChanged; the
       view snaps (a sync is no navigation). */
    setSelectionFromManual(q, r);
    savePrefs({ manualRef: { q, r } });
  }
}
