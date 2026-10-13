// Offline tests for payload/.a365-kit/iam-provisioning.mjs and register-agent.mjs against an
// in-memory Microsoft Graph, Entra token endpoint and GitHub OIDC endpoint.
import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const kitDir = path.join(here, '..', 'payload', '.a365-kit');
const iam = await import(pathToFileURL(path.join(kitDir, 'iam-provisioning.mjs')).href);
const reg = await import(pathToFileURL(path.join(kitDir, 'register-agent.mjs')).href);
const { OBSERVABILITY_APP_ID, OTEL_WRITE, GITHUB_ISSUER, TOKEN_EXCHANGE_AUDIENCE } = iam;

const TENANT = '11111111-1111-1111-1111-111111111111';
const BP_APP = '33333333-3333-3333-3333-333333333333';
const BP_OBJ = '55555555-5555-5555-5555-555555555555';
const BP_SP = '44444444-4444-4444-4444-444444444444';
const GROUP = '77777777-7777-7777-7777-777777777777';
const OWNER = '88888888-8888-8888-8888-888888888888';
const GRAPH_SP = '99999999-9999-9999-9999-999999999999';
const OBS_SP = '22222222-2222-2222-2222-222222222222';
const REG_ROLE = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const IDENTITY = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const OTHER_BP = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const GRAPH_APP_ID = '00000003-0000-0000-c000-000000000000';
const REPO = 'contoso/travel-agent';
const REPO_ID = '123456789';

const reply = (status, body) => ({
  ok: status < 300, status,
  text: async () => (body === undefined ? '' : JSON.stringify(body)),
  json: async () => body ?? {},
});
const graphError = (status, code, message) => reply(status, { error: { code, message } });
const made = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'a365-iam-')); made.push(d); return d; };
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const token = (tid = TENANT) => `fake.${Buffer.from(JSON.stringify({ tid, upn: 'reader@contoso.test' })).toString('base64url')}.sig`;

// --- iam-provisioning --check ------------------------------------------------------------

const goodFic = {
  name: 'agent365-pipeline', issuer: GITHUB_ISSUER, audiences: [TOKEN_EXCHANGE_AUDIENCE], subject: null,
  claimsMatchingExpression: { value: `claims['sub'] matches 'repo:*:environment:production' and claims['repository_id'] eq '${REPO_ID}'`, languageVersion: 1 },
};

function tenant(over = {}) {
  return {
    blueprint: { id: BP_OBJ, appId: BP_APP, displayName: 'Travel Blueprint', passwordCredentials: [] },
    owners: [{ '@odata.type': '#microsoft.graph.user', id: OWNER, displayName: 'Ana Owner' }],
    sponsors: [{ id: GROUP, displayName: 'Travel sponsors' }],
    group: { id: GROUP, displayName: 'Travel sponsors', groupTypes: ['Unified'] },
    principal: { id: BP_SP, displayName: 'Travel Blueprint' },
    fics: [goodFic],
    inheritable: [
      { resourceAppId: GRAPH_APP_ID, inheritableScopes: { '@odata.type': '#microsoft.graph.enumeratedScopes', scopes: ['Mail.Send', 'Calendars.Read'] } },
      { resourceAppId: OBSERVABILITY_APP_ID, inheritableScopes: { '@odata.type': '#microsoft.graph.enumeratedScopes', scopes: [OTEL_WRITE] } },
    ],
    grants: [
      { clientId: BP_SP, consentType: 'AllPrincipals', resourceId: GRAPH_SP, scope: 'Mail.Send Calendars.Read' },
      { clientId: BP_SP, consentType: 'AllPrincipals', resourceId: OBS_SP, scope: OTEL_WRITE },
    ],
    assignments: [{ resourceId: GRAPH_SP, appRoleId: REG_ROLE }],
    ...over,
  };
}

