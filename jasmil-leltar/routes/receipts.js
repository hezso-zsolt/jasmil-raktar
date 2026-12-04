// Átvétel: egy beérkezett szállítmány ellenőrzése a szállítólevél (import
// CSV) várt mennyiségeivel szemben, vonalkód-beolvasással. A Leltártól
// eltérően csak a szállítmány tételeit tartalmazza, így egy utánrendelt
// termék régi készlete nem jelenik meg hiányként.
const express = require('express');
const multer = require('multer');
const { stringify } = require('csv-stringify/sync');
const db = require('../db/database');
const { parseCsvText, pick, COLS } = require('../lib/productCsv');

const router = express.Router();
const upload = multer({ storage: multer.memoryStorage() });

function getReceipt(id) {
  return db.prepare(`SELECT * FROM receipts WHERE id = ?`).get(id);
}

// Tételek a hozzájuk tartozó elhelyezési adatokkal. "Elhelyezve" = az
// átvétel indítása óta dobozba tett (bevételezett) mennyiség.
function receiptItems(receipt) {
  // Ha az átvétel indításakor egy cikkszám még nem volt a termékek között
  // (pl. az importot csak utána futtatták), most utólag hozzákötjük.
  const unlinked = db.prepare(`SELECT id, sku FROM receipt_items WHERE receipt_id = ? AND product_id IS NULL`).all(receipt.id);
  if (unlinked.length) {
    const find = db.prepare(`SELECT id, ean, name FROM products WHERE sku = ?`);
    const link = db.prepare(`UPDATE receipt_items SET product_id = ?, ean = COALESCE(?, ean), name = COALESCE(?, name) WHERE id = ?`);
    for (const u of unlinked) {
      const p = find.get(u.sku);
      if (p) link.run(p.id, p.ean, p.name, u.id);
    }
  }
  const items = db.prepare(`SELECT * FROM receipt_items WHERE receipt_id = ? ORDER BY sku`).all(receipt.id);
  const placedStmt = db.prepare(
    `SELECT COALESCE(SUM(qty), 0) AS q FROM stock_movements
     WHERE product_id = ? AND operation = 'bevetelezes' AND created_at >= ?`
  );
  // Melyik dobozban van már ebből a termékből (utánrendelésnél ide érdemes
  // tenni az új darabokat is).
  const boxesStmt = db.prepare(
    `SELECT box_id, qty FROM placements WHERE product_id = ? AND qty > 0 ORDER BY qty DESC, box_id`
  );
  return items.map((it) => {
    const placed = it.product_id ? placedStmt.get(it.product_id, receipt.created_at).q : 0;
    const boxes = it.product_id ? boxesStmt.all(it.product_id) : [];
    const base = it.counted_qty || 0;
    return {
      ...it,
      difference: it.counted_qty - it.expected_qty,
      checked: !!it.last_scanned_at,
      placed_since: placed,
      boxes,
      to_place: Math.max(0, base - placed),
    };
  });
}

function summary(receipt, items) {
  const s = {
    lines: items.length,
    expected: 0, counted: 0,
    ok: 0, short: 0, over: 0, unchecked: 0, extra: 0, unknown: 0,
    to_place: 0,
  };
  for (const it of items) {
    s.expected += it.expected_qty;
    s.counted += it.counted_qty;
    if (!it.checked && it.expected_qty > 0) s.unchecked++;
    if (it.difference === 0 && it.checked) s.ok++;
    if (it.difference < 0 && it.checked) s.short++;
    if (it.difference > 0) s.over++;
    if (it.expected_qty === 0) s.extra++;
    if (!it.product_id) s.unknown++;
    s.to_place += it.to_place;
  }
  return s;
}

// Tételsorok létrehozása CSV szövegből.
function buildItemsFromCsv(text) {
  const records = parseCsvText(text);
  const lines = new Map();
  const skipped = [];
  records.forEach((row, idx) => {
    const sku = (pick(row, COLS.sku) || '').toString().trim();
    if (!sku) return skipped.push({ row: idx + 2, reason: 'Hiányzó cikkszám.' });
    const qtyRaw = (pick(row, COLS.qty) || '').toString().replace(/\s/g, '');
    const qty = qtyRaw === '' ? 0 : Number(qtyRaw);
    if (!Number.isInteger(qty) || qty < 0) return skipped.push({ row: idx + 2, sku, reason: `Hibás mennyiség: "${qtyRaw}".` });
    const ean = (pick(row, COLS.ean) || '').toString().trim();
    const name = (pick(row, COLS.name) || '').toString().trim();
    const prev = lines.get(sku);
    if (prev) prev.qty += qty;
    else lines.set(sku, { sku, ean: /^\d+$/.test(ean) ? ean : '', name, qty });
  });
  return { lines: [...lines.values()], skipped };
}

