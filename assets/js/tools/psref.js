// PSREF - full Lenovo specs for one model, or a whole family side by side.
//
// One box takes the codes: typed, pasted from a sheet or a web page, or read
// from an uploaded spreadsheet, exactly as the Spreadsheets tool reads them.
// One code shows its specification; two or more are lined up in one table,
// with the rows that differ highlighted. The lookups live in core/psref.js.

import { h, icon, clear } from '../core/dom.js';
import { t, tf } from '../core/i18n.js';
import { pageHead, toast } from '../core/ui.js';
import { runSheetJob, isSpreadsheet } from '../core/sheet.js';
import { gridFromHtml, gridFromText } from './sheets.js';
import { codesFromGrid, lookup, compareMany, PsrefError } from '../core/psref.js';

/** Why one code could not be looked up, in words the person can act on. */
function describeError(error) {
  if (!(error instanceof PsrefError)) return error instanceof Error ? error.message : String(error);
  switch (error.kind) {
    case 'barcodeNotFound':
      return t('PSREF has no model with this barcode.');
    case 'notFound':
      return t('PSREF has no such model.');
    case 'network':
      return t('PSREF could not be reached.');
    default:
      return tf('PSREF answered with an error ({detail}).', { detail: error.detail });
  }
}

/** One cell's values as stacked lines; nothing shows a dash. */
function valueCell(values, extra = {}) {
  return h('td', { dir: 'auto', ...extra },
    values.length ? values.map((value) => h('div', null, value)) : h('span', { class: 'muted' }, '—'));
}

/** A model's column heading: its code (linking to PSREF), line and barcode. */
function modelHead(spec) {
  return h('th', { scope: 'col', class: 'psref-col' },
    h('a', { class: 'mono', href: spec.url, target: '_blank', rel: 'noopener noreferrer', title: t('Open in PSREF') }, spec.model),
    h('div', { class: 'psref-col__line' }, spec.productName),
    spec.barcode ? h('div', { class: 'psref-col__line mono' }, spec.barcode) : null);
}

/** Tab-separated text of the table on screen, ready to paste into a sheet. */
function tableText(specs, groups, onlyDiff) {
  const lines = [['', ...specs.map((spec) => spec.model)].join('\t')];
  for (const group of groups) {
    const rows = group.rows.filter((row) => !onlyDiff || row.differs);
    if (!rows.length) continue;
    if (group.title) lines.push(group.title);
    for (const row of rows) lines.push([row.name, ...row.cells.map((cell) => cell.join(', '))].join('\t'));
  }
  return lines.join('\n');
}

