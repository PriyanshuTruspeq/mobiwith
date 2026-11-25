'use strict';

/**
 * S/4HANA Purchase Order OData client — Header / Line-Item Split Architecture.
 *
 * MEMORY & CRASH SAFETY (1.5 GB shared CF runtime):
 *   1. Discovery (discoverPurchaseOrderHeaders):
 *      Queries standard OData V4 API_PURCHASEORDER_2/PurchaseOrder (header-only,
 *      1 row per PO, ~150 bytes/PO) filtered by LastChangeDateTime, CompanyCode,
 *      PurchaseOrderType (auto-derived, excluding AUTO_APPROVE), and
 *      PurchasingProcessingStatus ('03' = In Release). Never pulls line items.
 *
 *   2. Single-PO Hydration (getPurchaseOrderDetail):
 *      Loads ONLY ONE PO at a time:
 *        a) Header + Supplier/Company/Workflow from YY1_PO_EMAIL strictly with
 *           $top=1 and explicit $select (~834 bytes — immune to YY1_PO_EMAIL's
 *           multi-item Cartesian explosion).
 *        b) Line items 1:1 from API_PURCHASEORDER_2/PurchaseOrder('<po>')/_PurchaseOrderItem
 *           with $expand=_PurchaseOrderScheduleLineTP,_PurOrdPricingElement (~1 KB/item).
 *        c) Remarks from API_PURCHASEORDER_2/PurchaseOrderNote (F01 / EN).
 *        d) Targeted tax-rate fallback ($top=1 on YY1_PO_EMAIL, cached per TaxCode)
 *           only when TaxCode is present and _PurOrdPricingElement has no tax row.
 *
 *   3. Lightweight Workflow Poll:
 *      - getProcessingStatusesBatch(poNumbers): 1 OData V4 call for up to 15 POs.
 *      - getWorkflowTaskCounts(purchaseOrder): YY1_PO_EMAIL with $top=1 (~350 bytes).
 *      Line items are NEVER loaded unless an approval transition actually occurs.
 *
 *   4. Every HTTP call enforces AbortSignal.timeout(HTTP_TIMEOUT_MS) so a slow
 *      S/4 call can never hang sockets or pile up promises.
 */

const { getDestination } = require('@sap-cloud-sdk/connectivity');
const Constants = require('../constants/PoConstants');

function normalizeList(value) {
  if (!value) return [];
  if (Array.isArray(value)) return value.map((v) => String(v ?? '').trim()).filter(Boolean);
  return String(value).split(',').map((v) => v.trim()).filter(Boolean);
}

