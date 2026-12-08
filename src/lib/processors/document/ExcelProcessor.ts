/**
 * Excel Processor
 *
 * Handles downloading, validating, and processing Excel files (.xlsx, .xls).
 * Parsing is done by the streaming reader in `xlsxReader.ts`.
 *
 * Key features:
 * - Supports both .xlsx and legacy .xls formats
 * - Extracts worksheet data with headers
 * - Handles complex cell types (formulas, rich text, dates)
 * - Respects configurable row and sheet limits
 * - Provides truncation metadata when limits are exceeded
 *
 * @module processors/document/ExcelProcessor
 *
 * @example
 * ```typescript
 * import { excelProcessor, processExcel, isExcelFile } from "./ExcelProcessor.js";
 *
 * // Check if a file is an Excel file
 * if (isExcelFile(fileInfo.mimetype, fileInfo.name)) {
 *   // Process the Excel file
 *   const result = await processExcel(fileInfo, {
 *     authHeaders: { Authorization: "Bearer token" },
 *   });
 *
 *   if (result.success) {
 *     console.log(`Processed ${result.data.sheetCount} sheets`);
 *     console.log(`Total rows: ${result.data.totalRows}`);
 *
 *     for (const sheet of result.data.worksheets) {
 *       console.log(`Sheet: ${sheet.name}, Rows: ${sheet.rowCount}`);
 *     }
 *   }
 * }
 * ```
 */

import { BaseFileProcessor } from "../base/BaseFileProcessor.js";
import type {
  ExcelWorksheet,
  FileInfo,
  OfficeProcessorOptions,
  ProcessOptions,
  ProcessedExcel,
  ProcessorFileProcessingResult,
  XlsxCellValue,
  XlsxRow,
  XlsxSheetRef,
  XlsxWorkbook,
} from "../../types/index.js";
import { SIZE_LIMITS } from "../config/index.js";
import { FileErrorCode } from "../errors/index.js";
import { dedupeColumnNames } from "../../utils/csvProcessor.js";
import { openXlsxWorkbook, scanXlsxSheet } from "./xlsxReader.js";

// =============================================================================
// CONSTANTS
// =============================================================================

/** Supported MIME types for Excel files */
const SUPPORTED_EXCEL_TYPES = [
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", // .xlsx
  "application/vnd.ms-excel", // .xls
] as const;

/** Supported file extensions for Excel files */
const SUPPORTED_EXCEL_EXTENSIONS = [".xlsx", ".xls"] as const;

// =============================================================================
// EXCEL PROCESSOR CLASS
// =============================================================================

/**
 * Excel Processor - handles .xlsx and .xls files.
 * Sheets are streamed: the row limit bounds the rows kept and ends the data
 * pass, though the pass that reads merged ranges and hyperlinks still inflates
 * the whole sheet part (see `scanXlsxSheet`).
 *
 * Features:
 * - ZIP format validation (XLSX files are ZIP archives)
 * - Sheet count limiting (MAX_EXCEL_SHEETS)
 * - Row count limiting per sheet (MAX_EXCEL_ROWS)
 * - Cell type handling (text, numbers, formulas, dates, rich text)
 *
 * @example
 * ```typescript
 * const processor = new ExcelProcessor();
 *
 * // Process a file
 * const result = await processor.processFile(fileInfo, {
 *   authHeaders: { Authorization: "Bearer token" },
 * });
 *
 * if (result.success) {
 *   console.log(`Sheets: ${result.data.sheetCount}`);
 *   console.log(`Truncated: ${result.data.truncated}`);
 * }
 * ```
 */
export class ExcelProcessor extends BaseFileProcessor<ProcessedExcel> {
  constructor() {
    super({
      maxSizeMB: SIZE_LIMITS.EXCEL_MAX_MB,
      timeoutMs: 60000, // Excel parsing can take longer than text files
      supportedMimeTypes: [...SUPPORTED_EXCEL_TYPES],
      supportedExtensions: [...SUPPORTED_EXCEL_EXTENSIONS],
      fileTypeName: "Excel",
      defaultFilename: "spreadsheet.xlsx",
    });
  }

