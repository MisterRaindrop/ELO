import { randomUUID } from "node:crypto";
import type { CoreDatabase } from "../../core/database";

export type BudgetRootKind = "item" | "schedule_run" | "webhook" | "task" | "owner_turn";

export interface EnsureBudgetInput {
  rootKind: BudgetRootKind;
  rootId: string;
  maxTurns?: number;
  maxFixAttempts?: number;
}

export interface ActionBudget {
  id: string;
  rootKind: BudgetRootKind;
  rootId: string;
  maxTurns: number;
  usedTurns: number;
  maxFixAttempts: number;
  usedFixAttempts: number;
  state: "open" | "exhausted" | "closed";
  updatedAt: number;
}

export class ActionBudgetExhaustedError extends Error {
  readonly code = "ACTION_BUDGET_EXHAUSTED";

  constructor(readonly budgetId: string) {
    super(`Action budget exhausted: ${budgetId}`);
    this.name = "ActionBudgetExhaustedError";
  }
}

const columns = `
  id, root_kind AS rootKind, root_id AS rootId, max_turns AS maxTurns, used_turns AS usedTurns,
  max_fix_attempts AS maxFixAttempts, used_fix_attempts AS usedFixAttempts, state, updated_at AS updatedAt`;

export class BudgetStore {
  constructor(private readonly core: CoreDatabase, private readonly now: () => number = Date.now) {}

  ensureBudget({ rootKind, rootId, maxTurns = 20, maxFixAttempts = 2 }: EnsureBudgetInput): ActionBudget {
    if (!rootId.trim()) throw new Error("Expected a budget root id");
    if (![maxTurns, maxFixAttempts].every((limit) => Number.isSafeInteger(limit) && limit >= 0)) {
      throw new RangeError("Expected non-negative integer budget limits");
    }
    // A retry, even with different defaults, must never replenish or reopen the root.
    const inserted = this.core.db.prepare(`
      INSERT INTO bot_action_budgets (id, root_kind, root_id, max_turns, max_fix_attempts, state, updated_at)
      VALUES (?, ?, ?, ?, ?, 'open', ?) ON CONFLICT(root_kind, root_id) DO NOTHING RETURNING ${columns}
    `).get(randomUUID(), rootKind, rootId, maxTurns, maxFixAttempts, this.now());
    return (inserted ?? this.core.db.prepare(`
      SELECT ${columns} FROM bot_action_budgets WHERE root_kind = ? AND root_id = ?
    `).get(rootKind, rootId)) as unknown as ActionBudget;
  }

  get(budgetId: string): ActionBudget | undefined {
    return this.core.db.prepare(`SELECT ${columns} FROM bot_action_budgets WHERE id = ?`)
      .get(budgetId) as unknown as ActionBudget | undefined;
  }

  close(budgetId: string): void {
    this.core.db.prepare(`
      UPDATE bot_action_budgets SET state = 'closed', updated_at = ? WHERE id = ? AND state <> 'closed'
    `).run(this.now(), budgetId);
  }

  consumeTurn(budgetId: string): ActionBudget {
    return this.consume(budgetId, "turns");
  }

  consumeFixAttempt(budgetId: string): ActionBudget {
    return this.consume(budgetId, "fix_attempts");
  }

  /** Both counters trip the same breaker. Persist the last charge before signalling the limit. */
  private consume(budgetId: string, counter: "turns" | "fix_attempts"): ActionBudget {
    const row = this.core.db.prepare(`
      UPDATE bot_action_budgets SET
        used_${counter} = MIN(used_${counter} + 1, max_${counter}),
        state = CASE WHEN used_${counter} + 1 >= max_${counter} THEN 'exhausted' ELSE 'open' END,
        updated_at = ?
      WHERE id = ? AND state = 'open' RETURNING ${columns}
    `).get(this.now(), budgetId) as unknown as ActionBudget | undefined;
    if (!row || row.state === "exhausted") throw new ActionBudgetExhaustedError(budgetId);
    return row;
  }
}
