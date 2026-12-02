/**
 * At most N heavy image jobs (segmentation, full-size pixel loops) at once per process, so a
 * burst of edits queues instead of exhausting memory/CPU on a small Render instance.
 * TRYON_HEAVY_SLOTS (default 2).
 */
const LIMIT = Math.max(1, Number(process.env.TRYON_HEAVY_SLOTS || 2));
let running = 0;
const waiting = [];

async function withHeavySlot(fn) {
  if (running >= LIMIT) await new Promise((resolve) => waiting.push(resolve));
  running++;
  try {
    return await fn();
  } finally {
    running--;
    const next = waiting.shift();
    if (next) next();
  }
}

module.exports = { withHeavySlot };
