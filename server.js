// Business Logic + REST API — Aplikasi Ayam Geprek Ratna Barokah
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const { repo, ready, hashPassword, verifyPassword } = require('./db');
const { HttpError } = require('./errors');

const PORT = process.env.PORT || 3000;
const ONGKIR = 5000; // SRS 2.6: ongkir tetap Rp5.000
const LEVEL_SAMBAL = { 1: 'Tidak terlalu pedas', 2: 'Pedas', 3: 'Sangat pedas', 4: 'Extra pedas' };
const STATUS_FLOW = ['Menunggu Pembayaran', 'Diproses', 'Siap Diantar/Diambil', 'Selesai'];
const METODE = ['Cash', 'Transfer', 'E-wallet'];

/* ---------- Token (HMAC, tanpa dependensi tambahan) ---------- */
function loadSecret() {
  if (process.env.JWT_SECRET) return process.env.JWT_SECRET;
  const f = path.join(__dirname, '.secret');
  try { return fs.readFileSync(f, 'utf8'); } catch (_) {
    const s = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(f, s, { mode: 0o600 });
    return s;
  }
}
const SECRET = loadSecret();
const b64 = (b) => Buffer.from(b).toString('base64url');
function signToken(payload, ttlSec = 60 * 60 * 24 * 7) {
  const body = b64(JSON.stringify({ ...payload, exp: Math.floor(Date.now() / 1000) + ttlSec }));
  const sig = crypto.createHmac('sha256', SECRET).update(body).digest('base64url');
  return `${body}.${sig}`;
}
function verifyToken(token) {
  const [body, sig] = String(token || '').split('.');
  if (!body || !sig) return null;
  const expect = crypto.createHmac('sha256', SECRET).update(body).digest('base64url');
  const a = Buffer.from(sig), b = Buffer.from(expect);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, 'base64url').toString());
    return p.exp > Date.now() / 1000 ? p : null;
  } catch (_) { return null; }
}

/* ---------- Helper ---------- */
const bad = (m) => new HttpError(400, m);
const wrap = (fn) => (req, res, next) => { Promise.resolve().then(() => fn(req, res, next)).catch(next); };

function toInt(v, name) {
  const n = Number(v);
  if (!Number.isInteger(n)) throw bad(`${name} harus bilangan bulat`);
  return n;
}
function str(v, name, { required = true, max = 255 } = {}) {
  const s = (v ?? '').toString().trim();
  if (required && !s) throw bad(`${name} wajib diisi`);
  if (s.length > max) throw bad(`${name} maksimal ${max} karakter`);
  return s;
}
const publicUser = (u) => ({
  id_user: u.id_user, nama: u.nama, email: u.email, no_hp: u.no_hp, alamat: u.alamat, role: u.role,
});
const nomorPesanan = (id) => 'BR' + String(id).padStart(4, '0');
const nowIso = () => new Date().toISOString();

/* ---------- Auth middleware ---------- */
async function auth(req, _res, next) {
  try {
    const h = req.headers.authorization || '';
    const p = verifyToken(h.startsWith('Bearer ') ? h.slice(7) : '');
    if (!p) return next(new HttpError(401, 'Silakan login terlebih dahulu'));
    const u = await repo.users.byId(p.sub);
    if (!u) return next(new HttpError(401, 'Akun tidak ditemukan'));
    req.user = u;
    next();
  } catch (e) { next(e); }
}
const adminOnly = (req, _res, next) =>
  req.user.role === 'admin' ? next() : next(new HttpError(403, 'Hanya untuk admin'));
const customerOnly = (req, _res, next) =>
  req.user.role === 'pelanggan' ? next() : next(new HttpError(403, 'Hanya untuk pelanggan'));

/* ---------- Business logic ---------- */
function validasiStok(produk, jumlah = 1) {
  // IF stok > 0 produk dapat dipesan ELSE "Stok Habis"
  if (!produk || produk.stok <= 0) throw bad('Stok Habis');
  if (jumlah > produk.stok) throw bad(`Stok ${produk.nama_produk} hanya tersisa ${produk.stok}`);
}

const produkMap = async () => new Map((await repo.produk.all()).map(p => [p.id_produk, p]));

