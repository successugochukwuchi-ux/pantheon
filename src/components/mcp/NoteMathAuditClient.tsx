import React, { useEffect, useRef, useState } from 'react';
import katex from 'katex';
import {
  AlertTriangle,
  BookOpen,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Sparkles,
  XCircle,
} from 'lucide-react';
import {
  COLEARN_MATH_CATEGORIES,
  findUnwrappedMathExpressions,
  maskStandaloneCurrencyPreserveLength,
  type UnwrappedMathHit,
} from '../../lib/colearnMathCatalog';
import type { NoteBlock } from '../../types';
import { Button } from '../ui/button';

export interface MathExpressionCheckItem {
  id: string;
  blockIndex: number;
  kind: 'inline' | 'display' | 'math_tag';
  latex: string;
  ok: boolean;
  error?: string;
}

export interface UnwrappedMathAuditSnippet {
  blockIndex: number;
  category: UnwrappedMathHit['category'];
  snippet: string;
  suggestion: string;
}

export interface ClientMathAuditSummary {
  totalExpressions: number;
  validExpressions: number;
  brokenExpressions: number;
  unwrappedCount: number;
  artifactCount: number;
  allRenderedOk: boolean;
  items: MathExpressionCheckItem[];
  unwrappedHits: UnwrappedMathAuditSnippet[];
  artifactSnippets: string[];
}

