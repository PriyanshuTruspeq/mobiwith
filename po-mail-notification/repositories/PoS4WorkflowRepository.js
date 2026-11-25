'use strict';

/**
 * Persistent HANA checkpoint for S/4HANA workflow progress polling.
 *
 * Enhancements for stability & zero starvation:
 *   - listActiveForPoll(limit): fair round-robin query ordered by
 *     LAST_POLLED_AT ASC, UPDATED_AT ASC LIMIT N so every active PO gets polled.
 *   - touchPolled(rows): advances LAST_POLLED_AT after each inspected PO so
 *     the next tick picks up the next batch in rotation.
 *   - Atomic claim() / finalize() / release() prevent duplicate level emails.
 */

const cds = require('@sap/cds');
const Constants = require('../constants/PoConstants');

class PoS4WorkflowRepository {
  constructor({ entity = Constants.S4_WORKFLOW_ENTITY } = {}) {
    this.entity = entity;
  }

  async _db() {
    const db = cds.db || cds.services?.db;
    if (!db) throw new Error('No CAP database service is bound.');

    const entity = cds.model?.definitions?.[this.entity];
    if (!entity) {
      throw new Error(
        `Entity ${this.entity} is not in the CAP model. Add ` +
        'db/po-s4-workflow-entity.cds.txt to db/schema.cds and deploy the DB module.'
      );
    }
    return db;
  }

  async _runWithRetry(writeFn, retries = 3, delayMs = 500) {
    let lastError;
    for (let attempt = 1; attempt <= retries; attempt += 1) {
      try {
        const result = await writeFn();
        if (result !== 1) {
          throw new Error(`Write affected ${result} rows (expected 1).`);
        }
        return result;
      } catch (error) {
        lastError = error;
        if (attempt < retries) {
          await new Promise((resolve) => setTimeout(resolve, delayMs * attempt));
        }
      }
    }
    throw lastError;
  }

  async listActive() {
    const db = await this._db();
    const { SELECT } = cds.ql;
    return db.run(
      SELECT.from(this.entity).where({ TRACKING_STATUS: 'ACTIVE' })
    );
  }

  /**
   * Fair round-robin selection of up to `limit` ACTIVE POs ordered by oldest
   * LAST_POLLED_AT first (NULLs sort first in both HANA and SQLite).
   */
  async listActiveForPoll(limit = Constants.MAX_POLL_PER_RUN) {
    const db = await this._db();
    const { SELECT } = cds.ql;
    return db.run(
      SELECT.from(this.entity)
        .where({ TRACKING_STATUS: 'ACTIVE' })
        .orderBy('LAST_POLLED_AT asc', 'UPDATED_AT asc', 'PO_NUMBER asc')
        .limit(limit)
    );
  }

  /**
   * Update LAST_POLLED_AT so inspected POs rotate to the back of the queue.
   */
  async touchPolled(rows = []) {
    if (!rows || !rows.length) return;
    const db = await this._db();
    const { UPDATE } = cds.ql;
    const nowIso = new Date().toISOString();
    for (const row of rows) {
      try {
        await db.run(
          UPDATE(this.entity)
            .set({ LAST_POLLED_AT: nowIso })
            .where({ PO_NUMBER: row.PO_NUMBER, COMPANY_CODE: row.COMPANY_CODE })
        );
      } catch (error) {
        console.warn(`[PoS4WorkflowRepository] touchPolled failed for PO ${row.PO_NUMBER}: ${error.message}`);
      }
    }
  }

  async get(poNumber, companyCode) {
    const db = await this._db();
    const { SELECT } = cds.ql;
    return db.run(SELECT.one.from(this.entity).where({
      PO_NUMBER: poNumber,
      COMPANY_CODE: companyCode
    }));
  }

  /**
   * Batch checkpoint lookup using chunked IN queries.
   */
  async getMany(candidates = []) {
    const list = (candidates || []).filter((entry) => entry?.poNumber);
    if (!list.length) return new Set();

    const numbers = [...new Set(list.map((entry) => String(entry.poNumber)))];
    const found = new Set();
    try {
      const db = await this._db();
      const { SELECT } = cds.ql;
      for (let i = 0; i < numbers.length; i += 200) {
        const chunk = numbers.slice(i, i + 200);
        const rows = await db.run(
          SELECT.from(this.entity)
            .columns('PO_NUMBER', 'COMPANY_CODE')
            .where({ PO_NUMBER: { in: chunk } })
        );
        for (const row of rows || []) {
          found.add(`${String(row.COMPANY_CODE)}|${String(row.PO_NUMBER)}`);
        }
      }
      return found;
    } catch (error) {
      console.warn(
        `[PoS4WorkflowRepository] getMany failed for ${numbers.length} PO(s): ${error.message}.`
      );
      return new Set();
    }
  }

