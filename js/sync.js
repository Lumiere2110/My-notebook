/* ===== Google ドライブで同期（ほかの端末・ブラウザと同じ内容にする） =====
   - 保存場所: その人の Google ドライブの「アプリ専用の場所」（appDataFolder）。ドライブのほかのファイルは見ない・さわらない
   - ログイン: Google のログイン画面（Google Identity Services）。使えるようにするには「OAuth クライアント ID」が要る
     （js/config.js に書くか、同期の画面で貼り付ける）
   - まとめ方: ボックス・フォルダ・メモファイルごとに、あとで変えた方（rev が新しい方）を残す。
     完全に消したものは「消した記録」（tomb）で、ほかの端末からも消す
   - 画像は1枚ずつ別のファイル（img-<id>）にして、まだ向こうにないものだけ送る
   このファイルは app.js より先に読み込む（中の関数は、使うときに app.js のものを呼ぶ） */
'use strict';

const Sync = (() => {
  const SCOPE = 'https://www.googleapis.com/auth/drive.appdata';
  const DATA_NAME = 'my-notebook-sync.json';
  const API = 'https://www.googleapis.com/drive/v3';
  const UP = 'https://www.googleapis.com/upload/drive/v3';
  const st = { busy: false, again: false, timer: null, every: null, token: null, exp: 0, status: 'off', msg: '', tomb: null };

  const on = () => pref('syncOn', '0') === '1';
  const clientId = () => (pref('gClientId', '') || window.MN_GOOGLE_CLIENT_ID || '').trim();

  /* ---- ログイン（アクセストークン。1時間ほど使える。このタブの中だけに覚える） ---- */
  function loadToken() {
    try { const t = JSON.parse(sessionStorage.getItem('mn.gtoken') || 'null'); if (t && t.exp > Date.now()) { st.token = t.value; st.exp = t.exp; } } catch { /* なし */ }
  }
  function tokenOk() { return !!st.token && st.exp > Date.now() + 30000; }
  let gisReady = null;
  function loadGIS() {
    if (window.google?.accounts?.oauth2) return Promise.resolve();
    return (gisReady ||= new Promise((resolve, reject) => {
      const sc = document.createElement('script');
      sc.src = 'https://accounts.google.com/gsi/client'; sc.async = true;
      sc.onload = () => resolve(); sc.onerror = () => { gisReady = null; reject(new Error('Google のログインを読み込めませんでした（ネットにつながっていますか？）')); };
      document.head.append(sc);
    }));
  }
  async function login() {
    if (window.__MN_TEST_TOKEN) { st.token = window.__MN_TEST_TOKEN; st.exp = Date.now() + 3600e3; return st.token; }   // テスト用
    if (!clientId()) throw new Error('クライアント ID がありません');
    await loadGIS();
    return new Promise((resolve, reject) => {
      const tc = google.accounts.oauth2.initTokenClient({
        client_id: clientId(), scope: SCOPE,
        callback: (r) => {
          if (r.error) { reject(new Error(r.error_description || r.error)); return; }
          st.token = r.access_token; st.exp = Date.now() + (Number(r.expires_in) || 3600) * 1000;
          try { sessionStorage.setItem('mn.gtoken', JSON.stringify({ value: st.token, exp: st.exp })); } catch { /* なくてもよい */ }
          resolve(st.token);
        },
        error_callback: (e) => reject(new Error(e?.type === 'popup_closed' ? 'ログインの画面が閉じられました' : (e?.message || 'ログインできませんでした'))),
      });
      tc.requestAccessToken({ prompt: '' });
    });
  }

  /* ---- Google ドライブとのやりとり ---- */
  async function gfetch(url, opt = {}) {
    const r = await fetch(url, { ...opt, headers: { ...(opt.headers || {}), Authorization: 'Bearer ' + st.token } });
    if (r.status === 401) { st.token = null; st.exp = 0; try { sessionStorage.removeItem('mn.gtoken'); } catch { /* なし */ } throw Object.assign(new Error('ログインし直してください'), { relogin: true }); }
    if (!r.ok) throw new Error(`Google ドライブとやりとりできませんでした（${r.status}）`);
    return r;
  }
  async function listFiles() {
    const out = [];
    let page = '';
    do {
      const r = await gfetch(`${API}/files?spaces=appDataFolder&pageSize=1000&fields=nextPageToken,files(id,name,modifiedTime)${page ? '&pageToken=' + encodeURIComponent(page) : ''}`);
      const j = await r.json();
      out.push(...(j.files || [])); page = j.nextPageToken || '';
    } while (page);
    return out;
  }
  async function upload(name, blob, existingId) {
    if (existingId) return gfetch(`${UP}/files/${existingId}?uploadType=media`, { method: 'PATCH', headers: { 'Content-Type': blob.type || 'application/octet-stream' }, body: blob });
    const meta = JSON.stringify({ name, parents: ['appDataFolder'] });
    const b = 'mnb' + Math.random().toString(36).slice(2);
    const body = new Blob([`--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${b}\r\nContent-Type: ${blob.type || 'application/octet-stream'}\r\n\r\n`, blob, `\r\n--${b}--`]);
    return gfetch(`${UP}/files?uploadType=multipart`, { method: 'POST', headers: { 'Content-Type': 'multipart/related; boundary=' + b }, body });
  }

  /* ---- 消した記録（同期で、ほかの端末でも消すため） ---- */
  async function loadTomb() { st.tomb = (await DB.get('meta', 'syncTomb').catch(() => null))?.items || {}; return st.tomb; }
  function addTomb(store, keys) {
    if (!['boxes', 'folders', 'files'].includes(store)) return;
    const t = st.tomb || (st.tomb = {}), now = Date.now();
    for (const k of keys) t[store + ':' + k] = now;
    DB.put('meta', { key: 'syncTomb', items: t }).catch(() => {});
  }

  /* ---- まとめる（あとで変えた方を残す） ---- */
  const revOf = (x) => x?.rev || x?.updated || 0;
  function mergeList(store, local, remote, tomb, norm) {
    const map = new Map(local.map((x) => [x.id, x]));
    const toPut = [], toDel = [];
    for (const r0 of remote || []) {
      const r = norm(r0), l = map.get(r.id);
      if (!l || revOf(r) > revOf(l)) { map.set(r.id, r); toPut.push(r); }
    }
    for (const [id, x] of [...map]) {
      const t = tomb[store + ':' + id];
      if (t && t >= revOf(x)) { map.delete(id); if (local.some((l) => l.id === id)) toDel.push(id); const i = toPut.findIndex((p) => p.id === id); if (i >= 0) toPut.splice(i, 1); }
    }
    return { list: [...map.values()], toPut, toDel };
  }
  const usedImages = () => new Set(S.files.flatMap((f) => f.pages.flatMap((p) => p.items.map((i) => i.imageId).filter(Boolean))));

  /* ---- 同期する ---- */
  async function syncNow(interactive = false) {
    if (!on()) return;
    if (st.busy) { st.again = true; return; }
    if (!tokenOk()) {
      if (!interactive) { setStatus('login', 'ログインすると同期します'); return; }
      try { await login(); } catch (err) { setStatus('error', err.message); throw err; }
    }
    st.busy = true; setStatus('busy', '同期しています…');
    try {
      // 1) いま書いている途中のものを保存してから
      if (ED) { if (ED.commitT) commit(); flushSave(); }
      noteFlush(); smFlush();
      const tomb = st.tomb || await loadTomb();
      // 2) 向こうのデータを読む
      const files = await listFiles();
      const dataFile = files.find((f) => f.name === DATA_NAME);
      let remote = null;
      if (dataFile) { try { remote = await (await gfetch(`${API}/files/${dataFile.id}?alt=media`)).json(); } catch (err) { if (err.relogin) throw err; remote = null; } }
      // 3) 消した記録をまとめる
      for (const [k, v] of Object.entries(remote?.tomb || {})) if (!tomb[k] || tomb[k] < v) tomb[k] = v;
      await DB.put('meta', { key: 'syncTomb', items: tomb });
      // 4) ボックス・フォルダ・メモファイルをまとめる
      const openId = ED?.file.id || NV?.file.id;
      const mb = mergeList('boxes', S.boxes, remote?.boxes, tomb, normBox);
      const mf = mergeList('folders', S.folders, remote?.folders, tomb, normFolder);
      const mfi = mergeList('files', S.files, remote?.files, tomb, normFile);
      S.boxes = mb.list; S.folders = mf.list; S.files = mfi.list;
      await Promise.all([
        mb.toPut.length && DB.putManyRaw('boxes', mb.toPut), mf.toPut.length && DB.putManyRaw('folders', mf.toPut), mfi.toPut.length && DB.putManyRaw('files', mfi.toPut),
        mb.toDel.length && DB.delManyRaw('boxes', mb.toDel), mf.toDel.length && DB.delManyRaw('folders', mf.toDel), mfi.toDel.length && DB.delManyRaw('files', mfi.toDel),
      ]);
      // 共通のメモ（PC）
      if (remote?.sideMemos?.memos?.length && (!SM.data || (remote.sideMemos.rev || 0) > (SM.data.rev || 0))) {
        SM.data = { ...remote.sideMemos, key: 'sideMemos' }; await DB.putManyRaw('meta', [SM.data]); applySideMemo();
      }
      // 5) 画像: こちらにないものは受け取り、向こうにないものは送る
      const remoteImgs = new Map(files.filter((f) => f.name.startsWith('img-')).map((f) => [f.name.slice(4), f.id]));
      const used = usedImages();
      for (const id of used) {
        const rec = await DB.get('images', id).catch(() => null);
        if (!rec && remoteImgs.has(id)) {
          const blob = await (await gfetch(`${API}/files/${remoteImgs.get(id)}?alt=media`)).blob();
          await DB.put('images', { id, blob, name: 'image', type: blob.type, created: Date.now() });
        } else if (rec?.blob && !remoteImgs.has(id)) {
          await upload('img-' + id, rec.blob);
        }
      }
      // 6) まとめた結果を送る（変わったときだけ）
      const out = { app: 'my-notebook', v: 1, boxes: S.boxes, folders: S.folders, files: S.files, sideMemos: SM.data || null, tomb };
      const strip = (o) => JSON.stringify({ ...o, at: 0 });
      if (!remote || strip(remote) !== strip(out)) await upload(DATA_NAME, new Blob([JSON.stringify({ ...out, at: Date.now() })], { type: 'application/json' }), dataFile?.id);
      setPref('lastSync', String(Date.now()));
      const changed = mb.toPut.length + mf.toPut.length + mfi.toPut.length + mb.toDel.length + mf.toDel.length + mfi.toDel.length;
      setStatus('ok', changed ? `同期しました（${changed}件 受け取り）` : '同期しました');
      // 7) 開いているメモファイルが、ほかの端末で変わっていたら開き直す
      if (changed) {
        if (openId && mfi.toPut.some((f) => f.id === openId)) { if (ED) closeEditorAndReopen(); else if (NV) { closeNote(); render(); } }
        else if (!ED && !NV) render();
        else renderNav();
        if (openId && mfi.toDel.includes(openId)) render();
      }
    } catch (err) {
      console.error(err);
      setStatus(err.relogin ? 'login' : 'error', err.message || '同期できませんでした');
    } finally {
      st.busy = false;
      if (st.again) { st.again = false; soon(1500); }
    }
  }
  function soon(ms = 8000) {
    if (!on() || !tokenOk()) return;
    clearTimeout(st.timer); st.timer = setTimeout(() => syncNow(false), ms);
  }

  /* ---- 状態の表示（右上の雲のボタン） ---- */
  function setStatus(s, msg) {
    st.status = s; st.msg = msg || '';
    const b = document.getElementById('syncBtn');
    if (!b) return;
    b.dataset.state = s;
    b.title = { off: 'Google ドライブで同期（ほかの端末・ブラウザと同じ内容に）', busy: '同期しています…', ok: '同期しました', login: 'ログインすると同期します（押してください）', error: '同期できませんでした: ' + st.msg }[s] || '';
    b.replaceChildren(icon(s === 'busy' ? 'sync' : s === 'ok' ? 'cloudDone' : s === 'off' ? 'cloudOff' : 'cloudAlert'));
    if (document.getElementById('syncDlg')) renderDialog();
  }

  /* ---- 同期の画面 ---- */
  function openDialog() {
    closePopover();
    document.getElementById('syncDlg')?.remove();
    const wrap = el('div', { class: 'modal-wrap', id: 'syncDlg', onmousedown: (e) => { if (e.target === wrap) wrap.remove(); } });
    document.body.append(wrap);
    renderDialog();
  }
  function renderDialog() {
    const wrap = document.getElementById('syncDlg'); if (!wrap) return;
    const close = () => wrap.remove();
    const last = +pref('lastSync', '0');
    const idInput = el('input', { class: 'field-input', value: clientId(), placeholder: '例: 1234567890-abc...apps.googleusercontent.com' });
    const body = [];
    if (!clientId() || wrap.dataset.edit === '1') {
      body.push(
        el('p', { class: 'note', text: 'Google ドライブで同期するには、Google の「OAuth クライアント ID」が1つ必要です（無料）。作り方は下の手順のとおりです。作ったら、ここに貼り付けてください。' }),
        el('ol', { class: 'sync-steps' },
          el('li', {}, el('a', { href: 'https://console.cloud.google.com/', target: '_blank', rel: 'noopener' }, 'Google Cloud コンソール'), ' を開き、新しいプロジェクトを作る（名前は自由。例: my-notebook）'),
          el('li', { text: '「API とサービス」→「ライブラリ」で「Google Drive API」を探して「有効にする」' }),
          el('li', { text: '「API とサービス」→「OAuth 同意画面」（Google Auth Platform）で、アプリ名・メールを入れて作る。対象は「外部」。「対象ユーザー（テストユーザー）」に、使う Google アカウントのメールを追加' }),
          el('li', { text: '「データアクセス（スコープ）」に「.../auth/drive.appdata」を追加' }),
          el('li', {}, '「認証情報」→「認証情報を作成」→「OAuth クライアント ID」→ 種類は「ウェブ アプリケーション」。「承認済みの JavaScript 生成元」に ', el('code', { text: location.origin }), ' を追加して作成'),
          el('li', { text: '表示された「クライアント ID」（〜.apps.googleusercontent.com）をコピーして、下に貼り付ける' })),
        el('label', { class: 'field' }, el('span', { class: 'field-label', text: 'クライアント ID' }), el('span', { class: 'field-row' }, idInput)),
        el('p', { class: 'note small', text: 'クライアント ID は秘密の情報ではありません（このアプリを Google に知らせるための番号です）。ほかの端末でも同じ ID を貼り付けてください。' }));
    } else if (!on()) {
      body.push(el('p', { class: 'note', text: 'Google アカウントでログインすると、このブラウザのメモが Google ドライブ（アプリ専用の場所）に保存され、同じアカウントでログインしたほかの端末・ブラウザと自動で同じ内容になります。両方で同じメモを変えたときは、あとで変えた方が残ります。' }));
    } else {
      body.push(
        el('div', { class: 'sync-state', dataset: { state: st.status } }, el('strong', { text: { busy: '同期しています…', ok: '同期しています', login: 'ログインが必要です', error: 'うまく同期できませんでした', off: '' }[st.status] || '同期しています' }),
          el('span', { text: st.msg && st.status !== 'ok' ? st.msg : (last ? `最後に同期: ${fmtDate(last)}` : 'まだ同期していません') })),
        el('p', { class: 'note small', text: '開いたとき・メモを変えた少しあと・数分ごと・ほかのアプリに切り替えたときに、自動で同期します。' }));
    }
    const foot = el('div', { class: 'dialog-foot' });
    if (!clientId() || wrap.dataset.edit === '1') {
      foot.append(el('button', { class: 'btn', type: 'button', text: 'キャンセル', onclick: () => { if (clientId()) { wrap.dataset.edit = ''; renderDialog(); } else close(); } }),
        el('button', { class: 'btn primary', type: 'button', text: '保存', onclick: () => {
          const v = idInput.value.trim();
          if (!/\.apps\.googleusercontent\.com$/.test(v)) { toast('「〜.apps.googleusercontent.com」で終わるクライアント ID を貼り付けてください'); return; }
          setPref('gClientId', v); wrap.dataset.edit = ''; renderDialog();
        } }));
    } else if (!on()) {
      foot.append(el('button', { class: 'btn', type: 'button', text: 'クライアント ID を変える', onclick: () => { wrap.dataset.edit = '1'; renderDialog(); } }),
        el('span', { class: 'spacer' }),
        el('button', { class: 'btn', type: 'button', text: 'とじる', onclick: close }),
        el('button', { class: 'btn primary', type: 'button', text: 'Google でログインして同期を始める', onclick: async () => {
          setPref('syncOn', '1');
          try { await syncNow(true); start(); toast('同期を始めました'); } catch { setPref('syncOn', '0'); setStatus('off'); }
          renderDialog();
        } }));
    } else {
      foot.append(el('button', { class: 'btn danger', type: 'button', text: 'このブラウザの同期をやめる', onclick: () => { stop(); renderDialog(); toast('同期をやめました（このブラウザのメモはそのまま残ります）'); } }),
        el('span', { class: 'spacer' }),
        el('button', { class: 'btn', type: 'button', text: 'とじる', onclick: close }),
        el('button', { class: 'btn primary', type: 'button', text: tokenOk() ? '今すぐ同期' : 'ログインして同期', onclick: () => syncNow(true).catch(() => {}) }));
    }
    wrap.replaceChildren(el('div', { class: 'modal dialog sync-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': '同期' },
      el('h2', {}, icon('cloudDone'), ' Google ドライブで同期'), body, foot));
  }

  function start() {
    clearInterval(st.every);
    st.every = setInterval(() => { if (!document.hidden) syncNow(false); }, 2 * 60 * 1000);
  }
  function stop() {
    setPref('syncOn', '0'); clearInterval(st.every); clearTimeout(st.timer);
    st.token = null; st.exp = 0; try { sessionStorage.removeItem('mn.gtoken'); } catch { /* なし */ }
    setStatus('off');
  }
  /* 起動のとき（app.js の init から） */
  async function init() {
    loadToken();
    await loadTomb();
    DB.onDelete = (store, keys) => addTomb(store, keys);
    DB.onChange = (store) => { if (['boxes', 'folders', 'files'].includes(store)) soon(); };
    const b = document.getElementById('syncBtn');
    if (b) b.addEventListener('click', () => { if (on() && !tokenOk()) syncNow(true).catch(() => {}); openDialog(); });
    document.addEventListener('visibilitychange', () => { if (document.hidden && on() && tokenOk()) syncNow(false); else if (!document.hidden) soon(1000); });
    if (!on()) { setStatus('off'); return; }
    start();
    if (tokenOk()) syncNow(false); else setStatus('login', 'ログインすると同期します');
  }
  return { init, syncNow, soon, openDialog, stop, _st: st };
})();
