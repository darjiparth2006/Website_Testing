import type {
  CrawlerCoverageSummary,
  ReportDocumentModel,
  ReportRecommendation,
  ReportSection,
  ReportTable,
} from '../types/qa';

export const MAX_REPORT_CONTENT_JSON_BYTES = 680_000;

const VALID_PRIORITIES = new Set<ReportRecommendation['priority']>([
  'Immediate',
  'High',
  'Medium',
  'Low',
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Detects Firebase SDK sentinels (FieldValue like serverTimestamp(), Timestamp, etc.)
 * without requiring a runtime import of firebase/firestore.
 */
export function isFirestoreSentinelOrTimestamp(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false;
  const obj = value as Record<string, unknown>;
  if (typeof obj.toMillis === 'function' && typeof obj.seconds === 'number') {
    return true;
  }
  if ('_methodName' in obj && typeof obj._methodName === 'string') {
    return true;
  }
  const ctorName = value.constructor?.name;
  return ctorName === 'FieldValue' || ctorName === 'Timestamp' || ctorName === 'ServerTimestampFieldValue';
}

/**
 * Recursively asserts that no nested arrays (Array containing Array) or invalid
 * primitive values (NaN, Infinity, undefined, functions, symbols) exist in a
 * payload before passing it to Firestore setDoc/updateDoc.
 */
export function assertNoNestedArrays(
  value: unknown,
  path = 'root',
  insideArray = false,
): void {
  if (value === null) return;

  if (value === undefined) {
    throw new Error(`Unsupported undefined value detected at Firestore path "${path}".`);
  }

  const t = typeof value;
  if (t === 'string' || t === 'boolean') return;
  if (t === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error(`Unsupported non-finite number detected at Firestore path "${path}".`);
    }
    return;
  }
  if (t !== 'object') {
    throw new Error(`Unsupported value type "${t}" detected at Firestore path "${path}".`);
  }

  if (value instanceof Date || isFirestoreSentinelOrTimestamp(value)) {
    return;
  }

  if (Array.isArray(value)) {
    if (insideArray) {
      throw new Error(
        `Nested arrays are not supported by Firestore (found at "${path}").`,
      );
    }
    for (let i = 0; i < value.length; i += 1) {
      assertNoNestedArrays(value[i], `${path}[${i}]`, true);
    }
    return;
  }

  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    assertNoNestedArrays(v, `${path}.${k}`, false);
  }
}

function sanitizeValueForFirestore(value: unknown, path: string, insideArray: boolean): unknown {
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol') {
    return undefined;
  }
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error(`Invalid non-finite number at "${path}" for Firestore write.`);
    }
    return value;
  }
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      throw new Error(`Invalid Date at "${path}" for Firestore write.`);
    }
    return value;
  }
  if (isFirestoreSentinelOrTimestamp(value)) {
    return value;
  }

  if (Array.isArray(value)) {
    if (insideArray) {
      throw new Error(
        `Firestore serialization error: nested array found at "${path}". Serialize structured tables as contentJson instead.`,
      );
    }
    const cleanedList: unknown[] = [];
    for (let i = 0; i < value.length; i += 1) {
      const cleanedItem = sanitizeValueForFirestore(value[i], `${path}[${i}]`, true);
      if (cleanedItem !== undefined) {
        cleanedList.push(cleanedItem);
      }
    }
    return cleanedList;
  }

  if (!isPlainRecord(value)) {
    // Convert plain-like objects safely to key-value maps
    const entries = Object.entries(value as Record<string, unknown>);
    const out: Record<string, unknown> = {};
    for (const [k, v] of entries) {
      const cleaned = sanitizeValueForFirestore(v, `${path}.${k}`, false);
      if (cleaned !== undefined) {
        out[k] = cleaned;
      }
    }
    return out;
  }

  const cleanedObj: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    const cleaned = sanitizeValueForFirestore(v, `${path}.${k}`, false);
    if (cleaned !== undefined) {
      cleanedObj[k] = cleaned;
    }
  }
  return cleanedObj;
}

/**
 * Cleans an object graph for safe Firestore persistence:
 * - Strips undefined properties and undefined array elements
 * - Preserves Firestore FieldValue sentinels (e.g. serverTimestamp()) and Timestamps
 * - Rejects NaN, Infinity, invalid Dates, and nested arrays with explicit field paths
 */