function fakeGraph(t) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    const u = new URL(url);
    const p = decodeURIComponent(u.pathname);
    const filter = u.searchParams.get('$filter') ?? '';
    const method = init.method ?? 'GET';
    calls.push({ method, path: p });
    assert.match(init.headers.authorization, /^Bearer fake\./);
    if (method !== 'GET') return graphError(500, 'Unexpected', `the check wrote: ${method} ${p}`);
    if (p === '/v1.0/applications/microsoft.graph.agentIdentityBlueprint') {
      assert.equal(filter, `appId eq '${BP_APP}'`);
      return reply(200, { value: t.blueprint ? [t.blueprint] : [] });
    }
    if (p === `/v1.0/applications/${BP_OBJ}/owners`) return reply(200, { value: t.owners });
    if (p === `/v1.0/applications/${BP_OBJ}/microsoft.graph.agentIdentityBlueprint/sponsors`) {
      return t.sponsors ? reply(200, { value: t.sponsors }) : graphError(403, 'Authorization_RequestDenied', 'denied');
    }
    if (p === `/v1.0/groups/${GROUP}`) return t.group ? reply(200, t.group) : graphError(404, 'Request_ResourceNotFound', 'not found');
    if (p === '/v1.0/servicePrincipals' && filter.includes(BP_APP)) return reply(200, { value: t.principal ? [t.principal] : [] });
    if (p === '/v1.0/servicePrincipals' && filter.includes(GRAPH_APP_ID)) {
      return reply(200, { value: [{ id: GRAPH_SP, appRoles: [{ id: REG_ROLE, value: 'AgentInstance.ReadWrite.ManagedBy' }, { id: 'dddddddd-dddd-dddd-dddd-dddddddddddd', value: 'User.Read.All' }] }] });
    }
    if (p === '/v1.0/servicePrincipals' && filter.includes(OBSERVABILITY_APP_ID)) return reply(200, { value: [{ id: OBS_SP, displayName: 'maven-prod' }] });
    if (p === `/beta/applications/${BP_OBJ}/federatedIdentityCredentials`) return reply(200, { value: t.fics });
    if (p === `/v1.0/applications/${BP_OBJ}/microsoft.graph.agentIdentityBlueprint/inheritablePermissions`) return reply(200, { value: t.inheritable });
    if (p === '/v1.0/oauth2PermissionGrants') return reply(200, { value: t.grants.filter(g => filter.includes(g.clientId)) });
    if (p === `/v1.0/servicePrincipals/${BP_SP}/appRoleAssignments`) return reply(200, { value: t.assignments });
    return graphError(404, 'NotFound', `unexpected ${method} ${p}`);
  };
  return { fetch, calls };
}

const checkArgs = (...extra) => ['--check', '--tenant', TENANT, '--blueprint-app-id', BP_APP, '--sponsor-group', GROUP,
  '--repo', REPO, '--repo-id', REPO_ID, '--scopes', 'Mail.Send,Calendars.Read', ...extra];

async function runIam(argv, graph, extra = {}) {
  const out = [], errs = [];
  const code = await iam.main(argv, {
    fetch: graph?.fetch ?? (async () => { throw new Error('no network expected'); }),
    getToken: () => token(extra.tid),
    currentTenant: () => TENANT,
    // The hand-off is read from disk; check runs see no project config unless a test gives one.
    readJson: argv.includes('--use-handoff') ? undefined : extra.readJson ?? (() => null),
    log: s => out.push(s), err: s => errs.push(s),
  });
  return { code, out: out.join('\n'), err: errs.join('\n') };
}

const row = (out, what, status) => new RegExp(`${what.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s+${status}\\b`).test(out);

test('a ready blueprint passes, reads only, and writes a hand-off of identifiers', async () => {
  const dir = tmp();
  const file = path.join(dir, 'a365.handoff.json');
  const g = fakeGraph(tenant());
  const r = await runIam(checkArgs('--registry', '--write-handoff', file), g);
  assert.equal(r.code, iam.EXIT.ok, r.out + r.err);
  assert.ok(g.calls.every(c => c.method === 'GET'));
  for (const what of ['Blueprint', 'Human owner', 'Blueprint sponsors', 'Sponsor group for new agents', 'Blueprint principal',
    'Pipeline trust', 'Inherited Graph scopes', 'Tenant-wide consent, Graph', 'Inherited observability', 'Observability consent', 'Agent registry permission']) {
    assert.ok(row(r.out, what, 'ok'), `${what} should be ok:\n${r.out}`);
  }
  const h = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(Object.keys(h).sort(), ['blueprintAppId', 'blueprintObjectId', 'blueprintPrincipalId', 'checkedUtc', 'github',
    'inheritedScopes', 'observability', 'registry', 'schema', 'sponsorGroupId', 'tenantId']);
  assert.equal(h.blueprintAppId, BP_APP);
  assert.equal(h.blueprintObjectId, BP_OBJ);
  assert.equal(h.blueprintPrincipalId, BP_SP);
  assert.deepEqual(h.github, { repository: REPO, environment: 'production' });
  assert.doesNotMatch(JSON.stringify(h), /secret|password|access_token/i);
});

test('inheritance saved as noScopes is reported and no hand-off is written', async () => {
  const dir = tmp();
  const file = path.join(dir, 'a365.handoff.json');
  const t = tenant();
  t.inheritable[0] = { resourceAppId: GRAPH_APP_ID, inheritableScopes: { '@odata.type': '#microsoft.graph.noScopes' } };
  const r = await runIam(checkArgs('--write-handoff', file), fakeGraph(t));
  assert.equal(r.code, iam.EXIT.notReady);
  assert.ok(row(r.out, 'Inherited Graph scopes', 'MISSING'));
  assert.match(r.out, /noScopes/);
  assert.match(r.out, /No hand-off file was written/);
  assert.equal(fs.existsSync(file), false);
});

test('all allowed scopes cover any scopes asked for', async () => {
  const t = tenant();
  t.inheritable[0] = { resourceAppId: GRAPH_APP_ID, inheritableScopes: { '@odata.type': '#microsoft.graph.allAllowedScopes' } };
  const r = await runIam(checkArgs(), fakeGraph(t));
  assert.equal(r.code, iam.EXIT.ok, r.out);
  assert.match(r.out, /Inherited Graph scopes\s+ok\s+all allowed scopes/);
});

