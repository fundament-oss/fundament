import {
  ApplicationConfig,
  inject,
  provideAppInitializer,
  provideBrowserGlobalErrorListeners,
} from '@angular/core';
import { provideRouter, TitleStrategy } from '@angular/router';

import routes from './app.routes';
import { ConfigService } from './config.service';
import provideStaleChunkReload from './reload-on-stale-chunk';
import AppTitleStrategy from './shell/page-title';

const appConfig: ApplicationConfig = {
  providers: [
    provideBrowserGlobalErrorListeners(),
    provideRouter(routes),
    provideStaleChunkReload(),
    // The tab says where you are, specific first: see page-title.ts.
    { provide: TitleStrategy, useClass: AppTitleStrategy },
    // Only the config, which this site serves itself. Nothing renders until
    // this settles, so it must not wait for an API: the session is the guard's
    // to ask for, and the login page's.
    provideAppInitializer(() => inject(ConfigService).loadConfig()),
  ],
};
export default appConfig;
