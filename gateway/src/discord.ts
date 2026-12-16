// How agent posts look on Discord. The app's bot posts them (decision 17A);
// see DiscordBot.post. Channels come from config/discord.yaml, never from an agent.

import { splitText } from "./telegram";

export const AGENT_LABEL = "Drafted by an Accord Project agent, reviewed by a maintainer.";
const DISCORD_LIMIT = 2000;

/** Adds the agent label as Discord small text if the draft doesn't already carry it. */
export function withLabel(text: string): string {
  const t = text.trim();
  return t.includes(AGENT_LABEL) ? t : `${t}\n\n-# ${AGENT_LABEL}`;
}

// "owner/repo#N", and a PR or issue URL written without https://, which Discord doesn't link.
const GITHUB_REF = /(?<![\w./-])([A-Za-z0-9][A-Za-z0-9-]*)\/([A-Za-z0-9._-]+)#(\d+)\b/g;
const BARE_GITHUB_URL = /(?<![\w./:-])github\.com\/([A-Za-z0-9][A-Za-z0-9-]*)\/([A-Za-z0-9._-]+)\/(?:pull|issues)\/(\d+)\b/g;
const BARE_NUMBER = /(?<![\w./-])#(\d+)\b/g;

/**
 * Turns each "owner/repo#N" into a Discord link to the PR (GitHub redirects an
 * issue's number), labelled "repo#N", with the angle brackets that stop a preview.
 */
export function linkGitHubRefs(text: string): string {
  const link = (_m: string, owner: string, repo: string, n: string) => `[${repo}#${n}](<https://github.com/${owner}/${repo}/pull/${n}>)`;
  return text.replace(GITHUB_REF, link).replace(BARE_GITHUB_URL, link);
}

/** The "#N" references that name no repo, so can't become links. */
export function bareRefs(text: string): string[] {
  return [...new Set([...text.matchAll(BARE_NUMBER)].map((m) => `#${m[1]}`))];
}

/**
 * Splits a post into Discord-sized messages. `mentionIds` are the only people
 * who can be pinged: they lead the first message, and nothing in the agent's
 * text can ping anyone else (no @everyone, @here, roles or other users).
 */
export function composePost(text: string, mentionIds: string[] = []) {
  const ids = [...new Set(mentionIds)].filter((id) => /^\d{5,20}$/.test(id)).slice(0, 25);
  const pings = ids.map((id) => `<@${id}>`).join(" ");
  const chunks = splitText(withLabel(pings ? `${pings}\n${text}` : text), DISCORD_LIMIT);
  return { chunks, allowed_mentions: { parse: [] as string[], users: ids } };
}
