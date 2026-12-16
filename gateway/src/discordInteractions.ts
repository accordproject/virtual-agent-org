// Discord slash commands and buttons (decision 15B).
//
// Anyone in people.yaml: /ada, /ask, /status, /queue (ask-only).
// The owner (OWNER_DISCORD_ID secret): also instructs Ada, approves low- and
// medium-risk decisions from DM buttons, can /pause and /stop agents, and can turn
// automatic PR approvals on, off or report them with /autoapprove (decision 87).
// Telegram only: high-risk decisions, paused tool calls, /resume, /revoke.
//
// Replies: Discord never tells a bot about plain replies, so every agent message
// carries a Reply button, and any bot message has "Reply to agent" in its Apps menu.
// Both open a form whose text goes to the session that wrote the message.
//
// Discord needs an answer within 3 seconds, so slow work runs in `later`.

import { agentFromText, assertAvailable, discordApprovable, failureText, messageAgent, postDiscordCard, replyToAgentMessage } from "./agents";
import { cap, type Ctx } from "./context";
import { autoApproveCommand } from "./autoApprove";
import { approve, askAda, markDone, pause, reject, stop } from "./controls";
import { authorRefusal, maintainerCard, maintainerRefusal } from "./maintainerApprovals";
import { OVER_ALLOWANCE, findPerson, memberPrefix, roleFor, startedByFor, withinMemberAllowance } from "./people";
import { gatherStatus, queueMarkdown, refreshLive, statusCards } from "./status";

const EPHEMERAL = 64;
const reply = (content: string) => ({ type: 4, data: { content: content.slice(0, 1990), flags: EPHEMERAL, allowed_mentions: { parse: [] } } });
const DEFER_UPDATE = { type: 6 };
const DEFER_REPLY = { type: 5, data: { flags: EPHEMERAL } };

export interface Interaction {
  type: number;
  token: string;
  data?: {
    name?: string;
    /** 3 for a message command such as "Reply to agent". */
    type?: number;
    target_id?: string;
    resolved?: { messages?: Record<string, { content?: string; author?: { bot?: boolean } }> };
    options?: { name: string; value: string }[];
    custom_id?: string;
    components?: { components: { custom_id: string; value: string }[] }[];
  };
  member?: { user: { id: string } };
  user?: { id: string };
}

type Later = (work: Promise<unknown>) => void;

export async function handleInteraction(ctx: Ctx, i: Interaction, later: Later): Promise<object> {
  if (i.type === 1) return { type: 1 }; // PING

  const userId = i.member?.user.id ?? i.user?.id;
  const role = roleFor(ctx, "discord", userId);
  if (!userId || !role) {
    await ctx.db.audit({ event_type: "discord.unauthorised", detail: { user: userId } });
    return reply("You're not set up for the Accord agent network. Ask Matt to add you to people.yaml.");
  }
  const owner = role === "owner";

  // Background work that reports failure to the person by DM rather than losing it.
  const run = (work: () => Promise<unknown>) =>
    later(
      work().catch(async (e) => {
        const content = await failureText(ctx, owner, e, "gateway.discord_error", { user: userId });
        await ctx.dc?.dm(userId, { content }).catch(() => undefined);
      }),
    );

  if (i.type === 2 && i.data?.type === 3) return replyCommand(ctx, i, userId);
  if (i.type === 2) return command(ctx, i, userId, owner, run);
  if (i.type === 3 && (i.data?.custom_id ?? "").startsWith("rp:")) return replyButton(ctx, i, userId);
  if (i.type === 3) return button(ctx, i, userId, owner, run);
  if (i.type === 5 && (i.data?.custom_id ?? "").startsWith("rpm:")) return replySubmit(ctx, i, userId, owner, run);
  if (i.type === 5) return modalSubmit(ctx, i, userId, owner, run);
  return reply("Unsupported interaction.");
}

function opt(i: Interaction, name: string): string {
  return String(i.data?.options?.find((o) => o.name === name)?.value ?? "").trim();
}

