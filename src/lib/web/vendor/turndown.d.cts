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
  addRule(key: string, rule: TurndownRule): void;
  escape(text: string): string;
  readonly options: {
    rules: Record<"code" | "image" | "inlineLink", BuiltInRule>;
  };
  turndown(html: string): string;
}
type TurndownRule = {
  filter: string | ((node: Node, options: unknown) => boolean);
  replacement: (content: string, node: Node, options: unknown) => string;
};
type BuiltInRule = {
  filter: (node: Node, options: unknown) => boolean;
  replacement: TurndownRule["replacement"];
};
export = TurndownService;