test('scopes inherited but not consented tenant-wide are missing', async () => {
  const t = tenant();
  t.grants[0] = { ...t.grants[0], scope: 'Mail.Send' };
  const r = await runIam(checkArgs(), fakeGraph(t));
  assert.equal(r.code, iam.EXIT.notReady);
  assert.match(r.out, /Tenant-wide consent, Graph\s+MISSING\s+not consented: Calendars\.Read/);
});

test('a per-user consent does not count as tenant-wide', async () => {
  const t = tenant();
  t.grants[1] = { ...t.grants[1], consentType: 'Principal' };
  const r = await runIam(checkArgs(), fakeGraph(t));
  assert.equal(r.code, iam.EXIT.notReady);
  assert.ok(row(r.out, 'Observability consent', 'MISSING'));
});

test('a wildcard credential without a repository_id clause is flagged as trusting any repository', async () => {
  const loose = { ...goodFic, name: 'loose', claimsMatchingExpression: { value: "claims['sub'] matches 'repo:*:environment:production'", languageVersion: 1 } };
  const r = await runIam(checkArgs(), fakeGraph(tenant({ fics: [goodFic, loose] })));
  assert.equal(r.code, iam.EXIT.notReady);
  assert.match(r.out, /Federated credential\s+MISSING\s+federated credential "loose" uses a wildcard/);
});

test('a credential for another repository or environment does not count', async () => {
  const other = { ...goodFic, claimsMatchingExpression: { value: "claims['sub'] matches 'repo:*:environment:production' and claims['repository_id'] eq '42'", languageVersion: 1 } };
  let r = await runIam(checkArgs(), fakeGraph(tenant({ fics: [other] })));
  assert.equal(r.code, iam.EXIT.notReady);
  assert.ok(row(r.out, 'Pipeline trust', 'MISSING'));
  r = await runIam(checkArgs('--environment', 'staging'), fakeGraph(tenant()));
  assert.equal(r.code, iam.EXIT.notReady);
  assert.ok(row(r.out, 'Pipeline trust', 'MISSING'));
});

test('a subject credential matches by name, case-insensitively, without --repo-id', async () => {
  const subj = { name: 'by-subject', issuer: GITHUB_ISSUER, audiences: [TOKEN_EXCHANGE_AUDIENCE], subject: 'repo:Contoso/Travel-Agent:environment:production' };
  const args = checkArgs().filter((a, i, all) => a !== '--repo-id' && all[i - 1] !== '--repo-id');
  const r = await runIam(args, fakeGraph(tenant({ fics: [subj] })));
  assert.equal(r.code, iam.EXIT.ok, r.out);
  assert.match(r.out, /Pipeline trust\s+ok\s+.*"by-subject"/);
});

test('a credential with the wrong audience does not count', async () => {
  const r = await runIam(checkArgs(), fakeGraph(tenant({ fics: [{ ...goodFic, audiences: ['api://other'] }] })));
  assert.ok(row(r.out, 'Pipeline trust', 'MISSING'));
});

test('the registry permission is missing until the role is assigned', async () => {
  const r = await runIam(checkArgs('--registry'), fakeGraph(tenant({ assignments: [] })));
  assert.equal(r.code, iam.EXIT.notReady);
  assert.match(r.out, /Agent registry permission\s+MISSING\s+the blueprint principal needs AgentInstance\.ReadWrite\.ManagedBy/);
});

test('an assigned security group cannot sponsor agents; a dynamic group can', async () => {
  let r = await runIam(checkArgs(), fakeGraph(tenant({ group: { id: GROUP, displayName: 'Plain', groupTypes: [] } })));
  assert.equal(r.code, iam.EXIT.notReady);
  assert.match(r.out, /Sponsor group for new agents\s+MISSING\s+Plain is an assigned security group/);
  r = await runIam(checkArgs(), fakeGraph(tenant({ group: { id: GROUP, displayName: 'Dyn', groupTypes: ['DynamicMembership'] } })));
  assert.equal(r.code, iam.EXIT.ok, r.out);
  r = await runIam(checkArgs(), fakeGraph(tenant({ group: null })));
  assert.match(r.out, /Sponsor group for new agents\s+MISSING\s+no group has id/);
});

test('owners and sponsors that cannot be read are warnings, not failures', async () => {
  const r = await runIam(checkArgs(), fakeGraph(tenant({ sponsors: null, owners: [{ '@odata.type': '#microsoft.graph.servicePrincipal', id: BP_SP, displayName: 'app' }] })));
  assert.equal(r.code, iam.EXIT.ok, r.out);
  assert.match(r.out, /Human owner\s+WARNING\s+none/);
  assert.match(r.out, /Blueprint sponsors\s+WARNING\s+could not read/);
});

test('client secrets on the blueprint are a warning', async () => {
  const t = tenant();
  t.blueprint = { ...t.blueprint, passwordCredentials: [{ keyId: 'k1' }, { keyId: 'k2' }] };
  const r = await runIam(checkArgs(), fakeGraph(t));
  assert.equal(r.code, iam.EXIT.ok);
  assert.match(r.out, /Client secrets\s+WARNING\s+2 on the blueprint/);
});

