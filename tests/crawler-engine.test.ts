import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import sharp from 'sharp';
import {
  normalizeCrawlUrl,
  scoreUrlPriority,
} from '../server/crawler.ts';
import { startAutonomousScan } from '../server/playwrightEngine.ts';
import { EVIDENCE_BASE_DIR, resolveSafeSubpath } from '../server/security.ts';
import type { LiveScanEvent } from '../src/types/qa.ts';

async function waitForTerminalScan(
  session: Awaited<ReturnType<typeof startAutonomousScan>>,
  timeoutMs = 120_000,
): Promise<LiveScanEvent> {
  if (session.resultSnapshot && (session.status === 'completed' || session.status === 'failed' || session.status === 'cancelled')) {
    const existing = [...session.events].reverse().find(
      (e) => e.type === 'completed' || e.type === 'failed' || e.type === 'cancelled',
    );
    if (existing) return existing;
  }

  return new Promise<LiveScanEvent>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for scan ${session.scanId} to complete`));
    }, timeoutMs);

    const checkAndSub = () => {
      const doneEv = [...session.events].reverse().find(
        (e) => e.type === 'completed' || e.type === 'failed' || e.type === 'cancelled',
      );
      if (doneEv) {
        clearTimeout(timer);
        resolve(doneEv);
        return;
      }
      const started = Date.now();
      const listener = (ev: LiveScanEvent) => {
        if (
          ev.logMessage ||
          ev.type === 'status' ||
          ev.type === 'progress' ||
          ev.type === 'completed' ||
          ev.type === 'failed'
        ) {
          console.log(
            `[+${Date.now() - started}ms][${ev.type}] ${ev.logMessage || ev.currentActivity || ''}`,
          );
        }
        if (ev.type === 'completed' || ev.type === 'failed' || ev.type === 'cancelled') {
          session.subscribers.delete(listener);
          clearTimeout(timer);
          resolve(ev);
        }
      };
      session.subscribers.add(listener);
    };
    checkAndSub();
  });
}

function renderHtml(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${title}</title>
  <style>
    body { font-family: system-ui, sans-serif; margin: 0; padding: 24px; color: #111; background: #fff; font-size: 16px; }
    header nav { display: flex; flex-wrap: wrap; gap: 12px; padding-bottom: 16px; border-bottom: 1px solid #ddd; }
    main { max-width: 960px; margin-top: 20px; }
    .panel { display: none; padding: 12px; border: 1px solid #ccc; margin-top: 8px; }
    .panel.active { display: block; }
  </style>
</head>
<body>
  <header>
    <nav aria-label="Main Navigation">
      <a href="/about">About Us</a>
      <a href="/missing-page">Broken Destination</a>
      <a href="/admissions">Admissions</a>
      <a href="/departments">Departments</a>
      <a href="/interactive">Interactive Lab</a>
      <a href="/search">Search</a>
      <a href="/login">Student Portal Login</a>
      <a href="/mobile-overflow">Overflow Layout</a>
    </nav>
  </header>
  <main>
    ${body}
  </main>
  <footer>
    <a href="/about?utm_source=footer&fbclid=abc123">Duplicate Tracking About</a>
    <a href="/about/">Trailing Slash About</a>
    <a href="/calendar/2026/05">Calendar Archive Trap</a>
    <a href="/brochure.pdf">PDF Download</a>
    <a href="https://example.org/external">External Site</a>
  </footer>
</body>
</html>`;
}

