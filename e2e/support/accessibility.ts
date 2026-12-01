import { AxeBuilder } from '@axe-core/playwright';
import type { Page } from 'playwright';

// The axe-core rules for WCAG 2.1 level A and AA, which EN 301 549 adopts for
// web content.
export const WCAG_21_AA_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'];

/** A rule a page is known to break, and what on the page breaks it. */
export interface KnownViolation {
  rule: string;
  problem: string;
}

interface Violation {
  id: string;
  impact?: string | null;
  help: string;
  helpUrl: string;
  nodes: { target: unknown[] }[];
}

// axe names an element inside a shadow root as a list of selectors, one per
// shadow boundary.
function selector(target: unknown): string {
  return Array.isArray(target) ? target.map(selector).join(' >>> ') : String(target);
}

function describe(violations: Violation[]): string {
  return violations
    .map((v) => {
      const nodes = v.nodes.map((n) => `    - ${n.target.map(selector).join(', ')}`);
      return [`  ${v.id} (${v.impact ?? 'unknown impact'}): ${v.help}`, `    ${v.helpUrl}`, ...nodes].join('\n');
    })
    .join('\n');
}

/**
 * Runs axe-core with the WCAG 2.1 A and AA rules on what the page shows now,
 * and throws on any violation of a rule that is not in `known`, naming the
 * rule, its impact and the elements that break it. A rule in `known` that the
 * page no longer breaks throws too, so the list only shrinks. Returns the
 * known violations that were found, for the report.
 */
export async function expectNoAccessibilityViolations(
  page: Page,
  known: KnownViolation[] = [],
): Promise<string> {
  const results = await new AxeBuilder({ page }).withTags(WCAG_21_AA_TAGS).analyze();
  const violations = results.violations as Violation[];
  const knownRules = new Set(known.map((k) => k.rule));
  const where = new URL(page.url()).pathname;

  const unknown = violations.filter((v) => !knownRules.has(v.id));
  if (unknown.length > 0) {
    throw new Error(`${unknown.length} WCAG 2.1 AA violation(s) on ${where}:\n${describe(unknown)}`);
  }

  const found = new Set(violations.map((v) => v.id));
  const fixed = known.filter((k) => !found.has(k.rule));
  if (fixed.length > 0) {
    throw new Error(
      `${where} no longer breaks ${fixed.map((k) => k.rule).join(', ')}: ` +
        'take it off the known violations of this scenario',
    );
  }

  const seen = violations.filter((v) => knownRules.has(v.id));
  return seen.length > 0 ? `Known WCAG 2.1 AA violation(s) on ${where}:\n${describe(seen)}` : '';
}
