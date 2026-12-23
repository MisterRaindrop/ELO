import { createContext, memo, useContext, type ComponentProps } from "react";
import type { AppSnapshot } from "../../../shared/contracts";
import { AutopilotWorkspace } from "../autopilot/AutopilotWorkspace";
import { BotWorkspace } from "../bot/BotWorkspace";

export const TasksContext = createContext<AppSnapshot["tasks"]>([]);
export const StagesContext = createContext<AppSnapshot["stages"]>([]);

export const TaskAutopilotWorkspace = memo(function TaskAutopilotWorkspace(
  props: Omit<ComponentProps<typeof AutopilotWorkspace>, "tasks">,
) {
  const tasks = useContext(TasksContext);
  return <AutopilotWorkspace {...props} tasks={tasks} />;
});

export const TaskBotWorkspace = memo(function TaskBotWorkspace(
  props: Omit<ComponentProps<typeof BotWorkspace>, "tasks" | "stages">,
) {
  const tasks = useContext(TasksContext);
  const stages = useContext(StagesContext);
  return <BotWorkspace {...props} tasks={tasks} stages={stages} />;
});
