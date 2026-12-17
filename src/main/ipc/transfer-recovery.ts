import { TransferJournal } from "../services/transfer/transfer-journal";
import { TransferRecoveryChannels } from "@shared/ipc/ipc.constants";
import { getDb } from "../services/database";
import { handle } from "./handle";
import { listFavorites } from "../services/favorite-store.service";

let journal: TransferJournal | null = null;

/** The app's journal, bound to the app database and saved favorites on first use. */
export function transferJournal(): TransferJournal {
  journal ??= new TransferJournal(getDb(), { listFavorites });
  return journal;
}

function parseJobId(value: unknown): string {
  if (typeof value !== "string" || value === "" || value.length > 256) {
    const err: NodeJS.ErrnoException = new Error("Invalid transfer id");
    err.code = "EINVAL";
    throw err;
  }
  return value;
}

export function registerTransferRecoveryHandlers(): void {
  handle(TransferRecoveryChannels.list, () => transferJournal().listInterrupted());
  handle(TransferRecoveryChannels.discard, (id: unknown) => transferJournal().discard(parseJobId(id)));
}
