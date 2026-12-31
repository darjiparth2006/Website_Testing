export type ScanMode = 'quick' | 'deep';
export type ViewportMode = 'desktop' | 'tablet' | 'mobile' | 'all';
export type ScanStatus =
  | 'queued'
  | 'running'
  | 'paused'
  | 'awaiting_human'
  | 'completed'
  | 'failed'
  | 'cancelled';

export type TargetReachStatus =
  | 'TARGET_WEBSITE_REACHED'
  | 'VERIFICATION_REQUIRED'
  | 'CAPTCHA_REQUIRED'
  | 'ACCESS_DENIED'
  | 'RATE_LIMITED'
  | 'MAINTENANCE_PAGE'
  | 'TARGET_UNAVAILABLE'
  | 'UNKNOWN_INTERSTITIAL';

export type ScanOutcomeStatus =
  | 'completed'
  | 'completed_with_issues'
  | 'blocked_by_verification'
  | 'blocked_by_access'
  | 'incomplete'
  | 'failed';

export interface BlockedTargetDetails {
  url: string;
  redirectedFrom?: string;
  httpStatus?: number;
  whatHappened: string;
  browserDisplayed: string;
  indicators: string[];
  couldNotTest: string[];
  humanInterventionPossible: boolean;
  diagnosticEvidenceId?: string;
}

export type TestStatus = 'passed' | 'failed' | 'blocked' | 'skipped';
export type SeverityLevel = 'critical' | 'high' | 'medium' | 'low' | 'informational';
export type TestCategory =
  | 'navigation'
  | 'links'
  | 'buttons'
  | 'forms'
  | 'search'
  | 'auth'
  | 'responsive'
  | 'accessibility'
  | 'visual'
  | 'console'
  | 'network'
  | 'workflow';

export type ReportTheme = 'executive-dark' | 'corporate-light' | 'technical-slate';
export type ExecutionMode = 'local-playwright' | 'remote-worker' | 'unavailable';