async function runTests() {
  // Valid 1x1 PNG buffer served at /logo.png
  const tinyPng = await sharp({
    create: { width: 120, height: 60, channels: 4, background: { r: 30, g: 90, b: 200, alpha: 1 } },
  })
    .png()
    .toBuffer();

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const p = reqUrl.pathname;

    if (p === '/logo.png') {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(tinyPng);
      return;
    }

    if (p === '/brochure.pdf') {
      res.writeHead(200, { 'Content-Type': 'application/pdf' });
      res.end('%PDF-1.4\n%%EOF');
      return;
    }

    if (p === '/missing-page') {
      res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(renderHtml('404 Not Found', '<h1>404 Not Found</h1><p>Missing route.</p>'));
      return;
    }

    if (p === '/' || p === '') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        renderHtml(
          'Campus Portal — Home',
          `
            <h1>Welcome to Controlled QA University</h1>
            <p>Explore academic programs, admissions, interactive components, search, and student login portals.</p>
            <img src="/logo.png" alt="University Crest" width="120" height="60" />
            <form action="/search" method="GET" role="search" style="margin-top: 16px;">
              <label for="home-search">Search Programs</label>
              <input id="home-search" type="search" name="q" placeholder="Search courses..." />
              <button type="submit">Search</button>
            </form>
          `,
        ),
      );
      return;
    }

    if (p === '/about') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        renderHtml(
          'About Us — Controlled QA University',
          '<h1>About Our Institution</h1><p>Founded to verify autonomous multi-page website crawling, accessibility auditing, and DOM interaction verification.</p>',
        ),
      );
      return;
    }

    if (p === '/admissions') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        renderHtml(
          'Admissions — Controlled QA University',
          '<h1>Admissions &amp; Registration</h1><p>Submit applications online across undergraduate and postgraduate cohorts.</p><a href="/contact">Contact Admissions</a>',
        ),
      );
      return;
    }

    if (p === '/contact') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        renderHtml(
          'Contact Us — Controlled QA University',
          '<h1>Contact Admissions Office</h1><p>Reach out to QA staff via phone or campus directory.</p>',
        ),
      );
      return;
    }

    if (p === '/departments') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        renderHtml(
          'Departments — Controlled QA University',
          '<h1>Academic Departments</h1><p>Computer Science, Engineering, and Design faculties.</p>',
        ),
      );
      return;
    }

    if (p === '/interactive') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        renderHtml(
          'Interactive Controls Lab',
          `
            <h1>Interactive Controls</h1>
            <p>Includes one dead non-responsive tab control to verify failure reporting.</p>
            <div role="tablist" aria-label="Course Tabs">
              <button id="dead-tab" type="button" role="tab" aria-selected="false">Dead Unresponsive Tab</button>
              <button id="live-tab" type="button" role="tab" aria-selected="false" onclick="
                this.setAttribute('aria-selected', 'true');
                document.getElementById('live-panel').classList.add('active');
              ">Working Live Tab</button>
            </div>
            <div id="live-panel" class="panel" role="tabpanel">Working panel content revealed!</div>
          `,
        ),
      );
      return;
    }

    if (p === '/search') {
      const q = reqUrl.searchParams.get('q') || '';
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        renderHtml(
          'Search Catalog',
          `
            <h1>Course Search</h1>
            <form action="/search" method="GET">
              <label for="search-box">Query</label>
              <input id="search-box" type="search" name="q" value="${q.replace(/"/g, '&quot;')}" />
              <button type="submit">Find</button>
            </form>
            <p>${q ? `Results matching: ${q}` : 'Enter a query to search programs.'}</p>
          `,
        ),
      );
      return;
    }

    if (p === '/login') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        renderHtml(
          'Student Portal Login',
          `
            <h1>Sign In to Student Portal</h1>
            <form id="login-form" action="/login" method="POST" onsubmit="event.preventDefault(); document.getElementById('login-msg').textContent='Please enter valid credentials.';">
              <div>
                <label for="email">Email Address</label>
                <input id="email" type="email" name="email" required />
              </div>
              <div>
                <label for="password">Password</label>
                <input id="password" type="password" name="password" required />
              </div>
              <button type="submit">Sign In</button>
            </form>
            <p id="login-msg" role="alert"></p>
          `,
        ),
      );
      return;
    }

    if (p === '/mobile-overflow') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        renderHtml(
          'Overflow Test Page',
          `
            <h1>Wide Element Test</h1>
            <div style="width: 900px; height: 48px; background: #e2e8f0;">Intentional horizontal overflow container</div>
          `,
        ),
      );
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(renderHtml('Not Found', '<h1>Not Found</h1>'));
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const ownerId = `test_owner_crawl_${Date.now()}`;
  const fullScanId = `scan_ctrl_full_${Date.now()}`;
  const cappedScanId = `scan_ctrl_cap_${Date.now()}`;

  try {
    // Verify URL normalization & priority ranking unit behavior first
    assert.equal(
      normalizeCrawlUrl('/about?utm_source=x&fbclid=y', baseUrl, baseUrl),
      `${baseUrl}/about`,
    );
    assert.ok(
      scoreUrlPriority(`${baseUrl}/admissions`, 'nav') >
        scoreUrlPriority(`${baseUrl}/random-footer-item`, 'footer'),
    );

    // TEST 1: Multi-page deep scan on controlled local server
    const session = await startAutonomousScan({
      scanId: fullScanId,
      ownerId,
      scanName: 'Controlled Site Deep Crawl',
      targetUrl: baseUrl,
      scanMode: 'deep',
      viewport: 'all',
      maxDepth: 4,
      maxPages: 12,
      maxConcurrency: 2,
      maxExecutionTimeMs: 120_000,
      internalAllowLoopback: true,
    });

    const terminal = await waitForTerminalScan(session, 110_000);
    assert.equal(terminal.type, 'completed', `Expected completed scan, got ${terminal.type}: ${terminal.errorMessage}`);

    const snap = session.resultSnapshot!;
    assert.ok(snap, 'Result snapshot must exist');
    const summary = snap.crawlerSummary;
    assert.ok(summary, 'Crawler summary must exist');

    // 1. Discovered multiple pages beyond homepage
    assert.ok((snap.pagesDiscovered ?? 0) >= 6, `Expected >=6 discovered URLs, got ${snap.pagesDiscovered}`);
    // 2. Visited queued pages beyond homepage
    assert.ok((snap.pagesTested ?? 0) >= 5, `Expected >=5 pages tested, got ${snap.pagesTested}`);

    // 3. Normalized / duplicate / trap / static URLs recorded in skippedPages
    const skipReasons = new Set((summary.skippedPages || []).map((s) => s.reason));
    assert.ok(
      skipReasons.size > 0,
      `Expected skipped URLs with explicit skip reasons (duplicate/trap/external/download), got empty`,
    );

    // 4. Separate screenshot per visited page + unique file names
    const screenshots = snap.evidence.filter((e) => e.type === 'screenshot');
    const uniqueFileNames = new Set(screenshots.map((e) => e.fileName));
    assert.equal(uniqueFileNames.size, screenshots.length, 'Screenshot filenames must not be duplicated');
    const pageScreenshotUrls = new Set(screenshots.map((e) => e.pageUrl));
    assert.ok(
      pageScreenshotUrls.size >= 4,
      `Expected unique page screenshots across >=4 distinct routes, got ${pageScreenshotUrls.size}`,
    );

    // 5. Separate desktop, tablet, mobile screenshots exist on disk with right widths
    const tabletShot = screenshots.find((s) => s.viewport.includes('768x1024'));
    const mobileShot = screenshots.find((s) => s.viewport.includes('390x844'));
    assert.ok(tabletShot, 'Expected tablet (768x1024) screenshot');
    assert.ok(mobileShot, 'Expected mobile (390x844) screenshot');
    const scanEvidenceDir = resolveSafeSubpath(EVIDENCE_BASE_DIR, ownerId, fullScanId);
    const tabletMeta = await sharp(path.join(scanEvidenceDir, tabletShot!.fileName)).metadata();
    const mobileMeta = await sharp(path.join(scanEvidenceDir, mobileShot!.fileName)).metadata();
    assert.equal(tabletMeta.width, 768);
    assert.equal(mobileMeta.width, 390);

    // 6. Broken navigation destination (/missing-page) flagged as failed
    const navFailure = snap.testResults.find(
      (r) =>
        (r.category === 'links' || r.category === 'navigation') &&
        r.status === 'failed' &&
        r.name.includes('/missing-page'),
    );
    assert.ok(navFailure, 'Expected navigation/link audit to fail on broken /missing-page destination');

    // 7. Dead unresponsive interactive tab flagged as failed (not passed)
    const interactiveFailure = snap.testResults.find(
      (r) =>
        r.category === 'buttons' &&
        r.status === 'failed' &&
        (r.name.includes('/interactive') ||
          r.actualResult.toLowerCase().includes('unresponsive') ||
          r.actualResult.toLowerCase().includes('failed') ||
          r.actualResult.toLowerCase().includes('dead') ||
          r.actualResult.toLowerCase().includes('no observable')),
    );
    assert.ok(interactiveFailure, 'Expected dead tab on /interactive to be flagged as failed');

    // 8. Authentication gate without credentials marked partially_tested + blocked check
    assert.equal(summary.authCoverage.authDetected, true);
    assert.ok(
      summary.authCoverage.authStatus === 'partially_tested' ||
        summary.authCoverage.authStatus === 'blocked',
      `Expected partially_tested/blocked auth status, got ${summary.authCoverage.authStatus}`,
    );
    const authBlockedCheck = snap.testResults.find(
      (r) =>
        r.category === 'auth' &&
        r.status === 'blocked' &&
        r.actualResult.includes('Authentication requires authorized test credentials.'),
    );
    assert.ok(authBlockedCheck, 'Expected blocked auth workflow check explaining authorized test credentials');

    // TEST 2: Crawl limit (maxPages: 3) strictly respected & remaining pages reported
    const cappedSession = await startAutonomousScan({
      scanId: cappedScanId,
      ownerId,
      scanName: 'Controlled Capped Crawl',
      targetUrl: baseUrl,
      scanMode: 'deep',
      viewport: 'desktop',
      maxDepth: 4,
      maxPages: 3,
      maxConcurrency: 1,
      maxExecutionTimeMs: 90_000,
      internalAllowLoopback: true,
    });
    const cappedTerminal = await waitForTerminalScan(cappedSession, 85_000);
    assert.equal(cappedTerminal.type, 'completed');
    const cappedSnap = cappedSession.resultSnapshot!;
    assert.ok(cappedSnap, 'Capped result snapshot must exist');
    const cappedSummary = cappedSnap.crawlerSummary;
    assert.ok(cappedSummary, 'Capped crawler summary must exist');
    assert.ok(
      (cappedSnap.pagesTested ?? 0) <= 3,
      `Expected maxPages=3 limit strictly respected, got pagesTested=${cappedSnap.pagesTested}`,
    );
    assert.ok(
      (cappedSummary.remainingCount ?? 0) > 0,
      'Expected non-zero remainingCount when maxPages caps discovered queue',
    );
    assert.ok(
      (cappedSummary.coveragePercent ?? 100) < 100,
      'Expected coveragePercent < 100 on partial crawl',
    );
    assert.ok(
      (cappedSummary.skippedPages || []).some((s) => s.reason === 'max_pages_limit'),
      'Expected max_pages_limit skip reasons recorded for unvisited queued pages',
    );

    console.log('ALL_CRAWLER_ENGINE_TESTS_PASSED', {
      fullDiscovered: snap.pagesDiscovered,
      fullTested: snap.pagesTested,
      fullScreenshots: screenshots.length,
      fullCoveragePercent: summary.coveragePercent,
      fullPassRatePercent: summary.passRatePercent,
      fullSkippedLogged: summary.skippedPages?.length || 0,
      cappedTested: cappedSnap.pagesTested,
      cappedDiscovered: cappedSnap.pagesDiscovered,
      cappedCoveragePercent: cappedSummary.coveragePercent,
    });
  } finally {
    server.closeAllConnections?.();
    server.close();
    fs.rmSync(resolveSafeSubpath(EVIDENCE_BASE_DIR, ownerId, fullScanId), { recursive: true, force: true });
    fs.rmSync(resolveSafeSubpath(EVIDENCE_BASE_DIR, ownerId, cappedScanId), { recursive: true, force: true });
    // Remove owner directory if empty
    const ownerDir = path.join(EVIDENCE_BASE_DIR, ownerId);
    if (fs.existsSync(ownerDir)) {
      fs.rmSync(ownerDir, { recursive: true, force: true });
    }
  }
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
