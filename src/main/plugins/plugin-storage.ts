/*
 * The key-value store follows Orca (https://github.com/stablyai/orca) 0f25432f,
 * src/main/plugins/storage/plugin-storage-store.ts with the caps of
 * src/shared/plugins/workers/plugin-host-api-storage-schemas.ts: one JSON file per plugin, each
 * value at most 256 KiB, 5 MiB and 1024 keys in all. Large data goes in the plugin's data directory.
 * Copyright (c) 2026 Lovecast Inc. Licensed under the MIT License; see THIRD_PARTY_NOTICES.md.
 */
import { join } from "node:path";
import { PluginCallError } from "../../shared/plugins/plugin-protocol";
import { PLUGIN_STORAGE_MAX_KEYS, PLUGIN_STORAGE_TOTAL_MAX_BYTES, PLUGIN_STORAGE_VALUE_MAX_BYTES } from "../../shared/plugins/plugin-host-methods";
import { readPluginRecord, writePluginJson } from "./plugin-json-file";

export class PluginKvStore {
  private readonly file: string;
  private values?: Record<string, unknown>;
  private loading?: Promise<Record<string, unknown>>;
  private tail: Promise<void> = Promise.resolve();
  private pending = 0;

  constructor(directory: string) {
    this.file = join(directory, "storage.json");
  }

  settled(): Promise<void> {
    return this.tail;
  }

  async get(key: string): Promise<unknown> {
    await this.tail;
    const values = await this.read();
    return Object.prototype.hasOwnProperty.call(values, key) ? values[key] : undefined;
  }

  private async read(): Promise<Record<string, unknown>> {
    if (!this.values) {
      const loaded = await (this.loading ??= readPluginRecord(this.file).finally(() => { this.loading = undefined; }));
      this.values ??= loaded;
    }
    return this.values;
  }

  /** Only publish acknowledged writes. Serialize read-modify-write so concurrent
   * calls cannot overwrite each other, including during an idle worker drain. */
  async set(key: string, value: unknown): Promise<void> {
    if (this.pending >= 64) throw new PluginCallError("rate_limited", "插件存储写入队列已满");
    let encoded: string | undefined;
    if (value !== undefined) {
      try { encoded = JSON.stringify(value); } catch { throw new PluginCallError("invalid_params", "值无法保存为 JSON"); }
      if (encoded === undefined) throw new PluginCallError("invalid_params", "值无法保存为 JSON");
      if (Buffer.byteLength(encoded) > PLUGIN_STORAGE_VALUE_MAX_BYTES) throw new PluginCallError("too_large", "单个值超过 256 KiB");
    }
    this.pending++;
    const write = this.tail.then(async () => {
      const values = { ...await this.read() };
      if (encoded === undefined) delete values[key];
      else Object.defineProperty(values, key, { value: JSON.parse(encoded), enumerable: true, configurable: true });
      if (Object.keys(values).length > PLUGIN_STORAGE_MAX_KEYS) throw new PluginCallError("too_large", "键超过 1024 个");
      const json = JSON.stringify(values);
      if (Buffer.byteLength(json) > PLUGIN_STORAGE_TOTAL_MAX_BYTES) throw new PluginCallError("too_large", "存储总量超过 5 MiB");
      await writePluginJson(this.file, json);
      this.values = values;
    }).finally(() => { this.pending--; });
    this.tail = write.catch(() => undefined);
    return write;
  }
}