  /** Create a starting checkpoint once; never reset an existing PO's progress. */
  async initialize({ poNumber, companyCode, documentType, ruleId, completedTasks, maxLevel }) {
    const existing = await this.get(poNumber, companyCode);
    if (existing) return existing;

    const db = await this._db();
    const { INSERT } = cds.ql;
    const status = maxLevel >= 1 ? 'ACTIVE' : 'COMPLETE';
    const nowIso = new Date().toISOString();
    const row = {
      PO_NUMBER: String(poNumber).slice(0, 20),
      COMPANY_CODE: String(companyCode).slice(0, 4),
      DOCUMENT_TYPE: String(documentType || '').slice(0, 10),
      RULE_ID: String(ruleId || '').slice(0, 20),
      LAST_COMPLETED_TASKS: Number(completedTasks),
      MAX_LEVEL: Number(maxLevel),
      TRACKING_STATUS: status,
      LAST_POLLED_AT: nowIso,
      UPDATED_AT: nowIso
    };
    await db.run(INSERT.into(this.entity).entries(row));
    return row;
  }

  async advance({ poNumber, companyCode, completedTasks, trackingStatus = 'ACTIVE' }) {
    const db = await this._db();
    const { UPDATE } = cds.ql;
    const nowIso = new Date().toISOString();
    return this._runWithRetry(() => db.run(
      UPDATE(this.entity)
        .set({
          LAST_COMPLETED_TASKS: Number(completedTasks),
          TRACKING_STATUS: trackingStatus,
          LAST_POLLED_AT: nowIso,
          UPDATED_AT: nowIso
        })
        .where({ PO_NUMBER: poNumber, COMPANY_CODE: companyCode })
    ));
  }

  /**
   * Atomically claim the right to send the next notification for a PO.
   * Returns true iff this caller won the claim (0 affected = already claimed).
   */
  async claim({ poNumber, companyCode, expectedTasks }) {
    const db = await this._db();
    const { UPDATE } = cds.ql;
    const nowIso = new Date().toISOString();
    const affected = await db.run(
      UPDATE(this.entity)
        .set({
          TRACKING_STATUS: 'SENDING',
          UPDATED_AT: nowIso
        })
        .where({
          PO_NUMBER: poNumber,
          COMPANY_CODE: companyCode,
          LAST_COMPLETED_TASKS: Number(expectedTasks),
          TRACKING_STATUS: 'ACTIVE'
        })
    );
    return affected === 1;
  }

  async finalize({ poNumber, companyCode, targetTasks, trackingStatus }) {
    const db = await this._db();
    const { UPDATE } = cds.ql;
    const nowIso = new Date().toISOString();
    return this._runWithRetry(() => db.run(
      UPDATE(this.entity)
        .set({
          LAST_COMPLETED_TASKS: Number(targetTasks),
          TRACKING_STATUS: trackingStatus,
          LAST_POLLED_AT: nowIso,
          UPDATED_AT: nowIso
        })
        .where({ PO_NUMBER: poNumber, COMPANY_CODE: companyCode })
    ));
  }

  async release({ poNumber, companyCode, expectedTasks }) {
    const db = await this._db();
    const { UPDATE } = cds.ql;
    const nowIso = new Date().toISOString();
    return this._runWithRetry(() => db.run(
      UPDATE(this.entity)
        .set({
          TRACKING_STATUS: 'ACTIVE',
          LAST_POLLED_AT: nowIso,
          UPDATED_AT: nowIso
        })
        .where({
          PO_NUMBER: poNumber,
          COMPANY_CODE: companyCode,
          LAST_COMPLETED_TASKS: Number(expectedTasks),
          TRACKING_STATUS: 'SENDING'
        })
    ));
  }

  async findStaleSending() {
    const db = await this._db();
    const { SELECT } = cds.ql;
    return db.run(
      SELECT.from(this.entity).where({ TRACKING_STATUS: 'SENDING' })
    );
  }

  async forceResetSending({ poNumber, companyCode }) {
    const db = await this._db();
    const { UPDATE } = cds.ql;
    return this._runWithRetry(() => db.run(
      UPDATE(this.entity)
        .set({
          TRACKING_STATUS: 'ACTIVE',
          UPDATED_AT: new Date().toISOString()
        })
        .where({
          PO_NUMBER: poNumber,
          COMPANY_CODE: companyCode,
          TRACKING_STATUS: 'SENDING'
        })
    ));
  }
}

module.exports = PoS4WorkflowRepository;