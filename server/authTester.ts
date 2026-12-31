import type { Page } from 'playwright';
import type {
  BugFindingRecord,
  SeverityLevel,
  TestCaseRecord,
  TestResultRecord,
  TestStatus,
} from '../src/types/qa.ts';
import type { EvidenceManager } from './evidenceManager.ts';
import { validateAndResolveTargetUrl } from './security.ts';

export interface AuthSurfaceCandidate {
  url: string;
  sourcePageUrl: string;
  triggerSelector?: string;
  triggerText: string;
}

export interface AuthTestOutcome {
  authDetected: boolean;
  authSurfaceUrls: string[];
  credentialsSupplied: boolean;
  authStatus?: 'not_detected' | 'partially_tested' | 'blocked' | 'verified' | 'unavailable';
  checksExecuted: string[];
  summary: string;
}

export interface AuthTesterContext {
  scanId: string;
  viewportLabel: string;
  page: Page;
  evidenceManager: EvidenceManager;
  authCandidates: AuthSurfaceCandidate[];
  allowLoopbackForTest?: boolean;
  credentials?: {
    username?: string;
    password?: string;
  };
  onProgress?: (interaction: string) => void;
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
  nextTestCode: () => string;
}

const NO_CREDENTIAL_NOTICE = 'Authentication requires authorized test credentials.';

async function ensureAuthUrlAllowed(url: string, allowLoopback?: boolean): Promise<void> {
  if (allowLoopback) return;
  await validateAndResolveTargetUrl(url);
}

