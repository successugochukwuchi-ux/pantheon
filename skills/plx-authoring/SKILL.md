---
name: plx-authoring
description: Official CoLearn PLX v4.0 authoring standard, accent shorthand rules, KaTeX math catalog, and CLI verification guide. Use when creating, auditing, or repairing CoLearn lecture notes, study materials, or CBT past question sheets.
---

# CoLearn PLX v4.0 Authoring & Mathematical Rendering Standard

PLX (**Pillara Extensible**) is CoLearn's structured tag-based format for lecture notes, study materials, and interactive CBT question sheets.

## 1. Root Structure & Indentation Rules
- Wrap the entire document inside a single `<PLX>...</PLX>` root container. Do **NOT** wrap output in Markdown code fences (```` ```plx ```` or ```` ``` ````).
- Never emit raw prose directly inside `<PLX>` outside a supported block tag — the runtime parser ignores unwrapped top-level text.
- Use **UPPERCASE** tag names (`<H1>`, `<H2>`, `<TEXT>`, `<MATH>`, `<LIST>`, `<ORDERED>`, `<TABLE>`, `<VIDEO>`, `<DIAGRAM>`, `<QUES>`). `AdminPanel.tsx` uses a case-sensitive uppercase regex.
- Indent top-level block tags by **2 spaces** and inner content by **4 spaces**.
- Keep all notes readable, clean, and human-friendly: **never** leave raw JSON strings, serialized block arrays (`[{"type":"text"...}]`), wrapper artifacts, or stray markup in student-facing note prose.

## 2. Supported PLX v4.0 Tags

| Tag | Purpose | Notes |
| --- | --- | --- |
| `<PLX>...</PLX>` | Root document container | Required once per document |
| `<H1>...</H1>` | Main title | Inline `$...$` supported |
| `<H2>...</H2>` | Section / sub-header | Inline `$...$` supported |
| `<TEXT>...</TEXT>` | Body paragraph | Supports `<B>`, `<I>`, `<U>`, `<A>`, and inline `$...$` |
| `<B>`, `<I>`, `<U>` | Block or inline emphasis | Always balance opening and closing tags |
| `<MATH>...</MATH>` | Display (block) equation | **NO `$` or `$$` inside `<MATH>`**. Write pure KaTeX directly |
| `<LIST>...</LIST>` | Bulleted list | Prefix every item with `- ` |
| `<ORDERED>...</ORDERED>` | Numbered list | Prefix every item with `1. `, `2. `, etc. |
| `<TABLE>...</TABLE>` | Structured table | **CSV-style** (comma-separated) or pipe-separated (`\|`). **Omit** Markdown divider rows like `\|---\|---\|`. Quote cells containing commas: `"John, Doe", 19` |
| `<VIDEO>...</VIDEO>` | Video embed URL | Single valid `https://...` URL |
| `<DIAGRAM>...</DIAGRAM>` | Diagram / Mermaid / ASCII spec | Kept verbatim |
| `<QUES ="1">...</QUES>` | Multiple-choice question | Note the mandatory space before `=` in attributes! |

### Interactive Question (`<QUES>`) Format
```xml
  <QUES ="1">
    A function $f(x,y)$ is continuous at $(x_0, y_0)$ if which condition holds?
    <COR ="$f(x_0, y_0) = \lim_{(x,y) \to (x_0, y_0)} f(x,y)$">
    <INC ="$f(x,y) = 0$ everywhere near $(x_0, y_0)$">
    <INC ="$\lim_{(x,y) \to (x_0, y_0)} f(x,y) = \infty$">
    <INC ="Only partial derivatives exist at $(x_0, y_0)$">
    <EXP ="Continuity at $(x_0, y_0)$ requires $f(x_0, y_0)$ to exist, the limit to exist, and both to be equal.">
  </QUES>
```
**Critical `<QUES>` Rules:**
- **Always leave a space before `=`** (`<QUES ="1">`, `<COR ="...">`, `<INC ="...">`, `<EXP ="...">`).
- **Never** use paired closing subtags like `</COR>`, `</INC>`, or `</EXP>`.
- **Never** put unescaped double quotes `"` inside `<COR ="...">`, `<INC ="...">`, or `<EXP ="...">` — use single quotes `'` instead.
- Inside `<QUES>` stem text, use `\lt` instead of raw `<` in inequalities (e.g. `$x \lt 5$`), because `AdminPanel.tsx` splits `<QUES>` body text at `<`.
- `<QUES>` is allowed in `'note'` and `'questions'` modes, but stripped in `'study-material'` mode.

---

## 3. Complete Catalog of Mathematical Expressions CoLearn Renders (CRITICAL)

