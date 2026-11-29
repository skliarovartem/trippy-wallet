// Local storage for profiles + settings. Private keys are encrypted with
// AES-256-GCM; the AES key is derived from the profile password via scrypt.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DEFAULT_RPC = 'https://eth.rpc.blxrbdn.com';

// New profiles: N=2^17 (~128 MB, a few hundred ms per guess). Older profiles were written with N=2^15;
// the parameters are stored in the blob so both keep decrypting.
const SCRYPT = { N: 2 ** 17, r: 8, p: 1 };
const LEGACY_SCRYPT = { N: 2 ** 15, r: 8, p: 1 };
const MIN_PASSWORD = 8;

function deriveKey(password, salt, params) {
  const { N, r, p } = params;
  return crypto.scryptSync(password.normalize('NFKC'), salt, 32, { N, r, p, maxmem: 128 * N * r + 32 * 1024 * 1024 });
}

function encrypt(plaintext, password) {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = deriveKey(password, salt, SCRYPT);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  key.fill(0);
  return {
    kdf: 'scrypt',
    N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p,
    cipher: 'aes-256-gcm',
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    data: ct.toString('base64'),
  };
}

function decrypt(blob, password) {
  if (!blob || typeof blob !== 'object' || !blob.salt || !blob.iv || !blob.tag || !blob.data) throw new Error('Profile record is damaged (missing cipher fields)');
  const params = blob.N ? { N: Number(blob.N), r: Number(blob.r || 8), p: Number(blob.p || 1) } : LEGACY_SCRYPT;
  let key;
  try { key = deriveKey(password, Buffer.from(blob.salt, 'base64'), params); }
  catch (e) { throw new Error('Profile record is damaged (' + e.message + ')'); }
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(blob.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(blob.tag, 'base64'));
    const pt = Buffer.concat([decipher.update(Buffer.from(blob.data, 'base64')), decipher.final()]);
    return pt.toString('utf8');
  } catch (e) {
    throw new Error('Wrong password');
  } finally {
    key.fill(0);
  }
}

class Store {
  constructor(dir) {
    this.dir = dir;
    fs.mkdirSync(dir, { recursive: true });
    this.profilesFile = path.join(dir, 'profiles.json');
    this.settingsFile = path.join(dir, 'settings.json');
    this.sendLogFile = path.join(dir, 'sendlog.json');
    // profiles.json is the one file that must never be silently replaced: a damaged file is set aside
    // and the app refuses to continue (main.js shows the error) instead of starting "empty" and overwriting it.
    this.profiles = this._readStrict(this.profilesFile, []);
    if (!Array.isArray(this.profiles)) throw new Error(`${this.profilesFile} does not contain a profile list`);
    this.settings = Object.assign(
      { rpcs: [DEFAULT_RPC], activeRpc: DEFAULT_RPC, tokens: {}, notifications: true, pollSeconds: 15 },
      this._read(this.settingsFile, {})
    );
    for (const k of ['etherscanKey', 'scanDepth', 'logChunk']) delete this.settings[k];
    if (!this.settings.rpcs.includes(this.settings.activeRpc)) {
      this.settings.activeRpc = this.settings.rpcs[0] || DEFAULT_RPC;
    }
    // Send log: every send attempt with all its steps, newest first. Survives restarts.
    this.sendLog = this._read(this.sendLogFile, []);
  }

