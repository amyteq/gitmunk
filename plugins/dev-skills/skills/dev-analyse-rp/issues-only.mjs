#!/usr/bin/env node
// Preview a reviewed free-mode packet and reconcile its explicitly authorized GitHub writes.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { publicationFindings } from '../../scripts/check-publication.mjs';
import { checkProposal, isMainModule } from './check-proposal.mjs';
import { buildIndex, planningMode, verifyHomes } from './planning-index.mjs';
import { sha256 } from './result-packet.mjs';
import { MAX_BODY } from './summary-comment.mjs';

const hash = value => 'sha256:' + sha256(JSON.stringify(value));
const stop = message => { throw new Error(message); };
const usage = 'usage: issues-only.mjs preview|dry-run PACKET_DIR | publish PACKET_DIR --approve PREVIEW_DIGEST';

function loadPacket(dir, cwd) {
  const files = Object.fromEntries(['proposal.md', 'proposal.json', 'index.json', 'crosswalk.jsonl'].map(name =>
    [name, readFileSync(join(dir, name))]));
  const proposal = JSON.parse(files['proposal.json'].toString('utf8'));
  const index = JSON.parse(files['index.json'].toString('utf8'));
  const findings = [...checkProposal(proposal).findings, ...verifyHomes(proposal, index, 'free')];
  if (findings.length) stop(findings.map(f => `${f.code} ${f.where}: ${f.message}`).join('\n'));
  if (buildIndex(cwd, 'free', proposal.baseline.commit).digest !== index.digest) {
    stop('The packet needs the free-mode index built at its baseline.');
  }
  const { verdict, review, units, decisions } = proposal;
  if (!['proposal_complete', 'proposal_blocked'].includes(verdict.state)) stop('The verdict does not permit materialization.');
  if (review.verdict !== 'sound' || review.findings.some(f =>
    ['P0', 'P1'].includes(f.severity) && !['accepted', 'rejected'].includes(f.disposition))) stop('Resolve the planning review findings first.');
  if (verdict.state === 'proposal_blocked') {
    const needed = decisions.filter(d => d.status === 'needed');
    for (const unit of units) {
      const blockers = needed.filter(d => unit.open_decisions?.includes(d.id)).flatMap(d => [d.id, d.question]);
      if (!needed.length || !unit.owner || (unit.blockers ?? []).some(b => !blockers.includes(b))) {
        stop('Only needed decisions may block materialization of a blocked packet.');
      }
    }
  }
  if (!units.length) stop('The reviewed packet has no units to publish.');
  return { proposal, digest: hash(Object.entries(files).map(([name, bytes]) => [name, sha256(bytes)])) };
}

const section = (heading, items) => items.length ? '\n\n## ' + heading + '\n\n' + items.map(t => '- ' + t).join('\n') : '';

function describeEdge(edge) {
  const relation = edge.type === 'coordination' ? 'coordinates with' : 'depends on';
  const effect = edge.blocks_pickup ? 'hard prerequisite' : 'non-blocking';
  return `${edge.from} ${relation} ${edge.to} (${edge.type}, ${effect}). ${edge.reason}`;
}

function planIssues(proposal, digest, labels) {
  const { baseline, units, edges, decisions } = proposal;
  const source = baseline.request_pack;
  const origin = /^(?:\/|[A-Za-z]:[\\/])/.test(source.origin) ? source.id : `${source.id} · ${source.origin}`;
  const footer = `\n\nSource: ${origin}\nPacket: \`${digest}\``;
  const issues = [];
  function issue(key, parent, title, body, role, feature) {
    const marker = `<!-- dev-analyse-rp:issue packet=${digest} key=${key} -->`;
    body = marker + '\n\n' + body + footer;
    title = title.replace(/\s+/g, ' ').trim();
    if (title.length > 256 || body.length > MAX_BODY || publicationFindings(body).length) stop(`Check the title or Markdown body for ${key} before publication.`);
    issues.push({ key, parent, title, body, labels: [role, feature].filter(name => labels.has(name)) });
  }

  const features = new Map();
  for (const unit of units) {
    const feat = unit.home.new_feat;
    const prior = features.get(feat.label);
    if (prior && (prior.name !== feat.name || prior.scope !== feat.scope)) stop(`Conflicting feature definitions for ${feat.label}.`);
    features.set(feat.label, feat);
  }
  const open = decisions.filter(d => d.status === 'needed');
  for (const feat of features.values()) {
    const children = units.filter(u => u.home.new_feat.label === feat.label);
    const ids = new Set(children.map(u => u.id));
    const body = feat.scope + section('Units', children.map(u => `${u.id} — ${u.outcomes[0]}`)) +
      section('Dependencies', edges.filter(e => ids.has(e.from)).map(describeEdge)) +
      section('Open packet decisions', open.map(d => `${d.id} — ${d.question} (${d.owner || 'unassigned'})`));
    issue(feat.label, null, feat.name, body, 'feat', feat.label);
  }
  for (const u of units) {
    const label = u.home.new_feat.label;
    const deps = edges.filter(e => e.from === u.id || e.to === u.id).map(describeEdge);
    const body = `${u.outcomes[0]}\n\nFeature: ${label}` + (u.provisional ? '\n\nProvisional downstream unit.' : '') +
      section('Scope', u.scope) + section('Non-goals', u.non_goals) + section('Acceptance criteria', u.acceptance) +
      section('Validation', u.validation) + section('Dependencies', deps.length ? deps : ['None']) +
      section('Blockers', u.blockers ?? []);
    issue(u.id, label, `${u.id}: ${u.outcomes[0]}`, body, 'story', label);
  }
  return issues;
}

