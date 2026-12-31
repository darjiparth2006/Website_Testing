import React, { useMemo, useState } from 'react';
import {
  ArrowLeft,
  CheckCircle2,
  FileText,
  Loader2,
  ShieldAlert,
  Terminal,
  X,
  XCircle,
} from 'lucide-react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { apiFetchJson } from '../lib/apiClient';
import {
  createReportAndInitialVersion,
  formatReadableError,
  makeSafeId,
} from '../lib/firestoreService';
import type {
  BugFindingRecord,
  CrawlerCoverageSummary,
  EvidenceRecord,
  ReportDocumentModel,
  ReportRecord,
  ReportTheme,
  ReportVersionRecord,
  ScanRunRecord,
  TestResultRecord,
  TestStatus,
} from '../types/qa';
import {
  AUTH_DISCOVERY_UNAVAILABLE_MSG,
  getScanOutcomeBadgeClass,
  isDiagnosticEvidence,
  QUALITY_SCORE_UNAVAILABLE_MSG,
  resolveScanAssessment,
  WEBSITE_COVERAGE_UNAVAILABLE_MSG,
} from '../lib/scanStatus';
import { AuthenticatedImage } from './AuthenticatedImage';

interface TestResultsViewProps {
  uid: string;
  scan: ScanRunRecord;
  testResults: TestResultRecord[];
  bugFindings: BugFindingRecord[];
  evidenceList: EvidenceRecord[];
  defaultTheme: ReportTheme;
  aiSummary?: {
    executiveSummary: string;
    recommendations: Array<{
      priority: 'Immediate' | 'High' | 'Medium' | 'Low';
      title: string;
      detail: string;
    }>;
    conclusion: string;
  };
  onBack: () => void;
  onReportCreated: (report: ReportRecord, version: ReportVersionRecord) => void;
}

