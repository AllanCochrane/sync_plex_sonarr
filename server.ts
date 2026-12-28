import 'dotenv/config';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import type { NextFunction, Request, Response } from 'express';
import {
  removeTorrentFilesViaSsh,
  scanTorrentsViaSsh,
  testSshConnectionAndDirs,
  validateSshHost,
  validateSshPort,
} from './sshFs.ts';
import type { SshConnectionConfig } from './sshFs.ts';

const PORT = Number(process.env.PORT || 3000);
const IS_PROD = process.env.NODE_ENV === 'production';

// ---------------------------------------------------------------------------
// Configuration (server-side env vars only)
// ---------------------------------------------------------------------------

interface RutorrentRuntimeConfig {
  url: string;
  user: string;
  pass: string;
}

interface PathsRuntimeConfig {
  downloadsDir: string;
  tvDir: string;
  moviesDir: string;
}

type FsMode = 'local' | 'ssh';

// Runtime overrides set via the authenticated Setup screen (held in memory only,
// never written to disk; environment variables act as defaults on server boot).
let runtimeRutorrentOverride: RutorrentRuntimeConfig | null = null;
let runtimePathsOverride: Partial<PathsRuntimeConfig> | null = null;
let runtimeFsModeOverride: FsMode | null = null;
let runtimeSshOverride: SshConnectionConfig | null = null;

function getFsMode(): FsMode {
  if (runtimeFsModeOverride) return runtimeFsModeOverride;
  const envMode = process.env.TORRENT_FS_MODE?.trim().toLowerCase();
  if (envMode === 'local') return 'local';
  return 'ssh';
}

function getSshConfig(): SshConnectionConfig | null {
  if (runtimeSshOverride) {
    const validHost = validateSshHost(runtimeSshOverride.host);
    if (!validHost) return null;
    return {
      ...runtimeSshOverride,
      host: validHost,
      port: validateSshPort(runtimeSshOverride.port),
    };
  }
  const rawHost = process.env.SSH_HOST?.trim() || '';
  const validHost = validateSshHost(rawHost);
  if (!validHost) return null;
  return {
    host: validHost,
    port: validateSshPort(process.env.SSH_PORT),
    username: process.env.SSH_USER?.trim() || '',
    password: process.env.SSH_PASSWORD || '',
    privateKey: process.env.SSH_PRIVATE_KEY || '',
    passphrase: process.env.SSH_PASSPHRASE || '',
    hostFingerprint: process.env.SSH_HOST_FINGERPRINT?.trim() || '',
  };
}

function expandHome(inputPath: string): string {
  if (!inputPath) return '';
  if (inputPath === '~') return os.homedir();
  if (inputPath.startsWith('~/')) return path.join(os.homedir(), inputPath.slice(2));
  return inputPath;
}

function validateSafePathInput(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  if (trimmed.includes('\0')) {
    throw new Error('Directory path contains invalid characters.');
  }
  return trimmed;
}

function validateRutorrentUrl(rawUrl: string): URL | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;

  // Block cloud instance metadata endpoints
  const host = parsed.hostname.toLowerCase();
  if (
    host === '169.254.169.254' ||
    host.startsWith('169.254.') ||
    host === 'metadata.google.internal' ||
    host === 'metadata' ||
    host === '[fd00:ec2::254]' ||
    host.startsWith('[fe80:')
  ) {
    return null;
  }
  return parsed;
}

function getPathsConfig(): PathsRuntimeConfig {
  const dlRaw = runtimePathsOverride?.downloadsDir ?? process.env.TORRENT_DOWNLOADS_DIR?.trim() ?? '~/downloads';
  const tvRaw = runtimePathsOverride?.tvDir ?? process.env.TORRENT_TV_DIR?.trim() ?? '~/TV';
  const mvRaw = runtimePathsOverride?.moviesDir ?? process.env.TORRENT_MOVIES_DIR?.trim() ?? '~/Movies';

  return {
    downloadsDir: path.resolve(expandHome(dlRaw || '~/downloads')),
    tvDir: path.resolve(expandHome(tvRaw || '~/TV')),
    moviesDir: path.resolve(expandHome(mvRaw || '~/Movies')),
  };
}

function getRawPathStrings(): PathsRuntimeConfig {
  return {
    downloadsDir: runtimePathsOverride?.downloadsDir ?? (process.env.TORRENT_DOWNLOADS_DIR?.trim() || '~/downloads'),
    tvDir: runtimePathsOverride?.tvDir ?? (process.env.TORRENT_TV_DIR?.trim() || '~/TV'),
    moviesDir: runtimePathsOverride?.moviesDir ?? (process.env.TORRENT_MOVIES_DIR?.trim() || '~/Movies'),
  };
}

function getRutorrentConfig(): RutorrentRuntimeConfig | null {
  if (runtimeRutorrentOverride) {
    const parsed = validateRutorrentUrl(runtimeRutorrentOverride.url);
    if (!parsed) return null;
    return {
      url: parsed.toString(),
      user: runtimeRutorrentOverride.user,
      pass: runtimeRutorrentOverride.pass,
    };
  }
  const rawUrl = process.env.RUTORRENT_URL?.trim();
  if (!rawUrl) return null;
  const parsed = validateRutorrentUrl(rawUrl);
  if (!parsed) return null;
  return {
    url: parsed.toString(),
    user: process.env.RUTORRENT_USER?.trim() || '',
    pass: process.env.RUTORRENT_PASS || '',
  };
}

// ---------------------------------------------------------------------------
// Passcode Auth (env override or one-time in-memory first-run setup)
// ---------------------------------------------------------------------------

interface StoredHash {
  salt: string;
  hash: string;
}

let claimedPasscodeHash: StoredHash | null = null;
const activeSessions = new Map<string, number>(); // token -> expiresAt ms
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;

function hashPasscode(passcode: string, saltHex?: string): StoredHash {
  const salt = saltHex ? Buffer.from(saltHex, 'hex') : crypto.randomBytes(16);
  const derived = crypto.scryptSync(passcode, salt, 64);
  return {
    salt: salt.toString('hex'),
    hash: derived.toString('hex'),
  };
}

