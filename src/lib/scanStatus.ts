import type {
  CrawlerCoverageSummary,
  EvidenceRecord,
  ScanOutcomeStatus,
  ScanRunRecord,
  TargetReachStatus,
} from '../types/qa.ts';

export const QUALITY_SCORE_UNAVAILABLE_MSG =
  'Quality score unavailable — insufficient website testing coverage.';

export const WEBSITE_COVERAGE_UNAVAILABLE_MSG =
  'Website coverage unavailable — target verification was not completed.';

export const AUTH_DISCOVERY_UNAVAILABLE_MSG =
  'Authentication discovery unavailable — website content was not accessible.';

export function mapReachStatusToOutcome(status: TargetReachStatus): ScanOutcomeStatus {
  switch (status) {
    case 'VERIFICATION_REQUIRED':
    case 'CAPTCHA_REQUIRED':
    case 'UNKNOWN_INTERSTITIAL':
      return 'blocked_by_verification';
    case 'ACCESS_DENIED':
    case 'RATE_LIMITED':
      return 'blocked_by_access';
    case 'MAINTENANCE_PAGE':
      return 'incomplete';
    case 'TARGET_UNAVAILABLE':
      return 'failed';
    case 'TARGET_WEBSITE_REACHED':
    default:
      return 'completed';
  }
}

export function getScanOutcomeLabel(outcome: ScanOutcomeStatus): string {
  switch (outcome) {
    case 'completed':
      return 'Completed';
    case 'completed_with_issues':
      return 'Completed with issues';
    case 'blocked_by_verification':
      return 'Blocked by verification';
    case 'blocked_by_access':
      return 'Blocked by access restrictions';
    case 'incomplete':
      return 'Incomplete';
    case 'failed':
      return 'Failed';
    default:
      return 'Completed';
  }
}

export function getScanOutcomeBadgeClass(outcome: ScanOutcomeStatus): string {
  switch (outcome) {
    case 'completed':
      return 'text-emerald-400';
    case 'completed_with_issues':
      return 'text-amber-400';
    case 'blocked_by_verification':
      return 'text-amber-300';
    case 'blocked_by_access':
      return 'text-orange-400';
    case 'incomplete':
      return 'text-blue-400';
    case 'failed':
      return 'text-rose-400';
    default:
      return 'text-slate-300';
  }
}

export function parseCrawlerSummarySafe(
  crawlerSummaryJson?: string,
): CrawlerCoverageSummary | null {
  if (!crawlerSummaryJson) return null;
  try {
    return JSON.parse(crawlerSummaryJson) as CrawlerCoverageSummary;
  } catch {
    return null;
  }
}

const LEGACY_INTERSTITIAL_TITLE_RE =
  /\b(one moment,?\s*please|just a moment|checking your browser|verify you are human|attention required|captcha|access denied|security challenge|too many requests|under maintenance)\b/i;

/**
 * Resolves honest scan outcome, quality score availability, and coverage availability
 * for both new scans AND legacy scans persisted before interstitial detection existed.
 */
