import React, { useCallback, useEffect, useState } from 'react';
import { onAuthStateChanged, type User } from 'firebase/auth';
import {
  Bug,
  FileText,
  History,
  LayoutDashboard,
  Loader2,
  LogOut,
  Menu,
  Play,
  Settings,
  ShieldCheck,
  Sparkles,
  X,
} from 'lucide-react';
import { AIReportEditorView } from './components/AIReportEditorView';
import { DashboardView } from './components/DashboardView';
import { ErrorBoundary } from './components/ErrorBoundary';
import {
  ReportsLibraryView,
  SettingsView,
  TestHistoryView,
} from './components/HistoryAndReportsViews';
import { NewScanView } from './components/NewScanView';
import { TestResultsView } from './components/TestResultsView';
import { apiFetchJson } from './lib/apiClient';
import {
  auth,
  isFirebaseReady,
  signInWithGoogle,
  signOutUser,
  testFirestoreConnection,
} from './lib/firebase';
import {
  deleteScanRecord,
  ensureUserProfileAndSettings,
  fetchScanArtifacts,
  fetchUserProjects,
  fetchUserReports,
  fetchUserScanRuns,
} from './lib/firestoreService';
import type {
  BugFindingRecord,
  EngineStatusResponse,
  EvidenceRecord,
  ProjectRecord,
  ReportRecord,
  ScanRunRecord,
  TestResultRecord,
  UserProfile,
  UserSettings,
} from './types/qa';

type NavSection =
  | 'dashboard'
  | 'new-scan'
  | 'history'
  | 'reports'
  | 'ai-editor'
  | 'settings'
  | 'results';

