/**
 * ForFlower: the /pin and /unpin commands for sticky messages. /pin asks for the message in
 * a text box, because Discord removes line breaks from command options.
 */
import {
  ActionRowBuilder,
  ChannelType,
  ModalBuilder,
  PermissionFlagsBits,
  SlashCommandBuilder,
  TextInputBuilder,
  TextInputStyle,
} from "discord.js";
import logger from "../../utils/logger.js";
import { addSticky, hasSticky, removeSticky } from "./stickyMessages.js";

const CHANNEL_TYPES = [ChannelType.GuildText, ChannelType.GuildAnnouncement];

export const stickyCommands = [
  new SlashCommandBuilder()
    .setName("pin")
    .setDescription("Keep a message at the bottom of a channel")
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages)
    .addChannelOption((opt) =>
      opt.setName("channel").setDescription("The channel to pin to").addChannelTypes(...CHANNEL_TYPES).setRequired(true)
    ),
  new SlashCommandBuilder()
    .setName("unpin")
    .setDescription("Remove the message kept at the bottom of a channel")
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages)
    .addChannelOption((opt) =>
      opt.setName("channel").setDescription("The channel to unpin from").addChannelTypes(...CHANNEL_TYPES).setRequired(true)
    ),
];

const PIN_MODAL_PREFIX = "pin_message|";

export function isStickyCommand(commandName) {
  return commandName === "pin" || commandName === "unpin";
}

export const isPinModal = (customId) => customId.startsWith(PIN_MODAL_PREFIX);

const alreadyPinned = (channel) => `❌ <#${channel.id}> already has a pinned message. Use \`/unpin\` first.`;

// Discord only checks the channel the command is typed in, not the one it changes
function canManage(interaction, channel) {
  return channel.permissionsFor(interaction.member)?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ManageMessages]);
}

function replyNotAllowed(interaction, channel) {
  return interaction.reply({ content: `❌ You need the Manage Messages permission in <#${channel.id}>.`, flags: 64 });
}

// customId format: pin_message|channelId
function pinModal(channel) {
  const message = new TextInputBuilder()
    .setCustomId("message")
    .setLabel("Message")
    .setStyle(TextInputStyle.Paragraph)
    .setMaxLength(2000)
    .setRequired(true);
  return new ModalBuilder()
    .setCustomId(`${PIN_MODAL_PREFIX}${channel.id}`)
    .setTitle("Pin a message")
    .addComponents(new ActionRowBuilder().addComponents(message));
}

async function pin(interaction, channel) {
  let result;
  try {
    result = await addSticky(channel, interaction.fields.getTextInputValue("message"));
  } catch (err) {
    logger.error(`[STICKY] Could not post in channel ${channel.id}: ${err.message}`);
    return `❌ I could not post in <#${channel.id}>. Check that I can view it and send messages there.`;
  }
  if (!result) return alreadyPinned(channel);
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
  if (!canManage(interaction, channel)) return replyNotAllowed(interaction, channel);
  if (interaction.commandName === "pin") {
    // Checked again when the box is sent; this saves typing a message for nothing
    if (hasSticky(channel.id)) return interaction.reply({ content: alreadyPinned(channel), flags: 64 });
    return interaction.showModal(pinModal(channel));
  }
  await interaction.deferReply({ flags: 64 });
  return interaction.editReply({ content: await unpin(interaction, channel) });
}

export async function handlePinModal(interaction) {
  const channel = await interaction.client.channels.fetch(interaction.customId.slice(PIN_MODAL_PREFIX.length));
  if (!canManage(interaction, channel)) return replyNotAllowed(interaction, channel);
  await interaction.deferReply({ flags: 64 });
  return interaction.editReply({ content: await pin(interaction, channel) });
}
