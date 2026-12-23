[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / UrlAuthorityScan

# Type Alias: UrlAuthorityScan

> **UrlAuthorityScan** = `object`

What has been read of one URL's authority, so that nothing is read twice.

## Properties

### from

> **from**: `number`

---

### opened

> **opened**: `string` \| `undefined`

The character that closes what opened before the URL.

---

### lastAt

> **lastAt**: `number`

---

### password

> **password**: `boolean`

---

### ipv6End

> **ipv6End**: `number`

Where the brackets of an IPv6 host end.

---

### portEnd

> **portEnd**: `number`

Where a port written after the name ends.

---

### delimited

> **delimited**: `boolean`

---

### stop

> **stop**: `number`

The next `@`, `/`, `?`, `#` or space, and the last separator before it.

---

### lastBreak

> **lastBreak**: `number`
