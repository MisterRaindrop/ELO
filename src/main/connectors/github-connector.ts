// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// GitHub as the connectors page shows it: every account gh is logged in to, per host (github.com and
// GitHub Enterprise), and the orgs they reach — found by Refresh through each account, or added by
// hand (an org behind SSO may not list). A Bot can follow PR events only in some orgs, and act as one
// of these accounts.
import type { GitHubAccountView, GitHubConnectorView } from "../../shared/bot-connectors";
import type { ConnectorStore } from "./ConnectorStore";
import type { GitHubCli } from "./github-cli";

export interface GitHubConnectorOptions {
  cli: Pick<GitHubCli, "authStatus" | "orgs">;
  store: ConnectorStore;
  now?: () => number;
}

export class GitHubConnector {
  private status: { ghAvailable: boolean; accounts: GitHubAccountView[]; error: string | null; checkedAt: number | null } = { ghAvailable: false, accounts: [], error: null, checkedAt: null };
  private refreshing?: Promise<GitHubConnectorView>;
  private readingAccounts?: Promise<GitHubConnectorView>;

  constructor(private readonly options: GitHubConnectorOptions) {}

  view(): GitHubConnectorView {
    return { ...this.status, orgs: this.options.store.orgs() };
  }

  /** Whether gh's logins were read at least once. */
  checked(): boolean {
    return this.status.checkedAt !== null;
  }

  /** The user's own logins on a host: their comments are the user's. */
  ownLogins(host: string): string[] {
    return this.status.accounts.filter((account) => account.host === host.toLowerCase()).map((account) => account.user.toLowerCase());
  }

  /** Reads gh's logins again and each keyring account's orgs; orgs found before but not now go, typed ones stay. */
  refresh(): Promise<GitHubConnectorView> {
    this.refreshing ??= this.read(true).finally(() => { this.refreshing = undefined; });
    return this.refreshing;
  }

  /** Only gh's logins (a local command), as Moshi starts: orgs are asked of GitHub on Refresh alone. */
  readAccounts(): Promise<GitHubConnectorView> {
    this.readingAccounts ??= this.read(false).finally(() => { this.readingAccounts = undefined; });
    return this.readingAccounts;
  }

  private async read(withOrgs: boolean): Promise<GitHubConnectorView> {
    const status = await this.options.cli.authStatus();
    if (!withOrgs) {
      this.status = { ghAvailable: status.ghAvailable, accounts: status.accounts, error: status.error, checkedAt: this.options.now?.() ?? Date.now() };
      return this.view();
    }
    const errors: string[] = status.error ? [status.error] : [];
    const keep = new Set<string>();
    for (const account of status.accounts.filter((entry) => entry.source === "keyring")) {
      try {
        for (const login of await this.options.cli.orgs(account)) {
          keep.add(`${account.host}/${login.toLowerCase()}`);
          this.options.store.saveOrg({ host: account.host, login, source: "found", account: account.user });
        }
      } catch (error) {
        // An account whose orgs couldn't be read keeps what it found before.
        for (const org of this.options.store.orgs()) if (org.account === account.user && org.host === account.host) keep.add(`${org.host}/${org.login.toLowerCase()}`);
        errors.push(`${account.user}@${account.host}：${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (status.ghAvailable) this.options.store.pruneFoundOrgs(keep);
    this.status = { ghAvailable: status.ghAvailable, accounts: status.accounts, error: errors.length ? errors.join("\n") : null, checkedAt: this.options.now?.() ?? Date.now() };
    return this.view();
  }

  addOrg(hostInput: unknown, loginInput: unknown): GitHubConnectorView {
    const host = typeof hostInput === "string" && hostInput.trim() ? hostInput.trim().toLowerCase() : "github.com";
    const login = typeof loginInput === "string" ? loginInput.trim().replace(/^@/u, "").replace(/^https:\/\/[^/]+\//u, "").replace(/\/+$/u, "") : "";
    if (!/^[a-z0-9.-]+(?::\d+)?$/u.test(host) || !/^[\w.-]{1,100}$/u.test(login)) throw new Error("请填写组织名，例如 example-org");
    this.options.store.saveOrg({ host, login, source: "added", account: null });
    return this.view();
  }

  removeOrg(hostInput: unknown, loginInput: unknown): GitHubConnectorView {
    if (typeof hostInput === "string" && typeof loginInput === "string") this.options.store.removeOrg(hostInput.toLowerCase(), loginInput);
    return this.view();
  }
}
