// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
import type { Session } from "electron";
import { getProxySessionApplicationReadiness } from "./proxy-settings";

/** Hold session requests until the newest proxy transition settles. */
export function installElectronProxyRequestGuard(proxySession: Session): void {
  proxySession.webRequest.onBeforeRequest((_details, callback) => {
    const readiness = getProxySessionApplicationReadiness(proxySession);
    const answer = (ready: boolean): void => callback(ready ? {} : { cancel: true });
    if (typeof readiness === "boolean") {
      answer(readiness);
    } else {
      void readiness.then(answer);
    }
  });
}
