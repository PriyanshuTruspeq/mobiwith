'use strict';

/**
 * PO mail notification — Crash-Proof Header/Line-Item Orchestration.
 *
 * Designed for 1.5 GB shared Cloud Foundry runtime + DMC bulk PO bursts:
 *   Phase 1 — Header-only discovery (API_PURCHASEORDER_2, ~150 B/PO):
 *     • Auto-derives CompanyCode + PurchaseOrderType filters from
 *       SMTP_MOBI_PO_DEV rules (automatically excludes AUTO_APPROVE e.g. ZTRP).
 *     • Filters by PurchasingProcessingStatus = '03' (In Release) and persisted
 *       LastChangeDateTime cursor (MOBI_DB_PO_SYNC_STATE) with 10-min overlap.
 *     • Batch-checks HANA MOBI_DB_PO_MAIL_LOG + MOBI_DB_PO_S4_WORKFLOW and
 *       enqueues ONLY genuinely new POs as PENDING. Already-known POs NEVER
 *       have their line items loaded from S/4.
 *
 *   Phase 2 — Paced single-PO hydration & delivery (1 PO at a time):
 *     • Drains up to MAX_PO_PER_RUN (default 20) PENDING / retry-due POs per
 *       1-minute tick → single PO mailed in ≤1 min; 100 DMC POs drained cleanly
 *       within ~5 min at flat heap memory.
 *     • Hydrates ONLY ONE PO at a time via S4PoClient.getPurchaseOrderDetail():
 *       header from YY1_PO_EMAIL ($top=1, ~834 B) + 1:1 line items from
 *       API_PURCHASEORDER_2/_PurchaseOrderItem (~31 KB for 30 items).
 *     • Memory circuit breaker pauses gracefully if shared srv heapUsed exceeds
 *       PO_MAIL_HEAP_GUARD_MB (default 750 MB).
 *
 *   Phase 3 — Fair round-robin workflow progress polling (03 / 05 / 08):
 *     • Selects MAX_POLL_PER_RUN (default 15) ACTIVE POs ordered by
 *       LAST_POLLED_AT ASC (zero starvation).
 *     • 1 batch call checks PurchasingProcessingStatus for all 15 POs.
 *     • For '03', reads workflow task counts via YY1_PO_EMAIL ($top=1, ~350 B).
 *     • Hydrates a PO's line items ONLY when a transition actually occurs
 *       (next level, final approved '05', or rejected '08'), guarded by atomic
 *       claim() / finalize() / release().
 */

const { v4: uuid } = require('uuid');

const Constants = require('../constants/PoConstants');
const Mapper = require('../utils/PoFieldMapper');
const { formatAmount, formatMoney, formatQuantity, formatPercent, amountInWords } = require('../utils/PoAmountUtil');
const { formatRunStamp, daysAgoStart } = require('../utils/PoDateUtil');
const { getMailEnvironment } = require('./PoSmtpDestination');
const { buildPoApprovalMail } = require('./PoMailTemplate');
const PoS4WorkflowRepository = require('../repositories/PoS4WorkflowRepository');

class PoMailService {
  constructor({ client, sender, repository, Routing }) {
    this.client = client;
    this.sender = sender;
    this.repository = repository;
    this.Routing = Routing;
    this.workflowProgress = new PoS4WorkflowRepository();
    this._s4WorkflowPollInFlight = false;
  }

  /* ── Memory Guard ───────────────────────────────────────────────────── */

  _heapGuardMb() {
    const n = Number(process.env.PO_MAIL_HEAP_GUARD_MB);
    return Number.isFinite(n) && n > 0 ? n : Constants.HEAP_GUARD_MB;
  }

  _isMemoryPressureHigh(contextLabel = 'PO worker') {
    const usage = process.memoryUsage();
    const heapMb = Math.round(usage.heapUsed / (1024 * 1024));
    const rssMb = Math.round(usage.rss / (1024 * 1024));
    const limitMb = this._heapGuardMb();
    if (heapMb >= limitMb) {
      console.warn(
        `[PoMailService] Memory circuit-breaker triggered during ${contextLabel}: ` +
        `heapUsed=${heapMb}MB >= guard=${limitMb}MB (rss=${rssMb}MB). Pausing until next tick.`
      );
      return true;
    }
    return false;
  }

  _maxPoPerRun() {
    const n = Number(process.env.PO_MAIL_MAX_PO_PER_RUN);
    return Number.isFinite(n) && n > 0 ? n : Constants.MAX_PO_PER_RUN;
  }

  _maxPollPerRun() {
    const n = Number(process.env.PO_MAIL_MAX_POLL_PER_RUN);
    return Number.isFinite(n) && n > 0 ? n : Constants.MAX_POLL_PER_RUN;
  }

  /* ── Auto-derived S/4 Discovery Filters from Routing Rules ──────────── */

  _deriveDiscoveryFilters(routing, args = {}) {
    const splitEnv = (raw) => String(raw || '').split(',').map((s) => s.trim()).filter(Boolean);

    let companyCodes = args.companyCode
      ? splitEnv(args.companyCode)
      : splitEnv(process.env.PO_MAIL_COMPANY_CODES);

    let documentTypes = args.documentType
      ? splitEnv(args.documentType)
      : splitEnv(process.env.PO_MAIL_DOCUMENT_TYPES);

    // Derive from non-AUTO_APPROVE routing rules when not explicitly overridden.
    const activeRules = (routing?.rules || []).filter((r) => !routing.isAutoApprove(r));
    if (!companyCodes.length && activeRules.length) {
      const hasWildcard = activeRules.some((r) => !r.companyCodes?.length || r.companyCodes.includes('*'));
      if (!hasWildcard) {
        companyCodes = [...new Set(activeRules.flatMap((r) => r.companyCodes || []))];
      }
    }
    if (!documentTypes.length && activeRules.length) {
      const hasWildcard = activeRules.some((r) => !r.documentTypes?.length || r.documentTypes.includes('*'));
      if (!hasWildcard) {
        documentTypes = [...new Set(activeRules.flatMap((r) => r.documentTypes || []))];
      }
    }

    return { companyCodes, documentTypes };
  }

  /* ── Public: Main Scan + Paced Drain Run ────────────────────────────── */

