import fs from 'node:fs';
import {
  AlignmentType,
  BorderStyle,
  Document,
  HeadingLevel,
  ImageRun,
  Packer,
  PageBreak,
  Paragraph,
  ShadingType,
  Table,
  TableCell,
  TableRow,
  TextRun,
  WidthType,
} from 'docx';
import PDFDocument from 'pdfkit';
import sharp from 'sharp';
import type {
  BugFindingRecord,
  CrawlerCoverageSummary,
  EvidenceRecord,
  ReportDocumentModel,
  ReportRecommendation,
  ReportTheme,
  ScanRunRecord,
  TestResultRecord,
} from '../src/types/qa.ts';
import { normalizeReportDocumentModel } from '../src/lib/reportSerialization.ts';
import {
  AUTH_DISCOVERY_UNAVAILABLE_MSG,
  isDiagnosticEvidence,
  QUALITY_SCORE_UNAVAILABLE_MSG,
  resolveScanAssessment,
  WEBSITE_COVERAGE_UNAVAILABLE_MSG,
} from '../src/lib/scanStatus.ts';
import { EVIDENCE_BASE_DIR, REPORTS_BASE_DIR, resolveSafeSubpath } from './security.ts';

interface ThemePalette {
  pageBg: string;
  cardBg: string;
  headerBg: string;
  accent: string;
  accentSoft: string;
  headingColor: string;
  textPrimary: string;
  textMuted: string;
  border: string;
  docxAccent: string;
  docxDark: string;
}

const THEMES: Record<ReportTheme, ThemePalette> = {
  'corporate-light': {
    pageBg: '#FFFFFF',
    cardBg: '#F8FAFC',
    headerBg: '#0F172A',
    accent: '#2563EB',
    accentSoft: '#EFF6FF',
    headingColor: '#0F172A',
    textPrimary: '#1E293B',
    textMuted: '#475569',
    border: '#CBD5E1',
    docxAccent: '2563EB',
    docxDark: '0F172A',
  },
  'technical-slate': {
    pageBg: '#FFFFFF',
    cardBg: '#F8FAFC',
    headerBg: '#0F172A',
    accent: '#2563EB',
    accentSoft: '#F1F5F9',
    headingColor: '#0F172A',
    textPrimary: '#1E293B',
    textMuted: '#475569',
    border: '#CBD5E1',
    docxAccent: '2563EB',
    docxDark: '0F172A',
  },
  'executive-dark': {
    pageBg: '#0B1120',
    cardBg: '#111827',
    headerBg: '#0F172A',
    accent: '#3B82F6',
    accentSoft: '#1E293B',
    headingColor: '#F8FAFC',
    textPrimary: '#E2E8F0',
    textMuted: '#94A3B8',
    border: '#334155',
    docxAccent: '2563EB',
    docxDark: '0F172A',
  },
};

