import { PlexEpisode, PlexMovie, ScannedTorrent } from '../types';
import { normalizeTitle } from './api';

const VIDEO_EXT_RE = /\.(mkv|mp4|avi|m4v|ts|mov|wmv|webm)$/i;
const SAMPLE_RE = /(^|[\\/._ -])sample([\\/._ -]|\.)/i;

export type TorrentPlexStatus = 'ready' | 'partial' | 'waiting' | 'downloading';

export interface TorrentMatchEvaluation {
  torrent: ScannedTorrent;
  status: TorrentPlexStatus;
  mediaKind: 'tv' | 'movie' | 'unknown';
  matchedLabels: string[];
  unmatchedFiles: string[];
}

function getBaseName(filePath: string): string {
  const parts = filePath.split(/[\\/]/);
  return parts[parts.length - 1] || filePath;
}

function stripVideoExtension(fileName: string): string {
  return fileName.replace(VIDEO_EXT_RE, '');
}

function parseEpisodeInfo(
  candidate: string
): { showTitle: string; season: number; episodes: number[] } | null {
  const cleaned = stripVideoExtension(candidate).replace(/[._]/g, ' ');

  // Match S01E02 or S01E02E03 or S01E02-E04
  const sxeMatch = cleaned.match(/^(.*?)\s+S(\d{1,2})\s*E(\d{1,3})(?:\s*-?\s*E(\d{1,3}))?/i);
  if (sxeMatch) {
    const showTitle = sxeMatch[1].replace(/\(\s*\d{4}\s*\)/g, '').trim();
    const season = Number(sxeMatch[2]);
    const epStart = Number(sxeMatch[3]);
    const epEnd = sxeMatch[4] ? Number(sxeMatch[4]) : epStart;
    const episodes: number[] = [];
    for (let e = epStart; e <= epEnd && episodes.length < 30; e += 1) {
      episodes.push(e);
    }
    if (showTitle) return { showTitle, season, episodes };
  }

  // Match 1x02 format
  const altMatch = cleaned.match(/^(.*?)\s+(\d{1,2})x(\d{1,3})\b/i);
  if (altMatch) {
    const showTitle = altMatch[1].replace(/\(\s*\d{4}\s*\)/g, '').trim();
    if (showTitle) {
      return {
        showTitle,
        season: Number(altMatch[2]),
        episodes: [Number(altMatch[3])],
      };
    }
  }

  return null;
}

function parseMovieInfo(candidate: string): { title: string; year?: number } | null {
  const cleaned = stripVideoExtension(candidate).replace(/[._]/g, ' ').trim();
  if (!cleaned) return null;

  // Prefer splitting on a release year (19xx or 20xx)
  const yearMatch = cleaned.match(/^(.*?)\s*[\[(]?(19\d{2}|20\d{2})[\])]?(?:\b|$)/);
  if (yearMatch && yearMatch[1].trim().length > 0) {
    return {
      title: yearMatch[1].replace(/[-–]+$/, '').trim(),
      year: Number(yearMatch[2]),
    };
  }

  // Otherwise stop before common release tags
  const tagSplit = cleaned.split(
    /\s+(?:2160p|1080p|720p|480p|4k|uhd|web-?dl|webrip|bluray|blu-ray|bdrip|brrip|hdtv|dvdrip|remux|x264|x265|h264|h265|hevc|av1|proper|repack)\b/i
  );
  const title = tagSplit[0].replace(/[-–]+$/, '').trim();
  return title ? { title } : null;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  return `${value >= 100 || unitIndex === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[unitIndex]}`;
}

