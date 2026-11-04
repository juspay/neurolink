/**
 * Functions evaluated inside the page (`page.evaluate(fn, arg)`). Each is
 * serialised, so it must be self-contained: no imports, no closures over
 * module scope.
 */

import type {
  BrowserElementStyles,
  BrowserPageSnapshot,
  BrowserSnapshotRoleTables,
  BrowserSnapshotScriptArg,
  BrowserPageStyleReport,
  BrowserStyleScriptArg,
} from "../types/index.js";

/** Attribute that carries snapshot refs; `browserClick` targets it. */
export const REF_ATTRIBUTE = "data-nl-ref";

/** Role tables the snapshot script reads; passed in so the script stays small. */
export const SNAPSHOT_ROLE_TABLES: BrowserSnapshotRoleTables = {
  skipTags: ["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "HEAD", "META", "LINK"],
  interactiveRoles: [
    "button",
    "link",
    "textbox",
    "searchbox",
    "checkbox",
    "radio",
    "combobox",
    "listbox",
    "option",
    "menuitem",
    "menuitemcheckbox",
    "menuitemradio",
    "tab",
    "switch",
    "slider",
    "spinbutton",
    "treeitem",
  ],
  leafRoles: [
    "button",
    "link",
    "textbox",
    "searchbox",
    "checkbox",
    "radio",
    "combobox",
    "option",
    "menuitem",
    "tab",
    "switch",
    "slider",
    "spinbutton",
    "heading",
    "img",
  ],
  structuralRoles: [
    "navigation",
    "main",
    "banner",
    "contentinfo",
    "complementary",
    "form",
    "search",
    "region",
    "dialog",
    "list",
    "listitem",
    "table",
    "row",
    "cell",
    "columnheader",
    "tablist",
    "menu",
    "menubar",
    "tree",
    "listbox",
    "group",
    "article",
  ],
  tagRoles: {
    button: "button",
    summary: "button",
    option: "option",
    textarea: "textbox",
    img: "img",
    nav: "navigation",
    main: "main",
    header: "banner",
    footer: "contentinfo",
    aside: "complementary",
    form: "form",
    dialog: "dialog",
    ul: "list",
    ol: "list",
    li: "listitem",
    table: "table",
    tr: "row",
    td: "cell",
    th: "columnheader",
    article: "article",
    h1: "heading",
    h2: "heading",
    h3: "heading",
    h4: "heading",
    h5: "heading",
    h6: "heading",
  },
  inputRoles: {
    hidden: "",
    button: "button",
    submit: "button",
    reset: "button",
    image: "button",
    checkbox: "checkbox",
    radio: "radio",
    range: "slider",
    number: "spinbutton",
    search: "searchbox",
  },
};

/**
 * Build an ARIA-style outline of the visible page. Interactive elements get a
 * `[ref=eN]` tag and the matching attribute, so a later click or type can
 * target `[data-nl-ref="eN"]`. Refs are reassigned on every snapshot.
 */
export function snapshotInPage(
  arg: BrowserSnapshotScriptArg,
): BrowserPageSnapshot {
  const attr = arg.attr;
  for (const old of Array.from(document.querySelectorAll(`[${attr}]`))) {
    old.removeAttribute(attr);
  }
  const lines: string[] = [];
  let length = 0;
  let truncated = false;
  let refCount = 0;

  const SKIP_TAGS = new Set(arg.tables.skipTags);
  const INTERACTIVE_ROLES = new Set(arg.tables.interactiveRoles);
  const LEAF_ROLES = new Set(arg.tables.leafRoles);
  const STRUCTURAL_ROLES = new Set(arg.tables.structuralRoles);

  const clean = (value: string | null | undefined, max = 120): string => {
    const text = (value ?? "").replace(/\s+/g, " ").trim();
    return text.length > max ? `${text.slice(0, max - 1)}…` : text;
  };

  const implicitRole = (el: Element): string => {
    const tag = el.tagName.toLowerCase();
    if (tag === "a") {
      return el.hasAttribute("href") ? "link" : "";
    }
    if (tag === "select") {
      return (el as HTMLSelectElement).multiple ? "listbox" : "combobox";
    }
    if (tag === "input") {
      const type = ((el as HTMLInputElement).type || "text").toLowerCase();
      return arg.tables.inputRoles[type] ?? "textbox";
    }
    return arg.tables.tagRoles[tag] ?? "";
  };

  const accessibleName = (el: Element, role: string): string => {
    const label = el.getAttribute("aria-label");
    if (label && label.trim()) {
      return clean(label);
    }
    const labelledBy = el.getAttribute("aria-labelledby");
    if (labelledBy) {
      const text = labelledBy
        .split(/\s+/)
        .map((id) => document.getElementById(id)?.textContent ?? "")
        .join(" ");
      if (text.trim()) {
        return clean(text);
      }
    }
    const tag = el.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
      const id = el.getAttribute("id");
      if (id) {
        const forLabel = document.querySelector(
          `label[for="${CSS.escape(id)}"]`,
        );
        if (forLabel?.textContent?.trim()) {
          return clean(forLabel.textContent);
        }
      }
      const wrapping = el.closest("label");
      if (wrapping?.textContent?.trim()) {
        return clean(wrapping.textContent);
      }
      const input = el as HTMLInputElement;
      if (role === "button" && input.value) {
        return clean(input.value);
      }
      const placeholder = el.getAttribute("placeholder");
      if (placeholder) {
        return clean(placeholder);
      }
    }
    if (tag === "IMG") {
      return clean(el.getAttribute("alt") ?? el.getAttribute("title"));
    }
    if (LEAF_ROLES.has(role)) {
      const text = clean((el as HTMLElement).innerText ?? el.textContent);
      if (text) {
        return text;
      }
    }
    return clean(el.getAttribute("title"));
  };

  const isHidden = (el: Element): boolean => {
    if (
      el.hasAttribute("hidden") ||
      el.getAttribute("aria-hidden") === "true"
    ) {
      return true;
    }
    const style = window.getComputedStyle(el);
    return style.display === "none" || style.visibility === "hidden";
  };

  const isInteractive = (el: Element, role: string): boolean => {
    if (INTERACTIVE_ROLES.has(role)) {
      return true;
    }
    if ((el as HTMLElement).isContentEditable) {
      return true;
    }
    if (el.hasAttribute("onclick")) {
      return true;
    }
    const tabindex = el.getAttribute("tabindex");
    return tabindex !== null && Number(tabindex) >= 0;
  };

  const push = (depth: number, line: string): boolean => {
    if (truncated) {
      return false;
    }
    const full = `${"  ".repeat(depth)}- ${line}`;
    if (length + full.length + 1 > arg.maxChars) {
      truncated = true;
      return false;
    }
    lines.push(full);
    length += full.length + 1;
    return true;
  };

  const walk = (node: Element, depth: number): void => {
    if (truncated) {
      return;
    }
    for (const child of Array.from(node.childNodes)) {
      if (truncated) {
        return;
      }
      if (child.nodeType === Node.TEXT_NODE) {
        const text = clean(child.textContent, 200);
        if (text) {
          push(depth, `text: ${JSON.stringify(text)}`);
        }
        continue;
      }
      if (child.nodeType !== Node.ELEMENT_NODE) {
        continue;
      }
      const el = child as Element;
      if (SKIP_TAGS.has(el.tagName) || isHidden(el)) {
        continue;
      }
      const role = (el.getAttribute("role") ?? "").trim() || implicitRole(el);
      const interactive = isInteractive(el, role);
      if (!role && !interactive) {
        walk(el, depth);
        continue;
      }
      const name = accessibleName(el, role);
      let line = role || "generic";
      if (name) {
        line += ` ${JSON.stringify(name)}`;
      }
      if (role === "heading") {
        const level =
          Number(el.getAttribute("aria-level")) ||
          Number(el.tagName.slice(1)) ||
          2;
        line += ` [level=${level}]`;
      }
      if (role === "checkbox" || role === "radio" || role === "switch") {
        const checked =
          (el as HTMLInputElement).checked ||
          el.getAttribute("aria-checked") === "true";
        if (checked) {
          line += " [checked]";
        }
      }
      if (
        (role === "textbox" || role === "searchbox" || role === "combobox") &&
        "value" in el
      ) {
        const field = el as HTMLInputElement;
        const raw = String(field.value ?? "");
        // Secrets are reported as present, never echoed: password fields and
        // anything the page marks as a credential or payment-card field.
        const hint = (el.getAttribute("autocomplete") ?? "").toLowerCase();
        const secret =
          (field.type ?? "").toLowerCase() === "password" ||
          /(^|\s)(cc-[a-z-]+|current-password|new-password|one-time-code)(\s|$)/.test(
            hint,
          );
        if (secret) {
          if (raw) {
            line += " [value hidden]";
          }
        } else {
          const value = clean(raw, 80);
          if (value) {
            line += ` [value=${JSON.stringify(value)}]`;
          }
        }
      }
      if (
        el.hasAttribute("disabled") ||
        el.getAttribute("aria-disabled") === "true"
      ) {
        line += " [disabled]";
      }
      if (interactive) {
        refCount += 1;
        const ref = `e${refCount}`;
        el.setAttribute(attr, ref);
        line += ` [ref=${ref}]`;
      }
      if (role === "link") {
        const href = el.getAttribute("href");
        if (href && !/^\s*(?:javascript|data|vbscript):/i.test(href)) {
          line += ` -> ${clean(href, 100)}`;
        }
      }
      if (!push(depth, line)) {
        return;
      }
      if (
        !LEAF_ROLES.has(role) &&
        (STRUCTURAL_ROLES.has(role) || !interactive)
      ) {
        walk(el, depth + 1);
      }
    }
  };

  if (document.body) {
    walk(document.body, 0);
  }
  return {
    text: lines.join("\n"),
    refs: refCount,
    truncated,
  };
}

