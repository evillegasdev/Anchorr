import { EmbedBuilder } from "discord.js";
import axios from "axios";
import logger from "../utils/logger.js";

import {
  buildMovieKey,
  buildSeriesKey,
  getAnnouncement,
  setAnnouncement,
  deleteAnnouncement
} from "./mediaAnnouncementState.js";

import {
  getRequestCorrelation
} from "../utils/requestCorrelationStore.js";

const SESSION_WINDOW_MS =
  24 * 60 * 60 * 1000;

const NEW_SERIES_AGGREGATION_MS =
  60 * 1000;

// Radarr upgrades replace the file, which Jellyfin reports as ItemDeleted
// followed by ItemAdded. A movie that returns within this window is treated
// as a replacement and is not announced again.
const MOVIE_REPLACEMENT_WINDOW_MS =
  30 * 60 * 1000;

const MOVIE_RETRY_DELAY_MS =
  60 * 1000;
const MAX_MOVIE_RETRIES = 3;

// Movies being announced, including those waiting for a retry.
const movieAnnouncementsInFlight =
  new Set();

const pendingAnnouncementTimers =
  new Map();

function sessionExpired(state) {
  if (!state || state.announcementPending) {
    return false;
  }

  const hasExistingMessage =
    Boolean(state.messageId) &&
    state.messageId !== "pending";

  if (!hasExistingMessage) {
    return false;
  }

  const candidate =
    state.announcementCreatedAt ||
    state.createdAt;

  if (!candidate) {
    // Legacy bootstrap records have no announcement timestamp.
    // Their existing Discord messages must not be reused.
    return true;
  }

  const timestamp = Date.parse(candidate);

  if (!Number.isFinite(timestamp)) {
    // Invalid timestamps must not permit indefinite editing.
    return true;
  }

  return Date.now() - timestamp >= SESSION_WINDOW_MS;
}


function startNewSession(state) {
  // Clear episodes belonging to the previous announcement session.
  state.sessionEpisodes = [];
  state.sessionSeasons = [];

  // Reset session-specific payload flags.
  state.hasSeriesPayload = false;
  state.hasSeasonPayload = false;

  // Disconnect the previous Discord announcement.
  // The original Discord message remains untouched.
  state.messageId = null;
  state.channelId = null;

  // Initialize the new aggregation session.
  state.announcementPending = true;
  state.announcementReadyAt =
    Date.now() + NEW_SERIES_AGGREGATION_MS;

  // The timestamp will be assigned after Discord
  // successfully publishes the new announcement.
  state.announcementCreatedAt = null;

  // Reset publication retries for the new session.
  state.announcementRetryCount = 0;
}


function expirationIso() {
  return new Date(
    Date.now() + SESSION_WINDOW_MS
  ).toISOString();
}

function nowIso() {
  return new Date().toISOString();
}

function announcementChannelId() {
  const channelId =
    process.env.DISCORD_NEW_MEDIA_CHANNEL_ID;

  if (!channelId) {
    throw new Error(
      "DISCORD_NEW_MEDIA_CHANNEL_ID is not configured"
    );
  }

  return channelId;
}

function validDiscordIds(values) {
  return [
    ...new Set(
      (values || [])
        .map(String)
        .filter((id) =>
          /^\d{17,20}$/.test(id)
        )
    )
  ];
}

function movieRequesters(tmdbId) {
  const correlation =
    getRequestCorrelation(
      tmdbId,
      "movie"
    );

  if (!correlation) {
    return [];
  }

  return validDiscordIds(
    correlation.discordUserIds
  );
}

function tvRequesters(seriesTmdbId) {
  if (!seriesTmdbId) {
    return [];
  }

  const correlation =
    getRequestCorrelation(
      seriesTmdbId,
      "tv"
    );

  if (!correlation) {
    return [];
  }

  return validDiscordIds(
    correlation.discordUserIds
  );
}



function buildSeriesTitle(state) {

  const seasonCount =
    state.sessionSeasons?.length || 0;

  const episodeCount =
    state.sessionEpisodes?.length || 0;

  if (
    state.hasSeriesPayload
  ) {
    return `📺 New Series: ${state.seriesName}`;
  }

  if (
    seasonCount > 1
  ) {
    return `📺 New Seasons: ${state.seriesName}`;
  }

  if (
    seasonCount === 1
  ) {
    return `📺 New Season: ${state.seriesName}`;
  }

  if (
    episodeCount <= 1
  ) {
    return `📺 New Episode: ${state.seriesName}`;
  }

  return `📺 New Episodes: ${state.seriesName}`;
}