export function resolveScanAssessment(
  scan: ScanRunRecord,
  coverageOverride?: CrawlerCoverageSummary | null,
): {
  outcome: ScanOutcomeStatus;
  outcomeLabel: string;
  targetReachStatus: TargetReachStatus;
  qualityScoreAvailable: boolean;
  qualityScoreReason?: string;
  websiteCoverageAvailable: boolean;
  websiteCoverageMessage?: string;
  isBlocked: boolean;
} {
  const coverage =
    coverageOverride !== undefined
      ? coverageOverride
      : parseCrawlerSummarySafe(scan.crawlerSummaryJson);

  if (coverage?.scanOutcome) {
    const targetReachStatus = coverage.targetReachStatus || 'TARGET_WEBSITE_REACHED';
    const isBlocked =
      coverage.scanOutcome === 'blocked_by_verification' ||
      coverage.scanOutcome === 'blocked_by_access' ||
      targetReachStatus !== 'TARGET_WEBSITE_REACHED';
    const qualityScoreAvailable =
      coverage.qualityScoreAvailable !== undefined
        ? coverage.qualityScoreAvailable
        : !isBlocked && scan.status === 'completed';
    const websiteCoverageAvailable =
      coverage.websitePageCoveragePercent !== undefined
        ? coverage.websitePageCoveragePercent !== null
        : !isBlocked;
    return {
      outcome: coverage.scanOutcome,
      outcomeLabel: getScanOutcomeLabel(coverage.scanOutcome),
      targetReachStatus,
      qualityScoreAvailable,
      qualityScoreReason: qualityScoreAvailable
        ? undefined
        : coverage.qualityScoreReason || QUALITY_SCORE_UNAVAILABLE_MSG,
      websiteCoverageAvailable,
      websiteCoverageMessage: websiteCoverageAvailable
        ? undefined
        : coverage.websitePageCoverageMessage || WEBSITE_COVERAGE_UNAVAILABLE_MSG,
      isBlocked,
    };
  }

  // Fallback for legacy scans stored before scanOutcome existed
  if (scan.status === 'failed') {
    const errText = scan.errorMessage || '';
    const looksVerification = LEGACY_INTERSTITIAL_TITLE_RE.test(errText);
    const outcome: ScanOutcomeStatus = looksVerification ? 'blocked_by_verification' : 'failed';
    return {
      outcome,
      outcomeLabel: getScanOutcomeLabel(outcome),
      targetReachStatus: looksVerification ? 'VERIFICATION_REQUIRED' : 'TARGET_UNAVAILABLE',
      qualityScoreAvailable: false,
      qualityScoreReason: QUALITY_SCORE_UNAVAILABLE_MSG,
      websiteCoverageAvailable: false,
      websiteCoverageMessage: WEBSITE_COVERAGE_UNAVAILABLE_MSG,
      isBlocked: true,
    };
  }
  if (scan.status === 'cancelled' || scan.status === 'paused' || scan.status === 'awaiting_human') {
    const outcome: ScanOutcomeStatus =
      scan.status === 'awaiting_human' ? 'blocked_by_verification' : 'incomplete';
    return {
      outcome,
      outcomeLabel: getScanOutcomeLabel(outcome),
      targetReachStatus:
        scan.status === 'awaiting_human' ? 'VERIFICATION_REQUIRED' : 'TARGET_UNAVAILABLE',
      qualityScoreAvailable: false,
      qualityScoreReason: QUALITY_SCORE_UNAVAILABLE_MSG,
      websiteCoverageAvailable: false,
      websiteCoverageMessage: WEBSITE_COVERAGE_UNAVAILABLE_MSG,
      isBlocked: scan.status === 'awaiting_human',
    };
  }

  // Legacy completed scan: detect obvious interstitial homepage title (e.g., "One moment, please...")
  const testedPages = coverage?.testedPages || [];
  const legacyHomeInterstitial =
    testedPages.length <= 1 &&
    testedPages.some((p) => LEGACY_INTERSTITIAL_TITLE_RE.test(p.title || ''));
  const legacyZeroA11yZeroFormsSingleBlocked =
    testedPages.length === 1 &&
    (coverage?.pagesWithAccessibility ?? 0) === 0 &&
    (coverage?.formsTestedCount ?? 0) === 0 &&
    LEGACY_INTERSTITIAL_TITLE_RE.test(
      `${testedPages[0]?.title || ''} ${coverage?.blockedPages?.[0]?.reason || ''}`,
    );

  if (legacyHomeInterstitial || legacyZeroA11yZeroFormsSingleBlocked) {
    return {
      outcome: 'blocked_by_verification',
      outcomeLabel: getScanOutcomeLabel('blocked_by_verification'),
      targetReachStatus: 'VERIFICATION_REQUIRED',
      qualityScoreAvailable: false,
      qualityScoreReason: QUALITY_SCORE_UNAVAILABLE_MSG,
      websiteCoverageAvailable: false,
      websiteCoverageMessage: WEBSITE_COVERAGE_UNAVAILABLE_MSG,
      isBlocked: true,
    };
  }

  const outcome: ScanOutcomeStatus =
    scan.failedCount > 0 || scan.blockedCount > 0 ? 'completed_with_issues' : 'completed';
  return {
    outcome,
    outcomeLabel: getScanOutcomeLabel(outcome),
    targetReachStatus: 'TARGET_WEBSITE_REACHED',
    qualityScoreAvailable: true,
    websiteCoverageAvailable: true,
    isBlocked: false,
  };
}

export function isDiagnosticEvidence(ev: Pick<EvidenceRecord, 'evidenceCategory' | 'label'>): boolean {
  if (ev.evidenceCategory === 'diagnostic') return true;
  return /^(diagnostic:|blocked\/error page|verification challenge|captcha challenge)/i.test(
    ev.label || '',
  );
}
