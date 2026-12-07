// Data Layer — Firebase Firestore (firebase-admin).
// Koleksi: user, produk, keranjang, pesanan (berisi items + pembayaran), counters, meta.
// ID bilangan bulat dibuat dengan penghitung (counters) di dalam transaksi supaya API tetap sama.
const crypto = require('crypto');
const { HttpError } = require('./errors');

function openFirestore() {
  // FIRESTORE_FAKE=1 -> Firestore tiruan di memori (untuk npm test, tanpa akun Firebase).
  if (process.env.FIRESTORE_FAKE === '1') return require('./test/fake-firestore').createFake();

  const { initializeApp, cert, applicationDefault, getApps } = require('firebase-admin/app');
  const { getFirestore } = require('firebase-admin/firestore');
  if (!getApps().length) {
    const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
    let credential;
    if (raw) {
      // Boleh berisi JSON kunci layanan langsung, atau JSON itu yang di-base64.
      const json = raw.trim().startsWith('{') ? raw : Buffer.from(raw, 'base64').toString('utf8');
      const sa = JSON.parse(json);
      if (sa.private_key) sa.private_key = sa.private_key.replace(/\\n/g, '\n');
      credential = cert(sa);
    } else {
      credential = applicationDefault(); // GOOGLE_APPLICATION_CREDENTIALS (file)
    }
    initializeApp({ credential });
  }
  const fs = getFirestore();
  try { fs.settings({ ignoreUndefinedProperties: true }); } catch (_) { /* sudah diatur */ }
  return fs;
}

const firestore = openFirestore();
const col = (name) => firestore.collection(name);
const ref = (name, id) => col(name).doc(String(id));
const rowOf = (snap) => (snap.exists ? snap.data() : undefined);
const nowIso = () => new Date().toISOString();

// Penghitung ID: harus dibaca sebelum menulis di dalam transaksi.
async function readCounter(tx, name) {
  const s = await tx.get(ref('counters', name));
  return s.exists ? s.data().n : 0;
}
const writeCounter = (tx, name, n) => tx.set(ref('counters', name), { n });

/* ---------- Password ---------- */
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

/* ---------- User ---------- */
const users = {
  async byId(id) { return rowOf(await ref('user', id).get()); },
  async byEmail(email) {
    const q = await col('user').where('email', '==', email).get();
    return q.empty ? undefined : q.docs[0].data();
  },
  create(d) {
    return firestore.runTransaction(async (tx) => {
      const dup = await tx.get(col('user').where('email', '==', d.email));
      const n = await readCounter(tx, 'user');
      if (!dup.empty) throw new HttpError(409, 'Email sudah terdaftar');
      const row = { id_user: n + 1, ...d };
      writeCounter(tx, 'user', n + 1);
      tx.set(ref('user', row.id_user), row);
      return row;
    });
  },
  async update(id, fields) {
    await ref('user', id).update(fields);
    return rowOf(await ref('user', id).get());
  },
  async pelanggan() {
    const q = await col('user').where('role', '==', 'pelanggan').get();
    return q.docs.map(d => d.data()).sort((a, b) => a.id_user - b.id_user);
  },
};

/* ---------- Produk ---------- */
const produk = {
  async all() { return (await col('produk').get()).docs.map(d => d.data()); },
  async byId(id) { return rowOf(await ref('produk', id).get()); },
  create(p) {
    return firestore.runTransaction(async (tx) => {
      const n = await readCounter(tx, 'produk');
      const row = { id_produk: n + 1, ...p };
      writeCounter(tx, 'produk', n + 1);
      tx.set(ref('produk', row.id_produk), row);
      return row;
    });
  },
  async update(id, p) {
    await ref('produk', id).update(p);
    return rowOf(await ref('produk', id).get());
  },
  async remove(id) {
    const s = await ref('produk', id).get();
    if (!s.exists) return false;
    // Hapus juga isi keranjang yang memuat produk ini (setara ON DELETE CASCADE).
    const k = await col('keranjang').where('id_produk', '==', Number(id)).get();
    const b = firestore.batch();
    k.docs.forEach(d => b.delete(d.ref));
    b.delete(ref('produk', id));
    await b.commit();
    return true;
  },
};

/* ---------- Keranjang ---------- */
const keranjang = {
  async byUser(idUser) {
    const q = await col('keranjang').where('id_user', '==', idUser).get();
    return q.docs.map(d => d.data()).sort((a, b) => a.id_keranjang - b.id_keranjang);
  },
  async byIdForUser(id, idUser) {
    const r = rowOf(await ref('keranjang', id).get());
    return r && r.id_user === idUser ? r : undefined;
  },
  async find(idUser, idProduk, level) {
    return (await keranjang.byUser(idUser)).find(k => k.id_produk === idProduk && k.level_sambal === level);
  },
  create(d) {
    return firestore.runTransaction(async (tx) => {
      const n = await readCounter(tx, 'keranjang');
      const row = { id_keranjang: n + 1, ...d };
      writeCounter(tx, 'keranjang', n + 1);
      tx.set(ref('keranjang', row.id_keranjang), row);
      return row;
    });
  },
  async update(id, fields) { await ref('keranjang', id).update(fields); },
  async remove(id, idUser) {
    if (!(await keranjang.byIdForUser(id, idUser))) return false;
    await ref('keranjang', id).delete();
    return true;
  },
};

