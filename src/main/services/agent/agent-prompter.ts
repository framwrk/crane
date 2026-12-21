import type { AgentApprovePrompt, AgentPrompt, AgentPromptAnswer, AgentSecretPrompt } from "@shared/agent/agent.types";
import { randomUUID } from "crypto";

/** An unanswered request is denied after this long. */
export const AGENT_PROMPT_TIMEOUT_MS = 2 * 60 * 1000;

/** A prompt as the hub builds it; the prompter adds the request id. */
export type AgentPromptDraft = Omit<AgentApprovePrompt, "requestId"> | Omit<AgentSecretPrompt, "requestId">;

export interface AgentPrompterOptions {
  /** Shows the prompt in Crane's window and brings it forward. False when no window can show it. */
  deliver: (prompt: AgentPrompt) => boolean;
  /** Closes the prompt in every window once it is settled. */
  dismiss: (requestId: string) => void;
  timeoutMs?: number;
}

interface Pending {
  ownerId: string;
  prompt: AgentPrompt;
  settle: (answer: AgentPromptAnswer | null) => void;
}

/**
 * Asks the user on an agent's behalf. Resolves null when no window could show
 * the prompt, when it timed out, or when its agent left; callers treat null as
 * a refusal.
 */
export class AgentPrompter {
  private readonly pending = new Map<string, Pending>();
  private readonly timeoutMs: number;

  constructor(private readonly options: AgentPrompterOptions) {
    this.timeoutMs = options.timeoutMs ?? AGENT_PROMPT_TIMEOUT_MS;
  }

  ask(ownerId: string, draft: AgentPromptDraft): Promise<AgentPromptAnswer | null> {
    const prompt = { ...draft, requestId: randomUUID() } as AgentPrompt;
    if (!this.options.deliver(prompt)) return Promise.resolve(null);
    return new Promise((resolve) => {
      const timer = setTimeout(() => settle(null), this.timeoutMs);
      timer.unref?.();
      const settle = (answer: AgentPromptAnswer | null): void => {
        if (!this.pending.delete(prompt.requestId)) return;
        clearTimeout(timer);
        this.options.dismiss(prompt.requestId);
        resolve(answer);
      };
      this.pending.set(prompt.requestId, { ownerId, prompt, settle });
    });
  }

  /** An answer of the wrong kind counts as no answer. */
  respond(requestId: string, answer: AgentPromptAnswer): void {
    const entry = this.pending.get(requestId);
    if (!entry) return;
    entry.settle(answer.kind === entry.prompt.kind ? answer : null);
  }

  /** Prompts still waiting, so a reloaded window can show them again. */
  open(): AgentPrompt[] {
    return [...this.pending.values()].map((entry) => entry.prompt);
  }

  cancelOwner(ownerId: string): void {
    for (const entry of [...this.pending.values()]) if (entry.ownerId === ownerId) entry.settle(null);
  }

  cancelAll(): void {
    for (const entry of [...this.pending.values()]) entry.settle(null);
  }
}