async function ambilKeranjang(idUser) {
  const [rows, pm] = await Promise.all([repo.keranjang.byUser(idUser), produkMap()]);
  const items = rows.filter(k => pm.has(k.id_produk)).map(k => {
    const p = pm.get(k.id_produk);
    return {
      id_keranjang: k.id_keranjang, id_produk: k.id_produk, jumlah: k.jumlah, level_sambal: k.level_sambal,
      nama_produk: p.nama_produk, harga: p.harga, emoji: p.emoji, stok: p.stok, punya_level: p.punya_level,
      subtotal: p.harga * k.jumlah,
      level_label: p.punya_level ? LEVEL_SAMBAL[k.level_sambal] : null,
    };
  });
  const subtotal = items.reduce((s, i) => s + i.subtotal, 0);
  const ongkir = items.length ? ONGKIR : 0;
  return { items, subtotal, ongkir, total: subtotal + ongkir };
}

function timeline(status, statusBayar) {
  const idx = STATUS_FLOW.indexOf(status);
  return [
    { label: 'Pesanan dibuat', done: true },
    { label: 'Pembayaran diterima', done: statusBayar === 'Berhasil' },
    { label: 'Sedang diproses', done: idx >= 1 },
    { label: 'Siap diantar', done: idx >= 2 },
    { label: 'Selesai', done: idx >= 3 },
  ];
}

async function bentukPesanan(row, { withUser = false, pm = null } = {}) {
  pm = pm || await produkMap();
  const items = (row.items || []).map(d => {
    const p = pm.get(d.id_produk);
    return { ...d, id_produk: p ? d.id_produk : null, punya_level: p ? p.punya_level : 0,
      level_label: p && p.punya_level ? LEVEL_SAMBAL[d.level_sambal] : null };
  });
  const bayar = row.pembayaran;
  const out = {
    id_pesanan: row.id_pesanan,
    nomor: nomorPesanan(row.id_pesanan),
    tanggal_pesan: row.tanggal_pesan,
    alamat_pengiriman: row.alamat_pengiriman,
    subtotal: row.subtotal, ongkir: row.ongkir, total: row.total,
    status: row.status,
    pembayaran: bayar,
    items,
    timeline: timeline(row.status, bayar && bayar.status_pembayaran),
  };
  if (withUser) {
    const u = await repo.users.byId(row.id_user);
    out.pelanggan = u ? { nama: u.nama, no_hp: u.no_hp } : null;
  }
  return out;
}
const bentukBanyak = async (rows, opt = {}) => {
  const pm = await produkMap();
  return Promise.all(rows.map(r => bentukPesanan(r, { ...opt, pm })));
};

async function prosesPemesanan(user, { alamat_pengiriman, metode_pembayaran, bayar_sekarang }) {
  const alamat = str(alamat_pengiriman, 'Alamat pengiriman', { max: 500 });
  if (!METODE.includes(metode_pembayaran)) throw bad('Metode pembayaran harus Cash, Transfer, atau E-wallet');
  // Pembayaran: hanya Transfer/E-wallet yang bisa langsung terkonfirmasi dari aplikasi
  return repo.pesanan.checkout(user, { alamat, metode: metode_pembayaran, bayarSekarang: bayar_sekarang, ongkir: ONGKIR });
}

/* ---------- App ---------- */
const app = express();
app.use(express.json({ limit: '100kb' }));
app.use((req, res, next) => { // CORS sederhana untuk Flutter web / dev
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});
app.use(express.static(path.join(__dirname, 'public')));

const api = express.Router();
app.use('/api', (_req, _res, next) => ready.then(() => next(), next));
app.use('/api', api);

api.get('/health', (_req, res) => res.json({ ok: true }));
api.get('/meta', (_req, res) => res.json({ ongkir: ONGKIR, level_sambal: LEVEL_SAMBAL, metode_pembayaran: METODE, status: STATUS_FLOW }));

/* --- Auth (UC-01, UC-02, UC-13, FR-18) --- */
api.post('/auth/register', wrap(async (req, res) => {
  const b = req.body || {};
  const nama = str(b.nama, 'Nama', { max: 100 });
  const email = str(b.email, 'Email', { max: 150 }).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw bad('Format email tidak valid');
  const password = str(b.password, 'Password', { max: 100 });
  if (password.length < 6) throw bad('Password minimal 6 karakter');
  const no_hp = str(b.no_hp, 'No. HP', { max: 20 });
  const alamat = str(b.alamat, 'Alamat', { required: false, max: 500 });
  const row = await repo.users.create({ nama, email, password: hashPassword(password), no_hp, alamat, role: 'pelanggan' });
  res.status(201).json(publicUser(row));
}));

