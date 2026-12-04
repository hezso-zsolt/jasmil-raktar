const express = require('express');
const multer = require('multer');
const { stringify } = require('csv-stringify/sync');
const crypto = require('crypto');
const db = require('../db/database');

const router = express.Router();
const upload = multer({ storage: multer.memoryStorage() });

const { parseCsvText } = require('../lib/productCsv');

// Termékadatok importja Excel/CSV-ből (27. pont)
// Elvárt oszlopok (kis-nagybetű független, a Shoprenter-export elnevezéseivel is kompatibilis):
// sku/cikkszam, ean/vonalkod, name/nev/megnevezes, category/kategoria, size/meret, color/szin, stock/keszlet,
// suly_g/gramm (vagy suly_kg/suly) - opcionális, a csomagsúly-számításhoz
router.post('/products/import', upload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Nincs feltöltött fájl.' });

  // Ugyanaz a fájl másodszor: a készlet duplán nőne, ezért csak kifejezett
  // megerősítéssel (force=1) engedjük.
  const fileHash = crypto.createHash('sha256').update(req.file.buffer).digest('hex');
  const force = req.body && (req.body.force === '1' || req.body.force === 'true');
  const prev = db.prepare(`SELECT datetime(created_at, 'localtime') AS created_at, file_name FROM product_imports WHERE file_hash = ? ORDER BY id DESC LIMIT 1`).get(fileHash);
  if (prev && !force) {
    return res.status(409).json({
      error: `Ezt a fájlt már importáltad (${prev.created_at}). Újra betöltve a készlet még egyszer hozzáadódna.`,
      duplicate: true,
      previous: prev,
    });
  }

  let records;
  try {
    records = parseCsvText(req.file.buffer.toString('utf8'));
  } catch (e) {
    return res.status(400).json({ error: 'A fájl nem olvasható be CSV-ként: ' + e.message });
  }

  const pick = (row, keys) => {
    for (const k of Object.keys(row)) {
      if (keys.includes(k.trim().toLowerCase())) return row[k];
    }
    return undefined;
  };

  const result = { imported: 0, updated: 0, skipped: [], total: records.length, stockAdded: 0, stockChanges: [] };
  const seenSku = new Set();
  const seenEan = new Set();

  // A készlet (keszlet) MINDIG hozzáadódik a meglévő elméleti készlethez,
  // sosem írja felül - így utánrendelés is biztonságosan importálható.
  // Meglévő terméknél az üres mezők (név, kategória, méret, szín, EAN, súly)
  // nem írják felül a korábbi értéket, így egy utánrendelés-táblázatban elég
  // a cikkszám és a beérkezett mennyiség.
  const insertProduct = db.prepare(
    `INSERT INTO products (sku, ean, name, category, size, color, weight_g, theoretical_stock)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  );
  const updateProduct = db.prepare(
    `UPDATE products SET
       ean = COALESCE(?, ean), name = COALESCE(?, name), category = COALESCE(?, category),
       size = COALESCE(?, size), color = COALESCE(?, color), weight_g = COALESCE(?, weight_g),
       theoretical_stock = MAX(0, theoretical_stock + ?),
       updated_at = datetime('now')
     WHERE id = ?`
  );
  const blankToNull = (v) => (v === undefined || v === null || String(v).trim() === '' ? null : String(v).trim());

  const tx = db.transaction(() => {
    records.forEach((row, idx) => {
      const sku = blankToNull(pick(row, ['sku', 'cikkszam', 'cikkszám']));
      const eanRaw = pick(row, ['ean', 'vonalkod', 'vonalkód', 'gtin', 'barcode']);
      // Az Excel a hosszú vonalkódokat tudományos jelölésre alakítja
      // ("8.60507E+12"), amiből az eredeti szám NEM állítható vissza. Az ilyen
      // értéket eldobjuk, hogy ne írjuk felül vele a helyes EAN-t - a sor
      // többi adata (pl. a súly) ettől még importálódik, és a figyelmeztetés
      // megjelenik az import eredményében.
      let ean = eanRaw ? String(eanRaw).trim() : '';
      let eanWarning = null;
      if (ean && !/^\d+$/.test(ean)) {
        eanWarning = ean;
        ean = '';
      }
      const name = blankToNull(pick(row, ['name', 'nev', 'név', 'megnevezes', 'megnevezés', 'termeknev', 'terméknév']));
      const category = blankToNull(pick(row, ['category', 'kategoria', 'kategória']));
      const size = blankToNull(pick(row, ['size', 'meret', 'méret']));
      const color = blankToNull(pick(row, ['color', 'szin', 'szín']));
      const stockRaw = blankToNull(pick(row, ['stock', 'keszlet', 'készlet', 'mennyiseg', 'mennyiség']));
      const stock = stockRaw === null ? 0 : Number(stockRaw.replace(/\s/g, ''));
      // Súly: grammban vagy kilogrammban is megadható, a fejléc nevétől függően.
      const weightGRaw = pick(row, ['weight_g', 'suly_g', 'súly_g', 'tomeg_g', 'tömeg_g', 'gramm']);
      const weightKgRaw = pick(row, ['weight_kg', 'suly_kg', 'súly_kg', 'tomeg_kg', 'tömeg_kg', 'suly', 'súly', 'tomeg', 'tömeg', 'weight']);
      let weightG = null;
      if (weightGRaw !== undefined && weightGRaw !== null && String(weightGRaw).trim() !== '') {
        const v = parseFloat(String(weightGRaw).replace(',', '.'));
        if (Number.isFinite(v) && v > 0) weightG = v;
      } else if (weightKgRaw !== undefined && weightKgRaw !== null && String(weightKgRaw).trim() !== '') {
        const v = parseFloat(String(weightKgRaw).replace(',', '.'));
        if (Number.isFinite(v) && v > 0) weightG = v * 1000;
      }

      const rowNum = idx + 2; // fejléc + 1-alapú index

      if (!sku) return result.skipped.push({ row: rowNum, reason: 'Hiányzó SKU.' });
      // Negatív szám = korrekció (csökkentés), pl. ha egy elcsúszott
      // elméleti készletet kell lejjebb venni.
      if (!Number.isInteger(stock)) {
        return result.skipped.push({ row: rowNum, sku, reason: `Hibás készlet: "${stockRaw}" (egész szám kell).` });
      }
      if (seenSku.has(sku)) return result.skipped.push({ row: rowNum, sku, reason: 'Duplikált SKU a fájlon belül.' });
      if (ean && seenEan.has(ean)) return result.skipped.push({ row: rowNum, sku, reason: 'Duplikált EAN a fájlon belül.' });

      const existing = db.prepare(`SELECT id, name, theoretical_stock FROM products WHERE sku = ?`).get(sku);
      if (!existing && !name) return result.skipped.push({ row: rowNum, sku, reason: 'Új termékhez a terméknév kötelező.' });
      if (!existing && stock < 0) return result.skipped.push({ row: rowNum, sku, reason: 'Új termék készlete nem lehet negatív.' });
      if (ean) {
        const eanOwner = db.prepare(`SELECT sku FROM products WHERE ean = ? AND sku <> ?`).get(ean, sku);
        if (eanOwner) return result.skipped.push({ row: rowNum, sku, reason: `Ez az EAN (${ean}) már a(z) ${eanOwner.sku} cikkszámú terméké.` });
      }

      seenSku.add(sku);
      if (ean) seenEan.add(ean);

      if (eanWarning) {
        result.eanIgnored = (result.eanIgnored || 0) + 1;
        if (!result.eanIgnoredExample) result.eanIgnoredExample = { sku, value: eanWarning };
      }

      if (existing) {
        updateProduct.run(ean || null, name, category, size, color, weightG, stock, existing.id);
        result.updated++;
        if (stock !== 0) {
          result.stockChanges.push({ sku, name: name || existing.name, added: stock, from: existing.theoretical_stock, to: Math.max(0, existing.theoretical_stock + stock), isNew: false });
        }
      } else {
        insertProduct.run(sku, ean || null, name, category, size, color, weightG, stock);
        result.imported++;
        if (stock > 0) result.stockChanges.push({ sku, name, added: stock, from: 0, to: stock, isNew: true });
      }
      result.stockAdded += stock;
    });
  });

  try {
    tx();
  } catch (e) {
    return res.status(409).json({ error: 'Import közben hiba történt (valószínűleg ütköző EAN): ' + e.message });
  }

  // A fájl tartalmát is eltesszük, hogy az Átvétel nézetben közvetlenül
  // ebből az importból lehessen átvételt indítani.
  if (result.imported || result.updated) {
    const info = db.prepare(`INSERT INTO product_imports (file_hash, file_name, rows_total, stock_added, content) VALUES (?, ?, ?, ?, ?)`)
      .run(fileHash, req.file.originalname || null, result.total, result.stockAdded, req.file.buffer.toString('utf8'));
    result.importId = Number(info.lastInsertRowid);
  }

  res.json(result);
});

// Leltár export: SKU, EAN, termék, elméleti, fizikai, eltérés
router.get('/inventory/:sessionId/export', (req, res) => {
  const session = db.prepare(`SELECT * FROM inventory_sessions WHERE id = ?`).get(req.params.sessionId);
  if (!session) return res.status(404).json({ error: 'Ismeretlen munkamenet.' });

  let items = db
    .prepare(
      `SELECT p.sku, p.ean, p.name, i.theoretical_qty, i.counted_qty, i.checked
       FROM inventory_items i JOIN products p ON p.id = i.product_id
       WHERE i.session_id = ? ORDER BY p.name`
    )
    .all(session.id)
    .map((i) => ({ ...i, difference: i.counted_qty - i.theoretical_qty }));

  const { filter } = req.query;
  if (filter === 'nemellenorzott') items = items.filter((i) => !i.checked);
  if (filter === 'ellenorzott') items = items.filter((i) => i.checked);
  if (filter === 'eltero') items = items.filter((i) => i.difference !== 0);
  if (filter === 'hiany') items = items.filter((i) => i.difference < 0);
  if (filter === 'tobblet') items = items.filter((i) => i.difference > 0);

  const rows = items.map((i) => ({
    sku: i.sku,
    ean: i.ean || '',
    termek: i.name,
    elmeleti_keszlet: i.theoretical_qty,
    fizikai_keszlet: i.counted_qty,
    elteres: i.difference,
    ellenorizve: i.checked ? 'igen' : 'nem',
  }));

  const csv = stringify(rows, { header: true, delimiter: ';' });
  const suffix = filter && filter !== 'all' ? `_${filter}` : '';
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="leltar_${session.id}${suffix}.csv"`);
  res.send('\uFEFF' + csv);
});

