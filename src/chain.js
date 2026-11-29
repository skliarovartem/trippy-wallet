// Everything that talks to Ethereum. RPC only — no third-party APIs, no log scanning.
// Every call is tried against each configured RPC URL in order (active first);
// per-URL errors are collected and surfaced to the UI.
const { ethers } = require('ethers');

const ERC20_ABI = [
  'function name() view returns (string)',
  'function symbol() view returns (string)',
  'function decimals() view returns (uint8)',
  'function balanceOf(address) view returns (uint256)',
  'function transfer(address to, uint256 amount) returns (bool)',
];
const NETWORK_CODES = new Set(['NETWORK_ERROR', 'SERVER_ERROR', 'TIMEOUT']);

function errMsg(e) {
  const base = e?.info?.error?.message || e?.error?.message || e?.shortMessage || e?.message || String(e);
  const body = e?.info?.responseBody;
  if (body && typeof body === 'string' && !base.includes(body)) {
    let text = body.replace(/\s+/g, ' ').trim();
    try { const j = JSON.parse(text); text = j?.error?.message || j?.message || text; } catch { /* not JSON */ }
    text = text.slice(0, 200);
    if (text && !/^<!doctype|^<html/i.test(text)) return `${base} — ${text}`;
  }
  return base;
}
function host(url) { try { return new URL(url).host; } catch { return url; } }

class Chain {
  constructor(store) {
    this.store = store;
    this.providers = new Map(); // url -> JsonRpcProvider
    this.chainIds = new Map();  // url -> chainId the node reported (checked once per provider instance)
  }
  // A node is used only after it has answered eth_chainId with 1. Cached until dropProviders().
  async ensureMainnet(url) {
    if (this.chainIds.get(url) === 1) return;
    const id = Number(await this.provider(url).send('eth_chainId', []));
    this.chainIds.set(url, id);
    if (id !== 1) throw new Error(`node is on chain ${id}, not Ethereum mainnet — ignored`);
  }

  urls() {
    const { rpcs, activeRpc } = this.store.settings;
    return [activeRpc, ...rpcs.filter(u => u !== activeRpc)].filter(Boolean);
  }
  provider(url) {
    if (!this.providers.has(url)) {
      this.providers.set(url, new ethers.JsonRpcProvider(url, 1, { staticNetwork: ethers.Network.from(1), batchMaxCount: 50 }));
    }
    return this.providers.get(url);
  }
  dropProviders() { for (const p of this.providers.values()) p.destroy(); this.providers.clear(); this.chainIds.clear(); }

  // Run fn against each RPC in order until one succeeds. Errors are collected per URL.
  async withFailover(fn, { onlyNetworkErrors = false } = {}) {
    const attempts = [];
    for (const url of this.urls()) {
      try { await this.ensureMainnet(url); return await fn(this.provider(url), url); }
      catch (e) {
        attempts.push({ url, ok: false, error: errMsg(e) });
        if (onlyNetworkErrors && !NETWORK_CODES.has(e?.code)) break;
      }
    }
    const err = new Error(attempts.map(a => `${host(a.url)}: ${a.error}`).join(' · '));
    err.attempts = attempts;
    throw err;
  }

  async testRpc(url) {
    const p = new ethers.JsonRpcProvider(url, 1, { staticNetwork: ethers.Network.from(1) });
    const start = Date.now();
    try {
      const [block, chainId] = await Promise.all([p.getBlockNumber(), p.send('eth_chainId', [])]);
      return { ok: true, block, chainId: Number(chainId), ms: Date.now() - start };
    } finally { p.destroy(); }
  }

