export interface Config {
  plexUrl: string;
  plexToken: string;
  sonarrUrl: string;
  sonarrApiKey: string;
}

export interface PlexLibrary {
  key: string;
  title: string;
  type: string;
}

export interface PlexEpisode {
  ratingKey: string;
  grandparentTitle: string; // Show title
  parentIndex: number; // Season
  index: number; // Episode
  filePaths?: string[]; // Exact media file paths reported by Plex
}

export interface PlexShow {
  title: string;
  normalizedTitle: string;
  episodeCount: number;
}

export interface SonarrSeries {
  id: number;
  title: string;
  cleanTitle: string;
  year: number;
  tvdbId?: number;
  monitored?: boolean;
  missingEpisodeCount?: number;
}

export interface SonarrRootFolder {
  id: number;
  path: string;
  freeSpace?: number;
}

export interface SonarrQualityProfile {
  id: number;
  name: string;
}

export interface SonarrLookupSeries {
  title: string;
  sortTitle?: string;
  year: number;
  tvdbId: number;
  titleSlug: string;
  overview?: string;
  images?: { coverType: string; remoteUrl?: string; url?: string }[];
  seasons?: { seasonNumber: number; monitored: boolean }[];
  seriesType?: string;
  runtime?: number;
}

export interface SonarrEpisode {
  id: number;
  seriesId: number;
  seasonNumber: number;
  episodeNumber: number;
  monitored: boolean;
  hasFile: boolean;
}

export interface EpisodeMatch {
  sonarr: SonarrEpisode;
  plex: PlexEpisode;
}

export interface SyncMatch {
  series: SonarrSeries;
  episodes: EpisodeMatch[]; // Pairs of Sonarr and Plex episodes that matched
  plexShowTitle: string; // The matched series title from Plex
  remainingMissingCount: number; // Monitored episodes missing in Sonarr that were NOT matched in Plex
}

export interface PlexMovie {
  ratingKey: string;
  title: string;
  originalTitle?: string;
  year?: number;
  filePaths?: string[]; // Exact media file paths reported by Plex
}

export interface CleanupConfigStatus {
  authMode: 'env' | 'claimed' | 'unconfigured';
  fsMode: 'local' | 'ssh';
  sshConfigured: boolean;
  rutorrentConfigured: boolean;
  directories: {
    downloads: { exists: boolean };
    tv: { exists: boolean };
    movies: { exists: boolean };
  };
}

export interface HardlinkTarget {
  kind: 'tv' | 'movies';
  path: string;
  relativePath: string;
}

export interface ScannedTorrentFile {
  relativePath: string;
  sizeBytes: number;
  existsOnDisk: boolean;
  downloadPath: string | null;
  inodeKey: string | null;
  nlink: number;
  hardlinks: HardlinkTarget[];
}

export interface ScannedTorrent {
  hash: string;
  name: string;
  label: string;
  complete: boolean;
  isMultiFile: boolean;
  sizeBytes: number;
  ratio: number;
  files: ScannedTorrentFile[];
  totalHardlinksFound: number;
  hasExternalHardlinks: boolean;
  missingOnDiskCount: number;
}

export interface CleanupScanResponse {
  scannedAt: string;
  fsMode: 'local' | 'ssh';
  diskAvailable: boolean;
  torrents: ScannedTorrent[];
}

export interface CleanupRemovalResult {
  hash: string;
  name?: string;
  ok: boolean;
  error?: string;
  torrentRemoved?: boolean;
  deletedDownloadFiles?: number;
  remainingDownloadFiles?: number;
  verifiedDownloadsGone?: boolean;
  deletedHardlinkFiles?: number;
  remainingHardlinkFiles?: number;
  verifiedHardlinksGone?: boolean;
}

export interface CleanupSettings {
  fsMode: 'local' | 'ssh';
  rutorrentUrl: string;
  rutorrentUser: string;
  hasPassword: boolean;
  downloadsDir: string;
  tvDir: string;
  moviesDir: string;
  sshHost: string;
  sshPort: number;
  sshUser: string;
  hasSshPassword: boolean;
  hasSshPrivateKey: boolean;
  hasSshPassphrase: boolean;
  sshHostFingerprint: string;
  source: 'runtime' | 'env';
}

export interface DirectoryTestResult {
  path: string;
  resolvedPath: string;
  exists: boolean;
  readable: boolean;
  writable: boolean;
  error?: string;
}

export interface CleanupTestResponse {
  fsMode: 'local' | 'ssh';
  rutorrent: {
    ok: boolean;
    torrentCount?: number;
    error?: string;
  };
  ssh?: {
    ok: boolean;
    hostFingerprint?: string;
    error?: string;
  };
  directories: {
    downloads: DirectoryTestResult;
    tv: DirectoryTestResult;
    movies: DirectoryTestResult;
  };
}
