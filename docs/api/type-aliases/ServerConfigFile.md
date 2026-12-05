[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / ServerConfigFile

# Type Alias: ServerConfigFile

> **ServerConfigFile** = `object`

Server configuration file format

## Properties

### port?

> `optional` **port?**: `number`

---

### host?

> `optional` **host?**: `string`

---

### framework?

> `optional` **framework?**: [`ServerFramework`](ServerFramework.md)

---

### basePath?

> `optional` **basePath?**: `string`

---

### cors?

> `optional` **cors?**: `object`

#### enabled?

> `optional` **enabled?**: `boolean`

#### origins?

> `optional` **origins?**: `string`[]

#### methods?

> `optional` **methods?**: `string`[]

#### headers?

> `optional` **headers?**: `string`[]

#### credentials?

> `optional` **credentials?**: `boolean`

#### maxAge?

> `optional` **maxAge?**: `number`

---

### rateLimit?

> `optional` **rateLimit?**: `object`

#### enabled?

> `optional` **enabled?**: `boolean`

#### windowMs?

> `optional` **windowMs?**: `number`

#### maxRequests?

> `optional` **maxRequests?**: `number`

#### message?

> `optional` **message?**: `string`

#### skipPaths?

> `optional` **skipPaths?**: `string`[]

#### trustProxy?

> `optional` **trustProxy?**: `boolean`

Read the client from `X-Forwarded-For` behind a reverse proxy.

#### trustedProxies?

> `optional` **trustedProxies?**: `string`[]

Proxies whose hops are skipped from the right of `X-Forwarded-For`.

---

### bodyParser?

> `optional` **bodyParser?**: `object`

#### enabled?

> `optional` **enabled?**: `boolean`

#### maxSize?

> `optional` **maxSize?**: `string`

#### jsonLimit?

> `optional` **jsonLimit?**: `string`

#### urlEncoded?

> `optional` **urlEncoded?**: `boolean`

---

### logging?

> `optional` **logging?**: `object`

#### enabled?

> `optional` **enabled?**: `boolean`

#### level?

> `optional` **level?**: `"debug"` \| `"info"` \| `"warn"` \| `"error"`

#### includeBody?

> `optional` **includeBody?**: `boolean`

#### includeResponse?

> `optional` **includeResponse?**: `boolean`

---

### timeout?

> `optional` **timeout?**: `number`

---

### enableMetrics?

> `optional` **enableMetrics?**: `boolean`

---

### enableSwagger?

> `optional` **enableSwagger?**: `boolean`
