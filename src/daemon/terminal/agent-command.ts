// Parse just the executed program and launcher arguments, never agent names in prompts.
const RUNTIMES = new Set(['node', 'nodejs', 'bun', 'deno', 'npm', 'npx'])
export const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh'])
const AGENT_NAMES = new Set(['claude', 'codex', 'antigravity', 'agy', 'gemini', 'opencode', 'goose', 'aider', 'pi', 'kimi', 'qwen'])
const AGENT_PACKAGES: [string, RegExp][] = [
  ['codex', /(?:^|\/)@openai\/codex(?:\/bin\/codex\.js)?$/u],
  ['antigravity', /(?:^|\/)(?:@[^/]+\/)?antigravity-cli(?:\/(?:bin|dist)\/(?:agy|index|cli)(?:\.js)?)?$/u],
  ['gemini', /(?:^|\/)@google\/gemini-cli(?:\/dist\/index\.js)?$/u],
  ['opencode', /(?:^|\/)opencode-ai(?:\/bin\/opencode)?$/u],
  ['pi', /(?:^|\/)@mariozechner\/pi-coding-agent(?:\/dist\/(?:index|cli)\.js)?$/u],
  ['qwen', /(?:^|\/)@qwen-code\/qwen-code(?:\/(?:cli\.js|dist\/index\.js))?$/u],
  ['kimi', /(?:^|\/)kimi-cli(?:\/[^\s]+)?$/u]
]
export const basename = (word: string): string => word.slice(word.lastIndexOf('/') + 1)

export function commandWords(command: string): string[] {
  return [...command.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/gu)].map((match) => match[1] ?? match[2] ?? match[3])
}

function namedAgent(word: string): string | undefined {
  const name = basename(word)
  if (AGENT_NAMES.has(name)) return name === 'agy' ? 'antigravity' : name
  if (name === 'codex.js') return 'codex'
  if (/(?:^|\/)@anthropic-ai\/claude-code(?:\/cli\.js)?$/u.test(word)
    || /(?:^|\/)claude\/versions\/\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/u.test(word)) return 'claude'
  return AGENT_PACKAGES.find(([, pattern]) => pattern.test(word))?.[0]
}

const CODEX_VALUE_FLAGS = new Set(['-c', '--config', '-p', '--profile', '-C', '--cd', '-m', '--model', '-s', '--sandbox', '-a', '--ask-for-approval', '--enable', '--disable'])

// Only the first subcommand can name a server. Later words may be an exec prompt.
export function sharedCodexServer(words: readonly string[], start: number): boolean {
  for (let n = start; n < words.length; n++) {
    if (CODEX_VALUE_FLAGS.has(words[n])) { n++; continue }
    if (words[n].startsWith('-')) continue
    return words[n] === 'app-server' && !words.includes('--stdio', start)
  }
  return false
}

export function commandAgent(command: string): { agent?: string; wrapper: boolean; served?: boolean; hint?: string } {
  const words = commandWords(command)
  const identity = (agent: string | undefined, wrapper: boolean, index: number) => {
    if (basename(words[index]) === 'agent-router' && words[index + 1] === 'run') {
      // Count the launcher until its dedicated agent appears. Never search a later prompt for a target.
      for (let n = index + 2; n < words.length; n++) {
        const target = words[n]
        if (['--session', '--cwd', '-C', '--config', '--model', '--profile'].includes(target)) { n++; continue }
        if (target.startsWith('-')) continue
        if (target === 'codex' || target === 'claude') {
          return { agent: target, wrapper: true, served: false, hint: 'agent-router run ' + target }
        }
        break
      }
    }
    return { agent, wrapper, served: agent === 'codex' && sharedCodexServer(words, index + 1) }
  }
  const program = basename(words[0] ?? '')
  const direct = namedAgent(words[0] ?? '')
  if (direct || program === 'agent-router') return identity(direct, false, 0)
  if (SHELLS.has(program) && words[1] && namedAgent(words[1]) === 'antigravity') return identity('antigravity', true, 1)
  if (!RUNTIMES.has(program)) return { wrapper: false }
  // Inspect only the executed script/package, never a later prompt or filename argument.
  for (let index = 1; index < words.length; index += 1) {
    const word = words[index]
    const packageRunner = program === 'npm' || program === 'npx'
    if (['-e', '--eval', '--print'].includes(word) || (word === '-p' && !packageRunner)) break
    if (['-r', '--require', '--loader', '--import', '--package'].includes(word) || (word === '-p' && packageRunner)) { index += 1; continue }
    if (word.startsWith('-')) continue
    if ((program === 'npm' && word === 'exec') || (program === 'bun' && (word === 'x' || word === 'run'))
      || (program === 'deno' && word === 'run')) continue
    return identity(namedAgent(word), true, index)
  }
  return { wrapper: true }
}
