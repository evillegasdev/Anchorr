/**
 * ForFlower: keeps one bot message per channel at the bottom of the chat (/pin, /unpin).
 * Once the channel is quiet after newer messages, it is sent again and the old copy deleted.
 */
import { MessageFlags } from "discord.js";
import logger from "../../utils/logger.js";
import { PersistentMap } from "../../utils/persistentMap.js";

// Counted from the last message, so the sticky never shifts the chat while someone is about
// to press a button on a new /search or /request result
export const MOVE_DELAY_MS = 60 * 1000;
const NEVER_TTL_MS = 100 * 365 * 24 * 60 * 60 * 1000;
const UNKNOWN_CHANNEL = 10003;
const UNKNOWN_MESSAGE = 10008;

// Channel ID -> { content, messageId }, in dedup-sticky-messages.json next to config.json
const stickies = new PersistentMap("sticky-messages", NEVER_TTL_MS, {
  validateValue: (value) => typeof value?.content === "string" && typeof value?.messageId === "string",
});
const moveTimers = new Map();
let stickyClient = null;

// One at a time, so /unpin never overlaps a move and leaves a copy behind
let queue = Promise.resolve();
function oneAtATime(task) {
  const run = queue.then(task);
  queue = run.catch(() => {});
  return run;
}

function post(channel, content) {
  // Sent again after every message, so it must never ping or notify anyone
  return channel.send({ content, allowedMentions: { parse: [] }, flags: MessageFlags.SuppressNotifications });
}

/** @returns {Promise<boolean>} true if the message is gone, also when someone else deleted it. */
async function deleteMessage(channel, messageId) {
  try {
    await channel.messages.delete(messageId);
  } catch (err) {
    if (err.code !== UNKNOWN_MESSAGE) {
      logger.warn(`[STICKY] Could not delete message ${messageId} in channel ${channel.id}: ${err.message}`);
      return false;
    }
  }
  return true;
}

/** Writes right away; PersistentMap would otherwise wait a moment and a crash could lose it. */
function save(channelId, sticky) {
  stickies.set(channelId, sticky);
  return stickies.flush();
}

export const hasSticky = (channelId) => stickies.has(channelId);

/** @returns {Promise<{ saved: boolean } | null>} null if the channel already has a sticky. */
export function addSticky(channel, content) {
  return oneAtATime(async () => {
    if (stickies.has(channel.id)) return null;
    const message = await post(channel, content);
    return { saved: save(channel.id, { content, messageId: message.id }) };
  });
}

/** @returns {Promise<{ deleted: boolean } | null>} null if the channel has no sticky. */
export function removeSticky(channel) {
  return oneAtATime(async () => {
    const sticky = stickies.get(channel.id);
    if (!sticky) return null;
    stickies.delete(channel.id);
    stickies.flush();
    return { deleted: await deleteMessage(channel, sticky.messageId) };
  });
}

async function moveToBottom(channelId) {
  const sticky = stickies.get(channelId);
  if (!sticky) return;
  try {
    const channel = await stickyClient.channels.fetch(channelId);
    if (channel.lastMessageId === sticky.messageId) return;
    // New copy first: if sending fails, the old one is still there
    const message = await post(channel, sticky.content);
    save(channelId, { ...sticky, messageId: message.id });
    await deleteMessage(channel, sticky.messageId);
  } catch (err) {
    if (err.code === UNKNOWN_CHANNEL) {
      stickies.delete(channelId);
      stickies.flush();
      logger.info(`[STICKY] Channel ${channelId} no longer exists; its sticky message was removed`);
      return;
    }
    logger.error(`[STICKY] Could not move the message in channel ${channelId}: ${err.message}`);
  }
}

function scheduleMove(channelId) {
  if (!stickies.has(channelId)) return;
  clearTimeout(moveTimers.get(channelId));
  moveTimers.set(channelId, setTimeout(() => {
    moveTimers.delete(channelId);
    void oneAtATime(() => moveToBottom(channelId));
  }, MOVE_DELAY_MS));
}

export function registerStickyMessages(client) {
  stickyClient = client;
  // Bots count too: this bot posts in most channels. The sticky's own arrival also lands
  // here, but by then it is the channel's last message and stays where it is.
  client.on("messageCreate", (message) => scheduleMove(message.channelId));
  // Catch up on messages posted while the bot was offline
  client.once("clientReady", () => stickies.keys().forEach(scheduleMove));
}
