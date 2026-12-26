export const steps = ['model', 'approvals', 'starter-pack', 'finish'] as const;

export interface Choice {
  id: string;
  name: string;
  models: string[];
  ready: boolean;
  key: boolean;
  signIn: boolean;
  external: boolean;
  /** Where the user makes a key. */
  keysUrl?: string;
}
export interface SetupOptions {
  providers: Choice[];
  modes: string[];
}
export interface Selection {
  provider: string;
  model: string;
  mode: string;
}