api.post('/auth/login', wrap(async (req, res) => {
  const { email, password } = req.body || {};
  const u = await repo.users.byEmail(String(email || '').trim().toLowerCase());
  if (!u || !verifyPassword(String(password || ''), u.password)) throw new HttpError(401, 'Login Gagal');
  res.json({ token: signToken({ sub: u.id_user, role: u.role }), user: publicUser(u) });
}));

/* --- Profil --- */
api.get('/profil', auth, (req, res) => res.json(publicUser(req.user)));
api.put('/profil', auth, wrap(async (req, res) => {
  const b = req.body || {};
  const nama = str(b.nama, 'Nama', { max: 100 });
  const no_hp = str(b.no_hp, 'No. HP', { max: 20 });
  const alamat = str(b.alamat, 'Alamat', { required: false, max: 500 });
  res.json(publicUser(await repo.users.update(req.user.id_user, { nama, no_hp, alamat })));
}));

/* --- Produk: baca (UC-03/04/05), CRUD admin (FR-19/20) --- */
api.get('/produk', auth, wrap(async (req, res) => {
  const q = String(req.query.q || '').trim().toLowerCase();
  let rows = await repo.produk.all();
  if (q) rows = rows.filter(p => p.nama_produk.toLowerCase().includes(q) || String(p.deskripsi || '').toLowerCase().includes(q));
  if (req.query.favorit === '1') rows = rows.filter(p => p.favorit === 1);
  if (req.query.kategori) rows = rows.filter(p => p.kategori === String(req.query.kategori));
  rows.sort((a, b) => (b.favorit - a.favorit) || (a.nama_produk < b.nama_produk ? -1 : a.nama_produk > b.nama_produk ? 1 : 0));
  res.json(rows);
}));
api.get('/produk/:id', auth, wrap(async (req, res) => {
  const p = await repo.produk.byId(toInt(req.params.id, 'id'));
  if (!p) throw new HttpError(404, 'Produk tidak ditemukan');
  res.json({ ...p, tersedia: p.stok > 0 });
}));

function bacaProduk(b, parsial = false, lama = {}) {
  const pick = (k, d) => (b[k] !== undefined ? b[k] : (parsial ? lama[k] : d));
  const nama = str(pick('nama_produk'), 'Nama produk', { max: 100 });
  const harga = Number(pick('harga'));
  if (!Number.isFinite(harga) || harga < 0) throw bad('Harga harus angka ≥ 0');
  const stok = Number(pick('stok', 0));
  if (!Number.isInteger(stok) || stok < 0) throw bad('Stok harus bilangan bulat ≥ 0');
  return {
    nama_produk: nama,
    deskripsi: str(pick('deskripsi', ''), 'Deskripsi', { required: false, max: 500 }),
    harga, stok,
    kategori: str(pick('kategori', 'Makanan'), 'Kategori', { max: 50 }),
    emoji: str(pick('emoji', '🍗'), 'Emoji', { required: false, max: 8 }) || '🍗',
    favorit: pick('favorit', 0) ? 1 : 0,
    punya_level: pick('punya_level', 0) ? 1 : 0,
  };
}
api.post('/produk', auth, adminOnly, wrap(async (req, res) => {
  res.status(201).json(await repo.produk.create(bacaProduk(req.body || {})));
}));
api.put('/produk/:id', auth, adminOnly, wrap(async (req, res) => {
  const id = toInt(req.params.id, 'id');
  const lama = await repo.produk.byId(id);
  if (!lama) throw new HttpError(404, 'Produk tidak ditemukan');
  res.json(await repo.produk.update(id, bacaProduk(req.body || {}, true, lama)));
}));
api.patch('/produk/:id/harga-stok', auth, adminOnly, wrap(async (req, res) => {  // FR-20
  const id = toInt(req.params.id, 'id');
  const lama = await repo.produk.byId(id);
  if (!lama) throw new HttpError(404, 'Produk tidak ditemukan');
  const harga = req.body.harga !== undefined ? Number(req.body.harga) : lama.harga;
  const stok = req.body.stok !== undefined ? Number(req.body.stok) : lama.stok;
  if (!Number.isFinite(harga) || harga < 0) throw bad('Harga harus angka ≥ 0');
  if (!Number.isInteger(stok) || stok < 0) throw bad('Stok harus bilangan bulat ≥ 0');
  res.json(await repo.produk.update(id, { harga, stok }));
}));
api.delete('/produk/:id', auth, adminOnly, wrap(async (req, res) => {
  if (!(await repo.produk.remove(toInt(req.params.id, 'id')))) throw new HttpError(404, 'Produk tidak ditemukan');
  res.json({ ok: true });
}));