export function sanitizeForFirestore<T extends Record<string, unknown>>(
  payload: T,
  rootName = 'document',
): Record<string, unknown> {
  const sanitized = sanitizeValueForFirestore(payload, rootName, false) as Record<string, unknown>;
  assertNoNestedArrays(sanitized, rootName);
  return sanitized;
}

function toSafeText(value: unknown, maxLen: number, fallback = ''): string {
  if (value === undefined || value === null) return fallback;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? fallback : value.toISOString().slice(0, maxLen);
  }
  return String(value).slice(0, maxLen);
}

function normalizeTableRow(row: unknown): string[] {
  if (Array.isArray(row)) {
    return row.slice(0, 12).map((cell) => toSafeText(cell, 500));
  }
  if (isPlainRecord(row) && Array.isArray(row.cells)) {
    return row.cells.slice(0, 12).map((cell) => toSafeText(cell, 500));
  }
  return [];
}

function normalizeCustomTables(rawTables: unknown): ReportTable[] {
  if (!Array.isArray(rawTables)) return [];
  const normalized: ReportTable[] = [];

  for (let i = 0; i < Math.min(rawTables.length, 20); i += 1) {
    const item = rawTables[i];
    if (!isPlainRecord(item)) continue;

    const columns = Array.isArray(item.columns)
      ? item.columns.slice(0, 12).map((c) => toSafeText(c, 120, 'Column'))
      : [];
    if (columns.length === 0) continue;

    const rows = Array.isArray(item.rows)
      ? item.rows.slice(0, 100).map((r) => {
          const cells = normalizeTableRow(r);
          // Pad or trim each row so column count always matches cleanly in PDF/DOCX renderers
          const aligned = columns.map((_, colIdx) => cells[colIdx] ?? '');
          return aligned;
        })
      : [];

    normalized.push({
      id: toSafeText(item.id, 80, `tbl_${i + 1}`) || `tbl_${i + 1}`,
      title: toSafeText(item.title, 200, `Table ${i + 1}`) || `Table ${i + 1}`,
      columns,
      rows,
    });
  }

  return normalized;
}

function normalizeSections(rawSections: unknown): ReportSection[] {
  if (!Array.isArray(rawSections)) return [];
  const normalized: ReportSection[] = [];

  for (let i = 0; i < Math.min(rawSections.length, 30); i += 1) {
    const sec = rawSections[i];
    if (!isPlainRecord(sec)) continue;
    const heading = toSafeText(sec.heading, 240).trim();
    const body = toSafeText(sec.body, 12000).trim();
    if (!heading && !body) continue;

    const entry: ReportSection = {
      id: toSafeText(sec.id, 80, `sec_${i + 1}`) || `sec_${i + 1}`,
      heading: heading || `Section ${i + 1}`,
      body: body || 'No additional observations recorded.',
    };
    if (typeof sec.includeInExecutive === 'boolean') {
      entry.includeInExecutive = sec.includeInExecutive;
    }
    normalized.push(entry);
  }

  return normalized;
}

function normalizeRecommendations(rawRecs: unknown): ReportRecommendation[] {
  if (!Array.isArray(rawRecs)) return [];
  const normalized: ReportRecommendation[] = [];

  for (let i = 0; i < Math.min(rawRecs.length, 40); i += 1) {
    const rec = rawRecs[i];
    if (!isPlainRecord(rec)) continue;
    const rawPriority = toSafeText(rec.priority, 20) as ReportRecommendation['priority'];
    const priority: ReportRecommendation['priority'] = VALID_PRIORITIES.has(rawPriority)
      ? rawPriority
      : 'Medium';
    const title = toSafeText(rec.title, 240).trim();
    const detail = toSafeText(rec.detail, 2000).trim();
    if (!title && !detail) continue;

    normalized.push({
      priority,
      title: title || 'Recommendation',
      detail: detail || title,
    });
  }

  return normalized;
}