async function command(ctx: Ctx, i: Interaction, userId: string, owner: boolean, run: (w: () => Promise<unknown>) => void) {
  const name = i.data?.name ?? "";
  const prefix = owner ? "" : memberPrefix(ctx, "discord", userId);

  switch (name) {
    case "ada":
    case "ask": {
      const agent = name === "ada" ? "ada" : opt(i, "agent").toLowerCase();
      const text = opt(i, "message");
      if (!text) return reply("Add a message.");
      try {
        await assertAvailable(ctx, agent); // fast check so the answer is immediate
      } catch (e) {
        return reply(await failureText(ctx, owner, e, "gateway.discord_error", { user: userId, command: name }));
      }
      if (!owner && !(await withinMemberAllowance(ctx, "discord", userId))) return reply(OVER_ALLOWANCE);
      run(async () => {
        await messageAgent(ctx, agent, { discord: userId }, prefix + text, startedByFor(ctx, "discord", userId, owner ? "owner" : "member"));
        if (name === "ask") await ctx.db.audit({ agent, event_type: "owner.direct_ask", detail: { by: owner ? "owner" : "member", via: "discord" } });
      });
      return reply(`Sent to ${cap(agent)}. Replies will arrive in your DMs.`);
    }

    case "status":
      // Refreshing the live sessions can take longer than Discord waits, so answer later.
      run(async () => {
        await refreshLive(ctx);
        await ctx.dc?.editOriginal(i.token, statusCards(await gatherStatus(ctx)));
      });
      return DEFER_REPLY;

    case "queue": {
      const open = await ctx.db.listDecisions({ status: "open" });
      let footer: string | undefined;
      if (owner && open.length) {
        const here = open.filter((d) => discordApprovable(ctx, d)).slice(0, 10);
        run(async () => {
          for (const d of here) await postDiscordCard(ctx, d);
        });
        const elsewhere = open.length - here.length;
        footer = `-# ${here.length} card${here.length === 1 ? "" : "s"} sent to your DMs.${elsewhere ? ` ${elsewhere} need Telegram (high risk, or beyond the first 10).` : ""}`;
      }
      const p = owner ? undefined : findPerson(ctx, "discord", userId);
      const yours = p ? open.filter((d) => !maintainerRefusal(ctx, d, p)).slice(0, 10) : [];
      if (p && yours.length) {
        // Decision 89: a maintainer gets the cards they may decide, on their own repos.
        run(async () => {
          for (const d of yours) if (!(await authorRefusal(ctx, d, p))) await ctx.dc?.dm(userId, maintainerCard(d));
        });
        footer = `-# Cards you can decide as a maintainer are on their way to your DMs.`;
      }
      return reply(queueMarkdown(open, footer));
    }

    case "pause":
    case "stop": {
      if (!owner) return reply("Only the owner can pause or stop agents.");
      const arg = opt(i, "agent").toLowerCase();
      const targets = arg === "all" && name === "stop" ? Object.keys(ctx.network.agents) : ctx.network.agents[arg] ? [arg] : [];
      if (!targets.length) return reply(`No agent called ${arg}.`);
      run(async () => {
        const out: string[] = [];
        for (const t of targets) out.push(await (name === "pause" ? pause : stop)(ctx, t));
        await ctx.db.audit({ event_type: `owner.${name}`, detail: { targets, via: "discord" } });
        await ctx.dc?.editOriginal(i.token, out.join("\n\n"));
      });
      return DEFER_REPLY;
    }

    case "autoapprove": {
      // Owner only (decision 87), as on Telegram.
      if (!owner) return reply("Only the owner can change automatic approvals.");
      const arg = opt(i, "action").toLowerCase() || "status";
      run(async () => {
        await ctx.dc?.editOriginal(i.token, await autoApproveCommand(ctx, arg));
      });
      return DEFER_REPLY;
    }

    default:
      return reply("Resume and revoke are Telegram-only. Try /ada, /ask, /status or /queue.");
  }
}

