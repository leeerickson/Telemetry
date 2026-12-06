// Registration for the Telemetry desktop app: a 30-day trial, then an email-bound registration code
// issued by the SI License Manager WordPress plugin on streamingidiot.com.
//
// A JavaScript port of silicense.py (same code format, same trial rules). WordPress signs
// (product, email, edition, expiry) with an Ed25519 secret key; this file holds only the PUBLIC key,
// so it can prove a code is genuine offline but can never make one.
//
// The core (codes, trial clock, storage) needs only Node and is tested without Electron.
// The window and the startup gate (showWindow, gate) load Electron only when they are called.

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

// ---------- settings for this app ----------
const PRODUCT_SLUG = 'telemetry';
const PUBLIC_KEY = '/vIubaSf4s5Ub2XtUTgae/lWdjx2ADPvCinX6z5yCRg=';   // streamingidiot.com > SI Licenses > Settings & Keys
const SERVER_URL = 'https://streamingidiot.com/';
const REGISTER_PAGE = 'https://streamingidiot.com/register-your-software/';
const TRIAL_DAYS = 30;
const TIERS = { 1: 'Standard', 2: 'Pro' };
const VENDOR = 'StreamingIdiot';
const RECHECK_DAYS = 14;

const EPOCH = 1577836800;   // 2020-01-01 UTC; expiry is whole days since then (0 = never)
const DAY = 86400;
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

// ---------- code format (matches class-silm-crypto.php and silicense.py) ----------

function normalizeEmail(email) {
  return String(email || '').replace(/^[ \t\n\r\0\x0b]+|[ \t\n\r\0\x0b]+$/g, '').replace(/[A-Z]/g, (c) => c.toLowerCase());
}

function normalizeSlug(slug) {
  return String(slug || '').trim().replace(/[A-Z]/g, (c) => c.toLowerCase()).replace(/[^a-z0-9-]/g, '');
}

function cleanCode(code) {
  return String(code || '').replace(/[\s\-_]/g, '').toUpperCase().replace(/0/g, 'O').replace(/1/g, 'I').replace(/8/g, 'B');
}

function formatCode(b32) {
  return (b32.match(/.{1,5}/g) || []).join('-');
}

function b32encode(buf) {
  let out = '', bits = 0, val = 0;
  for (const byte of buf) {
    val = (val << 8) | byte; bits += 8;
    while (bits >= 5) { bits -= 5; out += B32[(val >> bits) & 31]; }
    val &= (1 << bits) - 1;
  }
  if (bits > 0) out += B32[(val << (5 - bits)) & 31];
  return out;
}

function b32decode(str) {
  const out = []; let bits = 0, val = 0;
  for (const ch of str) {
    const v = B32.indexOf(ch);
    if (v < 0) return null;
    val = (val << 5) | v; bits += 5;
    if (bits >= 8) { bits -= 8; out.push((val >> bits) & 255); }
    val &= (1 << bits) - 1;
  }
  return Buffer.from(out);
}

function message(slug, email, data) {
  return Buffer.concat([Buffer.from('SILM1|' + normalizeSlug(slug) + '|' + normalizeEmail(email) + '|', 'utf8'), data]);
}

function publicKeyObject(raw) {
  return crypto.createPublicKey({ key: Buffer.concat([SPKI_PREFIX, raw]), format: 'der', type: 'spki' });
}

function ed25519Verify(rawPublic, msg, sig) {
  try {
    if (rawPublic.length !== 32 || sig.length !== 64) return false;
    return crypto.verify(null, msg, publicKeyObject(rawPublic), sig);
  } catch (e) {
    return false;
  }
}

/** {tier, expires (unix s, 0 = never)} when the code is genuine for this email + product, else null. */
function verifyCode(rawPublic, slug, email, code) {
  const c = cleanCode(code);
  if (!c || c.length > 200) return null;
  const raw = b32decode(c);
  if (!raw || raw.length !== 68) return null;
  const data = raw.subarray(0, 4), sig = raw.subarray(4);
  if (data[0] !== 1) return null;
  if (!ed25519Verify(rawPublic, message(slug, email, data), sig)) return null;
  const days = data.readUInt16BE(2);
  return { tier: data[1], expires: days ? EPOCH + days * DAY : 0 };
}

// ---------- machine id and sealed storage ----------

