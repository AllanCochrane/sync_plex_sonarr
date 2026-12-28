import {
  Config,
  PlexEpisode,
  PlexLibrary,
  PlexMovie,
  SonarrEpisode,
  SonarrLookupSeries,
  SonarrQualityProfile,
  SonarrRootFolder,
  SonarrSeries,
} from '../types';

function cleanUrl(url: string) {
  return url.replace(/\/+$/, '');
}

export async function getPlexLibraries(config: Config): Promise<PlexLibrary[]> {
  const url = `${cleanUrl(config.plexUrl)}/library/sections`;
  const res = await fetch(url, {
    headers: {
      'X-Plex-Token': config.plexToken,
      'Accept': 'application/json',
    },
  });
  if (!res.ok) throw new Error('Failed to fetch Plex libraries');
  const data = await res.json();
  return data.MediaContainer.Directory.filter((d: any) => d.type === 'show').map((d: any) => ({
    key: d.key,
    title: d.title,
    type: d.type,
  }));
}

export async function getPlexMovieLibraries(config: Config): Promise<PlexLibrary[]> {
  const url = `${cleanUrl(config.plexUrl)}/library/sections`;
  const res = await fetch(url, {
    headers: {
      'X-Plex-Token': config.plexToken,
      'Accept': 'application/json',
    },
  });
  if (!res.ok) throw new Error('Failed to fetch Plex movie libraries');
  const data = await res.json();
  return (data.MediaContainer.Directory || [])
    .filter((d: any) => d.type === 'movie')
    .map((d: any) => ({
      key: d.key,
      title: d.title,
      type: d.type,
    }));
}

export async function getPlexMovies(config: Config, libraryKey: string): Promise<PlexMovie[]> {
  const url = `${cleanUrl(config.plexUrl)}/library/sections/${libraryKey}/all?type=1`;
  const res = await fetch(url, {
    headers: {
      'X-Plex-Token': config.plexToken,
      'Accept': 'application/json',
    },
  });
  if (!res.ok) throw new Error('Failed to fetch Plex movies for library ' + libraryKey);
  const data = await res.json();
  if (!data.MediaContainer.Metadata) return [];
  return data.MediaContainer.Metadata.map((d: any) => ({
    ratingKey: d.ratingKey,
    title: d.title,
    originalTitle: d.originalTitle || undefined,
    year: typeof d.year === 'number' ? d.year : undefined,
  }));
}

export async function getPlexEpisodes(config: Config, libraryKey: string): Promise<PlexEpisode[]> {
  const url = `${cleanUrl(config.plexUrl)}/library/sections/${libraryKey}/all?type=4`;
  const res = await fetch(url, {
    headers: {
      'X-Plex-Token': config.plexToken,
      'Accept': 'application/json',
    },
  });
  if (!res.ok) throw new Error('Failed to fetch Plex episodes for library ' + libraryKey);
  const data = await res.json();
  
  if (!data.MediaContainer.Metadata) return [];
  
  return data.MediaContainer.Metadata.map((d: any) => ({
    ratingKey: d.ratingKey,
    grandparentTitle: d.grandparentTitle,
    parentIndex: d.parentIndex,
    index: d.index,
  }));
}

export async function getSonarrSeries(config: Config): Promise<SonarrSeries[]> {
  const url = `${cleanUrl(config.sonarrUrl)}/api/v3/series`;
  const res = await fetch(url, {
    headers: {
      'X-Api-Key': config.sonarrApiKey,
      'Accept': 'application/json',
    },
  });
  if (!res.ok) throw new Error('Failed to fetch Sonarr series');
  const data = await res.json();
  return data.map((d: any) => {
    const episodeCount = d.statistics?.episodeCount ?? 0;
    const episodeFileCount = d.statistics?.episodeFileCount ?? 0;
    return {
      id: d.id,
      title: d.title,
      cleanTitle: d.cleanTitle,
      year: d.year,
      tvdbId: d.tvdbId,
      monitored: d.monitored,
      missingEpisodeCount: Math.max(0, episodeCount - episodeFileCount),
    };
  });
}

export async function getSonarrEpisodes(config: Config, seriesId: number): Promise<SonarrEpisode[]> {
  const url = `${cleanUrl(config.sonarrUrl)}/api/v3/episode?seriesId=${seriesId}`;
  const res = await fetch(url, {
    headers: {
      'X-Api-Key': config.sonarrApiKey,
      'Accept': 'application/json',
    },
  });
  if (!res.ok) throw new Error('Failed to fetch Sonarr episodes for series ' + seriesId);
  const data = await res.json();
  return data.map((d: any) => ({
    id: d.id,
    seriesId: d.seriesId,
    seasonNumber: d.seasonNumber,
    episodeNumber: d.episodeNumber,
    monitored: d.monitored,
    hasFile: d.hasFile,
  }));
}