function verifyPasscodeAgainstHash(passcode: string, stored: StoredHash): boolean {
  const candidate = crypto.scryptSync(passcode, Buffer.from(stored.salt, 'hex'), 64);
  const expected = Buffer.from(stored.hash, 'hex');
  if (candidate.length !== expected.length) return false;
  return crypto.timingSafeEqual(candidate, expected);
}

function verifyAdminPasscode(passcode: string): boolean {
  const envPasscode = process.env.SYNCARR_ADMIN_PASSCODE?.trim();
  if (envPasscode) {
    // Compare hashes to avoid length-timing side channels
    const envHash = hashPasscode(envPasscode);
    return verifyPasscodeAgainstHash(passcode, envHash);
  }
  if (!claimedPasscodeHash) return false;
  return verifyPasscodeAgainstHash(passcode, claimedPasscodeHash);
}

function getAuthMode(): 'env' | 'claimed' | 'unconfigured' {
  if (process.env.SYNCARR_ADMIN_PASSCODE?.trim()) return 'env';
  if (claimedPasscodeHash) return 'claimed';
  return 'unconfigured';
}

function issueSessionToken(): string {
  const token = crypto.randomBytes(32).toString('hex');
  activeSessions.set(token, Date.now() + SESSION_TTL_MS);
  return token;
}

function extractBearerToken(req: Request): string | null {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) return null;
  const token = header.slice('Bearer '.length).trim();
  return token || null;
}

function requireAuth(req: Request, res: Response, next: NextFunction) {
  const token = extractBearerToken(req);
  if (!token) {
    res.status(401).json({ error: 'Authentication required for torrent cleanup.' });
    return;
  }
  const expiresAt = activeSessions.get(token);
  if (!expiresAt || expiresAt < Date.now()) {
    if (expiresAt) activeSessions.delete(token);
    res.status(401).json({ error: 'Session expired. Please sign in again.' });
    return;
  }
  next();
}

// ---------------------------------------------------------------------------
// Minimal, Safe XML-RPC Client for ruTorrent / rTorrent
// ---------------------------------------------------------------------------

type XmlRpcValue = string | number | boolean | XmlRpcValue[];

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function decodeXmlEntities(value: string): string {
  return value
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) =>
      String.fromCodePoint(Number.parseInt(hex, 16))
    )
    .replace(/&#(\d+);/g, (_m, dec: string) => String.fromCodePoint(Number.parseInt(dec, 10)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function buildXmlRpcCall(methodName: string, params: string[]): string {
  const paramXml = params
    .map(p => `<param><value><string>${escapeXml(p)}</string></value></param>`)
    .join('');
  return `<?xml version="1.0"?><methodCall><methodName>${escapeXml(
    methodName
  )}</methodName><params>${paramXml}</params></methodCall>`;
}

/**
 * Stack-based XML-RPC value parser supporting nested arrays, strings, ints,
 * doubles, and booleans without using eval or HTML injection.
 */
function parseXmlRpcValue(xml: string): XmlRpcValue {
  const tokenRegex = /<(\/?)(array|data|value|string|i4|i8|int|double|boolean|name|member|struct)(?:\s[^>]*)?>/gi;
  type StackFrame =
    | { kind: 'array'; items: XmlRpcValue[] }
    | { kind: 'value'; hasTyped: boolean; value: XmlRpcValue };

  const stack: StackFrame[] = [];
  let root: XmlRpcValue | undefined;
  let activeScalarTag: string | null = null;
  let scalarStart = 0;

  let match: RegExpExecArray | null;
  while ((match = tokenRegex.exec(xml)) !== null) {
    const isClose = match[1] === '/';
    const tag = match[2].toLowerCase();

    if (tag === 'string' || tag === 'i4' || tag === 'i8' || tag === 'int' || tag === 'double' || tag === 'boolean') {
      if (!isClose) {
        activeScalarTag = tag;
        scalarStart = tokenRegex.lastIndex;
      } else if (activeScalarTag === tag) {
        const rawText = decodeXmlEntities(xml.slice(scalarStart, match.index).trim());
        let parsed: XmlRpcValue = rawText;
        if (tag === 'i4' || tag === 'i8' || tag === 'int' || tag === 'double') {
          const n = Number(rawText);
          parsed = Number.isFinite(n) ? n : 0;
        } else if (tag === 'boolean') {
          parsed = rawText === '1' || rawText.toLowerCase() === 'true';
        }
        const top = stack[stack.length - 1];
        if (top && top.kind === 'value') {
          top.hasTyped = true;
          top.value = parsed;
        }
        activeScalarTag = null;
      }
      continue;
    }

    if (tag === 'array') {
      if (!isClose) {
        stack.push({ kind: 'array', items: [] });
      } else {
        const frame = stack.pop();
        if (frame && frame.kind === 'array') {
          const parent = stack[stack.length - 1];
          if (parent && parent.kind === 'value') {
            parent.hasTyped = true;
            parent.value = frame.items;
          } else {
            root = frame.items;
          }
        }
      }
      continue;
    }

    if (tag === 'value') {
      if (!isClose) {
        stack.push({ kind: 'value', hasTyped: false, value: '' });
      } else {
        const frame = stack.pop();
        if (frame && frame.kind === 'value') {
          const val = frame.hasTyped ? frame.value : '';
          const parent = stack[stack.length - 1];
          if (parent && parent.kind === 'array') {
            parent.items.push(val);
          } else if (!parent) {
            root = val;
          }
        }
      }
    }
  }

  return root ?? '';
}