export function createPsref(carried = null) {
  let busy = false;
  let onlyDiff = carried?.onlyDiff ?? true;
  let result = carried?.result ?? null; // { specs, failed: [{ code, reason }] }
  let fileGrid = null; // rows read from an uploaded file, until the box is edited
  let fileName = '';

  const codesBox = h('textarea', {
    class: 'textarea psref-codes', rows: '5', spellcheck: false, dir: 'auto',
    placeholder: t('One code per line: model codes such as 83LY00BRIV, or barcodes. A table pasted from Excel, the content manager or a web page works too.'),
    'aria-label': t('Codes'),
    onPaste: (event) => {
      // A table pasted from a web page arrives as HTML; read its cells, not
      // its flattened text, so codes and names do not run together.
      const grid = gridFromHtml(event.clipboardData?.getData('text/html'));
      if (!grid) return;
      event.preventDefault();
      codesBox.value = grid.map((row) => row.join('\t')).join('\n');
      forgetFile();
      syncCount();
    },
    onInput: () => { forgetFile(); syncCount(); },
    onKeydown: (event) => { if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) run(); },
  });
  codesBox.value = carried?.codes ?? '';

  const fileInput = h('input', {
    type: 'file', class: 'sr-only', accept: '.xlsx,.xls,.csv',
    onChange: () => {
      const file = fileInput.files?.[0];
      fileInput.value = '';
      if (file) readFile(file);
    },
  });
  const uploadButton = h('button', { type: 'button', class: 'btn btn--ghost btn--sm', onClick: () => fileInput.click() },
    icon('upload', 14), t('Upload spreadsheet'));

  const countLine = h('span', { class: 'muted' });
  const runButton = h('button', { type: 'button', class: 'btn', onClick: () => run() });
  const errorBox = h('div', { class: 'error-text', role: 'alert' });
  const resultSlot = h('div', { class: 'stack' });

  function forgetFile() {
    fileGrid = null;
    fileName = '';
  }

  function currentCodes() {
    const grid = fileGrid || gridFromText(codesBox.value) || [];
    return codesFromGrid(grid);
  }

  function syncCount() {
    const count = currentCodes().length;
    const where = fileName ? `${fileName} · ` : '';
    countLine.textContent = count
      ? where + (count === 1 ? t('1 code') : tf('{count} codes', { count }))
      : '';
    syncButton(count);
  }

  function syncButton(count = currentCodes().length) {
    runButton.disabled = busy || !count;
    runButton.replaceChildren(icon('search', 14), busy ? t('Searching PSREF…') : t('Look up'));
  }

  async function readFile(file) {
    errorBox.textContent = '';
    if (!isSpreadsheet(file)) { errorBox.textContent = t('Choose an XLSX, XLS or CSV file.'); return; }
    try {
      const buffer = await file.arrayBuffer();
      const { rows } = await runSheetJob({ tool: 'grid', buffer }, [buffer]);
      const codes = codesFromGrid(rows);
      if (!codes.length) { errorBox.textContent = t('No barcodes or model codes were found in that file.'); return; }
      // Only the codes are shown; the rest of the file is not needed.
      codesBox.value = codes.join('\n');
      fileGrid = rows;
      fileName = file.name;
      syncCount();
    } catch (error) {
      errorBox.textContent = error instanceof Error ? error.message : String(error);
    }
  }

  async function run() {
    if (busy) return;
    const codes = currentCodes();
    if (!codes.length) return;

    errorBox.textContent = '';
    busy = true;
    syncButton();

    const specs = [];
    const failed = [];
    try {
      // One at a time: PSREF is a public site.
      for (const [index, code] of codes.entries()) {
        countLine.textContent = tf('Looking up {done} of {total}…', { done: index + 1, total: codes.length });
        try {
          const spec = await lookup(code);
          if (!specs.some((known) => known.model === spec.model)) specs.push(spec);
        } catch (error) {
          failed.push({ code, reason: describeError(error) });
          if (error instanceof PsrefError && error.kind === 'network') break;
        }
      }
      result = { specs, failed };
      render();
    } finally {
      busy = false;
      syncCount();
    }
  }

  async function copy(text) {
    try {
      await navigator.clipboard.writeText(text);
      toast(t('Copied.'));
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error));
    }
  }

  function renderTable(specs) {
    const many = specs.length > 1;
    const { groups, differences } = compareMany(specs);
    const span = specs.length + 1;

    const body = h('tbody');
    let shown = 0;
    for (const group of groups) {
      const rows = group.rows.filter((row) => !many || !onlyDiff || row.differs);
      if (!rows.length) continue;
      if (group.title) body.append(h('tr', { class: 'psref-table__group' }, h('td', { colSpan: span }, group.title)));
      for (const row of rows) {
        shown += 1;
        body.append(h('tr', { dataset: { diff: String(many && row.differs) } },
          h('th', { scope: 'row', dir: 'auto' }, row.name), ...row.cells.map((cell) => valueCell(cell))));
      }
    }
    if (!shown) body.append(h('tr', null, h('td', { colSpan: span, class: 'muted' }, t('Every model has the same specs.'))));

    const filter = many
      ? h('div', { class: 'segmented', role: 'group', 'aria-label': t('Rows shown') },
        ...[[true, 'Differences only'], [false, 'All rows']].map(([value, text]) => h('button', {
          type: 'button', 'aria-pressed': String(onlyDiff === value),
          onClick: () => { onlyDiff = value; render(); },
        }, t(text))))
      : null;

    let title = specs[0].productName;
    if (many) {
      title = differences === 1
        ? tf('{models} models · 1 row differs', { models: specs.length })
        : tf('{models} models · {count} rows differ', { models: specs.length, count: differences });
    }

    return h('section', { class: 'panel' },
      h('div', { class: 'panel__head' },
        h('div', null,
          h('h2', { class: 'panel__title' }, title),
          h('p', { class: 'panel__hint' }, many ? t('Rows that differ are highlighted.') : specs[0].model)),
        h('div', { class: 'row' },
          filter,
          h('button', { type: 'button', class: 'btn btn--ghost btn--sm', onClick: () => copy(tableText(specs, groups, many && onlyDiff)) },
            icon('copy', 14), t('Copy table')))),
      h('div', { class: 'psref-scroll' },
        h('table', { class: `psref-table${many ? ' psref-table--many' : ''}` },
          h('thead', null, h('tr', null, h('th', { scope: 'col' }, ''), ...specs.map(modelHead))),
          body)));
  }

  function render() {
    clear(resultSlot);
    if (!result) return;
    if (result.failed.length) {
      resultSlot.append(h('section', { class: 'panel' },
        h('h2', { class: 'panel__title' }, tf('{count} not found', { count: result.failed.length })),
        h('ul', { class: 'psref-failed' }, ...result.failed.map((entry) =>
          h('li', null, h('span', { class: 'mono' }, entry.code), ' — ', entry.reason)))));
    }
    if (result.specs.length) resultSlot.append(renderTable(result.specs));
  }

  const clearButton = h('button', {
    type: 'button', class: 'btn btn--danger btn--sm',
    onClick: () => {
      codesBox.value = '';
      forgetFile();
      errorBox.textContent = '';
      result = null;
      render();
      syncCount();
    },
  }, icon('trash', 14), t('Clear'));

  const root = h('div', { class: 'stack' },
    h('div', { class: 'row row--between' },
      pageHead('search', t('PSREF'), t('Full Lenovo specs for one model, or a whole family side by side.')),
      clearButton),

    h('section', { class: 'panel stack' },
      h('label', { class: 'field' },
        h('span', { class: 'field__label' }, t('Codes')),
        codesBox),
      h('div', { class: 'row row--between psref-controls' },
        h('div', { class: 'row' }, uploadButton, fileInput, countLine),
        runButton),
      errorBox),

    resultSlot,
  );

  syncCount();
  render();

  return {
    el: root,
    getState() { return { codes: codesBox.value, result, onlyDiff }; },
    // The typed codes cross a reload; the result is quick to fetch again.
    getPortableState() { return { codes: codesBox.value }; },
    destroy() {},
  };
}