  // ---- reads (with failover) ----
  getEthBalance(address) {
    return this.withFailover(async (p) => { const wei = await p.getBalance(address); return { wei: wei.toString(), eth: ethers.formatEther(wei) }; });
  }
  getGasInfo() {
    return this.withFailover(async (p) => {
      const fd = await p.getFeeData();
      return {
        gasPriceGwei: fd.gasPrice ? ethers.formatUnits(fd.gasPrice, 'gwei') : null,
        maxFeeGwei: fd.maxFeePerGas ? ethers.formatUnits(fd.maxFeePerGas, 'gwei') : null,
        priorityGwei: fd.maxPriorityFeePerGas ? ethers.formatUnits(fd.maxPriorityFeePerGas, 'gwei') : null,
      };
    });
  }
  getTokenInfo(contract) {
    if (!ethers.isAddress(contract)) throw new Error('Invalid contract address');
    return this.withFailover(async (p) => {
      const code = await p.getCode(contract);
      if (code === '0x') throw new Error('No contract at that address');
      const c = new ethers.Contract(contract, ERC20_ABI, p);
      // decimals and symbol must come from the contract — a wrong decimals value would scale every amount.
      const [decimals, symbol, name] = await Promise.all([c.decimals(), c.symbol(), c.name().catch(() => '')]);
      const d = Number(decimals);
      if (!Number.isInteger(d) || d < 0 || d > 36) throw new Error(`Contract returned an invalid decimals value: ${decimals}`);
      if (typeof symbol !== 'string' || !symbol.trim()) throw new Error('Contract returned an empty symbol');
      return { address: ethers.getAddress(contract), name: name || symbol, symbol, decimals: d };
    });
  }
  getTokenBalance(contract, address, decimals) {
    return this.withFailover(async (p) => {
      const raw = await new ethers.Contract(contract, ERC20_ABI, p).balanceOf(address);
      return { raw: raw.toString(), formatted: ethers.formatUnits(raw, decimals) };
    });
  }
  // ETH + every token balance of one address; ethers batches these into a single HTTP request.
  getAllBalances(address, tokens) {
    return this.withFailover(async (p, url) => {
      const [eth, ...raws] = await Promise.all([
        p.getBalance(address),
        ...tokens.map(t => new ethers.Contract(t.address, ERC20_ABI, p).balanceOf(address).catch(() => null)),
      ]);
      return {
        node: url,
        eth: eth.toString(),
        tokens: Object.fromEntries(tokens.map((t, i) => [t.address.toLowerCase(), raws[i] == null ? null : raws[i].toString()])),
      };
    });
  }

  // ---- transfers ----
  wallet(privateKey, p) { return new ethers.Wallet(privateKey, p); }

  // Re-read decimals from the contract and refuse if they differ from what we stored.
  async assertDecimals(p, token) {
    const onChain = Number(await new ethers.Contract(token.address, ERC20_ABI, p).decimals());
    if (onChain !== Number(token.decimals)) {
      throw new Error(`${token.symbol}: stored decimals ${token.decimals} but the contract says ${onChain} — remove and re-add the token`);
    }
  }

