// The fake GitHub of the dev-github tests: an in-memory repository that answers the helper's `gh api` calls and records
// each request. `ghProcess` answers a `gh` process the helper starts (AC-8 case 4) from the same state.

export function fakeGitHub(s, { failWrite = {}, failRead = {}, onGet } = {}) {
  const BASE = `/repos/${s.repo.full_name}`;
  const requests = [];
  let writes = 0;
  const json = (status, data) => ({ status, data });
  const notFound = (message = 'Not Found') => json(404, { message });
  const page = (items, q) => (Number(q.get('page') ?? 1) > 1 ? [] : items);

  // GitHub's rules for a branch: every rule of an active branch ruleset that includes it and does not exclude it, plus
  // any rule a test sets in branchRules (an organization ruleset the repository list does not hold, say).
  const glob = (x) => new RegExp(`^${x.replace(/[.+^${}()|[\]\\]/g, '\\$&').replaceAll('**', '\0').replaceAll('*', '[^/]*').replaceAll('?', '[^/]').replaceAll('\0', '.*')}$`);
  const matches = (x, b) => x === '~ALL' || (x === '~DEFAULT_BRANCH' ? b === s.repo.default_branch : x.startsWith('refs/heads/') && glob(x.slice(11)).test(b));
  function rulesFor(b) {
    const found = s.rulesets.filter((r) => (r.target ?? 'branch') === 'branch' && r.enforcement === 'active'
      && (r.conditions?.ref_name?.include ?? []).some((x) => matches(x, b)) && !(r.conditions?.ref_name?.exclude ?? []).some((x) => matches(x, b)))
      .flatMap((r) => (r.rules ?? []).map((x) => ({ ...structuredClone(x), ruleset_source_type: r.source_type, ruleset_source: r.source, ruleset_id: r.id })));
    const extra = (s.branchRules[b] ?? []).filter((x) => !found.some((y) => y.ruleset_id === x.ruleset_id && y.type === x.type));
    return [...found, ...structuredClone(extra)];
  }

  function read(p, q) {
    let m;
    if (p === BASE) return json(200, structuredClone(s.repo));
    if (p === `${BASE}/rulesets`) {
      return json(200, page(s.rulesets.map(({ id, name, source_type, source, target, enforcement }) =>
        ({ id, name, source_type, source, target, enforcement })), q));
    }
    if ((m = p.match(/\/rulesets\/(\d+)$/))) {
      const found = s.rulesets.find((r) => r.id === Number(m[1]));
      return found ? json(200, structuredClone(found)) : notFound();
    }
    if ((m = p.match(/\/rules\/branches\/([^/]+)$/))) return json(200, rulesFor(decodeURIComponent(m[1])));
    if ((m = p.match(/\/branches\/([^/]+)\/protection$/))) {
      const b = decodeURIComponent(m[1]);
      return s.protection[b] ? json(200, s.protection[b]) : notFound('Branch not protected');
    }
    if ((m = p.match(/\/branches\/([^/]+)$/))) {
      const b = decodeURIComponent(m[1]);
      return s.branches.includes(b) ? json(200, { name: b }) : notFound('Branch not found');
    }
    if (p === `${BASE}/actions/permissions`) return json(200, { ...s.actions });
    if (p === `${BASE}/actions/permissions/selected-actions`) {
      return s.actions.allowed_actions === 'selected' ? json(200, structuredClone(s.selected)) : json(409, { message: 'Conflict' });
    }
    if (p === `${BASE}/actions/permissions/workflow`) return json(200, { ...s.workflow });
    if ((m = p.match(/\/actions\/variables\/([^/]+)$/))) {
      // updated_at changes with each write, or as a test sets it in variableTimes.
      const updated_at = s.variableTimes?.[m[1]] ?? '2026-01-01T00:00:00Z';
      return m[1] in s.variables ? json(200, { name: m[1], value: s.variables[m[1]], updated_at }) : notFound();
    }
    if (p === `${BASE}/actions/secrets`) return json(200, { total_count: s.secrets.length, secrets: page(s.secrets.map((name) => ({ name })), q) });
    if (p === `${BASE}/actions/organization-secrets`) {
      return json(200, { total_count: s.orgSecrets.length, secrets: page(s.orgSecrets.map((name) => ({ name })), q) });
    }
    if (q.get('ref') !== s.repo.default_branch && p.startsWith(`${BASE}/contents/`)) return notFound();
    if (p === `${BASE}/contents/.github/workflows`) {
      const names = Object.keys(s.workflows);
      return names.length ? json(200, names.map((name) => ({ name, path: `.github/workflows/${name}`, type: 'file' }))) : notFound();
    }
    if ((m = p.match(/\/contents\/\.github\/workflows\/([^/]+)$/))) {
      const text = s.workflows[decodeURIComponent(m[1])];
      return text === undefined ? notFound() : json(200, { content: Buffer.from(text).toString('base64'), encoding: 'base64' });
    }
    if (p === `${BASE}/labels`) return json(200, page(s.labels.map((label) => ({ ...label })), q));
    return json(500, { message: `fake GitHub has no GET ${p}` });
  }

  const touch = (name) => { s.variableTimes = { ...s.variableTimes, [name]: new Date(Date.UTC(2026, 0, 2) + writes * 1000).toISOString() }; };
  function write(method, p, body) {
    let m;
    if (method === 'PATCH' && p === BASE) { Object.assign(s.repo, body); return json(200, structuredClone(s.repo)); }
    if (method === 'POST' && p === `${BASE}/rulesets`) {
      const created = { ...structuredClone(body), id: 100 + s.rulesets.length, source_type: 'Repository', source: s.repo.full_name };
      s.rulesets.push(created);
      return json(201, created);
    }
    if (method === 'PUT' && (m = p.match(/\/rulesets\/(\d+)$/))) {
      const i = s.rulesets.findIndex((r) => r.id === Number(m[1]));
      if (i < 0) return notFound();
      s.rulesets[i] = { ...s.rulesets[i], ...structuredClone(body) };
      return json(200, s.rulesets[i]);
    }
    if (method === 'PUT' && p === `${BASE}/actions/permissions`) { Object.assign(s.actions, body); return json(204, null); }
    if (method === 'PUT' && p === `${BASE}/actions/permissions/selected-actions`) {
      if (s.actions.allowed_actions !== 'selected') return json(409, { message: 'Conflict' });
      s.selected = structuredClone(body);
      return json(204, null);
    }
    if (method === 'PUT' && p === `${BASE}/actions/permissions/workflow`) { Object.assign(s.workflow, body); return json(204, null); }
    if (method === 'POST' && p === `${BASE}/actions/variables`) {
      if (body.name in s.variables) return json(409, { message: 'Already exists' });
      s.variables[body.name] = body.value;
      touch(body.name);
      return json(201, {});
    }
    if (method === 'PATCH' && (m = p.match(/\/actions\/variables\/([^/]+)$/))) {
      if (!(m[1] in s.variables)) return notFound();
      s.variables[m[1]] = body.value;
      touch(m[1]);
      return json(204, null);
    }
    if (method === 'POST' && p === `${BASE}/labels`) {
      if (s.labels.some((label) => label.name.toLowerCase() === body.name.toLowerCase())) return json(422, { message: 'Validation Failed' });
      s.labels.push({ ...body });
      return json(201, body);
    }
    return json(500, { message: `fake GitHub has no ${method} ${p}` });
  }

  function api(method, path, body) {
    requests.push({ method, path, body });
    const [p, query = ''] = path.split('?');
    if (method === 'GET') {
      onGet?.(p, s);
      if (failRead[p]) return json(failRead[p], { message: `fake refusal ${failRead[p]}` });
      return read(p, new URLSearchParams(query));
    }
    writes += 1;
    if (failWrite[writes]) return json(failWrite[writes], { message: `fake refusal ${failWrite[writes]}` });
    return write(method, p, body);
  }
  return { api, requests };
}

// What a `gh` process would return to spawnSync: `gh repo view ...` gives the repository URL, and
// `gh api --hostname github.com --include -X METHOD PATH [--input -]` the fake's answer as `--include` prints it.
export function ghProcess(gh, s, args, input) {
  if (args[0] === 'repo' && args[1] === 'view') return { status: 0, stdout: `https://github.com/${s.repo.full_name}\n`, stderr: '' };
  if (args[0] !== 'api') return { status: 1, stdout: '', stderr: `fake gh: no command ${args.join(' ')}\n` };
  const at = args.indexOf('-X');
  const res = gh.api(args[at + 1], args[at + 2], args.includes('--input') ? JSON.parse(input) : undefined);
  const stdout = `HTTP/2.0 ${res.status} Fake\r\nContent-Type: application/json\r\n\r\n${res.data === null ? '' : JSON.stringify(res.data)}`;
  return { status: res.status >= 400 ? 1 : 0, stdout, stderr: '' };
}