  async run(args = {}) {
    const runId = uuid();
    const startedAt = new Date();
    const dryRun = args.dryRun === true;
    const force = args.force === true;
    const actor = args.actor || Constants.SYSTEM_USER;

    const result = {
      runId,
      startedAt: startedAt.toISOString(),
      finishedAt: null,
      read: 0,
      new: 0,
      mailed: 0,
      dryRunPrepared: 0,
      skippedAlreadySent: 0,
      skippedNoApprover: 0,
      skippedAutoApprove: 0,
      failed: 0,
      degraded: false,
      dryRun,
      range: null,
      routing: null,
      purchaseOrders: [],
      message: ''
    };

    if (this._isMemoryPressureHigh('triggerPoMailNotification')) {
      result.degraded = true;
      result.finishedAt = new Date().toISOString();
      result.message = 'Paused this tick due to high runtime heap usage; will resume automatically next tick.';
      return result;
    }

    // Report any rows left stuck in SENDING from a hard crash (never auto-resend).
    try {
      const [staleWf, staleMail] = await Promise.all([
        this.workflowProgress.findStaleSending?.().catch(() => []) || [],
        this.repository.findStaleSending?.().catch(() => []) || []
      ]);
      if (staleWf?.length || staleMail?.length) {
        console.warn(
          `[PoMailService] Recovery check: ${staleMail?.length || 0} mail-log and ` +
          `${staleWf?.length || 0} workflow row(s) in SENDING (left untouched to prevent duplicates).`
        );
      }
    } catch (_) { /* ignore */ }

    // 1. Load SMTP + routing rules once.
    const smtpConfig = await this.sender.config();
    const routing = this.Routing.fromConfig(smtpConfig);
    result.routing = {
      mailDestination: smtpConfig.source,
      schemaVersion: routing.schemaVersion,
      onAmbiguousMatch: routing.onAmbiguousMatch,
      rules: routing.rules.length,
      parseErrors: routing.parseErrors
    };

    // 2. Single-PO direct mode (load ONLY that particular PO).
    if (args.purchaseOrder) {
      result.range = { purchaseOrder: args.purchaseOrder };
      await this._runSinglePo({
        purchaseOrder: args.purchaseOrder,
        routing,
        smtpConfig,
        runId,
        actor,
        dryRun,
        force,
        startedAt,
        result
      });
      result.finishedAt = new Date().toISOString();
      result.message = this._summarize(result);
      console.log(`[PoMailService] run ${runId}: ${result.message}`);
      return result;
    }

    // 3. Automatic / Scheduled mode:
    //    Uses header/line-item split when S4PoClient.discoverPurchaseOrderHeaders is available;
    //    gracefully falls back to legacy stub path for older offline unit tests.
    if (typeof this.client.discoverPurchaseOrderHeaders === 'function') {
      await this._runDiscoveryAndDrain({
        args,
        routing,
        smtpConfig,
        runId,
        actor,
        dryRun,
        force,
        startedAt,
        result
      });
    } else {
      await this._runLegacyStubFallback({
        args,
        routing,
        smtpConfig,
        runId,
        actor,
        dryRun,
        force,
        startedAt,
        result
      });
    }

    result.finishedAt = new Date().toISOString();
    result.message = this._summarize(result);
    console.log(`[PoMailService] run ${runId}: ${result.message}`);
    return result;
  }

  /* ── Phase 1 (Discovery) + Phase 2 (Paced Single-PO Drain) ─────────── */

  async _runDiscoveryAndDrain({ args, routing, smtpConfig, runId, actor, dryRun, force, startedAt, result }) {
    const { companyCodes, documentTypes } = this._deriveDiscoveryFilters(routing, args);

    // Persisted LastChangeDateTime cursor minus safety overlap (default 10 min).
    const tz = String(process.env.PO_MAIL_CREATION_DATE_TIME_ZONE || Constants.TIME_ZONE).trim();
    const persistedCursor = typeof this.repository.getDiscoveryCursor === 'function'
      ? await this.repository.getDiscoveryCursor()
      : this.repository.getLastRunWatermark();

    const overlapMs = Math.max(1, Constants.DISCOVERY_OVERLAP_MIN) * 60000;
    const fromDate = args.fromDate
      || (persistedCursor ? new Date(persistedCursor.getTime() - overlapMs) : null)
      || daysAgoStart(args.lookbackDays ?? Constants.DEFAULT_LOOKBACK_DAYS, tz);
    const toDate = args.toDate || null;

    result.range = { from: fromDate.toISOString(), to: toDate ? toDate.toISOString() : null };

    // Phase 1: Header-only discovery (tiny payload, 1 row per PO).
    const discovered = await this.client.discoverPurchaseOrderHeaders({
      fromDate,
      toDate,
      companyCodes,
      documentTypes,
      statuses: Constants.DISCOVERY_STATUS_VALUES
    });
    const headers = discovered.headers || [];
    result.read = headers.length;

    // Batch dedup against HANA MOBI_DB_PO_MAIL_LOG + MOBI_DB_PO_S4_WORKFLOW.
    let existingKeys = new Set();
    let trackedKeys = new Set();

    if (headers.length && !force) {
      const candidates = headers.map((h) => ({
        poNumber: Mapper.HEADER.poNumber(h),
        companyCode: Mapper.HEADER.companyCode(h)
      })).filter((c) => c.poNumber);

      existingKeys = typeof this.repository.filterExistingKeys === 'function'
        ? await this.repository.filterExistingKeys(candidates)
        : await this.repository.filterAlreadySent(candidates);

      try {
        trackedKeys = await this.workflowProgress.getMany(candidates);
      } catch (error) {
        console.warn(`[PoMailService] Workflow checkpoint getMany failed: ${error.message}`);
      }
    }

    const newlyDiscovered = [];
    for (const h of headers) {
      const poNumber = Mapper.HEADER.poNumber(h);
      const companyCode = Mapper.HEADER.companyCode(h);
      const documentType = Mapper.HEADER.documentType(h);
      if (!poNumber) continue;

      const key = `${companyCode}|${poNumber}`;
      if (!force && (existingKeys.has(key) || trackedKeys.has(key))) {
        result.skippedAlreadySent += 1;
        continue;
      }
      newlyDiscovered.push({ poNumber, companyCode, documentType });
    }
    result.new = newlyDiscovered.length;

    // Dry-run mode: hydrate up to MAX_PO_PER_RUN discovered POs without writing DB or sending mail.
    if (dryRun) {
      const cap = this._maxPoPerRun();
      for (const item of newlyDiscovered.slice(0, cap)) {
        if (this._isMemoryPressureHigh('dryRun drain')) break;
        const outcome = await this._hydrateAndSendOne({
          poNumber: item.poNumber,
          companyCode: item.companyCode,
          documentType: item.documentType,
          routing,
          smtpConfig,
          runId,
          actor,
          dryRun: true,
          startedAt
        });
        this._recordOutcomeInResult(outcome, result);
      }
      return;
    }

    // Live mode: enqueue newly discovered POs as lightweight PENDING rows in HANA.
    if (newlyDiscovered.length && typeof this.repository.enqueuePending === 'function') {
      const enqueued = await this.repository.enqueuePending(newlyDiscovered, { runId, actor });
      if (enqueued > 0) {
        console.log(`[PoMailService] Enqueued ${enqueued} new PO(s) as PENDING for paced delivery.`);
      }
    }

    // Advance persisted cursor ONLY when discovery was not truncated and no explicit range override.
    if (!discovered.truncated && !args.fromDate && !args.toDate) {
      const nextCursor = discovered.maxLastChangeDateTime
        ? new Date(discovered.maxLastChangeDateTime)
        : startedAt;
      if (typeof this.repository.setDiscoveryCursor === 'function') {
        await this.repository.setDiscoveryCursor(nextCursor, runId);
      } else {
        this.repository.setLastRunWatermark(nextCursor);
      }
    }

    // Phase 2: Drain due PENDING / retryable FAILED POs strictly 1 PO at a time.
    const maxPerRun = this._maxPoPerRun();
    const dueQueue = typeof this.repository.listDuePending === 'function'
      ? await this.repository.listDuePending(maxPerRun)
      : newlyDiscovered.slice(0, maxPerRun).map((d) => ({
        PO_NUMBER: d.poNumber,
        COMPANY_CODE: d.companyCode,
        DOCUMENT_TYPE: d.documentType,
        RETRY_COUNT: 0
      }));

    if (!dueQueue.length) return;
    console.log(`[PoMailService] Draining ${dueQueue.length} queued PO(s) strictly 1 at a time (cap=${maxPerRun}).`);

    for (const queued of dueQueue) {
      if (this._isMemoryPressureHigh('queue drain')) {
        result.degraded = true;
        break;
      }

      const poNumber = String(queued.PO_NUMBER || '').trim();
      const companyCode = String(queued.COMPANY_CODE || '').trim();
      const documentType = String(queued.DOCUMENT_TYPE || '').trim();
      const retryCount = Number(queued.RETRY_COUNT || 0);
      if (!poNumber) continue;

      // Atomic claim PENDING/FAILED -> SENDING before touching S/4 or SMTP.
      if (typeof this.repository.claimPending === 'function') {
        const won = await this.repository.claimPending(poNumber, companyCode, runId);
        if (!won) continue;
      }

      const outcome = await this._hydrateAndSendOne({
        poNumber,
        companyCode,
        documentType,
        retryCount,
        routing,
        smtpConfig,
        runId,
        actor,
        dryRun: false,
        startedAt
      });
      this._recordOutcomeInResult(outcome, result);
    }
  }

