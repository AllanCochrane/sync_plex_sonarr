import crypto from 'node:crypto';
import { Client } from 'ssh2';

export interface SshConnectionConfig {
  host: string;
  port: number;
  username: string;
  password: string;
  privateKey: string;
  passphrase: string;
  hostFingerprint: string;
}

export interface RemoteDirectoryTestResult {
  path: string;
  resolvedPath: string;
  exists: boolean;
  readable: boolean;
  writable: boolean;
  error?: string;
}

export interface RemoteTorrentInput {
  hash: string;
  name: string;
  label: string;
  complete: boolean;
  isMultiFile: boolean;
  sizeBytes: number;
  ratio: number;
  basePath: string;
  directory: string;
  files: Array<{ relativePath: string; sizeBytes: number }>;
}

export interface RemoteHardlinkTarget {
  kind: 'tv' | 'movies';
  path: string;
  relativePath: string;
}

export interface RemoteScannedTorrentFile {
  relativePath: string;
  sizeBytes: number;
  existsOnDisk: boolean;
  downloadPath: string | null;
  inodeKey: string | null;
  nlink: number;
  hardlinks: RemoteHardlinkTarget[];
}

export interface RemoteScannedTorrent {
  hash: string;
  name: string;
  label: string;
  complete: boolean;
  isMultiFile: boolean;
  sizeBytes: number;
  ratio: number;
  files: RemoteScannedTorrentFile[];
  totalHardlinksFound: number;
  hasExternalHardlinks: boolean;
  missingOnDiskCount: number;
}

export function validateSshHost(raw: string): string | null {
  const host = raw.trim();
  if (!host) return null;
  if (host.includes('://') || /[\s/\\@\0]/.test(host)) return null;
  const lower = host.toLowerCase();
  // Block cloud instance metadata endpoints
  if (
    lower === '169.254.169.254' ||
    lower.startsWith('169.254.') ||
    lower === 'metadata.google.internal' ||
    lower === 'metadata' ||
    lower === '[fd00:ec2::254]' ||
    lower === 'fd00:ec2::254' ||
    lower.startsWith('fe80:') ||
    lower.startsWith('[fe80:')
  ) {
    return null;
  }
  return host;
}

export function validateSshPort(raw: unknown): number {
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 1 && raw <= 65535) {
    return raw;
  }
  if (typeof raw === 'string' && raw.trim() !== '') {
    const parsed = Number(raw.trim());
    if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535) return parsed;
  }
  return 22;
}

function normalizeFingerprint(raw: string): string {
  return raw.trim().replace(/^SHA256:/i, '');
}