  // ===========================================================================
  // VALIDATION
  // ===========================================================================

  /**
   * Validate downloaded Excel file has correct format.
   * XLSX files are ZIP archives starting with PK signature.
   *
   * @param buffer - Downloaded file content
   * @param _fileInfo - Original file information (unused but required by interface)
   * @returns null if valid, error message if invalid
   */
  protected override async validateDownloadedFile(
    buffer: Buffer,
    _fileInfo: FileInfo,
  ): Promise<string | null> {
    // Check minimum size
    if (buffer.length < 4) {
      return "Invalid Excel file - file too small";
    }

    // XLSX files are ZIP archives (PK signature: 0x50 0x4B)
    const pkSignature = buffer.subarray(0, 2).toString("ascii");

    if (pkSignature !== "PK") {
      // Provide helpful error for common issues
      const preview = buffer
        .subarray(0, 100)
        .toString("utf8")
        .substring(0, 100);
      if (preview.includes("<!DOCTYPE") || preview.includes("<html")) {
        return "Invalid Excel file - received HTML response instead of file content";
      }
      return "Invalid Excel file - not a valid XLSX format (missing PK signature)";
    }

    return null;
  }

  // ===========================================================================
  // PROCESSING
  // ===========================================================================

  /**
   * Build processed result stub.
   * Note: This is a synchronous stub - actual parsing happens in processFile override.
   *
   * @param buffer - Downloaded file content
   * @param fileInfo - Original file information
   * @returns Empty ProcessedExcel structure (populated by processFile)
   */
  protected override buildProcessedResult(
    buffer: Buffer,
    fileInfo: FileInfo,
  ): ProcessedExcel {
    return {
      worksheets: [],
      buffer,
      mimetype:
        fileInfo.mimetype ||
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      size: fileInfo.size,
      filename: this.getFilename(fileInfo),
      sheetCount: 0,
      totalRows: 0,
      truncated: false,
      truncatedSheets: [],
    };
  }

  /**
   * Override processFile for async Excel parsing.
   * This override is necessary because workbook parsing is asynchronous.
   *
   * @param fileInfo - File information (can include URL or buffer)
   * @param options - Optional processing options (auth headers, timeout, etc.)
   * @returns Processing result with parsed Excel data or error
   */
  override async processFile(
    fileInfo: FileInfo,
    options?: ProcessOptions,
  ): Promise<ProcessorFileProcessingResult<ProcessedExcel>> {
    try {
      // Step 1: Validate file type and size
      const validationResult = this.validateFileWithResult(fileInfo);
      if (!validationResult.success) {
        return {
          success: false,
          error: validationResult.error,
        };
      }

      // Step 2: Get file buffer (from direct buffer or download from URL)
      let buffer: Buffer;

      if (fileInfo.buffer) {
        buffer = fileInfo.buffer;
      } else if (fileInfo.url) {
        const downloadResult = await this.downloadFileWithRetry(
          fileInfo,
          options,
        );
        if (!downloadResult.success) {
          return {
            success: false,
            error: downloadResult.error,
          };
        }
        if (!downloadResult.data) {
          return {
            success: false,
            error: this.createError(FileErrorCode.DOWNLOAD_FAILED, {
              reason: "Download succeeded but returned no data",
            }),
          };
        }
        buffer = downloadResult.data;
      } else {
        return {
          success: false,
          error: this.createError(FileErrorCode.DOWNLOAD_FAILED, {
            reason: "No buffer or URL provided for file",
          }),
        };
      }

      // Step 3: Validate downloaded file (magic bytes check)
      const postValidationResult = await this.validateDownloadedFileWithResult(
        buffer,
        fileInfo,
      );
      if (!postValidationResult.success) {
        return {
          success: false,
          error: postValidationResult.error,
        };
      }

      // Step 4: Open the workbook
      const workbook = await openXlsxWorkbook(buffer);

      // Step 5: Extract worksheet data with limits
      const { worksheets, truncated, truncatedSheets } =
        await this.extractWorksheets(workbook);

      // Calculate total rows across all worksheets
      const totalRows = worksheets.reduce(
        (sum, sheet) => sum + sheet.rowCount,
        0,
      );

      // Build final result
      return {
        success: true,
        data: {
          worksheets,
          buffer,
          mimetype:
            fileInfo.mimetype ||
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          size: fileInfo.size,
          filename: this.getFilename(fileInfo),
          sheetCount: worksheets.length,
          totalRows,
          truncated,
          truncatedSheets,
        },
      };
    } catch (error) {
      return {
        success: false,
        error: this.createError(
          FileErrorCode.PROCESSING_FAILED,
          {
            fileType: "Excel",
            error: error instanceof Error ? error.message : String(error),
          },
          error instanceof Error ? error : undefined,
        ),
      };
    }
  }

