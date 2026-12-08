/** Helpers for the "Show as code" snippets. */

/** A value as a JavaScript/JSON literal. */
export const q = (value: unknown): string => JSON.stringify(value);

/** Single-quote a value for a POSIX shell. */
export function sh(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Indent every line after the first by `spaces`, for a multi-line value nested in a snippet. */
export function indent(text: string, spaces: number): string {
  const pad = " ".repeat(spaces);
  return text.split("\n").join(`\n${pad}`);
}
