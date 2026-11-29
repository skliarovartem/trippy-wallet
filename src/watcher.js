// Background watcher: polls every profile's ETH and token balances (no password needed for reads)
// and reports changes so main.js can show a system notification and refresh the UI.
// Pure balance comparison — no eth_getLogs, no history. Uses RPC failover like everything else.
//
// A change is reported only after it has been seen on two consecutive polls. A single differing
// read can come from a lagging node after a failover; two in a row means the chain really moved.
const { ethers } = require('ethers');
const { errMsg } = require('./chain');

class Watcher {
  constructor(store, chain, onEvent) {
    this.store = store;
    this.chain = chain;
    this.onEvent = onEvent;
    this.last = new Map();      // address -> { eth: bigint, tokens: { [addrLower]: bigint } }  (confirmed baseline)
    this.candidate = new Map(); // address -> same shape: a differing read waiting for confirmation
    this.timer = null;
    this.busy = false;
    this.status = { ok: null, url: null, error: null, at: null };
  }

  start() {
    this.stop();
    const secs = Math.max(5, Number(this.store.settings.pollSeconds) || 15);
    this.timer = setInterval(() => this.tick(), secs * 1000);
    this.tick();
  }
  stop() { if (this.timer) clearInterval(this.timer); this.timer = null; }
  restart() { this.start(); }

  async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      const ids = new Set(this.store.profiles.map(p => p.id));
      for (const addr of [...this.last.keys()]) if (!this.store.profiles.some(p => p.address === addr)) { this.last.delete(addr); this.candidate.delete(addr); }
      for (const p of this.store.profiles) {
        if (!ids.has(p.id)) continue;
        try {
          const tokens = this.store.listTokens(p.id);
          const bal = await this.chain.getAllBalances(p.address, tokens);
          this.compare(p, tokens, bal);
          this.status = { ok: true, url: bal.node, error: null, at: Date.now() };
        } catch (e) {
          this.status = { ok: false, url: null, error: `${p.name}: ${errMsg(e)}`, at: Date.now() };
        }
      }
    } finally { this.busy = false; }
  }

  compare(p, tokens, bal) {
    const addr = p.address;
    const eth = BigInt(bal.eth);
    const now = { eth, tokens: {} };
    for (const t of tokens) {
      const raw = bal.tokens[t.address.toLowerCase()];
      if (raw != null) now.tokens[t.address.toLowerCase()] = BigInt(raw);
    }
    const prev = this.last.get(addr);
    if (!prev) { this.last.set(addr, now); return; } // first read: baseline, no notifications

    // Only tokens still in the list are compared; a removed-and-re-added token starts from a fresh baseline.
    const keys = tokens.map(t => t.address.toLowerCase());
    const diffs = [];
    if (eth !== prev.eth) diffs.push({ kind: 'eth', key: 'eth', before: prev.eth, after: eth });
    for (const t of tokens) {
      const k = t.address.toLowerCase();
      if (now.tokens[k] != null && prev.tokens[k] != null && now.tokens[k] !== prev.tokens[k]) diffs.push({ kind: 'erc20', key: k, token: t, before: prev.tokens[k], after: now.tokens[k] });
    }

    const cand = this.candidate.get(addr);
    const confirmed = [];
    for (const d of diffs) {
      const c = cand && (d.key === 'eth' ? cand.eth : cand.tokens[d.key]);
      if (c != null && c === d.after) confirmed.push(d); // same new value seen twice in a row
    }
    // Remember this read as the candidate for next time (only when something differs from the baseline).
    this.candidate.set(addr, diffs.length ? now : null);

    for (const d of confirmed) {
      const out = d.after < d.before;
      const delta = out ? d.before - d.after : d.after - d.before;
      if (d.kind === 'eth') {
        this.onEvent({ kind: 'eth', direction: out ? 'out' : 'in', profileId: p.id, profileName: p.name, address: addr, amount: ethers.formatEther(delta), symbol: 'ETH', balance: ethers.formatEther(d.after) });
        prev.eth = d.after;
      } else {
        this.onEvent({ kind: 'erc20', direction: out ? 'out' : 'in', profileId: p.id, profileName: p.name, address: addr, amount: ethers.formatUnits(delta, d.token.decimals), symbol: d.token.symbol, balance: ethers.formatUnits(d.after, d.token.decimals) });
        prev.tokens[d.key] = d.after;
      }
    }
    // Baseline for tokens: keep confirmed values, add first readings of new tokens, drop removed ones.
    const nextTokens = {};
    for (const k of keys) {
      if (prev.tokens[k] != null) nextTokens[k] = prev.tokens[k];
      else if (now.tokens[k] != null) nextTokens[k] = now.tokens[k];
    }
    this.last.set(addr, { eth: prev.eth, tokens: nextTokens });
    if (confirmed.length) this.candidate.set(addr, null);
  }
}

module.exports = { Watcher };
