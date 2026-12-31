import type { Page } from 'playwright';
import type { BlockedTargetDetails, TargetReachStatus } from '../src/types/qa.ts';

export interface InterstitialInspectionInput {
  url: string;
  requestedUrl?: string;
  httpStatus: number;
  title: string;
  bodyTextSample: string;
  bodyTextLength: number;
  htmlSnippet?: string;
  formCount?: number;
  hasPasswordInput?: boolean;
  hasCaptchaWidget?: boolean;
  hasChallengeScript?: boolean;
  hasVerificationForm?: boolean;
  metaRefreshToChallenge?: boolean;
  navLinkCount?: number;
  headingCount?: number;
  redirectChain?: string[];
  navigationError?: string;
}

export interface InterstitialDetectionResult {
  status: TargetReachStatus;
  blocked: boolean;
  confidence: 'high' | 'medium' | 'low';
  reason: string;
  whatHappened: string;
  browserDisplayed: string;
  indicators: string[];
  humanInterventionPossible: boolean;
  isAuthRedirect?: boolean;
}

export const INTERSTITIAL_COULD_NOT_TEST_DEFAULT = [
  'Full website page crawling and sitemap discovery',
  'Header navigation menus, submenus, and route destinations',
  'Interactive buttons, tabs, accordions, and modals',
  'Forms, search workflows, and authentication surface discovery',
  'Automated WCAG 2.1 accessibility audit (axe-core)',
  'Responsive multi-viewport layout testing (desktop, tablet, mobile)',
];

const VERIFICATION_TITLE_OR_BODY_RE =
  /\b(one moment,?\s*please|just a moment|checking your browser|checking if the site connection is secure|please wait while we verify|verifying you are human|verify you are human|security check|security challenge|ddos[\s-]?guard|browser verification|automated access|bot protection|please enable cookies|enable javascript and cookies to continue|stand by while we check|processing your request)\b/i;

