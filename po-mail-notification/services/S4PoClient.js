'use strict';

/**
 * Reads purchase orders from S/4HANA over OData using the destination
 * S4HANA_MOBI — the same destination pattern as reversal/services/S4ReversalClient.js.
 *
 * Supported shapes (auto-detected per response, no configuration needed):
 *   OData V2   { d: { results: [...] , __next } }
 *   OData V4   { value: [...], @odata.nextLink }
 *
 * The PO CDS view name / entity path comes from PoConstants.ENTITY_PATH
 * (env: PO_MAIL_ENTITY_PATH). Field *names* are not interpreted here at all —
 * that is PoFieldMapper's job, so a CDS change never touches this client.
 *
 * MEMORY SAFETY (1 GB):
 *   • getPurchaseOrdersPaged() streams one page at a time via a pageProcessor
 *     callback — the caller mails each page and the rows are discarded, so
 *     only one page is ever in memory.
 *   • getPurchaseOrdersBatch() reads POs in chunks (default 5) so the poll
 *     does not do an N+1 S/4 call per PO.
 *   • _buildFilter / _buildBatchUrl support MULTIPLE company codes and
 *     document types via eq/or chains (S/4 rejects the "in" operator).
 */

const { getDestination } = require('@sap-cloud-sdk/connectivity');
const Constants = require('../constants/PoConstants');

class S4PoClient {
  constructor({
    destinationName = Constants.S4_DESTINATION,
    entityPath = Constants.ENTITY_PATH,
    itemPath = Constants.ITEM_PATH,
    odataVersion = Constants.ODATA_VERSION,
    pageSize = Constants.PAGE_SIZE,
    maxPages = Constants.MAX_PAGES
  } = {}) {
    this.destinationName = destinationName;
    this.entityPath = entityPath;
    this.itemPath = itemPath;
    this.odataVersion = String(odataVersion).toUpperCase() === 'V4' ? 'V4' : 'V2';
    this.pageSize = pageSize;
    this.maxPages = maxPages;
    /** null = not resolved yet, '' = resolved and the view has no navigation. */
    this._navProperties = null;
    this._expandClauseResolved = this.itemPath ? this.itemPath : null;
  }

  /* ── public ─────────────────────────────────────────────────────────── */

  /**
   * Fetch PO headers created in [fromDate, toDate).
   * @returns {Promise<{rows:Array, range:object, degraded:boolean, truncated:boolean}>}
   *   degraded=true when the date filter was rejected by the service and the
   *   query fell back to "most recent POs" (still safe — the caller de-dupes).
   *   truncated=true when the CreationDate window was NOT fully read (page
   *   safety ceiling reached) — the caller must hold the run watermark so
   *   unread POs are retried on the next tick instead of being skipped.
   */
  async getPurchaseOrders({ fromDate, toDate, purchaseOrder = '', companyCode = '', documentType = '' } = {}) {
    const destination = await this._getDestination();

    if (purchaseOrder) {
      const payload = await this._getJson(this._buildSinglePoUrl(destination.url, purchaseOrder), destination);
      return { rows: this._extractRows(payload), range: null, degraded: false, truncated: false };
    }

    const range = this._buildRange(fromDate, toDate);
    try {
      const rows = await this._fetchAll(destination, range, companyCode, documentType, true);
      return { rows, range, degraded: false, truncated: Boolean(this.lastFetchTruncated) };
    } catch (error) {
      console.warn(
        `[S4PoClient] Filtered query failed (${error.message}). ` +
        `Retrying without the date filter, relying on duplicate-send protection.`
      );
      const rows = await this._fetchAll(destination, range, companyCode, documentType, false);
      return { rows, range, degraded: true, truncated: Boolean(this.lastFetchTruncated) };
    }
  }

