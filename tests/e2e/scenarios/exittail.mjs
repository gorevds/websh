// The terminal must retain the last line even if EventSource reopens after exit.
import { tagOf, until } from '../lib.mjs';
export const meta = {
  about: 'last line visible exactly once after the SSH child exits while SSE is closed',
  ssh: true, local: true,
};

export async function run({ b, t }) {
  const plain = await b.connect();
  const alternate = await b.split();
  await checkExit(b, t, plain, false);
  await checkExit(b, t, alternate, true);
}

async function checkExit(b, t, i, alternate) {
  const tag = tagOf('LAST');
  t.ok((await b.state())[i].sse, 'connected over SSE');
  const enter = alternate ? "printf '\\033[?1049h\\033[H\\033[2Jalternate only'; " : '';
  const command = "printf '%s%s\\n' FINAL_ " + tag + "; " + enter + "exit\r";
  const result = await b.ev(`(async () => {
    const p = Object.values(panes)[${i}];
    p.polling = false;
    closeStream(p);
    const sid = p.sid;
    let cursor = p.outCursor, tail = '';
    await api('input', {body: {session_id: sid, data: ${JSON.stringify(command)}}});
    // Observe the child stopping without changing the pane's own cursor.
    for (;;) {
      const r = await api('output', {query: '&session_id=' + sid + '&since=' + cursor});
      if (r.error) throw new Error(r.error);
      tail += atob(r.data || '');
      cursor = r.cursor;
      if (!r.alive) break;
    }
    const writes = window.exitWrites = [];
    const write = p.term.write.bind(p.term);
    p.term.write = (data, cb) => {
      writes.push(typeof data === 'string' ? data : new TextDecoder().decode(data));
      return write(data, cb);
    };
    p.polling = true;
    startOutput(p);
    return tail.includes('FINAL_${tag}');
  })()`);
  t.ok(result, 'server retained the final line');
  t.ok(await until(async () => (await b.screen(i)).includes('connection closed'), 8000) >= 0,
    'terminal displayed the closure notification');
  const writes = await b.ev("exitWrites.join('')");
  t.ok(writes.split('FINAL_' + tag).length === 2, 'SSE delivers the final line to xterm exactly once');
  if (alternate) {
    t.ok(writes.includes('\x1b[?1049h'), 'the remote process switched to the alternate screen');
    t.ok(await b.ev(`Object.values(panes)[${i}].term.buffer.active.type`) === 'normal',
      'the terminal restored the normal screen');
  }
  t.ok((await b.lines(i)).filter(line => line === 'FINAL_' + tag).length === 1,
    'the last line stays on screen after the terminal state is reset');
}
