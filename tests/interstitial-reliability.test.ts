import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { detectTargetInterstitial } from '../server/interstitialDetector.ts';
import { controlScanSession, startAutonomousScan } from '../server/playwrightEngine.ts';
import {
  buildInitialReportModel,
  generateDocxBuffer,
  generatePdfBuffer,
} from '../server/reportGenerator.ts';
import { EVIDENCE_BASE_DIR, resolveSafeSubpath } from '../server/security.ts';
import {
  AUTH_DISCOVERY_UNAVAILABLE_MSG,
  QUALITY_SCORE_UNAVAILABLE_MSG,
  resolveScanAssessment,
  WEBSITE_COVERAGE_UNAVAILABLE_MSG,
} from '../src/lib/scanStatus.ts';
import type { LiveScanEvent, ScanRunRecord } from '../src/types/qa.ts';

async function waitForTerminalScan(
  session: Awaited<ReturnType<typeof startAutonomousScan>>,
  timeoutMs = 90_000,
): Promise<LiveScanEvent> {
  const existing = [...session.events].reverse().find(
    (e) => e.type === 'completed' || e.type === 'failed' || e.type === 'cancelled',
  );
  if (existing && session.resultSnapshot) return existing;

  return new Promise<LiveScanEvent>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for scan ${session.scanId} to complete`));
    }, timeoutMs);

    const listener = (ev: LiveScanEvent) => {
      if (ev.type === 'completed' || ev.type === 'failed' || ev.type === 'cancelled') {
        session.subscribers.delete(listener);
        clearTimeout(timer);
        resolve(ev);
      }
    };
    session.subscribers.add(listener);
  });
}

async function waitForHumanIntervention(
  session: Awaited<ReturnType<typeof startAutonomousScan>>,
  timeoutMs = 30_000,
): Promise<LiveScanEvent> {
  const existing = session.events.find((e) => e.type === 'human_intervention');
  if (existing) return existing;

  return new Promise<LiveScanEvent>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for human_intervention on ${session.scanId}`));
    }, timeoutMs);

    const listener = (ev: LiveScanEvent) => {
      if (ev.type === 'human_intervention') {
        session.subscribers.delete(listener);
        clearTimeout(timer);
        resolve(ev);
      }
    };
    session.subscribers.add(listener);
  });
}

