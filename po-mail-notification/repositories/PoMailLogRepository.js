'use strict';

/**
 * Persistent HANA repository for:
 *   1. MOBI_DB_PO_MAIL_LOG   — durable queue (PENDING -> SENDING -> SENT / FAILED)
 *                              and restart-safe duplicate-send protection.
 *   2. MOBI_DB_PO_SYNC_STATE — 1-row persisted LastChangeDateTime cursor so
 *                              CF restarts never re-scan older POs.
 *
 * Graceful fallback: if MOBI_DB_PO_MAIL_LOG is not yet deployed in the CAP
 * model (e.g. offline tests), falls back cleanly to in-memory state.
 */

const cds = require('@sap/cds');
const Constants = require('../constants/PoConstants');

let lastRunWatermark = null;
const memoryQueue = new Map(); // key -> row
let persistentAvailable = null;
let syncStateAvailable = null;

function makeKey(poNumber, companyCode) {
  return `${String(companyCode || '').trim()}|${String(poNumber || '').trim()}`;
}

class PoMailLogRepository {
  constructor({
    entity = Constants.LOG_ENTITY,
    syncStateEntity = Constants.SYNC_STATE_ENTITY
  } = {}) {
    this.entity = entity;
    this.syncStateEntity = syncStateEntity;
  }

  async _db() {
    const db = cds.db || cds.services?.db;
    if (!db) throw new Error('No CAP database service is bound.');
    return db;
  }

  async _isPersistent() {
    if (persistentAvailable !== null) return persistentAvailable;
    try {
      const def = cds.model?.definitions?.[this.entity];
      if (!def) {
        persistentAvailable = false;
        return false;
      }
      const db = await this._db();
      const { SELECT } = cds.ql;
      await db.run(SELECT.one.from(this.entity).columns('PO_NUMBER').limit(1));
      persistentAvailable = true;
    } catch (error) {
      persistentAvailable = false;
      console.warn(
        `[PoMailLogRepository] Entity '${this.entity}' not available (${error.message}). ` +
        'Falling back to in-memory state. Deploy db/schema.cds to enable HANA persistence.'
      );
    }
    return persistentAvailable;
  }

  async _hasSyncState() {
    if (syncStateAvailable !== null) return syncStateAvailable;
    try {
      const def = cds.model?.definitions?.[this.syncStateEntity];
      if (!def) {
        syncStateAvailable = false;
        return false;
      }
      const db = await this._db();
      const { SELECT } = cds.ql;
      await db.run(SELECT.one.from(this.syncStateEntity).columns('STATE_KEY').limit(1));
      syncStateAvailable = true;
    } catch (_) {
      syncStateAvailable = false;
    }
    return syncStateAvailable;
  }

  get isPersistent() {
    return persistentAvailable === true;
  }

  /* ── Persisted Discovery Cursor (MOBI_DB_PO_SYNC_STATE) ─────────────── */

  async getDiscoveryCursor() {
    if (await this._hasSyncState()) {
      try {
        const db = await this._db();
        const { SELECT } = cds.ql;
        const row = await db.run(
          SELECT.one.from(this.syncStateEntity).where({ STATE_KEY: Constants.DISCOVERY_CURSOR_KEY })
        );
        if (row?.LAST_CURSOR_TS) {
          const d = new Date(row.LAST_CURSOR_TS);
          if (!Number.isNaN(d.getTime())) {
            lastRunWatermark = d;
            return d;
          }
        }
      } catch (error) {
        console.warn(`[PoMailLogRepository] Failed reading discovery cursor: ${error.message}`);
      }
    }
    return lastRunWatermark;
  }

  async setDiscoveryCursor(date, runId = '') {
    if (!date) return;
    const d = date instanceof Date ? date : new Date(date);
    if (Number.isNaN(d.getTime())) return;
    lastRunWatermark = d;

    if (!(await this._hasSyncState())) return;
    try {
      const db = await this._db();
      const { UPSERT } = cds.ql;
      await db.run(
        UPSERT.into(this.syncStateEntity).entries({
          STATE_KEY: Constants.DISCOVERY_CURSOR_KEY,
          LAST_CURSOR_TS: d.toISOString(),
          LAST_RUN_ID: String(runId || '').slice(0, 36),
          UPDATED_TIMESTAMP: new Date().toISOString()
        })
      );
    } catch (error) {
      console.warn(`[PoMailLogRepository] Failed persisting discovery cursor: ${error.message}`);
    }
  }