function ghJson(args, input) {
  return JSON.parse(execFileSync('gh', args, { input, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
    stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] }));
}

const labelFields = 'nodes { name } pageInfo { hasNextPage endCursor }';
const fields = `id number url title body parent { id url } labels(first: 100) { ${labelFields} }`;
function github(gh, repo) {
  const query = (text, variables) => {
    const reply = gh(['api', '--hostname', 'github.com', 'graphql', '--input', '-'], JSON.stringify({ query: text, variables }));
    if (!reply?.data || reply.errors?.length) stop('GitHub read or write failed: ' + JSON.stringify(reply?.errors));
    return reply.data;
  };
  const checked = row => {
    if (!row?.id || !Number.isSafeInteger(row.number) || row.number < 1 ||
        row.url !== repo.url + '/issues/' + row.number) stop('Incomplete GitHub issue identity.');
    if (typeof row.body !== 'string' || !(row.parent === null || (row.parent?.id && row.parent.url))) {
      stop(`Incomplete body or parent at ${row.url}.`);
    }
    return row;
  };
  return {
    labels(names) {
      const labels = new Map();
      for (const name of names) {
        const { node } = query('query($repo: ID!, $name: String!) { node(id: $repo) { ... on Repository { id label(name: $name) { id name } } } }',
          { repo: repo.id, name });
        if (node?.id !== repo.id || !(node.label === null || (node.label?.id && node.label.name.toLowerCase() === name))) {
          stop(`Cannot resolve label ${name} in ${repo.nameWithOwner}.`);
        }
        if (node.label) labels.set(name, node.label.id);
      }
      return labels;
    },
    verifyLabels(row, required) {
      const missing = new Set(required);
      const cursors = new Set();
      let page = row.labels;
      while (missing.size) {
        if (!Array.isArray(page?.nodes)) stop(`Incomplete label listing at ${row.url}.`);
        for (const label of page.nodes) missing.delete(label?.name?.toLowerCase());
        if (!missing.size) return;
        if (page.pageInfo?.hasNextPage === false) stop(`Missing approved labels at ${row.url}: ${[...missing].join(', ')}.`);
        const after = page.pageInfo?.endCursor;
        if (!after || page.pageInfo.hasNextPage !== true || cursors.has(after)) stop(`Incomplete label listing at ${row.url}.`);
        cursors.add(after);
        const { node } = query(`query($id: ID!, $after: String!) { node(id: $id) { ... on Issue {
          id labels(first: 100, after: $after) { ${labelFields} } } } }`, { id: row.id, after });
        if (node?.id !== row.id) stop(`Cannot confirm labels at ${row.url}.`);
        page = node.labels;
      }
    },
    list() {
      const rows = [], cursors = new Set();
      let after = null, total;
      do {
        const { node } = query(`query($repo: ID!, $after: String) { node(id: $repo) { ... on Repository {
          id issues(first: 100, after: $after) { totalCount pageInfo { hasNextPage endCursor } nodes { ${fields} } }
        } } }`, { repo: repo.id, after });
        const page = node?.issues;
        if (node?.id !== repo.id || !Array.isArray(page?.nodes) || !Number.isSafeInteger(page.totalCount) ||
            typeof page.pageInfo?.hasNextPage !== 'boolean' || (total !== undefined && total !== page.totalCount)) stop('Incomplete GitHub issue listing.');
        total = page.totalCount;
        rows.push(...page.nodes.map(checked));
        if (!page.pageInfo.hasNextPage) break;
        after = page.pageInfo.endCursor;
        if (!after || cursors.has(after)) stop('Incomplete GitHub issue pagination.');
        cursors.add(after);
      } while (true);
      if (rows.length !== total || new Set(rows.map(r => r.id)).size !== total) stop('Incomplete GitHub issue listing.');
      return rows;
    },
    create(issue, labels) {
      const input = { repositoryId: repo.id, title: issue.title, body: issue.body, labelIds: issue.labels.map(l => labels.get(l)) };
      const data = query(`mutation($input: CreateIssueInput!) { createIssue(input: $input) { issue { ${fields} } } }`, { input });
      return checked(data.createIssue?.issue);
    },
    attach(child, parent) {
      const data = query(`mutation($input: AddSubIssueInput!) { addSubIssue(input: $input) { subIssue { ${fields} } } }`,
        { input: { issueId: parent.id, subIssueId: child.id, replaceParent: false } });
      const row = checked(data.addSubIssue?.subIssue);
      if (row.id !== child.id || row.url !== child.url) {
        stop(`Expected ${child.url} in the attachment response, received ${row.url}.`);
      }
      if (!row.parent) stop(`Unconfirmed attachment of ${child.url} to ${parent.url}.`);
      return row;
    },
  };
}

