import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { createServer as createViteServer } from 'vite';
import { z } from 'zod';
import { editReportWithGemini } from './server/geminiService.ts';
import {
  controlScanSession,
  getEngineStatus,
  getScanSession,
  startAutonomousScan,
  subscribeToScanEvents,
} from './server/playwrightEngine.ts';
import {
  buildInitialReportModel,
  persistRenderedReportFiles,
} from './server/reportGenerator.ts';
import {
  EVIDENCE_BASE_DIR,
  REPORTS_BASE_DIR,
  ensureDataDirectories,
  isValidSafeId,
  rateLimit,
  requireAuth,
  resolveSafeSubpath,
  validateAndResolveTargetUrl,
  type AuthenticatedRequest,
} from './server/security.ts';
import { normalizeReportDocumentModel } from './src/lib/reportSerialization.ts';

ensureDataDirectories();

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '4mb' }));

// Health check
app.get('/api/health', (_req, res) => {
  res.json({ ok: true, service: 'bug-hunter-x' });
});

// Verify Firebase Auth Session
app.get('/api/auth/session', requireAuth, (req: AuthenticatedRequest, res) => {
  res.json({
    authenticated: true,
    uid: req.user?.uid,
    email: req.user?.email,
    emailVerified: req.user?.emailVerified,
  });
});

// Browser execution engine readiness
app.get('/api/engine/status', requireAuth, async (_req, res) => {
  const status = await getEngineStatus();
  res.json(status);
});

// Validate target URL against SSRF & DNS rebinding before scan creation
const validateUrlSchema = z.object({
  url: z.string().min(4).max(500),
});

app.post('/api/scans/validate-url', requireAuth, async (req, res) => {
  const parsed = validateUrlSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ valid: false, error: 'Please provide a valid URL.' });
    return;
  }
  try {
    const validated = await validateAndResolveTargetUrl(parsed.data.url);
    res.json({
      valid: true,
      normalizedUrl: validated.normalizedUrl,
      hostname: validated.hostname,
      origin: validated.origin,
    });
  } catch (err) {
    res.status(400).json({
      valid: false,
      error: err instanceof Error ? err.message : 'URL validation failed.',
    });
  }
});

// Start an autonomous Playwright QA scan
const startScanSchema = z.object({
  scanId: z.string().regex(/^[a-zA-Z0-9_-]{4,128}$/),
  scanName: z.string().min(1).max(160),
  targetUrl: z.string().min(8).max(500),
  scanMode: z.enum(['quick', 'deep']),
  viewport: z.enum(['desktop', 'tablet', 'mobile', 'all']),
  maxDepth: z.number().int().min(1).max(5),
  maxPages: z.number().int().min(1).max(100).optional(),
  maxConcurrency: z.number().int().min(1).max(2).optional(),
  maxExecutionTimeMs: z.number().int().min(30_000).max(1_200_000).optional(),
  authorizedConfirmed: z.literal(true),
  instructions: z.string().max(2000).optional(),
  authCredentials: z
    .object({
      username: z.string().max(200).optional(),
      password: z.string().max(200).optional(),
    })
    .optional(),
});

app.post(
  '/api/scans/start',
  requireAuth,
  rateLimit('start-scan', 10, 60_000),
  async (req: AuthenticatedRequest, res) => {
    const parsed = startScanSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: 'Invalid scan configuration. Confirm URL, scan settings, and authorization checkbox.',
      });
      return;
    }

    try {
      const session = await startAutonomousScan({
        scanId: parsed.data.scanId,
        ownerId: req.user!.uid,
        scanName: parsed.data.scanName,
        targetUrl: parsed.data.targetUrl,
        scanMode: parsed.data.scanMode,
        viewport: parsed.data.viewport,
        maxDepth: parsed.data.maxDepth,
        maxPages: parsed.data.maxPages,
        maxConcurrency: parsed.data.maxConcurrency,
        maxExecutionTimeMs: parsed.data.maxExecutionTimeMs,
        instructions: parsed.data.instructions,
        authCredentials: parsed.data.authCredentials,
      });

      res.status(202).json({
        scanId: session.scanId,
        status: session.status,
      });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Unable to start browser scan.',
      });
    }
  },
);

