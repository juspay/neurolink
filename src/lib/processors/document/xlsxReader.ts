/**
 * Streaming reader for .xlsx workbooks (SpreadsheetML).
 *
 * Reports what Excel shows for each cell: shared and inline
 * strings (rich text joined, `_xHHHH_` escapes decoded), numbers, booleans,
 * formula results, error codes, dates by number format (1900 and 1904 date
 * systems), merged ranges (every cell of a range reports the top-left value)
 * and hyperlinked cells that hold no value (they report the link target).
 * Date formats are the only number formats applied: a percentage, currency or
 * fixed-decimal cell reports its stored number.
 *
 * Security:
 * - Every part is inflated in bounded chunks through
 *   `streamZipEntryWithinLimit`; nothing trusts a size the archive declares.
 *   A sheet is parsed as it streams and the caller may stop at its row limit,
 *   so a large or hostile sheet is never held in memory whole. The row limit
 *   ends the data pass early; the pass that reads merged ranges and hyperlinks,
 *   which follow the data, still inflates the whole part and checks its CRC.
 * - XML is parsed by sax in strict mode with `strictEntities`: only the five
 *   XML entities and character references are recognised, and any DOCTYPE is
 *   refused before its declarations are read. External entities (XXE) and
 *   entity expansion ("billion laughs") have no path to run.
 * - Workbook-level parts, which are kept whole, are capped at the Excel file
 *   size limit. Merged ranges and hyperlinks are capped in number per sheet,
 *   merged ranges also in the cells they may fill, and rows, columns and cell
 *   text are held to Excel's own limits. A sheet that reaches a cap reports
 *   itself truncated.
 *
 * @module processors/document/xlsxReader
 */

import AdmZip from "adm-zip";
import sax from "sax";
import * as zlib from "node:zlib";
import { posix } from "node:path";

import { streamZipEntryWithinLimit } from "../archive/zipEntryReader.js";
import { indexZipEntriesByName } from "../archive/zipEntryIndex.js";
import { SIZE_LIMITS } from "../config/index.js";
import type {
  BoundedZipEntry,
  XlsxCell,
  XlsxCellDraft,
  XlsxCellValue,
  XlsxMergeRange,
  XlsxRelationship,
  XlsxRowVisitor,
  XlsxSaxOptions,
  XlsxSheetRef,
  XlsxSheetScanResult,
  XlsxSheetTail,
  XlsxWorkbook,
  XlsxWorkbookPart,
  XlsxXmlHandlers,
} from "../../types/index.js";

/** A sheet part is streamed, so this bounds the work it can cause, not memory. */
const XLSX_MAX_SHEET_PART_BYTES = 1024 * 1024 * 1024;

/** Workbook, relationship, style and shared-string parts are kept whole. */
const XLSX_MAX_RETAINED_PART_BYTES = SIZE_LIMITS.EXCEL_MAX_MB * 1024 * 1024;

/** Cells that merged ranges may fill in one sheet scan. */
const XLSX_MAX_MERGE_CELLS = 1_000_000;

/** Highest column SpreadsheetML allows (XFD). */
const XLSX_MAX_COLUMN = 16_384;

/** Highest row SpreadsheetML allows. */
const XLSX_MAX_ROW = 1_048_576;

/** Most characters Excel stores in one cell. */
const XLSX_MAX_CELL_TEXT = 32_767;

/** Raw text kept for one cell: an `_xHHHH_` escape spells one character in seven. */
const XLSX_MAX_RAW_CELL_TEXT = XLSX_MAX_CELL_TEXT * 7;

/** Merged ranges kept for one sheet. */
const XLSX_MAX_MERGE_RANGES = 100_000;

/** Most hyperlinks Excel allows on one worksheet. */
const XLSX_MAX_HYPERLINKS = 65_530;

/** Most characters Excel allows in one formula. */
const XLSX_MAX_FORMULA_TEXT = 8_192;

/** Longest opening tag the element skipper waits for before refusing the part. */
const SKIP_MAX_TAG_CHARS = 4_096;

const SAX_OPTIONS: XlsxSaxOptions = {
  trim: false,
  normalize: false,
  lowercase: false,
  xmlns: false,
  position: true,
  strictEntities: true,
};

