import type { AgentInfo, AgentSessionInfo, AgentStatus, HandedOverSessionInfo } from "@shared/agent/agent.types";
import type { ConnectProfile, SessionStatus } from "@shared/sftp/sftp.types";
import type { AgentAccessLevel } from "@shared/prefs/prefs.types";
import type { AgentPrompter } from "./agent-prompter";
import type { Favorite } from "@shared/favorite/favorite.types";
import { randomUUID } from "crypto";

/** An agent session with no request and no unfinished transfer for this long closes. */
export const AGENT_SESSION_IDLE_MS = 10 * 60 * 1000;

/** A refusal or failure reported back to the agent as the tool's error text. */
export class AgentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgentError";
  }
}

export const READ_ONLY_MESSAGE =
  "Crane's Agent access is set to Read-only, so this change isn't allowed. The user can change it in Crane → Settings → Agent access.";

export interface AgentHubDeps {
  /** Read on every request, so a level change applies to the next one. */
  level(): AgentAccessLevel;
  favorites: { list(): Favorite[]; get(id: string): Favorite | null };
  /** The connect profile for a favorite; throws with code ENOSECRET when a secret is missing. */
  profileFor(favorite: Favorite, oneTimeSecret?: string): ConnectProfile;
  sessions: {
    connect(profile: ConnectProfile): Promise<{ sessionId: string; initialPath: string }>;
    disconnect(sessionId: string): void;
    /** Null once the session no longer exists. */
    status(sessionId: string): SessionStatus | null;
  };
  /** Unfinished transfers that read from or write to a session. */
  unfinishedUsing(sessionId: string): number;
  prompter: AgentPrompter;
  /** Something the toolbar indicator or Settings shows has changed. */
  onChange(): void;
  log(message: string): void;
  now?(): number;
  idleMs?: number;
}

export interface OwnedSession {
  sessionId: string;
  favoriteId: string;
  favoriteName: string;
  initialPath: string;
  lastUsedAt: number;
}

interface AgentRecord {
  id: string;
  name: string;
  connectedAt: number;
  allowedUntilDisconnect: boolean;
  sessions: Map<string, OwnedSession>;
  /** Closes the agent's connection; set by the socket server. */
  close: () => void;
}

/** What an agent asks to change, as the user will see it. */
export interface ChangeRequest {
  action: string;
  details?: string[];
}

