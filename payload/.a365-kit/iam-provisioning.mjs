#!/usr/bin/env node
// Onboarding with separated duties: the IAM team creates and consents the agent blueprint,
// and engineering receives only its identifiers. --plan prints the IAM team's Graph requests,
// --check verifies a blueprint read-only, and --use-handoff points a project at it.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  GUID, GRAPH, GRAPH_APP_ID, UsageError, GraphError, readJson, azTenant, azToken, tokenClaims, graphClient, q,
  launchedDirectly,
} from './lib/graph.mjs';

export const OBSERVABILITY_APP_ID = '9b975845-388f-4429-889e-eab1ef63949c';
export const OTEL_WRITE = 'Agent365.Observability.OtelWrite';
export const GITHUB_ISSUER = 'https://token.actions.githubusercontent.com';
export const TOKEN_EXCHANGE_AUDIENCE = 'api://AzureADTokenExchange';
export const REGISTRY_ROLES = ['AgentInstance.ReadWrite.ManagedBy', 'AgentInstance.ReadWrite.All'];
export const EXIT = { ok: 0, usage: 2, notReady: 3 };

const HELP = `Usage: node .a365-kit/iam-provisioning.mjs --plan | --check | --use-handoff FILE [options]

For the IAM team, which owns the blueprint:
  --plan                  Print every Graph request the IAM team makes, in order. Calls nothing.
  --check                 Read-only. Report whether the blueprint is ready for engineering.
  --write-handoff FILE    With --check: write the identifiers engineering needs. No secrets.

For engineering, which receives the hand-off:
  --use-handoff FILE      Point this project's a365 config at the blueprint and print the
                          GitHub variables to set. Changes nothing in the tenant.
  --identity ID           With --use-handoff: the agent identity the pipeline created.

Options:
  --name NAME             Blueprint display name (--plan).
  --tenant ID             Tenant id. Default: a365.config.json, then az.
  --blueprint-app-id ID   The blueprint to check. Default: a365.generated.config.json.
  --sponsor-group ID      Object id of the sponsor group: a Microsoft 365 or dynamic group.
  --owner ID              Object id of the blueprint's human owner (--plan).
  --repo OWNER/NAME       The GitHub repository whose pipeline creates the agents.
  --environment NAME      The GitHub environment the pipeline runs in. Default: production.
  --repo-id N             The repository's numeric id, from: gh api repos/OWNER/NAME --jq .id
  --scopes LIST           Microsoft Graph delegated scopes the agents inherit, comma separated.
  --no-observability      Leave out the Agent 365 observability permission.
  --registry              Let the pipeline add agents to the agent registry (non-Microsoft 365 agents).
  --config-dir DIR        Folder holding the a365 config files. Default: .
  --force                 With --use-handoff: replace different values already in the config files.

Exit codes: 0 ready, 2 usage or sign-in problem, 3 not ready.
`;

