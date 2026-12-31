import { GoogleGenAI } from '@google/genai';
import { z } from 'zod';
import type {
  BugFindingRecord,
  ReportChatMessageRecord,
  ReportDocumentModel,
  ReportTheme,
  ScanMode,
  ScanRunRecord,
  TestCategory,
  TestResultRecord,
} from '../src/types/qa.ts';

function getAiClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    return null;
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
  });
}

async function withGeminiTimeout<T>(promise: Promise<T>, ms = 15_000, label = 'Gemini API'): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export interface DiscoveredPageInventory {
  url: string;
  title: string;
  headings: string[];
  navCount: number;
  controlCount: number;
  formCount: number;
}

export interface DiscoveredSiteContext {
  targetUrl: string;
  pageTitle: string;
  headings: string[];
  navLinks: Array<{ text: string; href: string }>;
  buttons: Array<{ text: string; type: string }>;
  forms: Array<{ action: string; inputNames: string[]; hasPassword: boolean; hasSearch: boolean }>;
  imageCount: number;
  crawledPages?: DiscoveredPageInventory[];
  hasSearch?: boolean;
  hasAuth?: boolean;
}

export interface PlannedScenario {
  title: string;
  category: TestCategory;
  description: string;
  priority: 'critical' | 'high' | 'medium' | 'low';
  targetUrl: string;
  actionHint: string;
  actionType?: 'navigate' | 'click' | 'search' | 'menu' | 'form-validation' | 'responsive';
  selectorHint?: string;
}

const plannedScenariosSchema = z.object({
  scenarios: z
    .array(
      z.object({
        title: z.string().min(3).max(160),
        category: z.enum([
          'navigation',
          'links',
          'buttons',
          'forms',
          'search',
          'auth',
          'responsive',
          'accessibility',
          'visual',
          'console',
          'network',
          'workflow',
        ]),
        description: z.string().min(5).max(500),
        priority: z.enum(['critical', 'high', 'medium', 'low']),
        targetUrl: z.string().max(400),
        actionHint: z.string().max(250),
        actionType: z
          .enum(['navigate', 'click', 'search', 'menu', 'form-validation', 'responsive'])
          .optional(),
        selectorHint: z.string().max(200).optional(),
      }),
    )
    .max(8),
});