function errorCode(err: unknown): string | undefined {
  return err !== null && typeof err === "object" && "code" in err && typeof err.code === "string" ? err.code : undefined;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * The agents connected to Crane, the sessions each one owns, and the rules
 * they all go through: the access level, hidden favorites, session ownership,
 * idle closing, and handover when an agent leaves.
 */
export class AgentHub {
  private readonly agents = new Map<string, AgentRecord>();
  private readonly handedOver = new Map<string, OwnedSession & { agentName: string }>();
  private readonly now: () => number;
  private readonly idleMs: number;

  constructor(private readonly deps: AgentHubDeps) {
    this.now = deps.now ?? Date.now;
    this.idleMs = deps.idleMs ?? AGENT_SESSION_IDLE_MS;
  }

  register(name: string, close: () => void = () => {}): string {
    const id = randomUUID();
    const clean = name.trim().slice(0, 80) || "Agent";
    this.agents.set(id, {
      id,
      name: clean,
      connectedAt: this.now(),
      allowedUntilDisconnect: false,
      sessions: new Map(),
      close,
    });
    this.deps.log(`Agent connected: ${clean}`);
    this.deps.onChange();
    return id;
  }

  /** The agent's client sent its name after connecting. */
  rename(agentId: string, name: string): void {
    const agent = this.agents.get(agentId);
    const clean = name.trim().slice(0, 80);
    if (!agent || !clean || agent.name === clean) return;
    agent.name = clean;
    this.deps.onChange();
  }

  name(agentId: string): string {
    return this.mustAgent(agentId).name;
  }

  has(agentId: string): boolean {
    return this.agents.has(agentId);
  }

  /**
   * The agent left, or the user disconnected it. Its pending prompts are
   * refused; sessions with unfinished transfers pass to the user; the rest close.
   */
  unregister(agentId: string): void {
    const agent = this.agents.get(agentId);
    if (!agent) return;
    this.agents.delete(agentId);
    this.deps.prompter.cancelOwner(agentId);
    let handed = 0;
    for (const session of agent.sessions.values()) {
      if (this.deps.unfinishedUsing(session.sessionId) > 0) {
        this.handedOver.set(session.sessionId, { ...session, agentName: agent.name });
        handed++;
      } else {
        this.deps.sessions.disconnect(session.sessionId);
      }
    }
    this.deps.log(
      `Agent disconnected: ${agent.name}${handed ? ` (${handed} session${handed === 1 ? "" : "s"} handed over)` : ""}`,
    );
    this.deps.onChange();
  }

  /** User-initiated: close the agent's connection, then hand over as on any disconnect. */
  disconnect(agentId: string): void {
    const agent = this.agents.get(agentId);
    if (!agent) return;
    try {
      agent.close();
    } catch {
      // The transport may already be gone.
    }
    this.unregister(agentId);
  }

  disconnectAll(): void {
    for (const id of [...this.agents.keys()]) this.disconnect(id);
  }

  agentCount(): number {
    return this.agents.size;
  }

  // ── Permission gate ──────────────────────────────────────────────

  /**
   * Resolves when the change may go ahead; throws AgentError otherwise.
   * Read-only refuses every change, Full access allows it, and Ask for
   * changes asks the user unless they allowed this agent until it disconnects.
   */
  async authorize(agentId: string, change: ChangeRequest): Promise<void> {
    const agent = this.mustAgent(agentId);
    const level = this.deps.level();
    if (level === "readOnly") throw new AgentError(READ_ONLY_MESSAGE);
    if (level === "full" || agent.allowedUntilDisconnect) {
      this.deps.log(`Agent ${agent.name}: ${change.action}`);
      return;
    }
    const answer = await this.deps.prompter.ask(agentId, {
      kind: "approve",
      agentName: agent.name,
      action: change.action,
      details: change.details ?? [],
    });
    if (!this.agents.has(agentId)) throw new AgentError("The agent disconnected before the user answered.");
    if (answer?.kind !== "approve" || answer.approval === "deny") {
      this.deps.log(`Agent ${agent.name}: refused ${change.action}`);
      throw new AgentError(
        answer === null
          ? "The user didn't allow this change in time, or Crane's window isn't open."
          : "The user denied this change.",
      );
    }
    if (answer.approval === "agent") {
      agent.allowedUntilDisconnect = true;
      this.deps.onChange();
    }
    this.deps.log(`Agent ${agent.name}: ${change.action}`);
  }

  // ── Favorites ────────────────────────────────────────────────────

  visibleFavorites(): Favorite[] {
    return this.deps.favorites.list().filter((favorite) => !favorite.hiddenFromAgents);
  }

  isVisibleFavorite(id: string): boolean {
    const favorite = this.deps.favorites.get(id);
    return !!favorite && !favorite.hiddenFromAgents;
  }

  /** A hidden favorite reads as missing, so an agent can't learn that it exists. */
  favorite(id: string): Favorite {
    const favorite = this.deps.favorites.get(id);
    if (!favorite || favorite.hiddenFromAgents) throw new AgentError(`No favorite with id ${id}.`);
    return favorite;
  }

  // ── Sessions ─────────────────────────────────────────────────────

  /**
   * Open a session to a visible favorite. A missing password or key passphrase
   * is asked for in Crane once and never saved; agents never pass secrets.
   */
  async connect(agentId: string, favoriteId: string): Promise<OwnedSession> {
    const agent = this.mustAgent(agentId);
    const favorite = this.favorite(favoriteId);
    let profile: ConnectProfile;
    try {
      profile = this.deps.profileFor(favorite);
    } catch (err) {
      if (errorCode(err) !== "ENOSECRET" || favorite.authMethod !== "password") {
        throw new AgentError(
          `Can't connect to ${favorite.name}: ${errorMessage(err)}. The user can fix the favorite in Crane.`,
        );
      }
      profile = this.deps.profileFor(favorite, await this.askSecret(agent, favorite, "Password"));
    }
    let result: { sessionId: string; initialPath: string };
    try {
      result = await this.deps.sessions.connect(profile);
    } catch (err) {
      const needsPassphrase =
        favorite.authMethod === "key" && /passphrase/i.test(errorMessage(err)) && profile.auth.method === "key";
      if (!needsPassphrase) throw new AgentError(`Can't connect to ${favorite.name}: ${errorMessage(err)}`);
      const passphrase = await this.askSecret(agent, favorite, "Key passphrase");
      result = await this.deps.sessions.connect(this.deps.profileFor(favorite, passphrase));
    }
    if (!this.agents.has(agentId)) {
      this.deps.sessions.disconnect(result.sessionId);
      throw new AgentError("The agent disconnected while connecting.");
    }
    const owned: OwnedSession = {
      sessionId: result.sessionId,
      favoriteId: favorite.id,
      favoriteName: favorite.name,
      initialPath: result.initialPath,
      lastUsedAt: this.now(),
    };
    agent.sessions.set(owned.sessionId, owned);
    this.deps.log(`Agent ${agent.name}: connected to ${favorite.name}`);
    this.deps.onChange();
    return owned;
  }

  private async askSecret(agent: AgentRecord, favorite: Favorite, label: "Password" | "Key passphrase"): Promise<string> {
    const answer = await this.deps.prompter.ask(agent.id, {
      kind: "secret",
      agentName: agent.name,
      favoriteName: favorite.name,
      label,
    });
    if (answer?.kind !== "secret" || !answer.secret) {
      throw new AgentError(
        `${favorite.name} needs a ${label.toLowerCase()}, and the user didn't enter one. Ask them to enter it in Crane, or to save it in the favorite.`,
      );
    }
    return answer.secret;
  }

  /** The agent's own session; any other id, including another agent's, is unknown. */
  use(agentId: string, sessionId: string): OwnedSession {
    const session = this.mustAgent(agentId).sessions.get(sessionId);
    if (!session) throw new AgentError(`No session with id ${sessionId}. Use connect to open one.`);
    if (this.deps.sessions.status(sessionId) === null) {
      this.mustAgent(agentId).sessions.delete(sessionId);
      this.deps.onChange();
      throw new AgentError(`Session ${sessionId} has closed. Use connect to open a new one.`);
    }
    // The user may hide the favorite while the session is open.
    if (!this.isVisibleFavorite(session.favoriteId)) throw new AgentError(`No session with id ${sessionId}.`);
    session.lastUsedAt = this.now();
    return session;
  }

  sessionsOf(agentId: string): OwnedSession[] {
    return [...this.mustAgent(agentId).sessions.values()];
  }

  /** Close an agent's session; one with unfinished transfers passes to the user instead. */
  closeSession(agentId: string, sessionId: string): "closed" | "handedOver" {
    const agent = this.mustAgent(agentId);
    const session = this.use(agentId, sessionId);
    agent.sessions.delete(sessionId);
    if (this.deps.unfinishedUsing(sessionId) > 0) {
      this.handedOver.set(sessionId, { ...session, agentName: agent.name });
      this.deps.onChange();
      return "handedOver";
    }
    this.deps.sessions.disconnect(sessionId);
    this.deps.onChange();
    return "closed";
  }

  /** True when the session belongs to an agent or was handed over; panes never show these. */
  isAgentSession(sessionId: string): boolean {
    if (this.handedOver.has(sessionId)) return true;
    for (const agent of this.agents.values()) if (agent.sessions.has(sessionId)) return true;
    return false;
  }

  /** Close agent sessions idle past the limit; a session with unfinished transfers stays. */
  sweepIdle(): void {
    const cutoff = this.now() - this.idleMs;
    let changed = false;
    for (const agent of this.agents.values()) {
      for (const session of [...agent.sessions.values()]) {
        if (session.lastUsedAt > cutoff) continue;
        if (this.deps.unfinishedUsing(session.sessionId) > 0) continue;
        agent.sessions.delete(session.sessionId);
        this.deps.sessions.disconnect(session.sessionId);
        this.deps.log(`Agent ${agent.name}: closed idle session to ${session.favoriteName}`);
        changed = true;
      }
    }
    if (changed) this.deps.onChange();
  }

  /** A transfer settled: close handed-over sessions that have no unfinished transfer left. */
  transferSettled(): void {
    let changed = false;
    for (const [sessionId] of [...this.handedOver]) {
      if (this.deps.unfinishedUsing(sessionId) > 0) continue;
      this.handedOver.delete(sessionId);
      this.deps.sessions.disconnect(sessionId);
      changed = true;
    }
    // Counts in the indicator change as transfers finish.
    if (changed || this.agents.size > 0) this.deps.onChange();
  }

  /** A session's status changed; forget it once it no longer exists. */
  sessionStatusChanged(sessionId: string): void {
    if (!this.isAgentSession(sessionId)) return;
    if (this.deps.sessions.status(sessionId) === null) {
      this.handedOver.delete(sessionId);
      for (const agent of this.agents.values()) agent.sessions.delete(sessionId);
    }
    this.deps.onChange();
  }

  // ── Status ───────────────────────────────────────────────────────

  private sessionInfo(session: OwnedSession): AgentSessionInfo {
    return {
      sessionId: session.sessionId,
      favoriteId: session.favoriteId,
      favoriteName: session.favoriteName,
      status: this.deps.sessions.status(session.sessionId) ?? "disconnected",
      transfers: this.deps.unfinishedUsing(session.sessionId),
    };
  }

  status(state: { enabled: boolean; listening: boolean; error?: string }): AgentStatus {
    const agents: AgentInfo[] = [...this.agents.values()].map((agent) => ({
      id: agent.id,
      name: agent.name,
      connectedAt: agent.connectedAt,
      allowedUntilDisconnect: agent.allowedUntilDisconnect,
      sessions: [...agent.sessions.values()].map((session) => this.sessionInfo(session)),
    }));
    const handedOver: HandedOverSessionInfo[] = [...this.handedOver.values()].map((session) => ({
      ...this.sessionInfo(session),
      agentName: session.agentName,
    }));
    return {
      enabled: state.enabled,
      listening: state.listening,
      ...(state.error ? { error: state.error } : {}),
      level: this.deps.level(),
      agents,
      handedOver,
    };
  }

  private mustAgent(agentId: string): AgentRecord {
    const agent = this.agents.get(agentId);
    if (!agent) throw new AgentError("This agent is no longer connected to Crane.");
    return agent;
  }
}