function normalizeCoverageSummary(raw: unknown): CrawlerCoverageSummary | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const discoveredUrls = Array.isArray(raw.discoveredUrls)
    ? raw.discoveredUrls.slice(0, 300).map((u) => toSafeText(u, 500)).filter(Boolean)
    : [];
  const validStates = new Set([
    'discovered',
    'visited',
    'rendered',
    'interactions_tested',
    'fully_tested',
    'blocked',
  ]);
  const testedPages = Array.isArray(raw.testedPages)
    ? raw.testedPages
        .slice(0, 150)
        .filter((p) => isPlainRecord(p))
        .map((p) => ({
          url: toSafeText(p.url, 500),
          title: toSafeText(p.title, 200),
          status: typeof p.status === 'number' && Number.isFinite(p.status) ? Math.round(p.status) : 0,
          depth: typeof p.depth === 'number' && Number.isFinite(p.depth) ? Math.round(p.depth) : 0,
          tested: Boolean(p.tested),
          ...(typeof p.state === 'string' && validStates.has(p.state)
            ? { state: p.state as CrawlerCoverageSummary['testedPages'][number]['state'] }
            : {}),
          ...(typeof p.rendered === 'boolean' ? { rendered: p.rendered } : {}),
          ...(typeof p.interactionsTested === 'boolean'
            ? { interactionsTested: p.interactionsTested }
            : {}),
          ...(typeof p.accessibilityTested === 'boolean'
            ? { accessibilityTested: p.accessibilityTested }
            : {}),
          ...(typeof p.formsTested === 'number' && Number.isFinite(p.formsTested)
            ? { formsTested: Math.max(0, Math.round(p.formsTested)) }
            : {}),
          ...(typeof p.screenshotCount === 'number' && Number.isFinite(p.screenshotCount)
            ? { screenshotCount: Math.max(0, Math.round(p.screenshotCount)) }
            : {}),
          ...(typeof p.durationMs === 'number' && Number.isFinite(p.durationMs)
            ? { durationMs: Math.max(0, Math.round(p.durationMs)) }
            : {}),
          ...(p.blockedReason ? { blockedReason: toSafeText(p.blockedReason, 300) } : {}),
          checksRun:
            typeof p.checksRun === 'number' && Number.isFinite(p.checksRun)
              ? Math.max(0, Math.round(p.checksRun))
              : 0,
        }))
    : [];
  const validReachStatuses = new Set([
    'TARGET_WEBSITE_REACHED',
    'VERIFICATION_REQUIRED',
    'CAPTCHA_REQUIRED',
    'ACCESS_DENIED',
    'RATE_LIMITED',
    'MAINTENANCE_PAGE',
    'TARGET_UNAVAILABLE',
    'UNKNOWN_INTERSTITIAL',
  ]);
  const validOutcomes = new Set([
    'completed',
    'completed_with_issues',
    'blocked_by_verification',
    'blocked_by_access',
    'incomplete',
    'failed',
  ]);
  const blockedPages = Array.isArray(raw.blockedPages)
    ? raw.blockedPages
        .slice(0, 100)
        .filter((p) => isPlainRecord(p))
        .map((p) => ({
          url: toSafeText(p.url, 500),
          reason: toSafeText(p.reason, 300),
          ...(typeof p.status === 'number' && Number.isFinite(p.status)
            ? { status: Math.round(p.status) }
            : {}),
          ...(typeof p.reachStatus === 'string' && validReachStatuses.has(p.reachStatus)
            ? { reachStatus: p.reachStatus as CrawlerCoverageSummary['targetReachStatus'] }
            : {}),
        }))
    : [];
  const skippedPages = Array.isArray(raw.skippedPages)
    ? raw.skippedPages
        .slice(0, 150)
        .filter((p) => isPlainRecord(p))
        .map((p) => ({
          url: toSafeText(p.url, 500),
          reason: toSafeText(p.reason, 200),
          ...(p.source ? { source: toSafeText(p.source, 60) } : {}),
        }))
    : [];
  const interactionCategories = Array.isArray(raw.interactionCategories)
    ? raw.interactionCategories.slice(0, 30).map((c) => toSafeText(c, 80)).filter(Boolean)
    : [];
  const viewportsTested = Array.isArray(raw.viewportsTested)
    ? raw.viewportsTested.slice(0, 10).map((v) => toSafeText(v, 40)).filter(Boolean)
    : [];
  const rawAuth = isPlainRecord(raw.authCoverage) ? raw.authCoverage : {};
  const authCoverage = {
    authDetected: Boolean(rawAuth.authDetected),
    authSurfaceUrls: Array.isArray(rawAuth.authSurfaceUrls)
      ? rawAuth.authSurfaceUrls.slice(0, 20).map((u) => toSafeText(u, 500)).filter(Boolean)
      : [],
    credentialsSupplied: Boolean(rawAuth.credentialsSupplied),
    ...(typeof rawAuth.authStatus === 'string' &&
    ['not_detected', 'partially_tested', 'blocked', 'verified', 'unavailable'].includes(rawAuth.authStatus)
      ? {
          authStatus: rawAuth.authStatus as
            | 'not_detected'
            | 'partially_tested'
            | 'blocked'
            | 'verified'
            | 'unavailable',
        }
      : {}),
    checksExecuted: Array.isArray(rawAuth.checksExecuted)
      ? rawAuth.checksExecuted.slice(0, 30).map((c) => toSafeText(c, 200)).filter(Boolean)
      : [],
    summary: toSafeText(rawAuth.summary, 1000),
  };
  const networkObservations = Array.isArray(raw.networkObservations)
    ? raw.networkObservations.slice(0, 40).map((n) => toSafeText(n, 400)).filter(Boolean)
    : [];
  const coverageLimitations = Array.isArray(raw.coverageLimitations)
    ? raw.coverageLimitations.slice(0, 20).map((l) => toSafeText(l, 400)).filter(Boolean)
    : [];

  const optInt = (v: unknown) =>
    typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.round(v)) : undefined;
  const optPct = (v: unknown) =>
    typeof v === 'number' && Number.isFinite(v)
      ? Math.max(0, Math.min(100, Math.round(v)))
      : undefined;
  const optNullablePct = (v: unknown): number | null | undefined => {
    if (v === null) return null;
    return optPct(v);
  };

  let blockedDetails: CrawlerCoverageSummary['blockedDetails'];
  if (isPlainRecord(raw.blockedDetails)) {
    blockedDetails = {
      url: toSafeText(raw.blockedDetails.url, 500),
      ...(raw.blockedDetails.redirectedFrom
        ? { redirectedFrom: toSafeText(raw.blockedDetails.redirectedFrom, 500) }
        : {}),
      ...(typeof raw.blockedDetails.httpStatus === 'number' &&
      Number.isFinite(raw.blockedDetails.httpStatus)
        ? { httpStatus: Math.round(raw.blockedDetails.httpStatus) }
        : {}),
      whatHappened: toSafeText(raw.blockedDetails.whatHappened, 600),
      browserDisplayed: toSafeText(raw.blockedDetails.browserDisplayed, 600),
      indicators: Array.isArray(raw.blockedDetails.indicators)
        ? raw.blockedDetails.indicators.slice(0, 15).map((i) => toSafeText(i, 160)).filter(Boolean)
        : [],
      couldNotTest: Array.isArray(raw.blockedDetails.couldNotTest)
        ? raw.blockedDetails.couldNotTest.slice(0, 15).map((c) => toSafeText(c, 200)).filter(Boolean)
        : [],
      humanInterventionPossible: Boolean(raw.blockedDetails.humanInterventionPossible),
      ...(raw.blockedDetails.diagnosticEvidenceId
        ? { diagnosticEvidenceId: toSafeText(raw.blockedDetails.diagnosticEvidenceId, 128) }
        : {}),
    };
  }

  return {
    discoveredUrls,
    testedPages,
    blockedPages,
    ...(skippedPages.length > 0 ? { skippedPages } : {}),
    ...(optInt(raw.queuedCount) !== undefined ? { queuedCount: optInt(raw.queuedCount) } : {}),
    ...(optInt(raw.remainingCount) !== undefined ? { remainingCount: optInt(raw.remainingCount) } : {}),
    ...(optPct(raw.crawlCompletionPercent) !== undefined
      ? { crawlCompletionPercent: optPct(raw.crawlCompletionPercent) }
      : {}),
    ...(optPct(raw.discoveryCompletionPercent) !== undefined
      ? { discoveryCompletionPercent: optPct(raw.discoveryCompletionPercent) }
      : {}),
    ...(optNullablePct(raw.websitePageCoveragePercent) !== undefined
      ? { websitePageCoveragePercent: optNullablePct(raw.websitePageCoveragePercent) }
      : {}),
    ...(typeof raw.websitePageCoverageMessage === 'string'
      ? { websitePageCoverageMessage: toSafeText(raw.websitePageCoverageMessage, 300) }
      : {}),
    ...(optNullablePct(raw.testCoveragePercent) !== undefined
      ? { testCoveragePercent: optNullablePct(raw.testCoveragePercent) }
      : {}),
    ...(optNullablePct(raw.functionalCoveragePercent) !== undefined
      ? { functionalCoveragePercent: optNullablePct(raw.functionalCoveragePercent) }
      : {}),
    ...(optNullablePct(raw.accessibilityCoveragePercent) !== undefined
      ? { accessibilityCoveragePercent: optNullablePct(raw.accessibilityCoveragePercent) }
      : {}),
    ...(optInt(raw.eligibleDiscoveredPages) !== undefined
      ? { eligibleDiscoveredPages: optInt(raw.eligibleDiscoveredPages) }
      : {}),
    ...(optInt(raw.eligibleInteractionsDiscovered) !== undefined
      ? { eligibleInteractionsDiscovered: optInt(raw.eligibleInteractionsDiscovered) }
      : {}),
    ...(optInt(raw.interactionsTestedCount) !== undefined
      ? { interactionsTestedCount: optInt(raw.interactionsTestedCount) }
      : {}),
    ...(optInt(raw.eligibleAccessibilityPages) !== undefined
      ? { eligibleAccessibilityPages: optInt(raw.eligibleAccessibilityPages) }
      : {}),
    ...(optInt(raw.pagesDiscoveredCount) !== undefined
      ? { pagesDiscoveredCount: optInt(raw.pagesDiscoveredCount) }
      : {}),
    ...(optInt(raw.pagesVisitedCount) !== undefined
      ? { pagesVisitedCount: optInt(raw.pagesVisitedCount) }
      : {}),
    ...(optInt(raw.pagesRenderedCount) !== undefined
      ? { pagesRenderedCount: optInt(raw.pagesRenderedCount) }
      : {}),
    ...(optInt(raw.pagesWithInteractions) !== undefined
      ? { pagesWithInteractions: optInt(raw.pagesWithInteractions) }
      : {}),
    ...(optInt(raw.pagesWithAccessibility) !== undefined
      ? { pagesWithAccessibility: optInt(raw.pagesWithAccessibility) }
      : {}),
    ...(optInt(raw.formsTestedCount) !== undefined
      ? { formsTestedCount: optInt(raw.formsTestedCount) }
      : {}),
    ...(optInt(raw.evidenceCount) !== undefined ? { evidenceCount: optInt(raw.evidenceCount) } : {}),
    ...(optInt(raw.diagnosticEvidenceCount) !== undefined
      ? { diagnosticEvidenceCount: optInt(raw.diagnosticEvidenceCount) }
      : {}),
    ...(optInt(raw.diagnosticCount) !== undefined
      ? { diagnosticCount: optInt(raw.diagnosticCount) }
      : {}),
    ...(optInt(raw.infrastructureErrorCount) !== undefined
      ? { infrastructureErrorCount: optInt(raw.infrastructureErrorCount) }
      : {}),
    ...(optPct(raw.coveragePercent) !== undefined ? { coveragePercent: optPct(raw.coveragePercent) } : {}),
    ...(optPct(raw.passRatePercent) !== undefined ? { passRatePercent: optPct(raw.passRatePercent) } : {}),
    ...(typeof raw.qualityScoreAvailable === 'boolean'
      ? { qualityScoreAvailable: raw.qualityScoreAvailable }
      : {}),
    ...(typeof raw.qualityScoreReason === 'string'
      ? { qualityScoreReason: toSafeText(raw.qualityScoreReason, 300) }
      : {}),
    ...(typeof raw.targetReachStatus === 'string' && validReachStatuses.has(raw.targetReachStatus)
      ? { targetReachStatus: raw.targetReachStatus as CrawlerCoverageSummary['targetReachStatus'] }
      : {}),
    ...(typeof raw.scanOutcome === 'string' && validOutcomes.has(raw.scanOutcome)
      ? { scanOutcome: raw.scanOutcome as CrawlerCoverageSummary['scanOutcome'] }
      : {}),
    ...(blockedDetails ? { blockedDetails } : {}),
    ...(coverageLimitations.length > 0 ? { coverageLimitations } : {}),
    ...(optInt(raw.maxPagesConfigured) !== undefined
      ? { maxPagesConfigured: optInt(raw.maxPagesConfigured) }
      : {}),
    ...(optInt(raw.maxDepthConfigured) !== undefined
      ? { maxDepthConfigured: optInt(raw.maxDepthConfigured) }
      : {}),
    ...(optInt(raw.maxConcurrencyConfigured) !== undefined
      ? { maxConcurrencyConfigured: optInt(raw.maxConcurrencyConfigured) }
      : {}),
    ...(optInt(raw.maxExecutionTimeMs) !== undefined
      ? { maxExecutionTimeMs: optInt(raw.maxExecutionTimeMs) }
      : {}),
    ...(optInt(raw.elapsedMs) !== undefined ? { elapsedMs: optInt(raw.elapsedMs) } : {}),
    interactionCategories,
    viewportsTested,
    authCoverage,
    ...(networkObservations.length > 0 ? { networkObservations } : {}),
  };
}