function parseXmlRpcResponse(xml: string): XmlRpcValue {
  if (/<fault>/i.test(xml)) {
    const faultMatch = xml.match(/<string>([\s\S]*?)<\/string>/i);
    const reason = faultMatch ? decodeXmlEntities(faultMatch[1]) : 'Unknown XML-RPC fault';
    throw new Error(`ruTorrent XML-RPC error: ${reason}`);
  }
  const paramsMatch = xml.match(/<params>([\s\S]*?)<\/params>/i);
  if (!paramsMatch) return [];
  return parseXmlRpcValue(paramsMatch[1]);
}

async function callRutorrent(
  methodName: string,
  params: string[],
  overrideCfg?: RutorrentRuntimeConfig | null
): Promise<XmlRpcValue> {
  const cfg = overrideCfg ?? getRutorrentConfig();
  if (!cfg) {
    throw new Error('RUTORRENT_URL is not configured on the server.');
  }

  const headers: Record<string, string> = {
    'Content-Type': 'text/xml',
    Accept: 'text/xml',
  };
  if (cfg.user || cfg.pass) {
    headers.Authorization = `Basic ${Buffer.from(`${cfg.user}:${cfg.pass}`).toString('base64')}`;
  }

  const res = await fetch(cfg.url, {
    method: 'POST',
    headers,
    body: buildXmlRpcCall(methodName, params),
    signal: AbortSignal.timeout(15000),
  });

  if (!res.ok) {
    throw new Error(`ruTorrent returned HTTP ${res.status} ${res.statusText}`);
  }

  const text = await res.text();
  return parseXmlRpcResponse(text);
}

interface RawTorrent {
  hash: string;
  name: string;
  basePath: string;
  directory: string;
  complete: boolean;
  isMultiFile: boolean;
  sizeBytes: number;
  ratio: number;
  label: string;
}

async function fetchRutorrentTorrents(
  overrideCfg?: RutorrentRuntimeConfig | null
): Promise<RawTorrent[]> {
  const fields = [
    '',
    'main',
    'd.hash=',
    'd.name=',
    'd.base_path=',
    'd.directory=',
    'd.complete=',
    'd.is_multi_file=',
    'd.size_bytes=',
    'd.ratio=',
    'd.custom1=',
  ];

  let result: XmlRpcValue;
  try {
    result = await callRutorrent('d.multicall2', fields, overrideCfg);
  } catch {
    // Fallback for older rTorrent versions without d.multicall2
    result = await callRutorrent('d.multicall', fields.slice(1), overrideCfg);
  }

  if (!Array.isArray(result)) return [];

  return result
    .filter((row): row is XmlRpcValue[] => Array.isArray(row) && row.length >= 9)
    .map(row => ({
      hash: String(row[0] ?? '').toLowerCase(),
      name: String(row[1] ?? ''),
      basePath: String(row[2] ?? ''),
      directory: String(row[3] ?? ''),
      complete: Number(row[4] ?? 0) === 1,
      isMultiFile: Number(row[5] ?? 0) === 1,
      sizeBytes: Number(row[6] ?? 0),
      ratio: Number(row[7] ?? 0) / 1000,
      label: String(row[8] ?? ''),
    }))
    .filter(t => /^[a-f0-9]{40}$/.test(t.hash));
}

interface TorrentFileEntry {
  relativePath: string;
  sizeBytes: number;
}

async function fetchTorrentFiles(hash: string): Promise<TorrentFileEntry[]> {
  if (!/^[a-fA-F0-9]{40}$/.test(hash)) return [];
  const result = await callRutorrent('f.multicall', [hash, '', 'f.path=', 'f.size_bytes=']);
  if (!Array.isArray(result)) return [];
  return result
    .filter((row): row is XmlRpcValue[] => Array.isArray(row) && row.length >= 2)
    .map(row => ({
      relativePath: String(row[0] ?? ''),
      sizeBytes: Number(row[1] ?? 0),
    }))
    .filter(f => f.relativePath.length > 0);
}

// ---------------------------------------------------------------------------
// Safe Filesystem Confinement & Hardlink Indexing
// ---------------------------------------------------------------------------

function isStrictlyInside(targetPath: string, baseDir: string): boolean {
  const normalizedBase = path.resolve(baseDir);
  const normalizedTarget = path.resolve(targetPath);
  return normalizedTarget.startsWith(normalizedBase + path.sep);
}

async function tryRealpath(p: string): Promise<string | null> {
  try {
    return await fs.realpath(p);
  } catch {
    return null;
  }
}

async function dirExists(p: string): Promise<boolean> {
  try {
    const stat = await fs.stat(p);
    return stat.isDirectory();
  } catch {
    return false;
  }
}

const MAX_SCAN_FILES = 50000;
const MAX_SCAN_DEPTH = 8;