export async function runAuthenticationSuite(ctx: AuthTesterContext): Promise<AuthTestOutcome> {
  const { page, evidenceManager, authCandidates, credentials } = ctx;
  const hasCredentials = Boolean(credentials?.username?.trim() && credentials?.password?.trim());
  const checksExecuted: string[] = [];
  const authSurfaceUrls = Array.from(new Set(authCandidates.map((c) => c.url))).slice(0, 8);

  if (authCandidates.length === 0) {
    // Probe whether any common auth route exists cleanly or confirm none exposed
    const tcId = `tc_auth_discovery_${Date.now()}`;
    ctx.onProgress?.('Checking page tree for authentication surfaces');
    ctx.recordTestOutcome({
      testCase: {
        id: tcId,
        scanRunId: ctx.scanId,
        title: 'Authentication Surface Discovery',
        category: 'auth',
        description: 'Detect login, registration, password reset, and protected route controls.',
        priority: 'medium',
        proposedBy: 'deterministic',
        targetUrl: page.url(),
      },
      testCode: ctx.nextTestCode(),
      status: 'passed',
      severity: 'informational',
      steps: [
        'Inspect discovered pages, headers, footers, and forms for login or registration controls.',
      ],
      expectedResult: 'Any exposed authentication forms or links are catalogued and tested safely.',
      actualResult: 'No public authentication form or login entry point was exposed in the crawled pages.',
      suggestedResolution: hasCredentials
        ? 'Supply a direct login page URL in scan instructions if authentication lives on a separate SSO subdomain.'
        : 'No action needed unless authentication is expected on this domain.',
      durationMs: 250,
    });

    return {
      authDetected: false,
      authSurfaceUrls: [],
      credentialsSupplied: hasCredentials,
      authStatus: 'not_detected',
      checksExecuted: ['Authentication surface scan across crawled pages (none detected)'],
      summary: 'No public authentication form or login link detected across the crawled pages.',
    };
  }

  // Prefer explicit login/signin surface over register/forgot-password
  const sortedCandidates = [...authCandidates].sort((a, b) => {
    const score = (c: AuthSurfaceCandidate) => {
      const s = `${c.triggerText} ${c.url}`.toLowerCase();
      if (/log\s*in|sign\s*in|login|signin/.test(s)) return 10;
      if (/account|auth/.test(s)) return 6;
      if (/register|sign\s*up/.test(s)) return 4;
      return 2;
    };
    return score(b) - score(a);
  });

  const primary = sortedCandidates[0];
  const secondarySignup = sortedCandidates.find((c) =>
    /register|sign\s*up|create account/i.test(`${c.triggerText} ${c.url}`),
  );
  const secondaryReset = sortedCandidates.find((c) =>
    /forgot|reset/i.test(`${c.triggerText} ${c.url}`),
  );

  const startedAt = Date.now();
  const tcFormId = `tc_auth_surface_${Date.now()}`;
  ctx.onProgress?.(`Testing authentication surface: ${primary.url}`);

  let loginUrl = primary.url;
  let httpStatus = 200;
  let openedLoginSurface = false;

  try {
    if (primary.url && primary.url !== page.url()) {
      await ensureAuthUrlAllowed(primary.url, ctx.allowLoopbackForTest);
      const resp = await page.goto(primary.url, { waitUntil: 'domcontentloaded', timeout: 20_000 });
      httpStatus = resp?.status() ?? 200;
      await ensureAuthUrlAllowed(page.url(), ctx.allowLoopbackForTest);
      await page.waitForTimeout(800);
      loginUrl = page.url();
      openedLoginSurface = httpStatus < 400;
    } else if (primary.triggerSelector) {
      const loc = page.locator(primary.triggerSelector).first();
      if ((await loc.count()) > 0 && (await loc.isVisible().catch(() => false))) {
        await loc.click({ timeout: 5000 }).catch(() => {});
        await page.waitForTimeout(900);
        loginUrl = page.url();
        openedLoginSurface = true;
      }
    } else {
      openedLoginSurface = true;
    }
  } catch (err) {
    const ev = await evidenceManager.captureViewport({
      page,
      pageUrl: primary.url,
      viewport: ctx.viewportLabel,
      label: `Authentication route unreachable (${primary.url})`,
      evidenceCategory: 'auth',
      interactionStep: `Navigate to login entry ${primary.url}`,
      testCaseId: tcFormId,
    });
    const detail = err instanceof Error ? err.message : String(err);
    ctx.recordTestOutcome({
      testCase: {
        id: tcFormId,
        scanRunId: ctx.scanId,
        title: 'Authentication Entry Navigation & Form Rendering',
        category: 'auth',
        description: 'Open discovered authentication entry and inspect form controls.',
        priority: 'high',
        proposedBy: 'deterministic',
        targetUrl: primary.url,
      },
      testCode: ctx.nextTestCode(),
      status: 'blocked',
      severity: 'medium',
      steps: [`Open discovered auth trigger "${primary.triggerText}" (${primary.url})`],
      expectedResult: 'Authentication surface loads cleanly without errors.',
      actualResult: `Could not complete navigation to auth entry: ${detail}. ${NO_CREDENTIAL_NOTICE}`,
      suggestedResolution:
        'Verify the login page is reachable from public routes or check whether an external SSO provider redirected outside the origin.',
      durationMs: Date.now() - startedAt,
      evidenceId: ev?.evidenceId,
    });

    return {
      authDetected: true,
      authSurfaceUrls,
      credentialsSupplied: hasCredentials,
      authStatus: 'blocked',
      checksExecuted: [`Attempted auth navigation to ${primary.url} (redirected or unreachable)`],
      summary: `Authentication entry detected (${primary.url}), but navigation could not stay on same-origin login form (${detail}). ${NO_CREDENTIAL_NOTICE}`,
    };
  }

  // Inspect auth form DOM
  const formInspect = await page.evaluate(() => {
    const passwordInput = document.querySelector('input[type="password"]') as HTMLInputElement | null;
    const form = passwordInput?.closest('form') || document.querySelector('form');
    const userInput = (
      form?.querySelector(
        'input[type="email"], input[name*="email" i], input[name*="user" i], input[name*="login" i], input[type="text"]',
      ) ||
      document.querySelector(
        'input[type="email"], input[name*="email" i], input[name*="user" i], input[name*="login" i]',
      )
    ) as HTMLInputElement | null;

    const submitBtn = (
      form?.querySelector('button[type="submit"], input[type="submit"], button:not([type])') ||
      document.querySelector('button[type="submit"], button')
    ) as HTMLElement | null;

    const hasLabelFor = (el: HTMLInputElement | null): boolean => {
      if (!el) return false;
      if (el.getAttribute('aria-label') || el.getAttribute('aria-labelledby')) return true;
      if (el.id && document.querySelector(`label[for="${CSS.escape(el.id)}"]`)) return true;
      if (el.closest('label')) return true;
      return Boolean(el.getAttribute('placeholder'));
    };

    const toggleBtn = form?.querySelector(
      'button[aria-label*="password" i], button[aria-label*="show" i], button[class*="eye" i], [role="button"][aria-label*="show" i]',
    ) as HTMLElement | null;

    const bodyText = (document.body?.innerText || '').toLowerCase();
    const mentionsExternalSso =
      /(continue with google|sign in with google|continue with facebook|continue with apple|sso|oauth)/i.test(
        bodyText,
      );

    return {
      httpOk: true,
      hasPasswordField: Boolean(passwordInput),
      passwordTypeMasked: passwordInput?.type === 'password',
      hasUserField: Boolean(userInput),
      userFieldType: userInput?.type || '',
      userFieldHasLabel: hasLabelFor(userInput),
      passwordHasLabel: hasLabelFor(passwordInput),
      hasSubmitButton: Boolean(submitBtn),
      submitText: (submitBtn?.textContent || submitBtn?.getAttribute('value') || '').trim().slice(0, 40),
      hasVisibilityToggle: Boolean(toggleBtn),
      mentionsExternalSso,
      pageTitle: (document.title || '').trim().slice(0, 140),
    };
  });

  if (httpStatus >= 400 || (!formInspect.hasPasswordField && !formInspect.mentionsExternalSso && !openedLoginSurface)) {
    const ev = await evidenceManager.captureViewport({
      page,
      pageUrl: loginUrl,
      viewport: ctx.viewportLabel,
      label: `Authentication route failure (HTTP ${httpStatus})`,
      evidenceCategory: 'auth',
      interactionStep: `Open login page ${loginUrl}`,
      testCaseId: tcFormId,
    });
    ctx.recordTestOutcome({
      testCase: {
        id: tcFormId,
        scanRunId: ctx.scanId,
        title: 'Authentication Page Render & Form Controls',
        category: 'auth',
        description: 'Verify login page renders usable email/username, masked password, and submit controls.',
        priority: 'high',
        proposedBy: 'deterministic',
        targetUrl: loginUrl,
      },
      testCode: ctx.nextTestCode(),
      status: 'failed',
      severity: 'high',
      steps: [`Navigate to ${loginUrl}`, 'Inspect HTTP status and authentication form DOM'],
      expectedResult: 'Login page loads with HTTP < 400 and renders usable credential controls.',
      actualResult: `Login route returned HTTP ${httpStatus} or did not expose login controls.`,
      suggestedResolution: 'Ensure the advertised login link routes to an active authentication form.',
      durationMs: Date.now() - startedAt,
      evidenceId: ev?.evidenceId,
      bug: {
        title: `Authentication entry returned HTTP ${httpStatus} or missing login form`,
        description: `Navigating to "${primary.triggerText}" (${loginUrl}) failed to render a functional authentication form (HTTP ${httpStatus}).`,
        severity: 'high',
        status: 'confirmed',
        category: 'auth',
        pageUrl: loginUrl,
        affectedElement: primary.triggerSelector || 'Authentication form',
        reproductionSteps: [
          `Open ${primary.sourcePageUrl}`,
          `Follow authentication trigger "${primary.triggerText}" to ${loginUrl}`,
          'Observe HTTP response and rendered controls',
        ],
        expectedBehavior: 'A working sign-in page or OAuth login dialog should appear cleanly.',
        actualBehavior: `HTTP ${httpStatus}; passwordField=${formInspect.hasPasswordField}, ssoDetected=${formInspect.mentionsExternalSso}.`,
        confidenceLevel: 'high',
        recommendation: 'Verify login route availability, auth middleware redirects, and form hydration.',
      },
    });
    return {
      authDetected: true,
      authSurfaceUrls,
      credentialsSupplied: hasCredentials,
      authStatus: 'blocked',
      checksExecuted: [`Checked login route ${loginUrl} (HTTP ${httpStatus})`],
      summary: `Authentication entry at ${loginUrl} returned HTTP ${httpStatus} or lacked login inputs.`,
    };
  }

  checksExecuted.push(`Verified auth surface rendering at ${loginUrl}`);
  if (formInspect.hasPasswordField) {
    checksExecuted.push(
      `Password masking=${formInspect.passwordTypeMasked}, accessibleLabels=${formInspect.userFieldHasLabel && formInspect.passwordHasLabel}`,
    );
  }

  // Test visibility toggle if present
  let toggleResultNote = 'No password visibility toggle control present.';
  if (formInspect.hasVisibilityToggle && formInspect.hasPasswordField) {
    try {
      const toggleLoc = page
        .locator(
          'button[aria-label*="password" i], button[aria-label*="show" i], button[class*="eye" i], [role="button"][aria-label*="show" i]',
        )
        .first();
      await toggleLoc.click({ timeout: 3000 });
      await page.waitForTimeout(250);
      const afterType = await page.locator('input[type="password"], input[type="text"]').first().getAttribute('type');
      toggleResultNote = `Password visibility toggle clicked (input type switched to "${afterType || 'unknown'}").`;
      checksExecuted.push(toggleResultNote);
      await toggleLoc.click({ timeout: 2000 }).catch(() => {});
    } catch {
      toggleResultNote = 'Password visibility toggle detected but could not be activated.';
    }
  }

  // Capture form screenshot first
  const authFormEv = await evidenceManager.captureTargetedElement({
    page,
    pageUrl: loginUrl,
    viewport: ctx.viewportLabel,
    label: `Login form inspection (${new URL(loginUrl).pathname})`,
    evidenceCategory: 'auth',
    interactionStep: 'Inspect login form controls, masking, and labels',
    testCaseId: tcFormId,
    selector: formInspect.hasPasswordField ? 'input[type="password"]' : 'form',
    highlightColor: '#2563EB',
  });

  // 1. Test Empty Submit & Invalid Email Validation (strictly safe negative checks)
  if (formInspect.hasPasswordField && formInspect.hasSubmitButton) {
    const valTcId = `tc_auth_validation_${Date.now()}`;
    const valStart = Date.now();
    ctx.onProgress?.(`Testing login form empty & invalid email validation on ${loginUrl}`);

    let emptyValidationFeedback = '';
    let invalidEmailFeedback = '';
    let stayedOnLoginPage = true;

    try {
      // Clear any prefilled inputs safely and submit empty
      const submitLoc = page
        .locator('form button[type="submit"], form input[type="submit"], form button:not([type])')
        .first();
      if ((await submitLoc.count()) > 0 && (await submitLoc.isVisible().catch(() => false))) {
        await submitLoc.click({ timeout: 4000 }).catch(() => {});
        await page.waitForTimeout(600);
        stayedOnLoginPage = page.url() === loginUrl || /(login|signin|auth)/i.test(page.url());
        emptyValidationFeedback = await page.evaluate(() => {
          const invalidCount = document.querySelectorAll('input:invalid').length;
          const errNodes = Array.from(
            document.querySelectorAll('[role="alert"], [aria-live], .error, .error-message, [class*="error" i], [class*="invalid" i]'),
          )
            .map((n) => (n.textContent || '').replace(/\s+/g, ' ').trim())
            .filter((t) => t.length > 2)
            .slice(0, 3);
          return `HTML5 invalid fields=${invalidCount}${errNodes.length ? `; alerts: ${errNodes.join(' | ')}` : ''}`;
        });
      }

      // Test invalid email syntax if user/email field exists
      if (formInspect.hasUserField) {
        const userLoc = page
          .locator(
            'form input[type="email"], form input[name*="email" i], form input[name*="user" i], form input[type="text"]',
          )
          .first();
        if ((await userLoc.count()) > 0 && (await userLoc.isVisible().catch(() => false))) {
          await userLoc.fill('invalid-email-format');
          await submitLoc.click({ timeout: 4000 }).catch(() => {});
          await page.waitForTimeout(500);
          invalidEmailFeedback = await page.evaluate(() => {
            const invalidCount = document.querySelectorAll('input:invalid').length;
            const errNodes = Array.from(
              document.querySelectorAll('[role="alert"], [aria-live], .error, .error-message, [class*="error" i]'),
            )
              .map((n) => (n.textContent || '').replace(/\s+/g, ' ').trim())
              .filter((t) => t.length > 2)
              .slice(0, 3);
            return `HTML5 invalid fields=${invalidCount}${errNodes.length ? `; alerts: ${errNodes.join(' | ')}` : ''}`;
          });
          await userLoc.fill('').catch(() => {});
        }
      }
    } catch {
      // Safe fallback note
    }

    const valEv = await evidenceManager.captureViewport({
      page,
      pageUrl: loginUrl,
      viewport: ctx.viewportLabel,
      label: `Login form validation behavior (${new URL(loginUrl).pathname})`,
      evidenceCategory: 'validation',
      interactionStep: 'Submit empty login form and invalid email syntax to verify client validation',
      testCaseId: valTcId,
    });

    checksExecuted.push(`Tested empty login submit & invalid email validation (${emptyValidationFeedback || 'checked'})`);

    const validationPassed =
      stayedOnLoginPage &&
      (emptyValidationFeedback.includes('HTML5 invalid fields=') ||
        emptyValidationFeedback.includes('alerts:') ||
        invalidEmailFeedback.includes('alerts:'));

    ctx.recordTestOutcome({
      testCase: {
        id: valTcId,
        scanRunId: ctx.scanId,
        title: 'Login Form Required Field & Format Validation',
        category: 'auth',
        description:
          'Verify login form prevents empty submission and reports clear validation errors without navigating into protected state.',
        priority: 'high',
        proposedBy: 'deterministic',
        targetUrl: loginUrl,
      },
      testCode: ctx.nextTestCode(),
      status: stayedOnLoginPage ? 'passed' : 'failed',
      severity: stayedOnLoginPage ? 'low' : 'high',
      steps: [
        `Open login surface at ${loginUrl}`,
        'Submit empty login form without entering credentials',
        'Enter malformed identifier "invalid-email-format" and trigger validation',
      ],
      expectedResult: 'Form blocks empty/invalid submission and remains unauthenticated.',
      actualResult: `Stayed on login route=${stayedOnLoginPage}. Empty submit: ${emptyValidationFeedback || 'no visible DOM alert'}. Invalid format: ${invalidEmailFeedback || 'n/a'}. ${toggleResultNote}`,
      suggestedResolution: validationPassed
        ? 'Ensure server-side auth endpoints enforce identical validation constraints.'
        : 'Add explicit accessible inline validation messages ([role="alert"] / aria-invalid) when login inputs are empty.',
      durationMs: Date.now() - valStart,
      evidenceId: valEv?.evidenceId || authFormEv?.evidenceId,
      bug: !stayedOnLoginPage
        ? {
            title: 'Empty login submission triggered unexpected navigation',
            description: 'Submitting an empty authentication form navigated away from the login surface instead of showing validation errors.',
            severity: 'high',
            status: 'confirmed',
            category: 'auth',
            pageUrl: loginUrl,
            affectedElement: 'form button[type="submit"]',
            reproductionSteps: [
              `Navigate to ${loginUrl}`,
              'Leave login inputs blank and click Submit',
            ],
            expectedBehavior: 'Validation error displayed while remaining on login page.',
            actualBehavior: `Browser navigated to ${page.url()} after empty login submit.`,
            confidenceLevel: 'medium',
            recommendation: 'Validate required credentials client-side and return HTTP 400/422 cleanly on empty submissions.',
          }
        : undefined,
    });
  }

  // 2. Check Sign-up & Forgot Password secondary flows (availability check)
  if (secondarySignup?.url && secondarySignup.url !== loginUrl) {
    const regTcId = `tc_auth_register_nav_${Date.now()}`;
    const regStart = Date.now();
    try {
      await ensureAuthUrlAllowed(secondarySignup.url, ctx.allowLoopbackForTest);
      const rResp = await page.goto(secondarySignup.url, { waitUntil: 'domcontentloaded', timeout: 15_000 });
      const rStatus = rResp?.status() ?? 200;
      const regEv = await evidenceManager.captureViewport({
        page,
        pageUrl: page.url(),
        viewport: ctx.viewportLabel,
        label: `Registration / Sign-up route (${new URL(page.url()).pathname})`,
        evidenceCategory: 'auth',
        interactionStep: `Navigate to registration route ${secondarySignup.url}`,
        testCaseId: regTcId,
      });
      checksExecuted.push(`Verified registration route ${secondarySignup.url} (HTTP ${rStatus})`);
      ctx.recordTestOutcome({
        testCase: {
          id: regTcId,
          scanRunId: ctx.scanId,
          title: 'Registration / Sign-Up Route Availability',
          category: 'auth',
          description: 'Verify registration/sign-up flow loads without broken routes.',
          priority: 'medium',
          proposedBy: 'deterministic',
          targetUrl: secondarySignup.url,
        },
        testCode: ctx.nextTestCode(),
        status: rStatus < 400 ? 'passed' : 'failed',
        severity: rStatus < 400 ? 'low' : 'high',
        steps: [`Navigate to discovered registration link ${secondarySignup.url}`],
        expectedResult: 'Sign-up route loads cleanly (HTTP < 400).',
        actualResult: `Registration route responded HTTP ${rStatus} at ${page.url()}.`,
        suggestedResolution:
          rStatus >= 400 ? 'Fix broken sign-up route or authentication redirect configuration.' : 'No defect found.',
        durationMs: Date.now() - regStart,
        evidenceId: regEv?.evidenceId,
      });
    } catch {
      // ignore unreachable external SSO signup redirect
    }
  }

  if (secondaryReset?.url && secondaryReset.url !== loginUrl) {
    const resetTcId = `tc_auth_reset_nav_${Date.now()}`;
    const resetStart = Date.now();
    try {
      await ensureAuthUrlAllowed(secondaryReset.url, ctx.allowLoopbackForTest);
      const rsResp = await page.goto(secondaryReset.url, { waitUntil: 'domcontentloaded', timeout: 15_000 });
      const rsStatus = rsResp?.status() ?? 200;
      checksExecuted.push(`Verified password reset route ${secondaryReset.url} (HTTP ${rsStatus})`);
      ctx.recordTestOutcome({
        testCase: {
          id: resetTcId,
          scanRunId: ctx.scanId,
          title: 'Password Reset Flow Availability',
          category: 'auth',
          description: 'Verify forgot-password / reset flow route loads cleanly.',
          priority: 'medium',
          proposedBy: 'deterministic',
          targetUrl: secondaryReset.url,
        },
        testCode: ctx.nextTestCode(),
        status: rsStatus < 400 ? 'passed' : 'failed',
        severity: rsStatus < 400 ? 'low' : 'medium',
        steps: [`Navigate to password reset route ${secondaryReset.url}`],
        expectedResult: 'Password reset page responds with HTTP < 400.',
        actualResult: `Password reset route responded HTTP ${rsStatus}.`,
        suggestedResolution:
          rsStatus >= 400 ? 'Verify password recovery route availability.' : 'No defect found.',
        durationMs: Date.now() - resetStart,
      });
    } catch {
      // ignore external redirect
    }
  }

  // 3. Authenticated Login Verification (ONLY if authorized credentials were explicitly supplied)
  if (!hasCredentials) {
    const gatedTcId = `tc_auth_gated_${Date.now()}`;
    ctx.recordTestOutcome({
      testCase: {
        id: gatedTcId,
        scanRunId: ctx.scanId,
        title: 'Authenticated Session & Logout Verification',
        category: 'auth',
        description: 'Verify authenticated sign-in, protected session persistence, and logout controls.',
        priority: 'high',
        proposedBy: 'deterministic',
        targetUrl: loginUrl,
      },
      testCode: ctx.nextTestCode(),
      status: 'blocked',
      severity: 'informational',
      steps: [
        `Confirmed authentication entry at ${loginUrl}`,
        'Check whether authorized test credentials were supplied for this scan session',
      ],
      expectedResult: 'Authenticated session flow tested using authorized test credentials.',
      actualResult: `${NO_CREDENTIAL_NOTICE} Public login controls, masking, and form validation were inspected without attempting brute-force or unauthorized access.`,
      suggestedResolution:
        'Provide temporary, dedicated test account credentials in New Scan -> Optional Test Auth Credentials to verify authenticated workflows.',
      durationMs: Date.now() - startedAt,
      evidenceId: authFormEv?.evidenceId,
    });

    return {
      authDetected: true,
      authSurfaceUrls,
      credentialsSupplied: false,
      authStatus: 'partially_tested',
      checksExecuted,
      summary: `Authentication surfaces detected (${authSurfaceUrls.join(', ')}). Partially tested: public login controls, password masking, and negative validation were verified; authenticated sign-in/session flow is blocked because ${NO_CREDENTIAL_NOTICE}`,
    };
  }

  // Navigate back to loginUrl and test supplied credentials safely (never log/emit password!)
  const authExecTcId = `tc_auth_login_exec_${Date.now()}`;
  const execStart = Date.now();
  ctx.onProgress?.(`Executing authorized login test on ${loginUrl}`);
  try {
    if (page.url() !== loginUrl) {
      await ensureAuthUrlAllowed(loginUrl, ctx.allowLoopbackForTest);
      await page.goto(loginUrl, { waitUntil: 'domcontentloaded', timeout: 20_000 });
      await page.waitForTimeout(600);
    }

    const userField = page
      .locator('input[type="email"], input[name*="email" i], input[name*="user" i], input[type="text"]')
      .first();
    const passField = page.locator('input[type="password"]').first();
    const submitBtn = page
      .locator('form button[type="submit"], form input[type="submit"], form button:not([type])')
      .first();

    if ((await userField.count()) === 0 || (await passField.count()) === 0) {
      throw new Error('Could not locate username and password inputs on login page.');
    }

    await userField.fill(credentials!.username!);
    await passField.fill(credentials!.password!);
    await submitBtn.click({ timeout: 5000 });
    await page.waitForLoadState('domcontentloaded', { timeout: 10_000 }).catch(() => {});
    await page.waitForTimeout(1800);

    const postUrl = page.url();
    const postAuthCheck = await page.evaluate(() => {
      const hasPass = Boolean(document.querySelector('input[type="password"]'));
      const logoutVisible = Boolean(
        Array.from(document.querySelectorAll('a, button')).find((el) =>
          /log\s*out|sign\s*out|logout|signout/i.test(
            `${el.textContent || ''} ${el.getAttribute('href') || ''}`,
          ),
        ),
      );
      const alertText = Array.from(document.querySelectorAll('[role="alert"], .error, .alert-danger'))
        .map((n) => (n.textContent || '').replace(/\s+/g, ' ').trim())
        .filter(Boolean)
        .slice(0, 2)
        .join(' | ');
      return { hasPass, logoutVisible, alertText };
    });

    const loginSucceeded =
      !postAuthCheck.alertText &&
      (postUrl !== loginUrl || !postAuthCheck.hasPass || postAuthCheck.logoutVisible);

    const postEv = await evidenceManager.captureViewport({
      page,
      pageUrl: postUrl,
      viewport: ctx.viewportLabel,
      label: loginSucceeded
        ? 'Authenticated session state after login'
        : 'Login failure feedback after submitting supplied credentials',
      evidenceCategory: 'auth',
      interactionStep: 'Submit supplied test account credentials and inspect post-login state',
      testCaseId: authExecTcId,
      dedupeAcrossScan: false,
    });

    checksExecuted.push(
      loginSucceeded
        ? `Authenticated login succeeded (redirected/updated to ${postUrl}, logoutVisible=${postAuthCheck.logoutVisible})`
        : `Authenticated login did not succeed (${postAuthCheck.alertText || 'remained on login form'})`,
    );

    ctx.recordTestOutcome({
      testCase: {
        id: authExecTcId,
        scanRunId: ctx.scanId,
        title: 'Authorized User Sign-In & Session Transition',
        category: 'auth',
        description: 'Submit supplied session credentials and verify authenticated session state.',
        priority: 'critical',
        proposedBy: 'deterministic',
        targetUrl: loginUrl,
      },
      testCode: ctx.nextTestCode(),
      status: loginSucceeded ? 'passed' : 'failed',
      severity: loginSucceeded ? 'low' : 'high',
      steps: [
        `Open login page ${loginUrl}`,
        'Enter supplied authorized test identifier and password (redacted)',
        'Submit authentication form and verify session transition',
      ],
      expectedResult: 'Valid test credentials establish an authenticated session cleanly.',
      actualResult: loginSucceeded
        ? `Authenticated transition verified (URL=${postUrl}, logoutControlVisible=${postAuthCheck.logoutVisible}).`
        : `Sign-in failed to establish session (${postAuthCheck.alertText || `remained at ${postUrl}`}).`,
      suggestedResolution: loginSucceeded
        ? 'Verify session timeout and CSRF token rotation policies in production.'
        : 'Inspect authentication error feedback, CSRF protection, and credential verification handlers.',
      durationMs: Date.now() - execStart,
      evidenceId: postEv?.evidenceId,
      bug: !loginSucceeded
        ? {
            title: 'Supplied test credentials failed to complete sign-in flow',
            description: `Submitting the supplied test credentials at ${loginUrl} did not transition to an authenticated state (${postAuthCheck.alertText || 'no session transition observed'}).`,
            severity: 'high',
            status: 'confirmed',
            category: 'auth',
            pageUrl: loginUrl,
            affectedElement: 'Authentication form',
            reproductionSteps: [
              `Open ${loginUrl}`,
              'Enter valid test account credentials (redacted)',
              'Click Sign In / Submit',
            ],
            expectedBehavior: 'Browser establishes an authenticated session or reveals profile/logout controls.',
            actualBehavior: postAuthCheck.alertText || `Remained unauthenticated at ${postUrl}.`,
            confidenceLevel: 'high',
            recommendation: 'Verify login endpoint responses, form submission handlers, and cookie/session persistence.',
          }
        : undefined,
    });

    // Safe Logout Flow Verification when session credentials authenticated and logout control is visible
    if (loginSucceeded && postAuthCheck.logoutVisible) {
      const logoutStart = Date.now();
      const logoutTcId = `tc_auth_logout_${Date.now()}`;
      try {
        const logoutLoc = page
          .locator('a:has-text("Logout"), a:has-text("Sign Out"), a:has-text("Log Out"), button:has-text("Logout"), button:has-text("Sign Out"), button:has-text("Log Out"), a[href*="logout" i]')
          .first();
        if ((await logoutLoc.count()) > 0 && (await logoutLoc.isVisible().catch(() => false))) {
          await logoutLoc.click({ timeout: 4000 });
          await page.waitForLoadState('domcontentloaded', { timeout: 8000 }).catch(() => {});
          await page.waitForTimeout(500);
          const afterLogoutUrl = page.url();
          const stillHasLogout = await page
            .evaluate(() =>
              Boolean(
                Array.from(document.querySelectorAll('a, button')).find((el) =>
                  /log\s*out|sign\s*out|logout|signout/i.test(el.textContent || ''),
                ),
              ),
            )
            .catch(() => false);
          const loggedOutCleanly = !stillHasLogout || afterLogoutUrl !== postUrl || /(login|signin|logged-out|\/$)/i.test(afterLogoutUrl);
          checksExecuted.push(
            loggedOutCleanly
              ? `Verified logout flow cleanly (landed on ${afterLogoutUrl})`
              : `Logout clicked on ${postUrl}, session state unchanged`,
          );
          ctx.recordTestOutcome({
            testCase: {
              id: logoutTcId,
              scanRunId: ctx.scanId,
              title: 'Authenticated Logout & Session Termination',
              category: 'auth',
              description: 'Activate visible logout control after authenticated login and confirm session termination.',
              priority: 'high',
              proposedBy: 'deterministic',
              targetUrl: postUrl,
            },
            testCode: ctx.nextTestCode(),
            status: loggedOutCleanly ? 'passed' : 'failed',
            severity: loggedOutCleanly ? 'low' : 'high',
            steps: [
              `Confirm authenticated state on ${postUrl}`,
              'Click visible Logout / Sign Out control',
              'Verify redirect to login/public route and removal of logout control',
            ],
            expectedResult: 'Logout clears session and returns browser to unauthenticated state.',
            actualResult: `URL transitioned ${postUrl} -> ${afterLogoutUrl}; logoutStillVisible=${stillHasLogout}.`,
            suggestedResolution: loggedOutCleanly
              ? 'Logout workflow clears authenticated session state cleanly.'
              : 'Ensure logout invalidates session tokens/cookies and redirects away from protected routes.',
            durationMs: Date.now() - logoutStart,
          });
        }
      } catch {
        // Non-fatal logout probe fallback
      }
    }

    return {
      authDetected: true,
      authSurfaceUrls,
      credentialsSupplied: true,
      authStatus: loginSucceeded ? 'verified' : 'partially_tested',
      checksExecuted,
      summary: `Authentication flow tested with session credentials: ${checksExecuted.join('; ')}.`,
    };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    ctx.recordTestOutcome({
      testCase: {
        id: authExecTcId,
        scanRunId: ctx.scanId,
        title: 'Authorized User Sign-In & Session Transition',
        category: 'auth',
        description: 'Submit supplied session credentials and verify authenticated session state.',
        priority: 'critical',
        proposedBy: 'deterministic',
        targetUrl: loginUrl,
      },
      testCode: ctx.nextTestCode(),
      status: 'blocked',
      severity: 'medium',
      steps: [`Attempt login using supplied test credentials on ${loginUrl}`],
      expectedResult: 'Login form accepts test credentials cleanly.',
      actualResult: `Authenticated test could not complete: ${detail}`,
      suggestedResolution: 'Verify login form structure or CAPTCHA gates on the login route.',
      durationMs: Date.now() - execStart,
    });

    return {
      authDetected: true,
      authSurfaceUrls,
      credentialsSupplied: true,
      authStatus: 'blocked',
      checksExecuted,
      summary: `Authentication surface found at ${loginUrl}; credential submission encountered a blocker: ${detail}`,
    };
  }
}
