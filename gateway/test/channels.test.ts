import { describe, expect, it } from "vitest";
import { handleUpdate } from "../src/commands";
import { approve, stop } from "../src/controls";
import { processSession } from "../src/sessions";
import { handleTool } from "../src/tools";
import { sign, verifyWebhook } from "../src/webhookVerify";
import { NETWORK, makeTestCtx } from "./helpers";

const SECRET = "whsec_" + btoa("0123456789abcdef0123456789abcdef");

describe("webhook verification", () => {
  it("accepts a valid signature and rejects tampering or stale timestamps", async () => {
    const now = 1_800_000_000;
    const body = '{"type":"event"}';
    const sig = await sign(SECRET, "whe_1", String(now), body);
    const h = (ts: number, s = sig) =>
      new Headers({ "webhook-id": "whe_1", "webhook-timestamp": String(ts), "webhook-signature": `v1,${s}` });
    expect(await verifyWebhook(SECRET, h(now), body, now)).toBe(true);
    expect(await verifyWebhook(SECRET, h(now), body + " ", now)).toBe(false);
    expect(await verifyWebhook(SECRET, h(now), body, now + 600)).toBe(false);
    expect(await verifyWebhook(SECRET, h(now, "AAAA"), body, now)).toBe(false);
  });
});

describe("telegram", () => {
  it("ignores strangers and asks for confirmation before revoking", async () => {
    const { ctx, fakes } = makeTestCtx();
    await handleUpdate(ctx, { update_id: 1, message: { message_id: 1, from: { id: 999 }, chat: { id: 999, type: "private" }, text: "/stop all" } });
    expect(fakes.sent).toHaveLength(0);
    await handleUpdate(ctx, { update_id: 2, message: { message_id: 2, from: { id: 42 }, chat: { id: 42, type: "private" }, text: "/revoke mira" } });
    expect(fakes.sent[0].text).toContain("/revoke mira confirm");
    expect(await ctx.db.agentStatus("mira")).toBe("active");
  });

  it("does not let TSC members approve", async () => {
    const { ctx, fakes } = makeTestCtx();
    await handleUpdate(ctx, { update_id: 3, message: { message_id: 3, from: { id: 77 }, chat: { id: 77, type: "private" }, text: "/approve D-1" } });
    expect(fakes.sent).toHaveLength(0);
  });
});

describe("fetch binding (Workers rejects fetch called with another `this`)", () => {
  it("clients call the global fetch unbound", async () => {
    const real = globalThis.fetch;
    const strict = function (this: unknown) {
      if (this !== undefined && this !== globalThis) throw new TypeError("Illegal invocation");
      return Promise.resolve(new Response(JSON.stringify({ ok: true, result: { message_id: 1 } })));
    } as unknown as typeof fetch;
    globalThis.fetch = strict;
    try {
      const { Telegram } = await import("../src/telegram");
      const { ManagedClient } = await import("../src/managed");
      const { DiscordBot } = await import("../src/discordBot");
      await expect(new Telegram("t").send(1, "hi")).resolves.toBe(1);
      await expect(new ManagedClient("k").retrieveSession("s")).resolves.toBeDefined();
      await expect(new DiscordBot("t", "a").post("123456", "hi")).resolves.toBe(1);
    } finally {
      globalThis.fetch = real;
    }
  });

  it("DMs a file on Discord as a multipart attachment, with no mentions (decision 79)", async () => {
    const { DiscordBot } = await import("../src/discordBot");
    const calls: { url: string; init: any }[] = [];
    const fetchImpl = (async (url: string, init: any) => {
      calls.push({ url, init });
      const id = url.endsWith("/users/@me/channels") ? "dm1" : "m9";
      return new Response(JSON.stringify({ id }));
    }) as unknown as typeof fetch;
    const out = await new DiscordBot("tok", "app", fetchImpl).dmFile("111", "weekly-update-2026-w46.md", "# Deck", "Ada: weekly-update-2026-w46.md");
    expect(out).toEqual({ channelId: "dm1", messageId: "m9" });
    expect(calls[1].url).toBe("https://discord.com/api/v10/channels/dm1/messages");
    expect(calls[1].init.headers["content-type"]).toBeUndefined();
    const form = calls[1].init.body as FormData;
    expect(JSON.parse(form.get("payload_json") as string)).toEqual({
      content: "Ada: weekly-update-2026-w46.md",
      attachments: [{ id: 0, filename: "weekly-update-2026-w46.md" }],
      allowed_mentions: { parse: [] },
    });
    const file = form.get("files[0]") as File;
    expect(file.name).toBe("weekly-update-2026-w46.md");
    expect(await file.text()).toBe("# Deck");
  });

  it("DMs a binary file with its content type: the weekly deck's slides (decision 101)", async () => {
    const { DiscordBot } = await import("../src/discordBot");
    const calls: { url: string; init: any }[] = [];
    const fetchImpl = (async (url: string, init: any) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ id: url.endsWith("/users/@me/channels") ? "dm1" : "m9" }));
    }) as unknown as typeof fetch;
    const bytes = new Uint8Array([0x50, 0x4b, 3, 4, 255]);
    const type = "application/vnd.openxmlformats-officedocument.presentationml.presentation";
    await new DiscordBot("tok", "app", fetchImpl).dmFile("111", "weekly-update-2026-12-23.pptx", bytes, "Ada: slides", type);
    const file = (calls[1].init.body as FormData).get("files[0]") as File;
    expect(file.type).toBe(type);
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(bytes);
  });
});

describe("discord announcements", () => {
  const queueAnnounce = (ctx: any, text = "Tech WG summary") =>
    handleTool(ctx, "otto", "s", "request_action", {
      kind: "discord.announce", target: "discord:#announcements", summary: "Post Tech WG summary", rationale: "r", risk: "low",
      payload: { text },
    });

  it("posts the approved text to the announcements channel", async () => {
    const { ctx, fakes } = makeTestCtx({ dryRun: false });
    await queueAnnounce(ctx);
    expect(await approve(ctx, "D-1")).toBe("D-1: Posted to Discord");
    expect(fakes.discord).toEqual(["Tech WG summary"]);
    expect((await ctx.db.getDecision("D-1"))?.status).toBe("executed");
  });

  it("falls back to manual posting when no channel is set", async () => {
    const { ctx, fakes } = makeTestCtx({ dryRun: false });
    ctx.discord = { configured: false, post: async () => 0 };
    await queueAnnounce(ctx);
    expect(await approve(ctx, "D-1")).toContain("Mark done");
    expect(fakes.discord).toHaveLength(0);
    expect((await ctx.db.getDecision("D-1"))?.status).toBe("approved");
  });

  it("the bot posts to the channel, only labels, never pings, and splits long posts", async () => {
    const { DiscordBot } = await import("../src/discordBot");
    const { withLabel, AGENT_LABEL } = await import("../src/discord");
    const bodies: any[] = [];
    const calls: { url: string; auth: string }[] = [];
    const fake = (async (url: string, init: RequestInit) => {
      calls.push({ url, auth: (init.headers as any).authorization });
      bodies.push(JSON.parse(String(init.body)));
      return new Response("{}");
    }) as unknown as typeof fetch;
    const long = Array.from({ length: 120 }, (_, i) => `line ${i} @everyone`.padEnd(40, ".")).join("\n");
    const n = await new DiscordBot("tok", "app", fake).post("987654321", long);
    expect(n).toBeGreaterThan(1);
    expect(bodies.every((b) => b.content.length <= 2000 && b.allowed_mentions.parse.length === 0 && b.allowed_mentions.users.length === 0)).toBe(true);
    expect(calls.every((c) => c.url === "https://discord.com/api/v10/channels/987654321/messages" && c.auth === "Bot tok")).toBe(true);
    expect(bodies.at(-1).content).toContain(AGENT_LABEL);
    expect(withLabel(`Hi\n\n${AGENT_LABEL}`).match(new RegExp(AGENT_LABEL, "g"))).toHaveLength(1);
  });
});