function escapeOData(value) {
  return String(value ?? '').replace(/'/g, "''");
}

function toV4DateTimeOffset(date) {
  const d = date instanceof Date ? date : new Date(date);
  return d.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function toV2DateTime(date) {
  const d = date instanceof Date ? date : new Date(date);
  return d.toISOString().replace('Z', '').replace(/\.\d{3}$/, '');
}

function eqOrChain(field, values) {
  const list = normalizeList(values);
  if (!list.length) return '';
  if (list.length === 1) return `${field} eq '${escapeOData(list[0])}'`;
  return `(${list.map((v) => `${field} eq '${escapeOData(v)}'`).join(' or ')})`;
}

class S4PoClient {
  constructor({
    destinationName = Constants.S4_DESTINATION,
    entityPath = Constants.ENTITY_PATH,
    apiPath = Constants.PURCHASE_ORDER_API_PATH,
    notePath = Constants.PURCHASE_ORDER_NOTE_PATH,
    itemPath = Constants.ITEM_PATH,
    odataVersion = Constants.ODATA_VERSION,
    pageSize = Constants.PAGE_SIZE,
    maxPages = Constants.MAX_PAGES,
    timeoutMs = Constants.HTTP_TIMEOUT_MS
  } = {}) {
    this.destinationName = destinationName;
    this.entityPath = entityPath;
    this.apiPath = apiPath;
    this.notePath = notePath;
    this.itemPath = itemPath;
    this.odataVersion = String(odataVersion).toUpperCase() === 'V4' ? 'V4' : 'V2';
    this.pageSize = pageSize;
    this.maxPages = maxPages;
    this.timeoutMs = timeoutMs;
    this._expandClauseResolved = this.itemPath ? this.itemPath : null;
  }

  /* ── 1. Lightweight Header-Only Discovery (API_PURCHASEORDER_2) ──────── */

  /**
   * Discover PO headers only (1 row per PO, no line items) from standard
   * OData V4 API_PURCHASEORDER_2/PurchaseOrder.
   *
   * @param {object} args
   * @param {Date}   [args.fromDate]       LastChangeDateTime lower bound (inclusive)
   * @param {Date}   [args.toDate]         LastChangeDateTime upper bound (exclusive)
   * @param {string|string[]} [args.companyCodes]
   * @param {string|string[]} [args.documentTypes]
   * @param {string|string[]} [args.statuses]  default Constants.DISCOVERY_STATUS_VALUES ('03')
   * @param {string} [args.purchaseOrder]  single PO lookup
   * @returns {Promise<{headers:Array, maxLastChangeDateTime:string|null, pages:number, truncated:boolean}>}
   */
  async discoverPurchaseOrderHeaders({
    fromDate = null,
    toDate = null,
    companyCodes = [],
    documentTypes = [],
    statuses = Constants.DISCOVERY_STATUS_VALUES,
    purchaseOrder = ''
  } = {}) {
    const destination = await this._getDestination();
    const baseUrl = this._baseUrl(destination.url, this.apiPath);
    const selectFields = [
      'PurchaseOrder',
      'CompanyCode',
      'PurchaseOrderType',
      'CreationDate',
      Constants.LAST_CHANGE_FIELD,
      Constants.PROCESSING_STATUS_FIELD,
      'CreatedByUser',
      'DocumentCurrency',
      'Supplier',
      'PurchasingOrganization',
      'PurchasingGroup',
      'PaymentTerms'
    ].join(',');

    const conditions = [];
    if (purchaseOrder) {
      conditions.push(`PurchaseOrder eq '${escapeOData(purchaseOrder)}'`);
    } else {
      if (fromDate) {
        conditions.push(`${Constants.LAST_CHANGE_FIELD} ge ${toV4DateTimeOffset(fromDate)}`);
      }
      if (toDate) {
        conditions.push(`${Constants.LAST_CHANGE_FIELD} lt ${toV4DateTimeOffset(toDate)}`);
      }
      const ccFilter = eqOrChain('CompanyCode', companyCodes);
      if (ccFilter) conditions.push(ccFilter);

      const dtFilter = eqOrChain('PurchaseOrderType', documentTypes);
      if (dtFilter) conditions.push(dtFilter);

      const stFilter = eqOrChain(Constants.PROCESSING_STATUS_FIELD, statuses);
      if (stFilter) conditions.push(stFilter);
    }

    const firstUrl = new URL(baseUrl);
    firstUrl.searchParams.set('$select', selectFields);
    if (conditions.length) firstUrl.searchParams.set('$filter', conditions.join(' and '));
    firstUrl.searchParams.set('$orderby', `${Constants.LAST_CHANGE_FIELD} asc,PurchaseOrder asc`);
    firstUrl.searchParams.set('$top', String(this.pageSize));

    console.log(`[S4PoClient] Header discovery $filter: ${conditions.join(' and ') || '(none)'}`);

    const headers = [];
    const seen = new Set();
    let maxLastChangeDateTime = null;
    let nextUrl = firstUrl.toString();
    let pages = 0;
    let exhausted = false;

    while (nextUrl && pages < this.maxPages) {
      pages += 1;
      const payload = await this._getJson(nextUrl, destination);
      const pageRows = this._extractRows(payload);

      for (const row of pageRows) {
        const poNo = String(row?.PurchaseOrder || '').trim();
        if (!poNo || seen.has(poNo)) continue;
        seen.add(poNo);
        headers.push(row);

        const ts = row?.[Constants.LAST_CHANGE_FIELD];
        if (ts && (!maxLastChangeDateTime || String(ts) > maxLastChangeDateTime)) {
          maxLastChangeDateTime = String(ts);
        }
      }

      const rawNext = payload?.['@odata.nextLink'];
      if (rawNext) {
        nextUrl = this._resolveODataNextLink(rawNext, destination.url, this.apiPath);
        continue;
      }

      if (pageRows.length >= this.pageSize && !purchaseOrder) {
        const paged = new URL(firstUrl.toString());
        paged.searchParams.set('$skip', String(headers.length));
        nextUrl = paged.toString();
        continue;
      }

      exhausted = true;
      break;
    }

    const truncated = !exhausted && pages >= this.maxPages;
    console.log(
      `[S4PoClient] Header discovery read ${headers.length} PO header(s) in ${pages} page(s)` +
      `${truncated ? ' (TRUNCATED)' : ''}.`
    );
    return { headers, maxLastChangeDateTime, pages, truncated };
  }

  /* ── 2. Single-PO Header + Line-Item Hydration ──────────────────────── */

  /**
   * Load COMPLETE details for ONE purchase order using the Header / Line-Item
   * split (immune to YY1_PO_EMAIL's multi-item Cartesian row explosion).
   *
   *   1. Header + Supplier/Company/Workflow: YY1_PO_EMAIL ($top=1, explicit $select)
   *   2. Line items + Schedule lines + Pricing: API_PURCHASEORDER_2/_PurchaseOrderItem
   *   3. Remarks: API_PURCHASEORDER_2/PurchaseOrderNote
   *   4. Tax fallback ($top=1 on YY1_PO_EMAIL, cached per distinct TaxCode) only
   *      when an item carries a TaxCode and _PurOrdPricingElement has no tax row.
   *
   * @param {string} purchaseOrder
   * @returns {Promise<{header:object, items:Array, remarks:string}>}
   */
  async getPurchaseOrderDetail(purchaseOrder) {
    if (!purchaseOrder) throw new Error('getPurchaseOrderDetail requires a PO number');
    const destination = await this._getDestination();

    // 1. Header from YY1_PO_EMAIL strictly with $top=1 (~834 bytes),
    //    enriched/fallback from API_PURCHASEORDER_2 header if needed.
    const [yy1Header, apiHeader] = await Promise.all([
      this._getYy1HeaderTopOne(purchaseOrder, destination).catch((err) => {
        console.warn(`[S4PoClient] YY1_PO_EMAIL header read failed for PO ${purchaseOrder}: ${err.message}`);
        return null;
      }),
      this._getApiHeaderSingle(purchaseOrder, destination).catch((err) => {
        console.warn(`[S4PoClient] API_PURCHASEORDER_2 header read failed for PO ${purchaseOrder}: ${err.message}`);
        return null;
      })
    ]);

    if (!yy1Header && !apiHeader) {
      throw new Error(`Purchase order ${purchaseOrder} not found on ${this.destinationName}`);
    }

    // Merge: YY1 supplies SupplierName/CompanyCodeName/Regions/TaxNumbers/Workflow counts;
    // API_PURCHASEORDER_2 supplies authoritative PurchasingProcessingStatus & LastChangeDateTime.
    const header = {
      ...(apiHeader || {}),
      ...(yy1Header || {}),
      ...(apiHeader?.[Constants.PROCESSING_STATUS_FIELD]
        ? { [Constants.PROCESSING_STATUS_FIELD]: apiHeader[Constants.PROCESSING_STATUS_FIELD] }
        : {}),
      ...(apiHeader?.[Constants.LAST_CHANGE_FIELD]
        ? { [Constants.LAST_CHANGE_FIELD]: apiHeader[Constants.LAST_CHANGE_FIELD] }
        : {})
    };

    // 2. Clean 1:1 line items from API_PURCHASEORDER_2/_PurchaseOrderItem
    const rawItems = await this._getApiOrderItems(purchaseOrder, destination);

    // 3. Extract delivery dates & pricing taxes; use targeted $top=1 fallback
    //    ONLY for items with a TaxCode whose tax isn't in _PurOrdPricingElement.
    const taxRateByCode = new Map();
    const items = [];

    for (const rawItem of rawItems) {
      const scheduleLines = Array.isArray(rawItem?._PurchaseOrderScheduleLineTP)
        ? rawItem._PurchaseOrderScheduleLineTP
        : [];
      const firstDelivery = scheduleLines.find((s) => s?.ScheduleLineDeliveryDate)?.ScheduleLineDeliveryDate || '';

      const pricing = Array.isArray(rawItem?._PurOrdPricingElement)
        ? rawItem._PurOrdPricingElement
        : [];
      const taxInfo = this._extractItemTax(rawItem, pricing);

      let taxPercent = taxInfo.taxPercent;
      let taxAmount = taxInfo.taxAmount;

      const taxCode = String(rawItem?.TaxCode || '').trim();
      if (taxCode && taxPercent === null && taxAmount === 0) {
        if (!taxRateByCode.has(taxCode)) {
          const fallbackRate = await this._getYy1ItemTaxFallback(
            purchaseOrder,
            rawItem.PurchaseOrderItem,
            destination
          );
          taxRateByCode.set(taxCode, fallbackRate);
        }
        const rate = taxRateByCode.get(taxCode);
        if (rate !== null && rate !== undefined) {
          taxPercent = rate;
        }
      }

      const netAmount = Number(rawItem?.NetAmount || 0);
      if (taxAmount === 0 && taxPercent !== null && taxPercent > 0 && netAmount > 0) {
        taxAmount = Math.round(((netAmount * taxPercent) / 100 + Number.EPSILON) * 100) / 100;
      }

      items.push({
        PurchaseOrder: rawItem.PurchaseOrder || purchaseOrder,
        PurchaseOrderItem: rawItem.PurchaseOrderItem,
        Material: rawItem.Material || '',
        PurchaseOrderItemText: rawItem.PurchaseOrderItemText || '',
        Plant: rawItem.Plant || '',
        OrderQuantity: rawItem.OrderQuantity,
        PurchaseOrderQuantityUnit: rawItem.PurchaseOrderQuantityUnit || '',
        NetPriceAmount: rawItem.NetPriceAmount,
        PriceUnit: rawItem.NetPriceQuantity || 1,
        NetAmount: rawItem.NetAmount,
        TaxCode: taxCode,
        ScheduleLineDeliveryDate: firstDelivery,
        ...(taxPercent !== null ? { ConditionRateRatio: taxPercent } : {}),
        ...(taxAmount > 0 ? { TaxAmount: taxAmount } : {})
      });
    }

    // 4. Header Remarks (F01 / EN)
    let remarks = '';
    try {
      remarks = await this.getPurchaseOrderRemarks(purchaseOrder, destination);
    } catch (error) {
      console.warn(`[S4PoClient] Remarks read failed for PO ${purchaseOrder}: ${error.message}`);
    }

    return { header, items, remarks };
  }

  /* ── 3. Lightweight Workflow Polling Queries ────────────────────────── */

  /**
   * Read authoritative PurchasingProcessingStatus for a batch of POs in ONE
   * OData V4 call (~150 bytes per PO, no line items).
   *
   * @param {string[]} poNumbers
   * @returns {Promise<Map<string, object>>} Map<poNumber, headerRow>
   */
  async getProcessingStatusesBatch(poNumbers = []) {
    const unique = [...new Set(normalizeList(poNumbers))];
    const map = new Map();
    if (!unique.length) return map;

    const destination = await this._getDestination();
    const baseUrl = this._baseUrl(destination.url, this.apiPath);
    const selectFields = [
      'PurchaseOrder',
      'CompanyCode',
      'PurchaseOrderType',
      Constants.PROCESSING_STATUS_FIELD,
      Constants.LAST_CHANGE_FIELD
    ].join(',');

    // Chunk at 15 POs per URL to stay well under URL length limits.
    const chunkSize = 15;
    for (let i = 0; i < unique.length; i += chunkSize) {
      const chunk = unique.slice(i, i + chunkSize);
      const url = new URL(baseUrl);
      url.searchParams.set('$select', selectFields);
      url.searchParams.set('$filter', eqOrChain('PurchaseOrder', chunk));
      url.searchParams.set('$top', String(chunk.length));

      try {
        const payload = await this._getJson(url.toString(), destination);
        for (const row of this._extractRows(payload)) {
          const poNo = String(row?.PurchaseOrder || '').trim();
          if (poNo) map.set(poNo, row);
        }
      } catch (error) {
        console.warn(`[S4PoClient] Batch status read failed for ${chunk.length} PO(s): ${error.message}`);
      }
    }
    return map;
  }

  /**
   * Read ONLY workflow dialog task counts for ONE PO from YY1_PO_EMAIL
   * strictly with $top=1 (~350 bytes — never loads line items).
   *
   * @param {string} purchaseOrder
   * @returns {Promise<object|null>}
   */
  async getWorkflowTaskCounts(purchaseOrder) {
    if (!purchaseOrder) return null;
    const destination = await this._getDestination();
    const url = new URL(this._baseUrl(destination.url, this.entityPath));
    url.searchParams.set('$format', 'json');
    url.searchParams.set('$select', Constants.YY1_WORKFLOW_SELECT_FIELDS);
    url.searchParams.set('$filter', `PurchaseOrder eq '${escapeOData(purchaseOrder)}'`);
    url.searchParams.set('$top', '1');

    const payload = await this._getJson(url.toString(), destination);
    const rows = this._extractRows(payload);
    return rows[0] || null;
  }

  /**
   * Read authoritative S/4 processing status for one PO.
   */
  async getPurchaseOrderProcessingStatus(purchaseOrder) {
    if (!purchaseOrder) throw new Error('getPurchaseOrderProcessingStatus requires a PO number');
    const batch = await this.getProcessingStatusesBatch([purchaseOrder]);
    const row = batch.get(String(purchaseOrder).trim());
    return row?.[Constants.PROCESSING_STATUS_FIELD]
      ?? row?.PurchasingProcessingStatus
      ?? '';
  }

  /**
   * Read the configured header Remarks text from API_PURCHASEORDER_2.
   */
  async getPurchaseOrderRemarks(purchaseOrder, existingDestination = null) {
    if (!purchaseOrder) return '';
    const destination = existingDestination || await this._getDestination();
    const url = new URL(this._baseUrl(destination.url, this.notePath));
    const po = escapeOData(purchaseOrder);
    const textType = escapeOData(Constants.PURCHASE_ORDER_NOTE_TEXT_TYPE);
    const language = escapeOData(Constants.PURCHASE_ORDER_NOTE_LANGUAGE);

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

    return row ? String(row.PlainLongText).trim() : '';
  }

  /* ── Backward-compatible single-PO / legacy helpers ─────────────────── */

  /**
   * Legacy compatibility: returns { rows, range, degraded, truncated }.
   * For single-PO calls, safely delegates to the header/item split so callers
   * can never trigger YY1_PO_EMAIL's multi-item Cartesian explosion.
   */
  async getPurchaseOrders({ fromDate, toDate, purchaseOrder = '', companyCode = '', documentType = '' } = {}) {
    if (purchaseOrder) {
      const detail = await this.getPurchaseOrderDetail(purchaseOrder);
      const merged = {
        ...detail.header,
        ...(detail.remarks ? { HeaderText: detail.remarks } : {}),
        to_Item: { results: detail.items }
      };
      return { rows: [merged], range: null, degraded: false, truncated: false };
    }

    const discovered = await this.discoverPurchaseOrderHeaders({
      fromDate,
      toDate,
      companyCodes: companyCode,
      documentTypes: documentType
    });
    return {
      rows: discovered.headers,
      range: { fromDate, toDate },
      degraded: false,
      truncated: discovered.truncated
    };
  }

  async getPurchaseOrder(purchaseOrder) {
    const res = await this.getPurchaseOrders({ purchaseOrder });
    if (!res.rows.length) {
      throw new Error(`Purchase order ${purchaseOrder} not found on ${this.destinationName}`);
    }
    return res.rows[0];
  }

  /* ── Private S/4 helpers ────────────────────────────────────────────── */

  async _getYy1HeaderTopOne(purchaseOrder, destination) {
    const url = new URL(this._baseUrl(destination.url, this.entityPath));
    url.searchParams.set('$format', 'json');
    url.searchParams.set('$select', Constants.YY1_HEADER_SELECT_FIELDS);
    url.searchParams.set('$filter', `PurchaseOrder eq '${escapeOData(purchaseOrder)}'`);
    url.searchParams.set('$top', '1');
    const payload = await this._getJson(url.toString(), destination);
    return this._extractRows(payload)[0] || null;
  }

  async _getApiHeaderSingle(purchaseOrder, destination) {
    const base = this._baseUrl(destination.url, this.apiPath);
    const url = new URL(`${base}('${encodeURIComponent(String(purchaseOrder))}')`);
    url.searchParams.set('$select', [
      'PurchaseOrder',
      'CompanyCode',
      'PurchaseOrderType',
      'CreationDate',
      Constants.LAST_CHANGE_FIELD,
      Constants.PROCESSING_STATUS_FIELD,
      'CreatedByUser',
      'Supplier',
      'DocumentCurrency',
      'PaymentTerms',
      'PurchasingOrganization',
      'PurchasingGroup'
    ].join(','));
    const payload = await this._getJson(url.toString(), destination);
    return payload && typeof payload === 'object' && payload.PurchaseOrder ? payload : null;
  }

  async _getApiOrderItems(purchaseOrder, destination) {
    const base = this._baseUrl(destination.url, this.apiPath);
    const firstUrl = new URL(`${base}('${encodeURIComponent(String(purchaseOrder))}')/_PurchaseOrderItem`);
    firstUrl.searchParams.set('$select', [
      'PurchaseOrder',
      'PurchaseOrderItem',
      'PurchaseOrderItemText',
      'Material',
      'OrderQuantity',
      'PurchaseOrderQuantityUnit',
      'NetPriceAmount',
      'NetPriceQuantity',
      'NetAmount',
      'TaxCode',
      'Plant'
    ].join(','));
    firstUrl.searchParams.set(
      '$expand',
      '_PurchaseOrderScheduleLineTP($select=ScheduleLineDeliveryDate),' +
      '_PurOrdPricingElement($select=ConditionType,ConditionRateRatio,ConditionRateAmount,ConditionAmount,ConditionClass,ConditionCategory,ConditionIsForStatistics,ConditionInactiveReason)'
    );

    const items = [];
    let nextUrl = firstUrl.toString();
    let pages = 0;

    while (nextUrl && pages < 20) {
      pages += 1;
      const payload = await this._getJson(nextUrl, destination);
      const rows = this._extractRows(payload);
      items.push(...rows);
      const rawNext = payload?.['@odata.nextLink'];
      nextUrl = rawNext ? this._resolveODataNextLink(rawNext, destination.url, this.apiPath) : '';
    }
    return items;
  }

  /**
   * Resolve OData V4 @odata.nextLink relative to the OData service root
   * (e.g. .../api_purchaseorder_2/srvd_a2x/sap/purchaseorder/0001/).
   *
   * SAP OData V4 emits nested navigation nextLinks like
   *   PurchaseOrder('4500000157')/_PurchaseOrderItem?...&$skiptoken=100
   * relative to the service root, NOT the nested URL. Resolving against the
   * nested URL doubles PurchaseOrder('...') and fails with HTTP 400.
   */
  _resolveODataNextLink(rawNext, destinationUrl, entityPath = this.apiPath) {
    if (!rawNext) return '';
    const link = String(rawNext).trim();
    if (!link) return '';
    if (/^https?:\/\//i.test(link)) return link;
    const entityUrl = this._baseUrl(destinationUrl, entityPath);
    const serviceRoot = entityUrl.replace(/\/[^/]+$/, '/');
    return new URL(link, serviceRoot).toString();
  }

  /**
   * Extract authoritative SAP tax amount and percentage from _PurOrdPricingElement.
   * Handles single tax conditions (e.g. TTX1) and split GST components (CGST+SGST).
   */
  _extractItemTax(rawItem, pricingElements = []) {
    const activeTaxRows = (pricingElements || []).filter((el) => {
      if (!el) return false;
      const cls = String(el.ConditionClass || '').trim().toUpperCase();
      const cat = String(el.ConditionCategory || '').trim().toUpperCase();
      const isStat = el.ConditionIsForStatistics === true || el.ConditionIsForStatistics === 'X';
      const inactive = String(el.ConditionInactiveReason || '').trim();
      return (cls === 'D' || cat === 'D') && !isStat && !inactive;
    });

    if (!activeTaxRows.length) {
      return { taxPercent: null, taxAmount: 0 };
    }

    let taxAmount = 0;
    let rateSum = 0;
    let hasRate = false;

    for (const row of activeTaxRows) {
      const amt = Number(row.ConditionAmount);
      if (Number.isFinite(amt)) taxAmount += amt;

      const ratio = Number(row.ConditionRateRatio);
      const rateAmt = Number(row.ConditionRateAmount);
      if (Number.isFinite(ratio) && ratio > 0) {
        rateSum += ratio;
        hasRate = true;
      } else if (Number.isFinite(rateAmt) && rateAmt > 0) {
        rateSum += rateAmt;
        hasRate = true;
      }
    }

    taxAmount = Math.round((taxAmount + Number.EPSILON) * 100) / 100;
    const netAmount = Number(rawItem?.NetAmount || 0);
    let taxPercent = hasRate ? rateSum : null;
    if (taxPercent === null && netAmount > 0 && taxAmount > 0) {
      taxPercent = Math.round((((taxAmount / netAmount) * 100) + Number.EPSILON) * 1000) / 1000;
    }
    return { taxPercent, taxAmount };
  }

  /**
   * Targeted $top=1 fallback on YY1_PO_EMAIL (~350 bytes) for tax procedures
   * that do not materialize a ConditionClass='D' row in _PurOrdPricingElement.
   */
  async _getYy1ItemTaxFallback(purchaseOrder, itemNumber, destination) {
    try {
      const paddedItem = /^\d+$/.test(String(itemNumber || '').trim())
        ? String(itemNumber).trim().padStart(5, '0')
        : String(itemNumber || '').trim();
      const url = new URL(this._baseUrl(destination.url, this.entityPath));
      url.searchParams.set('$format', 'json');
      url.searchParams.set('$select', 'ConditionRateRatio,Tax_amount');
      url.searchParams.set(
        '$filter',
        `PurchaseOrder eq '${escapeOData(purchaseOrder)}' and PurchaseOrderItem eq '${escapeOData(paddedItem)}'`
      );
      url.searchParams.set('$top', '1');
      const payload = await this._getJson(url.toString(), destination);
      const row = this._extractRows(payload)[0];
      if (!row) return null;
      const parsed = Number(row.ConditionRateRatio);
      return Number.isFinite(parsed) ? parsed : null;
    } catch (error) {
      console.warn(`[S4PoClient] Tax fallback lookup skipped for PO ${purchaseOrder}/${itemNumber}: ${error.message}`);
      return null;
    }
  }

  /* ── Destination, auth & HTTP ───────────────────────────────────────── */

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

  _baseUrl(destinationUrl, path = this.entityPath) {
    const base = new URL(`${String(destinationUrl).replace(/\/+$/, '')}/`);
    return new URL(String(path).replace(/^\/+/, ''), base).toString().replace(/\/$/, '');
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

  async _getJson(url, destination) {
    const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(this.timeoutMs)
      : undefined;

    const response = await fetch(url, {
      method: 'GET',
      headers: this._buildHeaders(destination),
      signal
    });
    const body = await response.text();

    let payload;
    try {
      payload = body ? JSON.parse(body) : {};
    } catch (_) {
      payload = null;
    }

    if (!response.ok) {
      const sapMessage = payload?.error?.message?.value || payload?.error?.message || body;
      throw new Error(`SAP purchase order OData request failed (${response.status}): ${String(sapMessage).slice(0, 600)}`);
    }
    if (!payload) {
      throw new Error('SAP purchase order OData response was not JSON.');
    }
    return payload;
  }
}

S4PoClient._toV4DateTimeOffset = toV4DateTimeOffset;
S4PoClient._toV2DateTime = toV2DateTime;
S4PoClient._eqOrChain = eqOrChain;

module.exports = S4PoClient;
