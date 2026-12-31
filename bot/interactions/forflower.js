/**
 * ForFlower: the /invite command and the rules for which channel each command works in.
 * Kept apart from the upstream handlers so updates from upstream merge cleanly.
 */
import { createForFlowerInvitation, deleteInvitation } from "../../api/wizarr.js";
import logger from "../../utils/logger.js";
import { createInviteRecord, hasActiveInviteForDiscordUser, removeInviteRecord } from "../inviteState.js";

function memberHasRole(interaction, roleId) {
  return Boolean(roleId && interaction.member?.roles?.cache?.has(roleId));
}

async function sendInviteAudit(client, event) {
  const id = process.env.DISCORD_INVITE_AUDIT_CHANNEL_ID;
  if (!id) return logger.warn("[INVITE] Audit channel is not configured");
  try {
    const channel = await client.channels.fetch(id);
    if (!channel?.isTextBased()) return logger.error("[INVITE] Audit channel is not text-capable");
    const lines = ["**ForFlower invitation event**", `Result: ${event.result}`, `Discord user: <@${event.userId}>`, `Guild ID: ${event.guildId}`, `Source channel ID: ${event.channelId}`];
    if (event.invitationId) lines.push(`Wizarr invitation ID: ${event.invitationId}`);
    if (event.detail) lines.push(`Detail: ${event.detail}`);
    await channel.send({ content: lines.join("\n"), allowedMentions: { users: [], roles: [] } });
  } catch (error) { logger.error(`[INVITE] Audit failure: ${error.message}`); }
}

export async function handleInvite(interaction) {
  const allowed = new Set([process.env.DISCORD_GET_ACCESS_CHANNEL_ID, process.env.DISCORD_BOT_TESTING_CHANNEL_ID].filter(Boolean));
  if (!interaction.inGuild() || interaction.guildId !== process.env.DISCORD_GUILD_ID)
    return interaction.reply({ content: "❌ This command can only be used in the ForFlower server.", flags: 64 });
  if (!allowed.has(interaction.channelId))
    return interaction.reply({ content: "❌ Use this command in the designated access channel.", flags: 64 });
  if (memberHasRole(interaction, process.env.DISCORD_MEDIA_MEMBER_ROLE_ID))
    return interaction.reply({ content: "ℹ️ Your Discord account already has media access.", flags: 64 });
  if (!memberHasRole(interaction, process.env.DISCORD_PENDING_ONBOARDING_ROLE_ID) && !interaction.memberPermissions?.has("Administrator"))
    return interaction.reply({ content: "❌ Your account is not eligible for media onboarding.", flags: 64 });

  if (hasActiveInviteForDiscordUser(interaction.user.id)) {
    return interaction.reply({ content: "ℹ️ You already have an invitation awaiting redemption or reconciliation.", flags: 64 });
  }

  await interaction.deferReply({ flags: 64 });
  let invitation = null;
  let reconciliation = null;
  try {
    invitation = await createForFlowerInvitation();
    try {
      reconciliation = createInviteRecord({
        invitationId: invitation.id,
        discordUserId: interaction.user.id,
        discordDisplayName: interaction.member?.displayName || interaction.user.globalName || interaction.user.username,
        guildId: interaction.guildId,
        sourceChannelId: interaction.channelId,
      });
    } catch (stateError) {
      try { await deleteInvitation(invitation.id); } catch (_) {}
      throw new Error(`Invitation state could not be persisted: ${stateError.message}`);
    }
    try {
      await interaction.user.send({ content: ["**Your private ForFlower invitation**", "", invitation.url, "", "This link is intended only for your account.", "It expires after the configured invitation period and should work only once.", "Do not post or forward this link."].join("\n") });
    } catch (dmError) {
      try { await deleteInvitation(invitation.id); } catch (e) { logger.error(`[INVITE] Revoke failed: ${e.message}`); }
      if (reconciliation) removeInviteRecord(reconciliation.id);
      await sendInviteAudit(interaction.client, { userId: interaction.user.id, guildId: interaction.guildId, channelId: interaction.channelId, invitationId: invitation.id, result: "failed", detail: "Discord DM failed; invitation revoked" });
      return interaction.editReply({ content: "❌ I could not send you a direct message. Enable DMs from server members, then run `/invite` again." });
    }
    await sendInviteAudit(interaction.client, { userId: interaction.user.id, guildId: interaction.guildId, channelId: interaction.channelId, invitationId: invitation.id, result: "created", detail: "Invitation delivered through Discord DM" });
    return interaction.editReply({ content: "✅ Your private invitation was sent by direct message. Do not share the link." });
  } catch (error) {
    logger.error(`[INVITE] Creation failed for ${interaction.user.id}: ${error.message}`);
    await sendInviteAudit(interaction.client, { userId: interaction.user.id, guildId: interaction.guildId, channelId: interaction.channelId, invitationId: invitation?.id || null, result: "failed", detail: "Wizarr invitation creation failed" });
    return interaction.editReply({ content: "❌ The invitation service is unavailable. An administrator has been notified." });
  }
}

const MEDIA_COMMANDS = new Set(["request", "search", "trending"]);

export function isTestingChannel(interaction) {
  return Boolean(
    process.env.DISCORD_BOT_TESTING_CHANNEL_ID &&
    interaction.channelId === process.env.DISCORD_BOT_TESTING_CHANNEL_ID
  );
}

function isInviteChannel(interaction) {
  return Boolean(
    process.env.DISCORD_GET_ACCESS_CHANNEL_ID &&
    interaction.channelId === process.env.DISCORD_GET_ACCESS_CHANNEL_ID
  );
}

export function isRequestsChannel(interaction) {
  return Boolean(
    process.env.DISCORD_REQUESTS_CHANNEL_ID &&
    interaction.channelId === process.env.DISCORD_REQUESTS_CHANNEL_ID
  );
}

export function isCommandAllowedInChannel(interaction) {
  if (isTestingChannel(interaction)) return true;
  if (interaction.commandName === "invite") return isInviteChannel(interaction);
  if (MEDIA_COMMANDS.has(interaction.commandName)) return isRequestsChannel(interaction);
  return true;
}

export function commandChannelError(commandName) {
  if (commandName === "invite") {
    return "❌ Use `/invite` in the designated get-access channel.";
  }
  if (MEDIA_COMMANDS.has(commandName)) {
    return "❌ Use media search and request commands in the designated requests channel.";
  }
  return "❌ This command is not available in this channel.";
}
