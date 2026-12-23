// WangPay — layanan top-up QRIS DIY untuk panel TOKO KAMU (website).
// Port 1:1 dari logika bot (pay.mjs/store.mjs punya Aruna), disesuaikan:
// order terikat ke USER PANEL (validasi token via /api/user/self), kredit
// saldo lewat kode redeem yang dibuat akun admin layanan (wangpay) via API
// resmi panel, lalu kode di-redeem oleh browser user sendiri (glass.js).
// Jalan lokal saja (127.0.0.1:3010), di-proxy nginx lewat /pay/.
import http from 'node:http';
import { execFile } from 'node:child_process';
import { createHash, createHmac, randomInt, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const DIR = '/opt/wangpay';
const SECRETS = JSON.parse(fs.readFileSync(path.join(DIR, 'secrets.json'), 'utf8'));
const PANEL = SECRETS.panel_base || 'http://127.0.0.1:3002';
const PORT = 3010;
const PY = path.join(DIR, '.venv/bin/python');
const TOOL = path.join(DIR, 'qris_tool.py');
const DATA_FILE = path.join(DIR, 'data.json');
const SESSION_FILE = path.join(DIR, 'panel-session.json');
const QR_DIR = path.join(DIR, 'qr');
const PROOF_DIR = path.join(DIR, 'proofs');
const STRUK_DIR = path.join(DIR, 'struk');
const STRUK_TOOL = path.join(DIR, 'struk.py');

export const MIN_TOPUP = 1000;
export const MAX_TOPUP = 2000000;
export const ORDER_TTL_MS = 15 * 60000;
export const AUTO_CAP = 100000; // sama seperti bot: di atas ini konfirmasi manual
export const RP_PER_UNIT = 31.25;

let payloadCache = null;
function basePayload() {
  if (!payloadCache) payloadCache = fs.readFileSync(path.join(DIR, 'payload.txt'), 'utf8').trim();
  return payloadCache;
}

// ---------- util ----------
export function fmtRp(n) { return 'Rp' + Number(n || 0).toLocaleString('id-ID'); }

export function parseNominal(arg) {
  if (arg === null || arg === undefined) return 0;
  if (typeof arg === 'number') return Number.isFinite(arg) ? Math.floor(arg) : 0;
  const m = String(arg).toLowerCase().trim().match(/^([0-9][0-9.,]*)\s*(rb|k)?$/);
  if (!m) return 0;
  let n = parseInt(m[1].replace(/[^0-9]/g, ''), 10) || 0;
  if (m[2]) n *= 1000;
  return n;
}

function loadData() {
  try { const d = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); if (d && Array.isArray(d.orders)) return d; } catch {}
  return { orders: [], proofHashes: [] };
}
const db = loadData();
if (!Array.isArray(db.proofCodes)) db.proofCodes = [];
if (!Array.isArray(db.linkCodes)) db.linkCodes = [];
if (!Array.isArray(db.links)) db.links = [];
function save() {
  const tmp = DATA_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db, null, 1), { mode: 0o600 });
  fs.renameSync(tmp, DATA_FILE);
}

export function sweepExpired(now = Date.now()) {
  let changed = 0;
  for (const o of db.orders) {
    if (o.status === 'pending' && now > o.expiresAt) { o.status = 'expired'; changed++; }
  }
  if (changed) save();
  return changed;
}

function newOrderId() {
  let id = '';
  do { id = String(Math.floor(1000 + Math.random() * 9000)); }
  while (db.orders.some((o) => o.id === id && (o.status === 'pending' || o.status === 'review')));
  return id;
}

// Order pending user yang sama digantikan; keunikan di level TOTAL bayar
// (di antara semua order pending + review, karena total itulah identitas
// pembayaran di mutasi merchant).
export function createOrder({ userId, username, nominal, kategori, targetUserId }, now = Date.now()) {
  // Dua saldo: kategori menentukan saldo tujuan; targetUserId adalah akun
  // panel yang dikredit (murmer = akun utama, hype = akun bayangan).
  kategori = kategori === 'hype' ? 'hype' : 'murmer';
  targetUserId = Number(targetUserId) || userId;
  for (const o of db.orders) {
    if (o.userId === userId && o.status === 'pending' && (o.kategori || 'murmer') === kategori) o.status = 'replaced';
  }
  // Kode unik DIKECILKAN jadi 1-99 (revisi keputusan Wang 2026-11-27):
  // tetap jadi penanda pembayaran di mutasi, tapi tambahan ke buyer
  // paling besar Rp99. Keunikan dijaga di level total antar order aktif.
  const totals = new Set(db.orders.filter((o) => o.status === 'pending' || o.status === 'review').map((o) => o.total));
  let unik = 0, total = 0;
  for (let i = 0; i < 300; i++) {
    unik = 1 + Math.floor(Math.random() * 99);
    total = nominal + unik;
    if (!totals.has(total)) break;
  }
  const order = {
    id: newOrderId(), userId, username: username || '', nominal, unik, total,
    status: 'pending', createdAt: now, expiresAt: now + ORDER_TTL_MS,
    paidAt: 0, code: '', via: '', proofTries: 0, note: '', source: '',
    kategori, targetUserId,
  };
  db.orders.push(order);
  save();
  return order;
}

export function proofHash(buf) { return createHash('sha256').update(buf).digest('hex'); }

export function parseAmounts(text) {
  const out = [];
  const re = /Rp\.?\s*([0-9]{1,3}(?:\.[0-9]{3})+|[0-9]{4,})(?:,[0-9]{2})?/g;
  let m;
  while ((m = re.exec(String(text || '')))) out.push(parseInt(m[1].replace(/\./g, ''), 10));
  return out;
}

