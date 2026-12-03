// The table of layout states in a `.hkc` header.
//
//   <hkl:config>
//     <hkl:layouts>
//       <hkl:layout id="1" mode="5" mapping="randal" banded="true"
//                   alignment="vertical" ref="0,0"/>
//       …
//     </hkl:layouts>
//   </hkl:config>
//
// A <note>'s `data-layout` (note-record.ts) names one row: the layout state
// (@hkl/shared/layout-state.js) the note was entered in. States are interned,
// one row per distinct state, so a note carries its state through copy, paste
// and every edit for the cost of one attribute. A row is provenance for the
// sync paths; no pitch, color or spelling is ever read from it.
//
// Pure DOM: no model state.

import { layoutStateFields, layoutStateFrom, layoutStateKey, type LayoutState, type LayoutStateFields } from '@hkl/shared/layout-state.js';
import { LAYOUT_ATTR } from './note-record.js';

const HKL_NS = 'https://hexkeylab.com/ns/mei';
const MEI_NS = 'http://www.music-encoding.org/ns/mei';
const FIELDS: ReadonlyArray<keyof LayoutStateFields> = ['mode', 'mapping', 'banded', 'alignment', 'ref'];

function tableOf(doc: Document): Element | null {
  return doc.getElementsByTagNameNS(HKL_NS, 'layouts')[0] ?? null;
}

function rowsOf(table: Element): Element[] {
  return Array.from(table.children).filter((c) => c.namespaceURI === HKL_NS && c.localName === 'layout');
}

function stateOfRow(row: Element): LayoutState | null {
  return layoutStateFrom((f) => row.getAttribute(f));
}

/* The table, created (with <extMeta> and <hkl:config> if the head lacks them)
   when absent. */
function ensureTable(doc: Document): Element {
  const found = tableOf(doc);
  if (found) return found;
  let cfg: Element | null = doc.getElementsByTagNameNS(HKL_NS, 'config')[0] ?? null;
  if (!cfg) {
    const head = doc.querySelector('meiHead');
    if (!head) throw new Error('layout table: the document has no <meiHead>');
    let ext = head.querySelector('extMeta');
    if (!ext) {
      ext = doc.createElementNS(MEI_NS, 'extMeta');
      head.appendChild(ext);
    }
    cfg = doc.createElementNS(HKL_NS, 'hkl:config');
    ext.appendChild(cfg);
  }
  const table = doc.createElementNS(HKL_NS, 'hkl:layouts');
  cfg.appendChild(table);
  return table;
}

function appendRow(table: Element, id: string, state: LayoutState): void {
  const row = table.ownerDocument!.createElementNS(HKL_NS, 'hkl:layout'), fields = layoutStateFields(state);
  row.setAttribute('id', id);
  for (const f of FIELDS) {
    const v = fields[f];
    if (v !== undefined) row.setAttribute(f, v);
  }
  table.appendChild(row);
}

/** Every valid row, by id. A malformed row is skipped: a note that names it
 *  has no state. */
export function readLayoutTable(doc: Document): Map<string, LayoutState> {
  const out = new Map<string, LayoutState>();
  const table = tableOf(doc);
  if (!table) return out;
  for (const row of rowsOf(table)) {
    const id = row.getAttribute('id'), state = stateOfRow(row);
    if (id && state) out.set(id, state);
  }
  return out;
}

/** The id of `state`'s row, adding the row when the table has none for it. */
export function internLayoutState(doc: Document, state: LayoutState): string {
  const table = ensureTable(doc), key = layoutStateKey(state);
  let top = 0;
  for (const row of rowsOf(table)) {
    const id = row.getAttribute('id') ?? '', s = stateOfRow(row);
    if (s && layoutStateKey(s) === key) return id;
    if (/^\d+$/.test(id)) top = Math.max(top, +id);
  }
  const id = String(top + 1);
  appendRow(table, id, state);
  return id;
}

/** The layout state a note was entered in; null when it has none. */
export function layoutStateOfNote(note: Element): LayoutState | null {
  const id = note.getAttribute(LAYOUT_ATTR), doc = note.ownerDocument;
  if (id === null || !doc) return null;
  const table = tableOf(doc);
  if (!table) return null;
  const row = rowsOf(table).find((r) => r.getAttribute('id') === id);
  return row ? stateOfRow(row) : null;
}

/** Drop the rows no note names. For a document about to be written out: the
 *  live document keeps its rows, since an undo can bring a note back. */
export function pruneLayoutTable(doc: Document): void {
  const table = tableOf(doc);
  if (!table) return;
  const used = new Set<string>();
  for (const n of Array.from(doc.querySelectorAll('note'))) {
    const id = n.getAttribute(LAYOUT_ATTR);
    if (id !== null) used.add(id);
  }
  for (const row of rowsOf(table)) {
    if (!used.has(row.getAttribute('id') ?? '')) table.removeChild(row);
  }
  if (table.children.length === 0) table.parentNode?.removeChild(table);
}

/** For a fragment that leaves its document (the clipboard): a table, appended
 *  to `parent`, of the rows of `source` that the notes under `parent` name,
 *  under the same ids. Nothing is appended when they name none. */
export function carryLayoutStates(parent: Element, source: Document): void {
  const rows = readLayoutTable(source), doc = parent.ownerDocument!;
  let table: Element | null = null;
  const done = new Set<string>();
  for (const n of Array.from(parent.getElementsByTagNameNS(MEI_NS, 'note'))) {
    const id = n.getAttribute(LAYOUT_ATTR), state = id === null ? undefined : rows.get(id);
    if (id === null || !state || done.has(id)) continue;
    done.add(id);
    if (!table) {
      table = doc.createElementNS(HKL_NS, 'hkl:layouts');
      parent.appendChild(table);
    }
    appendRow(table, id, state);
  }
}

/** The other half: every note under `parent` (a fragment with the table
 *  `carryLayoutStates` gave it) is made to name its state's row in `dest`,
 *  interned there; a note whose state the fragment does not hold loses its
 *  reference. */
export function adoptLayoutStates(parent: Element, dest: Document): void {
  const rows = readLayoutTable(parent.ownerDocument!), ids = new Map<string, string>();
  for (const n of Array.from(parent.getElementsByTagNameNS(MEI_NS, 'note'))) {
    const id = n.getAttribute(LAYOUT_ATTR);
    if (id === null) continue;
    const state = rows.get(id);
    if (!state) { n.removeAttribute(LAYOUT_ATTR); continue; }
    let to = ids.get(id);
    if (to === undefined) { to = internLayoutState(dest, state); ids.set(id, to); }
    n.setAttribute(LAYOUT_ATTR, to);
  }
}
