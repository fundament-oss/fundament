import { Then, type DataTable } from '@cucumber/cucumber';
import { ICustomWorld } from '../support/world.ts';
import {
  expectNoAccessibilityViolations,
  type KnownViolation,
} from '../support/accessibility.ts';

Then('the page meets WCAG 2.2 AA', async function (this: ICustomWorld) {
  const report = await expectNoAccessibilityViolations(this.page!);
  if (report) this.log(report);
});

// The table lists the elements known to break a rule: | rule | element | problem |,
// with the axe-core rule id, the selector axe-core reports for the element and
// what is wrong with it.
Then(
  'the page meets WCAG 2.2 AA apart from these known violations:',
  async function (this: ICustomWorld, table: DataTable) {
    const known = table.hashes() as unknown as KnownViolation[];
    for (const k of known) {
      if (!k.rule || !k.element || !k.problem) {
        throw new Error('each known violation needs a rule, an element and a problem');
      }
    }
    const report = await expectNoAccessibilityViolations(this.page!, known);
    if (report) this.log(report);
  },
);
