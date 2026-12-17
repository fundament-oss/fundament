import { CUSTOM_ELEMENTS_SCHEMA, Component, inject, signal } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { NavigationEnd, NavigationError, Router, RouterOutlet } from '@angular/router';
import { filter, map, takeWhile } from 'rxjs/operators';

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
   *  the session and the outlet is empty, so app.html says it is loading. When
   *  the first navigation fails instead (its code did not load, say), nothing
   *  will come, and app.html says that. */
  protected readonly phase = toSignal(
    inject(Router).events.pipe(
      filter((event) => event instanceof NavigationEnd || event instanceof NavigationError),
      // Typed as the whole union, 'loading' included: toSignal takes the type
      // of its values from the stream, and the start value has to fit it.
      map((event): 'loading' | 'ready' | 'failed' =>
        event instanceof NavigationEnd ? 'ready' : 'failed',
      ),
      takeWhile((phase) => phase !== 'ready', true),
    ),
    { initialValue: 'loading' },
  );

  protected readonly reload = () => window.location.reload();

  constructor() {
    // Apply the saved/system theme before any route renders.
    this.theme.initializeTheme();
  }
}