function publish(issues, api, labels) {
  const known = new Map();
  const markers = new Map(issues.map(issue => [issue.body.split('\n', 1)[0], issue.key]));
  function confirm(issue, row, parent) {
    if (row.title !== issue.title) stop(`Title differs from the approved preview at ${row.url}.`);
    if (row.body.replaceAll('\r\n', '\n') !== issue.body.replaceAll('\r\n', '\n')) {
      stop(`Body differs from the approved preview at ${row.url}.`);
    }
    if (row.parent && (row.parent.id !== parent?.id || row.parent.url !== parent?.url)) {
      stop(`${row.url} already belongs to ${row.parent.url}, expected ${parent?.url ?? issue.parent ?? 'no parent'}.`);
    }
    api.verifyLabels(row, issue.labels);
    return row;
  }
  function reconcile() {
    const found = new Map();
    for (const row of api.list()) {
      const key = markers.get(row.body.split(/\r?\n/, 1)[0]);
      if (!key) continue;
      if (found.has(key)) stop(`Ambiguous ${key}: ${found.get(key).url} and ${row.url}`);
      found.set(key, row);
    }
    for (const [key, row] of known) {
      const match = found.get(key);
      if (!match) stop(`Cannot confirm ${key} at ${row.url}.`);
      if (match.id !== row.id || match.url !== row.url) stop(`Identity conflict for ${key}: ${row.url} and ${match.url}.`);
    }
    for (const issue of issues) {
      const row = found.get(issue.key);
      if (row) known.set(issue.key, confirm(issue, row, found.get(issue.parent)));
    }
  }
  let step = 'initial issue listing';
  try {
    reconcile();
    for (const issue of issues) {
      const parent = known.get(issue.parent);
      if (!known.has(issue.key)) {
        step = 'create ' + issue.key;
        known.set(issue.key, confirm(issue, api.create(issue, labels), parent));
      }
      const row = known.get(issue.key);
      if (issue.parent && !row.parent) {
        step = `attach ${issue.key} at ${row.url} to ${issue.parent}`;
        known.set(issue.key, confirm(issue, api.attach(row, parent), parent));
      }
    }
    step = 'final readback';
    reconcile();
    return issues.map(({ key, parent }) => {
      const row = known.get(key);
      if (parent && row.parent?.id !== known.get(parent).id) stop(`Unconfirmed parent for ${row.url}.`);
      return { key, url: row.url, parent: row.parent?.url ?? null };
    });
  } catch (error) {
    let detail = error.message;
    if (step.startsWith('create ') || step.startsWith('attach ')) {
      // Even a failed write can have committed. Never submit a second mutation in this run.
      try { reconcile(); } catch (readError) { detail += '; reconciliation: ' + readError.message; }
    }
    const identities = [...known].map(([key, row]) => `${key} ${row.url}`).join(', ');
    stop(`${step}: ${detail}\nKnown issues: ${identities || 'none confirmed'}`);
  }
}

export function run(argv, { gh = ghJson, cwd = process.cwd(), env = process.env } = {}) {
  const [command, dir, flag, approved] = argv;
  if (!dir || !['preview', 'dry-run', 'publish'].includes(command) ||
      (command === 'publish' ? argv.length !== 4 || flag !== '--approve' : argv.length !== 2)) stop(usage);
  if (planningMode(env) !== 'free') stop('Issues-only output requires dev-analyse-rp.mode = free.');
  const { proposal, digest } = loadPacket(dir, cwd);
  const repo = gh(['repo', 'view', '--json', 'id,nameWithOwner,url']);
  if (!repo?.id || repo.nameWithOwner?.toLowerCase() !== proposal.baseline.repo.toLowerCase() ||
      repo.url !== 'https://github.com/' + repo.nameWithOwner) stop('The checkout repository differs from the reviewed packet.');
  const api = github(gh, repo);
  const labels = api.labels(new Set(['feat', 'story', ...proposal.units.map(u => u.home.new_feat.label)]));
  const issues = planIssues(proposal, digest, labels);
  const approval = hash([repo.id, digest, issues]);
  if (command === 'publish') {
    if (approved !== approval) stop('Approval does not match the current preview.');
    return { repo: repo.nameWithOwner, approval, issues: publish(issues, api, labels) };
  }
  return { repo: repo.nameWithOwner, baseline: proposal.baseline.commit, packet: digest, review: proposal.review, verdict: proposal.verdict, approval, issues };
}

if (isMainModule(import.meta.url, process.argv[1])) {
  try { console.log(JSON.stringify(run(process.argv.slice(2)), null, 2)); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
