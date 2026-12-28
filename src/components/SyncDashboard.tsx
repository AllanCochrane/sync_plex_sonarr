import React, { useState } from 'react';
import {
  Config,
  PlexEpisode,
  PlexShow,
  SonarrEpisode,
  SonarrQualityProfile,
  SonarrRootFolder,
  SyncMatch,
} from '../types';
import {
  getPlexEpisodes,
  getPlexLibraries,
  getSonarrEpisodes,
  getSonarrQualityProfiles,
  getSonarrRootFolders,
  getSonarrSeries,
  normalizeTitle,
  searchAllMissingEpisodes,
  searchSonarrSeries,
  unmonitorSonarrEpisodes,
} from '../lib/api';
import { MissingShowsPanel } from './MissingShowsPanel';
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  CheckSquare,
  Download,
  EyeOff,
  Loader2,
  Play,
  Search,
  Square,
} from 'lucide-react';

interface Props {
  config: Config;
}

export function SyncDashboard({ config }: Props) {
  const [loading, setLoading] = useState(false);
  const [status, setStatus] = useState<string>('');
  const [error, setError] = useState<string>('');
  const [feedback, setFeedback] = useState<string>('');
  const [hasAnalyzed, setHasAnalyzed] = useState(false);

  const [matches, setMatches] = useState<SyncMatch[]>([]);
  const [selectedEpisodes, setSelectedEpisodes] = useState<Set<number>>(new Set());
  const [syncing, setSyncing] = useState(false);
  const [synced, setSynced] = useState(false);
  const [unmonitoredCount, setUnmonitoredCount] = useState(0);

  const [searchingAll, setSearchingAll] = useState(false);
  const [searchingSeriesIds, setSearchingSeriesIds] = useState<Set<number>>(new Set());
  const [searchedSeriesIds, setSearchedSeriesIds] = useState<Set<number>>(new Set());
  const [confirmSearchAll, setConfirmSearchAll] = useState(false);

  const [missingShows, setMissingShows] = useState<PlexShow[]>([]);
  const [rootFolders, setRootFolders] = useState<SonarrRootFolder[]>([]);
  const [qualityProfiles, setQualityProfiles] = useState<SonarrQualityProfile[]>([]);

  const analyze = async () => {
    try {
      setLoading(true);
      setError('');
      setFeedback('');
      setMatches([]);
      setSelectedEpisodes(new Set());
      setSynced(false);
      setUnmonitoredCount(0);
      setSearchedSeriesIds(new Set());
      setConfirmSearchAll(false);
      setMissingShows([]);

      setStatus('Fetching Plex Libraries...');
      const libs = await getPlexLibraries(config);

      setStatus('Fetching Plex Episodes...');
      const allPlexEpisodes: PlexEpisode[] = [];
      for (const lib of libs) {
        const episodes = await getPlexEpisodes(config, lib.key);
        allPlexEpisodes.push(...episodes);
      }

      // Group plex episodes by normalized show title
      const plexShowMap = new Map<string, PlexEpisode[]>();
      for (const ep of allPlexEpisodes) {
        const normTitle = normalizeTitle(ep.grandparentTitle);
        if (!plexShowMap.has(normTitle)) {
          plexShowMap.set(normTitle, []);
        }
        plexShowMap.get(normTitle)!.push(ep);
      }

      setStatus('Fetching Sonarr Series...');
      const [sonarrSeries, folders, profiles] = await Promise.all([
        getSonarrSeries(config),
        getSonarrRootFolders(config).catch(() => [] as SonarrRootFolder[]),
        getSonarrQualityProfiles(config).catch(() => [] as SonarrQualityProfile[]),
      ]);
      setRootFolders(folders);
      setQualityProfiles(profiles);

      const newMatches: SyncMatch[] = [];
      const allMatchedIds = new Set<number>();
      const matchedPlexKeys = new Set<string>();

      for (let i = 0; i < sonarrSeries.length; i++) {
        const series = sonarrSeries[i];
        setStatus(`Analyzing series ${i + 1} of ${sonarrSeries.length}: ${series.title}`);

        const normTitle = normalizeTitle(series.title);
        const normClean = normalizeTitle(series.cleanTitle);

        let plexEps: PlexEpisode[] | undefined;
        let matchedKey = '';
        if (plexShowMap.has(normTitle)) {
          plexEps = plexShowMap.get(normTitle);
          matchedKey = normTitle;
        } else if (plexShowMap.has(normClean)) {
          plexEps = plexShowMap.get(normClean);
          matchedKey = normClean;
        }

        if (plexEps) {
          matchedPlexKeys.add(matchedKey);
          const sonarrEps = await getSonarrEpisodes(config, series.id);

          const matchedEps: { sonarr: SonarrEpisode; plex: PlexEpisode }[] = [];
          let totalMonitoredMissing = 0;

          sonarrEps.forEach(se => {
            if (!se.monitored || se.hasFile) return;
            totalMonitoredMissing += 1;
            const matchedPlex = plexEps!.find(
              pe => pe.parentIndex === se.seasonNumber && pe.index === se.episodeNumber
            );
            if (matchedPlex) {
              matchedEps.push({ sonarr: se, plex: matchedPlex });
            }
          });

          if (matchedEps.length > 0) {
            newMatches.push({
              series,
              episodes: matchedEps,
              plexShowTitle: matchedEps[0].plex.grandparentTitle,
              remainingMissingCount: Math.max(0, totalMonitoredMissing - matchedEps.length),
            });
            matchedEps.forEach(e => allMatchedIds.add(e.sonarr.id));
          }
        }
      }

      const notInSonarr: PlexShow[] = [];
      for (const [normKey, eps] of plexShowMap.entries()) {
        if (!normKey || matchedPlexKeys.has(normKey)) continue;
        notInSonarr.push({
          title: eps[0].grandparentTitle,
          normalizedTitle: normKey,
          episodeCount: eps.length,
        });
      }
      notInSonarr.sort((a, b) => a.title.localeCompare(b.title));

      setMatches(newMatches);
      setSelectedEpisodes(allMatchedIds);
      setMissingShows(notInSonarr);
      setHasAnalyzed(true);
      setStatus('');
    } catch (err: any) {
      console.error(err);
      setError(err.message || 'An error occurred during analysis.');
      setStatus('');
    } finally {
      setLoading(false);
    }
  };

  const sync = async () => {
    try {
      setSyncing(true);
      setError('');
      setFeedback('');

      const allEpisodeIds: number[] = Array.from(selectedEpisodes as Set<number>);
      if (allEpisodeIds.length === 0) return;

      setStatus(`Unmonitoring ${allEpisodeIds.length} episodes in Sonarr...`);
      await unmonitorSonarrEpisodes(config, allEpisodeIds);

      setUnmonitoredCount(allEpisodeIds.length);
      setSynced(true);
      setConfirmSearchAll(false);
      setStatus('');
    } catch (err: any) {
      console.error(err);
      setError(err.message || 'An error occurred during sync.');
      setStatus('');
    } finally {
      setSyncing(false);
    }
  };

  const handleSearchAllMissing = async (bypassWarning = false) => {
    if (!bypassWarning && matches.length > 0 && !synced) {
      setConfirmSearchAll(true);
      return;
    }

    try {
      setConfirmSearchAll(false);
      setSearchingAll(true);
      setError('');
      setFeedback('');
      await searchAllMissingEpisodes(config);
      setFeedback(
        'Triggered MissingEpisodeSearch in Sonarr. Check Sonarr Activity → Queue for download progress.'
      );
    } catch (err: any) {
      console.error(err);
      setError(err.message || 'Failed to trigger missing episode search in Sonarr.');
    } finally {
      setSearchingAll(false);
    }
  };

  const handleSearchSeries = async (seriesId: number, title: string) => {
    try {
      setError('');
      setFeedback('');
      setSearchingSeriesIds(prev => new Set(prev).add(seriesId));
      await searchSonarrSeries(config, seriesId);
      setSearchedSeriesIds(prev => new Set(prev).add(seriesId));
      setFeedback(`Triggered missing episode search in Sonarr for "${title}".`);
    } catch (err: any) {
      console.error(err);
      setError(err.message || `Failed to search Sonarr for "${title}".`);
    } finally {
      setSearchingSeriesIds(prev => {
        const next = new Set(prev);
        next.delete(seriesId);
        return next;
      });
    }
  };

  const toggleEpisode = (id: number) => {
    const next = new Set(selectedEpisodes);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setSelectedEpisodes(next);
  };

  const toggleSeries = (episodes: { sonarr: SonarrEpisode }[]) => {
    const next = new Set(selectedEpisodes);
    const allSelected = episodes.every(e => next.has(e.sonarr.id));

    if (allSelected) {
      episodes.forEach(e => next.delete(e.sonarr.id));
    } else {
      episodes.forEach(e => next.add(e.sonarr.id));
    }
    setSelectedEpisodes(next);
  };

  const toggleAll = () => {
    const allIds = matches.flatMap(m => m.episodes.map(e => e.sonarr.id));
    if (selectedEpisodes.size === allIds.length) {
      setSelectedEpisodes(new Set());
    } else {
      setSelectedEpisodes(new Set(allIds));
    }
  };

  const totalEpisodesToUnmonitor = matches.reduce((acc, m) => acc + m.episodes.length, 0);
  const allIds = matches.flatMap(m => m.episodes.map(e => e.sonarr.id));
  const isAllSelected = selectedEpisodes.size > 0 && selectedEpisodes.size === allIds.length;

  return (
    <div className="max-w-4xl mx-auto space-y-6">
      <div className="backdrop-blur-md bg-white/5 border border-white/10 rounded-3xl p-6 flex flex-col md:flex-row justify-between items-start md:items-center gap-4">
        <div>
          <h2 className="text-xl font-medium text-white">Sync Status</h2>
          <p className="text-slate-400 text-sm mt-1">
            Analyze your libraries to find episodes present in Plex but still monitored in Sonarr,
            or prompt Sonarr to download missing series and episodes.
          </p>
        </div>
        <div className="flex flex-wrap gap-2 shrink-0">
          <button
            onClick={() => handleSearchAllMissing(false)}
            disabled={loading || syncing || searchingAll}
            className="flex items-center gap-2 bg-white/10 hover:bg-white/20 disabled:opacity-50 text-white font-medium py-2 px-4 rounded-xl transition-colors whitespace-nowrap cursor-pointer text-sm"
          >
            {searchingAll ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <Download className="w-4 h-4" />
            )}
            {searchingAll ? 'Searching...' : 'Search All Missing'}
          </button>
          <button
            onClick={analyze}
            disabled={loading || syncing || searchingAll}
            className="flex items-center gap-2 bg-indigo-600 hover:bg-indigo-500 disabled:bg-indigo-600/50 text-white font-medium py-2 px-5 rounded-xl transition-colors whitespace-nowrap cursor-pointer text-sm"
          >
            {loading ? <Loader2 className="w-4 h-4 animate-spin" /> : <Play className="w-4 h-4" />}
            {loading ? 'Analyzing...' : 'Run Analysis'}
          </button>
        </div>
      </div>

      {confirmSearchAll && (
        <div className="bg-amber-500/10 border border-amber-500/20 rounded-2xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4 text-amber-200 text-sm">
          <div className="flex items-start gap-3">
            <AlertTriangle className="w-5 h-5 shrink-0 mt-0.5 text-amber-400" />
            <p>
              You still have {totalEpisodesToUnmonitor} episodes matched in Plex that haven&apos;t
              been unmonitored yet. Searching now may re-download them.
            </p>
          </div>
          <div className="flex gap-2 shrink-0">
            <button
              onClick={() => setConfirmSearchAll(false)}
              className="px-3 py-1.5 rounded-xl bg-white/10 hover:bg-white/20 text-white text-xs font-medium cursor-pointer"
            >
              Cancel
            </button>
            <button
              onClick={() => handleSearchAllMissing(true)}
              className="px-3 py-1.5 rounded-xl bg-amber-500/20 hover:bg-amber-500/30 border border-amber-400/30 text-amber-200 text-xs font-medium cursor-pointer"
            >
              Search Anyway
            </button>
          </div>
        </div>
      )}

      {status && (
        <div className="text-indigo-400 text-sm flex items-center gap-2 justify-center py-4">
          <Loader2 className="w-4 h-4 animate-spin" />
          {status}
        </div>
      )}

      {error && (
        <div className="bg-red-500/10 border border-red-500/20 rounded-2xl p-4 flex items-start gap-3 text-red-400 text-sm">
          <AlertCircle className="w-5 h-5 shrink-0 mt-0.5" />
          <p>{error}</p>
        </div>
      )}

      {feedback && (
        <div className="bg-emerald-500/10 border border-emerald-500/20 rounded-2xl p-4 flex items-start gap-3 text-emerald-300 text-sm">
          <CheckCircle2 className="w-5 h-5 shrink-0 mt-0.5 text-emerald-400" />
          <p>{feedback}</p>
        </div>
      )}

      {!loading && !error && matches.length > 0 && !synced && (
        <div className="backdrop-blur-md bg-white/5 border border-white/10 rounded-3xl overflow-hidden flex flex-col">
          <div className="p-6 border-b border-white/10 flex justify-between items-center bg-white/5 flex-wrap gap-4">
            <div>
              <h3 className="text-lg font-medium text-white">Action Required</h3>
              <p className="text-sm text-slate-400 mt-1">
                Found {totalEpisodesToUnmonitor} episodes across {matches.length} series that are in
                Plex but monitored in Sonarr.
              </p>
            </div>
            <div className="flex gap-3">
              <button
                onClick={toggleAll}
                className="flex items-center gap-2 bg-white/10 hover:bg-white/20 text-white font-medium py-2 px-4 rounded-xl transition-colors cursor-pointer text-sm"
              >
                {isAllSelected ? (
                  <CheckSquare className="w-4 h-4" />
                ) : (
                  <Square className="w-4 h-4" />
                )}
                {isAllSelected ? 'Deselect All' : 'Select All'}
              </button>
              <button
                onClick={sync}
                disabled={syncing || selectedEpisodes.size === 0}
                className="flex items-center gap-2 bg-indigo-600 hover:bg-indigo-500 disabled:bg-indigo-600/30 disabled:text-white/50 text-white font-medium py-2 px-6 rounded-xl transition-colors cursor-pointer text-sm"
              >
                {syncing ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <EyeOff className="w-4 h-4" />
                )}
                {syncing ? 'Syncing...' : `Unmonitor Selected (${selectedEpisodes.size})`}
              </button>
            </div>
          </div>

          <ul className="divide-y divide-white/5 max-h-[500px] overflow-y-auto">
            {matches.map(match => {
              const allSeriesSelected = match.episodes.every(e => selectedEpisodes.has(e.sonarr.id));
              const isSearchingSeries = searchingSeriesIds.has(match.series.id);
              const didSearchSeries = searchedSeriesIds.has(match.series.id);

              return (
                <li key={match.series.id} className="p-4 hover:bg-white/5 transition-colors">
                  <div className="flex justify-between items-center gap-3 mb-3 flex-wrap">
                    <div className="flex items-center gap-3">
                      <button
                        onClick={() => toggleSeries(match.episodes)}
                        className="text-indigo-400 hover:text-indigo-300 transition-colors cursor-pointer shrink-0"
                      >
                        {allSeriesSelected ? (
                          <CheckSquare className="w-5 h-5" />
                        ) : (
                          <Square className="w-5 h-5" />
                        )}
                      </button>
                      <div>
                        <span className="font-medium text-white text-lg block">
                          {match.series.title}
                        </span>
                        {match.plexShowTitle !== match.series.title && (
                          <span className="text-xs text-slate-400 block mt-0.5">
                            Matched as Plex Show:{' '}
                            <span className="text-indigo-300">{match.plexShowTitle}</span>
                          </span>
                        )}
                      </div>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <span className="text-xs bg-white/10 text-slate-300 px-2.5 py-1 rounded-full">
                        {match.episodes.length} matched
                      </span>
                      {match.remainingMissingCount > 0 && (
                        <button
                          onClick={() => handleSearchSeries(match.series.id, match.series.title)}
                          disabled={isSearchingSeries}
                          className="flex items-center gap-1.5 text-xs bg-white/10 hover:bg-white/20 disabled:opacity-50 text-white px-2.5 py-1 rounded-full transition-colors cursor-pointer"
                          title={`Search Sonarr for ${match.remainingMissingCount} other missing episodes`}
                        >
                          {isSearchingSeries ? (
                            <Loader2 className="w-3 h-3 animate-spin" />
                          ) : didSearchSeries ? (
                            <CheckCircle2 className="w-3 h-3 text-emerald-400" />
                          ) : (
                            <Search className="w-3 h-3" />
                          )}
                          {didSearchSeries
                            ? 'Searching'
                            : `Search ${match.remainingMissingCount} missing`}
                        </button>
                      )}
                    </div>
                  </div>
                  <div className="pl-11 text-sm text-slate-400 flex flex-col gap-2">
                    {match.episodes.map(e => {
                      const isSelected = selectedEpisodes.has(e.sonarr.id);
                      return (
                        <div key={e.sonarr.id} className="flex items-center gap-3">
                          <button
                            onClick={() => toggleEpisode(e.sonarr.id)}
                            className={`flex items-center gap-1.5 px-2 py-1 rounded text-xs border transition-colors cursor-pointer w-28 shrink-0 justify-start ${isSelected ? 'bg-indigo-500/20 border-indigo-500/30 text-indigo-200' : 'bg-white/5 border-white/5 text-slate-400 hover:bg-white/10'}`}
                          >
                            {isSelected ? (
                              <CheckSquare className="w-3 h-3 shrink-0" />
                            ) : (
                              <Square className="w-3 h-3 shrink-0" />
                            )}
                            S{e.sonarr.seasonNumber.toString().padStart(2, '0')}E
                            {e.sonarr.episodeNumber.toString().padStart(2, '0')}
                          </button>

                          <div className="flex items-center gap-2 text-xs bg-black/20 px-2 py-1 rounded flex-1 truncate">
                            <span className="bg-orange-500/20 text-orange-400 px-1.5 py-0.5 rounded text-[10px] font-medium shrink-0 uppercase tracking-wider">
                              Plex Match
                            </span>
                            <span className="truncate opacity-80">
                              {e.plex.grandparentTitle} - S
                              {e.plex.parentIndex.toString().padStart(2, '0')}E
                              {e.plex.index.toString().padStart(2, '0')}
                            </span>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      )}

      {!loading && !error && hasAnalyzed && matches.length === 0 && status === '' && (
        <div className="backdrop-blur-md bg-white/5 border border-white/10 rounded-3xl p-12 text-center">
          <CheckCircle2 className="w-12 h-12 text-emerald-400 mx-auto mb-4" />
          <h3 className="text-xl font-medium text-white mb-2">All Good!</h3>
          <p className="text-slate-400 max-w-md mx-auto mb-6">
            We couldn&apos;t find any monitored episodes in Sonarr that you already have in Plex.
          </p>
          <button
            onClick={() => handleSearchAllMissing(true)}
            disabled={searchingAll}
            className="inline-flex items-center gap-2 bg-indigo-600 hover:bg-indigo-500 disabled:bg-indigo-600/50 text-white font-medium py-2.5 px-6 rounded-xl transition-colors cursor-pointer text-sm"
          >
            {searchingAll ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <Download className="w-4 h-4" />
            )}
            {searchingAll ? 'Searching...' : 'Search Sonarr for Missing Episodes'}
          </button>
        </div>
      )}

      {synced && (
        <div className="backdrop-blur-md bg-emerald-500/10 border border-emerald-500/20 rounded-3xl p-12 text-center">
          <CheckCircle2 className="w-12 h-12 text-emerald-400 mx-auto mb-4" />
          <h3 className="text-xl font-medium text-emerald-400 mb-2">Sync Complete</h3>
          <p className="text-emerald-200/70 max-w-md mx-auto mb-6">
            Successfully unmonitored {unmonitoredCount} episodes in Sonarr to prevent future
            downloads.
          </p>
          <button
            onClick={() => handleSearchAllMissing(true)}
            disabled={searchingAll}
            className="inline-flex items-center gap-2 bg-emerald-600 hover:bg-emerald-500 disabled:bg-emerald-600/50 text-white font-medium py-2.5 px-6 rounded-xl transition-colors cursor-pointer text-sm"
          >
            {searchingAll ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <Download className="w-4 h-4" />
            )}
            {searchingAll ? 'Searching...' : 'Search Remaining Missing Episodes'}
          </button>
        </div>
      )}

      {!loading && hasAnalyzed && missingShows.length > 0 && (
        <MissingShowsPanel
          config={config}
          missingShows={missingShows}
          rootFolders={rootFolders}
          qualityProfiles={qualityProfiles}
          onError={setError}
          onShowAdded={(_normTitle, addedTitle) => {
            setFeedback(
              `Added "${addedTitle}" to Sonarr and started searching for missing episodes.`
            );
          }}
        />
      )}
    </div>
  );
}
