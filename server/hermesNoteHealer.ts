import katex from 'katex';
import { GoogleGenAI, ThinkingLevel } from '@google/genai';
import { doc, getDoc } from 'firebase/firestore';
import {
  ensureServerFirestoreAuth,
  getFirebaseProjectConfig,
  serverDb,
} from './firebaseServer.js';
import { adminReadProxy } from './adminReadProxy.js';
import {
  autoCorrectLatexSyntax,
  autoCorrectMathExpression,
  decodeHtmlEntities,
} from '../src/lib/latexAutoCorrect';
import {
  COLEARN_MATH_SPEC_PROMPT_SUMMARY,
  findUnwrappedMathExpressions,
  maskStandaloneCurrencyPreserveLength,
  wrapUnwrappedMathExpressions,
} from '../src/lib/colearnMathCatalog';
import {
  blocksToPlx,
  compileNoteInputToBlocks,
  parseStoredNoteContent,
} from '../src/lib/plxSerializer';
import { verifyPlxDocument } from '../src/lib/plxVerifier';
import type { McpVerificationSummary, NoteBlock } from '../src/types/index.js';

export interface MathRenderAudit {
  totalMathExpressions: number;
  validMathCount: number;
  brokenMathCount: number;
  unwrappedMathCount: number;
  artifactCount: number;
  allVisualClean: boolean;
  brokenExamples: Array<{ latex: string; error: string }>;
  unwrappedExamples: Array<{ snippet: string; category: string; suggestion: string }>;
  artifactExamples: string[];
}

export interface HealNoteInput {
  title: string;
  courseCode?: string;
  courseTitle?: string;
  noteType?: 'lecture' | 'past_question' | 'cbt';
  content: string;
  hint?: string;
  adminIdToken?: string;
}

export interface HealNoteResult {
  success: boolean;
  changed: boolean;
  healedPlx: string;
  healedContentJson: string;
  healedBlocks: NoteBlock[];
  modelUsed: boolean;
  provider: string;
  model: string;
  fallbackReason?: string;
  summary: string;
  beforeAudit: MathRenderAudit;
  afterAudit: MathRenderAudit;
  verificationReport: McpVerificationSummary;
}

interface HermesConfigCacheEntry {
  data: Record<string, any> | null;
  fetchedAt: number;
}

const HERMES_CONFIG_TTL_MS = 300_000;
let hermesConfigCache: HermesConfigCacheEntry | null = null;
let hermesConfigInFlight: Promise<Record<string, any> | null> | null = null;

export function invalidateHermesConfigCache(): void {
  hermesConfigCache = null;
  hermesConfigInFlight = null;
  void adminReadProxy.notifyMutation({ key: 'system:hermes', op: 'invalidate' });
}

function isPrivateOrDisallowedHostname(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (
    h === 'localhost' ||
    h === '0.0.0.0' ||
    h === '::1' ||
    h === 'metadata.google.internal' ||
    h === 'metadata' ||
    h.endsWith('.local') ||
    h.endsWith('.internal') ||
    h.endsWith('.localhost')
  ) {
    return true;
  }
  const ipv4Match = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    const [a, b] = [Number(ipv4Match[1]), Number(ipv4Match[2])];
    if (
      a === 10 ||
      a === 127 ||
      a === 0 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    ) {
      return true;
    }
  }
  if (h.includes(':')) {
    if (h === '::' || h === '::1' || h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe80')) {
      return true;
    }
  }
  return false;
}

function assertSafeExternalBaseUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Invalid external AI endpoint URL.');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('External AI endpoints must use HTTPS.');
  }
  if (isPrivateOrDisallowedHostname(parsed.hostname)) {
    throw new Error('Target AI host is not permitted.');
  }
  return parsed.toString().replace(/\/+$/, '');
}

function normalizeOpenAIBaseUrl(rawUrl?: string, provider?: string): string {
  let url = (rawUrl || '').trim();
  if (!url) {
    if (provider === 'deepseek') return 'https://api.deepseek.com/v1';
    if (provider === 'groq') return 'https://api.groq.com/openai/v1';
    if (provider === 'openrouter') return 'https://openrouter.ai/api/v1';
    return 'https://api.openai.com/v1';
  }
  url = url.replace(/\/+$/, '');
  if (url.startsWith('http://')) url = 'https://' + url.slice(7);
  url = url.replace(/\/+chat\/+completions$/i, '');
  if (/^https?:\/\/api\.openai\.com(\/v1)?$/i.test(url)) url = 'https://api.openai.com/v1';
  else if (/^https?:\/\/api\.groq\.com(\/openai)?(\/v1)?$/i.test(url)) url = 'https://api.groq.com/openai/v1';
  else if (/^https?:\/\/openrouter\.ai(\/api)?(\/v1)?$/i.test(url)) url = 'https://openrouter.ai/api/v1';
  else if (/^https?:\/\/api\.deepseek\.com(\/v1)?$/i.test(url)) url = 'https://api.deepseek.com/v1';
  return assertSafeExternalBaseUrl(url.replace(/\/+$/, ''));
}

function decodeFirestoreRestField(val: any): any {
  if (!val || typeof val !== 'object') return null;
  if ('stringValue' in val) return val.stringValue;
  if ('booleanValue' in val) return Boolean(val.booleanValue);
  if ('integerValue' in val) return Number(val.integerValue);
  if ('doubleValue' in val) return Number(val.doubleValue);
  if ('nullValue' in val) return null;
  if ('arrayValue' in val) {
    const arr = Array.isArray(val.arrayValue?.values) ? val.arrayValue.values : [];
    return arr.map(decodeFirestoreRestField);
  }
  if ('mapValue' in val) {
    const out: Record<string, any> = {};
    const fields = val.mapValue?.fields || {};
    for (const [k, v] of Object.entries(fields)) {
      out[k] = decodeFirestoreRestField(v);
    }
    return out;
  }
  return null;
}

