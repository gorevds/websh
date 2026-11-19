// Five regression checks cross the browser, API and disposable SSH target.
// MAX_DOWNLOAD_SIZE applies only to this LocalServer instance.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { until } from '../lib.mjs';

export const meta = {
  about: 'partial PTY input, concurrent uploads and vault creation, cut download and session replacement',
  ssh: true, local: true, isolatedSsh: true,
  env: { MAX_DOWNLOAD_SIZE: '1024', PYTHONPATH: fileURLToPath(new URL('../fixtures/short_write/', import.meta.url)) }
};
const J = JSON.stringify;
const page = (b, fn, ...args) => b.ev('(' + fn + ')(' + args.map(J).join(',') + ')');

async function vaultRace(b, t) {
  // The second window has a different JS realm and shares this origin's
  // real IndexedDB; the third window opens from disk after both saves.
  const open = async () => {
    await b.send('Runtime.evaluate', {expression: "window.__vaultTab = window.open(location.href, '_blank'); !!window.__vaultTab",userGesture:true});
    if (await until(() => b.ev("!!window.__vaultTab && typeof window.__vaultTab.encryptCredentials === 'function'"), 12000) < 0)
      throw Error('second browser tab failed to boot');
  };
  try {
    await open();
    const shared = await page(b, async () => {
      const dest = {host:'localhost',port:22,username:'test'};
      const ids = ['A'.repeat(26),'B'.repeat(26)];
      const blobs = await Promise.all([window, window.__vaultTab].map((tab, i) =>
        tab.encryptCredentials({password:'sample-' + i}, ids[i], dest)));
      window.__vaultReadback = {blobs, ids, dest};
      return blobs[0].vault_id === blobs[1].vault_id;
    });
    t.ok(shared, 'concurrent first saves used the same vault');
    await b.ev('window.__vaultTab.close()');
    await open();
    const read = await page(b, async () => {
      const {blobs, ids, dest} = window.__vaultReadback;
      return Promise.all(blobs.map(async (blob,i) => {
        try {
          const plain = await window.__vaultTab.decryptCredentials(blob.iv,blob.ct,ids[i],dest);
          return plain.password === 'sample-' + i;
        } catch (_) { return false; }
      }));
    });
    t.ok(read.every(Boolean), 'fresh tab decrypted both credentials');
  } finally { await b.ev('window.__vaultTab?.close()'); }
}

async function uploads(b, t, id, dir) {
  fs.symlinkSync("removed-target",path.join(dir,"report.txt"));
  const replies = await page(b, async (pane, dir) => {
    const sid = panes[pane].sid;
    const upload = async i => {
      const tmp = '.websh-release-' + crypto.randomUUID();
      const url = API + '?action=upload&session_id=' + encodeURIComponent(sid) + '&path=' + tmp;
      const res = await apiFetch(url, {method:'POST',body:new TextEncoder().encode('body-' + i)});
      if (!res.ok) throw Error('failed staging test file: HTTP ' + res.status);
      return tmp;
    };
    const staged = await Promise.all([upload(1),upload(2)]);
    return Promise.all(staged.map(tmp => api('upload_finalize',
      {body:{session_id:sid,tmp,final:'report.txt',dir}})));
  }, id, dir);
  const valid = replies.every(r => !r.error && r.path && path.dirname(r.path) === dir);
  t.ok(valid && replies[0].path !== replies[1].path, 'both uploads reported distinct paths');
  t.ok(fs.lstatSync(path.join(dir,'report.txt')).isSymbolicLink(), 'concurrent uploads preserved the existing link');
  if (valid) t.ok(replies.every((r,i) => fs.readFileSync(r.path,'utf8') === 'body-' + (i + 1)),
    'the two uploaded files contain their original bytes');
}

async function downloads(b, t, pane, dir) {
  const dest = path.join(dir, 'saved');
  fs.mkdirSync(dest);
  await b.send('Browser.setDownloadBehavior', {behavior:'allow',downloadPath:dest});
  const cut = await page(b, async id => {
    // No user gesture: exercise the browser-download fallback.
    return startFastDownload(id, '/proc/cpuinfo', {settleDelay:10});
  }, pane);
  t.ok(!cut && fs.readdirSync(dest).length === 0, 'over-cap file with unknown size never produced a saved download');
  const second = await b.split({persistent:false});
  await page(b, (id, location) => { showFileBrowser(id); loadFbDir(location); return true; }, pane, dir);
  if (await until(() => b.ev("document.querySelector('#fbPath').dataset.path === " + J(dir)), 8000) < 0)
    throw Error('selected folder never opened');
  // Reattach the pane to a real, different SSH session at the first file's
  // completion. Keep the real streaming, saving and queue code in the loop.
  try {
    await page(b, (id,other) => {
      const orig = startFastDownload;
      window.__queue = {orig,finished:0,sid:panes[id].sid,toasts:[],toast:showToast};
      showToast = (s,k) => { __queue.toasts.push(s); __queue.toast(s,k); };
      startFastDownload = async (...args) => {
        const ok = await orig(...args);
        if (++__queue.finished === 1) panes[id].sid = Object.values(panes)[other].sid;
        return ok;
      };
      for (const row of document.querySelectorAll('#fbList .fb-row')) {
        if (['report(1).txt','report(2).txt'].includes(row.dataset.name)) fbToggleRow(row,false);
      }
      fbBulkDownload();
      return true;
    }, pane, second);
    await until(() => b.ev('window.__queue.toasts.length > 0'), 7000);
    const result = await b.ev('({completed:__queue.finished,text:__queue.toasts.join(" ")})');
    t.ok(result.completed === 1 && /1/.test(result.text), 'queue stopped after one saved file and reported the count');
    t.ok(fs.readdirSync(dest).length === 1, 'replacement session supplied no file to the old queue');
  } finally {
    await page(b, id => {
      if (window.__queue) {
        panes[id].sid = __queue.sid; startFastDownload = __queue.orig; showToast = __queue.toast;
      }
      closeFb();
    }, pane);
  }
}

export async function run({b,t}) {
  await vaultRace(b,t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'websh-release-'));
  try {
    const i = await b.connect({persistent:false});
    const pane = await b.ev('Object.keys(panes)[' + i + ']');
    const output = path.join(dir,'pty');
    await b.type(i, 'printf WS_PARTIAL_TEST >> ' + output + '\r');
    t.ok(await until(() => fs.existsSync(output) && fs.readFileSync(output,'utf8') === 'WS_PARTIAL_TEST',5000) >= 0,
      'interrupted first PTY write delivered the full command, exactly once');
    await uploads(b,t,pane,dir);
    await downloads(b,t,pane,dir);
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
}
