'use strict';

/**
 * ══════════════════════════════════════════════════════════════════════════
 *  IN-APP AUTO RUN — periodic triggering WITHOUT the Job Scheduler
 * ══════════════════════════════════════════════════════════════════════════
 *
 * Two independent timers, each running on its own interval:
 *
 *   1. SCAN timer  — calls triggerPoMailNotification (scans for NEW POs
 *      created since the last tick and mails them). Runs every
 *      PO_MAIL_AUTO_INTERVAL_MIN minutes.
 *
 *   2. POLL timer  — calls pollS4WorkflowProgress (checks approval
 *      progress for all active POs and sends next-level/completion/
 *      rejection mails). Runs every PO_MAIL_POLL_INTERVAL_MIN minutes
 *      (default 1 min). This is DECOUPLED from the scan so next-level
 *      mails trigger within ~1-2 minutes of an approver acting in S/4,
 *      even while the scan is still reading pages.
 *
 * OFF by default. Switch on with:
 *   PO_MAIL_AUTO_RUN=true                required to enable
 *   PO_MAIL_AUTO_INTERVAL_MIN=1          scan interval in minutes (default 5)
 *   PO_MAIL_POLL_INTERVAL_MIN=1          poll interval in minutes (default 1)
 *   PO_MAIL_AUTO_STARTUP_DELAY_SEC=5     delay of the first tick after boot
 *   PO_MAIL_AUTO_DRY_RUN=true            ticks build mails but send nothing
 *
 * Safety properties:
 *   • each timer has its own in-flight guard — a slow run is never
 *     executed twice in parallel
 *   • the poll timer is unref'd — it never keeps a CLI/test process alive
 *   • tick errors are logged, never thrown (the interval survives)
 *   • nothing happens at all unless PO_MAIL_AUTO_RUN=true
 *
 * Operations notes:
 *   • mta.yaml sets `instances: 1`, so exactly one set of timers exists.
 */

const Constants = require('../constants/PoConstants');

const state = {
  scanTimer: null,
  pollTimer: null,
  scanRunning: false,
  pollRunning: false,
  scanTicks: 0,
  pollTicks: 0,
  scanSkipped: 0,
  pollSkipped: 0
};

/** One scan tick: call the action exactly like the HTTP endpoint does. */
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

/** One poll tick: check approval progress for all active POs. */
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

/**
 * Start both timers explicitly (used by tests and by attach()).
 * @param {object} srv            the CAP service (has .send())
 * @param {object} [opts]         { scanIntervalMs, pollIntervalMs, firstDelayMs, dryRun }
 */
function start(srv, opts = {}) {
  if (state.scanTimer || state.pollTimer) return state; // already running

  const scanIntervalMs = Math.max(Number(opts.scanIntervalMs) || Constants.AUTO_RUN_INTERVAL_MIN * 60000, 10000);
  const pollIntervalMs = Math.max(Number(opts.pollIntervalMs) || Constants.POLL_RUN_INTERVAL_MIN * 60000, 10000);
  const firstDelayMs = Math.max(Number(opts.firstDelayMs) ?? Constants.AUTO_RUN_STARTUP_DELAY_SEC * 1000, 0);

  // Scan timer: finds and mails NEW POs.
  const scanFire = () => { scanTick(srv, opts); };
  state.scanTimer = setTimeout(() => {
    scanFire();
    state.scanTimer = setInterval(scanFire, scanIntervalMs);
    state.scanTimer.unref?.();
  }, firstDelayMs);
  state.scanTimer.unref?.();

  // Poll timer: checks approval progress for active POs. Runs independently
  // from the scan so next-level mails don't wait for the scan to finish.
  const pollFire = () => { pollTick(srv, opts); };
  state.pollTimer = setTimeout(() => {
    pollFire();
    state.pollTimer = setInterval(pollFire, pollIntervalMs);
    state.pollTimer.unref?.();
  }, firstDelayMs);
  state.pollTimer.unref?.();

  console.log(
    `[PoAutoScheduler] enabled - scan every ${Math.round(scanIntervalMs / 60000)} min, ` +
    `poll every ${Math.round(pollIntervalMs / 60000)} min ` +
    `(first tick in ${Math.round(firstDelayMs / 1000)}s${opts.dryRun ? ', DRY RUN' : ''}).`
  );
  return state;
}

/** Wire-up called once from the service handler at boot. */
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

/** Stop both timers (tests, graceful shutdown). */
function stop() {
  if (state.scanTimer) clearTimeout(state.scanTimer);
  if (state.pollTimer) clearTimeout(state.pollTimer);
  state.scanTimer = null;
  state.pollTimer = null;
  return state;
}

/**
 * One-line human-readable status, surfaced by the getPoApprovalRouting action
 * so you can see with a single request whether THIS running process has the
 * timers on:  "enabled - scan every 1 min, poll every 1 min, scanTicks=12, pollTicks=12"
 */
function describe() {
  if (!Constants.AUTO_RUN_ENABLED) {
    return 'disabled - set PO_MAIL_AUTO_RUN=true and restart to auto-mail new POs without the Job Scheduler';
  }
  return `enabled - scan every ${Constants.AUTO_RUN_INTERVAL_MIN} min, ` +
    `poll every ${Constants.POLL_RUN_INTERVAL_MIN} min` +
    ` (first tick +${Constants.AUTO_RUN_STARTUP_DELAY_SEC}s${Constants.AUTO_RUN_DRY_RUN ? ', DRY RUN' : ''}),` +
    ` scanTicks=${state.scanTicks}, pollTicks=${state.pollTicks}, ` +
    `scanSkipped=${state.scanSkipped}, pollSkipped=${state.pollSkipped}`;
}

module.exports = { attach, start, stop, scanTick, pollTick, state, describe };