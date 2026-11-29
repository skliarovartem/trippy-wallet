/* global api */
const $ = (id) => document.getElementById(id);

const state = {
  profiles: [],
  current: null,      // selected profile object
  tokens: [],         // tokens for current profile (with .balance)
  ethBalance: null,
  settings: null,
};

// ---------- helpers ----------
function short(addr) { return addr ? addr.slice(0, 6) + '…' + addr.slice(-4) : ''; }
function fmt(num, max = 6) {
  const n = Number(num);
  if (!isFinite(n)) return String(num);
  if (n === 0) return '0';
  if (Math.abs(n) < 1e-6) return n.toExponential(2);
  return n.toLocaleString('en-US', { maximumFractionDigits: max });
}
function when(ms) {
  const d = new Date(ms);
  return d.toLocaleDateString() + ' ' + d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}
function esc(s) { return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
let toastTimer;
function toast(msg, kind = '') {
  const t = $('toast');
  t.textContent = msg; t.className = 'toast ' + kind;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add('hidden'), 3500);
}
function openModal(id) { $('modal-backdrop').classList.remove('hidden'); $(id).classList.remove('hidden'); const f = $(id).querySelector('input'); if (f) setTimeout(() => f.focus(), 30); }
let sending = false; // true from Confirm click until the send call returns — UI is frozen meanwhile
function closeModals() {
  if (sending) return;
  $('modal-backdrop').classList.add('hidden'); document.querySelectorAll('.modal').forEach(m => m.classList.add('hidden'));
  clearSensitiveFields();
}
// Nothing secret stays in the DOM after a dialog closes: pasted keys, passphrases, revealed keys, passwords.
function clearSensitiveFields() {
  for (const id of ['np-key', 'np-text', 'np-pass', 'np-pass2', 'unlock-password', 'export-pass', 'delete-pass']) { const el = $(id); if (el) el.value = ''; }
  const er = $('export-result'); if (er) { er.textContent = ''; er.classList.add('hidden'); }
  const da = $('np-derived-address'); if (da) da.textContent = '–';
  derived = null;
}
document.querySelectorAll('.modal-close').forEach(b => b.addEventListener('click', closeModals));
$('modal-backdrop').addEventListener('click', closeModals);
document.addEventListener('keydown', e => { if (e.key === 'Escape') closeModals(); });
function setView(name) {
  ['empty', 'locked', 'profile'].forEach(v => $('view-' + v).classList.toggle('hidden', v !== name));
}
function busy(btn, on, label) {
  if (!btn) return;
  if (on) { btn.dataset.label = btn.textContent; btn.textContent = label || 'Working…'; btn.disabled = true; }
  else { btn.textContent = btn.dataset.label || btn.textContent; btn.disabled = false; }
}

// ---------- profiles ----------
async function loadProfiles() {
  state.profiles = await api.profiles.list();
  const ul = $('profile-list');
  ul.innerHTML = '';
  for (const p of state.profiles) {
    const li = document.createElement('li');
    li.className = (state.current?.id === p.id ? 'active ' : '') + (p.unlocked ? 'unlocked' : '');
    li.innerHTML = `<div class="grow" style="min-width:0"><div class="p-name">${esc(p.name)}</div><div class="p-addr">${short(p.address)}</div></div><span class="p-lock">${p.unlocked ? 'open' : 'locked'}</span>`;
    li.addEventListener('click', () => selectProfile(p.id));
    ul.appendChild(li);
  }
  if (state.current) {
    const fresh = state.profiles.find(p => p.id === state.current.id);
    if (!fresh) { state.current = null; setView('empty'); }
    else state.current = fresh;
  }
}

async function selectProfile(id) {
  if (sending) return; // never switch profiles while a transaction is being sent
  const p = state.profiles.find(p => p.id === id);
  if (!p) return;
  if (state.current && state.current.id !== id) closeModals(); // a modal must never outlive the profile it was opened for
  state.current = p;
  await loadProfiles();
  if (p.unlocked) showProfile(); else showLocked();
}

function showLocked() {
  const p = state.current;
  $('locked-name').textContent = p.name;
  $('locked-address').textContent = p.address;
  $('unlock-password').value = '';
  $('unlock-error').textContent = '';
  setView('locked');
  $('unlock-password').focus();
}

$('unlock-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = e.target.querySelector('button[type=submit]');
  busy(btn, true, 'Unlocking…');
  try {
    await api.profiles.unlock({ id: state.current.id, password: $('unlock-password').value });
    await loadProfiles();
    showProfile();
  } catch (err) { $('unlock-error').textContent = err.message; }
  finally { busy(btn, false); }
});