export function parseArgs(argv) {
  const o = { mode: null, environment: 'production', scopes: [], observability: true, registry: false, configDir: '.', force: false };
  const value = (i, name) => {
    if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) throw new UsageError(`${name} needs a value`);
    return argv[i + 1];
  };
  const setMode = m => { if (o.mode && o.mode !== m) throw new UsageError('Choose one of --plan, --check or --use-handoff.'); o.mode = m; };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') o.help = true;
    else if (a === '--plan') setMode('plan');
    else if (a === '--check') setMode('check');
    else if (a === '--use-handoff') { setMode('use'); o.handoffIn = value(i++, a); }
    else if (a === '--write-handoff') o.handoffOut = value(i++, a);
    else if (a === '--identity') o.identity = value(i++, a);
    else if (a === '--name') o.name = value(i++, a);
    else if (a === '--tenant') o.tenant = value(i++, a);
    else if (a === '--blueprint-app-id') o.blueprintAppId = value(i++, a);
    else if (a === '--sponsor-group') o.sponsorGroup = value(i++, a);
    else if (a === '--owner') o.owner = value(i++, a);
    else if (a === '--repo') o.repo = value(i++, a);
    else if (a === '--environment') o.environment = value(i++, a);
    else if (a === '--repo-id') o.repoId = value(i++, a);
    else if (a === '--scopes') o.scopes = [...new Set(value(i++, a).split(/[,\s]+/).filter(Boolean))];
    else if (a === '--no-observability') o.observability = false;
    else if (a === '--registry') o.registry = true;
    else if (a === '--config-dir') o.configDir = value(i++, a);
    else if (a === '--force') o.force = true;
    else throw new UsageError(`Unknown option: ${a}`);
  }
  if (o.help) return o;
  if (!o.mode) throw new UsageError('Choose --plan, --check or --use-handoff. See --help.');
  if (o.handoffOut && o.mode !== 'check') throw new UsageError('--write-handoff goes with --check.');
  if (o.identity && o.mode !== 'use') throw new UsageError('--identity goes with --use-handoff.');
  for (const [k, v] of [['tenant', o.tenant], ['blueprint-app-id', o.blueprintAppId], ['sponsor-group', o.sponsorGroup], ['owner', o.owner], ['identity', o.identity]]) {
    if (v !== undefined && !GUID.test(v)) throw new UsageError(`--${k} is not a GUID: ${v}`);
  }
  if (o.repo !== undefined && !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(o.repo)) throw new UsageError(`--repo is not OWNER/NAME: ${o.repo}`);
  if (o.repoId !== undefined && !/^\d+$/.test(o.repoId)) throw new UsageError(`--repo-id is not a number: ${o.repoId}`);
  if (!/^[A-Za-z0-9_.-]+$/.test(o.environment)) throw new UsageError(`--environment has unexpected characters: ${o.environment}`);
  if (o.scopes.some(s => !/^[A-Za-z][A-Za-z0-9.]*$/.test(s))) throw new UsageError('--scopes takes names such as Mail.Read,Calendars.ReadWrite');
  return o;
}

export function githubSubject(repo, environment) {
  return `repo:${repo}:environment:${environment}`;
}

// GitHub repositories created on or after 15 July 2026 put immutable ids in the subject claim,
// so a name-based subject no longer matches. repository_id identifies the repository either way.
export function githubExpression(repoId, environment) {
  return `claims['sub'] matches 'repo:*:environment:${environment}' and claims['repository_id'] eq '${repoId}'`;
}

export function federatedCredential(o) {
  const base = { name: 'agent365-pipeline', issuer: GITHUB_ISSUER, audiences: [TOKEN_EXCHANGE_AUDIENCE] };
  return o.repoId
    ? { ...base, claimsMatchingExpression: { value: githubExpression(o.repoId, o.environment), languageVersion: 1 } }
    : { ...base, subject: githubSubject(o.repo, o.environment) };
}

export function adminConsentUrl(tenant, blueprintAppId, scopes) {
  return `https://login.microsoftonline.com/${tenant}/v2.0/adminconsent` +
    `?client_id=${blueprintAppId}` +
    `&scope=${encodeURIComponent(scopes.join(' '))}` +
    `&redirect_uri=${encodeURIComponent('https://entra.microsoft.com/TokenAuthorize')}` +
    `&state=${randomUUID().replace(/-/g, '')}`;
}