  /* ── Single-PO Hydration + Mail + DB Finalize ───────────────────────── */

  async _hydrateAndSendOne({ poNumber, companyCode, documentType, retryCount = 0, routing, smtpConfig, runId, actor, dryRun, startedAt }) {
    try {
      const detail = await this.client.getPurchaseOrderDetail(poNumber);
      const header = { ...(detail.header || {}) };
      if (companyCode && !header.CompanyCode) header.CompanyCode = companyCode;
      if (documentType && !header.PurchaseOrderType) header.PurchaseOrderType = documentType;
      if (detail.remarks) header.HeaderText = detail.remarks;

      const po = this._normalize(header, detail.items || []);
      return await this._processOne({
        po,
        routing,
        smtpConfig,
        runId,
        actor,
        dryRun,
        startedAt,
        retryCount,
        skipRemarksFetch: true // already loaded by getPurchaseOrderDetail
      });
    } catch (error) {
      const entry = {
        poNumber,
        companyCode,
        documentType,
        supplier: '',
        netPoValue: '',
        currency: '',
        status: 'FAILED',
        recipients: [],
        ruleId: '',
        approvalLevel: Constants.TRIGGER_APPROVAL_LEVEL,
        messageId: '',
        error: error.message
      };
      console.error(`[PoMailService] Failed hydrating PO ${poNumber}: ${error.message}`);
      if (!dryRun && typeof this.repository.markFailedWithBackoff === 'function') {
        await this.repository.markFailedWithBackoff({
          poNumber,
          companyCode,
          currentRetry: retryCount,
          errorMessage: error.message,
          runId
        });
      }
      return { status: 'FAILED', entry };
    }
  }

  async _runSinglePo({ purchaseOrder, routing, smtpConfig, runId, actor, dryRun, force, startedAt, result }) {
    let po = null;
    if (typeof this.client.getPurchaseOrderDetail === 'function') {
      const detail = await this.client.getPurchaseOrderDetail(purchaseOrder);
      const header = { ...(detail.header || {}) };
      if (detail.remarks) header.HeaderText = detail.remarks;
      po = this._normalize(header, detail.items || []);
    } else {
      const fetched = await this.client.getPurchaseOrders({ purchaseOrder });
      [po] = this._groupAndNormalize(fetched.rows || []);
    }

    if (!po) {
      result.read = 0;
      return;
    }
    result.read = 1;

    if (!force && !dryRun) {
      const sent = await this.repository.filterAlreadySent([{ poNumber: po.poNumber, companyCode: po.companyCode }]);
      const key = `${po.companyCode}|${po.poNumber}`;
      const tracked = await this.workflowProgress.get?.(po.poNumber, po.companyCode).catch(() => null);
      if (sent.has(key) || tracked) {
        result.skippedAlreadySent = 1;
        return;
      }
    }

    result.new = 1;
    const outcome = await this._processOne({
      po,
      routing,
      smtpConfig,
      runId,
      actor,
      dryRun,
      startedAt,
      skipRemarksFetch: typeof this.client.getPurchaseOrderDetail === 'function'
    });
    this._recordOutcomeInResult(outcome, result);
  }

  /* ── Legacy Stub Fallback (keeps older unit tests green) ────────────── */

  async _runLegacyStubFallback({ args, routing, smtpConfig, runId, actor, dryRun, force, startedAt, result }) {
    const fetched = await this.client.getPurchaseOrders({
      fromDate: args.fromDate,
      toDate: args.toDate,
      companyCode: args.companyCode || '',
      documentType: args.documentType || ''
    });
    const purchaseOrders = this._groupAndNormalize(fetched.rows || []);
    result.read = purchaseOrders.length;

    const alreadySent = force
      ? new Set()
      : await this.repository.filterAlreadySent(
        purchaseOrders.map((po) => ({ poNumber: po.poNumber, companyCode: po.companyCode }))
      );

    for (const po of purchaseOrders) {
      const key = `${po.companyCode}|${po.poNumber}`;
      if (alreadySent.has(key)) {
        result.skippedAlreadySent += 1;
        continue;
      }
      result.new += 1;
      const outcome = await this._processOne({ po, routing, smtpConfig, runId, actor, dryRun, startedAt });
      this._recordOutcomeInResult(outcome, result);
    }
  }

  _recordOutcomeInResult(outcome, result) {
    if (!outcome) return;
    if (result.purchaseOrders.length < Constants.MAX_RESULT_ENTRIES) {
      result.purchaseOrders.push(outcome.entry);
    }
    if (outcome.status === 'SENT') result.mailed += 1;
    else if (outcome.status === 'DRY_RUN') result.dryRunPrepared += 1;
    else if (outcome.status === 'AUTO_APPROVED') result.skippedAutoApprove += 1;
    else if (outcome.status === 'NO_APPROVER' || outcome.status === 'NO_RULE') result.skippedNoApprover += 1;
    else result.failed += 1;
  }

