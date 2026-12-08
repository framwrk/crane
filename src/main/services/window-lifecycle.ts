export type ActivationAction = "create" | "defer" | "none";

/**
 * Dock activation must not build a window while close cleanup is still
 * disconnecting sessions, or the new window can lose its connections. Quitting
 * never reopens, and an existing window already owns activation.
 */
export function activationAction(input: { quitting: boolean; cleanupPending: boolean; windowCount: number }): ActivationAction {
  if (input.quitting) return "none";
  if (input.windowCount > 0) return "none";
  return input.cleanupPending ? "defer" : "create";
}

export type CloseWindowRoute = "renderer" | "close";

/**
 * The fixed Close Window accelerator asks the renderer first so an open modal
 * can ignore it. Mouse clicks and the red button close directly through the
 * guard; a crashed renderer must never trap the window open.
 */
export function closeWindowRoute(input: { triggeredByAccelerator: boolean; rendererCrashed: boolean }): CloseWindowRoute {
  return input.triggeredByAccelerator && !input.rendererCrashed ? "renderer" : "close";
}
