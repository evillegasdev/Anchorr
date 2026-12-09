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

const pendingAnnouncementTimers =
  new Map();

function sessionExpired(
  state
) {

  if (
    !state?.announcementCreatedAt
  ) {
    return false;
  }

  return (
    Date.now() -
    Date.parse(
      state.announcementCreatedAt
    )
  ) >= SESSION_WINDOW_MS;
}

function startNewSession(
  state
) {

  state.sessionEpisodes =
    [];

  state.sessionSeasons =
    [];

  state.hasSeriesPayload =
    false;

  state.hasSeasonPayload =
    false;

  state.messageId =
    null;

  state.channelId =
    null;

  state.announcementPending =
    true;

  state.announcementReadyAt =
    Date.now() +
    NEW_SERIES_AGGREGATION_MS;

  state.announcementCreatedAt =
    null;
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

  embed.setDescription(
    description.join("\n")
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

  const latestState =
    getAnnouncement(key) ||
    state;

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

  latestState.messageId =
    message.id;

  latestState.channelId =
    channel.id;

  setAnnouncement(
    key,
    latestState
  );

  logger.info(
    `[NEW MEDIA] Created movie announcement ${key} message=${message.id}`
  );
}

async function createSeriesAnnouncement(
  client,
  key,
  state
) {

  if (
    state.messageId ===
    "pending"
  ) {
    logger.info(
      `[NEW MEDIA] Creation already pending ${key}`
    );

    return;
  }

  state.messageId =
    "pending";

  setAnnouncement(
    key,
    state
  );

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

  try {

    const message =
      await channel.send({
        content,
        embeds: [
          buildSeriesEmbed(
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

    state.messageId =
      message.id;

  state.channelId =
    channel.id;

  setAnnouncement(
    key,
    state
  );

  logger.info(
    `[NEW MEDIA] Created series announcement ${key} message=${message.id}`
  );

  } catch (err) {

    state.messageId =
      null;

    state.channelId =
      null;

    setAnnouncement(
      key,
      state
    );

    throw err;
  }
}

async function updateSeriesAnnouncement(
  client,
  key,
  state
) {

  // updateSeriesAnnouncement_lateststate_fix

  const latestState =
    getAnnouncement(key) ||
    state;

  if (
    !state.messageId ||
    !state.channelId
  ) {
    await createSeriesAnnouncement(
      client,
      key,
      state
    );

    return;
  }

  try {
    const channel =
      await client.channels.fetch(
        state.channelId
      );

    const message =
      await channel.messages.fetch(
        state.messageId
      );

    await message.edit({
      embeds: [
        buildSeriesEmbed(
          latestState
        )
      ]
    });

    logger.info(
      `[NEW MEDIA] Updated series announcement ${key}`
    );
  } catch (err) {
    logger.warn(
      `[NEW MEDIA] Unable to edit message ${state.messageId}; creating replacement: ${err.message}`
    );

    state.messageId =
      null;

    state.channelId =
      null;

    setAnnouncement(
      key,
      state
    );

    await createSeriesAnnouncement(
      client,
      key,
      state
    );
  }
}


function scheduleDelayedAnnouncement(
  client,
  key
) {

  if (
    pendingAnnouncementTimers.has(
      key
    )
  ) {
    return;
  }

  const timer =
    setTimeout(
      async () => {

        pendingAnnouncementTimers.delete(
          key
        );

        try {

          const latestState =
            getAnnouncement(
              key
            );

          if (
            !latestState
          ) {
            return;
          }

          if (
            !latestState.announcementPending
          ) {
            return;
          }

          const hasSessionContent =
            (latestState.sessionEpisodes?.length || 0) > 0 ||
            (latestState.sessionSeasons?.length || 0) > 0;

          if (
            !hasSessionContent
          ) {

            logger.info(
              `[NEW MEDIA] Suppressing empty session ${key}`
            );

            latestState.announcementPending =
              false;

            setAnnouncement(
              key,
              latestState
            );

            return;
          }

          latestState.announcementPending =
            false;

          latestState.announcementCreatedAt =
            nowIso();

          setAnnouncement(
            key,
            latestState
          );

          await createSeriesAnnouncement(
            client,
            key,
            latestState
          );

          logger.info(
            `[NEW MEDIA] Delayed publication complete ${key}`
          );

        } catch (err) {

          logger.error(
            `[NEW MEDIA] Delayed publication failed ${key}: ${err.message}`
          );
        }

      },
      NEW_SERIES_AGGREGATION_MS
    );

  pendingAnnouncementTimers.set(
    key,
    timer
  );
}


export async function handleMediaAdded(
  payload,
  client
) {
  const itemType =
    payload?.ItemType;

  logger.info(
    `[NEW MEDIA] Added itemType=${itemType} name=${payload?.Name || "unknown"}`
  );

  if (
    itemType === "Movie"
  ) {
    return handleMovieAdded(
      payload,
      client
    );
  }

  if (
    itemType === "Series" ||
    itemType === "Season" ||
    itemType === "Episode"
  ) {
    return handleSeriesAdded(
      payload,
      client
    );
  }

  return {
    ignored: true
  };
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

  if (state) {
    return {
      existing: true
    };
  }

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

  await createMovieAnnouncement(
    client,
    key,
    state
  );

  return {
    created: true
  };
}




async function handleSeriesAdded(
  payload,
  client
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
    !seriesId
  ) {
    return {
      ignored: true
    };
  }

  const key =
    buildSeriesKey(
      seriesId
    );

  let state =
    getAnnouncement(
      key
    );

  if (!state) {

    state = {
      type: "series",

      seriesId,

      seriesName:
        payload.SeriesName ||
        payload.Name,

      seriesTmdbId:
        payload.ItemType === "Series"
          ? Number(
              payload.Provider_tmdb
            ) || null
          : null,

      overview:
        payload.ItemType === "Series"
          ? payload.Overview || null
          : null,

      tagline:
        payload.ItemType === "Series"
          ? payload.Tagline || null
          : null,

      hasSeriesPayload:
        payload.ItemType === "Series",

      hasSeasonPayload:
        payload.ItemType === "Season",

      announcementPending:
        true,

      announcementReadyAt:
        Date.now() +
        NEW_SERIES_AGGREGATION_MS,

      announcementCreatedAt:
        null,

      requestedBy:
        [],

      messageId:
        null,

      channelId:
        null,

      createdAt:
        nowIso(),

      lastUpdatedAt:
        nowIso(),

      expiresAt:
        expirationIso(),

      seasons: [],
      episodes: [],

      sessionEpisodes: [],
      sessionSeasons: []
    };
  }

  if (
    payload.ItemType ===
    "Series"
  ) {

    state.hasSeriesPayload =
      true;

    state.seriesTmdbId =
      Number(
        payload.Provider_tmdb
      ) || state.seriesTmdbId;

    state.overview =
      payload.Overview ||
      null;

    state.tagline =
      payload.Tagline ||
      null;
  }

  state.requestedBy =
    tvRequesters(
      state.seriesTmdbId
    );

  if (
    !state.posterUrl &&
    state.seriesTmdbId
  ) {
    state.posterUrl =
      await fetchPosterUrl(
        state.seriesTmdbId,
        "tv"
      );
  }

  if (
    payload.ItemType ===
    "Season"
  ) {

    if (
      state &&
      sessionExpired(
        state
      ) &&
      !state.announcementPending
    ) {

      logger.info(
        `[NEW MEDIA] Session expired for ${key}; opening new activity session`
      );

      startNewSession(
        state
      );
    }

    state.hasSeasonPayload =
      true;

    if (
      !state.seasons.includes(
        payload.SeasonNumber
      )
    ) {
      state.seasons.push(
        payload.SeasonNumber
      );
    }

    if (
      !state.sessionSeasons.includes(
        payload.SeasonNumber
      )
    ) {
      state.sessionSeasons.push(
        payload.SeasonNumber
      );
    }
  }

  if (
    payload.ItemType ===
    "Episode"
  ) {

    const exists =
      state.episodes.some(
        (ep) =>
          ep.season ===
            payload.SeasonNumber &&
          ep.episode ===
            payload.EpisodeNumber
      );

    if (exists) {

      logger.info(
        `[NEW MEDIA] Duplicate episode ignored ${seriesId} S${payload.SeasonNumber}E${payload.EpisodeNumber}`
      );

    } else {

      if (
        state &&
        sessionExpired(
          state
        ) &&
        !state.announcementPending
      ) {

        logger.info(
          `[NEW MEDIA] Session expired for ${key}; opening new activity session`
        );

        startNewSession(
          state
        );
      }

      const entry = {
        season:
          payload.SeasonNumber,

        episode:
          payload.EpisodeNumber,

        title:
          payload.Name
      };

      state.episodes.push(
        entry
      );

      state.sessionEpisodes.push(
        entry
      );
    }
  }

  state.episodes.sort(
    (a, b) =>
      a.season -
        b.season ||
      a.episode -
        b.episode
  );

  state.sessionEpisodes.sort(
    (a, b) =>
      a.season -
        b.season ||
      a.episode -
        b.episode
  );

  state.lastUpdatedAt =
    nowIso();

  setAnnouncement(
    key,
    state
  );

  if (
    state.announcementPending
  ) {

    logger.info(
      `[NEW MEDIA] Aggregation pending series=${state.seriesName} key=${key}`
    );

    scheduleDelayedAnnouncement(
      client,
      key
    );

    return {
      pending: true
    };
  }

  await updateSeriesAnnouncement(
    client,
    key,
    state
  );

  return {
    updated: true
  };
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

  deleteAnnouncement(
    buildMovieKey(
      tmdbId
    )
  );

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