// Get current scan status
app.get('/api/scans/:scanId/status', requireAuth, (req: AuthenticatedRequest, res) => {
  const { scanId } = req.params;
  if (!isValidSafeId(scanId)) {
    res.status(400).json({ error: 'Invalid scan ID.' });
    return;
  }
  const session = getScanSession(scanId, req.user!.uid);
  if (!session) {
    res.status(404).json({ error: 'Active scan session not found.' });
    return;
  }
  res.json({
    scanId: session.scanId,
    status: session.status,
    paused: session.paused,
    awaitingHuman: session.awaitingHuman,
    eventCount: session.events.length,
  });
});

// Stream live scan progress events via SSE (authenticated via Bearer header with fetch-SSE)
app.get('/api/scans/:scanId/events', requireAuth, (req: AuthenticatedRequest, res) => {
  const { scanId } = req.params;
  if (!isValidSafeId(scanId)) {
    res.status(400).json({ error: 'Invalid scan ID.' });
    return;
  }

  const session = getScanSession(scanId, req.user!.uid);
  if (!session) {
    res.status(404).json({ error: 'Active scan session not found.' });
    return;
  }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  const unsubscribe = subscribeToScanEvents(scanId, req.user!.uid, (event) => {
    res.write(`data: ${JSON.stringify(event)}\n\n`);
  });

  const keepAlive = setInterval(() => {
    res.write(': keepalive\n\n');
  }, 15_000);

  req.on('close', () => {
    clearInterval(keepAlive);
    unsubscribe?.();
  });
});

// Pause, resume, cancel, or resolve human intervention
const controlSchema = z.object({
  action: z.enum(['pause', 'resume', 'cancel', 'human_continue', 'human_cancel']),
});

app.post('/api/scans/:scanId/control', requireAuth, (req: AuthenticatedRequest, res) => {
  const { scanId } = req.params;
  if (!isValidSafeId(scanId)) {
    res.status(400).json({ error: 'Invalid scan ID.' });
    return;
  }
  const parsed = controlSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid control action.' });
    return;
  }
  const ok = controlScanSession(scanId, req.user!.uid, parsed.data.action);
  if (!ok) {
    res.status(404).json({ error: 'Control action could not be applied to scan session.' });
    return;
  }
  res.json({ ok: true });
});

// Fetch final scan results snapshot from server memory
app.get('/api/scans/:scanId/results', requireAuth, (req: AuthenticatedRequest, res) => {
  const { scanId } = req.params;
  if (!isValidSafeId(scanId)) {
    res.status(400).json({ error: 'Invalid scan ID.' });
    return;
  }
  const session = getScanSession(scanId, req.user!.uid);
  if (!session || !session.resultSnapshot) {
    res.status(404).json({ error: 'Scan results snapshot not available.' });
    return;
  }
  res.json(session.resultSnapshot);
});

// Serve user-owned screenshot evidence securely
app.get('/api/evidence/:scanId/:fileName', requireAuth, (req: AuthenticatedRequest, res) => {
  const { scanId, fileName } = req.params;
  if (!isValidSafeId(scanId) || !/^[a-zA-Z0-9_-]{3,128}\.png$/.test(fileName)) {
    res.status(400).json({ error: 'Invalid evidence path.' });
    return;
  }
  try {
    const scanDir = resolveSafeSubpath(EVIDENCE_BASE_DIR, req.user!.uid, scanId);
    const filePath = resolveSafeSubpath(scanDir, fileName);
    if (!fs.existsSync(filePath)) {
      res.status(404).json({ error: 'Screenshot evidence not found.' });
      return;
    }
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'private, max-age=3600');
    fs.createReadStream(filePath).pipe(res);
  } catch {
    res.status(403).json({ error: 'Access denied.' });
  }
});

// Build initial structured report + render PDF & DOCX files
const buildReportSchema = z.object({
  reportId: z.string().regex(/^[a-zA-Z0-9_-]{4,128}$/),
  theme: z.enum(['executive-dark', 'corporate-light', 'technical-slate']),
  scan: z.any(),
  results: z.array(z.any()),
  bugs: z.array(z.any()),
  evidenceList: z.array(z.any()),
  crawlerSummary: z.any().optional(),
  aiSummary: z
    .object({
      executiveSummary: z.string(),
      recommendations: z.array(
        z.object({
          priority: z.enum(['Immediate', 'High', 'Medium', 'Low']),
          title: z.string(),
          detail: z.string(),
        }),
      ),
      conclusion: z.string(),
    })
    .optional(),
});