// Raktári export: SKU, EAN, termék, készlet, raktári hely, helyenkénti mennyiség
/**
 * Termék export - kifejezetten a súlyadatok feltöltéséhez.
 *
 * A fájl oszlopnevei pontosan megegyeznek azzal, amit a termék import elfogad
 * (cikkszam, nev, ..., suly_g), így a kiexportált fájlt a súly oszlop
 * kitöltése után változtatás nélkül vissza lehet tölteni.
 *
 * A "suly_g" oszlop üresen marad azoknál a termékeknél, ahol még nincs
 * megadva súly - ezeket kell kitölteni. Ahol már van, ott az érték
 * megjelenik, így látszik, mi van már kész.
 *
 * FONTOS: a visszatöltésnél az üresen hagyott súly NEM törli a korábbi
 * értéket (lásd a products/import COALESCE logikáját), tehát részletekben,
 * több körben is fel lehet tölteni a súlyokat.
 */
router.get('/products/export', (req, res) => {
  // FONTOS: az EAN szándékosan NINCS benne ebben az exportban. Az Excel a
  // 13 jegyű vonalkódokat megnyitáskor tudományos jelölésre alakítja
  // ("8.60507E+12"), amiből az eredeti érték nem állítható vissza - egy ilyen
  // fájl visszatöltése tönkretenné a vonalkódokat. Mivel a súlyok kitöltéséhez
  // az EAN-ra nincs szükség, ki sem küldjük. (A termékeket a cikkszám
  // azonosítja, a visszatöltés az alapján párosít.)
  // A készlet sincs benne: az import a készletet HOZZÁADJA a meglévőhöz, így
  // egy készletoszlopos fájl visszatöltése megduplázná a készletet.
  const rows = db
    .prepare(`SELECT sku, name, category, size, color, weight_g FROM products ORDER BY name`)
    .all()
    .map((p) => ({
      cikkszam: p.sku,
      nev: p.name,
      kategoria: p.category || '',
      meret: p.size || '',
      szin: p.color || '',
      suly_g: p.weight_g === null || p.weight_g === undefined ? '' : p.weight_g,
    }));

  const csv = stringify(rows, { header: true, delimiter: ';' });
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="termekek_sulyokhoz.csv"');
  res.send('\uFEFF' + csv);
});

