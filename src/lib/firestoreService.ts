import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  limit,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
} from 'firebase/firestore';
import type {
  BugFindingRecord,
  EvidenceRecord,
  ProjectRecord,
  ReportChatMessageRecord,
  ReportDocumentModel,
  ReportRecord,
  ReportTheme,
  ReportVersionRecord,
  ScanRunRecord,
  TestCaseRecord,
  TestResultRecord,
  UserProfile,
  UserSettings,
} from '../types/qa';
import { auth, db } from './firebase';
import {
  deserializeReportDocumentModel,
  normalizeReportDocumentModel,
  sanitizeForFirestore,
  serializeReportDocumentModel,
} from './reportSerialization';

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null,
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error:', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

export function formatReadableError(err: unknown, fallback = 'An unexpected error occurred.'): string {
  const raw = err instanceof Error ? err.message : String(err || fallback);
  if (!raw) return fallback;
  if (raw.startsWith('{')) {
    try {
      const parsed = JSON.parse(raw) as { error?: string; operationType?: string; path?: string };
      if (parsed.error) {
        return parsed.path ? `${parsed.error} (${parsed.path})` : parsed.error;
      }
    } catch {
      // Ignore JSON parse failure and fall back to raw string
    }
  }
  return raw;
}

function clamp(val: string | undefined, max: number): string {
  return (val || '').slice(0, max);
}

export function makeSafeId(prefix: string): string {
  const rand = Math.random().toString(36).slice(2, 9);
  return `${prefix}_${Date.now()}_${rand}`.replace(/[^a-zA-Z0-9_-]/g, '');
}

export async function ensureUserProfileAndSettings(user: {
  uid: string;
  email: string | null;
  displayName: string | null;
  photoURL: string | null;
}): Promise<{ profile: UserProfile; settings: UserSettings }> {
  const userPath = `users/${user.uid}`;
  const settingsPath = `userSettings/${user.uid}`;
  const safeEmail = clamp(user.email || `${user.uid}@user.local`, 254);
  const safeName = clamp(user.displayName || safeEmail.split('@')[0] || 'QA Engineer', 120);

  let profile: UserProfile;
  try {
    const snap = await getDoc(doc(db, 'users', user.uid));
    if (!snap.exists()) {
      const payload: Record<string, unknown> = {
        uid: user.uid,
        email: safeEmail,
        displayName: safeName,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };
      if (user.photoURL) payload.photoURL = clamp(user.photoURL, 1000);
      await setDoc(doc(db, 'users', user.uid), sanitizeForFirestore(payload, userPath));
      profile = {
        uid: user.uid,
        email: safeEmail,
        displayName: safeName,
        photoURL: user.photoURL || undefined,
      };
    } else {
      profile = snap.data() as UserProfile;
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, userPath);
  }

  let settings: UserSettings;
  try {
    const sSnap = await getDoc(doc(db, 'userSettings', user.uid));
    if (!sSnap.exists()) {
      const defaultSettings = {
        ownerId: user.uid,
        defaultScanMode: 'quick' as const,
        defaultViewport: 'all' as const,
        defaultMaxDepth: 2,
        defaultReportTheme: 'corporate-light' as const,
        includeScreenshotsInPdf: true,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };
      await setDoc(
        doc(db, 'userSettings', user.uid),
        sanitizeForFirestore(defaultSettings, settingsPath),
      );
      settings = defaultSettings;
    } else {
      settings = sSnap.data() as UserSettings;
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, settingsPath);
  }

  return { profile, settings };
}

export async function updateUserSettingsDoc(
  uid: string,
  updates: Pick<
    UserSettings,
    | 'defaultScanMode'
    | 'defaultViewport'
    | 'defaultMaxDepth'
    | 'defaultReportTheme'
    | 'includeScreenshotsInPdf'
  >,
): Promise<void> {
  const path = `userSettings/${uid}`;
  try {
    await updateDoc(
      doc(db, 'userSettings', uid),
      sanitizeForFirestore(
        {
          defaultScanMode: updates.defaultScanMode,
          defaultViewport: updates.defaultViewport,
          defaultMaxDepth: Math.min(5, Math.max(1, Math.round(updates.defaultMaxDepth))),
          defaultReportTheme: updates.defaultReportTheme,
          includeScreenshotsInPdf: Boolean(updates.includeScreenshotsInPdf),
          updatedAt: serverTimestamp(),
        },
        path,
      ),
    );
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

export async function fetchUserProjects(uid: string): Promise<ProjectRecord[]> {
  try {
    const q = query(
      collection(db, 'projects'),
      where('ownerId', '==', uid),
      orderBy('updatedAt', 'desc'),
      limit(50),
    );
    const snap = await getDocs(q);
    return snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<ProjectRecord, 'id'>) }));
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, 'projects');
  }
}

