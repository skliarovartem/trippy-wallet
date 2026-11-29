const { app, BrowserWindow, ipcMain, shell, clipboard, Notification, dialog } = require('electron');
const path = require('path');
const crypto = require('crypto');
const { ethers } = require('ethers');
const { Store } = require('./store');
const { Chain } = require('./chain');
const { Watcher } = require('./watcher');
const { settleSendLog } = require('./settle');

let store, chain, watcher, win;
// Unlocked private keys live only here, in the main process, never in the renderer.
const unlocked = new Map(); // profileId -> privateKey

function requireKey(profileId) {
  const pk = unlocked.get(profileId);
  if (!pk) throw new Error('Profile is locked');
  return pk;
}

function createWindow() {
  win = new BrowserWindow({
    width: 960,
    height: 640,
    minWidth: 800,
    minHeight: 520,
    title: 'Trippy Wallet',
    backgroundColor: '#0f1115',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  // The window must never leave the app page: a dropped file or link would otherwise become a page
  // with full access to window.api (and therefore to every unlocked key).
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.webContents.on('will-redirect', (e) => e.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
}
const APP_PAGE = require('url').pathToFileURL(path.join(__dirname, 'renderer', 'index.html')).href;
function fromAppPage(event) {
  const url = event?.senderFrame?.url || '';
  return url === APP_PAGE || url.startsWith(APP_PAGE + '?') || url.startsWith(APP_PAGE + '#');
}

// Wrap handlers so errors reach the renderer as plain messages.
function handle(channel, fn) {
  ipcMain.handle(channel, async (e, ...args) => {
    if (!fromAppPage(e)) return { ok: false, error: 'IPC refused: request did not come from the app page' };
    try { return { ok: true, data: await fn(...args) }; }
    catch (err) { return { ok: false, error: err.shortMessage || err.message || String(err), attempts: err.attempts, outcome: err.outcome, hash: err.hash }; }
  });
}

function fmtAmount(s) {
  const n = Number(s);
  return isFinite(n) ? n.toLocaleString('en-US', { maximumFractionDigits: 6 }) : s;
}

function onIncoming(ev) {
  if (store.settings.notifications && Notification.isSupported()) {
    const n = new Notification({
      title: `${ev.direction === 'out' ? 'Sent −' : 'Received +'}${fmtAmount(ev.amount)} ${ev.symbol}`,
      body: `${ev.profileName} · balance now ${fmtAmount(ev.balance)} ${ev.symbol}`,
      silent: false,
    });
    n.on('click', () => {
      if (!win || win.isDestroyed()) { createWindow(); return; }
      if (win.isMinimized()) win.restore(); win.show(); win.focus(); win.webContents.send('watcher:focus', { profileId: ev.profileId });
    });
    n.show();
  }
  if (win && !win.isDestroyed()) win.webContents.send('watcher:incoming', ev);
}

app.whenReady().then(() => {
  if (process.platform === 'win32') app.setAppUserModelId('com.trippy.wallet');
  try {
    store = new Store(path.join(app.getPath('userData'), 'wallet'));
  } catch (err) {
    dialog.showErrorBox('Trippy Wallet cannot start', err.message);
    app.exit(1);
    return;
  }
  chain = new Chain(store);
  watcher = new Watcher(store, chain, onIncoming);

  // ---- profiles ----
  handle('profiles:list', () => store.listProfiles().map(p => ({ ...p, unlocked: unlocked.has(p.id) })));
  // Brain wallet: privateKey = sha256(utf8 bytes of text). The key is derived here and never leaves main.
  const keyFromText = (text) => {
    if (typeof text !== 'string' || !text.length) throw new Error('Text is empty');
    const privateKey = '0x' + crypto.createHash('sha256').update(text, 'utf8').digest('hex');
    try { return new ethers.Wallet(privateKey); } catch { throw new Error('This text hashes to an invalid key (astronomically rare) — change the text'); }
  };
  handle('profiles:create', ({ name, privateKey, text, password }) => {
    let key;
    if (typeof text === 'string' && text.length) key = keyFromText(text).privateKey; // text wins, as the UI states
    else key = (privateKey || '').trim();
    if (!key) key = ethers.Wallet.createRandom().privateKey;
    if (!key.startsWith('0x')) key = '0x' + key;
    let wallet;
    try { wallet = new ethers.Wallet(key); } catch { throw new Error('Invalid private key'); }
    const p = store.addProfile({ name, address: wallet.address, privateKey: wallet.privateKey, password });
    unlocked.set(p.id, wallet.privateKey);
    return { ...p, unlocked: true };
  });
  handle('profiles:unlock', ({ id, password }) => {
    const pk = store.decryptProfile(id, password);
    unlocked.set(id, pk);
    return true;
  });
  handle('profiles:lock', ({ id }) => { unlocked.delete(id); return true; });
  handle('profiles:rename', ({ id, name }) => { store.renameProfile(id, name); return true; });
  handle('profiles:delete', ({ id, password }) => {
    store.decryptProfile(id, password); // proves ownership before deleting
    unlocked.delete(id);
    store.deleteProfile(id);
    return true;
  });
  handle('profiles:exportKey', ({ id, password }) => store.decryptProfile(id, password));

  // ---- settings ----
  handle('settings:get', () => store.getSettings());
  handle('settings:setRpcs', ({ rpcs, activeRpc }) => { store.setRpcs(rpcs, activeRpc); chain.dropProviders(); watcher.restart(); return store.getSettings(); });
  handle('settings:setWatch', (opts) => { store.setWatch(opts); watcher.restart(); return store.getSettings(); });
  handle('settings:watcherStatus', () => watcher.status);
  handle('settings:testNotification', () => {
    if (!Notification.isSupported()) throw new Error('Notifications are not supported on this system');
    new Notification({ title: 'Trippy Wallet', body: 'Notifications are working.' }).show();
    return true;
  });
  handle('settings:testRpc', ({ url }) => chain.testRpc(url));

  // ---- chain reads ----
  handle('chain:ethBalance', ({ address }) => chain.getEthBalance(address));
  handle('chain:allBalances', ({ profileId, address }) => chain.getAllBalances(address, store.listTokens(profileId)));
  handle('chain:gas', () => chain.getGasInfo());
  handle('chain:tokenInfo', ({ contract }) => chain.getTokenInfo(contract));
  handle('chain:tokenBalance', ({ contract, address, decimals }) => chain.getTokenBalance(contract, address, decimals));

  // ---- tokens per profile ----
  handle('tokens:list', ({ profileId }) => store.listTokens(profileId));
  handle('tokens:add', async ({ profileId, contract }) => {
    const info = await chain.getTokenInfo(contract);
    return store.addToken(profileId, info);
  });
  handle('tokens:remove', ({ profileId, address }) => store.removeToken(profileId, address));

  // ---- transfers (need an unlocked profile) ----
  handle('tx:estimateEth', ({ profileId, to, amountEth }) =>
    chain.estimateEth({ privateKey: requireKey(profileId), to, amountEth }));
  handle('tx:estimateToken', ({ profileId, token, to, amount }) =>
    chain.estimateToken({ privateKey: requireKey(profileId), token, to, amount }));
  // Sends that are not settled yet (accepted-but-unmined, or unknown outcome) block any new send from that profile.
  const unsettled = (profileId) => store.listSendLog(profileId).filter(e => e.status === 'broadcast' || e.status === 'unknown');
  handle('tx:unsettled', ({ profileId }) => unsettled(profileId));

  // Settlement runs in the main process, independent of any open dialog: every unsettled entry is tracked
  // on start, after each send/replace and every 10 s, and its final status is written to the log.
  let settling = false;
  async function settle() {
    if (settling) return false;
    settling = true;
    let changed = false;
    try { changed = await settleSendLog(store, chain); } finally { settling = false; }
    if (changed && win && !win.isDestroyed()) win.webContents.send('sendlog:updated');
    return changed;
  }
  setInterval(settle, 10_000);
  handle('tx:settle', () => settle());

  // One handler for ETH and tokens: creates a log entry, records every step. Exactly one broadcast attempt.
  handle('tx:send', async ({ profileId, to, amountEth, token, amount }) => {
    const privateKey = requireKey(profileId);
    const profile = store.getProfile(profileId);
    const blocking = unsettled(profileId);
    if (blocking.length) {
      const b = blocking[0];
      throw new Error(`Sending is blocked: previous transaction ${b.hash ? b.hash.slice(0, 10) + '…' : ''} (nonce ${b.nonce}) is ${b.status === 'unknown' ? 'of unknown outcome' : 'not confirmed yet'}. Open Send log → Check status first.`);
    }
    const entry = store.newSendEntry({ profileId, profileName: profile.name, from: profile.address, to, asset: token ? token.symbol : 'ETH', amount: token ? String(amount) : String(amountEth) });
    const log = (step, data) => { console.log(`[send ${entry.id.slice(0, 8)}] ${step}`, data); store.logStep(entry.id, step, data); };
    try {
      const res = await chain.send({ privateKey, to, amountEth, token, amount }, log);
      store.updateSendEntry(entry.id, { status: 'broadcast', hash: res.hash, nonce: res.nonce, node: res.node });
      setTimeout(settle, 3000);
      return { ...res, entryId: entry.id };
    } catch (err) {
      const outcome = err.outcome || 'failed'; // 'unknown' | 'rejected' | 'failed' (failed = before signing)
      log('failed', { outcome, error: err.message, attempts: err.attempts || null });
      store.updateSendEntry(entry.id, { status: outcome, error: err.message, hash: err.hash || null, nonce: err.nonce ?? null });
      throw err;
    }
  });
  // Speed up / cancel a pending send: bypasses the "unsettled" lock on purpose (same nonce, it IS the fix).
  handle('tx:replace', async ({ profileId, entryId, hash, mode }) => {
    const privateKey = requireKey(profileId);
    const profile = store.getProfile(profileId);
    const orig = store.listSendLog(profileId).find(e => e.id === entryId);
    if (!orig || orig.hash !== hash) throw new Error('Original send not found in the log');
    if (!['broadcast', 'unknown'].includes(orig.status)) throw new Error(`Original is ${orig.status} — nothing to replace`);
    if (mode !== 'cancel' && mode !== 'speedup') throw new Error('mode must be speedup or cancel');
    const entry = store.newSendEntry({ profileId, profileName: profile.name, from: profile.address, to: mode === 'cancel' ? profile.address : orig.to, asset: mode === 'cancel' ? 'ETH' : orig.asset, amount: mode === 'cancel' ? '0' : orig.amount, kind: mode, replaces: hash });
    const log = (step, data) => { console.log(`[${mode} ${entry.id.slice(0, 8)}] ${step}`, data); store.logStep(entry.id, step, data); };
    try {
      const res = await chain.replace({ privateKey, hash, mode }, log);
      store.updateSendEntry(entry.id, { status: 'broadcast', hash: res.hash, nonce: res.nonce, node: res.node });
      store.logStep(entryId, 'replacement-sent', { by: res.hash, mode });
      setTimeout(settle, 3000);
      return { ...res, entryId: entry.id };
    } catch (err) {
      const outcome = err.outcome || 'failed';
      log('failed', { outcome, error: err.message });
      store.updateSendEntry(entry.id, { status: outcome, error: err.message, hash: err.hash || null, nonce: err.nonce ?? null });
      throw err;
    }
  });
  handle('tx:track', async ({ entryId, hash, from, nonce }) => {
    const res = await chain.track({ hash, from, nonce });
    if (entryId) {
      store.logStep(entryId, 'track', { summary: res.summary, nodes: res.nodes.map(n => `${n.url}: ${n.state}${n.error ? ' (' + n.error + ')' : ''}`) });
      await settle();
    }
    return res;
  });
  handle('tx:pendingCheck', ({ address }) => chain.pendingCheck(address));
  handle('tx:log', ({ profileId }) => store.listSendLog(profileId));

  // ---- misc ----
  handle('util:openExternal', ({ url }) => { if (/^https:\/\//.test(url)) shell.openExternal(url); return true; });
  handle('util:copy', ({ text }) => { clipboard.writeText(String(text)); return true; });
  // Only the address is returned; the private key stays in the main process.
  handle('util:deriveFromText', ({ text }) => ({ address: keyFromText(text).address }));

  createWindow();
  watcher.start();
  setTimeout(settle, 2000);
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on('window-all-closed', () => {
  unlocked.clear();
  // On macOS the app (and the watcher) keep running in the dock so notifications still arrive.
  if (process.platform !== 'darwin') app.quit();
});
app.on('before-quit', () => { unlocked.clear(); if (watcher) watcher.stop(); });
