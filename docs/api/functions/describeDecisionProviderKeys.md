[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / describeDecisionProviderKeys

# Function: describeDecisionProviderKeys()

> **describeDecisionProviderKeys**(): `string`

The variables that would configure each decision provider, one clause per
provider in precedence order, e.g. "TYPESAFE_API_KEY or AI_GATEWAY_API_KEY
for typesafe, or LAYA_API_KEY and LAYA_BASE_URL for laya". Derived from
DECISION_PROVIDERS so a new decision provider appears in every "nothing is
configured" message without anyone editing one.

## Returns

`string`
