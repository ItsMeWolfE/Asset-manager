// PSREF - full Lenovo specs for a model code or barcode, alone or side by side.
//
// The lookups themselves live in core/psref.js. This file is the panel: two
// code fields (the second only when comparing), an optional product line beside
// each one for barcodes, and the result as a table that can be copied.

import { h, icon, clear } from '../core/dom.js';
import { t, tf } from '../core/i18n.js';
import { pageHead, toast } from '../core/ui.js';
import { loadStored, saveStored } from '../core/prefs.js';
import { lookup, compareSpecs, PsrefError, normalizeCode, isBarcode } from '../core/psref.js';

const MODE_KEY = 'asset-manager-psref-mode-v1';
const isMode = (value) => value === 'find' || value === 'compare';

/** What went wrong, in words the person can act on. */
function describeError(error, label) {
  if (!(error instanceof PsrefError)) return `${label}: ${error instanceof Error ? error.message : String(error)}`;
  switch (error.kind) {
    case 'empty':
      return tf('{label}: enter a barcode or a model code.', { label });
    case 'needLine':
      return tf('{label}: PSREF cannot search by barcode. Enter the product line (for example LOQ Tower 17IAX10) or its machine type (for example 91AY) beside it.', { label });
    case 'lineNotFound':
      return tf('{label}: PSREF has no product line called "{line}".', { label, line: error.detail });
    case 'barcodeNotInLine':
      return tf('{label}: the barcode is not in that product line on PSREF ({detail}).', { label, detail: error.detail });
    case 'notFound':
      return tf('{label}: PSREF has no model {model}.', { label, model: error.detail });
    case 'network':
      return tf('{label}: PSREF could not be reached. Check the connection and try again.', { label });
    default:
      return tf('{label}: PSREF answered with an error ({detail}).', { label, detail: error.detail });
  }
}

/** One spec value list as stacked lines; empty shows a dash. */
function valueCell(values, extra = {}) {
  return h('td', { dir: 'auto', ...extra },
    values.length ? values.map((value) => h('div', null, value)) : h('span', { class: 'muted' }, '—'));
}

/** The model's picture, name and identifiers above its column. */
function modelCard(spec) {
  return h('div', { class: 'psref-card' },
    spec.picture ? h('img', { class: 'psref-card__img', src: spec.picture, alt: spec.productName, loading: 'lazy' }) : null,
    h('div', { class: 'psref-card__text' },
      h('div', { class: 'psref-card__name' }, spec.productName),
      h('div', { class: 'mono' }, spec.model),
      spec.barcode ? h('div', { class: 'muted mono' }, `${t('Barcode')} ${spec.barcode}`) : null,
      spec.announced ? h('div', { class: 'muted' }, `${t('Announced')} ${spec.announced}`) : null,
      h('a', { href: spec.url, target: '_blank', rel: 'noopener noreferrer' }, t('Open in PSREF'))));
}

/** Tab-separated text of what is on screen, ready to paste into a sheet. */
function specToText(spec) {
  const lines = [`${spec.productName}\t${spec.model}`];
  for (const group of spec.groups) {
    if (group.title) lines.push(group.title);
    for (const row of group.rows) lines.push(`${row.name}\t${row.values.join(', ')}`);
  }
  return lines.join('\n');
}

function comparisonToText(a, b, result, onlyDiff) {
  const lines = [`\t${a.model}\t${b.model}`];
  for (const group of result.groups) {
    const rows = group.rows.filter((row) => !onlyDiff || row.differs);
    if (!rows.length) continue;
    if (group.title) lines.push(group.title);
    for (const row of rows) lines.push(`${row.name}\t${row.a.join(', ')}\t${row.b.join(', ')}`);
  }
  return lines.join('\n');
}

