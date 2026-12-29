// Exercise the complete upload queue. A PTY acknowledgement cannot prove
// placement, and a missing HTTP acknowledgement cannot prove a failed move.
const assert = require('node:assert/strict');
const {mkEnv, cleanup, until, enc, dec} = require('./sealed_harness');

const cases = [];
function test(name, fn) { cases.push({name, fn}); }
const json = (status, data) => ({status, headers: {'Content-Type': 'application/json'},
                                body: enc.encode(JSON.stringify(data))});
const body = req => JSON.parse(dec.decode(req.body));
const banner = p => p.el.querySelector('.upload-progress-text').textContent;
const start = ({win, p}, names, destDir) => win.startUploadFiles(p.id,
  names.map(name => new win.File(name === '__init__.py' ? [] : [name], name)), {destDir});

async function finished(p) {
  assert.ok(await until(() => !p.upload || p.upload.cancelled, 6000), 'stuck at ' + banner(p));
  return banner(p);
}

for (const screen of ['normal', 'alternate']) {
  test('plain SSH: placement without typing on the ' + screen + ' screen', async env => {
    const {p, srv} = env;
    Object.defineProperty(p.term, 'buffer', {value: {active: {type: screen}}});
    let target;
    srv.hooks.upload_finalize = req => { target = body(req); };
    start(env, ['report.txt']);
    const result = await finished(p);
    assert.equal(srv.sessions[p.sid].inputCalls, 0, 'placement wrote to the foreground program');
    assert.ok(target && target.home === true && !target.dir, result);
    assert.match(result, /saved to \/home\/u\/report\.txt/i);
    assert.equal(dec.decode(srv.files['/final/report.txt']), 'report.txt');
  });
}

test('unexpected non-persistent response cannot cause foreground input', async env => {
  const {p, srv} = env;
  p.persistent = true;
  srv.hooks.upload_finalize = () => json(200, {ok: false, non_persistent: true});
  start(env, ['report.txt']);
  const result = await finished(p);
  assert.equal(srv.sessions[p.sid].inputCalls, 0);
  assert.doesNotMatch(result, /upload complete|saved to .*report\.txt/i);
  assert.match(result, /\.websh-tmp-/);
});

test('chosen folder: show the confirmed name after a collision', async env => {
  const {p, srv} = env;
  let target;
  srv.hooks.upload_finalize = req => {
    target = body(req);
    return json(200, {ok: true, path: '/reports/report(1).txt'});
  };
  start(env, ['report.txt'], '/reports');
  assert.match(await finished(p), /Saved to \/reports\/report\(1\)\.txt/);
  assert.equal(target.dir, '/reports');
  assert.equal(srv.sessions[p.sid].inputCalls, 0);
});

for (const phase of ['piece', 'failed piece', 'placement', 'cancel']) {
  test('a different session during ' + phase + ' never inherits transfers', async env => {
    const {win, p, srv} = env;
    const original = p.sid;
    const replacement = srv.newSession();
    win.UPLOAD_CHUNK_BYTES = 4;
    const transfers = [];
    const handle = srv.handle.bind(srv);
    srv.handle = async req => {
      if (/^(upload|upload_finalize|upload_cancel|input)$/.test(req.action)) {
        const sid = req.action === 'upload' ? req.query.session_id : body(req).session_id;
        transfers.push([req.action, sid === original ? 'original' : 'replacement']);
      }
      const result = await handle(req);
      if (p.sid === original && req.action === (phase === 'placement' ? 'upload_finalize' : 'upload')) {
        p.sid = replacement;
        if (phase === 'cancel') win.cancelUpload(p.id);
        if (phase === 'failed piece') throw new TypeError('Failed to fetch');
      }
      return result;
    };
    start(env, [phase === 'piece' ? 'longfile' : 'one', 'second.txt'], '/reports');
    const result = await finished(p);
    assert.equal(p.sid, replacement, 'the session really changed');
    assert.ok(transfers.every(([, which]) => which === 'original'), JSON.stringify(transfers));
    assert.deepEqual(transfers.filter(([a]) => a !== 'upload_cancel').map(([a]) => a),
                     phase === 'placement' ? ['upload', 'upload_finalize'] : ['upload']);
    assert.doesNotMatch(result, /upload complete|saved 2 files/i);
  });
}