export async function upsertProjectForUrl(
  uid: string,
  baseUrl: string,
  name: string,
): Promise<ProjectRecord> {
  const origin = new URL(baseUrl).origin;
  const existing = await fetchUserProjects(uid);
  const matched = existing.find((p) => {
    try {
      return new URL(p.baseUrl).origin === origin;
    } catch {
      return p.baseUrl === baseUrl;
    }
  });
  if (matched) return matched;

  const projectId = makeSafeId('proj');
  const payload = {
    ownerId: uid,
    name: clamp(name || new URL(baseUrl).hostname, 140),
    baseUrl: clamp(origin, 500),
    description: `Autonomous QA project for ${origin}`,
    totalScans: 0,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };
  try {
    await setDoc(doc(db, 'projects', projectId), sanitizeForFirestore(payload, `projects/${projectId}`));
    return { id: projectId, ...payload };
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, `projects/${projectId}`);
  }
}

export async function createScanRunDoc(scan: Omit<ScanRunRecord, 'createdAt' | 'updatedAt'>): Promise<void> {
  const path = `scanRuns/${scan.id}`;
  const payload: Record<string, unknown> = {
    ownerId: scan.ownerId,
    projectId: scan.projectId,
    scanName: clamp(scan.scanName, 160),
    targetUrl: clamp(scan.targetUrl, 500),
    scanMode: scan.scanMode,
    viewport: scan.viewport,
    maxDepth: Math.min(5, Math.max(1, scan.maxDepth)),
    authorizedConfirmed: true,
    status: scan.status,
    progressPercent: scan.progressPercent,
    pagesDiscovered: scan.pagesDiscovered,
    passedCount: scan.passedCount,
    failedCount: scan.failedCount,
    blockedCount: scan.blockedCount,
    skippedCount: scan.skippedCount,
    qualityScore: scan.qualityScore,
    criticalCount: scan.criticalCount,
    highCount: scan.highCount,
    mediumCount: scan.mediumCount,
    lowCount: scan.lowCount,
    infoCount: scan.infoCount,
    executionMode: scan.executionMode,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };
  if (scan.pagesTested !== undefined) {
    payload.pagesTested = Math.min(5000, Math.max(0, Math.round(scan.pagesTested)));
  }
  if (scan.crawlerSummaryJson) {
    payload.crawlerSummaryJson = clamp(scan.crawlerSummaryJson, 240000);
  }
  if (scan.instructions) payload.instructions = clamp(scan.instructions, 2000);
  if (scan.browserVersion) payload.browserVersion = clamp(scan.browserVersion, 100);

  try {
    await setDoc(doc(db, 'scanRuns', scan.id), sanitizeForFirestore(payload, path));
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, path);
  }
}

