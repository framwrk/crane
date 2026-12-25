import type { ComparisonExecuteRequest, ComparisonRequest } from "@shared/comparison/comparison.types";
import { DirectoryComparisons, sessionSideResolver } from "../services/directory-comparison";
import { onSessionStatus, sessionManager } from "./sftp";
import { broadcast } from "../utils/broadcast";
import { handle } from "./handle";
import { ipcContract } from "@shared/ipc/ipc-contract";
import { transferQueue } from "./transfer";

export const directoryComparisons = new DirectoryComparisons(sessionSideResolver(sessionManager), {
  onProgress: (summary) => broadcast(ipcContract.comparison.onProgress, summary),
});

onSessionStatus((event) => directoryComparisons.handleSessionStatus(event));

export function registerComparisonHandlers(): void {
  handle(ipcContract.comparison.start, (request: ComparisonRequest) => directoryComparisons.start(request));
  handle(ipcContract.comparison.cancel, (id: string) => directoryComparisons.cancel(id));
  handle(ipcContract.comparison.summary, (id: string) => directoryComparisons.summary(id));
  handle(ipcContract.comparison.page, (id: string, offset: number, limit: number) =>
    directoryComparisons.page(id, offset, limit),
  );
  handle(ipcContract.comparison.release, (id: string) => directoryComparisons.release(id));
  handle(ipcContract.comparison.execute, (request: ComparisonExecuteRequest) =>
    directoryComparisons.execute(request, (copy) => transferQueue.enqueuePrepared(copy)),
  );
}