// Constant Python 3 helper executed remotely with ZERO string interpolation.
// All paths, torrent metadata, and options arrive strictly as JSON on stdin.
const REMOTE_FS_SCRIPT = [
  'import json, os, sys',
  'MAX_FILES = 50000',
  'MAX_DEPTH = 8',
  'def expand_norm(p):',
  '    return os.path.abspath(os.path.expanduser(p or ""))',
  'def real_or_none(p):',
  '    try:',
  '        return os.path.realpath(p)',
  '    except OSError:',
  '        return None',
  'def strictly_inside(target, base_real):',
  '    b = os.path.abspath(base_real)',
  '    t = os.path.abspath(target)',
  '    return t.startswith(b + os.sep)',
  'def inspect_dir(raw_path):',
  '    resolved = expand_norm(raw_path)',
  '    try:',
  '        st = os.stat(resolved)',
  '        if not os.path.isdir(resolved):',
  '            return {"path": raw_path, "resolvedPath": resolved, "exists": False, "readable": False, "writable": False, "error": "Path exists but is not a directory."}',
  '        readable = os.access(resolved, os.R_OK)',
  '        writable = os.access(resolved, os.W_OK)',
  '        res = {"path": raw_path, "resolvedPath": resolved, "exists": True, "readable": readable, "writable": writable}',
  '        if not readable:',
  '            res["error"] = "Directory is not readable."',
  '        elif not writable:',
  '            res["error"] = "Directory is read-only (cannot delete files)."',
  '        return res',
  '    except OSError:',
  '        return {"path": raw_path, "resolvedPath": resolved, "exists": False, "readable": False, "writable": False, "error": "Directory not found on remote host."}',
  'def index_inodes(tv_dir, movies_dir):',
  '    inode_map = {}',
  '    visited = 0',
  '    for kind, d in (("tv", tv_dir), ("movies", movies_dir)):',
  '        real_root = real_or_none(expand_norm(d))',
  '        if not real_root or not os.path.isdir(real_root):',
  '            continue',
  '        stack = [(real_root, 0)]',
  '        while stack and visited < MAX_FILES:',
  '            curr, depth = stack.pop()',
  '            try:',
  '                entries = list(os.scandir(curr))',
  '            except OSError:',
  '                continue',
  '            for entry in entries:',
  '                if visited >= MAX_FILES:',
  '                    break',
  '                try:',
  '                    if entry.is_symlink():',
  '                        continue',
  '                    if entry.is_dir(follow_symlinks=False):',
  '                        if depth < MAX_DEPTH:',
  '                            stack.append((entry.path, depth + 1))',
  '                        continue',
  '                    if not entry.is_file(follow_symlinks=False):',
  '                        continue',
  '                    st = entry.stat(follow_symlinks=False)',
  '                except OSError:',
  '                    continue',
  '                visited += 1',
  '                key = f"{st.st_dev}:{st.st_ino}"',
  '                rel = os.path.relpath(entry.path, real_root)',
  '                inode_map.setdefault(key, []).append({"kind": kind, "path": entry.path, "relativePath": rel})',
  '    return inode_map',
  'def resolve_dl_file(t, rel_path, dl_real):',
  '    if not rel_path or "\\x00" in rel_path or os.path.isabs(rel_path):',
  '        return None',
  '    if t.get("isMultiFile"):',
  '        base = t.get("basePath") or os.path.join(t.get("directory") or "", t.get("name") or "")',
  '    else:',
  '        base = t.get("directory") or ""',
  '    cand = os.path.abspath(os.path.join(base, rel_path))',
  '    if not strictly_inside(cand, dl_real):',
  '        return None',
  '    real_f = real_or_none(cand)',
  '    if not real_f or not strictly_inside(real_f, dl_real):',
  '        return None',
  '    return real_f',
  'def build_torrent(t, dl_real, inode_map):',
  '    files = []',
  '    total_links = 0',
  '    ext_links = False',
  '    missing = 0',
  '    for rf in t.get("files", []):',
  '        rel = rf.get("relativePath", "")',
  '        sz = rf.get("sizeBytes", 0)',
  '        exists = False',
  '        dl_path = None',
  '        inode_key = None',
  '        nlink = 0',
  '        links = []',
  '        if dl_real:',
  '            real_f = resolve_dl_file(t, rel, dl_real)',
  '            if real_f:',
  '                try:',
  '                    st = os.lstat(real_f)',
  '                    if not os.path.islink(real_f) and os.path.isfile(real_f):',
  '                        exists = True',
  '                        dl_path = real_f',
  '                        nlink = int(st.st_nlink)',
  '                        inode_key = f"{st.st_dev}:{st.st_ino}"',
  '                        links = inode_map.get(inode_key, [])',
  '                        total_links += len(links)',
  '                        if nlink > 1 + len(links):',
  '                            ext_links = True',
  '                except OSError:',
  '                    pass',
  '        if not exists:',
  '            missing += 1',
  '        files.append({"relativePath": rel, "sizeBytes": sz, "existsOnDisk": exists, "downloadPath": dl_path, "inodeKey": inode_key, "nlink": nlink, "hardlinks": links})',
  '    return {"hash": t["hash"], "name": t["name"], "label": t["label"], "complete": t["complete"], "isMultiFile": t["isMultiFile"], "sizeBytes": t["sizeBytes"], "ratio": t["ratio"], "files": files, "totalHardlinksFound": total_links, "hasExternalHardlinks": ext_links, "missingOnDiskCount": missing}',
  'def prune_empty(start_dir, real_root):',
  '    curr = os.path.abspath(start_dir)',
  '    while strictly_inside(curr, real_root):',
  '        try:',
  '            if os.listdir(curr):',
  '                break',
  '            os.rmdir(curr)',
  '            curr = os.path.dirname(curr)',
  '        except OSError:',
  '            break',
  'req = json.loads(sys.stdin.read())',
  'mode = req.get("mode")',
  'if mode == "inspect":',
  '    dirs = req.get("directories", {})',
  '    out = {"ok": True, "directories": {k: inspect_dir(v) for k, v in dirs.items()}}',
  '    print(json.dumps(out))',
  'elif mode == "scan":',
  '    dl_raw = req.get("downloadsDir", "~/downloads")',
  '    tv_raw = req.get("tvDir", "~/TV")',
  '    mv_raw = req.get("moviesDir", "~/Movies")',
  '    dl_real = real_or_none(expand_norm(dl_raw))',
  '    if dl_real and not os.path.isdir(dl_real):',
  '        dl_real = None',
  '    inode_map = index_inodes(tv_raw, mv_raw)',
  '    out_torrents = [build_torrent(t, dl_real, inode_map) for t in req.get("torrents", [])]',
  '    print(json.dumps({"diskAvailable": bool(dl_real), "torrents": out_torrents}))',
  'elif mode == "remove":',
  '    dl_real = real_or_none(expand_norm(req.get("downloadsDir", "~/downloads")))',
  '    tv_real = real_or_none(expand_norm(req.get("tvDir", "~/TV")))',
  '    mv_real = real_or_none(expand_norm(req.get("moviesDir", "~/Movies")))',
  '    if dl_real and not os.path.isdir(dl_real):',
  '        dl_real = None',
  '    if tv_real and not os.path.isdir(tv_real):',
  '        tv_real = None',
  '    if mv_real and not os.path.isdir(mv_real):',
  '        mv_real = None',
  '    inode_map = index_inodes(req.get("tvDir", "~/TV"), req.get("moviesDir", "~/Movies"))',
  '    t = req["torrent"]',
  '    details = build_torrent(t, dl_real, inode_map)',
  '    del_dl = bool(req.get("deleteDownloads", True))',
  '    del_links = bool(req.get("deleteHardlinks", True))',
  '    dl_targets = list(req.get("expectedDownloadPaths") or [])',
  '    link_targets = []',
  '    for lnk in (req.get("expectedHardlinkTargets") or []):',
  '        root = tv_real if lnk.get("kind") == "tv" else mv_real',
  '        if root and lnk.get("path") and strictly_inside(lnk["path"], root):',
  '            link_targets.append((lnk["path"], root))',
  '    for f in details["files"]:',
  '        if dl_real and f["downloadPath"] and strictly_inside(f["downloadPath"], dl_real):',
  '            dl_targets.append(f["downloadPath"])',
  '        if del_links:',
  '            for lnk in f["hardlinks"]:',
  '                root = tv_real if lnk["kind"] == "tv" else mv_real',
  '                if root and strictly_inside(lnk["path"], root):',
  '                    link_targets.append((lnk["path"], root))',
  '    dl_deleted = 0',
  '    dl_remaining = 0',
  '    seen_dl = set()',
  '    if dl_real:',
  '        for p in dl_targets:',
  '            if p in seen_dl:',
  '                continue',
  '            seen_dl.add(p)',
  '            rp = real_or_none(p)',
  '            if rp and strictly_inside(rp, dl_real) and not os.path.islink(rp) and os.path.isfile(rp):',
  '                if del_dl:',
  '                    os.unlink(rp)',
  '                    if os.path.exists(rp):',
  '                        dl_remaining += 1',
  '                    else:',
  '                        dl_deleted += 1',
  '                        prune_empty(os.path.dirname(rp), dl_real)',
  '                else:',
  '                    dl_remaining += 1',
  '    link_deleted = 0',
  '    link_remaining = 0',
  '    seen_links = set()',
  '    for p, root in link_targets:',
  '        if p in seen_links:',
  '            continue',
  '        seen_links.add(p)',
  '        rp = real_or_none(p)',
  '        if rp and strictly_inside(rp, root) and not os.path.islink(rp) and os.path.isfile(rp):',
  '            os.unlink(rp)',
  '            if os.path.exists(rp):',
  '                link_remaining += 1',
  '            else:',
  '                link_deleted += 1',
  '                prune_empty(os.path.dirname(rp), root)',
  '    print(json.dumps({"deletedDownloadFiles": dl_deleted, "remainingDownloadFiles": dl_remaining, "deletedHardlinkFiles": link_deleted, "remainingHardlinkFiles": link_remaining, "verifiedDownloadsGone": dl_remaining == 0, "verifiedHardlinksGone": link_remaining == 0}))',
  'else:',
  '    print(json.dumps({"error": "Invalid mode"}))',
  '    sys.exit(1)',
].join('\n');