async function fetchPosterUrl(
  tmdbId,
  mediaType
) {

  if (
    !tmdbId ||
    !process.env.TMDB_API_KEY
  ) {
    return null;
  }

  try {

    const endpoint =
      mediaType === "movie"
        ? "movie"
        : "tv";

    const response =
      await axios.get(
        `https://api.themoviedb.org/3/${endpoint}/${tmdbId}`,
        {
          params: {
            api_key:
              process.env.TMDB_API_KEY,
            append_to_response:
              "images"
          }
        }
      );

    const posterPath =
      response.data?.poster_path;

    if (!posterPath) {
      return null;
    }

    return `https://image.tmdb.org/t/p/w500${posterPath}`;

  } catch (err) {

    logger.warn(
      `[NEW MEDIA] TMDB poster lookup failed tmdbId=${tmdbId}: ${err.message}`
    );

    return null;
  }
}

function requesterText(ids) {
  if (!ids.length) {
    return null;
  }

  return ids
    .map((id) => `<@${id}>`)
    .join(" ");
}

function buildMovieEmbed(state) {
  const embed =
    new EmbedBuilder()
      .setColor(0x57f287)
      .setTitle(
        `🎬 New Movie: ${state.title}${
          state.year
            ? ` (${state.year})`
            : ""
        }`
      )
      .setTimestamp();

  const description = [];

  if (state.tagline) {
    description.push(
      `*${state.tagline}*`
    );
    description.push("");
  }

  if (state.overview) {
    description.push(state.overview);
  }

  if (state.requestedBy?.length) {
    description.push("");
    description.push(
      `Requested by ${requesterText(
        state.requestedBy
      )}`
    );
  }

  // Discord rejects an empty description.
  if (description.length) {
    embed.setDescription(
      description.join("\n")
    );
  }

  embed.setFooter({
    text: "ForFlower Media Server • Jellyfin"
  });

  if (state.posterUrl) {
    embed.setThumbnail(
      state.posterUrl
    );
  }

  return embed;
}

function buildSeriesEmbed(state) {
  const embed =
    new EmbedBuilder()
      .setColor(0x5865f2)
      .setTitle(
        buildSeriesTitle(state)
      )
      .setTimestamp();

  const lines = [];

  if (state.overview) {
    lines.push(state.overview);
    lines.push("");
  }

  lines.push("**New Episodes**");
  lines.push("");

  const grouped =
    new Map();

  for (const ep of (state.sessionEpisodes || [])) {
    if (!grouped.has(ep.season)) {
      grouped.set(
        ep.season,
        []
      );
    }

    grouped
      .get(ep.season)
      .push(ep);
  }

  const seasons =
    [...grouped.keys()]
      .sort((a, b) => a - b);

  for (const season of seasons) {
    lines.push(
      `**Season ${season}**`
    );

    const episodes =
      grouped
        .get(season)
        .sort(
          (a, b) =>
            a.episode -
            b.episode
        );

    for (const ep of episodes) {
      lines.push(
        `S${String(
          ep.season
        ).padStart(
          2,
          "0"
        )}E${String(
          ep.episode
        ).padStart(
          2,
          "0"
        )} — ${ep.title}`
      );
    }

    lines.push("");
  }

  if (
    state.requestedBy?.length
  ) {
    lines.push(
      `Requested by ${requesterText(
        state.requestedBy
      )}`
    );
  }

  embed.setDescription(
    lines.join("\n")
  );

  embed.setFooter({
    text: "ForFlower Media Server • Jellyfin"
  });

  if (state.posterUrl) {
    embed.setThumbnail(
      state.posterUrl
    );
  }

  return embed;
}

async function createMovieAnnouncement(
  client,
  key,
  state
) {
  if (
    state.messageId
  ) {
    return;
  }

  const channel =
    await client.channels.fetch(
      announcementChannelId()
    );

  if (
    !channel?.isTextBased()
  ) {
    throw new Error(
      "New-media channel is not text-capable"
    );
  }

  const content =
    state.requestedBy?.length
      ? requesterText(
          state.requestedBy
        )
      : undefined;

  const message =
    await channel.send({
      content,
      embeds: [
        buildMovieEmbed(
          state
        )
      ],
      allowedMentions: {
        users:
          state.requestedBy ||
          [],
        roles: []
      }
    });

  // Re-read after sending: a delete or upgrade may have updated the record.
  setAnnouncement(key, {
    ...(getAnnouncement(key) || state),
    messageId: message.id,
    channelId: channel.id
  });

  logger.info(
    `[NEW MEDIA] Created movie announcement ${key} message=${message.id}`
  );
}