function parseCrawlerSummaryFromScan(
  scan: ScanRunRecord,
  explicitSummary?: CrawlerCoverageSummary,
): CrawlerCoverageSummary | undefined {
  if (explicitSummary) return explicitSummary;
  if (typeof scan.crawlerSummaryJson === 'string' && scan.crawlerSummaryJson.trim().startsWith('{')) {
    try {
      return JSON.parse(scan.crawlerSummaryJson) as CrawlerCoverageSummary;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export function buildInitialReportModel(params: {
  scan: ScanRunRecord;
  results: TestResultRecord[];
  bugs: BugFindingRecord[];
  executiveSummary: string;
  recommendations: ReportRecommendation[];
  conclusion: string;
  crawlerSummary?: CrawlerCoverageSummary;
}): ReportDocumentModel {
  const { scan, results, bugs, executiveSummary, recommendations, conclusion } = params;
  const coverageSummary = parseCrawlerSummaryFromScan(scan, params.crawlerSummary);
  const assessment = resolveScanAssessment(scan, coverageSummary);
  const testedCount = coverageSummary?.testedPages.length ?? scan.pagesTested ?? 0;
  const discoveredCount = coverageSummary?.pagesDiscoveredCount ?? scan.pagesDiscovered ?? 0;
  const coveragePercent =
    coverageSummary?.websitePageCoveragePercent !== undefined
      ? coverageSummary.websitePageCoveragePercent
      : assessment.websiteCoverageAvailable
        ? (coverageSummary?.coveragePercent ??
            (discoveredCount > 0
              ? Math.min(100, Math.round((testedCount / discoveredCount) * 100))
              : null))
        : null;
  const passRatePercent =
    coverageSummary?.passRatePercent ??
    (results.length > 0 ? Math.round((scan.passedCount / results.length) * 100) : 0);
  const skippedUrlCount = coverageSummary?.skippedPages?.length ?? 0;
  const remainingCount =
    coverageSummary?.remainingCount ?? Math.max(0, discoveredCount - testedCount);
  const a11yResults = results.filter((r) => r.category === 'accessibility');
  const consoleAndNetResults = results.filter(
    (r) => r.consoleLogs.length > 0 || r.networkErrors.length > 0,
  );
  const limitationsSuffix =
    coverageSummary?.coverageLimitations && coverageSummary.coverageLimitations.length > 0
      ? ` Coverage limitations: ${coverageSummary.coverageLimitations.join(' ')}`
      : '';
  const authStatus =
    coverageSummary?.authCoverage.authStatus ||
    (assessment.isBlocked ? 'unavailable' : undefined);

  return {
    title: assessment.isBlocked
      ? `${scan.scanName} — Diagnostic Scan Report (${assessment.outcomeLabel})`
      : `${scan.scanName} — Website QA Audit Report`,
    subtitle: assessment.isBlocked
      ? `Target Verification Incomplete — ${assessment.targetReachStatus} (${scan.scanMode.toUpperCase()} Mode)`
      : `Autonomous Multi-Page Quality Engineering Assessment (${scan.scanMode.toUpperCase()} Mode)`,
    executiveSummary: assessment.isBlocked
      ? `${assessment.outcomeLabel}: ${
          coverageSummary?.blockedDetails?.whatHappened ||
          scan.errorMessage ||
          'Target website could not be reached cleanly due to a verification challenge or access restriction.'
        } ${QUALITY_SCORE_UNAVAILABLE_MSG} ${WEBSITE_COVERAGE_UNAVAILABLE_MSG}`
      : executiveSummary,
    methodologyNote: assessment.isBlocked
      ? 'Playwright Chromium attempted to access the target URL without stealth plugins, CAPTCHA bypasses, or proxy rotation. Because an anti-bot challenge, access denial, rate limit, or maintenance screen was detected before real website content loaded, automated crawling, functional testing, accessibility auditing, and numeric quality scoring were withheld to avoid false-positive QA findings.'
      : 'Executed using Playwright headless Chromium with multi-page crawling (internal link discovery, navigation/submenu inspection, interactive control verification, search workflow assertions, authentication surface validation, responsive viewport checks, and axe-core WCAG 2.1 auditing). Quality Score starts at 100, deducts 18 pts per Critical failure, 10 pts per High failure, 5 pts per Medium failure, 2 pts per Low failure, and 2 pts per Blocked workflow, and applies coverage confidence weighting/capping when discovered page coverage is incomplete so small samples are never over-scored.',
    sections: [
      {
        id: 'sec-scope',
        heading: 'Scope & Exploratory Crawl Coverage',
        body: assessment.websiteCoverageAvailable && coveragePercent !== null
          ? `Discovered ${discoveredCount} internal URLs and completed live browser verification across ${testedCount} unique pages (${coveragePercent}% website page coverage; ${passRatePercent}% test-case pass rate; ${remainingCount} remaining unvisited; ${skippedUrlCount} skipped URLs logged) using ${scan.browserVersion || 'Playwright Chromium'} across ${coverageSummary?.viewportsTested.join(', ') || scan.viewport.toUpperCase()} viewport(s).${limitationsSuffix}`
          : `${WEBSITE_COVERAGE_UNAVAILABLE_MSG} Discovered: ${discoveredCount} URL(s); Tested: ${testedCount} page(s).${limitationsSuffix}`,
        includeInExecutive: true,
      },
      {
        id: 'sec-auth',
        heading: 'Authentication & Security Gate Coverage',
        body:
          authStatus === 'unavailable'
            ? AUTH_DISCOVERY_UNAVAILABLE_MSG
            : coverageSummary?.authCoverage.summary ||
              'Authentication entry discovery and public credential form checks were executed cleanly without unauthorized access attempts.',
        includeInExecutive: true,
      },
      {
        id: 'sec-accessibility',
        heading: 'Accessibility Summary (axe-core WCAG 2.1)',
        body: assessment.isBlocked
          ? 'Accessibility auditing could not be executed because the real website content was not accessible.'
          : a11yResults.length === 0
            ? 'Automated accessibility checks were not recorded in this run.'
            : `${a11yResults.map((a) => a.actualResult).join(' ')} Automated rules cover ~30–40% of WCAG criteria; supplement with manual keyboard and screen-reader testing.`,
        includeInExecutive: true,
      },
      {
        id: 'sec-telemetry',
        heading: 'Browser Console & Network Observations',
        body:
          consoleAndNetResults.length === 0 &&
          (!coverageSummary?.networkObservations || coverageSummary.networkObservations.length === 0)
            ? 'No actionable console exceptions or first-party HTTP resource failures were observed.'
            : `Actionable console/network anomalies recorded in ${consoleAndNetResults.length} test check(s). ${
                coverageSummary?.networkObservations?.length
                  ? `Filtered ${coverageSummary.networkObservations.length} harmless navigation-aborted third-party analytics/ad requests into informational telemetry.`
                  : ''
              }`.trim(),
        includeInExecutive: false,
      },
    ],
    customTables:
      bugs.length > 0
        ? [
            {
              id: 'tbl-bugs',
              title: 'Prioritized Bug Summary Ledger',
              columns: ['ID', 'Severity', 'Status', 'Category', 'Finding Title', 'Affected Page'],
              rows: bugs.slice(0, 30).map((b, idx) => [
                `BUG-${String(idx + 1).padStart(2, '0')}`,
                b.severity.toUpperCase(),
                b.status.toUpperCase(),
                b.category,
                b.title,
                b.pageUrl,
              ]),
            },
          ]
        : [],
    recommendations,
    conclusion,
    screenshotPlacement: 'inline',
    includeDetailedLogs: true,
    ...(coverageSummary ? { coverageSummary } : {}),
  };
}

async function loadEvidencePng(
  ownerId: string,
  scanId: string,
  ev: EvidenceRecord,
): Promise<{ buffer: Buffer; width: number; height: number } | null> {
  try {
    const scanDir = resolveSafeSubpath(EVIDENCE_BASE_DIR, ownerId, scanId);
    const filePath = resolveSafeSubpath(scanDir, ev.fileName);
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath);
    const resized = await sharp(raw)
      .resize({ width: 920, height: 1400, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 80, mozjpeg: true })
      .toBuffer({ resolveWithObject: true });
    return {
      buffer: resized.data,
      width: resized.info.width,
      height: resized.info.height,
    };
  } catch {
    return null;
  }
}

function severityColorHex(severity: string): string {
  switch (severity.toLowerCase()) {
    case 'critical':
      return '#DC2626';
    case 'high':
      return '#EA580C';
    case 'medium':
      return '#D97706';
    case 'low':
      return '#2563EB';
    default:
      return '#475569';
  }
}

function shortRouteLabel(urlStr: string): string {
  try {
    const u = new URL(urlStr);
    return `${u.pathname || '/'}${u.search}` || '/';
  } catch {
    return urlStr;
  }
}

function selectPrioritizedEvidence(
  evidenceList: EvidenceRecord[],
  bugs: BugFindingRecord[],
  results: TestResultRecord[],
  maxCount = 18,
): EvidenceRecord[] {
  const screenshots = evidenceList.filter((e) => e.type === 'screenshot');
  const priorityIds = new Set<string>();
  for (const b of bugs) {
    if (b.evidenceId) priorityIds.add(b.evidenceId);
  }
  for (const r of results) {
    if (r.evidenceId) priorityIds.add(r.evidenceId);
  }

  const prioritized: EvidenceRecord[] = [];
  const seenFileNames = new Set<string>();
  const seenHashes = new Set<string>();

  const tryPush = (ev: EvidenceRecord) => {
    if (prioritized.length >= maxCount) return;
    if (seenFileNames.has(ev.fileName)) return;
    if (ev.contentHash && seenHashes.has(ev.contentHash)) return;
    seenFileNames.add(ev.fileName);
    if (ev.contentHash) seenHashes.add(ev.contentHash);
    prioritized.push(ev);
  };

  for (const ev of screenshots) {
    if (priorityIds.has(ev.id)) tryPush(ev);
  }
  for (const ev of screenshots) {
    tryPush(ev);
  }
  return prioritized;
}

export async function generatePdfBuffer(params: {
  model: ReportDocumentModel;
  theme: ReportTheme;
  scan: ScanRunRecord;
  results: TestResultRecord[];
  bugs: BugFindingRecord[];
  evidenceList: EvidenceRecord[];
  ownerId: string;
  versionNumber: number;
}): Promise<Buffer> {
  const { theme, scan, results, bugs, evidenceList, ownerId, versionNumber } = params;
  const model = normalizeReportDocumentModel(params.model);
  const coverage = parseCrawlerSummaryFromScan(scan, model.coverageSummary);
  const palette = THEMES[theme] || THEMES['corporate-light'];
  const isDark = theme === 'executive-dark';

  const selectedEvidence = selectPrioritizedEvidence(evidenceList, bugs, results, 18);
  const loadedScreenshots = new Map<
    string,
    { buffer: Buffer; width: number; height: number; ev: EvidenceRecord }
  >();
  for (const ev of selectedEvidence) {
    const img = await loadEvidencePng(ownerId, scan.id, ev);
    if (img) {
      loadedScreenshots.set(ev.id, { ...img, ev });
    }
  }
  const embeddedScreenshotIds = new Set<string>();

  const assessment = resolveScanAssessment(scan, coverage);
  const testedCount = coverage?.testedPages.length ?? scan.pagesTested ?? 0;
  const discoveredCount = coverage?.pagesDiscoveredCount ?? scan.pagesDiscovered ?? 0;
  const websitePageCoveragePercent =
    coverage?.websitePageCoveragePercent !== undefined
      ? coverage.websitePageCoveragePercent
      : assessment.websiteCoverageAvailable
        ? (coverage?.coveragePercent ??
            (discoveredCount > 0
              ? Math.min(100, Math.round((testedCount / discoveredCount) * 100))
              : null))
        : null;
  const discoveryCompletionPercent =
    coverage?.discoveryCompletionPercent ??
    coverage?.crawlCompletionPercent ??
    (discoveredCount > 0
      ? Math.min(100, Math.round((testedCount / discoveredCount) * 100))
      : 0);
  const testCoveragePercent =
    coverage?.testCoveragePercent !== undefined
      ? coverage.testCoveragePercent
      : websitePageCoveragePercent;
  const functionalCoveragePercent = coverage?.functionalCoveragePercent ?? null;
  const accessibilityCoveragePercent = coverage?.accessibilityCoveragePercent ?? null;
  const passRatePercent =
    coverage?.passRatePercent ??
    (results.length > 0 ? Math.round((scan.passedCount / results.length) * 100) : 0);
  const crawlCompletionPercent = discoveryCompletionPercent;
  const remainingCount = coverage?.remainingCount ?? Math.max(0, discoveredCount - testedCount);
  const skippedUrlsList = coverage?.skippedPages ?? [];
  const authStatus =
    coverage?.authCoverage.authStatus ||
    (assessment.isBlocked
      ? 'unavailable'
      : coverage?.authCoverage.authDetected
        ? 'partially_tested'
        : 'not_detected');
  const authSummaryText =
    authStatus === 'unavailable'
      ? AUTH_DISCOVERY_UNAVAILABLE_MSG
      : `${authStatus.replace(/_/g, ' ').toUpperCase()} — ${coverage?.authCoverage.summary || 'Checked'}`;
  const reportDate = new Date().toISOString().slice(0, 10);

  return new Promise<Buffer>((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'A4',
      margins: { top: 64, bottom: 56, left: 48, right: 48 },
      bufferPages: true,
      info: {
        Title: model.title,
        Author: 'BUG HUNTER X',
        Subject: `Website QA Audit Report — ${scan.targetUrl}`,
      },
    });

    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const pageWidth = doc.page.width;
    const pageHeight = doc.page.height;
    const leftMargin = doc.page.margins.left;
    const topMargin = doc.page.margins.top;
    const safeBottom = pageHeight - 60;
    const contentWidth = pageWidth - doc.page.margins.left - doc.page.margins.right;

    const paintPageBg = () => {
      if (isDark) {
        doc.save();
        doc.rect(0, 0, pageWidth, pageHeight).fill(palette.pageBg);
        doc.restore();
      }
    };

    const isAtFreshPageTop = () => doc.y <= topMargin + 10;

    const safeAddPage = () => {
      if (!isAtFreshPageTop()) {
        doc.addPage();
        paintPageBg();
      }
    };

    const ensureSpace = (needed: number) => {
      if (doc.y + needed > safeBottom && !isAtFreshPageTop()) {
        doc.addPage();
        paintPageBg();
      }
    };

    const drawSectionHeading = (title: string, subtitle?: string) => {
      ensureSpace(subtitle ? 58 : 42);
      if (!isAtFreshPageTop()) {
        doc.moveDown(0.5);
      }
      const startY = doc.y;
      doc.rect(leftMargin, startY + 2, 4, 15).fill(palette.accent);
      doc
        .font('Helvetica-Bold')
        .fontSize(13.5)
        .fillColor(palette.headingColor)
        .text(title, leftMargin + 12, startY, { width: contentWidth - 12 });
      if (subtitle) {
        doc
          .font('Helvetica')
          .fontSize(9)
          .fillColor(palette.textMuted)
          .text(subtitle, leftMargin + 12, doc.y + 1, { width: contentWidth - 12 });
      }
      const ruleY = doc.y + 5;
      doc
        .moveTo(leftMargin, ruleY)
        .lineTo(leftMargin + contentWidth, ruleY)
        .lineWidth(0.75)
        .strokeColor(palette.border)
        .stroke();
      doc.y = ruleY + 10;
    };

    const drawWrappedTable = (opts: {
      headers: string[];
      rows: string[][];
      colWeights: number[];
      fontSize?: number;
    }) => {
      const { headers, rows, colWeights, fontSize = 8.5 } = opts;
      const colWidths = colWeights.map((w) => Math.floor(w * contentWidth));
      // Absorb rounding remainder into last column
      const widthSum = colWidths.reduce((a, b) => a + b, 0);
      if (colWidths.length > 0 && widthSum !== contentWidth) {
        colWidths[colWidths.length - 1] += contentWidth - widthSum;
      }

      const padX = 6;
      const padY = 6;

      const drawHeaderRow = () => {
        doc.font('Helvetica-Bold').fontSize(fontSize);
        let maxHeaderH = 22;
        headers.forEach((h, i) => {
          const textH = doc.heightOfString(h, { width: Math.max(20, colWidths[i] - padX * 2) });
          maxHeaderH = Math.max(maxHeaderH, textH + padY * 2);
        });
        ensureSpace(maxHeaderH + 24);
        const y = doc.y;
        doc.rect(leftMargin, y, contentWidth, maxHeaderH).fill(palette.headerBg);

        let curX = leftMargin;
        headers.forEach((h, i) => {
          doc
            .font('Helvetica-Bold')
            .fontSize(fontSize)
            .fillColor('#FFFFFF')
            .text(h, curX + padX, y + padY, {
              width: Math.max(20, colWidths[i] - padX * 2),
              align: 'left',
            });
          curX += colWidths[i];
        });
        doc.y = y + maxHeaderH;
      };

      drawHeaderRow();

      const safeRows =
        rows.length > 0
          ? rows
          : [headers.map((_, idx) => (idx === 0 ? 'No records recorded' : '—'))];

      safeRows.forEach((row, rowIdx) => {
        doc.font('Helvetica').fontSize(fontSize);
        let rowHeight = 20;
        const normalizedCells = headers.map((_, ci) => String(row[ci] ?? ''));
        normalizedCells.forEach((cellText, ci) => {
          const textH = doc.heightOfString(cellText, {
            width: Math.max(20, colWidths[ci] - padX * 2),
          });
          rowHeight = Math.max(rowHeight, textH + padY * 2);
        });

        // Cap extreme single cell heights cleanly so no row overflows an entire page
        rowHeight = Math.min(rowHeight, safeBottom - topMargin - 40);

        if (doc.y + rowHeight > safeBottom) {
          safeAddPage();
          drawHeaderRow();
        }

        const rowY = doc.y;
        const fillColor = rowIdx % 2 === 0 ? palette.pageBg : palette.cardBg;
        doc.rect(leftMargin, rowY, contentWidth, rowHeight).fill(fillColor);
        doc
          .moveTo(leftMargin, rowY + rowHeight)
          .lineTo(leftMargin + contentWidth, rowY + rowHeight)
          .lineWidth(0.5)
          .strokeColor(palette.border)
          .stroke();

        let curX = leftMargin;
        normalizedCells.forEach((cellText, ci) => {
          doc
            .font('Helvetica')
            .fontSize(fontSize)
            .fillColor(palette.textPrimary)
            .text(cellText, curX + padX, rowY + padY, {
              width: Math.max(20, colWidths[ci] - padX * 2),
              height: rowHeight - padY * 2 + 2,
              ellipsis: true,
            });
          curX += colWidths[ci];
        });

        doc.y = rowY + rowHeight;
      });

      doc.moveDown(0.6);
    };

    const drawEmbeddedScreenshot = (
      shot: { buffer: Buffer; width: number; height: number; ev: EvidenceRecord },
      maxWidthRatio = 0.88,
      maxHeightPx = 220,
    ) => {
      const targetW = Math.min(contentWidth * maxWidthRatio, shot.width);
      const naturalScaledH = (shot.height / Math.max(1, shot.width)) * targetW;
      let renderW = targetW;
      let renderH = naturalScaledH;
      if (renderH > maxHeightPx) {
        renderH = maxHeightPx;
        renderW = (shot.width / Math.max(1, shot.height)) * renderH;
      }

      const captionText = `${shot.ev.label} | ${shortRouteLabel(shot.ev.pageUrl)} | ${shot.ev.viewport}`;
      const stepText = shot.ev.interactionStep ? `Step: ${shot.ev.interactionStep}` : '';
      const totalNeeded = renderH + (stepText ? 44 : 28);
      ensureSpace(totalNeeded);

      const boxX = leftMargin;
      const boxY = doc.y;
      doc
        .roundedRect(boxX, boxY, renderW + 8, renderH + 8, 4)
        .fill(palette.cardBg)
        .strokeColor(palette.border)
        .lineWidth(0.75)
        .stroke();
      doc.image(shot.buffer, boxX + 4, boxY + 4, {
        width: renderW,
        height: renderH,
      });

      doc.y = boxY + renderH + 13;
      doc
        .font('Helvetica-Bold')
        .fontSize(8)
        .fillColor(palette.textMuted)
        .text(captionText, leftMargin, doc.y, { width: contentWidth });
      if (stepText) {
        doc
          .font('Helvetica')
          .fontSize(7.5)
          .fillColor(palette.textMuted)
          .text(stepText, leftMargin, doc.y + 1, { width: contentWidth });
      }
      doc.moveDown(0.5);
    };

    // =========================================================================
    // PAGE 1: CLEAN EXECUTIVE COVER PAGE
    // =========================================================================
    paintPageBg();
    doc.rect(0, 0, pageWidth, 10).fill(palette.accent);
    doc.rect(0, 10, pageWidth, 56).fill(palette.headerBg);
    doc
      .font('Helvetica-Bold')
      .fontSize(10.5)
      .fillColor('#93C5FD')
      .text('BUG HUNTER X  |  AUTONOMOUS QUALITY ENGINEERING REPORT', leftMargin, 30, {
        width: contentWidth,
        lineBreak: false,
      });

    doc.y = 96;
    doc
      .font('Helvetica-Bold')
      .fontSize(24)
      .fillColor(palette.headingColor)
      .text(model.title, leftMargin, doc.y, { width: contentWidth });
    if (model.subtitle) {
      doc.moveDown(0.35);
      doc
        .font('Helvetica')
        .fontSize(11.5)
        .fillColor(palette.textMuted)
        .text(model.subtitle, leftMargin, doc.y, { width: contentWidth });
    }

    doc.moveDown(1.1);
    const scoreBoxY = doc.y;
    doc
      .roundedRect(leftMargin, scoreBoxY, contentWidth, 112, 8)
      .fill(palette.cardBg)
      .strokeColor(palette.border)
      .lineWidth(1)
      .stroke();
    doc.rect(leftMargin, scoreBoxY, 6, 112).fill(palette.accent);

    const scoreColor = !assessment.qualityScoreAvailable
      ? '#D97706'
      : scan.qualityScore >= 85
        ? '#16A34A'
        : scan.qualityScore >= 60
          ? '#D97706'
          : '#DC2626';
    doc
      .font('Helvetica-Bold')
      .fontSize(9.5)
      .fillColor(palette.textMuted)
      .text(
        assessment.qualityScoreAvailable ? 'OVERALL QUALITY SCORE' : 'SCAN OUTCOME STATUS',
        leftMargin + 22,
        scoreBoxY + 18,
        { width: 175 },
      );
    if (assessment.qualityScoreAvailable) {
      doc
        .font('Helvetica-Bold')
        .fontSize(38)
        .fillColor(scoreColor)
        .text(`${scan.qualityScore}/100`, leftMargin + 22, scoreBoxY + 38, { width: 175 });
    } else {
      doc
        .font('Helvetica-Bold')
        .fontSize(15)
        .fillColor(scoreColor)
        .text('Score Unavailable', leftMargin + 22, scoreBoxY + 38, { width: 175 });
      doc
        .font('Helvetica')
        .fontSize(7.8)
        .fillColor(palette.textMuted)
        .text(
          assessment.qualityScoreReason || QUALITY_SCORE_UNAVAILABLE_MSG,
          leftMargin + 22,
          scoreBoxY + 60,
          { width: 175 },
        );
    }

    // Right metrics grid inside cover hero box
    const websiteShotsCount = Array.from(loadedScreenshots.values()).filter(
      (s) => !isDiagnosticEvidence(s.ev),
    ).length;
    const diagnosticShotsCount = Array.from(loadedScreenshots.values()).filter((s) =>
      isDiagnosticEvidence(s.ev),
    ).length;
    const rightColX = leftMargin + 215;
    const coverStats: Array<[string, string]> = [
      ['Scan Outcome', `${assessment.outcomeLabel} (${assessment.targetReachStatus})`],
      [
        'Page Coverage',
        websitePageCoveragePercent !== null
          ? `${testedCount} / ${discoveredCount} tested (${websitePageCoveragePercent}%)`
          : 'Unavailable — verification incomplete',
      ],
      [
        'Test Outcomes',
        `${scan.passedCount} pass · ${scan.failedCount} fail · ${scan.blockedCount} blocked · ${coverage?.diagnosticCount ?? 0} diagnostic`,
      ],
      [
        'Evidence Captures',
        `${websiteShotsCount} website · ${diagnosticShotsCount} diagnostic`,
      ],
    ];
    coverStats.forEach(([lbl, val], idx) => {
      const rowY = scoreBoxY + 16 + idx * 22;
      doc
        .font('Helvetica-Bold')
        .fontSize(8.5)
        .fillColor(palette.textMuted)
        .text(lbl, rightColX, rowY, { width: 120 });
      doc
        .font('Helvetica')
        .fontSize(8.8)
        .fillColor(palette.textPrimary)
        .text(val, rightColX + 125, rowY, { width: contentWidth - 345 });
    });

    doc.y = scoreBoxY + 136;
    drawSectionHeading('Audit Engagement Details');
    drawWrappedTable({
      headers: ['Audit Parameter', 'Recorded Value'],
      colWeights: [0.3, 0.7],
      fontSize: 9.5,
      rows: [
        ['Target Website URL', scan.targetUrl],
        ['Scan Outcome Status', `${assessment.outcomeLabel} (${assessment.targetReachStatus})`],
        ['Scan Profile & Mode', `${scan.scanName} (${scan.scanMode.toUpperCase()} exploratory audit)`],
        ['Crawl Limits & Workers', `Max ${coverage?.maxPagesConfigured ?? (scan.scanMode === 'deep' ? 50 : 8)} pages · Depth ${coverage?.maxDepthConfigured ?? scan.maxDepth} · ${coverage?.maxConcurrencyConfigured ?? 1} worker(s)`],
        ['Viewport Coverage', coverage?.viewportsTested.join(', ') || scan.viewport.toUpperCase()],
        ['Authentication Status', authSummaryText],
        ['Automation Engine', `${scan.browserVersion || 'Playwright Chromium'} (${scan.executionMode})`],
        ['Report Revision', `Version v${versionNumber}  |  Generated ${reportDate}`],
      ],
    });

    // =========================================================================
    // PAGE 2: EXECUTIVE SUMMARY & METHODOLOGY
    // =========================================================================
    safeAddPage();
    drawSectionHeading('Executive Summary');
    doc
      .font('Helvetica')
      .fontSize(10.5)
      .fillColor(palette.textPrimary)
      .text(model.executiveSummary, leftMargin, doc.y, {
        width: contentWidth,
        lineGap: 4,
      });
    doc.moveDown(0.8);

    // Compact KPI strip
    ensureSpace(64);
    const kpis = [
      { label: 'Discovered', val: String(discoveredCount) },
      {
        label: 'Page Coverage',
        val: websitePageCoveragePercent !== null ? `${websitePageCoveragePercent}%` : 'N/A',
      },
      { label: 'Pass Rate', val: results.length > 0 ? `${passRatePercent}%` : 'N/A' },
      { label: 'Failed', val: String(scan.failedCount) },
      { label: 'Blocked', val: String(scan.blockedCount) },
      { label: 'Diagnostic', val: String(coverage?.diagnosticCount ?? 0) },
    ];
    const kpiGap = 6;
    const kpiWidth = (contentWidth - kpiGap * (kpis.length - 1)) / kpis.length;
    const kpiTop = doc.y;
    kpis.forEach((k, idx) => {
      const kx = leftMargin + idx * (kpiWidth + kpiGap);
      doc
        .roundedRect(kx, kpiTop, kpiWidth, 48, 4)
        .fill(palette.cardBg)
        .strokeColor(palette.border)
        .lineWidth(0.75)
        .stroke();
      doc
        .font('Helvetica-Bold')
        .fontSize(14)
        .fillColor(palette.accent)
        .text(k.val, kx + 6, kpiTop + 8, { width: kpiWidth - 12, align: 'center' });
      doc
        .font('Helvetica')
        .fontSize(7.8)
        .fillColor(palette.textMuted)
        .text(k.label, kx + 4, kpiTop + 30, { width: kpiWidth - 8, align: 'center' });
    });
    doc.y = kpiTop + 62;

    drawSectionHeading('Scoring & Testing Methodology');
    doc
      .font('Helvetica')
      .fontSize(9.5)
      .fillColor(palette.textMuted)
      .text(model.methodologyNote, leftMargin, doc.y, {
        width: contentWidth,
        lineGap: 3.5,
      });
    doc.moveDown(0.5);

    for (const sec of model.sections) {
      drawSectionHeading(sec.heading);
      doc
        .font('Helvetica')
        .fontSize(10)
        .fillColor(palette.textPrimary)
        .text(sec.body, leftMargin, doc.y, {
          width: contentWidth,
          lineGap: 3.5,
        });
      doc.moveDown(0.4);
    }

    // =========================================================================
    // PAGE 3: COVERAGE DASHBOARD & EXPLORED PAGES
    // =========================================================================
    safeAddPage();
    drawSectionHeading(
      'Coverage Dashboard & Explored Pages',
      websitePageCoveragePercent !== null
        ? `${testedCount} tested (${websitePageCoveragePercent}% page coverage) · ${crawlCompletionPercent}% discovery completion · ${passRatePercent}% pass rate`
        : WEBSITE_COVERAGE_UNAVAILABLE_MSG,
    );

    if (coverage?.blockedDetails) {
      drawSectionHeading('Blocked Target Diagnostics');
      drawWrappedTable({
        headers: ['Diagnostic Field', 'Observed Detail'],
        colWeights: [0.28, 0.72],
        fontSize: 8.5,
        rows: [
          ['Reach Status', assessment.targetReachStatus],
          ['What Happened', coverage.blockedDetails.whatHappened],
          ['Affected URL', coverage.blockedDetails.url],
          ['Browser Displayed', coverage.blockedDetails.browserDisplayed],
          ['Detected Indicators', coverage.blockedDetails.indicators.join(' · ') || 'None'],
          ['What Could Not Be Tested', coverage.blockedDetails.couldNotTest.join(', ')],
          [
            'Human Intervention',
            coverage.blockedDetails.humanInterventionPossible
              ? 'Possible during live scan via manual verification and re-check'
              : 'Not available automatically for this restriction',
          ],
        ],
      });
    }

    if (coverage) {
      drawWrappedTable({
        headers: ['Coverage Metric', 'Observed Value', 'Coverage Metric', 'Observed Value'],
        colWeights: [0.28, 0.22, 0.28, 0.22],
        fontSize: 8.4,
        rows: [
          [
            'Discovery Completion %',
            `${discoveryCompletionPercent}%`,
            'Website Page Coverage %',
            websitePageCoveragePercent !== null ? `${websitePageCoveragePercent}%` : 'Unavailable',
          ],
          [
            'Test Coverage %',
            testCoveragePercent !== null ? `${testCoveragePercent}%` : 'Unavailable',
            'Functional Coverage %',
            functionalCoveragePercent !== null ? `${functionalCoveragePercent}%` : 'Unavailable',
          ],
          [
            'Accessibility Coverage %',
            accessibilityCoveragePercent !== null ? `${accessibilityCoveragePercent}%` : 'Unavailable',
            'Pages Discovered / Tested',
            `${discoveredCount} / ${testedCount}`,
          ],
          [
            'Interactions / Forms',
            `${coverage.interactionsTestedCount ?? coverage.pagesWithInteractions ?? 0} / ${coverage.formsTestedCount ?? 0}`,
            'Diagnostic / Infra Errors',
            `${coverage.diagnosticCount ?? 0} / ${coverage.infrastructureErrorCount ?? 0}`,
          ],
          [
            'Pages Remaining / Skipped',
            `${remainingCount} remaining · ${skippedUrlsList.length} skipped`,
            'Auth Coverage Status',
            authStatus === 'unavailable'
              ? 'UNAVAILABLE'
              : authStatus.replace(/_/g, ' ').toUpperCase(),
          ],
        ],
      });

      if (coverage.coverageLimitations && coverage.coverageLimitations.length > 0) {
        drawSectionHeading('Coverage Limitations & Audit Scope Disclosures');
        coverage.coverageLimitations.forEach((lim) => {
          ensureSpace(20);
          doc
            .font('Helvetica')
            .fontSize(9)
            .fillColor('#B45309')
            .text(`• ${lim}`, leftMargin, doc.y, { width: contentWidth, lineGap: 2 });
        });
        doc.moveDown(0.5);
      }
    }

    if (coverage && coverage.testedPages.length > 0) {
      drawSectionHeading('Explored Page Lifecycle Inventory');
      drawWrappedTable({
        headers: ['Explored Route / URL', 'Page Title', 'HTTP', 'Depth', 'Checks', 'Lifecycle State', 'A11y / Forms'],
        colWeights: [0.28, 0.24, 0.06, 0.06, 0.07, 0.17, 0.12],
        fontSize: 8.0,
        rows: coverage.testedPages.slice(0, 50).map((p) => [
          shortRouteLabel(p.url),
          p.title.slice(0, 60),
          String(p.status || 200),
          String(p.depth),
          String(p.checksRun),
          (p.state || (p.tested ? 'fully_tested' : 'discovered')).replace(/_/g, ' ').toUpperCase(),
          `${p.accessibilityTested ? 'A11y' : '—'} / ${p.formsTested ?? 0}f`,
        ]),
      });
    }

    if (skippedUrlsList.length > 0) {
      drawSectionHeading('Skipped Discovered URLs & Reasons');
      drawWrappedTable({
        headers: ['Skipped URL / Route', 'Skip Reason', 'Discovery Source'],
        colWeights: [0.46, 0.36, 0.18],
        fontSize: 8.0,
        rows: skippedUrlsList.slice(0, 30).map((s) => [
          shortRouteLabel(s.url),
          s.reason.replace(/_/g, ' '),
          s.source || 'crawler',
        ]),
      });
    }

    if (coverage && coverage.blockedPages.length > 0) {
      drawSectionHeading('Blocked or Unreachable Pages');
      drawWrappedTable({
        headers: ['URL', 'HTTP', 'Blocked / Error Reason'],
        colWeights: [0.42, 0.1, 0.48],
        fontSize: 8.2,
        rows: coverage.blockedPages.slice(0, 20).map((b) => [
          shortRouteLabel(b.url),
          b.status ? String(b.status) : '—',
          b.reason,
        ]),
      });
    }

    if (model.customTables && model.customTables.length > 0) {
      for (const tbl of model.customTables) {
        drawSectionHeading(tbl.title);
        const colCount = Math.max(1, tbl.columns.length);
        const equalWeights = Array.from({ length: colCount }, () => 1 / colCount);
        const weighted =
          colCount === 6
            ? [0.09, 0.11, 0.11, 0.12, 0.31, 0.26]
            : colCount === 5
              ? [0.12, 0.28, 0.14, 0.12, 0.34]
              : equalWeights;
        drawWrappedTable({
          headers: tbl.columns,
          rows: tbl.rows.slice(0, 30),
          colWeights: weighted,
          fontSize: 8.2,
        });
      }
    }

    // =========================================================================
    // DETAILED FINDINGS SECTION (CLEAN STRUCTURED BLOCKS, NO OVERLAP)
    // =========================================================================
    if (bugs.length > 0) {
      safeAddPage();
      drawSectionHeading(
        'Detailed Defect & Risk Findings',
        `${bugs.length} documented findings backed by targeted Playwright evidence`,
      );

      bugs.forEach((bug, idx) => {
        ensureSpace(155);
        const sevColor = severityColorHex(bug.severity);
        const badgeText = `BUG-${String(idx + 1).padStart(2, '0')}  |  ${bug.severity.toUpperCase()}  |  ${bug.status.toUpperCase()}  |  CONFIDENCE: ${(bug.confidenceLevel || 'high').toUpperCase()}`;

        const headerY = doc.y;
        doc
          .roundedRect(leftMargin, headerY, contentWidth, 20, 3)
          .fill(palette.cardBg)
          .strokeColor(sevColor)
          .lineWidth(0.9)
          .stroke();
        doc
          .font('Helvetica-Bold')
          .fontSize(8.2)
          .fillColor(sevColor)
          .text(badgeText, leftMargin + 8, headerY + 6, { width: contentWidth - 16 });
        doc.y = headerY + 25;

        doc
          .font('Helvetica-Bold')
          .fontSize(11.5)
          .fillColor(palette.headingColor)
          .text(bug.title, leftMargin, doc.y, { width: contentWidth });
        doc.moveDown(0.25);

        const drawMetaLine = (label: string, val: string) => {
          ensureSpace(22);
          const lineY = doc.y;
          doc
            .font('Helvetica-Bold')
            .fontSize(8.8)
            .fillColor(palette.textMuted)
            .text(`${label}:`, leftMargin, lineY, { width: 112 });
          const labelBottom = doc.y;
          doc
            .font('Helvetica')
            .fontSize(9)
            .fillColor(palette.textPrimary)
            .text(val, leftMargin + 115, lineY, { width: contentWidth - 115 });
          doc.y = Math.max(labelBottom, doc.y) + 2;
        };

        drawMetaLine('Affected Page', bug.pageUrl);
        drawMetaLine('Category', bug.category);
        if (bug.affectedElement) {
          drawMetaLine('Affected Element', bug.affectedElement);
        }
        drawMetaLine('Summary', bug.description);

        if (bug.reproductionSteps && bug.reproductionSteps.length > 0) {
          drawMetaLine(
            'Reproduction',
            bug.reproductionSteps.map((s, si) => `${si + 1}) ${s}`).join('   '),
          );
        }
        if (bug.expectedBehavior) {
          drawMetaLine('Expected', bug.expectedBehavior);
        }
        if (bug.actualBehavior) {
          drawMetaLine('Actual', bug.actualBehavior);
        }
        if (model.includeDetailedLogs && bug.browserLogs && bug.browserLogs.length > 0) {
          drawMetaLine('Browser Logs', bug.browserLogs.slice(0, 3).join(' | '));
        }
        drawMetaLine('Recommended Fix', bug.recommendation);
        doc.moveDown(0.25);

        if (
          model.screenshotPlacement === 'inline' &&
          bug.evidenceId &&
          loadedScreenshots.has(bug.evidenceId) &&
          !embeddedScreenshotIds.has(bug.evidenceId)
        ) {
          const shot = loadedScreenshots.get(bug.evidenceId)!;
          embeddedScreenshotIds.add(bug.evidenceId);
          drawEmbeddedScreenshot(shot, 0.84, 200);
        }

        doc
          .moveTo(leftMargin, doc.y)
          .lineTo(leftMargin + contentWidth, doc.y)
          .lineWidth(0.5)
          .strokeColor(palette.border)
          .stroke();
        doc.moveDown(0.65);
      });
    }

    // =========================================================================
    // TEST CASE EXECUTION LEDGER
    // =========================================================================
    safeAddPage();
    drawSectionHeading(
      'Test Case Execution Ledger',
      `Full ledger of ${results.length} executed QA assertions`,
    );

    drawWrappedTable({
      headers: ['ID', 'Test Case & Page', 'Category', 'Status', 'Severity', 'Verified Outcome'],
      colWeights: [0.09, 0.25, 0.11, 0.1, 0.11, 0.34],
      fontSize: 8,
      rows: results.map((r) => [
        r.testCode,
        r.name,
        r.category,
        r.status.toUpperCase(),
        r.severity.toUpperCase(),
        r.actualResult.slice(0, 260),
      ]),
    });

    // =========================================================================
    // NETWORK OBSERVATIONS, RECOMMENDATIONS & CONCLUSION
    // =========================================================================
    if (coverage?.networkObservations && coverage.networkObservations.length > 0) {
      drawSectionHeading(
        'Informational Network Telemetry (Filtered)',
        'Harmless navigation-aborted third-party analytics/ad beacons excluded from bug counts',
      );
      coverage.networkObservations.slice(0, 10).forEach((obs) => {
        ensureSpace(18);
        doc
          .font('Helvetica')
          .fontSize(8.5)
          .fillColor(palette.textMuted)
          .text(`• ${obs}`, leftMargin, doc.y, { width: contentWidth });
      });
      doc.moveDown(0.6);
    }

    drawSectionHeading('Prioritized Recommendations');
    model.recommendations.forEach((rec, i) => {
      ensureSpace(44);
      doc
        .font('Helvetica-Bold')
        .fontSize(10)
        .fillColor(palette.accent)
        .text(`${i + 1}. [${rec.priority.toUpperCase()}] ${rec.title}`, leftMargin, doc.y, {
          width: contentWidth,
        });
      doc
        .font('Helvetica')
        .fontSize(9.5)
        .fillColor(palette.textPrimary)
        .text(rec.detail, leftMargin + 12, doc.y + 2, {
          width: contentWidth - 12,
          lineGap: 2.5,
        });
      doc.moveDown(0.45);
    });

    drawSectionHeading('Final Assessment');
    doc
      .font('Helvetica')
      .fontSize(10.5)
      .fillColor(palette.textPrimary)
      .text(model.conclusion, leftMargin, doc.y, {
        width: contentWidth,
        lineGap: 3.5,
      });

    // =========================================================================
    // EVIDENCE APPENDIX (SEPARATED WEBSITE VS DIAGNOSTIC SCREENSHOTS)
    // =========================================================================
    const remainingEntries =
      model.screenshotPlacement === 'appendix'
        ? Array.from(loadedScreenshots.values())
        : Array.from(loadedScreenshots.entries())
            .filter(([id]) => !embeddedScreenshotIds.has(id))
            .map(([, s]) => s);
    const remainingWebsiteShots = remainingEntries.filter((s) => !isDiagnosticEvidence(s.ev));
    const remainingDiagnosticShots = remainingEntries.filter((s) => isDiagnosticEvidence(s.ev));

    if (remainingWebsiteShots.length > 0) {
      safeAddPage();
      drawSectionHeading(
        model.screenshotPlacement === 'appendix'
          ? 'Evidence Appendix: Captured Website Screenshots'
          : 'Captured Page & Interaction Evidence Gallery',
        `${remainingWebsiteShots.length} unique browser screenshots captured across explored website routes`,
      );
      for (const shot of remainingWebsiteShots) {
        drawEmbeddedScreenshot(shot, 0.80, 175);
      }
    }

    if (remainingDiagnosticShots.length > 0) {
      safeAddPage();
      drawSectionHeading(
        'Diagnostic / Verification Challenge Evidence',
        'Captured from challenge, access-denied, or error screens for troubleshooting only — NOT proof of website functionality',
      );
      for (const shot of remainingDiagnosticShots) {
        drawEmbeddedScreenshot(shot, 0.80, 175);
      }
    }

    // Running Header & Footer on content pages (Page 2+)
    // Temporarily zero top/bottom margins per switched page so PDFKit never triggers auto-pagination on footer text
    const range = doc.bufferedPageRange();
    for (let i = 1; i < range.count; i += 1) {
      doc.switchToPage(i);
      const savedTop = doc.page.margins.top;
      const savedBottom = doc.page.margins.bottom;
      doc.page.margins.top = 0;
      doc.page.margins.bottom = 0;

      doc
        .font('Helvetica-Bold')
        .fontSize(8)
        .fillColor(palette.textMuted)
        .text('BUG HUNTER X — Website QA Audit Report', leftMargin, 26, {
          width: contentWidth * 0.65,
          align: 'left',
          lineBreak: false,
        });
      doc
        .font('Helvetica')
        .fontSize(8)
        .fillColor(palette.textMuted)
        .text(`v${versionNumber}  |  ${reportDate}`, leftMargin + contentWidth * 0.65, 26, {
          width: contentWidth * 0.35,
          align: 'right',
          lineBreak: false,
        });
      doc
        .moveTo(leftMargin, 42)
        .lineTo(leftMargin + contentWidth, 42)
        .lineWidth(0.5)
        .strokeColor(palette.border)
        .stroke();

      doc
        .moveTo(leftMargin, pageHeight - 44)
        .lineTo(leftMargin + contentWidth, pageHeight - 44)
        .lineWidth(0.5)
        .strokeColor(palette.border)
        .stroke();
      doc
        .font('Helvetica')
        .fontSize(8)
        .fillColor(palette.textMuted)
        .text('Autonomous QA Evidence Package', leftMargin, pageHeight - 36, {
          width: contentWidth * 0.65,
          align: 'left',
          lineBreak: false,
        });
      doc
        .font('Helvetica')
        .fontSize(8)
        .fillColor(palette.textMuted)
        .text(`Page ${i + 1} of ${range.count}`, leftMargin + contentWidth * 0.65, pageHeight - 36, {
          width: contentWidth * 0.35,
          align: 'right',
          lineBreak: false,
        });

      doc.page.margins.top = savedTop;
      doc.page.margins.bottom = savedBottom;
    }

    doc.end();
  });
}

