import { PersistentMap } from "../utils/persistentMap.js";

const RETENTION_MS = 365 * 24 * 60 * 60 * 1000;

const announcements = new PersistentMap(
  "media-announcements",
  RETENTION_MS,
  {
    validateValue: (value) =>
      value &&
      typeof value === "object" &&
      typeof value.type === "string"
  }
);

export function buildMovieKey(tmdbId) {
  if (!tmdbId) return null;
  return `movie:${tmdbId}`;
}

export function buildSeriesKey(seriesId) {
  if (!seriesId) return null;
  return `series:${seriesId}`;
}

export function getAnnouncement(key) {
  return announcements.get(key) || null;
}

export function setAnnouncement(key, value) {
  announcements.set(key, value);
}

export function deleteAnnouncement(key) {
  announcements.delete(key);
}

export function hasAnnouncement(key) {
  return announcements.has(key);
}

export function listAnnouncements() {
  return announcements.keys()
    .map((key) => announcements.get(key))
    .filter(Boolean);
}
