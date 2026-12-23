/** Current Peek results and open buffers must stay resolvable; retain only a few older previews. */
export function prunePeekModelCache(
  keys: string[], openKeys: ReadonlySet<string>, resultKeys: ReadonlySet<string>, maxIdle = 12,
): { retained: string[]; evicted: string[] } {
  const previews = [...new Set(keys)].filter(key => !openKeys.has(key));
  const idle = previews.filter(key => !resultKeys.has(key));
  const evicted = idle.slice(0, Math.max(0, idle.length - maxIdle));
  const removed = new Set(evicted);
  return { retained: previews.filter(key => !removed.has(key)), evicted };
}