/** Built-in number formats that carry a format code (ECMA-376 18.8.30). */
const BUILT_IN_NUMBER_FORMATS: Readonly<Record<number, string>> = {
  0: "General",
  1: "0",
  2: "0.00",
  3: "#,##0",
  4: "#,##0.00",
  9: "0%",
  10: "0.00%",
  11: "0.00E+00",
  12: "# ?/?",
  13: "# ??/??",
  14: "mm-dd-yy",
  15: "d-mmm-yy",
  16: "d-mmm",
  17: "mmm-yy",
  18: "h:mm AM/PM",
  19: "h:mm:ss AM/PM",
  20: "h:mm",
  21: "h:mm:ss",
  22: 'm/d/yy "h":mm',
  37: "#,##0 ;(#,##0)",
  38: "#,##0 ;[Red](#,##0)",
  39: "#,##0.00 ;(#,##0.00)",
  40: "#,##0.00 ;[Red](#,##0.00)",
  45: "mm:ss",
  46: "[h]:mm:ss",
  47: "mmss.0",
  48: "##0.0E+0",
  49: "@",
};

const RELATIONSHIP_TYPE_WORKSHEET = "/worksheet";
const RELATIONSHIP_TYPE_SHARED_STRINGS = "/sharedStrings";
const RELATIONSHIP_TYPE_STYLES = "/styles";
const RELATIONSHIP_TYPE_HYPERLINK = "/hyperlink";

// =============================================================================
// XML
// =============================================================================

function localName(qualifiedName: string): string {
  const colon = qualifiedName.indexOf(":");
  return colon === -1 ? qualifiedName : qualifiedName.slice(colon + 1);
}

/** The value of a namespaced `prefix:local` attribute, whatever the prefix. */
function prefixedAttribute(
  attributes: Readonly<Record<string, string>>,
  local: string,
): string | undefined {
  for (const [name, value] of Object.entries(attributes)) {
    if (name.includes(":") && localName(name) === local) {
      return value;
    }
  }
  return undefined;
}

/** Decode SpreadsheetML's `_xHHHH_` character escapes (uppercase hex only). */
function decodeOoxmlEscapes(text: string): string {
  return text.replace(/_x([0-9A-F]{4})_/g, (_match, hex: string) =>
    String.fromCharCode(parseInt(hex, 16)),
  );
}

/** Decode the five XML entities left in a `t="str"` value after parsing. */
function decodeXmlEntitiesAgain(text: string): string {
  return text.replace(/&([a-z]*);/g, (match) => {
    switch (match) {
      case "&lt;":
        return "<";
      case "&gt;":
        return ">";
      case "&amp;":
        return "&";
      case "&apos;":
        return "'";
      case "&quot;":
        return '"';
      default:
        return match;
    }
  });
}

/**
 * Stream one part through sax. `shouldStop` is polled after each chunk; when it
 * returns true the inflate ends there and the part is not read further.
 */
async function parsePart(
  entry: BoundedZipEntry,
  maxBytes: number,
  handlers: XlsxXmlHandlers,
  shouldStop?: () => boolean,
  skipElement?: string,
): Promise<void> {
  const parser = sax.parser(true, SAX_OPTIONS);
  parser.onerror = (error: Error): void => {
    throw error;
  };
  parser.ondoctype = (): void => {
    throw new Error("A DOCTYPE declaration is not allowed in a workbook part");
  };
  parser.onopentag = (tag): void => {
    const attributes: Record<string, string> = {};
    for (const [name, value] of Object.entries(tag.attributes)) {
      attributes[name] = typeof value === "string" ? value : value.value;
    }
    handlers.open?.(localName(tag.name), attributes);
  };
  parser.onclosetag = (name: string): void => {
    handlers.close?.(localName(name));
  };
  parser.ontext = (text: string): void => {
    handlers.text?.(text);
  };
  parser.oncdata = (text: string): void => {
    handlers.text?.(text);
  };

  const write = skipElement
    ? createElementSkipper(skipElement, (text) => parser.write(text))
    : (text: string): void => {
        parser.write(text);
      };
  const decoder = new TextDecoder("utf-8");
  for await (const chunk of streamZipEntryWithinLimit(entry, maxBytes, zlib)) {
    write(decoder.decode(chunk, { stream: true }));
    if (shouldStop?.()) {
      return;
    }
  }
  write(decoder.decode(), true);
  parser.close();
}

/** Longest element prefix plus tag name the skipper keeps between chunks. */
const SKIP_CARRY_CHARS = 256;

/** Markup whose content may spell an end tag without being one. */
const SKIP_OPAQUE_MARKUP: readonly (readonly [string, string])[] = [
  ["<!--", "-->"],
  ["<![CDATA[", "]]>"],
  ["<?", "?>"],
];

/**
 * Wrap a text sink so the content of the first `<name>` element never reaches
 * it: the element is passed on as an empty `<name/>`, so the document stays
 * well formed. Used to read what follows a large element without tokenizing it;
 * the skipped content is validated by whichever pass reads it for real.
 */
