import { Worker } from 'node:worker_threads';
import { HttpError } from './middleware.js';

const TIME_LIMIT = 20_000, MAX_AT_ONCE = 2;
const TOO_BIG = 'This Excel file is too large or complex to open. Remove unused sheets and rows, or save it as CSV.';
let running = 0;
const waiting = [];

/** Reads an uploaded workbook in a separate thread, so the API keeps answering whatever the file contains. */
export async function parseExcel(kind, buffer, columns) {
  if (running >= MAX_AT_ONCE) await new Promise((resolve) => { waiting.push(resolve); });
  else running++;
  let worker, timer;
  try {
    return await new Promise((resolve, reject) => {
      worker = new Worker(new URL('./excelWorker.js', import.meta.url), { workerData: { kind, file: buffer, columns }, resourceLimits: { maxOldGenerationSizeMb: 512 } });
      timer = setTimeout(() => reject(new HttpError(400, TOO_BIG)), TIME_LIMIT);
      worker.once('message', ({ result, error }) => (error ? reject(new HttpError(400, error)) : resolve(result)));
      worker.once('error', (e) => reject(e.code === 'ERR_WORKER_OUT_OF_MEMORY' ? new HttpError(400, TOO_BIG) : e));
      worker.once('exit', () => reject(new Error('The Excel reader stopped unexpectedly.')));
    });
  } finally {
    clearTimeout(timer);
    await worker?.terminate();
    // Hand the place straight to the next upload, if one is waiting.
    const next = waiting.shift();
    if (next) next(); else running--;
  }
}
