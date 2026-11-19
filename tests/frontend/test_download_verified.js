// Fixed CRC32 vector from the standard "123456789" checksum example.
// The browser must publish only a verified result, both to the OS picker
// and through the fallback download link.
const assert = require('node:assert/strict');
const {mkEnv, cleanup, until, FakeWebsh} = require('./sealed_harness');
const body = Buffer.from('123456789');
const bytes = Buffer.from('0000000331323300000006343536373839000000000000000000000009cbf43926', 'hex');
let passed = 0, failed = 0;

async function scenario(sealed, kind) {
  const server = await new FakeWebsh().init();
  const config = server.config.bind(server);
  server.config = () => ({...config(),download_verified:1});
  const env = await mkEnv({server,sealed});
  const {win} = env;
  const pane = win.createPane(win.document.getElementById('panes'));
  pane.sid = server.newSession();
  let fetches = 0, writes = [], closed = 0, aborted = 0, saved = [], onWrite;
  let releaseWrite;
  const allowWrite = new Promise(resolve => { releaseWrite = resolve; });
  let wire = Buffer.from(bytes);
  if (kind === 'truncated') wire = wire.subarray(0,-1);
  if (kind === 'checksum') wire[wire.length - 1] ^= 1;
  server.hooks.download = async request => {
    fetches++;
    assert.equal(request.query.verified, '1');
    return {status:200,headers:{'Content-Type':'application/vnd.websh.download; version=1'},body:wire};
  };
  if (kind === 'read failure') {
    const fetch = win.apiFetch;
    win.apiFetch = async (url,opts) => {
      const response = await fetch(url,opts);
      if (!String(url).includes('action=download')) return response;
      const reader = response.body.getReader();
      let started = false;
      return {ok:true, headers:response.headers, body:{getReader:() => ({
        async read() {
          if (started) { await reader.cancel(); throw Error('transport lost'); }
          started=true;
          const first = await reader.read();
          return {done:false,value:first.value.subarray(0,7)};
        }
      })}};
    };
  }
  win.showSaveFilePicker = async () => {
    if (kind === 'picker dismissed') throw new win.DOMException('dismissed', 'AbortError');
    return {createWritable:async () => ({
      async write(chunk) {
        writes.push(Buffer.from(chunk));
        if (kind === 'write failure') throw Error('write failed');
        if (kind === 'cancel' || kind === 'backpressure') {
          if (onWrite) onWrite();
          await allowWrite;
        }
      },
      async close() { if (kind === 'close failure') throw Error('close failed'); closed++; },
      async abort() { aborted++; }
    })};
  };
  if (kind === 'fallback') delete win.showSaveFilePicker;
  win.URL.createObjectURL = blob => { saved.push(blob); return 'blob:fixture'; };
  win.HTMLAnchorElement.prototype.click = () => {};
  try {
    const writing = new Promise(resolve => { onWrite = resolve; });
    const operation = win.startFastDownload(pane.id,'/report.txt',{settleDelay:1});
    if (kind === 'cancel' || kind === 'backpressure') {
      assert.ok(await Promise.race([writing.then(()=>true),until(()=>false,1500)]), 'sink began receiving data');
      assert.equal(closed,0);
      assert.equal(writes.length,1,'wait for sink before writing the next frame');
      if (kind === 'cancel') win.cancelDownload(pane.id);
      releaseWrite();
    }
    const success = await operation;
    const complete = ['success','fallback','backpressure'].includes(kind);
    assert.equal(success,complete, 'result agrees with file publication');
    assert.equal(fetches,kind === 'picker dismissed' ? 0 : 1);
    assert.equal(saved.length,kind === 'fallback' ? 1 : 0);
    if (kind === 'fallback') assert.deepEqual(Buffer.from(await saved[0].arrayBuffer()),body);
    else if (complete) {
      assert.deepEqual(Buffer.concat(writes),body);
      assert.equal(closed,1);
      assert.equal(aborted,0);
    } else {
      assert.equal(closed,0);
      assert.equal(aborted,kind === 'picker dismissed' ? 0 : 1);
    }
  } finally { releaseWrite(); cleanup(env); }
}

(async () => {
  for (const sealed of [false,true]) {
    for (const kind of ['success','backpressure','truncated','checksum','write failure','close failure',
                       'read failure','picker dismissed','cancel','fallback']) {
      try { await scenario(sealed,kind); passed++; }
      catch (e) { failed++; console.log('FAIL '+(sealed?'sealed ':'plain ')+kind+': '+e.stack); }
    }
  }
  console.log('  passed: '+passed+'   failed: '+failed);
  process.exitCode = failed ? 1 : 0;
})();
