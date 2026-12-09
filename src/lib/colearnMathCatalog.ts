/**
 * Canonical CoLearn Mathematical Expression Specification, Scanner & Auto-Wrapper.
 *
 * Single source of truth shared by:
 * - MCP Server (resources, prompts, audit engine, note proposal validation)
 * - Hermes Note Crosscheck & Heal engine
 * - PLX Authoring Skill (skills/plx-authoring/SKILL.md)
 * - Client PLX Verifier & Admin Visual Math Check UI
 */

export interface UnwrappedMathHit {
  category:
    | 'latex_command'
    | 'legacy_delimiter'
    | 'limit_or_operator'
    | 'function_or_tuple'
    | 'differential'
    | 'subscript_or_superscript'
    | 'equation_or_relation'
    | 'unicode_math_symbol'
    | 'unclosed_dollar';
  match: string;
  index: number;
  line: number;
  suggestion: string;
}

export interface ColearnMathCategorySpec {
  id: string;
  title: string;
  delimiters: string;
  examplesRawVsWrapped: Array<{ wrong: string; right: string }>;
  notes: string;
}

/**
 * Exhaustive specification of every mathematical expression class CoLearn renders via KaTeX.
 */
export const COLEARN_MATH_CATEGORIES: ColearnMathCategorySpec[] = [
  {
    id: 'inline_and_display_delimiters',
    title: '1. Delimiters (Inline vs Display Block)',
    delimiters: 'Inline: `$ ... $` (single line only) | Display: `<MATH> ... </MATH>` (no `$` inside `<MATH>`) or `$$ ... $$`',
    examplesRawVsWrapped: [
      { wrong: '\\(E = mc^2\\) or multi-line $\na + b\n$', right: '$E = mc^2$ and <MATH>a + b</MATH>' },
      { wrong: '<MATH>$$x^2 + y^2 = r^2$$</MATH>', right: '<MATH>x^2 + y^2 = r^2</MATH>' },
    ],
    notes: 'Never use `\\(...\\)` or `\\[...\\]`. Inline `$...$` MUST open and close on the same line; never put `$` inside `<MATH>`.',
  },
  {
    id: 'functions_tuples_coordinates',
    title: '2. Functions, Variables, Coordinates & Tuples',
    delimiters: 'Wrap in `$ ... $` even without backslashes',
    examplesRawVsWrapped: [
      { wrong: 'f(x,y) at (x0,y0) and f(x0,y0)', right: '$f(x,y)$ at $(x_0, y_0)$ and $f(x_0, y_0)$' },
      { wrong: "f'(x), g(x,t), P(A|B), (x1, y1), [a, b]", right: "$f'(x)$, $g(x,t)$, $P(A \\mid B)$, $(x_1, y_1)$, $[a, b]$" },
    ],
    notes: 'Multi-variable functions, prime derivatives, indexed coordinates like `x0, y0`, and ordered pairs/tuples MUST be wrapped in `$...$` with proper subscripts (`x_0`).',
  },
  {
    id: 'limits_calculus_series',
    title: '3. Limits, Derivatives, Integrals, Sums & Products',
    delimiters: 'Use standard KaTeX macros (`\\lim`, `\\to`, `\\partial`, `\\int`, `\\sum`, `\\prod`) inside `$...$` or `<MATH>`',
    examplesRawVsWrapped: [
      { wrong: 'lim_{(x,y)→(x0,y0)} f(x,y)', right: '$\\lim_{(x,y) \\to (x_0, y_0)} f(x,y)$' },
      { wrong: 'dy/dx, ∂f/∂x, ∂²u/∂x², ∫_a^b f(x)dx, ∑_{i=1}^n i', right: '$\\frac{dy}{dx}$, $\\frac{\\partial f}{\\partial x}$, $\\frac{\\partial^2 u}{\\partial x^2}$, $\\int_a^b f(x)\\,dx$, $\\sum_{i=1}^n i$' },
    ],
    notes: 'NEVER write bare `lim_{...}`, unicode arrows `→`, or raw `∂f/∂x` in prose.',
  },
  {
    id: 'fractions_roots_powers_subscripts',
    title: '4. Fractions, Radicals, Exponents & Subscripts',
    delimiters: '`\\frac{a}{b}`, `\\dfrac{a}{b}`, `\\sqrt{x}`, `\\sqrt[n]{x}`, `a^{b}`, `x_{i}` inside `$...$` or `<MATH>`',
    examplesRawVsWrapped: [
      { wrong: 'frac 1/2, \\frac 1 2, sqrt{b^2-4ac}, x^2, 10^-6, a_n', right: '$\\frac{1}{2}$, $\\sqrt{b^2 - 4ac}$, $x^2$, $10^{-6}$, $a_n$' },
      { wrong: 'x^2^3', right: '${x^2}^3$ or $x^{2^3}$' },
    ],
    notes: 'Multi-character exponents/subscripts require `{...}` (`10^{-6}`, `e^{-kt}`). Escape literal percent signs in math as `\\%`.',
  },
  {
    id: 'trig_log_exponential',
    title: '5. Trigonometric, Hyperbolic, Logarithmic & Algebraic Functions',
    delimiters: '`\\sin`, `\\cos`, `\\tan`, `\\cot`, `\\sec`, `\\csc`, `\\arcsin`, `\\arccos`, `\\arctan`, `\\sinh`, `\\cosh`, `\\tanh`, `\\ln`, `\\log`, `\\exp` inside `$...$`',
    examplesRawVsWrapped: [
      { wrong: 'sin(theta), cos^2 x + sin^2 x = 1, ln(x), log_2(n)', right: '$\\sin(\\theta)$, $\\cos^2 x + \\sin^2 x = 1$, $\\ln(x)$, $\\log_2(n)$' },
    ],
    notes: 'Always wrap named math functions with their arguments/equations in `$...$`.',
  },
  {
    id: 'equations_inequalities_logic_sets',
    title: '6. Equations, Inequalities, Logic & Set Theory',
    delimiters: 'Wrap full expressions with `=`, `\\neq`, `\\leq`, `\\geq`, `\\approx`, `\\equiv`, `\\in`, `\\notin`, `\\subset`, `\\subseteq`, `\\cup`, `\\cap`, `\\forall`, `\\exists`, `\\implies`, `\\iff`, `\\mathbb{R}` inside `$...$`',
    examplesRawVsWrapped: [
      { wrong: 'f(x0,y0) = lim_{(x,y)→(x0,y0)} f(x,y)', right: '$f(x_0, y_0) = \\lim_{(x,y) \\to (x_0, y_0)} f(x,y)$' },
      { wrong: '∀ x ∈ ℝ, x² ≥ 0 ⇒ x ∈ [0, ∞)', right: '$\\forall x \\in \\mathbb{R},\\; x^2 \\geq 0 \\implies x \\in [0, \\infty)$' },
    ],
    notes: 'Never leave bare Unicode symbols (`→, ⇒, ⇔, ≤, ≥, ≠, ≈, ∈, ∉, ⊂, ⊆, ∪, ∩, ∀, ∃, ∞, ±, ×, ÷, ℝ, ℕ, ℤ, ℚ, ℂ`) unwrapped.',
  },
  {
    id: 'greek_letters_vectors_matrices_piecewise',
    title: '7. Greek Letters, Vectors, Matrices, Norms & Piecewise Cases',
    delimiters: 'Use `\\alpha.. \\Omega`, `\\vec{v}`, `\\hat{i}`, `\\nabla`, `\\begin{bmatrix}...\\end{bmatrix}`, `\\begin{cases}...\\end{cases}`, `\\|v\\|`',
    examplesRawVsWrapped: [
      { wrong: 'θ, λ, Δy/Δx, |v|, ||A||, det(A)', right: '$\\theta$, $\\lambda$, $\\frac{\\Delta y}{\\Delta x}$, $|v|$, $\\|A\\|$, $\\det(A)$' },
      { wrong: 'Bare \\begin{cases} without <MATH> or $$', right: '<MATH>f(x) = \\begin{cases} x^2, & x \\geq 0 \\\\ -x, & x < 0 \\end{cases}</MATH>' },
    ],
    notes: 'Multi-line environments (`cases`, `aligned`, `matrix`, `pmatrix`, `bmatrix`) MUST live inside `<MATH>...</MATH>` or `$$...$$`.',
  },
  {
    id: 'chemistry_and_physics_units',
    title: '8. Chemistry Formulas, Reaction Arrows, Ions & Degrees/Units',
    delimiters: 'Standard KaTeX ONLY (no `\\ce{}` / `mhchem` extension!)',
    examplesRawVsWrapped: [
      { wrong: '\\ce{2H2 + O2 -> 2H2O}, H2SO4, Ca^2+, ΔH = -285.8 kJ/mol, 25°C', right: '$2\\text{H}_2 + \\text{O}_2 \\to 2\\text{H}_2\\text{O}$, $\\text{H}_2\\text{SO}_4$, $\\text{Ca}^{2+}$, $\\Delta H = -285.8\\text{ kJ/mol}$, $25^\\circ\\text{C}$' },
    ],
    notes: 'CoLearn KaTeX does NOT load `mhchem` (`\\ce{...}` fails to render!). Convert every `\\ce{...}` or raw chemical formula into standard KaTeX subscripts/superscripts/arrows (`\\to`, `\\rightleftharpoons`).',
  },
];