  /* ── Batch Existence / Dedup Check ──────────────────────────────────── */

  /**
   * Returns a Set of "companyCode|poNumber" keys that already exist in
   * MOBI_DB_PO_MAIL_LOG in ANY status (PENDING, SENDING, SENT, AUTO_APPROVED,
   * NO_APPROVER, NO_RULE, FAILED) so discovery never re-enqueues them.
   */
  async filterExistingKeys(candidates = []) {
    const list = (candidates || []).filter((c) => c?.poNumber);
    if (!list.length) return new Set();

    if (!(await this._isPersistent())) {
      return new Set(
        list
          .map((c) => makeKey(c.poNumber, c.companyCode))
          .filter((k) => memoryQueue.has(k))
      );
    }

    const found = new Set();
    const numbers = [...new Set(list.map((c) => String(c.poNumber).trim()))];
    const db = await this._db();
    const { SELECT } = cds.ql;

    // Chunk IN-clauses at 200 to stay light on HANA statement compilation.
    for (let i = 0; i < numbers.length; i += 200) {
      const chunk = numbers.slice(i, i + 200);
      const rows = await db.run(
        SELECT.from(this.entity)
          .columns('PO_NUMBER', 'COMPANY_CODE')
          .where({ PO_NUMBER: { in: chunk } })
      );
      for (const row of rows || []) {
        found.add(makeKey(row.PO_NUMBER, row.COMPANY_CODE));
      }
    }
    return found;
  }

  /**
   * Legacy-compatible helper: returns keys whose MAIL_STATUS is SENT.
   */
  async filterAlreadySent(candidates = []) {
    const list = (candidates || []).filter((c) => c?.poNumber);
    if (!list.length) return new Set();

    if (!(await this._isPersistent())) {
      return new Set(
        list
          .map((c) => makeKey(c.poNumber, c.companyCode))
          .filter((k) => String(memoryQueue.get(k)?.MAIL_STATUS || '').toUpperCase() === 'SENT')
      );
    }

    const found = new Set();
    const numbers = [...new Set(list.map((c) => String(c.poNumber).trim()))];
    const db = await this._db();
    const { SELECT } = cds.ql;

    for (let i = 0; i < numbers.length; i += 200) {
      const chunk = numbers.slice(i, i + 200);
      const rows = await db.run(
        SELECT.from(this.entity)
          .columns('PO_NUMBER', 'COMPANY_CODE', 'MAIL_STATUS')
          .where({ PO_NUMBER: { in: chunk } })
      );
      for (const row of rows || []) {
        if (String(row.MAIL_STATUS || '').toUpperCase() === 'SENT') {
          found.add(makeKey(row.PO_NUMBER, row.COMPANY_CODE));
        }
      }
    }
    return found;
  }

  /* ── Durable Queue Operations (PENDING -> SENDING -> SENT / FAILED) ─── */

  /**
   * Enqueue newly discovered PO headers as PENDING rows in HANA.
   * Skips duplicates gracefully (safe under concurrent ticks).
   */
  async enqueuePending(entries = [], { runId = '', actor = Constants.SYSTEM_USER } = {}) {
    const list = (entries || []).filter((e) => e?.poNumber);
    if (!list.length) return 0;
    const now = new Date().toISOString();

    if (!(await this._isPersistent())) {
      let inserted = 0;
      for (const e of list) {
        const key = makeKey(e.poNumber, e.companyCode);
        if (memoryQueue.has(key)) continue;
        memoryQueue.set(key, {
          PO_NUMBER: String(e.poNumber).slice(0, 20),
          COMPANY_CODE: String(e.companyCode || '').slice(0, 4),
          DOCUMENT_TYPE: String(e.documentType || '').slice(0, 10),
          MAIL_STATUS: 'PENDING',
          RECIPIENTS: '',
          RULE_ID: '',
          APPROVAL_LEVEL: Constants.TRIGGER_APPROVAL_LEVEL,
          MESSAGE_ID: '',
          ERROR_MESSAGE: '',
          RETRY_COUNT: 0,
          NEXT_RETRY_AT: null,
          RUN_ID: String(runId).slice(0, 36),
          CREATED_BY: String(actor).slice(0, 100),
          CREATED_TIMESTAMP: now,
          UPDATED_TIMESTAMP: now
        });
        inserted += 1;
      }
      return inserted;
    }

    const db = await this._db();
    const { INSERT } = cds.ql;
    let inserted = 0;
    for (const e of list) {
      const row = {
        PO_NUMBER: String(e.poNumber).slice(0, 20),
        COMPANY_CODE: String(e.companyCode || '').slice(0, 4),
        DOCUMENT_TYPE: String(e.documentType || '').slice(0, 10),
        MAIL_STATUS: 'PENDING',
        RECIPIENTS: '',
        RULE_ID: '',
        APPROVAL_LEVEL: Constants.TRIGGER_APPROVAL_LEVEL,
        MESSAGE_ID: '',
        ERROR_MESSAGE: '',
        RETRY_COUNT: 0,
        NEXT_RETRY_AT: null,
        RUN_ID: String(runId).slice(0, 36),
        CREATED_BY: String(actor).slice(0, 100),
        CREATED_TIMESTAMP: now,
        UPDATED_TIMESTAMP: now
      };
      try {
        await db.run(INSERT.into(this.entity).entries(row));
        inserted += 1;
      } catch (_) {
        // Already exists (duplicate PK) — safely ignore.
      }
    }
    return inserted;
  }