// Lista
router.get('/', (req, res) => {
  const receipts = db.prepare(`SELECT * FROM receipts ORDER BY created_at DESC, id DESC`).all();
  const local = db.prepare(`SELECT datetime(?, 'localtime') AS t`);
  res.json(receipts.map((r) => ({ ...r, created_local: local.get(r.created_at).t, summary: summary(r, receiptItems(r)) })));
});

// Legutóbbi termékimportok (ezekből közvetlenül indítható átvétel)
router.get('/imports', (req, res) => {
  res.json(db.prepare(
    `SELECT id, file_name, rows_total, stock_added, datetime(created_at, 'localtime') AS created_at
     FROM product_imports WHERE content IS NOT NULL ORDER BY id DESC LIMIT 10`
  ).all());
});

// Új átvétel: CSV feltöltéssel (file) vagy egy korábbi importból (import_id)
router.post('/', upload.single('file'), (req, res) => {
  const name = (req.body.name || '').trim();
  let text = null;
  let importId = null;
  if (req.file) {
    text = req.file.buffer.toString('utf8');
  } else if (req.body.import_id) {
    const imp = db.prepare(`SELECT id, content FROM product_imports WHERE id = ?`).get(req.body.import_id);
    if (!imp || !imp.content) return res.status(404).json({ error: 'A kiválasztott import nem található.' });
    text = imp.content;
    importId = imp.id;
  } else {
    return res.status(400).json({ error: 'Tölts fel egy CSV fájlt, vagy válassz egy korábbi importot.' });
  }

  let built;
  try {
    built = buildItemsFromCsv(text);
  } catch (e) {
    return res.status(400).json({ error: 'A fájl nem olvasható be CSV-ként: ' + e.message });
  }
  if (!built.lines.length) return res.status(400).json({ error: 'A fájlban nincs egyetlen érvényes tétel sem.' });

  const findProduct = db.prepare(`SELECT * FROM products WHERE sku = ?`);
  const tx = db.transaction(() => {
    const info = db.prepare(`INSERT INTO receipts (name, import_id) VALUES (?, ?)`)
      .run(name || `Átvétel ${new Date().toLocaleDateString('hu-HU')}`, importId);
    const receiptId = info.lastInsertRowid;
    const ins = db.prepare(
      `INSERT INTO receipt_items (receipt_id, product_id, sku, ean, name, expected_qty) VALUES (?, ?, ?, ?, ?, ?)`
    );
    for (const l of built.lines) {
      const p = findProduct.get(l.sku);
      ins.run(receiptId, p ? p.id : null, l.sku, (p && p.ean) || l.ean || null, (p && p.name) || l.name || l.sku, l.qty);
    }
    return receiptId;
  });
  const id = tx();
  const receipt = getReceipt(id);
  const items = receiptItems(receipt);
  res.status(201).json({ receipt, summary: summary(receipt, items), skipped: built.skipped });
});

router.get('/:id', (req, res) => {
  const receipt = getReceipt(req.params.id);
  if (!receipt) return res.status(404).json({ error: 'Ismeretlen átvétel.' });
  const items = receiptItems(receipt);
  res.json({ receipt, items, summary: summary(receipt, items) });
});

