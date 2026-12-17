export type TableAlignment = 'left' | 'center' | 'right';

export type HermesBlock =
  | { type: 'heading'; level: number; text: string }
  | { type: 'display_math'; formula: string }
  | {
      type: 'table';
      headers: string[];
      alignments: TableAlignment[];
      rows: string[][];
    }
  | { type: 'blockquote'; text: string }
  | { type: 'code'; lang: string; code: string }
  | { type: 'bullet_list'; items: { indent: number; text: string }[] }
  | { type: 'numbered_list'; items: { label: string; text: string }[] }
  | { type: 'hr' }
  | { type: 'paragraph'; text: string }
  | { type: 'spacer' };

const VALID_TEX_COMMANDS = new Set([
  'alpha', 'beta', 'gamma', 'delta', 'epsilon', 'varepsilon', 'zeta', 'eta',
  'theta', 'vartheta', 'iota', 'kappa', 'lambda', 'mu', 'nu', 'xi', 'pi', 'varpi',
  'rho', 'varrho', 'sigma', 'varsigma', 'tau', 'upsilon', 'phi', 'varphi', 'chi',
  'psi', 'omega', 'Gamma', 'Delta', 'Theta', 'Lambda', 'Xi', 'Pi', 'Sigma',
  'Upsilon', 'Phi', 'Psi', 'Omega', 'infty', 'approx', 'approxeq', 'equiv',
  'propto', 'varpropto', 'partial', 'nabla', 'cdot', 'cdots', 'times', 'div',
  'pm', 'mp', 'leq', 'le', 'leqslant', 'geq', 'ge', 'geqslant', 'neq', 'ne',
  'forall', 'exists', 'nexists', 'emptyset', 'varnothing', 'null', 'newline',
  'natural', 'nabla', 'multline', 'multicolumn', 'multi', 'pmatrix', 'pmod',
  'perp', 'parallel', 'prime', 'prod', 'phantom', 'pitchfork', 'int', 'iint',
  'iiint', 'oint', 'sum', 'lim', 'limsup', 'liminf', 'sin', 'cos', 'tan',
  'csc', 'sec', 'cot', 'arcsin', 'arccos', 'arctan', 'sinh', 'cosh', 'tanh',
  'ln', 'log', 'exp', 'frac', 'dfrac', 'tfrac', 'cfrac', 'sqrt', 'text',
  'textbf', 'textit', 'textrm', 'texttt', 'mathrm', 'mathbf', 'mathit',
  'mathbb', 'mathcal', 'boldsymbol', 'bm', 'operatorname', 'left', 'right',
  'big', 'Big', 'bigg', 'Bigg', 'vec', 'overline', 'bar', 'hat', 'widehat',
  'tilde', 'widetilde', 'dot', 'ddot', 'boxed', 'binom', 'overset', 'underset',
  'stackrel', 'to', 'rightarrow', 'leftarrow', 'leftrightarrow', 'Rightarrow',
  'Leftarrow', 'Leftrightarrow', 'implies', 'impliedby', 'iff', 'mapsto',
  'begin', 'end', 'hline', 'quad', 'qquad', 'degree', 'circ', 'angle',
  'triangle', 'therefore', 'because', 'sim', 'simeq', 'cong', 'll', 'gg',
  'subset', 'subseteq', 'supset', 'supseteq', 'cup', 'cap', 'setminus',
  'langle', 'rangle', 'lfloor', 'rfloor', 'lceil', 'rceil', 'hbar', 'ell',
]);

const SPLITTABLE_TEX_STEMS = [
  'varepsilon', 'vartheta', 'varsigma', 'varphi', 'varrho', 'varpi',
  'approxeq', 'partial', 'approx', 'lambda', 'epsilon', 'upsilon',
  'propto', 'forall', 'exists', 'infty', 'equiv', 'nabla', 'alpha',
  'delta', 'gamma', 'theta', 'omega', 'sigma', 'kappa', 'Delta',
  'Theta', 'Lambda', 'Sigma', 'Omega', 'Upsilon', 'times', 'cdot',
  'beta', 'zeta', 'iota', 'circ', 'tau', 'phi', 'chi', 'psi', 'eta',
  'rho', 'Phi', 'Psi', 'nu', 'mu', 'pi', 'xi',
].sort((a, b) => b.length - a.length);

const SPLITTABLE_STEM_REGEX = new RegExp(
  `\\\\(${SPLITTABLE_TEX_STEMS.join('|')})([a-zA-Z]+)`,
  'g'
);