describe("people", () => {
  it("describes people by their roles", async () => {
    const { describePerson } = await import("../src/people");
    const { ctx } = makeTestCtx();
    expect(describePerson(ctx, "telegram", 66)).toBe("Sam Lee (TSC member, maintainer of concerto)");
    expect(describePerson(ctx, "discord", "223456789012345678")).toBe("Ali Khan (maintainer)");
  });

  it("gives listed people read-and-ask access, and never owner rights", async () => {
    const { roleFor, displayName } = await import("../src/people");
    const { ctx } = makeTestCtx();
    expect(roleFor(ctx, "telegram", 42)).toBe("owner"); // the secret
    expect(roleFor(ctx, "telegram", 555)).toBe("member"); // listed as owner in people.yaml, but not the secret
    expect(roleFor(ctx, "telegram", 88)).toBe("member");
    expect(roleFor(ctx, "discord", "123456789012345678")).toBe("member");
    expect(roleFor(ctx, "discord", "223456789012345678")).toBe("member"); // maintainers too
    expect(roleFor(ctx, "telegram", 999)).toBeNull();
    expect(displayName(ctx, "telegram", 88)).toBe("Jane Doe");
  });

  it("adds platform ids from the PEOPLE_IDS secret, by name", async () => {
    const { withPeopleIds, roleFor, resolveMentions } = await import("../src/people");
    const base = { ...NETWORK, people: [{ name: "Kim Park", roles: ["maintainer"], github: "kimpark" }] };
    const network = withPeopleIds(base, JSON.stringify({ "Kim Park": { discord: "323456789012345678", telegram: 31 }, "Nobody": { telegram: "1" } }));
    expect(network.people).toEqual([{ name: "Kim Park", roles: ["maintainer"], github: "kimpark", discord: "323456789012345678", telegram: "31" }]);
    const { ctx } = makeTestCtx({ network });
    expect(roleFor(ctx, "telegram", 31)).toBe("member");
    expect(roleFor(ctx, "telegram", 1)).toBeNull(); // not in people.yaml, so the id grants nothing
    expect(resolveMentions(ctx, ["@kimpark"]).ids).toEqual(["323456789012345678"]);
  });

  it("leaves people unchanged when PEOPLE_IDS is unset or not JSON", async () => {
    const { withPeopleIds } = await import("../src/people");
    expect(withPeopleIds(NETWORK, undefined)).toBe(NETWORK);
    expect(withPeopleIds(NETWORK, "{not json")).toBe(NETWORK);
  });

  it("names TSC members to Ada and ignores group chatter", async () => {
    const { ctx, fakes } = makeTestCtx();
    await handleUpdate(ctx, { update_id: 9, message: { message_id: 9, from: { id: 88 }, chat: { id: -5, type: "group" }, text: "hello all" } });
    expect(fakes.calls.some((c) => c.method === "createSession")).toBe(false);
    await handleUpdate(ctx, { update_id: 10, message: { message_id: 10, from: { id: 88 }, chat: { id: 88, type: "private" }, text: "How is triage going?" } });
    const create = fakes.calls.find((c) => c.method === "createSession")!.args[0] as any;
    expect(create.text).toMatch(/^Jane Doe \(TSC member\) asks/);
  });
});

describe("discord bot (decision 15B)", () => {
  const OWNER = "111111111111111111";
  const JANE = "123456789012345678";
  const run = async (ctx: any, i: any) => {
    const pending: Promise<unknown>[] = [];
    const { handleInteraction } = await import("../src/discordInteractions");
    const res: any = await handleInteraction(ctx, { token: "tok", ...i }, (p) => pending.push(p));
    await Promise.all(pending);
    return res;
  };
  const cmd = (user: string, name: string, options: Record<string, string> = {}) => ({
    type: 2,
    member: { user: { id: user } },
    data: { name, options: Object.entries(options).map(([name, value]) => ({ name, value })) },
  });
  const click = (user: string, custom_id: string) => ({ type: 3, user: { id: user }, data: { custom_id } });
  const queue = (ctx: any, kind: string, target: string, agent = "mira") =>
    handleTool(ctx, agent, "s", "request_action", { kind, target, summary: "s", rationale: "r", risk: "low", payload: { text: "hi" } });

  it("verifies Discord's Ed25519 signature", async () => {
    const { verifyDiscord } = await import("../src/discordBot");
    const kp = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
    const pub = Buffer.from(await crypto.subtle.exportKey("raw", kp.publicKey)).toString("hex");
    const body = '{"type":1}';
    const sig = Buffer.from(await crypto.subtle.sign("Ed25519", kp.privateKey, new TextEncoder().encode("1700000000" + body))).toString("hex");
    const h = (s: string) => new Headers({ "x-signature-ed25519": s, "x-signature-timestamp": "1700000000" });
    const now = 1700000000;
    expect(await verifyDiscord(pub, h(sig), body, now)).toBe(true);
    expect(await verifyDiscord(pub, h(sig), body + " ", now)).toBe(false);
    expect(await verifyDiscord(pub, h("00".repeat(64)), body, now)).toBe(false);
  });

  it("answers pings and turns away people who aren't listed", async () => {
    const { ctx, fakes } = makeTestCtx();
    expect(await run(ctx, { type: 1 })).toEqual({ type: 1 });
    const res = await run(ctx, cmd("999", "ada", { message: "hi" }));
    expect(res.data.content).toMatch(/not set up/);
    expect(fakes.calls.some((c) => c.method === "createSession")).toBe(false);
  });

  it("lets the owner instruct Ada and sends her replies to Discord DMs", async () => {
    const { ctx, fakes } = makeTestCtx();
    const res = await run(ctx, cmd(OWNER, "ada", { message: "Triage the sandbox" }));
    expect(res.data.content).toMatch(/Sent to Ada/);
    expect(res.data.flags).toBe(64);
    const create = fakes.calls.find((c) => c.method === "createSession")!.args[0] as any;
    expect(create.text).toBe("Triage the sandbox");
    const sid = Object.keys(fakes.sessions)[0];
    fakes.sessions[sid] = { id: sid, status: "idle", agent: "agent_ada", stop_reason: { type: "end_turn" } };
    fakes.events[sid] = [{ id: "e1", type: "agent.message", content: [{ type: "text", text: "Assigned T-1 to Mira." }] }];
    await processSession(ctx, sid);
    expect(fakes.dms).toEqual([{ user: OWNER, content: "Ada: Assigned T-1 to Mira.", buttons: [{ label: "Reply", custom_id: "rp:1", style: 2 }] }]);
    expect(fakes.sent).toHaveLength(0); // nothing leaks to Telegram
  });

  it("labels members' messages to Ada as ask-only", async () => {
    const { ctx, fakes } = makeTestCtx();
    await run(ctx, cmd(JANE, "ada", { message: "How's triage?" }));
    const create = fakes.calls.find((c) => c.method === "createSession")!.args[0] as any;
    expect(create.text).toMatch(/^Jane Doe \(TSC member\) asks on Discord\. They cannot instruct or approve/);
  });

  it("owner rights on Discord come only from the secret", async () => {
    const { roleFor } = await import("../src/people");
    const { ctx } = makeTestCtx();
    expect(roleFor(ctx, "discord", OWNER)).toBe("owner");
    ctx.ownerDiscordId = undefined;
    expect(roleFor(ctx, "discord", OWNER)).toBeNull();
    expect(roleFor(ctx, "discord", JANE)).toBe("member");
  });

  it("DMs medium-risk cards, approves from a button, and updates both apps", async () => {
    const { ctx, fakes } = makeTestCtx();
    await queue(ctx, "discord.announce", "announcements", "otto");
    expect(fakes.sent).toHaveLength(1); // Telegram card
    expect(fakes.dms).toHaveLength(1); // Discord card
    expect(fakes.dms[0].buttons).toHaveLength(3);
    const res = await run(ctx, click(OWNER, "a:D-1"));
    expect(res).toEqual({ type: 6 });
    expect((await ctx.db.getDecision("D-1"))?.status).toBe("executed");
    expect(fakes.dcEdits.at(-1)?.content).toContain("**Result:** DRY RUN");
    expect(fakes.dcEdits.at(-1)?.buttons).toEqual([]);
  });

  it("keeps high-risk decisions and tool calls in Telegram", async () => {
    const { ctx, fakes } = makeTestCtx();
    const { postDecision } = await import("../src/agents");
    const high = await ctx.db.createDecision({ agent: "mira", kind: "github.merge", target: "x", summary: "s", rationale: "r", risk: "high" });
    const tool = await ctx.db.createDecision({
      agent: "mira", kind: "tool.confirm", target: "bash", summary: "s", rationale: "r", risk: "medium", session_id: "s1", tool_use_id: "t1",
    });
    await postDecision(ctx, high);
    await postDecision(ctx, tool);
    expect(fakes.sent).toHaveLength(2); // both reach Telegram
    expect(fakes.dms).toHaveLength(0); // neither reaches Discord
    for (const d of [high, tool]) {
      const res = await run(ctx, click(OWNER, `a:${d.id}`));
      expect(res.data.content).toMatch(/approve it in Telegram/);
      expect((await ctx.db.getDecision(d.id))?.status).toBe("open");
    }
  });

  it("refuses button clicks from anyone but the owner", async () => {
    const { ctx } = makeTestCtx();
    await queue(ctx, "linkedin.post", "accordproject/virtual-agent-org-sandbox#3");
    const res = await run(ctx, click(JANE, "a:D-1"));
    expect(res.data.content).toMatch(/Only the owner/);
    expect((await ctx.db.getDecision("D-1"))?.status).toBe("open");
  });

  it("rejects through a form with an optional note", async () => {
    const { ctx } = makeTestCtx();
    await queue(ctx, "linkedin.post", "accordproject/virtual-agent-org-sandbox#3");
    const modal = await run(ctx, click(OWNER, "r:D-1"));
    expect(modal.type).toBe(9);
    expect(modal.data.custom_id).toBe("rn:D-1");
    await run(ctx, { type: 5, user: { id: OWNER }, data: { custom_id: "rn:D-1", components: [{ components: [{ custom_id: "note", value: "Needs tests" }] }] } });
    const d = await ctx.db.getDecision("D-1");
    expect(d?.status).toBe("rejected");
    expect(d?.note).toBe("Needs tests");
  });

  it("lets the owner stop agents but not resume or revoke from Discord", async () => {
    const { ctx, fakes } = makeTestCtx();
    expect((await run(ctx, cmd(JANE, "stop", { agent: "mira" }))).data.content).toMatch(/Only the owner/);
    const res = await run(ctx, cmd(OWNER, "stop", { agent: "mira" }));
    expect(res.type).toBe(5);
    expect(await ctx.db.agentStatus("mira")).toBe("stopped");
    expect(fakes.originals[0].content).toMatch(/Mira stopped/);
    expect((await run(ctx, cmd(OWNER, "revoke", { agent: "mira" }))).data.content).toMatch(/Telegram-only/);
  });

  it("registers commands that list only active agents", async () => {
    const { commandDefinitions } = await import("../src/discordInteractions");
    const defs = commandDefinitions([{ name: "ada", title: "Chief of Staff" }, { name: "mira", title: "Maintainer Desk" }]);
    expect(defs.map((d) => d.name)).toEqual(["ada", "ask", "status", "queue", "pause", "stop", "autoapprove", "Reply to agent"]);
    expect((defs.at(-1) as any).type).toBe(3); // a message command, in the message's Apps menu
    const ask = defs.find((d) => d.name === "ask") as any;
    expect(ask.options[0].choices).toEqual([
      { name: "Ada (Chief of Staff)", value: "ada" },
      { name: "Mira (Maintainer Desk)", value: "mira" },
    ]);
  });

  it("registers every command for the server and the bot's DMs", async () => {
    const { commandDefinitions } = await import("../src/discordInteractions");
    for (const d of commandDefinitions([{ name: "ada", title: "Chief of Staff" }]) as any[]) {
      expect(d.contexts).toEqual([0, 1]); // GUILD, BOT_DM
      expect(d.integration_types).toEqual([0]); // installed in a server
    }
  });

  it("takes /ada from a DM with the bot", async () => {
    const { ctx, fakes } = makeTestCtx();
    const res = await run(ctx, { type: 2, user: { id: OWNER }, data: { name: "ada", options: [{ name: "message", value: "Any news?" }] } });
    expect(res.data.content).toMatch(/Sent to Ada/);
    const create = fakes.calls.find((c) => c.method === "createSession")!.args[0] as any;
    expect(create.text).toBe("Any news?");
  });
});