  estimateEth({ privateKey, to, amountEth }) {
    if (!ethers.isAddress(to)) throw new Error('Invalid recipient address');
    return this.withFailover(async (p) => {
      const w = this.wallet(privateKey, p);
      const value = ethers.parseEther(String(amountEth));
      const [gas, fd, bal] = await Promise.all([w.estimateGas({ to, value }), p.getFeeData(), p.getBalance(w.address)]);
      const price = fd.maxFeePerGas || fd.gasPrice || 0n;
      const fee = gas * price;
      return { gas: gas.toString(), feeEth: ethers.formatEther(fee), totalEth: ethers.formatEther(value + fee), enough: bal >= value + fee };
    });
  }
  estimateToken({ privateKey, token, to, amount }) {
    if (!ethers.isAddress(to)) throw new Error('Invalid recipient address');
    return this.withFailover(async (p) => {
      const w = this.wallet(privateKey, p);
      await this.assertDecimals(p, token);
      const c = new ethers.Contract(token.address, ERC20_ABI, w);
      const units = ethers.parseUnits(String(amount), token.decimals);
      const [bal, gas, fd, ethBal] = await Promise.all([c.balanceOf(w.address), c.transfer.estimateGas(to, units), p.getFeeData(), p.getBalance(w.address)]);
      const price = fd.maxFeePerGas || fd.gasPrice || 0n;
      const fee = gas * price;
      return { gas: gas.toString(), feeEth: ethers.formatEther(fee), enoughToken: bal >= units, enough: bal >= units && ethBal >= fee };
    });
  }
  // ---- sending, done carefully ----
  // 1. Build the transaction on the first node that answers (nonce, fees, gas, chain check).
  // 2. Sign ONCE locally. The hash is known before anything leaves the machine.
  // 3. Broadcast the same signed bytes to nodes in order. Identical bytes cannot be executed twice,
  //    so a retry on another node can never double-spend. "Already known" from a node counts as success.
  // Every step is reported through `log(step, data)` so the caller can persist it.
  async send({ privateKey, to, amountEth, token, amount }, log = () => {}) {
    if (!ethers.isAddress(to)) throw new Error('Invalid recipient address');
    const wallet = new ethers.Wallet(privateKey);
    const from = wallet.address;
    const isToken = !!token;
    const value = isToken ? 0n : ethers.parseEther(String(amountEth));
    const units = isToken ? ethers.parseUnits(String(amount), token.decimals) : 0n;
    const data = isToken ? new ethers.Interface(ERC20_ABI).encodeFunctionData('transfer', [to, units]) : '0x';
    log('prepare', { from, to, asset: isToken ? `${token.symbol} (${token.address})` : 'ETH', amount: isToken ? String(amount) : String(amountEth) });

    let builtOn = null;
    const built = await this.withFailover(async (p, url) => {
      builtOn = url;
      const chainId = Number(await p.send('eth_chainId', []));
      if (chainId !== 1) throw new Error(`node is on chain ${chainId}, not Ethereum mainnet`);
      const [nonceLatest, noncePending, fd, balance] = await Promise.all([
        p.getTransactionCount(from, 'latest'), p.getTransactionCount(from, 'pending'), p.getFeeData(), p.getBalance(from),
      ]);
      const tx = { chainId: 1, from, to: isToken ? token.address : to, value, data, nonce: noncePending };
      if (fd.maxFeePerGas && fd.maxPriorityFeePerGas) { tx.type = 2; tx.maxFeePerGas = fd.maxFeePerGas; tx.maxPriorityFeePerGas = fd.maxPriorityFeePerGas; }
      else if (fd.gasPrice) { tx.type = 0; tx.gasPrice = fd.gasPrice; }
      else throw new Error('node returned no fee data — cannot price the transaction');
      if (isToken) {
        await this.assertDecimals(p, token);
        const bal = await new ethers.Contract(token.address, ERC20_ABI, p).balanceOf(from);
        if (bal < units) throw new Error(`not enough ${token.symbol}: have ${ethers.formatUnits(bal, token.decimals)}, sending ${amount}`);
      }
      tx.gasLimit = await p.estimateGas(tx);
      const maxPrice = tx.maxFeePerGas || tx.gasPrice || 0n;
      const maxCost = value + tx.gasLimit * maxPrice;
      log('built', {
        node: url, chainId, nonceLatest, noncePending, pendingAhead: noncePending - nonceLatest,
        gasLimit: tx.gasLimit.toString(),
        maxFeeGwei: ethers.formatUnits(maxPrice, 'gwei'),
        priorityGwei: tx.maxPriorityFeePerGas ? ethers.formatUnits(tx.maxPriorityFeePerGas, 'gwei') : null,
        balanceEth: ethers.formatEther(balance), maxCostEth: ethers.formatEther(maxCost),
      });
      if (balance < maxCost) throw new Error(`insufficient ETH: balance ${ethers.formatEther(balance)}, need up to ${ethers.formatEther(maxCost)} (value + max fee)`);
      return tx;
    });

    const raw = await wallet.signTransaction(built);
    const hash = ethers.keccak256(raw);
    log('signed', { hash, nonce: built.nonce, rawBytes: (raw.length - 2) / 2 });

    // ONE broadcast attempt, to the node that built the tx. No retries anywhere: if the answer is not a
    // clear acceptance, the caller records the outcome and blocks further sends until the tx is tracked.
    const url = builtOn;
    let m, code;
    try {
      const returned = await this.provider(url).send('eth_sendRawTransaction', [raw]);
      log('broadcast', { node: url, ok: true, returnedHash: returned });
      return { hash, nonce: built.nonce, from, node: url, outcome: 'accepted' };
    } catch (e) { m = errMsg(e); code = e?.code; }

    if (/already known|known transaction|already exists|alreadyknown/i.test(m)) {
      log('broadcast', { node: url, ok: true, note: `node already had this exact transaction (${m})` });
      return { hash, nonce: built.nonce, from, node: url, outcome: 'accepted' };
    }
    if (/replacement transaction underpriced|replacement fee too low/i.test(m)) {
      // A DIFFERENT transaction with this nonce is already in the mempool; ours was rejected.
      log('broadcast', { node: url, ok: false, error: m, meaning: 'another transaction with the same nonce is already pending — this one was NOT accepted' });
      const err = new Error(`Rejected: another transaction with nonce ${built.nonce} is already pending on ${host(url)}. Wait for it, then check status.`);
      err.outcome = 'rejected'; err.hash = hash; err.nonce = built.nonce; throw err;
    }
    if (/nonce too low/i.test(m)) {
      // Nonce already consumed. Either this exact tx got in a moment ago, or a different one did. Look it up.
      log('broadcast', { node: url, ok: false, error: m, meaning: 'nonce already used — checking whether it was this transaction' });
      const t = await this.track({ hash, from, nonce: built.nonce });
      if (t.mined || t.nodes.some(n => /mempool/.test(n.state))) {
        log('broadcast', { node: url, ok: true, note: 'this transaction is on chain / in mempool: ' + t.summary });
        return { hash, nonce: built.nonce, from, node: url, outcome: 'accepted' };
      }
      const err = new Error(`Rejected: nonce ${built.nonce} was already used by a different transaction (${t.summary}).`);
      err.outcome = 'rejected'; err.hash = hash; err.nonce = built.nonce; throw err;
    }
    if (NETWORK_CODES.has(code) || /timeout|timed out|socket|network|ECONN|fetch|503|502|504|429/i.test(m)) {
      // The node may or may not have received the bytes. Unknown — must be tracked before anything else is sent.
      log('broadcast', { node: url, ok: false, error: m, meaning: 'UNKNOWN — the node may have accepted the transaction; do not resend until tracked' });
      const err = new Error(`Unknown outcome: ${host(url)} did not answer properly (${m}). The transaction may still be pending — check status before sending anything else.`);
      err.outcome = 'unknown'; err.hash = hash; err.nonce = built.nonce; throw err;
    }
    // A definite rejection (invalid, insufficient funds, gas too low…): nothing is pending.
    log('broadcast', { node: url, ok: false, error: m, meaning: 'rejected by the node — nothing was accepted' });
    const err = new Error(`Rejected by ${host(url)}: ${m}`);
    err.outcome = 'rejected'; err.hash = hash; err.nonce = built.nonce; throw err;
  }