const UNICODE_TO_TEX_IN_MATH: Array<[RegExp, string]> = [
  [/δ/g, '\\delta '],
  [/θ/g, '\\theta '],
  [/ν/g, '\\nu '],
  [/α/g, '\\alpha '],
  [/β/g, '\\beta '],
  [/γ/g, '\\gamma '],
  [/ε/g, '\\varepsilon '],
  [/ζ/g, '\\zeta '],
  [/η/g, '\\eta '],
  [/κ/g, '\\kappa '],
  [/λ/g, '\\lambda '],
  [/μ/g, '\\mu '],
  [/ξ/g, '\\xi '],
  [/π/g, '\\pi '],
  [/ρ/g, '\\rho '],
  [/σ/g, '\\sigma '],
  [/τ/g, '\\tau '],
  [/φ/g, '\\phi '],
  [/ψ/g, '\\psi '],
  [/ω/g, '\\omega '],
  [/Δ/g, '\\Delta '],
  [/Θ/g, '\\Theta '],
  [/Λ/g, '\\Lambda '],
  [/Σ/g, '\\Sigma '],
  [/Φ/g, '\\Phi '],
  [/Ψ/g, '\\Psi '],
  [/Ω/g, '\\Omega '],
  [/∞/g, '\\infty '],
  [/∫/g, '\\int '],
  [/∬/g, '\\iint '],
  [/∭/g, '\\iiint '],
  [/∮/g, '\\oint '],
  [/∑/g, '\\sum '],
  [/∏/g, '\\prod '],
  [/∂/g, '\\partial '],
  [/∇/g, '\\nabla '],
  [/≈/g, '\\approx '],
  [/≤/g, '\\leq '],
  [/≥/g, '\\geq '],
  [/≠/g, '\\neq '],
  [/≡/g, '\\equiv '],
  [/∝/g, '\\propto '],
  [/±/g, '\\pm '],
  [/∓/g, '\\mp '],
  [/×/g, '\\times '],
  [/÷/g, '\\div '],
  [/·/g, '\\cdot '],
  [/→/g, '\\to '],
  [/←/g, '\\leftarrow '],
  [/↔/g, '\\leftrightarrow '],
  [/⇒/g, '\\Rightarrow '],
  [/⇔/g, '\\Leftrightarrow '],
  [/°/g, '^\\circ'],
  [/²/g, '^2'],
  [/³/g, '^3'],
  [/⁴/g, '^4'],
];

const SUB_DIGIT_MAP: Record<string, string> = {
  '₀': '0', '₁': '1', '₂': '2', '₃': '3', '₄': '4',
  '₅': '5', '₆': '6', '₇': '7', '₈': '8', '₉': '9',
};

/**
 * Separates glued LaTeX commands such as `\inftyu` -> `\infty u`, `\thetady` -> `\theta dy`,
 * while leaving valid longer commands (e.g., `\varepsilon`, `\null`, `\newline`) untouched.
 */
export function separateGluedLatexCommands(str: string): string {
  if (!str || !str.includes('\\')) return str;
  return str.replace(SPLITTABLE_STEM_REGEX, (full, cmd, tail) => {
    const combined = `${cmd}${tail}`;
    if (VALID_TEX_COMMANDS.has(combined)) {
      return full;
    }
    return `\\${cmd} ${tail}`;
  });
}

/**
 * Converts Unicode math artifacts inside a LaTeX math expression into clean pure LaTeX.
 */
export function cleanMathExpressionLatex(rawMath: string): string {
  if (!rawMath) return '';
  let s = rawMath;

  // Normalize JSON double-escaped backslashes before commands
  s = s.replace(/\\\\([a-zA-Z]{2,}|[\(\[\)\]])/g, '\\$1');

  // Fix glued TeX commands like \inftyu -> \infty u
  s = separateGluedLatexCommands(s);

  // Convert Unicode subscript digit runs (e.g. ∫₀ -> \int_{0})
  s = s.replace(/[₀-₉]+/g, (digits, offset, full) => {
    const mapped = digits.split('').map(d => SUB_DIGIT_MAP[d] || d).join('');
    const prevChar = offset > 0 ? full[offset - 1] : '';
    if (prevChar === '_' || prevChar === '{') return mapped;
    return `_{${mapped}}`;
  });

  // Replace raw Unicode symbols with proper LaTeX macros
  for (const [pattern, tex] of UNICODE_TO_TEX_IN_MATH) {
    s = s.replace(pattern, tex);
  }

  // Convert Unicode square root √(...) or √x inside math to \sqrt{...}
  s = s.replace(/√\s*\(([^()]+)\)/g, '\\sqrt{$1}');
  s = s.replace(/√\s*([a-zA-Z0-9]+)/g, '\\sqrt{$1}');

  // Improve bare Re_x / Nu_x / Pr_x fluid/engineering dimensionless numbers -> \text{Re}_x
  s = s.replace(/(?<![a-zA-Z\\])(Re|Nu|Pr|Ma|Gr|Ra)_(?=[a-zA-Z0-9{])/g, '\\text{$1}_');

  // Remove redundant space between symbol and immediate script (e.g. "\delta ^*" -> "\delta^*")
  s = s.replace(/(\\[a-zA-Z]+)\s+([_^])/g, '$1$2');

  // Clean up accidental double spaces left by symbol expansion
  s = s.replace(/[ \t]{2,}/g, ' ');
  return s.trim();
}

/**
 * Normalizes a full Hermes Markdown+LaTeX response without damaging prose or Markdown tables.
 */
export function normalizeHermesLatex(input: string): string {
  if (!input) return '';
  let s = String(input).replace(/\r\n/g, '\n');

  // 1. Protect fenced code blocks so we don't mutate real code
  const codeFences: string[] = [];
  s = s.replace(/```[\s\S]*?```/g, (m) => {
    const idx = codeFences.length;
    codeFences.push(m);
    return `@@HERMES_FENCE_${idx}@@`;
  });

  // 2. Normalize JSON double-escaped backslashes before TeX commands/delimiters
  s = s.replace(/\\\\([a-zA-Z]{2,}|[\(\[\)\]])/g, '\\$1');

  // 3. Separate glued TeX commands across the whole string first
  s = separateGluedLatexCommands(s);

  // 4. Normalize \[...\] and \(...\) delimiters to $$...$$ and $...$
  s = s.replace(/\\\[([\s\S]*?)\\\]/g, (_, inner) => `$$${cleanMathExpressionLatex(inner)}$$`);
  s = s.replace(/\\\(([\s\S]*?)\\\)/g, (_, inner) => `$${cleanMathExpressionLatex(inner.replace(/\s*\n\s*/g, ' '))}$`);

  // 5. Clean existing $$...$$ and $...$ spans
  const protectedMath: string[] = [];
  const holdMath = (val: string) => {
    const idx = protectedMath.length;
    protectedMath.push(val);
    return `@@HERMES_PMATH_${idx}@@`;
  };

  s = s.replace(/\$\$([\s\S]*?)\$\$/g, (_, inner) => holdMath(`$$${cleanMathExpressionLatex(inner)}$$`));
  s = s.replace(/(?<!\\)\$(?!\$)([^\$\n]+?)(?<!\\)\$/g, (full, inner) => {
    // Keep genuine currency like $50 or $1,200
    if (/^\d[\d,]*(?:\.\d+)?$/.test(inner.trim())) return full;
    return holdMath(`$${cleanMathExpressionLatex(inner)}$`);
  });

  // 6. Heal stray hybrid Unicode+TeX/script tokens outside math delimiters (e.g. U_∞, δ^*, Re_x, ∫₀^∞)
  s = s.replace(/(?<![a-zA-Z0-9\\$])([δθναβγλμρσωΔΘΣΩ])(?:\^(\*|[0-9a-zA-Z]+|\{[^{}]+\})|_([0-9a-zA-Z∞]+|\{[^{}]+\}))+/g, (m) => {
    return holdMath(`$${cleanMathExpressionLatex(m)}$`);
  });
  s = s.replace(/(?<![a-zA-Z0-9\\$])(U|u|Re|Nu|Pr|V|T|P|p|x|y)_(∞|[0-9a-zA-Z]+|\{[^{}]+\})/g, (m) => {
    return holdMath(`$${cleanMathExpressionLatex(m)}$`);
  });

  // 7. Restore protected math & code fences
  s = s.replace(/@@HERMES_PMATH_(\d+)@@/g, (_, i) => protectedMath[Number(i)] || '');
  s = s.replace(/@@HERMES_FENCE_(\d+)@@/g, (_, i) => codeFences[Number(i)] || '');

  return s;
}

function isTableSeparatorLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('-')) return false;
  // Multi-column: |---|---| or ---|---
  if (/^\|?(?:\s*:?-{2,}:?\s*\|)+\s*:?-{2,}:?\s*\|?$/.test(trimmed)) {
    return true;
  }
  // Single-column explicit pipe separator: | --- |
  if (/^\|\s*:?-{2,}:?\s*\|$/.test(trimmed)) {
    return true;
  }
  return false;
}

