// ForFlower's own features on top of upstream: channel rules, /invite, webhooks, secrets from
// the environment and the switched-off Jellyfin feed.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { applyConfig } from "./helpers/config.js";
import { startApp } from "./helpers/app.js";
import { startFakeServer } from "./helpers/http.js";
import { captureHandler, createInteraction } from "./helpers/interaction.js";
import { registerInteractions } from "../bot/interactions.js";
import { botState } from "../bot/botState.js";
import { handleMediaAdded, handleMediaDeleted } from "../bot/newMediaAnnouncements.js";
import { getCommands, registerCommands } from "../discord/commands.js";
import { CONFIG_PATH, writeConfig } from "../utils/configFile.js";
import { replaceSettings, settings } from "../utils/settings.js";

// The item handler's import-time daily interval must not keep the test process alive
const realSetInterval = globalThis.setInterval;
globalThis.setInterval = (...args) => realSetInterval(...args).unref();
const { startJellyfinFeed } = await import("../bot/botManager.js");
globalThis.setInterval = realSetInterval;

const dispatch = captureHandler(registerInteractions);
const roles = (...ids) => ({ roles: { cache: new Map(ids.map((id) => [id, { id }])) } });

function forflowerEnv(t, extra = {}) {
  t.after(
    applyConfig({
      DISCORD_GUILD_ID: "guild-1",
      DISCORD_REQUESTS_CHANNEL_ID: "requests",
      DISCORD_GET_ACCESS_CHANNEL_ID: "access",
      DISCORD_MEDIA_MEMBER_ROLE_ID: "member",
      DISCORD_PENDING_ONBOARDING_ROLE_ID: "pending",
      ...extra,
    })
  );
}

function invite(options = {}) {
  const interaction = createInteraction({ type: "command", commandName: "invite", channelId: "access", ...options });
  return Object.assign(interaction, { inGuild: () => true, memberPermissions: { has: () => false } });
}

test("commands only work in their channels", async (t) => {
  forflowerEnv(t);
  for (const commandName of ["request", "search", "trending"]) {
    const [reply] = await dispatch(createInteraction({ type: "command", commandName, channelId: "access" }));
    assert.match(reply.content, /designated requests channel/);
  }
  const [reply] = await dispatch(invite({ channelId: "requests" }));
  assert.match(reply.content, /get-access channel/);
  const [auto] = await dispatch(createInteraction({ type: "autocomplete", commandName: "request", channelId: "access", focused: { name: "title", value: "x" } }));
  assert.deepEqual(auto.choices, []);
});

test("/invite is exempt from role lists but keeps its own checks", async (t) => {
  forflowerEnv(t, { GUILD_ID: "guild-1", ROLE_ALLOWLIST: ["vip"] });
  const reply = async (member) => (await dispatch(invite({ member })))[0].content;
  assert.match(await reply(roles("member")), /already has media access/);
  assert.match(await reply(roles()), /not eligible/);
});

test("/invite sends the Wizarr link by DM, and revokes it when the DM fails", async (t) => {
  const deleted = [];
  const wizarr = await startFakeServer({
    "POST /api/invitations": () => ({ status: 201, json: { invitation: { id: 7, code: "ABC123", url: "https://invite.example/j/ABC123" } } }),
    "DELETE /api/invitations/7": () => (deleted.push(7), {}),
  });
  t.after(() => wizarr.close());
  forflowerEnv(t, {
    WIZARR_API_URL: `${wizarr.url}/api`, WIZARR_PUBLIC_URL: "https://invite.example", WIZARR_API_KEY: "k",
    WIZARR_SERVER_ID: "1", WIZARR_LIBRARY_IDS: "1,2", WIZARR_INVITE_EXPIRES_DAYS: "7", WIZARR_INVITE_USES: "1",
  });
  const run = async (userId, send) => {
    const interaction = invite({ userId, member: roles("pending") });
    interaction.user.send = send;
    interaction.client = { channels: { fetch: async () => null } };
    return (await dispatch(interaction)).at(-1).content;
  };
  assert.match(await run("no-dm", async () => { throw new Error("blocked"); }), /could not send you a direct message/);
  assert.deepEqual(deleted, [7]);
  let dm = "";
  assert.match(await run("ok", async (m) => { dm = m.content; }), /sent by direct message/);
  assert.match(dm, /https:\/\/invite\.example\/j\/ABC123/);
});

