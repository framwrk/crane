import { AgentError, AgentHub, READ_ONLY_MESSAGE } from "../src/main/services/agent/agent-hub";
import type { AgentPrompt, AgentPromptAnswer } from "../src/shared/agent/agent.types";
import { describe, expect, test } from "bun:test";
import type { AgentAccessLevel } from "../src/shared/prefs/prefs.types";
import { AgentPrompter } from "../src/main/services/agent/agent-prompter";
import type { ConnectProfile } from "../src/shared/sftp/sftp.types";
import type { Favorite } from "../src/shared/favorite/favorite.types";

function favorite(id: string, extra: Partial<Favorite> = {}): Favorite {
  return {
    id,
    name: `Server ${id}`,
    protocol: "sftp",
    host: `${id}.example.com`,
    port: 22,
    username: "me",
    authMethod: "password",
    secretStored: true,
    colorLabel: "none",
    sortOrder: 0,
    createdAt: 0,
    ...extra,
  };
}

interface Rig {
  hub: AgentHub;
  favorites: Favorite[];
  prompts: AgentPrompt[];
  profiles: ConnectProfile[];
  disconnected: string[];
  unfinished: Map<string, number>;
  setLevel: (next: AgentAccessLevel) => AgentAccessLevel;
  advance: (ms: number) => number;
}

function rig(
  options: { level?: AgentAccessLevel; window?: boolean; answer?: (p: AgentPrompt) => AgentPromptAnswer | null } = {},
): Rig {
  let level: AgentAccessLevel = options.level ?? "readOnly";
  let clock = 1_000_000;
  const favorites = [favorite("a"), favorite("b", { hiddenFromAgents: true }), favorite("c", { secretStored: false })];
  const live = new Set<string>();
  const unfinished = new Map<string, number>();
  const disconnected: string[] = [];
  const prompts: AgentPrompt[] = [];
  const profiles: ConnectProfile[] = [];
  let seq = 0;
  const prompter: AgentPrompter = new AgentPrompter({
    deliver: (prompt) => {
      if (options.window === false) return false;
      prompts.push(prompt);
      const answer = options.answer?.(prompt);
      if (answer !== undefined)
        queueMicrotask(() => (answer === null ? prompter.cancelAll() : prompter.respond(prompt.requestId, answer)));
      return true;
    },
    dismiss: () => {},
    timeoutMs: 50,
  });
  const hub = new AgentHub({
    level: () => level,
    favorites: { list: () => favorites, get: (id) => favorites.find((f) => f.id === id) ?? null },
    profileFor: (fav, secret) => {
      const stored = fav.secretStored ? "stored" : undefined;
      const password = secret ?? stored;
      if (!password) throw Object.assign(new Error("No stored password for this favorite"), { code: "ENOSECRET" });
      return {
        protocol: "sftp",
        host: fav.host,
        port: fav.port,
        username: fav.username,
        auth: { method: "password", password },
      };
    },
    sessions: {
      connect: async (profile) => {
        profiles.push(profile);
        const sessionId = `s${++seq}`;
        live.add(sessionId);
        return { sessionId, initialPath: "/home/me" };
      },
      disconnect: (id) => {
        live.delete(id);
        disconnected.push(id);
      },
      status: (id) => (live.has(id) ? "connected" : null),
    },
    unfinishedUsing: (id) => unfinished.get(id) ?? 0,
    prompter,
    onChange: () => {},
    log: () => {},
    now: () => clock,
    idleMs: 1000,
  });
  return {
    hub,
    favorites,
    prompts,
    profiles,
    disconnected,
    unfinished,
    setLevel: (next: AgentAccessLevel) => (level = next),
    advance: (ms: number) => (clock += ms),
  };
}