function splitTableRowCells(line: string): string[] {
  const mathHolds: string[] = [];
  const hold = (m: string) => {
    const id = `@@TCELL_M_${mathHolds.length}@@`;
    mathHolds.push(m);
    return id;
  };

  // Protect escaped pipes, inline math $...$, and inline code `...` before splitting on `|`
  let working = line.trim();
  working = working.replace(/\\\|/g, '@@TCELL_ESC_PIPE@@');
  working = working.replace(/`[^`\n]+`/g, hold);
  working = working.replace(/\$\$[^\n]+?\$\$|(?<!\\)\$(?!\$)([^\$\n]+?)(?<!\\)\$/g, hold);

  if (working.startsWith('|')) working = working.slice(1);
  if (working.endsWith('|')) working = working.slice(0, -1);

  return working.split('|').map((rawCell) => {
    let cell = rawCell.trim();
    cell = cell.replace(/@@TCELL_M_(\d+)@@/g, (_, i) => mathHolds[Number(i)] || '');
    cell = cell.replace(/@@TCELL_ESC_PIPE@@/g, '|');
    return cell;
  });
}

function parseTableAlignments(sepLine: string, colCount: number): TableAlignment[] {
  const cells = splitTableRowCells(sepLine);
  const alignments: TableAlignment[] = [];
  for (let i = 0; i < colCount; i++) {
    const c = (cells[i] || '').trim();
    const left = c.startsWith(':');
    const right = c.endsWith(':');
    if (left && right) alignments.push('center');
    else if (right) alignments.push('right');
    else alignments.push('left');
  }
  return alignments;
}

function isLikelyStandaloneFormula(trimmed: string): boolean {
  if (/^\$\$([\s\S]+)\$\$$/.test(trimmed)) return true;
  if (/^\\\[([\s\S]+)\\\]$/.test(trimmed)) return true;
  // Single-line $...$ standalone equation containing real mathematical structure
  const singleMatch = trimmed.match(/^\$([^\$\n]+)\$/);
  if (singleMatch && singleMatch[0].length === trimmed.length) {
    const inner = singleMatch[1];
    return (
      inner.includes('\\frac') ||
      inner.includes('\\int') ||
      inner.includes('\\sum') ||
      inner.includes('\\sqrt') ||
      inner.includes('=') ||
      inner.includes('\\approx') ||
      inner.length > 18
    );
  }
  return false;
}

/**
 * Parses normalized Hermes Markdown+LaTeX text into structured blocks (including GFM tables).
 */
export function parseHermesMarkdownBlocks(rawContent: string): HermesBlock[] {
  if (!rawContent) return [];

  let s = normalizeHermesLatex(rawContent);

  const displayMathBlocks: string[] = [];
  const addDisplayBlock = (formula: string) => {
    const id = displayMathBlocks.length;
    displayMathBlocks.push(cleanMathExpressionLatex(formula));
    return `\n@@HERMES_DMATH_${id}@@\n`;
  };

  const fencedCodeBlocks: Array<{ lang: string; code: string }> = [];
  s = s.replace(/```([a-zA-Z0-9_-]*)\n?([\s\S]*?)```/g, (_, lang, code) => {
    const id = fencedCodeBlocks.length;
    fencedCodeBlocks.push({ lang: lang || '', code: code.replace(/\n$/, '') });
    return `\n@@HERMES_FCODE_${id}@@\n`;
  });

  // Extract $$...$$ blocks
  s = s.replace(/\$\$([\s\S]*?)\$\$/g, (full, inner, offset, fullStr) => {
    const isMultiLine = inner.includes('\n');
    const lineStart = fullStr.lastIndexOf('\n', offset - 1) + 1;
    const lineEndIdx = fullStr.indexOf('\n', offset + full.length);
    const lineEnd = lineEndIdx === -1 ? fullStr.length : lineEndIdx;
    const beforeOnLine = fullStr.slice(lineStart, offset).trim();
    const afterOnLine = fullStr.slice(offset + full.length, lineEnd).trim();

    if (isMultiLine || (!beforeOnLine && !afterOnLine) || (!afterOnLine && inner.trim().length > 10)) {
      return addDisplayBlock(inner);
    }
    return `$${inner.replace(/\s*\n\s*/g, ' ').trim()}$`;
  });

  // Extract naked multi-line LaTeX math environments
  s = s.replace(
    /\\begin\{(aligned|align\*?|eqnarray\*?|gather\*?|multline\*?|split|equation\*?|cases|dcases|rcases|(?:p|b|B|v|V|small)?matrix|array)\}[\s\S]*?\\end\{\1\}/g,
    (match) => addDisplayBlock(match)
  );

  s = s.replace(/\n{3,}/g, '\n\n');

  const lines = s.split('\n');
  const blocks: HermesBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      // Collapse consecutive spacers
      if (blocks.length > 0 && blocks[blocks.length - 1].type !== 'spacer') {
        blocks.push({ type: 'spacer' });
      }
      i++;
      continue;
    }

    // 1. Extracted display math block
    const dmMatch = trimmed.match(/^@@HERMES_DMATH_(\d+)@@$/);
    if (dmMatch) {
      const formula = displayMathBlocks[Number(dmMatch[1])] || '';
      if (formula) blocks.push({ type: 'display_math', formula });
      i++;
      continue;
    }

    // 2. Extracted fenced code block
    const fcMatch = trimmed.match(/^@@HERMES_FCODE_(\d+)@@$/);
    if (fcMatch) {
      const fc = fencedCodeBlocks[Number(fcMatch[1])];
      if (fc) blocks.push({ type: 'code', lang: fc.lang, code: fc.code });
      i++;
      continue;
    }

    // 3. Horizontal rule
    if (/^([-*_])\1{2,}$/.test(trimmed)) {
      blocks.push({ type: 'hr' });
      i++;
      continue;
    }

    // 4. Markdown GFM Table (Header row + separator row + 0..N body rows)
    if (
      trimmed.includes('|') &&
      i + 1 < lines.length &&
      isTableSeparatorLine(lines[i + 1])
    ) {
      const headers = splitTableRowCells(trimmed);
      const alignments = parseTableAlignments(lines[i + 1], headers.length);
      const rows: string[][] = [];
      let j = i + 2;

      while (j < lines.length) {
        const rowLine = lines[j];
        const rowTrimmed = rowLine.trim();
        if (
          !rowTrimmed ||
          !rowTrimmed.includes('|') ||
          rowTrimmed.startsWith('#') ||
          rowTrimmed.startsWith('>') ||
          rowTrimmed.startsWith('@@HERMES_') ||
          /^([-*_])\1{2,}$/.test(rowTrimmed)
        ) {
          break;
        }
        // Skip duplicate separator lines if the LLM accidentally emitted one mid-table
        if (isTableSeparatorLine(rowTrimmed)) {
          j++;
          continue;
        }
        const rawCells = splitTableRowCells(rowTrimmed);
        const normalizedRow = headers.map((_, idx) => rawCells[idx] ?? '');
        rows.push(normalizedRow);
        j++;
      }

      if (headers.length > 0) {
        blocks.push({ type: 'table', headers, alignments, rows });
        i = j;
        continue;
      }
    }

    // 5. Headings (# .. ####)
    const headingMatch = trimmed.match(/^(#{1,4})\s+(.*)/);
    if (headingMatch) {
      blocks.push({
        type: 'heading',
        level: headingMatch[1].length,
        text: headingMatch[2],
      });
      i++;
      continue;
    }

    // 6. Single-line standalone display math
    if (isLikelyStandaloneFormula(trimmed)) {
      const clean = trimmed
        .replace(/^\$\$\s*/, '')
        .replace(/\s*\$\$$/, '')
        .replace(/^\$\s*/, '')
        .replace(/\s*\$$/, '');
      blocks.push({ type: 'display_math', formula: cleanMathExpressionLatex(clean) });
      i++;
      continue;
    }

    // 7. Blockquote (> ...)
    if (trimmed.startsWith('> ')) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith('> ')) {
        quoteLines.push(lines[i].trim().slice(2));
        i++;
      }
      blocks.push({ type: 'blockquote', text: quoteLines.join('\n') });
      continue;
    }

    // 8. Bullet list (- , * , • )
    if (/^(\s*)(?:[-*•])\s+/.test(line)) {
      const items: { indent: number; text: string }[] = [];
      while (i < lines.length) {
        const bMatch = lines[i].match(/^(\s*)(?:[-*•])\s+(.*)/);
        if (!bMatch) break;
        items.push({ indent: bMatch[1].length, text: bMatch[2] });
        i++;
      }
      blocks.push({ type: 'bullet_list', items });
      continue;
    }

    // 9. Numbered list (1. , 1) , **1.** )
    if (/^(?:\*\*(\d+)[.)]\*\*|(\d+)[.)])\s+/.test(trimmed)) {
      const items: { label: string; text: string }[] = [];
      while (i < lines.length) {
        const nMatch = lines[i].trim().match(/^(?:\*\*(\d+)[.)]\*\*|(\d+)[.)])\s+(.*)/);
        if (!nMatch) break;
        items.push({ label: nMatch[1] || nMatch[2], text: nMatch[3] });
        i++;
      }
      blocks.push({ type: 'numbered_list', items });
      continue;
    }

    // 10. Paragraph line
    blocks.push({ type: 'paragraph', text: line });
    i++;
  }

  // Trim leading/trailing spacer
  while (blocks.length > 0 && blocks[blocks.length - 1].type === 'spacer') {
    blocks.pop();
  }

  return blocks;
}

/**
 * Returns true if the parsed blocks benefit from MathJax + HTML table WebView rendering
 * (i.e. contains display math, inline math with TeX/scripts/fractions, or Markdown tables).
 */
export function hasRichMathOrTables(blocks: HermesBlock[]): boolean {
  for (const b of blocks) {
    if (b.type === 'display_math' || b.type === 'table') return true;
    const text =
      b.type === 'heading' || b.type === 'paragraph' || b.type === 'blockquote'
        ? b.text
        : b.type === 'bullet_list' || b.type === 'numbered_list'
        ? b.items.map(it => it.text).join(' ')
        : '';
    if (text && /(?<!\\)\$[^\$\n]+?\$|\\[a-zA-Z]{2,}/.test(text)) {
      return true;
    }
  }
  return false;
}

function escapeHtml(str: string): string {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Converts inline Markdown (**bold**, *italic*, `code`) + inline $...$ math into HTML
 * ready for MathJax (with math segments protected from HTML/markdown mangling).
 */
function formatInlineToHtml(text: string): string {
  if (!text) return '';

  const mathSpans: string[] = [];
  const codeSpans: string[] = [];

  // 1. Protect inline code
  let s = String(text).replace(/`([^`\n]+)`/g, (_, code) => {
    const looksLikeLatex =
      /\\(?:frac|dfrac|tfrac|sqrt|alpha|beta|gamma|delta|theta|lambda|pi|sigma|omega|nu|mu|int|sum|prod|lim|pm|times|div|cdot|leq|geq|neq|approx|equiv|rightarrow|to|implies|iff|in|subset|cup|cap)\b|\^\{|_\{/.test(
        code
      );
    const id = codeSpans.length;
    if (looksLikeLatex) {
      codeSpans.push(`<span class="code-math">$${escapeHtml(cleanMathExpressionLatex(code))}$</span>`);
    } else {
      codeSpans.push(`<code>${escapeHtml(code)}</code>`);
    }
    return `@@HCODE_${id}@@`;
  });

  // 2. Protect inline math $...$ and $$...$$
  s = s.replace(/\$\$([\s\S]+?)\$\$|(?<!\\)\$(?!\$)([^\$\n]+?)(?<!\\)\$/g, (full, dInner, iInner) => {
    const raw = (dInner ?? iInner ?? '').trim();
    if (!raw) return full;
    // Currency check
    if (iInner !== undefined && /^\d[\d,]*(?:\.\d+)?$/.test(raw)) {
      return full;
    }
    const id = mathSpans.length;
    mathSpans.push(`<span class="inline-math">$${escapeHtml(cleanMathExpressionLatex(raw))}$</span>`);
    return `@@HMATH_${id}@@`;
  });

  // 3. Escape prose HTML safely
  s = escapeHtml(s);

  // 4. Inline markdown bold & italic
  s = s.replace(/\*\*([\s\S]+?)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/(?<!\*)\*([^\*\n]+?)\*(?!\*)/g, '<em>$1</em>');

  // 5. Restore protected math and code
  s = s.replace(/@@HMATH_(\d+)@@/g, (_, idx) => mathSpans[Number(idx)] || '');
  s = s.replace(/@@HCODE_(\d+)@@/g, (_, idx) => codeSpans[Number(idx)] || '');

  return s.replace(/\n/g, '<br/>');
}

/**
 * Builds a complete, themed HTML document for Hermes chat messages with:
 * - MathJax v3 CHTML rendering (matching NoteRenderer's exact typography)
 * - Pretty GFM Markdown tables (header bar, rounded borders, zebra rows, cell math)
 * - Offline CSS math fallback (.fraction, .sqrt, stacked integral/sum limits, sub/sup)
 * - Exact content height reporting via ResizeObserver
 */
export function buildHermesHtmlDocument(rawContent: string, C: any): string {
  const blocks = parseHermesMarkdownBlocks(rawContent);

  const bodyHtml = blocks
    .map((block) => {
      switch (block.type) {
        case 'spacer':
          return '<div class="spacer"></div>';
        case 'hr':
          return '<hr class="divider" />';
        case 'heading': {
          const tag = block.level === 1 ? 'h1' : block.level === 2 ? 'h2' : 'h3';
          return `<${tag}>${formatInlineToHtml(block.text)}</${tag}>`;
        }
        case 'display_math':
          return `<div class="math-card"><div class="math-inner">$$${escapeHtml(block.formula)}$$</div></div>`;
        case 'table': {
          const headerCells = block.headers
            .map((h, colIdx) => {
              const align = block.alignments[colIdx] || 'left';
              return `<th style="text-align:${align};">${formatInlineToHtml(h)}</th>`;
            })
            .join('');
          const bodyRows = block.rows
            .map((row) => {
              const tds = row
                .map((cell, colIdx) => {
                  const align = block.alignments[colIdx] || 'left';
                  return `<td style="text-align:${align};">${formatInlineToHtml(cell)}</td>`;
                })
                .join('');
              return `<tr>${tds}</tr>`;
            })
            .join('');
          return `<div class="table-wrap"><table><thead><tr>${headerCells}</tr></thead><tbody>${bodyRows}</tbody></table></div>`;
        }
        case 'blockquote':
          return `<blockquote>${formatInlineToHtml(block.text)}</blockquote>`;
        case 'code':
          return `<pre class="code-block"><code>${escapeHtml(block.code)}</code></pre>`;
        case 'bullet_list':
          return `<ul class="bullet-list">${block.items
            .map((item) => {
              const extraIndent = Math.min(item.indent * 6, 28);
              const styleAttr = extraIndent > 0 ? ` style="margin-left:${extraIndent}px;"` : '';
              return `<li${styleAttr}>${formatInlineToHtml(item.text)}</li>`;
            })
            .join('')}</ul>`;
        case 'numbered_list':
          return `<div class="num-list">${block.items
            .map(
              (item) =>
                `<div class="num-item"><span class="num-idx">${escapeHtml(item.label)}.</span><div class="num-body">${formatInlineToHtml(item.text)}</div></div>`
            )
            .join('')}</div>`;
        case 'paragraph':
          return `<p>${formatInlineToHtml(block.text)}</p>`;
        default:
          return '';
      }
    })
    .join('\n');

  const surfaceColor = C?.surface || '#15102b';
  const bgInset = C?.bg || '#0d0921';
  const inkColor = C?.ink || '#f4f2ff';
  const inkMid = C?.inkMid || inkColor;
  const inkLight = C?.inkLight || inkMid;
  const borderColor = C?.border || 'rgba(160,150,210,0.22)';
  const headerBg = C?.tabBg || C?.activeBg || 'rgba(130,100,255,0.16)';
  const accentColor = C?.activeText || inkColor;

  return `<!DOCTYPE html>
<html>
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no" />
    <script>
      window.MathJax = {
        tex: {
          inlineMath: [['$', '$'], ['\\\\(', '\\\\)']],
          displayMath: [['$$', '$$'], ['\\\\[', '\\\\]']],
          processEscapes: true,
          processEnvironments: true
        },
        options: {
          enableMenu: false,
          skipHtmlTags: ['script', 'noscript', 'style', 'textarea', 'pre']
        },
        chtml: {
          scale: 1,
          minScale: 0.45,
          matchFontHeight: true,
          displayAlign: 'center',
          displayIndent: '0'
        },
        startup: {
          ready() {
            MathJax.startup.defaultReady();
            MathJax.startup.promise.then(function() {
              if (typeof window.__hermesFinalize === 'function') {
                window.__hermesFinalize();
              }
            }).catch(function() {
              if (typeof window.__hermesOfflineFallback === 'function') {
                window.__hermesOfflineFallback();
              }
            });
          }
        }
      };
    </script>
    <script src="https://cdn.jsdelivr.net/npm/mathjax@3/es5/tex-chtml.js" id="MathJax-script" async></script>
    <style>
      * {
        box-sizing: border-box;
        -webkit-tap-highlight-color: transparent;
      }
      html, body {
        margin: 0;
        padding: 0;
        background-color: transparent;
        color: ${inkColor};
        font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
        font-size: 14.5px;
        line-height: 1.55;
        width: 100%;
        overflow-x: hidden;
      }
      #content {
        width: 100%;
        padding: 12px 13px;
        word-wrap: break-word;
        overflow-wrap: break-word;
      }
      #content > :first-child { margin-top: 0; }
      #content > :last-child { margin-bottom: 0; }

      h1 {
        font-size: 16.5px;
        font-weight: 700;
        line-height: 1.35;
        color: ${inkColor};
        margin: 10px 0 6px 0;
      }
      h2 {
        font-size: 15.5px;
        font-weight: 700;
        line-height: 1.35;
        color: ${inkColor};
        margin: 9px 0 5px 0;
      }
      h3 {
        font-size: 14.5px;
        font-weight: 700;
        line-height: 1.35;
        color: ${inkColor};
        margin: 7px 0 4px 0;
      }
      p {
        margin: 0 0 6px 0;
        color: ${inkColor};
      }
      strong { font-weight: 700; color: ${inkColor}; }
      em { font-style: italic; }
      code {
        font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
        font-size: 12.5px;
        background: ${headerBg};
        color: ${accentColor};
        padding: 1px 5px;
        border-radius: 4px;
      }
      .code-block {
        background: ${bgInset};
        border: 1px solid ${borderColor};
        border-radius: 10px;
        padding: 10px 12px;
        overflow-x: auto;
        margin: 8px 0;
      }
      .code-block code {
        background: transparent;
        padding: 0;
        color: ${inkColor};
      }
      .spacer { height: 5px; }
      hr.divider {
        border: none;
        height: 1px;
        background: ${borderColor};
        margin: 10px 0;
      }
      blockquote {
        margin: 6px 0;
        padding: 3px 0 3px 10px;
        border-left: 3px solid ${accentColor};
        color: ${inkMid};
      }

      /* Lists */
      ul.bullet-list {
        margin: 4px 0 8px 0;
        padding-left: 18px;
      }
      ul.bullet-list li {
        margin-bottom: 4px;
        color: ${inkColor};
      }
      ul.bullet-list li::marker {
        color: ${accentColor};
      }
      .num-list {
        margin: 4px 0 8px 0;
      }
      .num-item {
        display: flex;
        align-items: flex-start;
        gap: 6px;
        margin-bottom: 4px;
      }
      .num-idx {
        font-weight: 700;
        color: ${inkMid};
        min-width: 16px;
        flex-shrink: 0;
      }
      .num-body {
        flex: 1;
        min-width: 0;
      }

      /* Sleek Equation Card */
      .math-card {
        background: ${bgInset};
        border: 1px solid ${borderColor};
        border-radius: 12px;
        padding: 11px 12px;
        margin: 8px 0;
        width: 100%;
        overflow-x: auto;
        overflow-y: hidden;
        -webkit-overflow-scrolling: touch;
        text-align: center;
      }
      .math-card::-webkit-scrollbar,
      .table-wrap::-webkit-scrollbar {
        display: none;
      }
      .math-inner {
        display: inline-block;
        min-width: 100%;
        color: ${inkColor};
        font-size: 15px;
      }
      .math-card mjx-container {
        margin: 2px auto !important;
        color: ${inkColor} !important;
      }
      .inline-math mjx-container {
        display: inline-block !important;
        vertical-align: middle;
        margin: 0 1px !important;
        color: ${inkColor} !important;
      }

      /* Pretty Tables */
      .table-wrap {
        width: 100%;
        margin: 10px 0;
        border: 1px solid ${borderColor};
        border-radius: 12px;
        background: ${bgInset};
        overflow-x: auto;
        -webkit-overflow-scrolling: touch;
      }
      table {
        width: 100%;
        border-collapse: collapse;
        font-size: 13.5px;
        line-height: 1.48;
      }
      thead tr {
        background: ${headerBg};
        border-bottom: 1.5px solid ${borderColor};
      }
      th {
        padding: 9px 11px;
        font-weight: 700;
        font-size: 12.5px;
        letter-spacing: 0.2px;
        color: ${inkColor};
        border-right: 1px solid ${borderColor};
        vertical-align: middle;
        white-space: nowrap;
      }
      th:last-child, td:last-child {
        border-right: none;
      }
      tbody tr {
        border-bottom: 1px solid ${borderColor};
      }
      tbody tr:last-child {
        border-bottom: none;
      }
      tbody tr:nth-child(even) {
        background: rgba(128, 128, 165, 0.05);
      }
      td {
        padding: 9px 11px;
        color: ${inkMid};
        border-right: 1px solid ${borderColor};
        vertical-align: middle;
      }
      td:first-child {
        color: ${inkColor};
        font-weight: 500;
      }

      /* Offline CSS Math Fallback */
      .offline-math-font {
        font-family: 'Times New Roman', Times, Georgia, serif;
        font-style: italic;
        letter-spacing: 0.3px;
        color: ${inkColor};
      }
      .offline-math-font sub, .offline-math-font sup {
        font-style: normal;
        font-size: 0.72em;
      }
      .fraction {
        display: inline-flex;
        flex-direction: column;
        align-items: center;
        vertical-align: middle;
        margin: 0 3px;
        line-height: 1.1;
      }
      .numerator {
        display: block;
        border-bottom: 1.3px solid ${inkColor};
        padding: 0 4px 1px 4px;
      }
      .denominator {
        display: block;
        padding: 2px 4px 0 4px;
      }
      .sqrt {
        font-style: normal;
        white-space: nowrap;
      }
      .sqrt-content {
        border-top: 1.3px solid ${inkColor};
        padding: 1px 2px 0 2px;
        margin-left: 1px;
        display: inline-block;
        font-style: italic;
      }
      .op-stack {
        display: inline-flex;
        align-items: center;
        vertical-align: middle;
        margin-right: 3px;
      }
      .op-glyph {
        font-size: 1.45em;
        line-height: 1;
        font-style: normal;
      }
      .op-limits {
        display: inline-flex;
        flex-direction: column;
        justify-content: space-between;
        font-size: 0.65em;
        line-height: 1.05;
        margin-left: 1px;
        font-style: normal;
      }
    </style>
  </head>
  <body>
    <div id="content">
      ${bodyHtml}
    </div>
    <script>
      (function() {
        var lastPostedHeight = 0;

        function postSize(ready) {
          try {
            var el = document.getElementById('content');
            if (!el) return;
            var rect = el.getBoundingClientRect();
            var h = Math.ceil(Math.max(rect.height || 0, el.scrollHeight || 0));
            if (h > 0 && (ready || h !== lastPostedHeight)) {
              lastPostedHeight = h;
              if (window.ReactNativeWebView) {
                window.ReactNativeWebView.postMessage(JSON.stringify({
                  type: ready ? 'ready' : 'resize',
                  height: h
                }));
              }
            }
          } catch (e) {}
        }

        function autoScaleMath() {
          try {
            var cards = document.querySelectorAll('.math-card');
            for (var i = 0; i < cards.length; i++) {
              var card = cards[i];
              var mjx = card.querySelector('mjx-container') || card.querySelector('.offline-math-font');
              if (!mjx) continue;
              mjx.style.transform = 'none';
              var avail = card.clientWidth - 20;
              var natural = Math.max(mjx.scrollWidth || 0, mjx.getBoundingClientRect().width || 0);
              if (avail > 0 && natural > avail) {
                var scale = Math.max(0.62, avail / natural);
                if (scale >= 0.72) {
                  mjx.style.transform = 'scale(' + scale + ')';
                  mjx.style.transformOrigin = 'center center';
                }
              }
            }
          } catch (e) {}
        }

        function renderOfflineMath(raw) {
          if (!raw) return '';
          var html = String(raw).replace(/^\\$\\$?/, '').replace(/\\$\\$?$/, '').trim();

          html = html.replace(/\\\\(?:left|right|big|Big|bigg|Bigg)\\s*([()\\[\\]|.])/g, function(_, d) {
            return d === '.' ? '' : d;
          });
          html = html.replace(/\\\\text\\s*\\{([^}]*)\\}/g, '<span style="font-style:normal;">$1</span>');

          var greeks = {
            alpha: '&alpha;', beta: '&beta;', gamma: '&gamma;', delta: '&delta;',
            epsilon: '&epsilon;', varepsilon: '&epsilon;', zeta: '&zeta;', eta: '&eta;',
            theta: '&theta;', iota: '&iota;', kappa: '&kappa;', lambda: '&lambda;',
            mu: '&mu;', nu: '&nu;', xi: '&xi;', pi: '&pi;', rho: '&rho;',
            sigma: '&sigma;', tau: '&tau;', upsilon: '&upsilon;', phi: '&phi;',
            chi: '&chi;', psi: '&psi;', omega: '&omega;',
            Gamma: '&Gamma;', Delta: '&Delta;', Theta: '&Theta;', Lambda: '&Lambda;',
            Sigma: '&Sigma;', Phi: '&Phi;', Psi: '&Psi;', Omega: '&Omega;'
          };
          for (var g in greeks) {
            if (Object.prototype.hasOwnProperty.call(greeks, g)) {
              html = html.replace(new RegExp('\\\\\\\\' + g + '(?![a-zA-Z])', 'g'), greeks[g]);
            }
          }

          var syms = {
            infty: '&infin;', partial: '&part;', nabla: '&nabla;', approx: '&approx;',
            leq: '&le;', le: '&le;', geq: '&ge;', ge: '&ge;', neq: '&ne;', ne: '&ne;',
            pm: '&plusmn;', times: '&times;', div: '&divide;', cdot: '&middot;',
            to: '&rarr;', rightarrow: '&rarr;', leftarrow: '&larr;', equiv: '&equiv;'
          };
          for (var k in syms) {
            if (Object.prototype.hasOwnProperty.call(syms, k)) {
              html = html.replace(new RegExp('\\\\\\\\' + k + '(?![a-zA-Z])', 'g'), syms[k]);
            }
          }

          // Integrals / sums with bounds
          html = html.replace(/\\\\(int|sum|prod)\\s*_\\s*\\{?([^\\s^}]+)\\}?\\s*\\^\\s*\\{?([^\\s}]+)\\}?/g, function(_, op, lo, hi) {
            var glyph = op === 'sum' ? '&sum;' : op === 'prod' ? '&prod;' : '&int;';
            return '<span class="op-stack"><span class="op-glyph">' + glyph + '</span><span class="op-limits"><span>' + hi + '</span><span>' + lo + '</span></span></span>';
          });
          html = html.replace(/\\\\(int|sum|prod)(?![a-zA-Z])/g, function(_, op) {
            return op === 'sum' ? '&sum;' : op === 'prod' ? '&prod;' : '&int;';
          });

          // Fractions (nested passes)
          var prev = '';
          while (prev !== html) {
            prev = html;
            html = html.replace(/\\\\frac\\s*\\{([^{}]*)\\}\\s*\\{([^{}]*)\\}/g, function(_, n, d) {
              return '<span class="fraction"><span class="numerator">' + n + '</span><span class="denominator">' + d + '</span></span>';
            });
          }

          // Roots
          prev = '';
          while (prev !== html) {
            prev = html;
            html = html.replace(/\\\\sqrt\\s*\\{([^{}]*)\\}/g, function(_, inner) {
              return '<span class="sqrt">&radic;<span class="sqrt-content">' + inner + '</span></span>';
            });
          }

          html = html.replace(/\\^\\{([^}]*)\\}/g, '<sup>$1</sup>');
          html = html.replace(/_\\{([^}]*)\\}/g, '<sub>$1</sub>');
          html = html.replace(/\\^([a-zA-Z0-9*+\\-]+)/g, '<sup>$1</sup>');
          html = html.replace(/_([a-zA-Z0-9+\\-]+)/g, '<sub>$1</sub>');
          html = html.replace(/[{}]/g, '');

          return '<span class="offline-math-font">' + html + '</span>';
        }

        window.__hermesOfflineFallback = function() {
          try {
            document.querySelectorAll('.math-inner').forEach(function(el) {
              if (el.querySelector('mjx-container')) return;
              el.innerHTML = renderOfflineMath(el.textContent || '');
            });
            document.querySelectorAll('.inline-math, .code-math').forEach(function(el) {
              if (el.querySelector('mjx-container')) return;
              el.innerHTML = renderOfflineMath(el.textContent || '');
            });
          } catch (e) {}
          autoScaleMath();
          postSize(true);
        };

        window.__hermesFinalize = function() {
          if (window.MathJax && window.MathJax.typesetPromise) {
            window.MathJax.typesetPromise([document.body]).then(function() {
              autoScaleMath();
              postSize(true);
            }).catch(function() {
              window.__hermesOfflineFallback();
            });
          } else {
            window.__hermesOfflineFallback();
          }
        };

        document.addEventListener('DOMContentLoaded', function() {
          if (window.ResizeObserver) {
            try {
              var ro = new ResizeObserver(function() {
                autoScaleMath();
                postSize(false);
              });
              ro.observe(document.getElementById('content'));
            } catch (e) {}
          }

          if (window.MathJax && window.MathJax.startup && window.MathJax.startup.promise) {
            window.MathJax.startup.promise.then(function() {
              window.__hermesFinalize();
            }).catch(function() {
              window.__hermesOfflineFallback();
            });
            return;
          }

          // Wait briefly for cached MathJax; if offline/unavailable after 1.2s, fall back cleanly
          setTimeout(function() {
            if (!document.querySelector('mjx-container')) {
              if (window.MathJax && window.MathJax.typesetPromise) {
                window.__hermesFinalize();
              } else {
                window.__hermesOfflineFallback();
              }
            } else {
              postSize(true);
            }
          }, 1200);
        });
      })();
    </script>
  </body>
</html>`;
}