async function fetchHermesDocViaAdminRest(adminIdToken: string): Promise<Record<string, any> | null> {
  const cfg = getFirebaseProjectConfig();
  const projectId = encodeURIComponent(cfg.projectId || 'pantheon-study');
  const dbId = encodeURIComponent(cfg.firestoreDatabaseId || '(default)');
  const url = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/${dbId}/documents/system/hermes`;
  const resp = await fetch(url, {
    method: 'GET',
    headers: { Authorization: `Bearer ${adminIdToken}` },
  });
  if (!resp.ok) {
    throw new Error(`Firestore REST GET system/hermes returned HTTP ${resp.status}`);
  }
  const docJson: any = await resp.json();
  if (!docJson?.fields) return null;
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(docJson.fields)) {
    out[k] = decodeFirestoreRestField(v);
  }
  return out;
}

async function fetchHermesDocCached(adminIdToken?: string): Promise<Record<string, any> | null> {
  const proxyDoc = await adminReadProxy.getServerSystemDoc('system:hermes').catch(() => null);
  if (proxyDoc) {
    hermesConfigCache = { data: proxyDoc, fetchedAt: Date.now() };
    return proxyDoc;
  }

  const now = Date.now();
  if (
    hermesConfigCache &&
    hermesConfigCache.data &&
    now - hermesConfigCache.fetchedAt < HERMES_CONFIG_TTL_MS
  ) {
    return hermesConfigCache.data;
  }
  if (hermesConfigInFlight && !adminIdToken) return hermesConfigInFlight;
  const loader = (async () => {
    try {
      await ensureServerFirestoreAuth();
      const snap = await getDoc(doc(serverDb, 'system', 'hermes'));
      const data = snap.exists() ? (snap.data() as Record<string, any>) : null;
      if (data) {
        hermesConfigCache = { data, fetchedAt: Date.now() };
        return data;
      }
    } catch (sdkErr) {
      if (!adminIdToken) {
        console.warn('[HermesHealer] Failed reading system/hermes via serverDb:', sdkErr);
      }
    }

    if (adminIdToken) {
      try {
        const restData = await fetchHermesDocViaAdminRest(adminIdToken);
        if (restData) {
          hermesConfigCache = { data: restData, fetchedAt: Date.now() };
          return restData;
        }
      } catch (restErr) {
        console.warn('[HermesHealer] Failed reading system/hermes via admin REST:', restErr);
      }
    }

    return hermesConfigCache?.data ?? null;
  })();

  if (!adminIdToken) {
    hermesConfigInFlight = loader.finally(() => {
      hermesConfigInFlight = null;
    });
    return hermesConfigInFlight;
  }
  return loader;
}

export async function resolveHermesConfigCached(
  incomingConfig?: any,
  adminIdToken?: string
): Promise<{
  cfg: any;
  provider: string;
  apiKey: string;
  baseUrl: string;
}> {
  let cfg = incomingConfig && typeof incomingConfig === 'object' ? { ...incomingConfig } : null;
  if (!cfg || (!cfg.apiKey && !cfg.model)) {
    const dbCfg = await fetchHermesDocCached(adminIdToken);
    if (dbCfg) {
      cfg = {
        ...(dbCfg || {}),
        ...(cfg || {}),
        provider: cfg?.provider || dbCfg.provider,
        model: cfg?.model || dbCfg.model,
        baseUrl: cfg?.baseUrl || dbCfg.baseUrl,
        apiKey: cfg?.apiKey || dbCfg.apiKey,
      };
    }
  }

  let provider = String(cfg?.provider || 'gemini').toLowerCase().trim() || 'gemini';
  if (
    cfg?.baseUrl &&
    !String(cfg.baseUrl).includes('generativelanguage.googleapis.com') &&
    provider === 'gemini'
  ) {
    provider = 'custom';
  }

  let apiKey = String(cfg?.apiKey || '').trim();
  if (!apiKey) {
    if (provider === 'gemini') apiKey = String(process.env.GEMINI_API_KEY || '').trim();
    else if (provider === 'openrouter') apiKey = String(process.env.OPENROUTER_API_KEY || '').trim();
    else if (provider === 'groq') apiKey = String(process.env.GROQ_API_KEY || '').trim();
    else if (provider === 'openai') apiKey = String(process.env.OPENAI_API_KEY || '').trim();
  }

  const baseUrl = String(cfg?.baseUrl || '').trim();
  return {
    cfg: cfg || { provider, model: 'gemini-4-hydrogen' },
    provider,
    apiKey,
    baseUrl,
  };
}

/**
 * Safely recovers serialized JSON arrays/objects even when nested stringified or containing
 * unescaped LaTeX backslashes (\alpha, \frac, \ce).
 */
function tryParseJsonWithLatexRecovery(raw: string): any | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const attempts = [trimmed, trimmed.replace(/\\(?!["\\/bfnrtu])/g, '\\\\')];
  for (const candidate of attempts) {
    try {
      let parsed = JSON.parse(candidate);
      if (typeof parsed === 'string') {
        const inner = parsed.trim();
        if (
          (inner.startsWith('[') && inner.endsWith(']')) ||
          (inner.startsWith('{') && inner.endsWith('}'))
        ) {
          try {
            parsed = JSON.parse(inner);
          } catch {
            try {
              parsed = JSON.parse(inner.replace(/\\(?!["\\/bfnrtu])/g, '\\\\'));
            } catch {}
          }
        }
      }
      return parsed;
    } catch {}
  }
  return null;
}

/**
 * Unwraps nested serialized JSON block wrappers, double-encoded strings, markdown code fences,
 * and escaped literal newlines into clean readable PLX / NoteBlock[] structure.
 */
export function unwrapNestedJsonOrPlxArtifacts(raw: string): string {
  if (!raw) return '';
  let current = raw.trim();

  // Strip surrounding markdown code fences (```plx ... ``` / ```json ... ```)
  current = current
    .replace(/^```(?:plx|xml|html|json|markdown|md)?\s*\n?/i, '')
    .replace(/\n?```\s*$/i, '')
    .trim();

  for (let pass = 0; pass < 3; pass++) {
    const parsed = tryParseJsonWithLatexRecovery(current);
    if (!parsed) break;

    if (Array.isArray(parsed)) {
      const blocks: NoteBlock[] = parsed.map((item, idx) => {
        if (typeof item === 'string') {
          return { id: String(idx + 1), type: 'text', content: item };
        }
        let blockContent =
          typeof item?.content === 'string'
            ? item.content
            : item?.text
              ? String(item.text)
              : JSON.stringify(item ?? '');

        // Unwrap nested JSON inside text/question/table cells
        if (typeof blockContent === 'string' && blockContent.trim().startsWith('"')) {
          const innerStr = tryParseJsonWithLatexRecovery(blockContent);
          if (typeof innerStr === 'string') blockContent = innerStr;
        }
        return {
          id: item?.id ? String(item.id) : String(idx + 1),
          type: item?.type || 'text',
          content: String(blockContent ?? ''),
          ...(item?.settings ? { settings: item.settings } : {}),
        };
      });
      return blocksToPlx(blocks);
    }

    if (typeof parsed === 'object' && parsed !== null) {
      if (Array.isArray(parsed.blocks)) {
        current = JSON.stringify(parsed.blocks);
        continue;
      }
      if (typeof parsed.plx === 'string') {
        current = parsed.plx.trim();
        continue;
      }
      if (typeof parsed.content === 'string') {
        current = parsed.content.trim();
        continue;
      }
    }

    if (typeof parsed === 'string') {
      current = parsed.trim();
      continue;
    }
    break;
  }

  // Decode literal escaped newlines/tabs ONLY outside math commands (\neq, \nabla, \nu, \to, \tan, \theta)
  if (/\\n/.test(current) && !/\n/.test(current)) {
    current = current.replace(/\\n(?![a-zA-Z])/g, '\n');
  }
  return current;
}

function cleanTextField(raw: string): string {
  if (!raw) return '';
  let text = unwrapNestedJsonOrPlxArtifacts(decodeHtmlEntities(raw));
  // Strip accidental code fences embedded in prose
  text = text.replace(/```(?:latex|math|plx|json|text)?\s*\n?([\s\S]*?)\n?```/gi, '$1');
  // Normalize backslash-escaped quotes from dirty JSON dumps
  text = text.replace(/\\"/g, '"');
  // Auto-correct & wrap every unwrapped math expression category
  text = autoCorrectLatexSyntax(text);
  // Clean accidental duplicate spaces before punctuation while preserving newlines
  text = text.replace(/[ \t]{2,}/g, ' ').trim();
  return text;
}

function cleanMathBlockContent(raw: string): string {
  let inner = decodeHtmlEntities(String(raw || '')).trim();
  inner = inner.replace(/^\$\$?/, '').replace(/\$\$?$/, '').trim();
  // Remove markdown code fences inside math blocks
  inner = inner.replace(/^```(?:latex|math)?\s*/i, '').replace(/```\s*$/i, '').trim();
  return autoCorrectMathExpression(inner);
}

/**
 * Deterministically removes JSON/markup artifacts and normalizes + wraps every CoLearn math
 * expression across all blocks of a note.
 */
export function cleanUnreadableNoteArtifacts(rawInput: string): {
  blocks: NoteBlock[];
  plxMarkup: string;
} {
  const unwrapped = unwrapNestedJsonOrPlxArtifacts(rawInput);
  const parsed = parseStoredNoteContent(unwrapped);

  const cleanedBlocks: NoteBlock[] = [];
  for (const block of parsed.blocks) {
    if (!block) continue;
    if (block.type === 'math') {
      const cleanedMath = cleanMathBlockContent(block.content);
      if (cleanedMath) {
        cleanedBlocks.push({ ...block, content: cleanedMath });
      }
    } else if (block.type === 'diagram' || block.type === 'video') {
      cleanedBlocks.push({ ...block, content: String(block.content || '').trim() });
    } else if (block.type === 'table') {
      const rowsParsed = tryParseJsonWithLatexRecovery(block.content);
      if (Array.isArray(rowsParsed)) {
        const cleanedRows = rowsParsed.map((row: any) =>
          Array.isArray(row) ? row.map((cell: any) => cleanTextField(String(cell ?? ''))) : row
        );
        cleanedBlocks.push({ ...block, content: JSON.stringify(cleanedRows) });
      } else {
        cleanedBlocks.push({ ...block, content: cleanTextField(block.content) });
      }
    } else if (block.type === 'question') {
      const qParsed = tryParseJsonWithLatexRecovery(block.content);
      if (qParsed && typeof qParsed === 'object') {
        const healedQ = {
          question: cleanTextField(String(qParsed.question || qParsed.text || '')),
          correct: cleanTextField(String(qParsed.correct || qParsed.correctAnswer || '')),
          incorrect: Array.isArray(qParsed.incorrect || qParsed.incorrectAnswers)
            ? (qParsed.incorrect || qParsed.incorrectAnswers).map((i: any) =>
                cleanTextField(String(i ?? ''))
              )
            : [],
          explanation: cleanTextField(String(qParsed.explanation || '')),
        };
        cleanedBlocks.push({ ...block, content: JSON.stringify(healedQ) });
      } else {
        cleanedBlocks.push({ ...block, content: cleanTextField(block.content) });
      }
    } else {
      // Unwrap nested JSON inside text/h1/h2/list blocks recursively if leaked
      const maybeNested = tryParseJsonWithLatexRecovery(block.content);
      if (Array.isArray(maybeNested)) {
        for (let ni = 0; ni < maybeNested.length; ni++) {
          const sub = maybeNested[ni];
          const subText = cleanTextField(
            typeof sub === 'string' ? sub : String(sub?.content ?? sub?.text ?? '')
          );
          if (subText) {
            cleanedBlocks.push({
              id: `${block.id || 'b'}_${ni + 1}`,
              type: sub?.type || block.type,
              content: subText,
            });
          }
        }
        continue;
      }
      const cleaned = wrapUnwrappedMathExpressions(cleanTextField(block.content));
      if (cleaned) {
        cleanedBlocks.push({ ...block, content: cleaned });
      }
    }
  }

  return {
    blocks: cleanedBlocks,
    plxMarkup: blocksToPlx(cleanedBlocks),
  };
}

function testSingleKatexExpression(
  expr: string,
  displayMode: boolean
): { ok: boolean; error?: string } {
  const clean = expr.trim();
  if (!clean) return { ok: false, error: 'Empty math expression' };
  if (/\\ce\s*\{/.test(clean)) {
    return {
      ok: false,
      error: '\\ce{...} (mhchem) is unsupported in CoLearn KaTeX; use standard subscripts/arrows.',
    };
  }
  try {
    katex.renderToString(clean, {
      displayMode,
      throwOnError: true,
      strict: 'ignore',
      trust: false,
      output: 'html',
    });
    return { ok: true };
  } catch (err: any) {
    return { ok: false, error: err?.message || String(err) };
  }
}

function extractInlineExpressionsFromString(
  rawText: string,
  delimitedOut: Array<{ expr: string; display: boolean }>,
  unwrappedOut: Array<{ snippet: string; category: string; suggestion: string }>,
  artifactsOut: string[]
) {
  if (!rawText) return;

  // Detect leaked JSON / code fences / escaped artifact tokens
  if (
    /\{\s*"(?:type|content|blocks|proposedPayload|courseId)"\s*:/.test(rawText) ||
    /```/.test(rawText) ||
    /\\\\[nrt]/.test(rawText)
  ) {
    const snippet = rawText.replace(/\s+/g, ' ').trim().slice(0, 120);
    artifactsOut.push(snippet);
  }

  let masked = rawText;

  // 1. <MATH>...</MATH>
  masked = masked.replace(/<MATH>([\s\S]*?)<\/MATH>/gi, (full, inner) => {
    delimitedOut.push({ expr: String(inner || '').trim(), display: true });
    return full.replace(/[^\n]/g, ' ');
  });

  // 2. $$...$$
  masked = masked.replace(/\$\$([\s\S]*?)\$\$/g, (full, inner) => {
    delimitedOut.push({ expr: String(inner || '').trim(), display: true });
    return full.replace(/[^\n]/g, ' ');
  });

  // 2.5 Mask standalone currency values ($50, $1,200) so they don't pair with later $...$
  masked = maskStandaloneCurrencyPreserveLength(masked);

  // 3. Single-line $...$
  masked = masked.replace(/(?<!\\)\$(?!\$)([^$\n]+?)(?<!\\)\$/g, (full, inner) => {
    const trimmed = String(inner || '').trim();
    if (/^\d+(?:\.\d{2})?\s+(?:and|or|plus|minus|to)\s+\d+(?:\.\d{2})?$/i.test(trimmed)) {
      return full;
    }
    delimitedOut.push({ expr: trimmed, display: false });
    return full.replace(/[^\n]/g, ' ');
  });

  // 4. Exhaustive scan of remaining unwrapped prose against COLEARN_MATH_CATEGORIES
  const hits = findUnwrappedMathExpressions(masked);
  for (const h of hits) {
    unwrappedOut.push({
      snippet: h.match,
      category: h.category,
      suggestion: h.suggestion,
    });
  }
}

