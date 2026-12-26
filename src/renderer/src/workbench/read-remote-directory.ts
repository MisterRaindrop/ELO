import { ipcChannels, type RemoteDirectoryListing } from "../../../shared/contracts";

let nextRequestId = 0;

/** Main scopes request IDs to the sender and host. Keep untracked callers on the legacy path. */
export async function readRemoteDirectory(
  hostId: string,
  path?: string,
  signal?: AbortSignal,
): Promise<RemoteDirectoryListing> {
  signal?.throwIfAborted();
  const requestId = signal ? `code-tree-${++nextRequestId}` : undefined;
  const cancel = () => {
    void window.moshi.invoke(ipcChannels.remoteDirectoryList, { hostId, requestId, cancel: true }).catch(() => {});
  };
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    const listing = await window.moshi.invoke<RemoteDirectoryListing>(
      ipcChannels.remoteDirectoryList,
      { hostId, ...(path ? { path } : {}), ...(requestId ? { requestId } : {}) },
    );
    signal?.throwIfAborted();
    if (!listing || typeof listing.path !== "string" || !Array.isArray(listing.entries)) {
      throw new Error("Remote directory returned an invalid response");
    }
    return listing;
  } finally {
    signal?.removeEventListener("abort", cancel);
  }
}