let cachedMachineId = null;
function machineId() {
  if (cachedMachineId) return cachedMachineId;
  let id = '';
  try {
    if (process.platform === 'win32') {
      const out = execFileSync('reg', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid', '/reg:64'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
      const m = out.match(/MachineGuid\s+REG_SZ\s+(\S+)/i);
      if (m) id = m[1];
    } else if (process.platform === 'darwin') {
      const out = execFileSync('ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], { encoding: 'utf8', timeout: 5000 });
      const m = out.match(/"IOPlatformUUID"\s*=\s*"([^"]+)"/);
      if (m) id = m[1];
    } else {
      for (const p of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
        try { id = fs.readFileSync(p, 'utf8').trim(); if (id) break; } catch (e) { /* next */ }
      }
    }
  } catch (e) { /* fall through */ }
  cachedMachineId = id || os.hostname();
  return cachedMachineId;
}

function sharedDir(vendor) {
  if (process.platform === 'win32') return path.join(process.env.LOCALAPPDATA || os.homedir(), vendor);
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', vendor);
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), vendor);
}

function sortedJson(obj) {
  return JSON.stringify(Object.keys(obj).sort().reduce((o, k) => { o[k] = obj[k]; return o; }, {}));
}

/** One small record kept in two files, each sealed with a machine-specific HMAC. */
class Store {
  constructor({ vendor, slug, dirs, machine }) {
    const tag = crypto.createHash('sha256').update(vendor + '/' + slug).digest('hex').slice(0, 16);
    this.key = crypto.createHash('sha256').update('silm|' + vendor + '|' + slug + '|' + (machine || machineId())).digest();
    this.files = dirs.map((d) => path.join(d, '.' + tag + '.dat'));
  }

  seal(rec) {
    const b = sortedJson(rec);
    const m = crypto.createHmac('sha256', this.key).update(b).digest('hex');
    return Buffer.from(JSON.stringify({ b, m })).toString('base64');
  }

  /** null = nothing stored, false = tampered, object = good */
  open(blob) {
    if (!blob) return null;
    try {
      const env = JSON.parse(Buffer.from(blob, 'base64').toString('utf8'));
      const m = crypto.createHmac('sha256', this.key).update(env.b).digest();
      const given = Buffer.from(String(env.m), 'hex');
      if (given.length !== m.length || !crypto.timingSafeEqual(given, m)) return false;
      return JSON.parse(env.b);
    } catch (e) {
      return false;
    }
  }

  load() {
    const recs = this.files.map((f) => {
      let blob = null;
      try { blob = fs.readFileSync(f, 'ascii').trim(); } catch (e) { /* missing */ }
      return this.open(blob);
    });
    const tampered = recs.some((r) => r === false);
    const good = recs.filter((r) => r && typeof r === 'object');
    if (!good.length) return { rec: {}, tampered };
    const rec = Object.assign({}, good[0]);
    for (const r of good.slice(1)) {
      // Earliest first run and latest last-seen win, so deleting one copy gains nothing.
      for (const [k, v] of Object.entries(r)) {
        if (k === 'first_run') rec[k] = Math.min(rec[k] ?? v, v);
        else if (k === 'last_seen') rec[k] = Math.max(rec[k] ?? v, v);
        else if (!(k in rec)) rec[k] = v;
      }
    }
    return { rec, tampered };
  }

  save(rec) {
    const blob = this.seal(rec);
    for (const f of this.files) {
      try {
        fs.mkdirSync(path.dirname(f), { recursive: true });
        const tmp = f + '.tmp';
        fs.writeFileSync(tmp, blob, 'ascii');
        fs.renameSync(tmp, f);   // rename works over a hidden file; writing to it directly does not on Windows
        if (process.platform === 'win32') {
          try { execFileSync('attrib', ['+h', f], { windowsHide: true, timeout: 5000 }); } catch (e) { /* cosmetic */ }
        }
      } catch (e) { /* a read-only folder: the other copy still counts */ }
    }
  }
}

// ---------- the license manager ----------

class LicenseManager {
  constructor(opts = {}) {
    this.slug = normalizeSlug(opts.slug || PRODUCT_SLUG);
    this.publicKey = Buffer.from(opts.publicKey || PUBLIC_KEY, 'base64');
    if (this.publicKey.length !== 32) throw new Error('PUBLIC_KEY must be the 32-byte base64 key from SI Licenses > Settings & Keys');
    this.serverUrl = opts.serverUrl === undefined ? SERVER_URL : (opts.serverUrl ? opts.serverUrl.replace(/\/+$/, '') + '/' : '');
    this.trialDays = opts.trialDays ?? TRIAL_DAYS;
    this.tiers = opts.tiers || TIERS;
    this.recheckDays = opts.recheckDays ?? RECHECK_DAYS;
    this.timeoutMs = opts.timeoutMs ?? 8000;
    this.fetch = opts.fetch || ((...a) => fetch(...a));
    this.now = opts.now || (() => Math.floor(Date.now() / 1000));
    const vendor = opts.vendor || VENDOR;
    this.store = new Store({ vendor, slug: this.slug, dirs: opts.dirs || [sharedDir(vendor)], machine: opts.machine });
  }

  tierName(t) { return this.tiers[t] || (t ? 'Edition ' + t : ''); }

