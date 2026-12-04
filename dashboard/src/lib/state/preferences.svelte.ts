/**
 * Per-browser preferences: theme and density. Persisted in localStorage under the keys app.html
 * reads before first paint, applied as `data-theme` / `data-density` on <html> (tokens.css reacts).
 */
export type ThemePreference = "light" | "dark" | "system";
export type Density = "comfortable" | "compact";

const THEME_KEY = "nl.theme";
const DENSITY_KEY = "nl.density";

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function write(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* private mode: the choice lasts for the session only */
  }
}

class PreferencesStore {
  theme = $state<ThemePreference>((read(THEME_KEY) as ThemePreference | null) ?? "system");
  density = $state<Density>(read(DENSITY_KEY) === "compact" ? "compact" : "comfortable");

  readonly resolvedTheme = $derived.by<"light" | "dark">(() => {
    if (this.theme !== "system") return this.theme;
    return typeof window !== "undefined" &&
      window.matchMedia("(prefers-color-scheme: dark)").matches
      ? "dark"
      : "light";
  });

  /** Developer mode = compact density + advanced controls shown. */
  readonly developerMode = $derived(this.density === "compact");

  setTheme(theme: ThemePreference): void {
    this.theme = theme;
    write(THEME_KEY, theme);
    this.apply();
  }

  setDeveloperMode(on: boolean): void {
    this.density = on ? "compact" : "comfortable";
    write(DENSITY_KEY, this.density);
    this.apply();
  }

  /** Keeps <html> in step with the store; also follows the OS when the preference is `system`. */
  apply(): void {
    if (typeof document === "undefined") return;
    document.documentElement.dataset.theme = this.resolvedTheme;
    if (this.density === "compact") {
      document.documentElement.dataset.density = "compact";
    } else {
      delete document.documentElement.dataset.density;
    }
  }

  watchSystemTheme(): () => void {
    if (typeof window === "undefined") return () => {};
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = () => this.theme === "system" && this.apply();
    media.addEventListener("change", onChange);
    return () => media.removeEventListener("change", onChange);
  }
}

export const preferences = new PreferencesStore();
