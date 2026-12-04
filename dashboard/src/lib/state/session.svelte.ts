import type { DashboardSessionInfo } from "@nl-types";
import { ApiError, auth, onUnauthenticated } from "$lib/api";

type Status = "unknown" | "loading" | "signed-in" | "signed-out";

/** Who is signed in, and the budget the server reports for them. One instance for the app. */
class SessionStore {
  status = $state<Status>("unknown");
  info = $state<DashboardSessionInfo | null>(null);
  error = $state<string | null>(null);

  readonly user = $derived(this.info?.user ?? null);
  readonly budget = $derived(this.info?.budget ?? null);

  constructor() {
    onUnauthenticated(() => {
      this.info = null;
      this.status = "signed-out";
    });
  }

  async load(): Promise<void> {
    if (this.status === "loading") return;
    this.status = "loading";
    this.error = null;
    try {
      this.info = await auth.me();
      this.status = "signed-in";
    } catch (error) {
      this.info = null;
      if (error instanceof ApiError && error.unauthenticated) {
        this.status = "signed-out";
      } else {
        this.status = "signed-out";
        this.error = error instanceof Error ? error.message : "Could not reach the server";
      }
    }
  }

  /** Re-read the budget after a call that may have spent from it. */
  async refresh(): Promise<void> {
    if (this.status !== "signed-in") return;
    try {
      this.info = await auth.me();
    } catch {
      /* keep what we have; a 401 is handled by the listener */
    }
  }

  async signOut(): Promise<void> {
    try {
      await auth.logout();
    } finally {
      this.info = null;
      this.status = "signed-out";
    }
  }
}

export const session = new SessionStore();
