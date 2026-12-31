/**
 * ForFlower: the /pin and /unpin commands for sticky messages.
 */
import { ChannelType, PermissionFlagsBits, SlashCommandBuilder } from "discord.js";
import logger from "../../utils/logger.js";
import { addSticky, removeSticky } from "./stickyMessages.js";

const CHANNEL_TYPES = [ChannelType.GuildText, ChannelType.GuildAnnouncement];

export const stickyCommands = [
  new SlashCommandBuilder()
    .setName("pin")
    .setDescription("Keep a message at the bottom of a channel")
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages)
    .addChannelOption((opt) =>
      opt.setName("channel").setDescription("The channel to pin to").addChannelTypes(...CHANNEL_TYPES).setRequired(true)
    )
    .addStringOption((opt) =>
      opt.setName("message").setDescription("The message to pin").setMaxLength(2000).setRequired(true)
    ),
  new SlashCommandBuilder()
    .setName("unpin")
    .setDescription("Remove the message kept at the bottom of a channel")
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages)
    .addChannelOption((opt) =>
      opt.setName("channel").setDescription("The channel to unpin from").addChannelTypes(...CHANNEL_TYPES).setRequired(true)
    ),
];

export function isStickyCommand(commandName) {
  return commandName === "pin" || commandName === "unpin";
}

async function pin(interaction, channel) {
  let result;
  try {
    result = await addSticky(channel, interaction.options.getString("message"));
  } catch (err) {
    logger.error(`[STICKY] Could not post in channel ${channel.id}: ${err.message}`);
    return `❌ I could not post in <#${channel.id}>. Check that I can view it and send messages there.`;
  }
  if (!result) return `❌ <#${channel.id}> already has a pinned message. Use \`/unpin\` first.`;
  logger.info(`[STICKY] ${interaction.user.id} pinned a message in channel ${channel.id}`);
  return result.saved
    ? `✅ Your message will stay at the bottom of <#${channel.id}>.`
    : `⚠️ Your message is pinned in <#${channel.id}>, but it could not be saved and will be forgotten when I restart.`;
}

async function unpin(interaction, channel) {
  const result = await removeSticky(channel);
  if (!result) return `❌ <#${channel.id}> has no pinned message.`;
  logger.info(`[STICKY] ${interaction.user.id} unpinned the message in channel ${channel.id}`);
  return result.deleted
    ? `✅ The pinned message was removed from <#${channel.id}>.`
    : `⚠️ The message is no longer pinned, but I could not delete it from <#${channel.id}>.`;
}

export async function handleStickyCommand(interaction) {
  const channel = interaction.options.getChannel("channel");
  // Discord only checks the channel the command is typed in, not the one it changes
  if (!channel.permissionsFor(interaction.member)?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ManageMessages])) {
    return interaction.reply({ content: `❌ You need the Manage Messages permission in <#${channel.id}>.`, flags: 64 });
  }
  await interaction.deferReply({ flags: 64 });
  const run = interaction.commandName === "pin" ? pin : unpin;
  return interaction.editReply({ content: await run(interaction, channel) });
}