export function plan(o) {
  const t = o.tenant ?? '<tenant id>';
  const name = o.name ?? '<blueprint display name>';
  const sponsor = o.sponsorGroup ?? '<sponsor group object id>';
  const owner = o.owner ?? '<owner user object id>';
  const repo = o.repo ?? '<owner>/<repository>';
  const scopes = o.scopes.length ? o.scopes : ['<Graph scope>'];
  const lines = [];
  const say = s => lines.push(s);
  const request = (method, url, body) => {
    say(`  ${method} ${GRAPH}${url}`);
    if (body) for (const l of JSON.stringify(body, null, 2).split('\n')) say('  ' + l);
  };
  say('Agent 365 provisioning with separated duties');
  say('The IAM team creates and consents the blueprint. Engineering receives identifiers only, and');
  say('its pipeline creates agent identities as the blueprint, with no secret, through GitHub.');
  say('');
  say('Roles: steps 1 to 4 need Agent ID Developer, which covers blueprints the person creates, or');
  say('Agent ID Administrator. Step 5 needs a Cloud Application Administrator or Application');
  say('Administrator, the roles Microsoft Entra names for consent on a blueprint. A Global');
  say('Administrator can run every step.');
  say('');
  say('1. Create the blueprint, with its sponsor and a human owner');
  request('POST', '/v1.0/applications/microsoft.graph.agentIdentityBlueprint', {
    displayName: name,
    'sponsors@odata.bind': [`${GRAPH}/v1.0/groups/${sponsor}`],
    'owners@odata.bind': [`${GRAPH}/v1.0/users/${owner}`],
  });
  say('  The sponsor must be a user, a Microsoft 365 group or a dynamic group; an assigned security');
  say('  group is rejected. Owners must be users or service principals, never groups. Keep a human');
  say('  owner, or nobody can manage the blueprint day to day. Record the returned id and appId.');
  say('');
  say('2. Create the blueprint principal');
  request('POST', '/v1.0/servicePrincipals/microsoft.graph.agentIdentityBlueprintPrincipal', { appId: '<blueprint appId>' });
  say('');
  say(`3. Trust the pipeline in ${repo}, environment ${o.environment}`);
  request('POST', `/${o.repoId ? 'beta' : 'v1.0'}/applications/<blueprint id>/federatedIdentityCredentials`, federatedCredential({ ...o, repo }));
  if (o.repoId) {
    say('  The expression matches the repository by its numeric id, so it survives a rename and');
    say('  GitHub\'s immutable subject format. Both clauses are needed: the wildcard alone would');
    say('  trust any repository with that environment name.');
  } else {
    say('  Repositories created on or after 15 July 2026 send an immutable subject, which this');
    say('  name-based subject does not match. For those, pass --repo-id to get a claims expression.');
  }
  say('  No secret leaves Entra. GitHub signs a short-lived token for this repository and environment.');
  say('');
  say('4. Choose what agent identities inherit');
  request('POST', '/v1.0/applications/<blueprint id>/microsoft.graph.agentIdentityBlueprint/inheritablePermissions', {
    resourceAppId: GRAPH_APP_ID,
    inheritableScopes: { '@odata.type': 'microsoft.graph.enumeratedScopes', scopes },
  });
  if (o.observability) {
    request('POST', '/v1.0/applications/<blueprint id>/microsoft.graph.agentIdentityBlueprint/inheritablePermissions', {
      resourceAppId: OBSERVABILITY_APP_ID,
      inheritableScopes: { '@odata.type': 'microsoft.graph.enumeratedScopes', scopes: [OTEL_WRITE] },
    });
  }
  say('  Keep the nested @odata.type. A flat body is accepted but saved as noScopes, which grants');
  say('  nothing. Inheritance passes on only what step 5 consents.');
  say('');
  const consentScopes = [...scopes.map(s => `${GRAPH}/${s}`), ...(o.observability ? [`api://${OBSERVABILITY_APP_ID}/${OTEL_WRITE}`] : [])];
  say('5. Grant tenant-wide consent, in one of two ways');
  say('  A. A Cloud Application Administrator or Application Administrator opens this link, reviews');
  say('     the scopes and accepts:');
  say('     ' + adminConsentUrl(t, o.blueprintAppId ?? '<blueprint appId>', consentScopes));
  say('  B. The same administrator posts the grants directly, once per resource. An app holding');
  say('     DelegatedPermissionGrant.ReadWrite.All could do this unattended, but it could then consent');
  say('     to anything tenant-wide, so prefer A where a person should review each blueprint.');
  request('POST', '/v1.0/oauth2PermissionGrants', {
    clientId: '<blueprint principal id>', consentType: 'AllPrincipals', resourceId: '<Microsoft Graph service principal id>', scope: scopes.join(' '),
  });
  if (o.observability) {
    request('POST', '/v1.0/oauth2PermissionGrants', {
      clientId: '<blueprint principal id>', consentType: 'AllPrincipals', resourceId: '<observability service principal id>', scope: OTEL_WRITE,
    });
    say('  Agent identities inherit this consent. Exporters that sign in as the blueprint itself, such');
    say('  as the kit\'s Java, Go and Rust examples, also need the observability application role on the');
    say('  blueprint principal, once. If an agent\'s spans are rejected with 401 or 403, an Application');
    say('  Administrator runs grant-observability.mjs --grant in its project; the pipeline cannot.');
  }
  say('');
  let step = 6;
  if (o.registry) {
    say(`${step++}. Let the pipeline add agents to the agent registry`);
    say('  This is a Microsoft Graph application permission, so it needs a Privileged Role Administrator.');
    say(`  GET ${GRAPH}/v1.0/servicePrincipals?$filter=appId eq '${GRAPH_APP_ID}'&$select=id,appRoles`);
    say(`  Take the id of the ${REGISTRY_ROLES[0]} app role from the response.`);
    request('POST', '/v1.0/servicePrincipals/<blueprint principal id>/appRoleAssignments', {
      principalId: '<blueprint principal id>', resourceId: '<Microsoft Graph service principal id>', appRoleId: `<id of ${REGISTRY_ROLES[0]}>`,
    });
    say('  Agents published to Teams and Microsoft 365 Copilot are added by the admin centre upload');
    say('  instead, and do not need this.');
    say('');
  }
  say(`${step}. Check the blueprint and hand off its identifiers`);
  const args = [`--blueprint-app-id <blueprint appId>`, `--sponsor-group ${sponsor}`, `--repo ${repo}`];
  if (o.repoId) args.push(`--repo-id ${o.repoId}`);
  if (o.environment !== 'production') args.push(`--environment ${o.environment}`);
  if (o.scopes.length) args.push(`--scopes ${o.scopes.join(',')}`);
  if (!o.observability) args.push('--no-observability');
  if (o.registry) args.push('--registry');
  say(`  node .a365-kit/iam-provisioning.mjs --check ${args.join(' ')} --write-handoff a365.handoff.json`);
  say('  The file holds identifiers only. Send it to engineering the way your organisation shares');
  say('  configuration. Issue a client secret only if a pipeline cannot use the federated credential.');
  return lines;
}

