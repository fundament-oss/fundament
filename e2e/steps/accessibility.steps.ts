import { Then, type DataTable } from '@cucumber/cucumber';
import { ICustomWorld } from '../support/world.ts';
import {
  expectNoAccessibilityViolations,
  type KnownViolation,
} from '../support/accessibility.ts';

Then('the page meets WCAG 2.1 AA', async function (this: ICustomWorld) {
  await expectNoAccessibilityViolations(this.page!);
});

// The table lists the rules the page is known to break: | rule | problem |,
// with the axe-core rule id and what on the page breaks it.
Then(
  'the page meets WCAG 2.1 AA apart from these known violations:',
  async function (this: ICustomWorld, table: DataTable) {
    const known = table.hashes() as unknown as KnownViolation[];
    for (const k of known) {
      if (!k.rule || !k.problem) {
        throw new Error('each known violation needs a rule and a problem');
      }
    }
    const report = await expectNoAccessibilityViolations(this.page!, known);
    if (report) this.log(report);
  },
);
