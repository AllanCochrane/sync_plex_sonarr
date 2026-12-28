import { PlexEpisode, PlexMovie, ScannedTorrent } from '../types';
import { normalizeTitle } from './api';

const VIDEO_EXT_RE = /\.(mkv|mp4|avi|m4v|ts|mov|wmv|webm)$/i;
const IGNORE_VIDEO_RE =
  /(^|[\\/._ -])(sample|rarbg|etrg|trailers?|featurettes?|extras?|bonus|promo|intro|ncop|nced)([\\/._ -]|\.)/i;

export type TorrentPlexStatus = 'ready' | 'partial' | 'waiting' | 'downloading';

export interface TorrentMatchEvaluation {
  torrent: ScannedTorrent;
  status: TorrentPlexStatus;
  mediaKind: 'tv' | 'movie' | 'unknown';
  matchedLabels: string[];
  unmatchedFiles: string[];
  matchedByFilePathCount: number;
}

interface PlexFileMatchEntry {
  kind: 'tv' | 'movie';
  label: string;
}

function getBaseName(filePath: string): string {
  const parts = filePath.split(/[\\/]/);
  return parts[parts.length - 1] || filePath;
}

function getParentName(filePath: string): string {
  const parts = filePath.split(/[\\/]/).filter(Boolean);
  return parts.length >= 2 ? parts[parts.length - 2] : '';
}

function getTopFolderName(filePath: string): string {
  const parts = filePath.split(/[\\/]/).filter(Boolean);
  return parts.length >= 2 ? parts[0] : '';
}

function stripVideoExtension(fileName: string): string {
  return fileName.replace(VIDEO_EXT_RE, '');
}

function stripLeadingTag(text: string): string {
  return text.replace(/^\s*\[[^\]]+\]\s*/, '').trim();
}

function normalizeUnicodeColons(value: string): string {
  // Normalize Unicode modifier/fullwidth/ratio colons (e.g. U+A789 in Sonarr/Radarr paths)
  return value.normalize('NFC').replace(/[\uA789\uFF1A\u2236\u02D0]/g, ':');
}

function normalizeSegment(segment: string): string {
  return normalizeUnicodeColons(segment).trim().replace(/\s+/g, ' ').toLowerCase();
}

function normalizePathSegments(rawPath: string): string[] {
  return normalizeUnicodeColons(rawPath)
    .replace(/\\/g, '/')
    .split('/')
    .map(seg => seg.trim().replace(/\s+/g, ' ').toLowerCase())
    .filter(Boolean);
}

function looseFileKey(fileName: string): string {
  const stem = stripVideoExtension(normalizeUnicodeColons(fileName)).toLowerCase();
  return stem.replace(/[^a-z0-9]/g, '');
}

function isSpecificFileStem(fileName: string): boolean {
  const stem = stripVideoExtension(normalizeUnicodeColons(fileName));
  if (/s\d{1,2}\s*e\d{1,3}/i.test(stem)) return true;
  if (/(^|\D)(19\d{2}|20\d{2})(\D|$)/.test(stem)) return true;
  return looseFileKey(fileName).length >= 12;
}

function extractColonSuffix(title: string): string | null {
  const normalized = normalizeUnicodeColons(title);
  const idx = normalized.indexOf(':');
  if (idx === -1) return null;
  const suffix = normalized.slice(idx + 1).trim();
  return suffix || null;
}

function formatEpisodeLabel(showTitle: string, season: number, episodes: number[]): string {
  if (episodes.length === 1) {
    return `${showTitle} S${String(season).padStart(2, '0')}E${String(episodes[0]).padStart(2, '0')}`;
  }
  return `${showTitle} S${String(season).padStart(2, '0')}E${String(episodes[0]).padStart(2, '0')}-E${String(episodes[episodes.length - 1]).padStart(2, '0')}`;
}

