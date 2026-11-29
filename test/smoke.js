// Smoke test for the non-Electron parts. Run: npm test
const assert = require('assert');
const os = require('os');
const path = require('path');
const fs = require('fs');
const { ethers } = require('ethers');
const { Store, encrypt, decrypt } = require('../src/store');
const { Chain } = require('../src/chain');

const VITALIK = '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045';
const USDC = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';

(async () => {
  // --- crypto roundtrip ---
  const w = ethers.Wallet.createRandom();
  const blob = encrypt(w.privateKey, 'hunter22');
  assert.strictEqual(decrypt(blob, 'hunter22'), w.privateKey);
  assert.throws(() => decrypt(blob, 'wrong'), /Wrong password/);
  console.log('✓ AES-256-GCM encrypt/decrypt roundtrip');

  // --- store ---
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-'));
  const store = new Store(dir);
  const p = store.addProfile({ name: 'test', address: w.address, privateKey: w.privateKey, password: 'hunter22' });
  assert.strictEqual(store.decryptProfile(p.id, 'hunter22'), w.privateKey);
  assert.throws(() => store.addProfile({ name: 'test', address: w.address, privateKey: w.privateKey, password: 'x1234' }), /already exists/);
  const reloaded = new Store(dir);
  assert.strictEqual(reloaded.listProfiles().length, 1);
  assert.ok(!JSON.stringify(reloaded.profiles).includes(w.privateKey.slice(2)), 'private key must not be stored in plaintext');
  console.log('✓ Store persists encrypted profile');

  // --- chain reads (live, with failover across configured RPCs) ---
  const chain = new Chain(store);
  for (const url of store.settings.rpcs) {
    const t = await chain.testRpc(url);
    assert.strictEqual(t.chainId, 1);
    console.log(`✓ RPC ${url} block ${t.block} (${t.ms} ms)`);
  }

  const bal = await chain.getEthBalance(VITALIK);
  assert.ok(Number(bal.eth) > 0);
  console.log(`✓ ETH balance vitalik.eth: ${bal.eth}`);

  const info = await chain.getTokenInfo(USDC);
  assert.strictEqual(info.symbol, 'USDC');
  assert.strictEqual(info.decimals, 6);
  const tb = await chain.getTokenBalance(USDC, VITALIK, 6);
  console.log(`✓ ERC20 info ${info.name} / balance ${tb.formatted}`);

  const gas = await chain.getGasInfo();
  console.log(`✓ Gas: maxFee ${gas.maxFeeGwei} gwei`);

  const all = await chain.getAllBalances(VITALIK, [info]);
  console.log(`✓ batched balances: ${ethers.formatEther(all.eth)} ETH, ${ethers.formatUnits(all.tokens[USDC.toLowerCase()], 6)} USDC`);

  const est = await chain.estimateEth({ privateKey: w.privateKey, to: VITALIK, amountEth: '0' });
  assert.strictEqual(est.gas, '21000');
  console.log(`✓ ETH transfer estimate: gas ${est.gas}, fee ≈ ${est.feeEth} ETH`);

  console.log('\nAll smoke tests passed.');
  process.exit(0);
})().catch(err => { console.error('✗', err); process.exit(1); });
