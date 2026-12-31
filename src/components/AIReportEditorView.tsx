import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Check,
  Download,
  FileDown,
  FileText,
  History,
  Loader2,
  Redo2,
  RotateCcw,
  Send,
  Sparkles,
  Undo2,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import {
  apiFetchBlob,
  apiFetchJson,
  triggerAuthenticatedDownload,
} from '../lib/apiClient';
import {
  addReportChatMessage,
  fetchReportVersionsAndChat,
  fetchScanArtifacts,
  formatReadableError,
  saveNewReportVersion,
} from '../lib/firestoreService';
import type {
  BugFindingRecord,
  EvidenceRecord,
  ReportChatMessageRecord,
  ReportDocumentModel,
  ReportRecord,
  ReportTheme,
  ReportVersionRecord,
  ScanRunRecord,
  TestResultRecord,
} from '../types/qa';
import { AuthenticatedImage } from './AuthenticatedImage';

interface AIReportEditorViewProps {
  uid: string;
  reports: ReportRecord[];
  scans: ScanRunRecord[];
  selectedReport: ReportRecord | null;
  onSelectReport: (report: ReportRecord) => void;
  onReportUpdated: () => void;
}

const SUGGESTED_PROMPTS = [
  'Make the executive summary more professional',
  'Add a table of all critical bugs',
  'Explain the bugs in simple language',
  'Add recommendations for developers',
  'Move screenshots into an appendix',
  'Change the report theme to corporate-light',
  'Create an executive version for management',
  'Add a conclusion',
];