  /* ── Public: On-Demand Payload Mail ─────────────────────────────────── */

  async sendForPurchaseOrder({ purchaseOrder, items = [], companyCode = '', documentType = '', dryRun = false, actor = Constants.SYSTEM_USER } = {}) {
    const runId = uuid();
    const smtpConfig = await this.sender.config();
    const routing = this.Routing.fromConfig(smtpConfig);
    const header = { ...(purchaseOrder || {}) };
    if (companyCode) header.CompanyCode = header.CompanyCode || companyCode;
    if (documentType) header.PurchaseOrderType = header.PurchaseOrderType || documentType;

    const po = this._normalize(header, Array.isArray(items) && items.length ? items : Mapper.resolveItemRows(header));
    const outcome = await this._processOne({ po, routing, smtpConfig, runId, actor, dryRun, startedAt: new Date() });
    return { runId, ...outcome.entry };
  }

  /* ── Public: Diagnostics ────────────────────────────────────────────── */

  async describeRouting() {
    const smtpConfig = await this.sender.config();
    const routing = this.Routing.fromConfig(smtpConfig);
    const cursor = typeof this.repository.getDiscoveryCursor === 'function'
      ? await this.repository.getDiscoveryCursor().catch(() => null)
      : this.repository.getLastRunWatermark();
    const logInfo = this.repository.describe();
    if (cursor && !logInfo.lastRunWatermark) {
      logInfo.lastRunWatermark = cursor.toISOString();
    }
    return {
      mailDestination: smtpConfig.source,
      smtp: { host: smtpConfig.host, port: smtpConfig.port, user: smtpConfig.user, from: smtpConfig.from },
      routing: routing.describe(),
      log: logInfo
    };
  }

  /* ── Public: Phase 3 — Round-Robin Workflow Progress Poll ───────────── */

  async pollS4WorkflowProgress() {
    const runId = uuid();
    const startedAt = new Date();
    const summary = {
      runId,
      read: 0,
      new: 0,
      mailed: 0,
      dryRunPrepared: 0,
      skippedAlreadySent: 0,
      skippedNoApprover: 0,
      skippedAutoApprove: 0,
      failed: 0,
      dryRun: false,
      degraded: false,
      range: null,
      routing: null,
      purchaseOrders: [],
      message: ''
    };

    if (this._s4WorkflowPollInFlight) {
      summary.message = 'S/4 workflow poll already in progress; skipped overlapping tick.';
      console.warn(`[PoMailService] ${summary.message}`);
      return summary;
    }
    if (this._isMemoryPressureHigh('pollS4WorkflowProgress')) {
      summary.degraded = true;
      summary.message = 'Paused workflow poll due to high runtime heap usage; will resume next tick.';
      return summary;
    }

    this._s4WorkflowPollInFlight = true;
    try {
      const smtpConfig = await this.sender.config();
      const routing = this.Routing.fromConfig(smtpConfig);
      summary.routing = { rules: routing.rules.length };
      await this._pollS4WorkflowProgressCore({ routing, smtpConfig, summary });
      summary.message = `Workflow poll checked ${summary.read} active PO(s): ${summary.mailed} notified, ${summary.failed} failed.`;
      console.log(`[PoMailService] ${summary.message}`);
    } catch (error) {
      summary.failed += 1;
      summary.message = `S/4 workflow poll failed: ${error.message}`;
      console.error(`[PoMailService] ${summary.message}`);
    } finally {
      this._s4WorkflowPollInFlight = false;
    }
    return summary;
  }

