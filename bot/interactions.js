/**
 * Routes every Discord interaction to its handler in bot/interactions/, after the role
 * check that applies to all of them (commands, buttons, menus and autocomplete).
 */
import { t } from "../utils/i18n.js";
import logger from "../utils/logger.js";
import { checkRolePermission } from "./botUtils.js";
import { handleAutocomplete } from "./interactions/autocomplete.js";
import { handleDailyPickButton, handleRequestButton, handleRequestedButton } from "./interactions/requestButtons.js";
import { commandChannelError, handleInvite, isCommandAllowedInChannel, isRequestsChannel, isTestingChannel } from "./interactions/forflower.js";
import { handleCommand } from "./interactions/search.js";
import { handleSeasonSelect, handleTagSelect } from "./interactions/seasonPicker.js";
import { handlePinModal, handleStickyCommand, isPinModal, isStickyCommand } from "./stickyMessages/stickyCommands.js";

const BUTTONS = [
  ["request_btn|", handleRequestButton],
  ["requested|", handleRequestedButton],
  ["request_random_", handleDailyPickButton],
];
const MENUS = [
  ["select_seasons|", handleSeasonSelect],
  ["select_tags|", handleTagSelect],
];

const handlerFor = (routes, customId) => routes.find(([prefix]) => customId.startsWith(prefix))?.[1];

async function route(interaction) {
  // ForFlower: new members have no roles yet, so /invite does its own checks
  const isInvite = interaction.isCommand() && interaction.commandName === "invite";
  const checked = (interaction.isCommand() && !isInvite) || interaction.isButton() || interaction.isStringSelectMenu() || interaction.isAutocomplete();
  if (checked && !checkRolePermission(interaction.member, interaction.guildId)) {
    if (interaction.isAutocomplete()) return interaction.respond([]);
    logger.info(`[PERMISSION] Denied interaction from user ${interaction.user.id} (${interaction.guildId ? `guild ${interaction.guildId}` : "DM"})`);
    return interaction.reply({
      content: t(interaction.guildId ? "permission_errors.denied" : "permission_errors.dm_denied"),
      flags: 64,
    });
  }

  if (interaction.isAutocomplete()) {
    if (!isTestingChannel(interaction) && !isRequestsChannel(interaction)) return interaction.respond([]);
    return handleAutocomplete(interaction);
  }
  if (interaction.isCommand()) {
    if (!isCommandAllowedInChannel(interaction)) {
      return interaction.reply({ content: commandChannelError(interaction.commandName), flags: 64 });
    }
    if (isStickyCommand(interaction.commandName)) return handleStickyCommand(interaction);
    return isInvite ? handleInvite(interaction) : handleCommand(interaction);
  }
  if (interaction.isButton()) return handlerFor(BUTTONS, interaction.customId)?.(interaction);
  if (interaction.isStringSelectMenu()) return handlerFor(MENUS, interaction.customId)?.(interaction);
  if (interaction.isModalSubmit() && isPinModal(interaction.customId)) return handlePinModal(interaction);
}

export function registerInteractions(client) {
  client.on("interactionCreate", async (interaction) => {
    try {
      await route(interaction);
    } catch (err) {
      logger.error("Interaction handler error:", err);
      try {
        if (interaction.isRepliable() && !interaction.replied && !interaction.deferred) {
          await interaction.reply({ content: t("replies.unexpected"), flags: 64 });
        }
      } catch {
        // the interaction may already be acknowledged
      }
    }
  });
}
