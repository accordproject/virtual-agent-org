// Whether the Anthropic API accepts the gateway's key (decision 83). When it refuses it,
// nothing can start or answer a session, so the gateway tells Matt once, holds its
// scheduled runs, and checks with one cheap call each cron run until the key works again.

import type { Ctx } from "./context";
import { ManagedAgentsError } from "./managed";

const DOWN = "anthropic_down";

export interface Down {
  since: string;
  where: string;
}

/** The API refused the gateway's key: a 401 ("invalid x-api-key"). */
export const isAuthFailure = (err: unknown) => err instanceof ManagedAgentsError && err.status === 401;

/** True while the API is known to refuse the gateway's key. One read, no API call. */
export async function apiDown(ctx: Ctx): Promise<boolean> {
  return !!(await ctx.db.getState<Down>(DOWN));
}

/**
 * Call with any error from a Managed Agents call. If the API refused the gateway's key,
 * records that and tells Matt the first time, and returns true; otherwise returns false.
 * Never throws.
 */
export async function noteAuthFailure(ctx: Ctx, err: unknown, where: string, now = new Date()): Promise<boolean> {
  if (!isAuthFailure(err)) return false;
  try {
    if (await ctx.db.setStateOnce(DOWN, { since: now.toISOString(), where } satisfies Down)) {
      await ctx.db.audit({ event_type: "gateway.api_key_refused", detail: { where, error: String(err).slice(0, 300) } });
      await ctx.tg.send(
        ctx.ownerChatId,
        [
          "The Anthropic API is refusing the gateway's key (401, invalid x-api-key).",
          "No agent can start, and the gateway can't answer running sessions.",
          "Scheduled runs are held and will start once the key works.",
          "Replace it with: cd gateway && npx wrangler secret put ANTHROPIC_API_KEY",
        ].join("\n"),
      );
    }
  } catch {
    // Telling Matt is best effort; the audit row or the next failure will try again.
  }
  return true;
}

/**
 * Each cron run, before anything that calls the API. If the key was refused, tries one
 * cheap call: if that works, clears the flag, tells Matt, and returns true. Returns false
 * while it is still refused or the API can't be reached. Never throws.
 */
export async function apiAvailable(ctx: Ctx): Promise<boolean> {
  const down = await ctx.db.getState<Down>(DOWN);
  if (!down) return true;
  const probe = Object.values(ctx.deployed.agents)[0]?.agent_id;
  if (probe) {
    try {
      await ctx.managed.retrieveAgent(probe);
    } catch (err) {
      // Any other answer from the API (a 404, say) means it accepted the key.
      if (isAuthFailure(err) || !(err instanceof ManagedAgentsError)) return false;
    }
  }
  await ctx.db.deleteState(DOWN);
  const held = await ctx.db.statesWithPrefix<{ at: string }>("missed:");
  await ctx.db.audit({ event_type: "gateway.api_key_working", detail: { since: down.value.since, held: held.map((h) => h.key.slice(7)) } });
  await ctx.tg
    .send(
      ctx.ownerChatId,
      [
        `The Anthropic API accepts the gateway's key again (refused since ${down.value.since.slice(0, 16).replace("T", " ")} UTC).`,
        held.length
          ? `Starting the runs it missed, once each: ${held.map((h) => `${h.key.slice(7)} (${h.value.at.replace("T", " ")})`).join(", ")}.`
          : "No scheduled runs are waiting.",
      ].join("\n"),
    )
    .catch(() => undefined);
  return true;
}