  async _pollS4WorkflowProgressCore({ routing, smtpConfig, summary }) {
    const pollCap = this._maxPollPerRun();
    let states;
    try {
      states = typeof this.workflowProgress.listActiveForPoll === 'function'
        ? await this.workflowProgress.listActiveForPoll(pollCap)
        : (await this.workflowProgress.listActive() || []).slice(0, pollCap);
    } catch (error) {
      console.warn(`[PoMailService] S/4 workflow polling skipped: ${error.message}`);
      return;
    }

    if (!states || !states.length) return;
    summary.read = states.length;

    // Step 1: 1 batch OData call reads PurchasingProcessingStatus for all polled POs (~2 KB).
    const poNumbers = states.map((s) => String(s.PO_NUMBER || '').trim()).filter(Boolean);
    const statusMap = typeof this.client.getProcessingStatusesBatch === 'function'
      ? await this.client.getProcessingStatusesBatch(poNumbers)
      : new Map();

    // Rotate polled POs to the back of the round-robin queue immediately after inspection.
    const touched = [];

    for (const state of states) {
      if (this._isMemoryPressureHigh('workflow poll loop')) {
        summary.degraded = true;
        break;
      }

      const poNumber = String(state.PO_NUMBER || '').trim();
      const companyCode = String(state.COMPANY_CODE || '').trim();
      const lastCompletedTasks = Number(state.LAST_COMPLETED_TASKS || 0);
      touched.push(state);

      try {
        const apiRow = statusMap.get(poNumber) || null;
        let status = String(
          apiRow?.[Constants.PROCESSING_STATUS_FIELD] ?? apiRow?.PurchasingProcessingStatus ?? ''
        ).trim();

        if (!status && typeof this.client.getPurchaseOrderProcessingStatus === 'function') {
          status = String(await this.client.getPurchaseOrderProcessingStatus(poNumber) || '').trim();
        }

        const documentType = state.DOCUMENT_TYPE || apiRow?.PurchaseOrderType || '';
        let rule;
        try {
          rule = routing.resolve(companyCode, documentType);
        } catch (error) {
          console.error(`[PoMailService] Cannot resolve workflow route for PO ${poNumber}: ${error.message}`);
          continue;
        }

        const chain = routing.approvalChain(rule) || [];
        if (routing.isAutoApprove(rule)) {
          await this.workflowProgress.advance({
            poNumber,
            companyCode,
            completedTasks: lastCompletedTasks,
            trackingStatus: 'COMPLETE'
          });
          continue;
        }

        const statusRow = { [Constants.PROCESSING_STATUS_FIELD]: status };

        // ── Case A: Rejected in S/4 (status = '08') ───────────────────
        if (Mapper.HEADER.isRejected(statusRow)) {
          await this._handleRejectionTransition({
            poNumber, companyCode, documentType, rule, chain,
            lastCompletedTasks, observedTasks: lastCompletedTasks,
            smtpConfig, summary
          });
          continue;
        }

        // ── Case B: Final Approved in S/4 (status = '05') ─────────────
        if (Mapper.HEADER.isFinalApprovedStatus(statusRow)) {
          await this._handleCompletionTransition({
            poNumber, companyCode, documentType, rule, chain,
            lastCompletedTasks, targetTasks: Math.max(chain.length, lastCompletedTasks + 1),
            smtpConfig, summary
          });
          continue;
        }

        // ── Case C: Still In Release (status = '03') ──────────────────
        if (!Mapper.HEADER.isActiveWorkflowStatus(statusRow)) {
          if (status) {
            console.log(`[PoMailService] PO ${poNumber}: non-progressing status '${status}'; waiting.`);
          }
          continue;
        }

        // Lightweight workflow task-count check ($top=1, ~350 bytes — NO line items!).
        const wfRow = typeof this.client.getWorkflowTaskCounts === 'function'
          ? await this.client.getWorkflowTaskCounts(poNumber)
          : null;
        if (!wfRow) continue;

        const completedTasks = Mapper.HEADER.completedWorkflowDialogTasks(wfRow);
        const activeTasks = Mapper.HEADER.activeWorkflowDialogTasks(wfRow);

        if (completedTasks === null || completedTasks <= lastCompletedTasks) {
          continue; // No progress yet — exit without ever loading PO line items!
        }

        // Detect workflow ended early without final approval -> rejected.
        if (completedTasks < chain.length && activeTasks === 0) {
          await this._handleRejectionTransition({
            poNumber, companyCode, documentType, rule, chain,
            lastCompletedTasks, observedTasks: completedTasks,
            smtpConfig, summary
          });
          continue;
        }

        // Hydrate this 1 PO ONCE and send each newly unlocked level mail sequentially.
        const hydratedPo = await this._loadNormalizedPo(poNumber, companyCode, documentType);
        if (!hydratedPo) continue;

        let currentTasks = lastCompletedTasks;
        for (let observed = lastCompletedTasks + 1; observed <= completedTasks; observed += 1) {
          if (observed >= chain.length) {
            // Wait for authoritative status '05' before sending final completion notice.
            console.log(
              `[PoMailService] PO ${poNumber}: completedTasks=${observed} reached chain length ${chain.length} ` +
              `while status is still '${status}'; waiting for '05' to confirm final approval.`
            );
            break;
          }

          if (observed === completedTasks && (activeTasks === null || activeTasks < 1)) {
            console.warn(
              `[PoMailService] PO ${poNumber}: completedTasks=${observed} with activeTasks=${activeTasks}; holding next-level mail.`
            );
            break;
          }

          const nextLevel = observed + 1;
          const won = typeof this.workflowProgress.claim === 'function'
            ? await this.workflowProgress.claim({ poNumber, companyCode, expectedTasks: currentTasks })
            : true;
          if (!won) break;

          const sent = await this._sendLevelMailFromPo({
            po: hydratedPo,
            rule,
            chain,
            level: nextLevel,
            smtpConfig
          });

          if (!sent.ok) {
            summary.failed += 1;
            console.error(`[PoMailService] Level ${nextLevel} mail failed for PO ${poNumber}: ${sent.error}`);
            if (typeof this.workflowProgress.release === 'function') {
              await this.workflowProgress.release({ poNumber, companyCode, expectedTasks: currentTasks });
            }
            break;
          }

          if (typeof this.workflowProgress.finalize === 'function') {
            await this.workflowProgress.finalize({
              poNumber,
              companyCode,
              targetTasks: observed,
              trackingStatus: 'ACTIVE'
            });
          } else {
            await this.workflowProgress.advance({
              poNumber,
              companyCode,
              completedTasks: observed,
              trackingStatus: 'ACTIVE'
            });
          }

          currentTasks = observed;
          summary.mailed += 1;
          console.log(`[PoMailService] PO ${poNumber}: S/4 completedTasks=${observed} -> notified Level ${nextLevel}.`);
        }
      } catch (error) {
        summary.failed += 1;
        console.error(`[PoMailService] Workflow poll failed for PO ${poNumber}: ${error.message}`);
      }
    }

    if (typeof this.workflowProgress.touchPolled === 'function' && touched.length) {
      await this.workflowProgress.touchPolled(touched);
    }
  }

  async _handleRejectionTransition({ poNumber, companyCode, documentType, rule, chain, lastCompletedTasks, observedTasks, smtpConfig, summary }) {
    const won = typeof this.workflowProgress.claim === 'function'
      ? await this.workflowProgress.claim({ poNumber, companyCode, expectedTasks: lastCompletedTasks })
      : true;
    if (!won) return;

    const configuredLevels = chain.map((e) => Number(e.level)).filter(Number.isFinite).sort((a, b) => a - b);
    const rejectedLevel = configuredLevels.find((l) => l > lastCompletedTasks)
      ?? configuredLevels[configuredLevels.length - 1]
      ?? 1;

    const po = await this._loadNormalizedPo(poNumber, companyCode, documentType);
    if (!po) {
      if (typeof this.workflowProgress.release === 'function') {
        await this.workflowProgress.release({ poNumber, companyCode, expectedTasks: lastCompletedTasks });
      }
      return;
    }

    const res = await this._sendRejectionMailFromPo({ po, rule, chain, rejectedLevel, smtpConfig });
    if (!res.ok) {
      summary.failed += 1;
      console.error(`[PoMailService] Rejection mail failed for PO ${poNumber}: ${res.error}`);
      if (typeof this.workflowProgress.release === 'function') {
        await this.workflowProgress.release({ poNumber, companyCode, expectedTasks: lastCompletedTasks });
      }
      return;
    }

    if (typeof this.workflowProgress.finalize === 'function') {
      await this.workflowProgress.finalize({
        poNumber,
        companyCode,
        targetTasks: observedTasks,
        trackingStatus: 'REJECTED'
      });
    } else {
      await this.workflowProgress.advance({
        poNumber,
        companyCode,
        completedTasks: observedTasks,
        trackingStatus: 'REJECTED'
      });
    }
    summary.mailed += 1;
    console.log(`[PoMailService] PO ${poNumber}: REJECTED at Level ${rejectedLevel}; notified ${res.recipients.length} recipient(s).`);
  }

  async _handleCompletionTransition({ poNumber, companyCode, documentType, rule, chain, lastCompletedTasks, targetTasks, smtpConfig, summary }) {
    const won = typeof this.workflowProgress.claim === 'function'
      ? await this.workflowProgress.claim({ poNumber, companyCode, expectedTasks: lastCompletedTasks })
      : true;
    if (!won) return;

    const po = await this._loadNormalizedPo(poNumber, companyCode, documentType);
    if (!po) {
      if (typeof this.workflowProgress.release === 'function') {
        await this.workflowProgress.release({ poNumber, companyCode, expectedTasks: lastCompletedTasks });
      }
      return;
    }

    const res = await this._sendCompletionMailFromPo({ po, rule, chain, smtpConfig });
    if (!res.ok) {
      summary.failed += 1;
      console.error(`[PoMailService] Completion mail failed for PO ${poNumber}: ${res.error}`);
      if (typeof this.workflowProgress.release === 'function') {
        await this.workflowProgress.release({ poNumber, companyCode, expectedTasks: lastCompletedTasks });
      }
      return;
    }

    if (typeof this.workflowProgress.finalize === 'function') {
      await this.workflowProgress.finalize({
        poNumber,
        companyCode,
        targetTasks,
        trackingStatus: 'COMPLETE'
      });
    } else {
      await this.workflowProgress.advance({
        poNumber,
        companyCode,
        completedTasks: targetTasks,
        trackingStatus: 'COMPLETE'
      });
    }
    summary.mailed += 1;
    console.log(`[PoMailService] PO ${poNumber}: FINAL APPROVED ('05'); notified ${res.recipients.length} recipient(s).`);
  }

