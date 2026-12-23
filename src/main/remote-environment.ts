// Non-interactive SSH sessions on macOS do not inherit Homebrew's PATH.
// Keep the standard Linux locations as well so the same commands work on
// remote Linux hosts and Apple Silicon/Intel Macs.
export const remoteExecutablePath =
  "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";

export const remotePathPreamble = `export PATH='${remoteExecutablePath}'`;