/* --- Keranjang (UC-06, FR-07..FR-12) --- */
api.get('/keranjang', auth, customerOnly, wrap(async (req, res) => res.json(await ambilKeranjang(req.user.id_user))));
api.post('/keranjang', auth, customerOnly, wrap(async (req, res) => {
  const idProduk = toInt(req.body.id_produk, 'id_produk');
  const jumlah = toInt(req.body.jumlah ?? 1, 'jumlah');
  if (jumlah < 1) throw bad('Jumlah minimal 1');
  const produk = await repo.produk.byId(idProduk);
  if (!produk) throw new HttpError(404, 'Produk tidak ditemukan');
  let level = 1;
  if (produk.punya_level) {
    level = toInt(req.body.level_sambal ?? 1, 'level_sambal');
    if (level < 1 || level > 4) throw bad('Level sambal harus 1–4');
  }
  const ada = await repo.keranjang.find(req.user.id_user, idProduk, level);
  validasiStok(produk, (ada ? ada.jumlah : 0) + jumlah);
  if (ada) await repo.keranjang.update(ada.id_keranjang, { jumlah: ada.jumlah + jumlah });
  else await repo.keranjang.create({ id_user: req.user.id_user, id_produk: idProduk, jumlah, level_sambal: level });
  res.status(201).json(await ambilKeranjang(req.user.id_user));
}));
api.put('/keranjang/:id', auth, customerOnly, wrap(async (req, res) => {
  const id = toInt(req.params.id, 'id');
  const k = await repo.keranjang.byIdForUser(id, req.user.id_user);
  const p = k && await repo.produk.byId(k.id_produk);
  if (!k || !p) throw new HttpError(404, 'Item keranjang tidak ditemukan');
  const row = { ...k, stok: p.stok, nama_produk: p.nama_produk, punya_level: p.punya_level };
  const jumlah = req.body.jumlah !== undefined ? toInt(req.body.jumlah, 'jumlah') : row.jumlah;
  if (jumlah < 1) throw bad('Jumlah minimal 1 (gunakan DELETE untuk menghapus)');
  let level = row.level_sambal;
  if (req.body.level_sambal !== undefined && row.punya_level) {
    level = toInt(req.body.level_sambal, 'level_sambal');
    if (level < 1 || level > 4) throw bad('Level sambal harus 1–4');
  }
  validasiStok(row, jumlah);
  await repo.keranjang.update(id, { jumlah, level_sambal: level });
  res.json(await ambilKeranjang(req.user.id_user));
}));
api.delete('/keranjang/:id', auth, customerOnly, wrap(async (req, res) => {
  if (!(await repo.keranjang.remove(toInt(req.params.id, 'id'), req.user.id_user)))
    throw new HttpError(404, 'Item keranjang tidak ditemukan');
  res.json(await ambilKeranjang(req.user.id_user));
}));

/* --- Pesanan pelanggan (UC-07, UC-08) --- */
api.post('/pesanan', auth, customerOnly, wrap(async (req, res) => {
  const row = await prosesPemesanan(req.user, req.body || {});
  res.status(201).json(await bentukPesanan(row));
}));
api.get('/pesanan', auth, customerOnly, wrap(async (req, res) => {
  res.json(await bentukBanyak(await repo.pesanan.byUser(req.user.id_user)));
}));
api.get('/pesanan/:id', auth, wrap(async (req, res) => {
  const row = await repo.pesanan.byId(toInt(req.params.id, 'id'));
  if (!row || (req.user.role !== 'admin' && row.id_user !== req.user.id_user)) throw new HttpError(404, 'Pesanan tidak ditemukan');
  res.json(await bentukPesanan(row, { withUser: req.user.role === 'admin' }));
}));
api.post('/pesanan/:id/konfirmasi-pembayaran', auth, customerOnly, wrap(async (req, res) => {  // UC-19
  const row = await repo.pesanan.byId(toInt(req.params.id, 'id'));
  if (!row || row.id_user !== req.user.id_user) throw new HttpError(404, 'Pesanan tidak ditemukan');
  const bayar = row.pembayaran;
  if (bayar.status_pembayaran === 'Berhasil') throw bad('Pembayaran sudah dikonfirmasi');
  if (bayar.metode_pembayaran === 'Cash') throw bad('Pembayaran Cash diverifikasi oleh restoran saat pesanan diterima');
  res.json(await bentukPesanan(await repo.pesanan.konfirmasiBayar(row.id_pesanan)));
}));