test('an unknown blueprint stops after one read', async () => {
  const g = fakeGraph(tenant({ blueprint: null }));
  const r = await runIam(checkArgs(), g);
  assert.equal(r.code, iam.EXIT.notReady);
  assert.ok(row(r.out, 'Blueprint', 'MISSING'));
  assert.equal(g.calls.length, 1);
});

test('a missing principal is reported and consent is not read for it', async () => {
  const g = fakeGraph(tenant({ principal: null }));
  const r = await runIam(checkArgs(), g);
  assert.equal(r.code, iam.EXIT.notReady);
  assert.ok(row(r.out, 'Blueprint principal', 'MISSING'));
  assert.ok(!g.calls.some(c => c.path === '/v1.0/oauth2PermissionGrants'));
});

test('without --scopes the Graph consent row says it was not checked', async () => {
  const args = checkArgs().filter((a, i, all) => a !== '--scopes' && all[i - 1] !== '--scopes');
  const t = tenant();
  t.inheritable[0] = { resourceAppId: GRAPH_APP_ID, inheritableScopes: { '@odata.type': '#microsoft.graph.allAllowedScopes' } };
  const r = await runIam(args, fakeGraph(t));
  assert.match(r.out, /Tenant-wide consent, Graph\s+ok\s+not checked/);
});

test('signed in to the wrong tenant stops before any call', async () => {
  const r = await runIam(checkArgs(), null, { tid: OTHER_BP });
  assert.equal(r.code, iam.EXIT.usage);
  assert.match(r.err, /az login --tenant/);
});

test('the blueprint and tenant come from the project config when not given', async () => {
  const configs = { 'a365.config.json': { tenantId: TENANT }, 'a365.generated.config.json': { agentBlueprintId: BP_APP } };
  const r = await runIam(['--check', '--sponsor-group', GROUP, '--repo', REPO, '--repo-id', REPO_ID], fakeGraph(tenant()),
    { readJson: f => configs[path.basename(f)] ?? null });
  assert.equal(r.code, iam.EXIT.ok, r.out + r.err);
  assert.match(r.out, /Travel Blueprint/);
});

// --- iam-provisioning --plan -------------------------------------------------------------

test('the plan calls nothing and uses the documented requests', async () => {
  const r = await runIam(['--plan', '--name', 'Travel Blueprint', '--sponsor-group', GROUP, '--owner', OWNER,
    '--repo', REPO, '--repo-id', REPO_ID, '--scopes', 'Mail.Send', '--registry', '--tenant', TENANT], null);
  assert.equal(r.code, iam.EXIT.ok);
  assert.match(r.out, /POST https:\/\/graph\.microsoft\.com\/v1\.0\/applications\/microsoft\.graph\.agentIdentityBlueprint\n/);
  assert.match(r.out, /"sponsors@odata\.bind"/);
  assert.match(r.out, new RegExp(`groups/${GROUP}`));
  assert.match(r.out, new RegExp(`users/${OWNER}`));
  assert.match(r.out, /POST https:\/\/graph\.microsoft\.com\/v1\.0\/servicePrincipals\/microsoft\.graph\.agentIdentityBlueprintPrincipal/);
  assert.match(r.out, /POST https:\/\/graph\.microsoft\.com\/beta\/applications\/<blueprint id>\/federatedIdentityCredentials/);
  assert.match(r.out, new RegExp(`claims\\['repository_id'\\] eq '${REPO_ID}'`));
  assert.match(r.out, /"@odata\.type": "microsoft\.graph\.enumeratedScopes"/);
  assert.match(r.out, new RegExp(OBSERVABILITY_APP_ID));
  assert.match(r.out, new RegExp(`login\\.microsoftonline\\.com/${TENANT}/v2\\.0/adminconsent`));
  assert.match(r.out, /6\. Let the pipeline add agents to the agent registry/);
  assert.match(r.out, /7\. Check the blueprint/);
  assert.match(r.out, new RegExp(`--check .*--repo ${REPO} --repo-id ${REPO_ID} --scopes Mail\\.Send --registry --write-handoff`));
  assert.equal(r.out.match(/Global/g).length, 1);
  assert.match(r.out, /A Global\nAdministrator can run every step\./);
  assert.match(r.out, /Step 5 needs a Cloud Application Administrator or Application\s+Administrator/);
  assert.match(r.out, /needs a Privileged Role Administrator/);
  assert.match(r.out, /application role on the\s+blueprint principal, once/);
});

test('without --repo-id the plan uses a subject and says when that is not enough', async () => {
  const r = await runIam(['--plan', '--repo', REPO, '--environment', 'prod-eu', '--no-observability'], null);
  assert.equal(r.code, iam.EXIT.ok);
  assert.match(r.out, /POST https:\/\/graph\.microsoft\.com\/v1\.0\/applications\/<blueprint id>\/federatedIdentityCredentials/);
  assert.match(r.out, /"subject": "repo:contoso\/travel-agent:environment:prod-eu"/);
  assert.match(r.out, /pass --repo-id/);
  assert.doesNotMatch(r.out, new RegExp(OBSERVABILITY_APP_ID));
  assert.match(r.out, /6\. Check the blueprint/);
  assert.match(r.out, /--environment prod-eu --no-observability --write-handoff/);
  assert.doesNotMatch(r.out, /Java, Go and Rust|Privileged Role Administrator/);
});

