import { DirectoryComparisons, sessionSideResolver } from "../services/directory-comparison";
import { onSessionStatus, sessionManager } from "./sftp";
import { ComparisonChannels } from "@shared/ipc/ipc.constants";
import type { ComparisonRequest } from "@shared/comparison/comparison.types";
import { broadcast } from "../utils/broadcast";
import { handle } from "./handle";

export const directoryComparisons = new DirectoryComparisons(sessionSideResolver(sessionManager), {
  onProgress: (summary) => broadcast(ComparisonChannels.progress, summary),
});

onSessionStatus((event) => directoryComparisons.handleSessionStatus(event));

export function registerComparisonHandlers(): void {
  handle(ComparisonChannels.start, (request: ComparisonRequest) => directoryComparisons.start(request));
  handle(ComparisonChannels.cancel, (id: string) => directoryComparisons.cancel(id));
  handle(ComparisonChannels.summary, (id: string) => directoryComparisons.summary(id));
  handle(ComparisonChannels.page, (id: string, offset: number, limit: number) => directoryComparisons.page(id, offset, limit));
  handle(ComparisonChannels.release, (id: string) => directoryComparisons.release(id));
}
