// Electron wraps remote exceptions in an IPC error, usually leaving only the message.
// Prefer permanent causes when a nested transport error also mentions a timeout.
export function isTransientTerminalError(message: string): boolean {
  if (/authentication failed|permission denied|host key verification|private key|keychain|session (?:has )?(?:ended|not found|does not exist)|no such session|can't find session|posix_spawnp|out of pty devices|device not configured/iu.test(message)) return false;
  return /\b(?:E(?:CONNRESET|CONNABORTED|CONNREFUSED|TIMEDOUT|NETDOWN|NETRESET|NETUNREACH|HOSTDOWN|HOSTUNREACH|PIPE|AI_AGAIN)|ERR_NETWORK_CHANGED|ERR_INTERNET_DISCONNECTED)\b/iu.test(message)
    || /\b(?:network (?:has )?changed|network is (?:down|unreachable)|no route to host|host is unreachable|socket hang up|broken pipe|temporary failure in name resolution)\b/iu.test(message)
    || /\b(?:connection|connect|uplink|ssh command|ssh handshake|socket|rpc) (?:was )?(?:timed out|timeout|reset|refused|closed|aborted|lost|interrupted|disconnected)\b/iu.test(message);
}

export function terminalRetryDelay(attempt: number): number {
  // Stagger panes that lost the same VPN route. The cap includes jitter.
  const ceiling = Math.min(30_000, 1_500 * 2 ** attempt);
  return Math.round(ceiling * (0.8 + Math.random() * 0.2));
}
