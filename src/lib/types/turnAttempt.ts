/**
 * One attempt at a generate() or stream() turn, as the restart guard sees it.
 * Every tool execution that starts inside the attempt's async context counts
 * here and in each enclosing attempt, so a retry, fallback or recovery that
 * would start the turn again can tell that a tool already ran.
 */
export type TurnAttemptScope = {
  /** Tool executions that started inside this attempt. */
  toolsStarted: number;
  /** The attempt this one runs inside, if any. */
  parent?: TurnAttemptScope;
  /**
   * The commit sequence when the attempt started. A mark at or below this
   * floor was set before the attempt began (an error object reused here).
   */
  commitFloor: number;
};
