import dns from 'node:dns/promises';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type { NextFunction, Request, Response } from 'express';
import { getApp, getApps, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';

const firebaseConfigPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
let firebaseProjectId = '';

if (fs.existsSync(firebaseConfigPath)) {
  try {
    const raw = JSON.parse(fs.readFileSync(firebaseConfigPath, 'utf-8'));
    if (typeof raw.projectId === 'string' && raw.projectId !== 'remixed-project-id') {
      firebaseProjectId = raw.projectId;
    }
  } catch {
    // Config missing or malformed; handled gracefully in auth verification
  }
}

export const isFirebaseConfigured = Boolean(firebaseProjectId);

function getAdminAuth() {
  if (!firebaseProjectId) {
    throw new Error('Firebase projectId is not configured.');
  }
  const app = getApps().length ? getApp() : initializeApp({ projectId: firebaseProjectId });
  return getAuth(app);
}

export interface AuthenticatedRequest extends Request {
  user?: {
    uid: string;
    email?: string;
    emailVerified: boolean;
  };
}

export async function requireAuth(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Authentication required. Please sign in.' });
    return;
  }

  const token = authHeader.slice('Bearer '.length).trim();
  if (!token || token.length > 8192) {
    res.status(401).json({ error: 'Invalid authentication token.' });
    return;
  }

  if (!isFirebaseConfigured) {
    res.status(503).json({ error: 'Firebase authentication is not configured.' });
    return;
  }

  try {
    const decoded = await getAdminAuth().verifyIdToken(token);
    req.user = {
      uid: decoded.uid,
      email: decoded.email,
      emailVerified: Boolean(decoded.email_verified),
    };
    next();
  } catch {
    res.status(401).json({ error: 'Session expired or invalid token. Please sign in again.' });
  }
}

// In-memory sliding window rate limiter per user + bucket
const rateBuckets = new Map<string, number[]>();

export function rateLimit(bucket: string, maxRequests: number, windowMs: number) {
  return (req: AuthenticatedRequest, res: Response, next: NextFunction): void => {
    const uid = req.user?.uid || req.ip || 'anon';
    const key = `${bucket}:${uid}`;
    const now = Date.now();
    const history = (rateBuckets.get(key) || []).filter((ts) => now - ts < windowMs);
    if (history.length >= maxRequests) {
      res.status(429).json({
        error: 'Rate limit reached for this operation. Please wait a moment and try again.',
      });
      return;
    }
    history.push(now);
    rateBuckets.set(key, history);
    next();
  };
}

export const BASE_DATA_DIR = path.resolve(process.cwd(), '.data');
export const EVIDENCE_BASE_DIR = path.resolve(BASE_DATA_DIR, 'evidence');
export const REPORTS_BASE_DIR = path.resolve(BASE_DATA_DIR, 'reports');

export function ensureDataDirectories(): void {
  fs.mkdirSync(EVIDENCE_BASE_DIR, { recursive: true });
  fs.mkdirSync(REPORTS_BASE_DIR, { recursive: true });
}

export function isValidSafeId(id: string): boolean {
  return typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id);
}

export function resolveSafeSubpath(baseDir: string, ...segments: string[]): string {
  for (const seg of segments) {
    if (!seg || seg.includes('..') || seg.includes('/') || seg.includes('\\')) {
      throw new Error('Invalid path segment');
    }
  }
  const resolved = path.resolve(baseDir, ...segments);
  const normalizedBase = baseDir.endsWith(path.sep) ? baseDir : baseDir + path.sep;
  if (!resolved.startsWith(normalizedBase)) {
    throw new Error('Path traversal rejected');
  }
  return resolved;
}

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'ip6-localhost',
  'ip6-loopback',
  'metadata',
  'metadata.google.internal',
  'instance-data',
]);

function ipv4ToInt(ip: string): number {
  const parts = ip.split('.').map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return -1;
  }
  return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
}