async function announceMovie(client, key, retry = 0) {
  const state = getAnnouncement(key);

  if (!state || state.deletedAt) {
    logger.info(
      `[NEW MEDIA] Movie removed before it was announced ${key}`
    );
    deleteAnnouncement(key);
    movieAnnouncementsInFlight.delete(key);
    return false;
  }

  try {
    await createMovieAnnouncement(client, key, state);
    movieAnnouncementsInFlight.delete(key);
    return true;
  } catch (err) {
    if (retry < MAX_MOVIE_RETRIES) {
      logger.warn(
        `[NEW MEDIA] Movie announcement failed ${key}; retry ${retry + 1}/${MAX_MOVIE_RETRIES} in ${MOVIE_RETRY_DELAY_MS / 1000}s: ${err.message}`
      );
      setTimeout(
        () => void announceMovie(client, key, retry + 1),
        MOVIE_RETRY_DELAY_MS
      );
      return false;
    }

    logger.error(
      `[NEW MEDIA] Movie announcement retry limit reached ${key}; a later add event can announce it: ${err.message}`
    );
    // Forget the movie so it is not mistaken for an announced one.
    deleteAnnouncement(key);
    movieAnnouncementsInFlight.delete(key);
    return false;
  }
}

async function createSeriesAnnouncement(client, key, state) {
  const current = getAnnouncement(key) || state;
  if (current !== state && current.announcementReadyAt !== state.announcementReadyAt) {
    logger.warn(`[NEW MEDIA] Skipping stale series creation ${key}`);
    return;
  }
  if (state.messageId === "pending") return;
  if (state.messageId && state.channelId) return;
  const sessionToken = state.announcementReadyAt;
  state.messageId = "pending";
  setAnnouncement(key, state);
  try {
    const channel = await client.channels.fetch(announcementChannelId());
    if (!channel?.isTextBased()) throw new Error("New-media channel is not text-capable");
    // Re-read after asynchronous fetch. Never publish an obsolete session.
    const beforeSend = getAnnouncement(key);
    if (!beforeSend || beforeSend.announcementReadyAt !== sessionToken ||
        beforeSend.messageId !== "pending") {
      logger.warn(`[NEW MEDIA] Skipping stale series send ${key}`);
      return;
    }
    const content = state.requestedBy?.length ? requesterText(state.requestedBy) : undefined;
    const message = await channel.send({
      content,
      embeds: [buildSeriesEmbed(state)],
      allowedMentions: { users: state.requestedBy || [], roles: [] }
    });
    const afterSend = getAnnouncement(key);
    if (!afterSend || afterSend.announcementReadyAt !== sessionToken ||
        afterSend.messageId !== "pending") {
      logger.warn(`[NEW MEDIA] Stale series send ${key}; deleting orphan message ${message.id}`);
      try { await message.delete(); } catch (deleteErr) {
        logger.error(`[NEW MEDIA] Unable to delete stale message ${message.id}: ${deleteErr.message}`);
      }
      return;
    }
    afterSend.messageId = message.id;
    afterSend.channelId = channel.id;
    afterSend.announcementCreatedAt = nowIso();
    afterSend.announcementPending = false;
    afterSend.announcementRetryCount = 0;
    setAnnouncement(key, afterSend);
    logger.info(`[NEW MEDIA] Created series announcement ${key} message=${message.id}`);
  } catch (err) {
    const latest = getAnnouncement(key);
    if (latest && latest.announcementReadyAt === sessionToken && latest.messageId === "pending") {
      latest.messageId = null;
      latest.channelId = null;
      latest.announcementCreatedAt = null;
      latest.announcementPending = true;
      latest.announcementRetryCount = (latest.announcementRetryCount || 0) + 1;
      latest.announcementReadyAt = Date.now() + NEW_SERIES_AGGREGATION_MS;
      setAnnouncement(key, latest);
      if (latest.announcementRetryCount <= 3) {
        logger.warn(`[NEW MEDIA] Retrying failed series announcement ${key} attempt=${latest.announcementRetryCount}: ${err.message}`);
        scheduleDelayedAnnouncement(client, key);
      } else {
        logger.error(`[NEW MEDIA] Series announcement retry limit reached ${key}: ${err.message}`);
      }
    }
    throw err;
  }
}

