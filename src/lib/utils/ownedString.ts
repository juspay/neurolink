/** Escaping makes text up to six times longer, and a string has a maximum length. */
const COPY_CHUNK_CHARS = 1024 * 1024;

/**
 * Strings that are stored after the call that made them.
 *
 * V8 makes `text.slice(0, 500)` a view into `text`, so a stored preview keeps
 * the whole prompt, answer or tool result alive. The JSON round trip copies the
 * characters, and keeps a surrogate pair split by a cut exactly as `slice`
 * leaves it (a UTF-8 encoder would replace the lone half).
 */
function ownedString(text: string): string {
  if (text.length <= COPY_CHUNK_CHARS) {
    return JSON.parse(JSON.stringify(text)) as string;
  }
  const copies: string[] = [];
  for (let start = 0; start < text.length; start += COPY_CHUNK_CHARS) {
    copies.push(ownedString(text.slice(start, start + COPY_CHUNK_CHARS)));
  }
  return copies.join("");
}

/** The first `end` characters as a string of its own; none when `end` is negative. */
export function ownedPrefix(text: string, end: number): string {
  return text.length <= end
    ? text
    : ownedString(text.slice(0, Math.max(0, end)));
}