export async function planTestScenariosWithGemini(
  discovery: DiscoveredSiteContext,
  scanMode: ScanMode,
  userInstructions?: string,
): Promise<{ scenarios: PlannedScenario[]; plannerNote: string }> {
  const ai = getAiClient();
  if (!ai) {
    return {
      scenarios: [],
      plannerNote: 'Gemini API key unavailable on server; using deterministic Playwright test suite.',
    };
  }

  const crawledPagesBlock = discovery.crawledPages?.length
    ? `Crawled Pages (${discovery.crawledPages.length}): ${discovery.crawledPages
        .slice(0, 12)
        .map((p) => `${p.url} ("${p.title}", headings=${p.headings.slice(0, 2).join('/')}, controls=${p.controlCount})`)
        .join(' | ')}`
    : '';

  const prompt = [
    `Analyze this multi-page website inventory and propose ${scanMode === 'deep' ? '4 to 6' : '2 to 4'} high-value, non-destructive end-to-end QA test scenarios across DIFFERENT discovered pages.`,
    `Target URL: ${discovery.targetUrl}`,
    `Homepage Title: ${discovery.pageTitle}`,
    crawledPagesBlock,
    `Top Headings: ${discovery.headings.slice(0, 8).join(' | ')}`,
    `Nav Links (${discovery.navLinks.length}): ${discovery.navLinks
      .slice(0, 14)
      .map((l) => `${l.text} -> ${l.href}`)
      .join('; ')}`,
    `Buttons/Controls (${discovery.buttons.length}): ${discovery.buttons
      .slice(0, 14)
      .map((b) => b.text)
      .join(', ')}`,
    `Forms (${discovery.forms.length}): ${JSON.stringify(discovery.forms.slice(0, 5))}`,
    `Search Present: ${Boolean(discovery.hasSearch)}, Auth Surface Present: ${Boolean(discovery.hasAuth)}`,
    `Images Count: ${discovery.imageCount}`,
    userInstructions ? `User QA Instructions: ${userInstructions.slice(0, 800)}` : '',
    'Set targetUrl to an actual discovered same-origin URL from the inventory, set actionType to navigate|click|search|menu|form-validation|responsive, and NEVER propose destructive actions.',
  ]
    .filter(Boolean)
    .join('\n');

  try {
    const interaction = await withGeminiTimeout(
      ai.interactions.create({
        model: 'gemini-helium',
        input: prompt,
        system_instruction:
          'You are an expert QA automation architect. Return structured test scenarios grounded strictly in the provided multi-page website inventory.',
        store: false,
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema: {
            type: 'object',
            properties: {
              scenarios: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    title: { type: 'string' },
                    category: {
                      type: 'string',
                      enum: [
                        'navigation',
                        'links',
                        'buttons',
                        'forms',
                        'search',
                        'auth',
                        'responsive',
                        'accessibility',
                        'visual',
                        'console',
                        'network',
                        'workflow',
                      ],
                    },
                    description: { type: 'string' },
                    priority: { type: 'string', enum: ['critical', 'high', 'medium', 'low'] },
                    targetUrl: { type: 'string' },
                    actionHint: { type: 'string' },
                    actionType: {
                      type: 'string',
                      enum: ['navigate', 'click', 'search', 'menu', 'form-validation', 'responsive'],
                    },
                    selectorHint: { type: 'string' },
                  },
                  required: ['title', 'category', 'description', 'priority', 'targetUrl', 'actionHint'],
                },
              },
            },
            required: ['scenarios'],
          },
        },
      }),
      15_000,
      'Gemini test planner',
    );

    const parsed = plannedScenariosSchema.parse(JSON.parse(interaction.output_text || '{"scenarios":[]}'));
    return {
      scenarios: parsed.scenarios,
      plannerNote: `Gemini proposed ${parsed.scenarios.length} prioritized QA journeys across discovered pages.`,
    };
  } catch (err) {
    console.warn('Gemini test planning fallback:', err instanceof Error ? err.message : String(err));
    return {
      scenarios: [],
      plannerNote: 'AI planner could not generate custom scenarios; executed deterministic Playwright suite.',
    };
  }
}

const scanSummarySchema = z.object({
  executiveSummary: z.string().min(20).max(3500),
  recommendations: z
    .array(
      z.object({
        priority: z.enum(['Immediate', 'High', 'Medium', 'Low']),
        title: z.string().min(3).max(200),
        detail: z.string().min(10).max(1500),
      }),
    )
    .min(1)
    .max(8),
  conclusion: z.string().min(20).max(1500),
});

