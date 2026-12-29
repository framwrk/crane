export type CloseWindowRoute = "renderer" | "close";

/**
 * The fixed Close Window accelerator asks the renderer first so an open modal
 * can ignore it. Mouse clicks and the red button close directly through the
 * guard; a crashed renderer must never trap the window open.
 */
export function closeWindowRoute(input: { triggeredByAccelerator: boolean; rendererCrashed: boolean }): CloseWindowRoute {
  return input.triggeredByAccelerator && !input.rendererCrashed ? "renderer" : "close";
}
