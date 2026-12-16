// Who is speaking, on any platform. Owner rights come only from the
// OWNER_TELEGRAM_ID and OWNER_DISCORD_ID secrets; people.yaml grants read-and-ask access.
// Maintainers' approvals on their own repos (decision 89) are in maintainerApprovals.ts.

import type { NetworkConfig, Person } from "./config";
import type { Ctx } from "./context";
import type { StartedBy } from "./db";
import type { Role } from "./env";

export type Platform = "telegram" | "discord";

/**
 * people.yaml with each person's platform ids added from the PEOPLE_IDS secret,
 * JSON {"<name>": {"discord": "...", "telegram": "..."}}, loaded by `npm run people:ids`.
 * The ids stay out of the repo; a name that isn't in people.yaml gets nothing.
 */
export function withPeopleIds(network: NetworkConfig, json: string | undefined): NetworkConfig {
  if (!json) return network;
  let ids: Record<string, { discord?: string | number; telegram?: string | number }>;
  try {
    ids = JSON.parse(json);
  } catch {
    console.error("PEOPLE_IDS is not valid JSON; people have no platform ids");
    return network;
  }
  const str = (v: string | number | undefined) => (v === undefined || v === "" ? undefined : String(v));
  return {
    ...network,
    people: (network.people ?? []).map((p) => {
      const own = ids[p.name];
      if (!own) return p;
      const discord = str(own.discord) ?? p.discord;
      const telegram = str(own.telegram) ?? p.telegram;
      return { ...p, ...(discord ? { discord } : {}), ...(telegram ? { telegram } : {}) };
    }),
  };
}

export function findPerson(ctx: Ctx, platform: Platform, id: string | number | undefined): Person | undefined {
  if (id === undefined || id === "") return undefined;
  const key = String(id);
  return (ctx.network.people ?? []).find((p) => (p[platform] ?? "") === key);
}

export function roleFor(ctx: Ctx, platform: Platform, id: string | number | undefined): Role | null {
  if (id === undefined || id === "") return null;
  const key = String(id);
  if (platform === "telegram" && key === ctx.env.OWNER_TELEGRAM_ID) return "owner";
  if (platform === "discord" && ctx.ownerDiscordId && key === ctx.ownerDiscordId) return "owner";
  if (findPerson(ctx, platform, key)) return "member";
  if (platform === "telegram") {
    const legacy = (ctx.env.TSC_TELEGRAM_IDS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    if (legacy.includes(key)) return "member";
  }
  return null;
}

export function displayName(ctx: Ctx, platform: Platform, id: string | number | undefined): string {
  return findPerson(ctx, platform, id)?.name ?? `${platform} user ${id}`;
}

const ROLE_LABELS: Record<string, string> = { owner: "TSC chair", tsc_member: "TSC member", maintainer: "maintainer" };

/** "Jamie Shorten (maintainer of concerto)", for Ada and /whoami: the registry areas they maintain. */
export function describePerson(ctx: Ctx, platform: Platform, id: string | number | undefined): string {
  const p = findPerson(ctx, platform, id);
  if (!p) return displayName(ctx, platform, id);
  const labels = (p.roles ?? []).map((r) =>
    r === "maintainer" && p.areas?.length ? `maintainer of ${p.areas.join(", ")}` : ROLE_LABELS[r] ?? r,
  );
  return labels.length ? `${p.name} (${labels.join(", ")})` : p.name;
}

const PLATFORM_LABELS: Record<Platform, string> = { telegram: "Telegram", discord: "Discord" };

/**
 * What every message from a member starts with, on every platform. It tells the agent
 * the limits; the gateway enforces them too (see memberOf and request_action).
 */
export function memberPrefix(ctx: Ctx, platform: Platform, id: string | number | undefined): string {
  return `${describePerson(ctx, platform, id)} asks on ${PLATFORM_LABELS[platform]}. They cannot instruct or approve; answer only.\n\n`;
}

/** Who a conversation acts for, from who is speaking. */
export function startedByFor(ctx: Ctx, platform: Platform, id: string | number | undefined, role: Role): StartedBy {
  return role === "owner" ? "owner" : `member:${platform}:${displayName(ctx, platform, id)}`;
}

/** The member a session acts for, if any: a member's conversation, or a task assigned from one. */
export function memberOf(startedBy: string | null | undefined): { platform: string; name: string } | null {
  const m = (startedBy ?? "").match(/^member:([^:]+):(.+)$/);
  return m ? { platform: PLATFORM_LABELS[m[1] as Platform] ?? m[1], name: m[2] } : null;
}

export const DEFAULT_MEMBER_DAILY_MESSAGES = 20;

/**
 * Counts a member's message to the agents and says whether it is within today's
 * allowance (member_daily_messages in network.yaml). Messages over it never reach an agent.
 */
export async function withinMemberAllowance(ctx: Ctx, platform: Platform, id: string | number | undefined): Promise<boolean> {
  const cap = ctx.network.member_daily_messages ?? DEFAULT_MEMBER_DAILY_MESSAGES;
  return (await ctx.db.countMemberMessage(displayName(ctx, platform, id))) <= cap;
}

export const OVER_ALLOWANCE = "You've reached today's limit for messages to the agents. Try again tomorrow, or ask Matt.";

/**
 * Maps GitHub logins or names to Discord ids, for #agent-ops pings.
 * Only people in people.yaml with a Discord id can be pinged.
 */
export function resolveMentions(ctx: Ctx, wanted: unknown): { ids: string[]; names: string[]; missing: string[] } {
  const list = Array.isArray(wanted) ? wanted.map((w) => String(w).replace(/^@/, "").trim()).filter(Boolean) : [];
  const out = { ids: [] as string[], names: [] as string[], missing: [] as string[] };
  for (const w of list) {
    const key = w.toLowerCase();
    const p = (ctx.network.people ?? []).find((p) => p.github?.toLowerCase() === key || p.name.toLowerCase() === key);
    if (p?.discord) {
      if (!out.ids.includes(p.discord)) {
        out.ids.push(p.discord);
        out.names.push(p.name);
      }
    } else out.missing.push(w);
  }
  return out;
}