export interface UserProfile {
  uid: string;
  email: string;
  displayName: string;
  photoURL?: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface UserSettings {
  ownerId: string;
  defaultScanMode: ScanMode;
  defaultViewport: ViewportMode;
  defaultMaxDepth: number;
  defaultReportTheme: ReportTheme;
  includeScreenshotsInPdf: boolean;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface ProjectRecord {
  id: string;
  ownerId: string;
  name: string;
  baseUrl: string;
  description?: string;
  lastScanId?: string;
  totalScans: number;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export type PageLifecycleState =
  | 'discovered'
  | 'visited'
  | 'rendered'
  | 'interactions_tested'
  | 'fully_tested'
  | 'blocked';

export interface TestedPageSummary {
  url: string;
  title: string;
  status: number;
  depth: number;
  tested: boolean;
  state?: PageLifecycleState;
  rendered?: boolean;
  interactionsTested?: boolean;
  accessibilityTested?: boolean;
  formsTested?: number;
  screenshotCount?: number;
  durationMs?: number;
  blockedReason?: string;
  checksRun: number;
}

export interface SkippedUrlEntry {
  url: string;
  reason: string;
  source?: string;
}

export interface CrawlerCoverageSummary {
  discoveredUrls: string[];
  testedPages: TestedPageSummary[];
  blockedPages: Array<{ url: string; reason: string; status?: number; reachStatus?: TargetReachStatus }>;
  skippedPages?: SkippedUrlEntry[];
  queuedCount?: number;
  remainingCount?: number;
  crawlCompletionPercent?: number;
  discoveryCompletionPercent?: number;
  websitePageCoveragePercent?: number | null;
  websitePageCoverageMessage?: string;
  testCoveragePercent?: number | null;
  functionalCoveragePercent?: number | null;
  accessibilityCoveragePercent?: number | null;
  eligibleDiscoveredPages?: number;
  eligibleInteractionsDiscovered?: number;
  interactionsTestedCount?: number;
  eligibleAccessibilityPages?: number;
  pagesDiscoveredCount?: number;
  pagesVisitedCount?: number;
  pagesRenderedCount?: number;
  pagesWithInteractions?: number;
  pagesWithAccessibility?: number;
  formsTestedCount?: number;
  evidenceCount?: number;
  diagnosticEvidenceCount?: number;
  diagnosticCount?: number;
  infrastructureErrorCount?: number;
  coveragePercent?: number;
  passRatePercent?: number;
  qualityScoreAvailable?: boolean;
  qualityScoreReason?: string;
  targetReachStatus?: TargetReachStatus;
  scanOutcome?: ScanOutcomeStatus;
  blockedDetails?: BlockedTargetDetails;
  coverageLimitations?: string[];
  maxPagesConfigured?: number;
  maxDepthConfigured?: number;
  maxConcurrencyConfigured?: number;
  maxExecutionTimeMs?: number;
  elapsedMs?: number;
  interactionCategories: string[];
  viewportsTested: string[];
  authCoverage: {
    authDetected: boolean;
    authSurfaceUrls: string[];
    credentialsSupplied: boolean;
    authStatus?: 'not_detected' | 'partially_tested' | 'blocked' | 'verified' | 'unavailable';
    checksExecuted: string[];
    summary: string;
  };
  networkObservations?: string[];
}

export interface ScanRunRecord {
  id: string;
  ownerId: string;
  projectId: string;
  scanName: string;
  targetUrl: string;
  scanMode: ScanMode;
  viewport: ViewportMode;
  maxDepth: number;
  maxPages?: number;
  authorizedConfirmed: boolean;
  instructions?: string;
  status: ScanStatus;
  progressPercent: number;
  pagesDiscovered: number;
  pagesTested?: number;
  crawlerSummaryJson?: string;
  passedCount: number;
  failedCount: number;
  blockedCount: number;
  skippedCount: number;
  qualityScore: number;
  criticalCount: number;
  highCount: number;
  mediumCount: number;
  lowCount: number;
  infoCount: number;
  executionMode: ExecutionMode;
  browserVersion?: string;
  errorMessage?: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface TestCaseRecord {
  id: string;
  ownerId: string;
  scanRunId: string;
  title: string;
  category: TestCategory;
  description: string;
  priority: 'critical' | 'high' | 'medium' | 'low';
  proposedBy: 'gemini' | 'deterministic';
  targetUrl: string;
  createdAt?: unknown;
}

export interface TestResultRecord {
  id: string;
  ownerId: string;
  scanRunId: string;
  testCaseId: string;
  testCode: string;
  name: string;
  description: string;
  category: TestCategory;
  steps: string[];
  expectedResult: string;
  actualResult: string;
  status: TestStatus;
  severity: SeverityLevel;
  evidenceId?: string;
  consoleLogs: string[];
  networkErrors: string[];
  suggestedResolution: string;
  durationMs: number;
  viewport: string;
  createdAt?: unknown;
}

export interface BugFindingRecord {
  id: string;
  ownerId: string;
  scanRunId: string;
  testResultId: string;
  title: string;
  description: string;
  severity: SeverityLevel;
  status: 'confirmed' | 'potential';
  category: string;
  pageUrl: string;
  affectedElement?: string;
  reproductionSteps?: string[];
  expectedBehavior?: string;
  actualBehavior?: string;
  browserLogs?: string[];
  confidenceLevel?: 'high' | 'medium' | 'low';
  evidenceId?: string;
  recommendation: string;
  createdAt?: unknown;
}

export type EvidenceCategory =
  | 'initial'
  | 'full-page'
  | 'interaction'
  | 'validation'
  | 'menu-modal'
  | 'failure'
  | 'responsive'
  | 'accessibility'
  | 'auth'
  | 'diagnostic';

export interface EvidenceRecord {
  id: string;
  ownerId: string;
  scanRunId: string;
  testResultId?: string;
  testCaseId?: string;
  type: 'screenshot' | 'axe-report' | 'trace-summary' | 'console-log';
  evidenceCategory?: EvidenceCategory;
  interactionStep?: string;
  contentHash?: string;
  capturedAt?: string;
  label: string;
  pageUrl: string;
  viewport: string;
  fileName: string;
  mimeType: string;
  width?: number;
  height?: number;
  createdAt?: unknown;
}

export interface ReportSection {
  id: string;
  heading: string;
  body: string;
  includeInExecutive?: boolean;
}

export interface ReportTable {
  id: string;
  title: string;
  columns: string[];
  rows: string[][];
}

export interface ReportRecommendation {
  priority: 'Immediate' | 'High' | 'Medium' | 'Low';
  title: string;
  detail: string;
}

export interface ReportDocumentModel {
  title: string;
  subtitle?: string;
  executiveSummary: string;
  methodologyNote: string;
  sections: ReportSection[];
  customTables?: ReportTable[];
  recommendations: ReportRecommendation[];
  conclusion: string;
  screenshotPlacement: 'inline' | 'appendix';
  includeDetailedLogs?: boolean;
  coverageSummary?: CrawlerCoverageSummary;
}

export interface ReportRecord {
  id: string;
  ownerId: string;
  scanRunId: string;
  title: string;
  targetUrl: string;
  currentVersionNumber: number;
  theme: ReportTheme;
  qualityScore: number;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface ReportVersionRecord {
  id: string;
  ownerId: string;
  reportId: string;
  scanRunId: string;
  versionNumber: number;
  summaryNote: string;
  theme: ReportTheme;
  contentJson?: string;
  documentModel: ReportDocumentModel;
  createdAt?: unknown;
}

export interface ReportChatMessageRecord {
  id: string;
  ownerId: string;
  reportId: string;
  role: 'user' | 'assistant';
  content: string;
  appliedVersionNumber?: number;
  conflictWarning?: string;
  createdAt?: unknown;
}

export interface EngineStatusResponse {
  available: boolean;
  mode: ExecutionMode;
  browserVersion?: string;
  executablePath?: string;
  setupInstructions?: string;
}

export interface LiveScanEvent {
  type:
    | 'status'
    | 'log'
    | 'progress'
    | 'test_case'
    | 'test_result'
    | 'bug_finding'
    | 'evidence'
    | 'human_intervention'
    | 'completed'
    | 'failed'
    | 'cancelled';
  timestamp: string;
  scanId: string;
  status?: ScanStatus;
  progressPercent?: number;
  currentPage?: string;
  currentActivity?: string;
  currentInteraction?: string;
  currentTest?: string;
  pagesDiscovered?: number;
  pagesCompleted?: number;
  pagesRemaining?: number;
  pagesSkipped?: number;
  crawlCompletionPercent?: number;
  coveragePercent?: number;
  passedCount?: number;
  failedCount?: number;
  blockedCount?: number;
  skippedCount?: number;
  qualityScore?: number;
  criticalCount?: number;
  highCount?: number;
  mediumCount?: number;
  lowCount?: number;
  infoCount?: number;
  executionMode?: ExecutionMode;
  browserVersion?: string;
  logMessage?: string;
  logLevel?: 'info' | 'warn' | 'error' | 'success';
  interventionReason?: string;
  targetReachStatus?: TargetReachStatus;
  scanOutcome?: ScanOutcomeStatus;
  qualityScoreAvailable?: boolean;
  qualityScoreReason?: string;
  blockedDetails?: BlockedTargetDetails;
  testCase?: Omit<TestCaseRecord, 'ownerId' | 'createdAt'>;
  testResult?: Omit<TestResultRecord, 'ownerId' | 'createdAt'>;
  bugFinding?: Omit<BugFindingRecord, 'ownerId' | 'createdAt'>;
  evidence?: Omit<EvidenceRecord, 'ownerId' | 'createdAt'>;
  aiSummary?: string;
  crawlerSummary?: CrawlerCoverageSummary;
  errorMessage?: string;
}
