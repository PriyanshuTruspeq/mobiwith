'use strict';

/**
 * In-app runtime scheduler — two staggered, non-overlapping timers:
 *   1. SCAN + DRAIN timer (triggerPoMailNotification): every 1 min by default.
 *   2. WORKFLOW POLL timer (pollS4WorkflowProgress):   every 1 min by default,
 *      staggered +15s after the scan timer so both don't burst together.
 *
 * Enabled via PO_MAIL_AUTO_RUN=true (set in mta.yaml for runtime execution).
 */

const Constants = require('../constants/PoConstants');

const state = {
  scanTimer: null,
  pollTimer: null,
  get timer() { return this.scanTimer; },
  scanRunning: false,
  pollRunning: false,
  scanTicks: 0,
  pollTicks: 0,
  scanSkipped: 0,
  pollSkipped: 0
};

async function scanTick(srv, opts) {
  if (state.scanRunning) {
    state.scanSkipped += 1;
    console.warn('[PoAutoScheduler] previous scan still in flight - skipping this scan tick.');
    return;
  }
  state.scanRunning = true;
  try {
    const params = opts.dryRun ? { dryRun: true } : {};
    const result = await srv.send('triggerPoMailNotification', params);
    state.scanTicks += 1;
    console.log(`[PoAutoScheduler] scan tick ${state.scanTicks}${opts.dryRun ? ' (dry run)' : ''}: ${result?.message || 'completed'}`);
  } catch (error) {
    console.error(`[PoAutoScheduler] scan tick failed: ${error.message}`);
  } finally {
    state.scanRunning = false;
  }
}

async function pollTick(srv, opts) {
  if (state.pollRunning) {
    state.pollSkipped += 1;
    console.warn('[PoAutoScheduler] previous poll still in flight - skipping this poll tick.');
    return;
  }
  state.pollRunning = true;
  try {
    const result = await srv.send('pollS4WorkflowProgress', {});
    state.pollTicks += 1;
    console.log(`[PoAutoScheduler] poll tick ${state.pollTicks}${opts.dryRun ? ' (dry run)' : ''}: ${result?.message || 'completed'}`);
  } catch (error) {
    console.error(`[PoAutoScheduler] poll tick failed: ${error.message}`);
  } finally {
    state.pollRunning = false;
  }
}

function start(srv, opts = {}) {
  if (state.scanTimer || state.pollTimer) return state;

  const hasExplicitTestInterval = opts.intervalMs !== undefined && opts.intervalMs !== null;
  const scanIntervalMs = hasExplicitTestInterval
    ? Math.max(Number(opts.intervalMs), 5)
    : Math.max(Number(opts.scanIntervalMs) || Constants.AUTO_RUN_INTERVAL_MIN * 60000, 10000);
  const pollIntervalMs = hasExplicitTestInterval
    ? Math.max(Number(opts.pollIntervalMs || opts.intervalMs), 5)
    : Math.max(Number(opts.pollIntervalMs) || Constants.POLL_RUN_INTERVAL_MIN * 60000, 10000);
  const firstDelayMs = Math.max(Number(opts.firstDelayMs) ?? Constants.AUTO_RUN_STARTUP_DELAY_SEC * 1000, 0);
  const pollStaggerMs = hasExplicitTestInterval ? 0 : Math.min(15000, Math.floor(pollIntervalMs / 2));

  const scanFire = () => { scanTick(srv, opts); };
  state.scanTimer = setTimeout(() => {
    scanFire();
    state.scanTimer = setInterval(scanFire, scanIntervalMs);
    state.scanTimer.unref?.();
  }, firstDelayMs);
  state.scanTimer.unref?.();

  const pollFire = () => { pollTick(srv, opts); };
  state.pollTimer = setTimeout(() => {
    pollFire();
    state.pollTimer = setInterval(pollFire, pollIntervalMs);
    state.pollTimer.unref?.();
  }, firstDelayMs + pollStaggerMs);
  state.pollTimer.unref?.();

  const shutdown = () => stop();
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);

  console.log(
    `[PoAutoScheduler] enabled - scan every ${Math.round(scanIntervalMs / 60000)} min, ` +
    `poll every ${Math.round(pollIntervalMs / 60000)} min ` +
    `(first scan +${Math.round(firstDelayMs / 1000)}s, first poll +${Math.round((firstDelayMs + pollStaggerMs) / 1000)}s` +
    `${opts.dryRun ? ', DRY RUN' : ''}).`
  );
  return state;
}

function attach(srv) {
  if (!Constants.AUTO_RUN_ENABLED) {
    console.log('[PoAutoScheduler] disabled (set PO_MAIL_AUTO_RUN=true to enable the in-app timers).');
    return state;
  }
  return start(srv, {
    scanIntervalMs: Constants.AUTO_RUN_INTERVAL_MIN * 60000,
    pollIntervalMs: Constants.POLL_RUN_INTERVAL_MIN * 60000,
    firstDelayMs: Constants.AUTO_RUN_STARTUP_DELAY_SEC * 1000,
    dryRun: Constants.AUTO_RUN_DRY_RUN
  });
}

function stop() {
  if (state.scanTimer) clearTimeout(state.scanTimer);
  if (state.pollTimer) clearTimeout(state.pollTimer);
  state.scanTimer = null;
  state.pollTimer = null;
  return state;
}

function describe() {
  const heapMb = Math.round(process.memoryUsage().heapUsed / (1024 * 1024));
  if (!Constants.AUTO_RUN_ENABLED) {
    return `disabled (heapUsed=${heapMb}MB) - set PO_MAIL_AUTO_RUN=true to enable in-app timers`;
  }
  return `enabled - scan every ${Constants.AUTO_RUN_INTERVAL_MIN}m, ` +
    `poll every ${Constants.POLL_RUN_INTERVAL_MIN}m, ` +
    `scanTicks=${state.scanTicks}, pollTicks=${state.pollTicks}, ` +
    `scanSkipped=${state.scanSkipped}, pollSkipped=${state.pollSkipped}, heapUsed=${heapMb}MB`;
}

module.exports = { attach, start, stop, scanTick, pollTick, state, describe };