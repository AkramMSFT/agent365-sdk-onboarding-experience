// Offline tests for payload/.a365-kit/status.mjs against in-memory projects and Microsoft Graph.
import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const status = await import(pathToFileURL(path.join(here, '..', 'payload', '.a365-kit', 'status.mjs')).href);
const { main, EXIT, scanTelemetry, readProject } = status;

const TENANT = '11111111-1111-1111-1111-111111111111';
const BP_APP = '33333333-3333-3333-3333-333333333333';
const BP_OBJ = '55555555-5555-5555-5555-555555555555';
const BP_SP = '44444444-4444-4444-4444-444444444444';
const IDENTITY = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const OTHER = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const OBS_SP = '22222222-2222-2222-2222-222222222222';
const ROLE = '8f71190c-00c8-461d-a63b-f74abde9ba52';
const OBS_APP = '9b975845-388f-4429-889e-eab1ef63949c';

const made = [];
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });

function project(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'a365-status-'));
  made.push(dir);
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), typeof content === 'string' ? content : JSON.stringify(content));
  }
  return dir;
}

const onboarded = (over = {}) => ({
  'a365.config.json': { tenantId: TENANT },
  'a365.generated.config.json': {
    agentBlueprintId: BP_APP, agentBlueprintObjectId: BP_OBJ, agentBlueprintServicePrincipalObjectId: BP_SP,
    agenticAppId: IDENTITY, agentRegistrationId: 'registration-1', messagingEndpoint: 'https://agent.example.test/api/messages',
    ...over,
  },
  '.env': 'ENABLE_A365_OBSERVABILITY_EXPORTER=true\n',
  'src/telemetry.py': 'use_microsoft_opentelemetry(a365_use_s2s_endpoint=True, a365_token_resolver=OBS_TOKENS.resolve)\n',
});

const reply = (s, body) => ({ ok: s < 300, status: s, text: async () => JSON.stringify(body) });
function fakeGraph({ blueprint = true, identityParent = BP_APP, identityExists = true, roleAssigned = false } = {}) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    const u = new URL(url);
    const p = decodeURIComponent(u.pathname);
    const filter = u.searchParams.get('$filter') ?? '';
    calls.push({ method: init.method ?? 'GET', path: p });
    assert.equal(init.method ?? 'GET', 'GET');
    if (p === '/v1.0/applications/microsoft.graph.agentIdentityBlueprint') return reply(200, { value: blueprint ? [{ id: BP_OBJ, displayName: 'Travel Blueprint' }] : [] });
    if (p === `/v1.0/servicePrincipals/${IDENTITY}/microsoft.graph.agentIdentity`) {
      return identityExists ? reply(200, { displayName: 'Travel Identity', agentIdentityBlueprintId: identityParent })
        : reply(404, { error: { code: 'Request_ResourceNotFound', message: 'not found' } });
    }
    if (p === '/v1.0/servicePrincipals' && filter.includes(BP_APP)) return reply(200, { value: [{ id: BP_SP }] });
    if (p === '/v1.0/servicePrincipals' && filter.includes(OBS_APP)) return reply(200, { value: [{ id: OBS_SP, appRoles: [{ id: ROLE, value: 'Agent365.Observability.OtelWrite' }] }] });
    if (p === `/v1.0/servicePrincipals/${BP_SP}/appRoleAssignments`) return reply(200, { value: roleAssigned ? [{ resourceId: OBS_SP, appRoleId: ROLE }] : [] });
    return reply(404, { error: { code: 'NotFound', message: `unexpected ${p}` } });
  };
  return { fetch, calls };
}

const token = (tid = TENANT) => `x.${Buffer.from(JSON.stringify({ tid })).toString('base64url')}.y`;
async function run(dir, argv = [], graph = null, extra = {}) {
  const out = [], errs = [];
  const code = await main([...argv, '--config-dir', dir], {
    fetch: graph?.fetch ?? (async () => { throw new Error('no network expected'); }),
    getToken: extra.getToken ?? (() => token(extra.tid)),
    currentTenant: () => TENANT,
    log: s => out.push(s), err: s => errs.push(s),
  });
  return { code, out: out.join('\n'), err: errs.join('\n') };
}

test('a fully onboarded S2S agent needs nothing, and every tenant call is a read', async () => {
  const g = fakeGraph();
  const r = await run(project(onboarded()), [], g);
  assert.equal(r.code, EXIT.ok, r.out);
  for (const line of [/Telemetry route\s+ok\s+S2S/, /Agent 365 registration\s+ok/, /Blueprint in Entra\s+ok\s+Travel Blueprint/,
    /Agent identity in Entra\s+ok\s+Travel Identity/, /Observability fallback role\s+info\s+not granted; needed only if export returns 403/]) {
    assert.match(r.out, line);
  }
  assert.doesNotMatch(r.out, /Next steps/);
  assert.ok(g.calls.length > 0 && g.calls.every(c => c.method === 'GET'));
});