/**
 * Full mathematical & readability audit across note blocks:
 * checks EVERY KaTeX formula ($...$, $$...$$, <MATH>), EVERY unwrapped mathematical expression
 * in prose (per colearnMathCatalog), and any JSON/artifact leaks.
 */
export function extractMathRenderAudit(blocks: NoteBlock[]): MathRenderAudit {
  const delimitedExprs: Array<{ expr: string; display: boolean }> = [];
  const unwrappedExamples: Array<{ snippet: string; category: string; suggestion: string }> = [];
  const artifactExamples: string[] = [];

  for (const b of blocks) {
    if (!b || !b.content) continue;
    if (b.type === 'diagram' || b.type === 'video') continue;

    if (b.type === 'math') {
      const clean = b.content.trim().replace(/^\$\$?|\$\$?$/g, '').trim();
      delimitedExprs.push({ expr: clean, display: true });
      if (/\$/.test(clean)) {
        artifactExamples.push(`Stray $ inside <MATH>: ${clean.slice(0, 80)}`);
      }
    } else if (b.type === 'table') {
      const parsed = tryParseJsonWithLatexRecovery(b.content);
      if (Array.isArray(parsed)) {
        for (const row of parsed) {
          if (Array.isArray(row)) {
            for (const cell of row) {
              extractInlineExpressionsFromString(
                String(cell ?? ''),
                delimitedExprs,
                unwrappedExamples,
                artifactExamples
              );
            }
          }
        }
      } else {
        extractInlineExpressionsFromString(
          b.content,
          delimitedExprs,
          unwrappedExamples,
          artifactExamples
        );
      }
    } else if (b.type === 'question') {
      const q = tryParseJsonWithLatexRecovery(b.content);
      if (q && typeof q === 'object') {
        const parts = [
          String(q.question || q.text || ''),
          String(q.correct || q.correctAnswer || ''),
          ...(Array.isArray(q.incorrect || q.incorrectAnswers)
            ? (q.incorrect || q.incorrectAnswers).map((x: any) => String(x ?? ''))
            : []),
          String(q.explanation || ''),
        ];
        for (const p of parts) {
          extractInlineExpressionsFromString(
            p,
            delimitedExprs,
            unwrappedExamples,
            artifactExamples
          );
        }
      } else {
        extractInlineExpressionsFromString(
          b.content,
          delimitedExprs,
          unwrappedExamples,
          artifactExamples
        );
      }
    } else {
      extractInlineExpressionsFromString(
        b.content,
        delimitedExprs,
        unwrappedExamples,
        artifactExamples
      );
    }
  }

  let validMathCount = 0;
  const brokenExamples: Array<{ latex: string; error: string }> = [];

  for (const item of delimitedExprs) {
    const res = testSingleKatexExpression(item.expr, item.display);
    if (res.ok) {
      validMathCount++;
    } else {
      brokenExamples.push({
        latex: item.expr.slice(0, 120),
        error: res.error || 'KaTeX render failed',
      });
    }
  }

  const brokenMathCount = brokenExamples.length;
  const unwrappedMathCount = unwrappedExamples.length;
  const artifactCount = artifactExamples.length;

  return {
    totalMathExpressions: delimitedExprs.length,
    validMathCount,
    brokenMathCount,
    unwrappedMathCount,
    artifactCount,
    allVisualClean:
      brokenMathCount === 0 && unwrappedMathCount === 0 && artifactCount === 0,
    brokenExamples: brokenExamples.slice(0, 20),
    unwrappedExamples: unwrappedExamples.slice(0, 25),
    artifactExamples: artifactExamples.slice(0, 15),
  };
}

function raceChunkTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${Math.round(ms / 1000)}s`));
    }, ms);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

async function callActiveHermesTextCompletion(
  systemPrompt: string,
  userPrompt: string,
  overrideConfig?: {
    cfg: any;
    provider: string;
    apiKey: string;
    baseUrl: string;
  },
  timeoutMs: number = 120_000
): Promise<{ text: string; provider: string; model: string }> {
  const resolved = overrideConfig || (await resolveHermesConfigCached());
  const { cfg, provider, apiKey, baseUrl } = resolved;

  let model =
    String(cfg?.model || '').trim() ||
    (provider === 'gemini'
      ? 'gemini-4-hydrogen'
      : provider === 'groq'
        ? 'llama-3.3-70b-versatile'
        : provider === 'openrouter'
          ? 'google/gemini-2.0-flash-001'
          : 'gpt-4o-mini');

  if (provider === 'groq' && model.includes('/')) {
    const parts = model.split('/');
    model = parts[parts.length - 1];
  }

  const isGemini =
    provider === 'gemini' ||
    (baseUrl && baseUrl.includes('generativelanguage.googleapis.com'));

  if (isGemini) {
    const geminiKey = apiKey || String(process.env.GEMINI_API_KEY || '').trim();
    if (!geminiKey) {
      throw new Error('Gemini API key is not configured for Hermes.');
    }
    const cleanBase = baseUrl ? assertSafeExternalBaseUrl(baseUrl) : undefined;
    const ai = new GoogleGenAI({
      apiKey: geminiKey,
      httpOptions: {
        headers: { 'User-Agent': 'aistudio-build' },
        ...(cleanBase ? { baseUrl: cleanBase } : {}),
      },
    });
    const controller = new AbortController();
    const geminiTimeoutMs = Math.min(timeoutMs, 95_000);
    const timeout = setTimeout(() => controller.abort(), geminiTimeoutMs);
    try {
      const resp = await ai.models.generateContent({
        model,
        contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
        config: {
          systemInstruction: systemPrompt,
          abortSignal: controller.signal,
          ...(model.startsWith('gemini-4-') || model.startsWith('gemini-3')
            ? { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }
            : {}),
        },
      });
      const outText = String(resp.text || '').trim();
      if (!outText) throw new Error('Gemini returned an empty response.');
      return { text: outText, provider: 'gemini', model };
    } catch (err: any) {
      if (err?.name === 'AbortError' || String(err?.message || '').toLowerCase().includes('aborted')) {
        throw new Error(`Hermes Gemini request timed out after ${Math.round(geminiTimeoutMs / 1000)}s`);
      }
      throw err;
    } finally {
      clearTimeout(timeout);
    }
  }

  // OpenAI-compatible provider (OpenRouter, Groq, OpenAI, Custom)
  if (!apiKey && !baseUrl) {
    throw new Error(`Hermes provider "${provider}" is missing an API key or baseUrl.`);
  }
  const normalizedBase = normalizeOpenAIBaseUrl(baseUrl, provider);
  const primaryEndpoint = `${normalizedBase}/chat/completions`;
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'text/event-stream, application/json',
    'User-Agent': 'CoLearn-Hermes-Healer/1.0',
  };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  if (provider === 'openrouter' || primaryEndpoint.includes('openrouter.ai')) {
    headers['HTTP-Referer'] = process.env.APP_URL || 'https://colearn.com.ng';
    headers['X-Title'] = 'CoLearn Hermes Note Healer';
  }

  const requestBody = JSON.stringify({
    model,
    stream: true,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ],
  });

  const controller = new AbortController();
  const totalTimeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let resp = await fetch(primaryEndpoint, {
      method: 'POST',
      headers,
      signal: controller.signal,
      body: requestBody,
    });

    // Automatic 404/405 fallback toggling /v1 prefix (matching /api/hermes/chat)
    if (!resp.ok && (resp.status === 404 || resp.status === 405)) {
      let fallbackEndpoint: string | null = null;
      if (!normalizedBase.endsWith('/v1') && !normalizedBase.includes('/v1/')) {
        fallbackEndpoint = `${normalizedBase}/v1/chat/completions`;
      } else if (normalizedBase.endsWith('/v1')) {
        fallbackEndpoint = `${normalizedBase.replace(/\/v1$/, '')}/chat/completions`;
      }
      if (fallbackEndpoint && fallbackEndpoint !== primaryEndpoint) {
        const retryResp = await fetch(fallbackEndpoint, {
          method: 'POST',
          headers,
          signal: controller.signal,
          body: requestBody,
        });
        if (retryResp.ok) {
          resp = retryResp;
        }
      }
    }

    if (!resp.ok) {
      const errBody = await resp.text().catch(() => '');
      throw new Error(
        `Hermes model request failed (${resp.status}): ${errBody.slice(0, 200)}`
      );
    }

    const contentType = (resp.headers.get('content-type') || '').toLowerCase();
    if (contentType.includes('application/json') || !resp.body) {
      const json: any = await resp.json();
      const outText = String(json?.choices?.[0]?.message?.content || '').trim();
      if (!outText) {
        throw new Error('Hermes model returned empty content.');
      }
      return { text: outText, provider, model };
    }

    // Consume SSE stream (prevents gateway/proxy idle timeouts on long 180+ formula notes)
    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let collected = '';
    let streamDone = false;

    try {
      while (!streamDone) {
        const { value, done } = await raceChunkTimeout(
          reader.read(),
          45_000,
          `Hermes stream chunk (${provider}/${model})`
        );
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';
        for (const rawLine of lines) {
          const trimmed = rawLine.trim();
          if (!trimmed.startsWith('data:')) continue;
          const dataStr = trimmed.slice(5).trim();
          if (dataStr === '[DONE]') {
            streamDone = true;
            break;
          }
          try {
            const parsed = JSON.parse(dataStr);
            const delta =
              parsed?.choices?.[0]?.delta?.content ??
              parsed?.choices?.[0]?.text ??
              '';
            if (delta) {
              collected += String(delta);
            }
          } catch {}
        }
      }
    } finally {
      try {
        await reader.cancel();
      } catch {}
    }

    const outText = collected.trim();
    if (!outText) {
      throw new Error('Hermes streaming model returned empty content.');
    }
    return { text: outText, provider, model };
  } catch (err: any) {
    if (err?.name === 'AbortError' || String(err?.message || '').toLowerCase().includes('aborted')) {
      throw new Error(`Hermes AI request timed out after ${Math.round(timeoutMs / 1000)}s`);
    }
    throw err;
  } finally {
    clearTimeout(totalTimeout);
  }
}

const HERMES_HEALER_SYSTEM_PROMPT = `You are the CoLearn Hermes Note Crosscheck & Math Repair Engine.

