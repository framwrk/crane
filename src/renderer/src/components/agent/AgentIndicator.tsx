import { type AgentSessionInfo, type AgentStatus } from "@shared/agent/agent.types";
import { invokeOrToast, openSettingsTab } from "@/store/pane.store";
import { Bot } from "lucide-react";
import { Popover } from "@base-ui/react/popover";
import { cn } from "@/lib/utils";
import { useAgentState } from "@/store/agent.store";

const LEVEL_LABELS: Record<AgentStatus["level"], string> = {
  readOnly: "Read-only",
  ask: "Ask for changes",
  full: "Full access",
};

function SessionLine({ session, extra }: { session: AgentSessionInfo; extra?: string }): React.JSX.Element {
  return (
    <li className="flex items-center gap-2 text-[12px] leading-4">
      <span
        aria-hidden="true"
        className={cn("size-1.5 shrink-0 rounded-full", session.status === "connected" ? "bg-success" : "bg-text-tertiary")}
      />
      <span className="min-w-0 flex-1 truncate">{session.favoriteName}</span>
      <span className="text-text-secondary shrink-0">
        {extra ??
          (session.transfers > 0
            ? `${session.transfers} transfer${session.transfers === 1 ? "" : "s"}`
            : session.status === "connected"
              ? ""
              : session.status)}
      </span>
      {session.status === "disconnected" && (
        <button
          type="button"
          className="text-primary shrink-0 text-[11px] hover:underline"
          onClick={() => void invokeOrToast(window.crane.sftp.reconnect(session.sessionId), "Couldn't reconnect")}
        >
          Reconnect
        </button>
      )}
    </li>
  );
}

/** Toolbar button that shows which agents are using Crane, and lets the user disconnect them. */
export function AgentIndicator(): React.JSX.Element | null {
  const { status } = useAgentState();
  if (!status?.enabled) return null;
  const active = status.agents.length > 0;
  const label = active
    ? `${status.agents.length} agent${status.agents.length === 1 ? "" : "s"} connected`
    : status.listening
      ? "Agent access is on"
      : "Agent access isn't available";

  return (
    <Popover.Root>
      <Popover.Trigger
        aria-label={label}
        title={label}
        className={cn(
          "focus-visible:ring-ring/55 relative grid size-7 place-items-center rounded-full bg-[var(--fill)] shadow-[inset_0_0_0_0.5px_var(--hairline)] transition-colors duration-[120ms] outline-none [-webkit-app-region:no-drag] hover:bg-[var(--fill-pressed)] focus-visible:ring-2",
          active ? "text-primary" : "text-muted-foreground hover:text-foreground",
        )}
      >
        <Bot className="size-4" />
        {(active || status.handedOver.length > 0) && (
          <span
            aria-hidden="true"
            className="bg-primary absolute top-1 right-1 size-1.5 rounded-full"
          />
        )}
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner
          side="bottom"
          align="end"
          sideOffset={6}
          className="z-50"
        >
          <Popover.Popup
            aria-label="Agent access"
            className="crane-popover text-popover-foreground ease-entrance data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95 w-[280px] origin-(--transform-origin) rounded-[14px] p-3 duration-[180ms] outline-none data-closed:duration-[145ms]"
          >
            <div className="flex items-baseline justify-between gap-2">
              <h2 className="text-[13px] font-semibold">Agent Access</h2>
              <span className="text-text-secondary text-[11px]">{LEVEL_LABELS[status.level]}</span>
            </div>
            {status.error && <p className="text-destructive mt-2 text-[12px] leading-4">{status.error}</p>}
            {status.agents.length === 0 && status.handedOver.length === 0 && !status.error && (
              <p className="text-text-secondary mt-2 text-[12px] leading-4">No agents are connected.</p>
            )}
            <ul className="mt-2 flex flex-col gap-3">
              {status.agents.map((agent) => (
                <li key={agent.id}>
                  <div className="flex items-center gap-2">
                    <span className="min-w-0 flex-1 truncate text-[12px] font-medium">{agent.name}</span>
                    <button
                      type="button"
                      className="text-text-secondary hover:text-foreground shrink-0 rounded-[6px] px-1.5 py-0.5 text-[11px] shadow-[inset_0_0_0_0.5px_var(--hairline-strong)] hover:bg-[var(--fill-hover)]"
                      onClick={() =>
                        void invokeOrToast(window.crane.agent.disconnect(agent.id), "Couldn't disconnect the agent")
                      }
                    >
                      Disconnect
                    </button>
                  </div>
                  {agent.allowedUntilDisconnect && (
                    <p className="text-caution mt-0.5 text-[11px]">Changes allowed until it disconnects</p>
                  )}
                  {agent.sessions.length > 0 ? (
                    <ul className="mt-1 flex flex-col gap-1 pl-1">
                      {agent.sessions.map((session) => (
                        <SessionLine
                          key={session.sessionId}
                          session={session}
                        />
                      ))}
                    </ul>
                  ) : (
                    <p className="text-text-tertiary mt-0.5 text-[11px]">No open connections</p>
                  )}
                </li>
              ))}
              {status.handedOver.length > 0 && (
                <li>
                  <div className="text-[12px] font-medium">Handed Over to You</div>
                  <ul className="mt-1 flex flex-col gap-1 pl-1">
                    {status.handedOver.map((session) => (
                      <SessionLine
                        key={session.sessionId}
                        session={session}
                        extra={`Handed over · ${session.transfers} transfer${session.transfers === 1 ? "" : "s"}`}
                      />
                    ))}
                  </ul>
                </li>
              )}
            </ul>
            <button
              type="button"
              className="text-primary mt-3 text-[12px] hover:underline"
              onClick={() => openSettingsTab("agents")}
            >
              Agent Access Settings…
            </button>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