function createElementSkipper(
  name: string,
  sink: (text: string) => void,
): (text: string, final?: boolean) => void {
  const openPattern = new RegExp(`<([A-Za-z_][\\w.-]*:)?${name}(?=[\\s/>])`);
  let state: "before" | "skipping" | "after" = "before";
  let closePattern: RegExp | null = null;
  let pending = "";
  /** Terminator of the comment, CDATA section or instruction being skipped. */
  let insideUntil: string | null = null;
  /** Terminator of the opaque markup being passed through before the element. */
  let passingUntil: string | null = null;

  /** Earliest comment, CDATA section or instruction start in `pending`. */
  const firstOpaqueMarkup = (): { at: number; start: string; end: string } => {
    let found = { at: -1, start: "", end: "" };
    for (const [start, end] of SKIP_OPAQUE_MARKUP) {
      const at = pending.indexOf(start);
      if (at >= 0 && (found.at < 0 || at < found.at)) {
        found = { at, start, end };
      }
    }
    return found;
  };

  /** Skip through `pending`; true once the element's end tag has been passed. */
  const skipContent = (): boolean => {
    for (;;) {
      if (insideUntil) {
        const end = pending.indexOf(insideUntil);
        if (end < 0) {
          pending = pending.slice(
            Math.max(0, pending.length - (insideUntil.length - 1)),
          );
          return false;
        }
        pending = pending.slice(end + insideUntil.length);
        insideUntil = null;
      }
      const close = closePattern?.exec(pending) ?? null;
      const closeAt = close ? close.index : -1;
      const { at: markupAt, end: markupEnd } = firstOpaqueMarkup();
      if (close && (markupAt < 0 || closeAt < markupAt)) {
        pending = pending.slice(closeAt + close[0].length);
        return true;
      }
      if (markupAt < 0) {
        pending = pending.slice(Math.max(0, pending.length - SKIP_CARRY_CHARS));
        return false;
      }
      pending = pending.slice(markupAt + 2);
      insideUntil = markupEnd;
    }
  };

  /** Pass on what precedes the element, keeping a tail that may hold its start. */
  const flushCarry = (final: boolean): void => {
    if (final) {
      sink(pending);
      pending = "";
      return;
    }
    const keep = Math.min(pending.length, SKIP_CARRY_CHARS);
    sink(pending.slice(0, pending.length - keep));
    pending = pending.slice(pending.length - keep);
  };

  return (text: string, final = false): void => {
    if (state === "after") {
      sink(text);
      return;
    }
    pending += text;
    for (;;) {
      if (state === "before") {
        if (passingUntil) {
          const end = pending.indexOf(passingUntil);
          if (end < 0) {
            const keep = Math.min(pending.length, passingUntil.length - 1);
            sink(pending.slice(0, pending.length - keep));
            pending = pending.slice(pending.length - keep);
            if (final) {
              sink(pending);
              pending = "";
            }
            return;
          }
          sink(pending.slice(0, end + passingUntil.length));
          pending = pending.slice(end + passingUntil.length);
          passingUntil = null;
        }
        const open = openPattern.exec(pending);
        const markup = firstOpaqueMarkup();
        if (markup.at >= 0 && (!open || markup.at < open.index)) {
          sink(pending.slice(0, markup.at + markup.start.length));
          pending = pending.slice(markup.at + markup.start.length);
          passingUntil = markup.end;
          continue;
        }
        if (!open) {
          break;
        }
        const tagEnd = pending.indexOf(">", open.index);
        if (tagEnd < 0) {
          if (pending.length - open.index > SKIP_MAX_TAG_CHARS) {
            throw new Error(`Malformed <${name}> tag in a workbook part`);
          }
          sink(pending.slice(0, open.index));
          pending = pending.slice(open.index);
          if (final) {
            sink(pending);
            pending = "";
          }
          return;
        }
        const prefix = open[1] ?? "";
        sink(pending.slice(0, open.index));
        sink(`<${prefix}${name}/>`);
        const selfClosing = pending[tagEnd - 1] === "/";
        pending = pending.slice(tagEnd + 1);
        if (selfClosing) {
          state = "after";
          sink(pending);
          pending = "";
          return;
        }
        state = "skipping";
        closePattern = new RegExp(`</${prefix}${name}\\s*>`);
      }
      if (state === "skipping") {
        if (!skipContent()) {
          if (final) {
            pending = "";
          }
          return;
        }
        state = "after";
        sink(pending);
        pending = "";
        return;
      }
    }
    flushCarry(final);
  };
}

// =============================================================================
// PACKAGE STRUCTURE
// =============================================================================

