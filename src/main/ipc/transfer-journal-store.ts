import type { QueueJournal } from "../services/transfer/transfer-queue";
import { TransferJournal } from "../services/transfer/transfer-journal";
import { getDb } from "../services/database";
import { listFavorites } from "../services/favorite-store.service";

let journal: TransferJournal | null = null;

/**
 * The app's journal, bound to the app database and saved favorites on first
 * use. Never opened at import: the profile path is only final once the app
 * has set its name.
 */
export function transferJournal(): TransferJournal {
  journal ??= new TransferJournal(getDb(), { listFavorites });
  return journal;
}

/** The queue's view of the journal, opening it on the first journaled job. */
export const lazyQueueJournal: QueueJournal = {
  createJob: (...args) => transferJournal().createJob(...args),
  recordManifest: (...args) => transferJournal().recordManifest(...args),
  updateFiles: (...args) => transferJournal().updateFiles(...args),
  setJobState: (...args) => transferJournal().setJobState(...args),
  clearStaging: (...args) => transferJournal().clearStaging(...args),
  beginRecovery: (...args) => transferJournal().beginRecovery(...args),
  ownsStaging: (...args) => transferJournal().ownsStaging(...args),
  discard: (...args) => transferJournal().discard(...args),
};