function configIds(o, read) {
  const dir = path.resolve(o.configDir);
  const cfg = read(path.join(dir, 'a365.config.json')) ?? {};
  const gen = read(path.join(dir, 'a365.generated.config.json')) ?? {};
  return { tenant: o.tenant ?? cfg.tenantId, blueprintAppId: o.blueprintAppId ?? gen.agentBlueprintId };
}

const OWNER_TYPES = new Set(['#microsoft.graph.user']);

function matchesSubject(subject, o) {
  const m = /^repo:([^@/:]+)(?:@(\d+))?\/([^@/:]+)(?:@(\d+))?:environment:(.+)$/i.exec(subject ?? '');
  if (!m) return false;
  const [owner, name] = o.repo.split('/');
  return m[1].toLowerCase() === owner.toLowerCase() && m[3].toLowerCase() === name.toLowerCase()
    && m[5] === o.environment && (!o.repoId || !m[4] || m[4] === o.repoId);
}

export function assessCredentials(fics, o) {
  const github = fics.filter(f => f.issuer === GITHUB_ISSUER);
  const problems = [];
  for (const f of github) {
    const expr = f.claimsMatchingExpression?.value ?? '';
    if (expr && /\*/.test(expr) && !/claims\['repository_id'\]\s+eq\s+'\d+'/.test(expr)) {
      problems.push(`federated credential "${f.name}" uses a wildcard without a repository_id clause, so any GitHub repository can match it`);
    }
  }
  if (!o.repo) return { matched: null, github, problems };
  const matched = github.find(f => {
    if (!(f.audiences ?? []).includes(TOKEN_EXCHANGE_AUDIENCE)) return false;
    if (f.subject) return matchesSubject(f.subject, o);
    const expr = f.claimsMatchingExpression?.value ?? '';
    if (!expr.includes(`:environment:${o.environment}'`)) return false;
    return o.repoId ? expr.includes(`claims['repository_id'] eq '${o.repoId}'`) : /repository_id/.test(expr);
  });
  return { matched: matched ?? null, github, problems };
}