export const AIReportEditorView: React.FC<AIReportEditorViewProps> = ({
  uid,
  reports,
  scans,
  selectedReport,
  onSelectReport,
  onReportUpdated,
}) => {
  const activeReport = selectedReport || reports[0] || null;
  const linkedScan = useMemo(
    () => scans.find((s) => s.id === activeReport?.scanRunId) || null,
    [scans, activeReport],
  );

  const [versions, setVersions] = useState<ReportVersionRecord[]>([]);
  const [activeVersionNum, setActiveVersionNum] = useState<number>(1);
  const [undoStack, setUndoStack] = useState<number[]>([]);
  const [redoStack, setRedoStack] = useState<number[]>([]);

  const [chatMessages, setChatMessages] = useState<ReportChatMessageRecord[]>([]);
  const [testResults, setTestResults] = useState<TestResultRecord[]>([]);
  const [bugFindings, setBugFindings] = useState<BugFindingRecord[]>([]);
  const [evidenceList, setEvidenceList] = useState<EvidenceRecord[]>([]);

  const [loadingWorkspace, setLoadingWorkspace] = useState(false);
  const [previewMode, setPreviewMode] = useState<'structured' | 'pdf'>('pdf');
  const [zoom, setZoom] = useState(100);
  const [pdfBlobUrl, setPdfBlobUrl] = useState<string | null>(null);
  const [pdfLoading, setPdfLoading] = useState(false);
  const [showVersionDrawer, setShowVersionDrawer] = useState(false);

  const [chatInput, setChatInput] = useState('');
  const [sendingEdit, setSendingEdit] = useState(false);
  const [pendingDestructivePrompt, setPendingDestructivePrompt] = useState<string | null>(null);
  const [editorError, setEditorError] = useState<string | null>(null);
  const [downloadingFormat, setDownloadingFormat] = useState<string | null>(null);

  const currentVersion = useMemo(
    () =>
      versions.find((v) => v.versionNumber === activeVersionNum) ||
      versions[versions.length - 1] ||
      null,
    [versions, activeVersionNum],
  );

  // Load versions, chat, and immutable scan artifacts whenever report changes
  useEffect(() => {
    if (!activeReport || !linkedScan) return;
    let mounted = true;
    setLoadingWorkspace(true);
    setEditorError(null);

    Promise.all([
      fetchReportVersionsAndChat(uid, activeReport.id),
      fetchScanArtifacts(uid, linkedScan.id),
    ])
      .then(([repData, artData]) => {
        if (!mounted) return;
        setVersions(repData.versions);
        setChatMessages(repData.messages);
        setActiveVersionNum(activeReport.currentVersionNumber);
        setUndoStack([]);
        setRedoStack([]);
        setTestResults(artData.testResults);
        setBugFindings(artData.bugFindings);
        setEvidenceList(artData.evidence);
      })
      .catch((err) => {
        if (mounted) {
          const msg = formatReadableError(err, 'Failed to load report workspace.');
          console.error('[AIReportEditorView] Workspace load error:', msg);
          setEditorError(msg);
        }
      })
      .finally(() => {
        if (mounted) setLoadingWorkspace(false);
      });

    return () => {
      mounted = false;
    };
  }, [uid, activeReport?.id, linkedScan?.id]);

  // Fetch / render actual PDF preview whenever activeVersion changes
  useEffect(() => {
    if (!activeReport || !currentVersion || !linkedScan) return;
    let active = true;
    let createdUrl: string | null = null;
    setPdfLoading(true);
    setPdfBlobUrl(null);

    const loadPdf = async () => {
      const fileUrl = `/api/reports/${encodeURIComponent(activeReport.id)}/file?format=pdf&version=${currentVersion.versionNumber}`;
      try {
        const blob = await apiFetchBlob(fileUrl);
        if (!active) return;
        createdUrl = URL.createObjectURL(blob);
        setPdfBlobUrl(createdUrl);
      } catch {
        // File might not exist on disk yet (e.g. after server restart); re-render from Firestore version
        try {
          await apiFetchJson('/api/reports/render', {
            method: 'POST',
            body: JSON.stringify({
              reportId: activeReport.id,
              versionNumber: currentVersion.versionNumber,
              theme: currentVersion.theme,
              documentModel: currentVersion.documentModel,
              scan: linkedScan,
              results: testResults,
              bugs: bugFindings,
              evidenceList,
            }),
          });
          const blob = await apiFetchBlob(fileUrl);
          if (!active) return;
          createdUrl = URL.createObjectURL(blob);
          setPdfBlobUrl(createdUrl);
        } catch (renderErr) {
          if (active) {
            const msg = formatReadableError(renderErr, 'Could not render PDF preview.');
            console.error('[AIReportEditorView] PDF render preview failed:', msg);
            setEditorError(msg);
          }
        }
      } finally {
        if (active) setPdfLoading(false);
      }
    };

    void loadPdf();

    return () => {
      active = false;
      if (createdUrl) URL.revokeObjectURL(createdUrl);
    };
  }, [activeReport?.id, currentVersion?.versionNumber, currentVersion?.theme, testResults.length]);

  const ensureRenderedThenDownload = async (format: 'pdf' | 'docx') => {
    if (!activeReport || !currentVersion || !linkedScan) return;
    setDownloadingFormat(format);
    setEditorError(null);
    try {
      await apiFetchJson('/api/reports/render', {
        method: 'POST',
        body: JSON.stringify({
          reportId: activeReport.id,
          versionNumber: currentVersion.versionNumber,
          theme: currentVersion.theme,
          documentModel: currentVersion.documentModel,
          scan: linkedScan,
          results: testResults,
          bugs: bugFindings,
          evidenceList,
        }),
      });

      const url = `/api/reports/${encodeURIComponent(activeReport.id)}/file?format=${format}&version=${currentVersion.versionNumber}&download=1`;
      await triggerAuthenticatedDownload(
        url,
        `bug-hunter-x-${activeReport.id}-v${currentVersion.versionNumber}.${format}`,
      );
    } catch (err) {
      const msg = formatReadableError(err, `Failed to download ${format.toUpperCase()}.`);
      console.error('[AIReportEditorView] Download error:', msg);
      setEditorError(msg);
    } finally {
      setDownloadingFormat(null);
    }
  };

  const handleRecoverInitialVersion = async () => {
    if (!activeReport || !linkedScan) return;
    setSendingEdit(true);
    setEditorError(null);
    try {
      const res = await apiFetchJson<{
        reportId: string;
        versionNumber: number;
        documentModel: ReportDocumentModel;
      }>('/api/reports/build-initial', {
        method: 'POST',
        body: JSON.stringify({
          reportId: activeReport.id,
          theme: activeReport.theme,
          scan: linkedScan,
          results: testResults,
          bugs: bugFindings,
          evidenceList,
        }),
      });

      const recovered = await saveNewReportVersion({
        ownerId: uid,
        reportId: activeReport.id,
        scanRunId: linkedScan.id,
        versionNumber: 1,
        summaryNote: 'Rebuilt initial QA report from saved Playwright execution evidence.',
        theme: activeReport.theme,
        documentModel: res.documentModel,
      });

      setVersions([recovered]);
      setActiveVersionNum(1);
      onReportUpdated();
    } catch (err) {
      const msg = formatReadableError(err, 'Failed to rebuild missing report version.');
      console.error('[AIReportEditorView] Recovery error:', msg);
      setEditorError(msg);
    } finally {
      setSendingEdit(false);
    }
  };

  const handleDownloadBoth = async () => {
    await ensureRenderedThenDownload('pdf');
    await ensureRenderedThenDownload('docx');
  };

  const executeAiEdit = async (instruction: string, skipConfirm = false) => {
    if (!activeReport || !currentVersion || !linkedScan) return;

    const destructivePattern = /\b(shorter|remove|delete|drop|strip|omit|executive version)\b/i;
    if (!skipConfirm && destructivePattern.test(instruction)) {
      setPendingDestructivePrompt(instruction);
      return;
    }

    setPendingDestructivePrompt(null);
    setSendingEdit(true);
    setEditorError(null);

    try {
      const userMsg = await addReportChatMessage({
        ownerId: uid,
        reportId: activeReport.id,
        role: 'user',
        content: instruction,
      });
      setChatMessages((prev) => [...prev, userMsg]);
      setChatInput('');

      const nextVerNum =
        Math.max(...versions.map((v) => v.versionNumber), currentVersion.versionNumber) + 1;

      const res = await apiFetchJson<{
        applied: boolean;
        conflictDetected: boolean;
        conflictWarning?: string;
        assistantReply: string;
        changeSummary?: string;
        newVersionNumber?: number;
        theme?: ReportTheme;
        updatedDocumentModel?: ReportDocumentModel;
      }>(`/api/reports/${encodeURIComponent(activeReport.id)}/ai-edit`, {
        method: 'POST',
        body: JSON.stringify({
          userInstruction: instruction,
          currentVersionNumber: currentVersion.versionNumber,
          nextVersionNumber: nextVerNum,
          currentTheme: currentVersion.theme,
          currentModel: currentVersion.documentModel,
          scan: linkedScan,
          results: testResults,
          bugs: bugFindings,
          evidenceList,
          chatHistory: chatMessages.slice(-8).map((m) => ({ role: m.role, content: m.content })),
        }),
      });

      if (res.applied && res.updatedDocumentModel && res.newVersionNumber) {
        const nextTheme = res.theme || currentVersion.theme;

        if (res.newVersionNumber !== nextVerNum) {
          await apiFetchJson('/api/reports/render', {
            method: 'POST',
            body: JSON.stringify({
              reportId: activeReport.id,
              versionNumber: nextVerNum,
              theme: nextTheme,
              documentModel: res.updatedDocumentModel,
              scan: linkedScan,
              results: testResults,
              bugs: bugFindings,
              evidenceList,
            }),
          });
        }

        const savedVersion = await saveNewReportVersion({
          ownerId: uid,
          reportId: activeReport.id,
          scanRunId: linkedScan.id,
          versionNumber: nextVerNum,
          summaryNote: res.changeSummary || 'AI Report Assistant edit',
          theme: nextTheme,
          documentModel: res.updatedDocumentModel,
        });

        setUndoStack((prev) => [...prev, currentVersion.versionNumber]);
        setRedoStack([]);
        setVersions((prev) => [...prev, savedVersion]);
        setActiveVersionNum(nextVerNum);

        const aiMsg = await addReportChatMessage({
          ownerId: uid,
          reportId: activeReport.id,
          role: 'assistant',
          content: res.assistantReply,
          appliedVersionNumber: nextVerNum,
        });
        setChatMessages((prev) => [...prev, aiMsg]);
        onReportUpdated();
      } else {
        const aiMsg = await addReportChatMessage({
          ownerId: uid,
          reportId: activeReport.id,
          role: 'assistant',
          content: res.assistantReply,
          conflictWarning: res.conflictWarning,
        });
        setChatMessages((prev) => [...prev, aiMsg]);
      }
    } catch (err) {
      const msg = formatReadableError(err, 'AI edit request failed.');
      console.error('[AIReportEditorView] AI edit error:', msg);
      setEditorError(msg);
    } finally {
      setSendingEdit(false);
    }
  };

  const handleRestoreVersion = async (targetVer: ReportVersionRecord) => {
    if (!activeReport || !linkedScan || !currentVersion) return;
    setSendingEdit(true);
    setEditorError(null);
    try {
      const nextVerNum = Math.max(...versions.map((v) => v.versionNumber)) + 1;
      await apiFetchJson('/api/reports/render', {
        method: 'POST',
        body: JSON.stringify({
          reportId: activeReport.id,
          versionNumber: nextVerNum,
          theme: targetVer.theme,
          documentModel: targetVer.documentModel,
          scan: linkedScan,
          results: testResults,
          bugs: bugFindings,
          evidenceList,
        }),
      });

      const restored = await saveNewReportVersion({
        ownerId: uid,
        reportId: activeReport.id,
        scanRunId: linkedScan.id,
        versionNumber: nextVerNum,
        summaryNote: `Restored content from v${targetVer.versionNumber}`,
        theme: targetVer.theme,
        documentModel: targetVer.documentModel,
      });

      setUndoStack((prev) => [...prev, currentVersion.versionNumber]);
      setRedoStack([]);
      setVersions((prev) => [...prev, restored]);
      setActiveVersionNum(nextVerNum);
      setShowVersionDrawer(false);

      const sysMsg = await addReportChatMessage({
        ownerId: uid,
        reportId: activeReport.id,
        role: 'assistant',
        content: `Restored report snapshot from v${targetVer.versionNumber} as new active version v${nextVerNum}, and regenerated PDF and DOCX files.`,
        appliedVersionNumber: nextVerNum,
      });
      setChatMessages((prev) => [...prev, sysMsg]);
      onReportUpdated();
    } catch (err) {
      const msg = formatReadableError(err, 'Failed to restore version.');
      console.error('[AIReportEditorView] Restore error:', msg);
      setEditorError(msg);
    } finally {
      setSendingEdit(false);
    }
  };

  const handleUndo = () => {
    if (undoStack.length === 0 || !currentVersion) return;
    const prevVer = undoStack[undoStack.length - 1];
    setUndoStack((s) => s.slice(0, -1));
    setRedoStack((s) => [...s, currentVersion.versionNumber]);
    setActiveVersionNum(prevVer);
  };

  const handleRedo = () => {
    if (redoStack.length === 0 || !currentVersion) return;
    const nextVer = redoStack[redoStack.length - 1];
    setRedoStack((s) => s.slice(0, -1));
    setUndoStack((s) => [...s, currentVersion.versionNumber]);
    setActiveVersionNum(nextVer);
  };

  if (reports.length === 0) {
    return (
      <div className="bg-slate-900/60 border border-slate-800/80 rounded-xl p-12 text-center max-w-2xl mx-auto">
        <FileText className="w-10 h-10 text-slate-600 mx-auto mb-3" />
        <h2 className="text-lg font-semibold text-slate-100">No QA Reports Generated Yet</h2>
        <p className="text-sm text-slate-400 mt-2">
          Run a website scan and click <span className="text-slate-200 font-medium">Generate PDF &amp; Word Report</span> from the Test Results view to edit and export documents here.
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {/* Top Editor Controls Bar */}
      <div className="bg-slate-900/70 backdrop-blur-md border border-slate-800/80 rounded-xl p-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <select
            value={activeReport?.id || ''}
            onChange={(e) => {
              const found = reports.find((r) => r.id === e.target.value);
              if (found) onSelectReport(found);
            }}
            aria-label="Select report"
            className="bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-xs font-medium text-slate-100 max-w-xs truncate outline-none"
          >
            {reports.map((r) => (
              <option key={r.id} value={r.id}>
                {r.title} (v{r.currentVersionNumber})
              </option>
            ))}
          </select>

          <span className="text-xs text-slate-400 font-mono whitespace-nowrap">
            Active: v{currentVersion?.versionNumber || 1} · {currentVersion?.theme || 'corporate-light'}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-1 p-1 bg-slate-950 border border-slate-800 rounded-lg">
            <button
              onClick={() => setPreviewMode('pdf')}
              className={`px-2.5 py-1 text-xs font-medium rounded-md whitespace-nowrap shrink-0 ${
                previewMode === 'pdf' ? 'bg-blue-600 text-white' : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              PDF Preview
            </button>
            <button
              onClick={() => setPreviewMode('structured')}
              className={`px-2.5 py-1 text-xs font-medium rounded-md whitespace-nowrap shrink-0 ${
                previewMode === 'structured'
                  ? 'bg-blue-600 text-white'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              Document Model
            </button>
          </div>

          <button
            onClick={handleUndo}
            disabled={undoStack.length === 0}
            title="Undo version switch"
            className="p-2 bg-slate-950 border border-slate-800 hover:border-slate-700 disabled:opacity-40 rounded-lg text-slate-300"
          >
            <Undo2 className="w-3.5 h-3.5" />
          </button>
          <button
            onClick={handleRedo}
            disabled={redoStack.length === 0}
            title="Redo version switch"
            className="p-2 bg-slate-950 border border-slate-800 hover:border-slate-700 disabled:opacity-40 rounded-lg text-slate-300"
          >
            <Redo2 className="w-3.5 h-3.5" />
          </button>

          <button
            onClick={() => setShowVersionDrawer((v) => !v)}
            className="inline-flex items-center gap-1.5 px-3 py-2 bg-slate-950 border border-slate-800 hover:border-slate-700 rounded-lg text-xs font-medium text-slate-200 whitespace-nowrap shrink-0"
          >
            <History className="w-3.5 h-3.5 text-violet-400" />
            History ({versions.length})
          </button>

          <button
            onClick={() => ensureRenderedThenDownload('pdf')}
            disabled={!currentVersion || Boolean(downloadingFormat)}
            className="inline-flex items-center gap-1.5 px-3 py-2 bg-blue-600 hover:bg-blue-500 disabled:opacity-50 rounded-lg text-xs font-semibold text-white whitespace-nowrap shrink-0"
          >
            <Download className="w-3.5 h-3.5" />
            {downloadingFormat === 'pdf' ? 'Saving...' : 'Download PDF'}
          </button>

          <button
            onClick={() => ensureRenderedThenDownload('docx')}
            disabled={!currentVersion || Boolean(downloadingFormat)}
            className="inline-flex items-center gap-1.5 px-3 py-2 bg-violet-600 hover:bg-violet-500 disabled:opacity-50 rounded-lg text-xs font-semibold text-white whitespace-nowrap shrink-0"
          >
            <FileDown className="w-3.5 h-3.5" />
            {downloadingFormat === 'docx' ? 'Saving...' : 'Download DOCX'}
          </button>

          <button
            onClick={handleDownloadBoth}
            disabled={!currentVersion || Boolean(downloadingFormat)}
            className="inline-flex items-center gap-1.5 px-3 py-2 bg-slate-800 hover:bg-slate-700 disabled:opacity-50 rounded-lg text-xs font-medium text-slate-100 whitespace-nowrap shrink-0"
          >
            Download Both
          </button>
        </div>
      </div>

      {editorError && (
        <div className="p-3 bg-rose-950/40 border border-rose-800 rounded-lg text-xs text-rose-200">
          {editorError}
        </div>
      )}

      {/* Version History Drawer */}
      {showVersionDrawer && (
        <div className="bg-slate-900/80 border border-slate-800 rounded-xl p-4 space-y-3">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-semibold text-slate-100">Report Version History</h3>
            <button
              onClick={() => setShowVersionDrawer(false)}
              className="text-xs text-slate-400 hover:text-slate-200"
            >
              Close
            </button>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 max-h-60 overflow-y-auto">
            {versions
              .slice()
              .reverse()
              .map((ver) => {
                const isCurrent = ver.versionNumber === currentVersion?.versionNumber;
                return (
                  <div
                    key={ver.id}
                    className={`p-3.5 rounded-lg border ${
                      isCurrent
                        ? 'bg-blue-950/30 border-blue-700/70'
                        : 'bg-slate-950/70 border-slate-800'
                    }`}
                  >
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-mono font-bold text-slate-100">
                        v{ver.versionNumber}
                      </span>
                      <span className="text-[11px] text-slate-400">{ver.theme}</span>
                    </div>
                    <p className="text-xs text-slate-300 mt-1.5 line-clamp-2">{ver.summaryNote}</p>
                    <div className="mt-3 flex items-center gap-2">
                      <button
                        onClick={() => setActiveVersionNum(ver.versionNumber)}
                        className="px-2.5 py-1 bg-slate-800 hover:bg-slate-700 text-xs text-slate-200 rounded"
                      >
                        Preview
                      </button>
                      {!isCurrent && (
                        <button
                          onClick={() => handleRestoreVersion(ver)}
                          className="inline-flex items-center gap-1 px-2.5 py-1 bg-violet-600/80 hover:bg-violet-600 text-xs text-white rounded"
                        >
                          <RotateCcw className="w-3 h-3" />
                          Restore
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
          </div>
        </div>
      )}

      {/* Main Split Workspace: Left Document Preview + Right AI Report Assistant */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* LEFT / MAIN AREA */}
        <div className="lg:col-span-7 xl:col-span-8 bg-slate-900/60 border border-slate-800/80 rounded-xl overflow-hidden flex flex-col">
          <div className="px-5 py-3 border-b border-slate-800/80 flex items-center justify-between">
            <div className="text-xs text-slate-400">
              Word (.docx) &amp; PDF synchronized · Screenshots:{' '}
              <span className="text-slate-200 font-medium capitalize">
                {currentVersion?.documentModel.screenshotPlacement || 'inline'}
              </span>
            </div>
            <div className="flex items-center gap-2">
              <button
                onClick={() => setZoom((z) => Math.max(70, z - 15))}
                aria-label="Zoom out"
                className="p-1.5 text-slate-400 hover:text-slate-100 rounded hover:bg-slate-800"
              >
                <ZoomOut className="w-3.5 h-3.5" />
              </button>
              <span className="text-xs font-mono tabular-nums text-slate-300 w-10 text-center">
                {zoom}%
              </span>
              <button
                onClick={() => setZoom((z) => Math.min(140, z + 15))}
                aria-label="Zoom in"
                className="p-1.5 text-slate-400 hover:text-slate-100 rounded hover:bg-slate-800"
              >
                <ZoomIn className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>

          {loadingWorkspace ? (
            <div className="h-[680px] flex items-center justify-center text-slate-400 text-sm gap-2">
              <Loader2 className="w-4 h-4 animate-spin" />
              Loading report document...
            </div>
          ) : !linkedScan ? (
            <div className="h-[680px] flex flex-col items-center justify-center p-8 text-center space-y-2">
              <AlertTriangle className="w-8 h-8 text-amber-400" />
              <p className="text-sm font-semibold text-slate-200">Linked Scan Record Not Found</p>
              <p className="text-xs text-slate-400 max-w-md">
                The scan associated with this report is no longer available in your Test History.
              </p>
            </div>
          ) : !currentVersion ? (
            <div className="h-[680px] flex flex-col items-center justify-center p-8 text-center space-y-4">
              <AlertTriangle className="w-8 h-8 text-amber-400" />
              <div className="space-y-1">
                <p className="text-sm font-semibold text-slate-200">
                  No Saved Report Versions Found
                </p>
                <p className="text-xs text-slate-400 max-w-md">
                  This report header exists without a saved version snapshot. Click below to rebuild version v1 from the saved Playwright scan results and screenshots.
                </p>
              </div>
              <button
                onClick={() => void handleRecoverInitialVersion()}
                disabled={sendingEdit}
                className="inline-flex items-center gap-2 px-4 py-2 bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white text-xs font-semibold rounded-lg"
              >
                {sendingEdit && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                Rebuild &amp; Save Report v1
              </button>
            </div>
          ) : previewMode === 'pdf' ? (
            <div className="h-[720px] bg-slate-950 relative overflow-auto">
              {pdfLoading ? (
                <div className="absolute inset-0 flex items-center justify-center text-slate-400 text-sm gap-2">
                  <Loader2 className="w-4 h-4 animate-spin" />
                  Rendering paginated PDF document...
                </div>
              ) : pdfBlobUrl ? (
                <iframe
                  title="PDF Report Preview"
                  src={`${pdfBlobUrl}#zoom=${zoom}`}
                  className="w-full h-full border-0"
                />
              ) : (
                <div className="p-8 text-center text-xs text-slate-400">
                  Switch to Document Model preview or click Download PDF to view the generated document.
                </div>
              )}
            </div>
          ) : (
            <div className="h-[720px] overflow-y-auto p-6 bg-slate-950/60">
              <div
                className="mx-auto bg-white text-slate-900 rounded-lg shadow-lg p-8 space-y-6 origin-top transition-transform"
                style={{
                  maxWidth: '760px',
                  transform: `scale(${zoom / 100})`,
                }}
              >
                <div className="border-b border-slate-200 pb-4">
                  <p className="text-[11px] font-bold tracking-wider uppercase text-blue-600">
                    BUG HUNTER X · VERSION v{currentVersion.versionNumber}
                  </p>
                  <h2 className="text-2xl font-bold text-slate-900 mt-1">
                    {currentVersion.documentModel.title}
                  </h2>
                  {currentVersion.documentModel.subtitle && (
                    <p className="text-xs text-slate-500 mt-1">
                      {currentVersion.documentModel.subtitle}
                    </p>
                  )}
                </div>

                <div>
                  <h3 className="text-sm font-bold text-slate-900 uppercase tracking-wide">
                    Executive Summary
                  </h3>
                  <p className="text-sm text-slate-700 mt-2 leading-relaxed whitespace-pre-line">
                    {currentVersion.documentModel.executiveSummary}
                  </p>
                </div>

                <div className="bg-slate-50 border border-slate-200 rounded-lg p-4">
                  <h4 className="text-xs font-bold text-slate-700 uppercase">
                    Methodology &amp; Quality Score ({linkedScan?.qualityScore ?? 0}/100)
                  </h4>
                  <p className="text-xs text-slate-600 mt-1 leading-relaxed">
                    {currentVersion.documentModel.methodologyNote}
                  </p>
                </div>

                {currentVersion.documentModel.sections.map((sec) => (
                  <div key={sec.id}>
                    <h3 className="text-sm font-bold text-slate-900">{sec.heading}</h3>
                    <p className="text-sm text-slate-700 mt-1.5 leading-relaxed whitespace-pre-line">
                      {sec.body}
                    </p>
                  </div>
                ))}

                {currentVersion.documentModel.customTables?.map((tbl) => (
                  <div key={tbl.id} className="space-y-2">
                    <h3 className="text-sm font-bold text-slate-900">{tbl.title}</h3>
                    <div className="overflow-x-auto border border-slate-200 rounded">
                      <table className="w-full text-left text-xs border-collapse">
                        <thead className="bg-slate-900 text-white">
                          <tr>
                            {tbl.columns.map((c, idx) => (
                              <th key={idx} className="py-2 px-3 font-semibold">
                                {c}
                              </th>
                            ))}
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-200">
                          {tbl.rows.map((r, ri) => (
                            <tr key={ri}>
                              {r.map((cell, ci) => (
                                <td key={ci} className="py-2 px-3 text-slate-700">
                                  {cell}
                                </td>
                              ))}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                ))}

                <div className="space-y-2">
                  <h3 className="text-sm font-bold text-slate-900">Recommendations</h3>
                  <ul className="space-y-2">
                    {currentVersion.documentModel.recommendations.map((rec, i) => (
                      <li key={i} className="text-xs text-slate-700">
                        <span className="font-bold text-blue-700">[{rec.priority}] {rec.title}:</span>{' '}
                        {rec.detail}
                      </li>
                    ))}
                  </ul>
                </div>

                <div>
                  <h3 className="text-sm font-bold text-slate-900">Final Assessment</h3>
                  <p className="text-sm text-slate-700 mt-1.5 leading-relaxed">
                    {currentVersion.documentModel.conclusion}
                  </p>
                </div>

                {evidenceList.filter((e) => e.type === 'screenshot').length > 0 && (
                  <div className="pt-4 border-t border-slate-200 space-y-3">
                    <h3 className="text-sm font-bold text-slate-900">
                      {currentVersion.documentModel.screenshotPlacement === 'appendix'
                        ? 'Appendix: Playwright Screenshot Evidence'
                        : 'Captured Playwright Screenshots'}
                    </h3>
                    <div className="grid grid-cols-2 gap-3">
                      {evidenceList
                        .filter((e) => e.type === 'screenshot')
                        .slice(0, 4)
                        .map((ev) => (
                          <div key={ev.id} className="border border-slate-200 rounded p-2">
                            <AuthenticatedImage
                              scanId={linkedScan!.id}
                              fileName={ev.fileName}
                              alt={ev.label}
                              className="w-full h-32 object-cover rounded"
                            />
                            <p className="text-[11px] text-slate-600 mt-1 truncate">{ev.label}</p>
                          </div>
                        ))}
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>

        {/* RIGHT AREA: AI Report Assistant */}
        <div className="lg:col-span-5 xl:col-span-4 bg-slate-900/60 border border-slate-800/80 rounded-xl flex flex-col h-[768px]">
          <div className="px-5 py-4 border-b border-slate-800/80 flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Sparkles className="w-4 h-4 text-violet-400" />
              <h2 className="text-sm font-semibold text-slate-100">AI Report Assistant</h2>
            </div>
            <span className="text-[11px] text-slate-400 font-mono">Gemini Structured Editor</span>
          </div>

          {/* Suggested Prompts */}
          <div className="px-4 py-3 border-b border-slate-800/70 bg-slate-950/40">
            <p className="text-[11px] text-slate-400 mb-2">Quick editorial actions</p>
            <div className="flex flex-wrap gap-1.5">
              {SUGGESTED_PROMPTS.slice(0, 5).map((p) => (
                <button
                  key={p}
                  type="button"
                  disabled={sendingEdit}
                  onClick={() => executeAiEdit(p)}
                  className="text-left text-[11px] px-2.5 py-1 bg-slate-900 hover:bg-slate-800 border border-slate-800 text-slate-300 rounded-md transition-colors"
                >
                  {p}
                </button>
              ))}
            </div>
          </div>

          {/* Destructive Edit Confirmation */}
          {pendingDestructivePrompt && (
            <div className="m-4 p-3.5 bg-amber-950/40 border border-amber-700/80 rounded-lg space-y-2.5">
              <div className="flex items-start gap-2 text-xs text-amber-200">
                <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
                <span>
                  This edit may condense or remove report sections. Previous versions remain saved in Version History. Proceed?
                </span>
              </div>
              <div className="flex items-center gap-2">
                <button
                  onClick={() => executeAiEdit(pendingDestructivePrompt, true)}
                  className="inline-flex items-center gap-1 px-3 py-1.5 bg-amber-600 hover:bg-amber-500 text-white text-xs font-medium rounded"
                >
                  <Check className="w-3 h-3" />
                  Confirm Edit
                </button>
                <button
                  onClick={() => setPendingDestructivePrompt(null)}
                  className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs rounded"
                >
                  Cancel
                </button>
              </div>
            </div>
          )}

          {/* Chat Transcript */}
          <div className="flex-1 overflow-y-auto p-4 space-y-3">
            {chatMessages.length === 0 && (
              <div className="text-xs text-slate-400 bg-slate-950/60 border border-slate-800/80 rounded-lg p-4 leading-relaxed">
                Ask me to rewrite the executive summary, simplify bug explanations for non-technical stakeholders, add a critical bugs table, move screenshots to an appendix, or change the report theme. All real Playwright outcomes and screenshots remain immutable.
              </div>
            )}

            {chatMessages.map((msg) => (
              <div
                key={msg.id}
                className={`p-3.5 rounded-lg text-xs leading-relaxed ${
                  msg.role === 'user'
                    ? 'bg-blue-950/40 border border-blue-800/60 text-slate-100 ml-6'
                    : 'bg-slate-950/80 border border-slate-800 text-slate-200 mr-4'
                }`}
              >
                <div className="flex items-center justify-between text-[11px] text-slate-400 mb-1">
                  <span className="font-semibold">
                    {msg.role === 'user' ? 'You' : 'AI Report Assistant'}
                  </span>
                  {msg.appliedVersionNumber && (
                    <span className="font-mono text-emerald-400">
                      Applied v{msg.appliedVersionNumber}
                    </span>
                  )}
                </div>
                <p className="whitespace-pre-line">{msg.content}</p>
                {msg.conflictWarning && (
                  <div className="mt-2 p-2 bg-amber-950/40 border border-amber-800/70 rounded text-amber-300 text-[11px]">
                    Evidence Guardrail: {msg.conflictWarning}
                  </div>
                )}
              </div>
            ))}

            {sendingEdit && (
              <div className="p-3 bg-slate-950/80 border border-slate-800 rounded-lg text-xs text-slate-400 flex items-center gap-2 mr-4">
                <Loader2 className="w-3.5 h-3.5 animate-spin text-violet-400" />
                Editing structured model &amp; regenerating PDF and DOCX...
              </div>
            )}
          </div>

          {/* Chat Input */}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (!chatInput.trim() || sendingEdit) return;
              void executeAiEdit(chatInput.trim());
            }}
            className="p-4 border-t border-slate-800/80 flex items-center gap-2"
          >
            <input
              type="text"
              value={chatInput}
              onChange={(e) => setChatInput(e.target.value)}
              disabled={sendingEdit}
              placeholder="Ask AI to refine, format, or restructure report..."
              className="flex-1 bg-slate-950 border border-slate-800 focus:border-blue-500 rounded-lg px-3.5 py-2.5 text-xs text-slate-100 outline-none"
            />
            <button
              type="submit"
              disabled={sendingEdit || !chatInput.trim()}
              aria-label="Send report edit instruction"
              className="p-2.5 bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white rounded-lg transition-colors shrink-0"
            >
              <Send className="w-4 h-4" />
            </button>
          </form>
        </div>
      </div>
    </div>
  );
};