test('the federated credential body matches what Entra expects', () => {
  const withId = iam.federatedCredential({ repo: REPO, repoId: REPO_ID, environment: 'production' });
  assert.equal(withId.issuer, 'https://token.actions.githubusercontent.com');
  assert.deepEqual(withId.audiences, ['api://AzureADTokenExchange']);
  assert.equal(withId.subject, undefined);
  assert.equal(withId.claimsMatchingExpression.languageVersion, 1);
  const bySubject = iam.federatedCredential({ repo: REPO, environment: 'production' });
  assert.equal(bySubject.subject, 'repo:contoso/travel-agent:environment:production');
  assert.equal(bySubject.claimsMatchingExpression, undefined);
});

// --- iam-provisioning --use-handoff --------------------------------------------------------

const handoff = (over = {}) => ({
  schema: 1, tenantId: TENANT, blueprintAppId: BP_APP, blueprintObjectId: BP_OBJ, blueprintPrincipalId: BP_SP,
  sponsorGroupId: GROUP, github: { repository: REPO, environment: 'production' }, inheritedScopes: ['Mail.Send'],
  observability: true, registry: false, checkedUtc: '2026-10-12T00:00:00Z', ...over,
});

function project(h, configs = {}) {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'a365.handoff.json'), JSON.stringify(h));
  for (const [name, value] of Object.entries(configs)) fs.writeFileSync(path.join(dir, name), JSON.stringify(value));
  const read = name => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
  return { dir, file: path.join(dir, 'a365.handoff.json'), read };
}

test('use-handoff writes the config the other skills read and prints the variables', async () => {
  const p = project(handoff(), { 'a365.config.json': { tenantId: TENANT, deploymentProjectPath: '.' } });
  const r = await runIam(['--use-handoff', p.file, '--config-dir', p.dir], null);
  assert.equal(r.code, iam.EXIT.ok, r.err);
  assert.deepEqual(p.read('a365.config.json'), { tenantId: TENANT, deploymentProjectPath: '.' });
  assert.deepEqual(p.read('a365.generated.config.json'), { agentBlueprintId: BP_APP, agentBlueprintObjectId: BP_OBJ, agentBlueprintServicePrincipalObjectId: BP_SP });
  for (const v of [`TENANT_ID --body ${TENANT}`, `AGENT_BLUEPRINT_APP_ID --body ${BP_APP}`, `AGENT_BLUEPRINT_OBJECT_ID --body ${BP_OBJ}`, `AGENT_SPONSOR_GROUP_ID --body ${GROUP}`, 'AGENT_DISPLAY_NAME']) {
    assert.ok(r.out.includes(`gh variable set ${v}`), v);
  }
  assert.doesNotMatch(r.out, /AGENT_OWNER_IDS/);
  assert.match(r.out, /Create the GitHub environment "production"/);
  assert.match(r.out, /run this again with --identity/);
});

test('use-handoff records the identity and asks for owners when the registry is used', async () => {
  const p = project(handoff({ registry: true }));
  const r = await runIam(['--use-handoff', p.file, '--config-dir', p.dir, '--identity', IDENTITY], null);
  assert.equal(r.code, iam.EXIT.ok, r.err);
  assert.equal(p.read('a365.generated.config.json').agenticAppId, IDENTITY);
  assert.match(r.out, /gh variable set AGENT_OWNER_IDS/);
  assert.doesNotMatch(r.out, /run this again with --identity/);
});

test('use-handoff leaves a different blueprint alone unless forced', async () => {
  const before = { agentBlueprintId: OTHER_BP, agentBlueprintObjectId: BP_OBJ };
  const p = project(handoff(), { 'a365.generated.config.json': before });
  let r = await runIam(['--use-handoff', p.file, '--config-dir', p.dir], null);
  assert.equal(r.code, iam.EXIT.usage);
  assert.match(r.err, /a365\.generated\.config\.json \(agentBlueprintId\)/);
  assert.deepEqual(p.read('a365.generated.config.json'), before);
  assert.equal(fs.existsSync(path.join(p.dir, 'a365.config.json')), false);
  r = await runIam(['--use-handoff', p.file, '--config-dir', p.dir, '--force'], null);
  assert.equal(r.code, iam.EXIT.ok);
  assert.equal(p.read('a365.generated.config.json').agentBlueprintId, BP_APP);
});

test('a hand-off file that is not one, or lacks an id, is refused', async () => {
  for (const [h, msg] of [[handoff({ schema: 2 }), /schema 2/], [handoff({ blueprintPrincipalId: null }), /blueprintPrincipalId/], [handoff({ sponsorGroupId: 'x' }), /sponsorGroupId/]]) {
    const p = project(h);
    const r = await runIam(['--use-handoff', p.file, '--config-dir', p.dir], null);
    assert.equal(r.code, iam.EXIT.usage);
    assert.match(r.err, msg);
    assert.equal(fs.existsSync(path.join(p.dir, 'a365.generated.config.json')), false);
  }
  const r = await runIam(['--use-handoff', path.join(tmp(), 'none.json')], null);
  assert.match(r.err, /not found/);
});