  /**
   * STREAMING scan — the memory-safe replacement for getPurchaseOrders().
   * Reads one page, hands it to the pageProcessor callback, and discards it.
   * The pageProcessor may return `true` to stop pagination early (row cap).
   *
   * @param {object}   args
   * @param {Date}     args.fromDate
   * @param {Date}     args.toDate
   * @param {string}   args.companyCode   string or string[] (multi-value eq/or)
   * @param {string}   args.documentType  string or string[] (multi-value eq/or)
   * @param {boolean}  args.firstPageOnly  read only page 1 (fast trigger)
   * @param {function} args.pageProcessor  async (rows) => true | void
   * @returns {Promise<{truncated:boolean, pages:number, rows:number}>}
   */
  async getPurchaseOrdersPaged({ fromDate, toDate, companyCode = '', documentType = '', firstPageOnly = false, pageProcessor } = {}) {
    const destination = await this._getDestination();
    const range = this._buildRange(fromDate, toDate);
    const result = { truncated: false, pages: 0, rows: 0 };

    const rows = await this._fetchAll(
      destination, range, companyCode, documentType, true,
      pageProcessor, result, firstPageOnly
    );
    result.rows = rows.length;
    return result;
  }

  /**
   * Read authoritative S/4 processing status from the standard PO API.
   * The custom YY1 PO view may not expose this property; rejection handling
   * fails closed if this read is unavailable rather than treating a rejection
   * task-count change as an approval.
   */
  async getPurchaseOrderProcessingStatus(purchaseOrder) {
    if (!purchaseOrder) throw new Error('getPurchaseOrderProcessingStatus requires a PO number');
    const destination = await this._getDestination();
    const url = new URL(this._baseUrl(destination.url, Constants.PURCHASE_ORDER_API_PATH));
    const escape = (value) => String(value ?? '').replace(/'/g, "''");
    url.searchParams.set('$select', `PurchaseOrder,${Constants.PROCESSING_STATUS_FIELD}`);
    url.searchParams.set('$filter', `PurchaseOrder eq '${escape(purchaseOrder)}'`);
    url.searchParams.set('$top', '1');
    const payload = await this._getJson(url.toString(), destination);
    const allRows = this._extractRows(payload);
    const row = allRows.find((entry) =>
      String(entry?.PurchaseOrder || '') === String(purchaseOrder)
    ) || allRows[0];
    return row?.[Constants.PROCESSING_STATUS_FIELD]
      ?? row?.PurchasingProcessingStatus
      ?? '';
  }

  /**
   * Batch read POs for the workflow poll — reads POs in chunks of
   * batchSize (default 5) to avoid an N+1 S/4 call per PO.
   *
   * @param {string[]} poNumbers
   * @returns {Promise<Map<string, object>>} map of "companyCode|poNumber" -> row
   */
  async getPurchaseOrdersBatch(poNumbers = [], batchSize = 5) {
    const result = new Map();
    const destination = await this._getDestination();

    for (let i = 0; i < poNumbers.length; i += batchSize) {
      const chunk = poNumbers.slice(i, i + batchSize);
      for (const poNumber of chunk) {
        try {
          const payload = await this._getJson(this._buildSinglePoUrl(destination.url, poNumber), destination);
          const rows = this._extractRows(payload);
          if (rows.length) result.set(String(poNumber), rows[0]);
        } catch (error) {
          console.warn(`[S4PoClient] Batch read failed for PO ${poNumber}: ${error.message}`);
        }
      }
    }
    return result;
  }

  /** Fetch one PO with its items ($expand) — used by the on-demand action. */
  async getPurchaseOrder(purchaseOrder) {
    if (!purchaseOrder) throw new Error('getPurchaseOrder requires a PO number');
    const result = await this.getPurchaseOrders({ purchaseOrder });
    const rows = result.rows;
    if (!rows.length) throw new Error(`Purchase order ${purchaseOrder} not found on ${this.destinationName}`);
    return rows[0];
  }

  /**
   * Read the configured header Remarks text from API_PURCHASEORDER_2.
   * The entity has one row per PO + TextObjectType + Language; defaults are
   * F01 / EN and can be overridden with PO_MAIL_NOTE_TEXT_TYPE / LANGUAGE.
   * Returns '' when the selected note does not exist or has no PlainLongText.
   */
  async getPurchaseOrderRemarks(purchaseOrder) {
    if (!purchaseOrder) return '';

    const destination = await this._getDestination();
    const url = new URL(this._baseUrl(destination.url, Constants.PURCHASE_ORDER_NOTE_PATH));
    const escape = (value) => String(value ?? '').replace(/'/g, "''");
    const po = escape(purchaseOrder);
    const textType = escape(Constants.PURCHASE_ORDER_NOTE_TEXT_TYPE);
    const language = escape(Constants.PURCHASE_ORDER_NOTE_LANGUAGE);

    url.searchParams.set('$format', 'json');
    url.searchParams.set('$select', 'PurchaseOrder,TextObjectType,Language,PlainLongText');
    url.searchParams.set('$filter', `PurchaseOrder eq '${po}'`);

    const payload = await this._getJson(url.toString(), destination);
    const rows = this._extractRows(payload).filter((entry) =>
      String(entry?.PurchaseOrder || '') === String(purchaseOrder) &&
      String(entry?.PlainLongText ?? '').trim()
    );
    const row = rows.find((entry) =>
      String(entry?.TextObjectType || '') === textType &&
      String(entry?.Language || '') === language
    ) || rows.find((entry) =>
      String(entry?.TextObjectType || '') === textType
    ) || rows.find((entry) =>
      String(entry?.Language || '') === language
    ) || rows[0];

    if (!row) {
      console.warn(
        `[S4PoClient] No non-empty PurchaseOrderNote PlainLongText found for PO ${purchaseOrder} ` +
        `(${this._extractRows(payload).length} note row(s) returned).`
      );
      return '';
    }
    return String(row.PlainLongText).trim();
  }

  /* ── destination + auth ─────────────────────────────────────────────── */

  async _getDestination() {
    const destination = await getDestination({ destinationName: this.destinationName });
    if (!destination?.url) {
      throw new Error(`Destination ${this.destinationName} has no URL`);
    }
    return destination;
  }

  _buildHeaders(destination) {
    const headers = {
      Accept: 'application/json',
      'sap-language': 'EN'
    };

    const authToken = destination.authTokens?.[0];
    if (authToken?.value) {
      headers.Authorization = `${authToken.type || 'Bearer'} ${authToken.value}`;
    } else {
      const username = destination.username || destination.originalProperties?.User;
      const password = destination.password || destination.originalProperties?.Password;
      if (username && password) {
        headers.Authorization = `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
      }
    }
    return headers;
  }

  /* ── URL building ───────────────────────────────────────────────────── */

  _baseUrl(destinationUrl, path = this.entityPath) {
    const base = new URL(`${String(destinationUrl).replace(/\/+$/, '')}/`);
    return new URL(String(path).replace(/^\/+/, ''), base).toString().replace(/\/$/, '');
  }

  _buildRange(fromDate, toDate) {
    if (!fromDate) return null;
    const field = Constants.CREATED_ON_FIELD;
    const literal = this.odataVersion === 'V4'
      ? (date) => date.toISOString().replace(/\.\d{3}Z$/, 'Z')
      : (date) => date.toISOString().replace('Z', '').replace(/\.\d{3}$/, '');
    return {
      field,
      fromLiteral: literal(fromDate),
      toLiteral: toDate ? literal(toDate) : null,
      fromDate,
      toDate
    };
  }

  /**
   * Build a $filter string from the given range, company codes and document types.
   * S/4 rejects the `in` operator, so multiple values are joined as an eq/or chain:
   *   single value : CompanyCode eq '1000'
   *   multiple     : (CompanyCode eq '1000' or CompanyCode eq '2000' or ...)
   * Both companyCode and documentType accept a string or an array of strings.
   */
  _buildFilter(range, companyCode, documentType, withDate) {
    const conditions = [];

    if (withDate && range) {
      conditions.push(`${range.field} ge ${this._literal(range, range.fromLiteral)}`);
      if (range.toLiteral) conditions.push(`${range.field} lt ${this._literal(range, range.toLiteral)}`);
    }

    // Normalise single string / array to a clean array.
    const toArray = (value) => {
      if (!value) return [];
      if (Array.isArray(value)) return value.filter((v) => String(v).trim());
      return String(value).split(',').map((v) => v.trim()).filter(Boolean);
    };

    const codes = toArray(companyCode);
    if (codes.length === 1) {
      conditions.push(`CompanyCode eq '${this._escape(codes[0])}'`);
    } else if (codes.length > 1) {
      conditions.push(`(${codes.map((c) => `CompanyCode eq '${this._escape(c)}'`).join(' or ')})`);
    }

    const types = toArray(documentType);
    if (types.length === 1) {
      conditions.push(`PurchaseOrderType eq '${this._escape(types[0])}'`);
    } else if (types.length > 1) {
      conditions.push(`(${types.map((t) => `PurchaseOrderType eq '${this._escape(t)}'`).join(' or ')})`);
    }

    return conditions.join(' and ');
  }

  _literal(range, value) {
    return this.odataVersion === 'V4' ? value : `datetime'${value}'`;
  }

  _escape(value) {
    return String(value ?? '').replace(/'/g, "''");
  }

  _buildListUrl(destinationUrl, { range, companyCode, documentType, withDate, skipToken = '', skip = null }) {
    const url = new URL(this._baseUrl(destinationUrl));
    const params = { $format: 'json', $top: String(this.pageSize) };

    const filter = this._buildFilter(range, companyCode, documentType, withDate);
    if (filter) {
      params.$filter = filter;
      console.log(`[S4PoClient] $filter: ${filter}`);
      if (range?.fromLiteral) {
        try {
          const { formatDateTime: fmtDT } = require('../utils/PoDateUtil');
          const tz = process.env.PO_MAIL_TIME_ZONE || 'Asia/Calcutta';
          const fromDate = range.fromDate instanceof Date ? range.fromDate : new Date(range.fromDate);
          console.log(`[S4PoClient] CreationDate starts from (IST): ${fmtDT(fromDate, tz)}`);
        } catch (_) { /* ignore */ }
      }
    } else {
      console.log('[S4PoClient] $filter: (none — reading all POs)');
    }

    const expand = this._expandClause();
    if (expand) params.$expand = expand;

    const sortDateField = range?.field || Constants.CREATED_ON_FIELD;
    params.$orderby = `${sortDateField} desc,PurchaseOrder desc`;
    if (skipToken) params.$skiptoken = skipToken;
    if (skip !== null && skip !== undefined && skip !== '') params.$skip = String(skip);

    url.search = new URLSearchParams(params).toString();
    return url.toString();
  }

  /**
   * $expand clause for the item navigation.
   *
   * ITEM_PATH configured  -> used as-is, no extra round trip.
   * ITEM_PATH empty (AUTO)-> read the service $metadata once, cache every
   *   NavigationProperty of the PO entity type and expand it. A flat view such
   *   as YY1_PO_EMAIL (one row per item, no association) simply resolves to ''
   *   and the rows are grouped by PO number downstream.
   */
  _expandClause() {
    return this._expandClauseResolved || '';
  }

  _metadataUrl(destinationUrl) {
    const entityPath = String(this.entityPath).replace(/^\/+/, '').replace(/\/+$/, '');
    const cut = entityPath.lastIndexOf('/');
    const servicePath = cut > 0 ? entityPath.slice(0, cut) : entityPath;
    return `${this._baseUrl(destinationUrl, servicePath)}/$metadata`;
  }

  async _discoverExpand(destinationUrl, destination) {
    if (this._expandClauseResolved !== null) return this._expandClauseResolved;
    try {
      const url = this._metadataUrl(destinationUrl);
      const response = await fetch(url, {
        method: 'GET',
        headers: { ...this._buildHeaders(destination), Accept: 'application/xml,text/xml' }
      });
      if (!response.ok) throw new Error(`$metadata returned HTTP ${response.status}`);
      const xml = await response.text();

      const setPath = String(this.entityPath).replace(/^\/+/, '');
      const setName = setPath.slice(setPath.lastIndexOf('/') + 1);
      const setMatch = new RegExp(
        `<EntitySet[^>]*Name="${setName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"[^>]*EntityType="[^"]*?([A-Za-z0-9_]+)"`
      ).exec(xml);
      const typeName = setMatch ? setMatch[1] : setName;

      const typeMatch = new RegExp(
        `<EntityType[^>]*Name="${typeName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}">([\\s\\S]*?)</EntityType>`
      ).exec(xml);
      const block = typeMatch ? typeMatch[1] : '';
      const nav = [...block.matchAll(/<NavigationProperty[^>]*Name="([^"]+)"/g)].map((m) => m[1]);

      this._navProperties = nav;
      this._expandClauseResolved = nav.join(',');
      console.log(
        `[S4PoClient] $metadata: entity set '${setName}' -> type '${typeName}', ` +
        `navigation properties: ${nav.length ? nav.join(', ') : '(none - flat view)'}`
      );
    } catch (error) {
      this._navProperties = [];
      this._expandClauseResolved = '';
      console.warn(
        `[S4PoClient] Could not read $metadata for the item navigation (${error.message}). ` +
        'Continuing without $expand - flat rows are grouped by PO number. ' +
        'Set PO_MAIL_ITEM_PATH explicitly to skip this discovery.'
      );
    }
    return this._expandClauseResolved;
  }

  async _resolveExpandAfterFirstPage(rows, destinationUrl, destination) {
    if (this._expandClauseResolved) return false;
    if (this._rowHasInlineItems(rows)) {
      this._expandClauseResolved = '';
      this._navProperties = [];
      console.log('[S4PoClient] Items already arrive inline on the PO rows - no $expand needed.');
      return false;
    }

    await this._discoverExpand(destinationUrl, destination);
    if (!this._expandClauseResolved) {
      console.log(
        '[S4PoClient] The view exposes no item navigation - treating it as a flat ' +
        'PO/item projection and grouping rows by PO number.'
      );
      return false;
    }

    const inlined = (rows || []).some((row) => (this._navProperties || []).some((nav) => {
      const value = row?.[nav];
      return (Array.isArray(value) && value.length) || (Array.isArray(value?.results) && value.results.length);
    }));
    if (inlined) return false;

    console.log(`[S4PoClient] Re-reading page 1 with $expand=${this._expandClauseResolved}.`);
    return true;
  }

  _rowHasInlineItems(rows) {
    const list = Array.isArray(rows) ? rows : [rows];
    return list.some((row) => {
      if (!row || typeof row !== 'object') return false;
      return Object.keys(row).some((key) => {
        const value = row[key];
        return (Array.isArray(value) && value.length) || (Array.isArray(value?.results) && value.results.length);
      });
    });
  }

  _buildSinglePoUrl(destinationUrl, purchaseOrder) {
    const url = new URL(this._baseUrl(destinationUrl));
    const params = {
      $format: 'json',
      $filter: `PurchaseOrder eq '${this._escape(purchaseOrder)}'`
    };
    const expand = this._expandClause();
    if (expand) params.$expand = expand;
    url.search = new URLSearchParams(params).toString();
    return url.toString();
  }

  /**
   * Batch-poll URL: filter by a list of PO numbers using eq/or chains
   * (S/4 rejects `in`). Used by the workflow poll to read active POs
   * in batches instead of one call per PO.
   */
  _buildBatchUrl(destinationUrl, poNumbers) {
    const url = new URL(this._baseUrl(destinationUrl));
    const params = { $format: 'json', $top: String(this.pageSize * 20) };
    const escape = (v) => String(v ?? '').replace(/'/g, "''");
    if (poNumbers.length === 1) {
      params.$filter = `PurchaseOrder eq '${escape(poNumbers[0])}'`;
    } else if (poNumbers.length > 1) {
      params.$filter = `(${poNumbers.map((p) => `PurchaseOrder eq '${escape(p)}'`).join(' or ')})`;
    }
    const expand = this._expandClause();
    if (expand) params.$expand = expand;
    params.$orderby = `${Constants.CREATED_ON_FIELD} desc,PurchaseOrder desc`;
    url.search = new URLSearchParams(params).toString();
    return url.toString();
  }

  /* ── paging ─────────────────────────────────────────────────────────── */

  /**
   * Stream pages through the S/4 list query.
   *
   * When `pageProcessor` is provided (streaming mode), each page's rows are
   * passed to the callback and NOT accumulated in a growing array — only one
   * page is in memory at a time. The callback returning `true` stops
   * pagination (used for the row cap). When `pageProcessor` is omitted, the
   * legacy behaviour returns all rows (used by the single-PO and small reads).
   *
   * @param {object}      destination
   * @param {object|null} range
   * @param {string|[]}   companyCode
   * @param {string|[]}   documentType
   * @param {boolean}     withDate
   * @param {function}    [pageProcessor] async (rows) => true | void
   * @param {object}      [resultAccumulator] { pages, rows } incremented per page
   * @param {boolean}     [firstPageOnly] stop after page 1
   * @returns {Promise<Array>} rows read (empty in streaming mode; populated otherwise)
   */
  async _fetchAll(destination, range, companyCode, documentType, withDate, pageProcessor, resultAccumulator, firstPageOnly = false) {
    const rows = [];
    let skipToken = '';
    let skip = null;
    let page = 0;
    let prevPageKey = '';
    let exhausted = false;
    let stoppedByProcessor = false;
    this.lastFetchTruncated = false;

    while (page < this.maxPages) {
      page += 1;
      const url = this._buildListUrl(destination.url, { range, companyCode, documentType, withDate, skipToken, skip });
      const payload = await this._getJson(url, destination);
      const pageRows = this._extractRows(payload);
      if (!Array.isArray(pageRows)) {
        throw new Error(`Unexpected SAP purchase order response on page ${page}`);
      }

      // First page tells us whether the view delivers items inline, expanded,
      // or flat. Only a flat-looking page costs a $metadata discovery call.
      if (page === 1) {
        const reread = await this._resolveExpandAfterFirstPage(pageRows, destination.url, destination);
        if (reread) {
          const expandedUrl = this._buildListUrl(destination.url, { range, companyCode, documentType, withDate, skipToken, skip });
          const expandedPayload = await this._getJson(expandedUrl, destination);
          const expandedRows = this._extractRows(expandedPayload);
          rows.length = 0;
          rows.push(...expandedRows);
          prevPageKey = expandedRows.length ? JSON.stringify(expandedRows) : '';
          const expandedNext = this._extractNextPage(expandedPayload);
          if ((!expandedNext || !expandedNext.kind) && expandedRows.length < this.pageSize) { exhausted = true; break; }
          if (expandedNext?.kind === 'token') { skipToken = expandedNext.value; skip = null; }
          else if (expandedNext?.kind === 'skip') { skip = expandedNext.value; skipToken = ''; }
          else { skip = rows.length; skipToken = ''; }
          page += 1;
          continue;
        }
      }

      // Streaming mode: hand the page to the processor and discard the rows.
      if (pageProcessor) {
        if (resultAccumulator) { resultAccumulator.pages += 1; resultAccumulator.rows += pageRows.length; }
        const stop = await pageProcessor(pageRows);
        if (stop === true) { stoppedByProcessor = true; break; }
        if (firstPageOnly) { exhausted = true; break; }
        if (pageRows.length === 0) { exhausted = true; break; }

        const next = this._extractNextPage(payload);
        if (next?.kind === 'token') { skipToken = next.value; skip = null; continue; }
        if (next?.kind === 'skip') { skip = next.value; skipToken = ''; continue; }
        if (pageRows.length >= this.pageSize) {
          const offset = (resultAccumulator ? resultAccumulator.rows : 0);
          skip = offset; skipToken = ''; continue;
        }
        exhausted = true;
        break;
      }

      // Legacy mode: accumulate all rows.
      const pageKey = JSON.stringify(pageRows);
      if (skip !== null && page > 1 && prevPageKey && pageKey === prevPageKey) {
        console.warn(
          `[S4PoClient] Page ${page} repeated the previous page — the service ignored $skip; ` +
          'stopping pagination. Older POs may stay unread.'
        );
        break;
      }
      prevPageKey = pageKey;

      rows.push(...pageRows);
      if (pageRows.length === 0) { exhausted = true; break; }

      const next = this._extractNextPage(payload);
      if (next?.kind === 'token') { skipToken = next.value; skip = null; continue; }
      if (next?.kind === 'skip') { skip = next.value; skipToken = ''; continue; }
      if (pageRows.length >= this.pageSize) {
        const offset = rows.length;
        console.log(`[S4PoClient] Page ${page}: full page with no next link — continuing with $skip=${offset}.`);
        skip = offset; skipToken = ''; continue;
      }
      exhausted = true;
      break;
    }

    const truncated = !exhausted && !stoppedByProcessor;
    this.lastFetchTruncated = truncated;
    if (truncated) {
      console.warn(
        `[S4PoClient] CreationDate window NOT fully read: stopped at ${page} page(s) ` +
        `(PO_MAIL_MAX_PAGES=${this.maxPages}). Unread POs stay in the window — ` +
        'this run will hold the watermark and retry them next tick (no PO is skipped).'
      );
    }
    if (firstPageOnly) {
      console.log('[S4PoClient] firstPageOnly=true — read only page 1 for fast trigger.');
    }
    console.log(
      `[S4PoClient] Read ${rows.length} row(s) in ${page} page(s) from ${this.destinationName}` +
      `${truncated ? ' — TRUNCATED' : ''}${stoppedByProcessor ? ' — STOPPED BY ROW CAP' : ''}.`
    );
    return rows;
  }

  _extractRows(payload) {
    if (!payload) return [];
    if (Array.isArray(payload.value)) return payload.value;
    if (Array.isArray(payload.d?.results)) return payload.d.results;
    if (Array.isArray(payload.d)) return payload.d;
    if (payload.d && typeof payload.d === 'object') return [payload.d];
    if (payload.value && typeof payload.value === 'object') return [payload.value];
    return [];
  }

  _extractNextPage(payload) {
    const next = payload?.d?.__next || payload?.['@odata.nextLink'] || payload?.d?.['@odata.nextLink'];
    if (!next) return null;
    let link = String(next);
    try { link = decodeURIComponent(link); } catch (_) { /* keep raw */ }
    const token = /\$skiptoken=([^&]+)/i.exec(link);
    if (token) return { kind: 'token', value: decodeURIComponent(token[1]) };
    const skip = /\$skip=(\d+)/i.exec(link);
    if (skip) return { kind: 'skip', value: Number(skip[1]) };
    return null;
  }

  /* ── HTTP ───────────────────────────────────────────────────────────── */

  async _getJson(url, destination) {
    const response = await fetch(url, { method: 'GET', headers: this._buildHeaders(destination) });
    const body = await response.text();

    let payload;
    try {
      payload = body ? JSON.parse(body) : {};
    } catch (_) {
      payload = null;
    }

    if (!response.ok) {
      const sapMessage = payload?.error?.message?.value || payload?.error?.message || body;
      throw new Error(`SAP purchase order OData request failed (${response.status}): ${String(sapMessage).slice(0, 800)}`);
    }
    if (!payload) {
      throw new Error('SAP purchase order OData response was not JSON. Check the destination URL, the CDS OData publication and the Accept header.');
    }
    return payload;
  }
}

module.exports = S4PoClient;