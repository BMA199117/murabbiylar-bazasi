/* Murabbiylar bazasi: Supabase backend + Google sign-in.
   Provides window.claude.use('db'|'assets'|'sample'|'downloads'|'desktop')
   with the same shape the app was written against. */
(() => {
const SB_URL = 'https://rijsqxaujuhhtsnkpzke.supabase.co';
const SB_KEY = 'sb_publishable_tRojwxX2JKu_EHNE9bIugg_vqerybhq';
const BUCKET = 'files';
const sb = window.supabase.createClient(SB_URL, SB_KEY, {
  auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true, flowType: 'pkce' }
});
window.__sb = sb;

let role = null, email = '';
let readyRes; const ready = new Promise(r => readyRes = r);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

/* ---------- blobs (photos, templates) ---------- */
const PH = 'data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==';
const signed = new Map();
window.__blobUrl = id => (id && signed.get(id)) || PH;
window.__blobFresh = async id => { signed.delete(id); await signIds([id]); return window.__blobUrl(id); };
const BLOB_KEYS = new Set(['photo', 'tpl', 'tplD']);
function collectIds(v, out) {
  if (!v || typeof v !== 'object') return out;
  for (const k in v) {
    const x = v[k];
    if (typeof x === 'string' && BLOB_KEYS.has(k) && x && !signed.has(x)) out.add(x);
    else if (x && typeof x === 'object') collectIds(x, out);
  }
  return out;
}
async function signIds(ids) {
  const list = [...ids].filter(id => !signed.has(id));
  for (let i = 0; i < list.length; i += 500) {
    const part = list.slice(i, i + 500);
    const { data } = await sb.storage.from(BUCKET).createSignedUrls(part, 60 * 60 * 24 * 7);
    for (const d of data || []) if (d.signedUrl && !d.error) signed.set(d.path, d.signedUrl);
  }
}

/* ---------- db ---------- */
const mapErr = e => {
  const m = (e && (e.message || '')) + '';
  if (e && (e.code === '42501' || /row-level security|permission/i.test(m))) return { code: 'invalid_argument', message: m };
  return { code: 'unavailable', message: m };
};
let chanN = 0;
function watch(coll, onChange) {
  // cur is the live channel: removing an old one also reports CLOSED, which must not start another reconnect
  let cur = null, wait = 3000, lost = false;
  const start = () => {
    const ch = sb.channel('w' + (++chanN)); cur = ch;
    ch.on('postgres_changes', { event: '*', schema: 'public', table: 'docs', filter: 'coll=eq.' + coll }, p => onChange(p))
      .subscribe(st => {
        if (ch !== cur) return;
        if (st === 'SUBSCRIBED') { wait = 3000; if (lost) { lost = false; onChange(null); } return; }
        if (st !== 'CHANNEL_ERROR' && st !== 'TIMED_OUT' && st !== 'CLOSED') return;
        cur = null; lost = true;
        setTimeout(() => { sb.removeChannel(ch); start(); }, wait); wait = Math.min(wait * 2, 60000);
      });
  };
  start();
  document.addEventListener('visibilitychange', () => { if (!document.hidden && lost) onChange(null); });
}
async function fetchColl(coll) {
  const out = []; let from = 0;
  for (;;) {
    const { data, error } = await sb.from('docs').select('path,data').eq('coll', coll).order('path').range(from, from + 999);
    if (error) throw mapErr(error);
    out.push(...data); if (data.length < 1000) break; from += 1000;
  }
  return out;
}
function docRef(path) {
  const coll = path.split('/')[0];
  return {
    id: path.slice(coll.length + 1),
    async get() {
      const { data, error } = await sb.from('docs').select('data').eq('path', path).maybeSingle();
      if (error) throw mapErr(error);
      if (data) await signIds(collectIds(data.data, new Set()));
      return { exists: !!data, id: this.id, data: () => (data ? data.data : undefined) };
    },
    async set(d) {
      const ids = collectIds(d, new Set());
      const { error } = await sb.from('docs').upsert({ path, data: d });
      if (error) throw mapErr(error);
      if (ids.size) await signIds(ids);
    },
    async patch(set, del) {
      const { error } = await sb.rpc('patch_items', { p_path: path, p_set: set || {}, p_del: del || [] });
      if (error) throw mapErr(error);
      const ids = collectIds(set || {}, new Set()); if (ids.size) await signIds(ids);
    },
    async delete() {
      const { error } = await sb.from('docs').delete().eq('path', path);
      if (error) throw mapErr(error);
    },
    onSnapshot(cb, onErr) {
      const load = async () => {
        try { cb(await this.get()); } catch (e) { onErr && onErr(e); }
      };
      load();
      watch(coll, p => { if (!p || (p.new && p.new.path === path) || (p.old && p.old.path === path)) load(); });
      return () => {};
    }
  };
}
const db = {
  doc: docRef,
  collection(coll) {
    return {
      doc: id => docRef(coll + '/' + id),
      onSnapshot(cb, onErr) {
        const docs = new Map(); let t = null;
        const emit = async () => {
          const ids = new Set(); for (const v of docs.values()) collectIds(v, ids);
          if (ids.size) await signIds(ids);
          cb({
            metadata: { fromCache: false },
            docs: [...docs.entries()].map(([p, d]) => ({ id: p.slice(coll.length + 1), data: () => d }))
          });
        };
        const full = async () => {
          try { const rows = await fetchColl(coll); docs.clear(); for (const r of rows) docs.set(r.path, r.data); await emit(); }
          catch (e) { onErr && onErr(e); }
        };
        full();
        watch(coll, p => {
          if (!p) return full();
          if (p.eventType === 'DELETE') docs.delete(p.old.path); else if (p.new && p.new.data) docs.set(p.new.path, p.new.data); else return full();
          clearTimeout(t); t = setTimeout(emit, 120);
        });
        return () => {};
      }
    };
  }
};

/* ---------- assets ---------- */
const assets = {
  async upload(file) {
    const id = crypto.randomUUID().replace(/-/g, '');
    const ct = /^image\/(jpeg|png|webp)$/.test(file.type) ? file.type : 'image/jpeg';
    const body = file.type === ct ? file : new Blob([await file.arrayBuffer()], { type: ct });
    const { error } = await sb.storage.from(BUCKET).upload(id, body, { contentType: ct, upsert: false });
    if (error) throw mapErr(error);
    await signIds([id]);
    return { id, url: window.__blobUrl(id) };
  }
};

/* ---------- passport reading (server function) ---------- */
const b64 = blob => new Promise((ok, no) => { const r = new FileReader(); r.onload = () => ok(String(r.result).split(',')[1]); r.onerror = no; r.readAsDataURL(blob); });
let aiOk = null;
const sample = {
  async json(prompt, opts = {}) {
    const images = [];
    for (const im of opts.images || []) images.push({ media_type: im.type || 'image/jpeg', data: await b64(im) });
    const { data, error } = await sb.functions.invoke('read-doc', { body: { prompt, images } });
    if (error) throw new Error('read-doc: ' + (error.message || error));
    if (!data || !data.result) throw new Error('read-doc: ' + JSON.stringify(data));
    return data.result;
  }
};
async function aiAvailable() {
  if (aiOk !== null) return aiOk;
  try { const { data } = await sb.functions.invoke('read-doc', { body: { ping: true } }); if (data) aiOk = !!data.ok; }
  catch (e) { /* network hiccup: ask again next time */ }
  return !!aiOk;
}

/* ---------- downloads ---------- */
const downloads = {
  async save({ filename, data }) {
    const blob = data instanceof Blob ? data : new Blob([data], { type: typeof data === 'string' ? 'text/csv;charset=utf-8' : 'application/octet-stream' });
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = filename || 'fayl';
    document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 30000);
  }
};

