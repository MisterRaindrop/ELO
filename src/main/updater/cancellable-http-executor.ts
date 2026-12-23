import { createWriteStream } from "node:fs";
import type { RequestOptions } from "node:http";
import { pipeline } from "node:stream/promises";
import type { Readable, Writable } from "node:stream";
import {
  CancellationError,
  configureRequestOptions,
  configureRequestUrl,
  DigestTransform,
  ProgressCallbackTransform,
  safeGetHeader,
  type DownloadOptions,
} from "builder-util-runtime";
import { ElectronHttpExecutor } from "electron-updater/out/electronHttpExecutor.js";

/**
 * electron-updater 6.8.11 / builder-util-runtime 9.7.0's full-file doDownload
 * never invokes its onCancel hook. Cancelling its promise alone leaves the
 * Electron request open. Keep its Electron session, proxy login, redirect/header
 * handling and digest transforms, but own the file pipeline so cancellation
 * aborts every redirected request and closes the file before cache cleanup.
 */
export class CancellableElectronHttpExecutor extends ElectronHttpExecutor {
  override async download(url: URL, destination: string, options: DownloadOptions): Promise<string> {
    const token = options.cancellationToken;
    const requests = new Set<Electron.ClientRequest>();
    const streams = new Set<Readable | Writable>();
    let transfer: Promise<void> | undefined;

    try {
      return await token.createPromise<string>((resolve, reject, onCancel) => {
        onCancel(() => {
          for (const stream of streams) {
            stream.destroy(new CancellationError());
          }
          for (const request of requests) request.abort();
        });

        const send = (requestOptions: RequestOptions, redirectCount: number): void => {
          if (token.cancelled) return;
          const request = this.createRequest(requestOptions, (response) => {
            if (token.cancelled) {
              response.destroy();
              request.abort();
              return;
            }
            if (response.statusCode >= 400) {
              response.destroy();
              reject(new Error(`Cannot download update: ${response.statusCode} ${response.statusMessage}`));
              return;
            }
            const sha2Header = safeGetHeader(response, "X-Checksum-Sha2");
            if (sha2Header != null && options.sha2 != null && sha2Header !== options.sha2) {
              response.destroy();
              reject(new Error("Update checksum header mismatch"));
              return;
            }

            const transforms = [];
            const length = safeGetHeader(response, "content-length");
            if (options.onProgress && length != null) {
              transforms.push(new ProgressCallbackTransform(Number(length), token, options.onProgress));
            }
            // Match builder-util-runtime's hex/base64 digest selection exactly.
            if (options.sha512 != null) {
              const hash = options.sha512;
              transforms.push(new DigestTransform(hash, "sha512", hash.length === 128 && !/[+Z=]/u.test(hash) ? "hex" : "base64"));
            } else if (options.sha2 != null) {
              transforms.push(new DigestTransform(options.sha2, "sha256", "hex"));
            }
            const file = createWriteStream(destination);
            const pipe = [response, ...transforms, file];
            for (const stream of pipe) streams.add(stream);
            transfer = pipeline(pipe);
            void transfer.then(() => resolve(destination), reject);
          });
          // Retain requests until download() settles: Electron's ClientRequest emits
          // "close" right after end() before the response arrives/completes, so
          // deleting on "close" would skip abort() while the transfer is still live.
          requests.add(request);
          this.addErrorAndTimeoutHandlers(request, reject, requestOptions.timeout);
          this.addRedirectHandlers(request, requestOptions, reject, redirectCount, (next) => send(next, redirectCount + 1));
          request.end();
        };

        const requestOptions: RequestOptions = { headers: options.headers || undefined, redirect: "manual" } as RequestOptions;
        configureRequestUrl(url, requestOptions);
        send(configureRequestOptions(requestOptions), 0);
      });
    } catch (error) {
      // CancellationToken rejects synchronously; pipeline destruction/file close
      // is asynchronous. AppUpdater must not clear/reuse the cache before it ends.
      for (const stream of streams) {
        stream.destroy();
      }
      for (const request of requests) request.abort();
      await transfer?.catch(() => undefined);
      throw error;
    } finally {
      requests.clear();
      streams.clear();
    }
  }
}
