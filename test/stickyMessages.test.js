// ForFlower's sticky messages: /pin, /unpin, moving to the bottom and surviving a restart.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { mock } from "node:test";
import { captureHandler, createInteraction } from "./helpers/interaction.js";
import { registerInteractions } from "../bot/interactions.js";
import { MOVE_DELAY_MS, registerStickyMessages } from "../bot/stickyMessages/stickyMessages.js";
import { getCommands } from "../discord/commands.js";
import { CONFIG_PATH } from "../utils/configFile.js";

const STATE_PATH = path.join(path.dirname(CONFIG_PATH), "dedup-sticky-messages.json");
const saved = () => JSON.parse(fs.readFileSync(STATE_PATH, "utf8")).map(({ key, value }) => ({ key, ...value }));
const dispatch = captureHandler(registerInteractions);

mock.timers.enable({ apis: ["setTimeout"] });
async function settle(ms = MOVE_DELAY_MS) {
  mock.timers.tick(ms);
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
}

// A channel that behaves like Discord's: posting updates lastMessageId and emits messageCreate
function fakeDiscord(id) {
  const handlers = {};
  const messages = [];
  let nextId = 1;
  const channel = {
    id,
    lastMessageId: null,
    sent: 0,
    allowed: true,
    sendError: null,
    permissionsFor: () => ({ has: () => channel.allowed }),
    async send(payload) {
      if (channel.sendError) throw channel.sendError;
      channel.sent++;
      return channel.post(payload.content, payload);
    },
    post(content, payload = null) {
      const message = { id: `${id}-${nextId++}`, channelId: id, content, payload };
      messages.push(message);
      channel.lastMessageId = message.id;
      handlers.messageCreate?.(message);
      return message;
    },
    messages: {
      async delete(messageId) {
        const index = messages.findIndex((m) => m.id === messageId);
        if (index < 0) throw Object.assign(new Error("Unknown Message"), { code: 10008 });
        messages.splice(index, 1);
      },
    },
    texts: () => messages.map((m) => m.content),
    last: () => messages.at(-1),
  };
  const client = {
    on: (event, fn) => { handlers[event] = fn; },
    once: (event, fn) => { handlers[event] = fn; },
    channels: { fetch: async () => {
      if (channel.gone) throw Object.assign(new Error("Unknown Channel"), { code: 10003 });
      return channel;
    } },
  };
  return {
    channel,
    client,
    ready: () => handlers.clientReady(),
    goOffline: () => { delete handlers.messageCreate; },
  };
}

async function command(commandName, channel) {
  const interaction = createInteraction({ type: "command", commandName });
  interaction.options.getChannel = () => channel;
  interaction.showModal = async (modal) => { interaction.calls.push({ method: "showModal", modal: modal.toJSON() }); };
  return (await dispatch(interaction)).at(-1);
}

async function submit(customId, channel, message) {
  const interaction = createInteraction({ type: "modal", customId });
  Object.assign(interaction, {
    isModalSubmit: () => true,
    fields: { getTextInputValue: () => message },
    client: { channels: { fetch: async (id) => (id === channel.id ? channel : null) } },
  });
  return (await dispatch(interaction)).at(-1).content;
}

// What the user sees last: for /pin that is the answer after sending the text box
async function run(commandName, channel, message) {
  const answer = await command(commandName, channel);
  return answer.modal ? submit(answer.modal.custom_id, channel, message) : answer.content;
}

test("/pin and /unpin are registered for members who can manage messages", () => {
  for (const name of ["pin", "unpin"]) {
    assert.equal(getCommands().find((c) => c.name === name).default_member_permissions, String(1 << 13));
  }
});