function parseEpisodeInfo(
  candidate: string
): { showTitle: string; season: number; episodes: number[] } | null {
  const cleaned = stripLeadingTag(stripVideoExtension(normalizeUnicodeColons(candidate))).replace(
    /[._]/g,
    ' '
  );

  // Match S01E02 or S01E02E03 or S01E02-E04
  const sxeMatch = cleaned.match(/^(.*?)\s+S(\d{1,2})\s*E(\d{1,3})(?:\s*-?\s*E(\d{1,3}))?/i);
  if (sxeMatch) {
    const showTitle = sxeMatch[1].replace(/\(\s*\d{4}\s*\)/g, '').replace(/[-–:\s]+$/, '').trim();
    const season = Number(sxeMatch[2]);
    const epStart = Number(sxeMatch[3]);
    const epEnd = sxeMatch[4] ? Number(sxeMatch[4]) : epStart;
    const episodes: number[] = [];
    for (let e = epStart; e <= epEnd && episodes.length < 30; e += 1) {
      episodes.push(e);
    }
    if (showTitle) return { showTitle, season, episodes };
  }

  // Match bare S01E02 filename when parent/top folder provides the show title
  const bareSxeMatch = cleaned.match(/^\s*S(\d{1,2})\s*E(\d{1,3})(?:\s*-?\s*E(\d{1,3}))?/i);
  if (bareSxeMatch) {
    const season = Number(bareSxeMatch[1]);
    const epStart = Number(bareSxeMatch[2]);
    const epEnd = bareSxeMatch[3] ? Number(bareSxeMatch[3]) : epStart;
    const episodes: number[] = [];
    for (let e = epStart; e <= epEnd && episodes.length < 30; e += 1) {
      episodes.push(e);
    }
    return { showTitle: '', season, episodes };
  }

  // Match 1x02 format
  const altMatch = cleaned.match(/^(.*?)\s+(\d{1,2})x(\d{1,3})(?=\D|$)/i);
  if (altMatch) {
    const showTitle = altMatch[1].replace(/\(\s*\d{4}\s*\)/g, '').replace(/[-–:\s]+$/, '').trim();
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
  const cleaned = stripLeadingTag(stripVideoExtension(normalizeUnicodeColons(candidate)))
    .replace(/[._]/g, ' ')
    .trim();
  if (!cleaned) return null;

  // Prefer splitting on a release year (19xx or 20xx), even when wrapped in () or []
  const yearMatch = cleaned.match(/^(.*?)\s*[\[(]?(19\d{2}|20\d{2})[\])]?(?=\D|$)/);
  if (yearMatch && yearMatch[1].trim().length > 0) {
    return {
      title: yearMatch[1].replace(/[-–:\s]+$/, '').trim(),
      year: Number(yearMatch[2]),
    };
  }

  // Otherwise stop before common release tags
  const tagSplit = cleaned.split(
    /\s+(?:2160p|1080p|720p|480p|4k|uhd|web-?dl|webrip|bluray|blu-ray|bdrip|brrip|hdtv|dvdrip|remux|x264|x265|h264|h265|hevc|av1|proper|repack)\b/i
  );
  const title = tagSplit[0].replace(/[-–:\s]+$/, '').trim();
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
  // 1. Index exact Plex file paths (handles renamed titles, Unicode punctuation, franchise prefixes, etc.)
  const suffix3Map = new Map<string, PlexFileMatchEntry>();
  const suffix2Map = new Map<string, PlexFileMatchEntry>();
  const basenameMap = new Map<string, PlexFileMatchEntry>();
  const looseBaseMap = new Map<string, PlexFileMatchEntry>();

  const registerFilePath = (rawPath: string, entry: PlexFileMatchEntry) => {
    const segs = normalizePathSegments(rawPath);
    if (segs.length === 0) return;
    const base = segs[segs.length - 1];
    if (segs.length >= 3) {
      suffix3Map.set(segs.slice(-3).join('/'), entry);
    }
    if (segs.length >= 2) {
      suffix2Map.set(segs.slice(-2).join('/'), entry);
    }
    if (isSpecificFileStem(base)) {
      if (!basenameMap.has(base)) basenameMap.set(base, entry);
      const loose = looseFileKey(base);
      if (loose.length >= 10 && !looseBaseMap.has(loose)) {
        looseBaseMap.set(loose, entry);
      }
    }
  };

  // 2. Index Plex TV episodes: normalizedShow -> Set("season:episode")
  const tvIndex = new Map<string, { title: string; keys: Set<string> }>();
  const tvSuffixBuckets = new Map<string, Set<string>>();

  for (const ep of plexEpisodes) {
    const epLabel = formatEpisodeLabel(ep.grandparentTitle, ep.parentIndex, [ep.index]);
    if (Array.isArray(ep.filePaths)) {
      for (const fp of ep.filePaths) {
        registerFilePath(fp, { kind: 'tv', label: epLabel });
      }
    }

    const norm = normalizeTitle(normalizeUnicodeColons(ep.grandparentTitle));
    if (!norm) continue;
    let bucket = tvIndex.get(norm);
    if (!bucket) {
      bucket = { title: ep.grandparentTitle, keys: new Set() };
      tvIndex.set(norm, bucket);

      const suffix = extractColonSuffix(ep.grandparentTitle);
      const normSuffix = suffix ? normalizeTitle(suffix) : '';
      if (normSuffix.length >= 4 && normSuffix !== norm) {
        const owners = tvSuffixBuckets.get(normSuffix) ?? new Set<string>();
        owners.add(norm);
        tvSuffixBuckets.set(normSuffix, owners);
      }
    }
    bucket.keys.add(`${ep.parentIndex}:${ep.index}`);
  }

  // Only allow colon-suffix fallback when it uniquely identifies one show (e.g. "Star Wars: Ahsoka" -> "Ahsoka")
  const uniqueTvSuffixMap = new Map<string, { title: string; keys: Set<string> }>();
  for (const [normSuffix, owners] of tvSuffixBuckets.entries()) {
    if (owners.size === 1) {
      const ownerKey = owners.values().next().value!;
      const bucket = tvIndex.get(ownerKey);
      if (bucket) uniqueTvSuffixMap.set(normSuffix, bucket);
    }
  }

  // 3. Index Plex movies by both title and originalTitle (plus unique colon suffix when year matches)
  const movieIndex = new Map<string, PlexMovie[]>();
  const movieSuffixBuckets = new Map<string, PlexMovie[]>();
  const addMovieKey = (rawTitle: string | undefined, movie: PlexMovie) => {
    if (!rawTitle) return;
    const norm = normalizeTitle(normalizeUnicodeColons(rawTitle));
    if (!norm) return;
    const list = movieIndex.get(norm) ?? [];
    if (!list.some(m => m.ratingKey === movie.ratingKey)) {
      list.push(movie);
    }
    movieIndex.set(norm, list);

    const suffix = extractColonSuffix(rawTitle);
    const normSuffix = suffix ? normalizeTitle(suffix) : '';
    if (normSuffix.length >= 5 && normSuffix !== norm) {
      const sList = movieSuffixBuckets.get(normSuffix) ?? [];
      if (!sList.some(m => m.ratingKey === movie.ratingKey)) {
        sList.push(movie);
      }
      movieSuffixBuckets.set(normSuffix, sList);
    }
  };

  for (const movie of plexMovies) {
    const movieLabel = movie.year ? `${movie.title} (${movie.year})` : movie.title;
    if (Array.isArray(movie.filePaths)) {
      for (const fp of movie.filePaths) {
        registerFilePath(fp, { kind: 'movie', label: movieLabel });
      }
    }
    addMovieKey(movie.title, movie);
    addMovieKey(movie.originalTitle, movie);
  }

  const findExactPlexFileMatch = (
    rawRelPath: string,
    allowKind?: 'tv' | 'movies'
  ): PlexFileMatchEntry | null => {
    const segs = normalizePathSegments(rawRelPath);
    if (segs.length === 0) return null;
    const matchesKind = (entry: PlexFileMatchEntry | undefined) => {
      if (!entry) return false;
      if (!allowKind) return true;
      return allowKind === 'tv' ? entry.kind === 'tv' : entry.kind === 'movie';
    };

    if (segs.length >= 3) {
      const hit = suffix3Map.get(segs.slice(-3).join('/'));
      if (matchesKind(hit)) return hit!;
    }
    if (segs.length >= 2) {
      const hit = suffix2Map.get(segs.slice(-2).join('/'));
      if (matchesKind(hit)) return hit!;
    }
    const base = normalizeSegment(segs[segs.length - 1]);
    if (isSpecificFileStem(base)) {
      const hit = basenameMap.get(base);
      if (matchesKind(hit)) return hit!;
      const loose = looseFileKey(base);
      if (loose.length >= 10) {
        const looseHit = looseBaseMap.get(loose);
        if (matchesKind(looseHit)) return looseHit!;
      }
    }
    return null;
  };

  const lookupTvBucket = (rawTitle: string) => {
    const norm = normalizeTitle(normalizeUnicodeColons(rawTitle));
    if (!norm) return undefined;
    return tvIndex.get(norm) || uniqueTvSuffixMap.get(norm);
  };

  const findTvEpisodeMatch = (rawName: string, folderHints: string[] = []): string | null => {
    if (!rawName) return null;
    const parsed = parseEpisodeInfo(rawName);
    if (!parsed) return null;

    let bucket = parsed.showTitle ? lookupTvBucket(parsed.showTitle) : undefined;
    if (!bucket) {
      for (const hint of folderHints) {
        if (!hint) continue;
        bucket = lookupTvBucket(hint);
        if (bucket) break;
      }
    }
    if (!bucket) return null;

    const allPresent = parsed.episodes.every(ep => bucket.keys.has(`${parsed.season}:${ep}`));
    if (!allPresent) return null;
    return formatEpisodeLabel(bucket.title, parsed.season, parsed.episodes);
  };

  const findMovieMatch = (rawName: string): string | null => {
    if (!rawName) return null;
    const parsed = parseMovieInfo(rawName);
    if (!parsed) return null;
    const norm = normalizeTitle(normalizeUnicodeColons(parsed.title));
    if (!norm) return null;

    const candidates = movieIndex.get(norm);
    if (candidates && candidates.length > 0) {
      const matched = candidates.find(m => {
        if (!parsed.year || !m.year) return true;
        return Math.abs(m.year - parsed.year) <= 1;
      });
      if (matched) return matched.year ? `${matched.title} (${matched.year})` : matched.title;
    }

    // Colon-suffix fallback only when the release year also matches
    if (parsed.year) {
      const suffixCandidates = movieSuffixBuckets.get(norm);
      if (suffixCandidates && suffixCandidates.length === 1) {
        const m = suffixCandidates[0];
        if (m.year && Math.abs(m.year - parsed.year) <= 1) {
          return `${m.title} (${m.year})`;
        }
      }
    }

    return null;
  };

  return torrents.map(torrent => {
    if (!torrent.complete) {
      return {
        torrent,
        status: 'downloading',
        mediaKind: 'unknown',
        matchedLabels: [],
        unmatchedFiles: [],
        matchedByFilePathCount: 0,
      };
    }

    const videoFiles = torrent.files.filter(
      f => VIDEO_EXT_RE.test(f.relativePath) && !IGNORE_VIDEO_RE.test(f.relativePath)
    );

    const matchedLabels = new Set<string>();
    const unmatchedFiles: string[] = [];
    let matchedByFilePathCount = 0;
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
        const dlTop = getTopFolderName(file.relativePath);

        let hit: string | null = null;
        let hitKind: 'tv' | 'movie' | null = null;
        let hitByFilePath = false;

        // A. Exact Plex media file-path match (hardlinks first, then download path)
        for (const hl of file.hardlinks) {
          const exact = findExactPlexFileMatch(hl.relativePath, hl.kind);
          if (exact) {
            hit = exact.label;
            hitKind = exact.kind;
            hitByFilePath = true;
            break;
          }
        }
        if (!hit) {
          const exactDl = findExactPlexFileMatch(file.relativePath);
          if (exactDl) {
            hit = exactDl.label;
            hitKind = exactDl.kind;
            hitByFilePath = true;
          }
        }

        // B. Fallback: title/episode parsing (hardlinks first, then download path, then torrent name)
        if (!hit) {
          const nameCandidates: Array<{
            name: string;
            folders: string[];
            kind?: 'tv' | 'movies';
          }> = [];

          for (const hl of file.hardlinks) {
            const hlFolder = getParentName(hl.relativePath);
            const hlTop = getTopFolderName(hl.relativePath);
            const folderHints = [hlFolder, hlTop].filter(Boolean);
            nameCandidates.push({
              name: getBaseName(hl.relativePath),
              folders: folderHints,
              kind: hl.kind,
            });
            if (hlFolder) {
              nameCandidates.push({ name: hlFolder, folders: [hlTop].filter(Boolean), kind: hl.kind });
            }
            if (hlTop && hlTop !== hlFolder) {
              nameCandidates.push({ name: hlTop, folders: [], kind: hl.kind });
            }
          }
          nameCandidates.push({
            name: baseName,
            folders: [dlParent, dlTop, torrent.name].filter(Boolean),
          });
          nameCandidates.push({ name: torrent.name, folders: [] });

          for (const cand of nameCandidates) {
            if (cand.kind !== 'movies') {
              const tvHit = findTvEpisodeMatch(cand.name, cand.folders);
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
        }

        if (hit && hitKind) {
          if (hitKind === 'tv') sawTv = true;
          else sawMovie = true;
          if (hitByFilePath) matchedByFilePathCount += 1;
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
      matchedByFilePathCount,
    };
  });
}
