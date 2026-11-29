// Settlement of the send log: every entry that is still 'broadcast' (accepted, not mined) or 'unknown'
// is tracked on chain and given its final status. Pure function of (store, chain) so it can be tested.
//   mined            → confirmed / reverted; the entry it replaced (if any) → replaced
//   nonce used by another tx → replaced (if that tx is a confirmed entry of ours with the same nonce) else dropped
//   unknown but now seen in a mempool → broadcast
async function settleSendLog(store, chain) {
  let changed = false;
  const all = () => store.listSendLog();
  for (const e of all().filter(x => (x.status === 'broadcast' || x.status === 'unknown') && x.hash)) {
    let res;
    try { res = await chain.track({ hash: e.hash, from: e.from, nonce: e.nonce }); } catch { continue; }
    if (res.mined) {
      store.updateSendEntry(e.id, { status: res.mined.status === 1 ? 'confirmed' : 'reverted', block: res.mined.block, feeEth: res.mined.feeEth });
      store.logStep(e.id, 'settled', { summary: res.summary });
      changed = true;
      if (e.replaces) {
        const orig = all().find(x => x.hash === e.replaces);
        if (orig && orig.status !== 'confirmed') { store.updateSendEntry(orig.id, { status: 'replaced', replacedBy: e.hash }); store.logStep(orig.id, 'settled', { summary: `replaced by ${e.hash} (${e.kind})` }); }
      }
    } else if (res.state === 'dropped') {
      const winner = all().find(x => x.id !== e.id && x.from === e.from && x.nonce === e.nonce && x.status === 'confirmed');
      store.updateSendEntry(e.id, winner ? { status: 'replaced', replacedBy: winner.hash } : { status: 'dropped' });
      store.logStep(e.id, 'settled', { summary: res.summary });
      changed = true;
    } else if (res.state === 'pending' && e.status === 'unknown') {
      store.updateSendEntry(e.id, { status: 'broadcast' });
      changed = true;
    }
  }
  return changed;
}

module.exports = { settleSendLog };