$('btn-delete-locked').addEventListener('click', openProfileMenu);

$('btn-new-profile').addEventListener('click', () => {
  $('new-profile-form').reset(); $('np-error').textContent = '';
  $('np-from-text').classList.add('hidden');
  resetDerived();
  openModal('modal-new-profile');
});

// ---- derive key from text (sha256) ----
// The renderer only ever sees the ADDRESS. The key itself is derived in the main process at create time.
let derived = null;
function resetDerived() {
  derived = null;
  $('np-text').value = '';
  $('np-derived-address').textContent = '–';
  $('np-derived-copy').disabled = true;
  updateCreateButton();
}
// Create is "Create from text" while the derive box has text; blocked until the address is computed.
function updateCreateButton() {
  const btn = $('np-create');
  const text = $('np-text').value;
  if (!text) { btn.textContent = 'Create'; btn.disabled = false; return; }
  btn.textContent = derived ? `Create from text (${short(derived.address)})` : 'Computing…';
  btn.disabled = !derived;
}
$('np-from-text-toggle').addEventListener('click', () => {
  const box = $('np-from-text');
  box.classList.toggle('hidden');
  if (box.classList.contains('hidden')) resetDerived(); // a hidden box must not silently decide the key
  else $('np-text').focus();
});
let deriveTimer;
function scheduleDerive() {
  clearTimeout(deriveTimer);
  const text = $('np-text').value;
  if (!text) { resetDerived(); return; }
  derived = null; updateCreateButton();
  deriveTimer = setTimeout(async () => {
    try {
      const res = await api.util.deriveFromText(text);
      if ($('np-text').value !== text) return;
      derived = res;
      $('np-derived-address').textContent = derived.address;
      $('np-derived-copy').disabled = false;
    } catch (err) { derived = null; $('np-derived-address').textContent = err.message; $('np-derived-copy').disabled = true; }
    updateCreateButton();
  }, 150);
}
$('np-text').addEventListener('input', scheduleDerive);
$('np-derived-copy').addEventListener('click', async () => { if (derived) { await api.util.copy(derived.address); toast('Address copied'); } });
$('new-profile-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const pass = $('np-pass').value, pass2 = $('np-pass2').value;
  if (pass !== pass2) { $('np-error').textContent = 'Passwords do not match'; return; }
  const btn = e.target.querySelector('button[type=submit]');
  const text = $('np-from-text').classList.contains('hidden') ? '' : $('np-text').value;
  if (text && !derived) { $('np-error').textContent = 'Still computing the address from text — try again in a second'; return; }
  busy(btn, true, 'Creating…');
  try {
    // Text (when the box is open) wins over the private-key field; main derives the key from it.
    const p = await api.profiles.create({ name: $('np-name').value, privateKey: text ? '' : $('np-key').value, text: text || undefined, password: pass });
    if (text && p.address !== derived.address) throw new Error('Internal mismatch: created address differs from the one shown — profile was created, check it');
    clearSensitiveFields();
    closeModals();
    await loadProfiles();
    await selectProfile(p.id);
    toast(`Profile "${p.name}" created`, 'success');
  } catch (err) { $('np-error').textContent = err.message; }
  finally { busy(btn, false); }
});

$('btn-lock').addEventListener('click', async () => {
  await api.profiles.lock({ id: state.current.id });
  await loadProfiles();
  showLocked();
});

// profile menu (rename / reveal / delete)
function openProfileMenu() {
  $('rename-name').value = state.current.name;
  $('export-pass').value = ''; $('delete-pass').value = '';
  $('export-result').classList.add('hidden'); $('export-result').textContent = '';
  $('menu-error').textContent = '';
  openModal('modal-profile-menu');
}
$('btn-profile-menu').addEventListener('click', openProfileMenu);
$('rename-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await api.profiles.rename({ id: state.current.id, name: $('rename-name').value });
    await loadProfiles();
    if (state.current.unlocked) $('profile-name').textContent = state.current.name; else $('locked-name').textContent = state.current.name;
    toast('Renamed', 'success'); closeModals();
  } catch (err) { $('menu-error').textContent = err.message; }
});
$('export-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const key = await api.profiles.exportKey({ id: state.current.id, password: $('export-pass').value });
    const el = $('export-result'); el.textContent = key; el.classList.remove('hidden');
    $('export-pass').value = '';
  } catch (err) { $('menu-error').textContent = err.message; }
});
$('delete-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const name = state.current.name;
    await api.profiles.delete({ id: state.current.id, password: $('delete-pass').value });
    state.current = null;
    closeModals();
    await loadProfiles();
    setView('empty');
    toast(`Profile "${name}" deleted`);
  } catch (err) { $('menu-error').textContent = err.message; }
});

