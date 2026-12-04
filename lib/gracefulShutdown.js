/**
 * Deploys without cutting anyone off (4 Dec 2026).
 *
 * On a deploy Render starts the new version, then sends the old one SIGTERM and gives it 30 s. Node's
 * default was to stop at once: a try-on halfway through its ~30 s of AI work was dropped and the
 * shopper saw an error for a picture that was already paid for. Now the old server stops taking new
 * requests, lets the ones in progress finish (up to 25 s), and only then exits.
 */
function install(server, name = 'server', graceMs = 25_000) {
  let stopping = false;
  const stop = (signal) => {
    if (stopping) return;
    stopping = true;
    console.log(`[shutdown:${name}] ${signal}: finishing the requests in progress, taking no new ones…`);
    server.close(() => { console.log(`[shutdown:${name}] all requests finished, exiting.`); process.exit(0); });
    server.closeIdleConnections?.();
    setTimeout(() => { console.log(`[shutdown:${name}] ${graceMs / 1000}s passed, exiting anyway.`); process.exit(0); }, graceMs).unref();
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));
}
module.exports = { install };