const MAX_OUTPUT_BYTES = 32 * 1024 * 1024;

interface RemoteRunResult<T> {
  data: T;
  hostFingerprint: string;
}

function escapeForShSingleQuote(script: string): string {
  return "'" + script.replace(/'/g, "'\"'\"'") + "'";
}

const SAFE_STATIC_COMMAND = `python3 -c ${escapeForShSingleQuote(REMOTE_FS_SCRIPT)}`;

async function runRemotePython<T>(
  cfg: SshConnectionConfig,
  payload: Record<string, unknown>
): Promise<RemoteRunResult<T>> {
  const host = validateSshHost(cfg.host);
  if (!host) {
    throw new Error('Invalid SSH hostname or IP (cloud metadata hosts are blocked).');
  }
  const username = cfg.username.trim();
  if (!username) {
    throw new Error('SSH username is required.');
  }
  if (!cfg.password && !cfg.privateKey.trim()) {
    throw new Error('Provide either an SSH password or a private key.');
  }

  let observedFingerprint = '';
  const pinnedFingerprint = normalizeFingerprint(cfg.hostFingerprint);

  return new Promise<RemoteRunResult<T>>((resolve, reject) => {
    const conn = new Client();
    let settled = false;

    const finish = (err: Error | null, value?: RemoteRunResult<T>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        conn.end();
      } catch {
        // ignore close errors
      }
      if (err) reject(err);
      else resolve(value!);
    };

    const timer = setTimeout(() => {
      finish(new Error('SSH operation timed out.'));
    }, 60000);

    conn.on('error', err => {
      finish(new Error(`SSH connection failed: ${err.message}`));
    });

    conn.on('ready', () => {
      conn.exec(SAFE_STATIC_COMMAND, (err, stream) => {
        if (err) {
          finish(new Error(`Failed to execute remote helper (requires python3): ${err.message}`));
          return;
        }

        const stdoutChunks: Buffer[] = [];
        const stderrChunks: Buffer[] = [];
        let stdoutBytes = 0;
        let stderrBytes = 0;

        stream.on('data', (chunk: Buffer) => {
          stdoutBytes += chunk.length;
          if (stdoutBytes > MAX_OUTPUT_BYTES) {
            finish(new Error('Remote scan output exceeded safety limit.'));
            return;
          }
          stdoutChunks.push(chunk);
        });

        stream.stderr.on('data', (chunk: Buffer) => {
          if (stderrBytes < 4096) {
            stderrChunks.push(chunk);
            stderrBytes += chunk.length;
          }
        });

        stream.on('close', (code: number | null) => {
          const stdout = Buffer.concat(stdoutChunks).toString('utf8');
          const stderr = Buffer.concat(stderrChunks).toString('utf8');
          if (code !== 0) {
            const detail = stderr.trim() || `Exit code ${code}`;
            if (/python3.*not found|command not found/i.test(detail)) {
              finish(new Error('python3 is required on the remote torrent server for safe SSH hardlink scanning.'));
              return;
            }
            finish(new Error(`Remote SSH helper failed: ${detail}`));
            return;
          }
          try {
            const data = JSON.parse(stdout) as T;
            finish(null, { data, hostFingerprint: observedFingerprint });
          } catch {
            finish(new Error('Received invalid response from remote SSH helper.'));
          }
        });

        stream.stdin.write(JSON.stringify(payload));
        stream.stdin.end();
      });
    });

    const connectOptions: Record<string, unknown> = {
      host,
      port: validateSshPort(cfg.port),
      username,
      readyTimeout: 15000,
      hostVerifier: (key: Buffer) => {
        const digest = crypto.createHash('sha256').update(key).digest('base64').replace(/=+$/, '');
        observedFingerprint = `SHA256:${digest}`;
        if (!pinnedFingerprint) return true;
        return digest === pinnedFingerprint;
      },
    };

    if (cfg.privateKey.trim()) {
      connectOptions.privateKey = cfg.privateKey;
      if (cfg.passphrase) connectOptions.passphrase = cfg.passphrase;
    }
    if (cfg.password) {
      connectOptions.password = cfg.password;
    }

    conn.connect(connectOptions);
  });
}