  /**
   * Fetch up to `limit` POs that are ready to be hydrated & mailed:
   *   - MAIL_STATUS = 'PENDING', OR
   *   - MAIL_STATUS = 'FAILED' with RETRY_COUNT < MAX_RETRY_COUNT and NEXT_RETRY_AT <= now.
   */
  async listDuePending(limit = Constants.MAX_PO_PER_RUN) {
    const nowIso = new Date().toISOString();
    const maxRetry = Constants.MAX_RETRY_COUNT;

    if (!(await this._isPersistent())) {
      return [...memoryQueue.values()]
        .filter((row) =>
          row.MAIL_STATUS === 'PENDING' ||
          (row.MAIL_STATUS === 'FAILED' &&
            Number(row.RETRY_COUNT || 0) < maxRetry &&
            (!row.NEXT_RETRY_AT || String(row.NEXT_RETRY_AT) <= nowIso))
        )
        .sort((a, b) => String(a.CREATED_TIMESTAMP || '').localeCompare(String(b.CREATED_TIMESTAMP || '')))
        .slice(0, limit);
    }

    const db = await this._db();
    const { SELECT } = cds.ql;

    // Fetch PENDING first, then fill remaining slots with retry-due FAILED rows.
    const pending = await db.run(
      SELECT.from(this.entity)
        .where({ MAIL_STATUS: 'PENDING' })
        .orderBy('CREATED_TIMESTAMP asc', 'PO_NUMBER asc')
        .limit(limit)
    );

    const remaining = limit - (pending || []).length;
    if (remaining <= 0) return pending || [];

    const retryable = await db.run(
      SELECT.from(this.entity)
        .where({
          MAIL_STATUS: 'FAILED',
          RETRY_COUNT: { '<': maxRetry },
          NEXT_RETRY_AT: { '<=': nowIso }
        })
        .orderBy('NEXT_RETRY_AT asc', 'PO_NUMBER asc')
        .limit(remaining)
    );

    return [...(pending || []), ...(retryable || [])];
  }

  /**
   * Atomically transition a PENDING / FAILED row to SENDING.
   * Returns true iff this worker won the claim.
   */
  async claimPending(poNumber, companyCode, runId = '') {
    const nowIso = new Date().toISOString();

    if (!(await this._isPersistent())) {
      const row = memoryQueue.get(makeKey(poNumber, companyCode));
      if (!row || (row.MAIL_STATUS !== 'PENDING' && row.MAIL_STATUS !== 'FAILED')) return false;
      row.MAIL_STATUS = 'SENDING';
      row.RUN_ID = String(runId).slice(0, 36);
      row.UPDATED_TIMESTAMP = nowIso;
      return true;
    }

    const db = await this._db();
    const { UPDATE } = cds.ql;
    const affected = await db.run(
      UPDATE(this.entity)
        .set({
          MAIL_STATUS: 'SENDING',
          RUN_ID: String(runId).slice(0, 36),
          UPDATED_TIMESTAMP: nowIso
        })
        .where({
          PO_NUMBER: String(poNumber),
          COMPANY_CODE: String(companyCode || ''),
          MAIL_STATUS: { in: ['PENDING', 'FAILED'] }
        })
    );
    return affected === 1;
  }

