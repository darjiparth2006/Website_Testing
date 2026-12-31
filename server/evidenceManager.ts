import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Page } from 'playwright';
import sharp from 'sharp';
import type { EvidenceCategory, EvidenceRecord, LiveScanEvent } from '../src/types/qa.ts';
import { resolveSafeSubpath } from './security.ts';

export interface CaptureEvidenceOptions {
  page: Page;
  pageUrl: string;
  viewport: string;
  label: string;
  evidenceCategory: EvidenceCategory;
  interactionStep: string;
  testCaseId?: string;
  testResultId?: string;
  fullPage?: boolean;
  selector?: string;
  highlightColor?: string;
  dedupeAcrossScan?: boolean;
}

export interface CapturedEvidenceResult {
  evidenceId: string;
  record: Omit<EvidenceRecord, 'ownerId' | 'createdAt'>;
  deduplicated: boolean;
}

function slugifySegment(input: string, maxLen = 36): string {
  const cleaned = input
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return (cleaned || 'page').slice(0, maxLen);
}

function pageSlugFromUrl(pageUrl: string): string {
  try {
    const parsed = new URL(pageUrl);
    const route = `${parsed.pathname}${parsed.search}`.replace(/^\/+/, '');
    if (!route) return 'home';
    return slugifySegment(route, 36);
  } catch {
    return 'page';
  }
}

export class EvidenceManager {
  private readonly scanId: string;
  private readonly evidenceDir: string;
  private readonly evidenceList: Array<Omit<EvidenceRecord, 'ownerId' | 'createdAt'>> = [];
  private readonly hashToId = new Map<string, string>();
  private readonly onEmit?: (partial: Omit<LiveScanEvent, 'timestamp' | 'scanId'>) => void;
  private sequence = 0;

  constructor(params: {
    scanId: string;
    evidenceDir: string;
    onEmit?: (partial: Omit<LiveScanEvent, 'timestamp' | 'scanId'>) => void;
  }) {
    this.scanId = params.scanId;
    this.evidenceDir = params.evidenceDir;
    this.onEmit = params.onEmit;
    fs.mkdirSync(this.evidenceDir, { recursive: true });
  }

  public getAll(): Array<Omit<EvidenceRecord, 'ownerId' | 'createdAt'>> {
    return this.evidenceList;
  }

  public count(): number {
    return this.evidenceList.length;
  }

  public getById(evidenceId?: string): Omit<EvidenceRecord, 'ownerId' | 'createdAt'> | undefined {
    if (!evidenceId) return undefined;
    return this.evidenceList.find((item) => item.id === evidenceId);
  }

  public bindTestResultId(evidenceId: string | undefined, testResultId: string): void {
    if (!evidenceId) return;
    const found = this.evidenceList.find((e) => e.id === evidenceId);
    if (found && !found.testResultId) {
      found.testResultId = testResultId;
    }
  }

  public async captureViewport(opts: Omit<CaptureEvidenceOptions, 'fullPage'>): Promise<CapturedEvidenceResult | null> {
    return this.captureInternal({ ...opts, fullPage: false });
  }

  public async captureFullPage(opts: Omit<CaptureEvidenceOptions, 'fullPage'>): Promise<CapturedEvidenceResult | null> {
    return this.captureInternal({ ...opts, fullPage: true });
  }

