/** Private shell variables carry saved values past login profiles. Only the Agent receives the public names. */
const PREFIX = "MOSHI_AGENT_ENV_";
const NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/u;

function names(env: Readonly<Record<string, string>>): string[] {
  const keys = Object.keys(env);
  if (keys.some((key) => !NAME.test(key))) throw new Error("Invalid launch environment name");
  return keys;
}

export function privateLaunchEnvironment(env: Readonly<Record<string, string>>): Record<string, string> {
  return Object.fromEntries(names(env).map((name) => [`${PREFIX}${name}`, env[name]]));
}

/** The shell expands private variables at execution; terminal input and scrollback contain no saved values. */
export function withPrivateLaunchEnvironment(command: string, env: Readonly<Record<string, string>>): string {
  const assignments = names(env).map((name) => `${name}="\${${PREFIX}${name}}"`);
  return assignments.length ? `env ${assignments.join(" ")} ${command}` : command;
}
