// Data Layer: skema SQLite sesuai Class Diagram SRS
// (User, Produk, Keranjang, Pesanan, DetailPesanan, Pembayaran) + seed data awal.
//
// Tiga mode penyimpanan (semua operasi bersifat async):
//  1. Turso   : jika TURSO_DATABASE_URL diisi -> database online libSQL (cocok untuk Vercel/Render).
//  2. MySQL   : jika DB_NAME diisi -> MySQL/MariaDB (database cPanel), memakai DB_HOST/DB_USER/DB_PASSWORD/DB_NAME.
//  3. Lokal   : file SQLite (DB_FILE, bawaan ./geprek.db) -> untuk komputer sendiri / pengujian.
const path = require('path');
const crypto = require('crypto');

const TURSO_URL = process.env.TURSO_DATABASE_URL;
const TURSO_TOKEN = process.env.TURSO_AUTH_TOKEN;
const DB_FILE = process.env.DB_FILE || path.join(__dirname, 'geprek.db');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS user (
  id_user      INTEGER PRIMARY KEY AUTOINCREMENT,
  nama         TEXT NOT NULL,
  email        TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password     TEXT NOT NULL,                       -- hash scrypt "salt:hash"
  no_hp        TEXT NOT NULL DEFAULT '',
  alamat       TEXT NOT NULL DEFAULT '',
  role         TEXT NOT NULL DEFAULT 'pelanggan' CHECK (role IN ('pelanggan','admin'))
);

CREATE TABLE IF NOT EXISTS produk (
  id_produk    INTEGER PRIMARY KEY AUTOINCREMENT,
  nama_produk  TEXT NOT NULL,
  deskripsi    TEXT NOT NULL DEFAULT '',
  harga        REAL NOT NULL CHECK (harga >= 0),
  stok         INTEGER NOT NULL DEFAULT 0 CHECK (stok >= 0),
  kategori     TEXT NOT NULL DEFAULT 'Makanan',
  emoji        TEXT NOT NULL DEFAULT '🍗',
  favorit      INTEGER NOT NULL DEFAULT 0,
  punya_level  INTEGER NOT NULL DEFAULT 1           -- 1 = menu bisa dipilih level sambal
);

CREATE TABLE IF NOT EXISTS keranjang (
  id_keranjang INTEGER PRIMARY KEY AUTOINCREMENT,
  id_user      INTEGER NOT NULL REFERENCES user(id_user) ON DELETE CASCADE,
  id_produk    INTEGER NOT NULL REFERENCES produk(id_produk) ON DELETE CASCADE,
  jumlah       INTEGER NOT NULL CHECK (jumlah > 0),
  level_sambal INTEGER NOT NULL DEFAULT 1 CHECK (level_sambal BETWEEN 1 AND 4)
);

CREATE TABLE IF NOT EXISTS pesanan (
  id_pesanan        INTEGER PRIMARY KEY AUTOINCREMENT,
  id_user           INTEGER NOT NULL REFERENCES user(id_user),
  tanggal_pesan     TEXT NOT NULL,
  alamat_pengiriman TEXT NOT NULL,
  subtotal          REAL NOT NULL,
  ongkir            REAL NOT NULL,
  total             REAL NOT NULL,
  status            TEXT NOT NULL DEFAULT 'Menunggu Pembayaran'
    CHECK (status IN ('Menunggu Pembayaran','Diproses','Siap Diantar/Diambil','Selesai'))
);