function BugHunterApp() {
  const [authReady, setAuthReady] = useState(false);
  const [user, setUser] = useState<User | null>(null);
  const [authError, setAuthError] = useState<string | null>(null);
  const [signingIn, setSigningIn] = useState(false);

  const [profile, setProfile] = useState<UserProfile | null>(null);
  const [settings, setSettings] = useState<UserSettings | null>(null);
  const [projects, setProjects] = useState<ProjectRecord[]>([]);
  const [scans, setScans] = useState<ScanRunRecord[]>([]);
  const [reports, setReports] = useState<ReportRecord[]>([]);
  const [engineStatus, setEngineStatus] = useState<EngineStatusResponse | null>(null);
  const [dataLoading, setDataLoading] = useState(false);

  const [activeNav, setActiveNav] = useState<NavSection>('dashboard');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  // Selected Scan Results context
  const [selectedScan, setSelectedScan] = useState<ScanRunRecord | null>(null);
  const [selectedScanArtifacts, setSelectedScanArtifacts] = useState<{
    testResults: TestResultRecord[];
    bugFindings: BugFindingRecord[];
    evidence: EvidenceRecord[];
    aiSummary?: {
      executiveSummary: string;
      recommendations: Array<{
        priority: 'Immediate' | 'High' | 'Medium' | 'Low';
        title: string;
        detail: string;
      }>;
      conclusion: string;
    };
  }>({ testResults: [], bugFindings: [], evidence: [] });
  const [loadingScanResults, setLoadingScanResults] = useState(false);

  // Selected Report for AI Report Editor
  const [selectedReport, setSelectedReport] = useState<ReportRecord | null>(null);

  useEffect(() => {
    void testFirestoreConnection();
    const unsub = onAuthStateChanged(auth, (u) => {
      setUser(u);
      setAuthReady(true);
    });
    return unsub;
  }, []);

  const loadWorkspaceData = useCallback(async (currentUser: User) => {
    setDataLoading(true);
    try {
      const [{ profile: p, settings: s }, projList, scanList, repList, eng] = await Promise.all([
        ensureUserProfileAndSettings(currentUser),
        fetchUserProjects(currentUser.uid),
        fetchUserScanRuns(currentUser.uid),
        fetchUserReports(currentUser.uid),
        apiFetchJson<EngineStatusResponse>('/api/engine/status').catch(() => null),
      ]);
      setProfile(p);
      setSettings(s);
      setProjects(projList);
      setScans(scanList);
      setReports(repList);
      if (eng) setEngineStatus(eng);
    } finally {
      setDataLoading(false);
    }
  }, []);

  useEffect(() => {
    if (authReady && user) {
      void loadWorkspaceData(user);
    }
  }, [authReady, user, loadWorkspaceData]);

  const handleGoogleSignIn = async () => {
    setSigningIn(true);
    setAuthError(null);
    try {
      await signInWithGoogle();
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Google Sign-In failed.');
    } finally {
      setSigningIn(false);
    }
  };

  const handleOpenScanResults = async (
    scan: ScanRunRecord,
    aiSummary?: {
      executiveSummary: string;
      recommendations: Array<{
        priority: 'Immediate' | 'High' | 'Medium' | 'Low';
        title: string;
        detail: string;
      }>;
      conclusion: string;
    },
  ) => {
    if (!user) return;
    setSelectedScan(scan);
    setActiveNav('results');
    setLoadingScanResults(true);
    try {
      const artifacts = await fetchScanArtifacts(user.uid, scan.id);
      setSelectedScanArtifacts({ ...artifacts, aiSummary });
    } finally {
      setLoadingScanResults(false);
    }
  };

  if (!authReady) {
    return (
      <div className="min-h-screen bg-[#060913] text-slate-200 flex items-center justify-center gap-3">
        <Loader2 className="w-5 h-5 animate-spin text-blue-500" />
        <span className="text-sm">Initializing BUG HUNTER X...</span>
      </div>
    );
  }

  if (!user) {
    return (
      <div className="min-h-screen bg-[#060913] text-slate-100 flex flex-col justify-between p-6 sm:p-10">
        <header className="max-w-6xl w-full mx-auto flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-gradient-to-br from-blue-600 to-violet-600 flex items-center justify-center">
              <Bug className="w-4 h-4 text-white" />
            </div>
            <span className="font-bold text-lg tracking-tight text-slate-50 whitespace-nowrap shrink-0">
              BUG HUNTER X
            </span>
          </div>
          <span className="text-xs text-slate-400">Autonomous Website QA Platform</span>
        </header>

        <main className="max-w-3xl w-full mx-auto my-12 bg-slate-900/60 backdrop-blur-md border border-slate-800/80 rounded-2xl p-8 sm:p-12 space-y-8">
          <div className="space-y-4">
            <h1 className="text-3xl sm:text-4xl font-bold tracking-tight text-slate-50 leading-tight">
              Autonomous Browser QA, Evidence Capture, and AI-Editable Reporting
            </h1>
            <p className="text-base text-slate-300 leading-relaxed max-w-2xl">
              Submit any authorized website URL. BUG HUNTER X launches an isolated Playwright Chromium browser, executes deterministic and Gemini-planned QA checks, runs axe-core accessibility audits, captures screenshots, and generates editable PDF &amp; Word reports.
            </p>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 pt-2 border-t border-slate-800/80 text-xs text-slate-300">
            <div className="space-y-1">
              <p className="font-semibold text-slate-100">Real Chromium Execution</p>
              <p className="text-slate-400">Live SSE telemetry, console/network capture, and Sharp screenshots.</p>
            </div>
            <div className="space-y-1">
              <p className="font-semibold text-slate-100">Gemini Test &amp; Report AI</p>
              <p className="text-slate-400">Prioritized journeys and conversational report editing with version history.</p>
            </div>
            <div className="space-y-1">
              <p className="font-semibold text-slate-100">SSRF &amp; Auth Isolation</p>
              <p className="text-slate-400">Strict private-IP blocking and user-isolated Firestore persistence.</p>
            </div>
          </div>

          {!isFirebaseReady && (
            <div className="p-4 bg-amber-950/40 border border-amber-800/80 rounded-lg text-xs text-amber-200">
              Firebase client configuration is incomplete. Complete Firebase provisioning to sign in with Google.
            </div>
          )}

          {authError && (
            <div className="p-4 bg-rose-950/40 border border-rose-800/80 rounded-lg text-xs text-rose-200">
              {authError}
            </div>
          )}

          <div className="flex flex-wrap items-center gap-4">
            <button
              onClick={handleGoogleSignIn}
              disabled={signingIn || !isFirebaseReady}
              className="inline-flex items-center gap-2.5 px-6 py-3 bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white text-sm font-semibold rounded-lg transition-colors whitespace-nowrap shrink-0"
            >
              {signingIn ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <ShieldCheck className="w-4 h-4" />
              )}
              Sign in with Google
            </button>
          </div>
        </main>

        <footer className="max-w-6xl w-full mx-auto text-xs text-slate-500">
          BUG HUNTER X · Automated QA &amp; Accessibility Verification Suite
        </footer>
      </div>
    );
  }

  const navItems: Array<{ id: NavSection; label: string; icon: React.ComponentType<{ className?: string }> }> = [
    { id: 'dashboard', label: 'Dashboard', icon: LayoutDashboard },
    { id: 'new-scan', label: 'New Website Scan', icon: Play },
    { id: 'history', label: 'Test History', icon: History },
    { id: 'reports', label: 'Reports', icon: FileText },
    { id: 'ai-editor', label: 'AI Report Editor', icon: Sparkles },
    { id: 'settings', label: 'Settings', icon: Settings },
  ];

  const sectionLabel =
    activeNav === 'results'
      ? `Test Results / ${selectedScan?.scanName || ''}`
      : navItems.find((n) => n.id === activeNav)?.label || 'Dashboard';

  return (
    <div className="min-h-screen bg-[#060913] text-slate-100 flex">
      {/* Desktop Sidebar */}
      <aside className="hidden lg:flex w-64 shrink-0 flex-col bg-[#080d1a] border-r border-slate-800/80">
        <div className="h-16 px-6 flex items-center gap-2.5 border-b border-slate-800/80">
          <div className="w-7 h-7 rounded-lg bg-gradient-to-br from-blue-600 to-violet-600 flex items-center justify-center shrink-0">
            <Bug className="w-4 h-4 text-white" />
          </div>
          <span className="font-bold text-base tracking-tight text-slate-50 whitespace-nowrap shrink-0">
            BUG HUNTER X
          </span>
        </div>

        <nav className="flex-1 px-3 py-5 space-y-1">
          {navItems.map((item) => {
            const Icon = item.icon;
            const active = activeNav === item.id || (activeNav === 'results' && item.id === 'history');
            return (
              <button
                key={item.id}
                onClick={() => setActiveNav(item.id)}
                className={`w-full flex items-center gap-3 px-3.5 py-2.5 rounded-lg text-sm font-medium transition-colors whitespace-nowrap shrink-0 ${
                  active
                    ? 'bg-blue-600/15 text-blue-400 border border-blue-500/30'
                    : 'text-slate-400 hover:text-slate-100 hover:bg-slate-800/40 border border-transparent'
                }`}
              >
                <Icon className="w-4 h-4 shrink-0" />
                {item.label}
              </button>
            );
          })}
        </nav>

        <div className="p-4 border-t border-slate-800/80 space-y-3">
          <div className="flex items-center gap-3 min-w-0">
            {user.photoURL ? (
              <img
                src={user.photoURL}
                alt={user.displayName || 'User'}
                referrerPolicy="no-referrer"
                className="w-8 h-8 rounded-full border border-slate-700 shrink-0"
              />
            ) : (
              <div className="w-8 h-8 rounded-full bg-slate-800 flex items-center justify-center text-xs font-bold shrink-0">
                {(user.displayName || user.email || 'U')[0]}
              </div>
            )}
            <div className="min-w-0">
              <p className="text-xs font-medium text-slate-200 truncate">
                {user.displayName || 'QA Engineer'}
              </p>
              <p className="text-[11px] text-slate-500 truncate">{user.email}</p>
            </div>
          </div>

          <button
            onClick={() => void signOutUser()}
            className="w-full flex items-center justify-center gap-2 px-3 py-2 bg-slate-900 hover:bg-slate-800 border border-slate-800 rounded-lg text-xs text-slate-300 transition-colors whitespace-nowrap shrink-0"
          >
            <LogOut className="w-3.5 h-3.5" />
            Sign Out
          </button>
        </div>
      </aside>

      {/* Mobile Drawer */}
      {mobileMenuOpen && (
        <div className="fixed inset-0 z-50 lg:hidden bg-black/70 backdrop-blur-sm flex">
          <div className="w-64 bg-[#080d1a] border-r border-slate-800 h-full flex flex-col p-4">
            <div className="flex items-center justify-between pb-4 border-b border-slate-800">
              <span className="font-bold text-base text-slate-50">BUG HUNTER X</span>
              <button
                onClick={() => setMobileMenuOpen(false)}
                className="p-1.5 text-slate-400 hover:text-white"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <nav className="flex-1 py-4 space-y-1">
              {navItems.map((item) => {
                const Icon = item.icon;
                return (
                  <button
                    key={item.id}
                    onClick={() => {
                      setActiveNav(item.id);
                      setMobileMenuOpen(false);
                    }}
                    className={`w-full flex items-center gap-3 px-3 py-2.5 rounded-lg text-sm font-medium ${
                      activeNav === item.id
                        ? 'bg-blue-600/20 text-blue-400'
                        : 'text-slate-400 hover:text-slate-100'
                    }`}
                  >
                    <Icon className="w-4 h-4" />
                    {item.label}
                  </button>
                );
              })}
            </nav>
            <button
              onClick={() => void signOutUser()}
              className="flex items-center justify-center gap-2 px-3 py-2 bg-slate-900 border border-slate-800 rounded-lg text-xs text-slate-300"
            >
              <LogOut className="w-3.5 h-3.5" />
              Sign Out
            </button>
          </div>
          <div className="flex-1" onClick={() => setMobileMenuOpen(false)} />
        </div>
      )}

      {/* Main Content Area */}
      <div className="flex-1 flex flex-col min-w-0">
        <header className="h-16 px-4 sm:px-8 border-b border-slate-800/80 bg-[#080d1a]/80 backdrop-blur-md flex items-center justify-between gap-8 shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            <button
              onClick={() => setMobileMenuOpen(true)}
              aria-label="Open navigation menu"
              className="lg:hidden p-2 text-slate-400 hover:text-slate-100 rounded-lg hover:bg-slate-800"
            >
              <Menu className="w-5 h-5" />
            </button>
            <span className="text-sm font-medium text-slate-300 truncate">{sectionLabel}</span>
          </div>

          <div className="flex items-center gap-4 shrink-0">
            {activeNav !== 'new-scan' && (
              <button
                onClick={() => setActiveNav('new-scan')}
                className="px-4 py-2 bg-blue-600 hover:bg-blue-500 text-white text-xs font-semibold rounded-lg transition-colors whitespace-nowrap shrink-0"
              >
                New Scan
              </button>
            )}
          </div>
        </header>

        <main className="flex-1 p-4 sm:p-8 max-w-[1440px] w-full mx-auto">
          {activeNav === 'dashboard' && (
            <DashboardView
              projects={projects}
              scans={scans}
              reports={reports}
              engineStatus={engineStatus}
              loading={dataLoading}
              onStartNewScan={() => setActiveNav('new-scan')}
              onOpenScanResults={(s) => void handleOpenScanResults(s)}
              onOpenReportEditor={(r) => {
                setSelectedReport(r);
                setActiveNav('ai-editor');
              }}
            />
          )}

          {activeNav === 'new-scan' && (
            <NewScanView
              uid={user.uid}
              settings={settings}
              engineStatus={engineStatus}
              onScanCompleted={(completedScan, aiSummary) => {
                void loadWorkspaceData(user);
                void handleOpenScanResults(completedScan, aiSummary);
              }}
            />
          )}

          {activeNav === 'history' && (
            <TestHistoryView
              scans={scans}
              onOpenScan={(s) => void handleOpenScanResults(s)}
              onDeleteScan={async (scanId) => {
                await deleteScanRecord(scanId);
                setScans((prev) => prev.filter((x) => x.id !== scanId));
              }}
            />
          )}

          {activeNav === 'results' && selectedScan && (
            loadingScanResults ? (
              <div className="py-20 flex items-center justify-center gap-3 text-slate-400">
                <Loader2 className="w-5 h-5 animate-spin text-blue-500" />
                <span className="text-sm">Loading test evidence and results...</span>
              </div>
            ) : (
              <TestResultsView
                uid={user.uid}
                scan={selectedScan}
                testResults={selectedScanArtifacts.testResults}
                bugFindings={selectedScanArtifacts.bugFindings}
                evidenceList={selectedScanArtifacts.evidence}
                defaultTheme={settings?.defaultReportTheme || 'corporate-light'}
                aiSummary={selectedScanArtifacts.aiSummary}
                onBack={() => setActiveNav('history')}
                onReportCreated={(rep) => {
                  setReports((prev) => [rep, ...prev]);
                  setSelectedReport(rep);
                  setActiveNav('ai-editor');
                }}
              />
            )
          )}

          {activeNav === 'reports' && (
            <ReportsLibraryView
              reports={reports}
              onOpenEditor={(r) => {
                setSelectedReport(r);
                setActiveNav('ai-editor');
              }}
            />
          )}

          {activeNav === 'ai-editor' && (
            <AIReportEditorView
              uid={user.uid}
              reports={reports}
              scans={scans}
              selectedReport={selectedReport}
              onSelectReport={(r) => setSelectedReport(r)}
              onReportUpdated={() => void loadWorkspaceData(user)}
            />
          )}

          {activeNav === 'settings' && (
            <SettingsView
              uid={user.uid}
              profile={profile}
              settings={settings}
              onSettingsUpdated={(next) => setSettings(next)}
            />
          )}
        </main>
      </div>
    </div>
  );
}

export default function App() {
  return (
    <ErrorBoundary>
      <BugHunterApp />
    </ErrorBoundary>
  );
}
