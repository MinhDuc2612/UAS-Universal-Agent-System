/** UAS — What the Store sends to the app and the terminal. Types only. */

export interface PlanFinding {
  readonly severity: 'block' | 'warn';
  readonly message: string;
  readonly file: string;
  readonly line: number;
}

export interface PlanPart {
  readonly id: string;
  readonly kind: string;
  readonly name: string;
  readonly description: string;
  /** It can run commands on this computer, so it is added turned off. */
  readonly risky: boolean;
  /** `mcp` on the web: the site it talks to. */
  readonly site?: string;
  /** `mcp` on this computer: what it runs. */
  readonly runs?: string;
  readonly blocked?: string;
}

/** A value the user gives when they add a part. */
export interface PlanNeed {
  /** `<part id>|<name>`: the key in `values`. */
  readonly id: string;
  readonly part: string;
  readonly label: string;
  readonly secret: boolean;
}

/** The safety card. */
export interface AddPlan {
  readonly token: string;
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly from: string;
  readonly link?: string;
  readonly version: string;
  readonly parts: readonly PlanPart[];
  readonly can: { readonly run: boolean; readonly internet: boolean; readonly keys: readonly string[] };
  readonly signature: 'trusted' | 'unsigned' | 'untrusted';
  readonly license: string;
  /** False: no license UAS knows, or one that does not allow sharing. The user decides. */
  readonly licenseOk: boolean;
  readonly scan: { readonly ok: boolean; readonly findings: readonly PlanFinding[] };
  readonly needs: readonly PlanNeed[];
  /** Set when this is already added: what the new version changes. */
  readonly update?: {
    readonly added: readonly string[];
    readonly removed: readonly string[];
    readonly changed: readonly string[];
    readonly newRisks: readonly string[];
  };
}

/** A marketplace with several plugins: the user picks one first. */
export interface PluginChoice {
  readonly choose: readonly { readonly input: string; readonly name: string; readonly description: string }[];
}

export interface InstalledPart {
  readonly id: string;
  readonly kind: string;
  readonly name: string;
  readonly on: boolean;
  readonly risky: boolean;
}

export interface InstalledItem {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly from: string;
  /** What `GET /api/v1/store/logo/<…>` is asked for. */
  readonly logo?: string;
  readonly link?: string;
  readonly version: string;
  readonly license?: string;
  readonly on: boolean;
  readonly parts: readonly InstalledPart[];
  /** Why UAS does not use it now. */
  readonly blocked?: string;
  /** Added before the Store, or by `uas capability` or `uas mcp`. */
  readonly manual?: boolean;
  /** UAS added it by itself; `why` is the user's model's one-line reason. */
  readonly auto?: { readonly why: string; readonly at: string };
}

/** What the auto Store did. The app and the notch show it. `off`: its hooks or server wait for the user. */
export type AutoChange =
  | { readonly kind: 'added'; readonly name: string; readonly why: string; readonly off?: true }
  | { readonly kind: 'removed'; readonly name: string };

export interface CatalogItem {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly kinds: readonly string[];
  readonly category: string;
  readonly tags: readonly string[];
  readonly license: string;
  readonly homepage?: string | undefined;
  readonly popular?: boolean | undefined;
}

/** A server from the public MCP list. UAS has not checked it. */
export interface ServerHit {
  /** The Store id it gets when added. */
  readonly id: string;
  /** For the safety card: `mcp:<server name>`. */
  readonly input: string;
  readonly name: string;
  readonly description: string;
  /** The web host, or `npm <package>@<version>`. */
  readonly from: string;
  /** How many keys or values it needs. */
  readonly keys: number;
  /** Other makers' servers for the same app, shown under this one. */
  readonly others?: readonly ServerHit[] | undefined;
}

export interface CatalogPack {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly entries: readonly string[];
}
export interface CatalogList {
  readonly packs: readonly CatalogPack[];
  readonly entries: readonly CatalogItem[];
}
/** Web servers of a pack are turned on: the user saw their addresses and chose the pack. */
export const webParts = (plan: AddPlan): string[] =>
  plan.parts.filter((p) => p.site !== undefined && p.blocked === undefined).map((p) => p.id);
