// Runtime settings: values from config.json, falling back to the process environment.
// Config values never go into process.env, so nothing saved from the dashboard can change
// how Node itself behaves (TLS, proxies, bind address).
// Reads return what process.env used to return (strings, objects as JSON) so callers
// keep their existing parsing.

// Deployment settings that only the environment may set, never config.json.
const ENV_ONLY = new Set([
  "NODE_ENV",
  "TRUST_PROXY",
  "ANCHORR_CONFIG_DIR",
  "JELLYFIN_POLLING_ENABLED",
  "JELLYFIN_POLLING_INTERVAL",
]);

// ForFlower: secrets and addresses from the Compose env_file always win over config.json, and
// the secrets are never written to it. An empty variable counts as not set.
const ENV_SECRETS = ["DISCORD_TOKEN", "SEERR_API_KEY", "JELLYFIN_API_KEY", "JWT_SECRET", "WEBHOOK_SECRET"];
const ENV_FIRST = new Set([...ENV_SECRETS, "BOT_ID", "GUILD_ID", "SEERR_URL", "JELLYFIN_BASE_URL"]);
const ENV_ALIASES = { DISCORD_TOKEN: "DISCORD_BOT_TOKEN", BOT_ID: "DISCORD_APPLICATION_ID", GUILD_ID: "DISCORD_GUILD_ID" };

// Without a value here Anchorr generates these, keeps them in config.json and puts them in
// process.env itself; that does not make them environment settings.
const GENERATED = new Set(["JWT_SECRET", "WEBHOOK_SECRET"].filter((key) => !process.env[key]?.trim()));

function envFirst(key) {
  if (!ENV_FIRST.has(key) || GENERATED.has(key)) return undefined;
  return process.env[key]?.trim() || process.env[ENV_ALIASES[key]]?.trim() || undefined;
}

/** A copy of the config without the secrets the environment provides. */
export function withoutEnvSecrets(config) {
  return Object.fromEntries(Object.entries(config).filter(([key]) => !ENV_SECRETS.includes(key) || !envFirst(key)));
}

let values = {};

/** Replace all config-backed settings (called after config.json is loaded or written). */
export function replaceSettings(config) {
  values = { ...(config || {}) };
}

function asEnvString(value) {
  if (value === undefined || value === null) return undefined;
  return typeof value === "object" ? JSON.stringify(value) : String(value);
}

export const settings = new Proxy(
  {},
  {
    get(_target, key) {
      if (typeof key !== "string") return undefined;
      const fromEnv = envFirst(key);
      if (fromEnv) return fromEnv;
      if (!ENV_ONLY.has(key) && Object.hasOwn(values, key)) return asEnvString(values[key]);
      return process.env[key];
    },
    has(_target, key) {
      return (!ENV_ONLY.has(key) && Object.hasOwn(values, key)) || key in process.env;
    },
    set() {
      throw new Error("settings are read-only; use writeConfig/updateConfig");
    },
  }
);