// ---------- profile view ----------
async function showProfile() {
  const p = state.current;
  $('profile-name').textContent = p.name;
  $('profile-address').textContent = p.address;
  $('eth-balance').textContent = '–';
  $('gas-info').textContent = '';
  $('token-list').innerHTML = '';
  $('rpc-attempts').innerHTML = '';
  $('balance-status').textContent = '';
  state.tokens = [];
  setView('profile');
  await refreshAll();
}

$('btn-refresh').addEventListener('click', refreshAll);
$('btn-copy-address').addEventListener('click', async () => { await api.util.copy(state.current.address); toast('Address copied'); });

async function refreshAll() {
  if (!state.current) return;
  const btn = $('btn-refresh');
  busy(btn, true, 'Refreshing…');
  try { await refreshBalances(); }
  finally { busy(btn, false); }
}

function hostOf(url) { try { return new URL(url).host; } catch { return url; } }
function setRpcStatus(ok, msg) {
  const el = $('rpc-status');
  el.className = 'rpc-status ' + (ok ? 'ok' : 'bad');
  const n = state.settings?.rpcs?.length || 0;
  $('rpc-status-text').textContent = ok ? `${hostOf(state.settings?.activeRpc)}${n > 1 ? ` +${n - 1}` : ''}` : (msg || 'RPC error');
  el.title = ok ? (state.settings?.rpcs || []).join('\n') : (msg || '');
}
function renderAttempts(attempts) {
  $('rpc-attempts').innerHTML = (attempts || []).map(a =>
    `<span class="attempt ${a.ok ? 'ok' : 'bad'}" title="${esc(a.url)}">${a.ok ? '✓' : '✗'} ${esc(hostOf(a.url))}${a.ok ? '' : ' — ' + esc(a.error || 'failed')}</span>`
  ).join('');
}

// ETH + all token balances in one batched RPC call, with failover; per-node failures shown as chips.
let balReq = 0;
async function refreshBalances() {
  const p = state.current;
  if (!p) return;
  const req = ++balReq;
  const tokens = await api.tokens.list({ profileId: p.id });
  if (req !== balReq) return;
  state.tokens = tokens.map(t => ({ ...t, balance: state.tokens.find(x => x.address === t.address)?.balance ?? null }));
  renderTokens();
  try {
    const b = await api.chain.allBalances({ profileId: p.id, address: p.address });
    if (req !== balReq) return;
    state.ethWei = b.eth;
    state.ethBalance = fromWei(b.eth, 18);
    $('eth-balance').textContent = fmt(state.ethBalance, 8);
    for (const t of state.tokens) {
      const raw = b.tokens[t.address.toLowerCase()];
      t.balance = raw == null ? 'error' : fromWei(raw, t.decimals);
    }
    renderTokens();
    renderAttempts([]);
    $('balance-status').textContent = `Updated ${new Date().toLocaleTimeString()}`;
    setRpcStatus(true);
  } catch (err) {
    if (req !== balReq) return;
    $('balance-status').textContent = 'Balance refresh failed on every node:';
    renderAttempts(err.attempts || [{ url: state.settings?.activeRpc, ok: false, error: err.message }]);
    setRpcStatus(false, 'all nodes failed');
  }
  try {
    const g = await api.chain.gas();
    if (req !== balReq) return;
    $('gas-info').textContent = g.maxFeeGwei ? `gas ≈ ${fmt(g.maxFeeGwei, 2)} gwei` : (g.gasPriceGwei ? `gas ≈ ${fmt(g.gasPriceGwei, 2)} gwei` : '');
  } catch { /* ignore */ }
}

// Format a raw integer string with `decimals` decimals without floating point.
function fromWei(raw, decimals) {
  let s = BigInt(raw).toString().padStart(decimals + 1, '0');
  const i = s.length - decimals;
  const int = s.slice(0, i), frac = s.slice(i).replace(/0+$/, '');
  return frac ? `${int}.${frac}` : int;
}

