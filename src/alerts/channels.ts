// Channel lookup, per team, at delivery time. Routing is data in the control
// plane, not a file bundled into the router (contrast alerting's
// config/routing.yaml), so a channel added, rotated or deleted takes effect on
// the next delivery without a deploy.
import type { TeamStore } from "../store/types.js";
import type { ChannelType, DeliveryChannel } from "./types.js";

export interface ChannelSource {
  /**
   * The channels the team's monitor names, with their encrypted secrets, in the
   * monitor's order. Null when the team or the monitor no longer exists. A
   * channel the monitor names but the team no longer has is left out.
   */
  monitorChannels(team: string, monitor: string): Promise<DeliveryChannel[] | null>;
  /** Whether the team was deleted; false for a team that lives without the monitor, or was never there. */
  teamDeleted(team: string): Promise<boolean>;
}

export interface MemoryTeam {
  channels: Record<string, { type: ChannelType; secret: string }>;
  /** Monitor name -> the channel names it delivers to. */
  monitors: Record<string, string[]>;
}

/**
 * The deployed ChannelSource: the control plane's TeamStore, through its
 * narrow ciphertext-only routing read. The team slug is the canonical team key
 * in lookout.alert.v1 and in every state key; if teams ever become renamable
 * or reusable, an immutable team id replaces it in producers, state and
 * consumers together.
 */
export class TeamStoreChannelSource implements ChannelSource {
  constructor(private readonly teams: Pick<TeamStore, "monitorRoutes" | "teamDeleted">) {}

  monitorChannels(team: string, monitor: string): Promise<DeliveryChannel[] | null> {
    return this.teams.monitorRoutes(team, monitor);
  }

  teamDeleted(team: string): Promise<boolean> {
    return this.teams.teamDeleted(team);
  }
}

/** In-memory ChannelSource for tests and local runs. */
export class MemoryChannelSource implements ChannelSource {
  constructor(
    readonly teams: Record<string, MemoryTeam> = {},
    readonly deleted = new Set<string>(),
  ) {}

  async teamDeleted(team: string): Promise<boolean> {
    return this.deleted.has(team);
  }

  async monitorChannels(team: string, monitor: string): Promise<DeliveryChannel[] | null> {
    const t = Object.hasOwn(this.teams, team) ? this.teams[team] : undefined;
    const names = t && Object.hasOwn(t.monitors, monitor) ? t.monitors[monitor] : undefined;
    if (!t || !names) return null;
    return names
      .filter((n) => Object.hasOwn(t.channels, n))
      .map((n) => ({ name: n, type: t.channels[n].type, secret: t.channels[n].secret }));
  }
}
