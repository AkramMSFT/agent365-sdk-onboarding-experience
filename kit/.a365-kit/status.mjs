#!/usr/bin/env node
// Read-only summary of where a project stands in Agent 365 onboarding: what the a365 CLI
// recorded, how the code exports telemetry, and, when az is signed in, what the tenant holds.
// It never changes the project or the tenant.
import fs from 'node:fs';
import path from 'node:path';
import {
  GUID, UsageError, GraphError, readJson, azTenant, azToken, tokenClaims, graphClient, q, launchedDirectly,
} from './lib/graph.mjs';

export const EXIT = { ok: 0, usage: 2, attention: 3 };
const OBSERVABILITY_APP_ID = '9b975845-388f-4429-889e-eab1ef63949c';
const OTEL_WRITE = 'Agent365.Observability.OtelWrite';

const HELP = `Usage: node .a365-kit/status.mjs [--offline] [--config-dir DIR] [--json]

Shows where this project stands in Agent 365 onboarding, and the next step for anything that
needs attention. Reads only: it changes nothing in the project or the tenant.

  --offline         Read only the project; do not sign in or call Microsoft Graph.
  --config-dir DIR  Folder holding the a365 config files and the agent's source. Default: .
  --json            Print the result as JSON.

Exit codes: 0 nothing needs attention, 2 usage or sign-in problem, 3 something needs attention.
`;

export function parseArgs(argv) {
  const o = { offline: false, json: false, configDir: '.' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') o.help = true;
    else if (a === '--offline') o.offline = true;
    else if (a === '--json') o.json = true;
    else if (a === '--config-dir') {
      if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) throw new UsageError('--config-dir needs a value');
      o.configDir = argv[++i];
    } else throw new UsageError(`Unknown option: ${a}`);
  }
  return o;
}

export function readProject(dir, read = readJson) {
  const cfg = read(path.join(dir, 'a365.config.json')) ?? {};
  const gen = read(path.join(dir, 'a365.generated.config.json')) ?? {};
  const guid = v => (typeof v === 'string' && GUID.test(v) ? v : null);
  return {
    tenant: guid(cfg.tenantId),
    blueprintAppId: guid(gen.agentBlueprintId),
    blueprintSp: guid(gen.agentBlueprintServicePrincipalObjectId),
    identity: guid(gen.agenticAppId),
    registrationId: typeof gen.agentRegistrationId === 'string' && gen.agentRegistrationId.trim() ? gen.agentRegistrationId : null,
    messagingEndpoint: typeof gen.messagingEndpoint === 'string' && gen.messagingEndpoint ? gen.messagingEndpoint : null,
    cliVersion: typeof gen.cliVersion === 'string' ? gen.cliVersion : null,
  };
}

const SKIP_DIRS = new Set(['node_modules', '.git', '.venv', 'venv', 'env', 'bin', 'obj', 'dist', 'build', 'target',
  'deps', '__pycache__', '.a365-kit', '.claude', '.agents', '.github']);
const SOURCE = /\.(py|ts|js|mjs|cjs|cs|java|go|rs)$/i;
const MAX_FILES = 3000;
const MAX_BYTES = 1_000_000;

export function* projectFiles(dir, fsImpl = fs) {
  const stack = [dir];
  let count = 0;
  while (stack.length) {
    const current = stack.pop();
    let entries;
    try { entries = fsImpl.readdirSync(current, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) stack.push(full);
      } else if (entry.isFile() && (SOURCE.test(entry.name) || entry.name === '.env' || entry.name === 'appsettings.json')) {
        if (++count > MAX_FILES) return;
        yield full;
      }
    }
  }
}