// ---------- tokens ----------
function renderTokens() {
  const el = $('token-list');
  if (!state.tokens.length) { el.innerHTML = '<div class="token-empty">No tokens yet. Add an ERC20 contract address to see its balance and send it.</div>'; return; }
  el.innerHTML = '';
  for (const t of state.tokens) {
    const row = document.createElement('div');
    row.className = 'token-row';
    row.innerHTML = `<span class="t-sym">${esc(t.symbol)}</span><span class="t-name" title="${esc(t.address)}">${esc(t.name)} · ${short(t.address)}</span><span class="t-bal">${t.balance == null ? '…' : t.balance === 'error' ? 'error' : fmt(t.balance, 6)}</span><button class="btn btn-small btn-ghost t-send">Send</button><button class="icon-btn t-remove" title="Remove token">×</button>`;
    row.querySelector('.t-send').addEventListener('click', () => openSend(t.address));
    row.querySelector('.t-remove').addEventListener('click', async (e) => {
      e.stopPropagation();
      await api.tokens.remove({ profileId: state.current.id, address: t.address });
      await refreshBalances();
    });
    el.appendChild(row);
  }
}

$('btn-add-token').addEventListener('click', () => { $('add-token-form').reset(); $('at-error').textContent = ''; openModal('modal-add-token'); });
$('add-token-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = e.target.querySelector('button[type=submit]');
  busy(btn, true, 'Looking up…');
  try {
    await api.tokens.add({ profileId: state.current.id, contract: $('at-address').value.trim() });
    closeModals();
    await refreshBalances();
    toast('Token added', 'success');
  } catch (err) { $('at-error').textContent = err.message; }
  finally { busy(btn, false); }
});

// ---------- send ----------
let sendEstimate = null, sendProfileId = null;
$('btn-send').addEventListener('click', () => openSend('eth'));
async function openSend(asset) {
  if (sending) return;
  $('send-form').reset();
  $('send-error').textContent = '';
  $('send-estimate').classList.add('hidden');
  $('send-result').classList.add('hidden'); $('send-result').innerHTML = '';
  $('send-form').classList.remove('hidden');
  const confirm = $('send-confirm-btn');
  busy(confirm, false); confirm.textContent = 'Confirm & send'; confirm.disabled = true;
  sendEstimate = null;
  sendProfileId = state.current.id;
  // A previous send that is not settled yet blocks new sends — say so before the user fills anything in.
  try {
    const blocking = await api.tx.unsettled({ profileId: state.current.id });
    if (blocking.length) {
      const b = blocking[0];
      $('send-error').textContent = `Sending is blocked: transaction ${b.hash ? short(b.hash) : ''} (nonce ${b.nonce}) is ${b.status === 'unknown' ? 'of unknown outcome' : 'not confirmed yet'}. Open Send log → Check status.`;
    }
  } catch { /* the main-process check on submit is authoritative */ }
  const sel = $('send-asset');
  sel.innerHTML = '<option value="eth">ETH</option>' + state.tokens.map(t => `<option value="${esc(t.address)}">${esc(t.symbol)}</option>`).join('');
  sel.value = asset && state.tokens.some(t => t.address === asset) ? asset : 'eth';
  updateAvailable();
  openModal('modal-send');
  setTimeout(() => $('send-to').focus(), 30);
}
$('send-asset').addEventListener('change', () => { updateAvailable(); invalidateEstimate(); });
['send-to', 'send-amount'].forEach(id => $(id).addEventListener('input', invalidateEstimate));
function invalidateEstimate() { sendEstimate = null; $('send-confirm-btn').disabled = true; $('send-estimate').classList.add('hidden'); }
function selectedToken() { const v = $('send-asset').value; return v === 'eth' ? null : state.tokens.find(t => t.address === v); }
function updateAvailable() {
  const t = selectedToken();
  $('send-available').textContent = t ? `Available: ${t.balance ?? '…'} ${t.symbol}` : `Available: ${state.ethBalance ?? '…'} ETH`;
}
// Parse a decimal string (e.g. "0.83" gwei) into a BigInt with `decimals` fractional digits. No floats.
function toUnits(str, decimals) {
  const [i, f = ''] = String(str).split('.');
  return BigInt(i || '0') * 10n ** BigInt(decimals) + BigInt((f + '0'.repeat(decimals)).slice(0, decimals));
}
$('send-max').addEventListener('click', async () => {
  const t = selectedToken();
  if (t) { $('send-amount').value = t.balance || '0'; invalidateEstimate(); return; }
  try {
    const g = await api.chain.gas();
    const priceWei = toUnits(g.maxFeeGwei || g.gasPriceGwei || '0', 9);
    const fee = 21000n * priceWei * 12n / 10n; // 20 % headroom on the max fee of a plain transfer
    const bal = BigInt(state.ethWei || '0');
    $('send-amount').value = bal > fee ? fromWei(bal - fee, 18) : '0';
  } catch (err) { $('send-error').textContent = 'Max: ' + err.message; }
  invalidateEstimate();
});

