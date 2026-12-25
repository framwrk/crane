import type { AgentPrompt, AgentPromptAnswer, AgentStatus, PaneReport } from "@shared/agent/agent.types";
import type { PaneId, PaneState } from "./pane.store";
import { defineDialog } from "./modal.store";
import { loadFavorites } from "./favorite.store";
import { useSyncExternalStore } from "react";

export interface AgentUiState {
  status: AgentStatus | null;
  /** Waiting for the user, oldest first; the dialog shows the first. */
  prompts: AgentPrompt[];
}

let state: AgentUiState = { status: null, prompts: [] };
const listeners = new Set<() => void>();
let bound = false;

function set(patch: Partial<AgentUiState>): void {
  state = { ...state, ...patch };
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useAgentState(): AgentUiState {
  return useSyncExternalStore(subscribe, () => state);
}

/** An agent waits on the user: allow a change, or enter a one-time password. */
export const agentPromptDialog = defineDialog(subscribe, () => state.prompts.length > 0);

export function getAgentState(): AgentUiState {
  return state;
}

function addPrompt(prompt: AgentPrompt): void {
  if (state.prompts.some((p) => p.requestId === prompt.requestId)) return;
  set({ prompts: [...state.prompts, prompt] });
}

function dropPrompt(requestId: string): void {
  if (!state.prompts.some((p) => p.requestId === requestId)) return;
  set({ prompts: state.prompts.filter((p) => p.requestId !== requestId) });
}

/** Subscribe once to main's Agent access events and load what is already pending. */
export function initAgentEvents(): void {
  if (bound || !window.crane?.agent) return;
  bound = true;
  window.crane.agent.onChange((status) => set({ status }));
  window.crane.agent.onPrompt(addPrompt);
  window.crane.agent.onPromptClosed(dropPrompt);
  window.crane.agent.onLibraryChanged(() => void loadFavorites());
  void window.crane.agent
    .status()
    .then((status) => set({ status }))
    .catch(() => {});
  void window.crane.agent
    .prompts()
    .then((prompts) => prompts.forEach(addPrompt))
    .catch(() => {});
}

export function answerAgentPrompt(requestId: string, answer: AgentPromptAnswer): void {
  dropPrompt(requestId);
  void window.crane.agent.respond(requestId, answer).catch(() => {});
}

/** What a pane shows, as main needs it for get_panes; main decides what agents may see. */
export function paneReports(panes: Record<PaneId, PaneState>, active: PaneId): PaneReport[] {
  return (["left", "right"] as const).map((side) => {
    const backend = panes[side].backend;
    if (backend.kind === "local") return { side, active: active === side, kind: "local", path: panes[side].cwd };
    if (backend.kind === "none") return { side, active: active === side, kind: "none", path: "" };
    return {
      side,
      active: active === side,
      kind: "remote",
      path: panes[side].cwd,
      ...(backend.favoriteId ? { favoriteId: backend.favoriteId } : {}),
    };
  });
}
