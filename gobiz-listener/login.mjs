// Login manual GoBiz via OTP SMS — dijalankan INTERAKTIF oleh pemilik toko:
//   cd /opt/gobiz-listener && node login.mjs 08xxxxxxxxxx
// GoBiz mengirim SMS OTP ke nomor merchant; ketik kodenya di terminal ini.
// Token tersimpan ke .gopay_cache.json (di-chmod 0600 di bawah).
// Setelah login berhasil, service gobiz-listener aktif memantau sendiri.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import GoPayMerchant from './gobiz.js';

const phone = process.argv[2];
if (!phone) {
  console.error('Pemakaian: node login.mjs <nomor-hp-gopay-merchant>  (contoh: 0812xxxxxxx)');
  process.exit(1);
}
const merchant = new GoPayMerchant({ loginMethod: 'otp', phone });
await merchant.init();
const cacheFile = path.join(path.dirname(fileURLToPath(import.meta.url)), '.gopay_cache.json');
try { fs.chmodSync(cacheFile, 0o600); } catch {}
console.log('LOGIN BERHASIL. Merchant ID:', merchant.merchantId);
console.log('Token tersimpan di .gopay_cache.json (0600). Listener aktif otomatis.');