const CAPTCHA_TEXT_RE =
  /\b(captcha|recaptcha|hcaptcha|turnstile|arkose|geetest|i am not a robot|i'm not a robot|complete the security check|select all images|prove you are human)\b/i;

const ACCESS_DENIED_RE =
  /\b(access denied|403 forbidden|you have been blocked|sorry,?\s*you have been blocked|not authorized to access|permission denied|request blocked|blocked by.*(?:firewall|security|waf|cloudflare|akamai|imperva)|edge reference|error code:\s*1020|error 1015|error 1010)\b/i;

const RATE_LIMIT_RE =
  /\b(too many requests|rate limit exceeded|rate limited|slow down|quota exceeded|temporarily blocked due to.*requests)\b/i;

const MAINTENANCE_RE =
  /\b(under maintenance|scheduled maintenance|site maintenance|down for maintenance|temporarily unavailable|be right back|we'll be back soon|back shortly|maintenance mode)\b/i;

const GATEWAY_UNAVAILABLE_RE =
  /\b(bad gateway|gateway time[\s-]?out|service unavailable|origin is unreachable|web server is down|connection timed out|error 502|error 504|error 521|error 522|error 523|error 524|this site can.?t be reached)\b/i;

const CHALLENGE_DOM_RE =
  /(cf-browser-verification|__cf_chl_|challenge-platform|cf-challenge|cf_chl_opt|cf-spinner|ddos-guard|incapsula|_incapsula_resource|wsidchk|botcheck|jschl_vc|jschl_answer|sucuri_cloudproxy|akam-challenge|bm-verify|perimeterx|px-captcha|datadome|shape-security|aes\.js|slowaes)/i;

const CAPTCHA_DOM_RE =
  /(g-recaptcha|h-captcha|cf-turnstile|recaptcha\/api|hcaptcha\.com|challenges\.cloudflare\.com\/turnstile|arkoselabs|funcaptcha|geetest|px-captcha|captcha-container|captcha-box)/i;

const AUTH_REDIRECT_PATH_RE = /\/(login|signin|sign-in|sso|oauth|auth|authorize|accounts\/login|idp)\b/i;

function summarizeBrowserDisplay(input: InterstitialInspectionInput): string {
  const title = (input.title || '').replace(/\s+/g, ' ').trim();
  const sample = (input.bodyTextSample || '').replace(/\s+/g, ' ').trim().slice(0, 220);
  if (input.navigationError) {
    return `Browser navigation error: ${input.navigationError.slice(0, 240)}`;
  }
  if (title && sample) {
    return `Title: "${title.slice(0, 100)}" — Text: "${sample}"`;
  }
  if (title) return `Title: "${title.slice(0, 120)}"`;
  if (sample) return `Text: "${sample}"`;
  return `Empty or blank document (HTTP ${input.httpStatus || 0})`;
}

/**
 * Multi-indicator detector for anti-bot verification screens, CAPTCHAs, access denials,
 * rate limits, maintenance pages, gateway errors, and empty/unknown interstitials.
 *
 * Intentionally avoids evasion or bypass: its sole purpose is honest QA detection.
 */
export function detectTargetInterstitial(
  input: InterstitialInspectionInput,
): InterstitialDetectionResult {
  const title = (input.title || '').replace(/\s+/g, ' ').trim();
  const body = (input.bodyTextSample || '').replace(/\s+/g, ' ').trim();
  const html = input.htmlSnippet || '';
  const combinedText = `${title}\n${body}`;
  const lowerCombined = combinedText.toLowerCase();
  const status = input.httpStatus || 0;
  const bodyLen = input.bodyTextLength ?? body.length;
  const navCount = input.navLinkCount ?? 0;
  const headingCount = input.headingCount ?? 0;
  const redirects = input.redirectChain || [];
  const browserDisplayed = summarizeBrowserDisplay(input);

  // 0. Navigation/network transport failure (no HTTP document loaded)
  if (input.navigationError && status === 0) {
    return {
      status: 'TARGET_UNAVAILABLE',
      blocked: true,
      confidence: 'high',
      reason: `Target website unavailable (${input.navigationError})`,
      whatHappened: 'The browser could not establish a valid page load for the target URL.',
      browserDisplayed,
      indicators: [`navigation_error: ${input.navigationError.slice(0, 120)}`],
      humanInterventionPossible: false,
    };
  }

  // 1. Rate-limiting (HTTP 429 or explicit rate limit text on low-content page)
  const rateIndicators: string[] = [];
  if (status === 429) rateIndicators.push('http_status_429');
  if (RATE_LIMIT_RE.test(combinedText)) rateIndicators.push('rate_limit_text_match');
  if (status === 429 || (rateIndicators.length > 0 && bodyLen < 1200 && navCount <= 3)) {
    return {
      status: 'RATE_LIMITED',
      blocked: true,
      confidence: status === 429 ? 'high' : 'medium',
      reason: 'Target website is rate-limiting automated browser requests (HTTP 429 / throttle page).',
      whatHappened: 'The remote server rejected or throttled requests from the QA browser session.',
      browserDisplayed,
      indicators: rateIndicators,
      humanInterventionPossible: false,
    };
  }

  // 2. Maintenance / temporary unavailability
  const maintIndicators: string[] = [];
  if (status === 503) maintIndicators.push('http_status_503');
  if (MAINTENANCE_RE.test(combinedText)) maintIndicators.push('maintenance_copy_match');
  if (
    maintIndicators.length >= 2 ||
    (status === 503 && bodyLen < 2000 && navCount <= 3) ||
    (MAINTENANCE_RE.test(title) && bodyLen < 1500)
  ) {
    return {
      status: 'MAINTENANCE_PAGE',
      blocked: true,
      confidence: maintIndicators.length >= 2 ? 'high' : 'medium',
      reason: 'Target website appears to be displaying a maintenance or temporarily unavailable page.',
      whatHappened: 'The site served a maintenance notice instead of normal website content.',
      browserDisplayed,
      indicators: maintIndicators,
      humanInterventionPossible: false,
    };
  }

  // 3. CAPTCHA indicators (require DOM widget/iframe OR low-content challenge text so normal blog posts don't false-positive)
  const captchaIndicators: string[] = [];
  if (input.hasCaptchaWidget) captchaIndicators.push('captcha_widget_or_iframe');
  if (CAPTCHA_DOM_RE.test(html)) captchaIndicators.push('captcha_dom_signature');
  if (CAPTCHA_TEXT_RE.test(title)) captchaIndicators.push('captcha_title_match');
  if (CAPTCHA_TEXT_RE.test(body)) captchaIndicators.push('captcha_body_text_match');
  if (bodyLen < 1800 && navCount <= 3) captchaIndicators.push('low_content_non_navigation_page');
  if (input.hasVerificationForm) captchaIndicators.push('verification_form_present');

  const captchaStrong =
    (input.hasCaptchaWidget || CAPTCHA_DOM_RE.test(html)) &&
    (CAPTCHA_TEXT_RE.test(combinedText) || VERIFICATION_TITLE_OR_BODY_RE.test(combinedText) || bodyLen < 1200 || status === 403 || status === 503);
  const captchaTextOnlyLowContent =
    CAPTCHA_TEXT_RE.test(title) && bodyLen < 1200 && navCount <= 2;

  if (captchaStrong || captchaTextOnlyLowContent) {
    return {
      status: 'CAPTCHA_REQUIRED',
      blocked: true,
      confidence: captchaIndicators.length >= 3 ? 'high' : 'medium',
      reason: 'CAPTCHA verification challenge detected before the target website could be accessed.',
      whatHappened:
        'The website presented a human-verification CAPTCHA challenge. Automated QA stopped instead of attempting to bypass it.',
      browserDisplayed,
      indicators: captchaIndicators,
      humanInterventionPossible: true,
    };
  }

  // 4. Anti-bot / Browser verification screens ("One moment, please...", Cloudflare JS challenge, etc.)
  const verificationIndicators: string[] = [];
  const hasVerificationTitle = VERIFICATION_TITLE_OR_BODY_RE.test(title);
  const hasVerificationBody = VERIFICATION_TITLE_OR_BODY_RE.test(body);
  const hasChallengeMarker = Boolean(input.hasChallengeScript || CHALLENGE_DOM_RE.test(html));
  const hasChallengeRedirect = redirects.some((r) => /(__cf_chl|challenge|verify|botcheck|wsidchk)/i.test(r));
  if (hasVerificationTitle) verificationIndicators.push(`verification_title: "${title.slice(0, 60)}"`);
  if (hasVerificationBody) verificationIndicators.push('verification_body_text_match');
  if (hasChallengeMarker) {
    verificationIndicators.push('challenge_script_or_dom_marker');
  }
  if (input.hasVerificationForm) verificationIndicators.push('verification_form_present');
  if (input.metaRefreshToChallenge) verificationIndicators.push('meta_refresh_redirect');
  if (bodyLen > 0 && bodyLen < 900) verificationIndicators.push(`low_visible_text_len_${bodyLen}`);
  if (navCount === 0) verificationIndicators.push('no_navigation_links');
  if (status === 403 || status === 503 || status === 429) {
    verificationIndicators.push(`challenge_http_status_${status}`);
  }
  if (hasChallengeRedirect) {
    verificationIndicators.push('challenge_redirect_chain');
  }

  const hasSpecificVerificationSignal =
    hasVerificationTitle ||
    hasVerificationBody ||
    hasChallengeMarker ||
    Boolean(input.hasVerificationForm) ||
    Boolean(input.metaRefreshToChallenge) ||
    hasChallengeRedirect;

  const isExactWaitTitle = /^(one moment,?\s*please\.{0,3}|just a moment\.{0,3}|checking your browser.*|attention required.*|security check|please wait\.{0,3})$/i.test(
    title,
  );

  const verificationTriggered =
    hasSpecificVerificationSignal &&
    ((isExactWaitTitle && (bodyLen < 1200 || navCount <= 1 || verificationIndicators.length >= 2)) ||
      (hasChallengeMarker && (bodyLen < 2000 || navCount <= 2)) ||
      (verificationIndicators.length >= 3 && bodyLen < 1800 && navCount <= 2) ||
      (VERIFICATION_TITLE_OR_BODY_RE.test(combinedText) && bodyLen < 600 && navCount === 0));

  if (verificationTriggered) {
    return {
      status: 'VERIFICATION_REQUIRED',
      blocked: true,
      confidence: verificationIndicators.length >= 3 || isExactWaitTitle ? 'high' : 'medium',
      reason: 'Anti-bot browser verification screen detected instead of the target website.',
      whatHappened:
        'The browser received a verification or waiting page (e.g. "One moment, please..." or browser check) instead of the actual website content.',
      browserDisplayed,
      indicators: verificationIndicators,
      humanInterventionPossible: true,
    };
  }

  // 5. Access denied / forbidden (HTTP 401/403 or WAF block page)
  const accessIndicators: string[] = [];
  if (status === 401 || status === 403) accessIndicators.push(`http_status_${status}`);
  if (ACCESS_DENIED_RE.test(title)) accessIndicators.push('access_denied_title_match');
  if (ACCESS_DENIED_RE.test(body)) accessIndicators.push('access_denied_body_match');
  if (bodyLen < 1500 && navCount <= 2) accessIndicators.push('restricted_low_content_page');

  if (
    status === 401 ||
    status === 403 ||
    (ACCESS_DENIED_RE.test(combinedText) && (bodyLen < 1600 || navCount <= 2))
  ) {
    return {
      status: 'ACCESS_DENIED',
      blocked: true,
      confidence: status === 401 || status === 403 || accessIndicators.length >= 2 ? 'high' : 'medium',
      reason: `Access denied or blocked by server/WAF restrictions${status ? ` (HTTP ${status})` : ''}.`,
      whatHappened:
        status === 401
          ? 'The server required HTTP authentication before returning page content.'
          : 'The target website or firewall denied access to this browser session.',
      browserDisplayed,
      indicators: accessIndicators,
      humanInterventionPossible: status === 401,
    };
  }

  // 6. Gateway / upstream server errors / unavailable targets
  const unavailIndicators: string[] = [];
  if (status >= 500) unavailIndicators.push(`http_status_${status}`);
  if (GATEWAY_UNAVAILABLE_RE.test(combinedText)) unavailIndicators.push('gateway_error_text_match');
  if (status >= 500 || status === 404 || status >= 400 || (GATEWAY_UNAVAILABLE_RE.test(title) && bodyLen < 1200)) {
    return {
      status: 'TARGET_UNAVAILABLE',
      blocked: true,
      confidence: status >= 400 ? 'high' : 'medium',
      reason: status >= 400 ? `Server responded with HTTP ${status}.` : 'Target website returned a gateway or availability error.',
      whatHappened: `The target URL returned an error state${status ? ` (HTTP ${status})` : ''} instead of a working webpage.`,
      browserDisplayed,
      indicators: unavailIndicators.length > 0 ? unavailIndicators : [`http_status_${status}`],
      humanInterventionPossible: false,
    };
  }

  // 7. Authentication redirect away from public requested homepage
  if (input.requestedUrl && input.url && input.url !== input.requestedUrl) {
    try {
      const reqPath = new URL(input.requestedUrl).pathname;
      const curPath = new URL(input.url).pathname;
      const reqOrigin = new URL(input.requestedUrl).origin;
      const curOrigin = new URL(input.url).origin;
      const redirectedToAuth =
        !AUTH_REDIRECT_PATH_RE.test(reqPath) &&
        (AUTH_REDIRECT_PATH_RE.test(curPath) || (curOrigin !== reqOrigin && AUTH_REDIRECT_PATH_RE.test(input.url))) &&
        Boolean(input.hasPasswordInput);
      if (redirectedToAuth) {
        return {
          status: 'ACCESS_DENIED',
          blocked: true,
          confidence: 'medium',
          reason: `Requested URL redirected to an authentication gate (${input.url}).`,
          whatHappened:
            'The site redirected the browser to a login/SSO screen instead of displaying public website content.',
          browserDisplayed,
          indicators: ['auth_redirect', 'password_input_detected', `redirected_to_${curPath}`],
          humanInterventionPossible: true,
          isAuthRedirect: true,
        };
      }
    } catch {
      // Ignore malformed comparison URL
    }
  }

  // 8. Empty or unknown interstitial shell
  if (bodyLen < 25) {
    return {
      status: 'UNKNOWN_INTERSTITIAL',
      blocked: true,
      confidence: 'medium',
      reason: 'Rendered page contained virtually empty visible content (< 25 characters).',
      whatHappened:
        'The browser received a blank, blocked, or unhydrated page shell with insufficient visible content.',
      browserDisplayed,
      indicators: [`empty_body_len_${bodyLen}`, 'no_rendered_content'],
      humanInterventionPossible: false,
    };
  }

  if (
    bodyLen < 140 &&
    navCount === 0 &&
    headingCount === 0 &&
    /(loading|please wait|redirecting|verifying|checking|enable javascript|noscript|moment)/i.test(lowerCombined)
  ) {
    return {
      status: 'UNKNOWN_INTERSTITIAL',
      blocked: true,
      confidence: 'medium',
      reason: 'Unrecognized waiting/verification interstitial prevented the real website from loading.',
      whatHappened:
        'The browser remained on a minimal loading or verification screen with no website navigation or headings.',
      browserDisplayed,
      indicators: [`low_visible_text_len_${bodyLen}`, 'no_navigation_links', 'no_headings', 'waiting_copy_match'],
      humanInterventionPossible: true,
    };
  }

  // Real target website appears loaded
  return {
    status: 'TARGET_WEBSITE_REACHED',
    blocked: false,
    confidence: 'high',
    reason: 'Target website content loaded cleanly.',
    whatHappened: 'Normal website DOM content, navigation, or headings were detected.',
    browserDisplayed,
    indicators: [],
    humanInterventionPossible: false,
  };
}

/**
 * Inspects a live Playwright Page using multiple DOM, title, text, script, widget, and status signals.
 */
export async function inspectPageInterstitial(params: {
  page: Page;
  requestedUrl: string;
  httpStatus: number;
  redirectChain?: string[];
}): Promise<InterstitialDetectionResult> {
  const { page, requestedUrl, httpStatus, redirectChain = [] } = params;
  const currentUrl = page.url();

  const domProbe = await page
    .evaluate(() => {
      const title = (document.title || '').trim().slice(0, 200);
      const bodyText = (document.body?.innerText || '').replace(/\s+/g, ' ').trim();
      const bodyTextSample = bodyText.slice(0, 1800);
      const headHtml = (document.head?.innerHTML || '').slice(0, 5000);
      const bodyHtmlSample = (document.body?.innerHTML || '').slice(0, 6000);
      const htmlSnippet = `${headHtml}\n${bodyHtmlSample}`;

      const hasCaptchaWidget = Boolean(
        document.querySelector(
          'iframe[src*="recaptcha" i], iframe[src*="hcaptcha" i], iframe[src*="turnstile" i], iframe[src*="arkoselabs" i], iframe[src*="funcaptcha" i], .g-recaptcha, .h-captcha, .cf-turnstile, [data-sitekey], #px-captcha, #captcha',
        ),
      );
      const hasChallengeScript = Boolean(
        document.querySelector(
          'script[src*="challenge-platform" i], script[src*="__cf_chl" i], script[src*="cdn-cgi/challenge" i], script[src*="ddos-guard" i], script[src*="wsidchk" i], script[src*="incapsula" i], script[src*="datadome" i], script[src*="turnstile" i], script[src*="recaptcha" i], script[src*="hcaptcha" i]',
        ),
      );
      const hasVerificationForm = Boolean(
        document.querySelector(
          'form[action*="__cf_chl" i], form[action*="challenge" i], form[action*="verify" i], form#challenge-form, input[name="jschl_vc"], input[name="cf-turnstile-response"], input[name="g-recaptcha-response"], input[name="h-captcha-response"]',
        ),
      );
      const metaRefresh = document.querySelector('meta[http-equiv="refresh" i]');
      const metaRefreshToChallenge = Boolean(
        metaRefresh &&
          /(challenge|verify|__cf_chl|wsidchk|botcheck|retry)/i.test(
            metaRefresh.getAttribute('content') || '',
          ),
      );

      const navLinkCount = document.querySelectorAll('nav a[href], header a[href]').length;
      const headingCount = document.querySelectorAll('h1, h2').length;
      const formCount = document.querySelectorAll('form').length;
      const hasPasswordInput = Boolean(document.querySelector('input[type="password"]'));

      return {
        title,
        bodyTextSample,
        bodyTextLength: bodyText.length,
        htmlSnippet,
        hasCaptchaWidget,
        hasChallengeScript,
        hasVerificationForm,
        metaRefreshToChallenge,
        navLinkCount,
        headingCount,
        formCount,
        hasPasswordInput,
      };
    })
    .catch((err) => ({
      title: '',
      bodyTextSample: '',
      bodyTextLength: 0,
      htmlSnippet: '',
      hasCaptchaWidget: false,
      hasChallengeScript: false,
      hasVerificationForm: false,
      metaRefreshToChallenge: false,
      navLinkCount: 0,
      headingCount: 0,
      formCount: 0,
      hasPasswordInput: false,
      evalError: err instanceof Error ? err.message : String(err),
    }));

  if ('evalError' in domProbe && domProbe.evalError) {
    return {
      status: 'TARGET_UNAVAILABLE',
      blocked: true,
      confidence: 'medium',
      reason: `Browser could not inspect DOM (${domProbe.evalError}).`,
      whatHappened: 'A browser execution error occurred while inspecting the loaded page.',
      browserDisplayed: `DOM inspection failed: ${domProbe.evalError.slice(0, 200)}`,
      indicators: ['dom_eval_infrastructure_error'],
      humanInterventionPossible: false,
    };
  }

  return detectTargetInterstitial({
    url: currentUrl,
    requestedUrl,
    httpStatus,
    title: domProbe.title,
    bodyTextSample: domProbe.bodyTextSample,
    bodyTextLength: domProbe.bodyTextLength,
    htmlSnippet: domProbe.htmlSnippet,
    formCount: domProbe.formCount,
    hasPasswordInput: domProbe.hasPasswordInput,
    hasCaptchaWidget: domProbe.hasCaptchaWidget,
    hasChallengeScript: domProbe.hasChallengeScript,
    hasVerificationForm: domProbe.hasVerificationForm,
    metaRefreshToChallenge: domProbe.metaRefreshToChallenge,
    navLinkCount: domProbe.navLinkCount,
    headingCount: domProbe.headingCount,
    redirectChain,
  });
}

export function buildBlockedTargetDetails(params: {
  url: string;
  requestedUrl?: string;
  httpStatus?: number;
  detection: InterstitialDetectionResult;
  diagnosticEvidenceId?: string;
  couldNotTest?: string[];
}): BlockedTargetDetails {
  const { url, requestedUrl, httpStatus, detection, diagnosticEvidenceId, couldNotTest } = params;
  return {
    url,
    ...(requestedUrl && requestedUrl !== url ? { redirectedFrom: requestedUrl } : {}),
    ...(typeof httpStatus === 'number' && httpStatus > 0 ? { httpStatus } : {}),
    whatHappened: detection.whatHappened,
    browserDisplayed: detection.browserDisplayed,
    indicators: detection.indicators.slice(0, 12),
    couldNotTest: couldNotTest || INTERSTITIAL_COULD_NOT_TEST_DEFAULT,
    humanInterventionPossible: detection.humanInterventionPossible,
    ...(diagnosticEvidenceId ? { diagnosticEvidenceId } : {}),
  };
}