describe("#agent-ops pings", () => {
  const ping = (ctx: any, mention: unknown, text = "accordproject/concerto#3 has waited 4 days for review") =>
    handleTool(ctx, "mira", "s", "request_action", {
      kind: "discord.ops", target: "discord:#agent-ops", summary: "Nudge reviewers", rationale: "r", risk: "low",
      payload: { text, mention },
    });

  it("shows who will be pinged on the card, and pings only them once approved", async () => {
    const { ctx, fakes } = makeTestCtx({ dryRun: false });
    await ping(ctx, ["@alikhan", "Jane Doe"]);
    expect(fakes.sent[0].text).toContain("Posts to: #agent-ops");
    expect(fakes.sent[0].text).toContain("Pings: Ali Khan, Jane Doe");
    expect(await approve(ctx, "D-1")).toBe("D-1: Posted to #agent-ops pinging Ali Khan, Jane Doe");
    expect(fakes.ops).toEqual([{ text: "[concerto#3](<https://github.com/accordproject/concerto/pull/3>) has waited 4 days for review", ids: ["223456789012345678", "123456789012345678"] }]);
  });

  it("links each PR the nudge names, without link previews", async () => {
    const { ctx, fakes } = makeTestCtx({ dryRun: false });
    await ping(ctx, ["alikhan"], "Waiting: accordproject/apap#304, see github.com/accordproject/apap/pull/325 and https://github.com/accordproject/apap/pulls");
    expect(fakes.sent[0].text).toContain("Waiting: accordproject/apap#304");
    await approve(ctx, "D-1");
    expect(fakes.ops[0].text).toBe(
      "Waiting: [apap#304](<https://github.com/accordproject/apap/pull/304>), see [apap#325](<https://github.com/accordproject/apap/pull/325>) and https://github.com/accordproject/apap/pulls",
    );
  });

  it("pings a maintainer group's members who have a Discord id, and lists the rest on the card", async () => {
    const { ctx, fakes } = makeTestCtx({ dryRun: false });
    await ping(ctx, ["@accordproject/maintainers-concerto"]);
    expect(fakes.sent[0].text).toContain("Pings: Ali Khan, Jane Doe");
    expect(fakes.sent[0].text).toContain("For: accordproject/maintainers-concerto");
    expect(fakes.sent[0].text).toContain("Not pinged (no Discord id): Sam Lee, gone-login");
    expect(await approve(ctx, "D-1")).toBe("D-1: Posted to #agent-ops pinging Ali Khan, Jane Doe");
    expect(fakes.ops).toEqual([{ text: "[concerto#3](<https://github.com/accordproject/concerto/pull/3>) has waited 4 days for review", ids: ["223456789012345678", "123456789012345678"] }]);
  });

  it("lists anyone without a Discord id as not pinged, and refuses when no one can be pinged", async () => {
    const { ctx, fakes } = makeTestCtx({ dryRun: false });
    await ping(ctx, ["alikhan", "stranger"]);
    expect(fakes.sent[0].text).toContain("Not pinged (no Discord id): stranger");
    expect(await approve(ctx, "D-1")).toBe("D-1: Posted to #agent-ops pinging Ali Khan");
    await expect(ping(ctx, ["stranger"])).rejects.toThrow(/Can't ping anyone: stranger/);
    expect(await ctx.db.getDecision("D-2")).toBeNull();
  });

  it("shows on the card who a team's ping leaves out", async () => {
    const { ctx, fakes } = makeTestCtx({ dryRun: false });
    await handleTool(ctx, "mira", "s", "request_action", {
      kind: "discord.ops", target: "discord:#agent-ops", summary: "Nudge reviewers", rationale: "r", risk: "low",
      payload: { text: "accordproject/concerto#3 has waited 4 days for review", mention: ["maintainers-concerto"], exclude: ["janedoe"] },
    });
    expect(fakes.sent[0].text).toContain("Pings: Ali Khan");
    expect(fakes.sent[0].text).toContain("Left out (author or owner): Jane Doe");
  });

  it("is low risk, so it can be approved from Discord", async () => {
    const { ctx, fakes } = makeTestCtx();
    await ping(ctx, ["janedoe"]);
    expect(fakes.dms).toHaveLength(1);
  });

  it("puts the pings first and lets nothing else ping", async () => {
    const { composePost } = await import("../src/discord");
    const p = composePost("@everyone see <@999> please", ["123456789012345678", "123456789012345678", "x"]);
    expect(p.chunks[0].startsWith("<@123456789012345678>\n@everyone")).toBe(true);
    expect(p.allowed_mentions).toEqual({ parse: [], users: ["123456789012345678"] });
  });
});

describe("status formatting", () => {
  const sample = {
    phase: 1,
    dryRun: false,
    monthCents: 312,
    creditUsd: 200,
    agents: [
      {
        name: "ada", title: "Chief of Staff", state: "active", tasks: 1, decisions: 0, weekCents: 142,
        last: { at: "2026-10-31 20:15:03", line: "Assigned T-4 to Mira", doing: ["Assigned T-4 to Mira"], blocked: [] },
      },
      { name: "mira", title: "Maintainer Desk", state: "paused", tasks: 2, decisions: 1, weekCents: 170 },
    ],
  };

  it("renders Discord status as one card per agent", async () => {
    const { statusCards } = await import("../src/status");
    const p = statusCards(sample);
    expect(p.content.split("\n")[0]).toBe("### Agent network · Phase 1");
    expect(p.content).toContain("$3.12 of $200 credits this month (2%)");
    expect(p.embeds!.map((e) => e.title)).toEqual(["🟢 Ada · Chief of Staff", "⏸️ Mira · Maintainer Desk · paused"]);
    expect(p.embeds!.map((e) => e.color)).toEqual([0x2e9e5b, 0xe0a100]);
    expect(p.embeds![0].description).toBe("1 open task · 0 decisions waiting · $1.42 this week\n\n**Last report** 10-31 20:15\n- Assigned T-4 to Mira");
    expect(p.embeds![1].description).toBe("2 open tasks · 1 decision waiting · $1.70 this week\n\nNo report yet.");
  });

  it("shows the whole report and what is blocked", async () => {
    const { statusCards, discordSafe } = await import("../src/status");
    const long = "Reviewing accordproject/concerto#1590 ".repeat(8).trim();
    const p = statusCards({
      ...sample,
      agents: [{ ...sample.agents[0], last: { at: "2026-11-01 09:00:00", line: long, doing: [long, "Triage pass"], blocked: ["Needs @mttrbrts to approve D-7"] } }],
    });
    const d = p.embeds![0].description;
    expect(d).toContain(`- ${discordSafe(long, 4096)}`);
    expect(long.length).toBeGreaterThan(140);
    expect(d).toContain("- Triage pass");
    expect(d).toContain("**Blocked**\n- Needs @\u200bmttrbrts to approve D-7");
  });

  it("keeps ten agents' cards within Discord's limits", async () => {
    const { statusCards } = await import("../src/status");
    const busy = { ...sample.agents[0], last: { at: "2026-11-01 09:00:00", line: "x", doing: ["y".repeat(3000)], blocked: ["z".repeat(3000)] } };
    const p = statusCards({ ...sample, agents: Array.from({ length: 10 }, (_, i) => ({ ...busy, name: `agent${i}` })) });
    expect(p.embeds).toHaveLength(10);
    const total = p.embeds!.reduce((n, e) => n + (e.title ?? "").length + e.description.length, 0);
    expect(total).toBeLessThanOrEqual(6000);
    expect(p.embeds!.every((e) => e.description.length <= 4096 && e.description.endsWith("…"))).toBe(true);
  });

  it("answers /status with cards, after Discord's deadline", async () => {
    const { handleInteraction } = await import("../src/discordInteractions");
    const { ctx, fakes } = makeTestCtx();
    const later: Promise<unknown>[] = [];
    const res: any = await handleInteraction(ctx, { type: 2, token: "t", user: { id: ctx.ownerDiscordId! }, data: { name: "status" } }, (p) => later.push(p));
    expect(res).toEqual({ type: 5, data: { flags: 64 } });
    await Promise.all(later);
    expect(fakes.originals[0].token).toBe("t");
    expect(fakes.originals[0].embeds!.length).toBeGreaterThan(0);
  });

  it("shows each report's age and the sessions at work", async () => {
    const { statusCards, statusPlain } = await import("../src/status");
    const s = {
      ...sample,
      asOf: "2026-11-03 20:15:03",
      agents: [{ ...sample.agents[0], live: { count: 2, since: "2026-11-03 17:10:00" } }, { ...sample.agents[1], live: { count: 1, since: "2026-11-03 20:03:00" } }],
    };
    const plain = statusPlain(s).split("\n");
    expect(plain[2]).toBe("  working now: 2 sessions, the oldest started 3h ago");
    expect(plain[3]).toBe("  last report 2026-10-31 20:15:03 (3d ago): Assigned T-4 to Mira");
    expect(plain[5]).toBe("  working now: 1 session, started 12m ago");
    const cards = statusCards(s).embeds!;
    expect(cards[0].description).toContain("**Working now** · 2 sessions, the oldest started 3h ago\n\n**Last report** 10-31 20:15 · 3d ago");
  });

  it("lists open tasks, at most five, with why a blocked one stopped", async () => {
    const { statusCards, statusPlain, TASKS_SHOWN } = await import("../src/status");
    const openTasks = Array.from({ length: 7 }, (_, i) => ({ id: `T-${i + 1}`, status: i ? "running" : "blocked", title: `Review concerto PR ${i + 1}`, at: "2026-11-01 20:15:03", ...(i ? {} : { why: "Ran out of its session budget" }) }));
    const s = { ...sample, asOf: "2026-11-03 20:15:03", agents: [{ ...sample.agents[1], tasks: 7, blockedTasks: 1, openTasks }] };
    const d = statusCards(s).embeds![0].description;
    expect(d).toContain("\n- T-1 · blocked · Review concerto PR 1 (2d ago): Ran out of its session budget\n- T-2 · running · Review concerto PR 2 (2d ago)");
    expect(d).not.toContain(`T-${TASKS_SHOWN + 1} `);
    expect(d).toContain("- 2 more");
    expect(statusPlain(s)).toContain("\n  T-1 · blocked · Review concerto PR 1 (2d ago): Ran out of its session budget");
  });

  it("says how long ago, in the largest unit that reads well", async () => {
    const { ago } = await import("../src/status");
    const now = "2026-11-03 12:00:00";
    expect(ago("2026-11-03 11:59:30", now)).toBe("just now");
    expect(ago("2026-11-03 11:15:00", now)).toBe("45m ago");
    expect(ago("2026-11-02 12:00:00", now)).toBe("24h ago");
    expect(ago("2026-10-31 12:00:00", now)).toBe("3d ago");
  });

  it("keeps the Telegram text as it was", async () => {
    const { statusPlain } = await import("../src/status");
    expect(statusPlain(sample).split("\n")[1]).toBe("Ada (Chief of Staff) · active · tasks 1 · decisions 0 · 7d $1.42");
  });

  it("stops agent-written text from pinging or breaking the layout", async () => {
    const { discordSafe } = await import("../src/status");
    expect(discordSafe("ping @everyone **now**\n# big")).toBe("ping @​everyone \\*\\*now\\*\\* \\# big");
    expect(discordSafe("x".repeat(200)).length).toBe(140);
  });

  it("renders the queue with risk markers", async () => {
    const { queueMarkdown } = await import("../src/status");
    const { ctx } = makeTestCtx();
    await handleTool(ctx, "mira", "s", "request_action", {
      kind: "linkedin.post", target: "accordproject/virtual-agent-org-sandbox#3", summary: "Merge docs fix", rationale: "r", risk: "low",
    });
    const md = queueMarkdown(await ctx.db.listDecisions({ status: "open" }), "-# 1 card sent to your DMs.");
    expect(md).toBe("### Decision queue · 1 waiting\n\n🟡 **D-1** · Mira · `linkedin.post`\n-# Merge docs fix\n\n-# 1 card sent to your DMs.");
    expect(queueMarkdown([])).toBe("### Decision queue\nNothing waiting.");
  });
});

describe("message.person as a Discord DM", () => {
  const run = async (to: unknown, network?: any) => {
    const { executeDecision } = await import("../src/executors");
    const base = makeTestCtx().ctx.network;
    const { ctx, fakes } = makeTestCtx({
      dryRun: false,
      network: { ...base, action_kinds: { ...base.action_kinds, "message.person": { risk: "medium", executor: "discord_dm" } }, ...network },
    });
    const d = await ctx.db.createDecision({ agent: "otto", kind: "message.person", target: "Jane Doe", summary: "Briefing", rationale: "r", risk: "medium", payload: { to, text: "Agenda for tomorrow" } });
    return { r: await executeDecision(ctx, d), fakes };
  };

  it("DMs people listed with a Discord id", async () => {
    const { r, fakes } = await run(["janedoe"]);
    expect(r).toEqual({ ok: true, result: "Sent a Discord DM to Jane Doe" });
    expect(fakes.dms).toEqual([{ user: "123456789012345678", content: "Agenda for tomorrow" }]);
  });

  it("falls back to a manual send when someone can't be DMed", async () => {
    const { r, fakes } = await run(["samlee"]);
    expect(r.manual).toBe(true);
    expect(r.result).toMatch(/Can't DM Sam Lee: no Discord id/);
    expect(fakes.dms).toHaveLength(0);
  });

  it("refuses to run with no recipient", async () => {
    const { r, fakes } = await run(undefined);
    expect(r).toMatchObject({ ok: false });
    expect(r.result).toMatch(/payload.to is required/);
    expect(fakes.dms).toHaveLength(0);
  });
});

describe("DMs to TSC members and maintainers go without a card (decision 103)", () => {
  const TEXT = "Tech WG briefing for Wednesday. Agenda: release plan, then open actions.";
  const ask = (to: unknown, extra: Record<string, unknown> = {}) => ({ kind: "message.person", target: "x", summary: "Briefing", rationale: "Weekly", risk: "medium", payload: { to, text: TEXT }, ...extra });
  const setup = () => makeTestCtx({ dryRun: false });
  // The owner's own approval cards arrive as DMs too; these are the DMs to the recipients.
  const sentTo = (fakes: any) => fakes.dms.filter((d: any) => d.user !== "111111111111111111");

  it("sends at once, signed by the agent, with no card", async () => {
    const { ctx, fakes } = setup();
    const out = await handleTool(ctx, "otto", "s", "request_action", ask(["janedoe", "Ali Khan"]));
    expect(out).toMatch(/^D-\d+ done: Sent a Discord DM to Jane Doe, Ali Khan/);
    expect(sentTo(fakes).map((d: any) => d.user)).toEqual(["123456789012345678", "223456789012345678"]);
    expect(sentTo(fakes)[0].content).toBe(`${TEXT}\n\n-# Sent automatically by Otto (Meetings), an Accord Project agent.`);
    expect(fakes.sent).toEqual([]);
    expect(fakes.dcEdits).toEqual([]);
    expect(await ctx.db.getDecision(out.match(/D-\d+/)![0])).toMatchObject({ status: "executed", decided_by: "gateway", decided_via: "auto" });
  });

  it("sends a second DM to the same person within a day to Matt as a card, saying why", async () => {
    const { ctx, fakes } = setup();
    await handleTool(ctx, "otto", "s", "request_action", ask(["janedoe"]));
    const out = await handleTool(ctx, "otto", "s", "request_action", ask(["janedoe"]));
    expect(out).toMatch(/^Queued as D-\d+/);
    expect(sentTo(fakes)).toHaveLength(1);
    const d = await ctx.db.getDecision(out.match(/D-\d+/)![0]);
    expect(d?.status).toBe("open");
    expect(d?.rationale).toMatch(/Jane Doe already had a DM from Otto in the last 24 hours/);
    // Someone else is still fine.
    expect(await handleTool(ctx, "otto", "s", "request_action", ask(["alikhan"]))).toMatch(/done/);
  });

  it("sends a card when someone has no Discord id, the text looks unfinished, the agent rates it high, or a member set it going", async () => {
    const { ctx, fakes } = setup();
    const card = async (input: any, session = "s") => {
      const out = await handleTool(ctx, "otto", session, "request_action", input);
      expect(out).toMatch(/^Queued as D-\d+/);
      return (await ctx.db.getDecision(out.match(/D-\d+/)![0]))!;
    };
    expect((await card(ask(["samlee"]))).rationale).toMatch(/Sam Lee has no Discord id/);
    expect((await card({ ...ask(["janedoe"]), payload: { to: ["janedoe"], text: "Agenda: [insert agenda here]." } })).rationale).toMatch(/looks unfinished/);
    await card(ask(["janedoe"], { risk: "high" }));
    await ctx.db.upsertSession({ id: "sesn_m", agent: "otto", origin: "task", started_by: "member:discord:Ali Khan" });
    await card(ask(["janedoe"]), "sesn_m");
    expect(sentTo(fakes)).toEqual([]);
  });

  it("sends a card for everything when the kind isn't auto", async () => {
    const { ctx: base } = setup();
    const { ctx, fakes } = makeTestCtx({ dryRun: false, network: { ...base.network, action_kinds: { ...base.network.action_kinds, "message.person": { risk: "medium", executor: "discord_dm" } } } });
    expect(await handleTool(ctx, "otto", "s", "request_action", ask(["janedoe"]))).toMatch(/^Queued as D-\d+/);
    expect(sentTo(fakes)).toEqual([]);
  });
});

describe("#agent-ops posts go without a card (decision 103)", () => {
  const TEXT = "accordproject/concerto#3 has waited 4 days for review";
  const setup = () => {
    const base = makeTestCtx().ctx.network;
    return makeTestCtx({ dryRun: false, network: { ...base, action_kinds: { ...base.action_kinds, "discord.ops": { risk: "low", executor: "discord_ops", auto: true } }, agents: { ...base.agents, ada: { ...base.agents.ada, requestable: ["discord.ops"] } } } });
  };
  const post = (ctx: any, mention: unknown, { agent = "mira", text = TEXT, session = "s", risk = "low" } = {}) =>
    handleTool(ctx, agent, session, "request_action", { kind: "discord.ops", target: "discord:#agent-ops", summary: "Nudge", rationale: "r", risk, payload: { text, mention } });
  const held = async (ctx: any, out: string) => {
    expect(out).toMatch(/^Queued as D-\d+/);
    return (await ctx.db.getDecision(out.match(/D-\d+/)![0]))!.rationale as string;
  };

  it("posts at once, pinging who it names, with no card", async () => {
    const { ctx, fakes } = setup();
    expect(await post(ctx, ["alikhan", "maintainers-concerto"], {})).toMatch(/^D-\d+ done: Posted to #agent-ops pinging Ali Khan/);
    expect(fakes.ops).toHaveLength(1);
    expect(fakes.sent).toEqual([]);
  });

  it("sends a card when someone named can't be pinged, the text looks unfinished, Ada asked, a member set it going, or it's rated high", async () => {
    const { ctx, fakes } = setup();
    expect(await held(ctx, await post(ctx, ["alikhan", "stranger"]))).toMatch(/stranger can't be pinged/);
    expect(await held(ctx, await post(ctx, ["alikhan"], { text: `${TEXT}. TODO: add the rest` }))).toMatch(/looks unfinished \("TODO"\)/);
    expect(await held(ctx, await post(ctx, ["alikhan"], { agent: "ada" }))).toMatch(/Ada's posts always need approval/);
    await held(ctx, await post(ctx, ["alikhan"], { risk: "high" }));
    await ctx.db.upsertSession({ id: "sesn_m", agent: "mira", origin: "task", started_by: "member:discord:Ali Khan" });
    await held(ctx, await post(ctx, ["alikhan"], { session: "sesn_m" }));
    expect(fakes.ops).toEqual([]);
  });

  it("sends a card once the agent has posted 5 times in a day", async () => {
    const { ctx, fakes } = setup();
    for (let i = 0; i < 5; i++) expect(await post(ctx, ["alikhan"])).toMatch(/done/);
    expect(await held(ctx, await post(ctx, ["alikhan"]))).toMatch(/Mira has already posted 5 times in the last 24 hours/);
    expect(fakes.ops).toHaveLength(5);
  });
});

describe("replying to an agent's message", () => {
  const OWNER = "111111111111111111";
  const JANE = "123456789012345678";
  const run = async (ctx: any, i: any) => {
    const pending: Promise<unknown>[] = [];
    const { handleInteraction } = await import("../src/discordInteractions");
    const res: any = await handleInteraction(ctx, { token: "tok", ...i }, (p) => pending.push(p));
    await Promise.all(pending);
    return res;
  };
  const click = (user: string, custom_id: string) => ({ type: 3, user: { id: user }, data: { custom_id } });
  const submit = (user: string, custom_id: string, value: string) => ({
    type: 5,
    user: { id: user },
    data: { custom_id, components: [{ components: [{ custom_id: "text", value }] }] },
  });
  const tgReply = (replyTo: { message_id: number; text?: string; bot?: boolean }, text: string) => ({
    update_id: 1,
    message: {
      message_id: 900,
      from: { id: 42 },
      chat: { id: 42, type: "private" },
      text,
      reply_to_message: { message_id: replyTo.message_id, from: { id: 7, is_bot: replyTo.bot ?? true }, chat: { id: 42, type: "private" }, text: replyTo.text },
    },
  });
  const sends = (fakes: any) => fakes.calls.filter((c: any) => c.method === "sendMessage").map((c: any) => c.args);
  const creates = (fakes: any) => fakes.calls.filter((c: any) => c.method === "createSession").map((c: any) => c.args[0]);

  it("sends a Telegram reply to a scheduled check-in back to that session, and her answer to the chat", async () => {
    const { ctx, fakes } = makeTestCtx();
    await ctx.db.upsertSession({ id: "sesn_checkin", agent: "ada", origin: "deployment" });
    await handleTool(ctx, "ada", "sesn_checkin", "send_to_matt", { text: "Check-in. 3. Close the stale PRs?" });
    const msgId = (await ctx.db.getSent(1))!.message_id!;

    await handleUpdate(ctx, tgReply({ message_id: Number(msgId), text: "Check-in. 3. Close the stale PRs?" }, "Yes, close them"));
    const [[sid, text]] = sends(fakes);
    expect(sid).toBe("sesn_checkin");
    expect(text).toContain("> Check-in. 3. Close the stale PRs?");
    expect(text).toMatch(/Yes, close them$/);
    expect(creates(fakes)).toHaveLength(0);

    // Her answer now comes back to the chat the reply came from.
    fakes.sessions.sesn_checkin = { id: "sesn_checkin", status: "idle", agent: "agent_ada", stop_reason: { type: "end_turn" } };
    fakes.events.sesn_checkin = [{ id: "e1", type: "agent.message", content: [{ type: "text", text: "Queued closures as D-3." }] }];
    await processSession(ctx, "sesn_checkin");
    expect(fakes.sent.at(-1)).toMatchObject({ chatId: 42, text: "Ada: Queued closures as D-3." });
  });

  it("starts a fresh session with the message quoted when the original is spent", async () => {
    const { ctx, fakes } = makeTestCtx();
    await ctx.db.upsertSession({ id: "sesn_old", agent: "ada", origin: "deployment", status: "idle:budget_reached" });
    await handleTool(ctx, "ada", "sesn_old", "send_to_matt", { text: "Shall I ask Otto for the agenda?" });
    const msgId = Number((await ctx.db.getSent(1))!.message_id);
    await handleUpdate(ctx, tgReply({ message_id: msgId }, "Yes please"));
    expect(sends(fakes)).toHaveLength(0);
    const [create] = creates(fakes);
    expect(create.agentId).toBe("agent_ada");
    expect(create.text).toMatch(/^Yes please/);
    expect(create.text).toContain("> Shall I ask Otto for the agenda?");
    expect((await ctx.db.getSession("sesn_1"))?.chat_id).toBe(42);
  });

  it("sends a Telegram reply to an untracked bot message to the agent it names, quoted", async () => {
    const { ctx, fakes } = makeTestCtx();
    await handleUpdate(ctx, tgReply({ message_id: 55, text: "Mira: PR #12 needs a second reviewer. Ask Dan?" }, "Yes, ask Dan"));
    const [create] = creates(fakes);
    expect(create.agentId).toBe("agent_mira");
    expect(create.text).toContain("> Mira: PR #12 needs a second reviewer. Ask Dan?");
  });

  it("treats a reply to someone else's message as an ordinary message to Ada", async () => {
    const { ctx, fakes } = makeTestCtx();
    await handleUpdate(ctx, tgReply({ message_id: 56, text: "a forwarded note", bot: false }, "What do you make of this?"));
    const [create] = creates(fakes);
    expect(create.text).toBe("What do you make of this?");
  });

  it("puts a Reply button on Discord replies that opens a form for that message", async () => {
    const { ctx, fakes } = makeTestCtx();
    await ctx.db.upsertSession({ id: "sesn_dc", agent: "ada", origin: "discord", discord_user: OWNER });
    fakes.sessions.sesn_dc = { id: "sesn_dc", status: "idle", agent: "agent_ada", stop_reason: { type: "end_turn" } };
    fakes.events.sesn_dc = [{ id: "e1", type: "agent.message", content: [{ type: "text", text: "Option A or B for the agenda?" }] }];
    await processSession(ctx, "sesn_dc");
    const button = (fakes.dms[0].buttons as any[])[0];
    expect(button).toEqual({ label: "Reply", custom_id: "rp:1", style: 2 });

    const form = await run(ctx, click(OWNER, button.custom_id));
    expect(form.type).toBe(9);
    expect(form.data.custom_id).toBe("rpm:1");
    expect(form.data.title).toBe("Reply to Ada");

    const done = await run(ctx, submit(OWNER, "rpm:1", "B"));
    expect(done.data.content).toMatch(/Sent to Ada/);
    const [[sid, text]] = sends(fakes);
    expect(sid).toBe("sesn_dc");
    expect(text).toContain("> Ada: Option A or B for the agenda?");
  });

  it("lets only the person a message was sent to reply to it", async () => {
    const { ctx, fakes } = makeTestCtx();
    await ctx.db.upsertSession({ id: "sesn_dc", agent: "ada", origin: "discord", discord_user: OWNER });
    fakes.sessions.sesn_dc = { id: "sesn_dc", status: "idle", agent: "agent_ada", stop_reason: { type: "end_turn" } };
    fakes.events.sesn_dc = [{ id: "e1", type: "agent.message", content: [{ type: "text", text: "Private to Matt" }] }];
    await processSession(ctx, "sesn_dc");
    expect((await run(ctx, click(JANE, "rp:1"))).data.content).toMatch(/can't be replied to/);
    expect((await run(ctx, submit(JANE, "rpm:1", "hi"))).data.content).toMatch(/can't be replied to/);
    expect(sends(fakes)).toHaveLength(0);
  });

  it("offers Reply to agent on any bot message, quoting ones it didn't record", async () => {
    const { ctx, fakes } = makeTestCtx();
    const menu = (target: string, message: { content: string; author: { bot: boolean } }) => ({
      type: 2,
      user: { id: OWNER },
      data: { name: "Reply to agent", type: 3, target_id: target, resolved: { messages: { [target]: message } } },
    });
    const form = await run(ctx, menu("m-old", { content: "Otto: Publish last week's recording?", author: { bot: true } }));
    expect(form.data.title).toBe("Reply to Otto");
    await run(ctx, submit(OWNER, form.data.custom_id, "Yes"));
    const [create] = creates(fakes);
    expect(create.agentId).toBe("agent_otto");
    expect(create.text).toContain("> Otto: Publish last week's recording?");

    const refused = await run(ctx, menu("m-human", { content: "hello", author: { bot: false } }));
    expect(refused.data.content).toMatch(/message from the agent network's bot/);
  });

  it("marks a member's reply as theirs", async () => {
    const { ctx, fakes } = makeTestCtx();
    const { sendAgentMessage } = await import("../src/agents");
    await ctx.db.upsertSession({ id: "sesn_m", agent: "ada", origin: "discord", discord_user: JANE });
    await sendAgentMessage(ctx, { discord: JANE }, { agent: "ada", sessionId: "sesn_m" }, "Ada: Triage is on track.");
    await run(ctx, submit(JANE, "rpm:1", "Thanks, what about #12?"));
    const [[, text]] = sends(fakes);
    expect(text).toMatch(/Jane Doe \(TSC member\) asks on Discord/);
  });

  it("starts a fresh session once the original has used 80% of its budget", async () => {
    const { replyToAgentMessage } = await import("../src/agents");
    const { ctx, fakes } = makeTestCtx();
    await ctx.db.upsertSession({ id: "sesn_full", agent: "ada", origin: "deployment" });
    await ctx.db.updateSession("sesn_full", "idle", 120); // Ada's budget is 150
    await replyToAgentMessage(ctx, { agent: "ada", session_id: "sesn_full", text: "Shall I?" }, { telegram: 42 }, "Yes", "owner");
    expect(sends(fakes)).toHaveLength(0);
    expect(creates(fakes)[0].text).toContain("> Shall I?");

    await ctx.db.upsertSession({ id: "sesn_room", agent: "ada", origin: "deployment" });
    await ctx.db.updateSession("sesn_room", "idle", 119);
    await replyToAgentMessage(ctx, { agent: "ada", session_id: "sesn_room", text: "Shall I?" }, { telegram: 42 }, "Yes", "owner");
    expect(sends(fakes).map(([sid]: any[]) => sid)).toEqual(["sesn_room"]);
  });

  it("starts a fresh session when the original is waiting, and leaves its reply target alone", async () => {
    const { replyToAgentMessage } = await import("../src/agents");
    const { ManagedAgentsError } = await import("../src/managed");
    const { ctx, fakes } = makeTestCtx();
    await ctx.db.upsertSession({ id: "sesn_wait", agent: "ada", origin: "deployment" });
    (ctx.managed as any).sendMessage = async () => {
      throw new ManagedAgentsError(400, '{"error":{"message":"waiting on responses to events [sevt_1]"}}', "/sessions/x/events");
    };
    const sid = await replyToAgentMessage(ctx, { agent: "ada", session_id: "sesn_wait", text: "Shall I?" }, { telegram: 42 }, "Yes", "owner");
    expect(sid).not.toBe("sesn_wait");
    expect(creates(fakes)[0].text).toContain("> Shall I?");
    expect((await ctx.db.getSession("sesn_wait"))?.chat_id).toBeNull();
    expect((await ctx.db.getSession(sid))?.chat_id).toBe(42);
  });

  it("passes on errors that don't mean the session is waiting", async () => {
    const { replyToAgentMessage } = await import("../src/agents");
    const { ctx, fakes } = makeTestCtx();
    await ctx.db.upsertSession({ id: "sesn_err", agent: "ada", origin: "deployment" });
    (ctx.managed as any).sendMessage = async () => {
      throw new Error("boom");
    };
    await expect(replyToAgentMessage(ctx, { agent: "ada", session_id: "sesn_err", text: "x" }, { telegram: 42 }, "Yes", "owner")).rejects.toThrow("boom");
    expect(creates(fakes)).toHaveLength(0);
  });

  it("refuses a reply to a paused agent", async () => {
    const { replyToAgentMessage } = await import("../src/agents");
    const { ctx, fakes } = makeTestCtx();
    await ctx.db.upsertSession({ id: "sesn_p", agent: "mira", origin: "deployment" });
    await ctx.db.setAgentStatus("mira", "paused");
    await expect(replyToAgentMessage(ctx, { agent: "mira", session_id: "sesn_p", text: "x" }, { telegram: 42 }, "Yes", "owner")).rejects.toThrow(/paused/);
    expect(sends(fakes)).toHaveLength(0);
  });

  it("names the agent from a leading known name, and Ada otherwise", async () => {
    const { agentFromText } = await import("../src/agents");
    const { ctx } = makeTestCtx();
    expect(agentFromText(ctx, "Mira: PR #12 is ready")).toBe("mira");
    expect(agentFromText(ctx, "Note: nothing to report")).toBe("ada");
    expect(agentFromText(ctx, "No name here")).toBe("ada");
  });

  it("quotes at most 1,500 characters of the original", async () => {
    const { replyToAgentMessage } = await import("../src/agents");
    const { ctx, fakes } = makeTestCtx();
    await ctx.db.upsertSession({ id: "sesn_q", agent: "ada", origin: "deployment" });
    await replyToAgentMessage(ctx, { agent: "ada", session_id: "sesn_q", text: "x".repeat(3000) }, { telegram: 42 }, "Yes", "owner");
    const [[, text]] = sends(fakes);
    expect(text).toContain(`> ${"x".repeat(1500)}…`);
    expect(text).not.toContain("x".repeat(1501));
  });

  it("keeps the first 4,000 characters of a sent message, and prunes it on the audit retention", async () => {
    const { ctx } = makeTestCtx();
    const id = await ctx.db.recordSent({ platform: "telegram", recipient: "42", agent: "ada", text: "y".repeat(5000) });
    expect((await ctx.db.getSent(id))?.text).toHaveLength(4000);
    expect((await ctx.db.prune(30, 365)).sent_messages).toBe(0);
    await (ctx.db as any).db.prepare("UPDATE sent_messages SET created_at = datetime('now', '-400 days') WHERE id = ?").bind(id).run();
    expect((await ctx.db.prune(30, 365)).sent_messages).toBe(1);
    expect(await ctx.db.getSent(id)).toBeNull();
  });

  it("splits a long DM and puts the buttons and embeds on the last part", async () => {
    const { DiscordBot } = await import("../src/discordBot");
    const bodies: any[] = [];
    const fake = (async (url: string, init: RequestInit) => {
      if (url.endsWith("/users/@me/channels")) return new Response('{"id":"ch1"}');
      bodies.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ id: `m${bodies.length}` }));
    }) as unknown as typeof fetch;
    const button = { label: "Reply", custom_id: "rp:1", style: 2 as const };
    const long = Array.from({ length: 120 }, (_, i) => `line ${i}`.padEnd(40, ".")).join("\n");
    const res = await new DiscordBot("tok", "app", fake).dm(OWNER, { content: long, buttons: [button], embeds: [{ description: "e" }] });
    expect(bodies.length).toBeGreaterThan(1);
    expect(bodies.every((b) => b.content.length <= 2000 && !b.content.includes("cut short"))).toBe(true);
    expect(bodies.slice(0, -1).every((b) => b.components.length === 0 && b.embeds.length === 0)).toBe(true);
    expect(bodies.at(-1).components[0].components[0].custom_id).toBe("rp:1");
    expect(bodies.at(-1).embeds).toHaveLength(1);
    expect(res).toEqual({ channelId: "ch1", messageId: `m${bodies.length}` });
  });
});

describe("splitting long messages", () => {
  const emoji = "\u{1F600}";

  function expectUnicodeChunks(chunks: string[], limit: number, original: string) {
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.join("")).toBe(original);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(limit);
      // In Unicode mode this property matches lone surrogates, but not valid pairs.
      expect(/\p{Surrogate}/u.test(chunk)).toBe(false);
      const decoded = decoder.decode(encoder.encode(chunk));
      expect(decoded).toBe(chunk);
      expect(decoded).not.toContain("\uFFFD");
    }
  }

  it("keeps a surrogate pair together across Telegram's split boundary", async () => {
    const { Telegram } = await import("../src/telegram");
    const text = "a".repeat(3999) + emoji + "b";
    const chunks: string[] = [];
    const fake: typeof fetch = async (_url, init) => {
      chunks.push(JSON.parse(String(init?.body)).text);
      return new Response(JSON.stringify({ ok: true, result: { message_id: chunks.length } }));
    };
    await new Telegram("test", fake).send(1, text);
    expectUnicodeChunks(chunks, 4000, text);
  });

  it("keeps a surrogate pair together across Discord's split boundary", async () => {
    const { composePost, withLabel } = await import("../src/discord");
    const text = "a".repeat(1999) + emoji + "b";
    expectUnicodeChunks(composePost(text).chunks, 2000, withLabel(text));
  });

  it("keeps a surrogate pair ending exactly at the boundary in the first chunk", async () => {
    const { splitText } = await import("../src/telegram");
    const first = "a".repeat(3998) + emoji;
    const chunks = splitText(first + "b");
    expectUnicodeChunks(chunks, 4000, first + "b");
    expect(chunks).toEqual([first, "b"]);
  });

  it("preserves hard ASCII cuts and the existing preference for later newlines", async () => {
    const { splitText } = await import("../src/telegram");
    expect(splitText("abcdefghij", 4)).toEqual(["abcd", "efgh", "ij"]);
    expect(splitText("a\nbcdefghi", 6)).toEqual(["a\nbcde", "fghi"]);
    expect(splitText("ab\ncdef\n ghi", 8)).toEqual(["ab\ncdef", " ghi"]);
  });

  it("still makes progress at the smallest limits that can hold the input", async () => {
    const { splitText } = await import("../src/telegram");
    expect(splitText("a\u00E9b", 1)).toEqual(["a", "\u00E9", "b"]);
    const text = "a" + emoji + "b";
    const chunks = splitText(text, 2);
    expectUnicodeChunks(chunks, 2, text);
    expect(chunks).toEqual(["a", emoji, "b"]);
  });

  it("rejects a limit too small to fit a surrogate pair", async () => {
    const { splitText } = await import("../src/telegram");
    expect(() => splitText("a" + emoji, 1)).toThrow(RangeError);
  });

  it("rejects a zero limit", async () => {
    const { splitText } = await import("../src/telegram");
    expect(() => splitText("", 0)).toThrow(RangeError);
  });
});

describe("editing a long Telegram card", () => {
  it("edits the last piece, which holds the buttons and the Status line", async () => {
    const { Telegram, splitText } = await import("../src/telegram");
    const bodies: any[] = [];
    const fake = (async (_url: string, init: any) => {
      bodies.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ ok: true, result: { message_id: bodies.length } }));
    }) as unknown as typeof fetch;
    const tg = new Telegram("t", fake);
    const card = Array.from({ length: 300 }, (_, i) => `finding ${i}`.padEnd(30, ".")).join("\n");
    const sent = await tg.send(1, card, { buttons: [[{ text: "Approve", callback_data: "a:D-1" }]] });
    expect(sent).toBe(bodies.length); // the id we're given is the last piece's
    expect(bodies.length).toBeGreaterThan(1);

    const done = `${card}\n\nStatus: approved\nResult: merged`;
    bodies.length = 0;
    await tg.edit(1, sent, done, []);
    const pieces = splitText(done);
    expect(bodies[0].text).toBe(pieces[pieces.length - 1]);
    expect(bodies[0].text).toContain("Result: merged");
    expect(bodies[0].text).not.toContain("finding 0.");
  });
});