test('delegated telemetry wiring is flagged with the phrase that fixes it', async () => {
  const dir = project({ ...onboarded(), 'src/telemetry.py': 'from x import AgenticTokenCache\ncache = AgenticTokenCache()\n' });
  const r = await run(dir, ['--offline']);
  assert.equal(r.code, EXIT.attention);
  assert.match(r.out, /Telemetry route\s+attention\s+delegated token wiring in src\/telemetry\.py/);
  assert.match(r.out, /Add observability to this agent/);
});

test('a missing registration is flagged with the command that registers it', async () => {
  const r = await run(project(onboarded({ agentRegistrationId: undefined })), ['--offline']);
  assert.equal(r.code, EXIT.attention);
  assert.match(r.out, /Agent 365 registration\s+attention/);
  assert.match(r.out, /a365 setup all --agent-registration-only/);
});

test('a project that was never onboarded says how to start', async () => {
  const r = await run(project({ 'src/app.py': 'print(1)\n' }));
  assert.equal(r.code, EXIT.attention);
  assert.match(r.out, /Onboard this agent to Agent 365/);
});

test('an identity from another blueprint, or a missing blueprint, needs attention', async () => {
  let r = await run(project(onboarded()), [], fakeGraph({ identityParent: OTHER }));
  assert.equal(r.code, EXIT.attention);
  assert.match(r.out, /Agent identity in Entra\s+attention\s+belongs to another blueprint/);
  r = await run(project(onboarded()), [], fakeGraph({ identityExists: false }));
  assert.match(r.out, /Agent identity in Entra\s+attention\s+not found/);
  r = await run(project(onboarded()), [], fakeGraph({ blueprint: false }));
  assert.match(r.out, /Blueprint in Entra\s+attention/);
});

test('offline mode, a sign-in problem, or the wrong tenant never stops the project checks', async () => {
  const dir = project(onboarded());
  let r = await run(dir, ['--offline']);
  assert.equal(r.code, EXIT.ok);
  assert.doesNotMatch(r.out, /in Entra/);
  r = await run(dir, [], null, { tid: OTHER });
  assert.match(r.out, /az login --tenant/);
  assert.doesNotMatch(r.out, /in Entra/);
  const { UsageError } = await import(pathToFileURL(path.join(here, '..', 'payload', '.a365-kit', 'lib', 'graph.mjs')).href);
  r = await run(dir, [], null, { getToken: () => { throw new UsageError('Could not get a Microsoft Graph token from az.'); } });
  assert.equal(r.code, EXIT.ok);
  assert.match(r.out, /Tenant checks skipped: Could not get a Microsoft Graph token/);
});

test('the scan reads active settings only and skips dependency folders', () => {
  const dir = project({
    'app/main.py': '# a365_use_s2s_endpoint=False\nuse_microsoft_opentelemetry(a365_use_s2s_endpoint=True)\n',
    'node_modules/pkg/index.js': 'new AgenticTokenCache()\n',
    '.venv/lib/x.py': 'AgenticTokenCache()\n',
    'appsettings.json': '{ "EnableAgent365Exporter": false }',
  });
  const t = scanTelemetry(dir);
  assert.equal(t.route, 's2s');
  assert.deepEqual(t.delegated, []);
  assert.equal(t.exporter, false);
  const off = scanTelemetry(project({ 'Program.cs': 'o.Agent365.UseS2SEndpoint = false;\n' }));
  assert.equal(off.route, 'delegated');
  const java = scanTelemetry(project({ 'src/Exporter.java': 'String path = "/observabilityService";\n' }));
  assert.equal(java.route, 's2s');
});

test('the project reader ignores values that are not ids', () => {
  const dir = project({ 'a365.generated.config.json': { agentBlueprintId: 'not-a-guid', agenticAppId: IDENTITY } });
  const p = readProject(dir);
  assert.equal(p.blueprintAppId, null);
  assert.equal(p.identity, IDENTITY);
});

test('json output and bad arguments', async () => {
  const r = await run(project(onboarded()), ['--offline', '--json']);
  const parsed = JSON.parse(r.out);
  assert.equal(parsed.telemetry.route, 's2s');
  assert.ok(Array.isArray(parsed.rows));
  for (const argv of [['--bogus'], ['--config-dir']]) {
    const out = [], errs = [];
    const code = await main(argv, { log: s => out.push(s), err: s => errs.push(s) });
    assert.equal(code, EXIT.usage, argv.join(' '));
  }
});