  // Where is a broadcast transaction now? Asks every node.
  async track({ hash, from, nonce }) {
    const nodes = [];
    let mined = null, pendingTx = null, fees = null;
    for (const url of this.urls()) {
      const p = this.provider(url);
      try {
        await this.ensureMainnet(url);
        const [tx, receipt, latestNonce] = await Promise.all([
          p.send('eth_getTransactionByHash', [hash]), p.send('eth_getTransactionReceipt', [hash]), p.getTransactionCount(from, 'latest'),
        ]);
        const state = receipt ? (Number(receipt.status) === 1 ? 'mined' : 'reverted') : tx ? 'pending in mempool' : (latestNonce > nonce ? 'not found — nonce already used by another tx (replaced/dropped)' : 'not found');
        nodes.push({ url, ok: true, state, block: receipt ? Number(receipt.blockNumber) : null });
        if (tx && !receipt && !pendingTx) pendingTx = { url, tx };
        if (receipt) mined = { status: Number(receipt.status), block: Number(receipt.blockNumber), gasUsed: BigInt(receipt.gasUsed).toString(), feeEth: ethers.formatEther(BigInt(receipt.gasUsed) * BigInt(receipt.effectiveGasPrice || 0)) };
      } catch (e) { nodes.push({ url, ok: false, state: 'error', error: errMsg(e) }); }
    }
    if (pendingTx) {
      // Explain why it may be stuck: its fee cap vs. the current base fee.
      try {
        const p = this.provider(pendingTx.url);
        const block = await p.getBlock('latest');
        const t = pendingTx.tx;
        const maxFee = BigInt(t.maxFeePerGas || t.gasPrice || 0), prio = BigInt(t.maxPriorityFeePerGas || 0);
        fees = {
          txMaxFeeGwei: ethers.formatUnits(maxFee, 'gwei'), txPriorityGwei: ethers.formatUnits(prio, 'gwei'),
          baseFeeGwei: block?.baseFeePerGas != null ? ethers.formatUnits(block.baseFeePerGas, 'gwei') : null,
          stuck: block?.baseFeePerGas != null && maxFee < block.baseFeePerGas,
        };
      } catch { /* informational only */ }
    }
    let summary, state;
    if (mined) { state = mined.status === 1 ? 'confirmed' : 'reverted'; summary = mined.status === 1 ? `Confirmed in block ${mined.block}` : `Reverted in block ${mined.block}`; }
    else if (nodes.some(n => /mempool/.test(n.state))) {
      state = 'pending';
      summary = 'Pending — in the mempool of ' + nodes.filter(n => /mempool/.test(n.state)).length + ' of ' + nodes.length + ' nodes';
      if (fees?.stuck) summary += ` — STUCK: its max fee ${Number(fees.txMaxFeeGwei).toFixed(2)} gwei is below the current base fee ${Number(fees.baseFeeGwei).toFixed(2)} gwei, miners will not take it. Use Speed up.`;
      else if (fees) summary += ` (max fee ${Number(fees.txMaxFeeGwei).toFixed(2)} gwei, priority ${Number(fees.txPriorityGwei).toFixed(3)} gwei, base fee now ${fees.baseFeeGwei != null ? Number(fees.baseFeeGwei).toFixed(2) : '?'} gwei)`;
    }
    else if (nodes.some(n => /replaced/.test(n.state))) { state = 'dropped'; summary = 'Dropped or replaced — nonce was used by a different transaction'; }
    else if (nodes.every(n => !n.ok)) { state = 'unknown'; summary = 'Cannot check — every node failed'; }
    else { state = 'unseen'; summary = 'Not seen by any node'; }
    return { hash, summary, state, mined, nodes, fees };
  }

