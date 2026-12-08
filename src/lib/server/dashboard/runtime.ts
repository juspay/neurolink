/**
 * Build everything the dashboard's middleware and routes share, once per
 * server: the store, the session service, the OIDC client, the budget and the
 * credentials resolver. The CLI calls this after `resolveDashboardConfig()`
 * returned no errors, hands the runtime to `createDashboardAuthMiddleware()`
 * and to `registerAllRoutes({ dashboard })`, and calls `close()` on shutdown.
 */

import type {
  DashboardConfig,
  ServerDashboardRuntime,
} from "../../types/index.js";
import { DashboardAppAuthService } from "./appAuth.js";
import { DashboardBudget } from "./budget.js";
import { DashboardCredentialsResolver } from "./credentialsResolver.js";
import { DashboardOidcClient } from "./googleOidc.js";
import { SttLanguagePreferenceService } from "./languagePreferences.js";
import { DashboardMonitor } from "./monitor.js";
import { DashboardServerSettingsService } from "./serverSettings.js";
import { DashboardSessionService } from "./sessionCookie.js";
import { openDashboardStore } from "./store/dashboardStore.js";

export async function createDashboardRuntime(
  config: DashboardConfig,
  options: { fetch?: typeof fetch } = {},
): Promise<ServerDashboardRuntime> {
  const store = await openDashboardStore(config.dbDir, config.secret);
  const sessions = new DashboardSessionService(config);
  const oidc = new DashboardOidcClient(
    config,
    sessions.signingKey,
    options.fetch,
  );
  const budget = new DashboardBudget(store, config.dailyBudgetUsd);
  // Operators' overrides go onto process.env before anything else reads it:
  // the routes, the STT handlers and the transcription socket are built after
  // the runtime.
  const serverSettings = new DashboardServerSettingsService(store, budget);
  await serverSettings.load();
  const credentials = new DashboardCredentialsResolver(store);
  const appAuth = new DashboardAppAuthService(config, store, (email) =>
    sessions.isOperator(email),
  );
  await appAuth.housekeeping();
  const monitor = new DashboardMonitor(config, store, {
    ...(options.fetch ? { fetch: options.fetch } : {}),
  });
  return {
    config,
    store,
    sessions,
    oidc,
    budget,
    credentials,
    appAuth,
    serverSettings,
    monitor,
    languages: new SttLanguagePreferenceService(store.languageStats),
    close: () => store.close(),
  };
}