window.claude = {
  async use(name) {
    await ready;
    if (name === 'db') return db;
    if (name === 'assets') return role === 'admin' ? assets : null;
    if (name === 'sample') return role === 'admin' && await aiAvailable() ? sample : null;
    if (name === 'downloads') return downloads;
    return null;
  }
};

/* ---------- UI: login screen, user menu, members, import ---------- */
const css = document.createElement('style');
css.textContent = `
#sbGate{position:fixed;inset:0;z-index:1000;display:grid;place-items:center;background:var(--bg,#f3f4f8);padding:20px}
#sbGate .card{background:var(--card,#fff);border:1px solid var(--line,#e1e3ee);border-radius:16px;box-shadow:0 6px 30px rgba(10,20,60,.12);padding:34px 30px;max-width:420px;width:100%;text-align:center}
#sbGate img{width:84px;height:84px;object-fit:contain}
#sbGate h1{font-size:24px;margin:12px 0 4px}
#sbGate p{color:var(--muted,#5d6280);margin:6px 0 20px;line-height:1.45}
#sbGate .g{display:inline-flex;align-items:center;justify-content:center;gap:10px;width:100%;min-height:48px;border-radius:10px;border:1px solid var(--line,#ccd);background:#fff;color:#1f1f1f;font-weight:600;font-size:16px;cursor:pointer}
#sbGate .g:hover{background:#f4f6fb}
#sbGate .err{color:var(--red,#c42d28);margin-top:14px}
#sbGate .lnk{background:none;border:0;color:var(--muted,#5d6280);text-decoration:underline;cursor:pointer;margin-top:14px;font-size:14px}
#sbMenu{position:relative}
#sbMenu .pop{position:absolute;right:0;top:calc(100% + 6px);background:var(--card,#fff);border:1px solid var(--line,#e1e3ee);border-radius:10px;box-shadow:0 8px 28px rgba(10,20,60,.16);min-width:250px;padding:6px;z-index:20}
#sbMenu .pop[hidden]{display:none}
#sbMenu .pop .who{padding:8px 10px 10px;border-bottom:1px solid var(--line,#e1e3ee);margin-bottom:4px;font-size:14px;color:var(--muted,#5d6280);word-break:break-all}
#sbMenu .pop button{display:block;width:100%;text-align:left;padding:9px 10px;border:0;background:none;border-radius:7px;cursor:pointer;font-size:15px;color:inherit}
#sbMenu .pop button:hover{background:var(--panel,#f5f6fb)}
.sbDlg{position:fixed;inset:0;z-index:900;background:rgba(10,15,40,.45);display:grid;place-items:center;padding:16px}
.sbDlg .box{background:var(--card,#fff);border-radius:14px;max-width:560px;width:100%;max-height:90vh;overflow:auto;padding:22px}
.sbDlg h2{margin:0 0 12px;font-size:20px}
.sbDlg table{width:100%;border-collapse:collapse;margin:10px 0}
.sbDlg td{padding:7px 4px;border-bottom:1px solid var(--line,#e1e3ee);word-break:break-all}
.sbDlg .row{display:flex;gap:8px;flex-wrap:wrap;margin-top:8px}
.sbDlg input,.sbDlg select{min-height:40px;border-radius:8px;border:1px solid var(--line,#ccd);padding:0 10px;font:inherit;background:var(--card,#fff);color:inherit}
.sbDlg input{flex:1;min-width:200px}
.sbDlg .muted{color:var(--muted,#5d6280);font-size:14px;line-height:1.45}
`;
document.head.appendChild(css);