function inheritedScopes(entry) {
  const kind = (entry?.inheritableScopes?.['@odata.type'] ?? '').replace(/^#/, '');
  if (kind === 'microsoft.graph.allAllowedScopes') return { kind: 'all', scopes: [] };
  if (kind === 'microsoft.graph.enumeratedScopes') return { kind: 'listed', scopes: entry.inheritableScopes.scopes ?? [] };
  return { kind: entry ? 'none' : 'absent', scopes: [] };
}

const covers = (inh, wanted) => inh.kind === 'all' || (inh.kind === 'listed' && wanted.every(s => inh.scopes.includes(s)));

export async function check(g, ids, o) {
  const rows = [];
  const add = (status, what, detail = '') => rows.push({ status, what, detail });
  const found = (await g.get(`/v1.0/applications/microsoft.graph.agentIdentityBlueprint?$filter=${q(`appId eq '${ids.blueprintAppId}'`)}&$select=id,appId,displayName,passwordCredentials`)).value ?? [];
  if (!found.length) {
    add('MISSING', 'Blueprint', `no agent identity blueprint has appId ${ids.blueprintAppId}`);
    return { rows };
  }
  const bp = found[0];
  add('ok', 'Blueprint', `${bp.displayName} (${bp.appId})`);

  // Owners and sponsors are advisory, so a directory that will not show them is a warning, not a stop.
  const optional = p => p.then(r => r.value ?? []).catch(e => { if (e instanceof GraphError) return null; throw e; });
  const [owners, sponsors, principals, fics, inheritable, graphSp, obsSp] = await Promise.all([
    optional(g.get(`/v1.0/applications/${bp.id}/owners?$select=id,displayName`)),
    optional(g.get(`/v1.0/applications/${bp.id}/microsoft.graph.agentIdentityBlueprint/sponsors?$select=id,displayName`)),
    g.get(`/v1.0/servicePrincipals?$filter=${q(`appId eq '${bp.appId}'`)}&$select=id,displayName`).then(r => r.value ?? []),
    g.get(`/beta/applications/${bp.id}/federatedIdentityCredentials`).then(r => r.value ?? []),
    g.get(`/v1.0/applications/${bp.id}/microsoft.graph.agentIdentityBlueprint/inheritablePermissions`).then(r => r.value ?? []),
    g.get(`/v1.0/servicePrincipals?$filter=${q(`appId eq '${GRAPH_APP_ID}'`)}&$select=id,appRoles`).then(r => (r.value ?? [])[0]),
    o.observability ? g.get(`/v1.0/servicePrincipals?$filter=${q(`appId eq '${OBSERVABILITY_APP_ID}'`)}&$select=id,displayName`).then(r => (r.value ?? [])[0]) : null,
  ]);

  if (owners === null) add('WARNING', 'Human owner', 'could not read the owners');
  else if (owners.some(x => OWNER_TYPES.has(x['@odata.type']))) add('ok', 'Human owner', owners.filter(x => OWNER_TYPES.has(x['@odata.type'])).map(x => x.displayName).join(', '));
  else add('WARNING', 'Human owner', 'none: add a user as owner so someone can manage the blueprint');
  if (sponsors === null) add('WARNING', 'Blueprint sponsors', 'could not read the sponsors');
  else add(sponsors.length ? 'ok' : 'WARNING', 'Blueprint sponsors', sponsors.length ? sponsors.map(x => x.displayName).join(', ') : 'none listed');

  if (o.sponsorGroup) {
    try {
      const grp = await g.get(`/v1.0/groups/${o.sponsorGroup}?$select=id,displayName,groupTypes`);
      const types = grp.groupTypes ?? [];
      if (types.includes('Unified') || types.includes('DynamicMembership')) add('ok', 'Sponsor group for new agents', grp.displayName);
      else add('MISSING', 'Sponsor group for new agents', `${grp.displayName} is an assigned security group; use a Microsoft 365 or dynamic group`);
    } catch (e) {
      if (!(e instanceof GraphError) || e.status !== 404) throw e;
      add('MISSING', 'Sponsor group for new agents', `no group has id ${o.sponsorGroup}`);
    }
  } else {
    add('WARNING', 'Sponsor group for new agents', 'not given: pass --sponsor-group; creating an agent identity needs a sponsor');
  }

  const principal = principals[0];
  if (principal) add('ok', 'Blueprint principal', principal.id);
  else add('MISSING', 'Blueprint principal', 'create it: POST /v1.0/servicePrincipals/microsoft.graph.agentIdentityBlueprintPrincipal');

  const cred = assessCredentials(fics, o);
  for (const p of cred.problems) add('MISSING', 'Federated credential', p);
  if (o.repo) {
    if (cred.matched) add('ok', 'Pipeline trust', `${o.repo}, environment ${o.environment} ("${cred.matched.name}")`);
    else add('MISSING', 'Pipeline trust', `no federated credential trusts ${o.repo}, environment ${o.environment}${o.repoId ? '' : ' (pass --repo-id if it uses a claims expression)'}`);
  } else {
    add(cred.github.length ? 'ok' : 'WARNING', 'Pipeline trust', cred.github.length ? `${cred.github.length} GitHub federated credential(s); pass --repo to match one` : 'no GitHub federated credential');
  }
  const secrets = bp.passwordCredentials ?? [];
  if (secrets.length) add('WARNING', 'Client secrets', `${secrets.length} on the blueprint; the pipeline should use the federated credential`);

  const graphInh = inheritedScopes(inheritable.find(x => x.resourceAppId === GRAPH_APP_ID));
  const wanted = o.scopes;
  if (wanted.length) {
    if (covers(graphInh, wanted)) add('ok', 'Inherited Graph scopes', graphInh.kind === 'all' ? 'all allowed scopes' : graphInh.scopes.join(' '));
    else add('MISSING', 'Inherited Graph scopes', graphInh.kind === 'none'
      ? 'saved as noScopes: recreate it with inheritableScopes.@odata.type set to microsoft.graph.enumeratedScopes'
      : `missing ${wanted.filter(s => !graphInh.scopes.includes(s)).join(' ') || 'all'}`);
  } else {
    add('ok', 'Inherited Graph scopes', graphInh.kind === 'listed' ? graphInh.scopes.join(' ') || 'none' : graphInh.kind === 'all' ? 'all allowed scopes' : 'none configured');
  }

  const grants = principal
    ? (await g.get(`/v1.0/oauth2PermissionGrants?$filter=${q(`clientId eq '${principal.id}'`)}`)).value ?? []
    : [];
  const consented = resourceId => (grants.find(x => x.consentType === 'AllPrincipals' && x.resourceId === resourceId)?.scope ?? '').split(' ').filter(Boolean);
  const needGraph = wanted.length ? wanted : graphInh.scopes;
  if (needGraph.length) {
    const have = graphSp ? consented(graphSp.id) : [];
    const lacking = needGraph.filter(s => !have.includes(s));
    add(lacking.length ? 'MISSING' : 'ok', 'Tenant-wide consent, Graph', lacking.length ? `not consented: ${lacking.join(' ')}` : needGraph.join(' '));
  } else {
    add('ok', 'Tenant-wide consent, Graph', 'not checked: pass --scopes to name the scopes agents need');
  }

  if (o.observability) {
    const obsInh = inheritedScopes(inheritable.find(x => (x.resourceAppId ?? '').toLowerCase() === OBSERVABILITY_APP_ID));
    add(covers(obsInh, [OTEL_WRITE]) ? 'ok' : 'MISSING', 'Inherited observability', covers(obsInh, [OTEL_WRITE]) ? OTEL_WRITE : `${OTEL_WRITE} is not inheritable`);
    if (!obsSp) add('MISSING', 'Observability consent', `the observability API has no service principal: az ad sp create --id ${OBSERVABILITY_APP_ID}`);
    else add(consented(obsSp.id).includes(OTEL_WRITE) ? 'ok' : 'MISSING', 'Observability consent', consented(obsSp.id).includes(OTEL_WRITE) ? OTEL_WRITE : `${OTEL_WRITE} is not consented tenant-wide`);
  }

  if (o.registry) {
    const roleIds = new Set((graphSp?.appRoles ?? []).filter(r => REGISTRY_ROLES.includes(r.value)).map(r => r.id));
    const assigned = principal
      ? ((await g.get(`/v1.0/servicePrincipals/${principal.id}/appRoleAssignments`)).value ?? []).some(a => a.resourceId === graphSp?.id && roleIds.has(a.appRoleId))
      : false;
    add(assigned ? 'ok' : 'MISSING', 'Agent registry permission', assigned ? REGISTRY_ROLES.join(' or ') : `the blueprint principal needs ${REGISTRY_ROLES[0]}`);
  }

  return {
    rows,
    handoff: {
      schema: 1,
      tenantId: ids.tenant,
      blueprintAppId: bp.appId,
      blueprintObjectId: bp.id,
      blueprintPrincipalId: principal?.id ?? null,
      sponsorGroupId: o.sponsorGroup ?? null,
      github: o.repo ? { repository: o.repo, environment: o.environment } : null,
      inheritedScopes: needGraph,
      observability: o.observability,
      registry: o.registry,
      checkedUtc: new Date().toISOString().replace(/\.\d+Z$/, 'Z'),
    },
  };
}

function writeJson(file, value) {
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
}

export function readHandoff(file, read = readJson) {
  const h = read(path.resolve(file));
  if (!h) throw new UsageError(`Hand-off file not found: ${file}`);
  if (h.schema !== 1) throw new UsageError(`${file} is not a hand-off file this kit understands (schema ${h.schema}).`);
  for (const k of ['tenantId', 'blueprintAppId', 'blueprintObjectId', 'blueprintPrincipalId']) {
    if (!GUID.test(h[k] ?? '')) throw new UsageError(`${file}: ${k} is missing or not a GUID.`);
  }
  if (h.sponsorGroupId != null && !GUID.test(h.sponsorGroupId)) throw new UsageError(`${file}: sponsorGroupId is not a GUID.`);
  return h;
}

// The rest of the kit reads these keys, so a blueprint IAM created looks like one setup created.
export function applyHandoff(h, o, log) {
  const dir = path.resolve(o.configDir);
  const changes = [
    ['a365.config.json', { tenantId: h.tenantId }],
    ['a365.generated.config.json', {
      agentBlueprintId: h.blueprintAppId,
      agentBlueprintObjectId: h.blueprintObjectId,
      agentBlueprintServicePrincipalObjectId: h.blueprintPrincipalId,
      ...(o.identity ? { agenticAppId: o.identity } : {}),
    }],
  ];
  const plans = changes.map(([name, values]) => {
    const file = path.join(dir, name);
    const current = readJson(file) ?? {};
    const conflicts = Object.entries(values).filter(([k, v]) => current[k] !== undefined && current[k] !== v).map(([k]) => k);
    return { name, file, current, values, conflicts };
  });
  const conflicting = plans.filter(p => p.conflicts.length);
  if (conflicting.length && !o.force) {
    throw new UsageError(`These values differ from the hand-off and were left alone: ${conflicting.map(p => `${p.name} (${p.conflicts.join(', ')})`).join('; ')}. Re-run with --force to replace them.`);
  }
  for (const p of plans) {
    writeJson(p.file, { ...p.current, ...p.values });
    log(`Wrote ${p.name}: ${Object.keys(p.values).join(', ')}`);
  }
}

export function githubSetup(h) {
  const vars = [
    ['TENANT_ID', h.tenantId],
    ['AGENT_BLUEPRINT_APP_ID', h.blueprintAppId],
    ['AGENT_BLUEPRINT_OBJECT_ID', h.blueprintObjectId],
    ...(h.sponsorGroupId ? [['AGENT_SPONSOR_GROUP_ID', h.sponsorGroupId]] : []),
  ];
  return vars.map(([k, v]) => `gh variable set ${k} --body ${v}`);
}

export async function main(argv, deps = {}) {
  const log = deps.log ?? (s => process.stdout.write(s + '\n'));
  const err = deps.err ?? (s => process.stderr.write(s + '\n'));
  try {
    const o = parseArgs(argv);
    if (o.help) { log(HELP); return EXIT.ok; }

    if (o.mode === 'plan') {
      for (const l of plan(o)) log(l);
      return EXIT.ok;
    }

    if (o.mode === 'use') {
      const h = readHandoff(o.handoffIn, deps.readJson);
      applyHandoff(h, o, log);
      log('');
      log('Engineering never runs a365 setup in this project: the blueprint and its consent belong to the IAM team.');
      log('Set these repository variables, then add the workflow from the iam-provisioning add-on:');
      for (const l of githubSetup(h)) log('  ' + l);
      log('  gh variable set AGENT_DISPLAY_NAME --body "<the agent\'s display name>"');
      if (h.registry) log('  gh variable set AGENT_OWNER_IDS --body "<owner user object ids, comma separated>"');
      if (h.github) log(`Create the GitHub environment "${h.github.environment}" in ${h.github.repository}; the federated credential trusts only that environment.`);
      if (!o.identity) log('After the first run, set AGENT_IDENTITY_ID to the id it reports, and run this again with --identity <id>.');
      return EXIT.ok;
    }

    const ids = configIds(o, deps.readJson ?? readJson);
    if (!GUID.test(ids.blueprintAppId ?? '')) throw new UsageError('No blueprint: pass --blueprint-app-id, or run from a project whose a365.generated.config.json names one.');
    if (!ids.tenant) {
      ids.tenant = (deps.currentTenant ?? azTenant)();
      log(`Tenant              ${ids.tenant} (from az)`);
    }
    const token = (deps.getToken ?? azToken)(ids.tenant);
    const claims = tokenClaims(token);
    if (claims.tid && claims.tid.toLowerCase() !== ids.tenant.toLowerCase()) {
      throw new UsageError(`az is signed in to tenant ${claims.tid}, but the blueprint is in ${ids.tenant}. Run: az login --tenant ${ids.tenant}`);
    }
    log(`Signed in as        ${claims.upn ?? claims.unique_name ?? claims.oid ?? 'unknown'} (tenant ${ids.tenant})`);
    const result = await check(graphClient(token, deps.fetch ?? fetch), ids, o);
    for (const r of result.rows) log(`  ${r.what.padEnd(30)} ${r.status.padEnd(8)} ${r.detail}`);
    const missing = result.rows.filter(r => r.status === 'MISSING');
    if (missing.length) {
      log('');
      log(`Not ready: ${missing.length} item(s) missing. Run --plan for the requests that fix them.`);
      if (o.handoffOut) log('No hand-off file was written.');
      return EXIT.notReady;
    }
    log('');
    log('Ready: engineering can create agent identities from this blueprint.');
    if (o.handoffOut) {
      writeJson(path.resolve(o.handoffOut), result.handoff);
      log(`Wrote ${o.handoffOut}. It holds identifiers only; share it with engineering.`);
    }
    return EXIT.ok;
  } catch (e) {
    if (e instanceof UsageError) { err(e.message); return EXIT.usage; }
    if (e instanceof GraphError) { err(`Microsoft Graph returned ${e.status} ${e.code}: ${e.message}`); return EXIT.usage; }
    throw e;
  }
}

if (launchedDirectly(import.meta.url)) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code; });
}
