// Lenovo PSREF lookups for the PSREF tool.
//
// PSREF's public JSON API answers cross-origin requests, so the browser talks to
// it directly; nothing passes through a server of ours. Three endpoints are used:
//
//   Suggest   - the site's own search box. Finds a model code (MTM), a machine
//               type or a product line, and returns the product key for it.
//               It does not index barcodes.
//   ShowModel - one product line's model table, one row per model, including
//               the barcode column. The only place a barcode can be matched.
//   SpecData  - the full specification of one model, grouped as on the site.

const BASE = 'https://psref.lenovo.com';
const PAGE_SIZE = 200;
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

async function suggest(keyword) {
  const json = await getJSON(`/api/search/DefinitionFilterAndSearch/Suggest?kw=${encodeURIComponent(keyword)}`);
  return Array.isArray(json?.data) ? json.data : [];
}

/** The product key for a product line name or machine type, e.g. "LOQ Tower 17IAX10" or "91AY". */
export async function findProductKey(line) {
  const hits = await suggest(line.trim());
  const hit = hits.find((entry) => entry.ProductKey);
  if (!hit) throw new PsrefError('lineNotFound', line);
  return { key: hit.ProductKey, name: hit.ProductName || hit.ProductKey };
}

/** Every model in one product line, as objects keyed by the table's column names. */
export async function productModels(productKey) {
  const models = [];
  let columns = null;

  for (let page = 1; page < 50; page += 1) {
    const query = new URLSearchParams({
      pageindex: String(page),
      pagesize: String(PAGE_SIZE),
      product_key: productKey,
      filter: '[]',
      search: '',
      search_rule: '1',
      orderby: '',
      In_positive_or_reverse_order: '0',
      filter_option: '',
      mt: '',
      vertical: 'true',
    });
    const json = await getJSON(`/api/search/DefinitionFilterAndSearch/ShowModel?${query}`);
    const data = json?.data;
    if (!data) break;

    // Only the first page is guaranteed to carry the column names.
    if (Array.isArray(data.cols) && data.cols.length) columns = data.cols;
    const rows = Array.isArray(data.rows) ? data.rows : [];
    if (!columns) break;

    for (const row of rows) {
      models.push(Object.fromEntries(columns.map((name, index) => [name, row[index]])));
    }
    if (!rows.length || models.length >= Number(data.total || 0)) break;
  }

  return models;
}

/** The model code (MTM) whose barcode column holds `barcode`, inside one product line. */
export async function findModelByBarcode(barcode, line) {
  const product = await findProductKey(line);
  const models = await productModels(product.key);

  const match = models.find((model) => String(model[BARCODE_COLUMN] ?? '')
    .split(/[\s,;/]+/)
    .includes(barcode));

  if (!match) throw new PsrefError('barcodeNotInLine', `${barcode} / ${product.name}`);
  return normalizeCode(match.Model);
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

/**
 * Full specs for a model code, or for a barcode together with its product line.
 * A barcode without a line cannot be found: PSREF's search does not index them.
 */
export async function lookup(rawCode, rawLine = '') {
  const code = normalizeCode(rawCode);
  if (!code) throw new PsrefError('empty');

  let model = code;
  if (isBarcode(code)) {
    const line = String(rawLine ?? '').trim();
    if (!line) throw new PsrefError('needLine', code);
    model = await findModelByBarcode(code, line);
  }

  const spec = await getSpec(model);
  return { ...spec, query: code };
}

/**
 * Line two specs up row by row. Rows are matched by group and name; a row only
 * one model has is kept, with nothing on the other side.
 */
export function compareSpecs(a, b) {
  const key = (group, row) => `${group.title}\u0000${row.name}`;
  const valuesOf = (spec) => {
    const map = new Map();
    for (const group of spec.groups) for (const row of group.rows) map.set(key(group, row), row.values);
    return map;
  };
  const aValues = valuesOf(a);
  const bValues = valuesOf(b);

  const groups = [];
  const seen = new Set();
  const place = (spec) => {
    for (const group of spec.groups) {
      let target = groups.find((entry) => entry.title === group.title);
      if (!target) { target = { title: group.title, rows: [] }; groups.push(target); }
      for (const row of group.rows) {
        const id = key(group, row);
        if (seen.has(id)) continue;
        seen.add(id);
        const left = aValues.get(id) || [];
        const right = bValues.get(id) || [];
        target.rows.push({
          name: row.name,
          a: left,
          b: right,
          differs: left.join('\n') !== right.join('\n'),
        });
      }
    }
  };
  place(a);
  place(b);

  return { groups, differences: groups.reduce((sum, group) => sum + group.rows.filter((row) => row.differs).length, 0) };
}