export async function generateDocxBuffer(params: {
  model: ReportDocumentModel;
  theme: ReportTheme;
  scan: ScanRunRecord;
  results: TestResultRecord[];
  bugs: BugFindingRecord[];
  evidenceList: EvidenceRecord[];
  ownerId: string;
  versionNumber: number;
}): Promise<Buffer> {
  const { theme, scan, results, bugs, evidenceList, ownerId, versionNumber } = params;
  const model = normalizeReportDocumentModel(params.model);
  const coverage = parseCrawlerSummaryFromScan(scan, model.coverageSummary);
  const palette = THEMES[theme] || THEMES['corporate-light'];

  const selectedEvidence = selectPrioritizedEvidence(evidenceList, bugs, results, 18);
  const loadedScreenshots = new Map<
    string,
    { buffer: Buffer; width: number; height: number; ev: EvidenceRecord }
  >();
  const embeddedScreenshotIds = new Set<string>();
  for (const ev of selectedEvidence) {
    const img = await loadEvidencePng(ownerId, scan.id, ev);
    if (img) loadedScreenshots.set(ev.id, { ...img, ev });
  }

  const assessment = resolveScanAssessment(scan, coverage);
  const testedCount = coverage?.testedPages.length ?? scan.pagesTested ?? 0;
  const discoveredCount = coverage?.pagesDiscoveredCount ?? scan.pagesDiscovered ?? 0;
  const websitePageCoveragePercent =
    coverage?.websitePageCoveragePercent !== undefined
      ? coverage.websitePageCoveragePercent
      : assessment.websiteCoverageAvailable
        ? (coverage?.coveragePercent ??
            (discoveredCount > 0
              ? Math.min(100, Math.round((testedCount / discoveredCount) * 100))
              : null))
        : null;
  const discoveryCompletionPercent =
    coverage?.discoveryCompletionPercent ??
    coverage?.crawlCompletionPercent ??
    (discoveredCount > 0
      ? Math.min(100, Math.round((testedCount / discoveredCount) * 100))
      : 0);
  const testCoveragePercent =
    coverage?.testCoveragePercent !== undefined
      ? coverage.testCoveragePercent
      : websitePageCoveragePercent;
  const functionalCoveragePercent = coverage?.functionalCoveragePercent ?? null;
  const accessibilityCoveragePercent = coverage?.accessibilityCoveragePercent ?? null;
  const passRatePercent =
    coverage?.passRatePercent ??
    (results.length > 0 ? Math.round((scan.passedCount / results.length) * 100) : 0);
  const remainingCount = coverage?.remainingCount ?? Math.max(0, discoveredCount - testedCount);
  const skippedUrlsList = coverage?.skippedPages ?? [];
  const authStatus =
    coverage?.authCoverage.authStatus ||
    (assessment.isBlocked
      ? 'unavailable'
      : coverage?.authCoverage.authDetected
        ? 'partially_tested'
        : 'not_detected');
  const authSummaryText =
    authStatus === 'unavailable'
      ? AUTH_DISCOVERY_UNAVAILABLE_MSG
      : `${authStatus.replace(/_/g, ' ').toUpperCase()} — ${coverage?.authCoverage.summary || 'Checked'}`;

  const makeTable = (headers: string[], rows: string[][]): Table => {
    const safeHeaders = headers.length > 0 ? headers.map((h) => String(h ?? '')) : ['Item'];
    const safeRows =
      rows.length > 0
        ? rows.map((r) => safeHeaders.map((_, idx) => String(r[idx] ?? '')))
        : [safeHeaders.map((_, idx) => (idx === 0 ? 'No records recorded' : '—'))];
    const borderCfg = { style: BorderStyle.SINGLE, size: 1, color: 'CBD5E1' };
    return new Table({
      width: { size: 100, type: WidthType.PERCENTAGE },
      rows: [
        new TableRow({
          tableHeader: true,
          cantSplit: true,
          children: safeHeaders.map(
            (h) =>
              new TableCell({
                shading: { type: ShadingType.SOLID, color: palette.docxDark },
                borders: { top: borderCfg, bottom: borderCfg, left: borderCfg, right: borderCfg },
                children: [
                  new Paragraph({
                    children: [new TextRun({ text: h, bold: true, color: 'FFFFFF', size: 18 })],
                  }),
                ],
              }),
          ),
        }),
        ...safeRows.map(
          (r, rowIdx) =>
            new TableRow({
              cantSplit: true,
              children: r.map(
                (cell) =>
                  new TableCell({
                    shading:
                      rowIdx % 2 === 1
                        ? { type: ShadingType.SOLID, color: 'F8FAFC' }
                        : undefined,
                    borders: { top: borderCfg, bottom: borderCfg, left: borderCfg, right: borderCfg },
                    children: [new Paragraph({ children: [new TextRun({ text: cell, size: 18 })] })],
                  }),
              ),
            }),
        ),
      ],
    });
  };

  const makeFittedImageParagraphs = (
    shot: { buffer: Buffer; width: number; height: number; ev: EvidenceRecord },
    maxW = 480,
    maxH = 260,
  ): Paragraph[] => {
    let w = Math.min(maxW, shot.width);
    let h = Math.round((shot.height / Math.max(1, shot.width)) * w);
    if (h > maxH) {
      h = maxH;
      w = Math.round((shot.width / Math.max(1, shot.height)) * h);
    }
    return [
      new Paragraph({
        alignment: AlignmentType.LEFT,
        children: [
          new ImageRun({
            type: 'jpg',
            data: shot.buffer,
            transformation: { width: Math.max(120, w), height: Math.max(80, h) },
          }),
        ],
        spacing: { after: 60 },
      }),
      new Paragraph({
        children: [
          new TextRun({
            text: `Evidence: ${shot.ev.label} | ${shortRouteLabel(shot.ev.pageUrl)} (${shot.ev.viewport})`,
            italics: true,
            size: 17,
            color: '64748B',
          }),
        ],
        spacing: { after: 160 },
      }),
    ];
  };

  const children: Array<Paragraph | Table> = [
    new Paragraph({
      children: [
        new TextRun({
          text: 'BUG HUNTER X — AUTONOMOUS WEBSITE QA REPORT',
          bold: true,
          color: palette.docxAccent,
          size: 21,
        }),
      ],
      spacing: { after: 200 },
    }),
    new Paragraph({
      heading: HeadingLevel.TITLE,
      children: [new TextRun({ text: model.title, bold: true, size: 42, color: palette.docxDark })],
      spacing: { after: 120 },
    }),
    ...(model.subtitle
      ? [
          new Paragraph({
            children: [new TextRun({ text: model.subtitle, size: 22, color: '475569' })],
            spacing: { after: 260 },
          }),
        ]
      : []),
    makeTable(
      ['Audit Parameter', 'Recorded Value'],
      [
        ['Target Website URL', scan.targetUrl],
        ['Scan Outcome Status', `${assessment.outcomeLabel} (${assessment.targetReachStatus})`],
        ['Scan Mode & Viewport', `${scan.scanMode.toUpperCase()} / ${coverage?.viewportsTested.join(', ') || scan.viewport.toUpperCase()}`],
        [
          'Website Page Coverage',
          websitePageCoveragePercent !== null
            ? `${testedCount} tested / ${discoveredCount} discovered (${websitePageCoveragePercent}% coverage · ${remainingCount} remaining · ${skippedUrlsList.length} skipped)`
            : WEBSITE_COVERAGE_UNAVAILABLE_MSG,
        ],
        [
          'Quality Score',
          assessment.qualityScoreAvailable
            ? `${scan.qualityScore}/100 (${passRatePercent}% assertion pass rate)`
            : (assessment.qualityScoreReason || QUALITY_SCORE_UNAVAILABLE_MSG),
        ],
        ['Test Outcomes', `${scan.passedCount} Passed · ${scan.failedCount} Failed · ${scan.blockedCount} Blocked · ${coverage?.diagnosticCount ?? 0} Diagnostic`],
        ['Authentication Status', authSummaryText],
        ['Bug Severity Mix', `${scan.criticalCount} Critical · ${scan.highCount} High · ${scan.mediumCount} Medium · ${scan.lowCount} Low`],
        ['Browser Engine', `${scan.browserVersion || 'Playwright Chromium'} (${scan.executionMode})`],
        ['Report Revision', `Version v${versionNumber}`],
      ],
    ),
    new Paragraph({ children: [new PageBreak()] }),

    new Paragraph({
      heading: HeadingLevel.HEADING_1,
      children: [new TextRun({ text: 'Executive Summary', bold: true, color: palette.docxDark })],
      spacing: { before: 100, after: 120 },
    }),
    new Paragraph({
      children: [new TextRun({ text: model.executiveSummary, size: 21 })],
      spacing: { after: 200 },
    }),
    new Paragraph({
      heading: HeadingLevel.HEADING_2,
      children: [new TextRun({ text: 'Scoring & Testing Methodology', bold: true, color: palette.docxAccent })],
      spacing: { before: 100, after: 100 },
    }),
    new Paragraph({
      children: [new TextRun({ text: model.methodologyNote, size: 20, color: '475569' })],
      spacing: { after: 200 },
    }),
  ];

  for (const sec of model.sections) {
    children.push(
      new Paragraph({
        heading: HeadingLevel.HEADING_2,
        children: [new TextRun({ text: sec.heading, bold: true, color: palette.docxDark })],
        spacing: { before: 160, after: 90 },
      }),
      new Paragraph({
        children: [new TextRun({ text: sec.body, size: 20 })],
        spacing: { after: 140 },
      }),
    );
  }

  if (coverage?.blockedDetails) {
    children.push(
      new Paragraph({
        heading: HeadingLevel.HEADING_1,
        children: [new TextRun({ text: 'Blocked Target Diagnostics', bold: true, color: 'B45309' })],
        spacing: { before: 200, after: 120 },
      }),
      makeTable(
        ['Diagnostic Field', 'Observed Detail'],
        [
          ['Reach Status', assessment.targetReachStatus],
          ['What Happened', coverage.blockedDetails.whatHappened],
          ['Affected URL', coverage.blockedDetails.url],
          ['Browser Displayed', coverage.blockedDetails.browserDisplayed],
          ['Detected Indicators', coverage.blockedDetails.indicators.join(' · ') || 'None'],
          ['What Could Not Be Tested', coverage.blockedDetails.couldNotTest.join(', ')],
          [
            'Human Intervention',
            coverage.blockedDetails.humanInterventionPossible
              ? 'Possible during live scan via manual verification and re-check'
              : 'Not available automatically for this restriction',
          ],
        ],
      ),
    );
  }

  if (coverage) {
    children.push(
      new Paragraph({
        heading: HeadingLevel.HEADING_1,
        children: [new TextRun({ text: 'Coverage Dashboard & Limitations', bold: true, color: palette.docxDark })],
        spacing: { before: 200, after: 120 },
      }),
      makeTable(
        ['Coverage Dimension', 'Observed Metric', 'Coverage Dimension', 'Observed Metric'],
        [
          ['Discovery Completion %', `${discoveryCompletionPercent}%`, 'Website Page Coverage %', websitePageCoveragePercent !== null ? `${websitePageCoveragePercent}%` : 'Unavailable'],
          ['Test Coverage %', testCoveragePercent !== null ? `${testCoveragePercent}%` : 'Unavailable', 'Functional Coverage %', functionalCoveragePercent !== null ? `${functionalCoveragePercent}%` : 'Unavailable'],
          ['Accessibility Coverage %', accessibilityCoveragePercent !== null ? `${accessibilityCoveragePercent}%` : 'Unavailable', 'Pages Discovered / Tested', `${discoveredCount} / ${testedCount}`],
          ['Interactions / Forms', `${coverage.interactionsTestedCount ?? coverage.pagesWithInteractions ?? 0} / ${coverage.formsTestedCount ?? 0}`, 'Diagnostic / Infra Errors', `${coverage.diagnosticCount ?? 0} / ${coverage.infrastructureErrorCount ?? 0}`],
          ['Remaining Unvisited', String(remainingCount), 'Skipped URLs Logged', String(skippedUrlsList.length)],
        ],
      ),
    );
    if (coverage.coverageLimitations && coverage.coverageLimitations.length > 0) {
      children.push(
        new Paragraph({
          heading: HeadingLevel.HEADING_2,
          children: [new TextRun({ text: 'Coverage Limitations', bold: true, color: 'B45309' })],
          spacing: { before: 140, after: 80 },
        }),
        ...coverage.coverageLimitations.map(
          (lim) =>
            new Paragraph({
              children: [new TextRun({ text: `• ${lim}`, size: 19, color: '92400E' })],
              spacing: { after: 60 },
            }),
        ),
      );
    }
  }

  if (coverage && coverage.testedPages.length > 0) {
    children.push(
      new Paragraph({
        heading: HeadingLevel.HEADING_1,
        children: [new TextRun({ text: 'Explored & Tested Pages', bold: true, color: palette.docxDark })],
        spacing: { before: 200, after: 120 },
      }),
      makeTable(
        ['Route', 'Page Title', 'HTTP', 'Depth', 'Checks', 'Lifecycle State', 'A11y / Forms'],
        coverage.testedPages.slice(0, 50).map((p) => [
          shortRouteLabel(p.url),
          p.title.slice(0, 65),
          String(p.status || 200),
          String(p.depth),
          String(p.checksRun),
          (p.state || (p.tested ? 'fully_tested' : 'discovered')).replace(/_/g, ' ').toUpperCase(),
          `${p.accessibilityTested ? 'A11y' : '—'} / ${p.formsTested ?? 0}f`,
        ]),
      ),
    );
  }

  if (skippedUrlsList.length > 0) {
    children.push(
      new Paragraph({
        heading: HeadingLevel.HEADING_2,
        children: [new TextRun({ text: 'Skipped Discovered URLs & Reasons', bold: true, color: palette.docxAccent })],
        spacing: { before: 160, after: 100 },
      }),
      makeTable(
        ['Skipped Route / URL', 'Skip Reason', 'Discovery Source'],
        skippedUrlsList.slice(0, 30).map((s) => [
          shortRouteLabel(s.url),
          s.reason.replace(/_/g, ' '),
          s.source || 'crawler',
        ]),
      ),
    );
  }

  if (model.customTables) {
    for (const tbl of model.customTables) {
      children.push(
        new Paragraph({
          heading: HeadingLevel.HEADING_2,
          children: [new TextRun({ text: tbl.title, bold: true, color: palette.docxAccent })],
          spacing: { before: 200, after: 100 },
        }),
        makeTable(tbl.columns, tbl.rows),
      );
    }
  }

  if (bugs.length > 0) {
    children.push(
      new Paragraph({
        heading: HeadingLevel.HEADING_1,
        children: [new TextRun({ text: 'Detailed Defect & Risk Findings', bold: true, color: palette.docxDark })],
        spacing: { before: 220, after: 120 },
      }),
    );
    bugs.forEach((b, idx) => {
      children.push(
        new Paragraph({
          children: [
            new TextRun({
              text: `BUG-${String(idx + 1).padStart(2, '0')} [${b.severity.toUpperCase()} · ${b.status.toUpperCase()} · ${(b.confidenceLevel || 'high').toUpperCase()}] `,
              bold: true,
              color: b.severity === 'critical' || b.severity === 'high' ? 'DC2626' : palette.docxAccent,
              size: 21,
            }),
            new TextRun({ text: b.title, bold: true, size: 21, color: palette.docxDark }),
          ],
          spacing: { before: 140, after: 60 },
        }),
        new Paragraph({
          children: [
            new TextRun({
              text: `Page: ${b.pageUrl} | Category: ${b.category}${b.affectedElement ? ` | Element: ${b.affectedElement}` : ''}`,
              size: 18,
              color: '64748B',
            }),
          ],
        }),
        new Paragraph({
          children: [new TextRun({ text: b.description, size: 20 })],
          spacing: { after: 60 },
        }),
      );
      if (b.reproductionSteps && b.reproductionSteps.length > 0) {
        children.push(
          new Paragraph({
            children: [
              new TextRun({ text: 'Reproduction Steps: ', bold: true, size: 19 }),
              new TextRun({
                text: b.reproductionSteps.map((s, si) => `${si + 1}) ${s}`).join('  '),
                size: 19,
              }),
            ],
          }),
        );
      }
      if (b.expectedBehavior || b.actualBehavior) {
        children.push(
          new Paragraph({
            children: [
              new TextRun({ text: 'Expected vs Actual: ', bold: true, size: 19 }),
              new TextRun({
                text: `Expected: ${b.expectedBehavior || 'Clean behavior'} | Actual: ${b.actualBehavior || b.description}`,
                size: 19,
              }),
            ],
          }),
        );
      }
      children.push(
        new Paragraph({
          children: [
            new TextRun({ text: 'Recommended Fix: ', bold: true, size: 19, color: palette.docxAccent }),
            new TextRun({ text: b.recommendation, size: 19 }),
          ],
          spacing: { after: 120 },
        }),
      );
      if (
        model.screenshotPlacement === 'inline' &&
        b.evidenceId &&
        loadedScreenshots.has(b.evidenceId) &&
        !embeddedScreenshotIds.has(b.evidenceId)
      ) {
        const shot = loadedScreenshots.get(b.evidenceId)!;
        embeddedScreenshotIds.add(b.evidenceId);
        children.push(...makeFittedImageParagraphs(shot, 470, 230));
      }
    });
  }

  children.push(
    new Paragraph({
      heading: HeadingLevel.HEADING_1,
      children: [new TextRun({ text: 'Detailed Test Case Execution Ledger', bold: true, color: palette.docxDark })],
      spacing: { before: 220, after: 120 },
    }),
    makeTable(
      ['ID', 'Test Case', 'Category', 'Status', 'Severity', 'Observed Outcome'],
      results.map((r) => [
        r.testCode,
        r.name,
        r.category,
        r.status.toUpperCase(),
        r.severity.toUpperCase(),
        r.actualResult.slice(0, 240),
      ]),
    ),
  );

  children.push(
    new Paragraph({
      heading: HeadingLevel.HEADING_1,
      children: [new TextRun({ text: 'Prioritized Recommendations', bold: true, color: palette.docxDark })],
      spacing: { before: 220, after: 120 },
    }),
  );
  model.recommendations.forEach((rec, idx) => {
    children.push(
      new Paragraph({
        children: [
          new TextRun({ text: `${idx + 1}. [${rec.priority}] ${rec.title}: `, bold: true, size: 20 }),
          new TextRun({ text: rec.detail, size: 20 }),
        ],
        spacing: { after: 90 },
      }),
    );
  });

  children.push(
    new Paragraph({
      heading: HeadingLevel.HEADING_1,
      children: [new TextRun({ text: 'Final Assessment', bold: true, color: palette.docxDark })],
      spacing: { before: 220, after: 100 },
    }),
    new Paragraph({
      children: [new TextRun({ text: model.conclusion, size: 21 })],
      spacing: { after: 180 },
    }),
  );

  const docxRemainingAll =
    model.screenshotPlacement === 'appendix'
      ? Array.from(loadedScreenshots.values())
      : Array.from(loadedScreenshots.entries())
          .filter(([id]) => !embeddedScreenshotIds.has(id))
          .map(([, shot]) => shot);
  const docxRemainingWebsite = docxRemainingAll.filter((s) => !isDiagnosticEvidence(s.ev));
  const docxRemainingDiagnostic = docxRemainingAll.filter((s) => isDiagnosticEvidence(s.ev));

  if (docxRemainingWebsite.length > 0) {
    children.push(
      new Paragraph({ children: [new PageBreak()] }),
      new Paragraph({
        heading: HeadingLevel.HEADING_1,
        children: [
          new TextRun({
            text:
              model.screenshotPlacement === 'appendix'
                ? 'Appendix: Playwright Website Screenshots'
                : 'Captured Page & Interaction Evidence Gallery',
            bold: true,
            color: palette.docxDark,
          }),
        ],
        spacing: { after: 140 },
      }),
    );
    for (const shot of docxRemainingWebsite) {
      children.push(...makeFittedImageParagraphs(shot, 480, 240));
    }
  }

  if (docxRemainingDiagnostic.length > 0) {
    children.push(
      new Paragraph({ children: [new PageBreak()] }),
      new Paragraph({
        heading: HeadingLevel.HEADING_1,
        children: [
          new TextRun({
            text: 'Diagnostic / Verification Challenge Evidence (Not Proof of Website Functionality)',
            bold: true,
            color: 'B45309',
          }),
        ],
        spacing: { after: 140 },
      }),
    );
    for (const shot of docxRemainingDiagnostic) {
      children.push(...makeFittedImageParagraphs(shot, 480, 240));
    }
  }

  const doc = new Document({
    sections: [{ children }],
  });
  return Packer.toBuffer(doc);
}