  // Replace a pending transaction: same nonce, same to/value/data (speed up) or 0 ETH to self (cancel),
  // fees bumped at least +50% over the old ones and not below the current market. ONE broadcast attempt.
  async replace({ privateKey, hash, mode }, log = () => {}) {
    const wallet = new ethers.Wallet(privateKey);
    const from = wallet.address;
    let original = null, builtOn = null;
    const built = await this.withFailover(async (p, url) => {
      builtOn = url;
      const [tx, receipt] = await Promise.all([p.send('eth_getTransactionByHash', [hash]), p.send('eth_getTransactionReceipt', [hash])]);
      if (receipt) throw new Error(`already mined in block ${Number(receipt.blockNumber)} — nothing to replace`);
      if (!tx) throw new Error('this node does not have the pending transaction — cannot read its nonce and fees here');
      if (ethers.getAddress(tx.from) !== from) throw new Error('pending transaction is not from this profile');
      original = tx;
      const nonce = Number(tx.nonce);
      const [fd, block] = await Promise.all([p.getFeeData(), p.getBlock('latest')]);
      const oldMax = BigInt(tx.maxFeePerGas || tx.gasPrice || 0), oldPrio = BigInt(tx.maxPriorityFeePerGas || tx.gasPrice || 0);
      const base = block?.baseFeePerGas ?? 0n;
      const marketPrio = fd.maxPriorityFeePerGas || ethers.parseUnits('1', 'gwei');
      const bump = (x) => x * 15n / 10n;
      const prio = [bump(oldPrio), marketPrio * 2n, ethers.parseUnits('1', 'gwei')].reduce((a, b) => a > b ? a : b);
      const maxFee = [bump(oldMax), base * 2n + prio].reduce((a, b) => a > b ? a : b);
      const next = mode === 'cancel'
        ? { chainId: 1, from, to: from, value: 0n, data: '0x', nonce, type: 2, maxFeePerGas: maxFee, maxPriorityFeePerGas: prio, gasLimit: 21000n }
        : { chainId: 1, from, to: tx.to, value: BigInt(tx.value), data: tx.input, nonce, type: 2, maxFeePerGas: maxFee, maxPriorityFeePerGas: prio, gasLimit: BigInt(tx.gas) };
      const balance = await p.getBalance(from);
      const maxCost = next.value + next.gasLimit * maxFee;
      log('built', {
        node: url, mode, replaces: hash, nonce,
        oldMaxFeeGwei: ethers.formatUnits(oldMax, 'gwei'), oldPriorityGwei: ethers.formatUnits(oldPrio, 'gwei'),
        baseFeeGwei: ethers.formatUnits(base, 'gwei'),
        newMaxFeeGwei: ethers.formatUnits(maxFee, 'gwei'), newPriorityGwei: ethers.formatUnits(prio, 'gwei'),
        gasLimit: next.gasLimit.toString(), balanceEth: ethers.formatEther(balance), maxCostEth: ethers.formatEther(maxCost),
      });
      if (balance < maxCost) throw new Error(`insufficient ETH for the replacement: balance ${ethers.formatEther(balance)}, need up to ${ethers.formatEther(maxCost)}`);
      return next;
    });
    const raw = await wallet.signTransaction(built);
    const newHash = ethers.keccak256(raw);
    log('signed', { hash: newHash, nonce: built.nonce, replaces: hash });
    let m, code;
    try {
      const returned = await this.provider(builtOn).send('eth_sendRawTransaction', [raw]);
      log('broadcast', { node: builtOn, ok: true, returnedHash: returned });
      return { hash: newHash, nonce: built.nonce, from, node: builtOn, outcome: 'accepted', replaces: hash, mode, to: built.to, value: built.value.toString() };
    } catch (e) { m = errMsg(e); code = e?.code; }
    if (/already known|known transaction|already exists/i.test(m)) {
      log('broadcast', { node: builtOn, ok: true, note: m });
      return { hash: newHash, nonce: built.nonce, from, node: builtOn, outcome: 'accepted', replaces: hash, mode, to: built.to, value: built.value.toString() };
    }
    const unknown = NETWORK_CODES.has(code) || /timeout|timed out|socket|network|ECONN|fetch|503|502|504|429/i.test(m);
    log('broadcast', { node: builtOn, ok: false, error: m, meaning: unknown ? 'UNKNOWN — node may have accepted it' : /nonce too low/i.test(m) ? 'nonce already mined (the original probably just got in) — check status of the original' : 'rejected' });
    const err = new Error((unknown ? 'Unknown outcome: ' : 'Rejected: ') + m);
    err.outcome = unknown ? 'unknown' : 'rejected'; err.hash = newHash; err.nonce = built.nonce; throw err;
  }

  // Are there transactions waiting for this address? Compares latest vs pending nonce on every node.
  async pendingCheck(address) {
    const nodes = [];
    for (const url of this.urls()) {
      const p = this.provider(url);
      try {
        await this.ensureMainnet(url);
        const [latest, pending] = await Promise.all([p.getTransactionCount(address, 'latest'), p.getTransactionCount(address, 'pending')]);
        nodes.push({ url, ok: true, latest, pending, waiting: pending - latest });
      } catch (e) { nodes.push({ url, ok: false, error: errMsg(e) }); }
    }
    const waiting = Math.max(0, ...nodes.filter(n => n.ok).map(n => n.waiting));
    return { address, waiting, nodes };
  }
}

module.exports = { Chain, errMsg, host };
