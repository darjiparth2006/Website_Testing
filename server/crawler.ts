import type { Page } from 'playwright';
import { detectTargetInterstitial } from './interstitialDetector.ts';
import { validateAndResolveTargetUrl } from './security.ts';

export type DiscoveryLinkSource =
  | 'nav'
  | 'submenu'
  | 'footer'
  | 'pagination'
  | 'tab'
  | 'button'
  | 'sitemap'
  | 'content';

export interface DiscoveredLinkItem {
  url: string;
  text: string;
  source: DiscoveryLinkSource;
  priority: number;
}

export interface RejectedLinkCandidate {
  rawUrl: string;
  resolvedUrl?: string;
  reason: string;
  source: DiscoveryLinkSource;
}

export interface DiscoveredInteractiveControl {
  selector: string;
  text: string;
  role: string;
  tag: string;
  kind: 'button' | 'tab' | 'accordion' | 'menu-trigger' | 'modal-trigger' | 'select' | 'file-input';
}

export interface DiscoveredFormInfo {
  selector: string;
  action: string;
  method: string;
  inputNames: string[];
  hasPassword: boolean;
  hasEmail: boolean;
  hasSearch: boolean;
  submitSelector?: string;
  submitText?: string;
}

export interface PageDiscoverySnapshot {
  url: string;
  title: string;
  headings: string[];
  bodyTextSample: string;
  bodyTextLength: number;
  links: DiscoveredLinkItem[];
  rejectedLinks: RejectedLinkCandidate[];
  controls: DiscoveredInteractiveControl[];
  forms: DiscoveredFormInfo[];
  searchInputs: Array<{ selector: string; placeholder: string; name: string }>;
  searchTriggers: Array<{ selector: string; text: string; href?: string }>;
  authTriggers: Array<{ selector: string; text: string; href?: string }>;
  imageCount: number;
  isLikelyAuthPage: boolean;
}

const TRACKING_PARAM_PREFIXES = ['utm_', 'mc_', 'hsa_', '_ga', '_gl'];
const TRACKING_PARAMS = new Set([
  'fbclid',
  'gclid',
  'gbraid',
  'wbraid',
  'msclkid',
  'igshid',
  'ref',
  'referrer',
  'source',
  'si',
  '_hsenc',
  '_hsmi',
]);

const SKIP_EXTENSIONS = /\.(pdf|jpe?g|png|gif|webp|svg|ico|zip|tar|gz|rar|7z|docx?|xlsx?|pptx?|csv|mp4|mp3|wav|avi|mov|woff2?|ttf|eot|css|js|map|xml|json)$/i;
const DESTRUCTIVE_OR_SESSION_EXIT_PATH = /\/(logout|signout|sign-out|log-out|delete|remove|unsubscribe|checkout|pay|billing|oauth\/callback)\b/i;
const CALENDAR_OR_ARCHIVE_TRAP = /(\/(?:19|20)\d{2}\/(?:0?[1-9]|1[0-2])(?:\/(?:0?[1-9]|[12]\d|3[01]))?(?:\/|$)|\/(?:calendar|events?-archive|archive)\/(?:19|20)\d{2}|\/page\/(?:[4-9]|\d{2,})(?:\/|$))/i;
const CALENDAR_QUERY_PARAMS = new Set(['month', 'year', 'day', 'date', 'cal', 'ical', 'tribe-bar-date']);