async function indexMediaInodes(
  rootDirs: Array<{ kind: 'tv' | 'movies'; dir: string }>
): Promise<Map<string, Array<{ kind: 'tv' | 'movies'; path: string; relativePath: string }>>> {
  const inodeMap = new Map<
    string,
    Array<{ kind: 'tv' | 'movies'; path: string; relativePath: string }>
  >();
  let visited = 0;

  for (const { kind, dir } of rootDirs) {
    const realRoot = await tryRealpath(dir);
    if (!realRoot) continue;

    const stack: Array<{ current: string; depth: number }> = [{ current: realRoot, depth: 0 }];
    while (stack.length > 0 && visited < MAX_SCAN_FILES) {
      const node = stack.pop()!;
      let entries;
      try {
        entries = await fs.readdir(node.current, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const entry of entries) {
        if (visited >= MAX_SCAN_FILES) break;
        const fullPath = path.join(node.current, entry.name);
        if (entry.isSymbolicLink()) continue;

        if (entry.isDirectory()) {
          if (node.depth < MAX_SCAN_DEPTH) {
            stack.push({ current: fullPath, depth: node.depth + 1 });
          }
          continue;
        }

        if (!entry.isFile()) continue;
        visited += 1;

        try {
          const stat = await fs.lstat(fullPath);
          if (!stat.isFile() || stat.isSymbolicLink()) continue;
          const key = `${stat.dev}:${stat.ino}`;
          const list = inodeMap.get(key) ?? [];
          list.push({
            kind,
            path: fullPath,
            relativePath: path.relative(realRoot, fullPath),
          });
          inodeMap.set(key, list);
        } catch {
          // ignore files that vanished mid-scan
        }
      }
    }
  }

  return inodeMap;
}

function resolveCandidateDownloadPath(
  torrent: RawTorrent,
  relativeFilePath: string,
  downloadsRealRoot: string
): string | null {
  // Reject absolute relative paths or null bytes
  if (!relativeFilePath || relativeFilePath.includes('\0') || path.isAbsolute(relativeFilePath)) {
    return null;
  }

  const base = torrent.isMultiFile
    ? torrent.basePath || path.join(torrent.directory, torrent.name)
    : torrent.directory;

  const candidate = path.resolve(base, relativeFilePath);
  if (!isStrictlyInside(candidate, downloadsRealRoot)) {
    return null;
  }
  return candidate;
}

async function pruneEmptyParents(startDir: string, realRoot: string) {
  let current = path.resolve(startDir);
  while (isStrictlyInside(current, realRoot)) {
    try {
      const entries = await fs.readdir(current);
      if (entries.length > 0) break;
      await fs.rmdir(current);
      current = path.dirname(current);
    } catch {
      break;
    }
  }
}

async function buildTorrentDiskDetails(
  torrent: RawTorrent,
  downloadsRealRoot: string | null,
  inodeMap: Map<string, Array<{ kind: 'tv' | 'movies'; path: string; relativePath: string }>>
) {
  const rawFiles = await fetchTorrentFiles(torrent.hash);
  const files = [];
  let totalHardlinksFound = 0;
  let hasExternalHardlinks = false;
  let missingOnDiskCount = 0;

  for (const rf of rawFiles) {
    let existsOnDisk = false;
    let inodeKey: string | null = null;
    let nlink = 0;
    let hardlinks: Array<{ kind: 'tv' | 'movies'; path: string; relativePath: string }> = [];
    let resolvedDownloadPath: string | null = null;

    if (downloadsRealRoot) {
      const candidate = resolveCandidateDownloadPath(torrent, rf.relativePath, downloadsRealRoot);
      if (candidate) {
        const realFile = await tryRealpath(candidate);
        if (realFile && isStrictlyInside(realFile, downloadsRealRoot)) {
          try {
            const stat = await fs.lstat(realFile);
            if (stat.isFile() && !stat.isSymbolicLink()) {
              existsOnDisk = true;
              resolvedDownloadPath = realFile;
              nlink = stat.nlink;
              inodeKey = `${stat.dev}:${stat.ino}`;
              hardlinks = inodeMap.get(inodeKey) ?? [];
              totalHardlinksFound += hardlinks.length;
              if (nlink > 1 + hardlinks.length) {
                hasExternalHardlinks = true;
              }
            }
          } catch {
            // file missing or unreadable
          }
        }
      }
    }

    if (!existsOnDisk) missingOnDiskCount += 1;

    files.push({
      relativePath: rf.relativePath,
      sizeBytes: rf.sizeBytes,
      existsOnDisk,
      downloadPath: resolvedDownloadPath,
      inodeKey,
      nlink,
      hardlinks,
    });
  }

  return {
    hash: torrent.hash,
    name: torrent.name,
    label: torrent.label,
    complete: torrent.complete,
    isMultiFile: torrent.isMultiFile,
    sizeBytes: torrent.sizeBytes,
    ratio: torrent.ratio,
    files,
    totalHardlinksFound,
    hasExternalHardlinks,
    missingOnDiskCount,
  };
}

// ---------------------------------------------------------------------------
// Express App
// ---------------------------------------------------------------------------

async function startServer() {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '1mb' }));

  app.get('/api/cleanup/config-status', async (_req: Request, res: Response) => {
    const rutorrentCfg = getRutorrentConfig();
    const fsMode = getFsMode();
    const sshCfg = getSshConfig();
    const paths = getPathsConfig();

    if (fsMode === 'ssh') {
      res.json({
        authMode: getAuthMode(),
        fsMode,
        sshConfigured: Boolean(sshCfg && sshCfg.username && (sshCfg.password || sshCfg.privateKey)),
        rutorrentConfigured: Boolean(rutorrentCfg),
        directories: {
          downloads: { exists: false },
          tv: { exists: false },
          movies: { exists: false },
        },
      });
      return;
    }

    const [downloadsOk, tvOk, moviesOk] = await Promise.all([
      dirExists(paths.downloadsDir),
      dirExists(paths.tvDir),
      dirExists(paths.moviesDir),
    ]);

    res.json({
      authMode: getAuthMode(),
      fsMode,
      sshConfigured: Boolean(sshCfg && sshCfg.username && (sshCfg.password || sshCfg.privateKey)),
      rutorrentConfigured: Boolean(rutorrentCfg),
      directories: {
        downloads: { exists: downloadsOk },
        tv: { exists: tvOk },
        movies: { exists: moviesOk },
      },
    });
  });

  app.post('/api/auth/setup', (req: Request, res: Response) => {
    if (getAuthMode() !== 'unconfigured') {
      res.status(409).json({ error: 'Admin passcode is already configured.' });
      return;
    }
    const passcode = typeof req.body?.passcode === 'string' ? req.body.passcode : '';
    if (passcode.trim().length < 8) {
      res.status(400).json({ error: 'Choose a passcode with at least 8 characters.' });
      return;
    }
    claimedPasscodeHash = hashPasscode(passcode);
    const token = issueSessionToken();
    res.json({ token });
  });

  app.post('/api/auth/login', (req: Request, res: Response) => {
    if (getAuthMode() === 'unconfigured') {
      res.status(400).json({ error: 'Admin passcode has not been set up yet.' });
      return;
    }
    const passcode = typeof req.body?.passcode === 'string' ? req.body.passcode : '';
    if (!passcode || !verifyAdminPasscode(passcode)) {
      res.status(401).json({ error: 'Invalid passcode.' });
      return;
    }
    const token = issueSessionToken();
    res.json({ token });
  });

  app.post('/api/auth/logout', (req: Request, res: Response) => {
    const token = extractBearerToken(req);
    if (token) activeSessions.delete(token);
    res.json({ ok: true });
  });

  async function inspectDirectory(rawPath: string) {
    const resolvedPath = path.resolve(expandHome(rawPath));
    try {
      const stat = await fs.stat(resolvedPath);
      if (!stat.isDirectory()) {
        return {
          path: rawPath,
          resolvedPath,
          exists: false,
          readable: false,
          writable: false,
          error: 'Path exists but is not a directory.',
        };
      }
      let readable = false;
      let writable = false;
      try {
        await fs.access(resolvedPath, fs.constants.R_OK);
        readable = true;
      } catch {
        // not readable
      }
      try {
        await fs.access(resolvedPath, fs.constants.W_OK);
        writable = true;
      } catch {
        // not writable
      }
      return {
        path: rawPath,
        resolvedPath,
        exists: true,
        readable,
        writable,
        ...(!readable || !writable
          ? { error: !readable ? 'Directory is not readable.' : 'Directory is read-only (cannot delete files).' }
          : {}),
      };
    } catch {
      return {
        path: rawPath,
        resolvedPath,
        exists: false,
        readable: false,
        writable: false,
        error: 'Directory not found on this server.',
      };
    }
  }

  app.get('/api/cleanup/settings', requireAuth, (_req: Request, res: Response) => {
    const rtCfg = getRutorrentConfig();
    const sshCfg = getSshConfig();
    const rawPaths = getRawPathStrings();
    const isRuntime = Boolean(
      runtimeRutorrentOverride || runtimePathsOverride || runtimeFsModeOverride || runtimeSshOverride
    );
    res.json({
      fsMode: getFsMode(),
      rutorrentUrl: runtimeRutorrentOverride?.url ?? (process.env.RUTORRENT_URL?.trim() || ''),
      rutorrentUser: runtimeRutorrentOverride?.user ?? (process.env.RUTORRENT_USER?.trim() || ''),
      hasPassword: Boolean(rtCfg?.pass),
      downloadsDir: rawPaths.downloadsDir,
      tvDir: rawPaths.tvDir,
      moviesDir: rawPaths.moviesDir,
      sshHost: runtimeSshOverride?.host ?? (process.env.SSH_HOST?.trim() || ''),
      sshPort: runtimeSshOverride?.port ?? validateSshPort(process.env.SSH_PORT),
      sshUser: runtimeSshOverride?.username ?? (process.env.SSH_USER?.trim() || ''),
      hasSshPassword: Boolean(sshCfg?.password),
      hasSshPrivateKey: Boolean(sshCfg?.privateKey),
      hasSshPassphrase: Boolean(sshCfg?.passphrase),
      sshHostFingerprint:
        runtimeSshOverride?.hostFingerprint ?? (process.env.SSH_HOST_FINGERPRINT?.trim() || ''),
      source: isRuntime ? 'runtime' : 'env',
    });
  });

  app.post('/api/cleanup/settings', requireAuth, (req: Request, res: Response) => {
    try {
      const fsMode: FsMode = req.body?.fsMode === 'ssh' ? 'ssh' : 'local';
      const urlInput = typeof req.body?.rutorrentUrl === 'string' ? req.body.rutorrentUrl.trim() : '';
      const userInput = typeof req.body?.rutorrentUser === 'string' ? req.body.rutorrentUser.trim() : '';
      const passInput = typeof req.body?.rutorrentPass === 'string' ? req.body.rutorrentPass : '';
      const keepExistingPassword = req.body?.keepExistingPassword === true;

      if (urlInput) {
        const parsed = validateRutorrentUrl(urlInput);
        if (!parsed) {
          res.status(400).json({
            error: 'Enter a valid http:// or https:// ruTorrent RPC URL (cloud metadata hosts are blocked).',
          });
          return;
        }
      }

      const sshHostRaw = typeof req.body?.sshHost === 'string' ? req.body.sshHost.trim() : '';
      const sshPort = validateSshPort(req.body?.sshPort);
      const sshUser = typeof req.body?.sshUser === 'string' ? req.body.sshUser.trim() : '';
      const sshPasswordInput = typeof req.body?.sshPassword === 'string' ? req.body.sshPassword : '';
      const sshPrivateKeyInput = typeof req.body?.sshPrivateKey === 'string' ? req.body.sshPrivateKey : '';
      const sshPassphraseInput = typeof req.body?.sshPassphrase === 'string' ? req.body.sshPassphrase : '';
      const sshHostFingerprint =
        typeof req.body?.sshHostFingerprint === 'string' ? req.body.sshHostFingerprint.trim() : '';

      const keepExistingSshPassword = req.body?.keepExistingSshPassword === true;
      const keepExistingSshKey = req.body?.keepExistingSshKey === true;
      const keepExistingSshPassphrase = req.body?.keepExistingSshPassphrase === true;

      if (sshHostRaw && !validateSshHost(sshHostRaw)) {
        res.status(400).json({
          error: 'Enter a valid SSH hostname or IP address (cloud metadata hosts are blocked).',
        });
        return;
      }

      const existingRt = getRutorrentConfig();
      const nextPass = passInput || (keepExistingPassword ? existingRt?.pass || '' : '');

      const existingSsh = getSshConfig();
      const nextSshPassword =
        sshPasswordInput || (keepExistingSshPassword ? existingSsh?.password || '' : '');
      const nextSshKey =
        sshPrivateKeyInput || (keepExistingSshKey ? existingSsh?.privateKey || '' : '');
      const nextSshPassphrase =
        sshPassphraseInput || (keepExistingSshPassphrase ? existingSsh?.passphrase || '' : '');

      runtimeFsModeOverride = fsMode;
      runtimeRutorrentOverride = urlInput
        ? { url: urlInput, user: userInput, pass: nextPass }
        : null;
      runtimeSshOverride = sshHostRaw
        ? {
            host: sshHostRaw,
            port: sshPort,
            username: sshUser,
            password: nextSshPassword,
            privateKey: nextSshKey,
            passphrase: nextSshPassphrase,
            hostFingerprint: sshHostFingerprint,
          }
        : null;

      const downloadsDir = validateSafePathInput(req.body?.downloadsDir, '~/downloads');
      const tvDir = validateSafePathInput(req.body?.tvDir, '~/TV');
      const moviesDir = validateSafePathInput(req.body?.moviesDir, '~/Movies');
      runtimePathsOverride = { downloadsDir, tvDir, moviesDir };

      res.json({
        ok: true,
        fsMode,
        rutorrentUrl: runtimeRutorrentOverride?.url ?? '',
        rutorrentUser: runtimeRutorrentOverride?.user ?? '',
        hasPassword: Boolean(runtimeRutorrentOverride?.pass),
        downloadsDir,
        tvDir,
        moviesDir,
        sshHost: runtimeSshOverride?.host ?? '',
        sshPort: runtimeSshOverride?.port ?? 22,
        sshUser: runtimeSshOverride?.username ?? '',
        hasSshPassword: Boolean(runtimeSshOverride?.password),
        hasSshPrivateKey: Boolean(runtimeSshOverride?.privateKey),
        hasSshPassphrase: Boolean(runtimeSshOverride?.passphrase),
        sshHostFingerprint: runtimeSshOverride?.hostFingerprint ?? '',
        source: 'runtime',
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to save settings.';
      res.status(400).json({ error: message });
    }
  });

  app.post('/api/cleanup/test', requireAuth, async (req: Request, res: Response) => {
    try {
      const fsMode: FsMode = req.body?.fsMode === 'ssh' ? 'ssh' : 'local';
      const urlInput = typeof req.body?.rutorrentUrl === 'string' ? req.body.rutorrentUrl.trim() : '';
      const userInput = typeof req.body?.rutorrentUser === 'string' ? req.body.rutorrentUser.trim() : '';
      const passInput = typeof req.body?.rutorrentPass === 'string' ? req.body.rutorrentPass : '';
      const keepExistingPassword = req.body?.keepExistingPassword === true;

      const downloadsDir = validateSafePathInput(req.body?.downloadsDir, '~/downloads');
      const tvDir = validateSafePathInput(req.body?.tvDir, '~/TV');
      const moviesDir = validateSafePathInput(req.body?.moviesDir, '~/Movies');

      let rutorrentResult: { ok: boolean; torrentCount?: number; error?: string };
      if (!urlInput) {
        rutorrentResult = { ok: false, error: 'Enter a ruTorrent XML-RPC URL to test.' };
      } else {
        const parsed = validateRutorrentUrl(urlInput);
        if (!parsed) {
          rutorrentResult = {
            ok: false,
            error: 'Enter a valid http:// or https:// URL (cloud metadata hosts are blocked).',
          };
        } else {
          const existingRt = getRutorrentConfig();
          const passToUse = passInput || (keepExistingPassword ? existingRt?.pass || '' : '');
          try {
            const torrents = await fetchRutorrentTorrents({
              url: parsed.toString(),
              user: userInput,
              pass: passToUse,
            });
            rutorrentResult = { ok: true, torrentCount: torrents.length };
          } catch (err) {
            rutorrentResult = {
              ok: false,
              error: err instanceof Error ? err.message : 'Unable to reach ruTorrent XML-RPC endpoint.',
            };
          }
        }
      }

      if (fsMode === 'ssh') {
        const sshHostRaw = typeof req.body?.sshHost === 'string' ? req.body.sshHost.trim() : '';
        const sshPort = validateSshPort(req.body?.sshPort);
        const sshUser = typeof req.body?.sshUser === 'string' ? req.body.sshUser.trim() : '';
        const sshPasswordInput = typeof req.body?.sshPassword === 'string' ? req.body.sshPassword : '';
        const sshPrivateKeyInput = typeof req.body?.sshPrivateKey === 'string' ? req.body.sshPrivateKey : '';
        const sshPassphraseInput = typeof req.body?.sshPassphrase === 'string' ? req.body.sshPassphrase : '';
        const sshHostFingerprint =
          typeof req.body?.sshHostFingerprint === 'string' ? req.body.sshHostFingerprint.trim() : '';

        const existingSsh = getSshConfig();
        const sshCfg: SshConnectionConfig = {
          host: sshHostRaw,
          port: sshPort,
          username: sshUser,
          password:
            sshPasswordInput || (req.body?.keepExistingSshPassword === true ? existingSsh?.password || '' : ''),
          privateKey:
            sshPrivateKeyInput || (req.body?.keepExistingSshKey === true ? existingSsh?.privateKey || '' : ''),
          passphrase:
            sshPassphraseInput || (req.body?.keepExistingSshPassphrase === true ? existingSsh?.passphrase || '' : ''),
          hostFingerprint: sshHostFingerprint,
        };

        try {
          const sshRes = await testSshConnectionAndDirs(sshCfg, {
            downloads: downloadsDir,
            tv: tvDir,
            movies: moviesDir,
          });
          res.json({
            fsMode: 'ssh',
            rutorrent: rutorrentResult,
            ssh: {
              ok: true,
              hostFingerprint: sshRes.hostFingerprint,
            },
            directories: sshRes.directories,
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'SSH connection test failed.';
          const failDir = (p: string) => ({
            path: p,
            resolvedPath: p,
            exists: false,
            readable: false,
            writable: false,
            error: 'SSH connection failed.',
          });
          res.json({
            fsMode: 'ssh',
            rutorrent: rutorrentResult,
            ssh: { ok: false, error: msg },
            directories: {
              downloads: failDir(downloadsDir),
              tv: failDir(tvDir),
              movies: failDir(moviesDir),
            },
          });
        }
        return;
      }

      const [downloads, tv, movies] = await Promise.all([
        inspectDirectory(downloadsDir),
        inspectDirectory(tvDir),
        inspectDirectory(moviesDir),
      ]);

      res.json({
        fsMode: 'local',
        rutorrent: rutorrentResult,
        directories: { downloads, tv, movies },
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Test failed.';
      res.status(400).json({ error: message });
    }
  });

  app.get('/api/cleanup/scan', requireAuth, async (_req: Request, res: Response) => {
    try {
      const cfg = getRutorrentConfig();
      if (!cfg) {
        res.status(400).json({
          error: 'RUTORRENT_URL is not configured. Open Setup & Test to configure it.',
        });
        return;
      }

      const fsMode = getFsMode();
      if (fsMode === 'ssh') {
        const sshCfg = getSshConfig();
        if (!sshCfg || !sshCfg.username || (!sshCfg.password && !sshCfg.privateKey)) {
          res.status(400).json({
            error: 'SSH mode is enabled, but SSH credentials are incomplete. Open Setup & Test.',
          });
          return;
        }

        const rawPaths = getRawPathStrings();
        const rawTorrents = await fetchRutorrentTorrents();
        const torrentInputs = await Promise.all(
          rawTorrents.map(async t => ({
            hash: t.hash,
            name: t.name,
            label: t.label,
            complete: t.complete,
            isMultiFile: t.isMultiFile,
            sizeBytes: t.sizeBytes,
            ratio: t.ratio,
            basePath: t.basePath,
            directory: t.directory,
            files: await fetchTorrentFiles(t.hash),
          }))
        );

        const sshScan = await scanTorrentsViaSsh(sshCfg, rawPaths, torrentInputs);
        res.json({
          scannedAt: new Date().toISOString(),
          fsMode: 'ssh',
          diskAvailable: sshScan.diskAvailable,
          torrents: sshScan.torrents,
        });
        return;
      }

      const paths = getPathsConfig();
      const [downloadsRealRoot, inodeMap, rawTorrents] = await Promise.all([
        tryRealpath(paths.downloadsDir),
        indexMediaInodes([
          { kind: 'tv', dir: paths.tvDir },
          { kind: 'movies', dir: paths.moviesDir },
        ]),
        fetchRutorrentTorrents(),
      ]);

      const torrents = [];
      for (const t of rawTorrents) {
        torrents.push(await buildTorrentDiskDetails(t, downloadsRealRoot, inodeMap));
      }

      res.json({
        scannedAt: new Date().toISOString(),
        fsMode: 'local',
        diskAvailable: Boolean(downloadsRealRoot),
        torrents,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to scan ruTorrent and disk.';
      res.status(502).json({ error: message });
    }
  });

  app.post('/api/cleanup/remove', requireAuth, async (req: Request, res: Response) => {
    const confirmDelete = req.body?.confirmDelete === true;
    const items = Array.isArray(req.body?.torrents) ? req.body.torrents : [];

    if (!confirmDelete) {
      res.status(400).json({ error: 'Explicit confirmation is required to delete torrents and files.' });
      return;
    }
    if (items.length === 0) {
      res.status(400).json({ error: 'No torrents specified for removal.' });
      return;
    }

    try {
      const cfg = getRutorrentConfig();
      if (!cfg) {
        res.status(400).json({ error: 'RUTORRENT_URL is not configured on the server.' });
        return;
      }

      const fsMode = getFsMode();
      const rawTorrents = await fetchRutorrentTorrents();
      const torrentByHash = new Map(rawTorrents.map(t => [t.hash, t]));
      const results = [];

      const eraseFromRutorrent = async (hash: string, withDeleteData: boolean) => {
        if (withDeleteData) {
          // Matches ruTorrent's erasedata plugin ("Remove and delete data") when configured in .rtorrent.rc
          await callRutorrent('d.custom5.set', [hash, '1']).catch(() => {});
        }
        await callRutorrent('d.erase', [hash]);
        if (withDeleteData) {
          await new Promise(resolve => setTimeout(resolve, 500));
        }
      };

      if (fsMode === 'ssh') {
        const sshCfg = getSshConfig();
        if (!sshCfg || !sshCfg.username || (!sshCfg.password && !sshCfg.privateKey)) {
          res.status(400).json({
            error: 'SSH mode is enabled, but SSH credentials are incomplete.',
          });
          return;
        }
        const rawPaths = getRawPathStrings();

        for (const item of items) {
          const hash = typeof item?.hash === 'string' ? item.hash.toLowerCase() : '';
          const deleteDownloads = item?.deleteDownloads !== false;
          const deleteHardlinks = item?.deleteHardlinks !== false;

          if (!/^[a-f0-9]{40}$/.test(hash)) {
            results.push({ hash, ok: false, error: 'Invalid torrent hash.' });
            continue;
          }

          const torrent = torrentByHash.get(hash);
          if (!torrent) {
            results.push({ hash, ok: false, error: 'Torrent not found in ruTorrent.' });
            continue;
          }

          try {
            const torrentFiles = await fetchTorrentFiles(hash);
            const torrentInput = {
              hash: torrent.hash,
              name: torrent.name,
              label: torrent.label,
              complete: torrent.complete,
              isMultiFile: torrent.isMultiFile,
              sizeBytes: torrent.sizeBytes,
              ratio: torrent.ratio,
              basePath: torrent.basePath,
              directory: torrent.directory,
              files: torrentFiles,
            };

            // 1. Snapshot exact inode-matched hardlink & download paths BEFORE ruTorrent erases data
            const preScan = await scanTorrentsViaSsh(sshCfg, rawPaths, [torrentInput]);
            const preDetails = preScan.torrents[0];
            const expectedDownloadPaths: string[] = [];
            const expectedHardlinkTargets: Array<{ kind: 'tv' | 'movies'; path: string }> = [];
            if (preDetails) {
              for (const f of preDetails.files) {
                if (f.downloadPath) expectedDownloadPaths.push(f.downloadPath);
                if (deleteHardlinks) {
                  for (const lnk of f.hardlinks) {
                    expectedHardlinkTargets.push({ kind: lnk.kind, path: lnk.path });
                  }
                }
              }
            }

            // 2. Remove torrent from ruTorrent using "remove and delete data"
            await eraseFromRutorrent(hash, deleteDownloads);

            // 3. Remove hardlinks in ~/TV & ~/Movies (and any leftover downloads), then verify both are gone over SSH
            const sshRemoved = await removeTorrentFilesViaSsh(
              sshCfg,
              rawPaths,
              torrentInput,
              deleteDownloads,
              deleteHardlinks,
              { expectedDownloadPaths, expectedHardlinkTargets }
            );

            results.push({
              hash,
              name: torrent.name,
              ok: true,
              torrentRemoved: true,
              deletedDownloadFiles: sshRemoved.deletedDownloadFiles,
              remainingDownloadFiles: sshRemoved.remainingDownloadFiles,
              verifiedDownloadsGone: sshRemoved.verifiedDownloadsGone,
              deletedHardlinkFiles: sshRemoved.deletedHardlinkFiles,
              remainingHardlinkFiles: sshRemoved.remainingHardlinkFiles,
              verifiedHardlinksGone: sshRemoved.verifiedHardlinksGone,
            });
          } catch (err) {
            const message = err instanceof Error ? err.message : 'Remote removal failed.';
            results.push({ hash, name: torrent.name, ok: false, error: message });
          }
        }

        res.json({ results });
        return;
      }

      const paths = getPathsConfig();
      const [downloadsRealRoot, tvRealRoot, moviesRealRoot, inodeMap] = await Promise.all([
        tryRealpath(paths.downloadsDir),
        tryRealpath(paths.tvDir),
        tryRealpath(paths.moviesDir),
        indexMediaInodes([
          { kind: 'tv', dir: paths.tvDir },
          { kind: 'movies', dir: paths.moviesDir },
        ]),
      ]);

      for (const item of items) {
        const hash = typeof item?.hash === 'string' ? item.hash.toLowerCase() : '';
        const deleteDownloads = item?.deleteDownloads !== false;
        const deleteHardlinks = item?.deleteHardlinks !== false;

        if (!/^[a-f0-9]{40}$/.test(hash)) {
          results.push({ hash, ok: false, error: 'Invalid torrent hash.' });
          continue;
        }

        const torrent = torrentByHash.get(hash);
        if (!torrent) {
          results.push({ hash, ok: false, error: 'Torrent not found in ruTorrent.' });
          continue;
        }

        try {
          const details = await buildTorrentDiskDetails(torrent, downloadsRealRoot, inodeMap);

          const downloadPathsSnapshot: string[] = [];
          const hardlinkFilesToDelete: Array<{ path: string; root: string }> = [];

          for (const file of details.files) {
            if (file.downloadPath && downloadsRealRoot) {
              if (isStrictlyInside(file.downloadPath, downloadsRealRoot)) {
                downloadPathsSnapshot.push(file.downloadPath);
              }
            }
            if (deleteHardlinks) {
              for (const link of file.hardlinks) {
                const root = link.kind === 'tv' ? tvRealRoot : moviesRealRoot;
                if (root && isStrictlyInside(link.path, root)) {
                  hardlinkFilesToDelete.push({ path: link.path, root });
                }
              }
            }
          }

          // 1. Remove torrent entry from ruTorrent (with erasedata flag when requested)
          await eraseFromRutorrent(hash, deleteDownloads);

          // 2. Verify/remove physical download files strictly inside downloadsDir
          let deletedDownloadFiles = 0;
          let remainingDownloadFiles = 0;
          if (downloadsRealRoot) {
            for (const filePath of new Set(downloadPathsSnapshot)) {
              const realTarget = await tryRealpath(filePath);
              if (realTarget && isStrictlyInside(realTarget, downloadsRealRoot)) {
                if (deleteDownloads) {
                  await fs.unlink(realTarget);
                  const stillThere = await tryRealpath(realTarget);
                  if (stillThere) {
                    remainingDownloadFiles += 1;
                  } else {
                    deletedDownloadFiles += 1;
                    await pruneEmptyParents(path.dirname(realTarget), downloadsRealRoot);
                  }
                } else {
                  remainingDownloadFiles += 1;
                }
              }
            }
          }

          // 3. Remove matching inode hardlinks strictly inside TV / Movies dirs and verify gone
          let deletedHardlinkFiles = 0;
          let remainingHardlinkFiles = 0;
          const seenLinks = new Set<string>();
          for (const link of hardlinkFilesToDelete) {
            if (seenLinks.has(link.path)) continue;
            seenLinks.add(link.path);
            const realTarget = await tryRealpath(link.path);
            if (realTarget && isStrictlyInside(realTarget, link.root)) {
              await fs.unlink(realTarget);
              const stillThere = await tryRealpath(realTarget);
              if (stillThere) {
                remainingHardlinkFiles += 1;
              } else {
                deletedHardlinkFiles += 1;
                await pruneEmptyParents(path.dirname(realTarget), link.root);
              }
            }
          }

          results.push({
            hash,
            name: torrent.name,
            ok: true,
            torrentRemoved: true,
            deletedDownloadFiles,
            remainingDownloadFiles,
            verifiedDownloadsGone: remainingDownloadFiles === 0,
            deletedHardlinkFiles,
            remainingHardlinkFiles,
            verifiedHardlinksGone: remainingHardlinkFiles === 0,
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : 'Removal failed.';
          results.push({ hash, name: torrent.name, ok: false, error: message });
        }
      }

      res.json({ results });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Cleanup failed.';
      res.status(500).json({ error: message });
    }
  });

  if (!IS_PROD) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve('dist');
    app.use(express.static(distDir));
    app.get('*', (req: Request, res: Response, next: NextFunction) => {
      if (req.path.startsWith('/api/')) {
        next();
        return;
      }
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`SyncArr server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch(err => {
  console.error('Failed to start SyncArr server:', err);
  process.exit(1);
});
