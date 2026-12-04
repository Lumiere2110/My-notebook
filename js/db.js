/* IndexedDB の小さなラッパー。ボックス・フォルダ・メモファイル・画像・設定をこのブラウザの中に保存する（notes は旧形式のメモ） */
'use strict';

const DB = (() => {
  const NAME = 'my-notebook';
  const VERSION = 2;
  let opening = null;

  function open() {
    if (opening) return opening;
    opening = new Promise((resolve, reject) => {
      const req = indexedDB.open(NAME, VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('notes')) db.createObjectStore('notes', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('images')) db.createObjectStore('images', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta', { keyPath: 'key' });
        for (const s of ['boxes', 'folders', 'files']) if (!db.objectStoreNames.contains(s)) db.createObjectStore(s, { keyPath: 'id' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => { opening = null; reject(req.error); };
    });
    return opening;
  }

  async function run(store, mode, fn) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(store, mode);
      const st = tx.objectStore(store);
      let result;
      const req = fn(st);
      if (req) req.onsuccess = () => { result = req.result; };
      tx.oncomplete = () => resolve(result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  }

  /* 同期のため: ボックス・フォルダ・メモファイルは、保存するたびに「変えた時刻」（rev）を付ける。
     完全に消したものは api.onDelete で知らせる（同期で、ほかの端末でも消すため） */
  const STAMP = new Set(['boxes', 'folders', 'files']);
  const stamp = (store, v) => { if (STAMP.has(store) && v && typeof v === 'object') v.rev = Date.now(); return v; };
  const api = {
    open,
    all: (store) => run(store, 'readonly', (s) => s.getAll()),
    get: (store, key) => run(store, 'readonly', (s) => s.get(key)),
    put: (store, value) => { stamp(store, value); api.onChange?.(store); return run(store, 'readwrite', (s) => s.put(value)); },
    del: (store, key) => { api.onDelete?.(store, [key]); return run(store, 'readwrite', (s) => s.delete(key)); },
    putMany: (store, values) => { values.forEach((v) => stamp(store, v)); api.onChange?.(store); return run(store, 'readwrite', (s) => { values.forEach((v) => s.put(v)); }); },
    delMany: (store, keys) => { api.onDelete?.(store, keys); return run(store, 'readwrite', (s) => { keys.forEach((k) => s.delete(k)); }); },
    // 同期で受け取ったものをそのまま入れる・消す（時刻を付け直さない・知らせない）
    putManyRaw: (store, values) => run(store, 'readwrite', (s) => { values.forEach((v) => s.put(v)); }),
    delManyRaw: (store, keys) => run(store, 'readwrite', (s) => { keys.forEach((k) => s.delete(k)); }),
    onChange: null, onDelete: null,
  };
  return api;
})();
