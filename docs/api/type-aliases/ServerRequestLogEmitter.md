[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / ServerRequestLogEmitter

# Type Alias: ServerRequestLogEmitter

> **ServerRequestLogEmitter** = `object`

What the OTLP request log listens to: an adapter's `request` and `response` events.

## Methods

### on()

#### Call Signature

> **on**(`event`, `listener`): `unknown`

##### Parameters

###### event

`"request"`

###### listener

(`payload`) => `void`

##### Returns

`unknown`

#### Call Signature

> **on**(`event`, `listener`): `unknown`

##### Parameters

###### event

`"response"`

###### listener

(`payload`) => `void`

##### Returns

`unknown`