test("commands are registered on the server only, including /invite", async () => {
  assert.ok(getCommands().some((c) => c.name === "invite"));
  // Seerr only takes a server or quality from members with Advanced Requests, so neither is offered
  assert.deepEqual(getCommands().find((c) => c.name === "request").options.map((o) => o.name), ["title", "tag"]);
  const puts = [];
  await registerCommands({ put: async (url) => puts.push(url) }, "bot", "guild", { info() {}, error() {} });
  assert.deepEqual(puts, ["/applications/bot/guilds/guild/commands"]);
});

test("webhooks need the secret and answer as before", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ff-"));
  const app = await startApp({ WEBHOOK_SECRET: "s3cret-value", JWT_SECRET: "jwt-secret-value", ANCHORR_TEST_DATA_DIR: dir, DISABLE_LEGACY_JELLYFIN_NOTIFIER: "true" });
  t.after(() => app.stop());
  for (const [url, ok] of [["/jellyfin-webhook", 200], ["/seerr-webhook", 202], ["/arr-webhook", 202]]) {
    const call = (secret, body = {}) => app.call("POST", url, body, { headers: secret ? { "x-webhook-secret": secret } : {} });
    assert.equal((await call(null)).status, 401);
    assert.equal((await call("wrong")).status, 401);
    const res = await call("s3cret-value");
    assert.equal(res.status, ok);
    assert.equal(res.json.message, "Webhook accepted"); // not upstream's "Ignored"
    assert.equal((await call("s3cret-value", [1])).status, 400);
  }
  const plain = await fetch(`${app.base}/jellyfin-webhook`, { method: "POST", headers: { "content-type": "text/plain", "x-webhook-secret": "s3cret-value" }, body: "{}" });
  assert.equal(plain.status, 200);
});

test("environment secrets win over config.json and are never written to it", (t) => {
  t.after(() => { fs.rmSync(CONFIG_PATH, { force: true }); replaceSettings({}); });
  t.after(applyConfig({ DISCORD_TOKEN: "", DISCORD_BOT_TOKEN: "env-token", SEERR_API_KEY: "env-seerr", GUILD_ID: "", DISCORD_GUILD_ID: "env-guild", JELLYFIN_API_KEY: null }));
  // What the 2.0 dashboard saves: blank keys
  writeConfig({ DISCORD_TOKEN: "", SEERR_API_KEY: "", GUILD_ID: "", JELLYFIN_API_KEY: "only-in-config", LANGUAGE: "en" });
  assert.equal(settings.DISCORD_TOKEN, "env-token");
  assert.equal(settings.SEERR_API_KEY, "env-seerr");
  assert.equal(settings.GUILD_ID, "env-guild");
  assert.equal(settings.JELLYFIN_API_KEY, "only-in-config");
  writeConfig({ DISCORD_TOKEN: "env-token", SEERR_API_KEY: "env-seerr" });
  const onDisk = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
  assert.ok(!("DISCORD_TOKEN" in onDisk) && !("SEERR_API_KEY" in onDisk));
});

test("the Jellyfin feed stays off when the webhook announces new media", (t) => {
  t.after(applyConfig({ DISABLE_LEGACY_JELLYFIN_NOTIFIER: "true" }));
  botState.isBotRunning = true;
  t.after(() => { botState.isBotRunning = false; });
  startJellyfinFeed({});
  assert.equal(botState.jellyfinFeed, null);
});

test("a movie is announced once, also when Radarr upgrades it", async (t) => {
  t.after(applyConfig({ DISCORD_NEW_MEDIA_CHANNEL_ID: "media", TMDB_API_KEY: null }));
  const sent = [];
  const channel = { isTextBased: () => true, send: async (m) => (sent.push(m), { id: `m${sent.length}` }) };
  const client = { channels: { fetch: async () => channel, cache: new Map([["media", channel]]) } };
  const movie = { NotificationType: "ItemAdded", ItemType: "Movie", ItemId: "a", Name: "Test Movie", Year: 2020, Provider_tmdb: "42" };
  await handleMediaAdded(movie, client);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(sent.length, 1);
  await handleMediaAdded(movie, client);
  await handleMediaDeleted({ ...movie, NotificationType: "ItemDeleted" });
  await handleMediaAdded({ ...movie, ItemId: "b" }, client);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(sent.length, 1);
});
