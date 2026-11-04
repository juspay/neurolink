[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / WebRobotsRules

# Type Alias: WebRobotsRules

> **WebRobotsRules** = `object`

A parsed robots.txt, reduced to what applies to the toolkit's user agent.

## Properties

### rules

> **rules**: [`WebRobotsRule`](WebRobotsRule.md)[]

---

### sitemaps

> **sitemaps**: `string`[]

---

### unreadable?

> `optional` **unreadable?**: `boolean`

The file answered 5xx or could not be fetched: everything is disallowed.