/* --- Restoran / Admin (FR-21..FR-26) --- */
api.get('/admin/pesanan', auth, adminOnly, wrap(async (req, res) => {
  const st = req.query.status;
  if (st && !STATUS_FLOW.includes(st)) throw bad('Status tidak dikenal');
  res.json(await bentukBanyak(await repo.pesanan.all(st), { withUser: true }));
}));
api.get('/admin/ringkasan', auth, adminOnly, wrap(async (_req, res) => {
  const per = Object.fromEntries(STATUS_FLOW.map(s => [s, 0]));
  const semua = await repo.pesanan.all();
  semua.forEach(r => { per[r.status] = (per[r.status] || 0) + 1; });
  const pendapatan = semua.filter(r => r.status === 'Selesai').reduce((s, r) => s + r.total, 0);
  const [produk, pelanggan] = await Promise.all([repo.produk.all(), repo.users.pelanggan()]);
  res.json({ pesanan_per_status: per, pendapatan_selesai: pendapatan,
    total_produk: produk.length, total_pelanggan: pelanggan.length });
}));
api.post('/admin/pesanan/:id/verifikasi-pembayaran', auth, adminOnly, wrap(async (req, res) => { // FR-23
  const row = await repo.pesanan.byId(toInt(req.params.id, 'id'));
  if (!row) throw new HttpError(404, 'Pesanan tidak ditemukan');
  if (row.pembayaran.status_pembayaran === 'Berhasil') throw bad('Pembayaran sudah berhasil');
  res.json(await bentukPesanan(await repo.pesanan.konfirmasiBayar(row.id_pesanan), { withUser: true }));
}));
api.patch('/admin/pesanan/:id/status', auth, adminOnly, wrap(async (req, res) => { // FR-24..26
  const row = await repo.pesanan.byId(toInt(req.params.id, 'id'));
  if (!row) throw new HttpError(404, 'Pesanan tidak ditemukan');
  const baru = req.body.status;
  const iLama = STATUS_FLOW.indexOf(row.status), iBaru = STATUS_FLOW.indexOf(baru);
  if (iBaru < 0) throw bad('Status tidak dikenal');
  if (iBaru !== iLama + 1) throw bad(`Status harus berurutan: ${row.status} → ${STATUS_FLOW[iLama + 1] || '(sudah final)'}`);
  if (baru === 'Diproses' && row.pembayaran.status_pembayaran !== 'Berhasil')
    throw bad('Pembayaran belum berhasil — status tetap "Menunggu Pembayaran"');
  res.json(await bentukPesanan(await repo.pesanan.setStatus(row.id_pesanan, baru), { withUser: true }));
}));
api.get('/admin/pelanggan', auth, adminOnly, wrap(async (_req, res) => {
  res.json((await repo.users.pelanggan()).map(publicUser));
}));

/* ---------- Error handling ---------- */
api.use((_req, _res, next) => next(new HttpError(404, 'Endpoint tidak ditemukan')));
app.use((err, _req, res, _next) => {
  if (err instanceof SyntaxError && err.status === 400) return res.status(400).json({ error: 'JSON tidak valid' });
  if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
  console.error(err);
  res.status(500).json({ error: 'Terjadi kesalahan pada server' });
});

if (require.main === module) {
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Ayam Geprek Ratna Barokah berjalan di http://localhost:${PORT}`);
    console.log('Akun demo -> admin: admin@geprek.com / admin123 | pelanggan: demo@geprek.com / demo123');
  });
}
module.exports = app;