test('bad arguments are rejected', async () => {
  for (const [argv, msg] of [
    [[], /Choose --plan/],
    [['--plan', '--check'], /Choose one/],
    [['--plan', '--write-handoff', 'x.json'], /goes with --check/],
    [['--check', '--identity', IDENTITY], /goes with --use-handoff/],
    [['--plan', '--repo', 'not a repo'], /OWNER\/NAME/],
    [['--plan', '--repo-id', '12a'], /not a number/],
    [['--plan', '--environment', 'prod;rm'], /unexpected characters/],
    [['--plan', '--scopes', 'Mail.Send,$(x)'], /--scopes/],
    [['--plan', '--sponsor-group', 'abc'], /not a GUID/],
    [['--plan', '--name'], /needs a value/],
  ]) {
    const r = await runIam(argv, null);
    assert.equal(r.code, iam.EXIT.usage, argv.join(' '));
    assert.match(r.err, msg, argv.join(' '));
  }
});

// --- register-agent ----------------------------------------------------------------------

const OIDC_URL = 'https://pipelines.actions.test/idtoken?api-version=2.0';

function pipeline({ identities = {}, instances = [], entraError, denyRegistry = false, oidcFails = false } = {}) {
  const calls = [];
  const state = { identities: structuredClone(identities), instances: structuredClone(instances) };
  const fetch = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method ?? 'GET';
    if (url.startsWith('https://pipelines.actions.test/')) {
      calls.push({ kind: 'oidc', url, auth: init.headers.authorization });
      return oidcFails ? reply(403, {}) : reply(200, { value: 'github.oidc.jwt' });
    }
    if (u.host === 'login.microsoftonline.com') {
      calls.push({ kind: 'token', path: u.pathname, form: Object.fromEntries(new URLSearchParams(init.body)) });
      return entraError ? reply(400, { error: 'invalid_client', error_description: `${entraError}: no matching federated identity record found.` })
        : reply(200, { access_token: 'fake.blueprint.sig' });
    }
    const p = decodeURIComponent(u.pathname);
    const filter = u.searchParams.get('$filter') ?? '';
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ kind: 'graph', method, path: p, body, filter });
    assert.equal(init.headers.authorization, 'Bearer fake.blueprint.sig');
    let m = p.match(/^\/v1\.0\/servicePrincipals\/([0-9a-f-]+)\/microsoft\.graph\.agentIdentity$/);
    if (m && method === 'GET') return state.identities[m[1]] ? reply(200, state.identities[m[1]]) : graphError(404, 'Request_ResourceNotFound', 'not found');
    if (p === '/v1.0/servicePrincipals/microsoft.graph.agentIdentity' && method === 'POST') {
      if (!body['sponsors@odata.bind']?.length) return graphError(400, 'Request_BadRequest', 'No sponsor specified');
      const made = { id: IDENTITY, displayName: body.displayName, agentIdentityBlueprintId: body.agentIdentityBlueprintId };
      state.identities[IDENTITY] = made;
      return reply(201, made);
    }
    if (p === '/beta/agentRegistry/agentInstances' && method === 'GET') {
      return reply(200, { value: state.instances.filter(i => filter.includes(i.agentIdentityId)) });
    }
    if (p === '/beta/agentRegistry/agentInstances' && method === 'POST') {
      if (denyRegistry) return graphError(403, 'Authorization_RequestDenied', 'Insufficient privileges to complete the operation.');
      const made = { id: 'instance-1', ...body };
      state.instances.push(made);
      return reply(201, made);
    }
    return graphError(404, 'NotFound', `unexpected ${method} ${p}`);
  };
  return { fetch, calls, state, writes: () => calls.filter(c => c.kind === 'graph' && c.method !== 'GET') };
}

function pipelineEnv(over = {}) {
  const dir = tmp();
  return {
    ACTIONS_ID_TOKEN_REQUEST_URL: OIDC_URL, ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'runner-token',
    TENANT_ID: TENANT, AGENT_BLUEPRINT_APP_ID: BP_APP, AGENT_SPONSOR_GROUP_ID: GROUP,
    GITHUB_OUTPUT: path.join(dir, 'output'), GITHUB_STEP_SUMMARY: path.join(dir, 'summary'),
    ...over,
  };
}

async function runReg(argv, env, net) {
  const out = [], errs = [];
  const code = await reg.main(argv, { env, fetch: net.fetch, log: s => out.push(s), err: s => errs.push(s) });
  return { code, out: out.join('\n'), err: errs.join('\n') };
}

const readIf = f => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '');

