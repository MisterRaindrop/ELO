/** A confirmed missing session, rather than a transport or authentication failure. */
export class TerminalSessionEndedError extends Error {
  constructor(message = "Session not found") {
    super(message);
    this.name = "TerminalSessionEndedError";
  }
}

/** The host connection changed while the terminal was opening. */
export class TerminalOpenCancelledError extends Error {
  constructor() {
    super("The connection was removed while it was opening");
    this.name = "TerminalOpenCancelledError";
  }
}