CoLearn renders mathematics using **KaTeX** (`SafeMathRenderer` + `MathMarkdown` + `rehype-katex`).
KaTeX **ONLY** renders expressions wrapped in **`$ ... $`** (inline, single-line) or **`<MATH> ... </MATH>` / `$$ ... $$`** (display block).

**NEVER leave ANY expression from the 8 categories below unwrapped as plain text:**

### 1. Delimiters (Inline vs Display Block)
- **Inline:** Single `$ ... $` opened and closed on the **same line** (`(?<!\\)\$(?!\$)([^$\n]+?)(?<!\\)\$`). Multi-line `$...\n...$` breaks rendering!
- **Display:** `<MATH> ... </MATH>` (no `$` inside) or `$$ ... $$` for standalone formulas, multi-line environments (`cases`, `aligned`, `bmatrix`, `pmatrix`), or long equations.
- **Forbidden:** Never use `\(...\)` or `\[...\]`.
- *Wrong:* `\(E = mc^2\)` or `<MATH>$$x^2 + y^2 = r^2$$</MATH>`
- *Right:* `$E = mc^2$` and `<MATH>x^2 + y^2 = r^2</MATH>`

### 2. Functions, Variables, Coordinates & Tuples
Even when an expression has **NO backslash**, CoLearn expects math typography via `$ ... $`:
- Multi-variable and single-variable function calls: `$f(x,y)$`, `$f(x_0, y_0)$`, `$g(x,t)$`, `$f'(x)$`, `$h''(t)$`, `$P(A \mid B)$`
- Coordinate tuples, points, and closed/open math intervals: `$(x, y)$`, `$(x_0, y_0)$`, `$(x_1, y_1, z_1)$`, `$[a, b]$`
- Indexed coordinate variables: convert plain `x0`, `y0`, `x1`, `y1`, `z0` to subscripted `$x_0$`, `$y_0$`, `$x_1$`, `$y_1$`, `$z_0$`.
- *Wrong:* `A function f(x,y) is continuous at (x0,y0) if f(x0,y0) exists.`
- *Right:* `A function $f(x,y)$ is continuous at $(x_0, y_0)$ if $f(x_0, y_0)$ exists.`

### 3. Limits, Derivatives, Integrals, Sums & Products
- Convert bare operators and Unicode arrows/differentials into proper KaTeX inside `$...$` or `<MATH>`:
  - Limits: `$\lim_{(x,y) \to (x_0, y_0)} f(x,y)$`, `$\limsup_{n \to \infty} a_n$`
  - Ordinary & partial derivatives: `$\frac{dy}{dx}$`, `$\frac{d^2y}{dx^2}$`, `$\frac{\partial f}{\partial x}$`, `$\frac{\partial^2 u}{\partial x\,\partial y}$`
  - Integrals, sums, products: `$\int_a^b f(x)\,dx$`, `$\iint_D f(x,y)\,dA$`, `$\sum_{i=1}^{n} i$`, `$\prod_{k=1}^{n} k$`
- *Wrong:* `lim_{(x,y)→(x0,y0)} f(x,y)` or `∂f/∂x`
- *Right:* `$\lim_{(x,y) \to (x_0, y_0)} f(x,y)$` and `$\frac{\partial f}{\partial x}$`

### 4. Fractions, Radicals, Exponents & Subscripts
- Standard macros inside `$...$` / `<MATH>`: `\frac{a}{b}`, `\dfrac{a}{b}`, `\sqrt{x}`, `\sqrt[n]{x}`, `a^{b}`, `x_{i}`
- Multi-character exponents/subscripts MUST use `{...}`: `$10^{-6}$`, `$e^{-kt}$`, `$a_{n+1}$`.
- Group double scripts: `${x^2}^3$` or `$x^{2^3}$` (not `x^2^3`).
- Escape literal percent signs inside math as `\%` (otherwise `%` comments out the rest of the formula).
- *Wrong:* `frac 1/2`, `sqrt{b^2-4ac}`, `10^-6`, `a_n`
- *Right:* `$\frac{1}{2}$`, `$\sqrt{b^2 - 4ac}$`, `$10^{-6}$`, `$a_n$`

### 5. Trigonometric, Hyperbolic, Logarithmic & Algebraic Functions
- Always wrap named functions + their arguments inside `$...$`:
  `\sin`, `\cos`, `\tan`, `\cot`, `\sec`, `\csc`, `\arcsin`, `\arccos`, `\arctan`, `\sinh`, `\cosh`, `\tanh`, `\ln`, `\log`, `\exp`, `\det`, `\dim`, `\ker`, `\gcd`, `\sup`, `\inf`