async function updateSeriesAnnouncement(client, key, state) {
  const latest = getAnnouncement(key) || state;
  if (sessionExpired(latest)) {
    logger.warn(`[NEW MEDIA] Refusing expired series message edit ${key}`);
    return;
  }
  if (latest.messageId === "pending") return;
  if (!latest.messageId || !latest.channelId) {
    if (latest.announcementPending) scheduleDelayedAnnouncement(client, key);
    else logger.warn(`[NEW MEDIA] Missing active series message ${key}; awaiting next event`);
    return;
  }
  const messageId = latest.messageId;
  const sessionToken = latest.announcementReadyAt;
  try {
    const channel = await client.channels.fetch(latest.channelId);
    const message = await channel.messages.fetch(messageId);
    const current = getAnnouncement(key);
    if (!current || current.messageId !== messageId ||
        current.announcementReadyAt !== sessionToken || sessionExpired(current)) {
      logger.warn(`[NEW MEDIA] Refusing stale series message edit ${key}`);
      return;
    }
    await message.edit({ embeds: [buildSeriesEmbed(current)] });
    logger.info(`[NEW MEDIA] Updated series announcement ${key}`);
  } catch (err) {
    logger.error(`[NEW MEDIA] Series edit failed ${key} message=${messageId}: ${err.message}`);
    // Never silently replace a historical announcement on a transient edit error.
  }
}


function scheduleDelayedAnnouncement(client, key) {
  if (pendingAnnouncementTimers.has(key)) return;
  const initial = getAnnouncement(key);
  if (!initial?.announcementPending) return;
  const sessionToken = initial.announcementReadyAt;
  const delay = Math.max(0, (Number(sessionToken) || Date.now()) - Date.now());
  const timer = setTimeout(async () => {
    pendingAnnouncementTimers.delete(key);
    try {
      const state = getAnnouncement(key);
      if (!state || !state.announcementPending || state.announcementReadyAt !== sessionToken) {
        // A newer session may have replaced this one while its timer was pending.
        if (state?.announcementPending) scheduleDelayedAnnouncement(client, key);
        return;
      }
      if (state.messageId === "pending") return;
      const hasContent = (state.sessionEpisodes?.length || 0) > 0 ||
        (state.sessionSeasons?.length || 0) > 0;
      if (!hasContent) {
        logger.info(`[NEW MEDIA] Suppressing empty session ${key}`);
        state.announcementPending = false;
        setAnnouncement(key, state);
        return;
      }
      await createSeriesAnnouncement(client, key, state);
      logger.info(`[NEW MEDIA] Delayed publication complete ${key}`);
    } catch (err) {
      logger.error(`[NEW MEDIA] Delayed publication failed ${key}: ${err.message}`);
    }
  }, delay);
  pendingAnnouncementTimers.set(key, timer);
}


export async function handleMediaAdded(payload, client) {
  const itemType = payload?.ItemType;
  const seriesName = payload?.SeriesName ||
    (itemType === "Series" ? payload?.Name : null);
  logger.info(
    `[NEW MEDIA] Added itemType=${itemType}` +
    (seriesName ? ` series=${JSON.stringify(seriesName)}` : "") +
    (payload?.SeasonNumber != null ? ` season=${payload.SeasonNumber}` : "") +
    (payload?.EpisodeNumber != null ? ` episode=${payload.EpisodeNumber}` : "") +
    ` name=${JSON.stringify(payload?.Name || "unknown")}`
  );
  if (itemType === "Movie") return handleMovieAdded(payload, client);
  if (["Series", "Season", "Episode"].includes(itemType)) {
    return handleSeriesAdded(payload, client);
  }
  return { ignored: true };
}

export async function handleMediaDeleted(
  payload
) {
  const itemType =
    payload?.ItemType;

  logger.info(
    `[NEW MEDIA] Deleted itemType=${itemType} name=${payload?.Name || "unknown"}`
  );

  if (
    itemType === "Movie"
  ) {
    return handleMovieDeleted(
      payload
    );
  }

  if (
    itemType === "Series" ||
    itemType === "Season" ||
    itemType === "Episode"
  ) {
    return handleSeriesDeleted(
      payload
    );
  }

  return {
    ignored: true
  };
}