export async function testSshConnectionAndDirs(
  cfg: SshConnectionConfig,
  dirs: { downloads: string; tv: string; movies: string }
): Promise<{
  ok: boolean;
  hostFingerprint: string;
  directories: {
    downloads: RemoteDirectoryTestResult;
    tv: RemoteDirectoryTestResult;
    movies: RemoteDirectoryTestResult;
  };
}> {
  const { data, hostFingerprint } = await runRemotePython<{
    ok: boolean;
    directories: {
      downloads: RemoteDirectoryTestResult;
      tv: RemoteDirectoryTestResult;
      movies: RemoteDirectoryTestResult;
    };
  }>(cfg, {
    mode: 'inspect',
    directories: dirs,
  });

  return {
    ok: data.ok,
    hostFingerprint,
    directories: data.directories,
  };
}

export async function scanTorrentsViaSsh(
  cfg: SshConnectionConfig,
  dirs: { downloadsDir: string; tvDir: string; moviesDir: string },
  torrents: RemoteTorrentInput[]
): Promise<{ diskAvailable: boolean; torrents: RemoteScannedTorrent[] }> {
  const { data } = await runRemotePython<{
    diskAvailable: boolean;
    torrents: RemoteScannedTorrent[];
  }>(cfg, {
    mode: 'scan',
    downloadsDir: dirs.downloadsDir,
    tvDir: dirs.tvDir,
    moviesDir: dirs.moviesDir,
    torrents,
  });
  return data;
}

