[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardMediaRequest

# Type Alias: DashboardMediaRequest

> **DashboardMediaRequest** = \{ `mode`: `"image"`; `prompt`: `string`; `options`: [`DashboardMediaImageOptions`](DashboardMediaImageOptions.md); \} \| \{ `mode`: `"video"`; `prompt`: `string`; `options`: [`DashboardMediaVideoOptions`](DashboardMediaVideoOptions.md); \} \| \{ `mode`: `"music"`; `prompt`: `string`; `options`: [`DashboardMediaMusicOptions`](DashboardMediaMusicOptions.md); \} \| \{ `mode`: `"avatar"`; `prompt`: `string`; `options`: [`DashboardMediaAvatarOptions`](DashboardMediaAvatarOptions.md); \} \| \{ `mode`: `"ppt"`; `prompt`: `string`; `options`: [`DashboardMediaPptOptions`](DashboardMediaPptOptions.md); \}

`POST /api/dashboard/media/:mode` body — the prompt (narration text for avatar) and the mode's options.
