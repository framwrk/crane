/**
 * Hand a pane's xterm to the pane that takes over its slot (Close Local Pane
 * moving the right pane into the left position). The unmounting view parks the
 * live Terminal and input handler here instead of tearing down the shell;
 * the next mount with the same terminal id reattaches them.
 */
const handoffs = new Set<string>();
const parked = new Map<string, unknown>();

export function handOffTerminal(terminalId: string): void {
  handoffs.add(terminalId);
}

/** True in the unmount that must park instead of closing the shell. */
export function consumeTerminalHandoff(terminalId: string): boolean {
  return handoffs.delete(terminalId);
}

export function parkTerminal(terminalId: string, entry: unknown): void {
  parked.set(terminalId, entry);
}

export function takeParkedTerminal(terminalId: string): unknown | undefined {
  const entry = parked.get(terminalId);
  parked.delete(terminalId);
  return entry;
}