// Export CSV (Excelben megnyitható)
router.get('/:id/export', (req, res) => {
  const receipt = getReceipt(req.params.id);
  if (!receipt) return res.status(404).json({ error: 'Ismeretlen átvétel.' });
  const rows = receiptItems(receipt).map((it) => ({
    cikkszam: it.sku,
    vonalkod: it.ean ? '="' + it.ean + '"' : '',
    nev: it.name || '',
    vart: it.expected_qty,
    beolvasva: it.counted_qty,
    elteres: it.difference,
    elhelyezve: it.placed_since,
    elhelyezesre_var: it.to_place,
    dobozok: it.boxes.map((b) => `${b.box_id} (${b.qty} db)`).join(', '),
  }));
  const csv = stringify(rows, { header: true, delimiter: ';' });
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="atvetel_${receipt.id}.csv"`);
  res.send('\uFEFF' + csv);
});

router.delete('/:id', (req, res) => {
  const info = db.prepare(`DELETE FROM receipts WHERE id = ?`).run(req.params.id);
  if (!info.changes) return res.status(404).json({ error: 'Ismeretlen átvétel.' });
  res.status(204).end();
});

function assertOpen(res, receipt) {
  if (!receipt) { res.status(404).json({ error: 'Ismeretlen átvétel.' }); return false; }
  if (receipt.status !== 'nyitott') { res.status(409).json({ error: 'Az átvétel már le van zárva.' }); return false; }
  return true;
}

function itemView(receipt, itemId) {
  return receiptItems(receipt).find((i) => i.id === Number(itemId));
}

// Beolvasás: +delta (alapból +1)
router.post('/:id/scan', (req, res) => {
  const receipt = getReceipt(req.params.id);
  if (!assertOpen(res, receipt)) return;
  const code = String(req.body.code || '').trim();
  const step = Number.isInteger(req.body.delta) ? req.body.delta : 1;
  if (!code) return res.status(400).json({ error: 'Hiányzó kód.' });

  let item = db.prepare(`SELECT * FROM receipt_items WHERE receipt_id = ? AND (ean = ? OR sku = ?)`).get(receipt.id, code, code);
  let notOnList = false;
  if (!item) {
    const product = db.prepare(`SELECT * FROM products WHERE ean = ? OR sku = ?`).get(code, code);
    if (!product) {
      return res.status(404).json({ error: `A beolvasott "${code}" kódhoz nincs termék, és a szállítólevélen sem szerepel.` });
    }
    item = db.prepare(`SELECT * FROM receipt_items WHERE receipt_id = ? AND product_id = ?`).get(receipt.id, product.id);
    if (!item) {
      // Nem szerepelt a szállítólevélen, de ismert termék: többletként felvesszük.
      const info = db.prepare(
        `INSERT INTO receipt_items (receipt_id, product_id, sku, ean, name, expected_qty) VALUES (?, ?, ?, ?, ?, 0)`
      ).run(receipt.id, product.id, product.sku, product.ean, product.name);
      item = db.prepare(`SELECT * FROM receipt_items WHERE id = ?`).get(info.lastInsertRowid);
      notOnList = true;
    }
  }

  const newCount = Math.max(0, item.counted_qty + step);
  db.transaction(() => {
    db.prepare(`UPDATE receipt_items SET counted_qty = ?, last_scanned_at = datetime('now') WHERE id = ?`).run(newCount, item.id);
    db.prepare(`INSERT INTO receipt_actions (receipt_id, item_id, delta) VALUES (?, ?, ?)`).run(receipt.id, item.id, newCount - item.counted_qty);
  })();
  res.json({ ...itemView(receipt, item.id), not_on_list: notOnList });
});

// Mennyiség közvetlen megadása
router.post('/:id/set', (req, res) => {
  const receipt = getReceipt(req.params.id);
  if (!assertOpen(res, receipt)) return;
  const { item_id, counted_qty } = req.body;
  if (!Number.isInteger(counted_qty) || counted_qty < 0) {
    return res.status(400).json({ error: 'A mennyiségnek nem-negatív egész számnak kell lennie.' });
  }
  const item = db.prepare(`SELECT * FROM receipt_items WHERE id = ? AND receipt_id = ?`).get(item_id, receipt.id);
  if (!item) return res.status(404).json({ error: 'A tétel nem szerepel ebben az átvételben.' });
  db.transaction(() => {
    db.prepare(`INSERT INTO receipt_actions (receipt_id, item_id, delta) VALUES (?, ?, ?)`).run(receipt.id, item.id, counted_qty - item.counted_qty);
    db.prepare(`UPDATE receipt_items SET counted_qty = ?, last_scanned_at = datetime('now') WHERE id = ?`).run(counted_qty, item.id);
  })();
  res.json(itemView(receipt, item.id));
});

// Utolsó művelet visszavonása
router.post('/:id/undo', (req, res) => {
  const receipt = getReceipt(req.params.id);
  if (!assertOpen(res, receipt)) return;
  const last = db.prepare(`SELECT * FROM receipt_actions WHERE receipt_id = ? ORDER BY id DESC LIMIT 1`).get(receipt.id);
  if (!last) return res.status(409).json({ error: 'Nincs visszavonható művelet.' });
  db.transaction(() => {
    db.prepare(`UPDATE receipt_items SET counted_qty = MAX(0, counted_qty - ?) WHERE id = ?`).run(last.delta, last.item_id);
    db.prepare(`DELETE FROM receipt_actions WHERE id = ?`).run(last.id);
  })();
  res.json(itemView(receipt, last.item_id));
});

// Lezárás. correct_stock=true esetén az eltérést (megszámolt − várt)
// rávezeti a termékek elméleti készletére - az import ugyanis a
// szállítólevél szerinti mennyiséget már hozzáadta.
router.post('/:id/close', (req, res) => {
  const receipt = getReceipt(req.params.id);
  if (!assertOpen(res, receipt)) return;
  const correct = req.body && req.body.correct_stock === true;
  const items = receiptItems(receipt);
  const changes = [];
  db.transaction(() => {
    if (correct) {
      const upd = db.prepare(
        `UPDATE products SET theoretical_stock = MAX(0, theoretical_stock + ?), updated_at = datetime('now') WHERE id = ?`
      );
      for (const it of items) {
        if (it.product_id && it.difference !== 0) {
          upd.run(it.difference, it.product_id);
          changes.push({ sku: it.sku, name: it.name, difference: it.difference });
        }
      }
    }
    db.prepare(`UPDATE receipts SET status = 'lezart', closed_at = datetime('now'), stock_corrected = ? WHERE id = ?`)
      .run(correct ? 1 : 0, receipt.id);
  })();
  res.json({ receipt: getReceipt(receipt.id), changes });
});

module.exports = router;
