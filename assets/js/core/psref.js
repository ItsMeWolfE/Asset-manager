// Lenovo PSREF lookups for the PSREF tool.
//
// PSREF's public JSON API answers cross-origin requests, so the browser talks to
// it directly; nothing passes through a server of ours. Two endpoints are used:
//
//   SearchShowAll - the site's search, in its "Model Configurations" mode,
//                   which also matches barcodes and returns the model code.
//   SpecData      - the full specification of one model, grouped as on the site.

const BASE = 'https://psref.lenovo.com';
const BARCODE_COLUMN = 'EAN / UPC / JAN';

/** A lookup that failed for a reason the person can act on. */
export class PsrefError extends Error {
  constructor(kind, detail = '') {
    super(`${kind}${detail ? `: ${detail}` : ''}`);
    this.kind = kind;
    this.detail = detail;
  }
}

/** Codes are compared without case or spaces, as PSREF prints them. */
export function normalizeCode(value) {
  return String(value ?? '').trim().toUpperCase().replace(/\s+/g, '');
}

/** Lenovo barcodes are all digits; model codes never are. */
export function isBarcode(code) {
  return /^\d{8,14}$/.test(code);
}

async function getJSON(path) {
  let response;
  try {
    response = await fetch(`${BASE}${path}`, { cache: 'no-store' });
  } catch (error) {
    throw new PsrefError('network', error instanceof Error ? error.message : String(error));
  }
  if (!response.ok) throw new PsrefError('http', String(response.status));

  // PSREF prefixes some responses with a byte-order mark, which JSON.parse rejects.
  const text = (await response.text()).replace(/^\uFEFF/, '');
  try {
    return JSON.parse(text);
  } catch {
    throw new PsrefError('http', 'not JSON');
  }
}

/**
 * The model code (MTM) for a barcode. PSREF's ordinary search does not index
 * barcodes; its "Model Configurations" search (search_rule 1) does, and lists
 * each matching model with its barcode beside it.
 */
export async function modelForBarcode(barcode) {
  const query = new URLSearchParams({ searchtext: barcode, search_rule: '1', keyword_highlighting: '0' });
  const json = await getJSON(`/api/search/DefinitionFilterAndSearch/SearchShowAll?${query}`);
  const data = json?.data || {};
  const products = [...(data.alive?.product_array || []), ...(data.withdrawn?.product_array || [])];

  for (const product of products) {
    for (const fields of product?.product_info?.ph || []) {
      const value = (name) => (fields.find((field) => field.field === name)?.value ?? '');
      if (String(value(BARCODE_COLUMN)).split(/[\s,;/]+/).includes(barcode) && value('Model')) {
        return normalizeCode(value('Model'));
      }
    }
  }
  throw new PsrefError('barcodeNotFound', barcode);
}

/** PSREF values may hold markup (links, line breaks); the tool shows plain text. */
export function plainText(html) {
  const source = String(html ?? '');
  if (!/[<&]/.test(source)) return source.trim();

  if (typeof DOMParser !== 'undefined') {
    const doc = new DOMParser().parseFromString(
      source.replace(/<br\s*\/?>/gi, '\n'), 'text/html');
    return (doc.body.textContent || '').trim();
  }

  // Only reached outside a browser (tests): tags out, the common entities back.
  return source
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&reg;/g, '®')
    .replace(/&trade;/g, '™')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#(\d+);/g, (match, code) => String.fromCharCode(Number(code)))
    .trim();
}

/** Turn a SpecData response into the shape the tool renders. */
export function parseSpec(json, model) {
  const data = json?.data;
  const items = Array.isArray(data?.SpecData) ? data.SpecData : [];
  if (!items.length) throw new PsrefError('notFound', model);

  const groups = [];
  for (const item of items) {
    // A group's heading is carried by its first item only.
    if (item.title || !groups.length) groups.push({ title: plainText(item.title || ''), rows: [] });
    const contents = Array.isArray(item.content) ? item.content : [item.content];
    groups[groups.length - 1].rows.push({
      name: plainText(item.name),
      values: contents.map(plainText).filter(Boolean),
    });
  }

  const info = Object.fromEntries((Array.isArray(data.ModelGroupTable) ? data.ModelGroupTable : [])
    .map((entry) => [entry.k, plainText(entry.v)]));

  return {
    model: normalizeCode(info.Model || model),
    productName: data.ProductName || '',
    productKey: data.ProductKey || '',
    url: data.ModelURL || `${BASE}/Search?kw=${encodeURIComponent(model)}`,
    picture: data.ProductPicturePath || '',
    barcode: info[BARCODE_COLUMN] || '',
    announced: info['Announce Date'] || '',
    groups,
  };
}

export async function getSpec(model) {
  const json = await getJSON(`/api/model/Info/SpecData?model_code=${encodeURIComponent(model)}&show_hyphen=false`);
  return parseSpec(json, model);
}

// ---------------------------------------------------------------------------
// Lists: many codes at once, pasted or read from a spreadsheet
// ---------------------------------------------------------------------------

const BIDI = /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/** A Lenovo model code (MTM): letters and digits mixed, eight to twelve long. */
export function isModelCode(code) {
  return /^(?=.*[A-Z])(?=.*\d)[0-9A-Z]{8,12}$/.test(code);
}

/**
 * Pull the codes out of a pasted or uploaded table: at most one per row - a
 * barcode or a model code, wherever it sits in the row, as a whole cell or as
 * the first word of one - so names, prices and headings around it are ignored.
 * Repeated codes are kept once.
 */
export function codesFromGrid(grid) {
  const found = [];
  for (const row of grid || []) {
    const cells = (Array.isArray(row) ? row : [row])
      .map((cell) => String(cell ?? '').replace(BIDI, '').trim())
      .filter(Boolean);

    let code = '';
    for (const cell of cells) {
      for (const piece of [cell, cell.split(/\s+/)[0]]) {
        const candidate = normalizeCode(piece);
        if (isBarcode(candidate) || isModelCode(candidate)) { code = candidate; break; }
      }
      if (code) break;
    }
    if (code && !found.includes(code)) found.push(code);
  }
  return found;
}

/** Full specs for a model code or a barcode. */
export async function lookup(rawCode) {
  const code = normalizeCode(rawCode);
  if (!code) throw new PsrefError('empty');
  const model = isBarcode(code) ? await modelForBarcode(code) : code;
  const spec = await getSpec(model);
  return { ...spec, query: code };
}

/**
 * Line any number of specs up row by row. Rows are matched by group and name;
 * a row only some models have shows nothing for the others. A row differs when
 * any two models disagree on it.
 */
export function compareMany(specs) {
  const key = (group, row) => `${group.title}\u0000${row.name}`;
  const lookups = specs.map((spec) => {
    const map = new Map();
    for (const group of spec.groups) for (const row of group.rows) map.set(key(group, row), row.values);
    return map;
  });

  const groups = [];
  const seen = new Set();
  for (const spec of specs) {
    for (const group of spec.groups) {
      let target = groups.find((entry) => entry.title === group.title);
      if (!target) { target = { title: group.title, rows: [] }; groups.push(target); }
      for (const row of group.rows) {
        const id = key(group, row);
        if (seen.has(id)) continue;
        seen.add(id);
        const cells = lookups.map((map) => map.get(id) || []);
        const first = cells[0].join('\n');
        target.rows.push({ name: row.name, cells, differs: cells.some((cell) => cell.join('\n') !== first) });
      }
    }
  }

  return { groups, differences: groups.reduce((sum, group) => sum + group.rows.filter((row) => row.differs).length, 0) };
}