  _record() {
    const { rec, tampered } = this.store.load();
    const now = this.now();
    let changed = false, effNow = now;
    if (!rec.first_run) { rec.first_run = now; changed = true; }
    const last = Number(rec.last_seen || 0);
    if (last && now < last - DAY) {
      rec.rolled_back = true; changed = true; effNow = last;   // clock set back by more than a day
    } else if (now > last) {
      rec.last_seen = now; changed = true;
    }
    if (tampered) { rec.tampered = true; changed = true; }
    if (changed) this.store.save(rec);
    return { now: effNow, rec };
  }

  /** {state: licensed|trial|trial_expired|license_expired, allowed, daysLeft, email, tier, tierName, expires, message} */
  status() {
    const { now, rec } = this._record();
    const base = { allowed: false, daysLeft: 0, email: '', tier: 0, tierName: '', expires: 0 };
    if (rec.email && rec.code && !rec.revoked) {
      const info = verifyCode(this.publicKey, this.slug, rec.email, rec.code);
      if (info) {
        const tn = this.tierName(info.tier);
        const common = { email: rec.email, tier: info.tier, tierName: tn, expires: info.expires };
        if (info.expires && now >= info.expires + DAY) {
          return Object.assign({}, base, common, { state: 'license_expired', message: 'Your license has expired. Renew to keep using Telemetry.' });
        }
        let msg = 'Registered to ' + rec.email + (tn ? ' — ' + tn : '');
        if (info.expires) msg += ' (until ' + new Date(info.expires * 1000).toISOString().slice(0, 10) + ')';
        const left = info.expires ? Math.max(0, Math.floor((info.expires + DAY - now) / DAY)) : -1;
        return Object.assign({}, base, common, { state: 'licensed', allowed: true, daysLeft: left, message: msg });
      }
    }
    if (rec.tampered || rec.rolled_back) {
      return Object.assign({}, base, { state: 'trial_expired', message: 'The trial has ended. Please register to continue.' });
    }
    const left = this.trialDays - Math.floor(Math.max(0, now - Number(rec.first_run)) / DAY);
    if (left > 0) {
      return Object.assign({}, base, { state: 'trial', allowed: true, daysLeft: left, message: 'Trial: ' + left + ' day' + (left === 1 ? '' : 's') + ' left. Register to keep using it.' });
    }
    return Object.assign({}, base, { state: 'trial_expired', message: 'The ' + this.trialDays + '-day trial has ended. Please register to continue.' });
  }

  /** Check and store a code. Works offline; a reachable server can refuse a revoked code. */
  async activate(email, code, { online = true } = {}) {
    email = normalizeEmail(email);
    const info = verifyCode(this.publicKey, this.slug, email, code);
    if (!info) return { ok: false, message: "That code doesn't match this email address. Use the exact email the code was sent to, and copy the whole code." };
    if (info.expires && this.now() >= info.expires + DAY) return { ok: false, message: 'That code has expired. Renew your license to get a new one.' };
    if (online && this.serverUrl) {
      const res = await this._post('silm/v1/activate', { product: this.slug, email, key: cleanCode(code) });
      if (res && res.valid === false && (res.reason === 'revoked' || res.reason === 'expired')) {
        return { ok: false, message: res.reason === 'revoked' ? 'That code has been revoked.' : 'That code has expired.' };
      }
    }
    const { rec } = this.store.load();
    Object.assign(rec, { email, code: formatCode(cleanCode(code)), checked: this.now() });
    for (const k of ['revoked', 'tampered', 'rolled_back']) delete rec[k];
    if (!rec.first_run) rec.first_run = this.now();
    this.store.save(rec);
    return { ok: true, message: 'Thank you for registering!' };
  }

  deactivate() {
    const { rec } = this.store.load();
    for (const k of ['email', 'code', 'checked', 'revoked']) delete rec[k];
    this.store.save(rec);
  }

  /** Every RECHECK_DAYS, quietly ask the server whether the stored code was revoked. Never throws. */
  async recheck() {
    if (!this.serverUrl) return;
    const { rec } = this.store.load();
    if (!rec.code || this.now() - Number(rec.checked || 0) < this.recheckDays * DAY) return;
    const res = await this._post('silm/v1/activate', { product: this.slug, email: rec.email, key: cleanCode(rec.code) });
    if (!res) return;
    const cur = this.store.load().rec;
    if (cur.code !== rec.code) return;
    cur.checked = this.now();
    if (res.valid === false && res.reason === 'revoked') cur.revoked = true;
    this.store.save(cur);
  }

  async requestCode(name, email, msg) {
    const res = await this._post('silm/v1/request', { product: this.slug, name, email, message: msg || '' });
    if (!res) return { ok: false, message: "Couldn't reach the license server. Check your internet connection, or use the Registration page." };
    return { ok: !!res.ok, message: res.message || '' };
  }