  // ===========================================================================
  // PRIVATE HELPER METHODS
  // ===========================================================================

  /**
   * Extract worksheet data from workbook with row and sheet limits.
   *
   * @param workbook - Opened workbook
   * @returns Extracted worksheets with truncation metadata
   */
  private async extractWorksheets(workbook: XlsxWorkbook): Promise<{
    worksheets: ExcelWorksheet[];
    truncated: boolean;
    truncatedSheets: string[];
  }> {
    const worksheets: ExcelWorksheet[] = [];
    const truncatedSheets: string[] = [];
    let truncated = false;

    const maxRows = SIZE_LIMITS.EXCEL_MAX_ROWS;
    const maxSheets = SIZE_LIMITS.EXCEL_MAX_SHEETS;

    let sheetIndex = 0;

    for (const worksheet of workbook.sheets) {
      // Check sheet limit
      if (sheetIndex >= maxSheets) {
        truncated = true;
        break;
      }

      const rows: (string | number | boolean | null)[][] = [];
      let headers: string[] = [];

      const scan = await scanXlsxSheet(workbook, worksheet, (row: XlsxRow) => {
        // Check row limit
        if (rows.length >= maxRows) {
          truncatedSheets.push(worksheet.name);
          truncated = true;
          return "stop";
        }

        const cleanRow = rowValues(row);

        // Extract headers from first row
        if (row.rowNumber === 1) {
          headers = cleanRow.map((v) => String(v ?? ""));
        }

        rows.push(cleanRow);
        return "continue";
      });

      if (scan.truncated && !truncatedSheets.includes(worksheet.name)) {
        truncatedSheets.push(worksheet.name);
        truncated = true;
      }

      worksheets.push({
        name: worksheet.name,
        rows,
        headers,
        rowCount: rows.length,
        columnCount: headers.length || (rows[0]?.length ?? 0),
      });

      sheetIndex++;
    }

    return { worksheets, truncated, truncatedSheets };
  }

  // ===========================================================================
  // TARGETED EXTRACTION API
  // ===========================================================================

