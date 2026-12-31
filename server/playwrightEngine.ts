import fs from 'node:fs';
import path from 'node:path';
import type { Browser, BrowserContext, Page } from 'playwright';
import { chromium } from 'playwright';
import type {
  BlockedTargetDetails,
  BugFindingRecord,
  CrawlerCoverageSummary,
  EngineStatusResponse,
  EvidenceRecord,
  ExecutionMode,
  LiveScanEvent,
  ScanMode,
  ScanOutcomeStatus,
  ScanStatus,
  SeverityLevel,
  SkippedUrlEntry,
  TargetReachStatus,
  TestCaseRecord,
  TestResultRecord,
  TestStatus,
  TestedPageSummary,
  ViewportMode,
} from '../src/types/qa.ts';
import {
  AUTH_DISCOVERY_UNAVAILABLE_MSG,
  QUALITY_SCORE_UNAVAILABLE_MSG,
  WEBSITE_COVERAGE_UNAVAILABLE_MSG,
  mapReachStatusToOutcome,
} from '../src/lib/scanStatus.ts';
import {
  runAuthenticationSuite,
  type AuthSurfaceCandidate,
  type AuthTestOutcome,
} from './authTester.ts';
import {
  extractPageDiscovery,
  fetchRobotsAndSitemaps,
  getRoutePatternKey,
  isPageBlocked,
  normalizeCrawlUrl,
  revealInteractiveDiscoveryLinks,
  scoreUrlPriority,
  scrollPageForLazyLoad,
  waitForMeaningfulRender,
  type DiscoveryLinkSource,
  type PageDiscoverySnapshot,
} from './crawler.ts';
import { EvidenceManager } from './evidenceManager.ts';
import {
  buildBlockedTargetDetails,
  inspectPageInterstitial,
  type InterstitialDetectionResult,
} from './interstitialDetector.ts';
import {
  generateScanAnalysisWithGemini,
  planTestScenariosWithGemini,
  type DiscoveredPageInventory,
  type DiscoveredSiteContext,
} from './geminiService.ts';
import {
  classifyNetworkFailure,
  extractActionableForms,
  runAccessibilityAuditOnPage,
  runBrokenMediaAndConsoleAndNetworkChecks,
  runNavigationMenuAudit,
  runPageInteractiveControlsAudit,
  runResponsiveViewportSuite,
  runSearchWorkflowAudit,
  type InteractionTesterDeps,
} from './interactionTester.ts';
import {
  EVIDENCE_BASE_DIR,
  resolveSafeSubpath,
  validateAndResolveTargetUrl,
} from './security.ts';

export interface StartScanInput {
  scanId: string;
  ownerId: string;
  scanName: string;
  targetUrl: string;
  scanMode: ScanMode;
  viewport: ViewportMode;
  maxDepth: number;
  maxPages?: number;
  maxConcurrency?: number;
  maxExecutionTimeMs?: number;
  instructions?: string;
  authCredentials?: {
    username?: string;
    password?: string;
  };
  /**
   * Internal-only flag for automated local mock-server tests inside Node test suites.
   * NEVER exposed in Express API request schemas.
   */
  internalAllowLoopback?: boolean;
  /**
   * Internal-only timeout for awaiting human verification inside automated tests.
   * NEVER exposed in Express API request schemas.
   */
  internalHumanTimeoutMs?: number;
}

export interface ActiveScanSession {
  scanId: string;
  ownerId: string;
  status: ScanStatus;
  paused: boolean;
  cancelled: boolean;
  awaitingHuman: boolean;
  humanAction?: 'continue' | 'cancel';
  resumeResolver?: () => void;
  humanResolver?: (action: 'continue' | 'cancel') => void;
  events: LiveScanEvent[];
  subscribers: Set<(event: LiveScanEvent) => void>;
  startedAt: number;
  resultSnapshot?: {
    testCases: Array<Omit<TestCaseRecord, 'ownerId' | 'createdAt'>>;
    testResults: Array<Omit<TestResultRecord, 'ownerId' | 'createdAt'>>;
    bugFindings: Array<Omit<BugFindingRecord, 'ownerId' | 'createdAt'>>;
    evidence: Array<Omit<EvidenceRecord, 'ownerId' | 'createdAt'>>;
    pagesDiscovered?: number;
    pagesTested?: number;
    crawlerSummary?: CrawlerCoverageSummary;
    aiSummary?: {
      executiveSummary: string;
      recommendations: Array<{
        priority: 'Immediate' | 'High' | 'Medium' | 'Low';
        title: string;
        detail: string;
      }>;
      conclusion: string;
    };
  };
}

const activeSessions = new Map<string, ActiveScanSession>();
let runningCount = 0;
const MAX_CONCURRENT_SCANS = 2;
const DEFAULT_DEEP_TIMEOUT_MS = 20 * 60 * 1000; // 20 minutes
const DEFAULT_QUICK_TIMEOUT_MS = 3 * 60 * 1000; // 3 minutes

function findChromiumExecutable(): string | undefined {
  const candidates = [
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    '/tmp/pw-browsers/chromium-1260/chrome-linux64/chrome',
    '/tmp/pw-browsers/chromium_headless_shell-1260/chrome-headless-shell-linux64/chrome-headless-shell',
    '/ms-playwright/chrome-headless-shell-linux64/chrome-headless-shell',
  ].filter(Boolean) as string[];

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  if (fs.existsSync('/tmp/pw-browsers')) {
    for (const entry of fs.readdirSync('/tmp/pw-browsers')) {
      if (entry.startsWith('chromium-')) {
        const p = path.join('/tmp/pw-browsers', entry, 'chrome-linux64', 'chrome');
        if (fs.existsSync(p)) return p;
      }
      if (entry.startsWith('chromium_headless_shell-')) {
        const p = path.join(
          '/tmp/pw-browsers',
          entry,
          'chrome-headless-shell-linux64',
          'chrome-headless-shell',
        );
        if (fs.existsSync(p)) return p;
      }
    }
  }

  return undefined;
}

let cachedEngineStatus: EngineStatusResponse | null = null;

export async function getEngineStatus(forceRefresh = false): Promise<EngineStatusResponse> {
  if (cachedEngineStatus && !forceRefresh) {
    return cachedEngineStatus;
  }

  const remoteWorkerUrl = process.env.PLAYWRIGHT_WORKER_URL?.trim();
  const remoteWorkerToken = process.env.PLAYWRIGHT_WORKER_TOKEN?.trim();
  if (remoteWorkerUrl && remoteWorkerToken) {
    try {
      const resp = await fetch(`${remoteWorkerUrl.replace(/\/$/, '')}/health`, {
        headers: { Authorization: `Bearer ${remoteWorkerToken}` },
        signal: AbortSignal.timeout(4000),
      });
      if (resp.ok) {
        const data = (await resp.json()) as { browserVersion?: string };
        cachedEngineStatus = {
          available: true,
          mode: 'remote-worker',
          browserVersion: data.browserVersion || 'Remote Chromium Worker',
        };
        return cachedEngineStatus;
      }
    } catch {
      // Fall through to local Playwright check
    }
  }

  const executablePath = findChromiumExecutable();
  try {
    const browser = await chromium.launch({
      headless: true,
      ...(executablePath ? { executablePath } : {}),
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
    });
    const version = browser.version();
    await browser.close();
    cachedEngineStatus = {
      available: true,
      mode: 'local-playwright',
      browserVersion: `Chromium ${version}`,
      executablePath: executablePath || 'default-playwright',
    };
    return cachedEngineStatus;
  } catch (err) {
    cachedEngineStatus = {
      available: false,
      mode: 'unavailable',
      setupInstructions:
        'Browser execution not configured. Install Chromium via PLAYWRIGHT_BROWSERS_PATH=/tmp/pw-browsers npx playwright install chromium, or configure PLAYWRIGHT_WORKER_URL and PLAYWRIGHT_WORKER_TOKEN in server environment secrets.',
      browserVersion: err instanceof Error ? err.message : 'Unavailable',
    };
    return cachedEngineStatus;
  }
}

export function getScanSession(scanId: string, ownerId: string): ActiveScanSession | undefined {
  const session = activeSessions.get(scanId);
  if (!session || session.ownerId !== ownerId) return undefined;
  return session;
}

export function subscribeToScanEvents(
  scanId: string,
  ownerId: string,
  listener: (ev: LiveScanEvent) => void,
): (() => void) | null {
  const session = getScanSession(scanId, ownerId);
  if (!session) return null;
  for (const pastEvent of session.events) {
    listener(pastEvent);
  }
  session.subscribers.add(listener);
  return () => {
    session.subscribers.delete(listener);
  };
}

export function controlScanSession(
  scanId: string,
  ownerId: string,
  action: 'pause' | 'resume' | 'cancel' | 'human_continue' | 'human_cancel',
): boolean {
  const session = getScanSession(scanId, ownerId);
  if (!session) return false;

  if (action === 'pause' && session.status === 'running') {
    session.paused = true;
    session.status = 'paused';
    emitEvent(session, {
      type: 'status',
      status: 'paused',
      logMessage: 'Scan paused by operator.',
      logLevel: 'warn',
    });
    return true;
  }

  if (action === 'resume' && session.paused) {
    session.paused = false;
    session.status = 'running';
    session.resumeResolver?.();
    session.resumeResolver = undefined;
    emitEvent(session, {
      type: 'status',
      status: 'running',
      logMessage: 'Scan resumed by operator.',
      logLevel: 'info',
    });
    return true;
  }

  if (action === 'cancel') {
    session.cancelled = true;
    session.paused = false;
    session.resumeResolver?.();
    session.humanResolver?.('cancel');
    emitEvent(session, {
      type: 'cancelled',
      status: 'cancelled',
      logMessage: 'Scan cancelled by user.',
      logLevel: 'warn',
    });
    return true;
  }

  if (action === 'human_continue' && session.awaitingHuman) {
    session.awaitingHuman = false;
    session.status = 'running';
    session.humanAction = 'continue';
    session.humanResolver?.('continue');
    session.humanResolver = undefined;
    emitEvent(session, {
      type: 'status',
      status: 'running',
      logMessage: 'Re-checking target website after operator verification action...',
      logLevel: 'info',
    });
    return true;
  }

  if (action === 'human_cancel' && session.awaitingHuman) {
    session.awaitingHuman = false;
    session.cancelled = true;
    session.humanAction = 'cancel';
    session.humanResolver?.('cancel');
    session.humanResolver = undefined;
    return true;
  }

  return false;
}

function emitEvent(
  session: ActiveScanSession,
  partial: Omit<LiveScanEvent, 'timestamp' | 'scanId'>,
): void {
  const event: LiveScanEvent = {
    timestamp: new Date().toISOString(),
    scanId: session.scanId,
    ...partial,
  };
  session.events.push(event);
  if (session.events.length > 600) {
    session.events.shift();
  }
  for (const sub of session.subscribers) {
    try {
      sub(event);
    } catch {
      // Ignore closed subscriber stream
    }
  }
}

async function waitIfPausedOrCancelled(session: ActiveScanSession, deadlineMs: number): Promise<void> {
  if (session.cancelled) {
    throw new Error('SCAN_CANCELLED');
  }
  if (Date.now() - session.startedAt > deadlineMs) {
    throw new Error('SCAN_TIMEOUT');
  }
  if (session.paused) {
    await new Promise<void>((resolve) => {
      session.resumeResolver = resolve;
    });
  }
  if (session.cancelled) {
    throw new Error('SCAN_CANCELLED');
  }
}

/**
 * Separates pass rate from page coverage and ensures Quality Score is NOT inflated
 * simply because a tiny subset of discovered pages passed.
 */