export async function updateScanRunDoc(
  scanId: string,
  updates: Partial<
    Pick<
      ScanRunRecord,
      | 'status'
      | 'progressPercent'
      | 'pagesDiscovered'
      | 'pagesTested'
      | 'crawlerSummaryJson'
      | 'passedCount'
      | 'failedCount'
      | 'blockedCount'
      | 'skippedCount'
      | 'qualityScore'
      | 'criticalCount'
      | 'highCount'
      | 'mediumCount'
      | 'lowCount'
      | 'infoCount'
      | 'executionMode'
      | 'browserVersion'
      | 'errorMessage'
    >
  >,
): Promise<void> {
  const path = `scanRuns/${scanId}`;
  const clean: Record<string, unknown> = { updatedAt: serverTimestamp() };
  if (updates.status !== undefined) clean.status = updates.status;
  if (updates.progressPercent !== undefined) clean.progressPercent = updates.progressPercent;
  if (updates.pagesDiscovered !== undefined) clean.pagesDiscovered = updates.pagesDiscovered;
  if (updates.pagesTested !== undefined) {
    clean.pagesTested = Math.min(5000, Math.max(0, Math.round(updates.pagesTested)));
  }
  if (updates.crawlerSummaryJson) {
    clean.crawlerSummaryJson = clamp(updates.crawlerSummaryJson, 240000);
  }
  if (updates.passedCount !== undefined) clean.passedCount = updates.passedCount;
  if (updates.failedCount !== undefined) clean.failedCount = updates.failedCount;
  if (updates.blockedCount !== undefined) clean.blockedCount = updates.blockedCount;
  if (updates.skippedCount !== undefined) clean.skippedCount = updates.skippedCount;
  if (updates.qualityScore !== undefined) clean.qualityScore = updates.qualityScore;
  if (updates.criticalCount !== undefined) clean.criticalCount = updates.criticalCount;
  if (updates.highCount !== undefined) clean.highCount = updates.highCount;
  if (updates.mediumCount !== undefined) clean.mediumCount = updates.mediumCount;
  if (updates.lowCount !== undefined) clean.lowCount = updates.lowCount;
  if (updates.infoCount !== undefined) clean.infoCount = updates.infoCount;
  if (updates.executionMode !== undefined) clean.executionMode = updates.executionMode;
  if (updates.browserVersion) clean.browserVersion = clamp(updates.browserVersion, 100);
  if (updates.errorMessage) clean.errorMessage = clamp(updates.errorMessage, 1000);

  try {
    await updateDoc(doc(db, 'scanRuns', scanId), sanitizeForFirestore(clean, path));
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

export async function incrementProjectScanCount(
  projectId: string,
  scanId: string,
  currentTotal: number,
): Promise<void> {
  try {
    await updateDoc(
      doc(db, 'projects', projectId),
      sanitizeForFirestore(
        {
          lastScanId: scanId,
          totalScans: currentTotal + 1,
          updatedAt: serverTimestamp(),
        },
        `projects/${projectId}`,
      ),
    );
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, `projects/${projectId}`);
  }
}

export async function fetchUserScanRuns(uid: string): Promise<ScanRunRecord[]> {
  try {
    const q = query(
      collection(db, 'scanRuns'),
      where('ownerId', '==', uid),
      orderBy('createdAt', 'desc'),
      limit(50),
    );
    const snap = await getDocs(q);
    return snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<ScanRunRecord, 'id'>) }));
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, 'scanRuns');
  }
}

