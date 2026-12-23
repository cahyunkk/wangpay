// gobiz-listener — pencocok mutasi GoBiz untuk WangPay.
// Prinsip keamanan:
// - Polling API GoBiz PALING SERING 1 siklus per 60 detik, dan HANYA saat ada
//   order WangPay berstatus pending/review di dalam jendela waktunya.
//   Tanpa order menunggu: nol panggilan ke GoBiz (hanya baca data.json lokal).
// - TIDAK PERNAH login otomatis. Hanya memakai token cache yang masih valid
//   (divalidasi dulu tanpa memicu login). Access token kadaluarsa dicoba
//   di-refresh SEKALI memakai refresh_token tersimpan (bukan login, tanpa
//   OTP — patch 2 Des 2026). Refresh gagal / tidak ada refresh_token ->
//   siaga diam sampai pemilik toko login manual lewat login.mjs.
// - Pencocokan: nominal mutasi PERSIS = order.total, waktu mutasi di dalam
//   [createdAt - 60 dtk, expiresAt + 10 menit], status REFUND dikecualikan,
//   satu mutasi hanya mengklaim satu order (penanda persisten), klaim
//   dicatat SEBELUM fulfill dipanggil (anti dobel saat crash).
// - Order dengan nominal di atas AUTO_CAP tidak dilunasi otomatis;
//   hanya dicatat sekali untuk review manual.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import GoPayMerchant from './gobiz.js';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const CACHE_FILE = path.join(DIR, '.gopay_cache.json');
const STATE_FILE = path.join(DIR, 'listener-state.json');
const WANGPAY_DATA = '/opt/wangpay/data.json';
const WANGPAY_SECRETS = '/opt/wangpay/secrets.json';
const FULFILL_URL = 'http://127.0.0.1:3010/admin/gobiz-fulfill';

const TICK_MS = 12_000;
const POLL_MIN_MS = 12_000;
const WINDOW_TOLERANCE_MS = 10 * 60_000;
const CLOCK_EPSILON_MS = 60_000;
const AUTO_CAP = 100_000; // selaras AUTO_CAP di server.mjs WangPay

function log(msg) { console.log('[' + new Date().toISOString() + '] ' + msg); }

function loadState() {
  try {
    const s = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    if (s && typeof s === 'object') return { usedTx: {}, flagged: {}, sessionNote: '', ...s };
  } catch {}
  return { usedTx: {}, flagged: {}, sessionNote: '' };
}
const state = loadState();
function saveState() {
  const tmp = STATE_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, STATE_FILE);
}

function readAwaitingOrders(now) {
  let d;
  try { d = JSON.parse(fs.readFileSync(WANGPAY_DATA, 'utf8')); } catch { return []; }
  if (!d || !Array.isArray(d.orders)) return [];
  // 28 Nov 2026: status expired ikut dipantau selama masih di dalam
  // jendela toleransi (expiresAt + 10 mnt) — bayar telat tetap terlunasi.
  return d.orders.filter((o) =>
    (o.status === 'pending' || o.status === 'review' || o.status === 'expired') &&
    typeof o.total === 'number' && typeof o.createdAt === 'number' &&
    now <= (o.expiresAt || o.createdAt) + WINDOW_TOLERANCE_MS);
}

function readCacheToken() {
  try {
    const c = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
    return c && c.gopay_token ? c : null;
  } catch { return null; }
}

let adminToken = null;
function getAdminToken() {
  if (adminToken) return adminToken;
  adminToken = JSON.parse(fs.readFileSync(WANGPAY_SECRETS, 'utf8')).admin_token;
  return adminToken;
}

async function callFulfill(orderId, txId) {
  const r = await fetch(FULFILL_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-admin-token': getAdminToken() },
    body: JSON.stringify({ id: orderId, txId }),
  });
  const j = await r.json().catch(() => ({}));
  return { httpStatus: r.status, ...j };
}

// Samakan dua bentuk raw: analytics (transaksi langsung) & journal
// (item.metadata.transaction).
function normalizeTx(entry) {
  const raw = (entry && entry.raw) || {};
  const tx = raw.metadata && raw.metadata.transaction ? raw.metadata.transaction : raw;
  const amount = typeof tx.gross_amount === 'number' ? tx.gross_amount / 100 : null;
  const txId = tx.transaction_id ?? tx.id ?? tx.order_id ?? raw.id ?? null;
  const t = tx.transaction_time ? Date.parse(tx.transaction_time) : NaN;
  const status = String(tx.status || tx.transaction_status || '').toUpperCase();
  return { txId: txId !== null && txId !== undefined ? String(txId) : null, amount, timeMs: Number.isFinite(t) ? t : null, status };
}

let merchant = null;
let merchantToken = null;
let blockedToken = null;
let refreshTriedFor = null;
let lastPollAt = 0;

async function ensureMerchant(token) {
  if (merchant && merchantToken === token) return merchant;
  merchant = new GoPayMerchant({
    token,
    // Pengaman: pustaka tidak boleh login sendiri di dalam service.
    // Callback OTP ini selalu melempar, jadi tidak ada prompt menggantung;
    // validasi token dilakukan manual sebelum method apa pun dipanggil.
    otpCallback: async () => { throw new Error('LOGIN_MANUAL_DIPERLUKAN'); },
  });
  merchantToken = token;
  return merchant;
}