export function renderColearnMathSpecMarkdown(): string {
  const sections = COLEARN_MATH_CATEGORIES.map((cat) => {
    const exLines = cat.examplesRawVsWrapped
      .map((ex) => `  - Wrong (unwrapped/broken): \`${ex.wrong}\`\n  - Right (renders cleanly): \`${ex.right}\``)
      .join('\n');
    return `### ${cat.title}\n- **Format**: ${cat.delimiters}\n- **Rule**: ${cat.notes}\n${exLines}`;
  });
  return [
    '## CoLearn Supported Mathematical & Scientific Expressions (KaTeX Catalog)',
    'Every expression matching ANY category below MUST be wrapped in `$ ... $` (single-line inline) or `<MATH> ... </MATH>` (display block without `$`) so CoLearn renders it with KaTeX:',
    '',
    ...sections,
  ].join('\n\n');
}

export const COLEARN_MATH_SPEC_PROMPT_SUMMARY: string = renderColearnMathSpecMarkdown();

export const STANDALONE_CURRENCY_REGEX =
  /(?<!\\)\$\d[\d,]*(?:\.\d{1,2})?(?!\s*[+\-*/=<>^_\\])(?=\s+(?:[a-z]{2,}\b)|\s*$|[.,;:!?)])/gi;

export function maskStandaloneCurrencyPreserveLength(input: string): string {
  if (!input || !input.includes('$')) return input;
  return input.replace(STANDALONE_CURRENCY_REGEX, (m) => m.replace(/[^\n]/g, ' '));
}

/**
 * Masks existing valid delimited math ($...$, $$...$$, <MATH>...</MATH>), URLs,
 * HTML/PLX tags, and course codes while preserving exact string length & newlines
 * so character indices and line numbers stay exact.
 */