async function handleMovieAdded(
  payload,
  client
) {
  const tmdbId =
    payload?.Provider_tmdb;

  if (
    !tmdbId
  ) {
    return {
      ignored: true
    };
  }

  const key =
    buildMovieKey(
      tmdbId
    );

  let state =
    getAnnouncement(
      key
    );

  const inFlight =
    movieAnnouncementsInFlight.has(key);

  if (!state && inFlight) {
    return {
      existing: true
    };
  }

  // A null messageId with nothing in flight means a restart interrupted the
  // announcement. Bootstrapped records have no messageId field at all.
  const interrupted =
    state?.messageId === null && !inFlight;

  if (state && !interrupted) {
    const deletedAt =
      Date.parse(state.deletedAt || "");

    const returnedAfterRemoval =
      !inFlight &&
      Number.isFinite(deletedAt) &&
      Date.now() - deletedAt >= MOVIE_REPLACEMENT_WINDOW_MS;

    if (!returnedAfterRemoval) {
      // Track the current item so a late ItemDeleted for the replaced
      // file can be recognized and ignored.
      const { deletedAt: _cleared, ...current } = state;

      setAnnouncement(key, {
        ...current,
        itemId: payload.ItemId || state.itemId,
        lastUpdatedAt: nowIso()
      });

      logger.info(
        `[NEW MEDIA] Existing movie not re-announced ${key} replacement=${Number.isFinite(deletedAt)}`
      );

      return {
        existing: true
      };
    }

    logger.info(
      `[NEW MEDIA] Movie returned after removal ${key}; announcing as new`
    );
  }

  // Claimed before the first await so simultaneous adds cannot both post.
  movieAnnouncementsInFlight.add(key);

  const posterUrl =
    await fetchPosterUrl(
      tmdbId,
      "movie"
    );

  state = {
    type: "movie",
    tmdbId,
    itemId:
      payload.ItemId,
    title:
      payload.Name,
    year:
      payload.Year,
    overview:
      payload.Overview ||
      null,
    tagline:
      payload.Tagline ||
      null,

    posterUrl,

    requestedBy:
      movieRequesters(
        tmdbId
      ),
    messageId:
      null,
    channelId:
      null,
    announcedAt:
      nowIso(),
    lastUpdatedAt:
      nowIso()
  };

  setAnnouncement(
    key,
    state
  );

  return {
    created: await announceMovie(client, key)
  };
}




