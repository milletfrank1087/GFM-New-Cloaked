// Durable sink for the journey log.
//
// The stdout journal is the thing an operator reads, but stdout lives on the platform: a
// container restart wipes the buffer and a dead log stream makes the campaign invisible even
// while it is serving traffic and taking donations. Every line is therefore also persisted to
// `journey_log`, which is ours and survives all of that.
//
// Writes are buffered and flushed in one insert so a busy landing page cannot open a request
// per line, and every call is fire-and-forget: logging must never delay or break a donation.

const { supabase } = require('./client');

const FLUSH_MS = 2000;
const MAX_BUFFER = 50;

let buffer = [];
let timer = null;
let inflight = false;

function flush() {
  if (timer) { clearTimeout(timer); timer = null; }
  if (!buffer.length || !supabase || inflight) return;

  const rows = buffer;
  buffer = [];
  inflight = true;

  Promise.resolve(supabase.from('journey_log').insert(rows))
    .then(({ error }) => {
      if (error) console.error('[journey_log] insert error:', error.message);
    }, (err) => {
      console.error('[journey_log] insert error:', err && err.message);
    })
    // Rows are buffered and only dropped after a real attempt, so one failed write does not
    // leave the buffer growing forever on a long-lived process.
    .finally(() => { inflight = false; });
}

function schedule() {
  if (timer || buffer.length >= MAX_BUFFER) return flush();
  timer = setTimeout(flush, FLUSH_MS);
  if (timer.unref) timer.unref();
}

function storeLog(row) {
  if (!supabase) return;
  buffer.push({
    campaign_slug: row.campaign || process.env.ACTIVE_CAMPAIGN || 'unknown',
    market: row.market || null,
    visitor_id: row.visitorId || null,
    ip_address: row.visitor && row.visitor.ip ? row.visitor.ip : null,
    city: row.visitor && row.visitor.city ? row.visitor.city : null,
    country: row.visitor && row.visitor.country ? row.visitor.country : null,
    source_url: row.sourceUrl || null,
    event_type: row.eventType || null,
    step: row.step || null,
    message: row.message || null,
    icon: row.icon || null,
    flags: row.flags || null,
    device_type: row.deviceType || null,
    level: row.level || 'event',
    amount: row.amount != null ? Number(row.amount) : null,
    currency: row.currency || null,
    meta: row.meta || null
  });
  schedule();
}

// Exposed so shutdown in server.js can persist a final partial buffer.
function flushNow() { flush(); }

module.exports = { storeLog, flushNow };
