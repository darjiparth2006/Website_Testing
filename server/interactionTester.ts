import type { BrowserContext, Page } from 'playwright';
import { createRequire } from 'node:module';
import type {
  BugFindingRecord,
  SeverityLevel,
  TestCaseRecord,
  TestStatus,
  ViewportMode,
} from '../src/types/qa.ts';
import { waitForMeaningfulRender, type PageDiscoverySnapshot } from './crawler.ts';
import type { EvidenceManager } from './evidenceManager.ts';
import { validateAndResolveTargetUrl } from './security.ts';

const require = createRequire(import.meta.url);
const axeCorePath = require.resolve('axe-core/axe.min.js');

const ANALYTICS_OR_AD_DOMAINS = [
  'google-analytics.com',
  'googletagmanager.com',
  'doubleclick.net',
  'googlesyndication.com',
  'googleadservices.com',
  'facebook.net',
  'connect.facebook.net',
  'analytics.tiktok.com',
  'tiktok.com',
  'amplitude.com',
  'braze.com',
  'branch.io',
  'appsflyer.com',
  'criteo.com',
  'taboola.com',
  'outbrain.com',
  'hotjar.com',
  'clarity.ms',
  'mixpanel.com',
  'segment.io',
  'sentry.io',
  'newrelic.com',
  'nr-data.net',
  'demdex.net',
  'omtrdc.net',
  'adservice.google.com',
  'stats.g.doubleclick.net',
  'cloudflareinsights.com',
  'beacon.cdn',
  'hubspot.com',
  'hs-analytics.net',
  'hs-scripts.com',
  'intercom.io',
  'crisp.chat',
  'tawk.to',
  'zendesk.com',
  'onesignal.com',
  'pusher.com',
  'quantserve.com',
  'scorecardresearch.com',
  'linkedin.com',
  'snap.licdn.com',
  'twitter.com',
  'ads-twitter.com',
  'youtube.com',
  'ytimg.com',
  'vimeo.com',
  'fonts.googleapis.com',
  'fonts.gstatic.com',
  'challenges.cloudflare.com',
  'recaptcha.net',
  'hcaptcha.com',
];

export interface ClassifiedNetworkIssue {
  isActionableBug: boolean;
  summary: string;
  severity: SeverityLevel;
  resourceType: string;
  classification: 'website_defect' | 'third_party' | 'cancelled_or_blocked_client';
}

export function classifyNetworkFailure(params: {
  url: string;
  targetOrigin: string;
  status?: number;
  errorText?: string;
  resourceType?: string;
}): ClassifiedNetworkIssue {
  const { url, targetOrigin, status, errorText = '', resourceType = 'other' } = params;
  let hostname = '';
  let reqOrigin = '';
  try {
    const parsed = new URL(url);
    hostname = parsed.hostname.toLowerCase();
    reqOrigin = parsed.origin;
  } catch {
    hostname = '';
  }

  const isSameOrigin = reqOrigin === targetOrigin;
  const isTrackerDomain = ANALYTICS_OR_AD_DOMAINS.some(
    (d) => hostname === d || hostname.endsWith(`.${d}`),
  );
  const isAborted = /ERR_ABORTED|NS_BINDING_ABORTED|ERR_BLOCKED_BY_CLIENT|aborted|cancelled|canceled/i.test(errorText);
  const isAntiBotPath = /\/(cdn-cgi\/challenge-platform|__cf_chl_|wsidchk|botcheck)/i.test(url);

  if (isAntiBotPath) {
    return {
      isActionableBug: false,
      summary: `Verification challenge subresource (${status ?? errorText}) on ${hostname || reqOrigin}`,
      severity: 'informational',
      resourceType,
      classification: 'cancelled_or_blocked_client',
    };
  }

  if (isAborted && (!isSameOrigin || isTrackerDomain || resourceType === 'ping' || resourceType === 'beacon' || resourceType === 'font' || resourceType === 'media')) {
    return {
      isActionableBug: false,
      summary: `Cancelled/aborted ${resourceType} request to ${url.slice(0, 140)} (${errorText})`,
      severity: 'informational',
      resourceType,
      classification: 'cancelled_or_blocked_client',
    };
  }

  if (isTrackerDomain && (!status || status < 500)) {
    return {
      isActionableBug: false,
      summary: `Third-party analytics/widget/challenge request (${status ?? errorText}) on ${hostname}`,
      severity: 'informational',
      resourceType,
      classification: 'third_party',
    };
  }

  if (typeof status === 'number') {
    if (status >= 500 && isSameOrigin) {
      return {
        isActionableBug: true,
        summary: `HTTP ${status} first-party server failure on ${resourceType}: ${url.slice(0, 160)}`,
        severity: 'critical',
        resourceType,
        classification: 'website_defect',
      };
    }
    if (status >= 500 && ['document', 'script', 'stylesheet', 'xhr', 'fetch'].includes(resourceType)) {
      return {
        isActionableBug: true,
        summary: `HTTP ${status} dependency error on ${resourceType}: ${url.slice(0, 160)}`,
        severity: 'high',
        resourceType,
        classification: 'third_party',
      };
    }
    if (status >= 400 && isSameOrigin) {
      return {
        isActionableBug: true,
        summary: `HTTP ${status} first-party resource error on ${resourceType}: ${url.slice(0, 160)}`,
        severity: status === 404 && (resourceType === 'image' || resourceType === 'font') ? 'medium' : 'high',
        resourceType,
        classification: 'website_defect',
      };
    }
    return {
      isActionableBug: false,
      summary: `Third-party HTTP ${status} (${resourceType}): ${url.slice(0, 140)}`,
      severity: 'informational',
      resourceType,
      classification: 'third_party',
    };
  }

  if (isAborted) {
    return {
      isActionableBug: false,
      summary: `Aborted background request (${resourceType}): ${url.slice(0, 140)}`,
      severity: 'informational',
      resourceType,
      classification: 'cancelled_or_blocked_client',
    };
  }

  if (!isSameOrigin) {
    return {
      isActionableBug: false,
      summary: `Third-party network failure (${errorText || 'failed'}) on ${resourceType}: ${url.slice(0, 140)}`,
      severity: 'informational',
      resourceType,
      classification: 'third_party',
    };
  }

  return {
    isActionableBug: true,
    summary: `First-party network failure (${errorText || 'failed'}) on ${resourceType}: ${url.slice(0, 160)}`,
    severity: 'high',
    resourceType,
    classification: 'website_defect',
  };
}

export interface InteractionTesterDeps {
  scanId: string;
  targetOrigin: string;
  viewportLabel: string;
  evidenceManager: EvidenceManager;
  allowLoopbackForTest?: boolean;
  onProgress: (msg: string) => void;
  nextTestCode: () => string;
  recordTestOutcome: (params: {
    testCase: Omit<TestCaseRecord, 'ownerId' | 'createdAt'>;
    testCode: string;
    status: TestStatus;
    severity: SeverityLevel;
    steps: string[];
    expectedResult: string;
    actualResult: string;
    suggestedResolution: string;
    durationMs: number;
    evidenceId?: string;
    consoleLogs?: string[];
    networkErrors?: string[];
    bug?: Omit<
      BugFindingRecord,
      'id' | 'ownerId' | 'scanRunId' | 'testResultId' | 'createdAt'
    >;
  }) => void;
  dedupeBugKeys: Set<string>;
}

const UNSAFE_BUTTON_LABEL = /(log\s*out|sign\s*out|delete|remove|destroy|pay\s*now|checkout|purchase|buy\s*now|unsubscribe|cancel\s*subscription)/i;

async function ensureUrlAllowed(url: string, allowLoopback?: boolean): Promise<void> {
  if (allowLoopback) return;
  await validateAndResolveTargetUrl(url);
}

