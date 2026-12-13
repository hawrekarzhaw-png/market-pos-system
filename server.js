const express = require('express');
const sqlite3 = require('sqlite3').verbose();
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const db = new sqlite3.Database(path.join(__dirname, 'market_pos.db'), (err) => {
  if (err) {
    console.error('Database connection failed:', err.message);
    process.exit(1);
  }
});

function runAsync(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.run(sql, params, function (err) {
      if (err) reject(err);
      else resolve(this);
    });
  });
}

function getAsync(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.get(sql, params, (err, row) => {
      if (err) reject(err);
      else resolve(row);
    });
  });
}

function allAsync(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.all(sql, params, (err, rows) => {
      if (err) reject(err);
      else resolve(rows);
    });
  });
}

function offsetDate(days) {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() + days);
  return d.toISOString().slice(0, 10);
}

function evaluateExpiry(expiryDate) {
  if (!expiryDate) {
    return { status: 'none', daysLeft: null, label: 'بێ بەروار' };
  }
  const parts = String(expiryDate).split('-');
  if (parts.length !== 3) {
    return { status: 'none', daysLeft: null, label: expiryDate };
  }
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const exp = new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]));
  exp.setHours(0, 0, 0, 0);
  const daysLeft = Math.round((exp - today) / (1000 * 60 * 60 * 24));

  if (daysLeft < 0) {
    return { status: 'expired', daysLeft, label: `بەسەرچوو (${expiryDate})` };
  }
  if (daysLeft <= 7) {
    return { status: 'soon', daysLeft, label: `نزیک (${daysLeft} ڕۆژ)` };
  }
  return { status: 'ok', daysLeft, label: expiryDate };
}

async function initDatabase() {
  db.serialize(() => {
    db.run(`
      CREATE TABLE IF NOT EXISTS products (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        barcode TEXT UNIQUE NOT NULL,
        name TEXT NOT NULL,
        category TEXT NOT NULL DEFAULT 'گشتی',
        price INTEGER NOT NULL,
        stock INTEGER NOT NULL DEFAULT 0,
        expiry_date TEXT
      )
    `);

    db.run(`
      CREATE TABLE IF NOT EXISTS sales (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        invoice_no TEXT UNIQUE NOT NULL,
        created_at TEXT NOT NULL,
        subtotal INTEGER NOT NULL,
        discount INTEGER NOT NULL DEFAULT 0,
        total INTEGER NOT NULL,
        paid INTEGER NOT NULL,
        change_amount INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'COMPLETED'
      )
    `);

    db.run(`
      CREATE TABLE IF NOT EXISTS sale_items (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        sale_id INTEGER NOT NULL,
        product_id INTEGER NOT NULL,
        product_name TEXT NOT NULL,
        unit_price INTEGER NOT NULL,
        qty INTEGER NOT NULL,
        line_total INTEGER NOT NULL,
        FOREIGN KEY (sale_id) REFERENCES sales(id)
      )
    `);

    db.run(`
      CREATE TABLE IF NOT EXISTS settings (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        market_name TEXT NOT NULL,
        address TEXT NOT NULL,
        phone TEXT NOT NULL,
        footer_note TEXT NOT NULL
      )
    `);
  });

  const existingSettings = await getAsync('SELECT id FROM settings WHERE id = 1');
  if (!existingSettings) {
    await runAsync(
      'INSERT INTO settings (id, market_name, address, phone, footer_note) VALUES (1, ?, ?, ?, ?)',
      ['مارکێتی بەرەکەت', 'سلێمانی - شەقامی سەرەکی', '0770 000 0000', 'سوپاس بۆ سەردانەکەتان!']
    );
  }

  const countRow = await getAsync('SELECT COUNT(*) AS cnt FROM products');
  if (countRow && countRow.cnt === 0) {
    const sampleProducts = [
      ['1001', 'برنجی مەحمود ٥ کگم', 'خۆراک', 11500, 30, offsetDate(180)],
      ['1002', 'ڕۆنی زەیت ١ لیتر', 'خۆراک', 2500, 45, offsetDate(90)],
      ['1003', 'بیبسی قتوو', 'خواردنەوە', 500, 120, offsetDate(60)],
      ['1004', 'ئاوی کانزایی', 'خواردنەوە', 250, 200, offsetDate(120)],
      ['1005', 'ماست ١ کگم', 'شیرەمەنی', 2500, 15, offsetDate(-2)],
      ['1006', 'پەنیر ٤٠٠ گم', 'شیرەمەنی', 3000, 20, offsetDate(4)]
    ];
    for (const item of sampleProducts) {
      await runAsync(
        'INSERT INTO products (barcode, name, category, price, stock, expiry_date) VALUES (?, ?, ?, ?, ?, ?)',
        item
      );
    }
  }
}