export async function removeTorrentFilesViaSsh(
  cfg: SshConnectionConfig,
  dirs: { downloadsDir: string; tvDir: string; moviesDir: string },
  torrent: RemoteTorrentInput,
  deleteDownloads: boolean,
  deleteHardlinks: boolean,
  snapshot?: {
    expectedDownloadPaths: string[];
    expectedHardlinkTargets: Array<{ kind: 'tv' | 'movies'; path: string }>;
  }
): Promise<{
  deletedDownloadFiles: number;
  remainingDownloadFiles: number;
  deletedHardlinkFiles: number;
  remainingHardlinkFiles: number;
  verifiedDownloadsGone: boolean;
  verifiedHardlinksGone: boolean;
}> {
  const { data } = await runRemotePython<{
    deletedDownloadFiles: number;
    remainingDownloadFiles: number;
    deletedHardlinkFiles: number;
    remainingHardlinkFiles: number;
    verifiedDownloadsGone: boolean;
    verifiedHardlinksGone: boolean;
  }>(cfg, {
    mode: 'remove',
    downloadsDir: dirs.downloadsDir,
    tvDir: dirs.tvDir,
    moviesDir: dirs.moviesDir,
    torrent,
    deleteDownloads,
    deleteHardlinks,
    expectedDownloadPaths: snapshot?.expectedDownloadPaths ?? [],
    expectedHardlinkTargets: snapshot?.expectedHardlinkTargets ?? [],
  });
  return data;
}