  /**
   * Extract a specific range from a spreadsheet.
   *
   * Called by the `extract_file_content` tool for targeted data access.
   * Returns TSV-formatted text for the specified sheet, row range, and columns.
   *
   * @param buffer - Excel file buffer
   * @param sheet - Sheet name or 0-based index (default: first sheet)
   * @param rowStart - Starting row (1-indexed, default: 1)
   * @param rowEnd - Ending row (1-indexed, default: all rows)
   * @param columns - Specific column letters to include (e.g., ["A", "B", "D"])
   * @returns TSV-formatted string with the extracted data
   */
  async extractSheetRange(
    buffer: Buffer,
    sheet?: string | number,
    rowStart: number = 1,
    rowEnd?: number,
    columns?: string[],
  ): Promise<string> {
    const workbook = await openXlsxWorkbook(buffer);

    // Resolve the target worksheet (a number is a 0-based tab index)
    let worksheet: XlsxSheetRef | undefined;
    if (typeof sheet === "number") {
      worksheet = workbook.sheets[sheet];
    } else if (typeof sheet === "string") {
      worksheet = workbook.sheets.find((ws) => ws.name === sheet);
    } else {
      worksheet = workbook.sheets[0];
    }

    if (!worksheet) {
      const sheetNames = workbook.sheets.map((ws) => ws.name).join(", ");
      return `Sheet not found. Available sheets: ${sheetNames}`;
    }

    // Convert column letters to 1-based column indices if specified
    const columnIndices: number[] | undefined = columns?.map((col) => {
      let index = 0;
      for (let i = 0; i < col.length; i++) {
        index = index * 26 + col.toUpperCase().charCodeAt(i) - 64;
      }
      return index;
    });

    const lines: string[] = [];
    lines.push(`## Sheet: ${worksheet.name}`);

    const lastRequestedRow = rowEnd ?? Number.POSITIVE_INFINITY;
    let rowCount = 0;

    const scan = await scanXlsxSheet(workbook, worksheet, (row: XlsxRow) => {
      if (row.rowNumber < rowStart || row.rowNumber > lastRequestedRow) {
        return "continue";
      }
      rowCount++;

      const values: string[] = [];
      for (let column = 1; column <= row.cells.length; column++) {
        if (columnIndices && !columnIndices.includes(column)) {
          continue;
        }
        const cell = row.cells[column - 1];
        const val = cell === undefined || cell.isNull ? null : cell.value;
        values.push(val === null ? "" : String(val));
      }

      // Add row number prefix for easy reference
      lines.push(`${row.rowNumber}\t${values.join("\t")}`);
      return "continue";
    });

    const actualRowEnd = rowEnd ?? scan.lastRowNumber;
    if (rowCount === 0) {
      lines.push(`(No data in rows ${rowStart}-${actualRowEnd})`);
    } else {
      lines.push(`\n(${rowCount} rows, range ${rowStart}-${actualRowEnd})`);
    }
    if (scan.truncated) {
      lines.push(
        "(Some merged ranges or hyperlinks were not applied: the sheet exceeds the reader's limits)",
      );
    }

    return lines.join("\n");
  }
}

/**
 * A row's values by column, `[0]` being column A. Columns with no cell, or a
 * styled cell holding no value, are left as holes, exactly as the row arrays
 * produced before this reader existed.
 */
function rowValues(row: XlsxRow): XlsxCellValue[] {
  const values: XlsxCellValue[] = [];
  row.cells.forEach((cell, index) => {
    if (cell !== undefined && !cell.isNull) {
      values[index] = cell.value;
    }
  });
  return values;
}

// =============================================================================
// PROMPT FORMATTING
// =============================================================================

/** Rows beyond this per sheet are summarised rather than listed. */
const PROMPT_PREVIEW_ROWS = 20;

/** RFC 4180: quote a field that contains a comma, quote or newline. */
function csvEscape(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

/** A pipe inside a cell would otherwise split it into two columns. */
function markdownEscape(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/\|/g, "\\|")
    .replace(/\r?\n/g, " ");
}

function cellText(value: string | number | boolean | null): string {
  return String(value ?? "");
}