router.get('/warehouse/export', (req, res) => {
  const rows = db
    .prepare(
      `SELECT p.sku, p.ean, p.name, pl.box_id, pl.qty
       FROM placements pl JOIN products p ON p.id = pl.product_id
       WHERE pl.qty > 0 ORDER BY p.name, pl.box_id`
    )
    .all()
    .map((r) => ({
      sku: r.sku,
      ean: r.ean || '',
      termek: r.name,
      raktari_hely: r.box_id,
      mennyiseg: r.qty,
    }));

  const csv = stringify(rows, { header: true, delimiter: ';' });
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="raktari_elhelyezes.csv"');
  res.send('\uFEFF' + csv);
});

// Doboz export: azonosító, méret, kapacitás, tartalom, kihasználtság
router.get('/boxes/export', (req, res) => {
  const boxes = db.prepare(`SELECT * FROM boxes ORDER BY id`).all();
  const rows = boxes.map((b) => {
    const used = db
      .prepare(`SELECT COALESCE(SUM(qty),0) AS total FROM placements WHERE box_id = ?`)
      .get(b.id).total;
    return {
      doboz_id: b.id,
      megnevezes: b.label || '',
      meret_mm: [b.width_mm, b.height_mm, b.depth_mm].filter(Boolean).join('x'),
      terfogat_l: b.volume_l || '',
      foglalt_darab: used,
    };
  });
  const csv = stringify(rows, { header: true, delimiter: ';' });
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="dobozok.csv"');
  res.send('\uFEFF' + csv);
});

module.exports = router;