const ARTIFACT_CHECKS: Array<{ label: string; regex: RegExp }> = [
  { label: 'Code fence marker (```)', regex: /```/ },
  { label: 'Raw JSON block array fragment', regex: /\[\s*\{\s*"type"\s*:/ },
  { label: 'Escaped JSON quote artifacts (\\")', regex: /\\"content\\"\s*:/ },
  { label: 'Internal tokenizer placeholder', regex: /___COLEARN_[A-Z0-9_]+___/ },
  { label: 'Raw <PLX> wrapper leaked inside block', regex: /<\/?PLX>/i },
];

function collectBlockTextFields(block: NoteBlock): string[] {
  if (block.type === 'table') {
    try {
      const parsed = JSON.parse(block.content);
      if (Array.isArray(parsed)) {
        return parsed.flat().map((cell) => String(cell ?? ''));
      }
    } catch {}
  }
  return [String(block.content || '')];
}

function validateKatexExpression(
  latex: string,
  displayMode: boolean
): { ok: boolean; error?: string } {
  const cleaned = latex.trim();
  if (!cleaned) return { ok: false, error: 'Empty math expression.' };
  if (/\\ce\s*\{/.test(cleaned)) {
    return {
      ok: false,
      error: '\\ce{...} (mhchem) is unsupported in CoLearn KaTeX. Use standard subscripts & arrows.',
    };
  }
  try {
    katex.renderToString(cleaned, {
      displayMode,
      throwOnError: true,
      strict: false,
      trust: false,
    });
    return { ok: true };
  } catch (err: any) {
    return {
      ok: false,
      error: String(err?.message || 'KaTeX parse error').replace(/^KaTeX parse error:\s*/i, ''),
    };
  }
}

export function auditBlocksForMathAndArtifacts(blocks: NoteBlock[]): ClientMathAuditSummary {
  const items: MathExpressionCheckItem[] = [];
  const unwrappedHits: UnwrappedMathAuditSnippet[] = [];
  const artifactSnippets: string[] = [];

  blocks.forEach((block, blockIndex) => {
    if (block.type === 'diagram' || block.type === 'video') return;

    if (block.type === 'math') {
      const latex = String(block.content || '')
        .trim()
        .replace(/^\$\$|\$\$$/g, '')
        .trim();
      const check = validateKatexExpression(latex, true);
      items.push({
        id: `b${blockIndex}_m`,
        blockIndex,
        kind: 'math_tag',
        latex,
        ok: check.ok,
        error: check.error,
      });
      return;
    }

    const fields = collectBlockTextFields(block);
    fields.forEach((fieldText, fi) => {
      if (!fieldText.trim()) return;

      for (const art of ARTIFACT_CHECKS) {
        if (art.regex.test(fieldText)) {
          artifactSnippets.push(`Block #${blockIndex + 1}: ${art.label}`);
        }
      }

      // Strip display $$...$$ and <MATH>...</MATH>
      let remainder = fieldText.replace(/<MATH>([\s\S]*?)<\/MATH>/gi, (full, inner) => {
        const latex = String(inner || '').trim().replace(/^\$\$|\$\$$/g, '');
        const check = validateKatexExpression(latex, true);
        items.push({
          id: `b${blockIndex}_${fi}_mt_${items.length}`,
          blockIndex,
          kind: 'math_tag',
          latex,
          ok: check.ok,
          error: check.error,
        });
        return ' '.repeat(full.length);
      });

      remainder = remainder.replace(/\$\$([\s\S]*?)\$\$/g, (full, inner) => {
        const latex = String(inner || '').trim();
        const check = validateKatexExpression(latex, true);
        items.push({
          id: `b${blockIndex}_${fi}_dd_${items.length}`,
          blockIndex,
          kind: 'display',
          latex,
          ok: check.ok,
          error: check.error,
        });
        return ' '.repeat(full.length);
      });

      remainder = maskStandaloneCurrencyPreserveLength(remainder);

      remainder = remainder.replace(/(?<!\\)\$(?!\$)([^$\n]+?)(?<!\\)\$/g, (full, inner) => {
        const latex = String(inner || '').trim();
        if (/^\d+(?:\.\d{2})?\s+(?:and|or|plus|minus|to)\s+\d+(?:\.\d{2})?$/i.test(latex)) {
          return full;
        }
        const check = validateKatexExpression(latex, false);
        items.push({
          id: `b${blockIndex}_${fi}_il_${items.length}`,
          blockIndex,
          kind: 'inline',
          latex,
          ok: check.ok,
          error: check.error,
        });
        return ' '.repeat(full.length);
      });

      // Scan remaining prose using CoLearn's canonical 8-category math catalog
      const hits = findUnwrappedMathExpressions(remainder);
      for (const hit of hits) {
        unwrappedHits.push({
          blockIndex,
          category: hit.category,
          snippet: hit.match,
          suggestion: hit.suggestion,
        });
      }
    });
  });

  const validExpressions = items.filter((i) => i.ok).length;
  const brokenExpressions = items.length - validExpressions;
  const unwrappedCount = unwrappedHits.length;
  const artifactCount = artifactSnippets.length;

  return {
    totalExpressions: items.length,
    validExpressions,
    brokenExpressions,
    unwrappedCount,
    artifactCount,
    allRenderedOk: brokenExpressions === 0 && unwrappedCount === 0 && artifactCount === 0,
    items,
    unwrappedHits,
    artifactSnippets,
  };
}

export function useDomMathHealthCheck(
  containerRef: React.RefObject<HTMLElement | null>,
  depKey: string
): { katexNodes: number; katexErrors: number } {
  const [stats, setStats] = useState({ katexNodes: 0, katexErrors: 0 });

  useEffect(() => {
    const timer = window.setTimeout(() => {
      const root = containerRef.current;
      if (!root) {
        setStats({ katexNodes: 0, katexErrors: 0 });
        return;
      }
      const katexNodes = root.querySelectorAll('.katex').length;
      const katexErrors = root.querySelectorAll('.katex-error').length;
      setStats({ katexNodes, katexErrors });
    }, 60);

    return () => window.clearTimeout(timer);
  }, [containerRef, depKey]);

  return stats;
}