  public async captureTargetedElement(
    opts: Omit<CaptureEvidenceOptions, 'fullPage'> & { selector: string },
  ): Promise<CapturedEvidenceResult | null> {
    const highlightId = `__bhx_hl_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    const color = opts.highlightColor || '#EF4444';
    let highlighted = false;

    try {
      highlighted = await opts.page.evaluate(
        ({ sel, id, borderColor }) => {
          try {
            const el = document.querySelector(sel) as HTMLElement | null;
            if (!el) return false;
            el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' });
            const rect = el.getBoundingClientRect();
            if (rect.width <= 0 && rect.height <= 0) return false;

            const overlay = document.createElement('div');
            overlay.id = id;
            overlay.setAttribute('data-bhx-overlay', 'true');
            overlay.style.position = 'fixed';
            overlay.style.left = `${Math.max(2, rect.left - 3)}px`;
            overlay.style.top = `${Math.max(2, rect.top - 3)}px`;
            overlay.style.width = `${Math.min(window.innerWidth - 4, rect.width + 6)}px`;
            overlay.style.height = `${Math.min(window.innerHeight - 4, rect.height + 6)}px`;
            overlay.style.border = `3px solid ${borderColor}`;
            overlay.style.borderRadius = '4px';
            overlay.style.background = 'rgba(239, 68, 68, 0.08)';
            overlay.style.boxShadow = '0 0 0 2px rgba(255,255,255,0.9)';
            overlay.style.pointerEvents = 'none';
            overlay.style.zIndex = '2147483647';
            document.body.appendChild(overlay);
            return true;
          } catch {
            return false;
          }
        },
        { sel: opts.selector, id: highlightId, borderColor: color },
      );
      if (highlighted) {
        await opts.page.waitForTimeout(120);
      }
    } catch {
      highlighted = false;
    }

    try {
      return await this.captureInternal({
        ...opts,
        fullPage: false,
        dedupeAcrossScan: opts.dedupeAcrossScan ?? !highlighted,
      });
    } finally {
      if (highlighted) {
        await opts.page
          .evaluate((id) => {
            document.getElementById(id)?.remove();
          }, highlightId)
          .catch(() => {});
      }
    }
  }

  private async captureInternal(opts: CaptureEvidenceOptions): Promise<CapturedEvidenceResult | null> {
    let rawBuffer: Buffer;
    try {
      rawBuffer = await opts.page.screenshot({
        fullPage: Boolean(opts.fullPage),
        type: 'png',
        timeout: 15_000,
      });
    } catch (err) {
      // Fall back to viewport screenshot if full-page capture fails on gigantic DOMs
      if (opts.fullPage) {
        try {
          rawBuffer = await opts.page.screenshot({
            fullPage: false,
            type: 'png',
            timeout: 12_000,
          });
        } catch {
          console.warn('[EvidenceManager] Screenshot capture failed:', err instanceof Error ? err.message : String(err));
          return null;
        }
      } else {
        console.warn('[EvidenceManager] Screenshot capture failed:', err instanceof Error ? err.message : String(err));
        return null;
      }
    }

    let optimizedBuffer: Buffer;
    let width = 1280;
    let height = 720;

    try {
      const baseImg = sharp(rawBuffer);
      const meta = await baseImg.metadata();
      const origW = meta.width || 1280;
      const origH = meta.height || 720;

      // Clamp full-page screenshots cleanly so PDF/DOCX aspect ratios stay sharp & readable
      let pipeline = sharp(rawBuffer);
      if (opts.fullPage && origH > 3200) {
        pipeline = pipeline.extract({
          left: 0,
          top: 0,
          width: origW,
          height: 3200,
        });
      }

      const targetMaxWidth = opts.fullPage ? 1120 : 1280;
      optimizedBuffer = await pipeline
        .resize({ width: targetMaxWidth, withoutEnlargement: true })
        .png({ compressionLevel: 8 })
        .toBuffer();

      const finalMeta = await sharp(optimizedBuffer).metadata();
      width = finalMeta.width || Math.min(origW, targetMaxWidth);
      height = finalMeta.height || origH;
    } catch {
      optimizedBuffer = rawBuffer;
    }

    const contentHash = crypto.createHash('sha256').update(optimizedBuffer).digest('hex');

    // Deduplicate identical captures across scan unless explicitly capturing a distinct step
    const shouldDedupe = opts.dedupeAcrossScan ?? true;
    if (shouldDedupe && this.hashToId.has(contentHash)) {
      const existingId = this.hashToId.get(contentHash)!;
      const existingRecord = this.getById(existingId);
      if (existingRecord) {
        return {
          evidenceId: existingId,
          record: existingRecord,
          deduplicated: true,
        };
      }
    }

    this.sequence += 1;
    const seqStr = String(this.sequence).padStart(3, '0');
    const catSlug = slugifySegment(opts.evidenceCategory, 16);
    const routeSlug = pageSlugFromUrl(opts.pageUrl);
    const fileName = `${catSlug}_${routeSlug}_${seqStr}.png`;
    const filePath = resolveSafeSubpath(this.evidenceDir, fileName);
    fs.writeFileSync(filePath, optimizedBuffer);

    const evidenceId = `ev_${this.scanId.slice(-10)}_${seqStr}_${contentHash.slice(0, 6)}`.replace(
      /[^a-zA-Z0-9_-]/g,
      '',
    );

    const record: Omit<EvidenceRecord, 'ownerId' | 'createdAt'> = {
      id: evidenceId,
      scanRunId: this.scanId,
      testCaseId: opts.testCaseId,
      testResultId: opts.testResultId,
      type: 'screenshot',
      evidenceCategory: opts.evidenceCategory,
      interactionStep: opts.interactionStep.slice(0, 240),
      contentHash,
      capturedAt: new Date().toISOString(),
      label: opts.label.slice(0, 200),
      pageUrl: opts.pageUrl.slice(0, 500),
      viewport: opts.viewport.slice(0, 40),
      fileName: path.basename(fileName),
      mimeType: 'image/png',
      width,
      height,
    };

    this.evidenceList.push(record);
    this.hashToId.set(contentHash, evidenceId);

    this.onEmit?.({
      type: 'evidence',
      evidence: record,
    });

    return {
      evidenceId,
      record,
      deduplicated: false,
    };
  }
}