/** Resolve a relationship target against the part that owns the `.rels`. */
function resolveTarget(sourcePart: string, target: string): string {
  const trimmed = target.trim();
  if (trimmed.startsWith("/")) {
    return posix.normalize(trimmed.slice(1));
  }
  return posix.normalize(posix.join(posix.dirname(sourcePart), trimmed));
}

/** The `.rels` part that belongs to `partName`. */
function relationshipsPartFor(partName: string): string {
  return posix.join(
    posix.dirname(partName),
    "_rels",
    `${posix.basename(partName)}.rels`,
  );
}

async function readRelationships(
  entries: ReadonlyMap<string, BoundedZipEntry>,
  sourcePart: string,
): Promise<XlsxRelationship[]> {
  const entry = entries.get(relationshipsPartFor(sourcePart));
  if (!entry) {
    return [];
  }
  const relationships: XlsxRelationship[] = [];
  await parsePart(entry, XLSX_MAX_RETAINED_PART_BYTES, {
    open: (name, attributes) => {
      if (name !== "Relationship" || !attributes.Id || !attributes.Target) {
        return;
      }
      const external = attributes.TargetMode === "External";
      relationships.push({
        id: attributes.Id,
        type: attributes.Type ?? "",
        target: external
          ? attributes.Target
          : resolveTarget(sourcePart, attributes.Target),
        external,
      });
    },
  });
  return relationships;
}

function findPartByType(
  relationships: readonly XlsxRelationship[],
  typeSuffix: string,
  fallback: string,
): string {
  const match = relationships.find(
    (rel) => !rel.external && rel.type.endsWith(typeSuffix),
  );
  return match?.target ?? fallback;
}

async function readWorkbookPart(
  entry: BoundedZipEntry,
): Promise<XlsxWorkbookPart> {
  const result: XlsxWorkbookPart = { date1904: false, sheets: [] };
  await parsePart(entry, XLSX_MAX_RETAINED_PART_BYTES, {
    open: (name, attributes) => {
      if (name === "workbookPr") {
        const value = attributes.date1904;
        result.date1904 = value === "1" || value === "true";
      } else if (name === "sheet") {
        const relationshipId = prefixedAttribute(attributes, "id");
        if (attributes.name !== undefined && relationshipId) {
          result.sheets.push({ name: attributes.name, relationshipId });
        }
      }
    },
  });
  return result;
}

async function readSharedStrings(entry: BoundedZipEntry): Promise<string[]> {
  const strings: string[] = [];
  let inItem = false;
  let inRun = false;
  let inPhonetic = false;
  let inText = false;
  let plainText: string | null = null;
  let runs: string[] = [];
  let runText = "";
  let runsRawLength = 0;

  await parsePart(entry, XLSX_MAX_RETAINED_PART_BYTES, {
    open: (name) => {
      if (name === "si") {
        inItem = true;
        plainText = null;
        runs = [];
        runsRawLength = 0;
      } else if (!inItem) {
        return;
      } else if (name === "r") {
        inRun = true;
        runText = "";
      } else if (name === "rPh") {
        inPhonetic = true;
      } else if (name === "t" && !inPhonetic) {
        inText = true;
        if (!inRun && plainText === null) {
          plainText = "";
        }
      }
    },
    text: (text) => {
      if (!inText) {
        return;
      }
      if (inRun) {
        runText = appendWithin(
          runText,
          text,
          XLSX_MAX_RAW_CELL_TEXT - runsRawLength,
        );
      } else if (plainText !== null) {
        plainText = appendWithin(plainText, text, XLSX_MAX_RAW_CELL_TEXT);
      }
    },
    close: (name) => {
      if (!inItem) {
        return;
      }
      if (name === "t") {
        inText = false;
      } else if (name === "r") {
        inRun = false;
        runsRawLength += runText.length;
        if (runText) {
          runs.push(decodeOoxmlEscapes(runText));
        }
      } else if (name === "rPh") {
        inPhonetic = false;
      } else if (name === "si") {
        inItem = false;
        const text =
          plainText !== null ? decodeOoxmlEscapes(plainText) : runs.join("");
        strings.push(text.slice(0, XLSX_MAX_CELL_TEXT));
      }
    },
  });
  return strings;
}

/**
 * A number format shows a date when it has a date or time token outside
 * quotes, brackets and escaped literals (`\m`, `_m` spacing, `*m` fill).
 */
function isDateFormat(format: string | undefined): boolean {
  if (!format) {
    return false;
  }
  const stripped = format
    .replace(/\\.|[_*]./g, "")
    // An unclosed `[` is taken with the rest, so later ones are not rescanned.
    .replace(/\[[^\]]*(?:]|$)/g, (part) => (part.endsWith("]") ? "" : part))
    .replace(/"[^"]*"/g, "");
  return /[ymdhMsb]+/.test(stripped);
}