function formatSheetRows(
  sheet: ExcelWorksheet,
  formatStyle: NonNullable<OfficeProcessorOptions["formatStyle"]>,
): string {
  const previewRows = sheet.rows.slice(0, PROMPT_PREVIEW_ROWS);
  if (previewRows.length === 0) {
    return "";
  }

  switch (formatStyle) {
    case "markdown": {
      // `rows[0]` IS the header row (that is where `headers` came from), so
      // the body always starts at index 1 — emitting row 0 again would
      // duplicate the header underneath the separator.
      const header =
        sheet.headers.length > 0 ? sheet.headers : previewRows[0].map(cellText);
      const body = previewRows.slice(1);
      const columnCount = Math.max(
        header.length,
        ...body.map((row) => row.length),
        1,
      );
      const pad = (cells: string[]): string[] =>
        Array.from({ length: columnCount }, (_, i) =>
          markdownEscape(cells[i] ?? ""),
        );
      return [
        `| ${pad(header).join(" | ")} |`,
        `| ${Array.from({ length: columnCount }, () => "---").join(" | ")} |`,
        ...body.map((row) => `| ${pad(row.map(cellText)).join(" | ")} |`),
      ].join("\n");
    }
    case "csv":
      return previewRows
        .map((row) => row.map((cell) => csvEscape(cellText(cell))).join(","))
        .join("\n");
    case "json": {
      const rawHeader =
        sheet.headers.length > 0 ? sheet.headers : previewRows[0].map(cellText);
      const body = previewRows.slice(1);
      // A data row's own populated-cell count can exceed the header's — row
      // extraction sizes each row on its own last populated cell, not a
      // workbook-wide column count, so a header truncated by a merged cell
      // (or a value landing in a column the header left blank) is a normal
      // spreadsheet shape. "markdown" already sizes on the widest row for
      // exactly this reason; do the same here instead of zipping strictly to
      // header.length, which silently dropped every cell past it.
      const columnCount = Math.max(
        rawHeader.length,
        ...body.map((row) => row.length),
        1,
      );
      const extendedHeader = Array.from(
        { length: columnCount },
        (_, i) => rawHeader[i] ?? `Column ${i + 1}`,
      );
      // Object.fromEntries silently drops a column when two header cells are
      // literally the same string (a copy-pasted header, a merged-and-split
      // sheet) — the later column's value overwrites the earlier one under
      // the shared key. Dedupe first so every column keeps its own key.
      const header = dedupeColumnNames(extendedHeader);
      const objects = body.map((row) =>
        Object.fromEntries(header.map((key, i) => [key, row[i] ?? null])),
      );
      return JSON.stringify(objects, null, 2);
    }
    case "raw":
    default:
      // Bug-for-bug with the pre-option behaviour: the header line is printed
      // and then `rows` is printed in full, so row 1 appears twice. Callers
      // that want a clean table ask for "markdown" or "csv".
      return [
        sheet.headers.join("\t"),
        ...previewRows.map((row) => row.map(cellText).join("\t")),
      ].join("\n");
  }
}

/**
 * Render processed worksheets into the text handed to the model.
 *
 * @param worksheets - Worksheets extracted from the workbook
 * @param totalRows - Total row count across all extracted worksheets
 * @param options - Office options; `sheetName` selects a single sheet and
 *   `formatStyle` chooses the rendering (default `raw`, the tab-separated
 *   preview that predates the option)
 * @returns Prompt-ready text, or a message naming the available sheets when
 *   `sheetName` matches none of them
 */
export function formatWorksheetsForPrompt(
  worksheets: ExcelWorksheet[],
  totalRows: number,
  options?: OfficeProcessorOptions,
): string {
  const requested = options?.sheetName;
  let selected = worksheets;

  if (requested !== undefined) {
    selected = worksheets.filter((sheet) => sheet.name === requested);
    if (selected.length === 0) {
      const available = worksheets.map((sheet) => sheet.name).join(", ");
      return `Sheet "${requested}" not found. Available sheets: ${available || "(none)"}`;
    }
  }

  const formatStyle = options?.formatStyle ?? "raw";
  const selectedRows = selected.reduce((sum, sheet) => sum + sheet.rowCount, 0);
  const scope =
    requested !== undefined
      ? `Spreadsheet: sheet "${requested}" of ${worksheets.length}, ${selectedRows} rows`
      : `Spreadsheet: ${worksheets.length} sheet(s), ${totalRows} total rows`;

  let text = `${scope}\n`;
  for (const sheet of selected) {
    text += `\n### Sheet: ${sheet.name}\n`;
    text += `Columns (${sheet.columnCount}): ${sheet.headers.join(", ")}\n`;
    text += `Rows: ${sheet.rowCount}\n`;
    const rendered = formatSheetRows(sheet, formatStyle);
    if (!rendered) {
      continue;
    }
    text += `\nData:\n${rendered}\n`;
    const remaining = sheet.rowCount - PROMPT_PREVIEW_ROWS;
    if (remaining > 0) {
      text += `... (${remaining} more rows)\n`;
    }
  }
  return text;
}

// =============================================================================
// SINGLETON INSTANCE
// =============================================================================