async function button(ctx: Ctx, i: Interaction, userId: string, owner: boolean, run: (w: () => Promise<unknown>) => void) {
  const [action, id] = (i.data?.custom_id ?? "").split(":");
  if (!owner) return maintainerButton(ctx, userId, action, id, run);
  const d = id ? await ctx.db.getDecision(id) : null;
  if (!d) return reply("Decision not found.");

  switch (action) {
    case "a":
      if (!discordApprovable(ctx, d)) return reply(`${d.id} is ${d.risk} risk or too long for Discord: approve it in Telegram.`);
      run(() => approve(ctx, d.id)); // refreshes the cards in both apps
      return DEFER_UPDATE;
    case "r":
      return rejectForm(d.id); // modal: optional note for the agent
    case "k":
      run(() => askAda(ctx, d.id, { discord: userId }));
      return reply(`Asked Ada about ${d.id}. Her answer will arrive here.`);
    case "x":
      run(() => markDone(ctx, d.id));
      return DEFER_UPDATE;
  }
  return reply("Unknown button.");
}

async function modalSubmit(ctx: Ctx, i: Interaction, userId: string, owner: boolean, run: (w: () => Promise<unknown>) => void) {
  const [kind, id] = (i.data?.custom_id ?? "").split(":");
  if (kind !== "rn" || !id) return reply("Unknown form.");
  const note = i.data?.components?.[0]?.components?.[0]?.value?.trim() || undefined;
  if (!owner) {
    // Decision 89: checked again on submit, since the card may have changed since the tap.
    const d = await ctx.db.getDecision(id);
    const p = findPerson(ctx, "discord", userId);
    if (!d || !p) return reply("Only the owner can decide.");
    if (d.status !== "open") return reply(`${d.id} is already ${d.status}.`);
    const no = maintainerRefusal(ctx, d, p) ?? (await authorRefusal(ctx, d, p));
    if (no) return reply(no);
    run(() => reject(ctx, id, note, p.name));
    return reply(`Rejected ${d.id}. Matt's card shows it was you.`);
  }
  run(() => reject(ctx, id, note));
  return DEFER_UPDATE;
}

/** A maintainer's Approve or Reject on a decision on their own repo (decision 89). */
async function maintainerButton(ctx: Ctx, userId: string, action: string, id: string | undefined, run: (w: () => Promise<unknown>) => void) {
  if (action !== "a" && action !== "r") return reply("Only the owner can do that.");
  const d = id ? await ctx.db.getDecision(id) : null;
  const p = findPerson(ctx, "discord", userId);
  if (!d || !p) return reply("Only the owner can decide.");
  if (d.status !== "open") return reply(`${d.id} is already ${d.status}${d.note ? ` (${d.note})` : ""}.`);
  const no = maintainerRefusal(ctx, d, p) ?? (await authorRefusal(ctx, d, p));
  if (no) return reply(no);
  if (action === "r") return rejectForm(d.id);
  run(() => approve(ctx, d.id, p.name));
  return reply(`Approved ${d.id}. The gateway runs it now, and Matt's card shows it was you.`);
}

/** The form for a rejection's optional note. */
function rejectForm(id: string) {
  return {
    type: 9,
    data: {
      custom_id: `rn:${id}`,
      title: `Reject ${id}`,
      components: [{ type: 1, components: [{ type: 4, custom_id: "note", label: "Note for the agent (optional)", style: 2, required: false, max_length: 1000 }] }],
    },
  };
}

// ---- replies to agent messages ------------------------------------------------

/** The form for a reply. Its id carries the sent-message row, checked again on submit. */
function replyForm(ref: number, agent: string) {
  return {
    type: 9,
    data: {
      custom_id: `rpm:${ref}`,
      title: `Reply to ${cap(agent)}`,
      components: [{ type: 1, components: [{ type: 4, custom_id: "text", label: "Your reply", style: 2, required: true, max_length: 2000 }] }],
    },
  };
}

/** The Reply button on an agent's message. Only the person it was sent to can use it. */
async function replyButton(ctx: Ctx, i: Interaction, userId: string) {
  const sent = await ctx.db.getSent(Number((i.data?.custom_id ?? "").split(":")[1]));
  if (!sent || sent.platform !== "discord" || sent.recipient !== userId) return reply("That message can't be replied to from here.");
  return replyForm(sent.id, sent.agent);
}

