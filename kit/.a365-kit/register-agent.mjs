#!/usr/bin/env node
// Runs in engineering's pipeline. Signs in as the blueprint the IAM team created, through the
// GitHub federated credential, then creates or reuses the agent identity and, with --register,
// its entry in the agent registry. It can do only what the blueprint was granted.
import fs from 'node:fs';
import { GUID, GRAPH, UsageError, GraphError, graphClient, q, launchedDirectly } from './lib/graph.mjs';

export const EXIT = { ok: 0, failed: 1, usage: 2 };
const TOKEN_EXCHANGE_AUDIENCE = 'api://AzureADTokenExchange';

const HELP = `Usage: node .a365-kit/register-agent.mjs --name NAME [--register] [--dry-run]

Signs in as the agent blueprint and creates the agent identity, or reuses the one an earlier
run created. Meant for a GitHub Actions job with "id-token: write".

  --name NAME     The agent identity's display name.
  --register      Also add the agent to the agent registry, unless it is there already.
  --dry-run       Sign in and look things up, but create nothing.

Environment (repository variables in the workflow):
  TENANT_ID, AGENT_BLUEPRINT_APP_ID   required
  AGENT_SPONSOR_GROUP_ID              required to create an identity
  AGENT_IDENTITY_ID                   the identity an earlier run created; reused when set
  AGENT_BLUEPRINT_OBJECT_ID           required with --register
  AGENT_OWNER_IDS                     with --register: owner object ids, comma separated
  A365_BLUEPRINT_CLIENT_SECRET        local testing only, when there is no GitHub token

Exit codes: 0 done, 1 a Microsoft call failed, 2 usage or sign-in problem.
`;

export function parseArgs(argv) {
  const o = { register: false, dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') o.help = true;
    else if (a === '--register') o.register = true;
    else if (a === '--dry-run') o.dryRun = true;
    else if (a === '--name') {
      if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) throw new UsageError('--name needs a value');
      o.name = argv[++i].trim();
    }
    else throw new UsageError(`Unknown option: ${a}`);
  }
  if (!o.help && !o.name) throw new UsageError('Give the agent\'s display name with --name.');
  return o;
}

export function readEnv(env, o) {
  const e = {
    tenant: env.TENANT_ID, blueprintAppId: env.AGENT_BLUEPRINT_APP_ID, blueprintObjectId: env.AGENT_BLUEPRINT_OBJECT_ID,
    sponsorGroup: env.AGENT_SPONSOR_GROUP_ID, identityId: env.AGENT_IDENTITY_ID,
    ownerIds: (env.AGENT_OWNER_IDS ?? '').split(/[,\s]+/).filter(Boolean),
  };
  const need = (k, label) => { if (!GUID.test(e[k] ?? '')) throw new UsageError(`${label} is missing or not a GUID.`); };
  need('tenant', 'TENANT_ID');
  need('blueprintAppId', 'AGENT_BLUEPRINT_APP_ID');
  for (const [k, label] of [['identityId', 'AGENT_IDENTITY_ID'], ['sponsorGroup', 'AGENT_SPONSOR_GROUP_ID'], ['blueprintObjectId', 'AGENT_BLUEPRINT_OBJECT_ID']]) {
    if (e[k] && !GUID.test(e[k])) throw new UsageError(`${label} is not a GUID: ${e[k]}`);
  }
  if (e.ownerIds.some(x => !GUID.test(x))) throw new UsageError('AGENT_OWNER_IDS holds a value that is not a GUID.');
  if (o.register) {
    need('blueprintObjectId', 'AGENT_BLUEPRINT_OBJECT_ID');
    if (!e.ownerIds.length) throw new UsageError('AGENT_OWNER_IDS is required with --register: the registry needs at least one owner.');
  }
  return e;
}