$('send-estimate-btn').addEventListener('click', async () => {
  const btn = $('send-estimate-btn');
  $('send-error').textContent = '';
  const to = $('send-to').value.trim(), amount = $('send-amount').value.trim();
  if (!to || !amount) { $('send-error').textContent = 'Recipient and amount are required'; return; }
  busy(btn, true, 'Estimating…');
  try {
    const t = selectedToken();
    const est = t
      ? await api.tx.estimateToken({ profileId: state.current.id, token: t, to, amount })
      : await api.tx.estimateEth({ profileId: state.current.id, to, amountEth: amount });
    sendEstimate = { to, amount, token: t, est };
    const rows = [
      ['Send', `${amount} ${t ? t.symbol : 'ETH'}`],
      ['To', short(to)],
      ['Gas limit', est.gas],
      ['Network fee', `≈ ${fmt(est.feeEth, 8)} ETH`],
    ];
    if (!t) rows.push(['Total', `≈ ${fmt(est.totalEth, 8)} ETH`]);
    if (t && !est.enoughToken) rows.push(['Warning', `Not enough ${t.symbol}`]);
    else if (!est.enough) rows.push(['Warning', 'Not enough ETH to cover amount + fee']);
    $('send-estimate').innerHTML = rows.map(([k, v]) => `<span class="k">${esc(k)}</span><span>${esc(v)}</span>`).join('');
    $('send-estimate').classList.remove('hidden');
    $('send-confirm-btn').disabled = !est.enough;
  } catch (err) { $('send-error').textContent = err.message; }
  finally { busy(btn, false); }
});

let trackTimer = null;
function stopTracking() { clearTimeout(trackTimer); trackTimer = null; }

$('send-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!sendEstimate) return;
  const { to, amount, token } = sendEstimate;
  if (to !== $('send-to').value.trim() || amount !== $('send-amount').value.trim()) { invalidateEstimate(); return; }
  if (!state.current || state.current.id !== sendProfileId) { $('send-error').textContent = 'Profile changed since this form was opened — close and reopen Send.'; return; }
  const btn = $('send-confirm-btn');
  busy(btn, true, 'Sending… do not close');
  $('send-error').textContent = '';
  sending = true;
  document.querySelectorAll('#modal-send button, #modal-send input, #modal-send select').forEach(el => { if (el !== btn) el.disabled = true; });
  let res;
  try {
    res = await api.tx.send({ profileId: sendProfileId, to, token: token || undefined, amount, amountEth: amount });
  } catch (err) {
    sending = false;
    document.querySelectorAll('#modal-send button, #modal-send input, #modal-send select').forEach(el => { el.disabled = false; });
    busy(btn, false);
    const outcome = err.outcome || (/Unknown outcome/.test(err.message) ? 'unknown' : 'failed');
    if (outcome === 'unknown') {
      $('send-confirm-btn').disabled = true; sendEstimate = null;
      $('send-error').textContent = err.message + ' Sending from this profile stays blocked until the status is known.';
    } else {
      $('send-confirm-btn').disabled = true; sendEstimate = null;
      $('send-error').textContent = err.message;
    }
    if (err.attempts) renderAttemptsInto($('send-estimate'), err.attempts);
    return;
  }
  sending = false;
  document.querySelectorAll('#modal-send button, #modal-send input, #modal-send select').forEach(el => { el.disabled = false; });
  busy(btn, false);
  {
    $('send-form').classList.add('hidden');
    const r = $('send-result');
    r.classList.remove('hidden');
    r.innerHTML = `<p><b>Broadcast</b> via ${esc(hostOf(res.node))} · nonce ${res.nonce}</p>
      <p class="mono small" style="word-break:break-all">${esc(res.hash)}</p>
      <div id="send-status" class="estimate"><span class="k">Status</span><span id="send-status-text">Checking nodes…</span></div>
      <div id="send-nodes" class="attempts"></div>
      <div class="row gap end" style="margin-top:12px"><button class="btn btn-ghost" id="send-copy">Copy hash</button><button class="btn btn-ghost" id="send-log-open">Send log</button><button class="btn btn-primary modal-close" id="send-done">Done</button></div>`;
    $('send-copy').addEventListener('click', async () => { await api.util.copy(res.hash); toast('Tx hash copied'); });
    $('send-log-open').addEventListener('click', () => { closeModals(); openSendLog(); });
    $('send-done').addEventListener('click', () => { closeModals(); });
    toast('Transaction broadcast', 'success');
    trackSend(res, Date.now());
  }
});