  async _loadNormalizedPo(poNumber, companyCode, documentType) {
    if (typeof this.client.getPurchaseOrderDetail === 'function') {
      const detail = await this.client.getPurchaseOrderDetail(poNumber);
      const header = { ...(detail.header || {}) };
      if (companyCode && !header.CompanyCode) header.CompanyCode = companyCode;
      if (documentType && !header.PurchaseOrderType) header.PurchaseOrderType = documentType;
      if (detail.remarks) header.HeaderText = detail.remarks;
      return this._normalize(header, detail.items || []);
    }
    const fetched = await this.client.getPurchaseOrders({ purchaseOrder: poNumber, companyCode, documentType });
    const [po] = this._groupAndNormalize(fetched.rows || []);
    if (po) await this._enrichRemarks(po);
    return po || null;
  }

  /* ── Process One PO (Initial Creation Mail) ─────────────────────────── */

  async _processOne({ po, routing, smtpConfig, runId, actor, dryRun, startedAt, retryCount = 0, skipRemarksFetch = false }) {
    const base = {
      poNumber: po.poNumber,
      companyCode: po.companyCode,
      documentType: po.documentType,
      supplier: po.supplierName,
      netPoValue: po.totals.totalAmount,
      currency: po.currency,
      status: 'FAILED',
      recipients: [],
      ruleId: '',
      approvalLevel: Constants.TRIGGER_APPROVAL_LEVEL,
      messageId: '',
      error: ''
    };

    let rule;
    try {
      rule = routing.resolve(po.companyCode, po.documentType);
      base.ruleId = rule.ruleId;
    } catch (error) {
      base.status = 'NO_RULE';
      base.error = error.message;
      console.error(`[PoMailService] PO ${po.poNumber}: ${error.message}`);
      await this._log({ base, po, actor, runId, dryRun });
      return { status: base.status, entry: base };
    }

    if (routing.isAutoApprove(rule)) {
      base.status = 'AUTO_APPROVED';
      await this._log({ base, po, actor, runId, dryRun });
      return { status: base.status, entry: base };
    }

    const recipients = routing.recipientsForLevel(rule, Constants.TRIGGER_APPROVAL_LEVEL);
    if (!recipients.length) {
      base.status = 'NO_APPROVER';
      base.error = `Rule ${rule.ruleId} has no valid approver address at level ${Constants.TRIGGER_APPROVAL_LEVEL}.`;
      console.error(`[PoMailService] PO ${po.poNumber}: ${base.error}`);
      await this._log({ base, po, actor, runId, dryRun });
      return { status: base.status, entry: base };
    }
    base.recipients = recipients;

    if (!skipRemarksFetch) {
      await this._enrichRemarks(po);
    }

    const logo = await this.sender.logoAttachment();
    const { subject, html } = buildPoApprovalMail({
      po,
      to: recipients,
      routing: {
        ruleId: rule.ruleId,
        action: rule.action,
        chain: routing.approvalChain(rule),
        sourceDestination: Constants.S4_DESTINATION,
        mailDestination: Constants.SMTP_DESTINATION
      },
      triggerLevel: Constants.TRIGGER_APPROVAL_LEVEL,
      environment: getMailEnvironment(),
      logoAvailable: logo.available,
      runStamp: formatRunStamp(startedAt, Constants.TIME_ZONE),
      degraded: false,
      dryRun,
      greeting: 'This is a notification only. Please open SAP S/4HANA My Inbox to review and approve the purchase order.'
    });

    const sendResult = await this.sender.send({
      to: recipients.join(', '),
      cc: [],
      bcc: [],
      subject,
      html,
      dryRun
    });

    if (dryRun || sendResult.dryRun) {
      base.status = 'DRY_RUN';
      base.subject = subject;
    } else if (sendResult.sent) {
      base.status = 'SENT';
      base.messageId = sendResult.messageId;
    } else {
      base.status = 'FAILED';
      base.error = sendResult.error;
    }

    if (base.status === 'SENT') {
      await this._initializeS4WorkflowProgress({ po, rule, routing });
      await this._log({ base, po, actor, runId, dryRun });
    } else if (base.status === 'FAILED' && !dryRun && typeof this.repository.markFailedWithBackoff === 'function') {
      await this.repository.markFailedWithBackoff({
        poNumber: po.poNumber,
        companyCode: po.companyCode,
        currentRetry: retryCount,
        errorMessage: base.error,
        runId
      });
    } else {
      await this._log({ base, po, actor, runId, dryRun });
    }

    return { status: base.status, entry: base };
  }

  async _initializeS4WorkflowProgress({ po, rule, routing }) {
    const chain = routing.approvalChain(rule) || [];
    if (!chain.length) return;

    const hasCounter = po.workflowCompletedDialogTasks !== null
      && po.workflowCompletedDialogTasks !== undefined
      && po.workflowCompletedDialogTasks !== ''
      && Number.isFinite(Number(po.workflowCompletedDialogTasks));
    const completedTasks = hasCounter ? Number(po.workflowCompletedDialogTasks) : 0;

    try {
      await this.workflowProgress.initialize({
        poNumber: po.poNumber,
        companyCode: po.companyCode,
        documentType: po.documentType,
        ruleId: rule.ruleId,
        completedTasks,
        maxLevel: chain.length
      });
    } catch (error) {
      console.error(`[PoMailService] Could not initialize workflow tracking for PO ${po.poNumber}: ${error.message}`);
    }
  }

  async _enrichRemarks(po) {
    if (!po?.poNumber || typeof this.client?.getPurchaseOrderRemarks !== 'function') return po;
    try {
      const remarks = await this.client.getPurchaseOrderRemarks(po.poNumber);
      if (String(remarks ?? '').trim()) {
        po.headerText = String(remarks).trim();
      }
    } catch (error) {
      console.warn(`[PoMailService] Could not read Remarks for PO ${po.poNumber}: ${error.message}`);
    }
    return po;
  }

  async _log({ base, po, actor, runId, dryRun }) {
    if (dryRun) return;
    try {
      await this.repository.record({
        poNumber: base.poNumber,
        companyCode: base.companyCode,
        documentType: base.documentType,
        status: base.status,
        recipients: (base.recipients || []).join(','),
        ruleId: base.ruleId,
        approvalLevel: base.approvalLevel,
        messageId: base.messageId,
        errorMessage: base.error,
        runId,
        actor
      });
    } catch (error) {
      console.warn(`[PoMailService] Could not write mail log for PO ${po?.poNumber}: ${error.message}`);
    }
  }