/* ---------- Pesanan (detail & pembayaran disimpan di dalam dokumen pesanan) ---------- */
const pesanan = {
  // Atomik: cek stok, kurangi stok, buat pesanan, kosongkan keranjang.
  checkout(user, { alamat, metode, bayarSekarang, ongkir }) {
    return firestore.runTransaction(async (tx) => {
      // 1) semua baca dulu
      const cartSnap = await tx.get(col('keranjang').where('id_user', '==', user.id_user));
      const cartDocs = cartSnap.docs;
      const cart = cartDocs.map(d => d.data()).sort((a, b) => a.id_keranjang - b.id_keranjang);
      const ids = [...new Set(cart.map(c => c.id_produk))];
      const snaps = await Promise.all(ids.map(id => tx.get(ref('produk', id))));
      const prod = new Map(snaps.filter(s => s.exists).map(s => [s.data().id_produk, s.data()]));
      const lines = cart.filter(c => prod.has(c.id_produk));
      if (!lines.length) throw new HttpError(400, 'Keranjang masih kosong');
      const nPesanan = await readCounter(tx, 'pesanan');
      const nDetail = await readCounter(tx, 'detail_pesanan');

      // 2) validasi stok + hitung
      const stok = new Map([...prod].map(([id, p]) => [id, p.stok]));
      const items = [];
      let subtotal = 0;
      lines.forEach((c, idx) => {
        const p = prod.get(c.id_produk);
        if (stok.get(p.id_produk) <= 0) throw new HttpError(400, `Stok Habis: ${p.nama_produk}`);
        if (stok.get(p.id_produk) < c.jumlah) throw new HttpError(400, `Stok ${p.nama_produk} tidak mencukupi`);
        stok.set(p.id_produk, stok.get(p.id_produk) - c.jumlah);
        const sub = p.harga * c.jumlah;
        subtotal += sub;
        items.push({
          id_detail: nDetail + idx + 1, id_produk: p.id_produk, nama_produk: p.nama_produk,
          jumlah: c.jumlah, level_sambal: c.level_sambal, harga_satuan: p.harga, subtotal: sub,
        });
      });
      const ongkirFix = items.length ? ongkir : 0;
      const berhasil = !!bayarSekarang && metode !== 'Cash';
      const id = nPesanan + 1;
      const total = subtotal + ongkirFix;
      const row = {
        id_pesanan: id, id_user: user.id_user, tanggal_pesan: nowIso(), alamat_pengiriman: alamat,
        subtotal, ongkir: ongkirFix, total,
        status: berhasil ? 'Diproses' : 'Menunggu Pembayaran',
        items,
        pembayaran: {
          id_pembayaran: id, id_pesanan: id, metode_pembayaran: metode, jumlah_bayar: total,
          status_pembayaran: berhasil ? 'Berhasil' : 'Belum Dibayar', tanggal_bayar: berhasil ? nowIso() : null,
        },
      };

      // 3) baru menulis
      for (const [pid, sisa] of stok) tx.update(ref('produk', pid), { stok: sisa });
      tx.set(ref('pesanan', id), row);
      writeCounter(tx, 'pesanan', id);
      writeCounter(tx, 'detail_pesanan', nDetail + items.length);
      cartDocs.forEach(d => tx.delete(d.ref));
      return row;
    });
  },
  async byId(id) { return rowOf(await ref('pesanan', id).get()); },
  async byUser(idUser) {
    const q = await col('pesanan').where('id_user', '==', idUser).get();
    return q.docs.map(d => d.data()).sort((a, b) => b.id_pesanan - a.id_pesanan);
  },
  async all(status) {
    const q = status ? col('pesanan').where('status', '==', status) : col('pesanan');
    return (await q.get()).docs.map(d => d.data()).sort((a, b) => b.id_pesanan - a.id_pesanan);
  },
  konfirmasiBayar(id) {
    return firestore.runTransaction(async (tx) => {
      const s = await tx.get(ref('pesanan', id));
      if (!s.exists) throw new HttpError(404, 'Pesanan tidak ditemukan');
      const row = s.data();
      const upd = {
        pembayaran: { ...row.pembayaran, status_pembayaran: 'Berhasil', tanggal_bayar: nowIso() },
        status: row.status === 'Menunggu Pembayaran' ? 'Diproses' : row.status,
      };
      tx.update(ref('pesanan', id), upd);
      return { ...row, ...upd };
    });
  },
  async setStatus(id, status) {
    await ref('pesanan', id).update({ status });
    return rowOf(await ref('pesanan', id).get());
  },
};

/* ---------- Data awal ---------- */
async function seed() {
  await firestore.runTransaction(async (tx) => {
    const meta = await tx.get(ref('meta', 'seed'));
    if (meta.exists) return;
    const u = [
      ['Admin Ratna', 'admin@geprek.com', hashPassword('admin123'), '081200000000', 'Bengkulu', 'admin'],
      ['Aidil Ibnu Ahmad', 'demo@geprek.com', hashPassword('demo123'), '081234567890', 'Jl. Contoh No. 1, Bengkulu', 'pelanggan'],
    ];
    u.forEach((r, i) => tx.set(ref('user', i + 1), {
      id_user: i + 1, nama: r[0], email: r[1], password: r[2], no_hp: r[3], alamat: r[4], role: r[5],
    }));
    writeCounter(tx, 'user', u.length);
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
    rows.forEach((r, i) => tx.set(ref('produk', i + 1), {
      id_produk: i + 1, nama_produk: r[0], deskripsi: r[1], harga: r[2], stok: r[3],
      kategori: r[4], emoji: r[5], favorit: r[6], punya_level: r[7],
    }));
    writeCounter(tx, 'produk', rows.length);
    tx.set(ref('meta', 'seed'), { selesai: true, waktu: nowIso() });
  });
}

// Server menunggu db.ready sebelum melayani /api.
const ready = seed();
ready.catch((e) => console.error('Gagal menyiapkan Firestore:', e));

module.exports = { repo: { users, produk, keranjang, pesanan }, ready, hashPassword, verifyPassword };
