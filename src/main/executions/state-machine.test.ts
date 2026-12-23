import { describe, expect, it } from "vitest";
import { terminalExecutionStates } from "../../shared/execution-contracts";
import { assertTransition, canTransition } from "./state-machine";

describe("execution state transitions", () => {
  it("accepts plan confirmation, approval, reconnection, and verification in a supervised run", () => {
    expect(() => {
      assertTransition("queued", "understanding");
      assertTransition("understanding", "waiting_user");
      assertTransition("waiting_user", "running");
      assertTransition("running", "waiting_approval");
      assertTransition("waiting_approval", "reconnecting");
      assertTransition("reconnecting", "waiting_approval");
      assertTransition("waiting_approval", "running");
      assertTransition("running", "verifying");
      assertTransition("verifying", "done");
    }).not.toThrow();
  });

  it("allows lightweight chat to finish directly and failed verification to return to work", () => {
    expect(canTransition("running", "done")).toBe(true);
    expect(canTransition("verifying", "running")).toBe(true);
    expect(canTransition("waiting_user", "waiting_user")).toBe(true);
  });

  it("reports a skipped planning step with both state names", () => {
    expect(canTransition("understanding", "done")).toBe(false);
    expect(() => assertTransition("understanding", "done"))
      .toThrow("Invalid execution transition: understanding → done");
  });

  it.each(terminalExecutionStates)("keeps %s terminal", (state) => {
    expect(canTransition(state, "queued")).toBe(false);
    expect(canTransition(state, "running")).toBe(false);
    expect(canTransition(state, state)).toBe(false);
  });
});
