import { CUSTOM_ELEMENTS_SCHEMA, Component, inject, signal } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { NavigationEnd, NavigationError, Router, RouterOutlet } from '@angular/router';
import { filter, map, take } from 'rxjs/operators';

import { ConfigService } from './config.service';
import ThemeService from './theme.service';
import ToastComponent from './shared/toast';

@Component({
  selector: 'app-root',
  imports: [RouterOutlet, ToastComponent],
  templateUrl: './app.html',
  schemas: [CUSTOM_ELEMENTS_SCHEMA],
})
export default class App {
  protected readonly title = signal('fundament-dcim');

  private readonly theme = inject(ThemeService);

  /** The same site on the PoC; set only in a test environment, which the
   *  banner above the app then says this is. */
  protected readonly pocUrl = inject(ConfigService).getConfig().pocUrl ?? '';

  /** Whether the first page is there. Until then the guard is still asking for
   *  the session and the outlet is empty, so app.html says it is loading. */
  protected readonly started = toSignal(
    inject(Router).events.pipe(
      filter((event) => event instanceof NavigationEnd || event instanceof NavigationError),
      take(1),
      map(() => true),
    ),
    { initialValue: false },
  );

  constructor() {
    // Apply the saved/system theme before any route renders.
    this.theme.initializeTheme();
  }
}