export async function generateScanAnalysisWithGemini(
  scan: Pick<
    ScanRunRecord,
    | 'scanName'
    | 'targetUrl'
    | 'scanMode'
    | 'viewport'
    | 'pagesDiscovered'
    | 'pagesTested'
    | 'passedCount'
    | 'failedCount'
    | 'blockedCount'
    | 'skippedCount'
    | 'qualityScore'
    | 'criticalCount'
    | 'highCount'
    | 'mediumCount'
    | 'lowCount'
  >,
  results: Array<Pick<TestResultRecord, 'testCode' | 'name' | 'status' | 'severity' | 'actualResult'>>,
  bugs: Array<Pick<BugFindingRecord, 'title' | 'severity' | 'status' | 'description' | 'recommendation'>>,
): Promise<{
  executiveSummary: string;
  recommendations: Array<{ priority: 'Immediate' | 'High' | 'Medium' | 'Low'; title: string; detail: string }>;
  conclusion: string;
}> {
  const testedPagesCount = scan.pagesTested ?? scan.pagesDiscovered;
  const fallback = {
    executiveSummary: `BUG HUNTER X executed an autonomous ${scan.scanMode} QA assessment of ${scan.targetUrl}, discovering ${scan.pagesDiscovered} internal URL(s) and visiting & testing ${testedPagesCount} page(s). Across ${results.length} executed checks, ${scan.passedCount} passed, ${scan.failedCount} failed, ${scan.blockedCount} were blocked, and ${scan.skippedCount} were skipped, yielding a transparent Quality Score of ${scan.qualityScore}/100.`,
    recommendations:
      bugs.length > 0
        ? bugs.slice(0, 5).map((b) => ({
            priority:
              b.severity === 'critical'
                ? ('Immediate' as const)
                : b.severity === 'high'
                  ? ('High' as const)
                  : b.severity === 'medium'
                    ? ('Medium' as const)
                    : ('Low' as const),
            title: b.title,
            detail: b.recommendation,
          }))
        : [
            {
              priority: 'Low' as const,
              title: 'Maintain Automated Regression Coverage',
              detail:
                'Continue running scheduled Deep Scans before major releases and supplement automated axe-core checks with manual keyboard and screen-reader testing.',
            },
          ],
    conclusion: `Based on verified multi-page Playwright execution across ${testedPagesCount} tested page(s), ${scan.targetUrl} achieved a Quality Score of ${scan.qualityScore}/100 (${scan.criticalCount} Critical, ${scan.highCount} High, ${scan.mediumCount} Medium findings). Address confirmed failures in priority order and re-verify via a follow-up scan.`,
  };

  const ai = getAiClient();
  if (!ai) return fallback;

  const prompt = [
    'Write a grounded, executive QA report summary, prioritized developer recommendations, and a final assessment based ONLY on the recorded Playwright execution facts below.',
    'STRICT RULE: Never change or invent numbers, pass/fail outcomes, or bugs that are not in the facts below.',
    `Scan: ${scan.scanName} (${scan.targetUrl}), mode=${scan.scanMode}, viewport=${scan.viewport}`,
    `Metrics: qualityScore=${scan.qualityScore}/100, pagesDiscovered=${scan.pagesDiscovered}, pagesTested=${testedPagesCount}, passed=${scan.passedCount}, failed=${scan.failedCount}, blocked=${scan.blockedCount}, skipped=${scan.skippedCount}`,
    `Severities: critical=${scan.criticalCount}, high=${scan.highCount}, medium=${scan.mediumCount}, low=${scan.lowCount}`,
    `Test Results Sample: ${JSON.stringify(results.slice(0, 25))}`,
    `Confirmed/Potential Bugs: ${JSON.stringify(bugs.slice(0, 15))}`,
  ].join('\n');

  try {
    const interaction = await withGeminiTimeout(
      ai.interactions.create({
        model: 'gemini-helium',
        input: prompt,
        system_instruction:
          'You are a Principal QA Architect. Summarize verified automated test outcomes clearly and professionally without fabricating any data.',
        store: false,
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema: {
            type: 'object',
            properties: {
              executiveSummary: { type: 'string' },
              recommendations: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    priority: { type: 'string', enum: ['Immediate', 'High', 'Medium', 'Low'] },
                    title: { type: 'string' },
                    detail: { type: 'string' },
                  },
                  required: ['priority', 'title', 'detail'],
                },
              },
              conclusion: { type: 'string' },
            },
            required: ['executiveSummary', 'recommendations', 'conclusion'],
          },
        },
      }),
      15_000,
      'Gemini summary generator',
    );
    return scanSummarySchema.parse(JSON.parse(interaction.output_text || '{}'));
  } catch (err) {
    console.warn('Gemini summary fallback:', err instanceof Error ? err.message : String(err));
    return fallback;
  }
}