export async function persistRenderedReportFiles(params: {
  ownerId: string;
  reportId: string;
  versionNumber: number;
  model: ReportDocumentModel;
  theme: ReportTheme;
  scan: ScanRunRecord;
  results: TestResultRecord[];
  bugs: BugFindingRecord[];
  evidenceList: EvidenceRecord[];
}): Promise<{ pdfPath: string; docxPath: string }> {
  const reportDir = resolveSafeSubpath(REPORTS_BASE_DIR, params.ownerId, params.reportId);
  fs.mkdirSync(reportDir, { recursive: true });

  const normalizedModel = normalizeReportDocumentModel(params.model);
  const [pdfBuffer, docxBuffer] = await Promise.all([
    generatePdfBuffer({ ...params, model: normalizedModel }),
    generateDocxBuffer({ ...params, model: normalizedModel }),
  ]);

  const pdfPath = resolveSafeSubpath(reportDir, `v${params.versionNumber}.pdf`);
  const docxPath = resolveSafeSubpath(reportDir, `v${params.versionNumber}.docx`);
  fs.writeFileSync(pdfPath, pdfBuffer);
  fs.writeFileSync(docxPath, docxBuffer);

  console.info('[Report Generator] Persisted PDF and DOCX artifacts', {
    reportId: params.reportId,
    versionNumber: params.versionNumber,
    pdfBytes: pdfBuffer.length,
    docxBytes: docxBuffer.length,
    screenshotCount: params.evidenceList.filter((e) => e.type === 'screenshot').length,
  });

  return { pdfPath, docxPath };
}