app.post('/api/reports/build-initial', requireAuth, async (req: AuthenticatedRequest, res) => {
  const parsed = buildReportSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid report payload.' });
    return;
  }

  const { reportId, theme, scan, results, bugs, evidenceList, crawlerSummary, aiSummary } =
    parsed.data;
  if (scan?.ownerId !== req.user!.uid) {
    res.status(403).json({ error: 'Unauthorized report build request.' });
    return;
  }

  try {
    const model = buildInitialReportModel({
      scan,
      results,
      bugs,
      crawlerSummary,
      executiveSummary:
        aiSummary?.executiveSummary ||
        `BUG HUNTER X completed a ${scan.scanMode} scan of ${scan.targetUrl}, achieving a quality score of ${scan.qualityScore}/100 across ${results.length} test case(s).`,
      recommendations:
        aiSummary?.recommendations ||
        [
          {
            priority: 'Medium',
            title: 'Review Automated Test Findings',
            detail: 'Inspect any failed or blocked tests and schedule regression verification.',
          },
        ],
      conclusion:
        aiSummary?.conclusion ||
        `Final Quality Score: ${scan.qualityScore}/100 (${scan.passedCount} passed, ${scan.failedCount} failed, ${scan.blockedCount} blocked).`,
    });

    await persistRenderedReportFiles({
      ownerId: req.user!.uid,
      reportId,
      versionNumber: 1,
      model,
      theme,
      scan,
      results,
      bugs,
      evidenceList,
    });

    res.json({
      reportId,
      versionNumber: 1,
      documentModel: model,
    });
  } catch (err) {
    console.error('[Reports API] build-initial failed:', {
      reportId,
      error: err instanceof Error ? err.message : String(err),
    });
    res.status(500).json({
      error: err instanceof Error ? err.message : 'Failed to generate initial PDF and DOCX files.',
    });
  }
});

// Regenerate PDF & DOCX for a given version (e.g., on version restore or first load)
const renderReportSchema = z.object({
  reportId: z.string().regex(/^[a-zA-Z0-9_-]{4,128}$/),
  versionNumber: z.number().int().min(1).max(500),
  theme: z.enum(['executive-dark', 'corporate-light', 'technical-slate']),
  documentModel: z.any(),
  scan: z.any(),
  results: z.array(z.any()),
  bugs: z.array(z.any()),
  evidenceList: z.array(z.any()),
});

app.post('/api/reports/render', requireAuth, async (req: AuthenticatedRequest, res) => {
  const parsed = renderReportSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid report render payload.' });
    return;
  }

  const { reportId, versionNumber, theme, documentModel, scan, results, bugs, evidenceList } =
    parsed.data;
  if (scan?.ownerId !== req.user!.uid) {
    res.status(403).json({ error: 'Unauthorized report render request.' });
    return;
  }

  try {
    const normalizedModel = normalizeReportDocumentModel(documentModel);
    await persistRenderedReportFiles({
      ownerId: req.user!.uid,
      reportId,
      versionNumber,
      model: normalizedModel,
      theme,
      scan,
      results,
      bugs,
      evidenceList,
    });
    res.json({ ok: true, versionNumber });
  } catch (err) {
    console.error('[Reports API] render failed:', {
      reportId,
      versionNumber,
      error: err instanceof Error ? err.message : String(err),
    });
    res.status(500).json({
      error: err instanceof Error ? err.message : 'Failed to render PDF/DOCX.',
    });
  }
});

// AI Report Assistant Edit Endpoint
const aiEditSchema = z.object({
  userInstruction: z.string().min(2).max(2000),
  currentVersionNumber: z.number().int().min(1).max(500),
  nextVersionNumber: z.number().int().min(1).max(500).optional(),
  currentTheme: z.enum(['executive-dark', 'corporate-light', 'technical-slate']),
  currentModel: z.any(),
  scan: z.any(),
  results: z.array(z.any()),
  bugs: z.array(z.any()),
  evidenceList: z.array(z.any()),
  chatHistory: z.array(z.object({ role: z.enum(['user', 'assistant']), content: z.string() })).max(20),
});