const aiReportEditResponseSchema = z.object({
  assistantReply: z.string().min(1).max(4000),
  changeSummary: z.string().min(1).max(250),
  conflictDetected: z.boolean(),
  conflictWarning: z.string().max(1500).optional(),
  applyChanges: z.boolean(),
  recommendedTheme: z.enum(['executive-dark', 'corporate-light', 'technical-slate']).optional(),
  updatedDocumentModel: z
    .object({
      title: z.string().min(1).max(200),
      subtitle: z.string().max(300).optional(),
      executiveSummary: z.string().min(1).max(8000),
      methodologyNote: z.string().min(1).max(4000),
      sections: z
        .array(
          z.object({
            id: z.string().min(1).max(80),
            heading: z.string().min(1).max(200),
            body: z.string().min(1).max(6000),
            includeInExecutive: z.boolean().optional(),
          }),
        )
        .max(20),
      customTables: z
        .array(
          z.object({
            id: z.string().min(1).max(80),
            title: z.string().min(1).max(160),
            columns: z.array(z.string().max(80)).min(1).max(8),
            rows: z.array(z.array(z.string().max(400)).max(8)).max(50),
          }),
        )
        .max(10)
        .optional(),
      recommendations: z
        .array(
          z.object({
            priority: z.enum(['Immediate', 'High', 'Medium', 'Low']),
            title: z.string().min(1).max(200),
            detail: z.string().min(1).max(1000),
          }),
        )
        .max(30),
      conclusion: z.string().min(1).max(4000),
      screenshotPlacement: z.enum(['inline', 'appendix']),
      includeDetailedLogs: z.boolean().optional(),
    })
    .optional(),
});

export interface AiReportEditOutput {
  assistantReply: string;
  changeSummary: string;
  conflictDetected: boolean;
  conflictWarning?: string;
  applyChanges: boolean;
  recommendedTheme?: ReportTheme;
  updatedDocumentModel?: ReportDocumentModel;
}

