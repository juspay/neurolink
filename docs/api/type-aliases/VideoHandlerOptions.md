[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / VideoHandlerOptions

# Type Alias: VideoHandlerOptions

> **VideoHandlerOptions** = [`VideoOutputOptions`](VideoOutputOptions.md) & `object`

What a `VideoHandler.generate()` call receives: the caller's `output.video`
options plus what the dispatcher adds for the handler alone.

## Type Declaration

### timeoutMs?

> `optional` **timeoutMs?**: `number`

Time budget in ms for a handler that polls. `generate()` derives it from
the request `timeout`, a little under it, so the handler's own timeout
error (which can name the provider-side job) reaches the caller first.
