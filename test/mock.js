// Offline test with fake nodes: RPC failover, batched balances, watcher balance-delta notifications.
const assert = require('assert');
const os = require('os');
const path = require('path');
const fs = require('fs');
const { ethers } = require('ethers');
const { Chain } = require('../src/chain');
const { Watcher } = require('../src/watcher');
const { Store } = require('../src/store');
const { settleSendLog } = require('../src/settle');

const ME = '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045';
const USDC = { address: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', symbol: 'USDC', decimals: 6, name: 'USD Coin' };
const OTHER = '0x1111111111111111111111111111111111111111';
const BALANCE_OF = ethers.id('balanceOf(address)').slice(0, 10);
const DECIMALS = ethers.id('decimals()').slice(0, 10);
const SYMBOL = ethers.id('symbol()').slice(0, 10);
const NAME = ethers.id('name()').slice(0, 10);

// Minimal fake provider: eth balance + one ERC20 balanceOf, or dead.
function fakeNode(state, opts = {}) {
  const calls = [];
  const dead = () => { throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'NETWORK_ERROR' }); };
  return {
    calls,
    getBalance: async () => { calls.push('getBalance'); if (opts.dead) dead(); return state.eth; },
    getTransactionCount: async (a, tag) => { calls.push('nonce:' + tag); if (opts.dead) dead(); return tag === 'pending' ? (state.noncePending ?? 7) : (state.nonceLatest ?? 7); },
    getFeeData: async () => { if (opts.dead) dead(); return { gasPrice: 1_000_000_000n, maxFeePerGas: 2_000_000_000n, maxPriorityFeePerGas: 100_000_000n }; },
    send: async (method, params) => {
      calls.push(method);
      if (opts.dead) dead();
      if (method === 'eth_chainId') return opts.chainId || '0x1';
      if (method === 'eth_sendRawTransaction') {
        state.raws = state.raws || []; state.raws.push({ node: opts.name, raw: params[0] });
        if (opts.rawFails === 'network') { const e = new Error('socket hang up'); e.code = 'NETWORK_ERROR'; throw e; }
        if (opts.rawFails === 'known') throw Object.assign(new Error('already known'), { info: { error: { code: -32000, message: 'already known' } } });
        if (opts.rawFails === 'replacement') throw Object.assign(new Error('replacement transaction underpriced'), { info: { error: { code: -32000, message: 'replacement transaction underpriced' } } });
        if (opts.rawFails === 'noncelow') throw Object.assign(new Error('nonce too low'), { info: { error: { code: -32000, message: 'nonce too low: next nonce 8, tx nonce 7' } } });
        if (opts.rawFails === 'reject') throw Object.assign(new Error('insufficient funds for gas * price + value'), { info: { error: { code: -32000, message: 'insufficient funds for gas * price + value' } } });
        return ethers.keccak256(params[0]);
      }
      if (method === 'eth_getTransactionByHash') return state.mempool?.includes(params[0]) ? (state.pendingTxs?.[params[0]] || { hash: params[0] }) : null;
      if (method === 'eth_getTransactionReceipt') return state.receipt?.hash === params[0] ? state.receipt : null;
      throw new Error('unexpected ' + method);
    },
    call: async (tx) => {
      calls.push('call'); if (opts.dead) dead();
      if (tx.data.startsWith(BALANCE_OF)) return ethers.toBeHex(state.usdc, 32);
      if (tx.data.startsWith(DECIMALS)) { if (opts.decimalsFail) throw Object.assign(new Error('server response 429'), { code: 'SERVER_ERROR' }); return ethers.toBeHex(state.decimals ?? 6, 32); }
      if (tx.data.startsWith(SYMBOL)) return ethers.AbiCoder.defaultAbiCoder().encode(['string'], ['USDC']);
      if (tx.data.startsWith(NAME)) return ethers.AbiCoder.defaultAbiCoder().encode(['string'], ['USD Coin']);
      throw new Error('unexpected call');
    },
    getCode: async () => '0x6080',
    getBlock: async () => ({ number: 100, baseFeePerGas: state.baseFee ?? 1_000_000_000n, timestamp: 1_700_000_000 }),
    estimateGas: async () => { if (opts.dead) dead(); return 21000n; },
    getNetwork: async () => ethers.Network.from(1),
    resolveName: async (n) => n,
    destroy() {},
  };
}
// ethers.Contract needs a runner with .call and .provider; wrap it.
function asRunner(node) { node.provider = node; return node; }

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-'));
  const store = new Store(dir);
  const chainState = { eth: ethers.parseEther('1'), usdc: 5_000_000n };
  const nodes = { 'https://dead.example': asRunner(fakeNode(chainState, { dead: true })), 'https://a.example': asRunner(fakeNode(chainState)) };
  store.setRpcs(Object.keys(nodes), 'https://dead.example');
  const chain = new Chain(store);
  chain.provider = (url) => nodes[url];

  // 1. batched balances with failover past the dead node
  const b = await chain.getAllBalances(ME, [USDC]);
  assert.strictEqual(b.eth, ethers.parseEther('1').toString());
  assert.strictEqual(b.tokens[USDC.address.toLowerCase()], '5000000');
  console.log('✓ getAllBalances: dead node skipped, ETH + token balances returned');

  // 2. all nodes down → error lists every node
  const allDead = new Chain(store); allDead.provider = () => nodes['https://dead.example'];
  await assert.rejects(() => allDead.getAllBalances(ME, [USDC]), (e) => e.attempts.length === 2 && /ECONNREFUSED/.test(e.message));
  console.log('✓ all nodes failing → error with per-node attempts');

  // 3. watcher: baseline, then ETH and token increases → two events; decreases → none
  const pid = store.addProfile({ name: 'w', address: ME, privateKey: ethers.Wallet.createRandom().privateKey, password: 'hunter22' }).id;
  store.addToken(pid, USDC);
  const events = [];
  const w = new Watcher(store, chain, (e) => events.push(e));
  await w.tick();
  assert.strictEqual(events.length, 0);
  chainState.eth = ethers.parseEther('1.25'); chainState.usdc = 7_500_000n;
  await w.tick();
  assert.strictEqual(events.length, 0, 'a single differing read is not trusted yet');
  await w.tick();
  assert.deepStrictEqual(events.map(e => [e.direction, e.symbol, e.amount]), [['in', 'ETH', '0.25'], ['in', 'USDC', '2.5']]);
  chainState.eth = ethers.parseEther('0.5'); chainState.usdc = 1n;
  await w.tick(); await w.tick();
  assert.deepStrictEqual(events.slice(2).map(e => [e.direction, e.symbol, e.amount]), [['out', 'ETH', '0.75'], ['out', 'USDC', '7.499999']]);
  await w.tick();
  assert.strictEqual(events.length, 4, 'no change → no event');
  // a lagging node answering once with an old value must NOT produce a notification
  chainState.eth = ethers.parseEther('1.25'); await w.tick(); chainState.eth = ethers.parseEther('0.5'); await w.tick(); await w.tick();
  assert.strictEqual(events.length, 4, 'one-off stale read ignored');
  assert.strictEqual(w.status.ok, true); assert.strictEqual(w.status.url, 'https://a.example');
  console.log('✓ watcher: changes confirmed on two consecutive reads (in and out), stale one-off reads ignored, node recorded');

  // a node on another chain is never used for reads
  {
    const poly = asRunner(fakeNode({ eth: ethers.parseEther('999'), usdc: 0n }, { chainId: '0x89' }));
    const st5 = new Store(fs.mkdtempSync(path.join(os.tmpdir(), 'tw-')));
    st5.setRpcs(['https://poly.example', 'https://a.example'], 'https://poly.example');
    const ch5 = new Chain(st5); ch5.provider = (u) => u.includes('poly') ? poly : nodes['https://a.example'];
    const b5 = await ch5.getAllBalances(ME, [USDC]);
    assert.strictEqual(b5.node, 'https://a.example', 'non-mainnet node skipped');
    assert.strictEqual(b5.eth, chainState.eth.toString());
    console.log('✓ a node on another chain is skipped for every call');
  }

  // damaged files: profiles.json → refuse to start and keep the file aside; settings.json → defaults, file kept aside
  {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-'));
    fs.writeFileSync(path.join(d, 'profiles.json'), '{"truncated": [');
    assert.throws(() => new Store(d), /profiles\.json is damaged/);
    assert.ok(!fs.existsSync(path.join(d, 'profiles.json')), 'damaged file moved aside');
    assert.ok(fs.readdirSync(d).some(f => f.startsWith('profiles.json.corrupt-')), 'kept as *.corrupt-*');
    const d2 = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-'));
    fs.writeFileSync(path.join(d2, 'settings.json'), 'garbage');
    const st6 = new Store(d2);
    assert.ok(st6.settings.rpcs.length >= 1);
    assert.ok(fs.readdirSync(d2).some(f => f.startsWith('settings.json.corrupt-')));
    assert.throws(() => st6.addProfile({ name: 'x', address: ME, privateKey: '0x' + '11'.repeat(32), password: 'short' }), /at least 8/);
    console.log('✓ damaged profiles.json refuses to start (file preserved); damaged settings.json → defaults; 8-char minimum password');
  }

  // 4. watcher survives all nodes down and reports status
  const w2 = new Watcher(store, allDead, () => {});
  await w2.tick();
  assert.strictEqual(w2.status.ok, false); assert.match(w2.status.error, /ECONNREFUSED/);
  console.log('✓ watcher reports failure status when every node is down');

  // 5. send: ONE broadcast, to the node that built the tx; a network failure there = unknown outcome, no retry anywhere
  {
    const st = { eth: ethers.parseEther('1'), usdc: 0n, noncePending: 7, nonceLatest: 7 };
    const flaky = asRunner(fakeNode(st, { name: 'flaky', rawFails: 'network' }));
    const good = asRunner(fakeNode(st, { name: 'good' }));
    const s2 = new Store(fs.mkdtempSync(path.join(os.tmpdir(), 'tw-')));
    s2.setRpcs(['https://flaky.example', 'https://good.example'], 'https://flaky.example');
    const ch = new Chain(s2); ch.provider = (u) => u.includes('flaky') ? flaky : good;
    const steps = [];
    const pk = ethers.Wallet.createRandom().privateKey;
    let err;
    try { await ch.send({ privateKey: pk, to: OTHER, amountEth: '0.1' }, (step, data) => steps.push({ step, data })); } catch (e) { err = e; }
    assert.ok(err, 'must throw');
    assert.strictEqual(err.outcome, 'unknown');
    assert.strictEqual(st.raws.length, 1, 'exactly ONE eth_sendRawTransaction, on the node that built the tx');
    assert.strictEqual(st.raws[0].node, 'flaky');
    assert.strictEqual(err.hash, ethers.keccak256(st.raws[0].raw), 'hash is known even though the outcome is unknown');
    assert.deepStrictEqual(steps.map(x => x.step), ['prepare', 'built', 'signed', 'broadcast']);
    assert.match(steps[3].data.meaning, /UNKNOWN/);
    const parsed = ethers.Transaction.from(st.raws[0].raw);
    assert.strictEqual(parsed.nonce, 7); assert.strictEqual(parsed.chainId, 1n); assert.strictEqual(parsed.value, ethers.parseEther('0.1'));
    console.log('✓ send: one broadcast only; node failure → outcome "unknown" with hash, nothing re-sent');

    // happy path on a healthy node
    const st2 = { eth: ethers.parseEther('1'), noncePending: 7, nonceLatest: 7 };
    const ok = asRunner(fakeNode(st2, { name: 'ok' }));
    const ch2 = new Chain(s2); ch2.provider = () => ok;
    const res = await ch2.send({ privateKey: pk, to: OTHER, amountEth: '0.1' }, () => {});
    assert.strictEqual(res.outcome, 'accepted'); assert.strictEqual(st2.raws.length, 1);
    console.log('✓ send: accepted on a healthy node');

    // "already known" = accepted; "replacement underpriced" = REJECTED; "nonce too low" without the tx anywhere = REJECTED; plain rejection = rejected
    const outcomes = {};
    for (const mode of ['known', 'replacement', 'noncelow', 'reject']) {
      const stx = { eth: ethers.parseEther('1'), noncePending: 8, nonceLatest: 8 };
      const node = asRunner(fakeNode(stx, { name: mode, rawFails: mode }));
      const chx = new Chain(s2); chx.provider = () => node;
      try { const r = await chx.send({ privateKey: pk, to: OTHER, amountEth: '0.01' }, () => {}); outcomes[mode] = r.outcome; }
      catch (e) { outcomes[mode] = e.outcome; }
    }
    assert.deepStrictEqual(outcomes, { known: 'accepted', replacement: 'rejected', noncelow: 'rejected', reject: 'rejected' });
    console.log('✓ send: already-known=accepted; replacement-underpriced / nonce-too-low (tx not found) / node rejection = rejected');

    // insufficient ETH is refused before signing
    const st4 = { eth: 1n, noncePending: 8, nonceLatest: 8 };
    const poor = asRunner(fakeNode(st4, { name: 'poor' }));
    const ch4 = new Chain(s2); ch4.provider = () => poor;
    await assert.rejects(() => ch4.send({ privateKey: pk, to: OTHER, amountEth: '0.01' }, () => {}), /insufficient ETH/);
    assert.ok(!st4.raws, 'nothing broadcast');
    console.log('✓ send: insufficient balance refused before anything is signed');

    // tracking + pending check
    st2.mempool = [res.hash];
    let t = await ch2.track({ hash: res.hash, from: res.from, nonce: res.nonce });
    assert.strictEqual(t.state, 'pending');
    st2.receipt = { hash: res.hash, status: '0x1', blockNumber: '0x10', gasUsed: '0x5208', effectiveGasPrice: '0x3b9aca00' };
    t = await ch2.track({ hash: res.hash, from: res.from, nonce: res.nonce });
    assert.strictEqual(t.state, 'confirmed'); assert.strictEqual(t.mined.feeEth, '0.000021');
    st2.noncePending = 9; st2.nonceLatest = 8;
    const pc = await ch2.pendingCheck(res.from);
    assert.strictEqual(pc.waiting, 1);
    console.log('✓ track (state machine) + pending check across nodes');
  }

  // 6. token decimals: a failed decimals() read is an error, never a default; a mismatch at send time is refused
  {
    const s3 = new Store(fs.mkdtempSync(path.join(os.tmpdir(), 'tw-')));
    s3.setRpcs(['https://a.example'], 'https://a.example');
    const stA = { eth: ethers.parseEther('1'), usdc: 10_000_000n, decimals: 6 };
    const fine = asRunner(fakeNode(stA, {})); const broken = asRunner(fakeNode(stA, { decimalsFail: true }));
    const chF = new Chain(s3); chF.provider = () => fine;
    const info = await chF.getTokenInfo(USDC.address);
    assert.strictEqual(info.decimals, 6); assert.strictEqual(info.symbol, 'USDC');
    const chB = new Chain(s3); chB.provider = () => broken;
    await assert.rejects(() => chB.getTokenInfo(USDC.address), /429/);
    console.log('✓ token info: decimals read failure is an error, not 18');
    const wrong = { ...info, decimals: 18 };
    const pk = ethers.Wallet.createRandom().privateKey;
    await assert.rejects(() => chF.estimateToken({ privateKey: pk, token: wrong, to: OTHER, amount: '1' }), /stored decimals 18 but the contract says 6/);
    await assert.rejects(() => chF.send({ privateKey: pk, token: wrong, to: OTHER, amount: '1' }, () => {}), /stored decimals 18 but the contract says 6/);
    assert.ok(!stA.raws, 'nothing signed or broadcast with wrong decimals');
    console.log('✓ send/estimate refuse a token whose stored decimals differ from the contract');
  }

  // 7. speed up / cancel a stuck transaction: same nonce, fees bumped, one broadcast; original then reads as dropped
  {
    const pk = ethers.Wallet.createRandom().privateKey; const me = new ethers.Wallet(pk).address;
    const stuckHash = '0x' + 'ab'.repeat(32);
    const st = { eth: ethers.parseEther('1'), noncePending: 1, nonceLatest: 0, baseFee: 5_000_000_000n, mempool: [stuckHash],
      pendingTxs: { [stuckHash]: { hash: stuckHash, from: me, to: USDC.address, value: '0x0', input: '0xa9059cbb' + '00'.repeat(64), nonce: '0x0', gas: '0xbd80', maxFeePerGas: '0x3b9aca00', maxPriorityFeePerGas: '0x5f5e100' } } };
    const node = asRunner(fakeNode(st, { name: 'n' }));
    const s7 = new Store(fs.mkdtempSync(path.join(os.tmpdir(), 'tw-')));
    s7.setRpcs(['https://n.example'], 'https://n.example');
    const ch = new Chain(s7); ch.provider = () => node;
    // track explains the problem: max fee 1 gwei < base fee 5 gwei
    const t0 = await ch.track({ hash: stuckHash, from: me, nonce: 0 });
    assert.match(t0.summary, /STUCK/); assert.strictEqual(t0.fees.stuck, true);
    // speed up
    const steps = [];
    const r = await ch.replace({ privateKey: pk, hash: stuckHash, mode: 'speedup' }, (step, data) => steps.push({ step, data }));
    assert.strictEqual(r.outcome, 'accepted'); assert.strictEqual(st.raws.length, 1);
    const tx = ethers.Transaction.from(st.raws[0].raw);
    assert.strictEqual(tx.nonce, 0); assert.strictEqual(tx.to.toLowerCase(), USDC.address.toLowerCase()); assert.strictEqual(tx.value, 0n); assert.strictEqual(tx.data, st.pendingTxs[stuckHash].input); assert.strictEqual(tx.gasLimit, 48512n);
    assert.ok(tx.maxPriorityFeePerGas >= 150_000_000n, 'priority ≥ 1.5× old'); assert.ok(tx.maxFeePerGas >= 10_000_000_000n + tx.maxPriorityFeePerGas, 'max fee ≥ 2×base + priority');
    assert.ok(tx.maxFeePerGas >= 1_500_000_000n);
    console.log(`✓ speed up: same nonce/to/data, fees ${ethers.formatUnits(tx.maxFeePerGas, 'gwei')} / ${ethers.formatUnits(tx.maxPriorityFeePerGas, 'gwei')} gwei, one broadcast`);
    // cancel
    const r2 = await ch.replace({ privateKey: pk, hash: stuckHash, mode: 'cancel' }, () => {});
    const tx2 = ethers.Transaction.from(st.raws[1].raw);
    assert.strictEqual(tx2.nonce, 0); assert.strictEqual(tx2.to, me); assert.strictEqual(tx2.value, 0n); assert.strictEqual(tx2.gasLimit, 21000n);
    console.log('✓ cancel: 0 ETH to self with the same nonce');
    // once a replacement is mined, the original tracks as dropped
    st.mempool = []; st.nonceLatest = 1; st.noncePending = 1;
    const t1 = await ch.track({ hash: stuckHash, from: me, nonce: 0 });
    assert.strictEqual(t1.state, 'dropped');
    // replacing a mined tx is refused
    st.receipt = { hash: r2.hash, status: '0x1', blockNumber: '0x65', gasUsed: '0x5208', effectiveGasPrice: '0x1' };
    await assert.rejects(() => ch.replace({ privateKey: pk, hash: r2.hash, mode: 'cancel' }, () => {}), /already mined/);
    console.log('✓ original reads as dropped after the replacement mines; mined tx cannot be replaced');
  }

  // 8. settlement: a speed-up that mines marks itself confirmed and the original replaced, without anyone clicking
  {
    const st = new Store(fs.mkdtempSync(path.join(os.tmpdir(), 'tw-')));
    const orig = st.newSendEntry({ profileId: 'p', profileName: 'p', from: ME, to: OTHER, asset: 'USDC', amount: '83', status: 'broadcast', hash: '0xorig', nonce: 0 });
    const fast = st.newSendEntry({ profileId: 'p', profileName: 'p', from: ME, to: OTHER, asset: 'USDC', amount: '83', status: 'broadcast', hash: '0xfast', nonce: 0, kind: 'speedup', replaces: '0xorig' });
    const fakeChain = { track: async ({ hash }) => hash === '0xfast'
      ? { state: 'confirmed', summary: 'Confirmed in block 5', mined: { status: 1, block: 5, feeEth: '0.0001' }, nodes: [] }
      : { state: 'dropped', summary: 'Dropped or replaced', mined: null, nodes: [] } };
    const changed = await settleSendLog(st, fakeChain);
    const byId = (id) => st.listSendLog().find(x => x.id === id);
    assert.strictEqual(changed, true);
    assert.strictEqual(byId(fast.id).status, 'confirmed'); assert.strictEqual(byId(fast.id).block, 5);
    assert.strictEqual(byId(orig.id).status, 'replaced'); assert.strictEqual(byId(orig.id).replacedBy, '0xfast');
    assert.strictEqual(await settleSendLog(st, fakeChain), false, 'nothing left to settle');
    // unknown → seen in mempool → pending; later dropped with no winner → dropped
    const u = st.newSendEntry({ profileId: 'p', profileName: 'p', from: ME, to: OTHER, asset: 'ETH', amount: '1', status: 'unknown', hash: '0xunk', nonce: 1 });
    await settleSendLog(st, { track: async () => ({ state: 'pending', summary: 'Pending', mined: null, nodes: [] }) });
    assert.strictEqual(byId(u.id).status, 'broadcast');
    await settleSendLog(st, { track: async () => ({ state: 'dropped', summary: 'Dropped', mined: null, nodes: [] }) });
    assert.strictEqual(byId(u.id).status, 'dropped');
    console.log('✓ settlement: speed-up confirmed → original "replaced"; unknown → pending → dropped');
  }

  console.log('\nAll mock tests passed.');
})().catch(err => { console.error('✗', err); process.exit(1); });
