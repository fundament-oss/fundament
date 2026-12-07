import { AxeBuilder } from '@axe-core/playwright';
import type { Page } from 'playwright';

// The axe-core rules for WCAG 2.2 level A and AA. EN 301 549 adopts WCAG 2.1
// for web content; 2.2 adds the target size rule on top of it.
export const WCAG_22_AA_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

// The console follows prefers-color-scheme until the user picks a theme, and
// its colors differ per theme, so every check runs in both.
const SCHEMES = ['light', 'dark'] as const;
type Scheme = (typeof SCHEMES)[number];

/** An element known to break a rule, and what is wrong with it. */
export interface KnownViolation {
  rule: string;
  element: string;
  problem: string;
}

interface AxeResult {
  id: string;
  impact?: string | null;
  help: string;
  helpUrl: string;
  nodes: { target: unknown[] }[];
}

/** One element breaking one rule, with the color schemes it does so in. */
interface Finding {
  rule: string;
  element: string;
  impact: string;
  help: string;
  helpUrl: string;
  schemes: Scheme[];
}

// axe names an element inside a shadow root as a list of selectors, one per
// shadow boundary.
function selector(target: unknown): string {
  return Array.isArray(target) ? target.map(selector).join(' >>> ') : String(target);
}

const key = (f: { rule: string; element: string }) => `${f.rule}\n${f.element}`;

function collect(into: Map<string, Finding>, results: AxeResult[], scheme: Scheme): void {
  for (const r of results) {
    for (const node of r.nodes) {
      const element = node.target.map(selector).join(' ');
      const finding: Finding = into.get(key({ rule: r.id, element })) ?? {
        rule: r.id,
        element,
        impact: r.impact ?? 'unknown impact',
        help: r.help,
        helpUrl: r.helpUrl,
        schemes: [],
      };
      finding.schemes.push(scheme);
      into.set(key(finding), finding);
    }
  }
}

function describe(findings: Finding[]): string {
  const rules = new Map<string, Finding[]>();
  for (const f of findings) {
    rules.set(f.rule, [...(rules.get(f.rule) ?? []), f]);
  }
  return [...rules.values()]
    .map((of) => {
      const elements = of.map((f) => `    - ${f.element} (${f.schemes.join(' and ')})`);
      const head = `  ${of[0].rule} (${of[0].impact}): ${of[0].help}`;
      return [head, `    ${of[0].helpUrl}`, ...elements].join('\n');
    })
    .join('\n');
}

// Runs in the page: resolves once the colors of all elements, shadow trees
// included, are the same in two looks 100 ms apart. A scheme change fades the
// colors over, and axe must read the final ones. A string, so that the test
// runner's transpiler leaves it as it is.
const COLORS_SETTLED = `(async () => {
  const look = () => {
    const colors = [];
    const walk = (root) => {
      for (const el of root.querySelectorAll('*')) {
        const style = getComputedStyle(el);
        colors.push(style.color, style.backgroundColor, style.borderColor, style.opacity);
        if (el.shadowRoot) walk(el.shadowRoot);
      }
    };
    walk(document);
    return colors.join('|');
  };
  let before = look();
  for (let i = 0; i < 50; i++) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    const now = look();
    if (now === before) return true;
    before = now;
  }
  return false;
})()`;

async function setColorScheme(page: Page, scheme: Scheme): Promise<void> {
  await page.emulateMedia({ colorScheme: scheme });
  if (!(await page.evaluate(COLORS_SETTLED))) {
    throw new Error(`the colors of the page keep changing after the switch to the ${scheme} scheme`);
  }
}

/**
 * Runs axe-core with the WCAG 2.2 A and AA rules on what the page shows now,
 * in the light and in the dark color scheme, and throws when:
 *
 * - an element breaks a rule and `known` does not list that rule for that
 *   element, so a second element breaking a listed rule fails too;
 * - `known` lists an element that no longer breaks its rule, so the list only
 *   shrinks.
 *
 * Returns what the report should show: the known violations that were found,
 * and the checks axe could not decide, as with the contrast of text over a
 * gradient. Those do not fail the check, because their selectors often carry
 * the text on the page (a count, a name) and so cannot be listed as known, but
 * a page with such checks has not been shown to conform on that point.
 */
export async function expectNoAccessibilityViolations(
  page: Page,
  known: KnownViolation[] = [],
): Promise<string> {
  const violations = new Map<string, Finding>();
  const undecided = new Map<string, Finding>();
  try {
    for (const scheme of SCHEMES) {
      await setColorScheme(page, scheme);
      const results = await new AxeBuilder({ page }).withTags(WCAG_22_AA_TAGS).analyze();
      collect(violations, results.violations as AxeResult[], scheme);
      collect(undecided, results.incomplete as AxeResult[], scheme);
    }
  } finally {
    await page.emulateMedia({ colorScheme: null });
  }

  const where = new URL(page.url()).pathname;
  const knownKeys = new Set(known.map(key));
  const problems: string[] = [];

  const unknown = [...violations.values()].filter((f) => !knownKeys.has(key(f)));
  if (unknown.length > 0) {
    problems.push(`${unknown.length} WCAG 2.2 AA violation(s) on ${where}:\n${describe(unknown)}`);
  }

  const fixed = known.filter((k) => !violations.has(key(k)));
  if (fixed.length > 0) {
    problems.push(
      `${where} no longer has these known violations, take them off the list of this scenario:\n` +
        fixed.map((k) => `  ${k.rule}: ${k.element}`).join('\n'),
    );
  }

  if (problems.length > 0) {
    throw new Error(problems.join('\n\n'));
  }

  const report: string[] = [];
  if (violations.size > 0) {
    report.push(`Known WCAG 2.2 AA violation(s) on ${where}:\n${describe([...violations.values()])}`);
  }
  if (undecided.size > 0) {
    report.push(
      `axe-core could not decide ${undecided.size} check(s) on ${where}, they need a look by hand:\n` +
        describe([...undecided.values()]),
    );
  }
  return report.join('\n\n');
}
