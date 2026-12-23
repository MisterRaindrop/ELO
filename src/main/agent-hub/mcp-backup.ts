// Scan the exact preimage covered by the writer's hash check, including other servers.
// Be conservative with escaped keys, JSONC, TOML inline tables and nested/dotted keys.
export function privateMcpConfig(text: string | null): boolean {
  return !!text && /\\[uU]|(?:^|[^a-z0-9])(?:env|environment|headers|http_headers|auth|cookie|bearer|token|secret|password|passwd|credential|api[_-]?key|access[_-]?key|private[_-]?key|sk-|gh[po]_|github_pat_|xox[bp]-|AIza)|[?&]key=|--key[=\s]|https?:\/\/[^\/\s@?#"]+@/iu.test(text);
}
