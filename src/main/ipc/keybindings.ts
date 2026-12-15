import type { CommandId, KeybindingsState } from "@shared/keybindings/keybinding.types";
import {
  getKeybindingsState,
  onKeybindingsChange,
  openKeybindingsFile,
  resetAll,
  resetCommand,
  setCommandKey,
  setKeybindingRecording,
} from "../services/keybindings-store";
import { KeybindingChannels } from "@shared/ipc/ipc.constants";
import { broadcast } from "../utils/broadcast";
import { handle } from "./handle";

export function registerKeybindingHandlers(): void {
  onKeybindingsChange((state: KeybindingsState) => broadcast(KeybindingChannels.changed, state));

  handle(KeybindingChannels.get, () => getKeybindingsState());
  handle(KeybindingChannels.set, (id: CommandId, key: string | null) => setCommandKey(id, key));
  handle(KeybindingChannels.reset, (id: CommandId) => resetCommand(id));
  handle(KeybindingChannels.resetAll, () => resetAll());
  handle(KeybindingChannels.open, () => openKeybindingsFile());
  handle(KeybindingChannels.recording, (active: boolean) => setKeybindingRecording(active));
}