/**
 * Validates and normalizes a ReportDocumentModel, preserving all sections,
 * customTables (string[][]), recommendations, and screenshot layout options
 * while stripping undefined properties.
 */
export function normalizeReportDocumentModel(raw: unknown): ReportDocumentModel {
  if (!isPlainRecord(raw)) {
    throw new Error('Invalid report document model: expected an object.');
  }

  const title = toSafeText(raw.title, 240).trim() || 'BUG HUNTER X — Autonomous QA Audit Report';
  const subtitleText = toSafeText(raw.subtitle, 400).trim();
  const executiveSummary =
    toSafeText(raw.executiveSummary, 16000).trim() ||
    'Autonomous QA execution summary generated by BUG HUNTER X.';
  const methodologyNote =
    toSafeText(raw.methodologyNote, 8000).trim() ||
    'Executed using Playwright headless Chromium browser automation and deterministic assertions.';
  const conclusion =
    toSafeText(raw.conclusion, 8000).trim() ||
    'Review the prioritized test findings and re-run verification after remediation.';

  const screenshotPlacement: 'inline' | 'appendix' =
    raw.screenshotPlacement === 'appendix' ? 'appendix' : 'inline';

  const normalized: ReportDocumentModel = {
    title,
    executiveSummary,
    methodologyNote,
    sections: normalizeSections(raw.sections),
    customTables: normalizeCustomTables(raw.customTables),
    recommendations: normalizeRecommendations(raw.recommendations),
    conclusion,
    screenshotPlacement,
  };

  if (subtitleText) {
    normalized.subtitle = subtitleText;
  }
  if (typeof raw.includeDetailedLogs === 'boolean') {
    normalized.includeDetailedLogs = raw.includeDetailedLogs;
  }
  const normalizedCoverage = normalizeCoverageSummary(raw.coverageSummary);
  if (normalizedCoverage) {
    normalized.coverageSummary = normalizedCoverage;
  }

  return normalized;
}