/**
 * Computed styles for the given selectors, plus the stylesheet facts that
 * explain them: `:root` custom properties and `@font-face` families.
 */
export function inspectStylesInPage(
  arg: BrowserStyleScriptArg,
): BrowserPageStyleReport {
  const elements: BrowserElementStyles[] = [];
  for (const selector of arg.selectors) {
    let matches: Element[];
    try {
      matches = Array.from(document.querySelectorAll(selector));
    } catch {
      elements.push({ selector, matched: 0 });
      continue;
    }
    const first = matches[0];
    if (!first) {
      elements.push({ selector, matched: 0 });
      continue;
    }
    const computed = window.getComputedStyle(first);
    const styles: Record<string, string> = {};
    for (const prop of arg.properties) {
      styles[prop] = computed.getPropertyValue(prop).trim();
    }
    elements.push({ selector, matched: matches.length, styles });
  }

  const variableNames = new Set<string>();
  const fontFaces: Array<Record<string, string>> = [];
  let inaccessibleStylesheets = 0;
  const visit = (rules: CSSRuleList): void => {
    for (const rule of Array.from(rules)) {
      if (rule instanceof CSSStyleRule) {
        const sel = rule.selectorText;
        if (/(^|,)\s*(:root|html)\b/.test(sel)) {
          for (let i = 0; i < rule.style.length; i++) {
            const name = rule.style.item(i);
            if (name.startsWith("--")) {
              variableNames.add(name);
            }
          }
        }
      } else if (rule instanceof CSSFontFaceRule) {
        const style = rule.style;
        const face: Record<string, string> = {
          family: style
            .getPropertyValue("font-family")
            .replace(/^["']|["']$/g, "")
            .trim(),
        };
        const src = style.getPropertyValue("src").trim();
        if (src) {
          face.src = src.length > 300 ? `${src.slice(0, 299)}…` : src;
        }
        const weight = style.getPropertyValue("font-weight").trim();
        if (weight) {
          face.weight = weight;
        }
        const fontStyle = style.getPropertyValue("font-style").trim();
        if (fontStyle) {
          face.style = fontStyle;
        }
        fontFaces.push(face);
      }
      const nested = (rule as CSSGroupingRule).cssRules;
      if (nested && nested.length) {
        visit(nested);
      }
    }
  };
  for (const sheet of Array.from(document.styleSheets)) {
    let rules: CSSRuleList | undefined;
    try {
      rules = sheet.cssRules;
    } catch {
      inaccessibleStylesheets += 1;
      continue;
    }
    if (rules) {
      visit(rules);
    }
  }
  const rootStyle = document.documentElement.style;
  for (let i = 0; i < rootStyle.length; i++) {
    const name = rootStyle.item(i);
    if (name.startsWith("--")) {
      variableNames.add(name);
    }
  }
  const rootComputed = window.getComputedStyle(document.documentElement);
  const rootVariables: Record<string, string> = {};
  let variableCount = 0;
  for (const name of variableNames) {
    if (variableCount >= arg.maxVariables) {
      break;
    }
    rootVariables[name] = rootComputed.getPropertyValue(name).trim();
    variableCount += 1;
  }

  const loadedFonts = new Set<string>();
  try {
    document.fonts.forEach((face) => {
      if (face.status === "loaded") {
        loadedFonts.add(face.family.replace(/^["']|["']$/g, ""));
      }
    });
  } catch {
    // FontFaceSet is not available in every engine.
  }

  return {
    elements,
    rootVariables,
    variableCount: variableNames.size,
    fontFaces,
    loadedFonts: [...loadedFonts],
    inaccessibleStylesheets,
  };
}
