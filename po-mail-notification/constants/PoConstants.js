'use strict';

/**
 * PO mail notification — configuration.
 *
 * Nothing is hardcoded: every value can be overridden by an environment
 * variable, so the same code runs on DEV / QAS / PROD destinations without a
 * code change.
 */

const path = require('path');

module.exports = Object.freeze({

  /* ── Destinations ───────────────────────────────────────────────────── */

  /** MAIL destination that carries SMTP creds + the mail.po.approval.rule.* JSON. */
  SMTP_DESTINATION: process.env.PO_MAIL_SMTP_DESTINATION || 'SMTP_MOBI_PO_DEV',

  /** S/4HANA destination used to read POs over OData. */
  S4_DESTINATION: process.env.PO_MAIL_S4_DESTINATION || 'S4HANA_MOBI',

  /* ── S/4HANA OData endpoints ────────────────────────────────────────── */

  /**
   * Custom PO CDS view (OData V2).
   * IMPORTANT: Always queried with $top=1 and explicit $select for a single PO
   * (header/supplier/company/workflow fields only) to avoid the multi-item
   * Cartesian row explosion on YY1_PO_EMAIL.
   */
  ENTITY_PATH: process.env.PO_MAIL_ENTITY_PATH || '/sap/opu/odata/sap/YY1_PO_EMAIL_CDS/YY1_PO_EMAIL',

  /** Standard S/4 OData V4 PO header endpoint (1 row per PO, has LastChangeDateTime & Status). */
  PURCHASE_ORDER_API_PATH: process.env.PO_MAIL_API_PATH ||
    '/sap/opu/odata4/sap/api_purchaseorder_2/srvd_a2x/sap/purchaseorder/0001/PurchaseOrder',

  /** S/4HANA OData V4 endpoint returning PO header notes (Remarks). */
  PURCHASE_ORDER_NOTE_PATH: process.env.PO_MAIL_NOTE_PATH ||
    '/sap/opu/odata4/sap/api_purchaseorder_2/srvd_a2x/sap/purchaseorder/0001/PurchaseOrderNote',

  /** Header-text ID and language identifying the Remarks note row. */
  PURCHASE_ORDER_NOTE_TEXT_TYPE: process.env.PO_MAIL_NOTE_TEXT_TYPE || 'F01',
  PURCHASE_ORDER_NOTE_LANGUAGE: process.env.PO_MAIL_NOTE_LANGUAGE || 'EN',

  /** Explicit header+workflow projection on YY1_PO_EMAIL (used strictly with $top=1). */
  YY1_HEADER_SELECT_FIELDS: process.env.PO_MAIL_YY1_HEADER_SELECT || [
    'PurchaseOrder',
    'Supplier',
    'SupplierName',
    'TaxNumber3',
    'TaxNumber1',
    'CreationDate',
    'CreatedByUser',
    'PaymentTerms',
    'PurchasingGroup',
    'PurchasingOrganization',
    'CompanyCode',
    'PurchaseOrderType',
    'DocumentCurrency',
    'CompanyCodeName',
    'Region',
    'Country',
    'Region_1',
    'Country_1',
    'NmbrOfCmpltdWrkflwDialogTasks',
    'NmbrOfActiveWrkflwDialogTasks'
  ].join(','),

  /** Minimal workflow-only projection on YY1_PO_EMAIL (used strictly with $top=1). */
  YY1_WORKFLOW_SELECT_FIELDS: process.env.PO_MAIL_YY1_WORKFLOW_SELECT || [
    'PurchaseOrder',
    'CompanyCode',
    'PurchaseOrderType',
    'NmbrOfCmpltdWrkflwDialogTasks',
    'NmbrOfActiveWrkflwDialogTasks'
  ].join(','),

  /**
   * Item navigation for legacy $expand calls. Empty = AUTO.
   */
  ITEM_PATH: process.env.PO_MAIL_ITEM_PATH || '',

  /** OData version for the custom YY1 view ('V2' | 'V4'). */
  ODATA_VERSION: process.env.PO_MAIL_ODATA_VERSION || 'V2',

  /** Header creation-date property (legacy / fallback). */
  CREATED_ON_FIELD: process.env.PO_MAIL_CREATED_ON_FIELD || 'CreationDate',

  /** Header change-timestamp property on API_PURCHASEORDER_2 for delta discovery. */
  LAST_CHANGE_FIELD: process.env.PO_MAIL_LAST_CHANGE_FIELD || 'LastChangeDateTime',

  /** Property carrying the PO number on item rows. */
  ITEM_PO_KEY_FIELD: process.env.PO_MAIL_ITEM_PO_KEY_FIELD || 'PurchaseOrder',

  /** Creator email property exposed by the configured PO CDS view. */
  CREATOR_EMAIL_FIELD: process.env.PO_MAIL_CREATOR_EMAIL_FIELD || 'CreatedByUserEmail',

  /** S/4 PO processing-status semantics (03 = In Release, 05 = Approved, 08 = Rejected). */
  PROCESSING_STATUS_FIELD: process.env.PO_MAIL_PROCESSING_STATUS_FIELD || 'PurchasingProcessingStatus',
  DISCOVERY_STATUS_VALUES: (process.env.PO_MAIL_DISCOVERY_STATUS_VALUES || '03')
    .split(',').map((value) => value.trim().toUpperCase()).filter(Boolean),
  REJECTED_STATUS_VALUES: (process.env.PO_MAIL_REJECTED_STATUS_VALUES || '08,REJECTED,REJECT')
    .split(',').map((value) => value.trim().toUpperCase()).filter(Boolean),
  ACTIVE_WORKFLOW_STATUS_VALUES: (process.env.PO_MAIL_ACTIVE_WORKFLOW_STATUS_VALUES || '03,IN RELEASE,IN_RELEASE,IN APPROVAL,IN_APPROVAL')
    .split(',').map((value) => value.trim().toUpperCase()).filter(Boolean),
  FINAL_APPROVED_STATUS_VALUES: (process.env.PO_MAIL_FINAL_APPROVED_STATUS_VALUES || '05,APPROVED,RELEASE COMPLETED,RELEASE_COMPLETED,COMPLETED')
    .split(',').map((value) => value.trim().toUpperCase()).filter(Boolean),

  /* ── Pagination, timeouts & safety caps ─────────────────────────────── */

  /** Header rows per OData page during lightweight discovery. */
  PAGE_SIZE: Number(process.env.PO_MAIL_PAGE_SIZE || 100),

  /** Safety ceiling for discovery pagination (50 pages × 100 headers = 5,000 PO headers). */
  MAX_PAGES: Number(process.env.PO_MAIL_MAX_PAGES || 50),

  /** Hard HTTP timeout (ms) for every S/4 OData request. */
  HTTP_TIMEOUT_MS: Number(process.env.PO_MAIL_HTTP_TIMEOUT_MS || 30000),

  /** Safety overlap (minutes) subtracted from the persisted LastChangeDateTime cursor. */
  DISCOVERY_OVERLAP_MIN: Number(process.env.PO_MAIL_DISCOVERY_OVERLAP_MIN || 10),

  /** Read window mode ('rolling' | 'today'). */
  MAIL_WINDOW_MODE: String(process.env.PO_MAIL_WINDOW || 'rolling').trim().toLowerCase(),

  /** Fallback lookback window (days) only used on very first run before a cursor exists. */
  DEFAULT_LOOKBACK_DAYS: Number(process.env.PO_MAIL_LOOKBACK_DAYS || 1),

  /** Max POs hydrated & mailed per 1-minute scan tick (20/min → 100 DMC POs in ~5 min). */
  MAX_PO_PER_RUN: Number(process.env.PO_MAIL_MAX_PO_PER_RUN || 20),

  /** Max ACTIVE POs polled per workflow poll tick (round-robin via LAST_POLLED_AT). */
  MAX_POLL_PER_RUN: Number(process.env.PO_MAIL_MAX_POLL_PER_RUN || 15),

  /** Max retry attempts for transient mail/S4 errors before leaving a PO as FAILED. */
  MAX_RETRY_COUNT: Number(process.env.PO_MAIL_MAX_RETRY_COUNT || 5),

  /** Max PO entries returned in the OData action response array (keeps HTTP payload small). */
  MAX_RESULT_ENTRIES: Number(process.env.PO_MAIL_MAX_RESULT_ENTRIES || 100),

  /** Memory circuit breaker (MB heapUsed): pause PO ticks if shared srv heap is high. */
  HEAP_GUARD_MB: Number(process.env.PO_MAIL_HEAP_GUARD_MB || 750),

  /* ── Approval routing ───────────────────────────────────────────────── */

  RULE_PREFIX: 'mail.po.approval.rule.',
  SCHEMA_VERSION_KEY: 'mail.po.approval.routing.schemaVersion',
  AMBIGUOUS_KEY: 'mail.po.approval.routing.onAmbiguousMatch',
  TRIGGER_APPROVAL_LEVEL: Number(process.env.PO_MAIL_APPROVAL_LEVEL || 1),
  AUTO_APPROVE_ACTION: 'AUTO_APPROVE',

  /* ── Mail & Office 365 SMTP pacing ──────────────────────────────────── */

  MAIL_FROM_NAME: process.env.PO_MAIL_FROM_NAME || 'MOBI Purchase Order',
  SUBJECT_PREFIX: process.env.PO_MAIL_SUBJECT_PREFIX || '',

  /** Pooled SMTP rate limit (messages per 60s; Office 365 cap is 30/min). */
  SMTP_RATE_LIMIT: Number(process.env.PO_MAIL_SMTP_RATE_LIMIT || 24),
  SMTP_MAX_CONNECTIONS: Number(process.env.PO_MAIL_SMTP_MAX_CONNECTIONS || 1),

  S4_LAUNCHPAD_URL: String(process.env.PO_S4_LAUNCHPAD_URL ||
    'https://my436974.s4hana.cloud.sap/ui#Shell-home').trim(),

  LOGO_DIR: process.env.PO_MAIL_LOGO_DIR || path.resolve(__dirname, '..', 'resources'),
  LOGO_FILE_BASENAME: process.env.PO_MAIL_LOGO_FILE || 'mobi-logo',
  LOGO_SUPPORTED_EXTENSIONS: Object.freeze(['.png', '.jpg', '.jpeg']),
  LOGO_CID: 'mobiLogo',
  LOGO_WIDTH_PX: Number(process.env.PO_MAIL_LOGO_WIDTH || 160),

  /* ── In-app auto scheduler (runtime) ────────────────────────────────── */

  AUTO_RUN_ENABLED: process.env.PO_MAIL_AUTO_RUN === 'true',
  AUTO_RUN_INTERVAL_MIN: Number(process.env.PO_MAIL_AUTO_INTERVAL_MIN || 1),
  POLL_RUN_INTERVAL_MIN: Number(process.env.PO_MAIL_POLL_INTERVAL_MIN || 1),
  AUTO_RUN_STARTUP_DELAY_SEC: Number(process.env.PO_MAIL_AUTO_STARTUP_DELAY_SEC || 30),
  AUTO_RUN_DRY_RUN: process.env.PO_MAIL_AUTO_DRY_RUN === 'true',

  /* ── Legacy CAP decision settings (retained for compatibility) ──────── */

  PUBLIC_URL: (process.env.PO_MAIL_PUBLIC_URL || 'http://localhost:4004').replace(/\/$/, ''),
  DECISION_ROUTE: '/po-mail/decision',
  ACTIONABLE_ORIGINATOR: process.env.PO_MAIL_ACTIONABLE_ORIGINATOR || '',
  ACTIONABLE_AUDIENCE: process.env.PO_MAIL_ACTIONABLE_AUDIENCE || '',
  ACTIONABLE_SENDER: process.env.PO_MAIL_ACTIONABLE_SENDER || '',
  ACTION_ROUTE: '/po-mail/decision/action',
  DECISION_TOKEN_SECRET: process.env.PO_MAIL_TOKEN_SECRET || '',
  DECISION_TOKEN_HOURS: Number(process.env.PO_MAIL_TOKEN_HOURS || 24),

  /* ── Persistence entities (HANA) ────────────────────────────────────── */

  S4_WORKFLOW_ENTITY: process.env.PO_MAIL_S4_WORKFLOW_ENTITY || 'mobi.db.MOBI_DB_PO_S4_WORKFLOW',
  APPROVAL_ENTITY: process.env.PO_MAIL_APPROVAL_ENTITY || 'mobi.db.MOBI_DB_PO_MAIL_APPROVAL',
  LOG_ENTITY: process.env.PO_MAIL_LOG_ENTITY || 'mobi.db.MOBI_DB_PO_MAIL_LOG',
  SYNC_STATE_ENTITY: process.env.PO_MAIL_SYNC_STATE_ENTITY || 'mobi.db.MOBI_DB_PO_SYNC_STATE',
  DISCOVERY_CURSOR_KEY: 'PO_DISCOVERY_CURSOR',

  SYSTEM_USER: process.env.PO_MAIL_SYSTEM_USER || 'SYSTEM_PO_MAIL_NOTIFICATION',
  TIME_ZONE: process.env.PO_MAIL_TIME_ZONE || 'Asia/Calcutta'
});