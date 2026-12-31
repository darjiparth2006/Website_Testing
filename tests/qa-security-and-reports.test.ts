import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import {
  getRoutePatternKey,
  normalizeCrawlUrl,
  scoreUrlPriority,
} from '../server/crawler.ts';
import { classifyNetworkFailure } from '../server/interactionTester.ts';
import { getEngineStatus } from '../server/playwrightEngine.ts';
import {
  buildInitialReportModel,
  generateDocxBuffer,
  generatePdfBuffer,
} from '../server/reportGenerator.ts';
import {
  BASE_DATA_DIR,
  EVIDENCE_BASE_DIR,
  isPublicIpAddress,
  resolveSafeSubpath,
  validateAndResolveTargetUrl,
} from '../server/security.ts';
import {
  assertNoNestedArrays,
  deserializeReportDocumentModel,
  sanitizeForFirestore,
  serializeReportDocumentModel,
} from '../src/lib/reportSerialization.ts';
import type {
  BugFindingRecord,
  CrawlerCoverageSummary,
  EvidenceRecord,
  ScanRunRecord,
  TestResultRecord,
} from '../src/types/qa.ts';

async function runTests() {
  // 1. SSRF & Private IP Blocking
  assert.equal(isPublicIpAddress('127.0.0.1'), false);
  assert.equal(isPublicIpAddress('10.0.0.5'), false);
  assert.equal(isPublicIpAddress('172.16.0.1'), false);
  assert.equal(isPublicIpAddress('192.168.1.10'), false);
  assert.equal(isPublicIpAddress('169.254.169.254'), false);
  assert.equal(isPublicIpAddress('::1'), false);
  assert.equal(isPublicIpAddress('::ffff:127.0.0.1'), false);
  assert.equal(isPublicIpAddress('8.8.8.8'), true);

  for (const dangerousUrl of [
    'http://localhost:3000',
    'http://127.0.0.1:8080',
    'http://169.254.169.254/latest/meta-data/',
    'http://10.0.0.1/admin',
    'http://192.168.1.1/',
    'ftp://example.com',
    'https://user:pass@example.com',
  ]) {
    await assert.rejects(() => validateAndResolveTargetUrl(dangerousUrl));
  }

  // 2. Path Traversal Confinement
  assert.throws(() => resolveSafeSubpath(BASE_DATA_DIR, '..', 'etc', 'passwd'));
  assert.throws(() => resolveSafeSubpath(BASE_DATA_DIR, 'user/evil', 'file.png'));

  // 3. Crawler URL Canonicalization, Route Pattern Deduplication & Priority Scoring
  const origin = 'https://www.example.com';
  assert.equal(
    normalizeCrawlUrl('/en/genres?utm_source=x&page=2#top', origin, origin),
    'https://www.example.com/en/genres?page=2',
  );
  assert.equal(normalizeCrawlUrl('https://evil.com/phish', origin, origin), null);
  assert.equal(normalizeCrawlUrl('/logout', origin, origin), null);
  assert.equal(normalizeCrawlUrl('mailto:test@example.com', origin, origin), null);
  assert.equal(normalizeCrawlUrl('/assets/logo.png', origin, origin), null);
  assert.equal(
    normalizeCrawlUrl('/search?b=2&a=1&fbclid=123', origin, origin),
    'https://www.example.com/search?a=1&b=2',
  );

  assert.equal(
    getRoutePatternKey('https://www.example.com/en/fantasy/tower-of-god/list'),
    '/en/fantasy/tower-of-god/:item',
  );
  assert.ok(
    scoreUrlPriority('https://www.example.com/login', 'nav') >
      scoreUrlPriority('https://www.example.com/archive?page=4', 'pagination'),
  );

  // 4. Network Error Classifier (filters harmless aborted 3rd-party trackers, keeps functional errors)
  const trackerAbort = classifyNetworkFailure({
    url: 'https://www.google-analytics.com/g/collect?v=2',
    targetOrigin: origin,
    errorText: 'net::ERR_ABORTED',
    resourceType: 'ping',
  });
  assert.equal(trackerAbort.isActionableBug, false);

  const sameOrigin500 = classifyNetworkFailure({
    url: 'https://www.example.com/api/search',
    targetOrigin: origin,
    status: 500,
    resourceType: 'fetch',
  });
  assert.equal(sameOrigin500.isActionableBug, true);
  assert.equal(sameOrigin500.severity, 'critical');

  // 5. Firestore Serialization & Nested Array Guard
  assert.throws(
    () =>
      assertNoNestedArrays({
        documentModel: {
          customTables: [{ rows: [['HIGH', 'Bug 1']] }],
        },
      }),
    /Nested arrays are not supported/,
  );

  assert.throws(
    () =>
      sanitizeForFirestore({
        badField: [['nested']],
      }),
    /nested array/i,
  );

  // 6. Real PDF & DOCX Generation with coverageSummary, structured bugs & embedded PNG screenshots
  const testOwnerId = 'user_test_1';
  const testScanId = `scan_test_${Date.now()}`;
  const evidenceDir = resolveSafeSubpath(EVIDENCE_BASE_DIR, testOwnerId, testScanId);
  fs.mkdirSync(evidenceDir, { recursive: true });

  try {
    const crawlerSummary: CrawlerCoverageSummary = {
      discoveredUrls: [
        'https://www.webtoons.com/en/',
        'https://www.webtoons.com/en/genres',
        'https://www.webtoons.com/en/originals',
        'https://www.webtoons.com/en/search',
      ],
      testedPages: [
        {
          url: 'https://www.webtoons.com/en/',
          title: 'WEBTOON — Read Comics Online',
          status: 200,
          depth: 0,
          tested: true,
          checksRun: 6,
        },
        {
          url: 'https://www.webtoons.com/en/genres',
          title: 'Genres — WEBTOON',
          status: 200,
          depth: 1,
          tested: true,
          checksRun: 4,
        },
        {
          url: 'https://www.webtoons.com/en/originals',
          title: 'Originals — WEBTOON',
          status: 200,
          depth: 1,
          tested: true,
          checksRun: 4,
        },
      ],
      blockedPages: [],
      interactionCategories: ['navigation', 'buttons', 'search', 'auth', 'accessibility', 'responsive'],
      viewportsTested: ['desktop (1440x900)', 'tablet (768x1024)', 'mobile (390x844)'],
      authCoverage: {
        authDetected: true,
        authSurfaceUrls: ['https://www.webtoons.com/en/member/login'],
        credentialsSupplied: false,
        checksExecuted: ['Checked login form rendering and empty validation'],
        summary:
          'Authentication entry detected. Authentication requires authorized test credentials.',
      },
      networkObservations: [
        'Navigation-aborted ping request to https://www.google-analytics.com/g/collect (net::ERR_ABORTED)',
      ],
    };

    const sampleScan: ScanRunRecord = {
      id: testScanId,
      ownerId: testOwnerId,
      projectId: 'proj_test_1',
      scanName: 'Verification Audit',
      targetUrl: 'https://www.webtoons.com/en/',
      scanMode: 'deep',
      viewport: 'all',
      maxDepth: 3,
      authorizedConfirmed: true,
      status: 'completed',
      progressPercent: 100,
      pagesDiscovered: 4,
      pagesTested: 3,
      crawlerSummaryJson: JSON.stringify(crawlerSummary),
      passedCount: 8,
      failedCount: 6,
      blockedCount: 0,
      skippedCount: 0,
      qualityScore: 52,
      criticalCount: 1,
      highCount: 3,
      mediumCount: 2,
      lowCount: 0,
      infoCount: 0,
      executionMode: 'local-playwright',
      browserVersion: 'Chromium',
    };

    const evidenceList: EvidenceRecord[] = [];
    for (let i = 1; i <= 4; i += 1) {
      const fileName = `shot_${i}.png`;
      const pngBuf = await sharp({
        create: {
          width: 320,
          height: 180,
          channels: 4,
          background: { r: 20 * i, g: 40, b: 140, alpha: 1 },
        },
      })
        .png()
        .toBuffer();
      fs.writeFileSync(path.join(evidenceDir, fileName), pngBuf);
      evidenceList.push({
        id: `ev_${i}`,
        ownerId: testOwnerId,
        scanRunId: testScanId,
        type: 'screenshot',
        evidenceCategory: i === 1 ? 'initial' : 'failure',
        interactionStep: `Step ${i}`,
        label: `Viewport Screenshot ${i}`,
        pageUrl:
          i === 2
            ? 'https://www.webtoons.com/en/genres'
            : 'https://www.webtoons.com/en/',
        viewport: i === 4 ? '390x844' : '1440x900',
        fileName,
        mimeType: 'image/png',
        width: 320,
        height: 180,
      });
    }

    const sampleResults: TestResultRecord[] = Array.from({ length: 14 }, (_, idx) => {
      const failed = idx >= 8;
      return {
        id: `tr_${idx + 1}`,
        ownerId: testOwnerId,
        scanRunId: testScanId,
        testCaseId: `tc_${idx + 1}`,
        testCode: `QA-${String(idx + 1).padStart(3, '0')}`,
        name: `Check #${idx + 1}`,
        description: 'Verify web page element behavior.',
        category: failed ? 'accessibility' : 'navigation',
        steps: ['Navigate to target', 'Inspect element'],
        expectedResult: 'Check passes cleanly',
        actualResult: failed ? 'Detected issue during check' : 'Passed cleanly',
        status: failed ? 'failed' : 'passed',
        severity: failed ? (idx === 8 ? 'critical' : idx < 12 ? 'high' : 'medium') : 'informational',
        evidenceId: idx < 2 ? evidenceList[idx].id : undefined,
        consoleLogs: [],
        networkErrors: [],
        suggestedResolution: failed ? 'Fix reported defect.' : 'None',
        durationMs: 120 + idx * 10,
        viewport: '1440x900',
      };
    });

    const sampleBugs: BugFindingRecord[] = sampleResults
      .filter((r) => r.status === 'failed')
      .map((r, i) => ({
        id: `bug_${i + 1}`,
        ownerId: testOwnerId,
        scanRunId: testScanId,
        testResultId: r.id,
        title: `Bug Finding #${i + 1}: ${r.name}`,
        description: r.actualResult,
        severity: r.severity,
        status: 'confirmed',
        category: r.category,
        pageUrl:
          i === 0
            ? 'https://www.webtoons.com/en/genres'
            : 'https://www.webtoons.com/en/',
        affectedElement: '#main-nav > button:nth-of-type(1)',
        reproductionSteps: ['Navigate to target URL', 'Inspect target control with axe-core'],
        expectedBehavior: 'Interactive control exposes valid accessible label.',
        actualBehavior: r.actualResult,
        confidenceLevel: 'high',
        evidenceId: i === 0 ? evidenceList[1].id : undefined,
        recommendation: 'Remediate issue and re-verify.',
      }));

    const model = buildInitialReportModel({
      scan: sampleScan,
      results: sampleResults,
      bugs: sampleBugs,
      crawlerSummary,
      executiveSummary: 'Automated QA check completed across 3 tested pages on https://www.webtoons.com/en/.',
      recommendations: [
        { priority: 'High', title: 'Add ARIA labels', detail: 'Ensure all buttons have accessible names.' },
      ],
      conclusion: 'Overall quality score is 52/100.',
    });

    // Serialize into Firestore-safe contentJson and verify round-trip including coverageSummary
    const contentJson = serializeReportDocumentModel(model);
    const firestoreVersionPayload = sanitizeForFirestore({
      ownerId: testOwnerId,
      reportId: 'rep_test_1',
      scanRunId: testScanId,
      versionNumber: 1,
      summaryNote: 'Initial autonomous QA report.',
      theme: 'corporate-light',
      contentJson,
      createdAt: new Date(),
      optionalUndefinedField: undefined,
    });
    assert.equal('optionalUndefinedField' in firestoreVersionPayload, false);
    assertNoNestedArrays(firestoreVersionPayload, 'reportVersions/rep_test_1_v1');

    const reconstructed = deserializeReportDocumentModel({ contentJson });
    assert.equal(reconstructed.customTables?.length, 1);
    assert.equal(reconstructed.customTables?.[0].rows.length, 6);
    assert.deepEqual(reconstructed.customTables?.[0].rows[0], [
      'BUG-01',
      'CRITICAL',
      'CONFIRMED',
      'accessibility',
      'Bug Finding #1: Check #9',
      'https://www.webtoons.com/en/genres',
    ]);
    assert.equal(reconstructed.coverageSummary?.testedPages.length, 3);
    assert.equal(reconstructed.coverageSummary?.authCoverage.credentialsSupplied, false);

    // Legacy fallback reconstruction check
    const legacyReconstructed = deserializeReportDocumentModel({ documentModel: model });
    assert.equal(legacyReconstructed.title, model.title);
    assert.equal(legacyReconstructed.customTables?.[0].rows.length, 6);

    const pdfBuf = await generatePdfBuffer({
      model: reconstructed,
      theme: 'corporate-light',
      scan: sampleScan,
      results: sampleResults,
      bugs: sampleBugs,
      evidenceList,
      ownerId: testOwnerId,
      versionNumber: 1,
    });
    assert.ok(pdfBuf.subarray(0, 5).toString('utf-8') === '%PDF-', 'Expected valid PDF binary header');
    assert.ok(pdfBuf.length > 5000, 'Expected substantial PDF content with embedded screenshots');

    const docxBuf = await generateDocxBuffer({
      model: reconstructed,
      theme: 'corporate-light',
      scan: sampleScan,
      results: sampleResults,
      bugs: sampleBugs,
      evidenceList,
      ownerId: testOwnerId,
      versionNumber: 1,
    });
    assert.ok(docxBuf.subarray(0, 2).toString('utf-8') === 'PK', 'Expected valid DOCX ZIP header');
    assert.ok(docxBuf.includes(Buffer.from('word/media/')), 'Expected embedded screenshot media in DOCX');
    assert.ok(docxBuf.includes(Buffer.from('word/document.xml')), 'Expected document.xml in DOCX');

    // 7. Chromium Engine Check
    const eng = await getEngineStatus(true);
    assert.equal(eng.available, true, `Expected Playwright Chromium available, got: ${eng.setupInstructions}`);

    assert.ok(fs.existsSync('firestore.rules'));
    console.log('ALL_QA_SECURITY_AND_REPORT_TESTS_PASSED', {
      contentJsonBytes: contentJson.length,
      pdfBytes: pdfBuf.length,
      docxBytes: docxBuf.length,
      engine: eng.browserVersion,
    });
  } finally {
    fs.rmSync(evidenceDir, { recursive: true, force: true });
  }
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
