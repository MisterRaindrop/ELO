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
import { isRecord, JsonFile } from "./plugin-json-file";

export class PluginKvStore {
  private readonly file: JsonFile<Record<string, unknown>>;

  constructor(directory: string) {
    this.file = new JsonFile(join(directory, "storage.json"), () => ({}), (value) => isRecord(value) ? value : undefined);
  }

  get(key: string): unknown {
    const values = this.file.read();
    return Object.prototype.hasOwnProperty.call(values, key) ? values[key] : undefined;
  }

  /** `undefined` removes the key. Values must survive JSON (no functions, no cycles). */
  set(key: string, value: unknown): void {
    const values = { ...this.file.read() };
    if (value === undefined) {
      delete values[key];
    } else {
      let encoded: string | undefined;
      try { encoded = JSON.stringify(value); } catch { throw new PluginCallError("invalid_params", "值无法保存为 JSON"); }
      if (encoded === undefined) throw new PluginCallError("invalid_params", "值无法保存为 JSON");
      if (Buffer.byteLength(encoded) > PLUGIN_STORAGE_VALUE_MAX_BYTES) throw new PluginCallError("too_large", "单个值超过 256 KiB");
      values[key] = JSON.parse(encoded) as unknown;
      if (Object.keys(values).length > PLUGIN_STORAGE_MAX_KEYS) throw new PluginCallError("too_large", "键超过 1024 个");
      if (Buffer.byteLength(JSON.stringify(values)) > PLUGIN_STORAGE_TOTAL_MAX_BYTES) throw new PluginCallError("too_large", "存储总量超过 5 MiB");
    }
    this.file.write(values);
  }
}