test("a pinned message moves below new messages, once per burst, without pinging", async () => {
  const { channel, client } = fakeDiscord("move");
  registerStickyMessages(client);
  assert.match(await run("pin", channel, "Read the rules @everyone"), /will stay at the bottom/);
  await settle();
  assert.equal(channel.sent, 1); // its own arrival does not move it

  channel.post("hello");
  channel.post("hi");
  await settle();
  await settle();
  assert.deepEqual(channel.texts(), ["hello", "hi", "Read the rules @everyone"]);
  assert.equal(channel.sent, 2);
  assert.deepEqual(channel.last().payload.allowedMentions, { parse: [] });
  assert.deepEqual(saved(), [{ key: "move", content: "Read the rules @everyone", messageId: channel.lastMessageId }]);

  assert.match(await run("pin", channel, "another"), /already has a pinned message/);
  assert.match(await run("unpin", channel), /was removed/);
  channel.post("bye");
  await settle();
  assert.deepEqual(channel.texts(), ["hello", "hi", "bye"]);
  assert.deepEqual(saved(), []);
  assert.match(await run("unpin", channel), /has no pinned message/);
});

test("/pin takes a message with line breaks from the text box", async () => {
  const { channel, client } = fakeDiscord("lines");
  registerStickyMessages(client);
  assert.deepEqual(getCommands().find((c) => c.name === "pin").options.map((o) => o.name), ["channel"]);
  const { modal } = await command("pin", channel);
  const [input] = modal.components[0].components;
  assert.deepEqual([input.style, input.max_length, input.required], [2, 2000, true]);

  const text = "## Title\n\n**/search** - look it up\n**/request** - ask for it";
  assert.match(await submit(modal.custom_id, channel, text), /will stay at the bottom/);
  channel.post("hello");
  await settle();
  assert.equal(channel.last().content, text);
  assert.equal(saved()[0].content, text);

  // Two admins with the box open: the second one must not replace the first
  assert.match(await submit(modal.custom_id, channel, "second"), /already has a pinned message/);
  await run("unpin", channel);
  channel.allowed = false; // permission lost while the box was open
  assert.match(await submit(modal.custom_id, channel, "x"), /need the Manage Messages permission/);
});

test("every new message restarts the wait before the pinned message moves", async () => {
  const { channel, client } = fakeDiscord("wait");
  registerStickyMessages(client);
  await run("pin", channel, "sticky");
  await settle();
  channel.post("one");
  await settle(MOVE_DELAY_MS - 1000);
  channel.post("two");
  await settle(MOVE_DELAY_MS - 1000);
  assert.deepEqual(channel.texts(), ["sticky", "one", "two"]);
  await settle(1000);
  assert.deepEqual(channel.texts(), ["one", "two", "sticky"]);
  await run("unpin", channel);
});

test("the target channel's permission is required, and a failed post pins nothing", async () => {
  const { channel, client } = fakeDiscord("denied");
  registerStickyMessages(client);
  channel.allowed = false;
  assert.match(await run("pin", channel, "x"), /need the Manage Messages permission/);
  channel.allowed = true;
  channel.sendError = new Error("Missing Permissions");
  assert.match(await run("pin", channel, "x"), /could not post/);
  assert.match(await run("unpin", channel), /has no pinned message/);
});

test("a failed move keeps the old copy, and the next message tries again", async () => {
  const { channel, client } = fakeDiscord("retry");
  registerStickyMessages(client);
  await run("pin", channel, "sticky");
  channel.sendError = new Error("Discord is down");
  channel.post("one");
  await settle();
  assert.deepEqual(channel.texts(), ["sticky", "one"]);
  channel.sendError = null;
  channel.post("two");
  await settle();
  assert.deepEqual(channel.texts(), ["one", "two", "sticky"]);
  await run("unpin", channel);
});

test("after a restart the message is remembered and catches up; a deleted channel is forgotten", async () => {
  const { channel, client, ready, goOffline } = fakeDiscord("restart");
  registerStickyMessages(client);
  await run("pin", channel, "still here");
  await settle();
  goOffline();
  channel.post("posted while offline");

  // A second copy of the module starts from the file alone, like a new process
  const restarted = await import("../bot/stickyMessages/stickyMessages.js?restarted");
  restarted.registerStickyMessages(client);
  ready();
  await settle();
  assert.deepEqual(channel.texts(), ["posted while offline", "still here"]);
  assert.equal(saved()[0].messageId, channel.lastMessageId);

  await settle();
  assert.equal(channel.sent, 2); // already at the bottom

  channel.gone = true;
  channel.post("last words");
  await settle();
  assert.deepEqual(saved(), []);
});
