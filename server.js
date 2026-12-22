const express = require('express');
const sqlite3 = require('sqlite3').verbose();
const path = require('path');

const app = express();
const PORT = 3000;

// غيّر كلمة السر هذه قبل رفع الموقع على الإنترنت
const ADMIN_TOKEN = 'admin1234';

app.use(express.json({ limit: '5mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// الاتصال بقاعدة البيانات
const db = new sqlite3.Database('./provider.db', (err) => {
  if (err) console.error('خطأ في قاعدة البيانات:', err.message);
  else console.log('تم الاتصال بقاعدة البيانات بنجاح.');
});

// إنشاء الجداول والإعدادات الافتراضية
db.serialize(() => {
  // جدول طلبات التحويل
  db.run(`
    CREATE TABLE IF NOT EXISTS transfers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_code TEXT UNIQUE NOT NULL,
      sender_name TEXT NOT NULL,
      jawwalpay_phone TEXT NOT NULL,
      amount REAL NOT NULL,
      fee REAL DEFAULT 0,
      net_amount REAL NOT NULL,
      reference_number TEXT NOT NULL,
      target_account TEXT,
      status TEXT DEFAULT 'pending',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // جدول أرقام الرصيد (اللي برفعها المزود)
  db.run(`
    CREATE TABLE IF NOT EXISTS balance_numbers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      label TEXT NOT NULL,
      phone_number TEXT NOT NULL,
      network TEXT DEFAULT 'iBURAQ / جوال بي',
      balance REAL DEFAULT 0,
      is_active INTEGER DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // جدول إعدادات التحكم بالدفع
  db.run(`
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )
  `);

  const defaults = [
    ['payments_enabled', '1'],
    ['min_amount', '10'],
    ['max_amount', '5000'],
    ['fee_percent', '0'],
    ['notice_text', 'يرجى التحويل أولاً إلى أحد الأرقام الفعّالة أدناه ثم إرسال الطلب مع الرقم المرجعي.']
  ];
  const stmt = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
  defaults.forEach(([k, v]) => stmt.run(k, v));
  stmt.finalize();
});

// دوال مساعدة للوصول لقاعدة البيانات
function getSettings() {
  return new Promise((resolve, reject) => {
    db.all('SELECT key, value FROM settings', [], (err, rows) => {
      if (err) return reject(err);
      const obj = {};
      rows.forEach((r) => { obj[r.key] = r.value; });
      resolve({
        payments_enabled: obj.payments_enabled === '1',
        min_amount: Number(obj.min_amount || 1),
        max_amount: Number(obj.max_amount || 10000),
        fee_percent: Number(obj.fee_percent || 0),
        notice_text: obj.notice_text || ''
      });
    });
  });
}

function requireAdmin(req, res, next) {
  if (req.headers['x-admin-token'] !== ADMIN_TOKEN) {
    return res.status(401).json({ error: 'كلمة سر الإدارة غير صحيحة.' });
  }
  next();
}

// =======================
// روابط العميل (Public API)
// =======================

// جلب حالة الدفع والإعدادات والأرقام الفعّالة للعميل
app.get('/api/config', async (req, res) => {
  try {
    const settings = await getSettings();
    db.all(
      'SELECT id, label, phone_number, network, balance FROM balance_numbers WHERE is_active = 1 ORDER BY id DESC',
      [],
      (err, numbers) => {
        if (err) return res.status(500).json({ error: 'خطأ في جلب الأرقام.' });
        res.json({ settings, numbers });
      }
    );
  } catch (err) {
    res.status(500).json({ error: 'خطأ في جلب الإعدادات.' });
  }
});

// إرسال طلب تحويل جديد
app.post('/api/transfers', async (req, res) => {
  try {
    const settings = await getSettings();
    if (!settings.payments_enabled) {
      return res.status(403).json({ error: 'استقبال طلبات الدفع متوقف مؤقتاً من قبل الإدارة.' });
    }

    const { sender_name, jawwalpay_phone, amount, reference_number, target_account } = req.body;
    if (!sender_name || !jawwalpay_phone || !amount || !reference_number) {
      return res.status(400).json({ error: 'الرجاء تعبئة جميع الحقول المطلوبة.' });
    }

    const numericAmount = Number(amount);
    if (Number.isNaN(numericAmount) || numericAmount < settings.min_amount || numericAmount > settings.max_amount) {
      return res.status(400).json({
        error: `المبلغ يجب أن يكون بين ${settings.min_amount} و ${settings.max_amount} شيكل.`
      });
    }

    const fee = Number(((numericAmount * settings.fee_percent) / 100).toFixed(2));
    const netAmount = Number((numericAmount - fee).toFixed(2));
    const orderCode = 'JP-' + Date.now().toString().slice(-6);

    db.run(
      `INSERT INTO transfers (order_code, sender_name, jawwalpay_phone, amount, fee, net_amount, reference_number, target_account)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        orderCode,
        String(sender_name).trim(),
        String(jawwalpay_phone).trim(),
        numericAmount,
        fee,
        netAmount,
        String(reference_number).trim(),
        String(target_account || '').trim()
      ],
      function (err) {
        if (err) return res.status(500).json({ error: 'تعذر حفظ الطلب.' });
        res.status(201).json({
          message: 'تم استلام طلبك بنجاح وهو قيد المراجعة.',
          order_code: orderCode,
          net_amount: netAmount,
          fee
        });
      }
    );
  } catch (err) {
    res.status(500).json({ error: 'حدث خطأ في السيرفر.' });
  }
});

// =======================
// روابط الأدمن (Admin API)
// =======================

// تسجيل دخول التحقق
app.get('/api/admin/dashboard', requireAdmin, async (req, res) => {
  try {
    const settings = await getSettings();
    db.all('SELECT * FROM transfers ORDER BY id DESC', [], (err, transfers) => {
      if (err) return res.status(500).json({ error: 'خطأ في جلب الطلبات.' });
      db.all('SELECT * FROM balance_numbers ORDER BY id DESC', [], (err2, numbers) => {
        if (err2) return res.status(500).json({ error: 'خطأ في جلب الأرقام.' });
        res.json({ settings, transfers, numbers });
      });
    });
  } catch (err) {
    res.status(500).json({ error: 'خطأ في تحميل لوحة التحكم.' });
  }
});

// حفظ إعدادات التحكم بالدفع
app.put('/api/admin/settings', requireAdmin, (req, res) => {
  const { payments_enabled, min_amount, max_amount, fee_percent, notice_text } = req.body;
  const pairs = [
    ['payments_enabled', payments_enabled ? '1' : '0'],
    ['min_amount', String(Number(min_amount) || 1)],
    ['max_amount', String(Number(max_amount) || 10000)],
    ['fee_percent', String(Math.max(0, Number(fee_percent) || 0))],
    ['notice_text', String(notice_text || '').trim()]
  ];

  const stmt = db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)');
  pairs.forEach(([k, v]) => stmt.run(k, v));
  stmt.finalize((err) => {
    if (err) return res.status(500).json({ error: 'تعذر حفظ الإعدادات.' });
    res.json({ message: 'تم تحديث إعدادات الدفع بنجاح.' });
  });
});

// إضافة رقم رصيد واحد
app.post('/api/admin/numbers', requireAdmin, (req, res) => {
  const { label, phone_number, network, balance } = req.body;
  if (!phone_number) return res.status(400).json({ error: 'رقم الحساب/الهاتف مطلوب.' });

  db.run(
    'INSERT INTO balance_numbers (label, phone_number, network, balance) VALUES (?, ?, ?, ?)',
    [
      String(label || 'حساب مزود').trim(),
      String(phone_number).trim(),
      String(network || 'iBURAQ / جوال بي').trim(),
      Number(balance) || 0
    ],
    function (err) {
      if (err) return res.status(500).json({ error: 'تعذر إضافة الرقم.' });
      res.status(201).json({ message: 'تمت إضافة الرقم بنجاح.', id: this.lastID });
    }
  );
});

// رفع قائمة أرقام رصيد دفعة واحدة (Bulk Upload)
// الصيغة لكل سطر: رقم,رصيد,اسم_الحساب,الشبكة
app.post('/api/admin/numbers/bulk', requireAdmin, (req, res) => {
  const { raw_text } = req.body;
  if (!raw_text || !String(raw_text).trim()) {
    return res.status(400).json({ error: 'أدخل قائمة الأرقام أولاً.' });
  }

  const lines = String(raw_text)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const stmt = db.prepare(
    'INSERT INTO balance_numbers (phone_number, balance, label, network) VALUES (?, ?, ?, ?)'
  );

  let added = 0;
  db.serialize(() => {
    lines.forEach((line) => {
      const parts = line.split(/[,;\t]/).map((p) => p.trim());
      const phone = parts[0];
      if (!phone) return;
      const balance = Number(parts[1]) || 0;
      const label = parts[2] || 'رقم رصيد';
      const network = parts[3] || 'iBURAQ / جوال بي';
      stmt.run(phone, balance, label, network);
      added++;
    });

    stmt.finalize((err) => {
      if (err) return res.status(500).json({ error: 'حدث خطأ أثناء رفع الأرقام.' });
      res.status(201).json({ message: `تم رفع ${added} رقم رصيد بنجاح.`, count: added });
    });
  });
});

// تحديث رصيد أو تفعيل/إيقاف رقم
app.patch('/api/admin/numbers/:id', requireAdmin, (req, res) => {
  const { is_active, balance } = req.body;
  db.run(
    'UPDATE balance_numbers SET is_active = COALESCE(?, is_active), balance = COALESCE(?, balance) WHERE id = ?',
    [
      typeof is_active === 'boolean' ? (is_active ? 1 : 0) : null,
      typeof balance !== 'undefined' && balance !== '' ? Number(balance) : null,
      req.params.id
    ],
    function (err) {
      if (err) return res.status(500).json({ error: 'فشل التحديث.' });
      res.json({ message: 'تم تحديث الرقم.' });
    }
  );
});

// حذف رقم رصيد
app.delete('/api/admin/numbers/:id', requireAdmin, (req, res) => {
  db.run('DELETE FROM balance_numbers WHERE id = ?', [req.params.id], function (err) {
    if (err) return res.status(500).json({ error: 'فشل الحذف.' });
    res.json({ message: 'تم حذف الرقم.' });
  });
});

// تحديث حالة طلب تحويل
app.patch('/api/admin/transfers/:id', requireAdmin, (req, res) => {
  const { status } = req.body;
  if (!['pending', 'completed', 'rejected'].includes(status)) {
    return res.status(400).json({ error: 'حالة غير صالحة.' });
  }
  db.run('UPDATE transfers SET status = ? WHERE id = ?', [status, req.params.id], function (err) {
    if (err) return res.status(500).json({ error: 'فشل تحديث الطلب.' });
    res.json({ message: 'تم تحديث حالة الطلب.' });
  });
});

app.listen(PORT, () => {
  console.log(`واجهة العميل: http://localhost:${PORT}`);
  console.log(`لوحة التحكم (الأدمن): http://localhost:${PORT}/admin.html`);
});
