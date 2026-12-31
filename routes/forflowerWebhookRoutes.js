// ForFlower: webhooks from Jellyfin, Seerr, Radarr and Sonarr.
// DISABLE_LEGACY_JELLYFIN_NOTIFIER=true announces new media from the Jellyfin webhook and keeps
// upstream's Jellyfin feed off (bot/botManager.js). Otherwise the feed runs, and upstream's own
// /jellyfin-webhook route answers the plugin and ignores it.
import crypto from "node:crypto";
import express, { Router } from "express";
import rateLimit from "express-rate-limit";
import { handleArrWebhook } from "../arrWebhook.js";
import { botState, pendingRequests } from "../bot/botState.js";
import { handleMediaAdded, handleMediaDeleted } from "../bot/newMediaAnnouncements.js";
import { handleSeerrWebhook } from "../seerrWebhook.js";
import { WEBHOOK_SECRET } from "../utils/auth.js";
import logger from "../utils/logger.js";

const router = Router();

const webhookLimiter = rateLimit({
  windowMs: 1 * 60 * 1000, // 1 minute
  max: 60, // max 60 webhook calls per minute per IP
  message: { success: false, error: "Too many webhook requests." },
  standardHeaders: true,
  legacyHeaders: false,
});

// The sender proves itself with the shared secret in the X-Webhook-Secret header
function verifyWebhookSecret(req, res, next) {
  const provided = req.headers["x-webhook-secret"];
  const providedBuf = Buffer.from(provided || "", "utf8");
  const expectedBuf = Buffer.from(WEBHOOK_SECRET, "utf8");
  const valid = providedBuf.length === expectedBuf.length && crypto.timingSafeEqual(providedBuf, expectedBuf);
  if (!valid) {
    logger.warn(
      `⚠️ Webhook rejected: invalid or missing X-Webhook-Secret ` +
        `(from ${req.ip}; present=${Boolean(provided)}; ` +
        `userAgent=${String(req.headers["user-agent"] || "unknown").slice(0, 80)})`
    );
    return res.status(401).json({ success: false, error: "Unauthorized" });
  }
  next();
}

async function handleJellyfin(data, client) {
  if (!data.ItemId) return;
  if (data.NotificationType === "ItemAdded") await handleMediaAdded(data, client);
  if (data.NotificationType === "ItemDeleted") await handleMediaDeleted(data);
}

/** Checks the secret, answers at once, then handles the event while the bot is running. */
function webhook(path, name, status, bodyType, handle) {
  router.post(path, webhookLimiter, verifyWebhookSecret, express.json({ type: bodyType, limit: "256kb" }), async (req, res) => {
    if (!req.body || typeof req.body !== "object" || Array.isArray(req.body)) {
      return res.status(400).json({ success: false, error: "Invalid JSON payload" });
    }
    res.status(status).json({ success: true, message: "Webhook accepted" });
    if (!botState.discordClient || !botState.isBotRunning) {
      logger.warn(`[${name} WEBHOOK] Discord bot is not running; event dropped`);
      return;
    }
    try {
      await handle(req.body, botState.discordClient);
    } catch (error) {
      logger.error(`[${name} WEBHOOK] Processing failed: ${error.message}`);
    }
  });
}

// The Jellyfin plugin does not always send a JSON content type
if (process.env.DISABLE_LEGACY_JELLYFIN_NOTIFIER === "true") {
  webhook("/jellyfin-webhook", "JELLYFIN", 200, "*/*", handleJellyfin);
}
webhook("/seerr-webhook", "SEERR", 202, "application/json", (body, client) => handleSeerrWebhook(body, client));
webhook("/arr-webhook", "ARR", 202, "application/json", (body, client) => handleArrWebhook(body, client, pendingRequests));

export default router;
