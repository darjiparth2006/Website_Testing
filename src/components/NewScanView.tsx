import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Eye,
  EyeOff,
  Loader2,
  Lock,
  Pause,
  Play,
  ShieldCheck,
  Square,
  XCircle,
} from 'lucide-react';
import { apiFetchJson, subscribeScanSseStream } from '../lib/apiClient';
import {
  createScanRunDoc,
  incrementProjectScanCount,
  makeSafeId,
  persistScanArtifacts,
  updateScanRunDoc,
  upsertProjectForUrl,
} from '../lib/firestoreService';
import type {
  BlockedTargetDetails,
  BugFindingRecord,
  CrawlerCoverageSummary,
  EngineStatusResponse,
  EvidenceRecord,
  LiveScanEvent,
  ScanMode,
  ScanOutcomeStatus,
  ScanRunRecord,
  TargetReachStatus,
  TestCaseRecord,
  TestResultRecord,
  UserSettings,
  ViewportMode,
} from '../types/qa';
import { getScanOutcomeLabel, isDiagnosticEvidence } from '../lib/scanStatus';
import { AuthenticatedImage } from './AuthenticatedImage';

interface NewScanViewProps {
  uid: string;
  settings: UserSettings | null;
  engineStatus: EngineStatusResponse | null;
  onScanCompleted: (scan: ScanRunRecord, aiSummary?: {
    executiveSummary: string;
    recommendations: Array<{ priority: 'Immediate' | 'High' | 'Medium' | 'Low'; title: string; detail: string }>;
    conclusion: string;
  }) => void;
}