// Berbasis checkProof bot: total persis, nama merchant, kata sukses.
// Tambahan khusus website: tanggal struk (kalau terbaca) wajib satu hari
// kalender WITA dengan tanggal order — struk lama yang dipakai ulang
// langsung gagal di sini. Tanggal tidak terbaca = tidak memblokir.
const BULAN_STRUK = { jan: 1, feb: 2, mar: 3, apr: 4, mei: 5, may: 5, jun: 6, jul: 7, agu: 8, aug: 8, sep: 9, okt: 10, oct: 10, nov: 11, des: 12, dec: 12 };
export function parseProofDate(text) {
  const t = String(text || '');
  let m = t.match(/(\d{1,2})\s+(jan|feb|mar|apr|mei|may|jun|jul|agu|aug|sep|okt|oct|nov|des|dec)[a-z]*\.?\s+(\d{4})/i);
  if (m) return { y: +m[3], mo: BULAN_STRUK[m[2].toLowerCase()], d: +m[1] };
  m = t.match(/(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return { y: +m[1], mo: +m[2], d: +m[3] };
  m = t.match(/(\d{1,2})[\/.\-](\d{1,2})[\/.\-](\d{4})/);
  if (m) return { y: +m[3], mo: +m[2], d: +m[1] };
  return null;
}
function hariWita(ms) {
  const d = new Date(Number(ms) + 8 * 3600 * 1000);
  return { y: d.getUTCFullYear(), mo: d.getUTCMonth() + 1, d: d.getUTCDate() };
}
// Kode transaksi struk (di struk OVO formatnya UUID hex). Pola penipuan
// nopal Nov 2026: satu struk asli diedit berulang — kode transaksinya
// selalu berawalan sama, ekornya diganti-ganti dan sering rusak (huruf
// non-hex, jumlah digit salah). Karena itu kode yang terbaca OCR
// divalidasi formatnya di sini, dan keunikannya dicek di handler:
// kode yang sama — atau satu template (28 digit hex pertama sama) —
// tidak boleh lolos di dua order berbeda.
const AWAL_KODE_TEMPLATE_RUSAK = '058559c23d854a33abcf63799105';
export function extractTxCode(text) {
  const t = String(text || '');
  const m = t.match(/kode\s*transaksi/i);
  if (!m) return null;
  // OCR kadang menyisipkan spasi di tengah kode (terutama di sekitar
  // strip) — rapatkan spasi dulu sebelum mencari token kodenya.
  const sisa = t.slice(m.index + m[0].length, m.index + m[0].length + 100).replace(/\s+/g, '');
  const tok = sisa.match(/[0-9a-zA-Z][0-9a-zA-Z-]{19,}/);
  return tok ? tok[0] : null;
}
export function txCodeInfo(raw) {
  if (!raw) return { ada: false, pas: true, kode: null, mentah: null };
  const kode = String(raw).toLowerCase();
  // Hanya format UUID berstrip yang divalidasi — format referensi dompet
  // lain (tanpa strip) tidak disentuh supaya tidak salah blokir.
  if ((kode.match(/-/g) || []).length < 2) return { ada: true, pas: true, kode: null, mentah: kode };
  const pas = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(kode);
  return { ada: true, pas, kode: pas ? kode : null, mentah: kode };
}
export function kodePernahDipakai(kode, daftarKode) {
  if (!kode) return false;
  const hex = kode.replace(/-/g, '');
  if (hex.startsWith(AWAL_KODE_TEMPLATE_RUSAK)) return true;
  for (const k of daftarKode || []) {
    const h = String(k).replace(/-/g, '');
    if (h === hex || (h.length >= 28 && hex.length >= 28 && h.slice(0, 28) === hex.slice(0, 28))) return true;
  }
  return false;
}
export function checkProof(text, order) {
  const t = String(text || '');
  const amounts = parseAmounts(t);
  const tgl = parseProofDate(t);
  const tglOrder = hariWita(order.createdAt);
  const tanggalPas = !tgl || (tgl.y === tglOrder.y && tgl.mo === tglOrder.mo && tgl.d === tglOrder.d);
  const infoKode = txCodeInfo(extractTxCode(t));
  const checks = {
    amounts,
    nominalPas: amounts.includes(order.total),
    merchantPas: /CAHYO/i.test(t),
    suksesPas: /(berhasil|sukses|success)/i.test(t),
    tanggalStruk: tgl ? tgl.y + '-' + String(tgl.mo).padStart(2, '0') + '-' + String(tgl.d).padStart(2, '0') : null,
    tanggalPas,
    kodeStruk: infoKode.mentah,
    kodePas: infoKode.pas,
    kodeValid: infoKode.kode,
  };
  checks.ok = checks.nominalPas && checks.merchantPas && checks.suksesPas && checks.tanggalPas && checks.kodePas;
  return checks;
}

function ocrImage(imgPath) {
  return new Promise((resolve) => {
    execFile('tesseract', [imgPath, 'stdout', '--psm', '6'], { timeout: 45000, maxBuffer: 2 * 1024 * 1024 }, (err, stdout) => {
      resolve(err ? null : String(stdout || ''));
    });
  });
}

function genQrPng(total, outPath) {
  return new Promise((resolve) => {
    try {
      execFile(PY, [TOOL, 'make', basePayload(), String(total), outPath], { timeout: 30000 }, (err) => {
        resolve(!err && fs.existsSync(outPath));
      });
    } catch { resolve(false); }
  });
}

function fmtTanggalWita(ms) {
  const bulan = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
  const d = new Date((ms || Date.now()) + 8 * 3600 * 1000);
  const p2 = (n) => String(n).padStart(2, '0');
  return d.getUTCDate() + ' ' + bulan[d.getUTCMonth()] + ' ' + d.getUTCFullYear() + ', ' + p2(d.getUTCHours()) + '.' + p2(d.getUTCMinutes()) + ' WITA';
}

function genStrukPng(order) {
  return new Promise((resolve) => {
    try {
      const out = path.join(STRUK_DIR, order.id + '.png');
      const args = [STRUK_TOOL, '--out', out, '--order', String(order.id),
        '--tanggal', fmtTanggalWita(order.paidAt || order.createdAt),
        '--pembeli', String(order.username || '-'),
        '--metode', 'QRIS',
        '--nominal', String(order.nominal), '--kode-unik', String(order.unik || 0),
        '--kode-redeem', String(order.code || '-')];
      execFile(PY, args, { timeout: 30000 }, (err) => resolve(!err && fs.existsSync(out)));
    } catch { resolve(false); }
  });
}

// ---------- panel (akun layanan) ----------
let session = { token: null, userId: null, exp: 0 };
function jwtExp(token) {
  try {
    const p = JSON.parse(Buffer.from(String(token).split('.')[1], 'base64url').toString('utf8'));
    return p.exp ? p.exp * 1000 : 0;
  } catch { return 0; }
}
function loadPersistedSession() {
  try {
    const s = JSON.parse(fs.readFileSync(SESSION_FILE, 'utf8'));
    if (s.token && s.exp > Date.now() + 30000) return s;
  } catch {}
  return null;
}
async function panelFetch(p, { method = 'GET', body, token, userId } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) { headers['Authorization'] = 'Bearer ' + token; if (userId) headers['New-Api-User'] = String(userId); }
  const r = await fetch(PANEL + p, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  try { return await r.json(); } catch { return null; }
}
async function panelLogin() {
  // Jalur utama (28 Nov 2026): access token permanen akun layanan
  // (users.access_token; tersimpan di secrets sebagai panel_access_token).
  // Tidak lewat login sesi — kebal kedaluwarsa sesi & Turnstile di halaman login.
  if (SECRETS.panel_access_token) {
    session = { token: SECRETS.panel_access_token, userId: Number(SECRETS.panel_user_id) || 7, exp: Date.now() + 365 * 24 * 3600 * 1000 };
    return session;
  }
  if (session.token && Date.now() < session.exp) return session;
  const persisted = loadPersistedSession();
  if (persisted) { session = persisted; return session; }
  const r = await panelFetch('/api/user/login', { method: 'POST', body: { username: SECRETS.panel_user, password: SECRETS.panel_password } });
  const d = r && r.data;
  if (!r || !r.success || !d || !d.access_token) return null;
  const exp = jwtExp(d.access_token);
  session = { token: d.access_token, userId: (d.user && d.user.id) || null, exp: exp ? exp - 60000 : Date.now() + 25 * 60000 };
  try { fs.writeFileSync(SESSION_FILE, JSON.stringify(session), { mode: 0o600 }); } catch {}
  return session;
}

// Sama seperti store.mjs bot: buat kode redeem via API resmi panel.
async function createRedeemCode(rp) {
  const s = await panelLogin();
  if (!s) return { ok: false, error: 'login layanan ke panel gagal' };
  const quota = Math.round(rp * RP_PER_UNIT);
  const name = 'WEB-' + new Date().toISOString().slice(0, 10) + '-' + Math.floor(Math.random() * 900 + 100);
  const r = await panelFetch('/api/redemption/', { method: 'POST', token: s.token, userId: s.userId, body: { name, quota, count: 1, expired_time: 0 } });
  if (!r || !r.success) {
    // Sesi mungkin dicabut/kadaluwarsa — buang sesi persisten, coba sekali lagi.
    session = { token: null, userId: null, exp: 0 };
    try { fs.unlinkSync(SESSION_FILE); } catch {}
    const s2 = await panelLogin();
    if (!s2) return { ok: false, error: (r && r.message) || 'panel menolak pembuatan kode' };
    const r2 = await panelFetch('/api/redemption/', { method: 'POST', token: s2.token, userId: s2.userId, body: { name, quota, count: 1, expired_time: 0 } });
    if (!r2 || !r2.success) return { ok: false, error: (r2 && r2.message) || 'panel menolak pembuatan kode' };
    return extractKey(r2, s2, name, quota);
  }
  return extractKey(r, s, name, quota);
}
async function extractKey(r, s, name, quota) {
  let keys = [];
  if (Array.isArray(r.data)) keys = r.data.map((x) => (typeof x === 'string' ? x : x && x.key)).filter(Boolean);
  if (!keys.length && r.data && typeof r.data === 'object' && r.data.key) keys = [r.data.key];
  if (!keys.length) {
    const list = await panelFetch('/api/redemption/?p=1&size=20', { token: s.token, userId: s.userId });
    keys = (((list && list.data && list.data.items) || []).filter((x) => x.name === name && x.quota === quota).map((x) => x.key));
  }
  if (!keys.length) return { ok: false, error: 'kode dibuat tapi kuncinya tidak terbaca dari panel' };
  return { ok: true, key: keys[0], quota, name };
}

// Kredit kuota langsung ke akun panel tujuan (sub-akun hype) via API admin.
// Pembeli tidak pernah login ke akun bayangan, jadi kode redeem tidak bisa
// dipakai untuk kategori hype.
async function addQuotaPanel(userId, rp) {
  const s = await panelLogin();
  if (!s) return { ok: false, error: 'login layanan ke panel gagal' };
  const quota = Math.round(rp * RP_PER_UNIT);
  const r = await panelFetch('/api/user/manage', {
    method: 'POST', token: s.token, userId: s.userId,
    body: { id: Number(userId), action: 'add_quota', mode: 'add', value: quota },
  });
  if (!r || !r.success) return { ok: false, error: (r && r.message) || 'panel menolak kredit kuota' };
  return { ok: true, quota };
}

// Pelunasan: buat kode, tandai lunas. Dipakai jalur OCR otomatis & admin.
async function fulfill(order, via) {
  if (order.kategori === 'hype') {
    const r = await addQuotaPanel(order.targetUserId || order.userId, order.nominal);
    if (!r.ok) return r;
    order.status = 'paid'; order.paidAt = Date.now(); order.code = ''; order.via = via;
    save();
    genStrukPng(order);
    return { ok: true, key: '' };
  }
  const r = await createRedeemCode(order.nominal);
  if (!r.ok) return r;
  order.status = 'paid'; order.paidAt = Date.now(); order.code = r.key; order.via = via;
  save();
  genStrukPng(order);
  return { ok: true, key: r.key };
}

// Pelunasan order eksternal (toko nokos): TIDAK membuat kode redeem panel —
// tandai lunas lalu kabari toko lewat callback bertanda-tangan HMAC. Kalau
// callback gagal setelah 3x percobaan, toko tetap bisa menarik status lunas
// lewat GET /ext/orders/:id (jalur polling halaman deposit).
async function fulfillExt(order, via) {
  order.status = 'paid'; order.paidAt = Date.now(); order.via = via;
  save();
  await notifyExt(order);
  return { ok: true };
}
async function notifyExt(order) {
  if (!SECRETS.ext_secret) return false;
  const payload = JSON.stringify({ orderId: order.id, ref: order.ref, nominal: order.nominal, total: order.total, via: order.via, paidAt: order.paidAt });
  const sig = createHmac('sha256', String(SECRETS.ext_secret)).update(order.id + '.' + order.nominal + '.' + order.paidAt).digest('hex');
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch('http://127.0.0.1:3120/internal/wangpay-paid', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-signature': sig }, body: payload });
      if (r.ok) return true;
    } catch {}
    await new Promise((r) => setTimeout(r, 1000 * (i + 1)));
  }
  return false;
}
async function fulfillAny(order, via) {
  if (order.kind === 'ext') return fulfillExt(order, via);
  // Order web-api (website token dua saldo): kredit saldo dilakukan web-api
  // sendiri lewat poller status. WangPay hanya menandai lunas — JANGAN
  // menerbitkan kode redeem / kredit panel (anti kredit dobel, 13 Des 2026).
  if (order.source === 'web-api') {
    order.status = 'paid'; order.paidAt = Date.now(); order.code = ''; order.via = via;
    save();
    genStrukPng(order);
    return { ok: true, key: '' };
  }
  return fulfill(order, via);
}

// ---------- auth user panel (dari browser) ----------
const tokenCache = new Map(); // sha256(token) -> {user, until}
async function validateUser(req) {
  const auth = req.headers['authorization'] || '';
  const m = auth.match(/^Bearer\s+(.+)$/i);
  if (!m) return null;
  const token = m[1].trim();
  const h = createHash('sha256').update(token).digest('hex');
  const hit = tokenCache.get(h);
  if (hit && hit.until > Date.now()) return hit.user;
  try {
    const headers = { Authorization: 'Bearer ' + token };
    const uid = req.headers['new-api-user'];
    if (uid) headers['New-Api-User'] = String(uid);
    const r = await fetch(PANEL + '/api/user/self', { headers });
    const j = await r.json();
    if (!j || !j.success || !j.data) return null;
    const user = { id: j.data.id, username: j.data.username, role: j.data.role };
    tokenCache.set(h, { user, until: Date.now() + 30000 });
    return user;
  } catch { return null; }
}

// ---------- http ----------
function json(res, code, obj) {
  const s = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(s) });
  res.end(s);
}
function readBody(req, limit = 8 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(new Error('body terlalu besar')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
async function readJson(req) {
  const buf = await readBody(req);
  if (!buf.length) return {};
  return JSON.parse(buf.toString('utf8'));
}
function adminOk(req, url) {
  // Token admin HANYA lewat header — jangan lewat query URL (?t=),
  // karena URL tercatat di log nginx & riwayat browser. Halaman admin
  // sendiri membaca ?t= di sisi klien lalu mengirimnya sebagai header,
  // jadi tautan lama tetap berfungsi tanpa URL jadi kredensial di API.
  const t = req.headers['x-admin-token'] || '';
  const a = Buffer.from(String(t)); const b = Buffer.from(String(SECRETS.admin_token || ''));
  return a.length === b.length && a.length > 0 && timingSafeEqual(a, b);
}
// Akses admin: (a) token khusus lewat ?t=/x-admin-token (tautan lama
// tetap berlaku), ATAU (b) sesi panel — Bearer access_token panel yang
// pemiliknya role admin/root (>=10), diverifikasi via validateUser.
// Jalur (b) yang membuat tombol "Panel Admin Top Up" di Wallet bisa
// membuka halaman ini tanpa token nempel di URL.
async function adminAuth(req, url) {
  if (adminOk(req, url)) return { via: 'token' };
  const u = await validateUser(req);
  if (u && u.role >= 10) return { via: 'panel', user: u };
  return null;
}

// Halaman admin = cangkang statis: TIDAK memuat data order dan TIDAK
// memuat rahasia apa pun (token admin lama sempat tertanam di tautan
// bukti pada versi render-server — itu sebabnya halaman ini sekarang
// dirender di klien). Data dimuat dari /pay/admin/orders yang digerbang
// adminAuth; bukti dibuka lewat fetch ber-kredensial yang sama.
function adminPageHtml() {
  const css = `
    * { box-sizing: border-box; }
    body { margin: 0; min-height: 100vh; color: #eaf6ff; font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; background: #02060f; }
    body::before { content: ""; position: fixed; inset: -12%; z-index: 0; pointer-events: none;
      background: radial-gradient(ellipse 90% 55% at 85% -10%, rgba(34,211,238,.28), transparent 60%), radial-gradient(ellipse 70% 50% at -10% 100%, rgba(2,132,199,.30), transparent 60%), radial-gradient(ellipse 55% 40% at 110% 85%, rgba(56,189,248,.16), transparent 65%), linear-gradient(180deg,#02060f,#03101f 55%,#02060f);
      animation: auroraPan 8s ease-in-out infinite alternate; }
    body::after { content: ""; position: fixed; inset: 0; z-index: 0; pointer-events: none; opacity: .5;
      background-image: repeating-linear-gradient(115deg, transparent 0 148px, rgba(56,189,248,.28) 148px 151px, transparent 151px 300px), repeating-linear-gradient(115deg, transparent 0 66px, rgba(125,211,252,.12) 66px 68px, transparent 68px 300px);
      background-size: 300px 300px, 300px 300px; animation: streakFlow 3.2s linear infinite; }
    @keyframes auroraPan { from { transform: translate3d(-3.5%,-1%,0) scale(1); } to { transform: translate3d(4%,-4%,0) scale(1.12); } }
    @keyframes streakFlow { from { background-position: 0 0, 0 0; } to { background-position: 300px 0, 150px 0; } }
    .wrap { position: relative; z-index: 1; max-width: 1080px; margin: 0 auto; padding: 26px 18px 56px; }
    header.bar { display: flex; align-items: center; gap: 14px; padding: 14px 18px; border: 1px solid rgba(125,211,252,.25); border-radius: 16px;
      background: rgba(5,11,24,.55); backdrop-filter: blur(14px) saturate(140%); }
    header.bar img { width: 42px; height: 42px; border-radius: 10px; }
    header.bar .t1 { font-size: 17px; font-weight: 800; letter-spacing: .01em; }
    header.bar .t2 { font-size: 12.5px; color: #a9c4de; letter-spacing: .07em; text-transform: uppercase; }
    header.bar a.back { margin-left: auto; color: #7dd3fc; font-size: 13.5px; text-decoration: none; border: 1px solid rgba(125,211,252,.35); padding: 8px 14px; border-radius: 999px; white-space: nowrap; }
    header.bar a.back:hover { background: rgba(56,189,248,.14); }
    section.card { margin-top: 18px; padding: 20px 22px; border-radius: 16px; border: 1px solid rgba(125,211,252,.28);
      background: linear-gradient(160deg, rgba(23,42,71,.78), rgba(10,21,38,.72)); box-shadow: 0 18px 44px rgba(2,6,17,.5); }
    h2 { margin: 0 0 6px; font-size: 18px; }
    .sub { margin: 0 0 14px; color: #a9c4de; font-size: 13.5px; }
    .tblwrap { overflow-x: auto; }
    table { border-collapse: collapse; width: 100%; min-width: 720px; }
    th { text-align: left; font-size: 12px; letter-spacing: .06em; text-transform: uppercase; color: #7dd3fc; padding: 8px 10px; border-bottom: 1px solid rgba(125,211,252,.30); }
    td { padding: 9px 10px; font-size: 13.5px; border-bottom: 1px solid rgba(125,211,252,.12); vertical-align: middle; }
    tr:last-child td { border-bottom: 0; }
    .dim { color: #a9c4de; }
    .empty { color: #a9c4de; text-align: center; padding: 18px 10px; }
    .pill { display: inline-block; font-size: 12px; font-weight: 700; padding: 3px 10px; border-radius: 999px; border: 1px solid rgba(125,211,252,.4); color: #bae6fd; white-space: nowrap; }
    .pill-paid { border-color: rgba(74,222,128,.55); color: #86efac; }
    .pill-review { border-color: rgba(245,185,63,.6); color: #fcd34d; }
    .pill-pending { border-color: rgba(125,211,252,.5); color: #7dd3fc; }
    .pill-expired, .pill-cancelled, .pill-replaced, .pill-failed { border-color: rgba(148,163,184,.45); color: #cbd5e1; }
    .acts { white-space: nowrap; }
    .btn { display: inline-block; font: inherit; font-size: 13px; font-weight: 700; padding: 7px 13px; border-radius: 9px; border: 0; cursor: pointer; text-decoration: none; }
    .btn-ok { background: linear-gradient(92deg,#38bdf8,#0284c7); color: #032536; }
    .btn-ok:hover { filter: brightness(1.1); }
    .btn-no { background: rgba(248,113,113,.14); color: #fca5a5; border: 1px solid rgba(248,113,113,.45); }
    .btn-no:hover { background: rgba(248,113,113,.22); }
    .btn-ghost { background: rgba(255,255,255,.07); color: #e0f2fe; border: 1px solid rgba(125,211,252,.35); }
    .btn-ghost:hover { background: rgba(255,255,255,.13); }
    .notice { margin-top: 18px; padding: 16px 18px; border-radius: 16px; border: 1px solid rgba(245,185,63,.5); background: rgba(245,185,63,.08); color: #fde68a; font-size: 14px; line-height: 1.6; }
    .notice a { color: #7dd3fc; }
    footer { margin-top: 22px; text-align: center; color: #7d9bb8; font-size: 12.5px; }
  `;
  const js = `
    var HEADERS = null;
    function rp(n) { return "Rp" + Number(n || 0).toLocaleString("id-ID"); }
    function esc(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }
    function pill(o) { return '<span class="pill pill-' + o.status + '">' + o.status + (o.via ? " · " + esc(o.via) : "") + "</span>"; }
    function rowHtml(o, withActs) {
      var acts = "";
      if (withActs) {
        acts = (o.hasProof ? '<button class="btn btn-ghost" data-proof="' + o.id + '">Lihat Bukti</button> ' : "") +
          '<button class="btn btn-ok" data-act="approve" data-id="' + o.id + '">Setujui</button> ' +
          '<button class="btn btn-no" data-act="reject" data-id="' + o.id + '">Tolak</button>';
      }
      if (o.status === "paid") acts += '<button class=\"btn btn-ghost\" data-struk=\"' + o.id + '\">Struk</button>';
      return "<tr><td><strong>" + o.id + "</strong></td><td>" + esc(o.username) + ' <span class="dim">(' + o.userId + ")</span></td><td>" + rp(o.nominal) +
        "</td><td>" + rp(o.total) + "</td><td>" + pill(o) + '</td><td class="dim">' + new Date(o.createdAt).toLocaleString("id-ID") +
        (o.ocrText ? '<details><summary>Teks OCR</summary><pre style="white-space:pre-wrap;max-width:340px">' + esc(o.ocrText) + "</pre></details>" : "") +
        (o.proofCode ? '<div>Kode struk: ' + esc(o.proofCode) + "</div>" : "") +
        '</td><td class="acts">' + acts + "</td></tr>";
    }
    function fill(id, list, withActs) {
      document.getElementById(id).innerHTML = list.length ? list.map(function (o) { return rowHtml(o, withActs); }).join("") : '<tr><td colspan="7" class="empty">Tidak ada order.</td></tr>';
    }
    async function resolveHeaders() {
      var t = new URLSearchParams(location.search).get("t");
      if (t) return { "x-admin-token": t };
      try {
        var r = await fetch("/api/user/auth/refresh", { method: "POST", credentials: "same-origin" });
        var j = await r.json();
        var tok = j && j.data && j.data.access_token;
        if (tok) return { "Authorization": "Bearer " + tok };
      } catch (e) {}
      return null;
    }
    async function load() {
      HEADERS = await resolveHeaders();
      var box = document.getElementById("wp-content");
      var note = document.getElementById("wp-notice");
      if (!HEADERS) { box.style.display = "none"; note.style.display = "block"; return; }
      var r = await fetch("/pay/admin/orders", { headers: HEADERS });
      if (!r.ok) { box.style.display = "none"; note.style.display = "block"; return; }
      var j = await r.json();
      document.getElementById("wp-review-count").textContent = "(" + j.review.length + ")";
      fill("wp-review-body", j.review, true);
      fill("wp-recent-body", j.recent, false);
      box.style.display = "block"; note.style.display = "none";
    }
    async function act(a, id) {
      if (!confirm(a + " order " + id + "?")) return;
      var r = await fetch("/pay/admin/" + a, { method: "POST", headers: Object.assign({ "Content-Type": "application/json" }, HEADERS || {}), body: JSON.stringify({ id: id }) });
      var j = await r.json();
      alert(j.ok ? "Berhasil: " + (j.order ? j.order.status : "") : "Gagal: " + j.error);
      if (j.ok) load();
    }
    async function viewStruk(id) {
      var r = await fetch("/pay/admin/struk/" + id, { headers: HEADERS || {} });
      if (!r.ok) { alert("Struk tidak bisa dibuka."); return; }
      var b = await r.blob();
      window.open(URL.createObjectURL(b), "_blank");
    }
    async function viewProof(id) {
      var r = await fetch("/pay/admin/proof/" + id, { headers: HEADERS || {} });
      if (!r.ok) { alert("Bukti tidak bisa dibuka."); return; }
      var b = await r.blob();
      window.open(URL.createObjectURL(b), "_blank");
    }
    document.addEventListener("click", function (e) {
      var b = e.target.closest("[data-act],[data-proof],[data-struk]");
      if (!b) return;
      if (b.dataset.act) act(b.dataset.act, b.dataset.id);
      else if (b.dataset.proof) viewProof(b.dataset.proof);
      else if (b.dataset.struk) viewStruk(b.dataset.struk);
    });
    load();
  `;
  return '<!doctype html><html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>WangPay Admin — TOKO KAMU</title><style>' + css + '</style></head><body>' +
    '<div class="wrap">' +
    '<header class="bar"><img src="/logo.png" alt="TOKO KAMU"><div><div class="t1">WangPay Admin</div><div class="t2">TOKO KAMU · Top Up QRIS Website</div></div>' +
    '<a class="back" href="/">Kembali ke Panel</a></header>' +
    '<div id="wp-notice" class="notice" style="display:none">Halaman ini khusus admin. Masuk dulu ke panel sebagai admin, lalu muat ulang halaman ini — atau buka lewat tautan bertoken yang dipegang pemilik.</div>' +
    '<div id="wp-content" style="display:none">' +
    '<section class="card"><h2>Antrean Konfirmasi Manual <span id="wp-review-count"></span></h2>' +
    '<p class="sub">Order di atas batas otomatis atau yang buktinya belum lolos cek. Periksa bukti pembayaran, lalu setujui untuk membuatkan kode redeem ke akun pembeli.</p>' +
    '<div class="tblwrap"><table><tr><th>ID</th><th>User</th><th>Nominal</th><th>Total Bayar</th><th>Status</th><th>Dibuat</th><th>Aksi</th></tr><tbody id="wp-review-body"></tbody></table></div></section>' +
    '<section class="card"><h2>20 Order Terakhir</h2>' +
    '<div class="tblwrap"><table><tr><th>ID</th><th>User</th><th>Nominal</th><th>Total Bayar</th><th>Status</th><th>Dibuat</th><th></th></tr><tbody id="wp-recent-body"></tbody></table></div></section>' +
    '</div>' +
    '<footer>WangPay · layanan top-up QRIS TOKO KAMU</footer>' +
    '</div>' +
    '<script>' + js + '</' + 'script>' +
    '</body></html>';
}

// ---------- penautan akun WhatsApp (bot Senja) ----------
// Kode sekali pakai: diterbitkan dari sesi panel buyer (berlaku 10
// menit), lalu ditukar bot lewat endpoint admin menjadi identitas
// akun — dasar penautan JID WhatsApp <-> akun panel (Tahap 1).
const LINK_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
function newLinkCode() {
  let s = '';
  for (let i = 0; i < 6; i++) s += LINK_ALPHABET[randomInt(LINK_ALPHABET.length)];
  return s;
}
function sweepLinkCodes() {
  const now = Date.now();
  const before = db.linkCodes.length;
  db.linkCodes = db.linkCodes.filter((x) => x.expiresAt > now);
  if (db.linkCodes.length !== before) save();
}
function maskWa(jid) {
  const n = String(jid || '').split('@')[0];
  return n.length > 8 ? n.slice(0, 4) + '••••' + n.slice(-4) : n;
}

function publicOrder(o) {
  if (!o) return null;
  const out = {
    id: o.id, username: o.username, nominal: o.nominal, unik: o.unik, total: o.total, status: o.status,
    createdAt: o.createdAt, expiresAt: o.expiresAt, paidAt: o.paidAt, via: o.via,
    kategori: o.kategori || 'murmer',
  };
  if (o.status === 'paid') out.code = o.code;
  if (o.kind) { out.kind = o.kind; out.ref = o.ref; }
  if (o.status === 'paid') out.struk = '/pay/api/orders/' + o.id + '/struk';
  if (o.gobizTxId) out.gobizTxId = o.gobizTxId;
  if (o.note) out.note = o.note;
  return out;
}
// Kunci proses per order: satu order hanya boleh diproses satu request
// pada satu waktu. Tanpa ini, dua upload bukti berbeda dari pembayaran
// yang sama (atau admin double-klik Setujui) yang masuk bersamaan bisa
// sama-sama lolos dan membuat DUA kode redeem untuk satu pembayaran.
const orderLocks = new Set(); // orderId
const createThrottle = new Map(); // userId -> [timestamps]
function throttled(userId) {
  const now = Date.now();
  const arr = (createThrottle.get(userId) || []).filter((t) => now - t < 10 * 60000);
  arr.push(now); createThrottle.set(userId, arr);
  return arr.length > 20;
}

// Gerbang rute eksternal (toko nokos): secret bersama di header, dibandingkan
// timing-safe. Secret hanya ada di secrets.json WangPay + config toko (0600).
function extOk(req) {
  const s = SECRETS.ext_secret;
  if (!s) return false;
  const got = String(req.headers['x-ext-secret'] || '');
  const a = Buffer.from(got), b = Buffer.from(String(s));
  return a.length === b.length && timingSafeEqual(a, b);
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://127.0.0.1');
    let p = url.pathname;
    if (p.startsWith('/pay/')) p = p.slice(4);
    if (p === '/pay') p = '/';
    const parts = p.split('/').filter(Boolean);

    if (p === '/health') return json(res, 200, { ok: true, service: 'wangpay' });

    // ----- admin -----
    if (parts[0] === 'admin') {
      // Halaman (cangkang) disajikan tanpa gerbang: isinya statis, tanpa
      // data dan tanpa rahasia. Semua data & aksi tetap digerbang.
      if (req.method === 'GET' && parts.length === 1) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end(adminPageHtml());
      }
      const auth = await adminAuth(req, url);
      if (!auth) return json(res, 403, { ok: false, error: 'akses admin ditolak' });
      if (req.method === 'GET' && parts[1] === 'orders' && parts[2] === 'paid') {
        const since = Number(new URL(req.url, 'http://x').searchParams.get('since')) || 0;
        const list = db.orders
          .filter((o) => o.status === 'paid' && (o.paidAt || 0) > since)
          .map((o) => ({ id: o.id, userId: o.userId, username: o.username, nominal: o.nominal, total: o.total, paidAt: o.paidAt, via: o.via || '', kategori: o.kategori || 'murmer', source: o.source || '' }));
        return json(res, 200, { ok: true, orders: list });
      }
      if (req.method === 'POST' && parts[1] === 'orders' && parts[2] === 'create') {
        const body = await readJson(req).catch(() => ({}));
        const userId = Number(body.userId) || 0;
        const nominal = Math.round(Number(body.nominal) || 0);
        if (!userId) return json(res, 400, { ok: false, error: 'userId wajib' });
        if (nominal < 1000 || nominal > 2000000) return json(res, 400, { ok: false, error: 'nominal di luar batas (1000-2000000)' });
        const order = createOrder({ userId, username: String(body.username || ''), nominal, kategori: body.kategori, targetUserId: body.targetUserId });
        order.source = String(body.source || 'bot');
        save();
        await genQrPng(order.total, path.join(QR_DIR, order.id + '-' + userId + '.png'));
        return json(res, 200, { ok: true, order: publicOrder(order) });
      }
      if (req.method === 'GET' && parts[1] === 'orders' && parts.length === 3 && parts[2] !== 'paid') {
        sweepExpired();
        const o = db.orders.find((x) => x.id === parts[2]);
        if (!o) return json(res, 404, { ok: false, error: 'order tidak ditemukan' });
        return json(res, 200, { ok: true, order: { id: o.id, status: o.status, nominal: o.nominal, total: o.total, paidAt: o.paidAt, via: o.via || '', expiresAt: o.expiresAt, username: o.username, userId: o.userId, source: o.source || '', code: o.code || '', kategori: o.kategori || 'murmer', targetUserId: o.targetUserId || o.userId } });
      }
      if (req.method === 'GET' && parts[1] === 'orders') {
        sweepExpired();
        const pub = (o) => Object.assign(publicOrder(o), { username: o.username, userId: o.userId, hasProof: !!o.proofFile, ocrText: o.ocrText || '', proofCode: o.proofCode || '' });
        return json(res, 200, {
          ok: true,
          review: db.orders.filter((o) => o.status === 'review').slice().reverse().map(pub),
          recent: db.orders.slice(-20).reverse().map(pub),
        });
      }
      if (parts[1] === 'proof' && parts[2]) {
        const o = db.orders.find((x) => x.id === parts[2]);
        if (!o || !o.proofFile) return json(res, 404, { ok: false, error: 'bukti tidak ada' });
        const fp = path.join(PROOF_DIR, o.proofFile);
        if (!fs.existsSync(fp)) return json(res, 404, { ok: false, error: 'berkas bukti hilang' });
        res.writeHead(200, { 'Content-Type': 'image/png' });
        return res.end(fs.readFileSync(fp));
      }
      if (req.method === 'GET' && parts[1] === 'struk' && parts[2]) {
        const o = db.orders.find((x) => x.id === parts[2]);
        if (!o || o.status !== 'paid') return json(res, 404, { ok: false, error: 'struk tidak ada' });
        const fp = path.join(STRUK_DIR, o.id + '.png');
        if (!fs.existsSync(fp)) { const ok = await genStrukPng(o); if (!ok) return json(res, 502, { ok: false, error: 'struk gagal dibuat' }); }
        res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' });
        return res.end(fs.readFileSync(fp));
      }
      if (req.method === 'POST' && parts[1] === 'link' && parts[2] === 'verify') {
        const body = await readJson(req).catch(() => ({}));
        const code = String(body.code || '').trim().toUpperCase();
        sweepLinkCodes();
        const i = db.linkCodes.findIndex((x) => x.code === code);
        if (i < 0) return json(res, 404, { ok: false, error: 'kode tidak ditemukan atau sudah kedaluwarsa' });
        const rec = db.linkCodes[i];
        db.linkCodes.splice(i, 1); save();
        return json(res, 200, { ok: true, userId: rec.userId, username: rec.username });
      }
      if (req.method === 'POST' && parts[1] === 'link' && parts[2] === 'register') {
        const body = await readJson(req).catch(() => ({}));
        const userId = Number(body.userId) || 0;
        const jid = String(body.jid || '');
        if (!userId || !jid) return json(res, 400, { ok: false, error: 'userId dan jid wajib' });
        db.links = db.links.filter((x) => x.userId !== userId && x.jid !== jid);
        db.links.push({ userId, username: String(body.username || ''), jid, linkedAt: Date.now() });
        save();
        return json(res, 200, { ok: true });
      }
      if (req.method === 'POST' && parts[1] === 'link' && parts[2] === 'remove') {
        const body = await readJson(req).catch(() => ({}));
        const userId = Number(body.userId) || 0;
        const jid = String(body.jid || '');
        db.links = db.links.filter((x) => !((userId && x.userId === userId) || (jid && x.jid === jid)));
        save();
        return json(res, 200, { ok: true });
      }
      if (req.method === 'GET' && parts[1] === 'link' && parts[2] === 'list') {
        return json(res, 200, { ok: true, links: db.links });
      }
      if (req.method === 'POST' && parts[1] === 'gobiz-fulfill') {
        // Listener mutasi GoBiz (gobiz-listener): pelunasan otomatis dari
        // mutasi merchant yang cocok persis. Jalur fulfill yang sama dengan
        // admin/OCR, via dicatat 'gobiz' dan txId mutasi disimpan di order.
        // Nominal di atas AUTO_CAP TIDAK dilayani di sini: review manual.
        const body = await readJson(req).catch(() => ({}));
        const o = db.orders.find((x) => x.id === String(body.id || ''));
        if (!o) return json(res, 404, { ok: false, error: 'order tidak ketemu' });
        if (o.status !== 'review' && o.status !== 'pending' && o.status !== 'expired') return json(res, 400, { ok: false, error: 'status order: ' + o.status });
        if (o.nominal > AUTO_CAP) return json(res, 400, { ok: false, error: 'nominal di atas batas auto — review manual admin' });
        if (orderLocks.has(o.id)) return json(res, 409, { ok: false, error: 'order sedang diproses — tunggu sebentar' });
        orderLocks.add(o.id);
        try {
          const r = await fulfillAny(o, 'gobiz');
          if (!r.ok) return json(res, 502, { ok: false, error: r.error });
          if (body.txId) { o.gobizTxId = String(body.txId); save(); }
          return json(res, 200, { ok: true, order: publicOrder(o) });
        } finally { orderLocks.delete(o.id); }
      }
      if (req.method === 'POST' && (parts[1] === 'approve' || parts[1] === 'reject')) {
        const body = await readJson(req).catch(() => ({}));
        const o = db.orders.find((x) => x.id === String(body.id || ''));
        if (!o) return json(res, 404, { ok: false, error: 'order tidak ketemu' });
        if (parts[1] === 'reject') {
          if (o.status !== 'review' && o.status !== 'pending') return json(res, 400, { ok: false, error: 'status order: ' + o.status });
          o.status = 'cancelled'; o.note = 'ditolak admin'; save();
          return json(res, 200, { ok: true, order: publicOrder(o) });
        }
        if (o.status !== 'review' && o.status !== 'pending') return json(res, 400, { ok: false, error: 'status order: ' + o.status });
        if (orderLocks.has(o.id)) return json(res, 409, { ok: false, error: 'order sedang diproses — tunggu sebentar' });
        orderLocks.add(o.id);
        try {
          const r = await fulfillAny(o, 'manual');
          if (!r.ok) return json(res, 502, { ok: false, error: r.error });
          return json(res, 200, { ok: true, order: publicOrder(o) });
        } finally { orderLocks.delete(o.id); }
      }
      return json(res, 404, { ok: false, error: 'rute admin tidak dikenal' });
    }

    // ----- eksternal (toko nokos) -----
    if (parts[0] === 'ext') {
      if (!extOk(req)) return json(res, 403, { ok: false, error: 'akses eksternal ditolak' });
      sweepExpired();
      if (req.method === 'POST' && parts[1] === 'orders' && parts.length === 2) {
        const body = await readJson(req).catch(() => ({}));
        const nominal = parseNominal(body.nominal);
        const ref = String(body.ref || '').slice(0, 64);
        if (!ref) return json(res, 400, { ok: false, error: 'ref wajib' });
        if (!nominal || nominal < MIN_TOPUP) return json(res, 400, { ok: false, error: 'minimal top up ' + fmtRp(MIN_TOPUP) });
        if (nominal > MAX_TOPUP) return json(res, 400, { ok: false, error: 'maksimal ' + fmtRp(MAX_TOPUP) + ' per order' });
        const order = createOrder({ userId: 'nokos:' + ref, username: String(body.email || ''), nominal });
        order.kind = 'ext'; order.ref = ref; save();
        const png = path.join(QR_DIR, 'ext-' + order.id + '.png');
        const ok = await genQrPng(order.total, png);
        if (!ok) { order.status = 'failed'; save(); return json(res, 502, { ok: false, error: 'QR gagal dibuat — coba lagi' }); }
        return json(res, 200, { ok: true, order: publicOrder(order) });
      }
      if (parts[1] === 'orders' && parts[2]) {
        const order = db.orders.find((o) => o.id === parts[2] && o.kind === 'ext');
        if (!order) return json(res, 404, { ok: false, error: 'order tidak ketemu' });
        if (req.method === 'GET' && parts[3] === 'qr') {
          const png = path.join(QR_DIR, 'ext-' + order.id + '.png');
          if (!fs.existsSync(png)) return json(res, 404, { ok: false, error: 'QR tidak ada' });
          res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' });
          return res.end(fs.readFileSync(png));
        }
        if (req.method === 'GET' && parts.length === 3) {
          return json(res, 200, { ok: true, order: publicOrder(order) });
        }
        if (req.method === 'POST' && parts[3] === 'cancel') {
          if (order.status !== 'pending') return json(res, 400, { ok: false, error: 'status order: ' + order.status });
          order.status = 'cancelled'; save();
          return json(res, 200, { ok: true, order: publicOrder(order) });
        }
      }
      return json(res, 404, { ok: false, error: 'rute eksternal tidak dikenal' });
    }

    // ----- api user -----
    if (parts[0] === 'api') {
      const user = await validateUser(req);
      if (!user) return json(res, 401, { ok: false, error: 'sesi panel tidak valid — muat ulang halaman' });
      sweepExpired();

      if (req.method === 'POST' && parts[1] === 'link' && parts[2] === 'code' && parts.length === 3) {
        sweepLinkCodes();
        db.linkCodes = db.linkCodes.filter((x) => x.userId !== user.id);
        const code = newLinkCode();
        const rec = { code, userId: user.id, username: user.username, createdAt: Date.now(), expiresAt: Date.now() + 10 * 60 * 1000 };
        db.linkCodes.push(rec); save();
        return json(res, 200, { ok: true, code, expiresAt: rec.expiresAt });
      }
      if (req.method === 'GET' && parts[1] === 'link' && parts[2] === 'status' && parts.length === 3) {
        const rec = db.links.find((x) => x.userId === user.id);
        return json(res, 200, { ok: true, linked: !!rec, wa: rec ? maskWa(rec.jid) : null, linkedAt: rec ? rec.linkedAt : null });
      }
      if (req.method === 'POST' && parts[1] === 'link' && parts[2] === 'unlink' && parts.length === 3) {
        db.links = db.links.filter((x) => x.userId !== user.id);
        save();
        return json(res, 200, { ok: true });
      }

      if (req.method === 'POST' && parts[1] === 'orders' && parts.length === 2) {
        if (throttled(user.id)) return json(res, 429, { ok: false, error: 'terlalu banyak order — tunggu beberapa menit' });
        const body = await readJson(req).catch(() => ({}));
        const nominal = parseNominal(body.nominal);
        if (!nominal) return json(res, 400, { ok: false, error: 'format nominal tidak dikenal' });
        if (nominal < MIN_TOPUP) return json(res, 400, { ok: false, error: 'minimal top up ' + fmtRp(MIN_TOPUP) });
        if (nominal > MAX_TOPUP) return json(res, 400, { ok: false, error: 'maksimal ' + fmtRp(MAX_TOPUP) + ' per order' });
        if (body.kategori === 'hype') return json(res, 400, { ok: false, error: 'top up saldo hype lewat halaman saldo' });
        const order = createOrder({ userId: user.id, username: user.username, nominal, kategori: 'murmer' });
        const png = path.join(QR_DIR, order.id + '-' + user.id + '.png');
        const ok = await genQrPng(order.total, png);
        if (!ok) { order.status = 'failed'; save(); return json(res, 502, { ok: false, error: 'QR gagal dibuat — coba lagi' }); }
        return json(res, 200, { ok: true, order: publicOrder(order) });
      }

      if (req.method === 'GET' && parts[1] === 'orders' && parts[2] === 'mine') {
        const mine = db.orders.filter((o) => o.userId === user.id).slice(-1)[0];
        return json(res, 200, { ok: true, order: publicOrder(mine || null) });
      }

      if (parts[1] === 'orders' && parts[2]) {
        const order = db.orders.find((o) => o.id === parts[2]);
        if (!order || order.userId !== user.id) return json(res, 404, { ok: false, error: 'order tidak ketemu' });

        if (req.method === 'GET' && parts[3] === 'qr') {
          const png = path.join(QR_DIR, order.id + '-' + user.id + '.png');
          if (!fs.existsSync(png)) return json(res, 404, { ok: false, error: 'QR tidak ada' });
          res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' });
          return res.end(fs.readFileSync(png));
        }
        if (req.method === 'GET' && parts[3] === 'struk') {
          if (order.status !== 'paid') return json(res, 400, { ok: false, error: 'order belum lunas' });
          const png = path.join(STRUK_DIR, order.id + '.png');
          if (!fs.existsSync(png)) { const ok = await genStrukPng(order); if (!ok) return json(res, 502, { ok: false, error: 'struk gagal dibuat' }); }
          res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' });
          return res.end(fs.readFileSync(png));
        }
        if (req.method === 'GET' && parts.length === 3) {
          return json(res, 200, { ok: true, order: publicOrder(order) });
        }
        if (req.method === 'POST' && parts[3] === 'proof') {
          if (order.status !== 'pending') return json(res, 400, { ok: false, error: 'order statusnya ' + order.status });
          if (orderLocks.has(order.id)) return json(res, 409, { ok: false, error: 'bukti order ini sedang diproses — tunggu sebentar' });
          orderLocks.add(order.id);
          try {
          const body = await readJson(req).catch(() => ({}));
          const b64 = String(body.image_base64 || '').replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, '');
          if (!b64) return json(res, 400, { ok: false, error: 'gambar bukti kosong' });
          const buf = Buffer.from(b64, 'base64');
          if (!buf.length || buf.length > 6 * 1024 * 1024) return json(res, 400, { ok: false, error: 'ukuran gambar tidak wajar' });
          order.proofTries = (order.proofTries || 0) + 1;
          const hash = proofHash(buf);
          const proofName = order.id + '-' + order.proofTries + '.png';
          try { fs.writeFileSync(path.join(PROOF_DIR, proofName), buf, { mode: 0o600 }); order.proofFile = proofName; } catch {}
          order.proofHash = hash;
          // Hash dicatat untuk SEMUA upload, bukan cuma yang lolos auto —
          // struk yang sama tidak bisa dipakai ulang di order lain.
          const sudahPernah = db.proofHashes.includes(hash);
          if (!sudahPernah) db.proofHashes.push(hash);
          save();
          if (sudahPernah) {
            return json(res, 200, { ok: true, order: publicOrder(order), checks: null, message: 'Screenshot ini sudah pernah dipakai untuk verifikasi — kirim screenshot bukti pembayaran yang baru.' });
          }
          if (order.proofTries > 3) {
            order.status = 'review'; order.note = 'bukti ' + order.proofTries + 'x belum lolos — menunggu admin'; save();
            return json(res, 200, { ok: true, order: publicOrder(order), checks: null, message: 'Bukti diteruskan ke admin untuk dicek manual.' });
          }
          const tmp = path.join(PROOF_DIR, 'ocr-' + order.id + '-' + Date.now() + '.png');
          fs.writeFileSync(tmp, buf);
          const text = await ocrImage(tmp);
          try { fs.unlinkSync(tmp); } catch {}
          if (text) order.ocrText = text.slice(0, 4000);
          const checks = text ? checkProof(text, order) : { ok: false, amounts: [], nominalPas: false, merchantPas: false, suksesPas: false, tanggalStruk: null, tanggalPas: true, kodeStruk: null, kodePas: true, kodeValid: null };
          let kodeDipakai = false;
          if (checks.kodeValid) {
            const kodeLain = db.proofCodes.filter((c) => c.orderId !== order.id);
            kodeDipakai = kodePernahDipakai(checks.kodeValid, kodeLain.map((c) => c.code));
            if (!kodeDipakai) {
              db.proofCodes = kodeLain.concat([{ code: checks.kodeValid, orderId: order.id }]);
              order.proofCode = checks.kodeValid;
              save();
            }
          }
          if (checks.ok && !kodeDipakai && order.nominal <= AUTO_CAP) {
            save();
            const r = await fulfillAny(order, 'screenshot');
            if (!r.ok) {
              order.status = 'review'; order.note = 'bukti lolos tapi pembuatan kode gagal: ' + r.error; save();
              return json(res, 502, { ok: false, error: 'Bukti valid tapi kode gagal dibuat — sudah diteruskan ke admin.', order: publicOrder(order) });
            }
            return json(res, 200, { ok: true, order: publicOrder(order), checks });
          }
          if (checks.ok && !kodeDipakai && order.nominal > AUTO_CAP) {
            order.status = 'review'; order.note = 'bukti lolos OCR, nominal di atas batas auto ' + fmtRp(AUTO_CAP); save();
            return json(res, 200, { ok: true, order: publicOrder(order), checks, message: 'Bukti cocok, tapi nominal di atas batas otomatis — menunggu konfirmasi admin.' });
          }
          order.note = !checks.tanggalPas ? 'tanggal struk beda hari dengan tanggal order (percobaan ' + order.proofTries + ')' : (!checks.kodePas ? 'kode transaksi struk tidak valid (percobaan ' + order.proofTries + ')' : (kodeDipakai ? 'kode transaksi struk sudah pernah dipakai di order lain (percobaan ' + order.proofTries + ')' : 'cek bukti belum lolos (percobaan ' + order.proofTries + ')')); save();
          return json(res, 200, { ok: true, order: publicOrder(order), checks, message: 'Cek otomatis belum lolos semua — pastikan total bayar persis dan screenshot jelas, atau tunggu admin.' });
          } finally { orderLocks.delete(order.id); }
        }
      }
      return json(res, 404, { ok: false, error: 'rute tidak ada' });
    }

    return json(res, 404, { ok: false, error: 'tidak ditemukan' });
  } catch (e) {
    return json(res, 500, { ok: false, error: 'kesalahan server: ' + (e && e.message ? e.message : 'unknown') });
  }
});

function escapeHtml(s) {
  return String(s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

fs.mkdirSync(QR_DIR, { recursive: true });
fs.mkdirSync(PROOF_DIR, { recursive: true });
fs.mkdirSync(STRUK_DIR, { recursive: true });
server.listen(PORT, '127.0.0.1', () => {
  console.log('wangpay jalan di 127.0.0.1:' + PORT);
});
