// Spreadsheet worker client.
//
// The worker bundles SheetJS 0.18.5 together with the Dragon and Price column
// logic, carried over from 2.4.1 byte for byte, and the stock processor that
// was added on top of it. It is started from a Blob (a classic worker, not a
// module) because that is what fixed local file:// use in Chromium back in
// 2.0.2, and that constraint has not changed.

import { SHEET_WORKER_SRC } from '../vendor/sheet-worker-source.js';
import { STOCK_WORKER_SRC } from '../vendor/stock-processor-source.js';

// A third, read-only job: every worksheet back as rows of text, nothing
// written. The PSREF tool uses it to pull codes out of an uploaded file. Item
// codes are read the way the price and stock jobs read them, so a long barcode
// stored as a number comes back whole rather than as 1.99E+11.
const GRID_WORKER_SRC = `
(function () {
  "use strict";
  var api = self.__sheet;
  if (!api) return;
  var base = self.onmessage;
  self.onmessage = function (event) {
    var data = event && event.data;
    if (!data || data.tool !== "grid") { base(event); return; }
    try {
      self.postMessage({ type: "progress", progress: 20, status: "Reading spreadsheet" });
      var workbook = api.readWorkbook(data.buffer);
      var rows = [];
      workbook.SheetNames.forEach(function (name) {
        var sheet = workbook.Sheets[name];
        if (!sheet || !sheet["!ref"]) return;
        var range = api.utils.decode_range(sheet["!ref"]);
        for (var r = range.s.r; r <= range.e.r; r++) {
          var row = [];
          for (var c = range.s.c; c <= range.e.c; c++) {
            row.push(String(api.cellText(sheet[api.utils.encode_cell({ r: r, c: c })], "item") || "").trim());
          }
          rows.push(row);
        }
      });
      self.postMessage({ type: "success", rows: rows });
    } catch (error) {
      self.postMessage({ type: "error", message: error instanceof Error ? error.message : String(error) });
    }
  };
})();
`;

let blobUrl = null;

function workerUrl() {
  if (blobUrl) return blobUrl;
  // Order matters: the stock half wraps the message handler the bundle installs.
  const blob = new Blob([SHEET_WORKER_SRC, STOCK_WORKER_SRC, GRID_WORKER_SRC], { type: 'text/javascript;charset=utf-8' });
  blobUrl = URL.createObjectURL(blob);
  return blobUrl;
}

/**
 * Run one spreadsheet job.
 *
 * `message` is posted to a fresh worker, which is always terminated when the
 * job settles. `onProgress(percent, status)` is optional.
 * Returns the worker's success payload.
 */
export function runSheetJob(message, transfer = [], onProgress) {
  return new Promise((resolve, reject) => {
    let worker;
    try {
      worker = new Worker(workerUrl(), { name: 'asset-sheet-worker' });
    } catch {
      // Some locked-down contexts refuse blob: workers.
      reject(new Error('The spreadsheet worker could not be started in this browser.'));
      return;
    }

    const finish = (fn, value) => {
      worker.terminate();
      fn(value);
    };

    worker.onmessage = (event) => {
      const data = event.data;
      if (data.type === 'progress') {
        onProgress?.(data.progress ?? 0, data.status ?? '');
        return;
      }
      if (data.type === 'error') {
        finish(reject, new Error(data.message || 'The workbook could not be processed.'));
        return;
      }
      if (data.type === 'success') finish(resolve, data);
    };

    worker.onerror = (event) => {
      finish(reject, new Error(event.message || 'The background spreadsheet worker stopped unexpectedly.'));
    };

    try {
      worker.postMessage(message, transfer);
    } catch (error) {
      finish(reject, error instanceof Error ? error : new Error(String(error)));
    }
  });
}

export const XLSX_MIME =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

export const isSpreadsheet = (file) => /\.(xlsx?|csv)$/i.test(file.name);