Your job is to inspect a CoLearn study/lecture note and return an impeccably formatted, student-readable **PLX v4.0** document with 100% valid KaTeX mathematics.

CRITICAL REQUIREMENTS:
1. OUTPUT FORMAT:
   - Return ONLY raw \`<PLX>...</PLX>\` markup (NO markdown code fences like \`\`\`plx, NO preamble, NO JSON wrappers).
   - Valid top-level PLX tags ONLY: <H1>, <H2>, <TEXT>, <B>, <I>, <U>, <MATH>, <LIST>, <ORDERED>, <TABLE>, <VIDEO>, <DIAGRAM>, <QUES>.
   - In Study/Lecture notes (\`study-material\` mode), avoid <QUES> blocks unless requested; explain concepts clearly inside <H2>, <TEXT>, <LIST>, <ORDERED>, <MATH>, and <TABLE>.
   - Tables must be clean CSV rows inside <TABLE>...</TABLE> WITHOUT markdown separator rows (\`|---|---|\`).

2. REMOVE READABILITY ARTIFACTS:
   - Eliminate raw JSON fragments (\`[{"type":"text"...}]\`), stray escaped newlines (\`\\n\`), escaped quotes (\`\\"\`), broken HTML entities (\`&amp;\`), markdown code fences inside prose, or confusing wrapper boilerplate.
   - Keep all academic explanations accurate, clear, well-structured, and easy for university students to read.

3. STRICT DELIMITER & KATEX COMPLIANCE:
${COLEARN_MATH_SPEC_PROMPT_SUMMARY}

4. DOUBLE-CHECK EVERY SINGLE LINE OF PROSE BEFORE ANSWERING:
   - Did you leave ANY \`f(x,y)\`, \`(x0,y0)\`, \`f(x0,y0)\`, \`lim_{(x,y)→(x0,y0)}\`, \`dy/dx\`, \`∂f/∂x\`, \`sin(x)\`, \`x^2\`, \`a_n\`, \`→\`, \`≤\`, \`≥\`, \`∈\`, \`ℝ\`, or Greek letter unwrapped outside \`$...$\` or \`<MATH>\`?
   - Convert EVERY such expression into valid single-line \`$...$\` (e.g. \`$f(x,y)$\`, \`$(x_0, y_0)$\`, \`$\\lim_{(x,y) \\to (x_0, y_0)} f(x,y)$\`, \`$f(x_0, y_0) = \\lim_{(x,y) \\to (x_0, y_0)} f(x,y)$\`) or \`<MATH>...</MATH>\`.`;