export const TestResultsView: React.FC<TestResultsViewProps> = ({
  uid,
  scan,
  testResults,
  bugFindings,
  evidenceList,
  defaultTheme,
  aiSummary,
  onBack,
  onReportCreated,
}) => {
  const [statusFilter, setStatusFilter] = useState<'all' | TestStatus>('all');
  const [selectedResult, setSelectedResult] = useState<TestResultRecord | null>(null);
  const [generatingReport, setGeneratingReport] = useState(false);
  const [reportError, setReportError] = useState<string | null>(null);

  const filteredResults = useMemo(() => {
    if (statusFilter === 'all') return testResults;
    return testResults.filter((r) => r.status === statusFilter);
  }, [testResults, statusFilter]);

  const severityChartData = useMemo(() => {
    return [
      { name: 'Critical', count: scan.criticalCount, color: '#ef4444' },
      { name: 'High', count: scan.highCount, color: '#f97316' },
      { name: 'Medium', count: scan.mediumCount, color: '#f59e0b' },
      { name: 'Low', count: scan.lowCount, color: '#3b82f6' },
    ];
  }, [scan]);

  const evidenceMap = useMemo(() => {
    const map = new Map<string, EvidenceRecord>();
    for (const ev of evidenceList) map.set(ev.id, ev);
    return map;
  }, [evidenceList]);

  const coverageSummary = useMemo<CrawlerCoverageSummary | null>(() => {
    if (!scan.crawlerSummaryJson) return null;
    try {
      return JSON.parse(scan.crawlerSummaryJson) as CrawlerCoverageSummary;
    } catch {
      return null;
    }
  }, [scan.crawlerSummaryJson]);

  const assessment = useMemo(
    () => resolveScanAssessment(scan, coverageSummary),
    [scan, coverageSummary],
  );

  const testedPagesCount =
    coverageSummary?.testedPages.length ?? scan.pagesTested ?? 0;
  const discoveredCount =
    coverageSummary?.pagesDiscoveredCount ?? scan.pagesDiscovered ?? 0;
  const websitePageCoveragePercent =
    coverageSummary?.websitePageCoveragePercent !== undefined
      ? coverageSummary.websitePageCoveragePercent
      : assessment.websiteCoverageAvailable
        ? (coverageSummary?.coveragePercent ??
            (discoveredCount > 0
              ? Math.min(100, Math.round((testedPagesCount / discoveredCount) * 100))
              : null))
        : null;
  const discoveryCompletionPercent =
    coverageSummary?.discoveryCompletionPercent ??
    coverageSummary?.crawlCompletionPercent ??
    (discoveredCount > 0
      ? Math.min(100, Math.round((testedPagesCount / discoveredCount) * 100))
      : 0);
  const testCoveragePercent =
    coverageSummary?.testCoveragePercent !== undefined
      ? coverageSummary.testCoveragePercent
      : assessment.websiteCoverageAvailable && discoveredCount > 0
        ? Math.min(100, Math.round((testedPagesCount / discoveredCount) * 100))
        : null;
  const functionalCoveragePercent =
    coverageSummary?.functionalCoveragePercent !== undefined
      ? coverageSummary.functionalCoveragePercent
      : null;
  const accessibilityCoveragePercent =
    coverageSummary?.accessibilityCoveragePercent !== undefined
      ? coverageSummary.accessibilityCoveragePercent
      : null;

  const passRatePercent =
    coverageSummary?.passRatePercent ??
    (testResults.length > 0 ? Math.round((scan.passedCount / testResults.length) * 100) : 0);
  const remainingCount =
    coverageSummary?.remainingCount ?? Math.max(0, discoveredCount - testedPagesCount);
  const skippedUrlsList = coverageSummary?.skippedPages ?? [];

  const allScreenshots = useMemo(
    () => evidenceList.filter((e) => e.type === 'screenshot'),
    [evidenceList],
  );
  const websiteScreenshots = useMemo(
    () => allScreenshots.filter((e) => !isDiagnosticEvidence(e)),
    [allScreenshots],
  );
  const diagnosticScreenshots = useMemo(
    () => allScreenshots.filter((e) => isDiagnosticEvidence(e)),
    [allScreenshots],
  );
  const diagnosticCount =
    coverageSummary?.diagnosticCount ??
    testResults.filter((r) => r.severity === 'informational' && r.status === 'blocked').length;
  const infrastructureErrorCount = coverageSummary?.infrastructureErrorCount ?? 0;
  const authStatus =
    coverageSummary?.authCoverage.authStatus ||
    (assessment.isBlocked
      ? 'unavailable'
      : coverageSummary?.authCoverage.authDetected
        ? 'partially_tested'
        : 'not_detected');

  const handleGenerateReport = async () => {
    setGeneratingReport(true);
    setReportError(null);
    try {
      const reportId = makeSafeId('rep');
      const parsedCoverage = coverageSummary || undefined;
      const res = await apiFetchJson<{
        reportId: string;
        versionNumber: number;
        documentModel: ReportDocumentModel;
      }>('/api/reports/build-initial', {
        method: 'POST',
        body: JSON.stringify({
          reportId,
          theme: defaultTheme,
          scan,
          results: testResults,
          bugs: bugFindings,
          evidenceList,
          crawlerSummary: parsedCoverage,
          aiSummary,
        }),
      });

      const created = await createReportAndInitialVersion({
        reportId,
        ownerId: uid,
        scanRunId: scan.id,
        title: res.documentModel.title,
        targetUrl: scan.targetUrl,
        theme: defaultTheme,
        qualityScore: scan.qualityScore,
        documentModel: res.documentModel,
      });

      console.info('[TestResultsView] Report created and saved to Firestore:', {
        reportId: created.report.id,
        versionNumber: created.version.versionNumber,
      });

      onReportCreated(created.report, created.version);
    } catch (err) {
      const message = formatReadableError(err, 'Unable to generate PDF and DOCX report.');
      console.error('[TestResultsView] Report generation failed:', message);
      setReportError(message);
    } finally {
      setGeneratingReport(false);
    }
  };

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div className="space-y-1">
          <button
            onClick={onBack}
            className="inline-flex items-center gap-1.5 text-xs text-slate-400 hover:text-slate-200 transition-colors"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            Back to Test History
          </button>
          <div className="flex flex-wrap items-center gap-2.5">
            <h1 className="text-2xl font-bold text-slate-50">{scan.scanName}</h1>
            <span
              className={`text-xs font-semibold uppercase tracking-wider px-2.5 py-1 rounded-md border ${
                assessment.isBlocked
                  ? 'bg-amber-950/50 border-amber-700/80 text-amber-300'
                  : assessment.outcome === 'failed'
                    ? 'bg-rose-950/50 border-rose-700/80 text-rose-300'
                    : assessment.outcome === 'completed_with_issues'
                      ? 'bg-amber-950/40 border-amber-800/70 text-amber-300'
                      : 'bg-emerald-950/40 border-emerald-800/70 text-emerald-300'
              }`}
            >
              {assessment.outcomeLabel}
            </span>
          </div>
          <p className="text-xs text-slate-400 font-mono">
            {scan.targetUrl} · {scan.scanMode.toUpperCase()} · {scan.browserVersion || scan.executionMode}
          </p>
        </div>

        <button
          onClick={handleGenerateReport}
          disabled={generatingReport}
          className="inline-flex items-center gap-2 px-5 py-2.5 bg-gradient-to-r from-blue-600 to-violet-600 hover:from-blue-500 hover:to-violet-500 disabled:opacity-60 text-white text-sm font-semibold rounded-lg transition-all whitespace-nowrap shrink-0"
        >
          {generatingReport ? (
            <>
              <Loader2 className="w-4 h-4 animate-spin" />
              Generating PDF &amp; DOCX...
            </>
          ) : (
            <>
              <FileText className="w-4 h-4" />
              {assessment.isBlocked
                ? 'Generate Diagnostic PDF & Word Report'
                : 'Generate PDF & Word Report'}
            </>
          )}
        </button>
      </div>

      {reportError && (
        <div className="p-3.5 bg-rose-950/40 border border-rose-800 rounded-lg text-xs text-rose-200">
          {reportError}
        </div>
      )}

      {/* Blocked Target Diagnostics Panel */}
      {(assessment.isBlocked || coverageSummary?.blockedDetails) && (
        <div className="bg-amber-950/35 border border-amber-700/80 rounded-xl p-5 space-y-4">
          <div className="flex items-start gap-3">
            <ShieldAlert className="w-5 h-5 text-amber-400 shrink-0 mt-0.5" />
            <div>
              <h2 className="text-sm font-semibold text-amber-200">
                Blocked Target Diagnostics — {assessment.outcomeLabel}
              </h2>
              <p className="text-xs text-amber-300/90 mt-0.5 font-mono">
                Reach Status: {assessment.targetReachStatus}
              </p>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs border-t border-amber-800/60 pt-4">
            <div className="space-y-1">
              <span className="text-amber-400/90 font-semibold">What Happened</span>
              <p className="text-slate-200 leading-relaxed">
                {coverageSummary?.blockedDetails?.whatHappened ||
                  scan.errorMessage ||
                  'The target website could not be reached cleanly due to a verification challenge or access restriction.'}
              </p>
            </div>
            <div className="space-y-1">
              <span className="text-amber-400/90 font-semibold">Affected URL</span>
              <p className="text-slate-200 font-mono break-all">
                {coverageSummary?.blockedDetails?.url || scan.targetUrl}
              </p>
              {coverageSummary?.blockedDetails?.redirectedFrom && (
                <p className="text-amber-300/80 font-mono break-all">
                  Redirected from: {coverageSummary.blockedDetails.redirectedFrom}
                </p>
              )}
              {coverageSummary?.blockedDetails?.httpStatus && (
                <p className="text-amber-300/80 font-mono">
                  HTTP Status: {coverageSummary.blockedDetails.httpStatus}
                </p>
              )}
            </div>
            <div className="space-y-1">
              <span className="text-amber-400/90 font-semibold">What the Browser Displayed</span>
              <p className="text-slate-200 leading-relaxed">
                {coverageSummary?.blockedDetails?.browserDisplayed ||
                  'Verification or access restriction screen instead of actual website content.'}
              </p>
            </div>
            <div className="space-y-1">
              <span className="text-amber-400/90 font-semibold">Human Intervention</span>
              <p className="text-slate-200 leading-relaxed">
                {coverageSummary?.blockedDetails?.humanInterventionPossible
                  ? 'Possible during a live scan: wait for manual verification to complete and click Re-check Target Website. BUG HUNTER X does not bypass anti-bot protections.'
                  : 'Not available automatically for this restriction. Check site access policies, rate limits, or maintenance windows.'}
              </p>
            </div>
            {coverageSummary?.blockedDetails?.indicators &&
              coverageSummary.blockedDetails.indicators.length > 0 && (
                <div className="space-y-1">
                  <span className="text-amber-400/90 font-semibold">Detection Indicators</span>
                  <p className="text-slate-300 font-mono">
                    {coverageSummary.blockedDetails.indicators.join(' · ')}
                  </p>
                </div>
              )}
            <div className="space-y-1">
              <span className="text-amber-400/90 font-semibold">What Could Not Be Tested</span>
              <p className="text-slate-300 leading-relaxed">
                {(
                  coverageSummary?.blockedDetails?.couldNotTest || [
                    'Homepage content & layout',
                    'Internal link crawling',
                    'Header navigation & menus',
                    'Forms & search workflows',
                    'Authentication surface discovery',
                    'Accessibility (axe-core WCAG)',
                    'Responsive multi-viewport checks',
                  ]
                ).join(', ')}
              </p>
            </div>
          </div>
        </div>
      )}

      {/* Score & Breakdown */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        <div className="bg-slate-900/60 border border-slate-800/80 rounded-xl p-6 flex flex-col justify-between">
          <div>
            <span className="text-xs text-slate-400">Overall Quality Score</span>
            {assessment.qualityScoreAvailable ? (
              <div className="mt-2 flex items-baseline gap-2">
                <span
                  className={`text-5xl font-bold font-mono tabular-nums ${
                    scan.qualityScore >= 85
                      ? 'text-emerald-400'
                      : scan.qualityScore >= 60
                        ? 'text-amber-400'
                        : 'text-rose-400'
                  }`}
                >
                  {scan.qualityScore}
                </span>
                <span className="text-lg text-slate-500 font-mono">/ 100</span>
              </div>
            ) : (
              <div className="mt-3 space-y-1">
                <p className={`text-lg font-semibold ${getScanOutcomeBadgeClass(assessment.outcome)}`}>
                  Score Unavailable
                </p>
                <p className="text-xs text-amber-200/90 leading-relaxed">
                  {assessment.qualityScoreReason || QUALITY_SCORE_UNAVAILABLE_MSG}
                </p>
              </div>
            )}
          </div>
          <p className="mt-4 text-xs text-slate-400 leading-relaxed">
            {assessment.qualityScoreAvailable
              ? 'Coverage-weighted score: deducts Critical (-18), High (-10), Medium (-5), Low (-2), and Blocked (-2), weighted by tested page coverage.'
              : 'Numeric quality scores are suppressed whenever target access is blocked or coverage is insufficient.'}
          </p>
        </div>

        <div className="bg-slate-900/60 border border-slate-800/80 rounded-xl p-6 grid grid-cols-2 gap-4">
          <div>
            <span className="text-xs text-slate-400">Website Page Coverage</span>
            {websitePageCoveragePercent !== null ? (
              <p className="text-2xl font-bold text-blue-400 font-mono tabular-nums mt-1">
                {websitePageCoveragePercent}%{' '}
                <span className="text-xs text-slate-400 font-normal">
                  ({testedPagesCount}/{discoveredCount})
                </span>
              </p>
            ) : (
              <p className="text-xs text-amber-300 mt-1.5 leading-snug">
                {assessment.websiteCoverageMessage || WEBSITE_COVERAGE_UNAVAILABLE_MSG}
              </p>
            )}
          </div>
          <div>
            <span className="text-xs text-slate-400">Assertion Pass Rate</span>
            <p className="text-2xl font-bold text-emerald-400 font-mono tabular-nums mt-1">
              {testResults.length > 0 ? `${passRatePercent}%` : '—'}{' '}
              <span className="text-xs text-slate-400 font-normal">
                ({scan.passedCount}/{testResults.length})
              </span>
            </p>
          </div>
          <div>
            <span className="text-xs text-slate-400">Failed / Blocked</span>
            <p className="text-2xl font-bold font-mono tabular-nums mt-1">
              <span className="text-rose-400">{scan.failedCount}</span>
              <span className="text-slate-600 mx-1">/</span>
              <span className="text-amber-400">{scan.blockedCount}</span>
            </p>
            <p className="text-[11px] text-slate-500 mt-0.5">
              Diagnostic: {diagnosticCount} · Infra: {infrastructureErrorCount}
            </p>
          </div>
          <div>
            <span className="text-xs text-slate-400">Remaining / Skipped</span>
            <p className="text-2xl font-bold text-slate-200 font-mono tabular-nums mt-1">
              {remainingCount}{' '}
              <span className="text-xs text-slate-400 font-normal">
                ({skippedUrlsList.length} skipped URLs)
              </span>
            </p>
          </div>
        </div>

        <div className="bg-slate-900/60 border border-slate-800/80 rounded-xl p-6">
          <h3 className="text-xs font-medium text-slate-400 mb-3">Severity Distribution</h3>
          <div className="h-32 w-full">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={severityChartData} margin={{ top: 0, right: 0, left: -24, bottom: 0 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#1e293b" vertical={false} />
                <XAxis dataKey="name" stroke="#64748b" fontSize={11} tickLine={false} />
                <YAxis stroke="#64748b" fontSize={11} tickLine={false} allowDecimals={false} />
                <Tooltip
                  contentStyle={{
                    backgroundColor: '#0f172a',
                    borderColor: '#334155',
                    borderRadius: '8px',
                    fontSize: '12px',
                  }}
                />
                <Bar dataKey="count" radius={[4, 4, 0, 0]}>
                  {severityChartData.map((entry, idx) => (
                    <Cell key={idx} fill={entry.color} />
                  ))}
                </Bar>
              </BarChart>
            </ResponsiveContainer>
          </div>
        </div>
      </div>

      {/* Coverage Dashboard */}
      {coverageSummary && (
        <div className="bg-slate-900/60 border border-slate-800/80 rounded-xl p-5 space-y-5">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div>
              <h2 className="text-base font-semibold text-slate-100">Coverage Dashboard</h2>
              <p className="text-xs text-slate-400 mt-0.5">
                Limits: {coverageSummary.maxPagesConfigured ?? (scan.scanMode === 'deep' ? 50 : 8)} pages, depth{' '}
                {coverageSummary.maxDepthConfigured ?? scan.maxDepth},{' '}
                {coverageSummary.maxConcurrencyConfigured ?? 1} worker(s)
              </p>
            </div>
            <span className={`text-xs font-mono ${authStatus === 'unavailable' ? 'text-amber-300' : 'text-slate-300'}`}>
              Auth: {authStatus.replace(/_/g, ' ').toUpperCase()}
            </span>
          </div>

          {authStatus === 'unavailable' && (
            <div className="bg-amber-950/25 border border-amber-800/50 rounded-lg px-3.5 py-2.5 text-xs text-amber-200/90">
              {AUTH_DISCOVERY_UNAVAILABLE_MSG}
            </div>
          )}

          {/* 5 Separate Coverage Metrics */}
          <div className="grid grid-cols-2 sm:grid-cols-5 gap-3">
            <div className="bg-slate-950/60 border border-slate-800/80 rounded-lg p-3">
              <span className="text-[11px] text-slate-400">Discovery Completion</span>
              <p className="text-lg font-bold font-mono text-slate-100 mt-0.5">
                {discoveryCompletionPercent}%
              </p>
            </div>
            <div className="bg-slate-950/60 border border-slate-800/80 rounded-lg p-3">
              <span className="text-[11px] text-slate-400">Website Page Coverage</span>
              <p className={`text-lg font-bold font-mono mt-0.5 ${websitePageCoveragePercent !== null ? 'text-blue-400' : 'text-amber-300'}`}>
                {websitePageCoveragePercent !== null ? `${websitePageCoveragePercent}%` : 'Unavailable'}
              </p>
            </div>
            <div className="bg-slate-950/60 border border-slate-800/80 rounded-lg p-3">
              <span className="text-[11px] text-slate-400">Test Coverage</span>
              <p className="text-lg font-bold font-mono text-slate-100 mt-0.5">
                {testCoveragePercent !== null ? `${testCoveragePercent}%` : 'Unavailable'}
              </p>
            </div>
            <div className="bg-slate-950/60 border border-slate-800/80 rounded-lg p-3">
              <span className="text-[11px] text-slate-400">Functional Coverage</span>
              <p className="text-lg font-bold font-mono text-slate-100 mt-0.5">
                {functionalCoveragePercent !== null ? `${functionalCoveragePercent}%` : '—'}
              </p>
            </div>
            <div className="bg-slate-950/60 border border-slate-800/80 rounded-lg p-3">
              <span className="text-[11px] text-slate-400">Accessibility Coverage</span>
              <p className="text-lg font-bold font-mono text-slate-100 mt-0.5">
                {accessibilityCoveragePercent !== null ? `${accessibilityCoveragePercent}%` : '—'}
              </p>
            </div>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-6 gap-3">
            <div className="bg-slate-950/60 border border-slate-800/80 rounded-lg p-3">
              <span className="text-[11px] text-slate-400">Rendered Pages</span>
              <p className="text-lg font-bold font-mono text-slate-100 mt-0.5">
                {coverageSummary.pagesRenderedCount ?? testedPagesCount}
              </p>
            </div>
            <div className="bg-slate-950/60 border border-slate-800/80 rounded-lg p-3">
              <span className="text-[11px] text-slate-400">Interactions Audited</span>
              <p className="text-lg font-bold font-mono text-slate-100 mt-0.5">
                {coverageSummary.interactionsTestedCount ??
                  coverageSummary.pagesWithInteractions ??
                  coverageSummary.testedPages.filter((p) => p.interactionsTested).length}
              </p>
            </div>
            <div className="bg-slate-950/60 border border-slate-800/80 rounded-lg p-3">
              <span className="text-[11px] text-slate-400">A11y Audited Pages</span>
              <p className="text-lg font-bold font-mono text-slate-100 mt-0.5">
                {coverageSummary.pagesWithAccessibility ??
                  coverageSummary.testedPages.filter((p) => p.accessibilityTested).length}
              </p>
            </div>
            <div className="bg-slate-950/60 border border-slate-800/80 rounded-lg p-3">
              <span className="text-[11px] text-slate-400">Forms Tested</span>
              <p className="text-lg font-bold font-mono text-slate-100 mt-0.5">
                {coverageSummary.formsTestedCount ?? 0}
              </p>
            </div>
            <div className="bg-slate-950/60 border border-slate-800/80 rounded-lg p-3">
              <span className="text-[11px] text-slate-400">Viewports</span>
              <p className="text-xs font-mono text-slate-200 mt-1.5 truncate">
                {coverageSummary.viewportsTested.length > 0
                  ? coverageSummary.viewportsTested.join(', ')
                  : scan.viewport}
              </p>
            </div>
            <div className="bg-slate-950/60 border border-slate-800/80 rounded-lg p-3">
              <span className="text-[11px] text-slate-400">Website / Diagnostic Shots</span>
              <p className="text-lg font-bold font-mono text-blue-400 mt-0.5">
                {websiteScreenshots.length}{' '}
                <span className="text-xs text-amber-300 font-normal">
                  / {diagnosticScreenshots.length}
                </span>
              </p>
            </div>
          </div>

          {coverageSummary.coverageLimitations && coverageSummary.coverageLimitations.length > 0 && (
            <div className="bg-amber-950/30 border border-amber-800/60 rounded-lg p-3.5 space-y-1">
              <p className="text-xs font-semibold text-amber-300">Coverage Limitations</p>
              <ul className="list-disc list-inside text-xs text-amber-200/90 space-y-0.5">
                {coverageSummary.coverageLimitations.map((lim, i) => (
                  <li key={i}>{lim}</li>
                ))}
              </ul>
            </div>
          )}

          {coverageSummary.testedPages.length > 0 && (
            <div className="overflow-x-auto max-h-64 overflow-y-auto border border-slate-800/80 rounded-lg">
              <table className="w-full text-left border-collapse text-xs">
                <thead className="bg-slate-950/90 sticky top-0 text-slate-400 border-b border-slate-800">
                  <tr>
                    <th className="py-2 px-3 font-medium">Explored URL</th>
                    <th className="py-2 px-3 font-medium">HTTP</th>
                    <th className="py-2 px-3 font-medium">Depth</th>
                    <th className="py-2 px-3 font-medium">Lifecycle State</th>
                    <th className="py-2 px-3 font-medium">Checks</th>
                    <th className="py-2 px-3 font-medium">A11y / Forms</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/60">
                  {coverageSummary.testedPages.map((pg, idx) => (
                    <tr key={idx} className="hover:bg-slate-800/30">
                      <td className="py-2 px-3 font-mono text-slate-200 max-w-xs truncate">
                        {pg.url}
                      </td>
                      <td className="py-2 px-3 font-mono text-slate-300">{pg.status}</td>
                      <td className="py-2 px-3 font-mono text-slate-400">{pg.depth}</td>
                      <td className="py-2 px-3 font-mono uppercase text-[11px] text-emerald-400">
                        {(pg.state || (pg.tested ? 'fully_tested' : 'discovered')).replace(/_/g, ' ')}
                      </td>
                      <td className="py-2 px-3 font-mono text-slate-300">{pg.checksRun}</td>
                      <td className="py-2 px-3 font-mono text-slate-400">
                        {pg.accessibilityTested ? 'A11y' : '—'} · {pg.formsTested ?? 0}f
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {skippedUrlsList.length > 0 && (
            <div className="space-y-2">
              <p className="text-xs font-semibold text-slate-300">
                Skipped Discovered URLs ({skippedUrlsList.length})
              </p>
              <div className="overflow-x-auto max-h-44 overflow-y-auto border border-slate-800/80 rounded-lg">
                <table className="w-full text-left border-collapse text-xs">
                  <thead className="bg-slate-950/90 sticky top-0 text-slate-400 border-b border-slate-800">
                    <tr>
                      <th className="py-2 px-3 font-medium">Skipped URL</th>
                      <th className="py-2 px-3 font-medium">Reason</th>
                      <th className="py-2 px-3 font-medium">Source</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/60">
                    {skippedUrlsList.slice(0, 60).map((sk, idx) => (
                      <tr key={idx}>
                        <td className="py-1.5 px-3 font-mono text-slate-300 max-w-md truncate">
                          {sk.url}
                        </td>
                        <td className="py-1.5 px-3 text-amber-300/90">
                          {sk.reason.replace(/_/g, ' ')}
                        </td>
                        <td className="py-1.5 px-3 font-mono text-slate-500">
                          {sk.source || 'crawler'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Diagnostic / Verification Challenge Screenshots */}
      {diagnosticScreenshots.length > 0 && (
        <div className="bg-amber-950/25 border border-amber-800/70 rounded-xl p-5 space-y-3">
          <div>
            <h2 className="text-sm font-semibold text-amber-200">
              Diagnostic / Verification Challenge Evidence ({diagnosticScreenshots.length})
            </h2>
            <p className="text-xs text-amber-300/80 mt-0.5">
              Captured from verification challenges, access denials, or error pages for troubleshooting only. These are not proof of website functionality.
            </p>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            {diagnosticScreenshots.map((ev) => (
              <div
                key={ev.id}
                className="bg-slate-950/80 border border-amber-800/60 rounded-lg overflow-hidden"
              >
                <AuthenticatedImage
                  scanId={scan.id}
                  fileName={ev.fileName}
                  alt={ev.label}
                  className="w-full h-36 object-cover"
                />
                <div className="p-2.5">
                  <p className="text-xs font-medium text-amber-100 truncate">{ev.label}</p>
                  <p className="text-[11px] text-amber-300/70 font-mono truncate">
                    {ev.viewport} · Diagnostic
                  </p>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Captured Website Screenshot Strip */}
      {websiteScreenshots.length > 0 && (
        <div className="bg-slate-900/60 border border-slate-800/80 rounded-xl p-5 space-y-3">
          <h2 className="text-sm font-semibold text-slate-100">
            Playwright Website Evidence ({websiteScreenshots.length})
          </h2>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            {websiteScreenshots.map((ev) => (
              <div
                key={ev.id}
                className="bg-slate-950/70 border border-slate-800 rounded-lg overflow-hidden"
              >
                <AuthenticatedImage
                  scanId={scan.id}
                  fileName={ev.fileName}
                  alt={ev.label}
                  className="w-full h-36 object-cover"
                />
                <div className="p-2.5">
                  <p className="text-xs font-medium text-slate-200 truncate">{ev.label}</p>
                  <p className="text-[11px] text-slate-500 font-mono">{ev.viewport}</p>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Test Case Ledger */}
      <div className="bg-slate-900/60 border border-slate-800/80 rounded-xl overflow-hidden">
        <div className="px-6 py-4 border-b border-slate-800/80 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <h2 className="text-base font-semibold text-slate-100">Executed Test Cases</h2>
          <div className="flex items-center gap-1 p-1 bg-slate-950 border border-slate-800 rounded-lg">
            {(['all', 'passed', 'failed', 'blocked', 'skipped'] as const).map((st) => (
              <button
                key={st}
                onClick={() => setStatusFilter(st)}
                className={`px-3 py-1.5 text-xs font-medium rounded-md capitalize transition-colors whitespace-nowrap shrink-0 ${
                  statusFilter === st
                    ? 'bg-blue-600 text-white'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {st}
              </button>
            ))}
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-800/80 text-xs text-slate-400">
                <th className="py-3 px-6 font-medium">Test ID</th>
                <th className="py-3 px-4 font-medium">Test Name</th>
                <th className="py-3 px-4 font-medium">Category</th>
                <th className="py-3 px-4 font-medium">Status</th>
                <th className="py-3 px-4 font-medium">Severity</th>
                <th className="py-3 px-6 font-medium text-right">Duration</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/60 text-sm">
              {filteredResults.map((res) => (
                <tr
                  key={res.id}
                  onClick={() => setSelectedResult(res)}
                  className="hover:bg-slate-800/40 cursor-pointer transition-colors"
                >
                  <td className="py-3.5 px-6 font-mono text-xs text-blue-400">{res.testCode}</td>
                  <td className="py-3.5 px-4 font-medium text-slate-100">{res.name}</td>
                  <td className="py-3.5 px-4 text-xs text-slate-400 capitalize">{res.category}</td>
                  <td className="py-3.5 px-4 text-xs font-semibold uppercase">
                    <span
                      className={
                        res.status === 'passed'
                          ? 'text-emerald-400'
                          : res.status === 'failed'
                            ? 'text-rose-400'
                            : 'text-amber-400'
                      }
                    >
                      {res.status}
                    </span>
                  </td>
                  <td className="py-3.5 px-4 text-xs capitalize text-slate-300">{res.severity}</td>
                  <td className="py-3.5 px-6 text-right font-mono tabular-nums text-xs text-slate-400">
                    {res.durationMs}ms
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* Test Case Evidence Inspector Modal */}
      {selectedResult && (
        <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-[#0B1120] border border-slate-800 rounded-xl max-w-3xl w-full max-h-[90vh] overflow-y-auto p-6 space-y-5">
            <div className="flex items-start justify-between gap-4 border-b border-slate-800 pb-4">
              <div>
                <div className="flex items-center gap-2 text-xs text-slate-400 font-mono">
                  <span>{selectedResult.testCode}</span>
                  <span>·</span>
                  <span className="uppercase">{selectedResult.status}</span>
                  <span>·</span>
                  <span className="uppercase">{selectedResult.severity}</span>
                </div>
                <h3 className="text-lg font-bold text-slate-50 mt-1">{selectedResult.name}</h3>
              </div>
              <button
                onClick={() => setSelectedResult(null)}
                aria-label="Close test details"
                className="p-1.5 text-slate-400 hover:text-slate-100 rounded-lg hover:bg-slate-800"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <p className="text-sm text-slate-300">{selectedResult.description}</p>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="bg-slate-900/70 border border-slate-800 rounded-lg p-4 space-y-1.5">
                <div className="flex items-center gap-1.5 text-xs font-medium text-emerald-400">
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  Expected Outcome
                </div>
                <p className="text-xs text-slate-300 leading-relaxed">
                  {selectedResult.expectedResult}
                </p>
              </div>
              <div className="bg-slate-900/70 border border-slate-800 rounded-lg p-4 space-y-1.5">
                <div className="flex items-center gap-1.5 text-xs font-medium text-blue-400">
                  {selectedResult.status === 'failed' ? (
                    <XCircle className="w-3.5 h-3.5 text-rose-400" />
                  ) : (
                    <ShieldAlert className="w-3.5 h-3.5 text-blue-400" />
                  )}
                  Actual Outcome
                </div>
                <p className="text-xs text-slate-200 leading-relaxed">
                  {selectedResult.actualResult}
                </p>
              </div>
            </div>

            {selectedResult.steps.length > 0 && (
              <div className="space-y-2">
                <h4 className="text-xs font-semibold text-slate-300">Steps Executed</h4>
                <ol className="list-decimal list-inside space-y-1 text-xs text-slate-400">
                  {selectedResult.steps.map((st, i) => (
                    <li key={i}>{st}</li>
                  ))}
                </ol>
              </div>
            )}

            {selectedResult.evidenceId && evidenceMap.has(selectedResult.evidenceId) && (
              <div className="space-y-2">
                <h4 className="text-xs font-semibold text-slate-300">Screenshot Evidence</h4>
                <AuthenticatedImage
                  scanId={scan.id}
                  fileName={evidenceMap.get(selectedResult.evidenceId)!.fileName}
                  alt={evidenceMap.get(selectedResult.evidenceId)!.label}
                  className="w-full max-h-80 object-contain bg-black rounded-lg border border-slate-800"
                />
              </div>
            )}

            {(selectedResult.consoleLogs.length > 0 || selectedResult.networkErrors.length > 0) && (
              <div className="space-y-2">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-300">
                  <Terminal className="w-3.5 h-3.5 text-rose-400" />
                  Captured Console &amp; Network Logs
                </div>
                <pre className="bg-slate-950 border border-slate-800 rounded-lg p-3 text-xs font-mono text-rose-300 overflow-x-auto">
                  {[...selectedResult.consoleLogs, ...selectedResult.networkErrors].join('\n')}
                </pre>
              </div>
            )}

            {(() => {
              const linkedBug = bugFindings.find((b) => b.testResultId === selectedResult.id);
              if (!linkedBug) return null;
              return (
                <div className="bg-rose-950/25 border border-rose-800/60 rounded-lg p-4 space-y-2 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-rose-300">
                      Linked Defect ({linkedBug.status.toUpperCase()} · Confidence:{' '}
                      {(linkedBug.confidenceLevel || 'high').toUpperCase()})
                    </span>
                    <span className="text-slate-400 font-mono truncate max-w-xs">
                      {linkedBug.pageUrl}
                    </span>
                  </div>
                  {linkedBug.affectedElement && (
                    <p className="text-slate-300">
                      <span className="text-slate-400 font-medium">Affected Element: </span>
                      <span className="font-mono text-rose-200">{linkedBug.affectedElement}</span>
                    </p>
                  )}
                  {linkedBug.reproductionSteps && linkedBug.reproductionSteps.length > 0 && (
                    <div>
                      <span className="text-slate-400 font-medium">Reproduction Steps:</span>
                      <ol className="list-decimal list-inside text-slate-300 mt-0.5 space-y-0.5">
                        {linkedBug.reproductionSteps.map((st, idx) => (
                          <li key={idx}>{st}</li>
                        ))}
                      </ol>
                    </div>
                  )}
                </div>
              );
            })()}

            <div className="bg-slate-900/70 border border-slate-800 rounded-lg p-4">
              <h4 className="text-xs font-semibold text-violet-300 mb-1">Suggested Resolution</h4>
              <p className="text-xs text-slate-300 leading-relaxed">
                {selectedResult.suggestedResolution}
              </p>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