function inCidr4(ipInt: number, baseIp: string, prefixLen: number): boolean {
  const baseInt = ipv4ToInt(baseIp);
  if (baseInt === -1 || ipInt === -1) return true;
  const mask = prefixLen === 0 ? 0 : (~0 << (32 - prefixLen)) >>> 0;
  return (ipInt & mask) === (baseInt & mask);
}

export function isPublicIpAddress(ip: string): boolean {
  const clean = ip.trim().toLowerCase();
  const kind = net.isIP(clean);
  if (kind === 4) {
    const num = ipv4ToInt(clean);
    if (num === -1) return false;
    const blockedRanges: Array<[string, number]> = [
      ['0.0.0.0', 8],
      ['10.0.0.0', 8],
      ['100.64.0.0', 10],
      ['127.0.0.0', 8],
      ['169.254.0.0', 16],
      ['172.16.0.0', 12],
      ['192.0.0.0', 24],
      ['192.0.2.0', 24],
      ['192.88.99.0', 24],
      ['192.168.0.0', 16],
      ['198.18.0.0', 15],
      ['198.51.100.0', 24],
      ['203.0.113.0', 24],
      ['224.0.0.0', 4],
      ['240.0.0.0', 4],
    ];
    return !blockedRanges.some(([base, mask]) => inCidr4(num, base, mask));
  }

  if (kind === 6) {
    if (clean === '::' || clean === '::1') return false;
    if (clean.startsWith('::ffff:')) {
      const mappedV4 = clean.slice('::ffff:'.length);
      if (net.isIP(mappedV4) === 4) {
        return isPublicIpAddress(mappedV4);
      }
      return false;
    }
    // Block ULA (fc00::/7), link-local (fe80::/10), multicast (ff00::/8)
    const firstHex = clean.split(':')[0] || '';
    const firstWord = parseInt(firstHex || '0', 16);
    if (Number.isNaN(firstWord)) return false;
    if ((firstWord & 0xfe00) === 0xfc00) return false;
    if ((firstWord & 0xffc0) === 0xfe80) return false;
    if ((firstWord & 0xff00) === 0xff00) return false;
    return true;
  }

  return false;
}

export interface ValidatedTarget {
  normalizedUrl: string;
  hostname: string;
  origin: string;
  resolvedIps: string[];
}

export async function validateAndResolveTargetUrl(rawUrl: string): Promise<ValidatedTarget> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error('Please enter a valid URL starting with https:// or http://.');
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('Only http:// and https:// website URLs are permitted.');
  }

  if (parsed.username || parsed.password) {
    throw new Error('Embedded URL credentials are not permitted.');
  }

  const hostname = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  if (!hostname || hostname.length > 253) {
    throw new Error('Invalid website hostname.');
  }

  if (
    BLOCKED_HOSTNAMES.has(hostname) ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal') ||
    hostname.endsWith('.arpa')
  ) {
    throw new Error('Testing localhost, internal networks, or cloud metadata endpoints is strictly blocked.');
  }

  // Reject direct IP literals that are non-public
  if (net.isIP(hostname) !== 0) {
    if (!isPublicIpAddress(hostname)) {
      throw new Error('Private, loopback, and link-local IP addresses are blocked for security.');
    }
    return {
      normalizedUrl: parsed.toString(),
      hostname,
      origin: parsed.origin,
      resolvedIps: [hostname],
    };
  }

  let records: Array<{ address: string; family: number }>;
  try {
    records = await dns.lookup(hostname, { all: true, verbatim: true });
  } catch {
    throw new Error(`Could not resolve DNS for "${hostname}". Verify the domain name is public and reachable.`);
  }

  if (!records || records.length === 0) {
    throw new Error(`DNS lookup returned no addresses for "${hostname}".`);
  }

  const resolvedIps: string[] = [];
  for (const record of records) {
    if (!isPublicIpAddress(record.address)) {
      throw new Error(
        `Blocked target "${hostname}" because it resolves to a private or restricted network address.`,
      );
    }
    resolvedIps.push(record.address);
  }

  return {
    normalizedUrl: parsed.toString(),
    hostname,
    origin: parsed.origin,
    resolvedIps,
  };
}