const gate = document.createElement('div');
gate.id = 'sbGate';
gate.innerHTML = `<div class="card"><img src="logo.png" alt=""><h1>Murabbiylar bazasi</h1>
<p id="sbMsg">Davom etish uchun Gmail (Google) akkauntingiz bilan kiring.</p>
<button class="g" id="sbG"><svg width="20" height="20" viewBox="0 0 48 48"><path fill="#FFC107" d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.4-.4-3.5z"/><path fill="#FF3D00" d="m6.3 14.7 6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z"/><path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-8l-6.5 5C9.5 39.6 16.2 44 24 44z"/><path fill="#1976D2" d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.3-.1-2.4-.4-3.5z"/></svg>Google bilan kirish</button>
<div class="err" id="sbErr" hidden></div>
<button class="lnk" id="sbOut" hidden>Boshqa akkaunt bilan kirish</button></div>`;
document.body.appendChild(gate);
const $g = id => document.getElementById(id);
$g('sbG').onclick = async () => {
  $g('sbG').disabled = true;
  const { error } = await sb.auth.signInWithOAuth({
    provider: 'google',
    options: { redirectTo: location.origin + location.pathname, queryParams: { prompt: 'select_account' } }
  });
  if (error) { $g('sbG').disabled = false; showErr('Kirib bo\'lmadi: ' + error.message); }
};
$g('sbOut').onclick = async () => { await sb.auth.signOut(); location.reload(); };
function showErr(t) { const e = $g('sbErr'); e.textContent = t; e.hidden = false; }