export function evaluateTorrentsAgainstPlex(
  torrents: ScannedTorrent[],
  plexEpisodes: PlexEpisode[],
  plexMovies: PlexMovie[]
): TorrentMatchEvaluation[] {
  // Index Plex TV episodes: normalizedShow -> Set("season:episode")
  const tvIndex = new Map<string, { title: string; keys: Set<string> }>();
  for (const ep of plexEpisodes) {
    const norm = normalizeTitle(ep.grandparentTitle);
    if (!norm) continue;
    let bucket = tvIndex.get(norm);
    if (!bucket) {
      bucket = { title: ep.grandparentTitle, keys: new Set() };
      tvIndex.set(norm, bucket);
    }
    bucket.keys.add(`${ep.parentIndex}:${ep.index}`);
  }

  // Index Plex movies: normalizedTitle -> PlexMovie[]
  const movieIndex = new Map<string, PlexMovie[]>();
  for (const movie of plexMovies) {
    const norm = normalizeTitle(movie.title);
    if (!norm) continue;
    const list = movieIndex.get(norm) ?? [];
    list.push(movie);
    movieIndex.set(norm, list);
  }

  const findTvEpisodeMatch = (rawName: string): string | null => {
    const parsed = parseEpisodeInfo(rawName);
    if (!parsed) return null;
    const bucket = tvIndex.get(normalizeTitle(parsed.showTitle));
    if (!bucket) return null;
    const allPresent = parsed.episodes.every(ep => bucket.keys.has(`${parsed.season}:${ep}`));
    if (!allPresent) return null;
    const epText =
      parsed.episodes.length === 1
        ? `S${String(parsed.season).padStart(2, '0')}E${String(parsed.episodes[0]).padStart(2, '0')}`
        : `S${String(parsed.season).padStart(2, '0')}E${String(parsed.episodes[0]).padStart(2, '0')}-E${String(parsed.episodes[parsed.episodes.length - 1]).padStart(2, '0')}`;
    return `${bucket.title} ${epText}`;
  };

  const findMovieMatch = (rawName: string): string | null => {
    const parsed = parseMovieInfo(rawName);
    if (!parsed) return null;
    const candidates = movieIndex.get(normalizeTitle(parsed.title));
    if (!candidates || candidates.length === 0) return null;
    const matched = candidates.find(m => {
      if (!parsed.year || !m.year) return true;
      return Math.abs(m.year - parsed.year) <= 1;
    });
    if (!matched) return null;
    return matched.year ? `${matched.title} (${matched.year})` : matched.title;
  };

  return torrents.map(torrent => {
    if (!torrent.complete) {
      return {
        torrent,
        status: 'downloading',
        mediaKind: 'unknown',
        matchedLabels: [],
        unmatchedFiles: [],
      };
    }

    const videoFiles = torrent.files
      .map(f => f.relativePath)
      .filter(rel => VIDEO_EXT_RE.test(rel) && !SAMPLE_RE.test(rel));

    const candidates = videoFiles.length > 0 ? videoFiles : [torrent.name];
    const matchedLabels = new Set<string>();
    const unmatchedFiles: string[] = [];
    let sawTv = false;
    let sawMovie = false;

    for (const candidate of candidates) {
      const baseName = getBaseName(candidate);
      const tvHit = findTvEpisodeMatch(baseName) || findTvEpisodeMatch(torrent.name);
      if (tvHit) {
        sawTv = true;
        matchedLabels.add(tvHit);
        continue;
      }

      // Avoid matching a multi-file TV season pack as a movie
      const parsedAsEp = parseEpisodeInfo(baseName);
      if (parsedAsEp) {
        sawTv = true;
        unmatchedFiles.push(baseName);
        continue;
      }

      const movieHit = findMovieMatch(baseName) || findMovieMatch(torrent.name);
      if (movieHit) {
        sawMovie = true;
        matchedLabels.add(movieHit);
        continue;
      }

      unmatchedFiles.push(baseName);
    }

    const mediaKind = sawTv ? 'tv' : sawMovie ? 'movie' : 'unknown';

    let status: TorrentPlexStatus = 'waiting';
    if (matchedLabels.size > 0 && unmatchedFiles.length === 0) {
      status = 'ready';
    } else if (matchedLabels.size > 0 && unmatchedFiles.length > 0) {
      status = 'partial';
    }

    return {
      torrent,
      status,
      mediaKind,
      matchedLabels: Array.from(matchedLabels),
      unmatchedFiles,
    };
  });
}