export const NewScanView: React.FC<NewScanViewProps> = ({
  uid,
  settings,
  engineStatus,
  onScanCompleted,
}) => {
  const [targetUrl, setTargetUrl] = useState('https://example.com');
  const [scanName, setScanName] = useState('Homepage & Core Audit');
  const [scanMode, setScanMode] = useState<ScanMode>(settings?.defaultScanMode || 'quick');
  const [viewport, setViewport] = useState<ViewportMode>(settings?.defaultViewport || 'all');
  const [maxDepth, setMaxDepth] = useState<number>(
    settings?.defaultMaxDepth || (settings?.defaultScanMode === 'deep' ? 5 : 2),
  );
  const [maxPages, setMaxPages] = useState<number>(
    settings?.defaultScanMode === 'deep' ? 50 : 8,
  );
  const [instructions, setInstructions] = useState('');
  const [testUsername, setTestUsername] = useState('');
  const [testPassword, setTestPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [authorizedConfirmed, setAuthorizedConfirmed] = useState(false);

  const [urlValidationState, setUrlValidationState] = useState<{
    status: 'idle' | 'checking' | 'valid' | 'invalid';
    message?: string;
  }>({ status: 'idle' });

  const [starting, setStarting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  // Live scan execution state
  const [activeScan, setActiveScan] = useState<ScanRunRecord | null>(null);
  const [liveStatus, setLiveStatus] = useState<string>('idle');
  const [progressPercent, setProgressPercent] = useState(0);
  const [currentActivity, setCurrentActivity] = useState('');
  const [currentPage, setCurrentPage] = useState('');
  const [currentInteraction, setCurrentInteraction] = useState('');
  const [currentTest, setCurrentTest] = useState('');
  const [pagesDiscovered, setPagesDiscovered] = useState(0);
  const [pagesCompleted, setPagesCompleted] = useState(0);
  const [pagesRemaining, setPagesRemaining] = useState(0);
  const [pagesSkippedUrls, setPagesSkippedUrls] = useState(0);
  const [crawlCompletionPercent, setCrawlCompletionPercent] = useState(0);
  const [counts, setCounts] = useState({ passed: 0, failed: 0, blocked: 0, skipped: 0 });
  const [logs, setLogs] = useState<Array<{ ts: string; msg: string; level: string }>>([]);
  const [liveEvidence, setLiveEvidence] = useState<Array<Omit<EvidenceRecord, 'ownerId' | 'createdAt'>>>([]);
  const [humanPrompt, setHumanPrompt] = useState<string | null>(null);
  const [blockedDetails, setBlockedDetails] = useState<BlockedTargetDetails | null>(null);
  const [liveOutcome, setLiveOutcome] = useState<ScanOutcomeStatus | null>(null);
  const [targetReachStatus, setTargetReachStatus] = useState<TargetReachStatus | null>(null);
  const [persistingResults, setPersistingResults] = useState(false);

  const unsubscribeStreamRef = useRef<(() => void) | null>(null);
  const collectedRef = useRef<{
    testCases: Array<Omit<TestCaseRecord, 'ownerId' | 'createdAt'>>;
    testResults: Array<Omit<TestResultRecord, 'ownerId' | 'createdAt'>>;
    bugFindings: Array<Omit<BugFindingRecord, 'ownerId' | 'createdAt'>>;
    evidence: Array<Omit<EvidenceRecord, 'ownerId' | 'createdAt'>>;
  }>({ testCases: [], testResults: [], bugFindings: [], evidence: [] });

  useEffect(() => {
    return () => {
      unsubscribeStreamRef.current?.();
    };
  }, []);

  const handleValidateUrl = async () => {
    setUrlValidationState({ status: 'checking' });
    setFormError(null);
    try {
      const res = await apiFetchJson<{ valid: boolean; normalizedUrl?: string; error?: string }>(
        '/api/scans/validate-url',
        {
          method: 'POST',
          body: JSON.stringify({ url: targetUrl }),
        },
      );
      if (res.valid && res.normalizedUrl) {
        setTargetUrl(res.normalizedUrl);
        setUrlValidationState({
          status: 'valid',
          message: `Public target verified: ${res.normalizedUrl}`,
        });
      }
    } catch (err) {
      setUrlValidationState({
        status: 'invalid',
        message: err instanceof Error ? err.message : 'URL validation failed.',
      });
    }
  };

  const handleStartScan = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);

    if (!authorizedConfirmed) {
      setFormError('You must confirm ownership or explicit authorization before scanning.');
      return;
    }

    if (!engineStatus?.available) {
      setFormError(
        engineStatus?.setupInstructions ||
          'Browser execution not configured. Cannot start scan without Chromium.',
      );
      return;
    }

    setStarting(true);
    try {
      const valRes = await apiFetchJson<{ valid: boolean; normalizedUrl: string }>(
        '/api/scans/validate-url',
        {
          method: 'POST',
          body: JSON.stringify({ url: targetUrl }),
        },
      );
      const cleanUrl = valRes.normalizedUrl;
      setTargetUrl(cleanUrl);
      setUrlValidationState({ status: 'valid', message: `Public target verified: ${cleanUrl}` });

      const project = await upsertProjectForUrl(
        uid,
        cleanUrl,
        new URL(cleanUrl).hostname,
      );
      const scanId = makeSafeId('scan');

      const scanDoc: Omit<ScanRunRecord, 'createdAt' | 'updatedAt'> = {
        id: scanId,
        ownerId: uid,
        projectId: project.id,
        scanName: scanName.trim() || `${new URL(cleanUrl).hostname} QA Scan`,
        targetUrl: cleanUrl,
        scanMode,
        viewport,
        maxDepth,
        authorizedConfirmed: true,
        ...(instructions.trim() ? { instructions: instructions.trim() } : {}),
        status: 'queued',
        progressPercent: 0,
        pagesDiscovered: 0,
        passedCount: 0,
        failedCount: 0,
        blockedCount: 0,
        skippedCount: 0,
        qualityScore: 0,
        criticalCount: 0,
        highCount: 0,
        mediumCount: 0,
        lowCount: 0,
        infoCount: 0,
        executionMode: engineStatus.mode,
        ...(engineStatus.browserVersion ? { browserVersion: engineStatus.browserVersion } : {}),
      };

      await createScanRunDoc(scanDoc);
      await incrementProjectScanCount(project.id, scanId, project.totalScans || 0);

      // Reset live state
      collectedRef.current = { testCases: [], testResults: [], bugFindings: [], evidence: [] };
      setLogs([]);
      setLiveEvidence([]);
      setCounts({ passed: 0, failed: 0, blocked: 0, skipped: 0 });
      setPagesDiscovered(0);
      setPagesCompleted(0);
      setPagesRemaining(0);
      setPagesSkippedUrls(0);
      setCrawlCompletionPercent(0);
      setCurrentInteraction('');
      setProgressPercent(2);
      setLiveStatus('running');
      setHumanPrompt(null);
      setBlockedDetails(null);
      setLiveOutcome(null);
      setTargetReachStatus(null);
      setActiveScan(scanDoc);

      await apiFetchJson('/api/scans/start', {
        method: 'POST',
        body: JSON.stringify({
          scanId,
          scanName: scanDoc.scanName,
          targetUrl: cleanUrl,
          scanMode,
          viewport,
          maxDepth,
          maxPages,
          maxConcurrency: scanMode === 'deep' ? 2 : 1,
          maxExecutionTimeMs: scanMode === 'deep' ? 20 * 60 * 1000 : 5 * 60 * 1000,
          authorizedConfirmed: true,
          instructions: instructions.trim() || undefined,
          authCredentials:
            testUsername.trim() && testPassword
              ? { username: testUsername.trim(), password: testPassword }
              : undefined,
        }),
      });

      // Clear session-only password immediately from UI memory
      setTestPassword('');

      const unsub = await subscribeScanSseStream(
        scanId,
        async (ev: LiveScanEvent) => {
          if (ev.status) setLiveStatus(ev.status);
          if (ev.progressPercent !== undefined) setProgressPercent(ev.progressPercent);
          if (ev.currentActivity) setCurrentActivity(ev.currentActivity);
          if (ev.currentPage) setCurrentPage(ev.currentPage);
          if (ev.currentInteraction) setCurrentInteraction(ev.currentInteraction);
          if (ev.currentTest) setCurrentTest(ev.currentTest);
          if (ev.pagesDiscovered !== undefined) setPagesDiscovered(ev.pagesDiscovered);
          if (ev.pagesCompleted !== undefined) setPagesCompleted(ev.pagesCompleted);
          if (ev.pagesRemaining !== undefined) setPagesRemaining(ev.pagesRemaining);
          if (ev.pagesSkipped !== undefined) setPagesSkippedUrls(ev.pagesSkipped);
          if (ev.crawlCompletionPercent !== undefined) setCrawlCompletionPercent(ev.crawlCompletionPercent);

          if (ev.passedCount !== undefined) {
            setCounts({
              passed: ev.passedCount,
              failed: ev.failedCount || 0,
              blocked: ev.blockedCount || 0,
              skipped: ev.skippedCount || 0,
            });
          }

          if (ev.logMessage) {
            setLogs((prev) => [
              ...prev.slice(-150),
              { ts: ev.timestamp, msg: ev.logMessage!, level: ev.logLevel || 'info' },
            ]);
          }

          if (ev.type === 'test_case' && ev.testCase) {
            collectedRef.current.testCases.push(ev.testCase);
          }
          if (ev.type === 'test_result' && ev.testResult) {
            collectedRef.current.testResults.push(ev.testResult);
          }
          if (ev.type === 'bug_finding' && ev.bugFinding) {
            collectedRef.current.bugFindings.push(ev.bugFinding);
          }
          if (ev.type === 'evidence' && ev.evidence) {
            collectedRef.current.evidence.push(ev.evidence);
            setLiveEvidence((prev) => [...prev, ev.evidence!]);
          }

          if (ev.targetReachStatus) setTargetReachStatus(ev.targetReachStatus);
          if (ev.scanOutcome) setLiveOutcome(ev.scanOutcome);
          if (ev.blockedDetails) setBlockedDetails(ev.blockedDetails);

          if (ev.type === 'human_intervention') {
            setHumanPrompt(ev.interventionReason || 'Manual verification requested.');
          }

          if (ev.type === 'completed' || ev.type === 'failed' || ev.type === 'cancelled') {
            setHumanPrompt(null);
            setPersistingResults(true);
            try {
              const snapshot = await apiFetchJson<{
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
              }>(`/api/scans/${encodeURIComponent(scanId)}/results`).catch(() => ({
                ...collectedRef.current,
                pagesDiscovered: undefined,
                pagesTested: undefined,
                crawlerSummary: undefined,
                aiSummary: undefined,
              }));

              await persistScanArtifacts({
                ownerId: uid,
                testCases: snapshot.testCases,
                testResults: snapshot.testResults,
                bugFindings: snapshot.bugFindings,
                evidence: snapshot.evidence,
              });

              const finalCrawlerSummary = snapshot.crawlerSummary || ev.crawlerSummary;
              let crawlerSummaryJson: string | undefined;
              if (finalCrawlerSummary) {
                let candidate = { ...finalCrawlerSummary };
                let serialized = JSON.stringify(candidate);
                if (serialized.length > 235000) {
                  candidate = {
                    ...candidate,
                    discoveredUrls: candidate.discoveredUrls.slice(0, 120),
                    skippedPages: (candidate.skippedPages || []).slice(0, 80),
                  };
                  serialized = JSON.stringify(candidate);
                }
                crawlerSummaryJson = serialized.length <= 240000 ? serialized : undefined;
              }

              const finalScan: ScanRunRecord = {
                ...scanDoc,
                status: ev.type,
                progressPercent: ev.type === 'completed' ? 100 : ev.progressPercent || 0,
                pagesDiscovered: snapshot.pagesDiscovered ?? ev.pagesDiscovered ?? 0,
                pagesTested:
                  snapshot.pagesTested ??
                  ev.pagesCompleted ??
                  finalCrawlerSummary?.testedPages.length ??
                  0,
                ...(crawlerSummaryJson ? { crawlerSummaryJson } : {}),
                passedCount: ev.passedCount ?? counts.passed,
                failedCount: ev.failedCount ?? counts.failed,
                blockedCount: ev.blockedCount ?? counts.blocked,
                skippedCount: ev.skippedCount ?? counts.skipped,
                qualityScore: ev.qualityScore ?? 0,
                criticalCount: ev.criticalCount ?? 0,
                highCount: ev.highCount ?? 0,
                mediumCount: ev.mediumCount ?? 0,
                lowCount: ev.lowCount ?? 0,
                infoCount: ev.infoCount ?? 0,
                executionMode: ev.executionMode || scanDoc.executionMode,
                browserVersion: ev.browserVersion || scanDoc.browserVersion,
                ...(ev.errorMessage ? { errorMessage: ev.errorMessage } : {}),
              };

              await updateScanRunDoc(scanId, {
                status: finalScan.status,
                progressPercent: finalScan.progressPercent,
                pagesDiscovered: finalScan.pagesDiscovered,
                pagesTested: finalScan.pagesTested,
                crawlerSummaryJson: finalScan.crawlerSummaryJson,
                passedCount: finalScan.passedCount,
                failedCount: finalScan.failedCount,
                blockedCount: finalScan.blockedCount,
                skippedCount: finalScan.skippedCount,
                qualityScore: finalScan.qualityScore,
                criticalCount: finalScan.criticalCount,
                highCount: finalScan.highCount,
                mediumCount: finalScan.mediumCount,
                lowCount: finalScan.lowCount,
                infoCount: finalScan.infoCount,
                executionMode: finalScan.executionMode,
                browserVersion: finalScan.browserVersion,
                errorMessage: finalScan.errorMessage,
              });

              setActiveScan(finalScan);
              if (ev.type === 'completed') {
                onScanCompleted(finalScan, snapshot.aiSummary);
              }
            } finally {
              setPersistingResults(false);
            }
          }
        },
        (err) => {
          setLogs((prev) => [
            ...prev,
            { ts: new Date().toISOString(), msg: err.message, level: 'error' },
          ]);
        },
      );
      unsubscribeStreamRef.current = unsub;
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Unable to start scan.');
    } finally {
      setStarting(false);
    }
  };

  const sendControl = async (
    action: 'pause' | 'resume' | 'cancel' | 'human_continue' | 'human_cancel',
  ) => {
    if (!activeScan) return;
    if (action === 'human_continue' || action === 'human_cancel') {
      setHumanPrompt(null);
    }
    await apiFetchJson(`/api/scans/${encodeURIComponent(activeScan.id)}/control`, {
      method: 'POST',
      body: JSON.stringify({ action }),
    });
  };

  if (activeScan) {
    const isTerminal =
      liveStatus === 'completed' || liveStatus === 'failed' || liveStatus === 'cancelled';

    return (
      <div className="space-y-6">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div>
            <div className="flex items-center gap-2.5 text-xs text-slate-400">
              {liveStatus === 'running' && (
                <span className="inline-block w-2 h-2 rounded-full bg-blue-400 animate-pulse" />
              )}
              <span className="uppercase tracking-wider font-medium text-slate-300">
                {liveOutcome ? getScanOutcomeLabel(liveOutcome) : liveStatus.replace('_', ' ')}
              </span>
              {targetReachStatus && targetReachStatus !== 'TARGET_WEBSITE_REACHED' && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="font-mono text-amber-300">{targetReachStatus}</span>
                </>
              )}
              <span aria-hidden="true">·</span>
              <span className="font-mono">{activeScan.targetUrl}</span>
            </div>
            <h1 className="text-2xl font-bold text-slate-50 mt-1">{activeScan.scanName}</h1>
          </div>

          <div className="flex items-center gap-2.5">
            {liveStatus === 'running' && (
              <button
                onClick={() => sendControl('pause')}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 bg-slate-800 hover:bg-slate-700 text-slate-100 text-xs font-medium rounded-lg transition-colors whitespace-nowrap shrink-0"
              >
                <Pause className="w-3.5 h-3.5" />
                Pause
              </button>
            )}
            {liveStatus === 'paused' && (
              <button
                onClick={() => sendControl('resume')}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 bg-blue-600 hover:bg-blue-500 text-white text-xs font-medium rounded-lg transition-colors whitespace-nowrap shrink-0"
              >
                <Play className="w-3.5 h-3.5" />
                Resume
              </button>
            )}
            {!isTerminal && (
              <button
                onClick={() => sendControl('cancel')}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 bg-rose-950/60 hover:bg-rose-900/70 border border-rose-800/70 text-rose-200 text-xs font-medium rounded-lg transition-colors whitespace-nowrap shrink-0"
              >
                <Square className="w-3.5 h-3.5" />
                Cancel Scan
              </button>
            )}
            {isTerminal && (
              <button
                onClick={() => setActiveScan(null)}
                className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-100 text-xs font-medium rounded-lg transition-colors whitespace-nowrap shrink-0"
              >
                Configure Another Scan
              </button>
            )}
          </div>
        </div>

        {/* Human Intervention Banner */}
        {humanPrompt && (
          <div className="bg-amber-950/40 border border-amber-700/80 rounded-xl p-5 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-4">
              <div className="flex items-start gap-3">
                <AlertTriangle className="w-5 h-5 text-amber-400 shrink-0 mt-0.5" />
                <div className="space-y-1">
                  <h3 className="text-sm font-semibold text-amber-200">
                    Target Verification Required — Scan Paused
                  </h3>
                  <p className="text-xs text-amber-300/90">{humanPrompt}</p>
                </div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  onClick={() => sendControl('human_continue')}
                  className="px-3.5 py-2 bg-amber-600 hover:bg-amber-500 text-white text-xs font-medium rounded-lg whitespace-nowrap shrink-0"
                >
                  Re-check Target Website
                </button>
                <button
                  onClick={() => sendControl('human_cancel')}
                  className="px-3.5 py-2 bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-medium rounded-lg whitespace-nowrap shrink-0"
                >
                  Mark Scan as Blocked / Abort
                </button>
              </div>
            </div>

            {blockedDetails && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs border-t border-amber-800/60 pt-3">
                <div>
                  <span className="text-amber-400/80 font-medium">What happened:</span>
                  <p className="text-amber-100 mt-0.5">{blockedDetails.whatHappened}</p>
                </div>
                <div>
                  <span className="text-amber-400/80 font-medium">Affected URL:</span>
                  <p className="text-amber-100 font-mono mt-0.5 break-all">{blockedDetails.url}</p>
                </div>
                <div>
                  <span className="text-amber-400/80 font-medium">Browser displayed:</span>
                  <p className="text-amber-100 mt-0.5">{blockedDetails.browserDisplayed}</p>
                </div>
                <div>
                  <span className="text-amber-400/80 font-medium">Human intervention:</span>
                  <p className="text-amber-100 mt-0.5">
                    {blockedDetails.humanInterventionPossible
                      ? 'Live browser session is paused and preserved. Complete verification if permitted, then click Re-check Target Website.'
                      : 'Human intervention cannot bypass this server-side restriction.'}
                  </p>
                </div>
                {blockedDetails.couldNotTest.length > 0 && (
                  <div className="sm:col-span-2">
                    <span className="text-amber-400/80 font-medium">What could not be tested yet:</span>
                    <p className="text-amber-100/90 mt-0.5">{blockedDetails.couldNotTest.join(', ')}</p>
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {/* Progress & Live Metrics */}
        <div className="bg-slate-900/60 backdrop-blur-md border border-slate-800/80 rounded-xl p-6 space-y-5">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div>
              <p className="text-xs text-slate-400">Current Browser Activity</p>
              <p className="text-sm font-medium text-slate-100 mt-0.5">
                {persistingResults
                  ? 'Saving test evidence and results to Firestore...'
                  : currentActivity || 'Executing Playwright checks'}
              </p>
              {currentPage && (
                <p className="text-xs text-slate-400 font-mono mt-0.5 truncate max-w-2xl">
                  Page: {currentPage} {currentTest ? `· Test: ${currentTest}` : ''}
                </p>
              )}
              {currentInteraction && (
                <p className="text-xs text-blue-300/90 mt-0.5 truncate max-w-2xl">
                  Interaction: {currentInteraction}
                </p>
              )}
            </div>
            <span className="text-2xl font-bold font-mono tabular-nums text-blue-400">
              {progressPercent}%
            </span>
          </div>

          <div className="w-full h-2 bg-slate-950 rounded-full overflow-hidden border border-slate-800">
            <div
              className="h-full bg-gradient-to-r from-blue-500 to-violet-500 transition-all duration-300"
              style={{ width: `${progressPercent}%` }}
            />
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3.5 pt-2">
            <div className="bg-slate-950/60 border border-slate-800/80 rounded-lg p-3.5">
              <span className="text-xs text-slate-400">Tested / Discovered</span>
              <p className="text-xl font-bold text-slate-100 font-mono tabular-nums mt-1">
                {pagesCompleted} <span className="text-sm text-slate-500">/ {pagesDiscovered}</span>
              </p>
            </div>
            <div className="bg-slate-950/60 border border-slate-800/80 rounded-lg p-3.5">
              <span className="text-xs text-slate-400">Queue / Skipped</span>
              <p className="text-xl font-bold text-slate-200 font-mono tabular-nums mt-1">
                {pagesRemaining} <span className="text-sm text-slate-500">· {pagesSkippedUrls} skip</span>
              </p>
            </div>
            <div className="bg-slate-950/60 border border-slate-800/80 rounded-lg p-3.5">
              <span className="text-xs text-slate-400">Crawl Completion</span>
              <p className="text-xl font-bold text-violet-400 font-mono tabular-nums mt-1">
                {crawlCompletionPercent}%
              </p>
            </div>
            <div className="bg-slate-950/60 border border-slate-800/80 rounded-lg p-3.5">
              <span className="text-xs text-slate-400">Passed / Failed</span>
              <p className="text-xl font-bold font-mono tabular-nums mt-1">
                <span className="text-emerald-400">{counts.passed}</span>
                <span className="text-slate-600 mx-1">/</span>
                <span className="text-rose-400">{counts.failed}</span>
              </p>
            </div>
            <div className="bg-slate-950/60 border border-slate-800/80 rounded-lg p-3.5">
              <span className="text-xs text-slate-400">Blocked</span>
              <p className="text-xl font-bold text-amber-400 font-mono tabular-nums mt-1">
                {counts.blocked}
              </p>
            </div>
            <div className="bg-slate-950/60 border border-slate-800/80 rounded-lg p-3.5">
              <span className="text-xs text-slate-400">Screenshots</span>
              <p className="text-xl font-bold text-blue-400 font-mono tabular-nums mt-1">
                {liveEvidence.length}
              </p>
            </div>
          </div>
        </div>

        {/* Live Log + Captured Screenshots */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          <div className="bg-slate-900/60 border border-slate-800/80 rounded-xl p-5 flex flex-col">
            <h3 className="text-sm font-semibold text-slate-100 mb-3">Live Execution Stream</h3>
            <div className="bg-[#050811] border border-slate-800/80 rounded-lg p-3.5 h-72 overflow-y-auto font-mono text-xs space-y-1.5">
              {logs.length === 0 ? (
                <p className="text-slate-500">Waiting for browser worker events...</p>
              ) : (
                logs.map((entry, idx) => (
                  <div key={idx} className="flex items-start gap-2">
                    <span className="text-slate-600 shrink-0">
                      {new Date(entry.ts).toLocaleTimeString()}
                    </span>
                    <span
                      className={
                        entry.level === 'error'
                          ? 'text-rose-400'
                          : entry.level === 'success'
                            ? 'text-emerald-400'
                            : entry.level === 'warn'
                              ? 'text-amber-400'
                              : 'text-slate-300'
                      }
                    >
                      {entry.msg}
                    </span>
                  </div>
                ))
              )}
            </div>
          </div>

          <div className="bg-slate-900/60 border border-slate-800/80 rounded-xl p-5 flex flex-col">
            {(() => {
              const websiteShots = liveEvidence.filter((e) => !isDiagnosticEvidence(e));
              const diagnosticShots = liveEvidence.filter((e) => isDiagnosticEvidence(e));
              return (
                <>
                  <h3 className="text-sm font-semibold text-slate-100 mb-3">
                    Captured Browser Evidence ({websiteShots.length}
                    {diagnosticShots.length > 0 ? ` · ${diagnosticShots.length} diagnostic` : ''})
                  </h3>
                  {liveEvidence.length === 0 ? (
                    <div className="h-72 border border-dashed border-slate-800 rounded-lg flex items-center justify-center text-xs text-slate-500">
                      Screenshots will appear here as Playwright captures pages and findings.
                    </div>
                  ) : (
                    <div className="space-y-4 h-72 overflow-y-auto pr-1">
                      {diagnosticShots.length > 0 && (
                        <div className="space-y-2">
                          <p className="text-[11px] font-semibold uppercase tracking-wider text-amber-300">
                            Diagnostic / Challenge Evidence ({diagnosticShots.length})
                          </p>
                          <div className="grid grid-cols-2 gap-3">
                            {diagnosticShots.map((ev) => (
                              <div
                                key={ev.id}
                                className="bg-amber-950/20 border border-amber-800/60 rounded-lg overflow-hidden"
                              >
                                <AuthenticatedImage
                                  scanId={activeScan.id}
                                  fileName={ev.fileName}
                                  alt={ev.label}
                                  className="w-full h-24 object-cover"
                                />
                                <div className="p-2">
                                  <p className="text-xs font-medium text-amber-100 truncate">{ev.label}</p>
                                  <p className="text-[11px] text-amber-300/70 font-mono">Diagnostic only</p>
                                </div>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}
                      {websiteShots.length > 0 && (
                        <div className="grid grid-cols-2 gap-3">
                          {websiteShots.map((ev) => (
                            <div
                              key={ev.id}
                              className="bg-slate-950/70 border border-slate-800 rounded-lg overflow-hidden"
                            >
                              <AuthenticatedImage
                                scanId={activeScan.id}
                                fileName={ev.fileName}
                                alt={ev.label}
                                className="w-full h-28 object-cover"
                              />
                              <div className="p-2">
                                <p className="text-xs font-medium text-slate-200 truncate">{ev.label}</p>
                                <p className="text-[11px] text-slate-500 font-mono">{ev.viewport}</p>
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </>
              );
            })()}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="max-w-4xl space-y-6">
      <div>
        <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-slate-50">
          New Autonomous Website Scan
        </h1>
        <p className="mt-1 text-sm text-slate-400">
          Configure an isolated Playwright Chromium audit with Gemini scenario planning and evidence capture.
        </p>
      </div>

      <form
        onSubmit={handleStartScan}
        className="bg-slate-900/60 backdrop-blur-md border border-slate-800/80 rounded-xl p-6 sm:p-8 space-y-6"
      >
        {/* Target URL */}
        <div className="space-y-2">
          <label htmlFor="target-url" className="block text-sm font-medium text-slate-200">
            Target Website URL
          </label>
          <div className="flex flex-col sm:flex-row gap-3">
            <input
              id="target-url"
              type="url"
              required
              value={targetUrl}
              onChange={(e) => {
                setTargetUrl(e.target.value);
                setUrlValidationState({ status: 'idle' });
              }}
              placeholder="https://your-authorized-site.com"
              className="flex-1 bg-slate-950 border border-slate-800 focus:border-blue-500 rounded-lg px-4 py-2.5 text-sm text-slate-100 font-mono outline-none transition-colors"
            />
            <button
              type="button"
              onClick={handleValidateUrl}
              disabled={urlValidationState.status === 'checking'}
              className="px-4 py-2.5 bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-medium rounded-lg transition-colors whitespace-nowrap shrink-0 inline-flex items-center justify-center gap-2"
            >
              {urlValidationState.status === 'checking' ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <ShieldCheck className="w-3.5 h-3.5 text-blue-400" />
              )}
              Verify Public Target
            </button>
          </div>
          {urlValidationState.status === 'valid' && (
            <p className="text-xs text-emerald-400 flex items-center gap-1.5">
              <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
              {urlValidationState.message}
            </p>
          )}
          {urlValidationState.status === 'invalid' && (
            <p className="text-xs text-rose-400 flex items-center gap-1.5">
              <XCircle className="w-3.5 h-3.5 shrink-0" />
              {urlValidationState.message}
            </p>
          )}
        </div>

        {/* Scan Name, Max Depth & Max Pages */}
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-5">
          <div className="space-y-2">
            <label htmlFor="scan-name" className="block text-sm font-medium text-slate-200">
              Scan Name
            </label>
            <input
              id="scan-name"
              type="text"
              required
              maxLength={140}
              value={scanName}
              onChange={(e) => setScanName(e.target.value)}
              className="w-full bg-slate-950 border border-slate-800 focus:border-blue-500 rounded-lg px-4 py-2.5 text-sm text-slate-100 outline-none"
            />
          </div>

          <div className="space-y-2">
            <label htmlFor="max-depth" className="block text-sm font-medium text-slate-200">
              Max Depth ({maxDepth})
            </label>
            <input
              id="max-depth"
              type="range"
              min={1}
              max={5}
              value={maxDepth}
              onChange={(e) => setMaxDepth(Number(e.target.value))}
              className="w-full accent-blue-500 mt-2"
            />
            <div className="flex justify-between text-[11px] text-slate-500 font-mono">
              <span>1</span>
              <span>3</span>
              <span>5 (Deep)</span>
            </div>
          </div>

          <div className="space-y-2">
            <label htmlFor="max-pages" className="block text-sm font-medium text-slate-200">
              Max Pages ({maxPages})
            </label>
            <input
              id="max-pages"
              type="range"
              min={3}
              max={100}
              step={1}
              value={maxPages}
              onChange={(e) => setMaxPages(Number(e.target.value))}
              className="w-full accent-violet-500 mt-2"
            />
            <div className="flex justify-between text-[11px] text-slate-500 font-mono">
              <span>8 (Quick)</span>
              <span>50 (Deep Default)</span>
              <span>100</span>
            </div>
          </div>
        </div>

        {/* Scan Mode & Viewport */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-5">
          <div className="space-y-2">
            <span className="block text-sm font-medium text-slate-200">Scan Mode</span>
            <div className="grid grid-cols-2 gap-2 p-1 bg-slate-950 border border-slate-800 rounded-lg">
              {(['quick', 'deep'] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  onClick={() => {
                    setScanMode(mode);
                    setMaxPages(mode === 'deep' ? 50 : 8);
                    setMaxDepth(mode === 'deep' ? 5 : 2);
                  }}
                  className={`py-2 px-3 rounded-md text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
                    scanMode === mode
                      ? 'bg-blue-600 text-white'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {mode === 'quick' ? 'Quick Scan' : 'Deep Scan'}
                </button>
              ))}
            </div>
            <p className="text-xs text-slate-500">
              {scanMode === 'quick'
                ? 'Lightweight priority crawl (default 8 pages, depth 2, 1 worker): checks key navigation, interactive controls, auth gates, search, and core accessibility.'
                : 'Concurrent Deep Scan (default 50 pages, depth 5, 2 workers, 20m limit): queues priority internal/sitemap/submenu pages with skip tracking, multi-viewport layout checks, and page-level audits.'}
            </p>
          </div>

          <div className="space-y-2">
            <span className="block text-sm font-medium text-slate-200">Browser Viewport</span>
            <div className="grid grid-cols-4 gap-1 p-1 bg-slate-950 border border-slate-800 rounded-lg">
              {(['desktop', 'tablet', 'mobile', 'all'] as const).map((vp) => (
                <button
                  key={vp}
                  type="button"
                  onClick={() => setViewport(vp)}
                  className={`py-2 px-2 rounded-md text-xs font-semibold capitalize transition-colors whitespace-nowrap shrink-0 ${
                    viewport === vp
                      ? 'bg-violet-600 text-white'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {vp}
                </button>
              ))}
            </div>
            <p className="text-xs text-slate-500">
              All tests Desktop (1440px), Tablet (768px), and Mobile (390px) layouts.
            </p>
          </div>
        </div>

        {/* Optional Session-Only Credentials */}
        <div className="border-t border-slate-800/80 pt-5 space-y-3">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2 text-sm font-medium text-slate-200">
              <Lock className="w-4 h-4 text-slate-400" />
              Optional Test Account Credentials (Session-Only)
            </div>
            <span className="text-xs text-slate-500">Never logged or persisted to database</span>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <input
              type="text"
              value={testUsername}
              onChange={(e) => setTestUsername(e.target.value)}
              placeholder="Test username or email (optional)"
              autoComplete="off"
              className="bg-slate-950 border border-slate-800 focus:border-blue-500 rounded-lg px-4 py-2 text-sm text-slate-100 outline-none"
            />
            <div className="relative">
              <input
                type={showPassword ? 'text' : 'password'}
                value={testPassword}
                onChange={(e) => setTestPassword(e.target.value)}
                placeholder="Test password (optional)"
                autoComplete="new-password"
                className="w-full bg-slate-950 border border-slate-800 focus:border-blue-500 rounded-lg px-4 py-2 pr-10 text-sm text-slate-100 outline-none"
              />
              <button
                type="button"
                onClick={() => setShowPassword((v) => !v)}
                aria-label="Toggle password visibility"
                className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-500 hover:text-slate-300"
              >
                {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
              </button>
            </div>
          </div>
        </div>

        {/* Custom AI Instructions */}
        <div className="space-y-2">
          <label htmlFor="ai-instructions" className="block text-sm font-medium text-slate-200">
            Optional QA Focus Instructions
          </label>
          <textarea
            id="ai-instructions"
            rows={2}
            maxLength={1500}
            value={instructions}
            onChange={(e) => setInstructions(e.target.value)}
            placeholder="E.g., Prioritize navigation drawer, pricing page layout, and search bar validation."
            className="w-full bg-slate-950 border border-slate-800 focus:border-blue-500 rounded-lg px-4 py-2.5 text-sm text-slate-100 outline-none resize-none"
          />
        </div>

        {/* Authorization & SSRF Notice */}
        <div className="bg-slate-950/70 border border-slate-800 rounded-lg p-4 space-y-3">
          <p className="text-xs text-slate-400 leading-relaxed">
            BUG HUNTER X enforces strict SSRF protection: localhost, private IP ranges, internal networks, and cloud metadata endpoints are blocked. Never run automated tests against websites you do not own or lack explicit permission to audit.
          </p>
          <label className="flex items-start gap-3 cursor-pointer">
            <input
              type="checkbox"
              checked={authorizedConfirmed}
              onChange={(e) => setAuthorizedConfirmed(e.target.checked)}
              className="mt-0.5 w-4 h-4 rounded border-slate-700 accent-blue-600"
            />
            <span className="text-xs font-medium text-slate-200">
              I confirm that I own this website or have explicit authorization from the owner to run automated browser QA tests against it.
            </span>
          </label>
        </div>

        {formError && (
          <div className="p-3.5 bg-rose-950/40 border border-rose-800/80 rounded-lg text-xs text-rose-200">
            {formError}
          </div>
        )}

        <div className="flex items-center justify-end gap-3 pt-2">
          <button
            type="submit"
            disabled={starting || !authorizedConfirmed}
            className="inline-flex items-center gap-2 px-6 py-3 bg-blue-600 hover:bg-blue-500 disabled:opacity-50 disabled:cursor-not-allowed text-white text-sm font-semibold rounded-lg transition-colors whitespace-nowrap shrink-0"
          >
            {starting ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin" />
                Launching Chromium...
              </>
            ) : (
              <>
                <Play className="w-4 h-4" />
                Start Autonomous Scan
              </>
            )}
          </button>
        </div>
      </form>
    </div>
  );
};