app.get('/api/health', (req, res) => {
  res.json({ ok: true, service: 'market-pos-api', timestamp: new Date().toISOString() });
});

app.get('/api/settings', async (req, res) => {
  try {
    const row = await getAsync('SELECT * FROM settings WHERE id = 1');
    res.json(row);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/settings', async (req, res) => {
  try {
    const { market_name, address, phone, footer_note } = req.body;
    await runAsync(
      'UPDATE settings SET market_name = ?, address = ?, phone = ?, footer_note = ? WHERE id = 1',
      [
        String(market_name || 'مارکێت').trim(),
        String(address || '').trim(),
        String(phone || '').trim(),
        String(footer_note || '').trim()
      ]
    );
    const updated = await getAsync('SELECT * FROM settings WHERE id = 1');
    res.json(updated);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/products', async (req, res) => {
  try {
    const q = String(req.query.q || '').trim().toLowerCase();
    const category = String(req.query.category || 'هەمووی').trim();
    const rows = await allAsync('SELECT * FROM products ORDER BY id DESC');

    const enriched = rows
      .map((p) => ({ ...p, expiry_info: evaluateExpiry(p.expiry_date) }))
      .filter((p) => {
        const catOk = category === 'هەمووی' || p.category === category;
        const qOk =
          !q ||
          p.name.toLowerCase().includes(q) ||
          String(p.barcode).toLowerCase().includes(q);
        return catOk && qOk;
      });

    const alerts = enriched
      .filter((p) => p.expiry_info.status === 'expired' || p.expiry_info.status === 'soon')
      .map((p) => ({
        id: p.id,
        name: p.name,
        expiry_date: p.expiry_date,
        status: p.expiry_info.status,
        days_left: p.expiry_info.daysLeft
      }));

    res.json({ products: enriched, alerts });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/products', async (req, res) => {
  try {
    const { barcode, name, category, price, stock, expiry_date } = req.body;
    const cleanBarcode = String(barcode || '').trim();
    const cleanName = String(name || '').trim();
    const cleanCat = String(category || 'گشتی').trim() || 'گشتی';
    const cleanPrice = Number(price);
    const cleanStock = Number(stock ?? 0);
    const cleanExpiry = expiry_date ? String(expiry_date).trim() : null;

    if (!cleanBarcode || !cleanName || Number.isNaN(cleanPrice) || cleanPrice <= 0) {
      return res.status(400).json({ error: 'بارکۆد، ناو و نرخی دروست پێویستن.' });
    }

    const result = await runAsync(
      'INSERT INTO products (barcode, name, category, price, stock, expiry_date) VALUES (?, ?, ?, ?, ?, ?)',
      [cleanBarcode, cleanName, cleanCat, cleanPrice, Math.max(0, cleanStock), cleanExpiry]
    );
    const created = await getAsync('SELECT * FROM products WHERE id = ?', [result.lastID]);
    res.status(201).json({ ...created, expiry_info: evaluateExpiry(created.expiry_date) });
  } catch (err) {
    if (err.message && err.message.includes('UNIQUE')) {
      return res.status(409).json({ error: 'ئەم بارکۆدە پێشتر تۆمار کراوە.' });
    }
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/products/:id', async (req, res) => {
  try {
    const id = Number(req.params.id);
    const { barcode, name, category, price, stock, expiry_date } = req.body;
    const cleanBarcode = String(barcode || '').trim();
    const cleanName = String(name || '').trim();
    const cleanCat = String(category || 'گشتی').trim() || 'گشتی';
    const cleanPrice = Number(price);
    const cleanStock = Number(stock ?? 0);
    const cleanExpiry = expiry_date ? String(expiry_date).trim() : null;

    if (!cleanBarcode || !cleanName || Number.isNaN(cleanPrice) || cleanPrice <= 0) {
      return res.status(400).json({ error: 'زانیارییەکانی کاڵا تەواو نین.' });
    }

    await runAsync(
      'UPDATE products SET barcode = ?, name = ?, category = ?, price = ?, stock = ?, expiry_date = ? WHERE id = ?',
      [cleanBarcode, cleanName, cleanCat, cleanPrice, Math.max(0, cleanStock), cleanExpiry, id]
    );
    const updated = await getAsync('SELECT * FROM products WHERE id = ?', [id]);
    if (!updated) return res.status(404).json({ error: 'کاڵاکە نەدۆزرایەوە.' });
    res.json({ ...updated, expiry_info: evaluateExpiry(updated.expiry_date) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/products/:id', async (req, res) => {
  try {
    const id = Number(req.params.id);
    await runAsync('DELETE FROM products WHERE id = ?', [id]);
    res.json({ deleted: true, id });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/sales', async (req, res) => {
  const { items, discount = 0, paid = 0, allow_expired = false } = req.body;

  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: 'هیچ کاڵایەک لە پسوڵەدا نییە.' });
  }

  try {
    await runAsync('BEGIN TRANSACTION');

    let subtotal = 0;
    const resolvedItems = [];
    const expiredProducts = [];

    for (const reqItem of items) {
      const productId = Number(reqItem.product_id);
      const qty = Number(reqItem.qty);
      if (!productId || qty <= 0) {
        throw new Error('بڕی کاڵا نادروستە.');
      }

      const dbProd = await getAsync('SELECT * FROM products WHERE id = ?', [productId]);
      if (!dbProd) {
        throw new Error(`کاڵای ژمارە ${productId} نەدۆزرایەوە.`);
      }
      if (dbProd.stock < qty) {
        throw new Error(`بڕی کۆگا بۆ "${dbProd.name}" بەش ناکات (بەردەست: ${dbProd.stock}).`);
      }

      const expInfo = evaluateExpiry(dbProd.expiry_date);
      if (expInfo.status === 'expired') {
        expiredProducts.push({ id: dbProd.id, name: dbProd.name, expiry_date: dbProd.expiry_date });
      }

      const lineTotal = dbProd.price * qty;
      subtotal += lineTotal;
      resolvedItems.push({
        product_id: dbProd.id,
        product_name: dbProd.name,
        unit_price: dbProd.price,
        qty,
        line_total: lineTotal
      });
    }

    if (expiredProducts.length > 0 && !allow_expired) {
      await runAsync('ROLLBACK');
      return res.status(409).json({
        requires_expiry_confirmation: true,
        error: 'هەندێک کاڵای ناو پسوڵە بەسەرچوون.',
        expired_products: expiredProducts
      });
    }

    const cleanDiscount = Math.max(0, Number(discount) || 0);
    const total = Math.max(0, subtotal - cleanDiscount);
    const rawPaid = Math.max(0, Number(paid) || 0);
    const finalPaid = rawPaid === 0 ? total : rawPaid;

    if (finalPaid < total) {
      await runAsync('ROLLBACK');
      return res.status(400).json({ error: 'پارەی وەرگیراو کەمترە لە کۆی پسوڵەکە.' });
    }

    const countSale = await getAsync('SELECT COUNT(*) AS cnt FROM sales');
    const invoiceNo = 'INV-' + (1001 + Number(countSale?.cnt || 0));
    const createdAt = new Date().toLocaleString();
    const changeAmount = finalPaid - total;

    const saleInsert = await runAsync(
      `INSERT INTO sales (invoice_no, created_at, subtotal, discount, total, paid, change_amount, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'COMPLETED')`,
      [invoiceNo, createdAt, subtotal, cleanDiscount, total, finalPaid, changeAmount]
    );
    const saleId = saleInsert.lastID;

    for (const item of resolvedItems) {
      await runAsync(
        `INSERT INTO sale_items (sale_id, product_id, product_name, unit_price, qty, line_total)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [saleId, item.product_id, item.product_name, item.unit_price, item.qty, item.line_total]
      );
      await runAsync(
        'UPDATE products SET stock = stock - ? WHERE id = ?',
        [item.qty, item.product_id]
      );
    }

    await runAsync('COMMIT');

    res.status(201).json({
      id: saleId,
      invoice_no: invoiceNo,
      created_at: createdAt,
      items: resolvedItems,
      subtotal,
      discount: cleanDiscount,
      total,
      paid: finalPaid,
      change_amount: changeAmount,
      status: 'COMPLETED'
    });
  } catch (err) {
    try { await runAsync('ROLLBACK'); } catch (_) {}
    res.status(400).json({ error: err.message || 'هەڵە لە تۆمارکردنی فرۆشتن.' });
  }
});

app.get('/api/sales', async (req, res) => {
  try {
    const salesRows = await allAsync('SELECT * FROM sales ORDER BY id DESC');
    const itemsRows = await allAsync('SELECT * FROM sale_items');

    const map = new Map();
    for (const s of salesRows) {
      map.set(s.id, { ...s, items: [] });
    }
    for (const it of itemsRows) {
      if (map.has(it.sale_id)) {
        map.get(it.sale_id).items.push(it);
      }
    }

    const list = Array.from(map.values());
    const revenue = list
      .filter((s) => s.status === 'COMPLETED')
      .reduce((acc, s) => acc + s.total, 0);

    res.json({ sales: list, total_revenue: revenue });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/sales/:id/refund', async (req, res) => {
  const saleId = Number(req.params.id);
  try {
    await runAsync('BEGIN TRANSACTION');
    const sale = await getAsync('SELECT * FROM sales WHERE id = ?', [saleId]);
    if (!sale) {
      await runAsync('ROLLBACK');
      return res.status(404).json({ error: 'پسوڵەکە نەدۆزرایەوە.' });
    }
    if (sale.status === 'REFUNDED') {
      await runAsync('ROLLBACK');
      return res.status(400).json({ error: 'ئەم پسوڵەیە پێشتر گەڕێندراوەتەوە.' });
    }

    const items = await allAsync('SELECT * FROM sale_items WHERE sale_id = ?', [saleId]);
    for (const it of items) {
      await runAsync('UPDATE products SET stock = stock + ? WHERE id = ?', [it.qty, it.product_id]);
    }
    await runAsync("UPDATE sales SET status = 'REFUNDED' WHERE id = ?", [saleId]);
    await runAsync('COMMIT');

    res.json({ ok: true, id: saleId, status: 'REFUNDED' });
  } catch (err) {
    try { await runAsync('ROLLBACK'); } catch (_) {}
    res.status(500).json({ error: err.message });
  }
});
let latestScan = null;

app.post('/api/scan', (req, res) => {
  const code = String(req.body?.barcode || '').trim();
  if (!code) {
    return res.status(400).json({ error: 'بارکۆد بەتاڵە.' });
  }
  latestScan = {
    id: Date.now() + '-' + Math.random().toString(36).slice(2, 7),
    barcode: code,
    at: new Date().toISOString()
  };
  res.json({ ok: true, scan: latestScan });
});

app.get('/api/scan/latest', (req, res) => {
  const afterId = req.query.after || '';
  if (latestScan && latestScan.id !== afterId) {
    return res.json({ scan: latestScan });
  }
  res.json({ scan: null });
});

initDatabase()
  .then(() => {
    app.listen(PORT, () => {
      console.log(`Market POS Server running at http://localhost:${PORT}`);
    });
  })
  .catch((err) => {
    console.error('Startup error:', err);
  });