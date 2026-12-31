import React, { useMemo } from 'react';
import {
  AlertOctagon,
  ArrowRight,
  CheckCircle2,
  FileText,
  Globe,
  Play,
  ShieldAlert,
  Terminal,
  XCircle,
} from 'lucide-react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { getScanOutcomeBadgeClass, resolveScanAssessment } from '../lib/scanStatus';
import type {
  EngineStatusResponse,
  ProjectRecord,
  ReportRecord,
  ScanRunRecord,
} from '../types/qa';

interface DashboardViewProps {
  projects: ProjectRecord[];
  scans: ScanRunRecord[];
  reports: ReportRecord[];
  engineStatus: EngineStatusResponse | null;
  loading: boolean;
  onStartNewScan: () => void;
  onOpenScanResults: (scan: ScanRunRecord) => void;
  onOpenReportEditor: (report: ReportRecord) => void;
}

export const DashboardView: React.FC<DashboardViewProps> = ({
  projects,
  scans,
  reports,
  engineStatus,
  loading,
  onStartNewScan,
  onOpenScanResults,
  onOpenReportEditor,
}) => {
  const stats = useMemo(() => {
    const totalWebsites = projects.length;
    const totalRuns = scans.length;
    const passedTests = scans.reduce((acc, s) => acc + (s.passedCount || 0), 0);
    const failedTests = scans.reduce((acc, s) => acc + (s.failedCount || 0), 0);
    const criticalBugs = scans.reduce((acc, s) => acc + (s.criticalCount || 0), 0);
    return { totalWebsites, totalRuns, passedTests, failedTests, criticalBugs };
  }, [projects, scans]);

  const chartData = useMemo(() => {
    return scans
      .slice(0, 8)
      .reverse()
      .map((s) => ({
        name: s.scanName.length > 14 ? `${s.scanName.slice(0, 14)}…` : s.scanName,
        Passed: s.passedCount,
        Failed: s.failedCount,
        Blocked: s.blockedCount,
        Score: s.qualityScore,
      }));
  }, [scans]);

  return (
    <div className="space-y-8">
      {/* Header Row */}
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-slate-50">
            Autonomous QA Overview
          </h1>
          <p className="mt-1 text-sm text-slate-400">
            Real browser execution metrics, test coverage telemetry, and generated audit reports.
          </p>
        </div>
        <button
          onClick={onStartNewScan}
          className="inline-flex items-center gap-2 px-5 py-2.5 bg-blue-600 hover:bg-blue-500 text-white text-sm font-semibold rounded-lg transition-colors whitespace-nowrap shrink-0"
        >
          <Play className="w-4 h-4" />
          New Website Scan
        </button>
      </div>

      {/* Engine Readiness Warning if Chromium Unavailable */}
      {engineStatus && !engineStatus.available && (
        <div className="bg-amber-950/30 border border-amber-800/70 rounded-xl p-5 flex items-start gap-4">
          <ShieldAlert className="w-5 h-5 text-amber-400 shrink-0 mt-0.5" />
          <div className="space-y-1">
            <h3 className="text-sm font-semibold text-amber-200">
              Browser execution not configured
            </h3>
            <p className="text-xs text-amber-300/90 leading-relaxed">
              {engineStatus.setupInstructions}
            </p>
          </div>
        </div>
      )}

      {/* KPI Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-5 gap-4">
        <div className="bg-slate-900/60 backdrop-blur-md border border-slate-800/80 rounded-xl p-5">
          <div className="flex items-center justify-between text-xs text-slate-400">
            <span>Websites Tested</span>
            <Globe className="w-4 h-4 text-blue-400" />
          </div>
          <div className="mt-3 text-3xl font-bold text-slate-50 font-mono tabular-nums">
            {loading ? '—' : stats.totalWebsites}
          </div>
          <p className="mt-1 text-xs text-slate-500">Authorized domains</p>
        </div>

        <div className="bg-slate-900/60 backdrop-blur-md border border-slate-800/80 rounded-xl p-5">
          <div className="flex items-center justify-between text-xs text-slate-400">
            <span>Total Test Runs</span>
            <Terminal className="w-4 h-4 text-violet-400" />
          </div>
          <div className="mt-3 text-3xl font-bold text-slate-50 font-mono tabular-nums">
            {loading ? '—' : stats.totalRuns}
          </div>
          <p className="mt-1 text-xs text-slate-500">Executed browser suites</p>
        </div>

        <div className="bg-slate-900/60 backdrop-blur-md border border-slate-800/80 rounded-xl p-5">
          <div className="flex items-center justify-between text-xs text-slate-400">
            <span>Passed Tests</span>
            <CheckCircle2 className="w-4 h-4 text-emerald-400" />
          </div>
          <div className="mt-3 text-3xl font-bold text-emerald-400 font-mono tabular-nums">
            {loading ? '—' : stats.passedTests}
          </div>
          <p className="mt-1 text-xs text-slate-500">Verified assertions</p>
        </div>

        <div className="bg-slate-900/60 backdrop-blur-md border border-slate-800/80 rounded-xl p-5">
          <div className="flex items-center justify-between text-xs text-slate-400">
            <span>Failed Tests</span>
            <XCircle className="w-4 h-4 text-rose-400" />
          </div>
          <div className="mt-3 text-3xl font-bold text-rose-400 font-mono tabular-nums">
            {loading ? '—' : stats.failedTests}
          </div>
          <p className="mt-1 text-xs text-slate-500">Evidence captured</p>
        </div>

        <div className="bg-slate-900/60 backdrop-blur-md border border-slate-800/80 rounded-xl p-5 col-span-2 lg:col-span-1">
          <div className="flex items-center justify-between text-xs text-slate-400">
            <span>Critical Bugs</span>
            <AlertOctagon className="w-4 h-4 text-amber-400" />
          </div>
          <div className="mt-3 text-3xl font-bold text-amber-400 font-mono tabular-nums">
            {loading ? '—' : stats.criticalBugs}
          </div>
          <p className="mt-1 text-xs text-slate-500">Immediate attention</p>
        </div>
      </div>

      {/* Charts + Browser Status */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        <div className="lg:col-span-2 bg-slate-900/60 backdrop-blur-md border border-slate-800/80 rounded-xl p-6">
          <div className="flex items-center justify-between mb-6">
            <div>
              <h2 className="text-base font-semibold text-slate-100">Test Result Trends</h2>
              <p className="text-xs text-slate-400 mt-0.5">
                Passed vs. failed Playwright assertions across recent scans
              </p>
            </div>
            <span className="text-xs text-slate-400 font-mono tabular-nums">
              {chartData.length} recent scan(s)
            </span>
          </div>

          {chartData.length === 0 ? (
            <div className="h-64 flex flex-col items-center justify-center text-center border border-dashed border-slate-800 rounded-lg p-6">
              <p className="text-sm text-slate-300 font-medium">No scan metrics recorded yet</p>
              <p className="text-xs text-slate-500 mt-1 max-w-sm">
                Launch your first real Chromium scan on an authorized website to visualize pass/fail telemetry.
              </p>
              <button
                onClick={onStartNewScan}
                className="mt-4 px-4 py-2 bg-blue-600 hover:bg-blue-500 text-white text-xs font-medium rounded-lg transition-colors whitespace-nowrap shrink-0"
              >
                Run First Scan
              </button>
            </div>
          ) : (
            <div className="h-64 w-full">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={chartData} margin={{ top: 8, right: 8, left: -16, bottom: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#1e293b" vertical={false} />
                  <XAxis dataKey="name" stroke="#64748b" fontSize={11} tickLine={false} />
                  <YAxis stroke="#64748b" fontSize={11} tickLine={false} allowDecimals={false} />
                  <Tooltip
                    contentStyle={{
                      backgroundColor: '#0f172a',
                      borderColor: '#334155',
                      borderRadius: '8px',
                      fontSize: '12px',
                      color: '#f1f5f9',
                    }}
                  />
                  <Bar dataKey="Passed" fill="#10b981" radius={[4, 4, 0, 0]} />
                  <Bar dataKey="Failed" fill="#ef4444" radius={[4, 4, 0, 0]} />
                  <Bar dataKey="Blocked" fill="#f59e0b" radius={[4, 4, 0, 0]} />
                </BarChart>
              </ResponsiveContainer>
            </div>
          )}
        </div>

        {/* Recent Reports */}
        <div className="bg-slate-900/60 backdrop-blur-md border border-slate-800/80 rounded-xl p-6 flex flex-col">
          <div className="flex items-center justify-between mb-4">
            <h2 className="text-base font-semibold text-slate-100">Recent Reports</h2>
            <span className="text-xs text-slate-400 font-mono tabular-nums">{reports.length}</span>
          </div>

          {reports.length === 0 ? (
            <div className="flex-1 flex flex-col items-center justify-center text-center py-8 border border-dashed border-slate-800 rounded-lg px-4">
              <FileText className="w-6 h-6 text-slate-600 mb-2" />
              <p className="text-xs text-slate-400">
                Completed scans can generate downloadable PDF &amp; Word reports with embedded screenshots.
              </p>
            </div>
          ) : (
            <div className="divide-y divide-slate-800/80">
              {reports.slice(0, 5).map((rep) => {
                const linkedScan = scans.find((s) => s.id === rep.scanRunId);
                const linkedAssessment = linkedScan ? resolveScanAssessment(linkedScan) : null;
                const scoreText =
                  linkedAssessment && !linkedAssessment.qualityScoreAvailable
                    ? 'Score unavailable'
                    : `Score ${rep.qualityScore}/100`;
                return (
                  <button
                    key={rep.id}
                    onClick={() => onOpenReportEditor(rep)}
                    className="w-full text-left py-3 first:pt-0 last:pb-0 hover:bg-slate-800/30 px-2 -mx-2 rounded-lg transition-colors flex items-center justify-between gap-3 group"
                  >
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-slate-200 truncate group-hover:text-blue-400 transition-colors">
                        {rep.title}
                      </p>
                      <p className="text-xs text-slate-500 mt-0.5 truncate">
                        v{rep.currentVersionNumber} · {scoreText} · {rep.theme}
                      </p>
                    </div>
                    <ArrowRight className="w-4 h-4 text-slate-500 group-hover:text-blue-400 shrink-0" />
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* Recent Test Activity */}
      <div className="bg-slate-900/60 backdrop-blur-md border border-slate-800/80 rounded-xl overflow-hidden">
        <div className="px-6 py-4 border-b border-slate-800/80 flex items-center justify-between">
          <div>
            <h2 className="text-base font-semibold text-slate-100">Recent Test Activity</h2>
            <p className="text-xs text-slate-400 mt-0.5">
              Click any completed scan to inspect deterministic test results and evidence
            </p>
          </div>
          {engineStatus?.available && (
            <span className="text-xs text-slate-400 font-mono">
              Engine: {engineStatus.browserVersion || engineStatus.mode}
            </span>
          )}
        </div>

        {scans.length === 0 ? (
          <div className="p-10 text-center text-sm text-slate-400">
            No scans executed yet. Click <span className="text-slate-200 font-medium">New Website Scan</span> to audit a public website.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-800/80 text-xs text-slate-400">
                  <th className="py-3 px-6 font-medium">Scan Name</th>
                  <th className="py-3 px-4 font-medium">Target URL</th>
                  <th className="py-3 px-4 font-medium">Mode</th>
                  <th className="py-3 px-4 font-medium">Status</th>
                  <th className="py-3 px-4 font-medium text-right">Passed / Failed</th>
                  <th className="py-3 px-6 font-medium text-right">Quality Score</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/60 text-sm">
                {scans.slice(0, 8).map((scan) => {
                  const assessment = resolveScanAssessment(scan);
                  const testedPg = scan.pagesTested ?? 0;
                  const discPg = scan.pagesDiscovered ?? 0;
                  return (
                    <tr
                      key={scan.id}
                      onClick={() => onOpenScanResults(scan)}
                      className="hover:bg-slate-800/40 cursor-pointer transition-colors"
                    >
                      <td className="py-3.5 px-6 font-medium text-slate-100">{scan.scanName}</td>
                      <td className="py-3.5 px-4 text-slate-400 font-mono text-xs max-w-[240px] truncate">
                        {scan.targetUrl}
                      </td>
                      <td className="py-3.5 px-4 text-slate-300 text-xs capitalize">
                        {scan.scanMode} · {scan.viewport} ·{' '}
                        {assessment.websiteCoverageAvailable && discPg > 0 ? (
                          <span className="text-slate-400 font-mono">
                            {testedPg}/{discPg} pg (
                            {Math.min(100, Math.round((testedPg / discPg) * 100))}
                            %)
                          </span>
                        ) : (
                          <span className="text-amber-300/90 font-mono normal-case">
                            Coverage unavailable
                          </span>
                        )}
                      </td>
                      <td className="py-3.5 px-4 text-xs font-medium">
                        <span className={getScanOutcomeBadgeClass(assessment.outcome)}>
                          {assessment.outcomeLabel}
                        </span>
                      </td>
                      <td className="py-3.5 px-4 text-right font-mono tabular-nums text-xs">
                        <span className="text-emerald-400">{scan.passedCount}</span>
                        <span className="text-slate-600 mx-1">/</span>
                        <span className="text-rose-400">{scan.failedCount}</span>
                      </td>
                      <td className="py-3.5 px-6 text-right font-mono tabular-nums font-semibold">
                        {assessment.qualityScoreAvailable ? (
                          <span className="text-slate-100">{scan.qualityScore}/100</span>
                        ) : (
                          <span className="text-xs text-amber-300/90 font-medium">Unavailable</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
};
