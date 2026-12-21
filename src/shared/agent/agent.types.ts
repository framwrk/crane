import type { AgentAccessLevel } from "../prefs/prefs.types";
import type { SessionStatus } from "../sftp/sftp.types";

/** The user's answer to an "Ask for changes" request. */
export type AgentApproval = "deny" | "once" | "agent";

/** A change an agent wants to make, waiting on the user. */
export interface AgentApprovePrompt {
  kind: "approve";
  requestId: string;
  agentName: string;
  /** Short sentence, for example "Delete 2 items on Staging". */
  action: string;
  /** One line per item or fact the user should see before allowing. */
  details: string[];
}

/** A password or passphrase a favorite needs, asked once and never saved. */
export interface AgentSecretPrompt {
  kind: "secret";
  requestId: string;
  agentName: string;
  favoriteName: string;
  label: "Password" | "Key passphrase";
}

export type AgentPrompt = AgentApprovePrompt | AgentSecretPrompt;

export type AgentPromptAnswer = { kind: "approve"; approval: AgentApproval } | { kind: "secret"; secret: string | null };

export interface AgentSessionInfo {
  sessionId: string;
  favoriteId: string;
  favoriteName: string;
  status: SessionStatus;
  /** Unfinished transfers that use this session. */
  transfers: number;
}

export interface AgentInfo {
  id: string;
  /** The name the agent's client reported, for example "claude-code". */
  name: string;
  connectedAt: number;
  sessions: AgentSessionInfo[];
  /** The user chose "Allow for this agent until it disconnects". */
  allowedUntilDisconnect: boolean;
}

/** A session passed to the user after its agent left; it closes after its last transfer. */
export interface HandedOverSessionInfo extends AgentSessionInfo {
  agentName: string;
}

export interface AgentStatus {
  enabled: boolean;
  /** True while the socket accepts agents. */
  listening: boolean;
  /** Why the socket isn't listening while Agent access is on. */
  error?: string;
  level: AgentAccessLevel;
  agents: AgentInfo[];
  handedOver: HandedOverSessionInfo[];
}

/** Copy-ready lines for adding Crane to an agent app. */
export interface AgentSetup {
  command: string;
  args: string[];
  /** Only set in development builds, where the shim isn't packaged. */
  env?: Record<string, string>;
  socketPath: string;
  claudeCode: string;
  claudeDesktop: string;
}

/** What the renderer tells main about one pane, for the get_panes tool. */
export interface PaneReport {
  side: "left" | "right";
  active: boolean;
  kind: "local" | "remote" | "none";
  path: string;
  /** Remote panes opened from a favorite. */
  favoriteId?: string;
}
