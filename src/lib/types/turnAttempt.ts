/**
 * One attempt at a generate() or stream() turn, as the restart guard sees it.
 * Every tool execution that starts inside it counts here and in each enclosing
 * attempt, so a layer that would restart the turn can tell a tool already ran.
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
  /** Set when the attempt ended in an error: work still queued for it must not start a tool. */
  abandoned?: boolean;
};
