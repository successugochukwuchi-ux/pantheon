import katex from 'katex';
import { NoteBlock } from '../types';
import { parsePlxStringToBlocks } from './plxParser';
import { verifyPlxDocument, PlxVerificationResult, compilePlxAccentShortcuts } from './plxVerifier';
import { autoCorrectMathExpression } from './latexAutoCorrect';
import { findUnwrappedMathExpressions } from './colearnMathCatalog';

export interface ParsedNoteRepresentation {
  format: 'blocks' | 'plx' | 'legacy';
  blocks: NoteBlock[];
  plxMarkup: string;
}

/**
 * Synchronous, cross-runtime (browser + Node) deterministic content fingerprint
 * used for optimistic concurrency checks between MCP proposal creation and admin approval.
 */
export function computeContentHash(input: unknown): string {
  const normalized = typeof input === 'string' ? input : JSON.stringify(input ?? null);
  let h1 = 0x811c9dc5;
  let h2 = 5381;
  for (let i = 0; i < normalized.length; i++) {
    const code = normalized.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    h2 = (Math.imul(h2, 33) ^ code) >>> 0;
  }
  return `v1_${normalized.length}_${(h1 >>> 0).toString(16).padStart(8, '0')}_${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

function escapeCsvCell(cell: string): string {
  const s = String(cell ?? '').trim();
  if (s.includes(',') || s.includes('"') || s.includes('\n')) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function indentBlockLines(content: string, indent = '    '): string {
  return String(content ?? '')
    .trim()
    .split('\n')
    .map((line) => `${indent}${line}`)
    .join('\n');
}

/**
 * Serializes a NoteBlock[] array into canonical, 2-space indented PLX v4.0 markup.
 */
export function blocksToPlx(blocks: NoteBlock[]): string {
  if (!Array.isArray(blocks) || blocks.length === 0) {
    return '<PLX>\n</PLX>';
  }

  const sections: string[] = [];
  let qCounter = 1;

  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue;
    const rawContent = String(block.content ?? '').trim();
    if (!rawContent && block.type !== 'diagram' && block.type !== 'video') continue;

    switch (block.type) {
      case 'h1':
        sections.push(`  <H1>\n${indentBlockLines(rawContent)}\n  </H1>`);
        break;
      case 'h2':
        sections.push(`  <H2>\n${indentBlockLines(rawContent)}\n  </H2>`);
        break;
      case 'math': {
        const cleanedMath = rawContent.replace(/^\$\$?/, '').replace(/\$\$?$/, '').trim();
        sections.push(`  <MATH>\n${indentBlockLines(cleanedMath)}\n  </MATH>`);
        break;
      }
      case 'bullet-list': {
        const lines = rawContent
          .split('\n')
          .map((l) => l.trim())
          .filter(Boolean)
          .map((l) => (l.startsWith('-') || l.startsWith('*') ? l : `- ${l}`))
          .join('\n');
        if (lines) sections.push(`  <LIST>\n${indentBlockLines(lines)}\n  </LIST>`);
        break;
      }
      case 'numbered-list': {
        const lines = rawContent
          .split('\n')
          .map((l) => l.trim())
          .filter(Boolean)
          .map((l, idx) => (/^\d+\./.test(l) ? l : `${idx + 1}. ${l}`))
          .join('\n');
        if (lines) sections.push(`  <ORDERED>\n${indentBlockLines(lines)}\n  </ORDERED>`);
        break;
      }
      case 'table': {
        let csvBody = rawContent;
        try {
          const parsed = JSON.parse(rawContent);
          if (Array.isArray(parsed)) {
            csvBody = parsed
              .map((row) =>
                Array.isArray(row) ? row.map((c) => escapeCsvCell(String(c ?? ''))).join(', ') : ''
              )
              .filter(Boolean)
              .join('\n');
          }
        } catch {
          // Keep raw table lines
        }
        if (csvBody.trim()) {
          sections.push(`  <TABLE>\n${indentBlockLines(csvBody)}\n  </TABLE>`);
        }
        break;
      }
      case 'diagram':
        sections.push(`  <DIAGRAM>\n${indentBlockLines(rawContent)}\n  </DIAGRAM>`);
        break;
      case 'video':
        sections.push(`  <VIDEO>\n${indentBlockLines(rawContent)}\n  </VIDEO>`);
        break;
      case 'question': {
        try {
          const q = JSON.parse(rawContent);
          const qIdx = block.settings?.questionId || String(qCounter++);
          const stem = String(q.question || q.text || '').trim();
          const cor = String(q.correct || q.correctAnswer || '').replace(/"/g, "'").trim();
          const incs: string[] = Array.isArray(q.incorrect || q.incorrectAnswers)
            ? (q.incorrect || q.incorrectAnswers).map((i: any) => String(i ?? '').replace(/"/g, "'").trim()).filter(Boolean)
            : [];
          const exp = String(q.explanation || '').replace(/"/g, "'").trim();

          const lines: string[] = [];
          if (stem) lines.push(indentBlockLines(stem));
          lines.push(`    <COR ="${cor}">`);
          for (const inc of incs) {
            lines.push(`    <INC ="${inc}">`);
          }
          if (exp) {
            lines.push(`    <EXP ="${exp}">`);
          }
          sections.push(`  <QUES ="${qIdx}">\n${lines.join('\n')}\n  </QUES>`);
        } catch {
          sections.push(`  <TEXT>\n${indentBlockLines(rawContent)}\n  </TEXT>`);
        }
        break;
      }
      case 'text':
      default:
        sections.push(`  <TEXT>\n${indentBlockLines(rawContent)}\n  </TEXT>`);
        break;
    }
  }

  return `<PLX>\n${sections.join('\n\n')}\n</PLX>`;
}

/**
 * Normalizes any stored note.content (NoteBlock[] JSON, raw <PLX>, or legacy text)
 * into both blocks and canonical PLX v4.0 markup.
 */
export function parseStoredNoteContent(content: string): ParsedNoteRepresentation {
  const raw = typeof content === 'string' ? content.trim() : '';
  if (!raw) {
    return { format: 'blocks', blocks: [], plxMarkup: '<PLX>\n</PLX>' };
  }

  if (raw.startsWith('[') && raw.endsWith(']')) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        const blocks: NoteBlock[] = parsed.map((b, i) => ({
          id: b?.id ? String(b.id) : String(i + 1),
          type: b?.type || 'text',
          content: typeof b?.content === 'string' ? b.content : String(b?.content ?? ''),
          ...(b?.settings ? { settings: b.settings } : {}),
        }));
        return {
          format: 'blocks',
          blocks,
          plxMarkup: blocksToPlx(blocks),
        };
      }
    } catch {
      // Fall through to PLX/legacy parsing
    }
  }

  if (/<PLX>[\s\S]*<\/PLX>/i.test(raw) || /<(H1|H2|TEXT|MATH|LIST|ORDERED|TABLE|DIAGRAM|VIDEO|QUES)\b/i.test(raw)) {
    const blocks = parsePlxStringToBlocks(raw);
    return {
      format: 'plx',
      blocks,
      plxMarkup: /<PLX>/i.test(raw) ? raw : blocksToPlx(blocks),
    };
  }

  const blocks = parsePlxStringToBlocks(raw);
  return {
    format: 'legacy',
    blocks,
    plxMarkup: blocksToPlx(blocks),
  };
}

/**
 * Converts either PLX markup or NoteBlock[] JSON input into verified NoteBlock[] JSON
 * ready for CoLearn Firestore notes.
 */
export function compileNoteInputToBlocks(
  input: string | NoteBlock[],
  noteType: 'lecture' | 'past_question' | 'cbt' = 'lecture'
): {
  blocks: NoteBlock[];
  blocksJson: string;
  plxMarkup: string;
  verification: PlxVerificationResult;
} {
  const mode = noteType === 'lecture' ? 'study-material' : 'note';
  let plxMarkup = '';

  if (Array.isArray(input)) {
    plxMarkup = blocksToPlx(input);
  } else {
    const trimmed = String(input ?? '').trim();
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          plxMarkup = blocksToPlx(parsed);
        } else {
          plxMarkup = trimmed;
        }
      } catch {
        plxMarkup = trimmed;
      }
    } else {
      plxMarkup = trimmed;
    }
  }

  const verification = verifyPlxDocument(plxMarkup, {
    mode,
    checkIndentation: false,
  });

  const blocks =
    verification.noteBuilderBlocks.length > 0
      ? verification.noteBuilderBlocks
      : verification.runtimeBlocks;

  // Compile accent shortcuts inside blocks as well to guarantee clean storage
  const normalizedBlocks: NoteBlock[] = blocks.map((b, idx) => ({
    ...b,
    id: b.id || String(idx + 1),
    content: b.type === 'math' ? b.content : compilePlxAccentShortcuts(b.content),
  }));

  return {
    blocks: normalizedBlocks,
    blocksJson: JSON.stringify(normalizedBlocks),
    plxMarkup: blocksToPlx(normalizedBlocks),
    verification,
  };
}

export interface QuestionValidationIssue {
  severity: 'error' | 'warning';
  code: string;
  field: 'text' | 'correctAnswer' | 'incorrectAnswers' | 'explanation';
  message: string;
  snippet?: string;
}

/**
 * Validates KaTeX expressions and MCQ structural integrity on a single question object.
 */
export function validateQuestionFields(question: {
  text?: string;
  correctAnswer?: string;
  incorrectAnswers?: string[];
  explanation?: string;
}): QuestionValidationIssue[] {
  const issues: QuestionValidationIssue[] = [];
  const text = String(question.text ?? '').trim();
  const correct = String(question.correctAnswer ?? '').trim();
  const incorrects = Array.isArray(question.incorrectAnswers)
    ? question.incorrectAnswers.map((a) => String(a ?? '').trim())
    : [];
  const explanation = String(question.explanation ?? '').trim();

  if (!text) {
    issues.push({
      severity: 'error',
      code: 'QUESTION_EMPTY_TEXT',
      field: 'text',
      message: 'Question stem text is empty.',
    });
  }
  if (!correct) {
    issues.push({
      severity: 'error',
      code: 'QUESTION_EMPTY_CORRECT',
      field: 'correctAnswer',
      message: 'Correct answer is empty.',
    });
  }

  const nonEmptyInc = incorrects.filter(Boolean);
  if (nonEmptyInc.length < 3) {
    issues.push({
      severity: nonEmptyInc.length === 0 ? 'error' : 'warning',
      code: 'QUESTION_FEW_DISTRACTORS',
      field: 'incorrectAnswers',
      message: `Expected 3 non-empty distractors, found ${nonEmptyInc.length}.`,
    });
  }

  // Check duplicate options (case-insensitive)
  const seen = new Set<string>();
  if (correct) seen.add(correct.toLowerCase());
  for (const inc of nonEmptyInc) {
    const key = inc.toLowerCase();
    if (seen.has(key)) {
      issues.push({
        severity: 'error',
        code: 'QUESTION_DUPLICATE_OPTION',
        field: 'incorrectAnswers',
        message: `Duplicate answer choice detected: "${inc}".`,
        snippet: inc.slice(0, 80),
      });
    }
    seen.add(key);
  }

  if (!explanation) {
    issues.push({
      severity: 'warning',
      code: 'QUESTION_MISSING_EXPLANATION',
      field: 'explanation',
      message: 'Explanation is missing.',
    });
  }

  const checkMathInField = (val: string, field: QuestionValidationIssue['field']) => {
    if (!val) return;
    const masked = val.replace(/\$\$([\s\S]*?)\$\$/g, (_full, inner) => {
      validateSingleKatex(inner, true, field, issues);
      return ' ';
    });
    if (masked.includes('$$')) {
      issues.push({
        severity: 'error',
        code: 'LATEX_UNCLOSED_DISPLAY_DOLLARS',
        field,
        message: `Unclosed $$ delimiter in ${field}.`,
        snippet: val.slice(0, 80),
      });
    }
    const lines = masked.split('\n');
    for (const line of lines) {
      const dollars: number[] = [];
      for (let i = 0; i < line.length; i++) {
        if (line[i] === '$' && (i === 0 || line[i - 1] !== '\\')) {
          if (line[i + 1] === '$') i++;
          else dollars.push(i);
        }
      }
      if (dollars.length % 2 !== 0) {
        issues.push({
          severity: 'error',
          code: 'LATEX_UNCLOSED_INLINE_DOLLAR',
          field,
          message: `Unclosed $ delimiter in ${field}.`,
          snippet: line.slice(0, 80),
        });
      }
      for (let i = 0; i + 1 < dollars.length; i += 2) {
        const expr = line.slice(dollars[i] + 1, dollars[i + 1]).trim();
        if (!/^\d+(?:\.\d{2})?\s+(?:and|or|plus|minus|to)\s+\d+(?:\.\d{2})?$/i.test(expr)) {
          validateSingleKatex(expr, false, field, issues);
        }
      }
    }

    const stripped = masked.replace(/(?<!\\)\$(?!\$)([^\$\n]+?)(?<!\\)\$/g, (m) =>
      m.replace(/[^\n]/g, ' ')
    );
    const unwrappedHits = findUnwrappedMathExpressions(stripped);
    for (const hit of unwrappedHits) {
      if (hit.category === 'legacy_delimiter' || hit.category === 'unclosed_dollar') continue;
      issues.push({
        severity: 'warning',
        code: hit.category === 'latex_command' ? 'LATEX_BARE_COMMAND' : 'LATEX_UNWRAPPED_EXPRESSION',
        field,
        message:
          hit.category === 'latex_command'
            ? `Bare LaTeX command ${hit.match} outside $...$ in ${field}.`
            : `Unwrapped math expression ${hit.match} (${hit.category.replace(/_/g, ' ')}) outside $...$ in ${field}.`,
        snippet: hit.match.slice(0, 80),
      });
    }
  };

  checkMathInField(text, 'text');
  checkMathInField(correct, 'correctAnswer');
  nonEmptyInc.forEach((inc) => checkMathInField(inc, 'incorrectAnswers'));
  checkMathInField(explanation, 'explanation');

  return issues;
}

function validateSingleKatex(
  rawExpr: string,
  displayMode: boolean,
  field: QuestionValidationIssue['field'],
  issues: QuestionValidationIssue[]
) {
  const expr = rawExpr.trim();
  if (!expr) {
    issues.push({
      severity: 'error',
      code: 'LATEX_EMPTY_MATH',
      field,
      message: `Empty math expression in ${field}.`,
    });
    return;
  }
  if (/\\ce\s*\{/.test(expr)) {
    issues.push({
      severity: 'error',
      code: 'LATEX_UNSUPPORTED_MHCHEM',
      field,
      message: `\\ce{...} is unsupported in CoLearn KaTeX (${field}).`,
      snippet: expr.slice(0, 80),
    });
  }
  try {
    katex.renderToString(expr, {
      displayMode,
      throwOnError: true,
      strict: 'ignore',
      trust: false,
      output: 'html',
    });
  } catch (err: any) {
    const healed = autoCorrectMathExpression(expr);
    let healable = false;
    try {
      katex.renderToString(healed, { displayMode, throwOnError: true, strict: 'ignore', trust: false, output: 'html' });
      healable = true;
    } catch {}
    issues.push({
      severity: 'error',
      code: healable ? 'LATEX_KATEX_RAW_ERROR_HEALABLE' : 'LATEX_KATEX_PARSE_ERROR',
      field,
      message: `KaTeX parse error in ${field}: ${err?.message || String(err)}`,
      snippet: expr.slice(0, 80),
    });
  }
}