describe("permission gate", () => {
  test("read-only refuses every change without asking", async () => {
    const r = rig();
    const id = r.hub.register("claude-code");
    await expect(r.hub.authorize(id, { action: "Delete" })).rejects.toThrow(READ_ONLY_MESSAGE);
    expect(r.prompts).toEqual([]);
  });

  test("full access allows without asking", async () => {
    const r = rig({ level: "full" });
    const id = r.hub.register("x");
    await r.hub.authorize(id, { action: "Delete" });
    expect(r.prompts).toEqual([]);
  });

  test("ask: deny refuses, once allows only this change", async () => {
    let next: "deny" | "once" = "deny";
    const r = rig({ level: "ask", answer: () => ({ kind: "approve", approval: next }) });
    const id = r.hub.register("x");
    await expect(r.hub.authorize(id, { action: "Delete a" })).rejects.toThrow("denied");
    next = "once";
    await r.hub.authorize(id, { action: "Delete b" });
    expect(r.prompts.length).toBe(2);
    next = "deny";
    await expect(r.hub.authorize(id, { action: "Delete c" })).rejects.toBeInstanceOf(AgentError);
  });

  test("ask: allow for this agent stops asking that agent until it disconnects", async () => {
    const r = rig({ level: "ask", answer: () => ({ kind: "approve", approval: "agent" }) });
    const first = r.hub.register("x");
    await r.hub.authorize(first, { action: "one" });
    await r.hub.authorize(first, { action: "two" });
    expect(r.prompts.length).toBe(1);
    const other = r.hub.register("y");
    await r.hub.authorize(other, { action: "three" });
    expect(r.prompts.length).toBe(2);
  });

  test("ask: no window or no answer in time is a refusal", async () => {
    const closed = rig({ level: "ask", window: false });
    await expect(closed.hub.authorize(closed.hub.register("x"), { action: "a" })).rejects.toThrow("in time");
    const silent = rig({ level: "ask" });
    await expect(silent.hub.authorize(silent.hub.register("x"), { action: "a" })).rejects.toThrow("in time");
  });

  test("a level change applies to the next request", async () => {
    const r = rig({ level: "full" });
    const id = r.hub.register("x");
    await r.hub.authorize(id, { action: "a" });
    r.setLevel("readOnly");
    await expect(r.hub.authorize(id, { action: "b" })).rejects.toThrow(READ_ONLY_MESSAGE);
  });

  test("a prompt of the wrong kind counts as no answer", async () => {
    const r = rig({ level: "ask", answer: () => ({ kind: "secret", secret: "x" }) });
    await expect(r.hub.authorize(r.hub.register("x"), { action: "a" })).rejects.toThrow("in time");
  });
});

describe("favorites and sessions", () => {
  test("hidden favorites are invisible and read as missing", async () => {
    const r = rig();
    const id = r.hub.register("x");
    expect(r.hub.visibleFavorites().map((f) => f.id)).toEqual(["a", "c"]);
    expect(() => r.hub.favorite("b")).toThrow("No favorite with id b");
    await expect(r.hub.connect(id, "b")).rejects.toThrow("No favorite with id b");
  });

  test("a missing password is asked for once and never saved", async () => {
    const r = rig({ answer: (p) => (p.kind === "secret" ? { kind: "secret", secret: "typed" } : null) });
    const id = r.hub.register("x");
    const owned = await r.hub.connect(id, "c");
    expect(r.prompts[0]).toMatchObject({ kind: "secret", favoriteName: "Server c", label: "Password" });
    expect(r.profiles[0].auth).toEqual({ method: "password", password: "typed" });
    expect(owned.sessionId).toBe("s1");
  });

  test("a refused password prompt fails the connect", async () => {
    const r = rig({ answer: () => ({ kind: "secret", secret: null }) });
    await expect(r.hub.connect(r.hub.register("x"), "c")).rejects.toThrow("needs a password");
  });

  test("agents can't use each other's sessions", async () => {
    const r = rig();
    const one = r.hub.register("one");
    const two = r.hub.register("two");
    const owned = await r.hub.connect(one, "a");
    expect(r.hub.use(one, owned.sessionId).favoriteId).toBe("a");
    expect(() => r.hub.use(two, owned.sessionId)).toThrow("No session");
    expect(r.hub.isAgentSession(owned.sessionId)).toBe(true);
  });

  test("hiding a favorite while connected cuts the agent off from that session", async () => {
    const r = rig();
    const id = r.hub.register("x");
    const owned = await r.hub.connect(id, "a");
    r.favorites[0].hiddenFromAgents = true;
    expect(() => r.hub.use(id, owned.sessionId)).toThrow("No session");
  });
});

