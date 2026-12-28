import { PlexEpisode, PlexMovie, ScannedTorrent } from '../types';
import { normalizeTitle } from './api';

const VIDEO_EXT_RE = /\.(mkv|mp4|avi|m4v|ts|mov|wmv|webm)$/i;
const IGNORE_VIDEO_RE =
  /(^|[\\/._ -])(sample|rarbg|etrg|trailer|featurette|promo|intro)([\\/._ -]|\.)/i;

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

function getParentName(filePath: string): string {
  const parts = filePath.split(/[\\/]/).filter(Boolean);
  return parts.length >= 2 ? parts[parts.length - 2] : '';
}

function stripVideoExtension(fileName: string): string {
  return fileName.replace(VIDEO_EXT_RE, '');
}

function stripLeadingTag(text: string): string {
  return text.replace(/^\s*\[[^\]]+\]\s*/, '').trim();
}

function parseEpisodeInfo(
  candidate: string
): { showTitle: string; season: number; episodes: number[] } | null {
  const cleaned = stripLeadingTag(stripVideoExtension(candidate)).replace(/[._]/g, ' ');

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
  const altMatch = cleaned.match(/^(.*?)\s+(\d{1,2})x(\d{1,3})(?=\D|$)/i);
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
  const cleaned = stripLeadingTag(stripVideoExtension(candidate)).replace(/[._]/g, ' ').trim();
  if (!cleaned) return null;

  // Prefer splitting on a release year (19xx or 20xx), even when wrapped in () or []
  const yearMatch = cleaned.match(/^(.*?)\s*[\[(]?(19\d{2}|20\d{2})[\])]?(?=\D|$)/);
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

  // Index Plex movies by both title and originalTitle
  const movieIndex = new Map<string, PlexMovie[]>();
  const addMovieKey = (rawTitle: string | undefined, movie: PlexMovie) => {
    if (!rawTitle) return;
    const norm = normalizeTitle(rawTitle);
    if (!norm) return;
    const list = movieIndex.get(norm) ?? [];
    if (!list.some(m => m.ratingKey === movie.ratingKey)) {
      list.push(movie);
    }
    movieIndex.set(norm, list);
  };
  for (const movie of plexMovies) {
    addMovieKey(movie.title, movie);
    addMovieKey(movie.originalTitle, movie);
  }

  const findTvEpisodeMatch = (rawName: string, folderHint?: string): string | null => {
    if (!rawName) return null;
    const parsed = parseEpisodeInfo(rawName);
    if (!parsed) return null;
    const bucket =
      tvIndex.get(normalizeTitle(parsed.showTitle)) ||
      (folderHint ? tvIndex.get(normalizeTitle(folderHint)) : undefined);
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
    if (!rawName) return null;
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

    const videoFiles = torrent.files.filter(
      f => VIDEO_EXT_RE.test(f.relativePath) && !IGNORE_VIDEO_RE.test(f.relativePath)
    );

    const matchedLabels = new Set<string>();
    const unmatchedFiles: string[] = [];
    let sawTv = false;
    let sawMovie = false;

    if (videoFiles.length === 0) {
      const tvHit = findTvEpisodeMatch(torrent.name);
      if (tvHit) {
        sawTv = true;
        matchedLabels.add(tvHit);
      } else {
        const movieHit = findMovieMatch(torrent.name);
        if (movieHit) {
          sawMovie = true;
          matchedLabels.add(movieHit);
        } else {
          unmatchedFiles.push(torrent.name);
        }
      }
    } else {
      for (const file of videoFiles) {
        const baseName = getBaseName(file.relativePath);
        const dlParent = getParentName(file.relativePath);

        // Prefer hardlinked paths in ~/TV & ~/Movies first since those carry
        // the exact organized show/movie names synced to Plex.
        const nameCandidates: Array<{ name: string; folder?: string; kind?: 'tv' | 'movies' }> = [];
        for (const hl of file.hardlinks) {
          nameCandidates.push({
            name: getBaseName(hl.relativePath),
            folder: getParentName(hl.relativePath),
            kind: hl.kind,
          });
          const hlFolder = getParentName(hl.relativePath);
          if (hlFolder) {
            nameCandidates.push({ name: hlFolder, kind: hl.kind });
          }
        }
        nameCandidates.push({ name: baseName, folder: dlParent });
        nameCandidates.push({ name: torrent.name });

        let hit: string | null = null;
        let hitKind: 'tv' | 'movie' | null = null;

        for (const cand of nameCandidates) {
          if (cand.kind !== 'movies') {
            const tvHit = findTvEpisodeMatch(cand.name, cand.folder);
            if (tvHit) {
              hit = tvHit;
              hitKind = 'tv';
              break;
            }
          }
          // Skip movie matching when the filename looks like a TV episode
          if (cand.kind !== 'tv' && !parseEpisodeInfo(cand.name)) {
            const movieHit = findMovieMatch(cand.name);
            if (movieHit) {
              hit = movieHit;
              hitKind = 'movie';
              break;
            }
          }
        }

        if (hit && hitKind) {
          if (hitKind === 'tv') sawTv = true;
          else sawMovie = true;
          matchedLabels.add(hit);
        } else {
          if (parseEpisodeInfo(baseName) || file.hardlinks.some(h => h.kind === 'tv')) {
            sawTv = true;
          } else if (file.hardlinks.some(h => h.kind === 'movies')) {
            sawMovie = true;
          }
          unmatchedFiles.push(baseName);
        }
      }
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