export function computeQualityMetrics(params: {
  results: Array<Pick<TestResultRecord, 'status' | 'severity'>>;
  discoveredCount: number;
  testedPagesCount: number;
  blockedPagesCount: number;
}): {
  qualityScore: number;
  passRatePercent: number;
  coveragePercent: number;
  crawlCompletionPercent: number;
} {
  const { results, discoveredCount, testedPagesCount, blockedPagesCount } = params;
  const safeDiscovered = Math.max(1, discoveredCount);
  const coveragePercent = Math.min(100, Math.round((testedPagesCount / safeDiscovered) * 100));
  const crawlCompletionPercent = Math.min(
    100,
    Math.round(((testedPagesCount + blockedPagesCount) / safeDiscovered) * 100),
  );

  if (results.length === 0) {
    return {
      qualityScore: 0,
      passRatePercent: 0,
      coveragePercent,
      crawlCompletionPercent,
    };
  }

  let passed = 0;
  let defectScore = 100;
  for (const r of results) {
    if (r.status === 'passed') {
      passed += 1;
    } else if (r.status === 'failed') {
      if (r.severity === 'critical') defectScore -= 18;
      else if (r.severity === 'high') defectScore -= 10;
      else if (r.severity === 'medium') defectScore -= 5;
      else if (r.severity === 'low') defectScore -= 2;
    } else if (r.status === 'blocked') {
      defectScore -= 2;
    }
  }
  defectScore = Math.max(0, Math.min(100, defectScore));
  const passRatePercent = Math.round((passed / results.length) * 100);

  // If discovered >= 5 URLs and coverage is incomplete (< 80%), temper & cap score by coverage confidence
  let finalScore = defectScore;
  if (discoveredCount >= 5 && coveragePercent < 80) {
    const coverageConfidence = 0.45 + 0.55 * (coveragePercent / 100);
    const coverageCap = coveragePercent < 60 ? Math.round(52 + coveragePercent * 0.65) : 100;
    finalScore = Math.min(coverageCap, Math.round(defectScore * coverageConfidence));
  }

  return {
    qualityScore: Math.max(0, Math.min(100, finalScore)),
    passRatePercent,
    coveragePercent,
    crawlCompletionPercent,
  };
}

export async function startAutonomousScan(input: StartScanInput): Promise<ActiveScanSession> {
  if (runningCount >= MAX_CONCURRENT_SCANS) {
    throw new Error('Maximum concurrent browser scans reached. Please wait for an active scan to finish.');
  }

  const engine = await getEngineStatus();
  if (!engine.available) {
    throw new Error(
      engine.setupInstructions ||
        'Browser execution not configured. Chromium is required to execute real browser tests.',
    );
  }

  let normalizedUrl: string;
  let origin: string;
  if (input.internalAllowLoopback) {
    const parsed = new URL(input.targetUrl.trim());
    normalizedUrl = parsed.toString();
    origin = parsed.origin;
  } else {
    const validated = await validateAndResolveTargetUrl(input.targetUrl);
    normalizedUrl = validated.normalizedUrl;
    origin = validated.origin;
  }

  const session: ActiveScanSession = {
    scanId: input.scanId,
    ownerId: input.ownerId,
    status: 'running',
    paused: false,
    cancelled: false,
    awaitingHuman: false,
    events: [],
    subscribers: new Set(),
    startedAt: Date.now(),
  };

  activeSessions.set(input.scanId, session);
  runningCount += 1;

  void executeScanJob(
    session,
    input,
    normalizedUrl,
    origin,
    engine.mode,
    engine.browserVersion,
  ).finally(() => {
    runningCount = Math.max(0, runningCount - 1);
  });

  return session;
}

interface CrawlQueueItem {
  url: string;
  depth: number;
  priority: number;
  source: DiscoveryLinkSource;
}