export async function unmonitorSonarrEpisodes(config: Config, episodeIds: number[]): Promise<void> {
  const url = `${cleanUrl(config.sonarrUrl)}/api/v3/episode/monitor`;
  const res = await fetch(url, {
    method: 'PUT',
    headers: {
      'X-Api-Key': config.sonarrApiKey,
      'Accept': 'application/json',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      episodeIds,
      monitored: false,
    }),
  });
  if (!res.ok) throw new Error('Failed to update Sonarr episodes');
}

async function runSonarrCommand(config: Config, payload: Record<string, unknown>): Promise<void> {
  const url = `${cleanUrl(config.sonarrUrl)}/api/v3/command`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'X-Api-Key': config.sonarrApiKey,
      'Accept': 'application/json',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    throw new Error(`Failed to trigger Sonarr command (${String(payload.name)})`);
  }
}

export async function searchAllMissingEpisodes(config: Config): Promise<void> {
  await runSonarrCommand(config, { name: 'MissingEpisodeSearch' });
}

export async function searchSonarrSeries(config: Config, seriesId: number): Promise<void> {
  await runSonarrCommand(config, { name: 'SeriesSearch', seriesId });
}

export async function getSonarrRootFolders(config: Config): Promise<SonarrRootFolder[]> {
  const url = `${cleanUrl(config.sonarrUrl)}/api/v3/rootfolder`;
  const res = await fetch(url, {
    headers: {
      'X-Api-Key': config.sonarrApiKey,
      'Accept': 'application/json',
    },
  });
  if (!res.ok) throw new Error('Failed to fetch Sonarr root folders');
  const data = await res.json();
  return data.map((d: any) => ({
    id: d.id,
    path: d.path,
    freeSpace: d.freeSpace,
  }));
}

export async function getSonarrQualityProfiles(config: Config): Promise<SonarrQualityProfile[]> {
  const url = `${cleanUrl(config.sonarrUrl)}/api/v3/qualityprofile`;
  const res = await fetch(url, {
    headers: {
      'X-Api-Key': config.sonarrApiKey,
      'Accept': 'application/json',
    },
  });
  if (!res.ok) throw new Error('Failed to fetch Sonarr quality profiles');
  const data = await res.json();
  return data.map((d: any) => ({
    id: d.id,
    name: d.name,
  }));
}

export async function lookupSonarrSeries(config: Config, term: string): Promise<SonarrLookupSeries[]> {
  const url = `${cleanUrl(config.sonarrUrl)}/api/v3/series/lookup?term=${encodeURIComponent(term)}`;
  const res = await fetch(url, {
    headers: {
      'X-Api-Key': config.sonarrApiKey,
      'Accept': 'application/json',
    },
  });
  if (!res.ok) throw new Error(`Failed to look up "${term}" in Sonarr`);
  const data = await res.json();
  return data.map((d: any) => ({
    title: d.title,
    sortTitle: d.sortTitle,
    year: d.year,
    tvdbId: d.tvdbId,
    titleSlug: d.titleSlug,
    overview: d.overview,
    images: d.images,
    seasons: d.seasons,
    seriesType: d.seriesType,
    runtime: d.runtime,
  }));
}

export async function addSonarrSeries(
  config: Config,
  series: SonarrLookupSeries,
  rootFolderPath: string,
  qualityProfileId: number,
  searchForMissingEpisodes = true
): Promise<SonarrSeries> {
  const url = `${cleanUrl(config.sonarrUrl)}/api/v3/series`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'X-Api-Key': config.sonarrApiKey,
      'Accept': 'application/json',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      title: series.title,
      titleSlug: series.titleSlug,
      tvdbId: series.tvdbId,
      year: series.year,
      images: series.images ?? [],
      seasons: series.seasons ?? [],
      seriesType: series.seriesType ?? 'standard',
      runtime: series.runtime ?? 0,
      qualityProfileId,
      rootFolderPath,
      monitored: true,
      seasonFolder: true,
      addOptions: {
        monitor: 'all',
        searchForMissingEpisodes,
      },
    }),
  });
  if (!res.ok) {
    let detail = '';
    try {
      const errData = await res.json();
      if (Array.isArray(errData) && errData[0]?.errorMessage) {
        detail = `: ${errData[0].errorMessage}`;
      } else if (errData?.message) {
        detail = `: ${errData.message}`;
      }
    } catch {
      // ignore json parse failure
    }
    throw new Error(`Failed to add "${series.title}" to Sonarr${detail}`);
  }
  const d = await res.json();
  return {
    id: d.id,
    title: d.title,
    cleanTitle: d.cleanTitle,
    year: d.year,
    tvdbId: d.tvdbId,
    monitored: d.monitored,
  };
}

export function normalizeTitle(title: string): string {
  if (!title) return '';
  let t = title.toLowerCase();
  t = t.replace(/\(\d{4}\)/g, ''); // remove (YYYY)
  return t.replace(/[^a-z0-9]/g, '');
}
