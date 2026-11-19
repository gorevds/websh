// The cached page can outlive a server rollback. Exercise observable
// requests and persisted trust independently of the SSH process.
const assert = require('node:assert/strict');
const {createHash} = require('node:crypto');
const {mkEnv,cleanup,FakeWebsh,until} = require('./sealed_harness');
const addr = {host:'machine.example',port:2202};
const sample = { ...addr, username:'sample',password:'disposable test' };
const bytes = Buffer.alloc(51,3);
const key = 'ssh-ed25519 '+bytes.toString('base64');
const fingerprint = 'SHA256:'+createHash('sha256').update(bytes).digest('base64').replace(/=+$/,'');
const json = (status,obj) => ({status,headers:{'Content-Type':'application/json'},body:Buffer.from(JSON.stringify(obj))});
let passed = 0, failed = 0;

async function exercise(kind) {
  const srv = await new FakeWebsh().init();
  const config = srv.config.bind(srv);
  srv.config = () => ({...config(),host_key_pin:true});
  const legacy = [], pinned = [];
  srv.hooks.connect = async request => {
    legacy.push(request);
    return json(200,{session_id:srv.newSession()});
  };
  srv.hooks.connect_pinned = async request => {
    pinned.push(request);
    if (kind === 'rollback') return json(404,{error:'unknown action'});
    if (pinned.length === 1) return json(409,{...addr,key,fingerprint,code:'host_key_confirmation'});
    return json(503,{error:'session opening failed'});
  };
  const env = await mkEnv({server:srv});
  try {
    const {win} = env;
    const slots = () => win.eval('_idbGet(' + JSON.stringify('ssh-host-key:' + JSON.stringify([addr.host, addr.port])) + ')');
    const ctrl = new win.AbortController();
    const result = win.connectWithHostKey(sample,addr.host,addr.port,true,ctrl.signal);
    if (kind !== 'rollback') {
      const shown = await until(()=>!win.document.getElementById('sshHostKeyOv').classList.contains('h'),2000);
      assert.ok(shown,'first contact showed confirmation');
      if (kind === 'stale dialog') ctrl.abort();
      else win.answerSshHostKey(true);
    }
    const reply = await result;
    assert.ok(!reply.session_id,'failed or cancelled handshake must not release a session');
    assert.equal(legacy.length,0,'protected connection never calls legacy connect');
    assert.equal(await slots(),undefined,'unconfirmed or failed handshake left no permanent pin');
    assert.equal(pinned.length,kind==='failed approval' ? 2 : 1);
  } finally { cleanup(env); }
}

async function conflictingTabDecisions() {
  const shared = new (require('fake-indexeddb').IDBFactory)();
  const tabs = [];
  const dropped = [];
  try {
    for (let i = 0; i < 2; i++) {
      const srv = await new FakeWebsh().init(), config = srv.config.bind(srv);
      srv.config = () => ({...config(),host_key_pin:true});
      const material = Buffer.alloc(51,i + 1);
      const currentKey = 'ssh-ed25519 '+material.toString('base64');
      const fp = 'SHA256:'+createHash('sha256').update(material).digest('base64').replace(/=+$/,'');
      let calls = 0;
      srv.hooks.connect_pinned = async () => ++calls === 1
        ? json(409,{...addr,code:'host_key_confirmation',key:currentKey,fingerprint:fp})
        : json(200,{session_id:'session-'+i,host_key_policy:'browser'});
      srv.hooks.disconnect = async r => { dropped.push(JSON.parse(Buffer.from(r.body)).session_id); return json(200,{}); };
      const env = await mkEnv({server:srv,beforeBoot:win=>{win.indexedDB=shared;}});
      const {win} = env;
      const pending=win.connectWithHostKey(sample,addr.host,addr.port,true,new win.AbortController().signal);
      tabs.push({env,pending,currentKey});
      assert.ok(await until(()=>!win.document.getElementById('sshHostKeyOv').classList.contains('h'),2000));
    }
    tabs[0].env.win.answerSshHostKey(true);
    assert.equal((await tabs[0].pending).session_id,'session-0');
    tabs[1].env.win.answerSshHostKey(true);
    assert.ok(!(await tabs[1].pending).session_id,'stale tab cannot replace accepted host identity');
    assert.ok(await until(()=>dropped.includes('session-1'),1000),'stale unused session was closed');
    const slot='ssh-host-key:'+JSON.stringify([addr.host,addr.port]);
    const final=await tabs[0].env.win.eval('_idbGet('+JSON.stringify(slot)+')');
    assert.equal(final.key,tabs[0].currentKey);
  } finally { for(const t of tabs) cleanup(t.env); }
}

(async () => {
  for (const kind of ['rollback','failed approval','stale dialog']) {
    try { await exercise(kind); passed++; }
    catch (e) { failed++; console.log('FAIL '+kind+': '+e.message); }
  }
  try { await conflictingTabDecisions(); passed++; }
  catch (e) { failed++; console.log('FAIL conflicting tabs: '+e.message); }
  console.log('  passed: '+passed+'   failed: '+failed);
  process.exitCode=failed?1:0;
})();