// GitHub signs a token for this repository and environment; Entra trades it for a blueprint
// token when the IAM team's federated credential matches. No secret is involved.
export async function blueprintToken(env, e, fetchImpl) {
  let assertion;
  if (env.ACTIONS_ID_TOKEN_REQUEST_URL && env.ACTIONS_ID_TOKEN_REQUEST_TOKEN) {
    const sep = env.ACTIONS_ID_TOKEN_REQUEST_URL.includes('?') ? '&' : '?';
    const res = await fetchImpl(`${env.ACTIONS_ID_TOKEN_REQUEST_URL}${sep}audience=${encodeURIComponent(TOKEN_EXCHANGE_AUDIENCE)}`, {
      headers: { authorization: `bearer ${env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}` },
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body.value) throw new UsageError(`GitHub did not issue an OIDC token (HTTP ${res.status}). The job needs "permissions: id-token: write".`);
    assertion = body.value;
  } else if (!env.A365_BLUEPRINT_CLIENT_SECRET) {
    throw new UsageError('No GitHub OIDC token and no A365_BLUEPRINT_CLIENT_SECRET. Run this in a GitHub Actions job with "id-token: write".');
  }
  const form = new URLSearchParams({ client_id: e.blueprintAppId, scope: `${GRAPH}/.default`, grant_type: 'client_credentials' });
  if (assertion) {
    form.set('client_assertion_type', 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer');
    form.set('client_assertion', assertion);
  } else {
    form.set('client_secret', env.A365_BLUEPRINT_CLIENT_SECRET);
  }
  const res = await fetchImpl(`https://login.microsoftonline.com/${e.tenant}/oauth2/v2.0/token`, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form.toString(),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.access_token) {
    const code = (body.error_description ?? '').match(/AADSTS\d+/)?.[0] ?? body.error ?? `HTTP ${res.status}`;
    const hint = /AADSTS(70021|700211|700213)\b/.test(code)
      ? ' The federated credential does not match this repository and environment; ask the IAM team to run iam-provisioning.mjs --check with --repo.'
      : '';
    throw new UsageError(`Entra refused the blueprint sign-in (${code}).${hint}`);
  }
  return body.access_token;
}

// A blueprint token can create identities and read one by id, but cannot list them, so the id
// from the first run is what makes later runs reuse the identity instead of adding another.
export async function ensureIdentity(g, e, o, log) {
  if (e.identityId) {
    let found;
    try {
      found = await g.get(`/v1.0/servicePrincipals/${e.identityId}/microsoft.graph.agentIdentity?$select=id,displayName,agentIdentityBlueprintId`);
    } catch (err) {
      if (err instanceof GraphError && err.status === 404) {
        throw new UsageError(`AGENT_IDENTITY_ID ${e.identityId} does not exist. Clear the variable to create a new identity.`);
      }
      throw err;
    }
    if ((found.agentIdentityBlueprintId ?? '').toLowerCase() !== e.blueprintAppId.toLowerCase()) {
      throw new UsageError(`AGENT_IDENTITY_ID ${e.identityId} belongs to another blueprint.`);
    }
    log(`Agent identity      reused ${found.displayName} (${found.id})`);
    return { id: found.id, created: false };
  }
  if (!GUID.test(e.sponsorGroup ?? '')) throw new UsageError('AGENT_SPONSOR_GROUP_ID is required to create an agent identity.');
  if (o.dryRun) {
    log(`Agent identity      would create "${o.name}"`);
    return { id: null, created: false };
  }
  const made = await g.post('/v1.0/servicePrincipals/microsoft.graph.agentIdentity', {
    displayName: o.name,
    agentIdentityBlueprintId: e.blueprintAppId,
    'sponsors@odata.bind': [`${GRAPH}/v1.0/groups/${e.sponsorGroup}`],
  });
  log(`Agent identity      created ${made.displayName ?? o.name} (${made.id})`);
  return { id: made.id, created: true };
}

export async function ensureRegistration(g, e, o, identityId, log) {
  if (!identityId) { log('Agent registry      would add the new identity'); return null; }
  const existing = (await g.get(`/beta/agentRegistry/agentInstances?$filter=${q(`agentIdentityId eq '${identityId}'`)}&$select=id,displayName`)).value ?? [];
  if (existing.length) {
    log(`Agent registry      already listed (${existing[0].id})`);
    return existing[0].id;
  }
  if (o.dryRun) { log('Agent registry      would add it'); return null; }
  const made = await g.post('/beta/agentRegistry/agentInstances', {
    displayName: o.name,
    ownerIds: e.ownerIds,
    managedBy: e.blueprintAppId,
    agentIdentityBlueprintId: e.blueprintObjectId,
    agentIdentityId: identityId,
  });
  log(`Agent registry      added (${made.id})`);
  return made.id;
}

function appendTo(file, text) {
  if (file) fs.appendFileSync(file, text);
}

export async function main(argv, deps = {}) {
  const log = deps.log ?? (s => process.stdout.write(s + '\n'));
  const err = deps.err ?? (s => process.stderr.write(s + '\n'));
  const env = deps.env ?? process.env;
  const fetchImpl = deps.fetch ?? fetch;
  try {
    const o = parseArgs(argv);
    if (o.help) { log(HELP); return EXIT.ok; }
    const e = readEnv(env, o);
    const g = graphClient(await blueprintToken(env, e, fetchImpl), fetchImpl);
    log(`Blueprint           ${e.blueprintAppId} (tenant ${e.tenant})${o.dryRun ? ', dry run' : ''}`);
    const identity = await ensureIdentity(g, e, o, log);
    const instanceId = o.register ? await ensureRegistration(g, e, o, identity.id, log) : null;

    if (identity.id) appendTo(env.GITHUB_OUTPUT, `agent_identity_id=${identity.id}\n`);
    if (instanceId) appendTo(env.GITHUB_OUTPUT, `agent_instance_id=${instanceId}\n`);
    if (identity.created) {
      const next = `Set the repository variable AGENT_IDENTITY_ID to ${identity.id} so later runs reuse this identity:\n  gh variable set AGENT_IDENTITY_ID --body ${identity.id}`;
      log('');
      log(next);
      appendTo(env.GITHUB_STEP_SUMMARY, `### Agent identity created\n\n| Name | Id |\n|---|---|\n| ${o.name} | \`${identity.id}\` |\n\n${next.replace('\n  ', '\n\n    ')}\n`);
    }
    return EXIT.ok;
  } catch (e) {
    if (e instanceof UsageError) { err(e.message); return EXIT.usage; }
    if (e instanceof GraphError) {
      const hint = e.status === 403 ? ' The blueprint lacks the permission for this call; ask the IAM team to run iam-provisioning.mjs --check.' : '';
      err(`Microsoft Graph returned ${e.status} ${e.code}: ${e.message}${hint}`);
      return EXIT.failed;
    }
    throw e;
  }
}

if (launchedDirectly(import.meta.url)) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code; });
}
