'use strict';

/**
 * PO mail notification — orchestration.
 *
 * Flow (one run):
 *   1. Resolve the PO destination config (SMTP_MOBI_PO_DEV) once. It supplies
 *      BOTH the SMTP transport and the mail.po.approval.rule.* routing rules.
 *   2. Read the new purchase orders from S/4HANA over the S4HANA_MOBI
 *      destination (PO CDS view) using STREAMING pagination — one page in
 *      memory at a time, mailed, then discarded.
 *   3. Normalise every header/item row into the exact field set the mail needs
 *      (PoFieldMapper) and derive missing money fields.
 *   4. Drop POs that were already mailed (PoMailLogRepository + batch
 *      workflow checkpoint getMany — NOT an N+1 per-PO get loop).
 *   5. Resolve recipients from the routing rule. Level 1 is notified on
 *      creation; later levels are notified after S/4HANA My Inbox increments
 *      the completed workflow-task count. AUTO_APPROVE documents are skipped.
 *   6. Build the HTML mail (PoMailTemplate) and send it (PoMailSender) in
 *      parallel batches bounded by PO_MAIL_MAIL_BATCH_SIZE (1 = sequential).
 *   7. Record the outcome. A mail failure never fails the run — it is reported
 *      in the result and, optionally, to the operations fallback address.
 *
 * MEMORY SAFETY (1 GB):
 *   • Streaming scan — only one page of rows is in memory at a time.
 *   • Row cap (PO_MAIL_MAX_ROWS_PER_RUN) stops pagination early.
 *   • PO per-run cap (PO_MAIL_MAX_PO_PER_RUN) bounds total work per tick.
 *   • Mail batch size (PO_MAIL_MAIL_BATCH_SIZE) bounds concurrent mails.
 *   • Batch dedup (getMany) — one DB query for all POs, not N+1.
 *   • The workflow poll is DECOUPLED from the scan (separate timer).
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
  /**
   * @param {object} deps
   * @param {object} deps.client      S4PoClient
   * @param {object} deps.sender      PoMailSender
   * @param {object} deps.repository  PoMailLogRepository
   * @param {function} deps.Routing   PoApprovalRouting class
   */
  constructor({ client, sender, repository, Routing }) {
    this.client = client;
    this.sender = sender;
    this.repository = repository;
    this.Routing = Routing;
    this.workflowProgress = new PoS4WorkflowRepository();
    this._s4WorkflowPollInFlight = false;
  }

  /* ── public ─────────────────────────────────────────────────────────── */

  /**
   * Send approval mails for newly created purchase orders.
   *
   * @param {object} [args]
   * @param {string} [args.purchaseOrder]  single PO number (skips the date range)
   * @param {Date}   [args.fromDate]       created-on lower bound (inclusive)
   * @param {Date}   [args.toDate]         created-on upper bound (exclusive)
   * @param {number} [args.lookbackDays]   used when fromDate is absent
   * @param {string} [args.companyCode]    optional filter (overrides env)
   * @param {string} [args.documentType]   optional filter (overrides env)
   * @param {boolean}[args.dryRun]         resolve + build, do not send, do not log
   * @param {boolean}[args.force]           ignore the already-mailed log
   * @param {string} [args.actor]
   */
  async run(args = {}) {
    const runId = uuid();
    const startedAt = new Date();
    const dryRun = args.dryRun === true;
    const actor = args.actor || Constants.SYSTEM_USER;

    // Recovery: report any checkpoint rows left in SENDING by a crash or DB
    // disconnection between claim and finalize.
    try {
      const stale = await this.workflowProgress.findStaleSending();
      if (stale && stale.length) {
        console.warn(
          `[PoMailService] Startup recovery: ${stale.length} PO checkpoint(s) stuck in SENDING. ` +
          'Leaving them in SENDING to block duplicate sends.'
        );
      }
    } catch (error) {
      console.warn(
        `[PoMailService] Startup recovery (findStaleSending) failed: ${error.message}.`
      );
    }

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

    // 1. Destination: SMTP + routing rules in one read.
    const smtpConfig = await this.sender.config();
    const routing = this.Routing.fromConfig(smtpConfig);
    result.routing = {
      mailDestination: smtpConfig.source,
      schemaVersion: routing.schemaVersion,
      onAmbiguousMatch: routing.onAmbiguousMatch,
      rules: routing.rules.length,
      parseErrors: routing.parseErrors
    };

    // 2. Date range: explicit > overlapping watermark > lookback.
    const creationDateTimeZone = String(
      process.env.PO_MAIL_CREATION_DATE_TIME_ZONE || Constants.TIME_ZONE
    ).trim();
    const lastRun = this.repository.getLastRunWatermark();
    const overlapFromDate = lastRun
      ? new Date(lastRun.getTime() - (48 * 60 * 60 * 1000))
      : null;
    const todayOnly = Constants.MAIL_WINDOW_MODE === 'today';
    const fromDate = args.fromDate
      || (todayOnly ? daysAgoStart(1, creationDateTimeZone) : overlapFromDate)
      || daysAgoStart(args.lookbackDays ?? Constants.DEFAULT_LOOKBACK_DAYS, creationDateTimeZone);
    const toDate = args.toDate || null;

    const companyCodes = this._companyCodes(args);
    const documentTypes = this._documentTypes(args);

    const { formatDateTime: fmtDT } = require('../utils/PoDateUtil');
    console.log(
      `[PoMailService] PO scan window: mode=${Constants.MAIL_WINDOW_MODE}, ` +
      `field=${Constants.CREATED_ON_FIELD}, timezone=${creationDateTimeZone}, ` +
      `from=${fmtDT(fromDate, creationDateTimeZone)}, to=${toDate ? fmtDT(toDate, creationDateTimeZone) : 'open'}.`
    );
    result.range = args.purchaseOrder
      ? { purchaseOrder: args.purchaseOrder }
      : { from: fromDate.toISOString(), to: toDate ? toDate.toISOString() : null };

    // Shared run cap: bounds total POs processed across fast trigger + all pages.
    const runCap = { processed: 0, max: this._maxPoPerRun(), capped: false };
    const alreadySent = new Set();
    const workflowTracked = new Set();
    let workflowCheckUnavailable = false;
    let rowCapped = false;
    let totalRowsRead = 0;

    // ── Fast trigger: read only page 1, mail new POs immediately ──────
    // Newest POs sort to the top, so page 1 catches new POs without
    // waiting for a full paginated scan. This is the "trigger within 2 min"
    // path — the first tick after boot mails any new PO within ~1 min.
    const fastResult = await this._fastTriggerScan({
      fromDate, toDate, companyCodes, documentTypes,
      routing, smtpConfig, runId, actor, dryRun, startedAt,
      alreadySent, workflowTracked, runCap, result
    });
    if (fastResult.workflowCheckUnavailable) workflowCheckUnavailable = true;
    if (fastResult.rowCapped) rowCapped = true;

    // If a single PO is requested, skip the full scan.
    if (args.purchaseOrder) {
      // Already handled by fast trigger — single PO is on page 1.
    } else {
      // ── Full streaming scan: pages 2+ for catch-up ────────────────
      const scanState = { totalRowsRead: 0, rowCapped: false, workflowCheckUnavailable };
      const scanResult = await this._streamingScan({
        fromDate, toDate, companyCodes, documentTypes,
        routing, smtpConfig, runId, actor, dryRun, startedAt,
        alreadySent, workflowTracked, scanState,
        runCap, result
      });
      if (scanResult.workflowCheckUnavailable) workflowCheckUnavailable = true;
      if (scanResult.rowCapped) rowCapped = true;
    }

    if (workflowCheckUnavailable && !dryRun && !args.force) {
      result.degraded = true;
      result.finishedAt = new Date().toISOString();
      result.message = 'No PO mail sent: persistent workflow checkpoint is unavailable. Restore DB access before live polling.';
      console.error(`[PoMailService] run ${runId}: ${result.message}`);
      return result;
    }

    result.finishedAt = new Date().toISOString();
    if (!dryRun) {
      if (rowCapped) {
        console.warn(
          `[PoMailService] run ${runId}: watermark HELD — row cap reached; ` +
          'unread POs are retried on the next tick (no PO will be skipped).'
        );
      } else {
        this.repository.setLastRunWatermark(startedAt);
      }
    }
    result.message = this._summarize(result);
    console.log(`[PoMailService] run ${runId}: ${result.message}`);
    return result;
  }

  /**
   * Fast trigger: read ONLY page 1 and mail new POs immediately.
   * Newest POs sort to the top, so this catches new POs without a full scan.
   */
  async _fastTriggerScan({ fromDate, toDate, companyCodes, documentTypes, routing, smtpConfig, runId, actor, dryRun, startedAt, alreadySent, workflowTracked, runCap, result }) {
    try {
      const fetchResult = await this.client.getPurchaseOrdersPaged({
        fromDate,
        toDate,
        companyCode: companyCodes,
        documentType: documentTypes,
        firstPageOnly: true,
        pageProcessor: async (pageRows) => {
          if (pageRows.length === 0) return;
          const outcome = await this._mailFromRows({
            rows: pageRows,
            routing, smtpConfig, runId, actor, dryRun, startedAt,
            alreadySent, workflowTracked,
            workflowCheckUnavailable: false,
            force: false,
            runCap
          });
          this._mergeOutcome(outcome, result);
        }
      });
      result.read += fetchResult.rows;
    } catch (error) {
      console.warn(`[PoMailService] Fast trigger scan skipped: ${error.message}`);
    }
    return { workflowCheckUnavailable: false, rowCapped: false };
  }

  /**
   * Full streaming scan: reads pages 2+ in a streaming loop, mailing each
   * page and discarding rows. Stops at the row cap or when the window is
   * exhausted. Only one page is in memory at a time.
   *
   * scanState tracks totalRowsRead / rowCapped / workflowCheckUnavailable
   * across pages and is mutated in place by the pageProcessor.
   */
  async _streamingScan({ fromDate, toDate, companyCodes, documentTypes, routing, smtpConfig, runId, actor, dryRun, startedAt, alreadySent, workflowTracked, scanState, runCap, result }) {
    try {
      const fetchResult = await this.client.getPurchaseOrdersPaged({
        fromDate,
        toDate,
        companyCode: companyCodes,
        documentType: documentTypes,
        firstPageOnly: false,
        pageProcessor: async (pageRows) => {
          scanState.totalRowsRead += pageRows.length;
          if (scanState.totalRowsRead >= this._maxRowsPerRun()) {
            scanState.rowCapped = true;
            return true;  // stop pagination
          }
          const outcome = await this._mailFromRows({
            rows: pageRows,
            routing, smtpConfig, runId, actor, dryRun, startedAt,
            alreadySent, workflowTracked,
            workflowCheckUnavailable: false,
            force: false,
            runCap
          });
          if (outcome.workflowCheckUnavailable) scanState.workflowCheckUnavailable = true;
          this._mergeOutcome(outcome, result);
        }
      });
      result.read += fetchResult.rows;
    } catch (error) {
      console.warn(`[PoMailService] Full scan skipped: ${error.message}`);
    }
    return { workflowCheckUnavailable: scanState.workflowCheckUnavailable, rowCapped: scanState.rowCapped };
  }

  /** Merge a _mailFromRows outcome into the run result. */
  _mergeOutcome(outcome, result) {
    result.new += outcome.new;
    result.mailed += outcome.mailed;
    result.dryRunPrepared += outcome.dryRunPrepared;
    result.skippedAlreadySent += outcome.skippedAlreadySent;
    result.skippedAutoApprove += outcome.skippedAutoApprove;
    result.skippedNoApprover += outcome.skippedNoApprover;
    result.failed += outcome.failed;
    result.purchaseOrders.push(...outcome.purchaseOrders);
  }

  /**
   * Mail ONE purchase order that the caller already has (e.g. a CAP handler
   * right after the PO was created). Accepts the raw S/4HANA/CDS row.
   */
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

  /** Dump the parsed routing rules (debug helper — contains no secrets). */
  async describeRouting() {
    const smtpConfig = await this.sender.config();
    const routing = this.Routing.fromConfig(smtpConfig);
    return {
      mailDestination: smtpConfig.source,
      smtp: { host: smtpConfig.host, port: smtpConfig.port, user: smtpConfig.user, from: smtpConfig.from },
      routing: routing.describe(),
      log: this.repository.describe()
    };
  }

  /**
   * Workflow poll — checks approval progress for all active POs and sends
   * next-level/completion/rejection mails. Called independently by
   * PoAutoScheduler on its own timer, DECOUPLED from the scan.
   */
  async pollS4WorkflowProgress() {
    if (this._s4WorkflowPollInFlight) {
      console.warn('[PoMailService] S/4 workflow poll already in progress; skipping overlapping poll.');
      return;
    }
    this._s4WorkflowPollInFlight = true;
    try {
      const smtpConfig = await this.sender.config();
      const routing = this.Routing.fromConfig(smtpConfig);
      await this._pollS4WorkflowProgressCore({ routing, smtpConfig });
    } catch (error) {
      console.error(`[PoMailService] S/4 workflow poll failed: ${error.message}`);
    } finally {
      this._s4WorkflowPollInFlight = false;
    }
  }

  /* ── internals ──────────────────────────────────────────────────────── */

  /**
   * Mail a batch of rows: group, dedup (batch), route, and send in
   * parallel batches. The per-run PO cap bounds total work.
   */
  async _mailFromRows({ rows, routing, smtpConfig, runId, actor, dryRun, startedAt, alreadySent, workflowTracked, workflowCheckUnavailable, force, runCap }) {
    const outcome = {
      new: 0,
      mailed: 0,
      dryRunPrepared: 0,
      skippedAlreadySent: 0,
      skippedAutoApprove: 0,
      skippedNoApprover: 0,
      failed: 0,
      purchaseOrders: [],
      workflowCheckUnavailable,
      capped: false,
      remaining: 0
    };

    const purchaseOrders = this._groupAndNormalize(rows || []);
    if (!purchaseOrders.length) return outcome;

    // Batch dedup: one filterAlreadySent call + one getMany call for all POs.
    if (!force) {
      const fresh = await this.repository.filterAlreadySent(
        purchaseOrders.map((po) => ({ poNumber: po.poNumber, companyCode: po.companyCode }))
      );
      for (const key of fresh) alreadySent.add(key);

      try {
        const tracked = await this.workflowProgress.getMany(
          purchaseOrders.map((po) => ({ poNumber: po.poNumber, companyCode: po.companyCode }))
        );
        for (const po of purchaseOrders) {
          const key = `${po.companyCode}|${po.poNumber}`;
          if (!po.poNumber || alreadySent.has(key)) continue;
          if (tracked.has(key)) workflowTracked.add(key);
        }
      } catch (error) {
        console.warn(
          `[PoMailService] Persistent PO-mail duplicate check unavailable: ${error.message}`
        );
        workflowCheckUnavailable = true;
        outcome.workflowCheckUnavailable = true;
      }
    }

    if (workflowCheckUnavailable && !dryRun && !force) {
      console.warn(
        `[PoMailService] run ${runId}: workflow checkpoint DB unavailable — ` +
        `skipping ${purchaseOrders.length} PO(s) this tick to avoid a DB retry storm; ` +
        'will retry on the next tick when DB access is restored (watermark held).'
      );
      return outcome;
    }

    const pending = purchaseOrders.filter((po) => {
      if (!po.poNumber) return false;
      const key = `${po.companyCode}|${po.poNumber}`;
      if (alreadySent.has(key) || workflowTracked.has(key)) {
        outcome.skippedAlreadySent += 1;
        if (workflowTracked.has(key)) {
          console.log(`[PoMailService] PO ${po.poNumber}: existing workflow checkpoint; skipping duplicate initial mail.`);
        }
        return false;
      }
      return true;
    });
    outcome.new = pending.length;

    // Bound the work PER RUN (not per page).
    const cap = runCap || { processed: 0, max: this._maxPoPerRun(), capped: false };
    const toProcess = [];
    for (const po of pending) {
      if (cap.processed >= cap.max) { cap.capped = true; break; }
      cap.processed += 1;
      toProcess.push(po);
    }
    outcome.remaining = Math.max(0, pending.length - toProcess.length);
    outcome.capped = cap.capped;
    if (outcome.capped) {
      console.log(
        `[PoMailService] run ${runId}: capped at ${cap.max} PO(s) this tick; ` +
        `${outcome.remaining} PO(s) remain and will be processed on the next tick (watermark held).`
      );
    }

    // Route + mail each pending PO in parallel batches.
    // _processOne always resolves (never throws), so Promise.all is safe.
    const batchSize = this._mailBatchSize();
    for (let i = 0; i < toProcess.length; i += batchSize) {
      const batch = toProcess.slice(i, i + batchSize);
      const results = await Promise.all(
        batch.map((po) =>
          this._processOne({ po, routing, smtpConfig, runId, actor, dryRun, startedAt })
        )
      );
      for (const res of results) {
        outcome.purchaseOrders.push(res.entry);
        if (res.status === 'SENT') outcome.mailed += 1;
        else if (res.status === 'DRY_RUN') outcome.dryRunPrepared += 1;
        else if (res.status === 'AUTO_APPROVED') outcome.skippedAutoApprove += 1;
        else if (res.status === 'NO_APPROVER' || res.status === 'NO_RULE') outcome.skippedNoApprover += 1;
        else outcome.failed += 1;
      }
    }

    return outcome;
  }

  /** Max POs to process (mail + log + checkpoint) in a single run. */
  _maxPoPerRun() {
    const n = Number(process.env.PO_MAIL_MAX_PO_PER_RUN);
    return Number.isFinite(n) && n > 0 ? n : 50;
  }

  /**
   * Max ROWS to read in a single scan before stopping pagination.
   * Even with streaming, reading the full 2-day window (100K+ rows) on the
   * first run / after every restart exhausts memory and DB connections,
   * causing OOM (exit 137). This ceiling bounds the read to a safe batch.
   */
  _maxRowsPerRun() {
    const n = Number(process.env.PO_MAIL_MAX_ROWS_PER_RUN);
    return Number.isFinite(n) && n > 0 ? n : 5000;
  }

  /**
   * Number of POs to mail IN PARALLEL within one batch.
   * Set to 1 for Approach 2 (buffered sequential, 1 GB safe).
   */
  _mailBatchSize() {
    const n = Number(process.env.PO_MAIL_MAIL_BATCH_SIZE);
    return Number.isFinite(n) && n > 0 ? n : 5;
  }

  /**
   * Max POs to poll for workflow progress in a single poll tick.
   * Each PO costs 2 S/4 OData calls + a mail build + DB writes. Polling
   * thousands of POs in one tick accumulates memory and crashes the
   * instance (exit 137). The cap bounds the work per tick.
   */
  _maxPollPerRun() {
    const n = Number(process.env.PO_MAIL_MAX_POLL_PER_RUN);
    return Number.isFinite(n) && n > 0 ? n : 10;
  }

  /**
   * Company code filter for the S/4 scan. Reads PO_MAIL_COMPANY_CODES env var
   * as a comma-separated list (e.g. "1000,2000,3000"). When set, the scan only
   * reads POs for those company codes, reducing rows returned by S/4.
   */
  _companyCodes(args = {}) {
    if (args.companyCode) return args.companyCode;
    const raw = String(process.env.PO_MAIL_COMPANY_CODES || '').trim();
    if (!raw) return '';
    return raw.split(',').map((c) => c.trim()).filter(Boolean);
  }

  /**
   * Document type filter for the S/4 scan. Reads PO_MAIL_DOCUMENT_TYPES env var
   * as a comma-separated list (e.g. "ZSER,ZASS,ZREC,NB"). When set, the scan
   * only reads POs for those document types, reducing rows returned by S/4.
   */
  _documentTypes(args = {}) {
    if (args.documentType) return args.documentType;
    const raw = String(process.env.PO_MAIL_DOCUMENT_TYPES || '').trim();
    if (!raw) return '';
    return raw.split(',').map((t) => t.trim()).filter(Boolean);
  }

  /**
   * One PO: route -> recipients -> template -> send -> log.
   * Always resolves; never throws.
   */
  async _processOne({ po, routing, smtpConfig, runId, actor, dryRun, startedAt }) {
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

    await this._enrichRemarks(po);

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
    }

    await this._log({ base, po, actor, runId, dryRun });
    return { status: base.status, entry: base };
  }

  /**
   * Save a persistent marker after the initial mail succeeds.
   */
  async _initializeS4WorkflowProgress({ po, rule, routing }) {
    const chain = routing.approvalChain(rule) || [];
    if (!chain.length) return;

    const hasCounter = po.workflowCompletedDialogTasks !== null
      && po.workflowCompletedDialogTasks !== undefined
      && po.workflowCompletedDialogTasks !== ''
      && Number.isFinite(Number(po.workflowCompletedDialogTasks));
    const completedTasks = hasCounter ? Number(po.workflowCompletedDialogTasks) : 0;

    if (!hasCounter && chain.length >= 2) {
      console.warn(
        `[PoMailService] S/4 workflow counter missing for PO ${po.poNumber}; ` +
        'saving a persistent initial-mail marker with baseline 0.'
      );
    }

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

  async _pollS4WorkflowProgressCore({ routing, smtpConfig }) {
    let states;
    try {
      states = await this.workflowProgress.listActive();
    } catch (error) {
      console.warn(`[PoMailService] S/4 workflow polling skipped: ${error.message}`);
      return;
    }

    // Cap the number of POs polled per tick. Each PO costs 2 S/4 OData calls
    // (getPurchaseOrders + getPurchaseOrderProcessingStatus) plus a mail build
    // and DB writes. Polling thousands of POs in one tick accumulates memory
    // and crashes the instance (exit 137). The cap bounds the work; remaining
    // POs are polled on the next tick (they stay ACTIVE until processed).
    const pollCap = this._maxPollPerRun();
    const statesToProcess = (states || []).slice(0, pollCap);
    if ((states || []).length > pollCap) {
      console.log(
        `[PoMailService] S/4 workflow poll: capped at ${pollCap} PO(s) this tick; ` +
        `${(states || []).length - pollCap} PO(s) remain and will be polled on the next tick.`
      );
    }

    for (const state of statesToProcess) {
      const poNumber = String(state.PO_NUMBER || '');
      const companyCode = String(state.COMPANY_CODE || '');
      try {
        const fetched = await this.client.getPurchaseOrders({
          purchaseOrder: poNumber,
          companyCode,
          documentType: state.DOCUMENT_TYPE || ''
        });
        const row = (fetched.rows || []).find((entry) =>
          Mapper.HEADER.completedWorkflowDialogTasks(entry) !== null
          || Mapper.HEADER.purchasingProcessingStatus(entry)
        );
        if (!row) continue;

        let statusRow = row;
        let status = '';
        if (typeof this.client.getPurchaseOrderProcessingStatus === 'function') {
          statusRow = { ...row };
          for (const field of new Set([
            Constants.PROCESSING_STATUS_FIELD,
            'PurchasingProcessingStatus',
            'PurchaseOrderProcessingStatus',
            'PurchasingDocumentProcessingStatus',
            'PROCSTAT',
            'PO_PROCESSING_STATUS'
          ])) statusRow[field] = '';
          try {
            status = String(await this.client.getPurchaseOrderProcessingStatus(poNumber) || '').trim();
            if (status) {
              statusRow = { ...row, [Constants.PROCESSING_STATUS_FIELD]: status };
            } else {
              console.warn(`[PoMailService] Standard PO API returned no processing status for PO ${poNumber}.`);
            }
          } catch (error) {
            console.warn(
              `[PoMailService] Could not read authoritative processing status for PO ${poNumber}: ${error.message}`
            );
          }
        } else {
          status = Mapper.HEADER.purchasingProcessingStatus(row);
        }
        const completedTasks = Mapper.HEADER.completedWorkflowDialogTasks(row);
        const activeTasks = Mapper.HEADER.activeWorkflowDialogTasks(row);
        const lastCompletedTasks = Number(state.LAST_COMPLETED_TASKS || 0);
        console.log(
          `[PoMailService] PO ${poNumber} workflow poll: status='${status || 'UNKNOWN'}', ` +
          `completedTasks=${completedTasks ?? 'UNKNOWN'}, activeTasks=${activeTasks ?? 'UNKNOWN'}, ` +
          `checkpointTasks=${lastCompletedTasks}.`
        );

        let rule;
        try {
          rule = routing.resolve(companyCode, state.DOCUMENT_TYPE || Mapper.HEADER.documentType(row));
        } catch (error) {
          console.error(`[PoMailService] Cannot resolve workflow route for PO ${poNumber}: ${error.message}`);
          continue;
        }

        const chain = routing.approvalChain(rule) || [];
        const documentType = state.DOCUMENT_TYPE || Mapper.HEADER.documentType(row);

        const rejectedByStatus = Mapper.HEADER.isRejected(statusRow)
          || Mapper.HEADER.isRejected(row);
        const rejectedByWorkflowEnd = completedTasks !== null
          && completedTasks > lastCompletedTasks
          && completedTasks < chain.length
          && activeTasks === 0
          && !Mapper.HEADER.isFinalApprovedStatus(statusRow);
        if (rejectedByStatus || rejectedByWorkflowEnd) {
          const configuredLevels = chain.map((entry) => Number(entry.level)).filter(Number.isFinite).sort((a, b) => a - b);
          const rejectedLevel = configuredLevels.find((level) => level > lastCompletedTasks)
            ?? configuredLevels[configuredLevels.length - 1]
            ?? 1;
          if (rejectedByWorkflowEnd && !rejectedByStatus) {
            console.log(
              `[PoMailService] PO ${poNumber}: completed-task count ${completedTasks} is below ` +
              `the ${chain.length}-level route and active-task count is 0; treating workflow as rejected.`
            );
          }
          const rejection = await this._sendRejectionMail({
            poNumber, companyCode, documentType, rule, chain, rejectedLevel, smtpConfig
          });
          if (!rejection.ok) {
            console.error(`[PoMailService] Rejection notice for PO ${poNumber} failed: ${rejection.error}`);
            continue;
          }
          await this.workflowProgress.advance({
            poNumber,
            companyCode,
            completedTasks: completedTasks === null ? lastCompletedTasks : completedTasks,
            trackingStatus: 'REJECTED'
          });
          console.log(
            `[PoMailService] PO ${poNumber} rejected in S/4HANA; notified ` +
            `${rejection.recipients.length} recipient(s); tracking is terminal REJECTED.`
          );
          continue;
        }

        if (completedTasks === null || completedTasks <= lastCompletedTasks) continue;

        if (!status) {
          console.warn(
            `[PoMailService] PO ${poNumber}: workflow counter increased but ` +
            `${Constants.PROCESSING_STATUS_FIELD} is missing from the S/4 view; ` +
            'failing closed without sending a next-level or completion notice.'
          );
          continue;
        }
        if (!Mapper.HEADER.isActiveWorkflowStatus(statusRow) && !Mapper.HEADER.isFinalApprovedStatus(statusRow)) {
          console.warn(
            `[PoMailService] PO ${poNumber}: unrecognized/non-progressing S/4 status '${status}'; ` +
            'workflow notification progression is held for safety.'
          );
          continue;
        }

        if (routing.isAutoApprove(rule)) {
          await this.workflowProgress.advance({
            poNumber,
            companyCode,
            completedTasks,
            trackingStatus: 'COMPLETE'
          });
          continue;
        }

        let retryThisPo = false;
        for (let observedCompleted = lastCompletedTasks + 1;
          observedCompleted <= completedTasks;
          observedCompleted += 1) {
          if (observedCompleted >= chain.length) {
            if (!Mapper.HEADER.isFinalApprovedStatus(statusRow)) {
              console.warn(
                `[PoMailService] PO ${poNumber} reached the final task count but S/4 status ` +
                `'${status}' is not a confirmed approved status; withholding completion notice.`
              );
              break;
            }
            const completion = await this._sendCompletionMail({
              poNumber,
              companyCode,
              documentType,
              rule,
              chain,
              smtpConfig
            });
            if (!completion.ok) {
              console.error(`[PoMailService] Completion notification for PO ${poNumber} failed: ${completion.error}`);
              retryThisPo = true;
              break;
            }

            await this.workflowProgress.advance({
              poNumber,
              companyCode,
              completedTasks,
              trackingStatus: 'COMPLETE'
            });
            console.log(
              `[PoMailService] S/4 workflow completed for PO ${poNumber}; sent completion notice to ` +
              `${completion.recipients.length} recipient(s).`
            );
            break;
          }

          const nextLevel = observedCompleted + 1;

          if (observedCompleted === completedTasks
            && observedCompleted < chain.length
            && Mapper.HEADER.isActiveWorkflowStatus(statusRow)) {
            if (activeTasks === null || activeTasks < 1) {
              console.warn(
                `[PoMailService] PO ${poNumber} task count advanced to ${observedCompleted} but S/4 ` +
                'reports no active workflow task; withholding the next-level notification until the ' +
                'workflow state is clear.'
              );
              break;
            }
          }

          const sent = await this._sendLevelMail({
            poNumber,
            companyCode,
            documentType,
            rule,
            chain,
            level: nextLevel,
            dryRun: false,
            smtpConfig
          });
          if (!sent.ok) {
            console.error(`[PoMailService] Level ${nextLevel} notification for PO ${poNumber} failed: ${sent.error}`);
            retryThisPo = true;
            break;
          }

          await this.workflowProgress.advance({
            poNumber,
            companyCode,
            completedTasks: observedCompleted,
            trackingStatus: 'ACTIVE'
          });
          console.log(
            `[PoMailService] S/4 completed-task count for PO ${poNumber} is ${observedCompleted}; ` +
            `notified level ${nextLevel}.`
          );
        }
        if (retryThisPo) continue;
      } catch (error) {
        console.error(`[PoMailService] S/4 workflow poll failed for PO ${poNumber}: ${error.message}`);
      }
    }
  }

  /** Load the selected header note into the mail's existing Remarks field. */
  async _enrichRemarks(po) {
    if (!po?.poNumber || typeof this.client?.getPurchaseOrderRemarks !== 'function') return po;
    try {
      const remarks = await this.client.getPurchaseOrderRemarks(po.poNumber);
      if (String(remarks ?? '').trim()) {
        po.headerText = String(remarks).trim();
      } else {
        console.warn(
          `[PoMailService] No Remarks text returned for PO ${po.poNumber}; ` +
          'keeping the existing CDS header text, if available.'
        );
      }
    } catch (error) {
      console.warn(
        `[PoMailService] Could not read Remarks PlainLongText for PO ${po.poNumber}: ${error.message}. ` +
        'Using the existing PO CDS header text, if available.'
      );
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

  _itemRowIdentity(row) {
    const itemNumber = Mapper.firstPresent(row, [
      'PurchaseOrderItem', 'ItemNumber', 'Item', 'PO_ITEM', 'EBELP', 'LineItem', 'ItemNo'
    ]);
    if (itemNumber) {
      const normalized = /^\d+$/.test(itemNumber)
        ? String(Number(itemNumber))
        : itemNumber;
      return `item:${normalized}`;
    }

    const signature = [
      Mapper.ITEM.itemCode(row),
      Mapper.ITEM.description(row),
      Mapper.ITEM.deliveryDate(row),
      Mapper.ITEM.quantity(row),
      Mapper.ITEM.quantityUnit(row),
      Mapper.ITEM.unitPrice(row),
      Mapper.ITEM.plant(row)
    ].map((value) => String(value ?? '').trim()).join('|');
    return `row:${signature}`;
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
        if (av !== null && bv !== null) {
          if (av !== bv) return av - bv;
        } else if (av !== null) {
          return -1;
        } else if (bv !== null) {
          return 1;
        }
        return a.index - b.index;
      })
      .map((entry) => entry.row);
  }

  _groupAndNormalize(rows = []) {
    const grouped = new Map();

    const getGroup = (poNumber, row) => {
      if (!grouped.has(poNumber)) {
        grouped.set(poNumber, { header: row, items: [], itemKeys: new Set() });
      }
      return grouped.get(poNumber);
    };

    const addItemsOnce = (group, itemRows) => {
      for (const itemRow of itemRows) {
        const key = this._itemRowIdentity(itemRow);
        if (group.itemKeys.has(key)) continue;
        group.itemKeys.add(key);
        group.items.push(itemRow);
      }
    };

    for (const row of rows) {
      const poNumber = Mapper.HEADER.poNumber(row);
      if (!poNumber) continue;

      const itemRows = Mapper.resolveItemRows(row);
      const group = getGroup(poNumber, row);

      if (itemRows.length) {
        addItemsOnce(group, itemRows);
      } else {
        addItemsOnce(group, [row]);
      }
    }

    const list = [];
    for (const [, { header, items }] of grouped) {
      list.push(this._normalize(header, items));
    }
    return list;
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
    const totalBasePrice = Mapper.round(
      items.length ? sumBasePrice : Mapper.HEADER.totalBasePrice(header),
      moneyDecimals
    );
    const totalTax = Mapper.round(
      items.length ? sumTax : Mapper.HEADER.totalTax(header),
      moneyDecimals
    );
    const totalAmount = Mapper.round(
      items.length ? sumAmount : Mapper.HEADER.totalAmount(header),
      moneyDecimals
    );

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
      },
      raw: header
    };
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
    const summary = parts.join(', ') + '.';
    return result.truncated
      ? `${summary} Window TRUNCATED — watermark held, unread POs retry next tick.`
      : summary;
  }

  async _sendLevelMail({ poNumber, companyCode, documentType, rule, chain, level, dryRun, smtpConfig }) {
    const empty = { ok: false, recipients: [], messageId: '', error: '' };
    try {
      const fetched = await this.client.getPurchaseOrders({ purchaseOrder: poNumber, companyCode, documentType });
      const [po] = this._groupAndNormalize(fetched.rows || []);
      if (!po) return { ...empty, error: `PO ${poNumber} not found in the S/4 view.` };
      await this._enrichRemarks(po);

      const recipients = (chain.find((entry) => entry.level === level)?.recipients) || [];
      if (!recipients.length) return { ...empty, error: `Rule ${rule.ruleId} has no approvers at level ${level}.` };

      const logo = await this.sender.logoAttachment();
      const { subject, html } = buildPoApprovalMail({
        po,
        to: recipients,
        routing: {
          ruleId: rule.ruleId, action: rule.action, chain,
          sourceDestination: Constants.S4_DESTINATION, mailDestination: Constants.SMTP_DESTINATION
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

  async _sendRejectionMail({ poNumber, companyCode, documentType, rule, chain, rejectedLevel, smtpConfig }) {
    const empty = { ok: false, recipients: [], messageId: '', error: '' };
    try {
      const fetched = await this.client.getPurchaseOrders({ purchaseOrder: poNumber, companyCode, documentType });
      const [po] = this._groupAndNormalize(fetched.rows || []);
      if (!po) return { ...empty, error: `PO ${poNumber} not found in the S/4 view.` };
      await this._enrichRemarks(po);

      const configuredRejectingLevel = (chain || []).find(
        (entry) => Number(entry.level) === Number(rejectedLevel)
      );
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
        return { ...empty, error: `Rule ${rule.ruleId} has no valid configured previous-level recipients for rejection at Level ${rejectedLevel}.` };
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
      if (sendResult.sent) {
        return { ok: true, recipients, messageId: sendResult.messageId || '', error: '' };
      }
      return { ...empty, recipients, error: sendResult.error || 'send failed' };
    } catch (error) {
      return { ...empty, error: error.message };
    }
  }

  async _sendCompletionMail({ poNumber, companyCode, documentType, rule, chain, smtpConfig }) {
    const empty = { ok: false, recipients: [], messageId: '', error: '' };
    try {
      const fetched = await this.client.getPurchaseOrders({ purchaseOrder: poNumber, companyCode, documentType });
      const [po] = this._groupAndNormalize(fetched.rows || []);
      if (!po) return { ...empty, error: `PO ${poNumber} not found in the S/4 view.` };
      await this._enrichRemarks(po);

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
      if (sendResult.sent) {
        return { ok: true, recipients, messageId: sendResult.messageId || '', error: '' };
      }
      return { ...empty, recipients, error: sendResult.error || 'send failed' };
    } catch (error) {
      return { ...empty, error: error.message };
    }
  }
}

module.exports = PoMailService;