app.post(
  '/api/reports/:reportId/ai-edit',
  requireAuth,
  rateLimit('ai-report-edit', 15, 60_000),
  async (req: AuthenticatedRequest, res) => {
    const { reportId } = req.params;
    if (!isValidSafeId(reportId)) {
      res.status(400).json({ error: 'Invalid report ID.' });
      return;
    }

    const parsed = aiEditSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid AI edit request payload.' });
      return;
    }

    const data = parsed.data;
    if (data.scan?.ownerId !== req.user!.uid) {
      res.status(403).json({ error: 'Unauthorized report edit request.' });
      return;
    }

    try {
      const safeCurrentModel = normalizeReportDocumentModel(data.currentModel);
      const aiResult = await editReportWithGemini({
        currentModel: safeCurrentModel,
        currentTheme: data.currentTheme,
        userInstruction: data.userInstruction,
        scan: data.scan,
        results: data.results,
        bugs: data.bugs,
        chatHistory: data.chatHistory,
      });

      if (!aiResult.applyChanges || aiResult.conflictDetected || !aiResult.updatedDocumentModel) {
        res.json({
          applied: false,
          conflictDetected: aiResult.conflictDetected,
          conflictWarning: aiResult.conflictWarning,
          assistantReply: aiResult.assistantReply,
        });
        return;
      }

      const normalizedUpdatedModel = normalizeReportDocumentModel({
        ...aiResult.updatedDocumentModel,
        ...(safeCurrentModel.coverageSummary
          ? { coverageSummary: safeCurrentModel.coverageSummary }
          : {}),
      });
      const nextVersion = data.nextVersionNumber || data.currentVersionNumber + 1;
      const nextTheme = aiResult.recommendedTheme || data.currentTheme;

      await persistRenderedReportFiles({
        ownerId: req.user!.uid,
        reportId,
        versionNumber: nextVersion,
        model: normalizedUpdatedModel,
        theme: nextTheme,
        scan: data.scan,
        results: data.results,
        bugs: data.bugs,
        evidenceList: data.evidenceList,
      });

      res.json({
        applied: true,
        conflictDetected: false,
        assistantReply: aiResult.assistantReply,
        changeSummary: aiResult.changeSummary,
        newVersionNumber: nextVersion,
        theme: nextTheme,
        updatedDocumentModel: normalizedUpdatedModel,
      });
    } catch (err) {
      console.error('[Reports API] ai-edit failed:', {
        reportId,
        error: err instanceof Error ? err.message : String(err),
      });
      res.status(500).json({
        error: err instanceof Error ? err.message : 'AI report editing failed.',
      });
    }
  },
);

// Download or stream generated PDF / DOCX file
app.get('/api/reports/:reportId/file', requireAuth, (req: AuthenticatedRequest, res) => {
  const { reportId } = req.params;
  const format = req.query.format === 'docx' ? 'docx' : 'pdf';
  const versionNum = Number(req.query.version || '1');
  const disposition = req.query.download === '1' ? 'attachment' : 'inline';

  if (!isValidSafeId(reportId) || !Number.isInteger(versionNum) || versionNum < 1 || versionNum > 500) {
    res.status(400).json({ error: 'Invalid report file request.' });
    return;
  }

  try {
    const reportDir = resolveSafeSubpath(REPORTS_BASE_DIR, req.user!.uid, reportId);
    const filePath = resolveSafeSubpath(reportDir, `v${versionNum}.${format}`);
    if (!fs.existsSync(filePath)) {
      res.status(404).json({ error: 'Requested report file version has not been rendered yet.' });
      return;
    }

    res.setHeader(
      'Content-Type',
      format === 'pdf'
        ? 'application/pdf'
        : 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    );
    res.setHeader(
      'Content-Disposition',
      `${disposition}; filename="bug-hunter-x-${reportId}-v${versionNum}.${format}"`,
    );
    fs.createReadStream(filePath).pipe(res);
  } catch {
    res.status(403).json({ error: 'Access denied.' });
  }
});

// Mount Vite in dev or serve built dist in production
async function startServer() {
  const isProd = process.env.NODE_ENV === 'production';

  if (!isProd) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  const PORT = 3000;
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`BUG HUNTER X server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start BUG HUNTER X server:', err);
  process.exit(1);
});
