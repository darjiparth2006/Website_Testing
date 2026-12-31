import React, { useMemo, useState } from 'react';
import {
  Check,
  FileDown,
  FileText,
  Loader2,
  Search,
  Sparkles,
  Trash2,
} from 'lucide-react';
import { updateUserSettingsDoc } from '../lib/firestoreService';
import { getScanOutcomeBadgeClass, resolveScanAssessment } from '../lib/scanStatus';
import type {
  ReportRecord,
  ReportTheme,
  ScanMode,
  ScanRunRecord,
  UserProfile,
  UserSettings,
  ViewportMode,
} from '../types/qa';

export const TestHistoryView: React.FC<{
  scans: ScanRunRecord[];
  onOpenScan: (scan: ScanRunRecord) => void;
  onDeleteScan: (scanId: string) => Promise<void>;
}> = ({ scans, onOpenScan, onDeleteScan }) => {
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<string>('all');

  const filtered = useMemo(() => {
    return scans.filter((s) => {
      const matchesText =
        !search.trim() ||
        s.scanName.toLowerCase().includes(search.toLowerCase()) ||
        s.targetUrl.toLowerCase().includes(search.toLowerCase());
      const assessment = resolveScanAssessment(s);
      const matchesStatus =
        statusFilter === 'all' ||
        (statusFilter === 'blocked'
          ? assessment.isBlocked
          : statusFilter === 'completed'
            ? !assessment.isBlocked && s.status === 'completed'
            : s.status === statusFilter);
      return matchesText && matchesStatus;
    });
  }, [scans, search, statusFilter]);

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-slate-50">Test Execution History</h1>
          <p className="text-sm text-slate-400 mt-1">
            Inspect past autonomous browser scans, captured screenshots, and deterministic outcomes.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <div className="relative">
            <Search className="w-4 h-4 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Filter by scan or URL..."
              className="bg-slate-950 border border-slate-800 rounded-lg pl-9 pr-4 py-2 text-xs text-slate-100 outline-none focus:border-blue-500"
            />
          </div>

          <div className="flex items-center gap-1 p-1 bg-slate-950 border border-slate-800 rounded-lg">
            {['all', 'completed', 'blocked', 'failed', 'cancelled'].map((st) => (
              <button
                key={st}
                onClick={() => setStatusFilter(st)}
                className={`px-3 py-1.5 text-xs font-medium rounded-md capitalize whitespace-nowrap shrink-0 ${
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
      </div>

      <div className="bg-slate-900/60 border border-slate-800/80 rounded-xl overflow-hidden">
        {filtered.length === 0 ? (
          <div className="p-12 text-center text-sm text-slate-400">
            No matching scan records found.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-800 text-xs text-slate-400">
                  <th className="py-3 px-6 font-medium">Scan Name</th>
                  <th className="py-3 px-4 font-medium">Target URL</th>
                  <th className="py-3 px-4 font-medium">Config</th>
                  <th className="py-3 px-4 font-medium">Status</th>
                  <th className="py-3 px-4 font-medium text-right">Pass / Fail</th>
                  <th className="py-3 px-4 font-medium text-right">Score</th>
                  <th className="py-3 px-6 font-medium text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/60 text-sm">
                {filtered.map((scan) => {
                  const assessment = resolveScanAssessment(scan);
                  return (
                    <tr
                      key={scan.id}
                      onClick={() => onOpenScan(scan)}
                      className="hover:bg-slate-800/40 cursor-pointer transition-colors"
                    >
                      <td className="py-3.5 px-6 font-medium text-slate-100">{scan.scanName}</td>
                      <td className="py-3.5 px-4 font-mono text-xs text-slate-400 max-w-[240px] truncate">
                        {scan.targetUrl}
                      </td>
                      <td className="py-3.5 px-4 text-xs text-slate-300 capitalize">
                        {scan.scanMode} · {scan.viewport}
                      </td>
                      <td className="py-3.5 px-4 text-xs font-semibold">
                        <span className={getScanOutcomeBadgeClass(assessment.outcome)}>
                          {assessment.outcomeLabel}
                        </span>
                      </td>
                      <td className="py-3.5 px-4 text-right font-mono tabular-nums text-xs">
                        <span className="text-emerald-400">{scan.passedCount}</span>
                        <span className="text-slate-600 mx-1">/</span>
                        <span className="text-rose-400">{scan.failedCount}</span>
                      </td>
                      <td className="py-3.5 px-4 text-right font-mono tabular-nums font-bold">
                        {assessment.qualityScoreAvailable ? (
                          <span className="text-slate-100">{scan.qualityScore}/100</span>
                        ) : (
                          <span className="text-xs text-amber-300/90 font-medium">Unavailable</span>
                        )}
                      </td>
                    <td className="py-3.5 px-6 text-right">
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          void onDeleteScan(scan.id);
                        }}
                        aria-label={`Delete scan ${scan.scanName}`}
                        className="p-1.5 text-slate-500 hover:text-rose-400 rounded hover:bg-slate-800"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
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

export const ReportsLibraryView: React.FC<{
  reports: ReportRecord[];
  onOpenEditor: (report: ReportRecord) => void;
}> = ({ reports, onOpenEditor }) => {
  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-slate-50">QA Reports Library</h1>
        <p className="text-sm text-slate-400 mt-1">
          Open any report in the AI Report Editor to customize prose, tables, themes, and export PDF or Word documents.
        </p>
      </div>

      {reports.length === 0 ? (
        <div className="bg-slate-900/60 border border-slate-800/80 rounded-xl p-12 text-center">
          <FileText className="w-9 h-9 text-slate-600 mx-auto mb-3" />
          <p className="text-sm text-slate-300 font-medium">No reports generated yet</p>
          <p className="text-xs text-slate-500 mt-1">
            Complete a website scan and click Generate PDF &amp; Word Report from the results page.
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-5">
          {reports.map((rep) => (
            <div
              key={rep.id}
              className="bg-slate-900/60 border border-slate-800/80 rounded-xl p-5 flex flex-col justify-between space-y-4"
            >
              <div>
                <div className="flex items-center justify-between text-xs text-slate-400 font-mono">
                  <span>v{rep.currentVersionNumber}</span>
                  <span>Score {rep.qualityScore}/100</span>
                </div>
                <h3 className="text-base font-semibold text-slate-100 mt-2 line-clamp-2">
                  {rep.title}
                </h3>
                <p className="text-xs text-slate-400 font-mono mt-1 truncate">{rep.targetUrl}</p>
                <p className="text-xs text-slate-500 mt-2 capitalize">Theme: {rep.theme}</p>
              </div>

              <button
                onClick={() => onOpenEditor(rep)}
                className="w-full inline-flex items-center justify-center gap-2 px-4 py-2 bg-blue-600 hover:bg-blue-500 text-white text-xs font-semibold rounded-lg transition-colors whitespace-nowrap shrink-0"
              >
                <Sparkles className="w-3.5 h-3.5" />
                Open in AI Report Editor
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

export const SettingsView: React.FC<{
  uid: string;
  profile: UserProfile | null;
  settings: UserSettings | null;
  onSettingsUpdated: (next: UserSettings) => void;
}> = ({ uid, profile, settings, onSettingsUpdated }) => {
  const [defaultScanMode, setDefaultScanMode] = useState<ScanMode>(
    settings?.defaultScanMode || 'quick',
  );
  const [defaultViewport, setDefaultViewport] = useState<ViewportMode>(
    settings?.defaultViewport || 'all',
  );
  const [defaultMaxDepth, setDefaultMaxDepth] = useState<number>(
    settings?.defaultMaxDepth || 2,
  );
  const [defaultReportTheme, setDefaultReportTheme] = useState<ReportTheme>(
    settings?.defaultReportTheme || 'corporate-light',
  );
  const [includeScreenshotsInPdf, setIncludeScreenshotsInPdf] = useState<boolean>(
    settings?.includeScreenshotsInPdf ?? true,
  );
  const [saving, setSaving] = useState(false);
  const [savedBanner, setSavedBanner] = useState(false);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setSavedBanner(false);
    try {
      await updateUserSettingsDoc(uid, {
        defaultScanMode,
        defaultViewport,
        defaultMaxDepth,
        defaultReportTheme,
        includeScreenshotsInPdf,
      });
      onSettingsUpdated({
        ownerId: uid,
        defaultScanMode,
        defaultViewport,
        defaultMaxDepth,
        defaultReportTheme,
        includeScreenshotsInPdf,
      });
      setSavedBanner(true);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="max-w-3xl space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-slate-50">Workspace Settings</h1>
        <p className="text-sm text-slate-400 mt-1">
          Account details and default scan and report generation preferences.
        </p>
      </div>

      {/* Account Card */}
      <div className="bg-slate-900/60 border border-slate-800/80 rounded-xl p-6 flex items-center gap-4">
        {profile?.photoURL ? (
          <img
            src={profile.photoURL}
            alt={profile.displayName}
            referrerPolicy="no-referrer"
            className="w-12 h-12 rounded-full border border-slate-700 object-cover"
          />
        ) : (
          <div className="w-12 h-12 rounded-full bg-blue-600/20 border border-blue-700 flex items-center justify-center text-blue-300 font-bold">
            {(profile?.displayName || 'Q')[0]}
          </div>
        )}
        <div>
          <p className="text-sm font-semibold text-slate-100">{profile?.displayName}</p>
          <p className="text-xs text-slate-400">{profile?.email}</p>
          <p className="text-[11px] text-slate-500 font-mono mt-0.5">UID: {uid}</p>
        </div>
      </div>

      <form
        onSubmit={handleSave}
        className="bg-slate-900/60 border border-slate-800/80 rounded-xl p-6 space-y-5"
      >
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-5">
          <div className="space-y-1.5">
            <label className="block text-xs font-medium text-slate-300">Default Scan Mode</label>
            <select
              value={defaultScanMode}
              onChange={(e) => setDefaultScanMode(e.target.value as ScanMode)}
              className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3.5 py-2.5 text-sm text-slate-100 outline-none"
            >
              <option value="quick">Quick Scan</option>
              <option value="deep">Deep Scan</option>
            </select>
          </div>

          <div className="space-y-1.5">
            <label className="block text-xs font-medium text-slate-300">Default Viewport</label>
            <select
              value={defaultViewport}
              onChange={(e) => setDefaultViewport(e.target.value as ViewportMode)}
              className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3.5 py-2.5 text-sm text-slate-100 outline-none"
            >
              <option value="all">All Viewports (Desktop, Tablet, Mobile)</option>
              <option value="desktop">Desktop (1440px)</option>
              <option value="tablet">Tablet (768px)</option>
              <option value="mobile">Mobile (390px)</option>
            </select>
          </div>

          <div className="space-y-1.5">
            <label className="block text-xs font-medium text-slate-300">
              Default Max Exploration Depth
            </label>
            <select
              value={defaultMaxDepth}
              onChange={(e) => setDefaultMaxDepth(Number(e.target.value))}
              className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3.5 py-2.5 text-sm text-slate-100 outline-none"
            >
              {[1, 2, 3, 4, 5].map((d) => (
                <option key={d} value={d}>
                  Depth {d}
                </option>
              ))}
            </select>
          </div>

          <div className="space-y-1.5">
            <label className="block text-xs font-medium text-slate-300">
              Default Report Theme
            </label>
            <select
              value={defaultReportTheme}
              onChange={(e) => setDefaultReportTheme(e.target.value as ReportTheme)}
              className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3.5 py-2.5 text-sm text-slate-100 outline-none"
            >
              <option value="corporate-light">Corporate Light</option>
              <option value="executive-dark">Executive Dark</option>
              <option value="technical-slate">Technical Slate</option>
            </select>
          </div>
        </div>

        <label className="flex items-center gap-3 cursor-pointer pt-2">
          <input
            type="checkbox"
            checked={includeScreenshotsInPdf}
            onChange={(e) => setIncludeScreenshotsInPdf(e.target.checked)}
            className="w-4 h-4 rounded border-slate-700 accent-blue-600"
          />
          <span className="text-xs text-slate-300">
            Embed captured Playwright screenshots in generated PDF and DOCX reports by default
          </span>
        </label>

        <div className="flex items-center justify-between pt-2">
          {savedBanner ? (
            <span className="inline-flex items-center gap-1.5 text-xs text-emerald-400">
              <Check className="w-4 h-4" />
              Preferences saved to Firestore
            </span>
          ) : (
            <span />
          )}

          <button
            type="submit"
            disabled={saving}
            className="inline-flex items-center gap-2 px-5 py-2.5 bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white text-xs font-semibold rounded-lg transition-colors whitespace-nowrap shrink-0"
          >
            {saving && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
            Save Settings
          </button>
        </div>
      </form>
    </div>
  );
};