export function createPsref(carried = null) {
  let mode = loadStored(MODE_KEY, isMode, 'find');
  let onlyDiff = false;
  let busy = false;
  let result = null; // { kind: 'find', a } | { kind: 'compare', a, b, comparison }

  const input = (value, placeholder, label, extraClass = '') => h('input', {
    class: `input ${extraClass}`.trim(), type: 'text', value: value || '', placeholder, 'aria-label': label,
    spellcheck: false, autocomplete: 'off', dir: 'auto',
    onKeydown: (event) => { if (event.key === 'Enter') run(); },
  });

  const codeA = input(carried?.codeA, t('Barcode or model code'), t('First code'), 'mono');
  const lineA = input(carried?.lineA, t('Product line (barcodes only)'), t('Product line for the first code'));
  const codeB = input(carried?.codeB, t('Barcode or model code'), t('Second code'), 'mono');
  const lineB = input(carried?.lineB, t('Product line (barcodes only)'), t('Product line for the second code'));

  const rowB = h('div', { class: 'psref-inputs' },
    h('label', { class: 'field' }, h('span', { class: 'field__label' }, t('Compare with')), codeB),
    h('label', { class: 'field' }, h('span', { class: 'field__label' }, t('Product line')), lineB));

  const runButton = h('button', { type: 'button', class: 'btn', onClick: () => run() });
  const errorBox = h('div', { class: 'error-text', role: 'alert' });
  const resultSlot = h('div', { class: 'stack' });

  const modeButtons = new Map();
  const modeSwitch = h('div', { class: 'segmented', role: 'group', 'aria-label': t('What to do') });
  for (const [value, text, iconName] of [['find', 'Find', 'search'], ['compare', 'Find and compare', 'columns']]) {
    const button = h('button', {
      type: 'button',
      'aria-pressed': String(mode === value),
      onClick: () => { setMode(value); saveStored(MODE_KEY, value); },
    }, icon(iconName, 14), t(text));
    modeButtons.set(value, button);
    modeSwitch.append(button);
  }

  function setMode(value) {
    mode = value;
    for (const [key, button] of modeButtons) button.setAttribute('aria-pressed', String(key === value));
    rowB.hidden = value !== 'compare';
    syncButton();
  }

  function syncButton() {
    runButton.disabled = busy;
    runButton.replaceChildren(icon('search', 14),
      busy ? t('Searching PSREF…') : t(mode === 'compare' ? 'Compare' : 'Find'));
  }

  async function run() {
    if (busy) return;
    errorBox.textContent = '';

    const first = { code: codeA.value, line: lineA.value, label: t('First code') };
    const second = { code: codeB.value, line: lineB.value, label: t('Second code') };
    const wanted = mode === 'compare' ? [first, second] : [first];

    // Catch the two mistakes that need no network before making any request.
    for (const entry of wanted) {
      const code = normalizeCode(entry.code);
      if (!code) { errorBox.textContent = describeError(new PsrefError('empty'), entry.label); return; }
      if (isBarcode(code) && !entry.line.trim()) {
        errorBox.textContent = describeError(new PsrefError('needLine', code), entry.label);
        return;
      }
    }

    busy = true;
    syncButton();
    try {
      // One after the other: PSREF is a public site, and two lookups are quick.
      const specs = [];
      for (const entry of wanted) {
        try {
          specs.push(await lookup(entry.code, entry.line));
        } catch (error) {
          throw new Error(describeError(error, entry.label));
        }
      }
      result = specs.length === 2
        ? { kind: 'compare', a: specs[0], b: specs[1], comparison: compareSpecs(specs[0], specs[1]) }
        : { kind: 'find', a: specs[0] };
      render();
    } catch (error) {
      errorBox.textContent = error instanceof Error ? error.message : String(error);
    } finally {
      busy = false;
      syncButton();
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

  function renderFind(spec) {
    const body = h('tbody');
    for (const group of spec.groups) {
      if (group.title) body.append(h('tr', { class: 'psref-table__group' }, h('td', { colSpan: 2 }, group.title)));
      for (const row of group.rows) body.append(h('tr', null, h('th', { scope: 'row', dir: 'auto' }, row.name), valueCell(row.values)));
    }

    return h('section', { class: 'panel' },
      h('div', { class: 'panel__head' },
        modelCard(spec),
        h('button', { type: 'button', class: 'btn btn--ghost btn--sm', onClick: () => copy(specToText(spec)) },
          icon('copy', 14), t('Copy table'))),
      h('div', { class: 'psref-scroll' }, h('table', { class: 'psref-table' }, body)));
  }

  function renderCompare({ a, b, comparison }) {
    const body = h('tbody');
    let shown = 0;
    for (const group of comparison.groups) {
      const rows = group.rows.filter((row) => !onlyDiff || row.differs);
      if (!rows.length) continue;
      if (group.title) body.append(h('tr', { class: 'psref-table__group' }, h('td', { colSpan: 3 }, group.title)));
      for (const row of rows) {
        shown += 1;
        body.append(h('tr', { dataset: { diff: String(row.differs) } },
          h('th', { scope: 'row', dir: 'auto' }, row.name), valueCell(row.a), valueCell(row.b)));
      }
    }
    if (!shown) body.append(h('tr', null, h('td', { colSpan: 3, class: 'muted' }, t('The two models have the same specs.'))));

    const filterButtons = h('div', { class: 'segmented', role: 'group', 'aria-label': t('Rows shown') },
      ...[[false, 'All rows'], [true, 'Differences only']].map(([value, text]) => h('button', {
        type: 'button',
        'aria-pressed': String(onlyDiff === value),
        onClick: () => { onlyDiff = value; render(); },
      }, t(text))));

    return h('section', { class: 'panel' },
      h('div', { class: 'psref-cards' }, modelCard(a), modelCard(b)),
      h('div', { class: 'panel__head psref-compare-head' },
        h('div', null,
          h('h2', { class: 'panel__title' }, comparison.differences === 1
            ? t('1 row differs')
            : tf('{count} rows differ', { count: comparison.differences })),
          h('p', { class: 'panel__hint' }, t('Rows that differ are highlighted.'))),
        h('div', { class: 'row' },
          filterButtons,
          h('button', { type: 'button', class: 'btn btn--ghost btn--sm', onClick: () => copy(comparisonToText(a, b, comparison, onlyDiff)) },
            icon('copy', 14), t('Copy table')))),
      h('div', { class: 'psref-scroll' },
        h('table', { class: 'psref-table psref-table--compare' },
          h('thead', null, h('tr', null,
            h('th', null, ''), h('th', { class: 'mono' }, a.model), h('th', { class: 'mono' }, b.model))),
          body)));
  }

  function render() {
    clear(resultSlot);
    if (!result) return;
    resultSlot.append(result.kind === 'compare' ? renderCompare(result) : renderFind(result.a));
  }

  const clearButton = h('button', {
    type: 'button', class: 'btn btn--danger btn--sm',
    onClick: () => {
      for (const field of [codeA, lineA, codeB, lineB]) field.value = '';
      errorBox.textContent = '';
      result = null;
      render();
    },
  }, icon('trash', 14), t('Clear'));

  const root = h('div', { class: 'stack' },
    h('div', { class: 'row row--between' },
      pageHead('search', t('PSREF'), t('Full Lenovo specs for a barcode or model code, or two of them side by side.')),
      clearButton),

    h('section', { class: 'panel stack' },
      h('div', { class: 'field' }, h('span', { class: 'field__label' }, t('What to do')), modeSwitch),
      h('div', { class: 'psref-inputs' },
        h('label', { class: 'field' }, h('span', { class: 'field__label' }, t('Code')), codeA),
        h('label', { class: 'field' }, h('span', { class: 'field__label' }, t('Product line')), lineA)),
      rowB,
      h('p', { class: 'muted' }, t('A model code such as 83LY00BRIV is found directly. PSREF cannot search by barcode, so a barcode also needs its product line (for example Legion 5 15IRX10) or machine type (for example 83LY). The codes you enter are sent to Lenovo PSREF.')),
      h('div', { class: 'row' }, runButton),
      errorBox),

    resultSlot,
  );

  setMode(mode);
  if (carried?.result) { result = carried.result; onlyDiff = Boolean(carried.onlyDiff); render(); }

  const fields = () => ({ codeA: codeA.value, lineA: lineA.value, codeB: codeB.value, lineB: lineB.value });

  return {
    el: root,
    getState() { return { ...fields(), result, onlyDiff }; },
    // The typed codes cross a reload; the result is quick to fetch again.
    getPortableState() { return fields(); },
    destroy() {},
  };
}
