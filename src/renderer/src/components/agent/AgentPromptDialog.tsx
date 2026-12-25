import type { AgentApprovePrompt, AgentSecretPrompt } from "@shared/agent/agent.types";
import { DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { KeyRound, Sparkles } from "lucide-react";
import { agentPromptDialog, answerAgentPrompt, useAgentState } from "@/store/agent.store";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ModalDialog } from "@/components/feedback/ModalDialog";
import { useState } from "react";

function ApproveBody({ prompt }: { prompt: AgentApprovePrompt }): React.JSX.Element {
  const answer = (approval: "deny" | "once" | "agent"): void =>
    answerAgentPrompt(prompt.requestId, { kind: "approve", approval });
  return (
    <div className="flex flex-col gap-3 text-sm">
      <p>
        <span className="font-semibold">{prompt.agentName}</span> wants to make a change:
      </p>
      <div className="bg-muted rounded-md p-2 text-xs">
        <div className="font-medium break-words">{prompt.action}</div>
        {prompt.details.length > 0 && (
          <ul className="text-muted-foreground mt-1 max-h-40 overflow-y-auto font-mono break-all">
            {prompt.details.map((detail, index) => (
              <li key={index}>{detail}</li>
            ))}
          </ul>
        )}
      </div>
      <div className="flex justify-end gap-2">
        <Button
          variant="outline"
          size="sm"
          onClick={() => answer("deny")}
        >
          Deny
        </Button>
        <Button
          variant="outline"
          size="sm"
          onClick={() => answer("agent")}
          title="Allow every change from this agent until it disconnects"
        >
          Allow Until Disconnect
        </Button>
        <Button
          size="sm"
          autoFocus
          onClick={() => answer("once")}
        >
          Allow Once
        </Button>
      </div>
    </div>
  );
}

function SecretBody({ prompt }: { prompt: AgentSecretPrompt }): React.JSX.Element {
  const [secret, setSecret] = useState("");
  const submit = (value: string | null): void => answerAgentPrompt(prompt.requestId, { kind: "secret", secret: value });
  return (
    <form
      className="flex flex-col gap-3 text-sm"
      onSubmit={(event) => {
        event.preventDefault();
        if (secret) submit(secret);
      }}
    >
      <p>
        <span className="font-semibold">{prompt.agentName}</span> is connecting to{" "}
        <span className="font-semibold">{prompt.favoriteName}</span>, which has no saved {prompt.label.toLowerCase()}. It&apos;s
        used for this connection only and never shown to the agent.
      </p>
      <Input
        type="password"
        autoFocus
        aria-label={prompt.label}
        placeholder={prompt.label}
        value={secret}
        onChange={(event) => setSecret(event.target.value)}
      />
      <div className="flex justify-end gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => submit(null)}
        >
          Cancel
        </Button>
        <Button
          type="submit"
          size="sm"
          disabled={!secret}
        >
          Connect
        </Button>
      </div>
    </form>
  );
}

/** Answers an agent's request: allow a change, or enter a one-time password. */
export function AgentPromptDialog(): React.JSX.Element | null {
  const { prompts } = useAgentState();
  const prompt = prompts[0];
  if (!prompt) return null;
  const dismiss = (): void =>
    answerAgentPrompt(
      prompt.requestId,
      prompt.kind === "approve" ? { kind: "approve", approval: "deny" } : { kind: "secret", secret: null },
    );
  return (
    <ModalDialog
      dialog={agentPromptDialog}
      onOpenChange={(open) => !open && dismiss()}
    >
      <DialogContent
        key={prompt.requestId}
        className="sm:max-w-md"
        showCloseButton={false}
      >
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            {prompt.kind === "approve" ? (
              <Sparkles className="text-caution size-5" />
            ) : (
              <KeyRound className="text-caution size-5" />
            )}
            {prompt.kind === "approve" ? "Allow This Change?" : `Enter ${prompt.label}`}
          </DialogTitle>
        </DialogHeader>
        {prompt.kind === "approve" ? <ApproveBody prompt={prompt} /> : <SecretBody prompt={prompt} />}
      </DialogContent>
    </ModalDialog>
  );
}