  /* ── Normalization (Header/Item split, no raw-object retention) ──────── */

  _itemRowIdentity(row) {
    const itemNumber = Mapper.firstPresent(row, [
      'PurchaseOrderItem', 'ItemNumber', 'Item', 'PO_ITEM', 'EBELP', 'LineItem', 'ItemNo'
    ]);
    if (itemNumber) {
      const normalized = /^\d+$/.test(itemNumber) ? String(Number(itemNumber)) : itemNumber;
      return `item:${normalized}`;
    }
    return `row:${[
      Mapper.ITEM.itemCode(row),
      Mapper.ITEM.description(row),
      Mapper.ITEM.deliveryDate(row),
      Mapper.ITEM.quantity(row),
      Mapper.ITEM.quantityUnit(row),
      Mapper.ITEM.unitPrice(row),
      Mapper.ITEM.plant(row)
    ].map((v) => String(v ?? '').trim()).join('|')}`;
  }

  _itemSortValue(row) {
    const itemNumber = Mapper.firstPresent(row, [
      'PurchaseOrderItem', 'ItemNumber', 'Item', 'PO_ITEM', 'EBELP', 'LineItem', 'ItemNo'
    ]);
    if (!itemNumber) return null;
    const numeric = Number(itemNumber);
    return Number.isFinite(numeric) ? numeric : null;
  }

  _sortItemRows(itemRows = []) {
    return itemRows
      .map((row, index) => ({ row, index }))
      .sort((a, b) => {
        const av = this._itemSortValue(a.row);
        const bv = this._itemSortValue(b.row);
        if (av !== null && bv !== null && av !== bv) return av - bv;
        if (av !== null && bv === null) return -1;
        if (av === null && bv !== null) return 1;
        return a.index - b.index;
      })
      .map((entry) => entry.row);
  }

  _groupAndNormalize(rows = []) {
    const grouped = new Map();
    for (const row of rows) {
      const poNumber = Mapper.HEADER.poNumber(row);
      if (!poNumber) continue;
      if (!grouped.has(poNumber)) {
        grouped.set(poNumber, { header: row, items: [], itemKeys: new Set() });
      }
      const group = grouped.get(poNumber);
      const itemRows = Mapper.resolveItemRows(row);
      const list = itemRows.length ? itemRows : [row];
      for (const itemRow of list) {
        const key = this._itemRowIdentity(itemRow);
        if (group.itemKeys.has(key)) continue;
        group.itemKeys.add(key);
        group.items.push(itemRow);
      }
    }
    const out = [];
    for (const [, { header, items }] of grouped) {
      out.push(this._normalize(header, items));
    }
    return out;
  }

  _normalize(header, itemRows = []) {
    const currency = Mapper.HEADER.currency(header);
    const moneyDecimals = Mapper.HEADER.currencyDecimals(header) || 2;
    const qtyDecimals = Mapper.HEADER.quantityDecimals(header) || 3;

    const orderedItemRows = this._sortItemRows(itemRows);

    const items = orderedItemRows.map((row, index) => {
      const quantity = Mapper.ITEM.quantity(row);
      const priceUnit = Mapper.ITEM.priceUnit(row) || 1;
      const unitPrice = Mapper.ITEM.unitPrice(row);
      const mappedTaxPercent = Mapper.ITEM.taxPercent(row);

      const basePrice = Mapper.round(
        Mapper.ITEM.basePrice(row) || (quantity * unitPrice) / (priceUnit || 1),
        moneyDecimals
      );
      const tax = Mapper.round(
        Mapper.ITEM.tax(row) || (basePrice * (mappedTaxPercent ?? 0)) / 100,
        moneyDecimals
      );
      const total = Mapper.round(Mapper.ITEM.total(row) || basePrice + tax, moneyDecimals);
      const taxPercent = mappedTaxPercent !== null
        ? mappedTaxPercent
        : (basePrice > 0 && tax > 0 ? (tax / basePrice) * 100 : null);

      const unit = Mapper.ITEM.quantityUnit(row);
      return {
        slNo: Mapper.ITEM.slNo(row, index),
        item: Mapper.ITEM.itemCode(row) || Mapper.ITEM.slNo(row, index),
        description: Mapper.ITEM.description(row),
        deliveryDate: Mapper.ITEM.deliveryDate(row),
        quantity: formatQuantity(quantity, unit, qtyDecimals),
        unitPrice: formatAmount(unitPrice, currency, moneyDecimals),
        taxPercent: taxPercent !== null
          ? formatPercent(taxPercent)
          : (Mapper.ITEM.taxCode(row) || ''),
        basePrice: formatAmount(basePrice, currency, moneyDecimals),
        tax: formatAmount(tax, currency, moneyDecimals),
        total: formatAmount(total, currency, moneyDecimals),
        _basePrice: basePrice,
        _tax: tax,
        _total: total
      };
    });

    const sumBasePrice = items.reduce((sum, item) => sum + item._basePrice, 0);
    const sumTax = items.reduce((sum, item) => sum + item._tax, 0);
    const sumAmount = items.reduce((sum, item) => sum + item._total, 0);
    const totalBasePrice = Mapper.round(items.length ? sumBasePrice : Mapper.HEADER.totalBasePrice(header), moneyDecimals);
    const totalTax = Mapper.round(items.length ? sumTax : Mapper.HEADER.totalTax(header), moneyDecimals);
    const totalAmount = Mapper.round(items.length ? sumAmount : Mapper.HEADER.totalAmount(header), moneyDecimals);

    return {
      poNumber: Mapper.HEADER.poNumber(header),
      companyCode: Mapper.HEADER.companyCode(header),
      documentType: Mapper.HEADER.documentType(header),
      creatorEmail: Mapper.HEADER.creatorEmail(header),
      createdOn: Mapper.HEADER.createdOn(header),
      createdBy: Mapper.HEADER.createdBy(header),
      purchasingOrganization: Mapper.HEADER.purchasingOrganization(header),
      purchasingGroup: Mapper.HEADER.purchasingGroup(header),
      currency,
      workflowCompletedDialogTasks: Mapper.HEADER.completedWorkflowDialogTasks(header),
      workflowActiveDialogTasks: Mapper.HEADER.activeWorkflowDialogTasks(header),
      paymentTerms: Mapper.HEADER.paymentTerms(header),
      headerText: Mapper.HEADER.headerText(header),
      supplierCode: Mapper.HEADER.supplierCode(header),
      supplierName: Mapper.HEADER.supplierName(header),
      supplierAddress: Mapper.HEADER.supplierAddress(header),
      supplierTaxNumber: Mapper.HEADER.supplierTaxNumber(header),
      companyName: Mapper.HEADER.companyName(header),
      companyAddress: Mapper.HEADER.companyAddress(header),
      items,
      totals: {
        totalBasePrice: formatMoney(totalBasePrice, currency, moneyDecimals),
        totalTax: formatMoney(totalTax, currency, moneyDecimals),
        totalAmount: formatMoney(totalAmount, currency, moneyDecimals),
        totalAmountInWords: amountInWords(totalAmount, currency),
        totalBasePriceValue: totalBasePrice,
        totalTaxValue: totalTax,
        totalAmountValue: totalAmount
      }
      // Deliberately omit `raw: header` to keep normalized PO objects lightweight for GC.
    };
  }