function maskSafeRegionsPreserveLength(input: string): string {
  const maskMatch = (m: string) => m.replace(/[^\n]/g, ' ');
  let out = input;
  // 1. Display math tags and $$...$$
  out = out.replace(/<MATH>[\s\S]*?<\/MATH>/gi, maskMatch);
  out = out.replace(/\$\$[\s\S]*?\$\$/g, maskMatch);
  // 1.5 Mask standalone currency values ($50, $1,200.50) before matching $...$ pairs
  out = maskStandaloneCurrencyPreserveLength(out);
  // 2. Single-line $...$
  out = out.replace(/(?<!\\)\$(?!\$)([^$\n]+?)(?<!\\)\$/g, (full, inner) => {
    const trimmed = String(inner || '').trim();
    if (/^\d+(?:\.\d{2})?\s+(?:and|or|plus|minus|to)\s+\d+(?:\.\d{2})?$/i.test(trimmed)) {
      return full;
    }
    return maskMatch(full);
  });
  // 3. URLs, code spans, and internal tokenizer placeholders
  out = out.replace(/```[\s\S]*?```/g, maskMatch);
  out = out.replace(/`[^`\n]+`/g, maskMatch);
  out = out.replace(/___COLEARN_[A-Z0-9_]+___/g, maskMatch);
  out = out.replace(/___CL_SAFE_\d+___/g, maskMatch);
  out = out.replace(/https?:\/\/[^\s)>"']+/gi, maskMatch);
  // 4. <DIAGRAM> / <VIDEO> URL blocks and HTML/PLX tags
  out = out.replace(/<(?:DIAGRAM|VIDEO)>[\s\S]*?<\/(?:DIAGRAM|VIDEO)>/gi, maskMatch);
  out = out.replace(/<\/?[A-Za-z][A-Za-z0-9_-]*(?:\s[^>]*)?>/g, maskMatch);
  // 5. Course codes (e.g. MTH201, MTH 201, CSC301, CHM101)
  out = out.replace(/\b[A-Z]{2,5}\s*-?\s*\d{3,4}[A-Z]?\b/g, maskMatch);
  return out;
}

const KNOWN_TRIG_OR_OP_FUNCTIONS = new Set([
  'sin', 'cos', 'tan', 'cot', 'sec', 'csc',
  'arcsin', 'arccos', 'arctan', 'arccot', 'arcsec', 'arccsc',
  'sinh', 'cosh', 'tanh', 'coth', 'sech', 'csch',
  'ln', 'log', 'exp', 'det', 'dim', 'ker', 'Ker', 'gcd', 'lcm', 'arg', 'deg', 'lim', 'sup', 'inf', 'max', 'min',
  'Dom', 'Domain', 'Range', 'Codomain', 'Im', 'Re', 'sgn', 'rank', 'span', 'tr',
]);

const SINGLE_LETTER_FN_ALLOWLIST = new Set([
  'f', 'g', 'h', 'p', 'q', 'r', 's', 'u', 'v', 'w', 'y', 'z',
  'F', 'G', 'H', 'P', 'Q', 'R', 'S', 'T', 'U', 'V', 'W', 'L', 'D', 'E', 'N',
]);

function isMathArgList(inner: string): boolean {
  const clean = inner.trim();
  if (!clean || clean.length > 48) return false;
  // Reject prose words inside parentheses like "(is defined)" or "(for example)"
  const parts = clean.split(',').map((p) => p.trim());
  if (parts.some((p) => !p)) return false;
  return parts.every((part) => {
    // Allow tokens like x, x0, x_0, x_{1}, y', 2x, x+h, t-1, a^2, ∞, -∞, 0
    return /^[+-]?(?:[a-zA-Z](?:_[a-zA-Z0-9]+|_\{[^{}]+\}|\^[a-zA-Z0-9]+|\^\{[^{}]+\}|\d|'+)?|\d+(?:\.\d+)?|∞|\\infty)(?:\s*[+\-*/|^]\s*(?:[a-zA-Z](?:_[a-zA-Z0-9]+|\d|'+)?|\d+(?:\.\d+)?))*$/.test(
      part
    );
  });
}

function getLineAt(text: string, idx: number): number {
  return text.slice(0, Math.max(0, idx)).split('\n').length;
}

/**
 * Scans unwrapped plain prose (typically after `$...$` / `$$...$$` / `<MATH>` are masked)
 * for EVERY mathematical expression category that CoLearn renders via KaTeX.
 */
export function findUnwrappedMathExpressions(rawText: string): UnwrappedMathHit[] {
  if (!rawText) return [];
  const masked = maskSafeRegionsPreserveLength(rawText);
  const hits: UnwrappedMathHit[] = [];
  const covered: Array<[number, number]> = [];

  const addHit = (
    category: UnwrappedMathHit['category'],
    match: string,
    index: number,
    suggestion: string
  ) => {
    const end = index + match.length;
    if (covered.some(([s, e]) => index >= s && end <= e)) return;
    covered.push([index, end]);
    hits.push({
      category,
      match: match.trim(),
      index,
      line: getLineAt(rawText, index),
      suggestion,
    });
  };

  let m: RegExpExecArray | null;

  // 1. Legacy delimiters \( ... \) or \[ ... \]
  const legacyRegex = /\\\[|\\\]|\\\(|\\\)/g;
  while ((m = legacyRegex.exec(masked)) !== null) {
    addHit(
      'legacy_delimiter',
      m[0],
      m.index,
      'Convert \\(...\\) to $...$ and \\[...\\] to <MATH>...</MATH>.'
    );
  }

  // 2. Full unwrapped equations/chains & limit expressions
  const braced = '\\{(?:[^{}\\n]|\\{[^{}\\n]*\\})+\\}';
  const proseStopWord =
    '(?:is|are|was|were|be|being|been|by|from|for|the|and|or|if|then|than|that|this|see|not|no|when|where|while|since|because|in|on|at|of|to|with|without|as|via|note|thus|hence|let|assuming|given)';
  const parenProseGuard = `(?!\\s*(?:${proseStopWord}\\b|[a-zA-Z]{2,}\\s+[a-zA-Z]{2,}))`;
  const parenGroup = `\\(${parenProseGuard}[^()\\n]{1,64}\\)`;
  const scriptSuffix = `(?:_${braced}|_[a-zA-Z0-9]+|\\^${braced}|\\^[a-zA-Z0-9-]+|'+)`;
  const numSingleLetter = `(?:\\d+(?:\\.\\d+)?)?(?![a-zA-Z]{2})[a-zA-Z]'*(?:${parenGroup})?${scriptSuffix}*`;
  const greekAtom = `\\\\(?:alpha|beta|gamma|delta|epsilon|varepsilon|zeta|eta|theta|vartheta|iota|kappa|lambda|mu|nu|xi|pi|rho|sigma|tau|phi|varphi|chi|psi|omega|Delta|Theta|Lambda|Pi|Sigma|Phi|Psi|Omega|infty|partial|nabla)${scriptSuffix}*`;
  const trigAtom = `(?:sin|cos|tan|cot|sec|csc|arcsin|arccos|arctan|sinh|cosh|tanh|ln|log|exp|det|dim|ker|Ker|Dom|Domain|Range|Codomain|Im|Re|sgn|rank|span|tr)(?:${scriptSuffix})*${parenGroup}`;
  const sqrtAtom = `(?:√|\\\\sqrt)(?:\\s*\\[[0-9a-zA-Z]+\\])?(?:\\s*${braced}|\\s*${parenGroup}|\\s*[a-zA-Z0-9])`;
  const intervalGroup = '(?:\\[\\s*-?(?:\\\\infty|∞|\\d+(?:\\.\\d+)?|[a-zA-Z])\\s*,\\s*-?(?:\\\\infty|∞|\\d+(?:\\.\\d+)?|[a-zA-Z])\\s*[\\]\\)]|\\(\\s*-?(?:\\\\infty|∞|\\d+(?:\\.\\d+)?|[a-zA-Z])\\s*,\\s*-?(?:\\\\infty|∞|\\d+(?:\\.\\d+)?|[a-zA-Z])\\s*\\])';
  const parenAtom = `(?:\\d*${parenGroup}${scriptSuffix}*|${intervalGroup})`;
  const numAtom = `\\d+(?:\\.\\d+)?${scriptSuffix}*`;
  const factorAtom = `(?:${sqrtAtom}|${greekAtom}|${trigAtom}|${parenAtom}|${numSingleLetter}|${numAtom})`;
  const noSpaceRightFactor = `(?:${sqrtAtom}|${parenAtom}|${greekAtom}|${trigAtom})`;
  const termPattern = `${factorAtom}(?:\\s*[/*]\\s*${factorAtom}|\\s*${noSpaceRightFactor}|\\s+${factorAtom})*`;
  const exprChain = `(?:${termPattern})(?:\\s*[+\\-*/^]\\s*${termPattern})*`;
  const relOp = '(?:=|≠|≤|≥|≈|≡|<=|>=|!=|→|⇒|⇔|->|=>|∈|∉|⊂|⊆|∪|∩)';
  const lhsDerivative = `(?:∂(?:\\^\\d+)?[a-zA-Z0-9_]*/∂[a-zA-Z0-9_^]+|\\bd(?:\\^\\d+)?[a-zA-Z]/d[a-zA-Z](?:\\^\\d+)?\\b)`;
  const limitHead = `\\b(?:lim|limsup|liminf|sup|inf|max|min)\\s*(?:_${braced}|_[a-zA-Z0-9]+)`;

  // 2a. Full limit + body + optional equation chain
  const limitRegex = new RegExp(
    `${limitHead}(?:\\s*${exprChain})?(?:\\s*${relOp}\\s*(?:${limitHead}\\s*)?${exprChain})*`,
    'g'
  );
  while ((m = limitRegex.exec(masked)) !== null) {
    addHit(
      'limit_or_operator',
      m[0],
      m.index,
      'Convert to KaTeX (e.g. $\\lim_{...} f(x,y)$) wrapped inside $...$.'
    );
  }

  // 2b. Full unwrapped equations/chains (excluding multi-letter English LHS words unless paren/derivative/limit)
  const eqLhs = `(?:${lhsDerivative}|${limitHead}|${parenAtom}|${trigAtom}|${numSingleLetter}|${numAtom})`;
  const eqChainRegex = new RegExp(
    `(?<![a-zA-Z0-9_])(?:${eqLhs})\\s*${relOp}\\s*(?:${limitHead}\\s*)?${exprChain}(?:\\s*${relOp}\\s*(?:${limitHead}\\s*)?${exprChain})*`,
    'g'
  );
  while ((m = eqChainRegex.exec(masked)) !== null) {
    if (m[0].trim().length >= 3) {
      addHit(
        'equation_or_relation',
        m[0],
        m.index,
        'Wrap the full mathematical equation/relation inside $...$ (or <MATH>...</MATH>).'
      );
    }
  }

  // 4. Bare LaTeX commands outside delimiters
  const bareCmdRegex =
    /\\(?:frac|dfrac|tfrac|sqrt|sum|prod|int|iint|iiint|oint|lim|limsup|liminf|sin|cos|tan|cot|sec|csc|arcsin|arccos|arctan|sinh|cosh|tanh|log|ln|exp|det|dim|ker|alpha|beta|gamma|delta|epsilon|varepsilon|zeta|eta|theta|vartheta|iota|kappa|lambda|mu|nu|xi|pi|varpi|rho|sigma|tau|upsilon|phi|varphi|chi|psi|omega|Gamma|Delta|Theta|Lambda|Xi|Pi|Sigma|Upsilon|Phi|Psi|Omega|times|div|pm|mp|cdot|leq|le|geq|ge|neq|ne|approx|equiv|propto|infty|partial|nabla|vec|hat|bar|tilde|overline|underline|left|right|begin|end|to|rightarrow|leftarrow|leftrightarrow|Rightarrow|Leftrightarrow|in|notin|subset|subseteq|supset|supseteq|cup|cap|setminus|forall|exists|mathbb|mathbf|mathcal|mathrm|text|binom|choose|ce)\b(?:\{[^{}\n]*\}){0,2}/g;
  while ((m = bareCmdRegex.exec(masked)) !== null) {
    addHit(
      'latex_command',
      m[0],
      m.index,
      m[0].startsWith('\\ce')
        ? 'Replace \\ce{...} with standard KaTeX subscripts/arrows inside $...$.'
        : 'Wrap bare LaTeX command in $...$ or <MATH>...</MATH>.'
    );
  }

  // 5. Differential / partial derivatives (dy/dx, d^2y/dx^2, ∂f/∂x)
  const diffRegex =
    /(?:∂(?:\^\d+)?[a-zA-Z0-9_]*\/∂[a-zA-Z0-9_^]+|\bd(?:\^\d+)?[a-zA-Z]\/d[a-zA-Z](?:\^\d+)?\b)/g;
  while ((m = diffRegex.exec(masked)) !== null) {
    addHit(
      'differential',
      m[0],
      m.index,
      'Format derivatives in KaTeX inside $...$ (e.g. $\\frac{dy}{dx}$ or $\\frac{\\partial f}{\\partial x}$).'
    );
  }

  // 6. Named math functions & single-letter function calls: f(x,y), f(x0,y0), sin(x), ln(x), f'(x)
  const fnCallRegex = /\b([a-zA-Z]+(?:'+|_\w+|\^\d+)?)\(([^()\n]{1,48})\)/g;
  while ((m = fnCallRegex.exec(masked)) !== null) {
    const fnBase = m[1].replace(/('+|[_\^].*)$/, '');
    const args = m[2];
    const isKnownOp = KNOWN_TRIG_OR_OP_FUNCTIONS.has(fnBase);
    const isSingleLetterFn = SINGLE_LETTER_FN_ALLOWLIST.has(fnBase);
    if ((isKnownOp || isSingleLetterFn) && isMathArgList(args)) {
      addHit(
        'function_or_tuple',
        m[0],
        m.index,
        `Wrap function notation \`${m[0]}\` inside $...$.`
      );
    }
  }

  // 7. Ordered pairs / coordinate tuples: (x,y), (x0,y0), and numeric coordinate points at (1,3), (0,0)
  const tupleRegex = /\(([a-zA-Z0-9_^{}'+\-]+\s*,\s*[a-zA-Z0-9_^{}'+\-]+(?:\s*,\s*[a-zA-Z0-9_^{}'+\-]+)*)\)/g;
  while ((m = tupleRegex.exec(masked)) !== null) {
    const inner = m[1];
    const parts = inner.split(',').map((p) => p.trim());
    const hasLetterMathToken = parts.some((p) =>
      /^[a-zA-Z](?:_[a-zA-Z0-9]+|_\{[^{}]+\}|\d|'+)?$/.test(p)
    );
    const isShortNumericTuple =
      parts.length >= 2 &&
      parts.length <= 3 &&
      parts.every((p) => /^-?\d{1,3}(?:\.\d+)?$/.test(p));
    const prefixCtx = rawText.slice(Math.max(0, m.index - 24), m.index);
    const hasCoordContext =
      isShortNumericTuple &&
      /(?:\b(?:at|near|point|points|from|to)\s*$|(?:=|≠|≤|≥|→|⇒|\\neq|\\to)\s*\$?\s*$)/i.test(
        prefixCtx
      );

    if ((hasLetterMathToken || hasCoordContext) && isMathArgList(inner)) {
      addHit(
        'function_or_tuple',
        m[0],
        m.index,
        `Wrap ordered tuple/point \`${m[0]}\` inside $...$.`
      );
    }
  }

  // 8. Braced/unbraced subscripts/superscripts & indexed coordinate variables (x_0, x_{n}, x^2, 10^{-3}, x0, y0)
  const subSupRegex =
    /(?<![a-zA-Z0-9_\\])(?:(?:[a-zA-Z]|\d+)(?:\^\{[^{}\n]+\}|\^[a-zA-Z0-9-]+)|[a-zA-Z](?:_\{[^{}\n]+\}|_[a-zA-Z0-9]+))(?![a-zA-Z0-9_])/g;
  while ((m = subSupRegex.exec(masked)) !== null) {
    addHit(
      'subscript_or_superscript',
      m[0],
      m.index,
      `Wrap exponent/subscript \`${m[0]}\` inside $...$.`
    );
  }

  const indexedCoordVarRegex = /(?<![a-zA-Z0-9_\\])[xyzuvw][0-9](?![a-zA-Z0-9_])/g;
  while ((m = indexedCoordVarRegex.exec(masked)) !== null) {
    addHit(
      'subscript_or_superscript',
      m[0],
      m.index,
      `Format indexed variable \`${m[0]}\` as subscript math inside $...$ (e.g. $${m[0][0]}_${m[0].slice(1)}$).`
    );
  }

  // 9. Standalone Unicode math symbols, Greek letters, blackboard bold, or angle degrees
  const unicodeMathRegex =
    /(?:[→←↔⇒⇐⇔↦≤≥≠≈≡≅∼∝±∓×÷⋅∗∘⊗⊕∂∇∆∑∏∫∬∭∮√∞∀∃∄∈∉⊂⊃⊆⊇∪∩∅∧∨¬αβγδεζηθικλμνξπρστυφχψωΓΔΘΛΞΠΣΦΨΩℝℕℤℚℂ]|(?<!\d)\d+(?:\.\d+)?\s*°(?:\s*[CFK])?)/g;
  while ((m = unicodeMathRegex.exec(masked)) !== null) {
    addHit(
      'unicode_math_symbol',
      m[0],
      m.index,
      `Replace Unicode math symbol \`${m[0]}\` with LaTeX inside $...$.`
    );
  }

  // 10. Stray unclosed single $ (not currency like $50)
  const strayDollarRegex = /(?<!\\)\$(?!\d[\d,.]*(?:\b|[^a-zA-Z\\]))/g;
  while ((m = strayDollarRegex.exec(masked)) !== null) {
    addHit(
      'unclosed_dollar',
      m[0],
      m.index,
      'Close or escape the stray `$` delimiter.'
    );
  }

  hits.sort((a, b) => a.index - b.index);
  return hits;
}

const UNICODE_TO_LATEX_MAP: Array<[RegExp, string]> = [
  [/→/g, '\\to '],
  [/←/g, '\\leftarrow '],
  [/↔/g, '\\leftrightarrow '],
  [/⇒/g, '\\implies '],
  [/⇐/g, '\\impliedby '],
  [/⇔/g, '\\iff '],
  [/↦/g, '\\mapsto '],
  [/≤/g, '\\leq '],
  [/≥/g, '\\geq '],
  [/≠/g, '\\neq '],
  [/≈/g, '\\approx '],
  [/≡/g, '\\equiv '],
  [/∝/g, '\\propto '],
  [/±/g, '\\pm '],
  [/∓/g, '\\mp '],
  [/×/g, '\\times '],
  [/÷/g, '\\div '],
  [/⋅/g, '\\cdot '],
  [/∞/g, '\\infty '],
  [/∂/g, '\\partial '],
  [/∇/g, '\\nabla '],
  [/∑/g, '\\sum '],
  [/∏/g, '\\prod '],
  [/∫/g, '\\int '],
  [/√/g, '\\sqrt'],
  [/∀/g, '\\forall '],
  [/∃/g, '\\exists '],
  [/∈/g, '\\in '],
  [/∉/g, '\\notin '],
  [/⊂/g, '\\subset '],
  [/⊆/g, '\\subseteq '],
  [/∪/g, '\\cup '],
  [/∩/g, '\\cap '],
  [/∅/g, '\\emptyset '],
  [/α/g, '\\alpha '],
  [/β/g, '\\beta '],
  [/γ/g, '\\gamma '],
  [/δ/g, '\\delta '],
  [/ε/g, '\\epsilon '],
  [/θ/g, '\\theta '],
  [/λ/g, '\\lambda '],
  [/μ/g, '\\mu '],
  [/π/g, '\\pi '],
  [/ρ/g, '\\rho '],
  [/σ/g, '\\sigma '],
  [/φ/g, '\\phi '],
  [/ω/g, '\\omega '],
  [/Δ/g, '\\Delta '],
  [/Θ/g, '\\Theta '],
  [/Λ/g, '\\Lambda '],
  [/Π/g, '\\Pi '],
  [/Σ/g, '\\Sigma '],
  [/Φ/g, '\\Phi '],
  [/Ω/g, '\\Omega '],
  [/ℝ/g, '\\mathbb{R}'],
  [/ℕ/g, '\\mathbb{N}'],
  [/ℤ/g, '\\mathbb{Z}'],
  [/ℚ/g, '\\mathbb{Q}'],
  [/ℂ/g, '\\mathbb{C}'],
  [/<=/g, '\\leq '],
  [/>=/g, '\\geq '],
  [/!=/g, '\\neq '],
  [/->/g, '\\to '],
  [/=>/g, '\\implies '],
];

/**
 * Converts unsupported mhchem `\ce{...}` formulas into standard KaTeX subscripts/arrows.
 */
export function convertMhchemBodyToKatex(body: string): string {
  let out = body.trim();
  out = out.replace(/<=>/g, ' \\rightleftharpoons ');
  out = out.replace(/->/g, ' \\to ');
  out = out.replace(/<-/g, ' \\leftarrow ');
  // Element symbols with optional numeric subscript (e.g. H2 -> \text{H}_{2}, SO4 -> \text{S}\text{O}_{4})
  out = out.replace(/([A-Z][a-z]?)(\d+)/g, (_, el, num) => `\\text{${el}}_{${num}}`);
  // Ion charges like ^{2+}, ^2+, ^-, ^+
  out = out.replace(/\^\{([^}]+)\}/g, '^{$1}');
  out = out.replace(/\^(\d*[+-])/g, '^{$1}');
  // Remaining bare uppercase chemical symbols
  out = out.replace(/(?<!\\text\{)(?<![a-zA-Z\\])([A-Z][a-z]?)(?![a-zA-Z}])/g, '\\text{$1}');
  return out.replace(/\s{2,}/g, ' ').trim();
}

export function replaceAllMhchemCommands(input: string): string {
  if (!input || !input.includes('\\ce')) return input;
  let result = '';
  let i = 0;
  while (i < input.length) {
    if (input.startsWith('\\ce', i)) {
      let j = i + 3;
      while (j < input.length && /\s/.test(input[j])) j++;
      if (input[j] === '{') {
        let depth = 0;
        let k = j;
        for (; k < input.length; k++) {
          if (input[k] === '{') depth++;
          else if (input[k] === '}') {
            depth--;
            if (depth === 0) break;
          }
        }
        if (depth === 0) {
          const inner = input.slice(j + 1, k);
          result += convertMhchemBodyToKatex(inner);
          i = k + 1;
          continue;
        }
      }
    }
    result += input[i];
    i++;
  }
  return result;
}

/**
 * Converts a detected plain-text mathematical expression into clean KaTeX LaTeX
 * (e.g. `lim_{(x,y)→(x0,y0)} f(x,y)` -> `\lim_{(x,y)\to(x_0,y_0)} f(x,y)`).
 */
export function normalizeDetectedMathSegment(segment: string): string {
  let out = replaceAllMhchemCommands(segment.trim());
  out = out.replace(/(?:√|\\sqrt)\s*\(([^()\n]+)\)/g, (_, body) => `\\sqrt{${body.trim()}}`);
  for (const [re, rep] of UNICODE_TO_LATEX_MAP) {
    out = out.replace(re, rep);
  }
  // Named operator commands missing backslash: lim_, sin(, cos(, ln(, log_, sup_, inf_
  out = out.replace(
    /(?<!\\)\b(lim|limsup|liminf|sup|inf|max|min|sin|cos|tan|cot|sec|csc|arcsin|arccos|arctan|sinh|cosh|tanh|ln|log|exp|det|dim|ker)(?=[_(\s^]|\b)/g,
    '\\$1'
  );
  // Differential fractions: dy/dx -> \frac{dy}{dx}, ∂f/∂x -> \frac{\partial f}{\partial x}
  out = out.replace(/\bd(\^\d+)?([a-zA-Z])\/d([a-zA-Z])(\^\d+)?\b/g, (_, p1, num, den, p2) => {
    return `\\frac{d${p1 || ''}${num}}{d${den}${p2 || ''}}`;
  });
  out = out.replace(/\\partial\s*(\^\d+)?\s*([a-zA-Z0-9_]*)\s*\/\s*\\partial\s*([a-zA-Z0-9_^]+)/g, (_, p1, num, den) => {
    return `\\frac{\\partial${p1 || ''} ${num.trim()}}{\\partial ${den.trim()}}`;
  });
  // Indexed coordinate variables like x0, y0, x1 -> x_0, y_0, x_1
  out = out.replace(/(?<![a-zA-Z0-9_\\])([a-z])([0-9])(?![0-9a-zA-Z])/g, '$1_$2');
  // Clean extra spaces and spaces before closing brackets/parens/commas
  out = out.replace(/\s{2,}/g, ' ').replace(/\s+([,)\]}])/g, '$1').trim();
  return out;
}

/**
 * Safely wraps detected bare mathematical expressions in `$ ... $` without ever
 * touching already-delimited `$...$`, `$$...$$`, `<MATH>...</MATH>`, URLs, or course codes.
 */
export function wrapUnwrappedMathExpressions(rawText: string): string {
  if (!rawText) return '';
  const safeMaskTokens: string[] = [];
  const holdSafe = (val: string) => {
    const idx = safeMaskTokens.length;
    safeMaskTokens.push(val);
    return `___CL_SAFE_${idx}___`;
  };

  // Inline $...$ tokens are held separately so fragmented expressions like
  // `lim_{(x,y)→(1,3)} ($x^2 + y^2$) = $1^2 + 3^2$ = 10` can coalesce cleanly.
  const inlineMathTokens: string[] = [];
  const holdInlineMath = (fullDollarExpr: string) => {
    const idx = inlineMathTokens.length;
    inlineMathTokens.push(fullDollarExpr);
    return `CLM${idx}Z`;
  };

  const restoreInlineMathInner = (segment: string) =>
    segment.replace(/CLM(\d+)Z/g, (_, idxStr) => {
      const orig = inlineMathTokens[parseInt(idxStr, 10)] ?? '';
      return orig.startsWith('$') && orig.endsWith('$') ? orig.slice(1, -1).trim() : orig;
    });

  let text = rawText;
  // Hold existing valid non-inline regions verbatim
  text = text.replace(/<MATH>[\s\S]*?<\/MATH>/gi, holdSafe);
  text = text.replace(/\$\$[\s\S]*?\$\$/g, holdSafe);
  text = text.replace(STANDALONE_CURRENCY_REGEX, holdSafe);
  text = text.replace(/(?<!\\)\$(?!\$)([^$\n]+?)(?<!\\)\$/g, (full, inner) => {
    const trimmed = String(inner || '').trim();
    if (/^\d+(?:\.\d{2})?\s+(?:and|or|plus|minus|to)\s+\d+(?:\.\d{2})?$/i.test(trimmed)) {
      return full;
    }
    return holdInlineMath(full);
  });
  text = text.replace(/```[\s\S]*?```/g, holdSafe);
  text = text.replace(/`[^`\n]+`/g, holdSafe);
  text = text.replace(/___COLEARN_[A-Z0-9_]+___/g, holdSafe);
  text = text.replace(/<(?:DIAGRAM|VIDEO)>[\s\S]*?<\/(?:DIAGRAM|VIDEO)>/gi, holdSafe);
  text = text.replace(/https?:\/\/[^\s)>"']+/gi, holdSafe);
  text = text.replace(/<\/?[A-Za-z][A-Za-z0-9_-]*(?:\s[^>]*)?>/g, holdSafe);
  text = text.replace(/\b[A-Z]{2,5}\s*-?\s*\d{3,4}[A-Z]?\b/g, holdSafe);

  const wrapMatch = (expr: string) => {
    const coalesced = restoreInlineMathInner(expr);
    const normalized = normalizeDetectedMathSegment(coalesced);
    if (!normalized) return expr;
    return holdInlineMath(`$${normalized}$`);
  };

  // Merge incomplete dangling relations inside inline $...$ (e.g. "$(x, y) \neq$ (1,3)" -> "$(x, y) \neq (1,3)$")
  text = text.replace(
    /CLM(\d+)Z\s*(\([^()\n]{1,48}\)|[a-zA-Z0-9_^{}'+\-\\]+(?:\([^()\n]{1,48}\))?)/g,
    (full, idxStr, rhs) => {
      if (rhs.includes('___CL_SAFE_')) return full;
      const orig = inlineMathTokens[parseInt(idxStr, 10)] || '';
      const inner = orig.startsWith('$') && orig.endsWith('$') ? orig.slice(1, -1).trim() : '';
      if (/(?:=|\\neq|\\leq|\\geq|\\to|\\approx|\\equiv|\\implies|\\iff|<|>)$/.test(inner)) {
        return wrapMatch(`${inner} ${rhs}`);
      }
      return full;
    }
  );

  // 0. Bare \ce{...} chemistry formulas outside $...$
  text = text.replace(/\\ce\s*\{[^{}\n]+\}/g, (m) => (m.includes('___CL_SAFE_') ? m : wrapMatch(m)));

  const braced = '\\{(?:[^{}\\n]|\\{[^{}\\n]*\\})+\\}';
  const proseStopWord =
    '(?:is|are|was|were|be|being|been|by|from|for|the|and|or|if|then|than|that|this|see|not|no|when|where|while|since|because|in|on|at|of|to|with|without|as|via|note|thus|hence|let|assuming|given)';
  const parenProseGuard = `(?!\\s*(?:${proseStopWord}\\b|[a-zA-Z]{2,}\\s+[a-zA-Z]{2,}))`;
  const parenGroup = `\\(${parenProseGuard}[^()\\n]{1,64}\\)`;
  const scriptSuffix = `(?:_${braced}|_[a-zA-Z0-9]+|\\^${braced}|\\^[a-zA-Z0-9-]+|'+)`;
  const numSingleLetter = `(?:\\d+(?:\\.\\d+)?)?(?![a-zA-Z]{2})[a-zA-Z]'*(?:${parenGroup})?${scriptSuffix}*`;
  const greekAtom = `\\\\(?:alpha|beta|gamma|delta|epsilon|varepsilon|zeta|eta|theta|vartheta|iota|kappa|lambda|mu|nu|xi|pi|rho|sigma|tau|phi|varphi|chi|psi|omega|Delta|Theta|Lambda|Pi|Sigma|Phi|Psi|Omega|infty|partial|nabla)${scriptSuffix}*`;
  const trigAtom = `(?:sin|cos|tan|cot|sec|csc|arcsin|arccos|arctan|sinh|cosh|tanh|ln|log|exp|det|dim|ker|Ker|Dom|Domain|Range|Codomain|Im|Re|sgn|rank|span|tr)(?:${scriptSuffix})*${parenGroup}`;
  const sqrtAtom = `(?:√|\\\\sqrt)(?:\\s*\\[[0-9a-zA-Z]+\\])?(?:\\s*${braced}|\\s*${parenGroup}|\\s*[a-zA-Z0-9])`;
  const intervalGroup = '(?:\\[\\s*-?(?:\\\\infty|∞|\\d+(?:\\.\\d+)?|[a-zA-Z])\\s*,\\s*-?(?:\\\\infty|∞|\\d+(?:\\.\\d+)?|[a-zA-Z])\\s*[\\]\\)]|\\(\\s*-?(?:\\\\infty|∞|\\d+(?:\\.\\d+)?|[a-zA-Z])\\s*,\\s*-?(?:\\\\infty|∞|\\d+(?:\\.\\d+)?|[a-zA-Z])\\s*\\])';
  const parenAtom = `(?:\\d*${parenGroup}${scriptSuffix}*|${intervalGroup})`;
  const numAtom = `\\d+(?:\\.\\d+)?${scriptSuffix}*`;
  const factorAtom = `(?:CLM\\d+Z|${sqrtAtom}|${greekAtom}|${trigAtom}|${parenAtom}|${numSingleLetter}|${numAtom})`;
  const noSpaceRightFactor = `(?:CLM\\d+Z|${sqrtAtom}|${parenAtom}|${greekAtom}|${trigAtom})`;
  const termPattern = `${factorAtom}(?:\\s*[/*]\\s*${factorAtom}|\\s*${noSpaceRightFactor}|\\s+${factorAtom})*`;
  const exprChain = `(?:${termPattern})(?:\\s*[+\\-*/^]\\s*${termPattern})*`;
  const relOp = '(?:=|≠|≤|≥|≈|≡|<=|>=|!=|→|⇒|⇔|->|=>|∈|∉|⊂|⊆|∪|∩)';
  const lhsDerivative = `(?:∂(?:\\^\\d+)?[a-zA-Z0-9_]*/∂[a-zA-Z0-9_^]+|\\bd(?:\\^\\d+)?[a-zA-Z]/d[a-zA-Z](?:\\^\\d+)?\\b)`;
  const limitHead = `\\b(?:lim|limsup|liminf|sup|inf|max|min)\\s*(?:_${braced}|_[a-zA-Z0-9]+)`;

  // 1a. Limit/sup/inf/max/min expressions including full RHS chains
  text = text.replace(
    new RegExp(
      `${limitHead}(?:\\s*${exprChain})?(?:\\s*${relOp}\\s*(?:${limitHead}\\s*)?${exprChain})*`,
      'g'
    ),
    (m) => (m.includes('___CL_SAFE_') ? m : wrapMatch(m))
  );

  // 1b. Full unwrapped equations/chains (coalescing adjacent CLM tokens into one unified expression)
  const eqLhs = `(?:CLM\\d+Z|${lhsDerivative}|${limitHead}|${parenAtom}|${trigAtom}|${numSingleLetter}|${numAtom})`;
  text = text.replace(
    new RegExp(
      `(?<![a-zA-Z0-9_])(?:${eqLhs})\\s*${relOp}\\s*(?:${limitHead}\\s*)?${exprChain}(?:\\s*${relOp}\\s*(?:${limitHead}\\s*)?${exprChain})*`,
      'g'
    ),
    (m) => (m.includes('___CL_SAFE_') ? m : wrapMatch(m))
  );

  // 2. Standalone differential fractions
  text = text.replace(
    /(?:∂(?:\^\d+)?[a-zA-Z0-9_]*\/∂[a-zA-Z0-9_^]+|\bd(?:\^\d+)?[a-zA-Z]\/d[a-zA-Z](?:\^\d+)?\b)/g,
    (m) => (m.includes('___CL_SAFE_') ? m : wrapMatch(m))
  );

  // 3. Function calls like f(x,y), f(x0,y0), sin(x), ln(x)
  text = text.replace(/\b([a-zA-Z]+(?:'+|_\w+|\^\d+)?)\(([^()\n]{1,48})\)/g, (full, fnRaw, args) => {
    if (full.includes('___CL_SAFE_') || full.includes('CLM')) return full;
    const fnBase = String(fnRaw).replace(/('+|[_\^].*)$/, '');
    if (
      (KNOWN_TRIG_OR_OP_FUNCTIONS.has(fnBase) || SINGLE_LETTER_FN_ALLOWLIST.has(fnBase)) &&
      isMathArgList(args)
    ) {
      return wrapMatch(full);
    }
    return full;
  });

  // 4. Coordinate tuples like (x0,y0), (x,y) and numeric points like "at (1,3)" or "(0,0)"
  text = text.replace(
    /\(([a-zA-Z0-9_^{}'+\-]+\s*,\s*[a-zA-Z0-9_^{}'+\-]+(?:\s*,\s*[a-zA-Z0-9_^{}'+\-]+)*)\)/g,
    (full, inner, offset, wholeStr) => {
      if (full.includes('___CL_SAFE_') || full.includes('CLM')) return full;
      const parts = String(inner).split(',').map((p) => p.trim());
      const hasLetterMathToken = parts.some((p) =>
        /^[a-zA-Z](?:_[a-zA-Z0-9]+|_\{[^{}]+\}|\d|'+)?$/.test(p)
      );
      const isShortNumericTuple =
        parts.length >= 2 &&
        parts.length <= 3 &&
        parts.every((p) => /^-?\d{1,3}(?:\.\d+)?$/.test(p));
      const prefixCtx = String(wholeStr).slice(Math.max(0, offset - 24), offset);
      const hasCoordContext =
        isShortNumericTuple &&
        /(?:\b(?:at|near|point|points|from|to)\s*$|(?:=|≠|≤|≥|→|⇒)\s*$)/i.test(prefixCtx);

      if ((hasLetterMathToken || hasCoordContext) && isMathArgList(inner)) {
        return wrapMatch(full);
      }
      return full;
    }
  );

  // 5. Bare subscripts/superscripts & indexed coordinates (x_0, x^2, (0)^2, x0, y0)
  text = text.replace(
    /(?<![a-zA-Z0-9_\\])(?:(?:[a-zA-Z]|\d+|\([^()\n]{1,36}\))(?:\^\{[^{}\n]+\}|\^[a-zA-Z0-9-]+)|[a-zA-Z](?:_\{[^{}\n]+\}|_[a-zA-Z0-9]+))(?![a-zA-Z0-9_])/g,
    (m) => (m.includes('___CL_SAFE_') || m.includes('CLM') ? m : wrapMatch(m))
  );
  text = text.replace(
    /(?<![a-zA-Z0-9_\\])[xyzuvw][0-9](?![a-zA-Z0-9_])/g,
    (m) => (m.includes('___CL_SAFE_') || m.includes('CLM') ? m : wrapMatch(m))
  );

  // 6. Standalone Unicode math symbols & angles
  text = text.replace(
    /(?:[→←↔⇒⇐⇔↦≤≥≠≈≡≅∼∝±∓×÷⋅∗∘⊗⊕∂∇∆∑∏∫∬∭∮√∞∀∃∄∈∉⊂⊃⊆⊇∪∩∅∧∨¬αβγδεζηθικλμνξπρστυφχψωΓΔΘΛΞΠΣΦΨΩℝℕℤℚℂ]|(?<!\d)\d+(?:\.\d+)?\s*°(?:\s*[CFK])?)/g,
    (m) => {
      if (m.includes('___CL_SAFE_') || m.includes('CLM')) return m;
      const degMatch = m.match(/^(\d+(?:\.\d+)?)\s*°\s*([CFK])?$/);
      if (degMatch) {
        return holdSafe(
          degMatch[2]
            ? `$${degMatch[1]}^\\circ\\text{${degMatch[2]}}$`
            : `$${degMatch[1]}^\\circ$`
        );
      }
      return wrapMatch(m);
    }
  );

  // Restore inline math tokens first, then safe tokens
  text = text.replace(/CLM(\d+)Z/g, (_, idx) => inlineMathTokens[parseInt(idx, 10)] ?? '');
  return text.replace(/___CL_SAFE_(\d+)___/g, (_, idx) => safeMaskTokens[parseInt(idx, 10)] ?? '');
}