async function pollOnce(now) {
  const orders = readAwaitingOrders(now);
  if (!orders.length) return;

  const cache = readCacheToken();
  if (!cache) {
    if (state.sessionNote !== 'belum-login') {
      state.sessionNote = 'belum-login'; saveState();
      log('BELUM LOGIN GoBiz - listener siaga, tidak polling. Login manual: node login.mjs <nomor-hp>.');
    }
    return;
  }
  if (blockedToken && blockedToken === cache.gopay_token) return; // token yang sama sudah terbukti mati
  if (blockedToken && blockedToken !== cache.gopay_token) blockedToken = null; // token baru -> coba lagi
  if (now - lastPollAt < POLL_MIN_MS) return;
  lastPollAt = now;

  const m = await ensureMerchant(cache.gopay_token);
  let valid = false;
  try { valid = await m._isTokenValid(cache.gopay_token); } catch { valid = false; }
  if (!valid && cache.gopay_refresh_token && refreshTriedFor !== cache.gopay_token) {
    // Access token mati: coba refresh sekali memakai refresh_token
    // tersimpan (bukan login — tanpa OTP). Gagal -> jalur mati biasa.
    refreshTriedFor = cache.gopay_token;
    m.refreshToken = cache.gopay_refresh_token;
    let refreshed = false;
    try { refreshed = await m.refreshSession(); } catch { refreshed = false; }
    if (refreshed) {
      merchant = null; merchantToken = null; blockedToken = null;
      if (state.sessionNote !== 'aktif') { state.sessionNote = 'aktif'; saveState(); }
      log('Sesi GoBiz di-refresh otomatis - token baru tersimpan, polling lanjut siklus berikutnya.');
      return;
    }
    log('Refresh sesi GoBiz gagal - refresh_token ditolak/tidak berlaku.');
  }
  if (!valid) {
    blockedToken = cache.gopay_token;
    if (state.sessionNote !== 'sesi-berakhir') {
      state.sessionNote = 'sesi-berakhir'; saveState();
      log('SESI GoBiz TIDAK VALID/BERAKHIR - polling berhenti sampai login manual ulang.');
    }
    return;
  }
  if (state.sessionNote !== 'aktif') {
    state.sessionNote = 'aktif'; saveState();
    log('Sesi GoBiz aktif - memantau mutasi untuk order menunggu.');
  }

  let result;
  try { result = await m.getHistory({ days: 1, size: 50 }); }
  catch (e) { log('Gagal mengambil mutasi: ' + e.message); return; }
  if (!result || !result.status || !Array.isArray(result.data && result.data.histories)) {
    log('Polling: respons mutasi tanpa data (' + ((result && result.message) || 'tanpa pesan') + '). Order menunggu: ' + orders.length + '.');
    return;
  }
  const txs = result.data.histories.map(normalizeTx).filter((t) => t.txId && t.amount !== null && t.timeMs !== null);
  let cocok = 0;

  const sorted = [...orders].sort((a, b) => a.createdAt - b.createdAt);
  for (const o of sorted) {
    if (o.nominal > AUTO_CAP) {
      if (!state.flagged[o.id]) {
        state.flagged[o.id] = Date.now(); saveState();
        log('Order ' + o.id + ' Rp' + o.nominal + ' di atas AUTO_CAP Rp' + AUTO_CAP + ' - TIDAK dilunasi otomatis, menunggu review manual.');
      }
      continue;
    }
    for (const t of txs) {
      if (t.amount !== o.total) continue;
      if (t.status && t.status.includes('REFUND')) continue;
      if (t.timeMs < o.createdAt - CLOCK_EPSILON_MS) continue;
      if (t.timeMs > (o.expiresAt || o.createdAt) + WINDOW_TOLERANCE_MS) continue;
      const used = state.usedTx[t.txId];
      if (used && used.orderId !== o.id) continue;
      if (used && used.orderId === o.id && used.done) { cocok++; break; }
      state.usedTx[t.txId] = { orderId: o.id, at: Date.now(), done: false };
      saveState();
      try {
        const r = await callFulfill(o.id, t.txId);
        if (r.ok) {
          state.usedTx[t.txId].done = true; saveState(); cocok++;
          log('COCOK: mutasi ' + t.txId + ' Rp' + t.amount + ' -> order ' + o.id + ' LUNAS via gobiz.');
        } else if (r.httpStatus === 400) {
          state.usedTx[t.txId].done = true; saveState(); cocok++;
          log('Order ' + o.id + ' sudah tidak menunggu (' + (r.error || 'status berubah') + ') - mutasi ' + t.txId + ' ditandai selesai.');
        } else {
          log('Fulfill order ' + o.id + ' gagal (' + r.httpStatus + ': ' + (r.error || 'tidak diketahui') + ') - dicoba lagi polling berikutnya.');
        }
      } catch (e) {
        log('Fulfill order ' + o.id + ' error jaringan: ' + e.message + ' - dicoba lagi nanti.');
      }
      break;
    }
  }
  log('Polling selesai: ' + orders.length + ' order menunggu, ' + txs.length + ' mutasi diperiksa, ' + cocok + ' cocok.');
}

log('gobiz-listener mulai. Polling GoBiz hanya saat ada order menunggu, maks 5 siklus/menit (tiap 12 detik).');
await pollOnce(Date.now()).catch((e) => log('Error awal: ' + e.message));
setInterval(() => { pollOnce(Date.now()).catch((e) => log('Error polling: ' + e.message)); }, TICK_MS);
