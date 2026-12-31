/**
 * The priority of a message sent while Claude Code is working.
 *
 * - `next`: Claude Code takes it in at its next tool boundary, with the tool
 *   results. It does not abort the generation or move a foreground tool call
 *   to the background, as `now` does.
 * - `later`: while a permission or elicitation is open, the message waits for
 *   the running cycle to end. A `now` would cancel the open request.
 * - `now`: only where `interrupt` asks for it: a command that must not wait for
 *   the turn (`/goal` while a goal keeps the turn going), or a steer whose
 *   client set `_meta.steering.interrupt`.
 */
export function steeringPriority(
  hasOpenRequests: boolean,
  interrupt = false,
): "now" | "next" | "later" {
  if (hasOpenRequests) return "later";
  return interrupt ? "now" : "next";
}