  /**
   * Mark a claimed PO as failed with exponential backoff (2m, 4m, 8m, 16m, 32m).
   */
  async markFailedWithBackoff({ poNumber, companyCode, currentRetry = 0, errorMessage = '', runId = '' }) {
    const nextRetryCount = Number(currentRetry || 0) + 1;
    const delayMinutes = Math.min(2 ** nextRetryCount, 60);
    const nextRetryAt = new Date(Date.now() + delayMinutes * 60000).toISOString();
    const nowIso = new Date().toISOString();

    if (!(await this._isPersistent())) {
      const row = memoryQueue.get(makeKey(poNumber, companyCode));
      if (row) {
        row.MAIL_STATUS = 'FAILED';
        row.RETRY_COUNT = nextRetryCount;
        row.NEXT_RETRY_AT = nextRetryAt;
        row.ERROR_MESSAGE = String(errorMessage || '').slice(0, 500);
        row.RUN_ID = String(runId).slice(0, 36);
        row.UPDATED_TIMESTAMP = nowIso;
      }
      return;
    }

    const db = await this._db();
    const { UPDATE } = cds.ql;
    await db.run(
      UPDATE(this.entity)
        .set({
          MAIL_STATUS: 'FAILED',
          RETRY_COUNT: nextRetryCount,
          NEXT_RETRY_AT: nextRetryAt,
          ERROR_MESSAGE: String(errorMessage || '').slice(0, 500),
          RUN_ID: String(runId).slice(0, 36),
          UPDATED_TIMESTAMP: nowIso
        })
        .where({
          PO_NUMBER: String(poNumber),
          COMPANY_CODE: String(companyCode || '')
        })
    );
  }

  /**
   * Report rows stuck in SENDING (e.g. crash between SMTP send and DB update).
   * Deliberately NOT auto-reset to PENDING to prevent duplicate emails.
   */
  async findStaleSending() {
    if (!(await this._isPersistent())) {
      return [...memoryQueue.values()].filter((r) => r.MAIL_STATUS === 'SENDING');
    }
    const db = await this._db();
    const { SELECT } = cds.ql;
    return db.run(SELECT.from(this.entity).where({ MAIL_STATUS: 'SENDING' }));
  }

  /**
   * Record final outcome (SENT | AUTO_APPROVED | NO_APPROVER | NO_RULE | FAILED).
   */
  async record(entry = {}) {
    const nowIso = new Date().toISOString();
    const payload = {
      PO_NUMBER: String(entry.poNumber || '').slice(0, 20),
      COMPANY_CODE: String(entry.companyCode || '').slice(0, 4),
      DOCUMENT_TYPE: String(entry.documentType || '').slice(0, 10),
      MAIL_STATUS: String(entry.status || 'FAILED').slice(0, 20),
      RECIPIENTS: String(entry.recipients || '').slice(0, 1000),
      RULE_ID: String(entry.ruleId || '').slice(0, 20),
      APPROVAL_LEVEL: Number(entry.approvalLevel || Constants.TRIGGER_APPROVAL_LEVEL),
      MESSAGE_ID: String(entry.messageId || '').slice(0, 200),
      ERROR_MESSAGE: String(entry.errorMessage || '').slice(0, 500),
      RETRY_COUNT: Number(entry.retryCount || 0),
      NEXT_RETRY_AT: entry.nextRetryAt || null,
      RUN_ID: String(entry.runId || '').slice(0, 36),
      CREATED_BY: String(entry.actor || Constants.SYSTEM_USER).slice(0, 100),
      CREATED_TIMESTAMP: entry.createdTimestamp || nowIso,
      UPDATED_TIMESTAMP: nowIso
    };

    const key = makeKey(payload.PO_NUMBER, payload.COMPANY_CODE);
    if (!(await this._isPersistent())) {
      memoryQueue.set(key, payload);
      return false;
    }

    try {
      const db = await this._db();
      const { UPSERT } = cds.ql;
      await db.run(UPSERT.into(this.entity).entries(payload));
      return true;
    } catch (error) {
      console.warn(`[PoMailLogRepository] Could not persist mail log entry for PO ${payload.PO_NUMBER}: ${error.message}`);
      return false;
    }
  }

  getLastRunWatermark() {
    return lastRunWatermark;
  }

  setLastRunWatermark(date) {
    if (date) lastRunWatermark = date;
  }

  describe() {
    return {
      entity: this.entity,
      syncStateEntity: this.syncStateEntity,
      mode: persistentAvailable === true ? 'PERSISTED' : (persistentAvailable === false ? 'IN_MEMORY' : 'UNKNOWN'),
      inMemoryCount: memoryQueue.size,
      lastRunWatermark: lastRunWatermark ? lastRunWatermark.toISOString() : null
    };
  }
}

module.exports = PoMailLogRepository;