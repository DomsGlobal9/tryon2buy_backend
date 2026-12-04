/**
 * The person cut-out, run in its own short-lived process (4 Dec 2026).
 *
 * The segmentation model (@imgly/background-removal-node, ONNX) needs about 1.1 GB while it runs and
 * kept ~950 MB after, inside the web server. On 4 Dec at 07:18 UTC a background change pushed the
 * server over its memory and the system killed it ("Killed"): every shopper got 502s for a minute.
 *
 * Here the model lives in a child process that does ONE cut-out and exits, so its memory is handed
 * back every time, and if the system ever kills it, only that one background change fails (the
 * shopper is asked to try again); the web server and everyone else carry on.
 *
 * Parent side: cutOutInChild(jpegBuffer) -> PNG buffer. Child side: this same file run with fork().
 */
const { fork } = require('child_process');

const TIMEOUT_MS = 60_000;

// One cut-out process at a time: two at once would need ~2 GB. Others wait their turn (a few seconds).
let queue = Promise.resolve();
function cutOutInChild(jpeg) {
  const turn = queue.then(() => runChild(jpeg));
  queue = turn.catch(() => {});
  return turn;
}

function runChild(jpeg) {
  return new Promise((resolve, reject) => {
    const child = fork(__filename, ['--child'], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'], serialization: 'advanced' });
    let done = false;
    const finish = (err, out) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (child.exitCode === null) child.kill('SIGKILL');
      if (err) reject(err); else resolve(out);
    };
    const timer = setTimeout(() => finish(new Error('The cut-out took too long.')), TIMEOUT_MS);
    child.on('message', (m) => (m && m.ok ? finish(null, Buffer.from(m.png)) : finish(new Error((m && m.error) || 'The cut-out failed.'))));
    child.on('error', (e) => finish(e));
    child.on('exit', (code, signal) => finish(new Error(`The cut-out stopped (${signal || code}).`)));
    child.send({ jpeg });
  });
}

if (require.main === module && process.argv.includes('--child')) {
  process.on('message', async ({ jpeg }) => {
    try {
      const { removeBackground } = require('@imgly/background-removal-node');
      const blob = new Blob([Buffer.from(jpeg)], { type: 'image/jpeg' });
      const out = await removeBackground(blob, { model: process.env.TRYON_SEG_MODEL || 'small', output: { format: 'image/png', type: 'foreground' } });
      process.send({ ok: true, png: Buffer.from(await out.arrayBuffer()) }, () => process.exit(0));
    } catch (e) {
      process.send({ ok: false, error: e.message }, () => process.exit(1));
    }
  });
}

module.exports = { cutOutInChild };