export async function runNavigationMenuAudit(params: {
  page: Page;
  pageUrl: string;
  snapshot: PageDiscoverySnapshot;
  deps: InteractionTesterDeps;
}): Promise<{ navDestinationsVerified: number; failedNavDestinations: number }> {
  const { page, pageUrl, snapshot, deps } = params;
  const tcId = `tc_nav_menus_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
  const start = Date.now();
  deps.onProgress(`Testing navigation menus, submenus, and destinations on ${pageUrl}`);

  const menuTriggers = snapshot.controls.filter((c) => c.kind === 'menu-trigger').slice(0, 4);
  const navLinks = snapshot.links.filter((l) => l.source === 'nav' || l.source === 'submenu');

  const observations: string[] = [];
  let expandedCount = 0;
  let brokenTriggerCount = 0;
  let navDestinationsVerified = 0;
  let failedNavDestinations = 0;
  let capturedMenuEvidenceId: string | undefined;
  let failingDestUrl = '';
  let failingDestReason = '';

  for (const trigger of menuTriggers) {
    if (UNSAFE_BUTTON_LABEL.test(trigger.text)) continue;
    try {
      const loc = page.locator(trigger.selector).first();
      if ((await loc.count()) === 0 || !(await loc.isVisible().catch(() => false))) continue;

      const beforeExpanded = await loc.getAttribute('aria-expanded').catch(() => null);
      const beforeUrl = page.url();
      const beforeVisibleLinks = await page
        .evaluate(() => Array.from(document.querySelectorAll('nav a, header a')).filter((a) => {
          const r = a.getBoundingClientRect();
          const s = window.getComputedStyle(a);
          return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 0 && r.height > 0;
        }).length)
        .catch(() => 0);

      await loc.hover({ timeout: 2500 }).catch(() => {});
      await loc.click({ timeout: 3000 }).catch(() => {});
      await page.waitForTimeout(450);

      const afterExpanded = await loc.getAttribute('aria-expanded').catch(() => null);
      const afterUrl = page.url();
      const afterVisibleLinks = await page
        .evaluate(() => Array.from(document.querySelectorAll('nav a, header a')).filter((a) => {
          const r = a.getBoundingClientRect();
          const s = window.getComputedStyle(a);
          return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 0 && r.height > 0;
        }).length)
        .catch(() => 0);

      const stateChanged =
        (beforeExpanded !== null && beforeExpanded !== afterExpanded) ||
        afterExpanded === 'true' ||
        afterUrl !== beforeUrl ||
        afterVisibleLinks > beforeVisibleLinks;

      if (stateChanged) {
        expandedCount += 1;
        observations.push(`Menu "${trigger.text}" (${trigger.selector}) responded cleanly`);
        if (!capturedMenuEvidenceId) {
          const ev = await deps.evidenceManager.captureTargetedElement({
            page,
            pageUrl: afterUrl,
            viewport: deps.viewportLabel,
            label: `Navigation menu interaction (${trigger.text})`,
            evidenceCategory: 'menu-modal',
            interactionStep: `Click/hover nav trigger "${trigger.text}"`,
            testCaseId: tcId,
            selector: trigger.selector,
            highlightColor: '#2563EB',
          });
          capturedMenuEvidenceId = ev?.evidenceId;
        }
        if (afterUrl !== pageUrl) {
          await page.goto(pageUrl, { waitUntil: 'domcontentloaded', timeout: 15_000 }).catch(() => {});
          await page.waitForTimeout(350);
        } else {
          await page.keyboard.press('Escape').catch(() => {});
        }
      } else {
        brokenTriggerCount += 1;
        observations.push(`Trigger "${trigger.text}" (${trigger.selector}) had no observable aria-expanded/submenu/URL change`);
      }
    } catch {
      brokenTriggerCount += 1;
      observations.push(`Trigger "${trigger.text}" failed interaction`);
    }
  }

  // Verify actual navigation destination URL and meaningful rendered content for sampled nav links
  const sampledDestinations = navLinks.filter((l) => l.url !== pageUrl).slice(0, 2);
  for (const dest of sampledDestinations) {
    try {
      await ensureUrlAllowed(dest.url, deps.allowLoopbackForTest);
      const navResp = await page.goto(dest.url, { waitUntil: 'domcontentloaded', timeout: 16_000 });
      const status = navResp?.status() ?? 200;
      await page.waitForTimeout(350);
      const landed = page.url();
      const contentCheck = await page.evaluate(() => {
        const text = (document.body?.innerText || '').replace(/\s+/g, ' ').trim();
        const heading = (document.querySelector('h1, h2')?.textContent || '').trim();
        return {
          title: (document.title || '').trim(),
          textLen: text.length,
          heading,
          looksLike404: /\b(404|page not found|cannot be found|not found)\b/i.test(`${document.title} ${heading}`),
        };
      });

      if (status >= 400 || contentCheck.textLen < 35 || contentCheck.looksLike404) {
        failedNavDestinations += 1;
        failingDestUrl = landed;
        failingDestReason = `HTTP ${status}, contentLen=${contentCheck.textLen}, title="${contentCheck.title.slice(0, 60)}"`;
        observations.push(`Nav link "${dest.text}" -> ${landed} FAILED (${failingDestReason})`);
        if (!capturedMenuEvidenceId) {
          const ev = await deps.evidenceManager.captureViewport({
            page,
            pageUrl: landed,
            viewport: deps.viewportLabel,
            label: `Broken nav destination (${dest.text})`,
            evidenceCategory: 'failure',
            interactionStep: `Follow nav link "${dest.text}" to ${dest.url}`,
            testCaseId: tcId,
            dedupeAcrossScan: false,
          });
          capturedMenuEvidenceId = ev?.evidenceId;
        }
      } else {
        navDestinationsVerified += 1;
        observations.push(`Nav "${dest.text}" -> ${new URL(landed).pathname} verified (HTTP ${status}, ${contentCheck.textLen} chars)`);
      }
    } catch (err) {
      failedNavDestinations += 1;
      failingDestUrl = dest.url;
      failingDestReason = err instanceof Error ? err.message : String(err);
      observations.push(`Nav link "${dest.text}" error: ${failingDestReason}`);
    } finally {
      if (page.url() !== pageUrl) {
        await page.goto(pageUrl, { waitUntil: 'domcontentloaded', timeout: 15_000 }).catch(() => {});
        await page.waitForTimeout(300);
      }
    }
  }

  const routeShort = (() => {
    try {
      return new URL(pageUrl).pathname || '/';
    } catch {
      return pageUrl;
    }
  })();

  // If no navigation landmarks or menu triggers exist on the page, classify honestly as blocked/skipped (never a fabricated bug failure!)
  if (navLinks.length === 0 && menuTriggers.length === 0) {
    deps.recordTestOutcome({
      testCase: {
        id: tcId,
        scanRunId: deps.scanId,
        title: `Header Navigation, Submenu & Route Destination Audit (${routeShort})`,
        category: 'navigation',
        description: 'Verify primary navigation links, dropdown submenu triggers, and sampled destination routes render meaningful content.',
        priority: 'medium',
        proposedBy: 'deterministic',
        targetUrl: pageUrl,
      },
      testCode: deps.nextTestCode(),
      status: 'blocked',
      severity: 'informational',
      steps: [
        `Inspect header/navigation landmarks on ${pageUrl}`,
        'No <header>/<nav> links or menu triggers were rendered in the DOM',
      ],
      expectedResult: 'Primary navigation links and submenu triggers are discoverable when present.',
      actualResult: `No primary navigation links or dropdown triggers were found on ${routeShort}. Navigation destination testing could not be executed.`,
      suggestedResolution: 'Confirm the page finished rendering real content (and was not behind an interstitial or minimal splash screen).',
      durationMs: Date.now() - start,
    });
    return { navDestinationsVerified: 0, failedNavDestinations: 0 };
  }

  const passed =
    failedNavDestinations === 0 &&
    (menuTriggers.length === 0 || expandedCount > 0 || brokenTriggerCount === 0);

  if (!capturedMenuEvidenceId) {
    const ev = await deps.evidenceManager
      .captureViewport({
        page,
        pageUrl,
        viewport: deps.viewportLabel,
        label: `Primary navigation structure (${routeShort})`,
        evidenceCategory: 'menu-modal',
        interactionStep: 'Inspect primary header navigation links and dropdown controls',
        testCaseId: tcId,
      })
      .catch(() => null);
    capturedMenuEvidenceId = ev?.evidenceId;
  }

  const bugKey = `nav:${routeShort}:${failedNavDestinations > 0 ? failingDestUrl : 'triggers'}`;

  deps.recordTestOutcome({
    testCase: {
      id: tcId,
      scanRunId: deps.scanId,
      title: `Header Navigation, Submenu & Route Destination Audit (${routeShort})`,
      category: 'navigation',
      description: 'Verify primary navigation links, dropdown submenu triggers, and sampled destination routes render meaningful content.',
      priority: 'high',
      proposedBy: 'deterministic',
      targetUrl: pageUrl,
    },
    testCode: deps.nextTestCode(),
    status: passed ? 'passed' : 'failed',
    severity: failedNavDestinations > 0 ? 'high' : passed ? 'low' : 'medium',
    steps: [
      `Inspect header/navigation landmarks on ${pageUrl}`,
      `Discovered ${navLinks.length} navigation links and ${menuTriggers.length} menu triggers`,
      'Activate dropdown menu triggers and verify ARIA/submenu visibility transitions',
      `Follow ${sampledDestinations.length} sampled navigation destination(s) and assert HTTP < 400 with meaningful content`,
    ],
    expectedResult: 'Navigation triggers expand cleanly and sampled nav destinations load valid non-empty pages.',
    actualResult: `Catalogued ${navLinks.length} nav/submenu links; ${expandedCount}/${menuTriggers.length} triggers toggled cleanly; ${navDestinationsVerified}/${sampledDestinations.length} destinations verified (${failedNavDestinations} failed). ${observations.slice(0, 4).join(' | ')}`,
    suggestedResolution: passed
      ? 'Navigation landmarks, dropdowns, and destination routes operate cleanly.'
      : 'Repair broken navigation href destinations or dropdown toggle handlers.',
    durationMs: Date.now() - start,
    evidenceId: capturedMenuEvidenceId,
    bug:
      !passed && !deps.dedupeBugKeys.has(bugKey)
        ? (() => {
            deps.dedupeBugKeys.add(bugKey);
            return {
              title:
                failedNavDestinations > 0
                  ? `Broken navigation destination from ${routeShort}`
                  : `Unresponsive navigation menu trigger(s) on ${routeShort}`,
              description:
                failedNavDestinations > 0
                  ? `Following a primary navigation link on ${pageUrl} led to ${failingDestUrl} which failed content/status verification (${failingDestReason}).`
                  : `Interactive menu trigger(s) on ${pageUrl} did not expand submenus or update aria-expanded when activated.`,
              severity: (failedNavDestinations > 0 ? 'high' : 'medium') as SeverityLevel,
              status: 'confirmed' as const,
              category: 'navigation',
              pageUrl: failingDestUrl || pageUrl,
              affectedElement: 'Primary header navigation',
              reproductionSteps: [
                `Open ${pageUrl}`,
                failedNavDestinations > 0
                  ? `Click primary navigation link targeting ${failingDestUrl}`
                  : 'Click collapsed header dropdown/menu trigger',
                'Observe HTTP response, rendered page content, or aria-expanded state',
              ],
              expectedBehavior: 'Navigation triggers expand submenus and links resolve to valid rendered pages.',
              actualBehavior: observations.slice(0, 3).join('; '),
              confidenceLevel: 'high' as const,
              recommendation: 'Fix broken navigation targets and ensure menu triggers update aria-expanded and submenu visibility.',
            };
          })()
        : undefined,
  });

  return { navDestinationsVerified, failedNavDestinations };
}

export async function runPageInteractiveControlsAudit(params: {
  page: Page;
  pageUrl: string;
  snapshot: PageDiscoverySnapshot;
  deps: InteractionTesterDeps;
  maxControlsToTest: number;
}): Promise<{ exercised: number; failedCount: number; eligible: number }> {
  const { page, pageUrl, snapshot, deps, maxControlsToTest } = params;

  const eligibleAll = [
    ...snapshot.controls.filter((c) => c.kind === 'tab'),
    ...snapshot.controls.filter((c) => c.kind === 'accordion'),
    ...snapshot.controls.filter((c) => c.kind === 'modal-trigger'),
    ...snapshot.controls.filter((c) => c.kind === 'select'),
    ...snapshot.controls.filter((c) => c.kind === 'button'),
  ].filter((c) => !UNSAFE_BUTTON_LABEL.test(c.text));

  const prioritized = eligibleAll.slice(0, maxControlsToTest);

  if (prioritized.length === 0) return { exercised: 0, failedCount: 0, eligible: 0 };

  const tcId = `tc_controls_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
  const start = Date.now();
  deps.onProgress(`Testing ${prioritized.length} interactive controls on ${pageUrl}`);

  const testedSummaries: string[] = [];
  let stateChangeCount = 0;
  let errorCount = 0;
  let unresponsiveStatefulCount = 0;
  let controlEvidenceId: string | undefined;
  let firstFailingSelector = '';

  for (const ctrl of prioritized) {
    try {
      const loc = page.locator(ctrl.selector).first();
      if ((await loc.count()) === 0 || !(await loc.isVisible().catch(() => false))) continue;
      const isDisabled = await loc.isDisabled().catch(() => false);
      if (isDisabled) continue;

      const beforeUrl = page.url();
      const beforeState = await page.evaluate((sel) => {
        const el = document.querySelector(sel);
        const visiblePanels = Array.from(document.querySelectorAll('[role="tabpanel"], .tab-pane, .accordion-collapse'))
          .filter((p) => {
            const s = window.getComputedStyle(p);
            return s.display !== 'none' && s.visibility !== 'hidden' && !p.hasAttribute('hidden');
          })
          .map((p) => (p.textContent || '').trim().slice(0, 80))
          .join('|');
        return {
          textLen: (document.body?.innerText || '').length,
          selected: el?.getAttribute('aria-selected'),
          expanded: el?.getAttribute('aria-expanded'),
          modalCount: document.querySelectorAll('[role="dialog"], .modal.show, [aria-modal="true"]').length,
          visiblePanels,
          hasExplicitStateAttr: Boolean(
            el?.hasAttribute('aria-selected') ||
              el?.hasAttribute('aria-expanded') ||
              el?.getAttribute('data-bs-toggle') ||
              el?.getAttribute('data-toggle') ||
              el?.getAttribute('aria-controls'),
          ),
        };
      }, ctrl.selector);

      await loc.scrollIntoViewIfNeeded({ timeout: 2000 }).catch(() => {});

      if (ctrl.kind === 'select') {
        const optValues = await loc.evaluate((s: HTMLSelectElement) =>
          Array.from(s.options).map((o) => o.value).filter(Boolean),
        );
        if (optValues.length > 1) {
          await loc.selectOption(optValues[1]).catch(() => {});
          await page.waitForTimeout(300);
          stateChangeCount += 1;
          testedSummaries.push(`Select "${ctrl.text}" switched value cleanly`);
        }
        continue;
      }

      await loc.click({ timeout: 3500 });
      await page.waitForTimeout(450);

      const afterUrl = page.url();
      const afterState = await page.evaluate((sel) => {
        const el = document.querySelector(sel);
        const visiblePanels = Array.from(document.querySelectorAll('[role="tabpanel"], .tab-pane, .accordion-collapse'))
          .filter((p) => {
            const s = window.getComputedStyle(p);
            return s.display !== 'none' && s.visibility !== 'hidden' && !p.hasAttribute('hidden');
          })
          .map((p) => (p.textContent || '').trim().slice(0, 80))
          .join('|');
        return {
          textLen: (document.body?.innerText || '').length,
          selected: el?.getAttribute('aria-selected'),
          expanded: el?.getAttribute('aria-expanded'),
          modalCount: document.querySelectorAll('[role="dialog"], .modal.show, [aria-modal="true"]').length,
          visiblePanels,
        };
      }, ctrl.selector);

      const changed =
        afterUrl !== beforeUrl ||
        afterState.selected !== beforeState.selected ||
        afterState.expanded !== beforeState.expanded ||
        afterState.modalCount !== beforeState.modalCount ||
        afterState.visiblePanels !== beforeState.visiblePanels ||
        Math.abs(afterState.textLen - beforeState.textLen) > 15;

      // Only treat already-active selected tabs (`aria-selected === 'true'` before click) as non-defect
      const alreadyActiveTab = ctrl.kind === 'tab' && beforeState.selected === 'true';
      const expectedStateChange =
        ctrl.kind === 'tab' ||
        ctrl.kind === 'accordion' ||
        ctrl.kind === 'modal-trigger' ||
        beforeState.hasExplicitStateAttr;

      if (changed) {
        stateChangeCount += 1;
        testedSummaries.push(
          `${ctrl.kind} "${ctrl.text}" (${ctrl.selector}) -> state updated (${afterUrl !== beforeUrl ? `navigated to ${afterUrl}` : 'DOM/ARIA/panel updated'})`,
        );
        if (!controlEvidenceId) {
          const ev = await deps.evidenceManager.captureTargetedElement({
            page,
            pageUrl: afterUrl,
            viewport: deps.viewportLabel,
            label: `Interactive ${ctrl.kind}: ${ctrl.text}`,
            evidenceCategory: afterState.modalCount > beforeState.modalCount ? 'menu-modal' : 'interaction',
            interactionStep: `Click ${ctrl.kind} "${ctrl.text}" (${ctrl.selector})`,
            testCaseId: tcId,
            selector: ctrl.selector,
            highlightColor: '#2563EB',
          });
          controlEvidenceId = ev?.evidenceId;
        }
      } else if (expectedStateChange && !alreadyActiveTab) {
        unresponsiveStatefulCount += 1;
        if (!firstFailingSelector) firstFailingSelector = ctrl.selector;
        testedSummaries.push(
          `${ctrl.kind} "${ctrl.text}" (${ctrl.selector}) FAILED: expected tab/accordion/modal transition did not occur`,
        );
        if (!controlEvidenceId) {
          const ev = await deps.evidenceManager.captureTargetedElement({
            page,
            pageUrl,
            viewport: deps.viewportLabel,
            label: `Unresponsive ${ctrl.kind}: ${ctrl.text}`,
            evidenceCategory: 'failure',
            interactionStep: `Click ${ctrl.kind} "${ctrl.text}" (${ctrl.selector})`,
            testCaseId: tcId,
            selector: ctrl.selector,
            highlightColor: '#EF4444',
            dedupeAcrossScan: false,
          });
          controlEvidenceId = ev?.evidenceId;
        }
      } else {
        testedSummaries.push(`${ctrl.kind} "${ctrl.text}" clicked without exception`);
      }

      if (afterState.modalCount > beforeState.modalCount) {
        await page.keyboard.press('Escape').catch(() => {});
        await page.waitForTimeout(200);
      }
      if (afterUrl !== pageUrl) {
        await page.goto(pageUrl, { waitUntil: 'domcontentloaded', timeout: 15_000 }).catch(() => {});
        await page.waitForTimeout(350);
      }
    } catch (err) {
      errorCount += 1;
      if (!firstFailingSelector) firstFailingSelector = ctrl.selector;
      testedSummaries.push(
        `${ctrl.kind} "${ctrl.text}" interaction error: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  const fileUploadControls = snapshot.controls.filter((c) => c.kind === 'file-input');
  if (fileUploadControls.length > 0) {
    testedSummaries.push(
      `Detected ${fileUploadControls.length} file upload input(s) (${fileUploadControls.map((f) => f.selector).join(', ')})`,
    );
  }

  const routeShort = (() => {
    try {
      return new URL(pageUrl).pathname || '/';
    } catch {
      return pageUrl;
    }
  })();

  const totalFailed = errorCount + unresponsiveStatefulCount;
  const status: TestStatus = totalFailed > 0 ? 'failed' : 'passed';
  const bugKey = `controls:${routeShort}:${firstFailingSelector || 'exec'}`;

  deps.recordTestOutcome({
    testCase: {
      id: tcId,
      scanRunId: deps.scanId,
      title: `Interactive Controls Execution (${routeShort})`,
      category: 'buttons',
      description: `Verify visible tabs, accordions, dropdowns, modals, and buttons respond with expected DOM/ARIA state changes on ${pageUrl}.`,
      priority: 'medium',
      proposedBy: 'deterministic',
      targetUrl: pageUrl,
    },
    testCode: deps.nextTestCode(),
    status,
    severity: status === 'failed' ? 'medium' : 'low',
    steps: [
      `Locate visible interactive elements on ${pageUrl}`,
      `Exercise ${prioritized.length} safe controls (tabs, accordions, selects, modals, buttons)`,
      'Assert URL, ARIA state, modal presence, or tab panel visibility updates after activation',
    ],
    expectedResult: 'Stateful interactive controls produce expected DOM/ARIA/navigation updates without exceptions.',
    actualResult: `${testedSummaries.length} controls exercised (${stateChangeCount} state transitions, ${unresponsiveStatefulCount} unresponsive stateful controls, ${errorCount} click errors). ${testedSummaries.slice(0, 4).join(' | ')}`,
    suggestedResolution:
      status === 'failed'
        ? 'Fix broken event bindings, intercepted overlays, or ARIA state toggles on unresponsive controls.'
        : 'Interactive controls verified with live DOM assertions.',
    durationMs: Date.now() - start,
    evidenceId: controlEvidenceId,
    bug:
      status === 'failed' && !deps.dedupeBugKeys.has(bugKey)
        ? (() => {
            deps.dedupeBugKeys.add(bugKey);
            return {
              title: `Unresponsive or failing interactive control on ${routeShort}`,
              description: `${totalFailed} interactive control(s) on ${pageUrl} threw click errors or failed to transition expected tab/accordion/modal state.`,
              severity: 'medium' as SeverityLevel,
              status: errorCount > 0 ? ('confirmed' as const) : ('potential' as const),
              category: 'buttons',
              pageUrl,
              affectedElement: firstFailingSelector || 'Interactive button/tab/accordion',
              reproductionSteps: [
                `Open ${pageUrl}`,
                `Click control ${firstFailingSelector || '(see test log)'}`,
                'Observe ARIA attributes, panel content, or clickability',
              ],
              expectedBehavior: 'Control responds smoothly and updates visible UI or ARIA state.',
              actualBehavior: testedSummaries.slice(0, 3).join('; '),
              confidenceLevel: errorCount > 0 ? ('high' as const) : ('medium' as const),
              recommendation: 'Verify JS click listeners, pointer-events layering, and tab/accordion target IDs.',
            };
          })()
        : undefined,
  });

  return { exercised: testedSummaries.length, failedCount: totalFailed, eligible: eligibleAll.length };
}

export async function runSearchWorkflowAudit(params: {
  page: Page;
  searchPageUrl: string;
  searchInput: { selector: string; placeholder: string; name: string };
  deps: InteractionTesterDeps;
}): Promise<void> {
  const { page, searchPageUrl, searchInput, deps } = params;
  const tcId = `tc_search_workflow_${Date.now()}`;
  const start = Date.now();
  deps.onProgress(`Testing search workflow on ${searchPageUrl}`);

  try {
    if (page.url() !== searchPageUrl) {
      await ensureUrlAllowed(searchPageUrl, deps.allowLoopbackForTest);
      await page.goto(searchPageUrl, { waitUntil: 'domcontentloaded', timeout: 20_000 });
      await page.waitForTimeout(550);
    }

    const inputLoc = page.locator(searchInput.selector).first();
    if ((await inputLoc.count()) === 0 || !(await inputLoc.isVisible().catch(() => false))) {
      const searchToggle = page
        .locator('button[aria-label*="search" i], a[href*="search" i], [class*="search" i] button')
        .first();
      if ((await searchToggle.count()) > 0 && (await searchToggle.isVisible().catch(() => false))) {
        await searchToggle.click({ timeout: 3000 }).catch(() => {});
        await page.waitForTimeout(450);
      }
    }

    if ((await inputLoc.count()) === 0 || !(await inputLoc.isVisible().catch(() => false))) {
      deps.recordTestOutcome({
        testCase: {
          id: tcId,
          scanRunId: deps.scanId,
          title: 'Search Bar Interaction & Results Verification',
          category: 'search',
          description: 'Submit search query and verify actual result list or meaningful empty state.',
          priority: 'high',
          proposedBy: 'deterministic',
          targetUrl: searchPageUrl,
        },
        testCode: deps.nextTestCode(),
        status: 'blocked',
        severity: 'low',
        steps: [`Locate search input ${searchInput.selector} on ${searchPageUrl}`],
        expectedResult: 'Search input becomes visible and accepts queries.',
        actualResult: 'Search input was collapsed or hidden and could not be focused automatically.',
        suggestedResolution: 'Ensure search toggle buttons expose an accessible visible input control.',
        durationMs: Date.now() - start,
      });
      return;
    }

    const dynamicQuery = await page.evaluate(() => {
      const candidates = Array.from(document.querySelectorAll('h1, h2, h3, [class*="title" i]'))
        .map((n) => (n.textContent || '').trim())
        .join(' ')
        .split(/\s+/)
        .map((w) => w.replace(/[^a-zA-Z]/g, ''))
        .filter((w) => w.length >= 4 && w.length <= 12 && !/^(home|menu|login|search|more|page)$/i.test(w));
      return candidates[0] || 'test';
    });

    const beforeUrl = page.url();
    const beforeBodyLen = await page.evaluate(() => (document.body?.innerText || '').length);

    await inputLoc.scrollIntoViewIfNeeded().catch(() => {});
    await inputLoc.click({ timeout: 3000 });
    await inputLoc.fill(dynamicQuery);
    await page.keyboard.press('Enter');
    await page.waitForLoadState('domcontentloaded', { timeout: 10_000 }).catch(() => {});
    await page.waitForTimeout(1400);

    const afterUrl = page.url();
    const searchEval = await page.evaluate((q) => {
      const text = (document.body?.innerText || '').replace(/\s+/g, ' ').trim();
      const lower = text.toLowerCase();
      const qLower = q.toLowerCase();
      const resultItemsCount = document.querySelectorAll(
        '[class*="result" i] a, [class*="search" i] li, [class*="card" i], main ul li a, article',
      ).length;
      const hasEmptyStateMsg =
        /(no results|nothing found|0 results|no matches|did not match|couldn.?t find)/i.test(lower);
      const hasQueryReflected = lower.includes(qLower) || window.location.search.toLowerCase().includes(qLower);
      return {
        bodyLen: text.length,
        resultItemsCount,
        hasEmptyStateMsg,
        hasQueryReflected,
        title: document.title,
      };
    }, dynamicQuery);

    const verifiedResultsOrEmpty =
      searchEval.hasQueryReflected && (searchEval.resultItemsCount > 0 || searchEval.hasEmptyStateMsg);
    const uiChanged = afterUrl !== beforeUrl || Math.abs(searchEval.bodyLen - beforeBodyLen) > 30;
    const passed = verifiedResultsOrEmpty || uiChanged;

    const searchEv = await deps.evidenceManager.captureViewport({
      page,
      pageUrl: afterUrl,
      viewport: deps.viewportLabel,
      label: `Search results state for "${dynamicQuery}"`,
      evidenceCategory: 'interaction',
      interactionStep: `Enter "${dynamicQuery}" in ${searchInput.selector} and press Enter`,
      testCaseId: tcId,
      dedupeAcrossScan: false,
    });

    deps.recordTestOutcome({
      testCase: {
        id: tcId,
        scanRunId: deps.scanId,
        title: `Search Bar Execution & Result Rendering ("${dynamicQuery}")`,
        category: 'search',
        description: 'Enter a query into site search and verify rendered result items or empty-state UI.',
        priority: 'high',
        proposedBy: 'deterministic',
        targetUrl: afterUrl,
      },
      testCode: deps.nextTestCode(),
      status: passed ? 'passed' : 'failed',
      severity: passed ? 'low' : 'medium',
      steps: [
        `Focus search input ${searchInput.selector} on ${searchPageUrl}`,
        `Enter query "${dynamicQuery}" and submit via Enter`,
        'Verify route change, query reflection, result items, or explicit empty-state message',
      ],
      expectedResult: 'Search displays relevant result cards/links or an explicit empty-state message.',
      actualResult: `URL transitioned ${beforeUrl} -> ${afterUrl}; queryReflected=${searchEval.hasQueryReflected}, candidateResultElements=${searchEval.resultItemsCount}, emptyState=${searchEval.hasEmptyStateMsg}.`,
      suggestedResolution: passed
        ? 'Search workflow rendered cleanly.'
        : 'Ensure submitting the search form navigates to a search results route or updates a live results container.',
      durationMs: Date.now() - start,
      evidenceId: searchEv?.evidenceId,
      bug: !passed
        ? {
            title: 'Search submission produced no observable results or empty-state feedback',
            description: `Submitting "${dynamicQuery}" into ${searchInput.selector} on ${searchPageUrl} left URL unchanged (${afterUrl}) with no reflected query or result update.`,
            severity: 'medium',
            status: 'confirmed',
            category: 'search',
            pageUrl: searchPageUrl,
            affectedElement: searchInput.selector,
            reproductionSteps: [
              `Navigate to ${searchPageUrl}`,
              `Type "${dynamicQuery}" into ${searchInput.selector}`,
              'Press Enter and observe page',
            ],
            expectedBehavior: 'Search results list or empty-state message appears.',
            actualBehavior: 'No route change, query reflection, or result container update observed.',
            confidenceLevel: 'medium',
            recommendation: 'Bind form submit handler and render clear search feedback/empty states.',
          }
        : undefined,
    });
  } catch (err) {
    deps.recordTestOutcome({
      testCase: {
        id: tcId,
        scanRunId: deps.scanId,
        title: 'Search Bar Execution & Result Rendering',
        category: 'search',
        description: 'Submit query into discovered search bar and verify results.',
        priority: 'medium',
        proposedBy: 'deterministic',
        targetUrl: searchPageUrl,
      },
      testCode: deps.nextTestCode(),
      status: 'blocked',
      severity: 'low',
      steps: [`Locate search input ${searchInput.selector}`],
      expectedResult: 'Search workflow completes cleanly.',
      actualResult: `Search check encountered execution blocker: ${err instanceof Error ? err.message : String(err)}`,
      suggestedResolution: 'Verify search input selector stability and hydration.',
      durationMs: Date.now() - start,
    });
  }
}

export async function runBrokenMediaAndConsoleAndNetworkChecks(params: {
  page: Page;
  pageUrl: string;
  pageWindowStartTime: number;
  consoleErrors: string[];
  pageErrors: string[];
  actionableNetworkErrors: Array<{ summary: string; severity: SeverityLevel; resourceType?: string }>;
  deps: InteractionTesterDeps;
}): Promise<{ imagesEvaluated: number; brokenImages: number }> {
  const {
    page,
    pageUrl,
    pageWindowStartTime,
    consoleErrors,
    pageErrors,
    actionableNetworkErrors,
    deps,
  } = params;
  const routeShort = (() => {
    try {
      return new URL(pageUrl).pathname || '/';
    } catch {
      return pageUrl;
    }
  })();

  // 1. Broken Images Audit (wait for image settlement first so timing & decode assertions reflect real rendering!)
  const imgStart = Date.now();
  const imgTcId = `tc_media_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
  const imgAudit = await page
    .evaluate(async () => {
      const imgs = Array.from(document.querySelectorAll('img'));
      // Wait up to 1.5s for any pending visible images to finish decoding
      await Promise.race([
        Promise.all(
          imgs.slice(0, 25).map((img) => {
            if (img.complete) return Promise.resolve();
            return new Promise<void>((res) => {
              img.addEventListener('load', () => res(), { once: true });
              img.addEventListener('error', () => res(), { once: true });
              setTimeout(() => res(), 1200);
            });
          }),
        ),
        new Promise((r) => setTimeout(r, 1500)),
      ]);

      const broken: Array<{ src: string; selector: string; alt: string }> = [];
      let totalEvaluated = 0;

      imgs.forEach((img, idx) => {
        const src = (img.currentSrc || img.getAttribute('src') || '').trim();
        if (!src || src.startsWith('data:image/svg+xml')) return;
        const rect = img.getBoundingClientRect();
        if (rect.width === 0 && rect.height === 0 && !img.complete) return;
        totalEvaluated += 1;
        if (img.complete && img.naturalWidth === 0) {
          const selector = img.id ? `#${img.id}` : `img:nth-of-type(${idx + 1})`;
          broken.push({
            src: src.slice(0, 180),
            selector,
            alt: (img.getAttribute('alt') || '').slice(0, 60),
          });
        }
      });

      return { totalEvaluated, broken: broken.slice(0, 8) };
    })
    .catch(() => ({
      totalEvaluated: 0,
      broken: [] as Array<{ src: string; selector: string; alt: string }>,
    }));

  const imgDurationMs = Math.max(10, Date.now() - imgStart);

  if (imgAudit.broken.length > 0) {
    const firstBroken = imgAudit.broken[0];
    const bugKey = `broken_img:${firstBroken.src.slice(0, 100)}`;
    const brokenEv = await deps.evidenceManager.captureTargetedElement({
      page,
      pageUrl,
      viewport: deps.viewportLabel,
      label: `Broken image asset on ${routeShort}`,
      evidenceCategory: 'failure',
      interactionStep: `Highlight broken <img> (${firstBroken.selector}) on ${pageUrl}`,
      testCaseId: imgTcId,
      selector: firstBroken.selector,
      highlightColor: '#EF4444',
      dedupeAcrossScan: false,
    });

    deps.recordTestOutcome({
      testCase: {
        id: imgTcId,
        scanRunId: deps.scanId,
        title: `Media & Image Integrity (${routeShort})`,
        category: 'visual',
        description: `Verify all rendered <img> elements decode cleanly with naturalWidth > 0 on ${pageUrl}.`,
        priority: 'medium',
        proposedBy: 'deterministic',
        targetUrl: pageUrl,
      },
      testCode: deps.nextTestCode(),
      status: 'failed',
      severity: 'medium',
      steps: [
        `Await image decoding and inspect ${imgAudit.totalEvaluated} images on ${pageUrl}`,
        'Check complete && naturalWidth === 0 for each asset',
      ],
      expectedResult: 'All visible image elements load cleanly.',
      actualResult: `Detected ${imgAudit.broken.length} broken image(s) out of ${imgAudit.totalEvaluated} checked: ${imgAudit.broken.map((b) => b.src).join(', ')}`,
      suggestedResolution: 'Fix broken CDN/image URLs, CORS headers, or fallback placeholders.',
      durationMs: imgDurationMs,
      evidenceId: brokenEv?.evidenceId,
      bug: !deps.dedupeBugKeys.has(bugKey)
        ? (() => {
            deps.dedupeBugKeys.add(bugKey);
            return {
              title: `Broken image asset detected on ${routeShort}`,
              description: `${imgAudit.broken.length} rendered image(s) failed to decode (naturalWidth === 0) on ${pageUrl}. Example URL: ${firstBroken.src}`,
              severity: 'medium' as SeverityLevel,
              status: 'confirmed' as const,
              category: 'visual',
              pageUrl,
              affectedElement: firstBroken.selector,
              reproductionSteps: [
                `Open ${pageUrl}`,
                `Scroll to image element ${firstBroken.selector}`,
                'Inspect img.naturalWidth in DOM',
              ],
              expectedBehavior: 'Image loads and renders with naturalWidth > 0.',
              actualBehavior: `Image reported complete=true, naturalWidth=0 (${firstBroken.src}).`,
              confidenceLevel: 'high' as const,
              recommendation: 'Verify image asset path, CDN availability, and lazy-load src attributes.',
            };
          })()
        : undefined,
    });
  } else if (imgAudit.totalEvaluated > 0 && (pageUrl === deps.targetOrigin + '/' || routeShort === '/')) {
    deps.recordTestOutcome({
      testCase: {
        id: imgTcId,
        scanRunId: deps.scanId,
        title: `Media & Image Integrity (${routeShort})`,
        category: 'visual',
        description: `Verify rendered images load properly on ${pageUrl}.`,
        priority: 'low',
        proposedBy: 'deterministic',
        targetUrl: pageUrl,
      },
      testCode: deps.nextTestCode(),
      status: 'passed',
      severity: 'low',
      steps: [`Await decode and inspect ${imgAudit.totalEvaluated} rendered images on ${pageUrl}`],
      expectedResult: 'All evaluated images load with naturalWidth > 0.',
      actualResult: `All ${imgAudit.totalEvaluated} evaluated images rendered cleanly on ${pageUrl}.`,
      suggestedResolution: 'No remediation required.',
      durationMs: imgDurationMs,
    });
  }

  // 2. Runtime JS / Console Errors captured over full page observation window
  const observationWindowMs = Math.max(15, Date.now() - pageWindowStartTime);
  if (pageErrors.length > 0 || consoleErrors.length > 0) {
    const combined = [...pageErrors, ...consoleErrors];
    const sigKey = `console:${combined[0].slice(0, 90)}`;
    if (!deps.dedupeBugKeys.has(sigKey)) {
      deps.dedupeBugKeys.add(sigKey);
      const cTcId = `tc_console_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
      const ev = await deps.evidenceManager.captureViewport({
        page,
        pageUrl,
        viewport: deps.viewportLabel,
        label: `Runtime console/JS error on ${routeShort}`,
        evidenceCategory: 'failure',
        interactionStep: `Capture page state where console/JS exception triggered on ${pageUrl}`,
        testCaseId: cTcId,
        dedupeAcrossScan: false,
      });

      const hasUncaught = pageErrors.length > 0;
      deps.recordTestOutcome({
        testCase: {
          id: cTcId,
          scanRunId: deps.scanId,
          title: `Runtime JavaScript & Console Health (${routeShort})`,
          category: 'console',
          description: `Capture uncaught page errors and console.error messages across full observation window on ${pageUrl}.`,
          priority: hasUncaught ? 'high' : 'medium',
          proposedBy: 'deterministic',
          targetUrl: pageUrl,
        },
        testCode: deps.nextTestCode(),
        status: 'failed',
        severity: hasUncaught ? 'high' : 'medium',
        steps: [`Attach listeners before navigation and observe ${routeShort} over ${observationWindowMs}ms`],
        expectedResult: 'Zero uncaught runtime exceptions or console.error entries.',
        actualResult: `Captured ${pageErrors.length} uncaught JS exception(s) and ${consoleErrors.length} console.error entry/entries on ${pageUrl}.`,
        suggestedResolution: 'Inspect stack traces, guard null references, and resolve failing script calls.',
        durationMs: observationWindowMs,
        evidenceId: ev?.evidenceId,
        consoleLogs: combined.slice(0, 12),
        bug: {
          title: hasUncaught
            ? `Uncaught JavaScript exception on ${routeShort}`
            : `Console errors recorded on ${routeShort}`,
          description: `During exploration of ${pageUrl}, Playwright captured ${pageErrors.length} uncaught pageerror(s) and ${consoleErrors.length} console error(s). First entry: ${combined[0].slice(0, 220)}`,
          severity: hasUncaught ? 'high' : 'medium',
          status: hasUncaught ? 'confirmed' : 'potential',
          category: 'console',
          pageUrl,
          affectedElement: 'Window / JavaScript runtime',
          reproductionSteps: [
            `Navigate to ${pageUrl}`,
            'Open browser DevTools Console',
            'Observe runtime error messages during initial load and interaction',
          ],
          expectedBehavior: 'Page loads and runs interactions without uncaught JS exceptions.',
          actualBehavior: combined[0].slice(0, 350),
          browserLogs: combined.slice(0, 8),
          confidenceLevel: hasUncaught ? 'high' : 'medium',
          recommendation: 'Resolve the root JS exception or third-party integration failure and add error boundaries.',
        },
      });
    }
  }

  // 3. Actionable Network Errors observed across full page window
  if (actionableNetworkErrors.length > 0) {
    const topIssue = actionableNetworkErrors[0];
    const netKey = `net:${topIssue.summary.slice(0, 90)}`;
    if (!deps.dedupeBugKeys.has(netKey)) {
      deps.dedupeBugKeys.add(netKey);
      const nTcId = `tc_network_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
      const ev = await deps.evidenceManager.captureViewport({
        page,
        pageUrl,
        viewport: deps.viewportLabel,
        label: `HTTP/network resource failure on ${routeShort}`,
        evidenceCategory: 'failure',
        interactionStep: `Capture page state experiencing failed network request on ${pageUrl}`,
        testCaseId: nTcId,
        dedupeAcrossScan: false,
      });

      deps.recordTestOutcome({
        testCase: {
          id: nTcId,
          scanRunId: deps.scanId,
          title: `Functional Network & API Integrity (${routeShort})`,
          category: 'network',
          description: `Monitor functional document, API, script, stylesheet, and media requests over full observation window on ${pageUrl}.`,
          priority: 'high',
          proposedBy: 'deterministic',
          targetUrl: pageUrl,
        },
        testCode: deps.nextTestCode(),
        status: 'failed',
        severity: topIssue.severity,
        steps: [`Capture HTTP >= 400 and functional request errors on ${pageUrl} over ${observationWindowMs}ms`],
        expectedResult: 'All first-party documents, scripts, styles, and API endpoints return HTTP < 400.',
        actualResult: `Detected ${actionableNetworkErrors.length} functional network error(s). First: ${topIssue.summary}`,
        suggestedResolution: 'Fix broken API endpoints, missing static bundles, or server 5xx errors.',
        durationMs: observationWindowMs,
        evidenceId: ev?.evidenceId,
        networkErrors: actionableNetworkErrors.map((e) => e.summary).slice(0, 12),
        bug: {
          title: `Failed functional network request on ${routeShort}`,
          description: `Page ${pageUrl} triggered ${actionableNetworkErrors.length} actionable HTTP/network failure(s). Primary failure: ${topIssue.summary}`,
          severity: topIssue.severity,
          status: 'confirmed',
          category: 'network',
          pageUrl,
          affectedElement: `Network ${topIssue.resourceType || 'resource'} request`,
          reproductionSteps: [
            `Open ${pageUrl} with DevTools Network tab`,
            'Filter for Status >= 400 or failed requests',
            `Inspect failed ${topIssue.resourceType || 'resource'} call`,
          ],
          expectedBehavior: 'All functional resources load with HTTP 2xx/3xx status.',
          actualBehavior: topIssue.summary,
          browserLogs: actionableNetworkErrors.map((e) => e.summary).slice(0, 8),
          confidenceLevel: 'high',
          recommendation: 'Ensure endpoint routes, CDN assets, and CORS headers resolve with 2xx responses.',
        },
      });
    }
  }

  return {
    imagesEvaluated: imgAudit.totalEvaluated,
    brokenImages: imgAudit.broken.length,
  };
}

export async function runAccessibilityAuditOnPage(params: {
  page: Page;
  pageUrl: string;
  deps: InteractionTesterDeps;
}): Promise<boolean> {
  const { page, pageUrl, deps } = params;
  const tcId = `tc_a11y_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
  const start = Date.now();
  const routeShort = (() => {
    try {
      return new URL(pageUrl).pathname || '/';
    } catch {
      return pageUrl;
    }
  })();
  deps.onProgress(`Running WCAG accessibility scan (axe-core) on ${routeShort}`);

  try {
    // Only execute axe-core once real page content is present (never on blank/interstitial pages)
    const contentLen = await page
      .evaluate(() => (document.body?.innerText || '').replace(/\s+/g, ' ').trim().length)
      .catch(() => 0);
    if (contentLen < 25) {
      deps.recordTestOutcome({
        testCase: {
          id: tcId,
          scanRunId: deps.scanId,
          title: `WCAG 2.1 Accessibility Audit (${routeShort})`,
          category: 'accessibility',
          description: `Execute axe-core automated WCAG checks on ${pageUrl}.`,
          priority: 'medium',
          proposedBy: 'deterministic',
          targetUrl: pageUrl,
        },
        testCode: deps.nextTestCode(),
        status: 'blocked',
        severity: 'informational',
        steps: [`Verify real DOM content loaded on ${pageUrl} before running axe-core`],
        expectedResult: 'axe-core evaluates the real rendered webpage.',
        actualResult: `Accessibility audit skipped/blocked because rendered page content was empty or unavailable (${contentLen} chars).`,
        suggestedResolution: 'Ensure the target page loads without anti-bot challenges or blank shells before auditing accessibility.',
        durationMs: Date.now() - start,
      });
      return false;
    }

    await page.addScriptTag({ path: axeCorePath });
    const axeResults = (await page.evaluate(async () => {
      const w = window as unknown as {
        axe?: {
          run: () => Promise<{
            violations: Array<{
              id: string;
              impact: string | null;
              help: string;
              helpUrl: string;
              nodes: Array<{ target: string[]; failureSummary?: string }>;
            }>;
          }>;
        };
      };
      if (!w.axe) return { violations: [] };
      return w.axe.run();
    })) as {
      violations: Array<{
        id: string;
        impact: string | null;
        help: string;
        helpUrl: string;
        nodes: Array<{ target: string[]; failureSummary?: string }>;
      }>;
    };

    const serious = axeResults.violations.filter((v) => v.impact === 'critical' || v.impact === 'serious');
    const moderate = axeResults.violations.filter((v) => v.impact === 'moderate' || v.impact === 'minor');
    const firstSerious = serious[0] || axeResults.violations[0];
    const firstSelector = firstSerious?.nodes?.[0]?.target?.[0];

    let a11yEvId: string | undefined;
    if (serious.length > 0 && firstSelector) {
      const ev = await deps.evidenceManager.captureTargetedElement({
        page,
        pageUrl,
        viewport: deps.viewportLabel,
        label: `WCAG ${firstSerious.id} violation on ${routeShort}`,
        evidenceCategory: 'accessibility',
        interactionStep: `Highlight axe-core WCAG violation (${firstSerious.id}) on ${pageUrl}`,
        testCaseId: tcId,
        selector: firstSelector,
        highlightColor: '#F59E0B',
        dedupeAcrossScan: false,
      });
      a11yEvId = ev?.evidenceId;
    }

    const passed = serious.length === 0;
    const bugKey = firstSerious ? `a11y:${firstSerious.id}:${routeShort}` : '';

    deps.recordTestOutcome({
      testCase: {
        id: tcId,
        scanRunId: deps.scanId,
        title: `WCAG 2.1 Accessibility Audit (${routeShort})`,
        category: 'accessibility',
        description: `Execute axe-core automated WCAG accessibility checks on ${pageUrl}.`,
        priority: 'high',
        proposedBy: 'deterministic',
        targetUrl: pageUrl,
      },
      testCode: deps.nextTestCode(),
      status: passed ? 'passed' : 'failed',
      severity: serious.some((v) => v.impact === 'critical')
        ? 'high'
        : serious.length > 0
          ? 'medium'
          : 'low',
      steps: [
        `Inject axe-core engine on ${pageUrl}`,
        'Run WCAG 2.1 A/AA automated rule assertions',
        'Inspect critical, serious, and moderate violations',
      ],
      expectedResult: 'Zero critical or serious WCAG accessibility violations.',
      actualResult: `axe-core detected ${serious.length} critical/serious and ${moderate.length} moderate/minor rule violation(s) on ${pageUrl}.`,
      suggestedResolution: firstSerious
        ? `Fix "${firstSerious.help}" (${firstSerious.id}) and review ${firstSerious.helpUrl}.`
        : 'Automated WCAG checks passed; supplement with manual keyboard navigation checks.',
      durationMs: Date.now() - start,
      evidenceId: a11yEvId,
      bug:
        !passed && firstSerious && !deps.dedupeBugKeys.has(bugKey)
          ? (() => {
              deps.dedupeBugKeys.add(bugKey);
              return {
                title: `WCAG Accessibility: ${firstSerious.help} (${routeShort})`,
                description: `axe-core identified ${serious.length} serious/critical WCAG violation(s) on ${pageUrl}. Top rule "${firstSerious.id}" (${firstSerious.impact || 'serious'}) affects ${firstSerious.nodes.length} node(s).`,
                severity: (firstSerious.impact === 'critical' ? 'high' : 'medium') as SeverityLevel,
                status: 'confirmed' as const,
                category: 'accessibility',
                pageUrl,
                affectedElement: firstSelector || 'DOM accessibility node',
                reproductionSteps: [
                  `Open ${pageUrl}`,
                  'Run axe-core or Lighthouse Accessibility audit',
                  `Inspect rule "${firstSerious.id}" on selector ${firstSelector || '(see axe output)'}`,
                ],
                expectedBehavior: 'Interactive and semantic DOM elements satisfy WCAG 2.1 AA requirements.',
                actualBehavior:
                  firstSerious.nodes?.[0]?.failureSummary ||
                  `${firstSerious.help} (${firstSerious.nodes.length} affected elements)`,
                confidenceLevel: 'high' as const,
                recommendation: `Address ${firstSerious.id} per ${firstSerious.helpUrl} and validate with screen-reader/keyboard navigation.`,
              };
            })()
          : undefined,
    });
    return true;
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    const isInfraErr = /target closed|context closed|execution context|browser has been closed/i.test(errMsg);
    deps.recordTestOutcome({
      testCase: {
        id: tcId,
        scanRunId: deps.scanId,
        title: `WCAG 2.1 Accessibility Audit (${routeShort})`,
        category: 'accessibility',
        description: `Execute axe-core automated WCAG checks on ${pageUrl}.`,
        priority: 'medium',
        proposedBy: 'deterministic',
        targetUrl: pageUrl,
      },
      testCode: deps.nextTestCode(),
      status: 'blocked',
      severity: 'informational',
      steps: [`Inject axe-core script on ${pageUrl}`],
      expectedResult: 'axe-core evaluates page accessibility rules.',
      actualResult: isInfraErr
        ? `Infrastructure issue: browser execution context closed or unavailable while auditing ${pageUrl} (${errMsg}).`
        : `CSP or script injection policy blocked axe-core on ${pageUrl}: ${errMsg}`,
      suggestedResolution: isInfraErr
        ? 'Retry the scan once browser resources stabilize.'
        : 'Run axe-core via browser extension or relaxed CSP in staging.',
      durationMs: Date.now() - start,
    });
    return false;
  }
}

export async function runResponsiveViewportSuite(params: {
  context: BrowserContext;
  urlsToCheck: string[];
  viewportMode: ViewportMode;
  deps: InteractionTesterDeps;
}): Promise<string[]> {
  const { context, urlsToCheck, viewportMode, deps } = params;
  const targets: Array<{ name: string; width: number; height: number }> = [];

  if (viewportMode === 'all' || viewportMode === 'desktop') {
    targets.push({ name: 'desktop', width: 1440, height: 900 });
  }
  if (viewportMode === 'all' || viewportMode === 'tablet') {
    targets.push({ name: 'tablet', width: 768, height: 1024 });
  }
  if (viewportMode === 'all' || viewportMode === 'mobile') {
    targets.push({ name: 'mobile', width: 390, height: 844 });
  }

  const testedNames: string[] = [];

  for (const vp of targets) {
    testedNames.push(`${vp.name} (${vp.width}x${vp.height})`);
    for (const targetUrl of urlsToCheck) {
      const vpTcId = `tc_resp_${vp.name}_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
      const vpStart = Date.now();
      const routeShort = (() => {
        try {
          return new URL(targetUrl).pathname || '/';
        } catch {
          return targetUrl;
        }
      })();
      deps.onProgress(`Testing ${vp.name} (${vp.width}px) layout on ${routeShort}`);

      const vpPage = await context.newPage();
      try {
        await ensureUrlAllowed(targetUrl, deps.allowLoopbackForTest);
        await vpPage.setViewportSize({ width: vp.width, height: vp.height });
        await vpPage.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 20_000 });
        await waitForMeaningfulRender(vpPage, routeShort === '/');

        const layoutMetrics = await vpPage.evaluate(() => {
          const docWidth = document.documentElement.scrollWidth;
          const winWidth = window.innerWidth;
          const overflowPx = Math.max(0, docWidth - winWidth);

          let offendingSelector = '';
          const describeSel = (el: Element): string =>
            el.id
              ? `#${el.id}`
              : `${el.tagName.toLowerCase()}${el.className && typeof el.className === 'string' ? '.' + el.className.trim().split(/\s+/).slice(0, 2).join('.') : ''}`;

          if (overflowPx > 8) {
            for (const el of Array.from(document.querySelectorAll('body *'))) {
              const r = el.getBoundingClientRect();
              if (r.width > 0 && r.right > winWidth + 8) {
                offendingSelector = describeSel(el);
                break;
              }
            }
          }

          // Check overflowing <img> assets beyond viewport or container
          const overflowingImages: string[] = [];
          for (const img of Array.from(document.querySelectorAll('img')).slice(0, 40)) {
            const s = window.getComputedStyle(img);
            if (s.display === 'none' || s.visibility === 'hidden') continue;
            const r = img.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0) continue;
            const parentRect = img.parentElement?.getBoundingClientRect();
            if (r.right > winWidth + 8 || (parentRect && parentRect.width > 0 && r.width > parentRect.width + 12)) {
              overflowingImages.push(describeSel(img));
            }
          }

          // Check horizontally clipped text containers
          let clippedContainers = 0;
          let clippedSample = '';
          for (const el of Array.from(document.querySelectorAll('header *, main h1, main h2, main p, nav a, .btn, button')).slice(0, 80)) {
            const s = window.getComputedStyle(el);
            if (s.display === 'none' || s.visibility === 'hidden') continue;
            if ((s.overflowX === 'hidden' || s.overflowX === 'clip') && el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 16) {
              clippedContainers += 1;
              if (!clippedSample) clippedSample = describeSel(el);
            }
          }

          // Check overlapping visible header/nav links
          let overlapCount = 0;
          let overlapSample = '';
          const navItems = Array.from(document.querySelectorAll('header a, header button, nav a, nav button'))
            .filter((el) => {
              const s = window.getComputedStyle(el);
              const r = el.getBoundingClientRect();
              return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 4 && r.height > 4;
            })
            .slice(0, 25)
            .map((el) => ({ sel: describeSel(el), rect: el.getBoundingClientRect() }));

          for (let i = 0; i < navItems.length; i += 1) {
            for (let j = i + 1; j < navItems.length; j += 1) {
              const a = navItems[i].rect;
              const b = navItems[j].rect;
              const interX = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
              const interY = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
              if (interX > 6 && interY > 6) {
                overlapCount += 1;
                if (!overlapSample) overlapSample = `${navItems[i].sel} overlaps ${navItems[j].sel}`;
                break;
              }
            }
            if (overlapCount >= 3) break;
          }

          // Check unreadable micro font sizes (< 10px on visible body/nav text)
          let tinyTextCount = 0;
          for (const el of Array.from(document.querySelectorAll('p, li, a, button')).slice(0, 80)) {
            const s = window.getComputedStyle(el);
            const r = el.getBoundingClientRect();
            if (s.display === 'none' || s.visibility === 'hidden' || r.width === 0 || r.height === 0) continue;
            const txt = (el.textContent || '').trim();
            if (txt.length < 3) continue;
            const fs = parseFloat(s.fontSize || '14');
            if (Number.isFinite(fs) && fs < 10) {
              tinyTextCount += 1;
            }
          }

          return {
            docWidth,
            winWidth,
            overflowPx,
            offendingSelector,
            overflowingImages: overflowingImages.slice(0, 4),
            clippedContainers,
            clippedSample,
            overlapCount,
            overlapSample,
            tinyTextCount,
          };
        });

        // Test responsive hamburger/mobile menu toggle when present at mobile/tablet sizes
        let mobileMenuNote = '';
        let mobileMenuBroken = false;
        if (vp.name === 'mobile' || vp.name === 'tablet') {
          const toggleSel = await vpPage.evaluate(() => {
            const candidates = Array.from(
              document.querySelectorAll(
                'button[aria-label*="menu" i], button[aria-label*="navigation" i], .navbar-toggler, .menu-toggle, button[class*="hamburger" i], header button[aria-expanded]',
              ),
            );
            for (const c of candidates) {
              const s = window.getComputedStyle(c);
              const r = c.getBoundingClientRect();
              if (s.display !== 'none' && s.visibility !== 'hidden' && r.width > 0 && r.height > 0) {
                if (c.id && /^[a-zA-Z][\w-]*$/.test(c.id)) return `#${c.id}`;
                return c.className && typeof c.className === 'string'
                  ? `button.${c.className.trim().split(/\s+/)[0]}`
                  : 'header button';
              }
            }
            return '';
          });

          if (toggleSel) {
            const btn = vpPage.locator(toggleSel).first();
            const beforeExp = await btn.getAttribute('aria-expanded').catch(() => null);
            const beforeVisibleNav = await vpPage
              .evaluate(() => Array.from(document.querySelectorAll('nav a, header ul a')).filter((a) => {
                const s = window.getComputedStyle(a);
                const r = a.getBoundingClientRect();
                return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 0 && r.height > 0;
              }).length)
              .catch(() => 0);
            await btn.click({ timeout: 2500 }).catch(() => {});
            await vpPage.waitForTimeout(300);
            const afterExp = await btn.getAttribute('aria-expanded').catch(() => null);
            const afterVisibleNav = await vpPage
              .evaluate(() => Array.from(document.querySelectorAll('nav a, header ul a')).filter((a) => {
                const s = window.getComputedStyle(a);
                const r = a.getBoundingClientRect();
                return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 0 && r.height > 0;
              }).length)
              .catch(() => 0);

            if (afterExp === 'true' || afterExp !== beforeExp || afterVisibleNav > beforeVisibleNav) {
              mobileMenuNote = `Responsive menu toggle (${toggleSel}) opened cleanly (${beforeVisibleNav}->${afterVisibleNav} visible links).`;
            } else {
              mobileMenuBroken = true;
              mobileMenuNote = `Responsive menu toggle (${toggleSel}) did not expand menu or expose navigation links.`;
            }
          }
        }

        const hasOverflow = layoutMetrics.overflowPx > 10;
        const hasImageOverflow = layoutMetrics.overflowingImages.length > 0;
        const hasOverlap = layoutMetrics.overlapCount > 0;
        const failed = hasOverflow || hasImageOverflow || hasOverlap || mobileMenuBroken;

        // ALWAYS capture a dedicated screenshot per (page, viewport) — never reuse desktop screenshot for mobile/tablet!
        const ev =
          (hasOverflow && layoutMetrics.offendingSelector) || (hasImageOverflow && layoutMetrics.overflowingImages[0])
            ? await deps.evidenceManager.captureTargetedElement({
                page: vpPage,
                pageUrl: targetUrl,
                viewport: `${vp.name} (${vp.width}x${vp.height})`,
                label: `${vp.name} responsive issue on ${routeShort}`,
                evidenceCategory: 'responsive',
                interactionStep: `Inspect ${vp.name} (${vp.width}x${vp.height}) layout on ${routeShort}`,
                testCaseId: vpTcId,
                selector: layoutMetrics.offendingSelector || layoutMetrics.overflowingImages[0],
                highlightColor: '#EF4444',
                dedupeAcrossScan: false,
              })
            : await deps.evidenceManager.captureViewport({
                page: vpPage,
                pageUrl: targetUrl,
                viewport: `${vp.name} (${vp.width}x${vp.height})`,
                label: `${vp.name} viewport screenshot (${vp.width}x${vp.height}) on ${routeShort}`,
                evidenceCategory: 'responsive',
                interactionStep: `Verify ${vp.name} (${vp.width}x${vp.height}) layout & readability on ${targetUrl}`,
                testCaseId: vpTcId,
                dedupeAcrossScan: false,
              });

        const detailParts: string[] = [
          `width=${layoutMetrics.docWidth}px/${layoutMetrics.winWidth}px (overflow=${layoutMetrics.overflowPx}px)`,
        ];
        if (layoutMetrics.overflowingImages.length > 0) {
          detailParts.push(`overflowingImages=${layoutMetrics.overflowingImages.join(',')}`);
        }
        if (layoutMetrics.clippedContainers > 0) {
          detailParts.push(`clippedContainers=${layoutMetrics.clippedContainers} (${layoutMetrics.clippedSample})`);
        }
        if (layoutMetrics.overlapCount > 0) {
          detailParts.push(`overlappingNav=${layoutMetrics.overlapCount} (${layoutMetrics.overlapSample})`);
        }
        if (layoutMetrics.tinyTextCount > 0) {
          detailParts.push(`microTextNodes(<10px)=${layoutMetrics.tinyTextCount}`);
        }
        if (mobileMenuNote) detailParts.push(mobileMenuNote);

        const bugKey = `resp:${vp.name}:${routeShort}`;
        deps.recordTestOutcome({
          testCase: {
            id: vpTcId,
            scanRunId: deps.scanId,
            title: `Responsive Layout — ${vp.name.toUpperCase()} (${routeShort})`,
            category: 'responsive',
            description: `Verify horizontal fit, image containment, nav usability, non-overlapping controls, and readability at ${vp.width}x${vp.height} on ${targetUrl}.`,
            priority: vp.name === 'mobile' ? 'high' : 'medium',
            proposedBy: 'deterministic',
            targetUrl,
          },
          testCode: deps.nextTestCode(),
          status: failed ? 'failed' : 'passed',
          severity: hasOverflow || mobileMenuBroken ? 'medium' : failed ? 'medium' : 'low',
          steps: [
            `Set viewport to ${vp.width}x${vp.height}`,
            `Load ${targetUrl} and wait for image/layout settlement`,
            'Check horizontal scrollWidth, image container overflow, clipped containers, nav overlap, text readability, and responsive menu toggle',
          ],
          expectedResult: 'Content and images fit within viewport width without overlap, clipping, or broken mobile navigation.',
          actualResult: detailParts.join(' | '),
          suggestedResolution: failed
            ? 'Constrain wide elements/images with max-width: 100%, wrap nav items cleanly, and verify mobile menu drawer toggles.'
            : 'Responsive layout fits within viewport cleanly.',
          durationMs: Date.now() - vpStart,
          evidenceId: ev?.evidenceId,
          bug:
            failed && !deps.dedupeBugKeys.has(bugKey)
              ? (() => {
                  deps.dedupeBugKeys.add(bugKey);
                  return {
                    title: `${vp.name} responsive defect on ${routeShort}`,
                    description: `At ${vp.width}x${vp.height} on ${targetUrl}, responsive checks flagged: ${detailParts.join('; ')}.`,
                    severity: 'medium' as SeverityLevel,
                    status: 'confirmed' as const,
                    category: 'responsive',
                    pageUrl: targetUrl,
                    affectedElement:
                      layoutMetrics.offendingSelector ||
                      layoutMetrics.overflowingImages[0] ||
                      layoutMetrics.overlapSample ||
                      'Responsive layout container',
                    reproductionSteps: [
                      `Open ${targetUrl}`,
                      `Set viewport to ${vp.width}x${vp.height}`,
                      'Inspect horizontal overflow, image sizing, overlapping nav items, and mobile menu toggle',
                    ],
                    expectedBehavior: 'All elements fit within viewport bounds with usable navigation.',
                    actualBehavior: detailParts.join('; '),
                    confidenceLevel: 'high' as const,
                    recommendation: 'Apply responsive CSS media queries, max-width: 100% on media, and working mobile menu state.',
                  };
                })()
              : undefined,
        });
      } catch {
        // Ignore transient viewport close
      } finally {
        await vpPage.close().catch(() => {});
      }
    }
  }

  return testedNames;
}

export function extractActionableForms(snapshot: PageDiscoverySnapshot): PageDiscoverySnapshot['forms'] {
  return snapshot.forms.filter((f) => !f.hasPassword && !f.hasSearch);
}