export async function persistScanArtifacts(params: {
  ownerId: string;
  testCases: Array<Omit<TestCaseRecord, 'ownerId' | 'createdAt'>>;
  testResults: Array<Omit<TestResultRecord, 'ownerId' | 'createdAt'>>;
  bugFindings: Array<Omit<BugFindingRecord, 'ownerId' | 'createdAt'>>;
  evidence: Array<Omit<EvidenceRecord, 'ownerId' | 'createdAt'>>;
}): Promise<void> {
  const { ownerId, testCases, testResults, bugFindings, evidence } = params;

  for (const tc of testCases) {
    try {
      const payload = sanitizeForFirestore(
        {
          ownerId,
          scanRunId: tc.scanRunId,
          title: clamp(tc.title, 200),
          category: tc.category,
          description: clamp(tc.description, 1000),
          priority: tc.priority,
          proposedBy: tc.proposedBy,
          targetUrl: clamp(tc.targetUrl, 500),
          createdAt: serverTimestamp(),
        },
        `testCases/${tc.id}`,
      );
      await setDoc(doc(db, 'testCases', tc.id), payload);
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, `testCases/${tc.id}`);
    }
  }

  for (const ev of evidence) {
    const payload: Record<string, unknown> = {
      ownerId,
      scanRunId: ev.scanRunId,
      type: ev.type,
      label: clamp(ev.label, 200),
      pageUrl: clamp(ev.pageUrl, 500),
      viewport: clamp(ev.viewport, 40),
      fileName: clamp(ev.fileName, 160),
      mimeType: clamp(ev.mimeType, 80),
      createdAt: serverTimestamp(),
    };
    if (ev.testResultId) payload.testResultId = ev.testResultId;
    if (ev.testCaseId) payload.testCaseId = ev.testCaseId;
    if (ev.evidenceCategory) payload.evidenceCategory = ev.evidenceCategory;
    if (ev.interactionStep) payload.interactionStep = clamp(ev.interactionStep, 240);
    if (ev.contentHash) payload.contentHash = clamp(ev.contentHash, 128);
    if (ev.capturedAt) payload.capturedAt = clamp(ev.capturedAt, 64);
    if (ev.width !== undefined) payload.width = ev.width;
    if (ev.height !== undefined) payload.height = ev.height;

    try {
      await setDoc(doc(db, 'evidence', ev.id), sanitizeForFirestore(payload, `evidence/${ev.id}`));
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, `evidence/${ev.id}`);
    }
  }

  for (const tr of testResults) {
    const payload: Record<string, unknown> = {
      ownerId,
      scanRunId: tr.scanRunId,
      testCaseId: tr.testCaseId,
      testCode: clamp(tr.testCode, 40),
      name: clamp(tr.name, 200),
      description: clamp(tr.description, 1000),
      category: tr.category,
      steps: tr.steps.slice(0, 25).map((s) => clamp(String(s ?? ''), 300)),
      expectedResult: clamp(tr.expectedResult, 1000),
      actualResult: clamp(tr.actualResult, 1500),
      status: tr.status,
      severity: tr.severity,
      consoleLogs: tr.consoleLogs.slice(0, 30).map((s) => clamp(String(s ?? ''), 400)),
      networkErrors: tr.networkErrors.slice(0, 30).map((s) => clamp(String(s ?? ''), 400)),
      suggestedResolution: clamp(tr.suggestedResolution, 1500),
      durationMs: Math.max(0, Math.round(tr.durationMs)),
      viewport: clamp(tr.viewport, 40),
      createdAt: serverTimestamp(),
    };
    if (tr.evidenceId) payload.evidenceId = tr.evidenceId;

    try {
      await setDoc(
        doc(db, 'testResults', tr.id),
        sanitizeForFirestore(payload, `testResults/${tr.id}`),
      );
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, `testResults/${tr.id}`);
    }
  }

  for (const bf of bugFindings) {
    const payload: Record<string, unknown> = {
      ownerId,
      scanRunId: bf.scanRunId,
      testResultId: bf.testResultId,
      title: clamp(bf.title, 200),
      description: clamp(bf.description, 1500),
      severity: bf.severity,
      status: bf.status,
      category: clamp(bf.category, 60),
      pageUrl: clamp(bf.pageUrl, 500),
      recommendation: clamp(bf.recommendation, 1500),
      createdAt: serverTimestamp(),
    };
    if (bf.evidenceId) payload.evidenceId = bf.evidenceId;
    if (bf.affectedElement) payload.affectedElement = clamp(bf.affectedElement, 300);
    if (Array.isArray(bf.reproductionSteps)) {
      payload.reproductionSteps = bf.reproductionSteps.slice(0, 15).map((s) => clamp(String(s ?? ''), 300));
    }
    if (bf.expectedBehavior) payload.expectedBehavior = clamp(bf.expectedBehavior, 1000);
    if (bf.actualBehavior) payload.actualBehavior = clamp(bf.actualBehavior, 1500);
    if (Array.isArray(bf.browserLogs)) {
      payload.browserLogs = bf.browserLogs.slice(0, 20).map((s) => clamp(String(s ?? ''), 400));
    }
    if (bf.confidenceLevel) payload.confidenceLevel = bf.confidenceLevel;

    try {
      await setDoc(
        doc(db, 'bugFindings', bf.id),
        sanitizeForFirestore(payload, `bugFindings/${bf.id}`),
      );
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, `bugFindings/${bf.id}`);
    }
  }
}

export async function fetchScanArtifacts(
  uid: string,
  scanRunId: string,
): Promise<{
  testResults: TestResultRecord[];
  bugFindings: BugFindingRecord[];
  evidence: EvidenceRecord[];
}> {
  try {
    const [resSnap, bugSnap, evSnap] = await Promise.all([
      getDocs(
        query(
          collection(db, 'testResults'),
          where('ownerId', '==', uid),
          where('scanRunId', '==', scanRunId),
          limit(500),
        ),
      ),
      getDocs(
        query(
          collection(db, 'bugFindings'),
          where('ownerId', '==', uid),
          where('scanRunId', '==', scanRunId),
          limit(500),
        ),
      ),
      getDocs(
        query(
          collection(db, 'evidence'),
          where('ownerId', '==', uid),
          where('scanRunId', '==', scanRunId),
          limit(500),
        ),
      ),
    ]);

    return {
      testResults: resSnap.docs
        .map((d) => ({ id: d.id, ...(d.data() as Omit<TestResultRecord, 'id'>) }))
        .sort((a, b) => a.testCode.localeCompare(b.testCode)),
      bugFindings: bugSnap.docs.map((d) => ({
        id: d.id,
        ...(d.data() as Omit<BugFindingRecord, 'id'>),
      })),
      evidence: evSnap.docs.map((d) => ({
        id: d.id,
        ...(d.data() as Omit<EvidenceRecord, 'id'>),
      })),
    };
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, `scanArtifacts/${scanRunId}`);
  }
}

