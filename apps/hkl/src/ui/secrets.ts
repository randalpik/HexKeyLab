// The Secrets toolbar: the hidden games found so far (games/discovery.ts), and
// where one is started.
//
// Its selector button and its group are on the page from the start but hidden;
// they appear once a game's motif has been played. The group is three rows: how
// many secrets are found ("1/2 secrets found", "All secrets found"), a button
// per discovered one, and Hide. The wording says "secrets", not "games", so a
// secret that is not a game fits later. Hide asks for confirmation, then
// forgets every discovery and removes button and group again, so a hidden
// toolbar only ever coexists with nothing discovered.
//
// A game's button starts it (its driver in games/drivers.ts, under the host in
// games/mode.ts), shown as playing while it runs;
// pressed again it stops the game. A game is played on the Lumatone outline, so
// starting one switches the Outline dropdown to it. When a game ends by its
// rules, a modal reports the result, and the board stays dark until the modal
// is closed, by its button or by Esc.
//
// Everything shown is derived from the prefs (secretGames, toolbars.secrets)
// and the running game, so the Reset button's cleared prefs hide it the same
// way, and a game whose button goes away is stopped.

import { loadPrefs } from '../state/persistence.js';
import { MOTIFS } from '../games/motifs.js';
import { setDiscoveryListener, forgetDiscoveries } from '../games/discovery.js';
import { runningGame, startGame, stopGame, dismissResult, setGameListener, type GameResult } from '../games/mode.js';
import { DRIVERS } from '../games/drivers.js';
import { applyToolbarVisibility } from './toolbars.js';
import { SECRET_GAME_TOOLTIP } from './tooltips.js';

const HIDE_CONFIRM =
  'Hide the Secrets toolbar? The secrets you have found will be locked again until you play their motifs.';

/** Show what the prefs and the running game say: the button, the group, the
 *  games and the count. */
export function renderSecrets(): void {
  const prefs = loadPrefs();
  /* Only games this build has: an id saved by a build with more games is kept
     in the prefs but shows nothing here. */
  const found = MOTIFS.filter((m) => prefs.secretGames.includes(m.game));
  const playing = runningGame();
  if (playing && !found.some((m) => m.game === playing.id)) {
    stopGame();   /* its button is gone (Hide, Reset); the game listener renders again */
    return;
  }
  applyToolbarVisibility(prefs.toolbars);
  const button = document.getElementById('tbSecrets');
  const group = document.getElementById('tb-group-secrets');
  const list = document.getElementById('secretGames');
  const count = document.getElementById('secretsCount');
  if (button) button.classList.toggle('tb-hidden', found.length === 0);
  if (group && found.length === 0) group.classList.add('tb-hidden');
  if (list) {
    list.replaceChildren(...found.map((m) => {
      const b = document.createElement('button');
      b.className = 'push-btn';
      b.classList.toggle('playing', playing?.id === m.game);
      b.dataset.game = m.game;
      b.textContent = m.label;
      b.title = SECRET_GAME_TOOLTIP;
      b.addEventListener('click', () => toggleGame(m.game));
      return b;
    }));
  }
  if (count) {
    count.textContent = found.length === 0 ? ''
      : (found.length < MOTIFS.length ? found.length + '/' + MOTIFS.length : 'All') + ' secrets found';
  }
}

function toggleGame(game: string): void {
  if (runningGame()?.id === game) { stopGame(); return; }
  const driver = DRIVERS[game];
  if (!driver) return;
  /* A game is played on the Lumatone's keys: show that outline, through the
     dropdown's own handler, as if the user had picked it. */
  const outline = document.getElementById('selOutline') as HTMLSelectElement | null;
  if (outline && outline.value !== 'lumatone') {
    outline.value = 'lumatone';
    outline.dispatchEvent(new Event('change'));
  }
  startGame(driver);
}

/* The modal says what the game said about its own ending. */
function showGameOver(result: GameResult): void {
  const dialog = document.getElementById('gameOverDialog') as HTMLDialogElement | null;
  const text = document.getElementById('gameOverText');
  if (!dialog || !text) { dismissResult(); return; }
  text.textContent = result.text;
  dialog.showModal();
}

export function initSecrets(): void {
  setDiscoveryListener(renderSecrets);
  setGameListener((result) => {
    renderSecrets();
    if (result) showGameOver(result);
  });
  document.getElementById('btnHideSecrets')?.addEventListener('click', () => {
    if (!window.confirm(HIDE_CONFIRM)) return;
    forgetDiscoveries();
    renderSecrets();
  });
  const gameOver = document.getElementById('gameOverDialog') as HTMLDialogElement | null;
  document.getElementById('gameOverClose')?.addEventListener('click', () => gameOver?.close());
  /* However the modal closes, the game's result is dismissed with it. */
  gameOver?.addEventListener('close', dismissResult);
  renderSecrets();
}