// Poll every node for the transaction until mined (or 15 minutes), showing where it is.
async function trackSend(res, startedAt) {
  stopTracking();
  let done = false;
  try {
    const t = await api.tx.track({ entryId: res.entryId, hash: res.hash, from: res.from, nonce: res.nonce });
    const txt = $('send-status-text');
    if (txt) txt.textContent = t.summary;
    const nodesEl = $('send-nodes');
    if (nodesEl) nodesEl.innerHTML = t.nodes.map(n => `<span class="attempt ${n.ok && !/not found|replaced|error/.test(n.state) ? 'ok' : 'bad'}" title="${esc(n.url)}">${esc(hostOf(n.url))} — ${esc(n.state)}${n.error ? ': ' + esc(n.error) : ''}</span>`).join('');
    if (t.mined) {
      done = true;
      toast(t.mined.status === 1 ? `Confirmed in block ${t.mined.block}` : 'Transaction reverted', t.mined.status === 1 ? 'success' : 'error');
      refreshBalances();
    }
  } catch (err) {
    const txt = $('send-status-text');
    if (txt) txt.textContent = 'Check failed: ' + err.message;
  }
  if (!done && Date.now() - startedAt < 15 * 60 * 1000) trackTimer = setTimeout(() => trackSend(res, startedAt), 6000);
  else if (!done) { const txt = $('send-status-text'); if (txt) txt.textContent += ' · stopped checking after 15 min — see Send log'; }
}

function renderAttemptsInto(el, attempts) {
  el.classList.remove('hidden');
  el.innerHTML = (attempts || []).map(a => `<span class="k">${esc(hostOf(a.url))}</span><span class="failed">${esc(a.error || 'failed')}</span>`).join('');
}