describe("maintainers decide on their own repos (decision 89)", () => {
  const OWNER = "111111111111111111";
  const JANE = "123456789012345678";
  const ALI = "223456789012345678";
  const PR = "accordproject/concerto#12";
  const people = NETWORK.people!.map((p) => (p.github === "alikhan" ? { ...p, maintains: ["accordproject/concerto"], areas: ["concerto"] } : p));
  const setup = (o: { author?: string; ceiling?: "none" | "low" | "medium"; failGithub?: boolean } = {}) =>
    makeTestCtx({
      network: { ...NETWORK, people, maintainer_approval_max_risk: o.ceiling ?? "medium" },
      github: async () =>
        ({
          issueState: async () => {
            if (o.failGithub) throw new Error("GitHub GET: 502");
            return { state: "open", pr: true, author: o.author ?? "contrib" };
          },
        }) as any,
    });
  const run = async (ctx: any, i: any) => {
    const pending: Promise<unknown>[] = [];
    const { handleInteraction } = await import("../src/discordInteractions");
    const res: any = await handleInteraction(ctx, { token: "tok", ...i }, (p) => pending.push(p));
    await Promise.all(pending);
    return res;
  };
  const click = (user: string, custom_id: string) => ({ type: 3, user: { id: user }, data: { custom_id } });
  const submitReject = (user: string, id: string, note: string) => ({
    type: 5,
    user: { id: user },
    data: { custom_id: `rn:${id}`, components: [{ components: [{ custom_id: "note", value: note }] }] },
  });
  const comment = (ctx: any, target = PR, risk = "low") =>
    handleTool(ctx, "mira", "s", "request_action", { kind: "github.comment", target, summary: "Thank the author", rationale: "r", risk, payload: { text: "Thanks!" } });

  it("sends the card to the repo's maintainers with Approve and Reject only, and the owner still gets it", async () => {
    const { ctx, fakes } = setup();
    await comment(ctx);
    const toAli = fakes.dms.filter((m) => m.user === ALI);
    expect(toAli).toHaveLength(1);
    expect(toAli[0].content).toContain("You can decide this as a maintainer of accordproject/concerto (decision 89)");
    expect(toAli[0].buttons!.map((b: any) => b.custom_id)).toEqual(["a:D-1", "r:D-1"]);
    // Jane is in the registry's team list here, but people.yaml gives her no repos.
    expect(fakes.dms.some((m) => m.user === JANE)).toBe(false);
    expect(fakes.dms.some((m) => m.user === OWNER)).toBe(true);
  });

  it("a maintainer's approval runs the decision and is recorded as theirs", async () => {
    const { ctx } = setup();
    await comment(ctx);
    const res = await run(ctx, click(ALI, "a:D-1"));
    expect(res.data.content).toMatch(/^Approved D-1/);
    const d = await ctx.db.getDecision("D-1");
    expect(d).toMatchObject({ status: "executed", note: "Approved by Ali Khan, maintainer" });
    const audit = (await (ctx.db as any).db.prepare("SELECT detail FROM audit WHERE event_type = 'maintainer.approved'").all()).results;
    expect(audit.map((r: any) => JSON.parse(r.detail))).toEqual([{ id: "D-1", by: "Ali Khan" }]);
    // A second tap, or the owner's, finds it decided.
    expect((await run(ctx, click(ALI, "a:D-1"))).data.content).toMatch(/already executed/);
  });

  it("a maintainer can reject with a note", async () => {
    const { ctx } = setup();
    await comment(ctx);
    const form = await run(ctx, click(ALI, "r:D-1"));
    expect(form).toMatchObject({ type: 9, data: { custom_id: "rn:D-1" } });
    const res = await run(ctx, submitReject(ALI, "D-1", "Too early"));
    expect(res.data.content).toMatch(/^Rejected D-1/);
    expect(await ctx.db.getDecision("D-1")).toMatchObject({ status: "rejected", note: "Rejected by Ali Khan, maintainer: Too early" });
  });

  it("refuses their own PR, another area's repo, high risk, other kinds and a failed check", async () => {
    const own = setup({ author: "AliKhan" });
    await comment(own.ctx);
    expect(own.fakes.dms.some((m) => m.user === ALI)).toBe(false);
    expect((await run(own.ctx, click(ALI, "a:D-1"))).data.content).toBe("accordproject/concerto#12 is yours, so someone else decides D-1.");

    const { ctx } = setup();
    const announce = await ctx.db.createDecision({ agent: "otto", kind: "discord.announce", target: "announcements", summary: "s", rationale: "r", risk: "medium", payload: { text: "hi" } });
    expect((await run(ctx, click(ALI, `a:${announce.id}`))).data.content).toMatch(/Only the owner, or a maintainer of its repo, can decide/);
    const apap = await ctx.db.createDecision({ agent: "mira", kind: "github.comment", target: "accordproject/apap#3", summary: "s", rationale: "r", risk: "low", payload: { text: "hi" } });
    expect((await run(ctx, click(ALI, `a:${apap.id}`))).data.content).toBe(`Only the owner, or a maintainer of accordproject/apap, can decide ${apap.id}.`);
    const high = await ctx.db.createDecision({ agent: "mira", kind: "github.merge", target: PR, summary: "s", rationale: "r", risk: "high", payload: { sha: "abcdef1", merge_method: "squash" } });
    expect((await run(ctx, click(ALI, `a:${high.id}`))).data.content).toBe(`${high.id} is high risk: only the owner can decide it.`);
    const confirm = await ctx.db.createDecision({ agent: "mira", kind: "tool.confirm", target: PR, summary: "s", rationale: "r", risk: "low", payload: {} });
    expect((await run(ctx, click(ALI, `a:${confirm.id}`))).data.content).toBe(`${confirm.id} is a tool.confirm: only the owner can decide it.`);
    const asked = await ctx.db.createDecision({ agent: "mira", kind: "github.comment", target: PR, summary: "s", rationale: "⚠ Prompted by Ali Khan (member) via discord.\n\nr", risk: "low", payload: { text: "hi" } });
    expect((await run(ctx, click(ALI, `a:${asked.id}`))).data.content).toBe(`You asked for ${asked.id}, so someone else decides it.`);
    for (const d of [announce, apap, high, confirm, asked]) expect((await ctx.db.getDecision(d.id))?.status).toBe("open");

    const down = setup({ failGithub: true });
    await comment(down.ctx);
    expect((await run(down.ctx, click(ALI, "a:D-1"))).data.content).toMatch(/Couldn't check who opened accordproject\/concerto#12/);
    expect((await down.ctx.db.getDecision("D-1"))?.status).toBe("open");
  });

  it("is off when the ceiling is none, and members who maintain nothing can't decide", async () => {
    const off = setup({ ceiling: "none" });
    await comment(off.ctx);
    expect(off.fakes.dms.some((m) => m.user === ALI)).toBe(false);
    expect((await run(off.ctx, click(ALI, "a:D-1"))).data.content).toBe("Only the owner can decide.");
    const { ctx } = setup();
    await comment(ctx);
    expect((await run(ctx, click(JANE, "a:D-1"))).data.content).toMatch(/Only the owner, or a maintainer of accordproject\/concerto, can decide D-1/);
    expect((await run(ctx, click(ALI, "k:D-1"))).data.content).toBe("Only the owner can do that.");
  });

  it("/queue sends a maintainer the cards they can decide", async () => {
    const { ctx, fakes } = setup();
    await comment(ctx);
    fakes.dms.length = 0;
    const res = await run(ctx, { type: 2, member: { user: { id: ALI } }, data: { name: "queue" } });
    expect(res.data.content).toContain("Cards you can decide as a maintainer");
    expect(fakes.dms.map((m) => m.user)).toEqual([ALI]);
  });
});