/**
 * "Reply to agent" from a message's Apps menu. Works on any bot message: one the gateway
 * recorded goes back to its session; an older one (or a card) goes to the agent named at
 * its start, Ada otherwise, with the message quoted.
 */
async function replyCommand(ctx: Ctx, i: Interaction, userId: string) {
  const target = i.data?.target_id ?? "";
  let sent = target ? await ctx.db.findSent("discord", userId, target) : null;
  if (!sent) {
    const m = i.data?.resolved?.messages?.[target];
    if (!m?.author?.bot || !m.content?.trim()) return reply("Use this on a message from the agent network's bot.");
    const agent = agentFromText(ctx, m.content);
    const ref = await ctx.db.recordSent({ platform: "discord", recipient: userId, agent, session_id: null, text: m.content });
    await ctx.db.setSentMessageId(ref, target);
    sent = await ctx.db.getSent(ref);
  }
  return replyForm(sent!.id, sent!.agent);
}

async function replySubmit(ctx: Ctx, i: Interaction, userId: string, owner: boolean, run: (w: () => Promise<unknown>) => void) {
  const sent = await ctx.db.getSent(Number((i.data?.custom_id ?? "").split(":")[1]));
  if (!sent || sent.platform !== "discord" || sent.recipient !== userId) return reply("That message can't be replied to from here.");
  const text = i.data?.components?.[0]?.components?.[0]?.value?.trim() ?? "";
  if (!text) return reply("Add a reply.");
  try {
    await assertAvailable(ctx, sent.agent);
  } catch (e) {
    return reply(await failureText(ctx, owner, e, "gateway.discord_error", { user: userId, command: "reply" }));
  }
  if (!owner && !(await withinMemberAllowance(ctx, "discord", userId))) return reply(OVER_ALLOWANCE);
  const prefix = owner ? "" : memberPrefix(ctx, "discord", userId);
  run(() => replyToAgentMessage(ctx, sent, { discord: userId }, prefix + text, startedByFor(ctx, "discord", userId, owner ? "owner" : "member")));
  return reply(`Sent to ${cap(sent.agent)}. Replies will arrive in your DMs.`);
}

/** Slash command definitions, registered by scripts/discord-commands.ts. */
/** Where commands work: the server and DMs with the bot (decision 34). */
const COMMAND_SCOPE = { contexts: [0, 1], integration_types: [0] };

export function commandDefinitions(agents: { name: string; title: string }[]) {
  const agentChoices = agents.map((a) => ({ name: `${cap(a.name)} (${a.title})`, value: a.name }));
  const defs = [
    { name: "ada", description: "Message Ada, the Chief of Staff", options: [{ type: 3, name: "message", description: "What you want", required: true }] },
    {
      name: "ask",
      description: "Message one agent directly",
      options: [
        { type: 3, name: "agent", description: "Which agent", required: true, choices: agentChoices },
        { type: 3, name: "message", description: "What you want", required: true },
      ],
    },
    { name: "status", description: "Each agent's state, open work and spend" },
    { name: "queue", description: "Open decisions (the owner also gets approval cards by DM)" },
    { name: "pause", description: "Owner only: stop new work for an agent", options: [{ type: 3, name: "agent", description: "Which agent", required: true, choices: agentChoices }] },
    {
      name: "stop",
      description: "Owner only: interrupt an agent and reject its open decisions",
      options: [{ type: 3, name: "agent", description: "Which agent", required: true, choices: [...agentChoices, { name: "All agents", value: "all" }] }],
    },
    {
      name: "autoapprove",
      description: "Owner only: automatic approval of maintainers' low-risk PRs",
      options: [
        {
          type: 3,
          name: "action",
          description: "on lifts a pause, off pauses, status reports",
          required: true,
          choices: [
            { name: "status", value: "status" },
            { name: "on", value: "on" },
            { name: "off", value: "off" },
          ],
        },
      ],
    },
  ];
  // A message command: right-click (or long-press) a bot message, then Apps.
  const replyToAgent = { name: "Reply to agent", type: 3 };
  return [...defs, replyToAgent].map((d) => ({ ...d, ...COMMAND_SCOPE }));
}