  async resendCodes(email) {
    const res = await this._post('silm/v1/resend', { product: this.slug, email });
    if (!res) return { ok: false, message: "Couldn't reach the license server. Check your internet connection, or use the Registration page." };
    return { ok: !!res.ok, message: res.message || '' };
  }

  /** JSON POST: the decoded body (also for 4xx JSON answers) or null when offline / blocked. */
  async _post(p, data) {
    if (!this.serverUrl) return null;
    try {
      const r = await this.fetch(this.serverUrl + 'wp-json/' + p, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'User-Agent': 'silicense-js/1.0.0' },
        body: JSON.stringify(data),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      const text = await r.text();
      try { return JSON.parse(text || '{}'); } catch (e) { return null; }   // e.g. a Cloudflare challenge page
    } catch (e) {
      return null;
    }
  }
}

// ---------- Electron: registration window and startup gate ----------

let manager = null;
function getManager() {
  if (!manager) {
    const { app } = require('electron');
    // Copy 1 beside the app's own data, copy 2 in a shared per-user folder.
    manager = new LicenseManager({ dirs: [app.getPath('userData'), sharedDir(VENDOR)], fetch: (...a) => require('electron').net.fetch(...a) });
  }
  return manager;
}

let ipcReady = false;
let openWin = null;
function wireIpc() {
  if (ipcReady) return;
  ipcReady = true;
  const { ipcMain, shell, clipboard } = require('electron');
  const lic = getManager();
  ipcMain.handle('silm:status', () => lic.status());
  ipcMain.handle('silm:activate', (e, email, code) => lic.activate(email, code));
  ipcMain.handle('silm:deactivate', () => { lic.deactivate(); return lic.status(); });
  ipcMain.handle('silm:request', (e, name, email, msg) => lic.requestCode(name, email, msg));
  ipcMain.handle('silm:resend', (e, email) => lic.resendCodes(email));
  ipcMain.handle('silm:paste', () => clipboard.readText());
  ipcMain.handle('silm:openPage', () => shell.openExternal(REGISTER_PAGE));
  ipcMain.on('silm:close', (e, result) => {
    const { BrowserWindow } = require('electron');
    const w = BrowserWindow.fromWebContents(e.sender);
    if (w) { w.__silmResult = result; w.close(); }
  });
}

/**
 * Show the registration window. Resolves with 'registered' | 'continue' | 'quit' when it closes.
 * mode 'required' hides Continue (trial over); 'startup' offers Continue trial; 'menu' offers Close.
 */
function showWindow(mode, parent) {
  wireIpc();
  const { BrowserWindow } = require('electron');
  if (openWin && !openWin.isDestroyed()) { openWin.focus(); return Promise.resolve('continue'); }
  return new Promise((resolve) => {
    const w = new BrowserWindow({
      width: 560, height: 470, resizable: false, minimizable: false, maximizable: false, fullscreenable: false,
      title: 'Register Telemetry', backgroundColor: '#1b2048', parent: parent || undefined, modal: !!parent,
      autoHideMenuBar: true, show: false,
      webPreferences: { preload: path.join(__dirname, 'license', 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true },
    });
    openWin = w;
    w.setMenu(null);
    w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    w.webContents.on('will-navigate', (e) => e.preventDefault());
    w.once('ready-to-show', () => w.show());
    w.on('closed', () => {
      openWin = null;
      // Closing with the window's X counts as Quit when registering is required, otherwise as Continue.
      resolve(w.__silmResult || (mode === 'required' ? 'quit' : 'continue'));
    });
    w.loadFile(path.join(__dirname, 'license', 'license.html'), { query: { mode } });
  });
}

/** Call once after app 'ready', before the main window. Resolves true when the app may run. */
async function gate() {
  const lic = getManager();
  lic.recheck().catch(() => {});
  let st = lic.status();
  if (st.state === 'licensed') return true;
  if (st.state === 'trial') {
    await showWindow('startup');
    return true;
  }
  for (;;) {
    const r = await showWindow('required');
    st = lic.status();
    if (st.allowed) return true;
    if (r === 'quit') return false;
  }
}

/** Label for the Help menu item. */
function menuLabel() {
  const st = getManager().status();
  return st.state === 'licensed' ? 'Registered to ' + st.email + '…' : 'Register Telemetry…';
}

module.exports = {
  // settings
  PRODUCT_SLUG, PUBLIC_KEY, SERVER_URL, REGISTER_PAGE, TRIAL_DAYS, TIERS, EPOCH, DAY,
  // core (testable without Electron)
  normalizeEmail, normalizeSlug, cleanCode, formatCode, b32encode, b32decode, ed25519Verify, verifyCode, Store, LicenseManager,
  // Electron
  getManager, showWindow, gate, menuLabel,
};
