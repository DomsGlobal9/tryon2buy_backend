/**
 * Keeps one stray error from taking the whole server down (4 Dec 2026).
 *
 * Without this, any promise that rejected with nobody listening (a background image job, a
 * fire-and-forget call to Inventory, a timer) ended the Node process, and Render took about a
 * minute to bring a new one up: every shopper saw "502 Bad Gateway" meanwhile. Inventory has had the
 * same guard since 1 Dec.
 *
 * - A rejected promise nobody handled: logged, the server keeps running (the request it belonged to
 *   has already been answered or timed out; nothing is left half-written by logging it).
 * - A thrown error nothing caught: logged; the process keeps serving unless the same thing happens
 *   repeatedly (10 within a minute), which means the process is truly broken and a clean restart is
 *   better than limping on.
 */
let recent = [];
function install(name = 'server') {
  if (global.__crashGuardInstalled) return;
  global.__crashGuardInstalled = true;
  process.on('unhandledRejection', (reason) => {
    console.error(`[crashGuard:${name}] unhandled promise rejection (kept running):`, reason && reason.stack ? reason.stack : reason);
  });
  process.on('uncaughtException', (err) => {
    console.error(`[crashGuard:${name}] uncaught exception (kept running):`, err && err.stack ? err.stack : err);
    const now = Date.now();
    recent = recent.filter((t) => now - t < 60_000);
    recent.push(now);
    if (recent.length >= 10) {
      console.error(`[crashGuard:${name}] 10 uncaught errors in a minute: restarting cleanly.`);
      process.exit(1);
    }
  });
}
module.exports = { install };
