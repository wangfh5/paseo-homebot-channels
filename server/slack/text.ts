// Slack's names, markup and addresses. No relative imports, so `node --test` loads it.

export const SLACK = { source: "slack", name: "Slack" } as const;

/** Slack's message markup to plain text: our own mention removed, links as "text (url)", entities decoded. */
export function normalize(text: string, botUserId: string) {
  return text
    .replaceAll(`<@${botUserId}>`, "")
    .replace(/<@([UW][A-Z0-9]+)(?:\|[^>]*)?>/g, "@$1")
    .replace(/<#([CG][A-Z0-9]+)(?:\|([^>]*))?>/g, (_, id: string, name?: string) => `#${name || id}`)
    .replace(/<!(here|channel|everyone)(?:\|[^>]*)?>/g, "@$1")
    .replace(/<((?:https?|mailto):[^|>]+)\|([^>]+)>/g, "$2 ($1)")
    .replace(/<((?:https?|mailto):[^>]+)>/g, "$1")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .trim();
}

/**
 * Where a scheduled run's reply goes: the line `Slack: C… | G… | #name | dm | none` anywhere in the schedule
 * prompt (put it last: the first line titles the run). No line means the owner's DM.
 */
export function slackTarget(prompt: string) {
  const m = /^Slack:[ \t]*(#[^\s#]+|[CG][A-Z0-9]+|dm|none)[ \t]*$/im.exec(prompt)?.[1];
  return !m ? "dm" : /^(dm|none)$/i.test(m) ? m.toLowerCase() : m;
}

export const appIdOf = (appToken: string) => /^xapp-\d+-([A-Z0-9]+)-/i.exec(appToken)?.[1] ?? null;

/** `<!here>` and friends would ping a whole channel; a zero-width space after `<` defuses them. */
export const neutralize = (text: string) => text.replace(/<!(channel|here|everyone|subteam)/g, "<​!$1");