/**
 * Singleton Excel processor instance.
 * Use this for standard Excel processing operations.
 *
 * @example
 * ```typescript
 * import { excelProcessor } from "./ExcelProcessor.js";
 *
 * const result = await excelProcessor.processFile(fileInfo);
 * ```
 */
export const excelProcessor = new ExcelProcessor();

// =============================================================================
// HELPER FUNCTIONS
// =============================================================================

/**
 * Check if a file is an Excel file.
 * Matches by MIME type or file extension.
 *
 * @param mimetype - MIME type of the file
 * @param filename - Filename (for extension-based detection)
 * @returns true if the file is an Excel file
 *
 * @example
 * ```typescript
 * if (isExcelFile("application/vnd.ms-excel", "data.xls")) {
 *   // Process as Excel
 * }
 *
 * if (isExcelFile("", "report.xlsx")) {
 *   // Also matches by extension
 * }
 * ```
 */
export function isExcelFile(mimetype: string, filename: string): boolean {
  return excelProcessor.isFileSupported(mimetype, filename);
}

/**
 * Validate Excel file size against configured limit.
 *
 * @param sizeBytes - File size in bytes
 * @returns true if size is within the Excel file limit
 *
 * @example
 * ```typescript
 * if (!validateExcelSize(fileInfo.size)) {
 *   console.error(`File too large: max ${SIZE_LIMITS.EXCEL_MAX_MB}MB`);
 * }
 * ```
 */
export function validateExcelSize(sizeBytes: number): boolean {
  const maxBytes = SIZE_LIMITS.EXCEL_MAX_MB * 1024 * 1024;
  return sizeBytes <= maxBytes;
}

/**
 * Process a single Excel file.
 * Convenience function that uses the singleton processor.
 *
 * @param fileInfo - File information (can include URL or buffer)
 * @param options - Optional processing options (auth headers, timeout, etc.)
 * @returns Processing result with parsed Excel data or error
 *
 * @example
 * ```typescript
 * import { processExcel } from "./ExcelProcessor.js";
 *
 * const result = await processExcel(fileInfo, {
 *   authHeaders: { Authorization: "Bearer token" },
 *   timeout: 120000, // 2 minutes for large files
 * });
 *
 * if (result.success) {
 *   const { worksheets, totalRows, truncated } = result.data;
 *   console.log(`Extracted ${totalRows} rows from ${worksheets.length} sheets`);
 *
 *   if (truncated) {
 *     console.warn("Some data was truncated due to size limits");
 *   }
 * } else {
 *   console.error(`Processing failed: ${result.error?.userMessage}`);
 * }
 * ```
 */
export async function processExcel(
  fileInfo: FileInfo,
  options?: ProcessOptions,
): Promise<ProcessorFileProcessingResult<ProcessedExcel>> {
  return excelProcessor.processFile(fileInfo, options);
}

/**
 * Get Excel max size in MB.
 *
 * @returns Maximum Excel file size in megabytes
 *
 * @example
 * ```typescript
 * const maxSize = getExcelMaxSizeMB(); // 10
 * console.log(`Maximum Excel file size: ${maxSize}MB`);
 * ```
 */
export function getExcelMaxSizeMB(): number {
  return SIZE_LIMITS.EXCEL_MAX_MB;
}

/**
 * Get Excel max rows per sheet.
 *
 * @returns Maximum rows to process per worksheet
 *
 * @example
 * ```typescript
 * const maxRows = getExcelMaxRows(); // 5000
 * console.log(`Maximum rows per sheet: ${maxRows}`);
 * ```
 */
export function getExcelMaxRows(): number {
  return SIZE_LIMITS.EXCEL_MAX_ROWS;
}

/**
 * Get Excel max sheets to process.
 *
 * @returns Maximum number of worksheets to process
 *
 * @example
 * ```typescript
 * const maxSheets = getExcelMaxSheets(); // 10
 * console.log(`Maximum sheets to process: ${maxSheets}`);
 * ```
 */
export function getExcelMaxSheets(): number {
  return SIZE_LIMITS.EXCEL_MAX_SHEETS;
}