  /* ── Workflow Follow-up Mail Builders (reusing hydrated PO) ─────────── */

  async _sendLevelMailFromPo({ po, rule, chain, level, dryRun = false }) {
    const empty = { ok: false, recipients: [], messageId: '', error: '' };
    try {
      const recipients = (chain.find((entry) => entry.level === level)?.recipients) || [];
      if (!recipients.length) return { ...empty, error: `Rule ${rule.ruleId} has no approvers at level ${level}.` };

      const logo = await this.sender.logoAttachment();
      const { subject, html } = buildPoApprovalMail({
        po,
        to: recipients,
        routing: {
          ruleId: rule.ruleId,
          action: rule.action,
          chain,
          sourceDestination: Constants.S4_DESTINATION,
          mailDestination: Constants.SMTP_DESTINATION
        },
        triggerLevel: level,
        environment: getMailEnvironment(),
        logoAvailable: logo.available,
        runStamp: formatRunStamp(new Date(), Constants.TIME_ZONE),
        greeting: `The S/4HANA workflow has advanced. This purchase order is awaiting review at ` +
          `<b>Level ${level}</b>. Please complete the approval in S/4HANA My Inbox.`
      });

      const sendResult = await this.sender.send({
        to: recipients.join(', '),
        cc: [],
        bcc: [],
        subject,
        html,
        dryRun
      });
      if (dryRun || sendResult.dryRun) return { ok: true, recipients, messageId: '', error: '' };
      if (sendResult.sent) return { ok: true, recipients, messageId: sendResult.messageId || '', error: '' };
      return { ...empty, recipients, error: sendResult.error || 'send failed' };
    } catch (error) {
      return { ...empty, error: error.message };
    }
  }

  async _sendRejectionMailFromPo({ po, rule, chain, rejectedLevel }) {
    const empty = { ok: false, recipients: [], messageId: '', error: '' };
    try {
      const configuredRejectingLevel = (chain || []).find((entry) => Number(entry.level) === Number(rejectedLevel));
      if (!configuredRejectingLevel) {
        return { ...empty, error: `Rule ${rule.ruleId} has no configured Level ${rejectedLevel} in its approval chain.` };
      }
      const recipientLevels = Number(rejectedLevel) === 1
        ? [configuredRejectingLevel]
        : (chain || []).filter((entry) => Number(entry.level) < Number(rejectedLevel));
      const recipients = [...new Set(
        recipientLevels.flatMap((entry) => entry.recipients || [])
          .map((address) => String(address || '').trim().toLowerCase())
          .filter((address) => /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/.test(address))
      )];
      if (!recipients.length) {
        return { ...empty, error: `Rule ${rule.ruleId} has no valid recipients for rejection at Level ${rejectedLevel}.` };
      }

      const logo = await this.sender.logoAttachment();
      const { subject, html } = buildPoApprovalMail({
        po,
        to: recipients,
        routing: {
          ruleId: rule.ruleId,
          action: rule.action,
          chain,
          sourceDestination: Constants.S4_DESTINATION,
          mailDestination: Constants.SMTP_DESTINATION
        },
        triggerLevel: Number(rejectedLevel),
        rejectedLevel: Number(rejectedLevel),
        notificationType: 'REJECTED',
        environment: getMailEnvironment(),
        logoAvailable: logo.available,
        runStamp: formatRunStamp(new Date(), Constants.TIME_ZONE),
        greeting: Number(rejectedLevel) === 1
          ? 'The purchase order was rejected at Level 1 in SAP S/4HANA My Inbox. This notice is sent to the configured Level 1 recipient.'
          : `The purchase order was rejected at Level ${rejectedLevel} in SAP S/4HANA My Inbox. This notice is sent to configured approvers from earlier levels only.`
      });

      const sendResult = await this.sender.send({
        to: recipients.join(', '),
        cc: [],
        bcc: [],
        subject,
        html,
        dryRun: false
      });
      if (sendResult.sent) return { ok: true, recipients, messageId: sendResult.messageId || '', error: '' };
      return { ...empty, recipients, error: sendResult.error || 'send failed' };
    } catch (error) {
      return { ...empty, error: error.message };
    }
  }

  async _sendCompletionMailFromPo({ po, rule, chain }) {
    const empty = { ok: false, recipients: [], messageId: '', error: '' };
    try {
      const recipients = [...new Set(
        (chain || []).flatMap((entry) => entry.recipients || [])
          .map((address) => String(address || '').trim().toLowerCase())
          .filter((address) => /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/.test(address))
      )];
      if (!recipients.length) {
        return { ...empty, error: `Rule ${rule.ruleId} has no valid configured approvers for the completion notice.` };
      }

      const logo = await this.sender.logoAttachment();
      const { subject, html } = buildPoApprovalMail({
        po,
        to: recipients,
        routing: {
          ruleId: rule.ruleId,
          action: rule.action,
          chain,
          sourceDestination: Constants.S4_DESTINATION,
          mailDestination: Constants.SMTP_DESTINATION
        },
        triggerLevel: (chain || []).length + 1,
        notificationType: 'COMPLETED',
        environment: getMailEnvironment(),
        logoAvailable: logo.available,
        runStamp: formatRunStamp(new Date(), Constants.TIME_ZONE),
        greeting: 'The purchase order has been approved at all configured levels in SAP S/4HANA My Inbox. This completion notice is sent to all configured approvers.'
      });

      const sendResult = await this.sender.send({
        to: recipients.join(', '),
        cc: [],
        bcc: [],
        subject,
        html,
        dryRun: false
      });
      if (sendResult.sent) return { ok: true, recipients, messageId: sendResult.messageId || '', error: '' };
      return { ...empty, recipients, error: sendResult.error || 'send failed' };
    } catch (error) {
      return { ...empty, error: error.message };
    }
  }

  _summarize(result) {
    const parts = [
      `${result.read} PO read`,
      `${result.new} new`,
      result.dryRun
        ? `${result.dryRunPrepared} mail(s) prepared (dry run, nothing sent)`
        : `${result.mailed} mailed`,
      `${result.skippedAlreadySent} already sent`,
      `${result.skippedAutoApprove} auto-approved`,
      `${result.skippedNoApprover} without approver`,
      `${result.failed} failed`
    ];
    return parts.join(', ') + '.';
  }
}

module.exports = PoMailService;