const KatexSafePreview: React.FC<{ latex: string; displayMode: boolean }> = ({
  latex,
  displayMode,
}) => {
  const hostRef = useRef<HTMLSpanElement | null>(null);

  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    try {
      katex.render(latex, el, {
        displayMode,
        throwOnError: false,
        strict: false,
        trust: false,
      });
    } catch {
      el.textContent = latex;
    }
  }, [latex, displayMode]);

  return (
    <span
      ref={hostRef}
      className={displayMode ? 'block overflow-x-auto py-1 text-center' : 'inline-block'}
    />
  );
};

export const VisualMathVerifyPanel: React.FC<{
  audit: ClientMathAuditSummary;
  domStats: { katexNodes: number; katexErrors: number };
}> = ({ audit, domStats }) => {
  const [showCatalog, setShowCatalog] = useState(false);

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
        <div className="p-3 rounded-lg border bg-background">
          <div className="text-muted-foreground">KaTeX Render Status</div>
          <div
            className={`font-bold text-base mt-0.5 ${
              audit.brokenExpressions > 0
                ? 'text-destructive'
                : 'text-emerald-600 dark:text-emerald-400'
            }`}
          >
            {audit.validExpressions}/{audit.totalExpressions} OK
          </div>
        </div>
        <div className="p-3 rounded-lg border bg-background">
          <div className="text-muted-foreground">Unwrapped Math Left</div>
          <div
            className={`font-bold text-base mt-0.5 ${
              audit.unwrappedCount > 0
                ? 'text-amber-600 dark:text-amber-400'
                : 'text-emerald-600 dark:text-emerald-400'
            }`}
          >
            {audit.unwrappedCount}
          </div>
        </div>
        <div className="p-3 rounded-lg border bg-background">
          <div className="text-muted-foreground">JSON / Fence Artifacts</div>
          <div
            className={`font-bold text-base mt-0.5 ${
              audit.artifactCount > 0
                ? 'text-destructive'
                : 'text-emerald-600 dark:text-emerald-400'
            }`}
          >
            {audit.artifactCount}
          </div>
        </div>
        <div className="p-3 rounded-lg border bg-background">
          <div className="text-muted-foreground">Live Preview DOM</div>
          <div className="font-bold text-base mt-0.5">
            {domStats.katexNodes} rendered ·{' '}
            <span className={domStats.katexErrors > 0 ? 'text-destructive' : 'text-emerald-600 dark:text-emerald-400'}>
              {domStats.katexErrors} err
            </span>
          </div>
        </div>
      </div>

      {audit.allRenderedOk ? (
        <div className="p-3 rounded-lg border border-emerald-500/40 bg-emerald-500/5 text-xs text-emerald-700 dark:text-emerald-300 flex items-center gap-2">
          <CheckCircle2 className="h-4 w-4 shrink-0" />
          <span>
            Every math expression passed visual KaTeX compilation with zero unwrapped math and zero
            escaped JSON/Markdown artifacts.
          </span>
        </div>
      ) : (
        <div className="p-3 rounded-lg border border-amber-500/40 bg-amber-500/10 text-xs text-amber-800 dark:text-amber-200 flex items-center gap-2">
          <AlertTriangle className="h-4 w-4 shrink-0" />
          <span>
            Issues found ({audit.brokenExpressions} KaTeX error(s), {audit.unwrappedCount} unwrapped
            math expression(s), {audit.artifactCount} artifact(s)). Run <strong>Heal with Hermes</strong>{' '}
            to wrap and repair automatically.
          </span>
        </div>
      )}

      {audit.unwrappedHits.length > 0 && (
        <div className="space-y-2">
          <div className="text-xs font-semibold text-amber-700 dark:text-amber-300 flex items-center gap-1.5">
            <Sparkles className="h-3.5 w-3.5" />
            <span>Unwrapped Math Detected in Plain Prose ({audit.unwrappedHits.length})</span>
          </div>
          <div className="grid gap-2 sm:grid-cols-2">
            {audit.unwrappedHits.slice(0, 30).map((hit, idx) => (
              <div
                key={idx}
                className="p-2.5 rounded-lg border border-amber-500/30 bg-amber-500/5 text-xs space-y-1"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono font-semibold text-foreground break-all">
                    {hit.snippet}
                  </span>
                  <span className="text-[10px] uppercase px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-800 dark:text-amber-200 shrink-0">
                    Block {hit.blockIndex + 1} · {hit.category.replace(/_/g, ' ')}
                  </span>
                </div>
                <div className="text-[11px] text-muted-foreground">{hit.suggestion}</div>
              </div>
            ))}
          </div>
        </div>
      )}

      {audit.artifactSnippets.length > 0 && (
        <div className="space-y-1.5">
          <div className="text-xs font-semibold text-destructive">
            Leaked Formatting / JSON Artifacts
          </div>
          <div className="space-y-1">
            {audit.artifactSnippets.map((msg, i) => (
              <div
                key={i}
                className="p-2 rounded border border-destructive/40 bg-destructive/10 text-xs text-destructive"
              >
                {msg}
              </div>
            ))}
          </div>
        </div>
      )}

      {audit.items.length > 0 && (
        <div className="space-y-2">
          <div className="text-xs font-semibold text-muted-foreground">
            Rendered KaTeX Expressions ({audit.items.length})
          </div>
          <div className="grid gap-2 sm:grid-cols-2">
            {audit.items.map((item) => (
              <div
                key={item.id}
                className={`p-3 rounded-lg border text-xs space-y-1.5 ${
                  item.ok ? 'bg-background' : 'border-destructive/50 bg-destructive/5'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[10px] font-semibold uppercase text-muted-foreground">
                    Block {item.blockIndex + 1} ·{' '}
                    {item.kind === 'inline'
                      ? 'Inline $...$'
                      : item.kind === 'math_tag'
                        ? '<MATH>'
                        : 'Display $$...$$'}
                  </span>
                  {item.ok ? (
                    <span className="inline-flex items-center gap-1 text-[10px] font-semibold text-emerald-600 dark:text-emerald-400">
                      <CheckCircle2 className="h-3 w-3" /> OK
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1 text-[10px] font-semibold text-destructive">
                      <XCircle className="h-3 w-3" /> Parse Error
                    </span>
                  )}
                </div>
                <div className="p-2 rounded bg-muted/40 overflow-x-auto">
                  <KatexSafePreview latex={item.latex} displayMode={item.kind !== 'inline'} />
                </div>
                <div className="font-mono text-[10px] text-muted-foreground break-all">
                  {item.latex}
                </div>
                {item.error && (
                  <div className="text-[11px] text-destructive font-medium">{item.error}</div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      <div className="rounded-lg border bg-muted/20">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => setShowCatalog((v) => !v)}
          className="w-full justify-between text-xs h-9 px-3"
        >
          <span className="flex items-center gap-1.5 font-semibold">
            <BookOpen className="h-3.5 w-3.5 text-primary" />
            <span>CoLearn Supported Math Expression Catalog ({COLEARN_MATH_CATEGORIES.length} Categories)</span>
          </span>
          {showCatalog ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
        </Button>
        {showCatalog && (
          <div className="p-3 pt-1 grid gap-2.5 sm:grid-cols-2 border-t text-xs">
            {COLEARN_MATH_CATEGORIES.map((cat) => (
              <div key={cat.id} className="p-2.5 rounded-md border bg-background space-y-1">
                <div className="font-semibold text-foreground">{cat.title}</div>
                <div className="text-[11px] text-primary font-mono">{cat.delimiters}</div>
                <div className="text-[11px] text-muted-foreground">{cat.notes}</div>
                {cat.examplesRawVsWrapped.slice(0, 1).map((ex, ei) => (
                  <div key={ei} className="text-[10px] font-mono bg-muted/40 p-1.5 rounded space-y-0.5">
                    <div className="text-destructive break-all">Wrong: {ex.wrong}</div>
                    <div className="text-emerald-600 dark:text-emerald-400 break-all">Right: {ex.right}</div>
                  </div>
                ))}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};
