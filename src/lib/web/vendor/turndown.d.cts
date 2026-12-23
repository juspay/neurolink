/**
 * Types for the generated ./turndown.cjs: only what the web toolkit calls.
 */
declare class TurndownService {
  constructor(options: {
    headingStyle: "atx";
    codeBlockStyle: "fenced";
    bulletListMarker: "-";
    emDelimiter: "_";
  });
  remove(filter: string[]): void;
  addRule(
    key: string,
    rule: {
      filter: string;
      replacement: (content: string, node: unknown) => string;
    },
  ): void;
  turndown(html: string): string;
}
export = TurndownService;