export function normalizeAndClassifyUrl(
  rawUrl: string,
  baseOrigin: string,
  currentPageUrl?: string,
): { url: string | null; skipReason?: string; candidate?: string } {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed) return { url: null, skipReason: 'empty_href' };
  if (trimmed.startsWith('#')) return { url: null, skipReason: 'fragment_only' };
  if (/^(mailto:|tel:|javascript:|data:|blob:|sms:)/i.test(trimmed)) {
    return { url: null, skipReason: 'non_http_scheme' };
  }

  let parsed: URL;
  try {
    parsed = currentPageUrl ? new URL(trimmed, currentPageUrl) : new URL(trimmed, baseOrigin);
  } catch {
    return { url: null, skipReason: 'malformed_url' };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { url: null, skipReason: 'non_http_scheme' };
  }
  if (parsed.origin !== baseOrigin) {
    return { url: null, candidate: parsed.toString(), skipReason: 'external_origin' };
  }
  if (parsed.username || parsed.password) {
    return { url: null, candidate: parsed.origin + parsed.pathname, skipReason: 'embedded_credentials' };
  }
  if (SKIP_EXTENSIONS.test(parsed.pathname)) {
    return { url: null, candidate: parsed.toString(), skipReason: 'static_asset_or_download' };
  }
  if (DESTRUCTIVE_OR_SESSION_EXIT_PATH.test(parsed.pathname)) {
    return { url: null, candidate: parsed.toString(), skipReason: 'destructive_or_session_exit' };
  }

  parsed.hash = '';

  const keptParams: Array<[string, string]> = [];
  let hadTrackingParam = false;
  for (const [key, value] of parsed.searchParams.entries()) {
    const lower = key.toLowerCase();
    if (TRACKING_PARAMS.has(lower) || TRACKING_PARAM_PREFIXES.some((prefix) => lower.startsWith(prefix))) {
      hadTrackingParam = true;
      continue;
    }
    if (CALENDAR_QUERY_PARAMS.has(lower)) {
      return { url: null, candidate: parsed.toString(), skipReason: 'calendar_or_archive_trap' };
    }
    keptParams.push([key, value]);
  }

  if (CALENDAR_OR_ARCHIVE_TRAP.test(parsed.pathname)) {
    return { url: null, candidate: parsed.toString(), skipReason: 'calendar_or_archive_trap' };
  }

  if (keptParams.length > 3) {
    return { url: null, candidate: parsed.toString(), skipReason: 'excessive_query_variants' };
  }

  const pageNumMatch = parsed.searchParams.get('page') || parsed.searchParams.get('p') || parsed.searchParams.get('paged');
  if (pageNumMatch && /^\d+$/.test(pageNumMatch) && Number(pageNumMatch) > 4) {
    return { url: null, candidate: parsed.toString(), skipReason: 'pagination_depth_limit' };
  }

  keptParams.sort(([a], [b]) => a.localeCompare(b));
  parsed.search = '';
  for (const [k, v] of keptParams) {
    parsed.searchParams.append(k, v);
  }

  if (parsed.pathname.length > 1 && parsed.pathname.endsWith('/')) {
    parsed.pathname = parsed.pathname.replace(/\/+$/, '');
  }

  const finalUrl = parsed.toString();
  if (finalUrl.length > 480) {
    return { url: null, candidate: finalUrl.slice(0, 200), skipReason: 'url_length_limit' };
  }

  return {
    url: finalUrl,
    ...(hadTrackingParam ? { candidate: trimmed } : {}),
  };
}

export function normalizeCrawlUrl(rawUrl: string, baseOrigin: string, currentPageUrl?: string): string | null {
  return normalizeAndClassifyUrl(rawUrl, baseOrigin, currentPageUrl).url;
}

/**
 * Generates a structural route signature (e.g. `/notices/:item`) so Deep Scan
 * visits diverse functional areas without exhausting its budget on dozens of repetitive detail items.
 */
export function getRoutePatternKey(urlStr: string): string {
  try {
    const u = new URL(urlStr);
    const parts = u.pathname.split('/').filter(Boolean);
    if (parts.length <= 2) {
      return `/${parts.join('/')}`;
    }
    const dayPattern = /^(mon|tue|wed|thu|fri|sat|sun|monday|tuesday|wednesday|thursday|friday|saturday|sunday|daily)$/i;
    const normalizedParts = parts.map((seg, idx) => {
      if (dayPattern.test(seg)) return ':day';
      if (/^\d+$/.test(seg) || seg.length > 26 || idx >= 3) return ':item';
      return seg.toLowerCase();
    });
    return `/${normalizedParts.join('/')}`;
  } catch {
    return urlStr;
  }
}