async function readDateStyles(
  entry: BoundedZipEntry | undefined,
): Promise<boolean[]> {
  if (!entry) {
    return [];
  }
  const customFormats = new Map<number, string>();
  const styleFormatIds: number[] = [];
  let inCellXfs = false;

  await parsePart(entry, XLSX_MAX_RETAINED_PART_BYTES, {
    open: (name, attributes) => {
      if (name === "numFmt") {
        const id = parseInt(attributes.numFmtId ?? "", 10);
        if (!Number.isNaN(id) && attributes.formatCode !== undefined) {
          customFormats.set(id, attributes.formatCode);
        }
      } else if (name === "cellXfs") {
        inCellXfs = true;
      } else if (name === "xf" && inCellXfs) {
        styleFormatIds.push(parseInt(attributes.numFmtId ?? "", 10));
      }
    },
    close: (name) => {
      if (name === "cellXfs") {
        inCellXfs = false;
      }
    },
  });

  return styleFormatIds.map(
    (id) =>
      Boolean(id) &&
      isDateFormat(customFormats.get(id) ?? BUILT_IN_NUMBER_FORMATS[id]),
  );
}

/**
 * Open a workbook and read the parts every sheet scan shares. Throws when the
 * buffer is not a readable .xlsx package.
 */
export async function openXlsxWorkbook(buffer: Buffer): Promise<XlsxWorkbook> {
  const zip = new AdmZip(buffer);
  const { byName } = indexZipEntriesByName(
    zip.getEntries().filter((entry) => !entry.isDirectory),
  );
  const entries: ReadonlyMap<string, BoundedZipEntry> = byName;

  const workbookPartName = "xl/workbook.xml";
  const workbookEntry = entries.get(workbookPartName);
  if (!workbookEntry) {
    throw new Error("Not an .xlsx workbook: xl/workbook.xml is missing");
  }
  const workbook = await readWorkbookPart(workbookEntry);
  const workbookRelationships = await readRelationships(
    entries,
    workbookPartName,
  );

  const relationshipById = new Map(
    workbookRelationships.map((rel) => [rel.id, rel]),
  );
  const sheets: XlsxSheetRef[] = [];
  for (const sheet of workbook.sheets) {
    const rel = relationshipById.get(sheet.relationshipId);
    if (!rel || rel.external || !entries.has(rel.target)) {
      continue;
    }
    const isWorksheet = rel.type
      ? rel.type.endsWith(RELATIONSHIP_TYPE_WORKSHEET)
      : rel.target.startsWith("xl/worksheets/");
    if (isWorksheet) {
      sheets.push({ name: sheet.name, partName: rel.target });
    }
  }

  const sharedStringsEntry = entries.get(
    findPartByType(
      workbookRelationships,
      RELATIONSHIP_TYPE_SHARED_STRINGS,
      "xl/sharedStrings.xml",
    ),
  );
  const stylesEntry = entries.get(
    findPartByType(
      workbookRelationships,
      RELATIONSHIP_TYPE_STYLES,
      "xl/styles.xml",
    ),
  );

  return {
    sheets,
    sharedStrings: sharedStringsEntry
      ? await readSharedStrings(sharedStringsEntry)
      : [],
    dateStyles: await readDateStyles(stylesEntry),
    date1904: workbook.date1904,
    entries,
  };
}

// =============================================================================
// CELLS
// =============================================================================

/** Column number of a cell reference such as "AB12"; 0 when there is none. */
function columnOfReference(reference: string): number {
  let column = 0;
  for (let i = 0; i < reference.length; i++) {
    const code = reference.charCodeAt(i);
    if (code >= 65 && code <= 90) {
      column = column * 26 + (code - 64);
    } else if (code >= 97 && code <= 122) {
      column = column * 26 + (code - 96);
    } else if (code !== 36) {
      break;
    }
  }
  return column;
}

function rowOfReference(reference: string): number {
  const digits = /\d+/.exec(reference);
  return digits ? parseInt(digits[0], 10) : 0;
}