describe("handover and idle", () => {
  test("on disconnect, sessions with unfinished transfers pass to the user; others close", async () => {
    const r = rig();
    const id = r.hub.register("Claude Code");
    const busy = await r.hub.connect(id, "a");
    const idle = await r.hub.connect(id, "a");
    r.unfinished.set(busy.sessionId, 2);
    r.hub.unregister(id);
    expect(r.disconnected).toEqual([idle.sessionId]);
    const status = r.hub.status({ enabled: true, listening: true });
    expect(status.agents).toEqual([]);
    expect(status.handedOver).toEqual([
      expect.objectContaining({ sessionId: busy.sessionId, agentName: "Claude Code", transfers: 2 }),
    ]);
    expect(r.hub.isAgentSession(busy.sessionId)).toBe(true);

    r.hub.transferSettled();
    expect(r.disconnected).toEqual([idle.sessionId]);
    r.unfinished.set(busy.sessionId, 0);
    r.hub.transferSettled();
    expect(r.disconnected).toEqual([idle.sessionId, busy.sessionId]);
    expect(r.hub.status({ enabled: true, listening: true }).handedOver).toEqual([]);
  });

  test("disconnecting an agent from Crane closes its connection and hands over", async () => {
    const r = rig();
    let closed = false;
    const id = r.hub.register("x", () => (closed = true));
    const owned = await r.hub.connect(id, "a");
    r.unfinished.set(owned.sessionId, 1);
    r.hub.disconnect(id);
    expect(closed).toBe(true);
    expect(r.hub.status({ enabled: true, listening: true }).handedOver.length).toBe(1);
  });

  test("closing a session with a running transfer hands it over instead", async () => {
    const r = rig();
    const id = r.hub.register("x");
    const owned = await r.hub.connect(id, "a");
    r.unfinished.set(owned.sessionId, 1);
    expect(r.hub.closeSession(id, owned.sessionId)).toBe("handedOver");
    expect(r.disconnected).toEqual([]);
    const other = await r.hub.connect(id, "a");
    expect(r.hub.closeSession(id, other.sessionId)).toBe("closed");
    expect(r.disconnected).toEqual([other.sessionId]);
  });

  test("idle sessions close after the limit unless a transfer uses them", async () => {
    const r = rig();
    const id = r.hub.register("x");
    const quiet = await r.hub.connect(id, "a");
    const busy = await r.hub.connect(id, "a");
    const used = await r.hub.connect(id, "a");
    r.unfinished.set(busy.sessionId, 1);
    r.advance(800);
    r.hub.use(id, used.sessionId);
    r.advance(400);
    r.hub.sweepIdle();
    expect(r.disconnected).toEqual([quiet.sessionId]);
    expect(r.hub.sessionsOf(id).map((s) => s.sessionId)).toEqual([busy.sessionId, used.sessionId]);
  });

  test("a disconnect refuses the agent's pending prompts", async () => {
    const r = rig({ level: "ask" });
    const id = r.hub.register("x");
    const pending = r.hub.authorize(id, { action: "a" });
    r.hub.unregister(id);
    await expect(pending).rejects.toThrow("disconnected");
  });

  test("sessions closed elsewhere are forgotten", async () => {
    const r = rig();
    const id = r.hub.register("x");
    const owned = await r.hub.connect(id, "a");
    r.unfinished.set(owned.sessionId, 1);
    r.hub.unregister(id);
    r.unfinished.set(owned.sessionId, 0);
    // The window closed and every session was disconnected.
    (r.hub as unknown as { deps: { sessions: { disconnect(id: string): void } } }).deps.sessions.disconnect(owned.sessionId);
    r.hub.sessionStatusChanged(owned.sessionId);
    expect(r.hub.isAgentSession(owned.sessionId)).toBe(false);
  });
});
