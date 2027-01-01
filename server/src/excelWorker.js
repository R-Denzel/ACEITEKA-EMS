// Runs in its own thread with a memory and time limit (see excel.js), so no uploaded file can hold up the API.
import { parentPort, workerData } from 'node:worker_threads';
import { Readable } from 'node:stream';
import { inflateRawSync } from 'node:zlib';
import ExcelJS from 'exceljs';

const MAX_UNPACKED = 100 * 1024 * 1024;
class BadFile extends Error {}

// An .xlsx is a ZIP. Unpack each part against one shared allowance first: the sizes written in the file can lie.
function checkUnpackedSize(buf) {
  let end = buf.length - 22;
  while (end >= 0 && buf.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < 0) throw new Error('not a ZIP');
  let at = buf.readUInt32LE(end + 16), left = MAX_UNPACKED;
  for (let i = buf.readUInt16LE(end + 10); i > 0; i--) {
    if (buf.readUInt32LE(at) !== 0x02014b50) throw new Error('damaged ZIP');
    const method = buf.readUInt16LE(at + 10), packed = buf.readUInt32LE(at + 20), local = buf.readUInt32LE(at + 42);
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const data = buf.subarray(start, start + packed);
    try { left -= method === 8 ? inflateRawSync(data, { maxOutputLength: Math.max(1, left) }).length : data.length; } catch (e) {
      if (e.code === 'ERR_BUFFER_TOO_LARGE') left = -1; else throw e;
    }
    if (left < 0) throw new BadFile('This Excel file is too large once opened. Remove unused sheets and rows, or save it as CSV.');
    at += 46 + buf.readUInt16LE(at + 28) + buf.readUInt16LE(at + 30) + buf.readUInt16LE(at + 32);
  }
}

async function open(buffer, unreadable) {
  const workbook = new ExcelJS.Workbook();
  try {
    checkUnpackedSize(buffer);
    await workbook.xlsx.read(Readable.from(buffer));
  } catch (e) { throw e instanceof BadFile ? e : new BadFile(unreadable); }
  return workbook;
}

// The first sheet as rows of text.
async function students(buffer, columns) {
  const wb = await open(buffer, 'We could not read this Excel file. Please use the official template and save it as .xlsx.');
  const ws = wb.worksheets[0];
  if (!ws) throw new BadFile('The Excel file has no sheets.');
  const rows = [];
  ws.eachRow({ includeEmpty: false }, (r) => {
    const vals = [];
    for (let c = 1; c <= columns; c++) {
      let v = r.getCell(c).value;
      if (v instanceof Date) v = v.toISOString().slice(0, 10);
      else if (v && typeof v === 'object') v = v.text ?? v.result ?? '';
      vals.push(v == null ? '' : String(v));
    }
    rows.push(vals);
  });
  return rows;
}

function normalizedName(value) {
  return String(value || '').trim().toLocaleLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function cellText(value) {
  if (value == null) return '';
  if (typeof value === 'object') return String(value.text ?? value.result ?? '').trim();
  return String(value).trim();
}

function paperCount(value) {
  const parsed = Number(cellText(value).replace(/,/g, ''));
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

async function uace(buffer) {
  const workbook = await open(buffer, 'We could not read this Excel file. Please upload the official UACE workbook as .xlsx.');

  const sheets = ['ARTS', 'SCIENCES'].map((name) => workbook.getWorksheet(name));
  if (sheets.some((sheet) => !sheet)) {
    throw new BadFile('The workbook must contain both official ARTS and SCIENCES sheets.');
  }

  const titleText = sheets.flatMap((sheet) => [1, 2].map((row) => sheet.getRow(row).values.map(cellText).join(' '))).join(' ');
  const year = titleText.match(/\b20\d{2}\b/)?.[0];
  if (!year) throw new BadFile('The UACE workbook year could not be identified from its title.');

  const records = new Map();
  for (const sheet of sheets) {
    let schoolColumn = 0;
    for (let rowNumber = 1; rowNumber <= 5 && !schoolColumn; rowNumber++) {
      sheet.getRow(rowNumber).eachCell((cell, column) => {
        if (cellText(cell.value).toUpperCase() === 'SCHOOL NAME') schoolColumn = column;
      });
    }
    if (!schoolColumn) throw new BadFile(`The ${sheet.name} sheet is missing the SCHOOL NAME column.`);

    const subjectsByColumn = new Map();
    for (let column = schoolColumn + 1; column <= sheet.columnCount; column++) {
      const heading = cellText(sheet.getRow(2).getCell(column).value);
      const paperNumber = paperCount(sheet.getRow(3).getCell(column).value);
      const match = heading.match(/^(.+?)\s*\(([^()]+)\)\s*$/);
      if (match && paperNumber !== null && paperNumber > 0) {
        subjectsByColumn.set(column, {
          code: match[2].trim().toUpperCase(),
          name: match[1].trim(),
          paperNumber,
        });
      }
    }

    for (let rowNumber = 4; rowNumber <= sheet.rowCount; rowNumber++) {
      const schoolName = cellText(sheet.getRow(rowNumber).getCell(schoolColumn).value);
      if (!schoolName || schoolName.toUpperCase() === 'SCHOOL NAME') continue;
      const key = normalizedName(schoolName);
      if (!key || key === 'total entries') continue;

      let record = records.get(key);
      if (!record) {
        record = { schoolName, centreName: null, centreNumber: null, totalCandidates: null, district: null, zone: null, subjects: [], warnings: [] };
        records.set(key, record);
      }

      for (const [column, subject] of subjectsByColumn) {
        const count = paperCount(sheet.getRow(rowNumber).getCell(column).value);
        if (count === null) continue;
        let subjectRecord = record.subjects.find((item) => item.code === subject.code);
        if (!subjectRecord) {
          subjectRecord = { code: subject.code, name: subject.name, entries: null, papers: [] };
          record.subjects.push(subjectRecord);
        }
        const existing = subjectRecord.papers.find((paper) => paper.number === subject.paperNumber);
        if (existing && existing.count !== count) {
          record.warnings.push(`Conflicting ${sheet.name} totals for ${subject.code} paper ${subject.paperNumber}; verify against the source form.`);
        } else if (!existing) {
          subjectRecord.papers.push({ number: subject.paperNumber, count });
        }
      }
    }
  }

  const parsed = [...records.values()].filter((record) => record.subjects.some((subject) => subject.papers.some((paper) => paper.count > 0)));
  if (!parsed.length) throw new BadFile('No school entry totals were found in the ARTS or SCIENCES sheets.');
  for (const record of parsed) {
    record.subjects = record.subjects.filter((subject) => subject.papers.some((paper) => paper.count > 0));
    record.subjects.sort((a, b) => a.code.localeCompare(b.code));
    for (const subject of record.subjects) subject.papers.sort((a, b) => a.number - b.number);
  }
  return { formType: 'UACE_GENERAL', year: Number(year), records: parsed };
}

const { kind, file, columns } = workerData;
try {
  parentPort.postMessage({ result: await (kind === 'uace' ? uace : students)(Buffer.from(file), columns) });
} catch (e) {
  if (!(e instanceof BadFile)) throw e;
  parentPort.postMessage({ error: e.message });
}
