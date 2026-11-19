// Distinguish a confirmed placement, a skipped move and an unconfirmed PTY command.
const assert = require('node:assert/strict');
const {mkEnv, cleanup} = require('./sealed_harness');

(async () => {
  const env = await mkEnv();
  try {
    const win = env.win;
    const pane = () => {
      const p = win.createPane(win.document.getElementById('panes'));
      p.sid = env.srv.newSession();
      p.upload = {currentTmp: '.websh-tmp-a', currentFile: 'report.txt',
                  staged: [], placed: [], destDir: null};
      return p;
    };
    const banner = p => p.el.querySelector('.upload-progress-text');
    for (const persistent of [false, true]) {
      const p = pane();
      p.persistent = persistent;
      win.api = async action => action === 'upload_finalize'
        ? {non_persistent: true} : {ok: true};
      await win.finalizeUploadedFile(p);
      p.upload.currentTmp = '.websh-tmp-b';
      p.upload.currentFile = 'report2.txt';
      await win.finalizeUploadedFile(p);
      win.finishUpload(p, true);
      assert.match(banner(p).textContent, /(?:sent|submitted).*2.*check.*terminal/i);
      assert.doesNotMatch(banner(p).textContent, /upload complete|saved to|alt.screen/i);
      for (const name of ['.websh-tmp-a', '.websh-tmp-b', 'report.txt', 'report2.txt'])
        assert.ok((banner(p).title + banner(p).textContent).includes(name));
    }
    for (const result of [{ok: false, error: 'not delivered'}, {ok: true, alive: false},
                          {_status: 503, ok: true}, null, 'lost reply', 'timeout']) {
      const p = pane();
      p.persistent = false;
      win.INPUT_STALL_MS = 10;
      let calls = 0;
      win.api = async (action, options) => {
        ++calls;
        if (result === 'lost reply') throw new Error('disconnected');
        if (result === 'timeout') return new Promise((_, reject) =>
          options.signal.addEventListener('abort', () => reject(new Error('timeout'))));
        return result;
      };
      let error;
      try { await win.finalizeUploadedFile(p); } catch (e) { error = e; }
      assert.ok(error, 'negative or missing acknowledgement');
      assert.equal(calls, 1, 'ambiguous command must never be replayed');
      win.finishUpload(p, false, win.describeFinalizeError(error, p.upload));
      assert.match(banner(p).textContent, /unconfirmed|unknown|uncertain/i);
      assert.match(banner(p).textContent, /\.websh-tmp-a/);
      assert.doesNotMatch(banner(p).textContent, /saved to|upload complete/i);
    }
    const alt = pane();
    alt.persistent = false;
    Object.defineProperty(alt.term, 'buffer', {value: {active: {type: 'alternate'}}});
    win.api = async () => { throw new Error('foreground command attempted inside editor'); };
    await win.finalizeUploadedFile(alt);
    win.finishUpload(alt, true);
    assert.match(banner(alt).textContent, /\.websh-tmp-a/);
    assert.match(banner(alt).textContent, /alt.screen|manually|staged/i);

    const chosen = pane();
    chosen.persistent = false;
    chosen.upload.destDir = '/reports';
    win.api = async action => {
      assert.equal(action, 'upload_finalize');
      return {ok: true, path: '/reports/report(1).txt'};
    };
    await win.finalizeUploadedFile(chosen);
    win.finishUpload(chosen, true);
    assert.match(banner(chosen).textContent, /Saved to \/reports\/report\(1\)\.txt/);
    console.log('  passed: 10   failed: 0');
  } finally { cleanup(env); }
})().catch(error => { console.error(error); process.exitCode = 1; });