export async function createReportAndInitialVersion(params: {
  reportId: string;
  ownerId: string;
  scanRunId: string;
  title: string;
  targetUrl: string;
  theme: ReportTheme;
  qualityScore: number;
  documentModel: ReportDocumentModel;
}): Promise<{ report: ReportRecord; version: ReportVersionRecord }> {
  const normalizedModel = normalizeReportDocumentModel(params.documentModel);
  const contentJson = serializeReportDocumentModel(normalizedModel);
  const versionId = `${params.reportId}_v1`;

  const reportPayload = sanitizeForFirestore(
    {
      ownerId: params.ownerId,
      scanRunId: params.scanRunId,
      title: clamp(params.title || normalizedModel.title, 200),
      targetUrl: clamp(params.targetUrl, 500),
      currentVersionNumber: 1,
      theme: params.theme,
      qualityScore: Math.min(100, Math.max(0, Math.round(params.qualityScore))),
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    },
    `reports/${params.reportId}`,
  );

  const versionPayload = sanitizeForFirestore(
    {
      ownerId: params.ownerId,
      reportId: params.reportId,
      scanRunId: params.scanRunId,
      versionNumber: 1,
      summaryNote: 'Initial autonomous QA report generated from Playwright execution evidence.',
      theme: params.theme,
      contentJson,
      createdAt: serverTimestamp(),
    },
    `reportVersions/${versionId}`,
  );

  try {
    await setDoc(doc(db, 'reports', params.reportId), reportPayload);
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, `reports/${params.reportId}`);
  }

  try {
    await setDoc(doc(db, 'reportVersions', versionId), versionPayload);
  } catch (err) {
    // Prevent orphaned report headers if reportVersions write fails
    await deleteDoc(doc(db, 'reports', params.reportId)).catch(() => {});
    handleFirestoreError(err, OperationType.CREATE, `reportVersions/${versionId}`);
  }

  console.info('[Report Persistence] Created initial report version', {
    reportId: params.reportId,
    versionId,
    versionNumber: 1,
    contentJsonBytes: contentJson.length,
    customTablesCount: normalizedModel.customTables?.length ?? 0,
  });

  return {
    report: {
      id: params.reportId,
      ...(reportPayload as Omit<ReportRecord, 'id'>),
    },
    version: {
      id: versionId,
      ownerId: params.ownerId,
      reportId: params.reportId,
      scanRunId: params.scanRunId,
      versionNumber: 1,
      summaryNote: String(versionPayload.summaryNote),
      theme: params.theme,
      contentJson,
      documentModel: normalizedModel,
      createdAt: versionPayload.createdAt,
    },
  };
}

export async function saveNewReportVersion(params: {
  ownerId: string;
  reportId: string;
  scanRunId: string;
  versionNumber: number;
  summaryNote: string;
  theme: ReportTheme;
  documentModel: ReportDocumentModel;
}): Promise<ReportVersionRecord> {
  const normalizedModel = normalizeReportDocumentModel(params.documentModel);
  const contentJson = serializeReportDocumentModel(normalizedModel);
  const versionId =
    params.versionNumber === 1
      ? `${params.reportId}_v1`
      : `${params.reportId}_v${params.versionNumber}_${Date.now()}`;

  const versionPayload = sanitizeForFirestore(
    {
      ownerId: params.ownerId,
      reportId: params.reportId,
      scanRunId: params.scanRunId,
      versionNumber: params.versionNumber,
      summaryNote: clamp(params.summaryNote || `Report version v${params.versionNumber}`, 300),
      theme: params.theme,
      contentJson,
      createdAt: serverTimestamp(),
    },
    `reportVersions/${versionId}`,
  );

  const reportUpdates = sanitizeForFirestore(
    {
      title: clamp(normalizedModel.title, 200),
      currentVersionNumber: params.versionNumber,
      theme: params.theme,
      updatedAt: serverTimestamp(),
    },
    `reports/${params.reportId}`,
  );

  try {
    await setDoc(doc(db, 'reportVersions', versionId), versionPayload);
    await updateDoc(doc(db, 'reports', params.reportId), reportUpdates);

    console.info('[Report Persistence] Saved report version', {
      reportId: params.reportId,
      versionId,
      versionNumber: params.versionNumber,
      contentJsonBytes: contentJson.length,
    });

    return {
      id: versionId,
      ownerId: params.ownerId,
      reportId: params.reportId,
      scanRunId: params.scanRunId,
      versionNumber: params.versionNumber,
      summaryNote: String(versionPayload.summaryNote),
      theme: params.theme,
      contentJson,
      documentModel: normalizedModel,
      createdAt: versionPayload.createdAt,
    };
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `reportVersions/${versionId}`);
  }
}

