import React, { useState } from 'react';
import {
  Config,
  PlexShow,
  SonarrLookupSeries,
  SonarrQualityProfile,
  SonarrRootFolder,
} from '../types';
import { addSonarrSeries, lookupSonarrSeries } from '../lib/api';
import { CheckCircle2, Download, Loader2, Search, X } from 'lucide-react';

interface Props {
  config: Config;
  missingShows: PlexShow[];
  rootFolders: SonarrRootFolder[];
  qualityProfiles: SonarrQualityProfile[];
  onError: (msg: string) => void;
  onShowAdded: (plexNormTitle: string, addedTitle: string) => void;
}

export function MissingShowsPanel({
  config,
  missingShows,
  rootFolders,
  qualityProfiles,
  onError,
  onShowAdded,
}: Props) {
  const [selectedRootFolder, setSelectedRootFolder] = useState<string>(rootFolders[0]?.path ?? '');
  const [selectedQualityProfileId, setSelectedQualityProfileId] = useState<number>(
    qualityProfiles[0]?.id ?? 0
  );
  const [lookupLoadingKey, setLookupLoadingKey] = useState<string | null>(null);
  const [addingKey, setAddingKey] = useState<string | null>(null);
  const [activeShowKey, setActiveShowKey] = useState<string | null>(null);
  const [lookupResults, setLookupResults] = useState<SonarrLookupSeries[]>([]);
  const [addedTitles, setAddedTitles] = useState<Record<string, string>>({});

  // Keep selections valid when options load after mount
  const effectiveRootFolder = selectedRootFolder || rootFolders[0]?.path || '';
  const effectiveQualityProfileId = selectedQualityProfileId || qualityProfiles[0]?.id || 0;

  if (missingShows.length === 0) return null;

  const handleLookup = async (show: PlexShow) => {
    try {
      onError('');
      setLookupLoadingKey(show.normalizedTitle);
      setActiveShowKey(show.normalizedTitle);
      setLookupResults([]);

      const results = await lookupSonarrSeries(config, show.title);
      setLookupResults(results.slice(0, 5));
      if (results.length === 0) {
        onError(`No Sonarr lookup results found for "${show.title}".`);
        setActiveShowKey(null);
      }
    } catch (err: any) {
      onError(err.message || `Failed to look up "${show.title}" in Sonarr.`);
      setActiveShowKey(null);
    } finally {
      setLookupLoadingKey(null);
    }
  };

  const handleAdd = async (show: PlexShow, candidate: SonarrLookupSeries) => {
    if (!effectiveRootFolder || !effectiveQualityProfileId) {
      onError('Select a Sonarr root folder and quality profile before adding a series.');
      return;
    }

    try {
      onError('');
      setAddingKey(`${show.normalizedTitle}:${candidate.tvdbId}`);
      await addSonarrSeries(
        config,
        candidate,
        effectiveRootFolder,
        effectiveQualityProfileId,
        true
      );
      setAddedTitles(prev => ({ ...prev, [show.normalizedTitle]: candidate.title }));
      setActiveShowKey(null);
      setLookupResults([]);
      onShowAdded(show.normalizedTitle, candidate.title);
    } catch (err: any) {
      onError(err.message || `Failed to add "${candidate.title}" to Sonarr.`);
    } finally {
      setAddingKey(null);
    }
  };

  return (
    <div className="backdrop-blur-md bg-white/5 border border-white/10 rounded-3xl overflow-hidden">
      <div className="p-6 border-b border-white/10 bg-white/5 flex flex-col gap-4">
        <div>
          <h3 className="text-lg font-medium text-white">Plex Shows Not in Sonarr</h3>
          <p className="text-sm text-slate-400 mt-1">
            Found {missingShows.length} {missingShows.length === 1 ? 'show' : 'shows'} in Plex
            that {missingShows.length === 1 ? 'is' : 'are'} missing from Sonarr. Add them to
            search and download missing episodes.
          </p>
        </div>

        {(rootFolders.length > 0 || qualityProfiles.length > 0) && (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <label className="block">
              <span className="text-xs text-slate-400 block mb-1">Root Folder</span>
              <select
                value={effectiveRootFolder}
                onChange={e => setSelectedRootFolder(e.target.value)}
                className="w-full px-3 py-2 bg-[#141722] border border-white/10 rounded-xl text-sm text-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
              >
                {rootFolders.map(folder => (
                  <option key={folder.id} value={folder.path}>
                    {folder.path}
                  </option>
                ))}
              </select>
            </label>

            <label className="block">
              <span className="text-xs text-slate-400 block mb-1">Quality Profile</span>
              <select
                value={effectiveQualityProfileId}
                onChange={e => setSelectedQualityProfileId(Number(e.target.value))}
                className="w-full px-3 py-2 bg-[#141722] border border-white/10 rounded-xl text-sm text-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
              >
                {qualityProfiles.map(profile => (
                  <option key={profile.id} value={profile.id}>
                    {profile.name}
                  </option>
                ))}
              </select>
            </label>
          </div>
        )}
      </div>

      <ul className="divide-y divide-white/5 max-h-[420px] overflow-y-auto">
        {missingShows.map(show => {
          const isAdded = Boolean(addedTitles[show.normalizedTitle]);
          const isLookingUp = lookupLoadingKey === show.normalizedTitle;
          const isExpanded = activeShowKey === show.normalizedTitle;

          return (
            <li key={show.normalizedTitle} className="p-4 hover:bg-white/5 transition-colors">
              <div className="flex items-center justify-between gap-4">
                <div className="min-w-0">
                  <span className="font-medium text-white block truncate">{show.title}</span>
                  <span className="text-xs text-slate-400">
                    {show.episodeCount} {show.episodeCount === 1 ? 'episode' : 'episodes'} in Plex
                  </span>
                </div>

                {isAdded ? (
                  <span className="flex items-center gap-1.5 text-xs text-emerald-400 bg-emerald-500/10 border border-emerald-500/20 px-3 py-1.5 rounded-xl shrink-0">
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    Added & Searching
                  </span>
                ) : (
                  <button
                    onClick={() => (isExpanded ? setActiveShowKey(null) : handleLookup(show))}
                    disabled={isLookingUp || addingKey !== null}
                    className="flex items-center gap-1.5 bg-white/10 hover:bg-white/20 disabled:opacity-50 text-white text-xs font-medium py-2 px-3 rounded-xl transition-colors cursor-pointer shrink-0"
                  >
                    {isLookingUp ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : isExpanded ? (
                      <X className="w-3.5 h-3.5" />
                    ) : (
                      <Search className="w-3.5 h-3.5" />
                    )}
                    {isLookingUp ? 'Searching...' : isExpanded ? 'Cancel' : 'Find & Add'}
                  </button>
                )}
              </div>

              {isExpanded && lookupResults.length > 0 && (
                <div className="mt-3 space-y-2 pl-2 border-l border-indigo-500/30">
                  {lookupResults.map(candidate => {
                    const isAddingThis = addingKey === `${show.normalizedTitle}:${candidate.tvdbId}`;
                    return (
                      <div
                        key={candidate.tvdbId}
                        className="flex items-center justify-between gap-3 bg-black/25 rounded-xl p-3"
                      >
                        <div className="min-w-0">
                          <div className="text-sm text-white font-medium truncate">
                            {candidate.title}
                            {candidate.year ? (
                              <span className="text-slate-400 font-normal ml-1.5">
                                ({candidate.year})
                              </span>
                            ) : null}
                          </div>
                          {candidate.overview && (
                            <p className="text-xs text-slate-400 line-clamp-2 mt-0.5">
                              {candidate.overview}
                            </p>
                          )}
                        </div>
                        <button
                          onClick={() => handleAdd(show, candidate)}
                          disabled={addingKey !== null}
                          className="flex items-center gap-1.5 bg-indigo-600 hover:bg-indigo-500 disabled:bg-indigo-600/40 text-white text-xs font-medium py-1.5 px-3 rounded-lg transition-colors cursor-pointer shrink-0"
                        >
                          {isAddingThis ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          ) : (
                            <Download className="w-3.5 h-3.5" />
                          )}
                          {isAddingThis ? 'Adding...' : 'Add & Search'}
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