test('the pipeline signs in with the GitHub token, no secret, and creates the identity', async () => {
  const env = pipelineEnv();
  const net = pipeline();
  const r = await runReg(['--name', 'Travel Agent'], env, net);
  assert.equal(r.code, reg.EXIT.ok, r.err);
  const oidc = net.calls.find(c => c.kind === 'oidc');
  assert.equal(oidc.url, `${OIDC_URL}&audience=api%3A%2F%2FAzureADTokenExchange`);
  assert.equal(oidc.auth, 'bearer runner-token');
  const tok = net.calls.find(c => c.kind === 'token');
  assert.equal(tok.path, `/${TENANT}/oauth2/v2.0/token`);
  assert.equal(tok.form.client_id, BP_APP);
  assert.equal(tok.form.client_assertion, 'github.oidc.jwt');
  assert.equal(tok.form.client_assertion_type, 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer');
  assert.equal(tok.form.client_secret, undefined);
  const [post] = net.writes();
  assert.equal(post.path, '/v1.0/servicePrincipals/microsoft.graph.agentIdentity');
  assert.deepEqual(post.body, { displayName: 'Travel Agent', agentIdentityBlueprintId: BP_APP, 'sponsors@odata.bind': [`https://graph.microsoft.com/v1.0/groups/${GROUP}`] });
  assert.equal(readIf(env.GITHUB_OUTPUT), `agent_identity_id=${IDENTITY}\n`);
  assert.match(readIf(env.GITHUB_STEP_SUMMARY), new RegExp(`gh variable set AGENT_IDENTITY_ID --body ${IDENTITY}`));
  assert.match(r.out, /created Travel Agent/);
});

test('a stored identity id is reused and nothing is created', async () => {
  const env = pipelineEnv({ AGENT_IDENTITY_ID: IDENTITY });
  const net = pipeline({ identities: { [IDENTITY]: { id: IDENTITY, displayName: 'Travel Agent', agentIdentityBlueprintId: BP_APP.toUpperCase() } } });
  const r = await runReg(['--name', 'Travel Agent'], env, net);
  assert.equal(r.code, reg.EXIT.ok, r.err);
  assert.deepEqual(net.writes(), []);
  assert.match(r.out, /reused Travel Agent/);
  assert.equal(readIf(env.GITHUB_OUTPUT), `agent_identity_id=${IDENTITY}\n`);
  assert.equal(readIf(env.GITHUB_STEP_SUMMARY), '');
});

test('a stored identity from another blueprint, or one that is gone, stops the run', async () => {
  let net = pipeline({ identities: { [IDENTITY]: { id: IDENTITY, displayName: 'x', agentIdentityBlueprintId: OTHER_BP } } });
  let r = await runReg(['--name', 'Travel Agent'], pipelineEnv({ AGENT_IDENTITY_ID: IDENTITY }), net);
  assert.equal(r.code, reg.EXIT.usage);
  assert.match(r.err, /belongs to another blueprint/);
  assert.deepEqual(net.writes(), []);
  net = pipeline();
  r = await runReg(['--name', 'Travel Agent'], pipelineEnv({ AGENT_IDENTITY_ID: IDENTITY }), net);
  assert.equal(r.code, reg.EXIT.usage);
  assert.match(r.err, /does not exist/);
  assert.deepEqual(net.writes(), []);
});

test('a dry run signs in and looks up, but creates nothing', async () => {
  const env = pipelineEnv({ AGENT_BLUEPRINT_OBJECT_ID: BP_OBJ, AGENT_OWNER_IDS: OWNER });
  const net = pipeline();
  const r = await runReg(['--name', 'Travel Agent', '--register', '--dry-run'], env, net);
  assert.equal(r.code, reg.EXIT.ok, r.err);
  assert.deepEqual(net.writes(), []);
  assert.match(r.out, /dry run/);
  assert.match(r.out, /would create "Travel Agent"/);
  assert.equal(readIf(env.GITHUB_OUTPUT), '');
});

test('--register adds the identity to the agent registry once', async () => {
  const env = pipelineEnv({ AGENT_BLUEPRINT_OBJECT_ID: BP_OBJ, AGENT_OWNER_IDS: `${OWNER}, ${GROUP}` });
  const net = pipeline();
  let r = await runReg(['--name', 'Travel Agent', '--register'], env, net);
  assert.equal(r.code, reg.EXIT.ok, r.err);
  const post = net.writes().find(c => c.path === '/beta/agentRegistry/agentInstances');
  assert.deepEqual(post.body, { displayName: 'Travel Agent', ownerIds: [OWNER, GROUP], managedBy: BP_APP, agentIdentityBlueprintId: BP_OBJ, agentIdentityId: IDENTITY });
  assert.match(readIf(env.GITHUB_OUTPUT), /agent_instance_id=instance-1/);

  const again = pipeline({ identities: net.state.identities, instances: net.state.instances });
  r = await runReg(['--name', 'Travel Agent', '--register'], { ...env, AGENT_IDENTITY_ID: IDENTITY }, again);
  assert.equal(r.code, reg.EXIT.ok, r.err);
  assert.deepEqual(again.writes(), []);
  assert.match(r.out, /already listed \(instance-1\)/);
});

test('a registry refusal names the missing permission', async () => {
  const net = pipeline({ denyRegistry: true });
  const r = await runReg(['--name', 'Travel Agent', '--register'], pipelineEnv({ AGENT_BLUEPRINT_OBJECT_ID: BP_OBJ, AGENT_OWNER_IDS: OWNER }), net);
  assert.equal(r.code, reg.EXIT.failed);
  assert.match(r.err, /403 Authorization_RequestDenied/);
  assert.match(r.err, /iam-provisioning\.mjs --check/);
});

test('a federated credential mismatch explains itself', async () => {
  const net = pipeline({ entraError: 'AADSTS700213' });
  const r = await runReg(['--name', 'Travel Agent'], pipelineEnv(), net);
  assert.equal(r.code, reg.EXIT.usage);
  assert.match(r.err, /AADSTS700213/);
  assert.match(r.err, /does not match this repository and environment/);
  assert.ok(!net.calls.some(c => c.kind === 'graph'));
});

test('without id-token permission or a secret the run stops before Entra', async () => {
  let net = pipeline({ oidcFails: true });
  let r = await runReg(['--name', 'Travel Agent'], pipelineEnv(), net);
  assert.equal(r.code, reg.EXIT.usage);
  assert.match(r.err, /id-token: write/);
  assert.ok(!net.calls.some(c => c.kind === 'token'));
  net = pipeline();
  r = await runReg(['--name', 'Travel Agent'], pipelineEnv({ ACTIONS_ID_TOKEN_REQUEST_URL: '', ACTIONS_ID_TOKEN_REQUEST_TOKEN: '' }), net);
  assert.equal(r.code, reg.EXIT.usage);
  assert.equal(net.calls.length, 0);
});

test('a local run with an approved secret uses it instead of a GitHub token', async () => {
  const net = pipeline();
  const r = await runReg(['--name', 'Travel Agent', '--dry-run'],
    pipelineEnv({ ACTIONS_ID_TOKEN_REQUEST_URL: '', ACTIONS_ID_TOKEN_REQUEST_TOKEN: '', A365_BLUEPRINT_CLIENT_SECRET: 's3cret' }), net);
  assert.equal(r.code, reg.EXIT.ok, r.err);
  const tok = net.calls.find(c => c.kind === 'token');
  assert.equal(tok.form.client_secret, 's3cret');
  assert.equal(tok.form.client_assertion, undefined);
  assert.doesNotMatch(r.out + r.err, /s3cret/);
});

test('the pipeline rejects missing or malformed settings before signing in', async () => {
  for (const [argv, env, msg] of [
    [['--register', '--name', 'A'], pipelineEnv({ AGENT_BLUEPRINT_OBJECT_ID: BP_OBJ }), /AGENT_OWNER_IDS is required/],
    [['--register', '--name', 'A'], pipelineEnv({ AGENT_OWNER_IDS: OWNER }), /AGENT_BLUEPRINT_OBJECT_ID/],
    [['--name', 'A'], pipelineEnv({ TENANT_ID: 'contoso' }), /TENANT_ID/],
    [['--name', 'A'], pipelineEnv({ AGENT_IDENTITY_ID: 'x' }), /AGENT_IDENTITY_ID is not a GUID/],
    [['--name', 'A'], pipelineEnv({ AGENT_OWNER_IDS: 'me' }), /AGENT_OWNER_IDS/],
    [['--name', ''], pipelineEnv(), /--name/],
    [['--name'], pipelineEnv(), /needs a value/],
    [['--bogus'], pipelineEnv(), /Unknown option/],
  ]) {
    const net = pipeline();
    const r = await runReg(argv, env, net);
    assert.equal(r.code, reg.EXIT.usage, argv.join(' '));
    assert.match(r.err, msg, argv.join(' '));
    assert.equal(net.calls.length, 0, argv.join(' '));
  }
  const net = pipeline();
  const r = await runReg(['--name', 'A'], pipelineEnv({ AGENT_SPONSOR_GROUP_ID: '' }), net);
  assert.equal(r.code, reg.EXIT.usage);
  assert.match(r.err, /AGENT_SPONSOR_GROUP_ID is required/);
  assert.deepEqual(net.writes(), []);
});

test('the workflow template runs the script with OIDC and passes the name through the environment', () => {
  const yml = fs.readFileSync(path.join(kitDir, 'addons', 'iam-provisioning', 'references', 'register-agent.yml'), 'utf8');
  assert.match(yml, /^ {2}id-token: write$/m);
  assert.match(yml, /^ {2}contents: read$/m);
  assert.match(yml, /^ {4}environment: production$/m);
  assert.match(yml, /run: node \.a365-kit\/register-agent\.mjs --name "\$AGENT_DISPLAY_NAME"$/m);
  assert.doesNotMatch(yml, /run:.*\$\{\{/);
  assert.doesNotMatch(yml, /secrets\./);
  for (const v of ['TENANT_ID', 'AGENT_BLUEPRINT_APP_ID', 'AGENT_BLUEPRINT_OBJECT_ID', 'AGENT_SPONSOR_GROUP_ID', 'AGENT_IDENTITY_ID', 'AGENT_OWNER_IDS', 'AGENT_DISPLAY_NAME']) {
    assert.match(yml, new RegExp(`${v}: \\$\\{\\{ vars\\.${v} \\}\\}`), v);
  }
});
