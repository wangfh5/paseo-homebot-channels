/** Bot scopes the plugin needs. Verify compares them with the token's granted scopes. */
export const SCOPES = [
  "chat:write",
  "im:history",
  "channels:history",
  "groups:history",
  "channels:read",
  "groups:read",
  "reactions:write",
  "files:read",
  "files:write",
] as const;

/** Events the app must subscribe to. Slack's API cannot report them, so the claim DM is the test. */
export const EVENTS = ["message.im", "message.channels", "message.groups"] as const;

/** The Slack app manifest for one bot. `slug` (ASCII) becomes the bot's @name; `name` is shown. */
export function manifestFor(name: string, slug: string) {
  const shown = name.slice(0, 35) || slug;
  return {
    display_information: { name: shown, description: `${shown}, a personal homebot on Paseo` },
    features: {
      app_home: { home_tab_enabled: false, messages_tab_enabled: true, messages_tab_read_only_enabled: false },
      bot_user: { display_name: slug.slice(0, 80), always_online: true },
    },
    oauth_config: { scopes: { bot: [...SCOPES] } },
    settings: {
      event_subscriptions: { bot_events: [...EVENTS] },
      interactivity: { is_enabled: false },
      org_deploy_enabled: false,
      socket_mode_enabled: true,
      token_rotation_enabled: false,
    },
  };
}

export const createAppUrl = (name: string, slug: string) =>
  `https://api.slack.com/apps?new_app=1&manifest_json=${encodeURIComponent(JSON.stringify(manifestFor(name, slug)))}`;

/** The manifest keys an existing app must have, to merge into its App Manifest page. */
export const FIX_SNIPPET = JSON.stringify(
  {
    oauth_config: { scopes: { bot: [...SCOPES] } },
    settings: { event_subscriptions: { bot_events: [...EVENTS] }, socket_mode_enabled: true },
  },
  null,
  2,
);