function stripToPlxDocument(rawLlmOutput: string): string {
  const unwrapped = unwrapNestedJsonOrPlxArtifacts(rawLlmOutput);
  const plxMatch = /<PLX>[\s\S]*<\/PLX>/i.exec(unwrapped);
  return plxMatch ? plxMatch[0] : unwrapped;
}

function scoreCompiledNoteHealth(
  audit: MathRenderAudit,
  verificationErrorCount: number
): number {
  return (
    audit.brokenMathCount * 10 +
    audit.unwrappedMathCount * 3 +
    audit.artifactCount * 5 +
    verificationErrorCount * 10
  );
}

function splitBlocksIntoChunks(
  blocks: NoteBlock[],
  maxBlocksPerChunk = 12,
  maxCharsPerChunk = 4200
): NoteBlock[][] {
  const chunks: NoteBlock[][] = [];
  let current: NoteBlock[] = [];
  let currentLen = 0;

  for (const b of blocks) {
    const bLen = String(b?.content || '').length + 40;
    if (
      current.length > 0 &&
      (current.length >= maxBlocksPerChunk || currentLen + bLen > maxCharsPerChunk)
    ) {
      chunks.push(current);
      current = [];
      currentLen = 0;
    }
    current.push(b);
    currentLen += bLen;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

async function healSinglePlxPass(
  plxInput: string,
  input: HealNoteInput,
  noteType: 'lecture' | 'past_question' | 'cbt',
  mode: 'study-material' | 'note',
  resolvedCfg: Awaited<ReturnType<typeof resolveHermesConfigCached>>,
  chunkLabel?: string,
  timeoutMs = 95_000
): Promise<{
  plxMarkup: string;
  blocks: NoteBlock[];
  provider: string;
  model: string;
  audit: MathRenderAudit;
  verificationErrors: number;
}> {
  const chunkAudit = extractMathRenderAudit(parseStoredNoteContent(plxInput).blocks);
  const prompt = [
    `Course: ${input.courseCode || 'N/A'} — ${input.courseTitle || ''}`,
    `Note Title: ${input.title}${chunkLabel ? ` (${chunkLabel})` : ''}`,
    `Note Type: ${noteType} (PLX mode: ${mode})`,
    input.hint ? `Admin Guidance: ${input.hint}` : '',
    '',
    `Audit findings for this ${chunkLabel ? 'section' : 'note'}:`,
    `- Delimited KaTeX errors: ${chunkAudit.brokenMathCount}`,
    `- Unwrapped math expressions detected in prose: ${chunkAudit.unwrappedMathCount}`,
    `- Unreadable JSON/artifact leaks: ${chunkAudit.artifactCount}`,
    chunkAudit.unwrappedExamples.length > 0
      ? `- Sample unwrapped math: ${chunkAudit.unwrappedExamples
          .slice(0, 8)
          .map((u) => `"${u.snippet}" (${u.category})`)
          .join(', ')}`
      : '',
    chunkAudit.brokenExamples.length > 0
      ? `- Sample KaTeX errors: ${chunkAudit.brokenExamples
          .slice(0, 6)
          .map((b) => `"${b.latex}" -> ${b.error}`)
          .join(' | ')}`
      : '',
    '',
    'SECTION PLX TO CROSSCHECK & HEAL (return ONLY <PLX>...</PLX> for these blocks):',
    plxInput,
  ]
    .filter(Boolean)
    .join('\n');

  const completion = await callActiveHermesTextCompletion(
    HERMES_HEALER_SYSTEM_PROMPT,
    prompt,
    resolvedCfg,
    timeoutMs
  );

  const candidatePlx = stripToPlxDocument(completion.text);
  const cleaned = cleanUnreadableNoteArtifacts(candidatePlx);
  const compiled = compileNoteInputToBlocks(
    cleaned.blocks.length > 0 ? cleaned.plxMarkup : plxInput,
    noteType
  );
  const audit = extractMathRenderAudit(compiled.blocks);

  return {
    plxMarkup: compiled.plxMarkup,
    blocks: compiled.blocks,
    provider: completion.provider,
    model: completion.model,
    audit,
    verificationErrors: compiled.verification.errors.length,
  };
}

export async function healNoteWithHermesModel(
  input: HealNoteInput
): Promise<HealNoteResult> {
  const noteType = input.noteType || 'lecture';
  const mode = noteType === 'lecture' ? 'study-material' : 'note';

  const originalParsed = parseStoredNoteContent(input.content);
  const beforeAudit = extractMathRenderAudit(originalParsed.blocks);

  // Step 1: Deterministic catalog cleaning & math auto-wrapping before Hermes pass
  const preCleaned = cleanUnreadableNoteArtifacts(input.content);

  let resolvedCfg: Awaited<ReturnType<typeof resolveHermesConfigCached>> | null = null;
  let activeProvider = 'deterministic';
  let activeModel = 'catalog-auto-healer';
  let modelUsed = false;
  let fallbackReason: string | undefined;

  let workingPlx = preCleaned.plxMarkup;

  try {
    resolvedCfg = await resolveHermesConfigCached(undefined, input.adminIdToken);
    const hasUsableKey =
      Boolean(resolvedCfg.apiKey) ||
      Boolean(resolvedCfg.baseUrl) ||
      Boolean(process.env.GEMINI_API_KEY);

    if (!hasUsableKey) {
      fallbackReason = 'No active Hermes API key or custom endpoint URL found in system/hermes.';
    } else if (preCleaned.plxMarkup.length > 6500 && preCleaned.blocks.length > 6) {
      // Chunk large notes so Hermes AI finishes quickly without timing out regenerating 250+ formulas
      const chunks = splitBlocksIntoChunks(preCleaned.blocks, 12, 4200);
      const chunkPlans = chunks.map((chunkBlocks, idx) => {
        const chunkPlx = blocksToPlx(chunkBlocks);
        const compiled = compileNoteInputToBlocks(chunkPlx, noteType);
        const audit = extractMathRenderAudit(compiled.blocks);
        const score = scoreCompiledNoteHealth(audit, compiled.verification.errors.length);
        return { idx, chunkBlocks, chunkPlx, compiled, audit, score };
      });

      const dirtyPlans = chunkPlans.filter((p) => p.score > 0);
      // Prioritize every chunk with errors/unwrapped math; if all deterministic-clean, heal up to 6 chunks for readability
      const selectedPlans = (dirtyPlans.length > 0 ? dirtyPlans : chunkPlans).slice(0, 8);
      const healedChunkByIdx = new Map<number, NoteBlock[]>();
      let firstChunkError: string | undefined;

      const CONCURRENCY = 3;
      for (let start = 0; start < selectedPlans.length; start += CONCURRENCY) {
        const batch = selectedPlans.slice(start, start + CONCURRENCY);
        const results = await Promise.allSettled(
          batch.map((plan) =>
            healSinglePlxPass(
              plan.chunkPlx,
              input,
              noteType,
              mode,
              resolvedCfg!,
              `Section ${plan.idx + 1}/${chunks.length}`,
              85_000
            )
          )
        );

        results.forEach((res, bi) => {
          const plan = batch[bi];
          if (res.status === 'fulfilled') {
            activeProvider = res.value.provider;
            activeModel = res.value.model;
            modelUsed = true;
            const afterScore = scoreCompiledNoteHealth(
              res.value.audit,
              res.value.verificationErrors
            );
            if (res.value.blocks.length > 0 && afterScore <= plan.score) {
              healedChunkByIdx.set(plan.idx, res.value.blocks);
            }
          } else if (!firstChunkError) {
            firstChunkError = res.reason?.message || String(res.reason);
          }
        });
      }

      if (modelUsed) {
        const reassembled: NoteBlock[] = [];
        for (const plan of chunkPlans) {
          const replacement = healedChunkByIdx.get(plan.idx);
          reassembled.push(...(replacement && replacement.length > 0 ? replacement : plan.chunkBlocks));
        }
        if (reassembled.length > 0) {
          workingPlx = blocksToPlx(reassembled);
        }
      } else if (firstChunkError) {
        fallbackReason = firstChunkError;
      }
    } else {
      const pass1 = await healSinglePlxPass(
        preCleaned.plxMarkup,
        input,
        noteType,
        mode,
        resolvedCfg,
        undefined,
        110_000
      );
      activeProvider = pass1.provider;
      activeModel = pass1.model;
      modelUsed = true;

      if (pass1.blocks.length > 0) {
        workingPlx = pass1.plxMarkup;
      }

      // Visual KaTeX & unwrapped-math confirmation check -> Pass 2 targeted repair if anything remains!
      const pass1Compiled = compileNoteInputToBlocks(workingPlx, noteType);
      const pass1Audit = extractMathRenderAudit(pass1Compiled.blocks);

      if (!pass1Compiled.verification.valid || !pass1Audit.allVisualClean) {
        const repairFindings: string[] = [];
        if (pass1Audit.brokenExamples.length > 0) {
          repairFindings.push(
            'KaTeX Parse Errors:\n' +
              pass1Audit.brokenExamples
                .map((b, i) => `  ${i + 1}. \`${b.latex}\` -> ${b.error}`)
                .join('\n')
          );
        }
        if (pass1Audit.unwrappedExamples.length > 0) {
          repairFindings.push(
            'Unwrapped Math Expressions Still Outside $...$ or <MATH>:\n' +
              pass1Audit.unwrappedExamples
                .map((u, i) => `  ${i + 1}. "${u.snippet}" [${u.category}] -> ${u.suggestion}`)
                .join('\n')
          );
        }
        if (pass1Audit.artifactExamples.length > 0) {
          repairFindings.push(
            'Remaining JSON/Markdown Artifacts:\n' +
              pass1Audit.artifactExamples.map((a, i) => `  ${i + 1}. ${a}`).join('\n')
          );
        }
        if (pass1Compiled.verification.errors.length > 0) {
          repairFindings.push(
            'PLX Structural Errors:\n' +
              pass1Compiled.verification.errors
                .slice(0, 8)
                .map((e) => `  - [Line ${e.line}] ${e.code}: ${e.message}`)
                .join('\n')
          );
        }

        const pass2Prompt = [
          `PASS 2 VISUAL KATEX & UNWRAPPED-MATH REPAIR FOR "${input.title}":`,
          'Your previous PLX still has the following rendering or unwrapped-math issues that MUST be 100% resolved:',
          '',
          ...repairFindings,
          '',
          'Fix ONLY these issues cleanly while preserving every academic explanation, then return the complete `<PLX>...</PLX>` document.',
          '',
          pass1Compiled.plxMarkup,
        ].join('\n');

        try {
          const pass2 = await callActiveHermesTextCompletion(
            HERMES_HEALER_SYSTEM_PROMPT,
            pass2Prompt,
            resolvedCfg,
            95_000
          );
          const pass2Candidate = stripToPlxDocument(pass2.text);
          const pass2Cleaned = cleanUnreadableNoteArtifacts(pass2Candidate);
          if (pass2Cleaned.blocks.length > 0) {
            const pass2Check = compileNoteInputToBlocks(pass2Cleaned.plxMarkup, noteType);
            const pass2Audit = extractMathRenderAudit(pass2Check.blocks);
            const pass1Score = scoreCompiledNoteHealth(
              pass1Audit,
              pass1Compiled.verification.errors.length
            );
            const pass2Score = scoreCompiledNoteHealth(
              pass2Audit,
              pass2Check.verification.errors.length
            );
            if (pass2Score <= pass1Score) {
              workingPlx = pass2Cleaned.plxMarkup;
            }
          }
        } catch (pass2Err) {
          console.warn('[HermesHealer] Pass 2 repair skipped due to error:', pass2Err);
        }
      }
    }
  } catch (err: any) {
    fallbackReason = err?.message || String(err);
    console.warn('[HermesHealer] Falling back to deterministic math healer:', fallbackReason);
  }

  // Final deterministic pass ensures no bare expressions or artifacts ever slip through
  const finalCleaned = cleanUnreadableNoteArtifacts(workingPlx);
  const finalCompiled = compileNoteInputToBlocks(finalCleaned.plxMarkup, noteType);
  const afterAudit = extractMathRenderAudit(finalCompiled.blocks);

  const verificationReport: McpVerificationSummary = {
    valid: finalCompiled.verification.valid,
    errorCount: finalCompiled.verification.errors.length,
    warningCount: finalCompiled.verification.warnings.length,
    totalBlocks: finalCompiled.verification.summary.totalBlocks,
    mathExpressionsChecked: finalCompiled.verification.summary.mathExpressionsChecked,
    mathErrors: finalCompiled.verification.summary.mathErrors,
    questionsCount: finalCompiled.verification.summary.questionsCount,
    issues: finalCompiled.verification.issues.slice(0, 50),
  };

  const changed =
    finalCompiled.blocksJson !==
    JSON.stringify(originalParsed.blocks);

  const visualStatus = afterAudit.allVisualClean
    ? `Visual math check: ${afterAudit.validMathCount}/${afterAudit.totalMathExpressions} OK (0 unwrapped math, 0 artifacts).`
    : `Visual math check: ${afterAudit.validMathCount}/${afterAudit.totalMathExpressions} KaTeX OK · ${afterAudit.brokenMathCount} KaTeX error(s) · ${afterAudit.unwrappedMathCount} unwrapped expression(s) · ${afterAudit.artifactCount} artifact(s).`;

  const wrappedCountDelta =
    afterAudit.totalMathExpressions - beforeAudit.totalMathExpressions;
  const wrappedNote =
    wrappedCountDelta > 0
      ? `Wrapped ${wrappedCountDelta} math expression(s) & verified ${afterAudit.totalMathExpressions} total.`
      : `Verified ${afterAudit.totalMathExpressions} math expression(s).`;

  const fallbackNote =
    !modelUsed && fallbackReason
      ? ` Hermes AI fallback reason: ${fallbackReason.slice(0, 140)}`
      : '';

  const summary = `${changed ? wrappedNote : `Checked formatting (${wrappedNote})`} ${visualStatus}${fallbackNote}`;

  return {
    success: true,
    changed,
    healedPlx: finalCompiled.plxMarkup,
    healedContentJson: finalCompiled.blocksJson,
    healedBlocks: finalCompiled.blocks,
    modelUsed,
    provider: activeProvider,
    model: activeModel,
    ...(fallbackReason ? { fallbackReason } : {}),
    summary,
    beforeAudit,
    afterAudit,
    verificationReport,
  };
}