export async function fetchUserReports(uid: string): Promise<ReportRecord[]> {
  try {
    const q = query(
      collection(db, 'reports'),
      where('ownerId', '==', uid),
      orderBy('updatedAt', 'desc'),
      limit(50),
    );
    const snap = await getDocs(q);
    return snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<ReportRecord, 'id'>) }));
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, 'reports');
  }
}

export async function fetchReportVersionsAndChat(
  uid: string,
  reportId: string,
): Promise<{
  versions: ReportVersionRecord[];
  messages: ReportChatMessageRecord[];
}> {
  try {
    const [verSnap, msgSnap] = await Promise.all([
      getDocs(
        query(
          collection(db, 'reportVersions'),
          where('ownerId', '==', uid),
          where('reportId', '==', reportId),
          limit(100),
        ),
      ),
      getDocs(
        query(
          collection(db, 'reportChatMessages'),
          where('ownerId', '==', uid),
          where('reportId', '==', reportId),
          limit(100),
        ),
      ),
    ]);

    const versions: ReportVersionRecord[] = [];
    for (const d of verSnap.docs) {
      const raw = d.data() as Record<string, unknown>;
      try {
        const reconstructedModel = deserializeReportDocumentModel({
          contentJson: raw.contentJson,
          documentModel: raw.documentModel,
        });
        versions.push({
          id: d.id,
          ownerId: String(raw.ownerId || uid),
          reportId: String(raw.reportId || reportId),
          scanRunId: String(raw.scanRunId || ''),
          versionNumber: Number(raw.versionNumber || 1),
          summaryNote: String(raw.summaryNote || 'Saved report version'),
          theme: (raw.theme as ReportTheme) || 'corporate-light',
          contentJson: typeof raw.contentJson === 'string' ? raw.contentJson : undefined,
          documentModel: reconstructedModel,
          createdAt: raw.createdAt,
        });
      } catch (deserErr) {
        console.warn('[Report Persistence] Skipping unreadable reportVersion doc', {
          versionId: d.id,
          reason: deserErr instanceof Error ? deserErr.message : String(deserErr),
        });
      }
    }
    versions.sort((a, b) => a.versionNumber - b.versionNumber);

    const messages = msgSnap.docs
      .map((d) => ({ id: d.id, ...(d.data() as Omit<ReportChatMessageRecord, 'id'>) }))
      .sort((a, b) => {
        const ta = (a.createdAt as { toMillis?: () => number })?.toMillis?.() || 0;
        const tb = (b.createdAt as { toMillis?: () => number })?.toMillis?.() || 0;
        return ta - tb;
      });

    return { versions, messages };
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, `reportDetails/${reportId}`);
  }
}

export async function addReportChatMessage(params: {
  ownerId: string;
  reportId: string;
  role: 'user' | 'assistant';
  content: string;
  appliedVersionNumber?: number;
  conflictWarning?: string;
}): Promise<ReportChatMessageRecord> {
  const id = makeSafeId('msg');
  const payload: Record<string, unknown> = {
    ownerId: params.ownerId,
    reportId: params.reportId,
    role: params.role,
    content: clamp(params.content, 8000),
    createdAt: serverTimestamp(),
  };
  if (params.appliedVersionNumber !== undefined) {
    payload.appliedVersionNumber = params.appliedVersionNumber;
  }
  if (params.conflictWarning) {
    payload.conflictWarning = clamp(params.conflictWarning, 2000);
  }

  try {
    const cleanPayload = sanitizeForFirestore(payload, `reportChatMessages/${id}`);
    await setDoc(doc(db, 'reportChatMessages', id), cleanPayload);
    return { id, ...(cleanPayload as Omit<ReportChatMessageRecord, 'id'>) };
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, `reportChatMessages/${id}`);
  }
}

export async function deleteScanRecord(scanId: string): Promise<void> {
  try {
    await deleteDoc(doc(db, 'scanRuns', scanId));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, `scanRuns/${scanId}`);
  }
}
