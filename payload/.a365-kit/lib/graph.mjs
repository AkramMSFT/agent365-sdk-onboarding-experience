// Shared by the kit's Microsoft Graph tools: the az sign-in, a small Graph client and the
// errors they report.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const GRAPH = 'https://graph.microsoft.com';
export const GRAPH_APP_ID = '00000003-0000-0000-c000-000000000000';
export const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class UsageError extends Error {}
export class GraphError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

export function readJson(file) {
  if (!fs.existsSync(file)) return null;
  return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
}

// cmd.exe looks in the current folder before PATH, so an az.cmd in an untrusted project would
// run instead of the Azure CLI. Only absolute PATH entries are searched.
export function findWindowsAz(env = process.env, exists = fs.existsSync) {
  for (const dir of (env.PATH ?? env.Path ?? '').split(';')) {
    if (!dir || !path.win32.isAbsolute(dir)) continue;
    for (const name of ['az.cmd', 'az.exe']) {
      const candidate = path.win32.join(dir, name);
      if (exists(candidate)) return candidate;
    }
  }
  return null;
}

// Every argument is a constant or a validated GUID, so the Windows shell form (needed to run
// az.cmd) receives nothing it could interpret.
function az(args) {
  let r;
  if (process.platform === 'win32') {
    const exe = findWindowsAz();
    if (!exe) return { ok: false, out: '' };
    r = spawnSync(`"${exe}" ${args.join(' ')}`, { encoding: 'utf8', shell: true, timeout: 60_000 });
  } else {
    r = spawnSync('az', args, { encoding: 'utf8', timeout: 60_000 });
  }
  return { ok: r.status === 0, out: (r.stdout ?? '').trim() };
}

export function azTenant() {
  const r = az(['account', 'show', '--query', 'tenantId', '-o', 'tsv']);
  if (!r.ok || !GUID.test(r.out)) throw new UsageError('No tenant id in a365.config.json and az is not signed in. Pass --tenant, or run: az login');
  return r.out;
}

export function azToken(tenant) {
  if (!GUID.test(tenant ?? '')) throw new UsageError(`tenant is not a GUID: ${tenant}`);
  const r = az(['account', 'get-access-token', '--resource-type', 'ms-graph', '--tenant', tenant, '--query', 'accessToken', '-o', 'tsv']);
  if (!r.ok || !r.out) {
    throw new UsageError(`Could not get a Microsoft Graph token from az. Sign in as an administrator first:\n  az login --tenant ${tenant}`);
  }
  return r.out;
}

export function tokenClaims(token) {
  try {
    return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
  } catch { return {}; }
}

export function graphClient(token, fetchImpl) {
  const call = async (method, url, body, headers = {}) => {
    const res = await fetchImpl(GRAPH + url, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    const json = text ? (() => { try { return JSON.parse(text); } catch { return {}; } })() : {};
    if (!res.ok) throw new GraphError(res.status, json?.error?.code ?? '', json?.error?.message ?? `HTTP ${res.status}`);
    return json;
  };
  return {
    get: (u, headers) => call('GET', u, undefined, headers),
    post: (u, b) => call('POST', u, b),
    patch: (u, b) => call('PATCH', u, b),
  };
}

export const q = s => encodeURIComponent(s);

// Real paths on both sides, so a symlinked or junctioned launch path still counts as direct.
export function launchedDirectly(moduleUrl) {
  try { return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(moduleUrl)); } catch { return false; }
}