// ---------- send log ----------
$('btn-send-log').addEventListener('click', openSendLog);
const STATUS_LABEL = { broadcast: 'pending', unknown: 'unknown', confirmed: 'confirmed', reverted: 'reverted', replaced: 'replaced', dropped: 'dropped', rejected: 'rejected', failed: 'failed', started: 'started' };
async function openSendLog() {
  $('sendlog-pending').textContent = '';
  $('sendlog-list').innerHTML = '<div class="muted small">Loading…</div>';
  openModal('modal-sendlog');
  api.tx.settle().catch(() => {}); // refresh statuses right away; the list re-renders on sendlog:updated
  await renderSendLog();
}
api.events.onSendLogUpdated(async () => {
  if (!$('modal-sendlog').classList.contains('hidden')) await renderSendLog();
  if (state.current?.unlocked) refreshBalances();
});
function fmtStep(st) {
  const d = st.data;
  if (d == null) return '';
  if (typeof d === 'string') return d;
  return Object.entries(d).map(([k, v]) => `${k}: ${Array.isArray(v) ? '\n    ' + v.map(x => typeof x === 'string' ? x : JSON.stringify(x)).join('\n    ') : typeof v === 'object' && v !== null ? JSON.stringify(v) : v}`).join('\n');
}
async function renderSendLog() {
  const entries = await api.tx.log({ profileId: state.current?.id });
  const el = $('sendlog-list');
  if (!entries.length) { el.innerHTML = '<div class="muted small">No sends yet for this profile.</div>'; return; }
  el.innerHTML = entries.map(e => `
    <details class="logentry ${esc(e.status)}">
      <summary><span class="badge ${esc(e.status)}">${esc(STATUS_LABEL[e.status] || e.status)}</span> ${e.kind ? `<span class="badge">${esc(e.kind)}</span> ` : ''}${when(e.time)} · ${esc(e.amount)} ${esc(e.asset)} → ${esc(short(e.to))}${e.hash ? ' · ' + short(e.hash) : ''}${e.nonce != null ? ' · nonce ' + e.nonce : ''}${e.block ? ' · block ' + e.block : ''}${e.replacedBy ? ' · replaced by ' + short(e.replacedBy) : ''}${e.error ? ' · ' + esc(e.error) : ''}</summary>
      <pre class="logsteps">${e.steps.map(st => `${new Date(st.t).toLocaleTimeString()}  ${st.step}\n  ${esc(fmtStep(st)).replace(/\n/g, '\n  ')}`).join('\n')}</pre>
      <div class="row gap end">
        ${e.hash ? `<button class="btn btn-small btn-ghost log-copy" data-hash="${esc(e.hash)}">Copy hash</button>` : ''}
        ${e.hash && !['confirmed', 'reverted', 'dropped', 'rejected', 'replaced'].includes(e.status) ? `<button class="btn btn-small btn-ghost log-track" data-id="${esc(e.id)}" data-hash="${esc(e.hash)}" data-from="${esc(e.from)}" data-nonce="${e.nonce}">Check status</button>
        <button class="btn btn-small btn-primary log-replace" data-mode="speedup" data-id="${esc(e.id)}" data-hash="${esc(e.hash)}" title="Resend the same transfer with a higher fee (same nonce)">Speed up</button>
        <button class="btn btn-small btn-danger-ghost log-replace" data-mode="cancel" data-id="${esc(e.id)}" data-hash="${esc(e.hash)}" title="Replace it with 0 ETH to yourself (same nonce) so the transfer never happens">Cancel tx</button>` : ''}
        <button class="btn btn-small btn-ghost log-json" data-id="${esc(e.id)}">Copy JSON</button>
      </div>
    </details>`).join('');
  el.querySelectorAll('.log-copy').forEach(b => b.addEventListener('click', async () => { await api.util.copy(b.dataset.hash); toast('Tx hash copied'); }));
  el.querySelectorAll('.log-json').forEach(b => b.addEventListener('click', async () => { await api.util.copy(JSON.stringify(entries.find(x => x.id === b.dataset.id), null, 2)); toast('Log entry copied'); }));
  el.querySelectorAll('.log-replace').forEach(b => b.addEventListener('click', async () => {
    const mode = b.dataset.mode;
    const ok = window.confirm(mode === 'cancel'
      ? 'Cancel this transaction?\n\nA 0 ETH transaction to yourself with the same nonce and a higher fee will be sent. If it gets mined first, the original transfer never happens. You pay only the gas (~21000).'
      : 'Speed up this transaction?\n\nThe same transfer will be re-sent with the same nonce and a fee at least 50% higher (and not below the current market). Only one of the two can ever be mined.');
    if (!ok) return;
    if (sending) return;
    sending = true;
    el.querySelectorAll('button').forEach(x => x.disabled = true);
    busy(b, true, mode === 'cancel' ? 'Cancelling…' : 'Speeding up…');
    try {
      const r = await api.tx.replace({ profileId: state.current.id, entryId: b.dataset.id, hash: b.dataset.hash, mode });
      toast(`${mode === 'cancel' ? 'Cancel' : 'Speed-up'} broadcast: ${short(r.hash)}`, 'success');
    } catch (err) { toast(err.message, 'error'); }
    finally { sending = false; await renderSendLog(); }
  }));
  el.querySelectorAll('.log-track').forEach(b => b.addEventListener('click', async () => {
    busy(b, true, 'Checking…');
    try { const t = await api.tx.track({ entryId: b.dataset.id, hash: b.dataset.hash, from: b.dataset.from, nonce: Number(b.dataset.nonce) }); toast(t.summary, t.mined?.status === 1 ? 'success' : ''); await renderSendLog(); }
    catch (err) { toast('Check failed: ' + err.message, 'error'); busy(b, false); }
  }));
}
$('sendlog-check').addEventListener('click', async () => {
  const btn = $('sendlog-check');
  busy(btn, true, 'Checking…');
  try {
    const r = await api.tx.pendingCheck({ address: state.current.address });
    $('sendlog-pending').innerHTML = (r.waiting ? `<b class="failed">${r.waiting} transaction(s) waiting</b> for this address (pending nonce ahead of confirmed)` : '<b class="in">Nothing pending</b> — no transactions waiting for this address on any node') +
      '<div class="attempts" style="margin-top:6px">' + r.nodes.map(n => `<span class="attempt ${n.ok ? 'ok' : 'bad'}" title="${esc(n.url)}">${esc(hostOf(n.url))}${n.ok ? ` — confirmed ${n.latest}, pending ${n.pending}` : ' — ' + esc(n.error)}</span>`).join('') + '</div>';
  } catch (err) { $('sendlog-pending').textContent = 'Check failed: ' + err.message; }
  finally { busy(btn, false); }
});

// ---------- settings ----------
$('btn-settings').addEventListener('click', async () => {
  state.settings = await api.settings.get();
  $('watch-notify').checked = state.settings.notifications !== false;
  $('watch-interval').value = state.settings.pollSeconds || 15;
  $('rpc-new').value = ''; $('settings-error').textContent = '';
  renderRpcs();
  renderWatcherStatus();
  openModal('modal-settings');
});

