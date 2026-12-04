[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardInferenceKind

# Type Alias: DashboardInferenceKind

> **DashboardInferenceKind** = `"generate"` \| `"stream"` \| `"decide"` \| `"transcribe"` \| `"embed"`

NeuroLink Dashboard — wire types shared by the server routes under
`/api/auth/*` and `/api/dashboard/*` and the SvelteKit app in `dashboard/`.

This file is deliberately self-contained (no imports from other type files)
so the dashboard can type-import it directly as its single source of truth.
Every exported name carries the `Dashboard` prefix (CLAUDE.md rule 9).