  // Non-critical files (settings, send log): a damaged file is kept aside as *.corrupt-<time> and defaults are used.
  _read(file, fallback) {
    if (!fs.existsSync(file)) return fallback;
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch {
      try { fs.renameSync(file, `${file}.corrupt-${Date.now()}`); } catch { /* ignore */ }
      return fallback;
    }
  }
  // Critical file: missing → fallback; present but unreadable → set aside and throw.
  _readStrict(file, fallback) {
    if (!fs.existsSync(file)) return fallback;
    const text = fs.readFileSync(file, 'utf8');
    try { return JSON.parse(text); }
    catch (e) {
      const aside = `${file}.corrupt-${Date.now()}`;
      fs.renameSync(file, aside);
      throw new Error(`${path.basename(file)} is damaged (${e.message}). It was moved to ${aside} — nothing was overwritten. Restore it from a backup or fix the JSON, then start the app again.`);
    }
  }
  // Atomic + durable: write temp, fsync it, rename over the target, fsync the directory.
  _write(file, obj) {
    const tmp = file + '.tmp';
    const fd = fs.openSync(tmp, 'w', 0o600);
    try { fs.writeSync(fd, JSON.stringify(obj, null, 2)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, file);
    try { const dfd = fs.openSync(path.dirname(file), 'r'); try { fs.fsyncSync(dfd); } finally { fs.closeSync(dfd); } } catch { /* not supported on some platforms */ }
  }
  saveProfiles() { this._write(this.profilesFile, this.profiles); }
  saveSettings() { this._write(this.settingsFile, this.settings); }

  // ---- profiles ----
  listProfiles() {
    return this.profiles.map(p => ({ id: p.id, name: p.name, address: p.address, createdAt: p.createdAt }));
  }
  addProfile({ name, address, privateKey, password }) {
    if (!name || !name.trim()) throw new Error('Profile name is required');
    if (!password || password.length < MIN_PASSWORD) throw new Error(`Password must be at least ${MIN_PASSWORD} characters`);
    if (this.profiles.some(p => p.name.toLowerCase() === name.trim().toLowerCase())) {
      throw new Error('A profile with that name already exists');
    }
    const dup = this.profiles.find(p => p.address.toLowerCase() === address.toLowerCase());
    if (dup) throw new Error(`This key is already stored as profile "${dup.name}"`);
    const profile = {
      id: crypto.randomUUID(),
      name: name.trim(),
      address,
      createdAt: Date.now(),
      enc: encrypt(privateKey, password),
    };
    this.profiles.push(profile);
    this.saveProfiles();
    return { id: profile.id, name: profile.name, address: profile.address, createdAt: profile.createdAt };
  }
  getProfile(id) {
    const p = this.profiles.find(p => p.id === id);
    if (!p) throw new Error('Profile not found');
    return p;
  }
  decryptProfile(id, password) {
    return decrypt(this.getProfile(id).enc, password);
  }
  renameProfile(id, name) {
    const p = this.getProfile(id);
    p.name = name.trim();
    this.saveProfiles();
  }
  deleteProfile(id) {
    this.profiles = this.profiles.filter(p => p.id !== id);
    delete this.settings.tokens[id];
    this.saveProfiles();
    this.saveSettings();
  }

  // ---- settings ----
  getSettings() { return JSON.parse(JSON.stringify(this.settings)); }
  setRpcs(rpcs, activeRpc) {
    const clean = [...new Set(rpcs.map(s => s.trim()).filter(Boolean))];
    if (!clean.length) clean.push(DEFAULT_RPC);
    this.settings.rpcs = clean;
    this.settings.activeRpc = clean.includes(activeRpc) ? activeRpc : clean[0];
    this.saveSettings();
  }
  setWatch({ notifications, pollSeconds }) {
    if (typeof notifications === 'boolean') this.settings.notifications = notifications;
    const secs = Number(pollSeconds);
    if (Number.isFinite(secs)) this.settings.pollSeconds = Math.min(600, Math.max(5, Math.round(secs)));
    this.saveSettings();
  }

  // ---- send log ----
  listSendLog(profileId) { return this.sendLog.filter(e => !profileId || e.profileId === profileId); }
  newSendEntry(fields) {
    const entry = { id: crypto.randomUUID(), time: Date.now(), status: 'started', steps: [], ...fields };
    this.sendLog.unshift(entry);
    this.sendLog = this.sendLog.slice(0, 200);
    this._write(this.sendLogFile, this.sendLog);
    return entry;
  }
  logStep(entryId, step, data) {
    const e = this.sendLog.find(x => x.id === entryId);
    if (!e) return;
    e.steps.push({ t: Date.now(), step, data: JSON.parse(JSON.stringify(data ?? null, (k, v) => typeof v === 'bigint' ? v.toString() : v)) });
    this._write(this.sendLogFile, this.sendLog);
  }
  updateSendEntry(entryId, patch) {
    const e = this.sendLog.find(x => x.id === entryId);
    if (!e) return;
    Object.assign(e, patch);
    this._write(this.sendLogFile, this.sendLog);
  }

  // ---- tokens (per profile) ----
  listTokens(profileId) { return this.settings.tokens[profileId] || []; }
  addToken(profileId, token) {
    const list = this.settings.tokens[profileId] || [];
    if (list.some(t => t.address.toLowerCase() === token.address.toLowerCase())) return list;
    list.push(token);
    this.settings.tokens[profileId] = list;
    this.saveSettings();
    return list;
  }
  removeToken(profileId, address) {
    this.settings.tokens[profileId] = (this.settings.tokens[profileId] || []).filter(
      t => t.address.toLowerCase() !== address.toLowerCase()
    );
    this.saveSettings();
    return this.settings.tokens[profileId];
  }
}

module.exports = { Store, encrypt, decrypt, DEFAULT_RPC };
