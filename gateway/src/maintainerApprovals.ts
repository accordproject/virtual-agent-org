// Maintainers decide on their own repos (decision 89). A maintainer in the TSC registry,
// with a Discord id, may approve or reject a decision on a repo in their area, up to
// maintainer_approval_max_risk, from Discord. Never a high-risk decision, never a kind
// outside MAINTAINER_KINDS, never their own PR, and never work they prompted themselves.
// Everything else stays with the owner, whose rights still come only from the secrets.

import type { Person } from "./config";
import type { Ctx } from "./context";
import type { Decision } from "./db";
import { discordCard, discordCardFits } from "./format";
import { parseTarget } from "./github";
import { riskAtMost } from "./risk";

/** The kinds a maintainer may decide: changes to a repo in their area. */
export const MAINTAINER_KINDS = ["github.merge", "github.close", "github.comment", "github.docs_pr", "github.fix_pr", "github.issue"];

/** The decision's repo, owner/name in lower case, or null when it targets no repo. */
function repoOf(d: Decision): string | null {
  const ref = parseTarget(d.target);
  return ref ? `${ref.owner}/${ref.repo}`.toLowerCase() : null;
}

/**
 * Why this person may not decide this decision as a maintainer, or null when they may.
 * Checks everything but the PR's author, which needs GitHub (see authorRefusal).
 */
export function maintainerRefusal(ctx: Ctx, d: Decision, p: Person | undefined): string | null {
  const ceiling = ctx.network.maintainer_approval_max_risk ?? "none";
  if (!p || ceiling === "none") return "Only the owner can decide.";
  const repo = repoOf(d);
  if (!repo || !(p.maintains ?? []).some((r) => r.toLowerCase() === repo)) return `Only the owner, or a maintainer of ${repo ?? "its repo"}, can decide ${d.id}.`;
  if (!MAINTAINER_KINDS.includes(d.kind)) return `${d.id} is a ${d.kind}: only the owner can decide it.`;
  if (!riskAtMost(d.risk, ceiling)) return `${d.id} is ${d.risk} risk: only the owner can decide it.`;
  if (!discordCardFits(d)) return `${d.id} is too long to show in full in Discord: only the owner can decide it, in Telegram.`;
  if (d.rationale.startsWith(`⚠ Prompted by ${p.name} `)) return `You asked for ${d.id}, so someone else decides it.`;
  return null;
}

/** Refuses a maintainer's decision on their own PR or issue. A failed check refuses too. */
export async function authorRefusal(ctx: Ctx, d: Decision, p: Person): Promise<string | null> {
  const ref = parseTarget(d.target);
  if (!ref?.number) return null;
  try {
    const { author } = await (await ctx.github()).issueState(ref as Required<typeof ref>);
    if (author && p.github && author.toLowerCase() === p.github.toLowerCase()) return `${d.target} is yours, so someone else decides ${d.id}.`;
    return null;
  } catch (e) {
    await ctx.db.audit({ agent: d.agent, event_type: "gateway.maintainer_check_error", detail: { id: d.id, error: String(e) } });
    return `Couldn't check who opened ${d.target}, so ${d.id} stays with the owner for now.`;
  }
}

/** The maintainers, other than the owner, who may decide this decision now. */
export async function maintainersFor(ctx: Ctx, d: Decision): Promise<Person[]> {
  const ceiling = ctx.network.maintainer_approval_max_risk ?? "none";
  if (ceiling === "none" || d.status !== "open") return [];
  const people = (ctx.network.people ?? []).filter((p) => p.discord && p.discord !== ctx.ownerDiscordId && !p.roles.includes("owner") && !maintainerRefusal(ctx, d, p));
  if (!people.length) return [];
  const out: Person[] = [];
  for (const p of people) if (!(await authorRefusal(ctx, d, p))) out.push(p);
  return out;
}

/** A maintainer's copy of the card: only Approve and Reject, and why it reached them. */
export function maintainerCard(d: Decision) {
  const card = discordCard(d);
  return {
    ...card,
    content: `${card.content}\n-# You can decide this as a maintainer of ${d.target.split("#")[0]} (decision 89).`,
    buttons: (card.buttons ?? []).filter((b) => b.custom_id.startsWith("a:") || b.custom_id.startsWith("r:")),
  };
}

/** DMs the card to each maintainer who may decide it. Never throws; returns their names. */
export async function postMaintainerCards(ctx: Ctx, d: Decision): Promise<string[]> {
  if (!ctx.dc) return [];
  const sent: string[] = [];
  try {
    for (const p of await maintainersFor(ctx, d)) {
      try {
        await ctx.dc.dm(p.discord!, maintainerCard(d));
        sent.push(p.name);
      } catch (e) {
        await ctx.db.audit({ agent: d.agent, event_type: "gateway.discord_error", detail: { id: d.id, to: p.name, error: String(e) } });
      }
    }
    if (sent.length) await ctx.db.audit({ agent: d.agent, event_type: "gateway.maintainer_cards", detail: { id: d.id, to: sent } });
  } catch (e) {
    await ctx.db.audit({ agent: d.agent, event_type: "gateway.discord_error", detail: { id: d.id, error: String(e) } });
  }
  return sent;
}