async function executeScanJob(
  session: ActiveScanSession,
  input: StartScanInput,
  normalizedUrl: string,
  targetOrigin: string,
  executionMode: ExecutionMode,
  browserVersion?: string,
): Promise<void> {
  let browser: Browser | null = null;
  let context: BrowserContext | null = null;

  const testCases: Array<Omit<TestCaseRecord, 'ownerId' | 'createdAt'>> = [];
  const testResults: Array<Omit<TestResultRecord, 'ownerId' | 'createdAt'>> = [];
  const bugFindings: Array<Omit<BugFindingRecord, 'ownerId' | 'createdAt'>> = [];

  const scanDir = resolveSafeSubpath(EVIDENCE_BASE_DIR, session.ownerId, session.scanId);
  const evidenceManager = new EvidenceManager({
    scanId: session.scanId,
    evidenceDir: scanDir,
    onEmit: (partial) => emitEvent(session, partial),
  });

  let passedCount = 0;
  let failedCount = 0;
  let blockedCount = 0;
  let skippedCount = 0;
  let criticalCount = 0;
  let highCount = 0;
  let mediumCount = 0;
  let lowCount = 0;
  let infoCount = 0;
  let testSeq = 1;

  const testedPages: TestedPageSummary[] = [];
  const blockedPages: Array<{ url: string; reason: string; status?: number; reachStatus?: TargetReachStatus }> = [];
  const discoveredUrls = new Set<string>([normalizedUrl]);
  const visitedUrls = new Set<string>();
  const queuedUrlSet = new Set<string>([normalizedUrl]);
  const skippedPagesMap = new Map<string, SkippedUrlEntry>();
  const routePatternCounts = new Map<string, number>();
  const networkObservations = new Set<string>();
  const authCandidatesMap = new Map<string, AuthSurfaceCandidate>();
  const dedupeBugKeys = new Set<string>();
  const crawledInventory: DiscoveredPageInventory[] = [];
  const interactionCategories = new Set<string>();
  const discoveredSearchInputs: Array<{
    pageUrl: string;
    input: { selector: string; placeholder: string; name: string };
  }> = [];
  const discoveredSearchTriggers: Array<{
    pageUrl: string;
    selector: string;
    text: string;
    href?: string;
  }> = [];
  let latestAuthOutcome: AuthTestOutcome = {
    authDetected: false,
    authSurfaceUrls: [],
    credentialsSupplied: Boolean(input.authCredentials?.username && input.authCredentials?.password),
    authStatus: 'unavailable',
    checksExecuted: [],
    summary: AUTH_DISCOVERY_UNAVAILABLE_MSG,
  };
  let latestViewportsTested: string[] = [];
  let totalFormsTested = 0;
  let totalEligibleInteractions = 0;
  let totalInteractionsTested = 0;
  let infrastructureErrorCount = 0;
  let targetReachStatus: TargetReachStatus = 'TARGET_WEBSITE_REACHED';
  let blockedTargetDetails: BlockedTargetDetails | undefined;
  let rootBlockedDetection: InterstitialDetectionResult | undefined;
  let rootBlockedUrl: string | undefined;
  let rootBlockedStatus: number | undefined;

  const isDeep = input.scanMode === 'deep';
  const crawlConfig = {
    maxPages:
      typeof input.maxPages === 'number' && input.maxPages >= 1
        ? Math.min(100, Math.round(input.maxPages))
        : isDeep
          ? 50
          : 8,
    maxDepth: isDeep
      ? Math.min(5, Math.max(1, input.maxDepth || 5))
      : Math.min(2, Math.max(1, input.maxDepth || 2)),
    maxConcurrency:
      typeof input.maxConcurrency === 'number'
        ? Math.min(2, Math.max(1, Math.round(input.maxConcurrency)))
        : isDeep
          ? 2
          : 1,
    maxExecutionTimeMs:
      typeof input.maxExecutionTimeMs === 'number'
        ? Math.min(DEFAULT_DEEP_TIMEOUT_MS, Math.max(30_000, Math.round(input.maxExecutionTimeMs)))
        : isDeep
          ? DEFAULT_DEEP_TIMEOUT_MS
          : DEFAULT_QUICK_TIMEOUT_MS,
    controlsPerPage: isDeep ? 6 : 4,
    maxA11yPages: isDeep ? 15 : 5,
  };
  const maxCrawlDeadlineMs = Math.round(crawlConfig.maxExecutionTimeMs * 0.78);

  const queue: CrawlQueueItem[] = [
    { url: normalizedUrl, depth: 0, priority: 1000, source: 'nav' },
  ];

  const recordSkip = (url: string, reason: string, source?: string) => {
    const key = `${url}|${reason}`;
    if (!skippedPagesMap.has(key) && skippedPagesMap.size < 300) {
      skippedPagesMap.set(key, { url: url.slice(0, 320), reason, ...(source ? { source } : {}) });
    }
  };

  const nextTestCode = () => {
    const code = `QA-${String(testSeq).padStart(3, '0')}`;
    testSeq += 1;
    return code;
  };

  const ensureSafeUrl = async (url: string) => {
    if (input.internalAllowLoopback) return;
    await validateAndResolveTargetUrl(url);
  };

  const recordOutcome = (params: {
    testCase: Omit<TestCaseRecord, 'ownerId' | 'createdAt'>;
    testCode: string;
    status: TestStatus;
    severity: SeverityLevel;
    steps: string[];
    expectedResult: string;
    actualResult: string;
    suggestedResolution: string;
    durationMs: number;
    evidenceId?: string;
    consoleLogs?: string[];
    networkErrors?: string[];
    bug?: Omit<BugFindingRecord, 'id' | 'ownerId' | 'scanRunId' | 'testResultId' | 'createdAt'>;
  }) => {
    const tcId = params.testCase.id;
    const trId = `tr_${session.scanId}_${testResults.length + 1}`;
    testCases.push(params.testCase);
    interactionCategories.add(params.testCase.category);

    evidenceManager.bindTestResultId(params.evidenceId, trId);

    const tr: Omit<TestResultRecord, 'ownerId' | 'createdAt'> = {
      id: trId,
      scanRunId: session.scanId,
      testCaseId: tcId,
      testCode: params.testCode,
      name: params.testCase.title.slice(0, 190),
      description: params.testCase.description.slice(0, 950),
      category: params.testCase.category,
      steps: params.steps.slice(0, 20).map((s) => s.slice(0, 300)),
      expectedResult: params.expectedResult.slice(0, 950),
      actualResult: params.actualResult.slice(0, 1450),
      status: params.status,
      severity: params.severity,
      ...(params.evidenceId ? { evidenceId: params.evidenceId } : {}),
      consoleLogs: (params.consoleLogs || []).slice(0, 25).map((l) => l.slice(0, 400)),
      networkErrors: (params.networkErrors || []).slice(0, 25).map((e) => e.slice(0, 400)),
      suggestedResolution: params.suggestedResolution.slice(0, 1450),
      durationMs: Math.max(0, Math.round(params.durationMs)),
      viewport:
        input.viewport === 'mobile'
          ? '390x844'
          : input.viewport === 'tablet'
            ? '768x1024'
            : '1440x900',
    };
    testResults.push(tr);

    if (params.status === 'passed') passedCount += 1;
    else if (params.status === 'failed') failedCount += 1;
    else if (params.status === 'blocked') blockedCount += 1;
    else skippedCount += 1;

    if (params.status === 'failed' && params.bug) {
      if (params.severity === 'critical') criticalCount += 1;
      else if (params.severity === 'high') highCount += 1;
      else if (params.severity === 'medium') mediumCount += 1;
      else if (params.severity === 'low') lowCount += 1;
      else infoCount += 1;

      const bf: Omit<BugFindingRecord, 'ownerId' | 'createdAt'> = {
        id: `bug_${session.scanId}_${bugFindings.length + 1}`,
        scanRunId: session.scanId,
        testResultId: trId,
        title: params.bug.title.slice(0, 190),
        description: params.bug.description.slice(0, 1450),
        severity: params.bug.severity,
        status: params.bug.status,
        category: params.bug.category.slice(0, 60),
        pageUrl: params.bug.pageUrl.slice(0, 490),
        ...(params.bug.affectedElement
          ? { affectedElement: params.bug.affectedElement.slice(0, 280) }
          : {}),
        ...(params.bug.reproductionSteps
          ? {
              reproductionSteps: params.bug.reproductionSteps
                .slice(0, 12)
                .map((s) => s.slice(0, 280)),
            }
          : {}),
        ...(params.bug.expectedBehavior
          ? { expectedBehavior: params.bug.expectedBehavior.slice(0, 950) }
          : {}),
        ...(params.bug.actualBehavior
          ? { actualBehavior: params.bug.actualBehavior.slice(0, 1450) }
          : {}),
        ...(params.bug.browserLogs
          ? { browserLogs: params.bug.browserLogs.slice(0, 15).map((l) => l.slice(0, 380)) }
          : {}),
        confidenceLevel: params.bug.confidenceLevel || 'high',
        ...(params.evidenceId ? { evidenceId: params.evidenceId } : {}),
        recommendation: params.bug.recommendation.slice(0, 1450),
      };
      bugFindings.push(bf);
      emitEvent(session, { type: 'bug_finding', bugFinding: bf });
    }

    const qMetrics = computeQualityMetrics({
      results: testResults,
      discoveredCount: discoveredUrls.size,
      testedPagesCount: testedPages.length,
      blockedPagesCount: blockedPages.length,
    });

    emitEvent(session, { type: 'test_case', testCase: params.testCase });
    emitEvent(session, {
      type: 'test_result',
      testResult: tr,
      pagesDiscovered: discoveredUrls.size,
      pagesCompleted: testedPages.length,
      pagesRemaining: Math.max(0, queue.length),
      pagesSkipped: skippedPagesMap.size,
      crawlCompletionPercent: qMetrics.crawlCompletionPercent,
      coveragePercent: qMetrics.coveragePercent,
      passedCount,
      failedCount,
      blockedCount,
      skippedCount,
      criticalCount,
      highCount,
      mediumCount,
      lowCount,
      infoCount,
      qualityScore: qMetrics.qualityScore,
      logMessage: `[${params.testCode}] ${params.status.toUpperCase()}: ${params.testCase.title}`,
      logLevel:
        params.status === 'passed'
          ? 'success'
          : params.status === 'failed'
            ? 'error'
            : 'warn',
    });
  };

  try {
    emitEvent(session, {
      type: 'status',
      status: 'running',
      progressPercent: 4,
      currentPage: normalizedUrl,
      currentActivity: 'Launching headless Chromium engine & validating sitemap/robots',
      currentInteraction: `Configuring ${input.scanMode.toUpperCase()} scan (maxPages=${crawlConfig.maxPages}, maxDepth=${crawlConfig.maxDepth}, concurrency=${crawlConfig.maxConcurrency})`,
      pagesDiscovered: 1,
      pagesCompleted: 0,
      pagesRemaining: 1,
      pagesSkipped: 0,
      crawlCompletionPercent: 0,
      executionMode,
      browserVersion,
      logMessage: `Initialized ${browserVersion || 'Playwright Chromium'} (${input.scanMode.toUpperCase()}: maxPages=${crawlConfig.maxPages}, maxDepth=${crawlConfig.maxDepth}, concurrency=${crawlConfig.maxConcurrency}) for ${normalizedUrl}`,
      logLevel: 'info',
    });

    const executablePath = findChromiumExecutable();
    browser = await chromium.launch({
      headless: true,
      ...(executablePath ? { executablePath } : {}),
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
    });

    const initialViewport =
      input.viewport === 'mobile'
        ? { width: 390, height: 844 }
        : input.viewport === 'tablet'
          ? { width: 768, height: 1024 }
          : { width: 1440, height: 900 };
    const viewportLabel = `${initialViewport.width}x${initialViewport.height}`;

    context = await browser.newContext({
      viewport: initialViewport,
      userAgent:
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36 BugHunterX-QA/3.0',
    });
    await context.addInitScript('window.__name = window.__name || function(target) { return target; };');

    const robotsAndSitemap = await fetchRobotsAndSitemaps(normalizedUrl, {
      allowLoopback: input.internalAllowLoopback,
    });
    for (const smUrl of robotsAndSitemap.sitemapUrls) {
      discoveredUrls.add(smUrl);
      if (smUrl !== normalizedUrl && !queuedUrlSet.has(smUrl)) {
        queuedUrlSet.add(smUrl);
        queue.push({
          url: smUrl,
          depth: 1,
          priority: scoreUrlPriority(smUrl, 'sitemap'),
          source: 'sitemap',
        });
      }
    }

    if (robotsAndSitemap.robotsFound || robotsAndSitemap.sitemapFound) {
      emitEvent(session, {
        type: 'log',
        pagesDiscovered: discoveredUrls.size,
        pagesRemaining: queue.length,
        logMessage: `Discovery metadata: robots.txt=${robotsAndSitemap.robotsFound}, sitemap.xml=${robotsAndSitemap.sitemapFound} (${robotsAndSitemap.sitemapUrls.length} URLs seeded).`,
        logLevel: 'info',
      });
    }

    let homepageSnapshot: PageDiscoverySnapshot | null = null;
    let a11yPagesAudited = 0;
    let claimedPageCount = 0;
    let crawlDeadlineNotified = false;

    const isDisallowedByRobots = (urlStr: string): boolean => {
      if (robotsAndSitemap.disallowedPrefixes.length === 0) return false;
      try {
        const pathname = new URL(urlStr).pathname;
        return robotsAndSitemap.disallowedPrefixes.some(
          (pref) => pref.length > 1 && pathname.startsWith(pref),
        );
      } catch {
        return false;
      }
    };

    const enqueueDiscoveredLinks = (
      links: PageDiscoverySnapshot['links'],
      parentDepth: number,
      rejectedLinks?: PageDiscoverySnapshot['rejectedLinks'],
    ) => {
      if (rejectedLinks) {
        for (const rej of rejectedLinks) {
          recordSkip(rej.resolvedUrl || rej.rawUrl, rej.reason, rej.source);
        }
      }
      for (const link of links) {
        const wasDiscovered = discoveredUrls.has(link.url);
        discoveredUrls.add(link.url);

        if (visitedUrls.has(link.url) || queuedUrlSet.has(link.url)) {
          if (!wasDiscovered) recordSkip(link.url, 'duplicate_normalized_url', link.source);
          continue;
        }
        if (parentDepth + 1 > crawlConfig.maxDepth) {
          recordSkip(link.url, 'max_depth_exceeded', link.source);
          continue;
        }
        if (isDisallowedByRobots(link.url)) {
          recordSkip(link.url, 'disallowed_by_robots', link.source);
          continue;
        }
        queuedUrlSet.add(link.url);
        queue.push({
          url: link.url,
          depth: parentDepth + 1,
          priority: link.priority,
          source: link.source,
        });
      }
    };

    // Per-page worker processor (safe for concurrent execution across independent Playwright Pages)
    const runPageVisit = async (workerPage: Page, nextItem: CrawlQueueItem, workerId: number) => {
      const pageWindowStartTime = Date.now();
      let currentConsoleErrors: string[] = [];
      let currentPageErrors: string[] = [];
      let currentActionableNet: Array<{ summary: string; severity: SeverityLevel; resourceType?: string }> = [];

      const onConsole = (msg: { type: () => string; text: () => string }) => {
        if (msg.type() === 'error') {
          const txt = msg.text().trim().slice(0, 350);
          if (txt && !currentConsoleErrors.includes(txt)) {
            currentConsoleErrors.push(txt);
          }
        }
      };
      const onPageError = (err: Error) => {
        const txt = `${err.name}: ${err.message}`.slice(0, 350);
        if (txt && !currentPageErrors.includes(txt)) {
          currentPageErrors.push(txt);
        }
      };
      const onResponse = (resp: { status: () => number; url: () => string; request: () => { resourceType: () => string } }) => {
        if (resp.status() >= 400) {
          const classified = classifyNetworkFailure({
            url: resp.url(),
            targetOrigin,
            status: resp.status(),
            resourceType: resp.request().resourceType(),
          });
          if (classified.isActionableBug) {
            currentActionableNet.push({
              summary: classified.summary,
              severity: classified.severity,
              resourceType: classified.resourceType,
            });
          } else {
            networkObservations.add(classified.summary);
          }
        }
      };
      const onRequestFailed = (req: { url: () => string; failure: () => { errorText?: string } | null; resourceType: () => string }) => {
        const classified = classifyNetworkFailure({
          url: req.url(),
          targetOrigin,
          errorText: req.failure()?.errorText || 'failed',
          resourceType: req.resourceType(),
        });
        if (classified.isActionableBug) {
          currentActionableNet.push({
            summary: classified.summary,
            severity: classified.severity,
            resourceType: classified.resourceType,
          });
        } else {
          networkObservations.add(classified.summary);
        }
      };

      // Attach browser event listeners BEFORE page navigation so zero load-time errors are missed
      workerPage.on('console', onConsole);
      workerPage.on('pageerror', onPageError);
      workerPage.on('response', onResponse);
      workerPage.on('requestfailed', onRequestFailed);

      const workerDeps: InteractionTesterDeps = {
        scanId: session.scanId,
        targetOrigin,
        viewportLabel,
        evidenceManager,
        allowLoopbackForTest: input.internalAllowLoopback,
        onProgress: (msg) => {
          emitEvent(session, {
            type: 'progress',
            currentPage: nextItem.url,
            currentInteraction: msg,
            currentActivity: `[Worker ${workerId + 1}] ${msg}`,
            pagesDiscovered: discoveredUrls.size,
            pagesCompleted: testedPages.length,
            pagesRemaining: queue.length,
            pagesSkipped: skippedPagesMap.size,
          });
        },
        nextTestCode,
        recordTestOutcome: recordOutcome,
        dedupeBugKeys,
      };

      const crawlProgress = Math.min(
        68,
        8 + Math.round((testedPages.length / Math.max(1, crawlConfig.maxPages)) * 56),
      );
      emitEvent(session, {
        type: 'progress',
        progressPercent: crawlProgress,
        currentPage: nextItem.url,
        currentActivity: `Exploring page ${testedPages.length + 1} / max ${crawlConfig.maxPages} (depth ${nextItem.depth})`,
        currentInteraction: `[Worker ${workerId + 1}] Navigating to ${nextItem.url}`,
        pagesDiscovered: discoveredUrls.size,
        pagesCompleted: testedPages.length,
        pagesRemaining: queue.length,
        pagesSkipped: skippedPagesMap.size,
        logMessage: `Crawling [W${workerId + 1} · depth ${nextItem.depth} · prio ${nextItem.priority}] ${nextItem.url}`,
        logLevel: 'info',
      });

      let httpStatus = 0;
      let landedUrl = nextItem.url;
      const redirectChain: string[] = [];

      const onRedirectResponse = (resp: { status: () => number; url: () => string }) => {
        const st = resp.status();
        if (st >= 300 && st < 400) {
          redirectChain.push(`${st}:${resp.url()}`);
        }
      };
      workerPage.on('response', onRedirectResponse);

      try {
        try {
          await ensureSafeUrl(nextItem.url);
          const resp = await workerPage.goto(nextItem.url, {
            waitUntil: 'domcontentloaded',
            timeout: 24_000,
          });
          httpStatus = resp?.status() ?? 200;
          await waitForMeaningfulRender(workerPage, nextItem.depth === 0);
          landedUrl = workerPage.url();
          await ensureSafeUrl(landedUrl);

          if (nextItem.depth === 0) {
            const landedOrigin = new URL(landedUrl).origin;
            if (landedOrigin !== targetOrigin) {
              targetOrigin = landedOrigin;
              workerDeps.targetOrigin = landedOrigin;
            }
            const cleanLanded = normalizeCrawlUrl(landedUrl, targetOrigin) || landedUrl;
            discoveredUrls.add(cleanLanded);
            visitedUrls.add(cleanLanded);
          }
        } catch (err) {
          const reason = err instanceof Error ? err.message : 'Navigation failed or timed out';
          infrastructureErrorCount += 1;
          blockedPages.push({
            url: nextItem.url,
            reason,
            status: httpStatus || undefined,
            reachStatus: 'TARGET_UNAVAILABLE',
          });
          const navFailTcId = `tc_nav_blocked_${Date.now()}_${testedPages.length}`;
          const ev = await evidenceManager.captureViewport({
            page: workerPage,
            pageUrl: nextItem.url,
            viewport: viewportLabel,
            label: `Diagnostic: Unreachable route (${nextItem.url})`,
            evidenceCategory: 'diagnostic',
            interactionStep: `Navigate to ${nextItem.url}`,
            testCaseId: navFailTcId,
            dedupeAcrossScan: false,
          });
          recordOutcome({
            testCase: {
              id: navFailTcId,
              scanRunId: session.scanId,
              title: `Page Reachability (${new URL(nextItem.url).pathname || '/'})`,
              category: 'links',
              description: `Navigate to ${nextItem.url} and verify HTTP availability.`,
              priority: nextItem.depth === 0 ? 'critical' : 'medium',
              proposedBy: 'deterministic',
              targetUrl: nextItem.url,
            },
            testCode: nextTestCode(),
            status: 'blocked',
            severity: nextItem.depth === 0 ? 'high' : 'medium',
            steps: [`Navigate browser to ${nextItem.url}`],
            expectedResult: 'Page resolves cleanly with HTTP < 400.',
            actualResult: `Target unreachable or browser navigation failed: ${reason}`,
            suggestedResolution: 'Verify server reachability, DNS resolution, TLS configuration, and link targets.',
            durationMs: Date.now() - pageWindowStartTime,
            evidenceId: ev?.evidenceId,
          });
          if (nextItem.depth === 0) {
            targetReachStatus = 'TARGET_UNAVAILABLE';
            rootBlockedUrl = nextItem.url;
            rootBlockedStatus = httpStatus;
            rootBlockedDetection = {
              status: 'TARGET_UNAVAILABLE',
              blocked: true,
              confidence: 'high',
              reason: `Target homepage could not be loaded: ${reason}`,
              whatHappened: 'The browser could not load the target website URL.',
              browserDisplayed: `Navigation error: ${reason.slice(0, 220)}`,
              indicators: [`navigation_error: ${reason.slice(0, 120)}`],
              humanInterventionPossible: false,
            };
            blockedTargetDetails = buildBlockedTargetDetails({
              url: nextItem.url,
              httpStatus,
              detection: rootBlockedDetection,
              diagnosticEvidenceId: ev?.evidenceId,
            });
          }
          return;
        }

        // CRITICAL: Check for anti-bot verification, CAPTCHA, access denied, rate limits, maintenance, or empty interstitials
        // BEFORE capturing normal screenshots, crawling, or running navigation/a11y/network bug assertions!
        let interstitialCheck = await inspectPageInterstitial({
          page: workerPage,
          requestedUrl: nextItem.url,
          httpStatus,
          redirectChain,
        });

        if (interstitialCheck.blocked && nextItem.depth === 0) {
          const diagTcId = `tc_interstitial_${Date.now()}`;
          const diagEv = await evidenceManager.captureViewport({
            page: workerPage,
            pageUrl: landedUrl,
            viewport: viewportLabel,
            label: `Diagnostic: ${interstitialCheck.status} on ${new URL(landedUrl).pathname || '/'}`,
            evidenceCategory: 'diagnostic',
            interactionStep: `Initial navigation to ${nextItem.url} intercepted by ${interstitialCheck.status}`,
            testCaseId: diagTcId,
            dedupeAcrossScan: false,
          });

          const details = buildBlockedTargetDetails({
            url: landedUrl,
            requestedUrl: nextItem.url,
            httpStatus,
            detection: interstitialCheck,
            diagnosticEvidenceId: diagEv?.evidenceId,
          });

          // If human verification is applicable, pause and preserve live browser session so operator can resolve or re-check
          if (interstitialCheck.humanInterventionPossible) {
            session.awaitingHuman = true;
            session.status = 'awaiting_human';
            session.humanAction = undefined;

            emitEvent(session, {
              type: 'human_intervention',
              status: 'awaiting_human',
              currentPage: landedUrl,
              currentActivity: `Paused — ${interstitialCheck.status.replace(/_/g, ' ')}`,
              currentInteraction: 'Preserving browser session for authorized human verification or abort',
              interventionReason: `${interstitialCheck.whatHappened} Note: In headless server environments, interactive browser input requires an attached authorized session. Once cleared (or if the challenge auto-resolves), click "Re-check Target Website" to verify the real page loaded.`,
              targetReachStatus: interstitialCheck.status,
              blockedDetails: details,
              logMessage: `Detected ${interstitialCheck.status} on ${landedUrl}. Pausing scan and preserving browser session.`,
              logLevel: 'warn',
            });

            const humanWaitMs = input.internalHumanTimeoutMs ?? 120_000;
            const action = await new Promise<'continue' | 'cancel' | 'timeout'>((resolve) => {
              let settled = false;
              const timer = setTimeout(() => {
                if (!settled) {
                  settled = true;
                  session.awaitingHuman = false;
                  session.humanResolver = undefined;
                  resolve('timeout');
                }
              }, humanWaitMs);
              session.humanResolver = (act) => {
                if (!settled) {
                  settled = true;
                  clearTimeout(timer);
                  resolve(act);
                }
              };
            });

            if (action === 'continue' && !session.cancelled) {
              emitEvent(session, {
                type: 'log',
                currentPage: landedUrl,
                logMessage: 'Re-inspecting target website to verify real content loaded before resuming crawl...',
                logLevel: 'info',
              });
              try {
                // First re-check the live page (in case challenge auto-resolved in preserved session)
                await workerPage.waitForTimeout(600);
                let retryHttpStatus = httpStatus;
                let recheck = await inspectPageInterstitial({
                  page: workerPage,
                  requestedUrl: nextItem.url,
                  httpStatus: retryHttpStatus,
                  redirectChain,
                });
                // If still showing challenge, attempt one fresh reload against the preserved browser context
                if (recheck.blocked) {
                  await ensureSafeUrl(nextItem.url);
                  const retryResp = await workerPage.goto(nextItem.url, {
                    waitUntil: 'domcontentloaded',
                    timeout: 24_000,
                  });
                  retryHttpStatus = retryResp?.status() ?? 200;
                  await waitForMeaningfulRender(workerPage, true);
                  landedUrl = workerPage.url();
                  recheck = await inspectPageInterstitial({
                    page: workerPage,
                    requestedUrl: nextItem.url,
                    httpStatus: retryHttpStatus,
                    redirectChain,
                  });
                }
                httpStatus = retryHttpStatus;
                interstitialCheck = recheck;
              } catch {
                // Keep original blocked interstitial result
              }
            }
          }

          if (interstitialCheck.blocked) {
            targetReachStatus = interstitialCheck.status;
            rootBlockedDetection = interstitialCheck;
            rootBlockedUrl = landedUrl;
            rootBlockedStatus = httpStatus;
            blockedTargetDetails = buildBlockedTargetDetails({
              url: landedUrl,
              requestedUrl: nextItem.url,
              httpStatus,
              detection: interstitialCheck,
              diagnosticEvidenceId: diagEv?.evidenceId,
            });
            blockedPages.push({
              url: landedUrl,
              reason: interstitialCheck.reason,
              status: httpStatus,
              reachStatus: interstitialCheck.status,
            });

            recordOutcome({
              testCase: {
                id: diagTcId,
                scanRunId: session.scanId,
                title: `Target Reachability & Verification Check (${new URL(landedUrl).pathname || '/'})`,
                category: 'links',
                description: `Verify ${nextItem.url} delivers the actual target website instead of an anti-bot verification, CAPTCHA, access-denied, or maintenance interstitial.`,
                priority: 'critical',
                proposedBy: 'deterministic',
                targetUrl: landedUrl,
              },
              testCode: nextTestCode(),
              status: 'blocked',
              severity: 'informational',
              steps: [
                `Navigate to ${nextItem.url} (HTTP ${httpStatus})`,
                'Inspect title, visible body text, DOM challenge markers, CAPTCHA widgets, and redirect behavior',
                `Result: ${interstitialCheck.status}`,
              ],
              expectedResult: 'Actual target website content loads cleanly without verification gates.',
              actualResult: `${interstitialCheck.reason} Browser displayed: ${interstitialCheck.browserDisplayed}. Indicators: ${interstitialCheck.indicators.join(', ')}.`,
              suggestedResolution: interstitialCheck.humanInterventionPossible
                ? 'Obtain authorized access or allowlist the QA runner, or complete verification in an authorized interactive browser session and re-scan.'
                : 'Resolve server access restrictions, rate limits, or maintenance status before re-scanning.',
              durationMs: Date.now() - pageWindowStartTime,
              evidenceId: diagEv?.evidenceId,
            });
            return;
          }
        }

        if (interstitialCheck.blocked && nextItem.depth > 0) {
          blockedPages.push({
            url: landedUrl,
            reason: interstitialCheck.reason,
            status: httpStatus,
            reachStatus: interstitialCheck.status,
          });
          const blockTcId = `tc_page_blocked_${Date.now()}_${testedPages.length}`;
          const ev = await evidenceManager.captureViewport({
            page: workerPage,
            pageUrl: landedUrl,
            viewport: viewportLabel,
            label: `Diagnostic: ${interstitialCheck.status} (${httpStatus}) on ${new URL(landedUrl).pathname}`,
            evidenceCategory: 'diagnostic',
            interactionStep: `Open ${landedUrl}`,
            testCaseId: blockTcId,
            dedupeAcrossScan: false,
          });
          const isHttpDefect =
            interstitialCheck.status === 'TARGET_UNAVAILABLE' && httpStatus >= 400;
          recordOutcome({
            testCase: {
              id: blockTcId,
              scanRunId: session.scanId,
              title: `Route Availability & Content Render (${new URL(landedUrl).pathname || '/'})`,
              category: 'links',
              description: `Verify ${landedUrl} renders meaningful content without HTTP error or interstitial block.`,
              priority: httpStatus >= 500 ? 'high' : 'medium',
              proposedBy: 'deterministic',
              targetUrl: landedUrl,
            },
            testCode: nextTestCode(),
            status: isHttpDefect ? 'failed' : 'blocked',
            severity: isHttpDefect ? (httpStatus >= 500 ? 'critical' : 'high') : 'informational',
            steps: [`Navigate to ${landedUrl}`, 'Check HTTP status and interstitial indicators'],
            expectedResult: 'HTTP status < 400 and real website content rendered.',
            actualResult: `${interstitialCheck.reason} Browser displayed: ${interstitialCheck.browserDisplayed}`,
            suggestedResolution: isHttpDefect
              ? 'Fix broken internal route or server handler.'
              : 'Ensure this route is accessible without bot challenges or access restrictions.',
            durationMs: Date.now() - pageWindowStartTime,
            evidenceId: ev?.evidenceId,
            bug: isHttpDefect
              ? {
                  title: `Broken internal route returning HTTP ${httpStatus} (${new URL(landedUrl).pathname})`,
                  description: `Crawling discovered internal URL ${landedUrl}, which responded with HTTP ${httpStatus} (${interstitialCheck.reason}).`,
                  severity: httpStatus >= 500 ? 'critical' : 'high',
                  status: 'confirmed',
                  category: 'links',
                  pageUrl: landedUrl,
                  affectedElement: 'Internal route / link target',
                  reproductionSteps: [
                    `Navigate directly to ${landedUrl}`,
                    `Inspect HTTP status ${httpStatus}`,
                  ],
                  expectedBehavior: 'Internal discovered route loads with HTTP 200.',
                  actualBehavior: `Server returned HTTP ${httpStatus}: ${interstitialCheck.reason}`,
                  confidenceLevel: 'high',
                  recommendation:
                    'Update broken internal href references or restore missing route handlers.',
                }
              : undefined,
          });
          return;
        }

        // Lazy scroll + interaction-revealed nav/submenu discovery (ONLY on verified target website pages!)
        await scrollPageForLazyLoad(workerPage, nextItem.depth === 0 ? 4 : 2);
        const revealedLinks =
          nextItem.depth <= 1
            ? await revealInteractiveDiscoveryLinks(workerPage, targetOrigin, landedUrl)
            : [];
        const snapshot = await extractPageDiscovery(workerPage, targetOrigin, landedUrl);

        if (revealedLinks.length > 0) {
          const existingSet = new Set(snapshot.links.map((l) => l.url));
          for (const rl of revealedLinks) {
            if (!existingSet.has(rl.url)) {
              existingSet.add(rl.url);
              snapshot.links.push(rl);
            }
          }
          snapshot.links.sort((a, b) => b.priority - a.priority);
        }

        // Healthy rendered page — queue discovered children
        enqueueDiscoveredLinks(snapshot.links, nextItem.depth, snapshot.rejectedLinks);

        for (const sInput of snapshot.searchInputs) {
          if (
            !discoveredSearchInputs.some(
              (x) => x.pageUrl === landedUrl && x.input.selector === sInput.selector,
            )
          ) {
            discoveredSearchInputs.push({ pageUrl: landedUrl, input: sInput });
          }
        }
        for (const sTrig of snapshot.searchTriggers || []) {
          if (
            !discoveredSearchTriggers.some(
              (x) => x.pageUrl === landedUrl && x.selector === sTrig.selector,
            )
          ) {
            discoveredSearchTriggers.push({ pageUrl: landedUrl, ...sTrig });
          }
        }
        for (const trigger of snapshot.authTriggers) {
          const candidateUrl = trigger.href || landedUrl;
          const key = `${candidateUrl}|${trigger.text.toLowerCase()}`;
          if (!authCandidatesMap.has(key)) {
            authCandidatesMap.set(key, {
              url: candidateUrl,
              sourcePageUrl: landedUrl,
              triggerSelector: trigger.selector,
              triggerText: trigger.text,
            });
          }
        }
        if (snapshot.isLikelyAuthPage) {
          authCandidatesMap.set(`form:${landedUrl}`, {
            url: landedUrl,
            sourcePageUrl: landedUrl,
            triggerText: snapshot.title || 'Login Form',
          });
        }

        if (nextItem.depth === 0 && !homepageSnapshot) {
          homepageSnapshot = snapshot;
        }

        crawledInventory.push({
          url: landedUrl,
          title: snapshot.title,
          headings: snapshot.headings.slice(0, 4),
          navCount: snapshot.links.filter((l) => l.source === 'nav' || l.source === 'submenu').length,
          controlCount: snapshot.controls.length,
          formCount: snapshot.forms.length,
        });

        const pageChecksBefore = testResults.length;
        const evCountBefore = evidenceManager.count();

        // Guaranteed per-page unique screenshot (dedupeAcrossScan: false so every visited page has its own capture)
        const routeShort = new URL(landedUrl).pathname || '/';
        const pageShot = await evidenceManager.captureViewport({
          page: workerPage,
          pageUrl: landedUrl,
          viewport: viewportLabel,
          label:
            nextItem.depth === 0
              ? `Homepage viewport (${snapshot.title.slice(0, 55)})`
              : `Explored page: ${routeShort} (${snapshot.title.slice(0, 50)})`,
          evidenceCategory: 'initial',
          interactionStep: `Render page ${landedUrl}`,
          dedupeAcrossScan: false,
        });

        if (nextItem.depth === 0) {
          await evidenceManager.captureFullPage({
            page: workerPage,
            pageUrl: landedUrl,
            viewport: viewportLabel,
            label: `Homepage full-page overview (${snapshot.title.slice(0, 55)})`,
            evidenceCategory: 'full-page',
            interactionStep: 'Capture full scrollable layout of landing page',
          });
        }

        recordOutcome({
          testCase: {
            id: `tc_page_render_${Date.now()}_${testedPages.length + 1}`,
            scanRunId: session.scanId,
            title:
              nextItem.depth === 0
                ? `Homepage Load & DOM Hydration (${routeShort})`
                : `Internal Page Exploration & Render (${routeShort})`,
            category: 'links',
            description: `Navigate to ${landedUrl}, await image/DOM hydration, and verify content rendering.`,
            priority: nextItem.depth === 0 ? 'critical' : 'medium',
            proposedBy: 'deterministic',
            targetUrl: landedUrl,
          },
          testCode: nextTestCode(),
          status: 'passed',
          severity: 'low',
          steps: [
            `Navigate to ${landedUrl} (HTTP ${httpStatus})`,
            'Await DOM render stabilization and scroll lazy-loaded sections',
            `Verify title ("${snapshot.title.slice(0, 60)}") and interactive DOM discovery`,
          ],
          expectedResult: 'Page loads with HTTP < 400 and renders interactive content.',
          actualResult: `HTTP ${httpStatus}, title "${snapshot.title.slice(0, 80)}", ${snapshot.links.length} internal links, ${snapshot.controls.length} interactive controls, ${snapshot.imageCount} images.`,
          suggestedResolution: 'Page loaded and rendered cleanly.',
          durationMs: Date.now() - pageWindowStartTime,
          evidenceId: pageShot?.evidenceId,
        });

        // Navigation menu + link destination audit on homepage & top primary nav pages
        if (nextItem.depth === 0 || (isDeep && testedPages.length < 3)) {
          await runNavigationMenuAudit({
            page: workerPage,
            pageUrl: landedUrl,
            snapshot,
            deps: workerDeps,
          });
        }

        // Interactive Controls Audit on every visited page
        const controlsOutcome = await runPageInteractiveControlsAudit({
          page: workerPage,
          pageUrl: landedUrl,
          snapshot,
          deps: workerDeps,
          maxControlsToTest: crawlConfig.controlsPerPage,
        });
        totalEligibleInteractions += controlsOutcome.eligible;
        totalInteractionsTested += controlsOutcome.exercised;

        // Non-auth/non-search forms inspection
        let pageFormsTested = 0;
        const extraForms = extractActionableForms(snapshot).slice(0, 2);
        for (const form of extraForms) {
          pageFormsTested += 1;
          totalFormsTested += 1;
          const fTcId = `tc_form_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
          const fStart = Date.now();
          let formResultMsg = `Detected form (${form.inputNames.join(', ') || 'inputs'}) method=${form.method.toUpperCase()}.`;
          if (form.submitSelector) {
            const invalidCount = await workerPage
              .evaluate((sel) => {
                const formEl = document.querySelector(sel) as HTMLFormElement | null;
                return formEl
                  ? formEl.querySelectorAll('input[required], select[required], textarea[required]').length
                  : 0;
              }, form.selector)
              .catch(() => 0);
            formResultMsg += ` Required constraints=${invalidCount}.`;
          }
          recordOutcome({
            testCase: {
              id: fTcId,
              scanRunId: session.scanId,
              title: `Form Structure & Constraints (${routeShort})`,
              category: 'forms',
              description: `Inspect interactive form fields and validation attributes on ${landedUrl}.`,
              priority: 'medium',
              proposedBy: 'deterministic',
              targetUrl: landedUrl,
            },
            testCode: nextTestCode(),
            status: 'passed',
            severity: 'low',
            steps: [`Inspect form ${form.selector} on ${landedUrl}`],
            expectedResult: 'Form inputs and constraints render cleanly.',
            actualResult: formResultMsg,
            suggestedResolution: 'Ensure server-side validation mirrors client constraints.',
            durationMs: Math.max(12, Date.now() - fStart),
          });
        }

        // Media, Console & Network checks scoped to THIS page's full observation window
        await runBrokenMediaAndConsoleAndNetworkChecks({
          page: workerPage,
          pageUrl: landedUrl,
          pageWindowStartTime,
          consoleErrors: currentConsoleErrors,
          pageErrors: currentPageErrors,
          actionableNetworkErrors: currentActionableNet,
          deps: workerDeps,
        });

        // Accessibility audit (axe-core) up to budget
        let a11yRanHere = false;
        if (a11yPagesAudited < crawlConfig.maxA11yPages) {
          a11yPagesAudited += 1;
          a11yRanHere = await runAccessibilityAuditOnPage({
            page: workerPage,
            pageUrl: landedUrl,
            deps: workerDeps,
          });
        }

        const interactionsRan =
          controlsOutcome.exercised > 0 || pageFormsTested > 0 || nextItem.depth === 0;
        const pageState: TestedPageSummary['state'] =
          interactionsRan && (a11yRanHere || a11yPagesAudited > 0)
            ? 'fully_tested'
            : interactionsRan
              ? 'interactions_tested'
              : 'rendered';

        const checksExecutedHere = testResults.length - pageChecksBefore;
        const screenshotsHere = Math.max(1, evidenceManager.count() - evCountBefore);
        testedPages.push({
          url: landedUrl,
          title: snapshot.title,
          status: httpStatus,
          depth: nextItem.depth,
          tested: true,
          state: pageState,
          rendered: true,
          interactionsTested: interactionsRan,
          accessibilityTested: a11yRanHere,
          formsTested: pageFormsTested,
          screenshotCount: screenshotsHere,
          durationMs: Date.now() - pageWindowStartTime,
          checksRun: checksExecutedHere,
        });
      } finally {
        workerPage.off('response', onRedirectResponse);
        workerPage.off('console', onConsole);
        workerPage.off('pageerror', onPageError);
        workerPage.off('response', onResponse);
        workerPage.off('requestfailed', onRequestFailed);
      }
    };

    // PHASE 1A: Explore Homepage first on Worker 0 so origin & high-priority nav links seed the queue
    const primaryPage = await context.newPage();
    const rootItem = queue.shift()!;
    visitedUrls.add(rootItem.url);
    claimedPageCount += 1;
    await runPageVisit(primaryPage, rootItem, 0);

    // CRITICAL SHORT-CIRCUIT: If the primary target website was NOT reached (anti-bot verification, CAPTCHA,
    // access denied, rate limit, maintenance, or unavailable), NEVER proceed to crawl/auth/search/a11y/responsive
    // or assign a misleading website quality score or 100% coverage!
    if (targetReachStatus !== 'TARGET_WEBSITE_REACHED' || testedPages.length === 0) {
      const effectiveOutcome: ScanOutcomeStatus = mapReachStatusToOutcome(targetReachStatus);
      const evidence = evidenceManager.getAll();
      const diagnosticEvidenceCount = evidence.filter((e) => e.evidenceCategory === 'diagnostic').length;
      const blockedReasonSummary =
        rootBlockedDetection?.reason ||
        blockedTargetDetails?.whatHappened ||
        'Target website content could not be accessed.';
      const skippedList = Array.from(skippedPagesMap.values());

      const blockedAuthOutcome: AuthTestOutcome = {
        authDetected: false,
        authSurfaceUrls: [],
        credentialsSupplied: Boolean(input.authCredentials?.username && input.authCredentials?.password),
        authStatus: 'unavailable',
        checksExecuted: ['Authentication discovery skipped — target website was not accessible.'],
        summary: AUTH_DISCOVERY_UNAVAILABLE_MSG,
      };
      latestAuthOutcome = blockedAuthOutcome;

      const blockedSummary: CrawlerCoverageSummary = {
        discoveredUrls: [],
        testedPages: [],
        blockedPages: blockedPages.slice(0, 50),
        skippedPages: skippedList.slice(0, 150),
        queuedCount: 0,
        remainingCount: 0,
        crawlCompletionPercent: 0,
        discoveryCompletionPercent: 0,
        websitePageCoveragePercent: null,
        websitePageCoverageMessage: WEBSITE_COVERAGE_UNAVAILABLE_MSG,
        testCoveragePercent: null,
        functionalCoveragePercent: null,
        accessibilityCoveragePercent: null,
        eligibleDiscoveredPages: 0,
        eligibleInteractionsDiscovered: 0,
        interactionsTestedCount: 0,
        eligibleAccessibilityPages: 0,
        pagesDiscoveredCount: 0,
        pagesVisitedCount: 0,
        pagesRenderedCount: 0,
        pagesWithInteractions: 0,
        pagesWithAccessibility: 0,
        formsTestedCount: 0,
        evidenceCount: evidence.length,
        diagnosticEvidenceCount,
        diagnosticCount: testResults.filter((r) => r.status === 'blocked').length,
        infrastructureErrorCount,
        coveragePercent: 0,
        passRatePercent: 0,
        qualityScoreAvailable: false,
        qualityScoreReason: QUALITY_SCORE_UNAVAILABLE_MSG,
        targetReachStatus,
        scanOutcome: effectiveOutcome,
        ...(blockedTargetDetails ? { blockedDetails: blockedTargetDetails } : {}),
        coverageLimitations: [
          WEBSITE_COVERAGE_UNAVAILABLE_MSG,
          QUALITY_SCORE_UNAVAILABLE_MSG,
          AUTH_DISCOVERY_UNAVAILABLE_MSG,
          blockedReasonSummary,
        ],
        maxPagesConfigured: crawlConfig.maxPages,
        maxDepthConfigured: crawlConfig.maxDepth,
        maxConcurrencyConfigured: crawlConfig.maxConcurrency,
        maxExecutionTimeMs: crawlConfig.maxExecutionTimeMs,
        elapsedMs: Date.now() - session.startedAt,
        interactionCategories: Array.from(interactionCategories),
        viewportsTested: [],
        authCoverage: blockedAuthOutcome,
        networkObservations: Array.from(networkObservations).slice(0, 25),
      };

      const reachStatusForAdvice = targetReachStatus as TargetReachStatus;
      const blockedAiSummary = {
        executiveSummary: `Scan stopped because the target website (${rootBlockedUrl || normalizedUrl}) could not be verified or accessed (${reachStatusForAdvice}). ${blockedReasonSummary} ${WEBSITE_COVERAGE_UNAVAILABLE_MSG} ${QUALITY_SCORE_UNAVAILABLE_MSG}`,
        recommendations: [
          {
            priority: 'Immediate' as const,
            title: 'Authorize or unblock automated QA access',
            detail:
              reachStatusForAdvice === 'VERIFICATION_REQUIRED' ||
              reachStatusForAdvice === 'CAPTCHA_REQUIRED'
                ? 'Allowlist the authorized QA testing runner or complete verification inside an authorized interactive browser session before re-running this scan.'
                : 'Check server availability, HTTP firewall rules, rate limits, and maintenance status for the target domain.',
          },
        ],
        conclusion: `No real website QA audit was completed because the browser reached ${reachStatusForAdvice} (HTTP ${rootBlockedStatus ?? 0}). Diagnostic evidence is preserved separately and no website quality score was assigned.`,
      };

      session.status = effectiveOutcome === 'failed' ? 'failed' : 'completed';
      session.awaitingHuman = false;
      session.resultSnapshot = {
        testCases,
        testResults,
        bugFindings,
        evidence,
        pagesDiscovered: 0,
        pagesTested: 0,
        crawlerSummary: blockedSummary,
        aiSummary: blockedAiSummary,
      };

      emitEvent(session, {
        type: effectiveOutcome === 'failed' ? 'failed' : 'completed',
        status: session.status,
        scanOutcome: effectiveOutcome,
        targetReachStatus,
        qualityScoreAvailable: false,
        qualityScoreReason: QUALITY_SCORE_UNAVAILABLE_MSG,
        blockedDetails: blockedTargetDetails,
        progressPercent: 100,
        pagesDiscovered: 0,
        pagesCompleted: 0,
        pagesRemaining: 0,
        pagesSkipped: skippedList.length,
        crawlCompletionPercent: 0,
        coveragePercent: 0,
        passedCount,
        failedCount,
        blockedCount,
        skippedCount,
        criticalCount,
        highCount,
        mediumCount,
        lowCount,
        infoCount,
        qualityScore: 0,
        executionMode,
        browserVersion,
        currentActivity: `Scan stopped — ${effectiveOutcome.replace(/_/g, ' ')}`,
        currentInteraction: blockedReasonSummary,
        aiSummary: blockedAiSummary.executiveSummary,
        crawlerSummary: blockedSummary,
        errorMessage: effectiveOutcome === 'failed' ? blockedReasonSummary : undefined,
        logMessage: `Scan stopped (${effectiveOutcome.replace(/_/g, ' ')}): ${blockedReasonSummary} ${QUALITY_SCORE_UNAVAILABLE_MSG}`,
        logLevel: 'warn',
      });
      return;
    }

    // PHASE 1B: Concurrent Queue Scheduler (maxConcurrency workers, default 2 in Deep Scan)
    const workerPages: Page[] = [primaryPage];
    for (let w = 1; w < crawlConfig.maxConcurrency; w += 1) {
      workerPages.push(await context.newPage());
    }

    let activeWorkers = 0;

    const claimNextQueueItem = (): CrawlQueueItem | null => {
      while (queue.length > 0) {
        if (claimedPageCount >= crawlConfig.maxPages) return null;
        queue.sort((a, b) => b.priority - a.priority || a.depth - b.depth);
        const candidate = queue.shift()!;
        if (visitedUrls.has(candidate.url)) {
          recordSkip(candidate.url, 'duplicate_normalized_url', candidate.source);
          continue;
        }
        if (candidate.depth > crawlConfig.maxDepth) {
          recordSkip(candidate.url, 'max_depth_exceeded', candidate.source);
          continue;
        }
        if (isDisallowedByRobots(candidate.url)) {
          recordSkip(candidate.url, 'disallowed_by_robots', candidate.source);
          continue;
        }
        const patternKey = getRoutePatternKey(candidate.url);
        const seenPatternCount = routePatternCounts.get(patternKey) || 0;
        const patternLimit = patternKey.includes(':') ? 2 : 3;
        if (seenPatternCount >= patternLimit && candidate.depth > 0) {
          recordSkip(candidate.url, 'route_pattern_cap', candidate.source);
          continue;
        }

        visitedUrls.add(candidate.url);
        routePatternCounts.set(patternKey, seenPatternCount + 1);
        claimedPageCount += 1;
        return candidate;
      }
      return null;
    };

    const runWorkerLoop = async (workerPage: Page, workerId: number) => {
      while (true) {
        await waitIfPausedOrCancelled(session, crawlConfig.maxExecutionTimeMs);

        if (Date.now() - session.startedAt > maxCrawlDeadlineMs && testedPages.length >= 2) {
          if (!crawlDeadlineNotified) {
            crawlDeadlineNotified = true;
            emitEvent(session, {
              type: 'log',
              logMessage: 'Crawl time budget reached; finishing active pages and running Auth, Search, AI, and Responsive suites.',
              logLevel: 'warn',
            });
          }
          break;
        }

        if (claimedPageCount >= crawlConfig.maxPages) {
          break;
        }

        const item = claimNextQueueItem();
        if (!item) {
          if (activeWorkers === 0) break;
          await new Promise((r) => setTimeout(r, 120));
          continue;
        }

        activeWorkers += 1;
        try {
          await runPageVisit(workerPage, item, workerId);
        } finally {
          activeWorkers -= 1;
        }
      }
    };

    await Promise.all(workerPages.map((wp, idx) => runWorkerLoop(wp, idx)));

    // Close extra concurrent worker pages cleanly while retaining primaryPage for Phase 3–5
    for (let i = 1; i < workerPages.length; i += 1) {
      await workerPages[i].close().catch(() => {});
    }

    // Account accurately for all remaining unvisited queued items in skippedPages
    const terminationSkipReason = crawlDeadlineNotified ? 'time_budget_limit' : 'max_pages_limit';
    while (queue.length > 0) {
      const leftover = queue.shift()!;
      if (!visitedUrls.has(leftover.url)) {
        recordSkip(leftover.url, terminationSkipReason, leftover.source);
      }
    }

    // Create shared single-page deps for Search, Auth, AI, and Responsive suites
    let sharedActiveUrl = normalizedUrl;
    const sharedDeps: InteractionTesterDeps = {
      scanId: session.scanId,
      targetOrigin,
      viewportLabel,
      evidenceManager,
      allowLoopbackForTest: input.internalAllowLoopback,
      onProgress: (msg) => {
        emitEvent(session, {
          type: 'progress',
          currentPage: sharedActiveUrl,
          currentInteraction: msg,
          currentActivity: msg,
          pagesDiscovered: discoveredUrls.size,
          pagesCompleted: testedPages.length,
          pagesRemaining: Math.max(0, discoveredUrls.size - visitedUrls.size),
          pagesSkipped: skippedPagesMap.size,
        });
      },
      nextTestCode,
      recordTestOutcome: recordOutcome,
      dedupeBugKeys,
    };

    // PHASE 3: Search Workflow Verification
    await waitIfPausedOrCancelled(session, crawlConfig.maxExecutionTimeMs);
    if (discoveredSearchInputs.length === 0 && discoveredSearchTriggers.length > 0) {
      const trig = discoveredSearchTriggers[0];
      try {
        sharedActiveUrl = trig.pageUrl;
        emitEvent(session, {
          type: 'progress',
          progressPercent: 72,
          currentPage: trig.pageUrl,
          currentActivity: 'Opening site search bar / search route',
          currentInteraction: `Activating search trigger "${trig.text}" (${trig.selector})`,
          pagesDiscovered: discoveredUrls.size,
          pagesCompleted: testedPages.length,
        });
        if (trig.href && trig.href.startsWith('http')) {
          await ensureSafeUrl(trig.href);
          await primaryPage.goto(trig.href, { waitUntil: 'domcontentloaded', timeout: 18_000 });
        } else {
          await ensureSafeUrl(trig.pageUrl);
          if (primaryPage.url() !== trig.pageUrl) {
            await primaryPage.goto(trig.pageUrl, { waitUntil: 'domcontentloaded', timeout: 18_000 });
          }
          await primaryPage.locator(trig.selector).first().click({ timeout: 3500 }).catch(() => {});
        }
        await primaryPage.waitForTimeout(600);
        const revealed = await extractPageDiscovery(primaryPage, targetOrigin, primaryPage.url());
        for (const sInput of revealed.searchInputs) {
          discoveredSearchInputs.push({ pageUrl: primaryPage.url(), input: sInput });
        }
      } catch {
        // Ignore non-interactable search trigger
      }
    }

    if (discoveredSearchInputs.length > 0) {
      sharedActiveUrl = discoveredSearchInputs[0].pageUrl;
      emitEvent(session, {
        type: 'progress',
        progressPercent: 74,
        currentPage: discoveredSearchInputs[0].pageUrl,
        currentActivity: 'Verifying Search Input & Result Rendering',
        currentInteraction: `Submitting search query on ${discoveredSearchInputs[0].pageUrl}`,
        pagesDiscovered: discoveredUrls.size,
        pagesCompleted: testedPages.length,
      });
      await runSearchWorkflowAudit({
        page: primaryPage,
        searchPageUrl: discoveredSearchInputs[0].pageUrl,
        searchInput: discoveredSearchInputs[0].input,
        deps: sharedDeps,
      });
    }

    // PHASE 4: Authentication Suite
    await waitIfPausedOrCancelled(session, crawlConfig.maxExecutionTimeMs);
    emitEvent(session, {
      type: 'progress',
      progressPercent: 79,
      currentPage: normalizedUrl,
      currentActivity: 'Testing Authentication Surfaces & Validation',
      currentInteraction: 'Inspecting login, registration, masking, and password reset flows',
      pagesDiscovered: discoveredUrls.size,
      pagesCompleted: testedPages.length,
    });

    const authOutcome = await runAuthenticationSuite({
      scanId: session.scanId,
      viewportLabel,
      page: primaryPage,
      evidenceManager,
      authCandidates: Array.from(authCandidatesMap.values()),
      allowLoopbackForTest: input.internalAllowLoopback,
      credentials: input.authCredentials,
      onProgress: (msg) =>
        emitEvent(session, {
          type: 'progress',
          currentActivity: 'Testing Authentication Flows',
          currentInteraction: msg,
          pagesDiscovered: discoveredUrls.size,
          pagesCompleted: testedPages.length,
        }),
      recordTestOutcome: recordOutcome,
      nextTestCode,
    });
    latestAuthOutcome = authOutcome;

    // PHASE 5: Gemini Multi-Page Smart Test Planner
    await waitIfPausedOrCancelled(session, crawlConfig.maxExecutionTimeMs);
    emitEvent(session, {
      type: 'progress',
      progressPercent: 84,
      currentActivity: 'Generating & Executing Multi-Page AI QA Journeys',
      currentInteraction: 'Analyzing crawled DOM inventory with Gemini',
      pagesDiscovered: discoveredUrls.size,
      pagesCompleted: testedPages.length,
    });

    const rootSnap = homepageSnapshot as PageDiscoverySnapshot | null;
    const plannerDiscovery: DiscoveredSiteContext = {
      targetUrl: normalizedUrl,
      pageTitle: rootSnap?.title || normalizedUrl,
      headings: rootSnap?.headings || [],
      navLinks: (rootSnap?.links || []).slice(0, 14).map((l) => ({ text: l.text, href: l.url })),
      buttons: (rootSnap?.controls || []).slice(0, 14).map((c) => ({ text: c.text, type: c.kind })),
      forms: (rootSnap?.forms || []).slice(0, 6).map((f) => ({
        action: f.action,
        inputNames: f.inputNames,
        hasPassword: f.hasPassword,
        hasSearch: f.hasSearch,
      })),
      imageCount: rootSnap?.imageCount || 0,
      crawledPages: crawledInventory.slice(0, 20),
      hasSearch: discoveredSearchInputs.length > 0,
      hasAuth: authOutcome.authDetected,
    };

    const planned = await planTestScenariosWithGemini(plannerDiscovery, input.scanMode, input.instructions);
    if (planned.scenarios.length > 0) {
      emitEvent(session, {
        type: 'log',
        logMessage: planned.plannerNote,
        logLevel: 'info',
      });

      let aiErrors: string[] = [];
      let aiConsole: string[] = [];
      const onAiErr = (err: Error) => aiErrors.push(`${err.name}: ${err.message}`.slice(0, 300));
      const onAiConsole = (msg: { type: () => string; text: () => string }) => {
        if (msg.type() === 'error') aiConsole.push(msg.text().trim().slice(0, 300));
      };
      primaryPage.on('pageerror', onAiErr);
      primaryPage.on('console', onAiConsole);

      try {
        for (const sc of planned.scenarios.slice(0, isDeep ? 4 : 2)) {
          if (Date.now() - session.startedAt > crawlConfig.maxExecutionTimeMs - 45_000) {
            break;
          }
          await waitIfPausedOrCancelled(session, crawlConfig.maxExecutionTimeMs);
          const tAi = Date.now();
          const resolvedScenarioUrl =
            normalizeCrawlUrl(sc.targetUrl, targetOrigin, normalizedUrl) ||
            crawledInventory[Math.min(crawledInventory.length - 1, 1)]?.url ||
            normalizedUrl;

          sharedActiveUrl = resolvedScenarioUrl;
          aiErrors = [];
          aiConsole = [];

          try {
            await ensureSafeUrl(resolvedScenarioUrl);
            const resp = await primaryPage.goto(resolvedScenarioUrl, {
              waitUntil: 'domcontentloaded',
              timeout: 18_000,
            });
            const st = resp?.status() ?? 200;
            await waitForMeaningfulRender(primaryPage, false);
            await ensureSafeUrl(primaryPage.url());

            let actionNote = `Verified route HTTP ${st}`;
            if (sc.selectorHint) {
              const loc = primaryPage.locator(sc.selectorHint).first();
              if ((await loc.count()) > 0 && (await loc.isVisible().catch(() => false))) {
                if (sc.actionType === 'click' || sc.actionType === 'menu') {
                  await loc.click({ timeout: 3000 }).catch(() => {});
                  await primaryPage.waitForTimeout(400);
                  actionNote += `; activated ${sc.selectorHint}`;
                }
              }
            }

            const ev =
              sc.selectorHint && (sc.actionType === 'click' || sc.actionType === 'menu')
                ? await evidenceManager.captureTargetedElement({
                    page: primaryPage,
                    pageUrl: primaryPage.url(),
                    viewport: viewportLabel,
                    label: `AI Journey: ${sc.title.slice(0, 60)}`,
                    evidenceCategory: 'interaction',
                    interactionStep: sc.actionHint,
                    selector: sc.selectorHint,
                    highlightColor: '#2563EB',
                    dedupeAcrossScan: false,
                  })
                : await evidenceManager.captureViewport({
                    page: primaryPage,
                    pageUrl: primaryPage.url(),
                    viewport: viewportLabel,
                    label: `AI Journey: ${sc.title.slice(0, 60)}`,
                    evidenceCategory: 'interaction',
                    interactionStep: sc.actionHint,
                    dedupeAcrossScan: false,
                  });

            const ok = st < 400 && aiErrors.length === 0;
            recordOutcome({
              testCase: {
                id: `tc_ai_${Date.now()}_${Math.floor(Math.random() * 1000)}`,
                scanRunId: session.scanId,
                title: sc.title,
                category: sc.category,
                description: sc.description,
                priority: sc.priority,
                proposedBy: 'gemini',
                targetUrl: primaryPage.url(),
              },
              testCode: nextTestCode(),
              status: ok ? 'passed' : 'failed',
              severity: ok ? 'low' : 'high',
              steps: [
                `AI Planner (${sc.priority.toUpperCase()}): ${sc.title}`,
                `Navigate to ${resolvedScenarioUrl}`,
                sc.actionHint,
              ],
              expectedResult: 'Journey executes cleanly without HTTP >= 400 or uncaught JS crashes.',
              actualResult: `${actionNote}; uncaughtPageErrors=${aiErrors.length}; consoleErrors=${aiConsole.length}.`,
              suggestedResolution: ok
                ? 'Scenario verified cleanly.'
                : 'Inspect failing route handler or uncaught runtime error on this workflow.',
              durationMs: Date.now() - tAi,
              evidenceId: ev?.evidenceId,
              consoleLogs: [...aiErrors, ...aiConsole],
              bug: !ok
                ? {
                    title: `AI-planned journey failure: ${sc.title}`,
                    description: `Executing planned scenario on ${primaryPage.url()} encountered HTTP ${st} or uncaught runtime JS errors.`,
                    severity: 'high',
                    status: 'confirmed',
                    category: sc.category,
                    pageUrl: primaryPage.url(),
                    affectedElement: sc.selectorHint || 'Workflow page',
                    reproductionSteps: [`Navigate to ${resolvedScenarioUrl}`, sc.actionHint],
                    expectedBehavior: 'Workflow loads cleanly without HTTP or JS crashes.',
                    actualBehavior: `HTTP ${st}; errors: ${[...aiErrors, ...aiConsole].slice(0, 2).join('; ')}`,
                    browserLogs: [...aiErrors, ...aiConsole],
                    confidenceLevel: 'high',
                    recommendation: 'Resolve route errors or runtime exceptions encountered on this user flow.',
                  }
                : undefined,
            });
          } catch (err) {
            recordOutcome({
              testCase: {
                id: `tc_ai_blk_${Date.now()}_${Math.floor(Math.random() * 1000)}`,
                scanRunId: session.scanId,
                title: sc.title,
                category: sc.category,
                description: sc.description,
                priority: sc.priority,
                proposedBy: 'gemini',
                targetUrl: resolvedScenarioUrl,
              },
              testCode: nextTestCode(),
              status: 'blocked',
              severity: 'low',
              steps: [`Navigate to ${resolvedScenarioUrl}`, sc.actionHint],
              expectedResult: 'Scenario executes cleanly.',
              actualResult: `Scenario blocked: ${err instanceof Error ? err.message : 'navigation failed'}`,
              suggestedResolution: 'Review route accessibility or interactive selector.',
              durationMs: Date.now() - tAi,
            });
          }
        }
      } finally {
        primaryPage.off('pageerror', onAiErr);
        primaryPage.off('console', onAiConsole);
      }
    }

    // PHASE 6: Responsive Multi-Viewport Suite (Desktop, Tablet, Mobile — separate screenshots per viewport!)
    await waitIfPausedOrCancelled(session, crawlConfig.maxExecutionTimeMs);
    emitEvent(session, {
      type: 'progress',
      progressPercent: 89,
      currentActivity: 'Checking Responsive Viewports (Desktop / Tablet / Mobile)',
      currentInteraction: 'Measuring horizontal overflow, media bounds, nav overlap & mobile menus',
      pagesDiscovered: discoveredUrls.size,
      pagesCompleted: testedPages.length,
    });

    const maxRespPages = isDeep ? Math.min(4, testedPages.length) : Math.min(2, testedPages.length);
    const viewportCheckUrls =
      testedPages.length > 0
        ? testedPages.slice(0, maxRespPages).map((p) => p.url)
        : [normalizedUrl];

    const viewportsTested = await runResponsiveViewportSuite({
      context,
      urlsToCheck: viewportCheckUrls,
      viewportMode: input.viewport,
      deps: sharedDeps,
    });
    latestViewportsTested = viewportsTested;

    // PHASE 7: Coverage Package & Honest Quality Score Calculation
    const metrics = computeQualityMetrics({
      results: testResults,
      discoveredCount: discoveredUrls.size,
      testedPagesCount: testedPages.length,
      blockedPagesCount: blockedPages.length,
    });

    const pagesWithInteractions = testedPages.filter((p) => p.interactionsTested).length;
    const pagesWithAccessibility = testedPages.filter((p) => p.accessibilityTested).length;
    const unvisitedRemainingCount = Math.max(0, discoveredUrls.size - visitedUrls.size);
    const skippedList = Array.from(skippedPagesMap.values());
    const evidence = evidenceManager.getAll();
    const diagnosticEvidenceCount = evidence.filter((e) => e.evidenceCategory === 'diagnostic').length;

    const queueTotal = Math.max(1, visitedUrls.size + unvisitedRemainingCount);
    const discoveryCompletionPercent = Math.min(
      100,
      Math.round((visitedUrls.size / queueTotal) * 100),
    );
    const eligibleDiscoveredPages = Math.max(1, discoveredUrls.size);
    const websitePageCoveragePercent = Math.min(
      100,
      Math.round((testedPages.length / eligibleDiscoveredPages) * 100),
    );
    const testCoveragePercent =
      testedPages.length > 0
        ? Math.min(
            100,
            Math.round(
              (testedPages.filter((p) => p.state === 'fully_tested').length / testedPages.length) *
                100,
            ),
          )
        : 0;
    const functionalCoveragePercent =
      totalEligibleInteractions > 0
        ? Math.min(100, Math.round((totalInteractionsTested / totalEligibleInteractions) * 100))
        : null;
    const eligibleAccessibilityPages = Math.max(1, Math.min(testedPages.length, crawlConfig.maxA11yPages));
    const accessibilityCoveragePercent =
      testedPages.length > 0
        ? Math.min(100, Math.round((pagesWithAccessibility / eligibleAccessibilityPages) * 100))
        : 0;

    // Require genuine target reach + at least 2 meaningful non-blocked checks before assigning a numeric score
    const substantiveChecksCount = testResults.filter(
      (r) => r.status === 'passed' || r.status === 'failed',
    ).length;
    const qualityScoreAvailable =
      targetReachStatus === 'TARGET_WEBSITE_REACHED' &&
      testedPages.length >= 1 &&
      substantiveChecksCount >= 2;
    const finalQualityScore = qualityScoreAvailable ? metrics.qualityScore : 0;
    const scanOutcome: ScanOutcomeStatus = !qualityScoreAvailable
      ? 'incomplete'
      : failedCount > 0 || blockedCount > 0
        ? 'completed_with_issues'
        : 'completed';

    const coverageLimitations: string[] = [];
    if (!qualityScoreAvailable) {
      coverageLimitations.push(QUALITY_SCORE_UNAVAILABLE_MSG);
    }
    if (testedPages.length < discoveredUrls.size) {
      coverageLimitations.push(
        `Tested ${testedPages.length} of ${discoveredUrls.size} discovered internal URLs (${websitePageCoveragePercent}% website page coverage); ${unvisitedRemainingCount} discovered URL(s) were not visited (${skippedList.length} logged skip reason(s)).`,
      );
    }
    if (authOutcome.authDetected && !authOutcome.credentialsSupplied) {
      coverageLimitations.push(
        'Authentication gates were only partially tested because authorized session credentials were not supplied.',
      );
    }
    if (blockedPages.length > 0) {
      coverageLimitations.push(
        `${blockedPages.length} discovered internal page(s) returned HTTP >= 400 or access/verification blocks.`,
      );
    }
    if (pagesWithAccessibility < testedPages.length) {
      coverageLimitations.push(
        `axe-core accessibility audits covered ${pagesWithAccessibility} of ${testedPages.length} visited pages.`,
      );
    }

    const crawlerSummary: CrawlerCoverageSummary = {
      discoveredUrls: Array.from(discoveredUrls).slice(0, 250),
      testedPages,
      blockedPages: blockedPages.slice(0, 50),
      skippedPages: skippedList.slice(0, 150),
      queuedCount: 0,
      remainingCount: unvisitedRemainingCount,
      crawlCompletionPercent: metrics.crawlCompletionPercent,
      discoveryCompletionPercent,
      websitePageCoveragePercent,
      testCoveragePercent,
      functionalCoveragePercent,
      accessibilityCoveragePercent,
      eligibleDiscoveredPages,
      eligibleInteractionsDiscovered: totalEligibleInteractions,
      interactionsTestedCount: totalInteractionsTested,
      eligibleAccessibilityPages,
      pagesDiscoveredCount: discoveredUrls.size,
      pagesVisitedCount: visitedUrls.size,
      pagesRenderedCount: testedPages.filter((p) => p.rendered).length,
      pagesWithInteractions,
      pagesWithAccessibility,
      formsTestedCount: totalFormsTested,
      evidenceCount: evidence.length,
      diagnosticEvidenceCount,
      diagnosticCount: blockedCount,
      infrastructureErrorCount,
      coveragePercent: websitePageCoveragePercent,
      passRatePercent: metrics.passRatePercent,
      qualityScoreAvailable,
      ...(qualityScoreAvailable ? {} : { qualityScoreReason: QUALITY_SCORE_UNAVAILABLE_MSG }),
      targetReachStatus,
      scanOutcome,
      coverageLimitations,
      maxPagesConfigured: crawlConfig.maxPages,
      maxDepthConfigured: crawlConfig.maxDepth,
      maxConcurrencyConfigured: crawlConfig.maxConcurrency,
      maxExecutionTimeMs: crawlConfig.maxExecutionTimeMs,
      elapsedMs: Date.now() - session.startedAt,
      interactionCategories: Array.from(interactionCategories),
      viewportsTested,
      authCoverage: authOutcome,
      networkObservations: Array.from(networkObservations).slice(0, 25),
    };

    emitEvent(session, {
      type: 'progress',
      progressPercent: 96,
      currentActivity: 'Synthesizing executive QA findings with Gemini',
      currentInteraction: 'Compiling multi-page coverage metrics and recommendations',
      pagesDiscovered: discoveredUrls.size,
      pagesCompleted: testedPages.length,
      pagesRemaining: unvisitedRemainingCount,
      pagesSkipped: skippedList.length,
      crawlCompletionPercent: metrics.crawlCompletionPercent,
      coveragePercent: websitePageCoveragePercent,
      logMessage: `Synthesizing summary across ${testedPages.length}/${discoveredUrls.size} pages (${websitePageCoveragePercent}% coverage), ${metrics.passRatePercent}% pass rate, ${qualityScoreAvailable ? `Quality Score ${finalQualityScore}/100` : QUALITY_SCORE_UNAVAILABLE_MSG}, and ${evidence.length} unique screenshots...`,
      logLevel: 'info',
    });

    const aiSummary = await generateScanAnalysisWithGemini(
      {
        scanName: input.scanName,
        targetUrl: normalizedUrl,
        scanMode: input.scanMode,
        viewport: input.viewport,
        pagesDiscovered: discoveredUrls.size,
        pagesTested: testedPages.length,
        passedCount,
        failedCount,
        blockedCount,
        skippedCount,
        qualityScore: finalQualityScore,
        criticalCount,
        highCount,
        mediumCount,
        lowCount,
      },
      testResults,
      bugFindings,
    );

    session.status = 'completed';
    session.resultSnapshot = {
      testCases,
      testResults,
      bugFindings,
      evidence,
      pagesDiscovered: discoveredUrls.size,
      pagesTested: testedPages.length,
      crawlerSummary,
      aiSummary,
    };

    emitEvent(session, {
      type: 'completed',
      status: 'completed',
      scanOutcome,
      targetReachStatus,
      qualityScoreAvailable,
      ...(qualityScoreAvailable ? {} : { qualityScoreReason: QUALITY_SCORE_UNAVAILABLE_MSG }),
      progressPercent: 100,
      pagesDiscovered: discoveredUrls.size,
      pagesCompleted: testedPages.length,
      pagesRemaining: unvisitedRemainingCount,
      pagesSkipped: skippedList.length,
      crawlCompletionPercent: metrics.crawlCompletionPercent,
      coveragePercent: websitePageCoveragePercent,
      passedCount,
      failedCount,
      blockedCount,
      skippedCount,
      criticalCount,
      highCount,
      mediumCount,
      lowCount,
      infoCount,
      qualityScore: finalQualityScore,
      executionMode,
      browserVersion,
      currentActivity: scanOutcome === 'completed' ? 'Scan complete' : 'Scan complete with issues',
      currentInteraction: `Completed ${testResults.length} checks across ${testedPages.length}/${discoveredUrls.size} pages`,
      aiSummary: aiSummary.executiveSummary,
      crawlerSummary,
      logMessage: `Scan completed (${scanOutcome.replace(/_/g, ' ')}). ${qualityScoreAvailable ? `Quality Score: ${finalQualityScore}/100` : QUALITY_SCORE_UNAVAILABLE_MSG} (Pass Rate: ${metrics.passRatePercent}%, Website Coverage: ${websitePageCoveragePercent}%) | Pages: ${testedPages.length}/${discoveredUrls.size} tested, ${blockedPages.length} blocked, ${skippedList.length} skipped | Screenshots: ${evidence.length}.`,
      logLevel: 'success',
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Scan execution error';
    const evidence = evidenceManager.getAll();
    const partialMetrics = computeQualityMetrics({
      results: testResults,
      discoveredCount: discoveredUrls.size,
      testedPagesCount: testedPages.length,
      blockedPagesCount: blockedPages.length,
    });
    const skippedList = Array.from(skippedPagesMap.values());
    const partialSummary: CrawlerCoverageSummary = {
      discoveredUrls: Array.from(discoveredUrls).slice(0, 250),
      testedPages,
      blockedPages: blockedPages.slice(0, 50),
      skippedPages: skippedList.slice(0, 150),
      queuedCount: queue.length,
      remainingCount: Math.max(0, discoveredUrls.size - visitedUrls.size),
      crawlCompletionPercent: partialMetrics.crawlCompletionPercent,
      discoveryCompletionPercent: partialMetrics.crawlCompletionPercent,
      websitePageCoveragePercent: testedPages.length > 0 ? partialMetrics.coveragePercent : null,
      ...(testedPages.length === 0
        ? { websitePageCoverageMessage: WEBSITE_COVERAGE_UNAVAILABLE_MSG }
        : {}),
      pagesDiscoveredCount: discoveredUrls.size,
      pagesVisitedCount: visitedUrls.size,
      pagesRenderedCount: testedPages.filter((p) => p.rendered).length,
      pagesWithInteractions: testedPages.filter((p) => p.interactionsTested).length,
      pagesWithAccessibility: testedPages.filter((p) => p.accessibilityTested).length,
      formsTestedCount: totalFormsTested,
      evidenceCount: evidence.length,
      diagnosticEvidenceCount: evidence.filter((e) => e.evidenceCategory === 'diagnostic').length,
      diagnosticCount: blockedCount,
      infrastructureErrorCount,
      coveragePercent: partialMetrics.coveragePercent,
      passRatePercent: partialMetrics.passRatePercent,
      qualityScoreAvailable: false,
      qualityScoreReason: QUALITY_SCORE_UNAVAILABLE_MSG,
      targetReachStatus,
      scanOutcome: message === 'SCAN_CANCELLED' ? 'incomplete' : 'failed',
      ...(blockedTargetDetails ? { blockedDetails: blockedTargetDetails } : {}),
      coverageLimitations: [
        'Scan terminated early before completing all planned phases.',
        QUALITY_SCORE_UNAVAILABLE_MSG,
      ],
      maxPagesConfigured: crawlConfig.maxPages,
      maxDepthConfigured: crawlConfig.maxDepth,
      maxConcurrencyConfigured: crawlConfig.maxConcurrency,
      maxExecutionTimeMs: crawlConfig.maxExecutionTimeMs,
      elapsedMs: Date.now() - session.startedAt,
      interactionCategories: Array.from(interactionCategories),
      viewportsTested: latestViewportsTested,
      authCoverage: latestAuthOutcome,
      networkObservations: Array.from(networkObservations).slice(0, 25),
    };
    if (message === 'SCAN_CANCELLED') {
      session.status = 'cancelled';
      session.resultSnapshot = {
        testCases,
        testResults,
        bugFindings,
        evidence,
        pagesDiscovered: discoveredUrls.size,
        pagesTested: testedPages.length,
        crawlerSummary: partialSummary,
      };
      emitEvent(session, {
        type: 'cancelled',
        status: 'cancelled',
        pagesDiscovered: discoveredUrls.size,
        pagesCompleted: testedPages.length,
        pagesRemaining: partialSummary.remainingCount,
        pagesSkipped: skippedList.length,
        crawlCompletionPercent: partialMetrics.crawlCompletionPercent,
        passedCount,
        failedCount,
        blockedCount,
        skippedCount,
        crawlerSummary: partialSummary,
        qualityScore: partialMetrics.qualityScore,
        logMessage: 'Scan cancelled cleanly.',
        logLevel: 'warn',
      });
    } else {
      session.status = 'failed';
      session.resultSnapshot = {
        testCases,
        testResults,
        bugFindings,
        evidence,
        pagesDiscovered: discoveredUrls.size,
        pagesTested: testedPages.length,
        crawlerSummary: partialSummary,
      };
      emitEvent(session, {
        type: 'failed',
        status: 'failed',
        errorMessage: message,
        crawlerSummary: partialSummary,
        logMessage: `Scan failed: ${message}`,
        logLevel: 'error',
      });
    }
  } finally {
    await context?.close().catch(() => {});
    await browser?.close().catch(() => {});
  }
}