// Active settings only: a commented-out line says nothing about what the agent does.
const stripComments = text => text.split(/\r?\n/).filter(l => !/^\s*(#|\/\/)/.test(l)).join('\n');

export function scanTelemetry(dir, { files = projectFiles(dir), read = f => fs.readFileSync(f, 'utf8'), size = f => fs.statSync(f).size } = {}) {
  const result = { route: null, exporter: null, delegated: [], files: 0 };
  for (const file of files) {
    let text;
    try { if (size(file) > MAX_BYTES) continue; text = stripComments(read(file)); } catch { continue; }
    result.files++;
    const rel = path.relative(dir, file).split(path.sep).join('/');
    if (/a365_use_s2s_endpoint\s*=\s*True|useS2SEndpoint\s*:\s*true|UseS2SEndpoint\s*=\s*true|\/observabilityService\b/.test(text)) result.route ??= 's2s';
    if (/a365_use_s2s_endpoint\s*=\s*False|useS2SEndpoint\s*:\s*false|UseS2SEndpoint\s*=\s*false/.test(text)) result.route = 'delegated';
    if (/AgenticTokenCache|AgenticTokenStruct|refreshObservabilityToken|RegisterObservability\s*\(|cache_agentic_token/.test(text)) result.delegated.push(rel);
    const env = /^\s*ENABLE_A365_OBSERVABILITY_EXPORTER\s*=\s*["']?(\w+)/mi.exec(text);
    if (env && path.basename(file) === '.env') result.exporter = env[1].toLowerCase() === 'true';
    const settings = /"EnableAgent365Exporter"\s*:\s*(true|false)/i.exec(text);
    if (settings && path.basename(file) === 'appsettings.json') result.exporter = settings[1].toLowerCase() === 'true';
  }
  return result;
}

export function projectRows(p, t) {
  const rows = [];
  const add = (area, status, detail, next) => rows.push({ area, status, detail, ...(next ? { next } : {}) });
  if (!p.blueprintAppId) {
    add('Registration', 'attention', 'no blueprint in a365.generated.config.json', 'In your CLI, say: Onboard this agent to Agent 365.');
    return rows;
  }
  add('Blueprint', 'ok', p.blueprintAppId);
  if (p.identity) add('Agent identity', 'ok', p.identity);
  else add('Agent identity', 'attention', 'none recorded', 'Run a365 setup all, or the iam-provisioning pipeline, to create it.');
  if (p.registrationId) add('Agent 365 registration', 'ok', p.registrationId);
  else add('Agent 365 registration', 'attention', 'none recorded; telemetry from an unregistered agent is refused', 'a365 setup all --agent-registration-only');
  add('Messaging endpoint', 'info', p.messagingEndpoint ?? 'none: the agent is not reachable in Teams',
    p.messagingEndpoint ? undefined : 'Optional. In your CLI, say: Make this agent chattable in Teams.');

  if (t.delegated.length) {
    add('Telemetry route', 'attention', `delegated token wiring in ${t.delegated.slice(0, 3).join(', ')}${t.delegated.length > 3 ? ', ...' : ''}`,
      'Agent 365 accepts only app-only tokens on the S2S route. In your CLI, say: Add observability to this agent.');
  } else if (t.route === 'delegated') {
    add('Telemetry route', 'attention', 'the code turns the S2S route off', 'Set the S2S route on, as the instrument-observability skill shows.');
  } else if (t.route === 's2s') {
    add('Telemetry route', 'ok', 'S2S with an app-only token');
  } else {
    add('Telemetry route', 'info', 'no Agent 365 exporter configuration found in the code',
      'Optional. In your CLI, say: Add observability to this agent.');
  }
  if (t.exporter === false) add('Telemetry exporter', 'info', 'off (ENABLE_A365_OBSERVABILITY_EXPORTER or EnableAgent365Exporter is false)');
  else if (t.exporter === true) add('Telemetry exporter', 'ok', 'on');
  return rows;
}

export async function tenantRows(g, p) {
  const rows = [];
  const add = (area, status, detail, next) => rows.push({ area, status, detail, ...(next ? { next } : {}) });
  const found = (await g.get(`/v1.0/applications/microsoft.graph.agentIdentityBlueprint?$filter=${q(`appId eq '${p.blueprintAppId}'`)}&$select=id,displayName`)).value ?? [];
  if (!found.length) {
    add('Blueprint in Entra', 'attention', `no agent identity blueprint has appId ${p.blueprintAppId}`, 'Check the tenant, or onboard again.');
    return rows;
  }
  add('Blueprint in Entra', 'ok', found[0].displayName);
  if (p.identity) {
    try {
      const identity = await g.get(`/v1.0/servicePrincipals/${p.identity}/microsoft.graph.agentIdentity?$select=displayName,agentIdentityBlueprintId`);
      if ((identity.agentIdentityBlueprintId ?? '').toLowerCase() === p.blueprintAppId.toLowerCase()) add('Agent identity in Entra', 'ok', identity.displayName);
      else add('Agent identity in Entra', 'attention', 'belongs to another blueprint', 'Correct agenticAppId in a365.generated.config.json.');
    } catch (e) {
      if (!(e instanceof GraphError) || e.status !== 404) throw e;
      add('Agent identity in Entra', 'attention', 'not found', 'Run a365 setup all, or the iam-provisioning pipeline, to create it.');
    }
  }
  const [principal, obs] = await Promise.all([
    g.get(`/v1.0/servicePrincipals?$filter=${q(`appId eq '${p.blueprintAppId}'`)}&$select=id`).then(r => (r.value ?? [])[0]),
    g.get(`/v1.0/servicePrincipals?$filter=${q(`appId eq '${OBSERVABILITY_APP_ID}'`)}&$select=id,appRoles`).then(r => (r.value ?? [])[0]),
  ]);
  const role = obs?.appRoles?.find(r => r.value === OTEL_WRITE);
  if (principal && obs && role) {
    const assigned = ((await g.get(`/v1.0/servicePrincipals/${principal.id}/appRoleAssignments`)).value ?? [])
      .some(a => a.resourceId === obs.id && a.appRoleId === role.id);
    add('Observability fallback role', 'info', assigned
      ? 'granted on the blueprint'
      : 'not granted; needed only if export returns 403 insufficient_scope after registration');
  }
  return rows;
}

export async function main(argv, deps = {}) {
  const log = deps.log ?? (s => process.stdout.write(s + '\n'));
  const err = deps.err ?? (s => process.stderr.write(s + '\n'));
  try {
    const o = parseArgs(argv);
    if (o.help) { log(HELP); return EXIT.ok; }
    const dir = path.resolve(o.configDir);
    const p = readProject(dir, deps.readJson ?? readJson);
    const t = (deps.scan ?? scanTelemetry)(dir);
    const rows = projectRows(p, t);
    let tenantNote = null;
    if (!o.offline && p.blueprintAppId) {
      const tenant = p.tenant ?? (deps.currentTenant ?? azTenant)();
      try {
        const token = (deps.getToken ?? azToken)(tenant);
        const claims = tokenClaims(token);
        if (claims.tid && claims.tid.toLowerCase() !== tenant.toLowerCase()) {
          tenantNote = `az is signed in to tenant ${claims.tid}, not ${tenant}; tenant checks skipped. Run: az login --tenant ${tenant}`;
        } else {
          rows.push(...await tenantRows(graphClient(token, deps.fetch ?? fetch), p));
        }
      } catch (e) {
        if (!(e instanceof UsageError) && !(e instanceof GraphError)) throw e;
        tenantNote = `Tenant checks skipped: ${e.message.split('\n')[0]}`;
      }
    }
    const attention = rows.filter(r => r.status === 'attention');
    if (o.json) {
      log(JSON.stringify({ project: p, telemetry: t, rows, tenantNote }, null, 2));
    } else {
      log('Agent 365 status');
      for (const r of rows) log(`  ${r.area.padEnd(28)} ${r.status.padEnd(9)} ${r.detail}`);
      if (tenantNote) { log(''); log(tenantNote); }
      const next = rows.filter(r => r.next);
      if (next.length) {
        log('');
        log('Next steps:');
        for (const r of next) log(`  ${r.area}: ${r.next}`);
      }
    }
    return attention.length ? EXIT.attention : EXIT.ok;
  } catch (e) {
    if (e instanceof UsageError) { err(e.message); return EXIT.usage; }
    if (e instanceof GraphError) { err(`Microsoft Graph returned ${e.status} ${e.code}: ${e.message}`); return EXIT.usage; }
    throw e;
  }
}

if (launchedDirectly(import.meta.url)) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code; });
}
