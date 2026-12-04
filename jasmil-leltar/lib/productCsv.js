// Közös CSV-beolvasás a termékimporthoz és az átvételhez (ugyanaz a fájl
// mindkettőbe betölthető).
const { parse } = require('csv-parse/sync');

function detectDelimiter(text) {
  const firstLine = text.split(/\r?\n/, 1)[0] || '';
  const semis = (firstLine.match(/;/g) || []).length;
  const commas = (firstLine.match(/,/g) || []).length;
  return semis > commas ? ';' : ',';
}

function parseCsvText(text) {
  return parse(text, {
    columns: true,
    skip_empty_lines: true,
    trim: true,
    delimiter: detectDelimiter(text),
    bom: true,
  });
}

// Oszlop kiválasztása több lehetséges (kis-nagybetű független) fejlécnév közül.
function pick(row, keys) {
  for (const k of Object.keys(row)) {
    if (keys.includes(k.trim().toLowerCase())) return row[k];
  }
  return undefined;
}

const COLS = {
  sku: ['sku', 'cikkszam', 'cikkszám'],
  ean: ['ean', 'vonalkod', 'vonalkód', 'gtin', 'barcode'],
  name: ['name', 'nev', 'név', 'megnevezes', 'megnevezés', 'termeknev', 'terméknév'],
  qty: ['stock', 'keszlet', 'készlet', 'mennyiseg', 'mennyiség'],
};

module.exports = { detectDelimiter, parseCsvText, pick, COLS };