/**
 * 7-tier prioritization aligned with QA impact:
 * 1. Homepage
 * 2. Main navigation & submenu pages
 * 3. About & Contact
 * 4. Admissions & Registration / Auth
 * 5. Departments, Services, Courses & Programs
 * 6. Search & core interactive journeys
 * 7. Footer, sitemap & secondary content
 */
export function scoreUrlPriority(urlStr: string, source: DiscoveryLinkSource, linkText = ''): number {
  let score = 0;
  try {
    const u = new URL(urlStr);
    const p = u.pathname.toLowerCase();
    const q = u.search.toLowerCase();
    const combined = `${p} ${linkText.toLowerCase()}`;

    if (p === '/' || p === '') score += 200;

    if (source === 'nav' || source === 'submenu') score += 120;
    else if (source === 'tab' || source === 'button') score += 80;
    else if (source === 'sitemap') score += 45;
    else if (source === 'footer') score += 40;
    else if (source === 'content') score += 36;
    else if (source === 'pagination') score += 22;

    // Tier 3: About & Contact
    if (/(about|contact|overview|vision|mission|principal|management|leadership|who-we-are|reach-us|location)/.test(combined)) {
      score += 95;
    }

    // Tier 4: Admissions, Registration, Portal & Auth
    if (/(admission|admissions|apply|enrol|enroll|registration|register|signup|sign-up|login|signin|sign-in|portal|fee|scholarship|prospectus|auth|account)/.test(combined)) {
      score += 90;
    }

    // Tier 5: Departments, Services, Academics & Courses
    if (/(department|departments|service|services|course|courses|program|programs|academic|academics|faculty|curriculum|syllabus|placement|library|exam|examination|research|facility|facilities|catalog|product|products|solution)/.test(combined)) {
      score += 80;
    }

    // Tier 6: Search & core journeys
    if (/(search|find|explore|discover|browse|alumni|student|notice|notices|event|events|news|faq|help|support|career|careers|feedback)/.test(combined)) {
      score += 65;
    }

    const depthSegments = p.split('/').filter(Boolean).length;
    score -= Math.max(0, depthSegments - 1) * 7;

    if (/[?&](page|p|paged|offset|cursor)=/.test(q)) score -= 24;
    if (u.search.length > 50) score -= 14;
  } catch {
    score = 0;
  }
  return score;
}

