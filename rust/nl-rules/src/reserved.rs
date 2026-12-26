//! TypeScript keeps its tables in plain objects, where a name such as
//! `constructor` finds a property of `Object.prototype`. Those names are
//! refused.

use crate::error::RulesError;

const OBJECT_PROPERTIES: &[&str] = &[
    "__proto__",
    "__defineGetter__",
    "__defineSetter__",
    "__lookupGetter__",
    "__lookupSetter__",
    "constructor",
    "hasOwnProperty",
    "isPrototypeOf",
    "propertyIsEnumerable",
    "toLocaleString",
    "toString",
    "valueOf",
];

/// Refuses a provider or model name that is such a property, in any case.
pub(crate) fn refuse(name: &str) -> Result<(), RulesError> {
    if OBJECT_PROPERTIES
        .iter()
        .any(|property| property.eq_ignore_ascii_case(name))
    {
        return Err(RulesError::Unsupported(format!(
            "the name {name}, a JavaScript object property"
        )));
    }
    Ok(())
}
