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
import { broadcast } from "../utils/broadcast";
import { handle } from "./handle";
import { ipcContract } from "@shared/ipc/ipc-contract";

export function registerKeybindingHandlers(): void {
  onKeybindingsChange((state: KeybindingsState) => broadcast(ipcContract.keybindings.onChange, state));

  handle(ipcContract.keybindings.get, () => getKeybindingsState());
  handle(ipcContract.keybindings.set, (id: CommandId, key: string | null) => setCommandKey(id, key));
  handle(ipcContract.keybindings.reset, (id: CommandId) => resetCommand(id));
  handle(ipcContract.keybindings.resetAll, () => resetAll());
  handle(ipcContract.keybindings.open, () => openKeybindingsFile());
  handle(ipcContract.keybindings.setRecording, (active: boolean) => setKeybindingRecording(active));
}
