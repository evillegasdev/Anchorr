/**
 * Discord Slash Command Definitions
 * Defines all slash commands for the Discord bot
 */

import { SlashCommandBuilder } from "discord.js";
import { stickyCommands } from "../bot/stickyMessages/stickyCommands.js";

/**
 * Get all command definitions
 * @returns {Array} Array of command builders
 */
export function getCommands() {
  return [
    new SlashCommandBuilder()
      .setName("search")
      .setDescription("Search for a movie/TV show (you can request it later)")
      .addStringOption((opt) =>
        opt
          .setName("title")
          .setDescription("Title")
          .setRequired(true)
          .setAutocomplete(true)
      ),
    new SlashCommandBuilder()
      .setName("request")
      .setDescription("Request a movie, or pick seasons of a TV show")
      .addStringOption((opt) =>
        opt
          .setName("title")
          .setDescription("Title")
          .setRequired(true)
          .setAutocomplete(true)
      )
      .addStringOption((opt) =>
        opt
          .setName("tag")
          .setDescription(
            "Select a tag for this request (optional, e.g., anime)"
          )
          .setRequired(false)
          .setAutocomplete(true)
      ),
    new SlashCommandBuilder()
      .setName("trending")
      .setDescription("Browse trending movies and TV shows")
      .addStringOption((opt) =>
        opt
          .setName("title")
          .setDescription("Select from trending content")
          .setRequired(true)
          .setAutocomplete(true)
      ),
    new SlashCommandBuilder()
      .setName("invite")
      .setDescription("Send yourself a private one-time ForFlower invitation"),
    ...stickyCommands,
  ].map((c) => c.toJSON());
}

/**
 * Register commands with Discord
 * @param {REST} rest - Discord REST client
 * @param {string} botId - Bot application ID
 * @param {string} guildId - Guild ID to register commands in
 * @param {Function} logger - Logger instance
 */
export async function registerCommands(rest, botId, guildId, logger) {
  try {
    const commands = getCommands();

    if (guildId) {
      const guildEndpoint = `/applications/${botId}/guilds/${guildId}/commands`;
      await rest.put(guildEndpoint, { body: commands });
      logger.info("✅ Guild commands registered successfully!");
      return;
    }

    const globalEndpoint = `/applications/${botId}/commands`;
    await rest.put(globalEndpoint, { body: commands });
    logger.info("✅ Global commands registered successfully!");
  } catch (err) {
    logger.error(`❌ Failed to register Discord commands: ${err.message}`);
    throw new Error(`Failed to register Discord commands: ${err.message}`);
  }
}