let started = false;
async function onSession(session) {
  if (!session || started) return;
  email = (session.user.email || '').toLowerCase();
  $g('sbG').hidden = true; $g('sbMsg').textContent = 'Tekshirilmoqda...';
  const { data, error } = await sb.rpc('claim_first_admin');
  if (error) { $g('sbMsg').textContent = ''; showErr('Xatolik: ' + error.message); $g('sbOut').hidden = false; return; }
  role = data;
  if (!role) {
    $g('sbMsg').innerHTML = `<b>${esc(email)}</b> uchun ruxsat berilmagan.<br>Admin sizni "Foydalanuvchilar" ro'yxatiga qo'shishi kerak.`;
    $g('sbOut').hidden = false; return;
  }
  started = true; window.__role = role;
  gate.remove();
  addMenu();
  readyRes();
}
sb.auth.onAuthStateChange((ev, session) => { if (session) setTimeout(() => onSession(session), 0); });
sb.auth.getSession().then(({ data }) => onSession(data.session));

function addMenu() {
  const acts = document.querySelector('.bar .acts') || document.querySelector('.bar .wrap');
  if (!acts) return;
  const w = document.createElement('div'); w.id = 'sbMenu';
  w.innerHTML = `<button class="btn" id="sbMb" title="${esc(email)}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="8" r="4"/><path d="M4 21c1-4 4-6 8-6s7 2 8 6"/></svg><span class="tx">${role === 'admin' ? 'Admin' : 'Ko\'ruvchi'}</span></button>
  <div class="pop" hidden><div class="who">${esc(email)}<br>${role === 'admin' ? 'Admin: o\'zgartira oladi' : 'Ko\'ruvchi: faqat ko\'radi'}</div>
  ${role === 'admin' ? '<button id="sbUsers">Foydalanuvchilar</button><button id="sbImp">Eski bazadan ko\'chirish (ZIP)</button>' : ''}
  <button id="sbLogout">Chiqish</button></div>`;
  acts.appendChild(w);
  const pop = w.querySelector('.pop');
  w.querySelector('#sbMb').onclick = e => { e.stopPropagation(); pop.hidden = !pop.hidden; };
  document.addEventListener('click', e => { if (!w.contains(e.target)) pop.hidden = true; });
  w.querySelector('#sbLogout').onclick = async () => { await sb.auth.signOut(); location.reload(); };
  if (role === 'admin') {
    w.querySelector('#sbUsers').onclick = () => { pop.hidden = true; usersDlg(); };
    w.querySelector('#sbImp').onclick = () => { pop.hidden = true; importDlg(); };
  }
}
function dlg(html) {
  const d = document.createElement('div'); d.className = 'sbDlg';
  d.innerHTML = `<div class="box">${html}</div>`;
  d.addEventListener('click', e => { if (e.target === d) d.remove(); });
  document.body.appendChild(d); return d;
}
async function usersDlg() {
  const d = dlg(`<h2>Foydalanuvchilar</h2><p class="muted">Faqat shu ro'yxatdagi Gmail manzillar saytga kira oladi. Admin ma'lumotlarni o'zgartira oladi, ko'ruvchi faqat ko'radi.</p>
  <table id="sbUl"></table>
  <div class="row"><input id="sbUe" type="email" placeholder="masalan: ism@gmail.com"><select id="sbUr"><option value="viewer">Ko'ruvchi</option><option value="admin">Admin</option></select><button class="btn pri" id="sbUa">Qo'shish</button></div>
  <div class="row" style="justify-content:flex-end;margin-top:16px"><button class="btn" id="sbUc">Yopish</button></div>`);
  const q = s => d.querySelector(s);
  q('#sbUc').onclick = () => d.remove();
  const load = async () => {
    const { data, error } = await sb.from('members').select('*').order('created_at');
    if (error) { q('#sbUl').innerHTML = `<tr><td>${esc(error.message)}</td></tr>`; return; }
    q('#sbUl').innerHTML = data.map(m => `<tr><td>${esc(m.email)}</td><td><select data-e="${esc(m.email)}" ${m.email === email ? 'disabled' : ''}><option value="viewer" ${m.role === 'viewer' ? 'selected' : ''}>Ko'ruvchi</option><option value="admin" ${m.role === 'admin' ? 'selected' : ''}>Admin</option></select></td><td>${m.email === email ? '<span class="muted">siz</span>' : `<button class="btn del" data-d="${esc(m.email)}">O'chirish</button>`}</td></tr>`).join('');
    q('#sbUl').querySelectorAll('select').forEach(s => s.onchange = async () => { await sb.from('members').update({ role: s.value }).eq('email', s.dataset.e); load(); });
    q('#sbUl').querySelectorAll('[data-d]').forEach(b => b.onclick = async () => { await sb.from('members').delete().eq('email', b.dataset.d); load(); });
  };
  q('#sbUa').onclick = async () => {
    const e = q('#sbUe').value.trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e)) { q('#sbUe').focus(); return; }
    const { error } = await sb.from('members').upsert({ email: e, role: q('#sbUr').value });
    if (error) alert(error.message); q('#sbUe').value = ''; load();
  };
  load();
}
function loadScript(u) { return new Promise((ok, no) => { const e = document.createElement('script'); e.src = u; e.onload = ok; e.onerror = no; document.head.appendChild(e); }); }
async function importDlg() {
  const d = dlg(`<h2>Eski bazadan ko'chirish</h2><p class="muted">Claude ichidagi eski saytda "Hammasini ko'chirish uchun yuklab olish" tugmasi bilan olingan ZIP faylni tanlang. Murabbiylar, sozlamalar, blankalar va rasmlar shu yerga ko'chadi. Bir xil ma'lumotni qayta yuklash xavfsiz: borlari ustidan yoziladi.</p>
  <div class="row"><input type="file" id="sbIf" accept=".zip"></div><p class="muted" id="sbIs"></p>
  <div class="row" style="justify-content:flex-end"><button class="btn" id="sbIc">Yopish</button><button class="btn pri" id="sbIg">Ko'chirish</button></div>`);
  const q = s => d.querySelector(s);
  q('#sbIc').onclick = () => d.remove();
  q('#sbIg').onclick = async () => {
    const f = q('#sbIf').files[0]; if (!f) return;
    const st = t => q('#sbIs').textContent = t;
    q('#sbIg').disabled = true;
    try {
      if (!window.JSZip) await loadScript('https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js');
      const z = await JSZip.loadAsync(f);
      const man = JSON.parse(await z.file('manifest.json').async('string'));
      const blobs = Object.keys(z.files).filter(n => n.startsWith('blobs/') && !z.files[n].dir);
      let n = 0;
      for (const name of blobs) {
        const id = name.slice(6).replace(/\.[a-z]+$/i, '');
        const raw = await z.file(name).async('arraybuffer'); const data = new Blob([raw], { type: 'image/jpeg' });
        const { error } = await sb.storage.from(BUCKET).upload(id, data, { contentType: 'image/jpeg', upsert: true });
        if (error) throw error;
        st(`Rasmlar: ${++n} / ${blobs.length}`);
      }
      const docs = man.docs || [];
      for (let i = 0; i < docs.length; i += 20) {
        const part = docs.slice(i, i + 20), whole = part.filter(x => !(x.data && x.data.items));
        for (const x of part) if (x.data && x.data.items) { const { error } = await sb.rpc('patch_items', { p_path: x.path, p_set: x.data.items, p_del: [] }); if (error) throw error; }
        const { error } = whole.length ? await sb.from('docs').upsert(whole.map(x => ({ path: x.path, data: x.data }))) : { error: null };
        if (error) throw error;
        st(`Ma'lumotlar: ${Math.min(i + 20, docs.length)} / ${docs.length}`);
      }
      st(`Tayyor: ${docs.length} ta hujjat va ${blobs.length} ta rasm ko'chirildi. Sahifa yangilanmoqda...`);
      setTimeout(() => location.reload(), 1500);
    } catch (e) { st('Xatolik: ' + (e.message || e)); q('#sbIg').disabled = false; }
  };
}
})();