CREATE TABLE IF NOT EXISTS detail_pesanan (
  id_detail    INTEGER PRIMARY KEY AUTOINCREMENT,
  id_pesanan   INTEGER NOT NULL REFERENCES pesanan(id_pesanan) ON DELETE CASCADE,
  id_produk    INTEGER REFERENCES produk(id_produk) ON DELETE SET NULL,
  nama_produk  TEXT NOT NULL,                       -- snapshot nama saat dipesan
  jumlah       INTEGER NOT NULL,
  level_sambal INTEGER NOT NULL,
  harga_satuan REAL NOT NULL,
  subtotal     REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS pembayaran (
  id_pembayaran     INTEGER PRIMARY KEY AUTOINCREMENT,
  id_pesanan        INTEGER NOT NULL UNIQUE REFERENCES pesanan(id_pesanan) ON DELETE CASCADE,
  metode_pembayaran TEXT NOT NULL CHECK (metode_pembayaran IN ('Cash','Transfer','E-wallet')),
  jumlah_bayar      REAL NOT NULL,
  status_pembayaran TEXT NOT NULL DEFAULT 'Belum Dibayar' CHECK (status_pembayaran IN ('Belum Dibayar','Berhasil')),
  tanggal_bayar     TEXT
);

CREATE INDEX IF NOT EXISTS idx_keranjang_user ON keranjang(id_user);
CREATE INDEX IF NOT EXISTS idx_pesanan_user ON pesanan(id_user);
CREATE INDEX IF NOT EXISTS idx_pesanan_status ON pesanan(status);
`;

// Argumen: daftar posisional (?, ?) atau satu objek untuk parameter bernama (@nama).
function norm(args) {
  if (args.length === 1 && args[0] && typeof args[0] === 'object' && !Array.isArray(args[0]) && !Buffer.isBuffer(args[0])) return args[0];
  return args;
}

const toArgs = (a) => { const n = norm(a); return Array.isArray(n) ? n : [n]; };

/* ---------- Mode lokal (better-sqlite3 atau node:sqlite) ---------- */
function openLocal(file) {
  let raw;
  if (!process.env.FORCE_NODE_SQLITE) {
    try { const Database = require('better-sqlite3'); raw = new Database(file); } catch (_) { /* jatuh ke node:sqlite */ }
  }
  if (!raw) {
    let DatabaseSync;
    try { ({ DatabaseSync } = require('node:sqlite')); } catch (_) {
      throw new Error('Tidak ada driver SQLite. Jalankan "npm install" (better-sqlite3) atau gunakan Node.js 22.5+.');
    }
    raw = new DatabaseSync(file);
  }
  raw.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');

  // Satu koneksi dipakai bersama: antrikan perintah agar tidak menyusup ke tengah transaksi.
  let lock = Promise.resolve();
  const queue = (f) => { const p = lock.then(f, f); lock = p.catch(() => {}); return p; };

  const mk = (wrap) => ({
    prepare(sql) {
      const st = raw.prepare(sql);
      return {
        get: (...a) => wrap(() => st.get(...toArgs(a))),
        all: (...a) => wrap(() => st.all(...toArgs(a))),
        run: (...a) => wrap(() => {
          const r = st.run(...toArgs(a));
          return { changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) };
        }),
      };
    },
  });
  const direct = mk((f) => Promise.resolve().then(f));   // dipakai di dalam transaksi
  const queued = mk(queue);                              // dipakai di luar transaksi
  return {
    prepare: queued.prepare,
    exec: (sql) => queue(() => raw.exec(sql)),
    transaction: (fn) => queue(async () => {
      raw.exec('BEGIN');
      try { const r = await fn(direct); raw.exec('COMMIT'); return r; }
      catch (e) { try { raw.exec('ROLLBACK'); } catch (_) {} throw e; }
    }),
  };
}

/* ---------- Mode online (Turso / libSQL) ---------- */
function openTurso(url, authToken) {
  const { createClient } = require('@libsql/client/web');
  const client = createClient({ url, authToken });
  const toRow = (rs, row) => {
    const o = {};
    rs.columns.forEach((c, i) => { o[c] = typeof row[i] === 'bigint' ? Number(row[i]) : row[i]; });
    return o;
  };
  const mk = (x) => ({
    prepare(sql) {
      const exec = (a) => x.execute({ sql, args: norm(a) });
      return {
        get: async (...a) => { const rs = await exec(a); return rs.rows[0] ? toRow(rs, rs.rows[0]) : undefined; },
        all: async (...a) => { const rs = await exec(a); return rs.rows.map(r => toRow(rs, r)); },
        run: async (...a) => {
          const rs = await exec(a);
          return { changes: rs.rowsAffected, lastInsertRowid: rs.lastInsertRowid != null ? Number(rs.lastInsertRowid) : 0 };
        },
      };
    },
  });
  const base = mk(client);
  return {
    prepare: base.prepare,
    exec: (sql) => client.executeMultiple(sql),
    transaction: async (fn) => {
      const tx = await client.transaction('write');
      try { const r = await fn(mk(tx)); await tx.commit(); return r; }
      catch (e) { try { await tx.rollback(); } catch (_) {} throw e; }
      finally { tx.close(); }
    },
  };
}

/* ---------- Mode MySQL / MariaDB (database cPanel) ---------- */
const MYSQL_SCHEMA = [
`CREATE TABLE IF NOT EXISTS user (
  id_user  INT AUTO_INCREMENT PRIMARY KEY,
  nama     VARCHAR(100) NOT NULL,
  email    VARCHAR(150) NOT NULL UNIQUE,
  password VARCHAR(255) NOT NULL,
  no_hp    VARCHAR(20)  NOT NULL DEFAULT '',
  alamat   VARCHAR(500) NOT NULL DEFAULT '',
  role     VARCHAR(20)  NOT NULL DEFAULT 'pelanggan',
  CHECK (role IN ('pelanggan','admin'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
`CREATE TABLE IF NOT EXISTS produk (
  id_produk   INT AUTO_INCREMENT PRIMARY KEY,
  nama_produk VARCHAR(100) NOT NULL,
  deskripsi   VARCHAR(500) NOT NULL DEFAULT '',
  harga       DOUBLE NOT NULL,
  stok        INT NOT NULL DEFAULT 0,
  kategori    VARCHAR(50) NOT NULL DEFAULT 'Makanan',
  emoji       VARCHAR(16) NOT NULL DEFAULT '🍗',
  favorit     INT NOT NULL DEFAULT 0,
  punya_level INT NOT NULL DEFAULT 1,
  CHECK (harga >= 0),
  CHECK (stok >= 0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
`CREATE TABLE IF NOT EXISTS keranjang (
  id_keranjang INT AUTO_INCREMENT PRIMARY KEY,
  id_user      INT NOT NULL,
  id_produk    INT NOT NULL,
  jumlah       INT NOT NULL,
  level_sambal INT NOT NULL DEFAULT 1,
  INDEX idx_keranjang_user (id_user),
  FOREIGN KEY (id_user)   REFERENCES user(id_user)     ON DELETE CASCADE,
  FOREIGN KEY (id_produk) REFERENCES produk(id_produk) ON DELETE CASCADE,
  CHECK (jumlah > 0),
  CHECK (level_sambal BETWEEN 1 AND 4)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
`CREATE TABLE IF NOT EXISTS pesanan (
  id_pesanan        INT AUTO_INCREMENT PRIMARY KEY,
  id_user           INT NOT NULL,
  tanggal_pesan     VARCHAR(40)  NOT NULL,
  alamat_pengiriman VARCHAR(500) NOT NULL,
  subtotal          DOUBLE NOT NULL,
  ongkir            DOUBLE NOT NULL,
  total             DOUBLE NOT NULL,
  status            VARCHAR(30) NOT NULL DEFAULT 'Menunggu Pembayaran',
  INDEX idx_pesanan_user (id_user),
  INDEX idx_pesanan_status (status),
  FOREIGN KEY (id_user) REFERENCES user(id_user),
  CHECK (status IN ('Menunggu Pembayaran','Diproses','Siap Diantar/Diambil','Selesai'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
`CREATE TABLE IF NOT EXISTS detail_pesanan (
  id_detail    INT AUTO_INCREMENT PRIMARY KEY,
  id_pesanan   INT NOT NULL,
  id_produk    INT NULL,
  nama_produk  VARCHAR(100) NOT NULL,
  jumlah       INT NOT NULL,
  level_sambal INT NOT NULL,
  harga_satuan DOUBLE NOT NULL,
  subtotal     DOUBLE NOT NULL,
  FOREIGN KEY (id_pesanan) REFERENCES pesanan(id_pesanan) ON DELETE CASCADE,
  FOREIGN KEY (id_produk)  REFERENCES produk(id_produk)   ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
`CREATE TABLE IF NOT EXISTS pembayaran (
  id_pembayaran     INT AUTO_INCREMENT PRIMARY KEY,
  id_pesanan        INT NOT NULL UNIQUE,
  metode_pembayaran VARCHAR(20) NOT NULL,
  jumlah_bayar      DOUBLE NOT NULL,
  status_pembayaran VARCHAR(20) NOT NULL DEFAULT 'Belum Dibayar',
  tanggal_bayar     VARCHAR(40) NULL,
  FOREIGN KEY (id_pesanan) REFERENCES pesanan(id_pesanan) ON DELETE CASCADE,
  CHECK (metode_pembayaran IN ('Cash','Transfer','E-wallet')),
  CHECK (status_pembayaran IN ('Belum Dibayar','Berhasil'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
];

function openMysql() {
  const mysql = require('mysql2/promise');
  const pool = mysql.createPool({
    host: process.env.DB_HOST || 'localhost',
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
    charset: 'utf8mb4',
    waitForConnections: true,
    connectionLimit: Number(process.env.DB_POOL || 5),
    ssl: process.env.DB_SSL === '1' ? { rejectUnauthorized: false } : undefined,
  });
  // MySQL memakai ?, jadi parameter bernama (@nama) diubah menjadi ? berurutan.
  const bind = (sql, args) => {
    const n = norm(args);
    if (Array.isArray(n)) return [sql, n];
    const values = [];
    const text = sql.replace(/@(\w+)/g, (_, k) => { values.push(n[k]); return '?'; });
    return [text, values];
  };
  const mk = (x) => ({
    prepare(sql) {
      const q = async (a) => { const [t, v] = bind(sql, a); const [res] = await x.query(t, v); return res; };
      return {
        get: async (...a) => (await q(a))[0],
        all: async (...a) => q(a),
        run: async (...a) => { const r = await q(a); return { changes: r.affectedRows, lastInsertRowid: r.insertId }; },
      };
    },
  });
  const base = mk(pool);
  return {
    prepare: base.prepare,
    exec: async (sql) => { await pool.query(sql); },
    init: async () => { for (const st of MYSQL_SCHEMA) await pool.query(st); },
    transaction: async (fn) => {
      const conn = await pool.getConnection();
      try {
        await conn.beginTransaction();
        const r = await fn(mk(conn));
        await conn.commit();
        return r;
      } catch (e) { try { await conn.rollback(); } catch (_) {} throw e; }
      finally { conn.release(); }
    },
  };
}

const USE_MYSQL = !TURSO_URL && !!process.env.DB_NAME;
const db = TURSO_URL ? openTurso(TURSO_URL, TURSO_TOKEN) : USE_MYSQL ? openMysql() : openLocal(DB_FILE);
db.mode = TURSO_URL ? 'turso' : USE_MYSQL ? 'mysql' : 'lokal';

function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(pw, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}
function verifyPassword(pw, stored) {
  const [salt, hash] = String(stored).split(':');
  if (!salt || !hash) return false;
  const test = crypto.scryptSync(pw, salt, 64);
  const orig = Buffer.from(hash, 'hex');
  return orig.length === test.length && crypto.timingSafeEqual(orig, test);
}

async function seed() {
  // Di dalam satu transaksi agar dua instance yang menyala bersamaan tidak mengisi data ganda.
  await db.transaction(async (q) => {
    if ((await q.prepare('SELECT COUNT(*) c FROM user').get()).c === 0) {
      const ins = q.prepare('INSERT INTO user (nama,email,password,no_hp,alamat,role) VALUES (?,?,?,?,?,?)');
      await ins.run('Admin Ratna', 'admin@geprek.com', hashPassword('admin123'), '081200000000', 'Bengkulu', 'admin');
      await ins.run('Aidil Ibnu Ahmad', 'demo@geprek.com', hashPassword('demo123'), '081234567890', 'Jl. Contoh No. 1, Bengkulu', 'pelanggan');
    }
    if ((await q.prepare('SELECT COUNT(*) c FROM produk').get()).c === 0) {
      const ins = q.prepare(
        'INSERT INTO produk (nama_produk,deskripsi,harga,stok,kategori,emoji,favorit,punya_level) VALUES (?,?,?,?,?,?,?,?)');
      const rows = [
      ['Ayam Geprek Original', 'Ayam krispi digeprek dengan sambal bawang segar, level pedas bisa dipilih.', 15000, 50, 'Makanan', '🍗', 1, 1],
      ['Es Teh', 'Teh manis dingin yang menyegarkan.', 5000, 100, 'Minuman', '🧋', 1, 0],
      ['Soto', 'Soto ayam hangat dengan kuah kaldu gurih.', 13000, 30, 'Makanan', '🍲', 1, 0],
      ['Nasi Goreng', 'Nasi goreng bumbu rempah dengan telur.', 14000, 30, 'Makanan', '🍛', 1, 0],
      ['Ayam Geprek Keju', 'Ayam geprek dengan lelehan keju mozzarella.', 20000, 25, 'Makanan', '🧀', 0, 1],
      ['Es Jeruk', 'Jeruk peras segar dengan es batu.', 7000, 60, 'Minuman', '🍊', 0, 0],
      ['Nasi Putih', 'Nasi putih pulen.', 4000, 200, 'Makanan', '🍚', 0, 0],
      ['Tahu Tempe Goreng', 'Tahu dan tempe goreng renyah.', 6000, 0, 'Makanan', '🍢', 0, 0],
      ];
      for (const r of rows) await ins.run(...r);
    }
  });
}

// Buat tabel + data awal. Server menunggu db.ready sebelum melayani /api.
db.ready = (async () => { await (db.init ? db.init() : db.exec(SCHEMA)); await seed(); })();
db.ready.catch((e) => console.error('Gagal menyiapkan database:', e));

module.exports = { db, hashPassword, verifyPassword };
