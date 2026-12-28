import React, { useEffect, useState } from 'react';
import { CleanupSettings, CleanupTestResponse, DirectoryTestResult } from '../types';
import {
  AlertCircle,
  CheckCircle2,
  FlaskConical,
  FolderOpen,
  Loader2,
  Save,
  X,
  XCircle,
} from 'lucide-react';

interface Props {
  authToken: string;
  onSaved: () => void;
  onCancel?: () => void;
  onUnauthorized: (message: string) => void;
}

export function CleanupSetupForm({ authToken, onSaved, onCancel, onUnauthorized }: Props) {
  const [loading, setLoading] = useState(true);
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [savedMessage, setSavedMessage] = useState('');

  const [rutorrentUrl, setRutorrentUrl] = useState('');
  const [rutorrentUser, setRutorrentUser] = useState('');
  const [rutorrentPass, setRutorrentPass] = useState('');
  const [hasExistingPassword, setHasExistingPassword] = useState(false);
  const [downloadsDir, setDownloadsDir] = useState('~/downloads');
  const [tvDir, setTvDir] = useState('~/TV');
  const [moviesDir, setMoviesDir] = useState('~/Movies');
  const [source, setSource] = useState<'runtime' | 'env'>('env');

  const [testResult, setTestResult] = useState<CleanupTestResponse | null>(null);

  useEffect(() => {
    let active = true;
    const load = async () => {
      try {
        setLoading(true);
        setError('');
        const res = await fetch('/api/cleanup/settings', {
          headers: { Authorization: `Bearer ${authToken}` },
        });
        const data = await res.json();
        if (res.status === 401) {
          onUnauthorized(data.error || 'Session expired. Please sign in again.');
          return;
        }
        if (!res.ok) throw new Error(data.error || 'Failed to load torrent server settings.');
        if (!active) return;

        const settings = data as CleanupSettings;
        setRutorrentUrl(settings.rutorrentUrl || '');
        setRutorrentUser(settings.rutorrentUser || '');
        setHasExistingPassword(settings.hasPassword);
        setDownloadsDir(settings.downloadsDir || '~/downloads');
        setTvDir(settings.tvDir || '~/TV');
        setMoviesDir(settings.moviesDir || '~/Movies');
        setSource(settings.source);
      } catch (err: any) {
        if (active) setError(err.message || 'Unable to load settings.');
      } finally {
        if (active) setLoading(false);
      }
    };
    load();
    return () => {
      active = false;
    };
  }, [authToken, onUnauthorized]);

  const buildPayload = () => ({
    rutorrentUrl: rutorrentUrl.trim(),
    rutorrentUser: rutorrentUser.trim(),
    rutorrentPass,
    keepExistingPassword: hasExistingPassword && rutorrentPass === '',
    downloadsDir: downloadsDir.trim() || '~/downloads',
    tvDir: tvDir.trim() || '~/TV',
    moviesDir: moviesDir.trim() || '~/Movies',
  });

  const handleTest = async () => {
    try {
      setTesting(true);
      setError('');
      setSavedMessage('');
      setTestResult(null);

      const res = await fetch('/api/cleanup/test', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${authToken}`,
        },
        body: JSON.stringify(buildPayload()),
      });
      const data = await res.json();
      if (res.status === 401) {
        onUnauthorized(data.error || 'Session expired. Please sign in again.');
        return;
      }
      if (!res.ok) throw new Error(data.error || 'Connection test failed.');
      setTestResult(data as CleanupTestResponse);
    } catch (err: any) {
      setError(err.message || 'Failed to test settings.');
    } finally {
      setTesting(false);
    }
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      setSaving(true);
      setError('');
      setSavedMessage('');

      const res = await fetch('/api/cleanup/settings', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${authToken}`,
        },
        body: JSON.stringify(buildPayload()),
      });
      const data = await res.json();
      if (res.status === 401) {
        onUnauthorized(data.error || 'Session expired. Please sign in again.');
        return;
      }
      if (!res.ok) throw new Error(data.error || 'Failed to save settings.');

      setHasExistingPassword(Boolean(data.hasPassword));
      setRutorrentPass('');
      setSource('runtime');
      setSavedMessage('Settings applied on the server for this running session.');
      onSaved();
    } catch (err: any) {
      setError(err.message || 'Failed to save settings.');
    } finally {
      setSaving(false);
    }
  };

  if (loading) {
    return (
      <div className="max-w-2xl mx-auto p-8 backdrop-blur-md bg-white/5 border border-white/10 rounded-3xl flex items-center justify-center gap-3 text-slate-400 text-sm">
        <Loader2 className="w-4 h-4 animate-spin text-indigo-400" />
        Loading torrent server settings...
      </div>
    );
  }

  return (
    <div className="max-w-2xl mx-auto p-6 backdrop-blur-md bg-white/5 border border-white/10 rounded-3xl relative z-50">
      <div className="flex items-start justify-between gap-4 mb-6">
        <div>
          <h2 className="text-xl font-medium text-white">Torrent Server Setup</h2>
          <p className="text-slate-400 text-xs mt-1">
            Currently loaded from{' '}
            <span className="text-slate-200 font-medium">
              {source === 'runtime' ? 'saved session overrides' : 'server environment defaults'}
            </span>
            .
          </p>
        </div>
        {onCancel && (
          <button
            type="button"
            onClick={onCancel}
            className="p-2 text-slate-400 hover:text-white hover:bg-white/10 rounded-xl transition-colors cursor-pointer"
            title="Close setup"
          >
            <X className="w-4 h-4" />
          </button>
        )}
      </div>

      <div className="mb-6 p-4 bg-indigo-500/10 border border-indigo-500/20 rounded-2xl text-xs text-indigo-200 leading-relaxed">
        <strong>Security &amp; persistence note:</strong> These values stay strictly on the server in
        memory while SyncArr is running (never saved to browser storage or written to plaintext
        files). To persist them across server restarts, set the matching variables in your server{' '}
        <code>.env</code> or environment secrets.
      </div>

      <form onSubmit={handleSave} className="space-y-6">
        <div className="space-y-4">
          <h3 className="text-[10px] font-bold text-indigo-400 uppercase tracking-wider">
            ruTorrent XML-RPC Configuration
          </h3>
          <div>
            <label htmlFor="rutorrentUrl" className="block text-sm font-medium text-slate-300 mb-1">
              ruTorrent RPC URL
            </label>
            <input
              id="rutorrentUrl"
              type="text"
              placeholder="http://192.168.1.10/RPC2 or https://seedbox.example.com/rutorrent/RPC2"
              value={rutorrentUrl}
              onChange={e => setRutorrentUrl(e.target.value)}
              className="w-full px-4 py-3 bg-white/5 border border-white/10 rounded-xl text-white placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-indigo-500 text-sm"
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label htmlFor="rutorrentUser" className="block text-sm font-medium text-slate-300 mb-1">
                Username <span className="text-slate-500 font-normal">(optional)</span>
              </label>
              <input
                id="rutorrentUser"
                type="text"
                autoComplete="off"
                value={rutorrentUser}
                onChange={e => setRutorrentUser(e.target.value)}
                className="w-full px-4 py-3 bg-white/5 border border-white/10 rounded-xl text-white placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-indigo-500 text-sm"
              />
            </div>

            <div>
              <label htmlFor="rutorrentPass" className="block text-sm font-medium text-slate-300 mb-1">
                Password <span className="text-slate-500 font-normal">(optional)</span>
              </label>
              <input
                id="rutorrentPass"
                type="password"
                autoComplete="new-password"
                placeholder={hasExistingPassword ? 'Saved (leave blank to keep)' : 'Enter password'}
                value={rutorrentPass}
                onChange={e => setRutorrentPass(e.target.value)}
                className="w-full px-4 py-3 bg-white/5 border border-white/10 rounded-xl text-white placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-indigo-500 text-sm"
              />
            </div>
          </div>
        </div>

        <div className="space-y-4 pt-4 border-t border-white/10">
          <h3 className="text-[10px] font-bold text-indigo-400 uppercase tracking-wider">
            Torrent Server Disk Paths
          </h3>

          <div>
            <label htmlFor="downloadsDir" className="block text-sm font-medium text-slate-300 mb-1">
              Downloads Directory
            </label>
            <input
              id="downloadsDir"
              type="text"
              placeholder="~/downloads"
              value={downloadsDir}
              onChange={e => setDownloadsDir(e.target.value)}
              className="w-full px-4 py-3 bg-white/5 border border-white/10 rounded-xl text-white placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-indigo-500 text-sm"
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label htmlFor="tvDir" className="block text-sm font-medium text-slate-300 mb-1">
                TV Hardlink Directory
              </label>
              <input
                id="tvDir"
                type="text"
                placeholder="~/TV"
                value={tvDir}
                onChange={e => setTvDir(e.target.value)}
                className="w-full px-4 py-3 bg-white/5 border border-white/10 rounded-xl text-white placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-indigo-500 text-sm"
              />
            </div>

            <div>
              <label htmlFor="moviesDir" className="block text-sm font-medium text-slate-300 mb-1">
                Movies Hardlink Directory
              </label>
              <input
                id="moviesDir"
                type="text"
                placeholder="~/Movies"
                value={moviesDir}
                onChange={e => setMoviesDir(e.target.value)}
                className="w-full px-4 py-3 bg-white/5 border border-white/10 rounded-xl text-white placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-indigo-500 text-sm"
              />
            </div>
          </div>
        </div>

        {error && (
          <div className="bg-red-500/10 border border-red-500/20 rounded-2xl p-3 flex items-start gap-2.5 text-red-400 text-xs">
            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
            <p>{error}</p>
          </div>
        )}

        {savedMessage && (
          <div className="bg-emerald-500/10 border border-emerald-500/20 rounded-2xl p-3 flex items-start gap-2.5 text-emerald-300 text-xs">
            <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5 text-emerald-400" />
            <p>{savedMessage}</p>
          </div>
        )}

        {testResult && (
          <div className="bg-black/25 border border-white/10 rounded-2xl p-4 space-y-3 text-xs">
            <div className="text-[10px] font-bold text-slate-400 uppercase tracking-wider">
              Connection &amp; Directory Test Results
            </div>

            <div className="flex items-start justify-between gap-3 p-3 rounded-xl bg-white/5 border border-white/5">
              <div className="min-w-0">
                <div className="text-white font-medium">ruTorrent XML-RPC</div>
                <div className="text-slate-400 mt-0.5 break-all">
                  {testResult.rutorrent.ok
                    ? `Connected successfully (${testResult.rutorrent.torrentCount ?? 0} torrents found).`
                    : testResult.rutorrent.error}
                </div>
              </div>
              {testResult.rutorrent.ok ? (
                <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
              ) : (
                <XCircle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
              )}
            </div>

            <DirectoryResultRow label="Downloads Directory" result={testResult.directories.downloads} />
            <DirectoryResultRow label="TV Hardlink Directory" result={testResult.directories.tv} />
            <DirectoryResultRow label="Movies Hardlink Directory" result={testResult.directories.movies} />
          </div>
        )}

        <div className="flex flex-col sm:flex-row gap-3 pt-2">
          <button
            type="button"
            onClick={handleTest}
            disabled={testing || saving}
            className="flex-1 flex justify-center items-center gap-2 bg-white/10 hover:bg-white/20 disabled:opacity-50 text-white font-medium py-3 px-4 rounded-xl transition-colors cursor-pointer text-sm"
          >
            {testing ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <FlaskConical className="w-4 h-4" />
            )}
            {testing ? 'Testing...' : 'Test Settings'}
          </button>

          <button
            type="submit"
            disabled={saving || testing}
            className="flex-1 flex justify-center items-center gap-2 bg-indigo-600 hover:bg-indigo-500 disabled:bg-indigo-600/50 text-white font-medium py-3 px-4 rounded-xl transition-colors cursor-pointer text-sm"
          >
            {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
            {saving ? 'Saving...' : 'Save Configuration'}
          </button>
        </div>
      </form>
    </div>
  );
}

function DirectoryResultRow({ label, result }: { label: string; result: DirectoryTestResult }) {
  const fullyReady = result.exists && result.readable && result.writable;
  return (
    <div className="flex items-start justify-between gap-3 p-3 rounded-xl bg-white/5 border border-white/5">
      <div className="min-w-0">
        <div className="text-white font-medium flex items-center gap-1.5">
          <FolderOpen className="w-3.5 h-3.5 text-slate-400 shrink-0" />
          {label}
        </div>
        <div className="text-slate-400 mt-0.5 break-all">
          <span className="text-slate-300">{result.resolvedPath}</span>
          {' — '}
          {fullyReady
            ? 'Found, readable, and writable.'
            : result.error || 'Directory is not accessible.'}
        </div>
      </div>
      {fullyReady ? (
        <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
      ) : (
        <XCircle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
      )}
    </div>
  );
}