export async function editReportWithGemini(params: {
  currentModel: ReportDocumentModel;
  currentTheme: ReportTheme;
  userInstruction: string;
  scan: ScanRunRecord;
  results: TestResultRecord[];
  bugs: BugFindingRecord[];
  chatHistory: Array<Pick<ReportChatMessageRecord, 'role' | 'content'>>;
}): Promise<AiReportEditOutput> {
  const ai = getAiClient();
  if (!ai) {
    throw new Error('Gemini API key is not configured on the server.');
  }

  const immutableFacts = {
    targetUrl: params.scan.targetUrl,
    scanMode: params.scan.scanMode,
    pagesDiscovered: params.scan.pagesDiscovered,
    pagesTested: params.scan.pagesTested ?? params.scan.pagesDiscovered,
    qualityScore: params.scan.qualityScore,
    passedCount: params.scan.passedCount,
    failedCount: params.scan.failedCount,
    blockedCount: params.scan.blockedCount,
    skippedCount: params.scan.skippedCount,
    criticalCount: params.scan.criticalCount,
    highCount: params.scan.highCount,
    mediumCount: params.scan.mediumCount,
    lowCount: params.scan.lowCount,
    testResults: params.results.map((r) => ({
      testCode: r.testCode,
      name: r.name,
      status: r.status,
      severity: r.severity,
      actualResult: r.actualResult,
    })),
    bugFindings: params.bugs.map((b) => ({
      title: b.title,
      severity: b.severity,
      status: b.status,
      pageUrl: b.pageUrl,
      description: b.description,
      recommendation: b.recommendation,
    })),
  };

  const { coverageSummary: _omitCoverage, ...editableModelForPrompt } = params.currentModel;
  const recentHistory = params.chatHistory.slice(-6).map((m) => `${m.role.toUpperCase()}: ${m.content}`).join('\n');

  const prompt = [
    'You are the AI Report Assistant for BUG HUNTER X.',
    'The user wants to edit the structured QA report document model (JSON) before PDF and DOCX regeneration.',
    '',
    'IMMUTABLE RECORDED TEST EVIDENCE (NEVER FABRICATE, HIDE FAILURES, OR ALTER REAL OUTCOMES):',
    JSON.stringify(immutableFacts),
    '',
    `CURRENT THEME: ${params.currentTheme}`,
    'CURRENT REPORT DOCUMENT MODEL:',
    JSON.stringify(editableModelForPrompt),
    '',
    recentHistory ? `RECENT CHAT HISTORY:\n${recentHistory}\n` : '',
    `USER REQUEST: ${params.userInstruction}`,
    '',
    'RULES:',
    '1. If the user asks to falsify test results, claim failed tests passed, hide confirmed critical bugs from the factual record, or invent bugs/screenshots that did not occur: set conflictDetected=true, applyChanges=false, omit updatedDocumentModel, and explain clearly in assistantReply and conflictWarning why recorded evidence cannot be altered.',
    '2. Otherwise, apply the requested editorial, structural, formatting, table, theme, tone, or layout change to updatedDocumentModel, set applyChanges=true, conflictDetected=false, and provide a concise changeSummary (max 15 words).',
    '3. If the user asks to move screenshots into an appendix, set screenshotPlacement="appendix". If inline, set "inline".',
    '4. If the user asks to change the report theme, set recommendedTheme to "executive-dark", "corporate-light", or "technical-slate".',
    '5. If the user asks for a table (e.g., critical bugs table), add/update an entry in customTables populated strictly from the immutable bugFindings/testResults above.',
  ].join('\n');

  const interaction = await ai.interactions.create({
    model: 'gemini-4-hydrogen',
    input: prompt,
    system_instruction:
      'You are an honest, meticulous technical report editor. Preserve factual test evidence strictly while fulfilling editorial, formatting, and presentation edits.',
    store: false,
    response_format: {
      type: 'text',
      mime_type: 'application/json',
      schema: {
        type: 'object',
        properties: {
          assistantReply: { type: 'string' },
          changeSummary: { type: 'string' },
          conflictDetected: { type: 'boolean' },
          conflictWarning: { type: 'string' },
          applyChanges: { type: 'boolean' },
          recommendedTheme: {
            type: 'string',
            enum: ['executive-dark', 'corporate-light', 'technical-slate'],
          },
          updatedDocumentModel: {
            type: 'object',
            properties: {
              title: { type: 'string' },
              subtitle: { type: 'string' },
              executiveSummary: { type: 'string' },
              methodologyNote: { type: 'string' },
              sections: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    id: { type: 'string' },
                    heading: { type: 'string' },
                    body: { type: 'string' },
                    includeInExecutive: { type: 'boolean' },
                  },
                  required: ['id', 'heading', 'body'],
                },
              },
              customTables: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    id: { type: 'string' },
                    title: { type: 'string' },
                    columns: { type: 'array', items: { type: 'string' } },
                    rows: { type: 'array', items: { type: 'array', items: { type: 'string' } } },
                  },
                  required: ['id', 'title', 'columns', 'rows'],
                },
              },
              recommendations: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    priority: { type: 'string', enum: ['Immediate', 'High', 'Medium', 'Low'] },
                    title: { type: 'string' },
                    detail: { type: 'string' },
                  },
                  required: ['priority', 'title', 'detail'],
                },
              },
              conclusion: { type: 'string' },
              screenshotPlacement: { type: 'string', enum: ['inline', 'appendix'] },
              includeDetailedLogs: { type: 'boolean' },
            },
            required: [
              'title',
              'executiveSummary',
              'methodologyNote',
              'sections',
              'recommendations',
              'conclusion',
              'screenshotPlacement',
            ],
          },
        },
        required: ['assistantReply', 'changeSummary', 'conflictDetected', 'applyChanges'],
      },
    },
  });

  const rawText = interaction.output_text || '{}';
  return aiReportEditResponseSchema.parse(JSON.parse(rawText));
}