export async function fetchRobotsAndSitemaps(
  baseUrl: string,
  options?: { allowLoopback?: boolean },
): Promise<{
  sitemapUrls: string[];
  disallowedPrefixes: string[];
  robotsFound: boolean;
  sitemapFound: boolean;
}> {
  const origin = new URL(baseUrl).origin;
  const sitemapCandidates = new Set<string>();
  const disallowedPrefixes: string[] = [];
  const discoveredFromSitemap = new Set<string>();
  let robotsFound = false;
  let sitemapFound = false;

  const ensureSafe = async (u: string) => {
    if (options?.allowLoopback) return;
    await validateAndResolveTargetUrl(u);
  };

  try {
    const robotsTarget = `${origin}/robots.txt`;
    await ensureSafe(robotsTarget);
    const resp = await fetch(robotsTarget, {
      headers: { 'User-Agent': 'BugHunterX-QA/3.0' },
      signal: AbortSignal.timeout(5000),
    });
    if (resp.ok) {
      robotsFound = true;
      const txt = await resp.text();
      for (const rawLine of txt.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) continue;
        const sitemapMatch = line.match(/^sitemap:\s*(https?:\/\/\S+)/i);
        if (sitemapMatch?.[1]) {
          try {
            const smUrl = new URL(sitemapMatch[1].trim());
            if (smUrl.origin === origin) {
              sitemapCandidates.add(smUrl.toString());
            }
          } catch {
            // Ignore malformed sitemap URL
          }
        }
        const disallowMatch = line.match(/^disallow:\s*(\/\S*)/i);
        if (disallowMatch?.[1] && disallowMatch[1] !== '/') {
          disallowedPrefixes.push(disallowMatch[1].trim());
        }
      }
    }
  } catch {
    // robots.txt unavailable or timed out
  }

  sitemapCandidates.add(`${origin}/sitemap.xml`);

  const visitedSitemaps = new Set<string>();
  const queue = Array.from(sitemapCandidates).slice(0, 4);

  while (queue.length > 0 && discoveredFromSitemap.size < 180 && visitedSitemaps.size < 6) {
    const smUrl = queue.shift()!;
    if (visitedSitemaps.has(smUrl)) continue;
    visitedSitemaps.add(smUrl);

    try {
      await ensureSafe(smUrl);
      const resp = await fetch(smUrl, {
        headers: { 'User-Agent': 'BugHunterX-QA/3.0' },
        signal: AbortSignal.timeout(6000),
      });
      if (!resp.ok) continue;
      const xml = await resp.text();
      if (!xml.includes('<loc>')) continue;
      sitemapFound = true;

      const locMatches = xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi);
      for (const match of locMatches) {
        const rawLoc = match[1]?.trim();
        if (!rawLoc) continue;
        if (/\.xml(\?|$)/i.test(rawLoc)) {
          try {
            const nested = new URL(rawLoc);
            if (nested.origin === origin && !visitedSitemaps.has(nested.toString())) {
              queue.push(nested.toString());
            }
          } catch {
            // ignore
          }
        } else {
          const normalized = normalizeCrawlUrl(rawLoc, origin);
          if (normalized) {
            discoveredFromSitemap.add(normalized);
            if (discoveredFromSitemap.size >= 180) break;
          }
        }
      }
    } catch {
      // Continue crawl without sitemap
    }
  }

  return {
    sitemapUrls: Array.from(discoveredFromSitemap),
    disallowedPrefixes: disallowedPrefixes.slice(0, 40),
    robotsFound,
    sitemapFound,
  };
}

/**
 * Waits for meaningful render + DOM stabilization + visible image decoding settlement
 * without hanging indefinitely on long-polling third-party beacons.
 */
export async function waitForMeaningfulRender(page: Page, isHomepage = false): Promise<void> {
  await page.waitForLoadState('load', { timeout: isHomepage ? 6500 : 4500 }).catch(() => {});
  await page.waitForLoadState('networkidle', { timeout: isHomepage ? 3500 : 2500 }).catch(() => {});
  await page
    .evaluate(async () => {
      const imgs = Array.from(document.querySelectorAll('img')).slice(0, 30);
      await Promise.race([
        Promise.all(
          imgs.map((img) => {
            if (img.complete) return Promise.resolve();
            return new Promise<void>((res) => {
              const done = () => res();
              img.addEventListener('load', done, { once: true });
              img.addEventListener('error', done, { once: true });
              setTimeout(done, 1800);
            });
          }),
        ),
        new Promise((r) => setTimeout(r, 2200)),
      ]);
    })
    .catch(() => {});
  await page.waitForTimeout(250);
}

export async function scrollPageForLazyLoad(page: Page, maxSteps = 4): Promise<void> {
  try {
    await page.evaluate(async (steps) => {
      const totalHeight = Math.min(document.body?.scrollHeight || 0, 6000);
      if (totalHeight <= window.innerHeight) return;
      for (let i = 1; i <= steps; i += 1) {
        const y = Math.round((totalHeight * i) / steps);
        window.scrollTo({ top: y, behavior: 'instant' });
        await new Promise((r) => setTimeout(r, 160));
      }
      window.scrollTo({ top: 0, behavior: 'instant' });
    }, maxSteps);
    await page.waitForTimeout(250);
  } catch {
    // Ignore scroll errors on closed or navigating pages
  }
}