function renderNormalSitePage(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${title}</title>
  <style>
    body { font-family: system-ui, sans-serif; margin: 0; padding: 24px; color: #0f172a; background: #fff; font-size: 16px; }
    header nav { display: flex; gap: 16px; padding-bottom: 12px; border-bottom: 1px solid #cbd5e1; }
    main { max-width: 900px; margin-top: 20px; }
  </style>
</head>
<body>
  <header>
    <nav aria-label="Primary Navigation">
      <a href="/normal/">Home</a>
      <a href="/normal/about">About</a>
      <a href="/normal/programs">Programs</a>
      <a href="/normal/contact">Contact</a>
      <a href="/normal/search">Search</a>
      <a href="/normal/login">Login</a>
    </nav>
  </header>
  <main>
    ${body}
  </main>
  <footer>
    <p>Northwind Academy Official Portal. All rights reserved.</p>
  </footer>
</body>
</html>`;
}

async function runTests() {
  // 1. Unit tests for all 8 TargetReachStatus classifications
  console.log('--- 1. Unit tests: detectTargetInterstitial ---');
  assert.equal(
    detectTargetInterstitial({
      url: 'https://site.example/',
      httpStatus: 200,
      title: 'Northwind University — Home',
      bodyTextSample:
        'Welcome to Northwind University. Explore our academic programs, admissions requirements, campus life, faculty directory, research centers, library resources, and student services.',
      bodyTextLength: 185,
      htmlSnippet:
        '<header><nav><a href="/about">About</a><a href="/admissions">Admissions</a></nav></header><main><h1>Welcome</h1><p>Explore our academic programs and departments.</p></main>',
      navLinkCount: 5,
      headingCount: 1,
      hasCaptchaWidget: false,
      hasVerificationForm: false,
      hasChallengeScript: false,
      hasPasswordInput: false,
      redirectChain: [],
    }).status,
    'TARGET_WEBSITE_REACHED',
  );

  assert.equal(
    detectTargetInterstitial({
      url: 'https://site.example/',
      httpStatus: 200,
      title: 'One moment, please...',
      bodyTextSample: 'Please wait while your request is being verified...',
      bodyTextLength: 52,
      htmlSnippet:
        '<form id="challenge-form" action="/z0f76a1d14fd21a8fb5fd0d03e0fdc3d3cedae52f"></form><script src="/wsidchk/check.js"></script>',
      navLinkCount: 0,
      headingCount: 0,
      hasCaptchaWidget: false,
      hasVerificationForm: true,
      hasChallengeScript: true,
      hasPasswordInput: false,
      redirectChain: [],
    }).status,
    'VERIFICATION_REQUIRED',
  );

  assert.equal(
    detectTargetInterstitial({
      url: 'https://site.example/',
      httpStatus: 200,
      title: 'Security Check',
      bodyTextSample: 'Complete the CAPTCHA below to verify you are human.',
      bodyTextLength: 51,
      htmlSnippet: '<iframe src="https://challenges.cloudflare.com/turnstile/v0/api.js"></iframe>',
      navLinkCount: 0,
      headingCount: 1,
      hasCaptchaWidget: true,
      hasVerificationForm: false,
      hasChallengeScript: true,
      hasPasswordInput: false,
      redirectChain: [],
    }).status,
    'CAPTCHA_REQUIRED',
  );

  assert.equal(
    detectTargetInterstitial({
      url: 'https://site.example/',
      httpStatus: 403,
      title: '403 Forbidden',
      bodyTextSample: 'Access Denied. You do not have permission to view this resource.',
      bodyTextLength: 64,
      htmlSnippet: '<h1>403 Access Denied</h1>',
      navLinkCount: 0,
      headingCount: 1,
      hasCaptchaWidget: false,
      hasVerificationForm: false,
      hasChallengeScript: false,
      hasPasswordInput: false,
      redirectChain: [],
    }).status,
    'ACCESS_DENIED',
  );

  assert.equal(
    detectTargetInterstitial({
      url: 'https://site.example/',
      httpStatus: 429,
      title: 'Too Many Requests',
      bodyTextSample: 'Rate limit exceeded. Please try again later.',
      bodyTextLength: 44,
      htmlSnippet: '<h1>429 Too Many Requests</h1>',
      navLinkCount: 0,
      headingCount: 1,
      hasCaptchaWidget: false,
      hasVerificationForm: false,
      hasChallengeScript: false,
      hasPasswordInput: false,
      redirectChain: [],
    }).status,
    'RATE_LIMITED',
  );

  assert.equal(
    detectTargetInterstitial({
      url: 'https://site.example/',
      httpStatus: 503,
      title: 'Scheduled Maintenance',
      bodyTextSample: 'We are currently down for scheduled maintenance. We will be back shortly.',
      bodyTextLength: 73,
      htmlSnippet: '<h1>Site Under Maintenance</h1>',
      navLinkCount: 0,
      headingCount: 1,
      hasCaptchaWidget: false,
      hasVerificationForm: false,
      hasChallengeScript: false,
      hasPasswordInput: false,
      redirectChain: [],
    }).status,
    'MAINTENANCE_PAGE',
  );

  assert.equal(
    detectTargetInterstitial({
      url: 'https://site.example/',
      httpStatus: 502,
      title: '502 Bad Gateway',
      bodyTextSample: 'Bad gateway error from upstream server.',
      bodyTextLength: 39,
      htmlSnippet: '<h1>502 Bad Gateway</h1>',
      navLinkCount: 0,
      headingCount: 1,
      hasCaptchaWidget: false,
      hasVerificationForm: false,
      hasChallengeScript: false,
      hasPasswordInput: false,
      redirectChain: [],
    }).status,
    'TARGET_UNAVAILABLE',
  );

  assert.equal(
    detectTargetInterstitial({
      url: 'https://site.example/',
      httpStatus: 200,
      title: '',
      bodyTextSample: '',
      bodyTextLength: 0,
      htmlSnippet: '<html><body></body></html>',
      navLinkCount: 0,
      headingCount: 0,
      hasCaptchaWidget: false,
      hasVerificationForm: false,
      hasChallengeScript: false,
      hasPasswordInput: false,
      redirectChain: [],
    }).status,
    'UNKNOWN_INTERSTITIAL',
  );

  console.log('Unit tests passed for all 8 TargetReachStatus states.');

  // 2. Legacy scan fallback test
  console.log('--- 2. Legacy scan assessment fallback ---');
  const legacyScan: ScanRunRecord = {
    id: 'scan_legacy_kessc',
    ownerId: 'test_owner',
    projectId: 'proj_1',
    scanName: 'Legacy KESSC Scan',
    targetUrl: 'https://kessc.edu.in/',
    scanMode: 'quick',
    viewport: 'all',
    maxDepth: 2,
    authorizedConfirmed: true,
    status: 'completed',
    progressPercent: 100,
    pagesDiscovered: 1,
    pagesTested: 1,
    crawlerSummaryJson: JSON.stringify({
      discoveredUrls: ['https://kessc.edu.in/'],
      testedPages: [
        {
          url: 'https://kessc.edu.in/',
          title: 'One moment, please...',
          status: 200,
          depth: 0,
          tested: true,
          checksRun: 5,
        },
      ],
      blockedPages: [],
      interactionCategories: [],
      viewportsTested: ['desktop'],
      authCoverage: {
        authDetected: false,
        authSurfaceUrls: [],
        credentialsSupplied: false,
        checksExecuted: [],
        summary: 'No login detected.',
      },
    }),
    passedCount: 4,
    failedCount: 2,
    blockedCount: 1,
    skippedCount: 0,
    qualityScore: 78,
    criticalCount: 0,
    highCount: 1,
    mediumCount: 1,
    lowCount: 0,
    infoCount: 0,
    executionMode: 'local-playwright',
  };
  const legacyAssessment = resolveScanAssessment(legacyScan);
  assert.equal(legacyAssessment.outcome, 'blocked_by_verification');
  assert.equal(legacyAssessment.qualityScoreAvailable, false);
  assert.equal(legacyAssessment.websiteCoverageAvailable, false);
  assert.equal(legacyAssessment.isBlocked, true);
  console.log('Legacy interstitial scan assessment passed.');

  // 3. Controlled local HTTP server for full Playwright integration tests
  let resumeAttempts = 0;
  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const p = reqUrl.pathname;

    if (p === '/interstitial' || p === '/interstitial/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>One moment, please...</title></head><body>
        <h1>One moment, please...</h1>
        <p>Please wait while your request is being verified before proceeding to the website.</p>
        <form id="challenge-form" action="/z0f76a1d14fd21a8fb5fd0d03e0fdc3d3cedae52f" method="get">
          <input type="hidden" name="wsidchk" value="12345" />
        </form>
      </body></html>`);
      return;
    }

    if (p === '/captcha' || p === '/captcha/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>Security Verification</title></head><body>
        <h1>Verify you are human</h1>
        <p>Please complete the CAPTCHA security challenge to continue.</p>
        <iframe title="reCAPTCHA challenge" src="about:blank" data-sitekey="mock-sitekey"></iframe>
      </body></html>`);
      return;
    }

    if (p === '/forbidden' || p === '/forbidden/') {
      res.writeHead(403, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>403 Access Denied</title></head><body>
        <h1>Access Denied</h1>
        <p>You do not have permission to access this resource on this server.</p>
      </body></html>`);
      return;
    }

    if (p === '/ratelimit' || p === '/ratelimit/') {
      res.writeHead(429, { 'Content-Type': 'text/html; charset=utf-8', 'Retry-After': '60' });
      res.end(`<!doctype html><html><head><title>429 Too Many Requests</title></head><body>
        <h1>Too Many Requests</h1>
        <p>Rate limit exceeded. Please wait before trying again.</p>
      </body></html>`);
      return;
    }

    if (p === '/maintenance' || p === '/maintenance/') {
      res.writeHead(503, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>Scheduled Maintenance</title></head><body>
        <h1>Site Under Maintenance</h1>
        <p>We are performing scheduled maintenance and will be back online shortly.</p>
      </body></html>`);
      return;
    }

    if (p === '/resume-challenge' || p === '/resume-challenge/') {
      resumeAttempts += 1;
      if (resumeAttempts === 1) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><title>One moment, please...</title></head><body>
          <h1>One moment, please...</h1>
          <p>Please wait while your request is being verified...</p>
          <form id="challenge-form" action="/verify"><input type="hidden" name="wsidchk" value="1" /></form>
        </body></html>`);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        renderNormalSitePage(
          'Northwind Academy — Home',
          `<h1>Welcome to Northwind Academy</h1>
           <p>Explore our academic programs, student admissions, research labs, faculty directory, and campus resources across our full curriculum.</p>`,
        ),
      );
      return;
    }

    if (p === '/normal' || p === '/normal/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        renderNormalSitePage(
          'Northwind Academy — Home',
          `<h1>Welcome to Northwind Academy</h1>
           <p>Northwind Academy offers undergraduate and graduate degree programs in engineering, science, humanities, and digital media.</p>
           <a href="/normal/programs">View All Programs</a>`,
        ),
      );
      return;
    }

    if (p === '/normal/about') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        renderNormalSitePage(
          'About — Northwind Academy',
          `<h1>About Our Institution</h1>
           <p>Founded in 1965, Northwind Academy serves over 8,000 students with dedicated faculty, modern laboratories, and strong industry partnerships.</p>`,
        ),
      );
      return;
    }

    if (p === '/normal/programs') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        renderNormalSitePage(
          'Programs — Northwind Academy',
          `<h1>Academic Programs</h1>
           <ul><li>Computer Science</li><li>Mechanical Engineering</li><li>Data Science</li></ul>`,
        ),
      );
      return;
    }

    if (p === '/normal/contact') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        renderNormalSitePage(
          'Contact — Northwind Academy',
          `<h1>Contact Admissions</h1>
           <form id="contact-form">
             <label for="email">Email</label>
             <input id="email" name="email" type="email" required />
             <label for="msg">Message</label>
             <textarea id="msg" name="message" required></textarea>
             <button type="submit">Send Inquiry</button>
           </form>`,
        ),
      );
      return;
    }

    if (p === '/normal/search') {
      const q = reqUrl.searchParams.get('q') || '';
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        renderNormalSitePage(
          'Search — Northwind Academy',
          `<h1>Search Site</h1>
           <form role="search" action="/normal/search" method="get">
             <label for="q">Search Query</label>
             <input id="q" name="q" type="search" value="${q.replace(/"/g, '&quot;')}" />
             <button type="submit">Search</button>
           </form>
           ${q ? `<p>Showing results for: ${q.replace(/</g, '&lt;')}</p>` : '<p>Enter a keyword above.</p>'}`,
        ),
      );
      return;
    }

    if (p === '/normal/login') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        renderNormalSitePage(
          'Portal Login — Northwind Academy',
          `<h1>Student Portal Login</h1>
           <form id="login-form" method="post" action="/normal/login">
             <label for="user">Email</label>
             <input id="user" name="email" type="email" required />
             <label for="pass">Password</label>
             <input id="pass" name="password" type="password" required />
             <button type="submit">Sign In</button>
           </form>`,
        ),
      );
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<h1>404 Not Found</h1>');
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const ownerId = 'test_reliability_owner';

  try {
    // 3A. Verification Interstitial ("One moment, please...")
    console.log('--- 3A. Simulated Verification Interstitial ---');
    const interstitialScanId = `test_interstitial_${Date.now()}`;
    const interSession = await startAutonomousScan({
      scanId: interstitialScanId,
      ownerId,
      scanName: 'Verification Interstitial Test',
      targetUrl: `${baseUrl}/interstitial`,
      scanMode: 'quick',
      viewport: 'desktop',
      maxDepth: 2,
      maxPages: 5,
      internalAllowLoopback: true,
      internalHumanTimeoutMs: 400,
    });
    const interDone = await waitForTerminalScan(interSession);
    const interSnap = interSession.resultSnapshot!;
    assert.equal(interDone.targetReachStatus, 'VERIFICATION_REQUIRED');
    assert.equal(interDone.scanOutcome, 'blocked_by_verification');
    assert.equal(interDone.qualityScoreAvailable, false);
    assert.equal(interSnap.crawlerSummary?.websitePageCoveragePercent, null);
    assert.equal(
      interSnap.crawlerSummary?.websitePageCoverageMessage,
      WEBSITE_COVERAGE_UNAVAILABLE_MSG,
    );
    assert.equal(
      interSnap.crawlerSummary?.qualityScoreReason,
      QUALITY_SCORE_UNAVAILABLE_MSG,
    );
    assert.equal(interSnap.crawlerSummary?.authCoverage.authStatus, 'unavailable');
    assert.equal(interSnap.crawlerSummary?.testedPages.length, 0);
    assert.equal(interSnap.bugFindings.length, 0, 'Must NOT emit false-positive bug findings on interstitial');
    assert(interSnap.evidence.length >= 1, 'Expected diagnostic screenshot');
    assert(
      interSnap.evidence.every((e) => e.evidenceCategory === 'diagnostic'),
      'All interstitial screenshots must be categorized as diagnostic',
    );
    console.log('Verification interstitial test passed.');

    // 3B. Generate PDF & DOCX Diagnostic Report for Blocked Scan
    console.log('--- 3B. Diagnostic PDF & DOCX Report Generation ---');
    const blockedScanRecord: ScanRunRecord = {
      id: interstitialScanId,
      ownerId,
      projectId: 'proj_test',
      scanName: 'Verification Interstitial Test',
      targetUrl: `${baseUrl}/interstitial`,
      scanMode: 'quick',
      viewport: 'desktop',
      maxDepth: 2,
      authorizedConfirmed: true,
      status: 'completed',
      progressPercent: 100,
      pagesDiscovered: 0,
      pagesTested: 0,
      crawlerSummaryJson: JSON.stringify(interSnap.crawlerSummary),
      passedCount: interDone.passedCount ?? 0,
      failedCount: interDone.failedCount ?? 0,
      blockedCount: interDone.blockedCount ?? 0,
      skippedCount: interDone.skippedCount ?? 0,
      qualityScore: 0,
      criticalCount: 0,
      highCount: 0,
      mediumCount: 0,
      lowCount: 0,
      infoCount: 0,
      executionMode: 'local-playwright',
    };
    const model = buildInitialReportModel({
      scan: blockedScanRecord,
      results: interSnap.testResults.map((r) => ({ ...r, ownerId })),
      bugs: interSnap.bugFindings.map((b) => ({ ...b, ownerId })),
      executiveSummary: 'Should be overridden by honest blocked summary.',
      recommendations: [],
      conclusion: 'Re-run after verification.',
      crawlerSummary: interSnap.crawlerSummary,
    });
    assert(model.executiveSummary.includes(QUALITY_SCORE_UNAVAILABLE_MSG));
    assert(model.sections.some((s) => s.body.includes(AUTH_DISCOVERY_UNAVAILABLE_MSG)));
    assert(model.sections.some((s) => s.body.includes(WEBSITE_COVERAGE_UNAVAILABLE_MSG)));
    const pdfBuf = await generatePdfBuffer({
      model,
      theme: 'corporate-light',
      scan: blockedScanRecord,
      results: interSnap.testResults.map((r) => ({ ...r, ownerId })),
      bugs: [],
      evidenceList: interSnap.evidence.map((e) => ({ ...e, ownerId })),
      ownerId,
      versionNumber: 1,
    });
    const docxBuf = await generateDocxBuffer({
      model,
      theme: 'corporate-light',
      scan: blockedScanRecord,
      results: interSnap.testResults.map((r) => ({ ...r, ownerId })),
      bugs: [],
      evidenceList: interSnap.evidence.map((e) => ({ ...e, ownerId })),
      ownerId,
      versionNumber: 1,
    });
    assert(pdfBuf.length > 1000, 'Diagnostic PDF buffer should be non-empty');
    assert(docxBuf.length > 1000, 'Diagnostic DOCX buffer should be non-empty');
    console.log(`Diagnostic reports generated: PDF=${pdfBuf.length}B DOCX=${docxBuf.length}B`);

    // 3C. CAPTCHA Page
    console.log('--- 3C. Simulated CAPTCHA Page ---');
    const capSession = await startAutonomousScan({
      scanId: `test_captcha_${Date.now()}`,
      ownerId,
      scanName: 'CAPTCHA Test',
      targetUrl: `${baseUrl}/captcha`,
      scanMode: 'quick',
      viewport: 'desktop',
      maxDepth: 2,
      maxPages: 5,
      internalAllowLoopback: true,
      internalHumanTimeoutMs: 400,
    });
    const capDone = await waitForTerminalScan(capSession);
    assert.equal(capDone.targetReachStatus, 'CAPTCHA_REQUIRED');
    assert.equal(capDone.scanOutcome, 'blocked_by_verification');
    assert.equal(capDone.qualityScoreAvailable, false);
    console.log('CAPTCHA test passed.');

    // 3D. Access Denied (403)
    console.log('--- 3D. Simulated Access Denied (403) ---');
    const forbidSession = await startAutonomousScan({
      scanId: `test_403_${Date.now()}`,
      ownerId,
      scanName: '403 Test',
      targetUrl: `${baseUrl}/forbidden`,
      scanMode: 'quick',
      viewport: 'desktop',
      maxDepth: 2,
      maxPages: 5,
      internalAllowLoopback: true,
      internalHumanTimeoutMs: 400,
    });
    const forbidDone = await waitForTerminalScan(forbidSession);
    assert.equal(forbidDone.targetReachStatus, 'ACCESS_DENIED');
    assert.equal(forbidDone.scanOutcome, 'blocked_by_access');
    assert.equal(forbidDone.qualityScoreAvailable, false);
    assert.equal(forbidDone.blockedDetails?.humanInterventionPossible, false);
    console.log('403 Access Denied test passed.');

    // 3E. Rate Limit (429)
    console.log('--- 3E. Simulated Rate Limit (429) ---');
    const rlSession = await startAutonomousScan({
      scanId: `test_429_${Date.now()}`,
      ownerId,
      scanName: '429 Test',
      targetUrl: `${baseUrl}/ratelimit`,
      scanMode: 'quick',
      viewport: 'desktop',
      maxDepth: 2,
      maxPages: 5,
      internalAllowLoopback: true,
      internalHumanTimeoutMs: 400,
    });
    const rlDone = await waitForTerminalScan(rlSession);
    assert.equal(rlDone.targetReachStatus, 'RATE_LIMITED');
    assert.equal(rlDone.scanOutcome, 'blocked_by_access');
    assert.equal(rlDone.qualityScoreAvailable, false);
    console.log('429 Rate Limit test passed.');

    // 3F. Maintenance (503)
    console.log('--- 3F. Simulated Maintenance Page (503) ---');
    const maintSession = await startAutonomousScan({
      scanId: `test_503_${Date.now()}`,
      ownerId,
      scanName: '503 Test',
      targetUrl: `${baseUrl}/maintenance`,
      scanMode: 'quick',
      viewport: 'desktop',
      maxDepth: 2,
      maxPages: 5,
      internalAllowLoopback: true,
      internalHumanTimeoutMs: 400,
    });
    const maintDone = await waitForTerminalScan(maintSession);
    assert.equal(maintDone.targetReachStatus, 'MAINTENANCE_PAGE');
    assert.equal(maintDone.scanOutcome, 'incomplete');
    assert.equal(maintDone.qualityScoreAvailable, false);
    console.log('503 Maintenance test passed.');

    // 3G. Human Intervention Resume Flow (challenge clears on re-check!)
    console.log('--- 3G. Human Intervention Pause & Resume Flow ---');
    const resumeScanId = `test_resume_${Date.now()}`;
    const resumeSession = await startAutonomousScan({
      scanId: resumeScanId,
      ownerId,
      scanName: 'Human Resume Test',
      targetUrl: `${baseUrl}/resume-challenge`,
      scanMode: 'quick',
      viewport: 'desktop',
      maxDepth: 2,
      maxPages: 5,
      internalAllowLoopback: true,
      internalHumanTimeoutMs: 15_000,
    });
    await waitForHumanIntervention(resumeSession);
    controlScanSession(resumeScanId, ownerId, 'human_continue');
    const resumeDone = await waitForTerminalScan(resumeSession);
    const resumeSnap = resumeSession.resultSnapshot!;
    assert.equal(resumeDone.targetReachStatus, 'TARGET_WEBSITE_REACHED');
    assert.equal(resumeDone.qualityScoreAvailable, true);
    assert((resumeSnap.crawlerSummary?.testedPages.length ?? 0) >= 2, 'Should crawl multi-page site after challenge clears');
    assert(resumeSnap.crawlerSummary?.authCoverage.authDetected, 'Should detect /normal/login after resume');
    console.log('Human intervention pause & resume test passed.');

    // 3H. Normal multi-page site
    console.log('--- 3H. Normal Multi-Page Site ---');
    const normalSession = await startAutonomousScan({
      scanId: `test_normal_${Date.now()}`,
      ownerId,
      scanName: 'Normal Site Test',
      targetUrl: `${baseUrl}/normal/`,
      scanMode: 'quick',
      viewport: 'desktop',
      maxDepth: 2,
      maxPages: 8,
      internalAllowLoopback: true,
    });
    const normalDone = await waitForTerminalScan(normalSession);
    const normalSnap = normalSession.resultSnapshot!;
    assert.equal(normalDone.targetReachStatus, 'TARGET_WEBSITE_REACHED');
    assert.equal(normalDone.qualityScoreAvailable, true);
    assert((normalSnap.crawlerSummary?.testedPages.length ?? 0) >= 4, 'Should explore >=4 pages on normal site');
    assert.equal(typeof normalSnap.crawlerSummary?.websitePageCoveragePercent, 'number');
    assert.equal(typeof normalSnap.crawlerSummary?.discoveryCompletionPercent, 'number');
    assert.equal(typeof normalSnap.crawlerSummary?.testCoveragePercent, 'number');
    assert.equal(typeof normalSnap.crawlerSummary?.functionalCoveragePercent, 'number');
    assert.equal(typeof normalSnap.crawlerSummary?.accessibilityCoveragePercent, 'number');
    assert.equal(normalSnap.crawlerSummary?.authCoverage.authDetected, true);
    assert(
      normalSnap.evidence.some((e) => e.evidenceCategory !== 'diagnostic'),
      'Normal site should have non-diagnostic website screenshots',
    );
    console.log('Normal multi-page site test passed.');

    console.log('ALL_INTERSTITIAL_RELIABILITY_TESTS_PASSED');
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    try {
      const ownerDir = resolveSafeSubpath(EVIDENCE_BASE_DIR, ownerId);
      if (fs.existsSync(ownerDir)) {
        fs.rmSync(ownerDir, { recursive: true, force: true });
      }
    } catch {
      // ignore cleanup error
    }
    void path.sep;
  }
}

runTests().catch((err) => {
  console.error('INTERSTITIAL_RELIABILITY_TEST_FAILED:', err);
  process.exit(1);
});