async function handleSeriesAdded(payload, client) {
  const seriesId = payload?.SeriesId ||
    (payload?.ItemType === "Series" ? payload.ItemId : null);
  if (!seriesId) return { ignored: true };
  const key = buildSeriesKey(seriesId);
  let state = getAnnouncement(key);
  if (!state) {
    state = {
      type: "series", seriesId,
      seriesName: payload.SeriesName || payload.Name,
      seriesTmdbId: payload.ItemType === "Series" ? Number(payload.Provider_tmdb) || null : null,
      overview: payload.ItemType === "Series" ? payload.Overview || null : null,
      tagline: payload.ItemType === "Series" ? payload.Tagline || null : null,
      hasSeriesPayload: payload.ItemType === "Series",
      hasSeasonPayload: payload.ItemType === "Season",
      announcementPending: true,
      announcementReadyAt: Date.now() + NEW_SERIES_AGGREGATION_MS,
      announcementCreatedAt: null,
      requestedBy: [], messageId: null, channelId: null,
      createdAt: nowIso(), lastUpdatedAt: nowIso(), expiresAt: expirationIso(),
      seasons: [], episodes: [], sessionEpisodes: [], sessionSeasons: []
    };
  }
  // Ignore known episodes before rolling a session: replays must not create new announcements.
  if (payload.ItemType === "Episode" && state.episodes.some(ep =>
    ep.season === payload.SeasonNumber && ep.episode === payload.EpisodeNumber)) {
    logger.info(`[NEW MEDIA] Duplicate episode ignored ${seriesId} S${payload.SeasonNumber}E${payload.EpisodeNumber}`);
    return { existing: true };
  }
  // Likewise for known seasons, which Jellyfin can re-add when files are replaced.
  if (payload.ItemType === "Season" && state.seasons.includes(payload.SeasonNumber)) {
    logger.info(`[NEW MEDIA] Duplicate season ignored ${seriesId} S${payload.SeasonNumber}`);
    return { existing: true };
  }
  // Bootstrapped shows and suppressed empty sessions have no message to edit.
  const hasNoSession = !state.announcementPending && !state.messageId;
  if (hasNoSession || sessionExpired(state)) {
    logger.info(`[NEW MEDIA] ${hasNoSession ? "No active session" : "Session expired"} for ${key}; opening new activity session`);
    startNewSession(state);
  }
  if (payload.ItemType === "Series") {
    state.hasSeriesPayload = true;
    state.seriesName = payload.Name || state.seriesName;
    state.seriesTmdbId = Number(payload.Provider_tmdb) || state.seriesTmdbId;
    state.overview = payload.Overview || state.overview || null;
    state.tagline = payload.Tagline || state.tagline || null;
  }
  if (payload.SeriesName) state.seriesName = payload.SeriesName;
  const requesters = tvRequesters(state.seriesTmdbId);
  if (requesters.length) state.requestedBy = requesters;
  if (!state.posterUrl && state.seriesTmdbId) {
    state.posterUrl = await fetchPosterUrl(state.seriesTmdbId, "tv");
  }
  let changed = false;
  if (payload.ItemType === "Season" && Number.isInteger(payload.SeasonNumber)) {
    state.hasSeasonPayload = true;
    if (!state.seasons.includes(payload.SeasonNumber)) state.seasons.push(payload.SeasonNumber);
    if (!state.sessionSeasons.includes(payload.SeasonNumber)) {
      state.sessionSeasons.push(payload.SeasonNumber);
      changed = true;
    }
  }
  if (payload.ItemType === "Episode" && Number.isInteger(payload.SeasonNumber) && Number.isInteger(payload.EpisodeNumber)) {
    const entry = { season: payload.SeasonNumber, episode: payload.EpisodeNumber, title: payload.Name };
    state.episodes.push(entry);
    state.sessionEpisodes.push(entry);
    changed = true;
  }
  if (payload.ItemType === "Series") changed = true;
  state.episodes.sort((a, b) => a.season - b.season || a.episode - b.episode);
  state.sessionEpisodes.sort((a, b) => a.season - b.season || a.episode - b.episode);
  state.lastUpdatedAt = nowIso();
  setAnnouncement(key, state);
  if (state.announcementPending) {
    logger.info(`[NEW MEDIA] Aggregation pending series=${state.seriesName} key=${key}`);
    scheduleDelayedAnnouncement(client, key);
    return { pending: true };
  }
  if (!changed) return { existing: true };
  // Do not publish empty series-only events or revive suppressed empty sessions.
  if (!(state.sessionEpisodes.length || state.sessionSeasons.length)) return { ignored: true };
  await updateSeriesAnnouncement(client, key, state);
  return { updated: true };
}


function handleMovieDeleted
(
  payload
) {
  const tmdbId =
    payload?.Provider_tmdb;

  if (!tmdbId) {
    return {
      ignored: true
    };
  }

  const key = buildMovieKey(tmdbId);
  const state = getAnnouncement(key);

  if (!state) {
    return {
      ignored: true
    };
  }

  if (
    state.itemId &&
    payload.ItemId &&
    state.itemId !== payload.ItemId
  ) {
    logger.info(
      `[NEW MEDIA] Ignoring deletion of superseded movie item ${key}`
    );

    return {
      ignored: true
    };
  }

  // Keep the record: an upgrade sends ItemAdded right after this event.
  setAnnouncement(key, {
    ...state,
    deletedAt: nowIso()
  });

  return {
    deleted: true
  };
}

function handleSeriesDeleted(
  payload
) {
  const seriesId =
    payload?.SeriesId ||
    (
      payload?.ItemType ===
      "Series"
        ? payload.ItemId
        : null
    );

  if (
    payload.ItemType ===
      "Series" &&
    seriesId
  ) {
    deleteAnnouncement(
      buildSeriesKey(
        seriesId
      )
    );

    return {
      deleted: true
    };
  }

  logger.info(
    `[NEW MEDIA DELETE] itemType=${payload.ItemType} name=${payload.Name}`
  );

  return {
    observed: true
  };
}