async function renderWatcherStatus() {
  try {
    const s = await api.settings.watcherStatus();
    const el = $('watcher-status');
    if (!s || s.ok == null) el.textContent = 'Watcher: not run yet';
    else el.textContent = s.ok ? `Watcher: OK via ${hostOf(s.url)} at ${new Date(s.at).toLocaleTimeString()}` : `Watcher: failing — ${s.error}`;
  } catch { /* ignore */ }
}

function renderRpcs() {
  const el = $('rpc-list');
  el.innerHTML = '';
  for (const url of state.settings.rpcs) {
    const row = document.createElement('div');
    const active = url === state.settings.activeRpc;
    row.className = 'rpc-row' + (active ? ' active' : '');
    row.innerHTML = `<input type="radio" name="rpc" ${active ? 'checked' : ''} style="width:auto" /><span class="url" title="${esc(url)}">${esc(url)}</span><span class="res"></span><button class="icon-btn test">test</button><button class="icon-btn del" ${state.settings.rpcs.length === 1 ? 'disabled' : ''}>×</button>`;
    row.querySelector('input').addEventListener('change', () => saveRpcs(state.settings.rpcs, url));
    row.querySelector('.test').addEventListener('click', async (e) => {
      const res = row.querySelector('.res'); res.textContent = 'testing…'; res.style.color = '';
      try {
        const r = await api.settings.testRpc({ url });
        res.textContent = `ok · block ${r.block} · chain ${r.chainId} · ${r.ms} ms`;
        res.style.color = r.chainId === 1 ? '' : 'var(--amber)';
      }
      catch (err) { res.textContent = 'failed: ' + err.message; res.style.color = 'var(--red)'; }
    });
    row.querySelector('.del').addEventListener('click', () => saveRpcs(state.settings.rpcs.filter(u => u !== url), state.settings.activeRpc));
    el.appendChild(row);
  }
}
async function saveRpcs(rpcs, activeRpc) {
  try {
    state.settings = await api.settings.setRpcs({ rpcs, activeRpc });
    renderRpcs();
    setRpcStatus(true);
    if (state.current?.unlocked) refreshBalances();
  } catch (err) { $('settings-error').textContent = err.message; }
}
$('rpc-add').addEventListener('click', () => {
  const url = $('rpc-new').value.trim();
  if (!/^https?:\/\//.test(url)) { $('settings-error').textContent = 'RPC URL must start with http(s)://'; return; }
  $('settings-error').textContent = '';
  $('rpc-new').value = '';
  saveRpcs([...state.settings.rpcs, url], state.settings.activeRpc);
});
$('rpc-new').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); $('rpc-add').click(); } });
$('watch-save').addEventListener('click', async () => {
  try {
    state.settings = await api.settings.setWatch({ notifications: $('watch-notify').checked, pollSeconds: Number($('watch-interval').value) });
    $('watch-interval').value = state.settings.pollSeconds;
    toast('Settings saved', 'success');
  } catch (err) { $('settings-error').textContent = err.message; }
});
$('watch-notify').addEventListener('change', () => $('watch-save').click());
$('watch-test').addEventListener('click', async () => {
  $('settings-error').textContent = '';
  try {
    await api.settings.testNotification();
    toast('Notification sent. Nothing appeared? Check System Settings → Notifications → Trippy Wallet, and Focus mode.', 'success');
  } catch (err) { $('settings-error').textContent = err.message; }
});

// ---------- background events from the main-process watcher ----------
api.events.onIncoming((ev) => {
  toast(`${ev.profileName}: ${ev.direction === 'out' ? 'sent −' : 'received +'}${fmt(ev.amount, 6)} ${ev.symbol}`, ev.direction === 'out' ? '' : 'success');
  if (state.current?.id === ev.profileId && state.current.unlocked) refreshBalances();
});
api.events.onFocusProfile(({ profileId }) => { if (profileId && !sending && document.querySelectorAll('.modal:not(.hidden)').length === 0) selectProfile(profileId); });

// ---------- boot ----------
(async function boot() {
  state.settings = await api.settings.get();
  setRpcStatus(true);
  await loadProfiles();
  setView('empty');
  // background RPC health check
  api.chain.gas().then(() => setRpcStatus(true)).catch(err => setRpcStatus(false, err.message));
  // periodic balance refresh while a profile is open
  const idle = () => state.current?.unlocked && document.querySelectorAll('.modal:not(.hidden)').length === 0;
  setInterval(() => { if (idle()) refreshBalances(); }, 60_000);
})();
