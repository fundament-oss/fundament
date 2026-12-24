import {
  ChangeDetectionStrategy,
  Component,
  CUSTOM_ELEMENTS_SCHEMA,
  inject,
  input,
} from '@angular/core';
import PermissionService from '../permission.service';
import PageNavService from '../page-nav.service';

import '@nldd/design-system/banner';
import '@nldd/design-system/button';
import '@nldd/design-system/spacer';

/**
 * Says why a page an organization viewer opens has no buttons to change
 * anything, and where to read what each role may do. Shows nothing for anyone
 * else, and nothing until the user's permissions are known: a request that
 * failed must not tell an admin they are a viewer.
 */
@Component({
  selector: 'app-view-only-note',
  schemas: [CUSTOM_ELEMENTS_SCHEMA],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (perm.isOrganizationViewer()) {
      <nldd-banner
        variant="accent"
        text="You're an organization viewer"
        [attr.supporting-text]="text()"
      >
        <nldd-button
          slot="actions"
          text="About roles"
          appearance="secondary"
          [attr.href]="pageNav.path('/members/permissions')"
          (click)="pageNav.navigate($event, '/members/permissions')"
        ></nldd-button>
      </nldd-banner>
      <nldd-spacer [attr.size]="spacing()"></nldd-spacer>
    }
  `,
})
export default class ViewOnlyNoteComponent {
  protected perm = inject(PermissionService);

  protected pageNav = inject(PageNavService);

  /** What the viewer can do on this page, and who makes changes. */
  readonly text = input.required<string>();

  /** The space below the note, before the page goes on. */
  readonly spacing = input('16');
}