/**
 * Briefly expands collapsed nav dropdowns/menu triggers to uncover links hidden behind interaction gates.
 */
export async function revealInteractiveDiscoveryLinks(
  page: Page,
  baseOrigin: string,
  currentUrl: string,
): Promise<DiscoveredLinkItem[]> {
  const revealed: DiscoveredLinkItem[] = [];
  const seen = new Set<string>();
  try {
    const triggerSelectors = await page.evaluate(() => {
      const els = Array.from(
        document.querySelectorAll(
          'header [aria-haspopup], header [aria-expanded="false"], nav button, [class*="dropdown" i] > a[href="#"], [class*="dropdown" i] > button',
        ),
      );
      const out: string[] = [];
      for (const el of els.slice(0, 4)) {
        const style = window.getComputedStyle(el);
        const rect = el.getBoundingClientRect();
        if (style.display === 'none' || style.visibility === 'hidden' || rect.width <= 0 || rect.height <= 0) {
          continue;
        }
        if (el.id && /^[a-zA-Z][\w-]*$/.test(el.id)) {
          out.push(`#${el.id}`);
        } else if (el.getAttribute('aria-controls')) {
          out.push(`[aria-controls="${el.getAttribute('aria-controls')!.replace(/"/g, '\\"')}"]`);
        }
      }
      return out;
    });

    for (const sel of triggerSelectors.slice(0, 3)) {
      const loc = page.locator(sel).first();
      if ((await loc.count()) === 0) continue;
      await loc.hover({ timeout: 1500 }).catch(() => {});
      await loc.click({ timeout: 1500 }).catch(() => {});
      await page.waitForTimeout(250);
      if (page.url() !== currentUrl) {
        const landed = normalizeCrawlUrl(page.url(), baseOrigin, currentUrl);
        if (landed && !seen.has(landed)) {
          seen.add(landed);
          revealed.push({
            url: landed,
            text: 'Interaction-triggered route',
            source: 'submenu',
            priority: scoreUrlPriority(landed, 'submenu'),
          });
        }
        await page.goto(currentUrl, { waitUntil: 'domcontentloaded', timeout: 12_000 }).catch(() => {});
        await page.waitForTimeout(300);
        continue;
      }

      const domLinks = await page
        .evaluate(() =>
          Array.from(document.querySelectorAll('nav a[href], header a[href], [role="menu"] a[href], .dropdown-menu a[href]'))
            .slice(0, 80)
            .map((a) => ({
              href: a.getAttribute('href') || '',
              text: (a.textContent || a.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim().slice(0, 80),
            })),
        )
        .catch(() => []);

      for (const item of domLinks) {
        const norm = normalizeCrawlUrl(item.href, baseOrigin, currentUrl);
        if (norm && !seen.has(norm)) {
          seen.add(norm);
          revealed.push({
            url: norm,
            text: item.text || norm,
            source: 'submenu',
            priority: scoreUrlPriority(norm, 'submenu', item.text),
          });
        }
      }
      await page.keyboard.press('Escape').catch(() => {});
    }
  } catch {
    // Best-effort interactive link reveal
  }
  return revealed;
}

export async function extractPageDiscovery(
  page: Page,
  baseOrigin: string,
  currentUrl: string,
): Promise<PageDiscoverySnapshot> {
  const raw = await page.evaluate(() => {
    const buildSelector = (el: Element): string => {
      if (el.id && /^[a-zA-Z][\w-]*$/.test(el.id)) {
        return `#${el.id}`;
      }
      const dataTestId = el.getAttribute('data-testid') || el.getAttribute('data-test');
      if (dataTestId) {
        return `[data-testid="${dataTestId.replace(/"/g, '\\"')}"]`;
      }
      const parts: string[] = [];
      let cur: Element | null = el;
      let depth = 0;
      while (cur && cur !== document.body && depth < 4) {
        let seg = cur.tagName.toLowerCase();
        const parent: Element | null = cur.parentElement;
        if (parent) {
          const sameTag = Array.from(parent.children).filter((c: Element) => c.tagName === cur!.tagName);
          if (sameTag.length > 1) {
            const idx = sameTag.indexOf(cur) + 1;
            seg += `:nth-of-type(${idx})`;
          }
        }
        parts.unshift(seg);
        cur = parent;
        depth += 1;
      }
      return parts.join(' > ') || el.tagName.toLowerCase();
    };

    const isVisible = (el: Element): boolean => {
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
        return false;
      }
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };

    const headings = Array.from(document.querySelectorAll('h1, h2, h3'))
      .map((el) => (el.textContent || '').replace(/\s+/g, ' ').trim())
      .filter((t) => t.length > 1)
      .slice(0, 15);

    const rawLinks: Array<{ href: string; text: string; source: string }> = [];
    for (const a of Array.from(document.querySelectorAll('a[href]'))) {
      const href = a.getAttribute('href') || '';
      const text = (a.textContent || a.getAttribute('aria-label') || a.getAttribute('title') || '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 80);

      let source = 'content';
      if (a.closest('nav, [role="navigation"], header')) {
        source = a.closest('ul ul, [role="menu"], .submenu, .dropdown-menu, .sub-menu') ? 'submenu' : 'nav';
      } else if (a.closest('footer, [role="contentinfo"]')) {
        source = 'footer';
      } else if (a.closest('.pagination, [aria-label*="pagination" i], [role="navigation"][aria-label*="page" i]')) {
        source = 'pagination';
      } else if (a.getAttribute('role') === 'tab' || a.closest('[role="tablist"]')) {
        source = 'tab';
      }

      rawLinks.push({ href, text: text || href, source });
    }

    for (const btn of Array.from(document.querySelectorAll('[data-href], [data-url]'))) {
      const target = btn.getAttribute('data-href') || btn.getAttribute('data-url') || '';
      const text = (btn.textContent || btn.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim().slice(0, 80);
      if (target) {
        rawLinks.push({ href: target, text: text || target, source: 'button' });
      }
    }

    const controls: Array<{
      selector: string;
      text: string;
      role: string;
      tag: string;
      kind: 'button' | 'tab' | 'accordion' | 'menu-trigger' | 'modal-trigger' | 'select' | 'file-input';
    }> = [];
    const seenSelectors = new Set<string>();

    const addControl = (
      el: Element,
      kind: 'button' | 'tab' | 'accordion' | 'menu-trigger' | 'modal-trigger' | 'select' | 'file-input',
    ) => {
      if (controls.length >= 55) return;
      if (kind !== 'file-input' && !isVisible(el)) return;
      const selector = buildSelector(el);
      if (seenSelectors.has(selector)) return;
      seenSelectors.add(selector);
      const text = (
        el.textContent ||
        el.getAttribute('aria-label') ||
        el.getAttribute('title') ||
        el.getAttribute('name') ||
        el.getAttribute('value') ||
        el.tagName
      )
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 80);

      controls.push({
        selector,
        text: text || kind,
        role: el.getAttribute('role') || '',
        tag: el.tagName.toLowerCase(),
        kind,
      });
    };

    for (const el of Array.from(document.querySelectorAll('[role="tab"], [data-bs-toggle="tab"], [data-toggle="tab"], [aria-selected]'))) {
      addControl(el, 'tab');
    }
    for (const el of Array.from(document.querySelectorAll('details > summary, [aria-expanded], [data-accordion], .accordion-button'))) {
      const inHeader = Boolean(el.closest('header, nav'));
      addControl(el, inHeader ? 'menu-trigger' : 'accordion');
    }
    for (const el of Array.from(
      document.querySelectorAll('[aria-haspopup], header button, nav button, [class*="menu" i] button, [class*="dropdown" i] > button'),
    )) {
      addControl(el, 'menu-trigger');
    }
    for (const el of Array.from(
      document.querySelectorAll('[data-bs-toggle="modal"], [data-toggle="modal"], [aria-controls*="modal" i], [data-modal]'),
    )) {
      addControl(el, 'modal-trigger');
    }
    for (const el of Array.from(document.querySelectorAll('select'))) {
      addControl(el, 'select');
    }
    for (const el of Array.from(document.querySelectorAll('input[type="file"]'))) {
      addControl(el, 'file-input');
    }
    for (const el of Array.from(document.querySelectorAll('button, input[type="button"], [role="button"]'))) {
      addControl(el, 'button');
    }

    const forms = Array.from(document.querySelectorAll('form'))
      .slice(0, 14)
      .map((form) => {
        const inputs = Array.from(form.querySelectorAll('input, textarea, select'));
        const submitEl = form.querySelector('button[type="submit"], input[type="submit"], button:not([type])');
        return {
          selector: buildSelector(form),
          action: form.getAttribute('action') || '',
          method: (form.getAttribute('method') || 'get').toLowerCase(),
          inputNames: inputs
            .map((i) => i.getAttribute('name') || i.getAttribute('type') || i.getAttribute('placeholder') || 'field')
            .slice(0, 12),
          hasPassword: inputs.some((i) => i.getAttribute('type')?.toLowerCase() === 'password'),
          hasEmail: inputs.some(
            (i) =>
              i.getAttribute('type')?.toLowerCase() === 'email' ||
              /email/i.test(i.getAttribute('name') || i.getAttribute('placeholder') || ''),
          ),
          hasSearch: inputs.some(
            (i) =>
              i.getAttribute('type')?.toLowerCase() === 'search' ||
              /search|query/i.test(i.getAttribute('name') || i.getAttribute('placeholder') || ''),
          ),
          submitSelector: submitEl ? buildSelector(submitEl) : undefined,
          submitText: submitEl
            ? (submitEl.textContent || submitEl.getAttribute('value') || 'Submit').replace(/\s+/g, ' ').trim().slice(0, 50)
            : undefined,
        };
      });

    const searchInputs = Array.from(
      document.querySelectorAll(
        'input[type="search"], input[name*="search" i], input[name*="query" i], input[name="q"], input[name="s"], input[name="keyword"], input[placeholder*="search" i], input[aria-label*="search" i]',
      ),
    )
      .filter((el) => isVisible(el))
      .slice(0, 6)
      .map((el) => ({
        selector: buildSelector(el),
        placeholder: el.getAttribute('placeholder') || el.getAttribute('aria-label') || '',
        name: el.getAttribute('name') || '',
      }));

    const searchTriggers: Array<{ selector: string; text: string; href?: string }> = [];
    const seenSearchTrig = new Set<string>();
    for (const el of Array.from(
      document.querySelectorAll(
        '#btnSearch, [id*="search" i], a[href*="search" i], button[aria-label*="search" i], a[aria-label*="search" i], [class*="search" i] button, [class*="search" i] a',
      ),
    )) {
      if (!isVisible(el)) continue;
      if (el.tagName.toLowerCase() === 'input') continue;
      const text = (el.textContent || el.getAttribute('aria-label') || el.getAttribute('title') || 'Search')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 60);
      const href = el.getAttribute('href') || '';
      const selector = buildSelector(el);
      if (!seenSearchTrig.has(selector)) {
        seenSearchTrig.add(selector);
        searchTriggers.push({ selector, text: text || 'Search', href: href || undefined });
      }
      if (searchTriggers.length >= 6) break;
    }

    const authTriggers: Array<{ selector: string; text: string; href?: string }> = [];
    const seenAuth = new Set<string>();
    for (const el of Array.from(document.querySelectorAll('a, button, [role="button"]'))) {
      const text = (el.textContent || el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
      const href = el.getAttribute('href') || '';
      const combined = `${text} ${href}`.toLowerCase();
      if (/(log\s*in|sign\s*in|sign\s*up|register|create account|forgot password|reset password|student portal|faculty portal|erp login|account|auth)/.test(combined)) {
        const selector = buildSelector(el);
        if (!seenAuth.has(selector)) {
          seenAuth.add(selector);
          authTriggers.push({
            selector,
            text: text.slice(0, 60) || href.slice(0, 60) || 'Auth Action',
            href: href || undefined,
          });
        }
      }
      if (authTriggers.length >= 12) break;
    }

    const bodyText = (document.body?.innerText || '').replace(/\s+/g, ' ').trim();
    const hasPasswordInput = Boolean(document.querySelector('input[type="password"]'));
    const authUrlPattern = /(login|signin|sign-in|register|signup|auth|forgot-password|reset-password)/i.test(
      window.location.pathname,
    );

    return {
      title: (document.title || '').trim().slice(0, 180),
      headings,
      bodyTextSample: bodyText.slice(0, 1500),
      bodyTextLength: bodyText.length,
      rawLinks,
      controls,
      forms,
      searchInputs,
      searchTriggers,
      authTriggers,
      imageCount: document.querySelectorAll('img').length,
      isLikelyAuthPage: hasPasswordInput || authUrlPattern,
    };
  });

  const normalizedLinksMap = new Map<string, DiscoveredLinkItem>();
  const rejectedLinks: RejectedLinkCandidate[] = [];

  for (const item of raw.rawLinks) {
    const source = item.source as DiscoveryLinkSource;
    const classified = normalizeAndClassifyUrl(item.href, baseOrigin, currentUrl);
    if (!classified.url) {
      if (
        classified.skipReason &&
        classified.skipReason !== 'empty_href' &&
        classified.skipReason !== 'fragment_only' &&
        rejectedLinks.length < 40
      ) {
        rejectedLinks.push({
          rawUrl: (classified.candidate || item.href).slice(0, 300),
          resolvedUrl: classified.candidate?.slice(0, 300),
          reason: classified.skipReason,
          source,
        });
      }
      continue;
    }
    const priority = scoreUrlPriority(classified.url, source, item.text);
    const existing = normalizedLinksMap.get(classified.url);
    if (!existing || priority > existing.priority) {
      normalizedLinksMap.set(classified.url, {
        url: classified.url,
        text: item.text || classified.url,
        source,
        priority,
      });
    }
  }

  const authTriggers = raw.authTriggers.map((t) => ({
    selector: t.selector,
    text: t.text,
    href: t.href ? normalizeCrawlUrl(t.href, baseOrigin, currentUrl) || undefined : undefined,
  }));

  const searchTriggers = raw.searchTriggers.map((t) => ({
    selector: t.selector,
    text: t.text,
    href: t.href ? normalizeCrawlUrl(t.href, baseOrigin, currentUrl) || undefined : undefined,
  }));

  return {
    url: currentUrl,
    title: raw.title || currentUrl,
    headings: raw.headings,
    bodyTextSample: raw.bodyTextSample,
    bodyTextLength: raw.bodyTextLength,
    links: Array.from(normalizedLinksMap.values()).sort((a, b) => b.priority - a.priority),
    rejectedLinks,
    controls: raw.controls,
    forms: raw.forms,
    searchInputs: raw.searchInputs,
    searchTriggers,
    authTriggers,
    imageCount: raw.imageCount,
    isLikelyAuthPage: raw.isLikelyAuthPage,
  };
}

export function isPageBlocked(params: {
  httpStatus: number;
  title: string;
  bodyTextSample: string;
  bodyTextLength: number;
  url?: string;
}): { blocked: boolean; reason?: string; reachStatus?: import('../src/types/qa.ts').TargetReachStatus } {
  const detection = detectTargetInterstitial({
    url: params.url || '',
    httpStatus: params.httpStatus,
    title: params.title,
    bodyTextSample: params.bodyTextSample,
    bodyTextLength: params.bodyTextLength,
  });
  return {
    blocked: detection.blocked,
    ...(detection.blocked ? { reason: detection.reason, reachStatus: detection.status } : {}),
  };
}