test('a zero-byte file in a queue is staged explicitly and the third file arrives', async env => {
  const {p, srv} = env;
  srv.hooks.upload = req => {
    if (!req.body.length && req.query.offset !== '0') return json(400, {error: 'empty body'});
  };
  start(env, ['one', '__init__.py', 'three'], '/reports');
  const result = await finished(p);
  assert.ok(srv.files['/final/__init__.py'], result);
  assert.equal(srv.files['/final/__init__.py'].length, 0);
  assert.equal(dec.decode(srv.files['/final/three']), 'three');
  assert.match(result, /saved 3 files|upload complete/i);
});

test('only an explicit rate refusal retries placement and continues the queue', async env => {
  const {p, srv} = env;
  const attempts = [];
  srv.hooks.upload_finalize = req => {
    attempts.push(body(req));
    if (attempts.length === 2) return json(429, {error: 'rate_limited', code: 'rate_limited'});
  };
  start(env, ['one', 'two', 'three'], '/reports');
  const result = await finished(p);
  assert.deepEqual(attempts.map(req => req.final), ['one', 'two', 'two', 'three'], result);
  assert.deepEqual(attempts[1], attempts[2], 'retry the exact same staged file');
  assert.equal(srv.uploads.length, 3, 'no retransmission of file bytes');
  assert.equal(dec.decode(srv.files['/final/three']), 'three');
  assert.match(result, /saved 3 files|upload complete/i);
});

for (const fault of ['lost response', 'proxy 429', 'proxy 502']) {
  test('placement succeeded before ' + fault + ': show both potential locations once', async env => {
    const {p, srv} = env;
    const handle = srv.handle.bind(srv);
    const attempts = [];
    srv.handle = async req => {
      const result = await handle(req);
      if (req.action === 'upload_finalize') {
        const file = body(req);
        attempts.push(file);
        delete srv.files[file.tmp];
        if (file.final === 'two.txt') {
          if (fault === 'lost response') throw new TypeError('Failed to fetch');
          return json(fault === 'proxy 429' ? 429 : 502, {error: 'proxy error'});
        }
      }
      return result;
    };
    start(env, ['one', 'two.txt', 'three'], '/reports');
    const result = await finished(p);
    assert.equal(dec.decode(srv.files['/final/two.txt']), 'two.txt', 'the file was moved');
    assert.deepEqual(attempts.map(req => req.final), ['one', 'two.txt'], 'do not repeat or continue');
    assert.ok(!srv.files[attempts[1].tmp], 'the temporary copy is gone');
    assert.doesNotMatch(result, /saved to your home|upload complete/i);
    assert.match(result, /unknown|uncertain|unconfirmed|check|verify/i);
    for (const part of ['two.txt', '/reports', attempts[1].tmp]) assert.ok(result.includes(part), result);
  });
}

(async () => {
  let failed = 0;
  for (const {name, fn} of cases) {
    console.log('=== ' + name + ' ===');
    const env = await mkEnv();
    try {
      const {win, srv} = env;
      win.UPLOAD_RETRY_BASE_MS = 5;
      const p = env.p = win.createPane(win.document.getElementById('panes'));
      p.sid = srv.newSession();
      p.host = 'host';
      p.persistent = false;
      await fn(env);
    } catch (e) {
      ++failed;
      console.log('  FAIL: ' + e.message);
    } finally { cleanup(env); }
  }
  console.log('  passed: ' + (cases.length - failed) + '   failed: ' + failed);
  if (failed) process.exitCode = 1;
})().catch(error => { console.error(error); process.exitCode = 1; });
