/**
 * One runtime per project folder, all with the same storage: chats in different
 * folders share one service and one list.
 */
import { existsSync, realpathSync } from 'node:fs';
import { loadConfig, type UasConfig } from '../../infrastructure/config/index.js';
import type { Approver } from '../../runtime/tool-executor.js';
import { buildProviderRouter, createRuntime, type UasRuntime } from '../../runtime/factory.js';
import type { StorageBackend } from '../../runtime/storage/index.js';

export class RuntimePool {
  private readonly others = new Map<string, UasRuntime>();
  private readonly storage: StorageBackend;
  /** The base folder's real path: a chat stores real paths, and `/tmp/x` can be a link to `/private/tmp/x`. */
  private readonly home: string;

  constructor(
    readonly base: UasRuntime,
    private readonly globalDir: string,
    private readonly approver: Approver | undefined
  ) {
    this.home = existsSync(base.cwd) ? realpathSync.native(base.cwd) : base.cwd;
    const s = base.storage;
    // Closing one folder's runtime must not close the storage of all.
    this.storage = {
      name: s.name,
      init: () => undefined,
      close: () => undefined,
      get: (key) => s.get(key),
      set: (key, value) => s.set(key, value),
      delete: (key) => s.delete(key),
      keys: (prefix) => s.keys(prefix),
      clear: () => s.clear(),
    };
  }

  private config(cwd: string): UasConfig {
    return loadConfig({ cwd, globalDir: this.globalDir });
  }

  get(cwd: string): UasRuntime {
    if (cwd === this.base.cwd || cwd === this.home) return this.base;
    let runtime = this.others.get(cwd);
    if (runtime === undefined) {
      const config = { ...this.config(cwd), homeDir: this.base.config.homeDir };
      runtime = createRuntime({
        cwd,
        config,
        provider: buildProviderRouter(config, undefined, this.base.copilot ? { copilot: this.base.copilot } : {}),
        storage: this.storage,
        ...(this.approver !== undefined ? { approver: this.approver } : {}),
      });
      this.others.set(cwd, runtime);
    }
    return runtime;
  }

  /** Settings changed: every folder uses the new ones. */
  reloadProviders(): void {
    for (const [cwd, r] of this.others) r.reloadProviders(this.config(cwd));
  }
  async reloadContent(): Promise<void> {
    for (const [cwd, r] of this.others) await r.reloadContent(this.config(cwd));
  }
  close(): void {
    for (const r of this.others.values()) r.close();
    this.others.clear();
  }
}
