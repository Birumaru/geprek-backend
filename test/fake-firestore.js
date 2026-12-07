// Firestore tiruan di memori — HANYA untuk pengujian offline (npm test) tanpa akun Firebase.
// Meniru sebagian kecil API firebase-admin (collection/doc/where/transaction/batch) dan
// menolak "baca setelah tulis" di dalam transaksi seperti Firestore sungguhan.
const clone = (o) => (o === undefined ? undefined : JSON.parse(JSON.stringify(o)));

function createFake() {
  const store = new Map();            // "koleksi/id" -> data
  let lock = Promise.resolve();

  function docRef(coll, id) {
    id = String(id);
    const key = `${coll}/${id}`;
    const self = {
      id, path: key,
      get: async () => { const d = store.get(key); return { id, exists: d !== undefined, ref: self, data: () => clone(d) }; },
      set: async (o) => { store.set(key, clone(o)); },
      update: async (o) => {
        if (!store.has(key)) throw new Error(`NOT_FOUND: ${key}`);
        store.set(key, { ...store.get(key), ...clone(o) });
      },
      delete: async () => { store.delete(key); },
    };
    return self;
  }

  function query(coll, filters = []) {
    const q = {
      where(field, op, value) {
        if (op !== '==') throw new Error('Tiruan hanya mendukung ==');
        return query(coll, [...filters, [field, value]]);
      },
      async get() {
        const docs = [];
        for (const [key, data] of store) {
          if (!key.startsWith(coll + '/')) continue;
          if (filters.every(([f, v]) => data[f] === v)) {
            const id = key.slice(coll.length + 1);
            docs.push({ id, exists: true, ref: docRef(coll, id), data: () => clone(data) });
          }
        }
        docs.sort((a, b) => (a.id < b.id ? -1 : 1));
        return { docs, empty: docs.length === 0, size: docs.length };
      },
    };
    return q;
  }

  return {
    settings() {},
    collection(name) { return { ...query(name), doc: (id) => docRef(name, id) }; },
    batch() {
      const ops = [];
      return {
        set: (r, o) => ops.push(() => r.set(o)),
        update: (r, o) => ops.push(() => r.update(o)),
        delete: (r) => ops.push(() => r.delete()),
        commit: async () => { for (const op of ops) await op(); },
      };
    },
    runTransaction(fn) {
      const run = async () => {
        const writes = []; let wrote = false;
        const tx = {
          get: async (x) => { if (wrote) throw new Error('Firestore: semua baca harus sebelum tulis dalam transaksi'); return x.get(); },
          set: (r, o) => { wrote = true; writes.push(() => r.set(o)); },
          update: (r, o) => { wrote = true; writes.push(() => r.update(o)); },
          delete: (r) => { wrote = true; writes.push(() => r.delete()); },
        };
        const res = await fn(tx);
        for (const w of writes) await w();
        return res;
      };
      const p = lock.then(run, run);
      lock = p.catch(() => {});
      return p;
    },
  };
}
module.exports = { createFake };