function parseMergeRange(reference: string): XlsxMergeRange | null {
  const [first, second] = reference.split(":");
  if (!first || !second) {
    return null;
  }
  const rowA = rowOfReference(first);
  const rowB = rowOfReference(second);
  const columnA = columnOfReference(first);
  const columnB = columnOfReference(second);
  if (
    !rowA ||
    !rowB ||
    !columnA ||
    !columnB ||
    Math.min(rowA, rowB) > XLSX_MAX_ROW ||
    Math.min(columnA, columnB) > XLSX_MAX_COLUMN
  ) {
    return null;
  }
  return {
    top: Math.min(rowA, rowB),
    bottom: Math.min(Math.max(rowA, rowB), XLSX_MAX_ROW),
    left: Math.min(columnA, columnB),
    right: Math.min(Math.max(columnA, columnB), XLSX_MAX_COLUMN),
  };
}

/** Excel serial date to ISO string; null when not a valid date. */
function serialToIsoDate(serial: number, date1904: boolean): string | null {
  const milliseconds = Math.round(
    (serial - 25569 + (date1904 ? 1462 : 0)) * 24 * 3600 * 1000,
  );
  const date = new Date(milliseconds);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** `current + text`, cut so the result is never longer than `limit`. */
function appendWithin(
  current: string | undefined,
  text: string,
  limit: number,
): string {
  const base = current ?? "";
  const room = Math.max(0, limit - base.length);
  return room >= text.length ? base + text : base + text.slice(0, room);
}

/** The value a finished `<c>` reports, or undefined when it is no cell at all. */
function resolveCell(
  draft: XlsxCellDraft,
  workbook: XlsxWorkbook,
  hyperlinkTarget: string | undefined,
): XlsxCell | undefined {
  const isDate = workbook.dateStyles[draft.styleId] === true;
  const inlineValue =
    draft.runs !== undefined ? draft.runs.join("") : draft.value;
  let value: XlsxCellValue | undefined;

  if (draft.formula || draft.shareType) {
    const raw = inlineValue;
    let result: XlsxCellValue | undefined;
    if (raw) {
      if (draft.type === "str") {
        result = decodeXmlEntitiesAgain(raw).slice(0, XLSX_MAX_CELL_TEXT);
      } else if (draft.type === "b") {
        result = parseInt(raw, 10) !== 0;
      } else if (draft.type === "e") {
        result = raw;
      } else {
        result = parseFloat(raw);
      }
      if (isDate && draft.type !== "e") {
        result = serialToIsoDate(Number(result), workbook.date1904) ?? result;
      }
    }
    value = result;
  } else if (inlineValue !== undefined) {
    switch (draft.type) {
      case "s":
        value = workbook.sharedStrings[parseInt(inlineValue, 10)] ?? null;
        break;
      case "str":
        value = decodeXmlEntitiesAgain(inlineValue).slice(
          0,
          XLSX_MAX_CELL_TEXT,
        );
        break;
      case "inlineStr":
        value = (
          draft.runs !== undefined
            ? inlineValue
            : decodeOoxmlEscapes(inlineValue)
        ).slice(0, XLSX_MAX_CELL_TEXT);
        break;
      case "b":
        value = parseInt(inlineValue, 10) !== 0;
        break;
      case "e":
        value = inlineValue;
        break;
      case "d":
        value = inlineValue.slice(0, XLSX_MAX_CELL_TEXT);
        break;
      default: {
        const number = parseFloat(inlineValue);
        value = isDate
          ? (serialToIsoDate(number, workbook.date1904) ?? number)
          : number;
      }
    }
  }

  if (value === undefined || value === null) {
    if (hyperlinkTarget !== undefined) {
      return {
        value: hyperlinkTarget.slice(0, XLSX_MAX_CELL_TEXT),
        isNull: false,
      };
    }
    if (draft.formula || draft.shareType || inlineValue !== undefined) {
      return { value: null, isNull: false };
    }
    return draft.styleId > 0 ? { value: null, isNull: true } : undefined;
  }
  return { value, isNull: false };
}

// =============================================================================
// SHEETS
// =============================================================================

/** First pass: the merged ranges and hyperlinks, which follow the sheet data. */
async function readXlsxSheetTail(
  entry: BoundedZipEntry,
  hyperlinkTargets: ReadonlyMap<string, string>,
): Promise<XlsxSheetTail> {
  const merges: XlsxMergeRange[] = [];
  const hyperlinks = new Map<string, string>();
  let truncated = false;
  await parsePart(
    entry,
    XLSX_MAX_SHEET_PART_BYTES,
    {
      open: (name, attributes) => {
        if (name === "mergeCell" && attributes.ref) {
          // Excel never writes overlapping ranges; were one to appear, the later
          // range simply fills over the earlier one.
          const range = parseMergeRange(attributes.ref);
          if (range && merges.length >= XLSX_MAX_MERGE_RANGES) {
            truncated = true;
          } else if (range) {
            merges.push(range);
          }
        } else if (name === "hyperlink" && attributes.ref) {
          const relationshipId = prefixedAttribute(attributes, "id");
          const target = relationshipId
            ? hyperlinkTargets.get(relationshipId)
            : undefined;
          if (target === undefined) {
            return;
          }
          if (
            hyperlinks.size >= XLSX_MAX_HYPERLINKS &&
            !hyperlinks.has(attributes.ref)
          ) {
            truncated = true;
          } else {
            hyperlinks.set(attributes.ref, target);
          }
        }
      },
    },
    undefined,
    "sheetData",
  );
  merges.sort((a, b) => a.top - b.top || a.left - b.left);
  return { merges, hyperlinks, truncated };
}

/**
 * Scan one worksheet, calling `visit` for each row that holds data, in row
 * order. Merged ranges fill every cell they cover with the top-left value, and
 * a merged range below the last written row still yields rows, as in Excel.
 *
 * Returning "stop" bounds the rows retained and ends the data pass. It does not
 * bound the first pass: merged ranges and hyperlinks follow the sheet data, so
 * that pass inflates the whole part (up to its 1 GiB cap) and checks its CRC.
 * `truncated` reports a merge or hyperlink cap that dropped content.
 */
export async function scanXlsxSheet(
  workbook: XlsxWorkbook,
  sheet: XlsxSheetRef,
  visit: XlsxRowVisitor,
): Promise<XlsxSheetScanResult> {
  const entry = workbook.entries.get(sheet.partName);
  if (!entry) {
    throw new Error(`Worksheet part ${sheet.partName} is missing`);
  }

  const sheetRelationships = await readRelationships(
    workbook.entries,
    sheet.partName,
  );
  const hyperlinkTargets = new Map(
    sheetRelationships
      .filter((rel) => rel.type.endsWith(RELATIONSHIP_TYPE_HYPERLINK))
      .map((rel) => [rel.id, rel.target]),
  );
  const tail = await readXlsxSheetTail(entry, hyperlinkTargets);
  const { merges, hyperlinks } = tail;
  let truncated = tail.truncated;

  const masterKeys = new Set(merges.map((m) => `${m.top},${m.left}`));
  const masterValues = new Map<string, XlsxCellValue>();
  let mergeCellsFilled = 0;
  let nextMerge = 0;
  let activeMerges: XlsxMergeRange[] = [];

  /** Merges that cover `rowNumber`; rows must be asked for in increasing order. */
  const mergesCovering = (rowNumber: number): XlsxMergeRange[] => {
    while (nextMerge < merges.length && merges[nextMerge].top <= rowNumber) {
      activeMerges.push(merges[nextMerge]);
      nextMerge++;
    }
    activeMerges = activeMerges.filter((m) => m.bottom >= rowNumber);
    return activeMerges;
  };

  const fillMerges = (
    rowNumber: number,
    cells: (XlsxCell | undefined)[],
  ): void => {
    for (const merge of mergesCovering(rowNumber)) {
      const value = masterValues.get(`${merge.top},${merge.left}`) ?? null;
      for (let column = merge.left; column <= merge.right; column++) {
        if (rowNumber === merge.top && column === merge.left) {
          // A range whose top-left cell was never written still occupies it.
          cells[column - 1] ??= { value: null, isNull: true };
          continue;
        }
        if (mergeCellsFilled >= XLSX_MAX_MERGE_CELLS) {
          truncated = true;
          return;
        }
        mergeCellsFilled++;
        cells[column - 1] = { value, isNull: false };
      }
    }
  };

  let stopped = false;
  let lastRowNumber = merges.reduce((max, m) => Math.max(max, m.bottom), 0);
  let previousRowNumber = 0;

  const emit = (rowNumber: number, cells: (XlsxCell | undefined)[]): void => {
    if (stopped) {
      return;
    }
    if (cells.some((cell) => cell !== undefined && !cell.isNull)) {
      if (visit({ rowNumber, cells }) === "stop") {
        stopped = true;
      }
    }
  };

  /** Rows only merged ranges create, strictly between two written rows. */
  const emitMergedRowsBefore = (rowNumber: number): void => {
    let candidate = previousRowNumber + 1;
    while (!stopped && candidate < rowNumber) {
      if (mergeCellsFilled >= XLSX_MAX_MERGE_CELLS) {
        if (
          nextMerge < merges.length ||
          activeMerges.some((m) => m.bottom >= candidate)
        ) {
          truncated = true;
        }
        return;
      }
      const covering = mergesCovering(candidate);
      if (covering.length === 0) {
        if (nextMerge >= merges.length) {
          return;
        }
        candidate = Math.max(candidate + 1, merges[nextMerge].top);
        continue;
      }
      const cells: (XlsxCell | undefined)[] = [];
      fillMerges(candidate, cells);
      emit(candidate, cells);
      candidate++;
    }
  };

  let inSheetData = false;
  let rowOutOfRange = false;
  let rowNumber = 0;
  let rowCells: (XlsxCell | undefined)[] = [];
  let previousColumn = 0;
  let draft: XlsxCellDraft | null = null;
  let textTarget: "formula" | "value" | "run" | null = null;
  let inRun = false;
  let inPhonetic = false;
  let runText = "";
  let runsRawLength = 0;

  await parsePart(
    entry,
    XLSX_MAX_SHEET_PART_BYTES,
    {
      open: (name, attributes) => {
        if (stopped) {
          return;
        }
        if (name === "sheetData") {
          inSheetData = true;
          return;
        }
        if (!inSheetData || rowOutOfRange) {
          return;
        }
        if (name === "row") {
          const declared = parseInt(attributes.r ?? "", 10);
          rowNumber = declared > 0 ? declared : previousRowNumber + 1;
          if (rowNumber > XLSX_MAX_ROW) {
            rowOutOfRange = true;
            truncated = true;
            return;
          }
          emitMergedRowsBefore(rowNumber);
          rowCells = [];
          previousColumn = 0;
        } else if (name === "c") {
          const styleId = parseInt(attributes.s ?? "", 10);
          draft = {
            reference: attributes.r,
            type: attributes.t,
            styleId: Number.isNaN(styleId) ? 0 : styleId,
            formula: undefined,
            shareType: undefined,
            value: undefined,
            runs: undefined,
          };
          runsRawLength = 0;
        } else if (draft && name === "rPh") {
          inPhonetic = true;
        } else if (draft && inPhonetic) {
          return;
        } else if (draft && name === "f") {
          draft.shareType = attributes.t;
          textTarget = "formula";
        } else if (draft && (name === "v" || (name === "t" && !inRun))) {
          textTarget = "value";
        } else if (draft && name === "r") {
          inRun = true;
          runText = "";
        } else if (draft && name === "t" && inRun) {
          textTarget = "run";
        }
      },
      text: (text) => {
        if (!draft || textTarget === null) {
          return;
        }
        if (textTarget === "formula") {
          draft.formula = appendWithin(
            draft.formula,
            text,
            XLSX_MAX_FORMULA_TEXT,
          );
        } else if (textTarget === "value") {
          draft.value = appendWithin(draft.value, text, XLSX_MAX_RAW_CELL_TEXT);
        } else {
          runText = appendWithin(
            runText,
            text,
            XLSX_MAX_RAW_CELL_TEXT - runsRawLength,
          );
        }
      },
      close: (name) => {
        if (stopped) {
          return;
        }
        if (name === "sheetData") {
          inSheetData = false;
          return;
        }
        if (!inSheetData) {
          return;
        }
        if (rowOutOfRange) {
          rowOutOfRange = name !== "row";
          return;
        }
        if (name === "rPh") {
          inPhonetic = false;
        } else if (name === "f" || name === "v" || name === "t") {
          textTarget = null;
        } else if (name === "r" && draft && inRun) {
          inRun = false;
          runsRawLength += runText.length;
          const runs = (draft.runs ??= []);
          if (runText) {
            runs.push(decodeOoxmlEscapes(runText));
          }
        } else if (name === "c" && draft) {
          const cellDraft: XlsxCellDraft = draft;
          draft = null;
          const declaredColumn = cellDraft.reference
            ? columnOfReference(cellDraft.reference)
            : 0;
          const column =
            declaredColumn > 0 ? declaredColumn : previousColumn + 1;
          const hyperlink = cellDraft.reference
            ? hyperlinks.get(cellDraft.reference)
            : undefined;
          if (column > XLSX_MAX_COLUMN) {
            return;
          }
          previousColumn = column;
          const cell = resolveCell(cellDraft, workbook, hyperlink);
          if (cell === undefined) {
            return;
          }
          rowCells[column - 1] = cell;
          const key = `${rowNumber},${column}`;
          if (masterKeys.has(key)) {
            masterValues.set(key, cell.isNull ? null : cell.value);
          }
        } else if (name === "row") {
          fillMerges(rowNumber, rowCells);
          emit(rowNumber, rowCells);
          lastRowNumber = Math.max(lastRowNumber, rowNumber);
          previousRowNumber = rowNumber;
        }
      },
    },
    () => stopped,
  );

  if (!stopped) {
    emitMergedRowsBefore(Number.MAX_SAFE_INTEGER);
  }
  return { stopped, lastRowNumber, truncated };
}