/**
 * Serializes a structured ReportDocumentModel into a validated JSON string suitable
 * for storage in Firestore's `reportVersions.contentJson` field without nested arrays.
 */
export function serializeReportDocumentModel(model: ReportDocumentModel): string {
  const normalized = normalizeReportDocumentModel(model);
  const json = JSON.stringify(normalized);
  const byteLength = new TextEncoder().encode(json).length;
  if (byteLength > MAX_REPORT_CONTENT_JSON_BYTES) {
    throw new Error(
      `Serialized report document (${byteLength} bytes) exceeds maximum allowed Firestore field size (${MAX_REPORT_CONTENT_JSON_BYTES} bytes).`,
    );
  }
  return json;
}

/**
 * Reconstructs a validated ReportDocumentModel from either a `contentJson` string
 * or a legacy Firestore `documentModel` map object.
 */
export function deserializeReportDocumentModel(
  source: string | { contentJson?: unknown; documentModel?: unknown },
): ReportDocumentModel {
  if (typeof source === 'string') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(source);
    } catch (err) {
      throw new Error(
        `Failed to parse report contentJson: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return normalizeReportDocumentModel(parsed);
  }

  if (typeof source?.contentJson === 'string' && source.contentJson.trim().length > 0) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(source.contentJson);
    } catch (err) {
      throw new Error(
        `Failed to parse report version contentJson: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return normalizeReportDocumentModel(parsed);
  }

  if (source?.documentModel !== undefined && source.documentModel !== null) {
    return normalizeReportDocumentModel(source.documentModel);
  }

  throw new Error('Report version record is missing both contentJson and documentModel.');
}
