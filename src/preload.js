const { contextBridge, ipcRenderer } = require('electron');

async function call(channel, payload) {
  const res = await ipcRenderer.invoke(channel, payload);
  if (!res.ok) { const e = new Error(res.error); if (res.attempts) e.attempts = res.attempts; if (res.outcome) e.outcome = res.outcome; if (res.hash) e.hash = res.hash; throw e; }
  return res.data;
}

contextBridge.exposeInMainWorld('api', {
  profiles: {
    list: () => call('profiles:list'),
    create: (p) => call('profiles:create', p),
    unlock: (p) => call('profiles:unlock', p),
    lock: (p) => call('profiles:lock', p),
    rename: (p) => call('profiles:rename', p),
    delete: (p) => call('profiles:delete', p),
    exportKey: (p) => call('profiles:exportKey', p),
  },
  settings: {
    get: () => call('settings:get'),
    setRpcs: (p) => call('settings:setRpcs', p),
    setWatch: (p) => call('settings:setWatch', p),
    watcherStatus: () => call('settings:watcherStatus'),
    testRpc: (p) => call('settings:testRpc', p),
    testNotification: () => call('settings:testNotification'),
  },
  events: {
    onIncoming: (cb) => ipcRenderer.on('watcher:incoming', (_e, data) => cb(data)),
    onFocusProfile: (cb) => ipcRenderer.on('watcher:focus', (_e, data) => cb(data)),
    onSendLogUpdated: (cb) => ipcRenderer.on('sendlog:updated', () => cb()),
  },
  chain: {
    ethBalance: (p) => call('chain:ethBalance', p),
    allBalances: (p) => call('chain:allBalances', p),
    gas: () => call('chain:gas'),
    tokenInfo: (p) => call('chain:tokenInfo', p),
    tokenBalance: (p) => call('chain:tokenBalance', p),
  },
  tokens: {
    list: (p) => call('tokens:list', p),
    add: (p) => call('tokens:add', p),
    remove: (p) => call('tokens:remove', p),
  },
  tx: {
    estimateEth: (p) => call('tx:estimateEth', p),
    estimateToken: (p) => call('tx:estimateToken', p),
    send: (p) => call('tx:send', p),
    unsettled: (p) => call('tx:unsettled', p),
    replace: (p) => call('tx:replace', p),
    settle: () => call('tx:settle'),
    track: (p) => call('tx:track', p),
    pendingCheck: (p) => call('tx:pendingCheck', p),
    log: (p) => call('tx:log', p),
  },
  util: {
    openExternal: (url) => call('util:openExternal', { url }),
    copy: (text) => call('util:copy', { text }),
    deriveFromText: (text) => call('util:deriveFromText', { text }),
  },
});