- *Wrong:* `cos^2 x + sin^2 x = 1` or `ln(x) + log_2(n)`
- *Right:* `$\cos^2 x + \sin^2 x = 1$` and `$\ln(x) + \log_2(n)$`

### 6. Equations, Inequalities, Logic & Set Theory
- Wrap the ENTIRE equation/inequality/logical statement in a single `$...$` (do not split around `=` with raw text unless intentional):
- Operators: `=`, `\neq`, `\leq`, `\geq`, `\approx`, `\equiv`, `\propto`, `\in`, `\notin`, `\subset`, `\subseteq`, `\cup`, `\cap`, `\setminus`, `\forall`, `\exists`, `\implies`, `\iff`, `\mathbb{R}`, `\mathbb{N}`, `\mathbb{Z}`, `\mathbb{Q}`, `\mathbb{C}`
- **Never** leave raw Unicode math symbols unwrapped in prose (`→, ⇒, ⇔, ≤, ≥, ≠, ≈, ∈, ∉, ⊂, ⊆, ∪, ∩, ∀, ∃, ∞, ±, ×, ÷, ℝ, ℕ, ℤ, ℚ, ℂ`).
- *Wrong:* `3. f(x0,y0) = lim_{(x,y)→(x0,y0)} f(x,y).` or `∀ x ∈ ℝ, x² ≥ 0`
- *Right:* `3. $f(x_0, y_0) = \lim_{(x,y) \to (x_0, y_0)} f(x,y)$.` and `$\forall x \in \mathbb{R},\; x^2 \geq 0$`

### 7. Greek Letters, Vectors, Matrices, Norms & Piecewise Cases
- Greek letters: `$\alpha$`, `$\beta$`, `$\gamma$`, `$\delta$`, `$\epsilon$`, `$\theta$`, `$\lambda$`, `$\mu$`, `$\pi$`, `$\sigma$`, `$\phi$`, `$\omega$`, `$\Delta$`, `$\Sigma$`, `$\Omega$`
- Vectors & matrices: `$\vec{v}$`, `$\hat{i}$`, `$\nabla f$`, `$\|A\|$`, `<MATH>A = \begin{bmatrix} a & b \\ c & d \end{bmatrix}</MATH>`
- Multi-line environments (`cases`, `aligned`, `bmatrix`, `pmatrix`, `vmatrix`, `matrix`, `array`) MUST be inside `<MATH>...</MATH>` or `$$...$$`, and put a space/newline after row breaks `\\` so `\\c` is never misread as an escaped command.

### 8. Chemistry Formulas, Reaction Arrows, Ions & Degrees/Units (NO `\ce{}`)
- **CRITICAL:** CoLearn KaTeX does **NOT** load `mhchem` — `\ce{...}` fails to render!
- Always write chemical formulas, ions, reaction arrows, enthalpies, and temperatures using standard KaTeX math/text inside `$...$` or `<MATH>`:
- *Wrong:* `\ce{2H2 + O2 -> 2H2O}`, `H2SO4`, `Ca^2+`, `25°C`
- *Right:* `$2\text{H}_2 + \text{O}_2 \to 2\text{H}_2\text{O}$`, `$\text{H}_2\text{SO}_4$`, `$\text{Ca}^{2+}$`, `$25^\circ\text{C}$`

---

## 4. Language Accents & `<A>...</A>` Shorthand Compliance
When writing Nigerian/African or European diacritics (Igbo, Yoruba, French, Spanish), either use native Unicode characters OR wrap ASCII shorthands inside `<A>...</A>`:
- Subdots: `o.` -> `ọ`, `u.` -> `ụ`, `i.` -> `ị`, `e.` -> `ẹ`, `s.` -> `ṣ`, `n.` -> `ṅ`
- Combined subdot + tone: `o.'` -> `ọ́`, `o.\`` -> `ọ̀`, `o.-` -> `ọ̄` (and same for `e, i, u, O, E, I, U`)
- Acute / Grave / Macron: `a'` -> `á`, ``a` `` -> `à`, `a-` -> `ā` (for `a, e, i, o, u, m, n`)
- European: `c,` -> `ç`, `e^` -> `ê`, `e:` -> `ë`, `n~` -> `ñ`
- Note: Shorthands are ONLY compiled inside `<A>...</A>` tags; outside `<A>`, use native Unicode diacritics.

---

## 5. CLI Verification Before Staging / Uploading
Run the offline verifier bundled with this skill before calling `propose_note_create` / `propose_note_fix` or uploading to NoteBuilder:
```bash
node skills/plx-authoring/scripts/verify-plx.cjs path/to/note.plx --mode=study-material
```
Zero errors AND zero unwrapped-math warnings must pass before publishing!
