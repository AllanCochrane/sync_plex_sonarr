import React, { useCallback, useEffect, useState } from 'react';
import {
  CleanupConfigStatus,
  CleanupRemovalResult,
  CleanupScanResponse,
  Config,
  PlexEpisode,
  PlexMovie,
} from '../types';
import {
  getPlexEpisodes,
  getPlexLibraries,
  getPlexMovieLibraries,
  getPlexMovies,
} from '../lib/api';
import {
  evaluateTorrentsAgainstPlex,
  formatBytes,
  TorrentMatchEvaluation,
} from '../lib/cleanupMatcher';
import { CleanupSetupForm } from './CleanupSetupForm';
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  CheckSquare,
  ChevronDown,
  ChevronRight,
  FolderOpen,
  HardDrive,
  Link2,
  Loader2,
  Lock,
  LogOut,
  RefreshCw,
  Search,
  Settings,
  Square,
  Trash2,
} from 'lucide-react';

interface Props {
  config: Config;
}

type StatusFilter = 'ready' | 'all' | 'waiting' | 'partial' | 'downloading';

export function TorrentCleanup({ config }: Props) {
  const [configStatus, setConfigStatus] = useState<CleanupConfigStatus | null>(null);
  const [statusLoading, setStatusLoading] = useState(true);
  // Session token stays strictly in React memory (never localStorage/sessionStorage)
  const [authToken, setAuthToken] = useState<string | null>(null);
  const [passcode, setPasscode] = useState('');
  const [authSubmitting, setAuthSubmitting] = useState(false);

  const [scanning, setScanning] = useState(false);
  const [scanStatus, setScanStatus] = useState('');
  const [error, setError] = useState('');
  const [feedback, setFeedback] = useState('');

  const [evaluations, setEvaluations] = useState<TorrentMatchEvaluation[]>([]);
  const [hasScanned, setHasScanned] = useState(false);
  const [diskAvailable, setDiskAvailable] = useState(false);
  const [plexCounts, setPlexCounts] = useState<{ episodes: number; movies: number } | null>(null);
  const [plexWarning, setPlexWarning] = useState('');
  const [filter, setFilter] = useState<StatusFilter>('ready');
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedHashes, setSelectedHashes] = useState<Set<string>>(new Set());
  const [expandedHashes, setExpandedHashes] = useState<Set<string>>(new Set());

  const [deleteDownloads, setDeleteDownloads] = useState(true);
  const [deleteHardlinks, setDeleteHardlinks] = useState(true);
  const [confirmingRemove, setConfirmingRemove] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [removalResults, setRemovalResults] = useState<CleanupRemovalResult[]>([]);
  const [showSetup, setShowSetup] = useState(false);

  const loadConfigStatus = useCallback(async () => {
    try {
      setStatusLoading(true);
      const res = await fetch('/api/cleanup/config-status');
      if (!res.ok) throw new Error('Unable to check cleanup backend status.');
      const data: CleanupConfigStatus = await res.json();
      setConfigStatus(data);
    } catch (err: any) {
      setError(err.message || 'Failed to contact server cleanup API.');
    } finally {
      setStatusLoading(false);
    }
  }, []);

  useEffect(() => {
    loadConfigStatus();
  }, [loadConfigStatus]);

  const handleAuthSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!configStatus) return;

    const endpoint = configStatus.authMode === 'unconfigured' ? '/api/auth/setup' : '/api/auth/login';
    try {
      setAuthSubmitting(true);
      setError('');
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ passcode }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Authentication failed.');
      setAuthToken(data.token);
      setPasscode('');
      await loadConfigStatus();
    } catch (err: any) {
      setError(err.message || 'Authentication failed.');
    } finally {
      setAuthSubmitting(false);
    }
  };

  const handleUnauthorized = useCallback((msg: string) => {
    setAuthToken(null);
    setShowSetup(false);
    setError(msg);
  }, []);

  const handleLogout = async () => {
    if (authToken) {
      await fetch('/api/auth/logout', {
        method: 'POST',
        headers: { Authorization: `Bearer ${authToken}` },
      }).catch(() => {});
    }
    setAuthToken(null);
    setEvaluations([]);
    setSelectedHashes(new Set());
    setHasScanned(false);
    setPlexCounts(null);
    setPlexWarning('');
    setSearchQuery('');
  };

  const runScan = async () => {
    if (!authToken) return;
    try {
      setScanning(true);
      setScanStatus('');
      setError('');
      setFeedback('');
      setPlexWarning('');
      setRemovalResults([]);
      setConfirmingRemove(false);
      setSelectedHashes(new Set());

      setScanStatus('Fetching Plex TV and Movie libraries...');
      const warnings: string[] = [];
      const [tvLibs, movieLibs] = await Promise.all([
        getPlexLibraries(config),
        getPlexMovieLibraries(config).catch(err => {
          warnings.push(`Could not load Plex movie libraries: ${err?.message || 'unknown error'}`);
          return [];
        }),
      ]);

      const allEpisodes: PlexEpisode[] = [];
      for (const lib of tvLibs) {
        try {
          const eps = await getPlexEpisodes(config, lib.key);
          allEpisodes.push(...eps);
        } catch (err: any) {
          warnings.push(`TV library "${lib.title}" failed: ${err?.message || 'unknown error'}`);
        }
      }

      const allMovies: PlexMovie[] = [];
      for (const lib of movieLibs) {
        try {
          const movies = await getPlexMovies(config, lib.key);
          allMovies.push(...movies);
        } catch (err: any) {
          warnings.push(`Movie library "${lib.title}" failed: ${err?.message || 'unknown error'}`);
        }
      }

      setPlexCounts({ episodes: allEpisodes.length, movies: allMovies.length });
      setPlexWarning(warnings.join(' · '));

      setScanStatus('Scanning ruTorrent and physical disk hardlinks...');
      const res = await fetch('/api/cleanup/scan', {
        headers: { Authorization: `Bearer ${authToken}` },
      });
      const data = await res.json();
      if (res.status === 401) {
        setAuthToken(null);
        throw new Error(data.error || 'Session expired. Please sign in again.');
      }
      if (!res.ok) {
        throw new Error(data.error || 'Failed to scan ruTorrent and disk.');
      }

      const scan = data as CleanupScanResponse;
      const evaluated = evaluateTorrentsAgainstPlex(scan.torrents, allEpisodes, allMovies);

      setDiskAvailable(scan.diskAvailable);
      setEvaluations(evaluated);
      setHasScanned(true);
      setFilter('ready');

      // Pre-select completed torrents confirmed present in Plex
      const readyHashes = new Set(
        evaluated.filter(item => item.status === 'ready').map(item => item.torrent.hash)
      );
      setSelectedHashes(readyHashes);
      setScanStatus('');
    } catch (err: any) {
      setError(err.message || 'An error occurred while scanning.');
      setScanStatus('');
    } finally {
      setScanning(false);
    }
  };

  const executeRemoval = async () => {
    if (!authToken || selectedHashes.size === 0) return;
    try {
      setRemoving(true);
      setError('');
      setFeedback('');

      const payload = {
        confirmDelete: true,
        torrents: Array.from(selectedHashes).map(hash => ({
          hash,
          deleteDownloads,
          deleteHardlinks,
        })),
      };

      const res = await fetch('/api/cleanup/remove', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${authToken}`,
        },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (res.status === 401) {
        setAuthToken(null);
        throw new Error(data.error || 'Session expired. Please sign in again.');
      }
      if (!res.ok) {
        throw new Error(data.error || 'Cleanup removal failed.');
      }

      const results = (data.results || []) as CleanupRemovalResult[];
      setRemovalResults(results);

      const removedSet = new Set(results.filter(r => r.ok).map(r => r.hash));
      setEvaluations(prev => prev.filter(ev => !removedSet.has(ev.torrent.hash)));
      setSelectedHashes(prev => {
        const next = new Set(prev);
        removedSet.forEach(h => next.delete(h));
        return next;
      });
      setConfirmingRemove(false);

      const okCount = removedSet.size;
      const verifiedCount = results.filter(
        r => r.ok && r.verifiedDownloadsGone !== false && r.verifiedHardlinksGone !== false
      ).length;
      const linkFiles = results.reduce((sum, r) => sum + (r.deletedHardlinkFiles || 0), 0);
      setFeedback(
        `Removed ${okCount} ${okCount === 1 ? 'torrent' : 'torrents'} from ruTorrent (verified gone on disk: ${verifiedCount}/${okCount}; ${linkFiles} hardlinked ${linkFiles === 1 ? 'copy' : 'copies'} removed from ~/TV & ~/Movies).`
      );
    } catch (err: any) {
      setError(err.message || 'Cleanup failed.');
    } finally {
      setRemoving(false);
    }
  };

  const toggleSelect = (hash: string) => {
    setSelectedHashes(prev => {
      const next = new Set(prev);
      if (next.has(hash)) next.delete(hash);
      else next.add(hash);
      return next;
    });
  };

  const toggleExpand = (hash: string) => {
    setExpandedHashes(prev => {
      const next = new Set(prev);
      if (next.has(hash)) next.delete(hash);
      else next.add(hash);
      return next;
    });
  };

  const readyItems = evaluations.filter(e => e.status === 'ready');
  const partialItems = evaluations.filter(e => e.status === 'partial');
  const waitingItems = evaluations.filter(e => e.status === 'waiting');
  const downloadingItems = evaluations.filter(e => e.status === 'downloading');

  const normalizedSearch = searchQuery.trim().toLowerCase();
  const visibleItems = evaluations.filter(e => {
    if (filter !== 'all' && e.status !== filter) return false;
    if (!normalizedSearch) return true;
    if (e.torrent.name.toLowerCase().includes(normalizedSearch)) return true;
    if (e.matchedLabels.some(l => l.toLowerCase().includes(normalizedSearch))) return true;
    if (e.unmatchedFiles.some(f => f.toLowerCase().includes(normalizedSearch))) return true;
    return e.torrent.files.some(
      f =>
        f.relativePath.toLowerCase().includes(normalizedSearch) ||
        f.hardlinks.some(hl => hl.relativePath.toLowerCase().includes(normalizedSearch))
    );
  });
  const selectedSizeBytes = evaluations
    .filter(e => selectedHashes.has(e.torrent.hash))
    .reduce((sum, e) => sum + e.torrent.sizeBytes, 0);
  const readySizeBytes = readyItems.reduce((sum, e) => sum + e.torrent.sizeBytes, 0);

  const toggleVisibleAll = () => {
    const visibleHashes = visibleItems.map(i => i.torrent.hash);
    const allSelected = visibleHashes.length > 0 && visibleHashes.every(h => selectedHashes.has(h));
    setSelectedHashes(prev => {
      const next = new Set(prev);
      if (allSelected) visibleHashes.forEach(h => next.delete(h));
      else visibleHashes.forEach(h => next.add(h));
      return next;
    });
  };

  const allVisibleSelected =
    visibleItems.length > 0 && visibleItems.every(i => selectedHashes.has(i.torrent.hash));

  if (statusLoading) {
    return (
      <div className="max-w-4xl mx-auto backdrop-blur-md bg-white/5 border border-white/10 rounded-3xl p-12 flex items-center justify-center gap-3 text-slate-400">
        <Loader2 className="w-5 h-5 animate-spin text-indigo-400" />
        Checking torrent server connection...
      </div>
    );
  }

  return (
    <div className="max-w-4xl mx-auto space-y-6">
      {/* Environment & Disk Readiness Summary */}
      <div className="backdrop-blur-md bg-white/5 border border-white/10 rounded-3xl p-6 space-y-4">
        <div className="flex flex-col md:flex-row justify-between items-start md:items-center gap-4">
          <div>
            <h2 className="text-xl font-medium text-white">Torrent &amp; Disk Cleanup</h2>
            <p className="text-slate-400 text-sm mt-1">
              Matches ruTorrent downloads and their hardlinks in <code className="text-slate-300">~/TV</code> &amp;{' '}
              <code className="text-slate-300">~/Movies</code> against Plex so you can safely remove both after rsync finishes.
            </p>
          </div>
          {authToken && (
            <div className="flex items-center gap-2 shrink-0 flex-wrap">
              <button
                onClick={() => setShowSetup(prev => !prev)}
                className={`flex items-center gap-2 font-medium py-2 px-4 rounded-xl transition-colors cursor-pointer text-sm ${
                  showSetup
                    ? 'bg-white/20 text-white'
                    : 'bg-white/10 hover:bg-white/20 text-slate-200'
                }`}
              >
                <Settings className="w-4 h-4" />
                Setup &amp; Test
              </button>
              <button
                onClick={() => {
                  setShowSetup(false);
                  runScan();
                }}
                disabled={scanning || removing}
                className="flex items-center gap-2 bg-indigo-600 hover:bg-indigo-500 disabled:bg-indigo-600/50 text-white font-medium py-2 px-5 rounded-xl transition-colors cursor-pointer text-sm"
              >
                {scanning ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <RefreshCw className="w-4 h-4" />
                )}
                {scanning ? 'Scanning...' : 'Scan ruTorrent & Disk'}
              </button>
              <button
                onClick={handleLogout}
                className="p-2 text-slate-400 hover:text-white hover:bg-white/10 rounded-xl transition-colors cursor-pointer"
                title="Lock cleanup controls"
              >
                <LogOut className="w-4 h-4" />
              </button>
            </div>
          )}
        </div>

        {configStatus && (
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 pt-2 border-t border-white/10 text-xs">
            <StatusTile label="ruTorrent RPC" ok={configStatus.rutorrentConfigured} />
            <StatusTile
              label="SSH Connection"
              ok={configStatus.sshConfigured}
              okText="Configured"
              failText="Not Set"
            />
            <StatusTile
              label="Remote Verification"
              ok={configStatus.sshConfigured}
              okText="Via SSH"
              failText="Pending SSH"
            />
          </div>
        )}

        {configStatus &&
          !showSetup &&
          (!configStatus.rutorrentConfigured || !configStatus.sshConfigured) && (
            <div className="bg-amber-500/10 border border-amber-500/20 rounded-2xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-amber-200 text-sm">
              <div className="flex items-start gap-3">
                <FolderOpen className="w-5 h-5 shrink-0 mt-0.5 text-amber-400" />
                <div className="space-y-1">
                  <p className="font-medium text-amber-300">Server setup required</p>
                  <p className="text-amber-200/80 text-xs leading-relaxed">
                    {authToken
                      ? 'Open Setup & Test to enter your ruTorrent XML-RPC URL and torrent server SSH credentials.'
                      : 'Unlock below to enter your ruTorrent XML-RPC URL and torrent server SSH credentials.'}
                  </p>
                </div>
              </div>
              {authToken && (
                <button
                  onClick={() => setShowSetup(true)}
                  className="px-3.5 py-2 rounded-xl bg-amber-500/20 hover:bg-amber-500/30 border border-amber-400/30 text-amber-100 text-xs font-medium cursor-pointer shrink-0"
                >
                  Open Setup
                </button>
              )}
            </div>
          )}
      </div>

      {authToken && showSetup && (
        <CleanupSetupForm
          authToken={authToken}
          onSaved={() => {
            loadConfigStatus();
          }}
          onCancel={() => setShowSetup(false)}
          onUnauthorized={handleUnauthorized}
        />
      )}

      {/* Passcode Gate */}
      {!authToken && configStatus && (
        <form
          onSubmit={handleAuthSubmit}
          className="backdrop-blur-md bg-white/5 border border-white/10 rounded-3xl p-6 max-w-md mx-auto space-y-4"
        >
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-indigo-500/20 border border-indigo-500/30 flex items-center justify-center text-indigo-400">
              <Lock className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-white font-medium">
                {configStatus.authMode === 'unconfigured'
                  ? 'Set Cleanup Admin Passcode'
                  : 'Unlock Cleanup Controls'}
              </h3>
              <p className="text-xs text-slate-400">
                {configStatus.authMode === 'unconfigured'
                  ? 'Protect torrent removal and disk deletion with a passcode (min 8 chars).'
                  : 'Enter your admin passcode to scan ruTorrent and remove files.'}
              </p>
            </div>
          </div>

          <input
            type="password"
            required
            minLength={configStatus.authMode === 'unconfigured' ? 8 : 1}
            value={passcode}
            onChange={e => setPasscode(e.target.value)}
            placeholder={
              configStatus.authMode === 'unconfigured' ? 'Create passcode' : 'Admin passcode'
            }
            className="w-full px-4 py-2.5 bg-black/25 border border-white/10 rounded-xl text-white placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-indigo-500 text-sm"
          />

          <button
            type="submit"
            disabled={authSubmitting}
            className="w-full flex items-center justify-center gap-2 bg-indigo-600 hover:bg-indigo-500 disabled:bg-indigo-600/50 text-white font-medium py-2.5 px-4 rounded-xl transition-colors cursor-pointer text-sm"
          >
            {authSubmitting && <Loader2 className="w-4 h-4 animate-spin" />}
            {configStatus.authMode === 'unconfigured' ? 'Save Passcode & Unlock' : 'Unlock'}
          </button>
        </form>
      )}

      {scanStatus && (
        <div className="text-indigo-400 text-sm flex items-center gap-2 justify-center py-4">
          <Loader2 className="w-4 h-4 animate-spin" />
          {scanStatus}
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

      {removalResults.length > 0 && (
        <div className="backdrop-blur-md bg-white/5 border border-white/10 rounded-2xl p-4 space-y-2 text-xs">
          <p className="font-medium text-slate-200">Post-removal Verification</p>
          {removalResults.map(r => {
            if (!r.ok) {
              return (
                <p key={r.hash} className="text-red-300">
                  <span className="font-medium text-red-400">{r.name || r.hash}:</span> {r.error}
                </p>
              );
            }
            const dlGone = r.verifiedDownloadsGone !== false;
            const linksGone = r.verifiedHardlinksGone !== false;
            return (
              <div
                key={r.hash}
                className="flex flex-wrap items-center justify-between gap-2 bg-black/20 px-3 py-2 rounded-xl"
              >
                <span className="text-slate-200 truncate">{r.name || r.hash}</span>
                <span className="flex flex-wrap items-center gap-3 shrink-0">
                  <span className={dlGone ? 'text-emerald-400' : 'text-amber-400'}>
                    {dlGone
                      ? 'Downloads: verified gone'
                      : `Downloads: ${r.remainingDownloadFiles} still present`}
                  </span>
                  <span className={linksGone ? 'text-emerald-400' : 'text-amber-400'}>
                    {linksGone
                      ? `TV/Movies: verified gone (${r.deletedHardlinkFiles ?? 0} removed)`
                      : `TV/Movies: ${r.remainingHardlinkFiles} still present`}
                  </span>
                </span>
              </div>
            );
          })}
        </div>
      )}

      {/* Results */}
      {authToken && hasScanned && !scanning && (
        <div className="space-y-4">
          {!diskAvailable && (
            <div className="bg-amber-500/10 border border-amber-500/20 rounded-2xl p-4 flex items-start gap-3 text-amber-200 text-xs">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-amber-400" />
              <p>
                ruTorrent was scanned, but the remote downloads directory was not found via SSH,
                so physical disk files and hardlink matches could not be verified.
              </p>
            </div>
          )}

          {plexWarning && (
            <div className="bg-amber-500/10 border border-amber-500/20 rounded-2xl p-4 flex items-start gap-3 text-amber-200 text-xs">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-amber-400" />
              <p>{plexWarning}</p>
            </div>
          )}

          {plexCounts && (
            <p className="text-xs text-slate-400 px-1">
              Checked <span className="text-slate-200 font-medium">{evaluations.length}</span>{' '}
              {evaluations.length === 1 ? 'torrent' : 'torrents'} against{' '}
              <span className="text-slate-200 font-medium">{plexCounts.episodes}</span> Plex TV{' '}
              {plexCounts.episodes === 1 ? 'episode' : 'episodes'} and{' '}
              <span className="text-slate-200 font-medium">{plexCounts.movies}</span> Plex{' '}
              {plexCounts.movies === 1 ? 'movie' : 'movies'}.
            </p>
          )}

          {/* Summary Filters */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <FilterCard
              active={filter === 'ready'}
              onClick={() => setFilter('ready')}
              title="Ready to Remove"
              value={String(readyItems.length)}
              subtitle={formatBytes(readySizeBytes)}
              accent="text-emerald-400"
            />
            <FilterCard
              active={filter === 'partial'}
              onClick={() => setFilter('partial')}
              title="Partial Match"
              value={String(partialItems.length)}
              subtitle="Wait for full rsync"
              accent="text-amber-400"
            />
            <FilterCard
              active={filter === 'waiting'}
              onClick={() => setFilter('waiting')}
              title="Not in Plex Yet"
              value={String(waitingItems.length)}
              subtitle="Pending rsync/scan"
              accent="text-slate-300"
            />
            <FilterCard
              active={filter === 'downloading'}
              onClick={() => setFilter('downloading')}
              title="Active"
              value={String(downloadingItems.length)}
              subtitle="Incomplete"
              accent="text-indigo-400"
            />
          </div>

          <div className="backdrop-blur-md bg-white/5 border border-white/10 rounded-3xl overflow-hidden">
            <div className="p-5 border-b border-white/10 bg-white/5 flex flex-col gap-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-3">
                  <button
                    onClick={() => setFilter('all')}
                    className={`text-xs px-3 py-1 rounded-full border transition-colors cursor-pointer ${
                      filter === 'all'
                        ? 'bg-indigo-500/20 border-indigo-400/40 text-indigo-200'
                        : 'bg-white/5 border-white/10 text-slate-400 hover:bg-white/10'
                    }`}
                  >
                    Show All ({evaluations.length})
                  </button>
                  <button
                    onClick={toggleVisibleAll}
                    disabled={visibleItems.length === 0}
                    className="flex items-center gap-1.5 text-xs text-slate-300 hover:text-white disabled:opacity-40 cursor-pointer"
                  >
                    {allVisibleSelected ? (
                      <CheckSquare className="w-4 h-4 text-indigo-400" />
                    ) : (
                      <Square className="w-4 h-4" />
                    )}
                    {allVisibleSelected ? 'Deselect Visible' : 'Select Visible'}
                  </button>
                </div>

                <button
                  onClick={() => setConfirmingRemove(true)}
                  disabled={selectedHashes.size === 0 || removing}
                  className="flex items-center gap-2 bg-red-600/90 hover:bg-red-500 disabled:bg-white/10 disabled:text-slate-500 text-white font-medium py-2 px-4 rounded-xl transition-colors cursor-pointer text-sm"
                >
                  <Trash2 className="w-4 h-4" />
                  Remove Selected ({selectedHashes.size} · {formatBytes(selectedSizeBytes)})
                </button>
              </div>

              <div className="relative">
                <Search className="w-4 h-4 text-slate-500 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={e => setSearchQuery(e.target.value)}
                  placeholder="Filter by torrent name, filename, hardlink, or Plex title..."
                  className="w-full pl-10 pr-4 py-2 bg-black/25 border border-white/10 rounded-xl text-white placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-indigo-500 text-xs"
                />
              </div>

              <div className="flex flex-wrap items-center gap-4 text-xs text-slate-300">
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={deleteDownloads}
                    onChange={e => setDeleteDownloads(e.target.checked)}
                    className="accent-indigo-500"
                  />
                  Use ruTorrent &ldquo;remove &amp; delete data&rdquo; (and clean up leftovers in{' '}
                  <code className="text-slate-200">~/downloads</code>)
                </label>
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={deleteHardlinks}
                    onChange={e => setDeleteHardlinks(e.target.checked)}
                    className="accent-indigo-500"
                  />
                  Remove &amp; verify hardlinks gone in torrent server{' '}
                  <code className="text-slate-200">~/TV</code> &amp;{' '}
                  <code className="text-slate-200">~/Movies</code>
                </label>
              </div>
            </div>

            {confirmingRemove && selectedHashes.size > 0 && (
              <div className="p-4 bg-red-500/10 border-b border-red-500/20 flex flex-col sm:flex-row sm:items-center justify-between gap-4 text-sm text-red-200">
                <div className="flex items-start gap-3">
                  <AlertTriangle className="w-5 h-5 shrink-0 mt-0.5 text-red-400" />
                  <p>
                    Remove <strong>{selectedHashes.size}</strong>{' '}
                    {selectedHashes.size === 1 ? 'torrent' : 'torrents'} from ruTorrent
                    {deleteDownloads ? ' (with delete data)' : ''}
                    {deleteHardlinks ? ', remove matching hardlinks in torrent server ~/TV & ~/Movies' : ''}
                    , and verify the files are deleted on disk? This cannot be undone.
                  </p>
                </div>
                <div className="flex gap-2 shrink-0">
                  <button
                    onClick={() => setConfirmingRemove(false)}
                    disabled={removing}
                    className="px-3 py-1.5 rounded-xl bg-white/10 hover:bg-white/20 text-white text-xs font-medium cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    onClick={executeRemoval}
                    disabled={removing}
                    className="flex items-center gap-1.5 px-4 py-1.5 rounded-xl bg-red-600 hover:bg-red-500 text-white text-xs font-medium cursor-pointer"
                  >
                    {removing && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                    {removing ? 'Removing...' : 'Confirm Remove'}
                  </button>
                </div>
              </div>
            )}

            {visibleItems.length === 0 ? (
              <div className="p-10 text-center text-slate-400 text-sm">
                No torrents in this category.
              </div>
            ) : (
              <ul className="divide-y divide-white/5 max-h-[540px] overflow-y-auto">
                {visibleItems.map(item => {
                  const { torrent } = item;
                  const isSelected = selectedHashes.has(torrent.hash);
                  const isExpanded = expandedHashes.has(torrent.hash);

                  return (
                    <li key={torrent.hash} className="p-4 hover:bg-white/5 transition-colors">
                      <div className="flex items-start justify-between gap-3">
                        <div className="flex items-start gap-3 min-w-0">
                          <button
                            onClick={() => toggleSelect(torrent.hash)}
                            className="text-indigo-400 hover:text-indigo-300 mt-0.5 cursor-pointer shrink-0"
                          >
                            {isSelected ? (
                              <CheckSquare className="w-5 h-5" />
                            ) : (
                              <Square className="w-5 h-5" />
                            )}
                          </button>

                          <div className="min-w-0">
                            <button
                              onClick={() => toggleExpand(torrent.hash)}
                              className="flex items-center gap-1.5 text-left group cursor-pointer"
                            >
                              {isExpanded ? (
                                <ChevronDown className="w-4 h-4 text-slate-500 shrink-0" />
                              ) : (
                                <ChevronRight className="w-4 h-4 text-slate-500 shrink-0" />
                              )}
                              <span className="font-medium text-white text-sm truncate group-hover:text-indigo-200">
                                {torrent.name}
                              </span>
                            </button>

                            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 mt-1 pl-5 text-xs text-slate-400">
                              <span>{formatBytes(torrent.sizeBytes)}</span>
                              <span>Ratio {torrent.ratio.toFixed(2)}</span>
                              <span className="flex items-center gap-1">
                                <Link2 className="w-3 h-3" />
                                {torrent.totalHardlinksFound}{' '}
                                {torrent.totalHardlinksFound === 1 ? 'hardlink' : 'hardlinks'}
                              </span>
                              {torrent.hasExternalHardlinks && (
                                <span className="text-amber-400">
                                  Has extra hardlink outside ~/TV &amp; ~/Movies
                                </span>
                              )}
                            </div>

                            {item.matchedLabels.length > 0 && (
                              <p className="pl-5 mt-1 text-xs text-emerald-300/90 truncate">
                                Plex: {item.matchedLabels.slice(0, 3).join(', ')}
                                {item.matchedLabels.length > 3
                                  ? ` +${item.matchedLabels.length - 3} more`
                                  : ''}
                                {item.matchedByFilePathCount > 0 ? ' · exact file match' : ''}
                              </p>
                            )}
                          </div>
                        </div>

                        <StatusBadge status={item.status} />
                      </div>

                      {isExpanded && (
                        <div className="mt-3 ml-8 space-y-2 text-xs">
                          {item.unmatchedFiles.length > 0 && (
                            <div className="bg-amber-500/10 border border-amber-500/20 rounded-xl p-3 space-y-1 text-amber-200">
                              <p className="font-medium text-amber-300">
                                Not matched in Plex ({item.unmatchedFiles.length}):
                              </p>
                              <ul className="space-y-0.5 list-disc list-inside text-amber-100/90">
                                {item.unmatchedFiles.map(name => (
                                  <li key={name} className="truncate">
                                    {name}
                                  </li>
                                ))}
                              </ul>
                            </div>
                          )}
                          {torrent.files.map(file => (
                            <div
                              key={file.relativePath}
                              className="bg-black/25 rounded-xl p-3 space-y-1.5"
                            >
                              <div className="flex items-center justify-between gap-2">
                                <span className="text-slate-200 truncate flex items-center gap-1.5">
                                  <HardDrive className="w-3.5 h-3.5 text-slate-500 shrink-0" />
                                  {file.relativePath}
                                </span>
                                <span className="text-slate-400 shrink-0">
                                  {formatBytes(file.sizeBytes)}
                                  {file.existsOnDisk ? ` · nlink=${file.nlink}` : ' · not on disk'}
                                </span>
                              </div>
                              {file.hardlinks.length > 0 ? (
                                <div className="pl-5 space-y-0.5 text-indigo-300/90">
                                  {file.hardlinks.map(link => (
                                    <div key={link.path} className="truncate">
                                      → ~/{link.kind === 'tv' ? 'TV' : 'Movies'}/{link.relativePath}
                                    </div>
                                  ))}
                                </div>
                              ) : (
                                file.existsOnDisk && (
                                  <div className="pl-5 text-slate-500">
                                    No hardlink found in ~/TV or ~/Movies
                                  </div>
                                )
                              )}
                            </div>
                          ))}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function StatusTile({
  label,
  ok,
  okText = 'Connected',
  failText = 'Missing',
}: {
  label: string;
  ok: boolean;
  okText?: string;
  failText?: string;
}) {
  return (
    <div className="flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-black/20 border border-white/5">
      <span className="text-slate-300 truncate">{label}</span>
      <span className={ok ? 'text-emerald-400 font-medium shrink-0' : 'text-amber-400 font-medium shrink-0'}>
        {ok ? okText : failText}
      </span>
    </div>
  );
}

function FilterCard({
  active,
  onClick,
  title,
  value,
  subtitle,
  accent,
}: {
  active: boolean;
  onClick: () => void;
  title: string;
  value: string;
  subtitle: string;
  accent: string;
}) {
  return (
    <button
      onClick={onClick}
      className={`text-left p-4 rounded-2xl border transition-colors cursor-pointer ${
        active
          ? 'bg-indigo-500/15 border-indigo-400/40'
          : 'bg-white/5 border-white/10 hover:bg-white/10'
      }`}
    >
      <div className="text-xs text-slate-400">{title}</div>
      <div className={`text-2xl font-semibold mt-1 ${accent}`}>{value}</div>
      <div className="text-[11px] text-slate-500 mt-0.5">{subtitle}</div>
    </button>
  );
}

function StatusBadge({ status }: { status: TorrentMatchEvaluation['status'] }) {
  if (status === 'ready') {
    return (
      <span className="px-2.5 py-1 rounded-full text-[11px] font-medium bg-emerald-500/15 text-emerald-300 border border-emerald-500/25 shrink-0">
        On Plex
      </span>
    );
  }
  if (status === 'partial') {
    return (
      <span className="px-2.5 py-1 rounded-full text-[11px] font-medium bg-amber-500/15 text-amber-300 border border-amber-500/25 shrink-0">
        Partial
      </span>
    );
  }
  if (status === 'downloading') {
    return (
      <span className="px-2.5 py-1 rounded-full text-[11px] font-medium bg-indigo-500/15 text-indigo-300 border border-indigo-500/25 shrink-0">
        Active
      </span>
    );
  }
  return (
    <span className="px-2.5 py-1 rounded-full text-[11px] font-medium bg-white/10 text-slate-300 border border-white/10 shrink-0">
      Waiting
    </span>
  );
}
