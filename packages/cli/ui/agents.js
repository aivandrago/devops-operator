// dop · Agents (owner 2026-12-22): one thing in the UI, an Agent = a role + the problems it solves. Underneath stay two
// kinds: an Agent (who: model, tools, credentials, memory, limits) and a Playbook (how: match, steps, tiers, verify,
// rollback), which names its agent. Settings → AI → Agents is a shelf of agent cards with a "describe the problem"
// search over the recipes' match hints and labels; #settings/ai/agents/<name> is one agent: its access, the sources
// that route work to it, the problems it solves (its playbooks), its instructions. Every change goes through the normal
// config save: what gives more access becomes a proposal that waits for Approve, as everywhere (nothing here bypasses it).
// Uses the page's helpers (h, api, shell, settingsTabs, blk, sdot, ago, many, toast, failed, refresh, accessEl, route,
// proposalBox), read when it runs.
(() => {
  'use strict';
  const css = `
.ag-q{display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin:0 0 14px}
.ag-q input{flex:1;min-width:220px;max-width:520px;font-size:15px;padding:9px 14px;border-radius:10px}
.ag-q .muted{font-size:12.5px}
/* the shelf (owner 2026-12-27): the Operators page's grid and tiles (.opgrid,
   .optile, .opt-*: one design, drawn in index.html), plus what only an agent has: its colour by role, the state dot on
   its icon, the recipe chips, a tile hidden by the search */
.ag-shelf>.optile[hidden]{display:none}
[data-k=ag-task]{--g1:#A78BFA;--g2:#4F46E5;--k:#6D28D9;--kd:#C4B5FD}
[data-k=ag-coordinator]{--g1:#38BDF8;--g2:#2563EB;--k:#1D4ED8;--kd:#93C5FD}
[data-k=ag-chat]{--g1:#34D399;--g2:#0D9488;--k:#047857;--kd:#6EE7B7}
[data-k=ag-arbiter]{--g1:#FBBF24;--g2:#D97706;--k:#B45309;--kd:#FCD34D}
.ag-tile .opt-ic[data-agent-dot=bad]::after,.ag-tile .opt-ic[data-agent-dot=warn]::after{content:"";position:absolute;top:-4px;right:-4px;width:13px;height:13px;border-radius:50%;background:var(--bad);box-shadow:0 0 0 2.5px var(--panel);z-index:2}
.ag-tile .opt-ic[data-agent-dot=warn]::after{background:var(--you)}
:root .ag-shelf .optile a.opt-n{color:var(--ink)}
.ag-tile .opt-n b{font-weight:inherit}
.ag-tile .opt-why{white-space:normal;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical}
.ag-tile .aghl{font:500 11.5px/1.6 var(--mono);color:var(--ink2)}
/* one column on a phone: each tile its own height (one height for all leaves holes under the short ones) */
@media(max-width:760px){.ag-shelf{grid-auto-rows:auto}}
.ag-chips{display:flex;flex-wrap:wrap;gap:4px}
.ag-chip{display:inline-flex;align-items:center;gap:5px;padding:1px 8px;border-radius:12px;border:1px solid var(--line);background:var(--sunk);color:var(--ink2);font-size:12px;max-width:100%;min-width:0}
.ag-chip .agct{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.ag-chip[hidden]{display:none}
.ag-chip.more{color:var(--mute)}
.ag-chip.hit{border-color:var(--focus);color:var(--ink)}
.ag-chip .tier{height:auto;font-size:10.5px;padding:0 5px}
.ag-store{font:500 11px/1.6 var(--mono);padding:0 6px;border-radius:5px;background:var(--youbg);color:var(--yout)}
.ag-none{margin-top:10px}
.ag-un{margin-top:18px}
.ag-un li{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:4px 0}
.ag-head{display:flex;gap:10px;align-items:baseline;flex-wrap:wrap;margin:0 0 4px}
.ag-head h1{margin:0;font-size:22px}
.ag-kv{display:grid;grid-template-columns:max-content 1fr;gap:4px 14px;font-size:13px;margin:8px 0 14px}
.ag-kv dt{color:var(--mute)}
.ag-kv dd{margin:0;min-width:0}
.ag-rows{display:flex;flex-direction:column;gap:6px}
.ag-row{border:1px solid var(--line2);border-radius:10px;background:var(--panel)}
.ag-row>summary{display:flex;gap:8px;align-items:center;flex-wrap:wrap;padding:8px 12px;cursor:pointer;list-style:none}
.ag-row>summary::-webkit-details-marker{display:none}
.ag-row>summary::before{content:'▸';color:var(--mute);font-size:11px}
.ag-row[open]>summary::before{content:'▾'}
.ag-row>summary b{font-weight:600}
.ag-row .agb{padding:0 14px 12px 30px;font-size:13px}
.ag-row .agb ol{margin:6px 0;padding-left:18px}
.ag-row .agb li{margin:3px 0}
.ag-row .agb .tier{margin-right:6px}
.ag-acc{display:flex;flex-direction:column;gap:6px}
.ag-acc .ag-ai{display:flex;gap:8px;align-items:center;flex-wrap:wrap;border:1px solid var(--line2);border-radius:10px;background:var(--panel);padding:8px 12px;font-size:13px}
.ag-acc .ag-ai .sp{flex:1;min-width:160px}
.ag-acc .ag-ai .btn{font-size:12px;padding:2px 9px}
.ag-add{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-top:10px}
.ag-tools{display:flex;flex-direction:column;gap:6px}
.ag-tool{border:1px solid var(--line2);border-radius:10px;background:var(--panel);padding:9px 12px;font-size:13px;display:flex;flex-direction:column;gap:6px}
.ag-tool[data-level=read],.ag-tool[data-level=write],.ag-tool[data-level=custom]{border-color:var(--focus)}
.ag-th{display:flex;gap:10px;align-items:center;flex-wrap:wrap}
.ag-th .sp{flex:1;min-width:200px}
.ag-tn{display:flex;gap:8px;align-items:baseline;flex-wrap:wrap}
.ag-sn{font:500 11.5px/1.4 var(--mono);color:var(--mute);white-space:nowrap}
.ag-tdot{width:9px;height:9px;border-radius:50%;background:var(--line);flex:none}
.ag-tdot.on{background:var(--ok)}
.ag-sw{display:inline-flex;border:1px solid var(--line);border-radius:9px;overflow:hidden;flex:none}
.ag-sw button{border:0;border-right:1px solid var(--line);background:var(--panel);color:var(--ink2);font:500 12.5px/1 inherit;padding:7px 11px;cursor:pointer}
.ag-sw button:last-child{border-right:0}
.ag-sw button[aria-pressed=true]{background:var(--sel);color:var(--ink);box-shadow:inset 0 -2px 0 var(--focus)}
.ag-sw button[disabled]{opacity:.45;cursor:default}
.ag-signin,.ag-scope,.ag-pend{display:flex;gap:6px;align-items:center;flex-wrap:wrap;font-size:12.5px}
.ag-signin{padding:6px 9px;border-radius:8px;background:var(--youbg);color:var(--yout)}
.ag-signin .btn{font-size:12px;padding:2px 9px}
.ag-pend{color:var(--yout)}
.ag-scope .chip{font-size:12px;padding:2px 9px}
.ag-h3{margin:14px 0 6px;font-size:13px}
.ag-adv{margin-top:12px}
.ag-adv>summary{cursor:pointer;color:var(--ink2);font-size:13px}
.ag-tile .opt-tl{font:500 11.5px/1.5 var(--mono);color:var(--ink2);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin:0}
@media (max-width:640px){.ag-th .sp{min-width:0;flex-basis:100%}.ag-sw{width:100%}.ag-sw button{flex:1;padding:8px 4px}}
.ag-add select,.ag-add input{font-size:13px}
.ag-ins pre{white-space:pre-wrap;max-height:320px;overflow:auto;font-size:12.5px;background:var(--sunk);border-radius:8px;padding:10px 12px;margin:6px 0}
.ag-ins textarea{width:100%;min-height:240px;font-family:var(--mono);font-size:12.5px}
.ag-kpis{display:grid;grid-template-columns:repeat(auto-fill,minmax(130px,1fr));gap:8px;margin:8px 0 10px}
.ag-kpi{border:1px solid var(--line2);border-radius:10px;background:var(--panel);padding:8px 10px;display:flex;flex-direction:column;gap:2px}
.ag-kpi b{font:600 17px/1.2 var(--mono)}
.ag-kpi span{font-size:11.5px;color:var(--mute)}
.ag-finds{list-style:none;padding:0;margin:6px 0 10px;display:flex;flex-direction:column;gap:6px}
.ag-finds li{border:1px solid var(--line2);border-radius:10px;background:var(--panel);padding:8px 12px;font-size:13px}
.ag-finds .btn{margin-left:6px}
[data-stats-recipes],[data-stats-versions]{display:block;overflow-x:auto}
@media (max-width:640px){.ag-kpis{grid-template-columns:repeat(2,1fr)}.ag-row .agb{padding-left:14px}.ag-kv{grid-template-columns:1fr}.ag-kv dt{margin-top:4px}}
`;
  let styled = false;
  const style = () => { if (styled) return; styled = true; document.head.append(h('style', { 'data-ag-style': '' }, css)); };

  /** The label of a resource that came from the Hyperhands store (docs/agents.md). */
  const STORE_LABEL = 'dop.hypersurgery.dev/source';
  const TITLE_NOTE = 'dop.hypersurgery.dev/title';
  const TIER_RANK = { R: 0, W0: 1, W1: 2, W2: 3, X: 4 };
  const WEEK = 7 * 864e5;
  /** Recipe chips on a card before "+N": the cards of a row stay about one height. */
  const CHIPS = 3;
  const MONTH = 30 * 864e5;
  /** The search text and the recipe rows a person opened: kept while the live updates redraw the page. */
  const st = { q: '', open: new Set(), access: new Map(), connect: new Set(), scope: new Map(), days: 30 };
  let cache = null;

  /** Name → title: a title annotation, else the name in words (cert-sentinel → Cert Sentinel). */
  const ACRONYMS = new Set('ci cd db dns tls ssl k8s aws gcp api sre pr vm io ssh mcp iam sql vpn cdn http https url ip id'.split(' '));
  const titleOf = (e) => (e && e.annotations && e.annotations[TITLE_NOTE]) || String(e ? e.name : '').split(/[-_]+/).filter(Boolean).map((w) => (ACRONYMS.has(w) ? w.toUpperCase() : w.charAt(0).toUpperCase() + w.slice(1))).join(' ');
  const fromStore = (e) => !!(e && e.labels && e.labels[STORE_LABEL] === 'store');
  const maxTier = (steps) => (steps || []).reduce((m, s) => (TIER_RANK[s.tier || 'R'] > TIER_RANK[m] ? s.tier || 'R' : m), 'R');
  const recipeTitle = (p) => (p.spec && p.spec.title) || p.name;
  const agentHref = (name, q) => `#settings/ai/agents/${encodeURIComponent(name)}${q || ''}`;
  const editHref = (e) => `#config/${e.kind}/${encodeURIComponent(e.name)}${e.workspace ? '' : '/shared'}/edit`;
  const here = (e) => !e.workspace || e.workspace === (me && me.workspace);
  /** One per name: the profile's own wins over a shared one of the same name. */
  const one = (xs) => { const m = new Map(); for (const e of xs) if (!m.has(e.name) || e.workspace) m.set(e.name, e); return [...m.values()].sort((a, b) => a.name.localeCompare(b.name)); };

  /** Everything the shelf and an agent page read, at most every few seconds (the live updates redraw often). */
  async function load(force) {
    if (!force && cache && Date.now() - cache.at < 4000) return cache;
    const soft = (e) => { if (e.message === 'sign in') throw e; return null; };
    const [cat, tasks, svc, fl, acc, fails, oc] = await Promise.all([api('GET', '/api/catalogue'), api('GET', '/api/tasks').catch(soft), api('GET', '/api/services').catch(soft), api('GET', '/api/fleet').catch(soft), api('GET', '/api/estimates/accuracy').catch(soft), api('GET', '/api/failures?days=30').catch(soft), api('GET', '/api/oncall').catch(soft)]);
    const mine = cat.filter(here);
    const agents = one(mine.filter((e) => e.kind === 'Agent'));
    const recipes = one(mine.filter((e) => e.kind === 'Playbook'));
    const byName = new Map(agents.filter((a) => a.spec).map((a) => [a.name, a]));
    const of = new Map(agents.map((a) => [a.name, []]));
    const unassigned = [];
    for (const p of recipes) { const a = p.spec && byName.get(p.spec.agent); if (a) of.get(a.name).push(p); else unassigned.push(p); }
    const items = ((svc && svc.services) || []).flatMap((s) => s.items.map((i) => ({ ...i, connection: s.connection || null })));
    cache = {
      at: Date.now(), cat: mine, agents, recipes, of, unassigned, tasks: Array.isArray(tasks) ? tasks : [], items,
      acc: new Map(((acc && acc.playbooks) || []).map((r) => [r.playbook, r])),
      // why its runs failed (SPEC §5.10.21): per agent, the counts per cause category
      fails: new Map(((fails && fails.agents) || []).map((r) => [r.name, r])),
      working: Object.fromEntries(((fl && fl.agents) || []).map((a) => [a.name, a.working])),
      // on call (schedule.js, SPEC §5.21): per agent with a schedule, on duty now or when next
      duty: new Map(((oc && oc.agents) || []).map((x) => [x.agent, x])),
      tools: new Map(one(mine.filter((e) => e.kind === 'ToolServer')).map((e) => [e.name, e])),
      creds: one(mine.filter((e) => e.kind === 'Credential')), servers: one(mine.filter((e) => e.kind === 'ToolServer')),
      intakes: one(mine.filter((e) => e.kind === 'Intake')), policies: one(mine.filter((e) => e.kind === 'Policy')),
    };
    return cache;
  }

  /** Runs of an agent's recipes: this week, and over 30 days the ended ones, success and spend per run. */
  function runsOf(d, recipes) {
    const names = new Set(recipes.map((p) => p.name));
    const now = Date.now();
    const xs = d.tasks.filter((t) => t.playbook && names.has(t.playbook));
    const week = xs.filter((t) => t.created >= now - WEEK).length;
    const month = xs.filter((t) => t.created >= now - MONTH);
    const done = month.filter((t) => t.state === 'Done').length;
    const failed = month.filter((t) => t.state === 'Failed').length;
    const spent = month.reduce((s, t) => s + (t.spent || 0), 0);
    const day = new Date(now); day.setHours(0, 0, 0, 0);
    const last = xs.reduce((m, t) => Math.max(m, t.updated || t.created || 0), 0);
    const today = xs.filter((t) => (t.updated || t.created) >= day.getTime()).reduce((s, t) => s + (t.spent || 0), 0);
    return { week, runs: month.length, done, failed, success: done + failed ? Math.round((100 * done) / (done + failed)) : null, perRun: month.length ? spent / month.length : null, last: last || null, today };
  }
  const healthLine = (r) => (r.runs ? `${many(r.runs, 'run')}${r.success === null ? '' : ` · ${r.success}% ok`} · $${r.perRun.toFixed(2)}/run${r.week ? ` · ${r.week} this week` : ''}` : 'no runs yet');
  /** How long a recipe usually takes and how often its estimate held (the estimator's accuracy, last 30 runs), when it has runs. */
  const dur = (ms) => (ms < 36e5 ? `${Math.max(1, Math.round(ms / 6e4))} min` : `${(ms / 36e5).toFixed(1)} h`);
  const etaOf = (d, p) => { const r = d.acc && d.acc.get(p.name); if (!r || !(r.p50 > 0)) return null; return `usually ~${dur(r.p50)}${r.withinP80 !== null && r.withinP80 !== undefined ? ` · on time ${r.withinP80}%` : ''}`; };
  const FAIL_WORD = { tool: 'missing tool', permission: 'missing permission', context: 'missing context', plan: 'wrong plan', infra: 'infrastructure', budget: 'budget or time', human: 'stopped by people', bug: 'dop bug' };
  /** "fails: mostly missing context" on a failing agent's tile: the top cause of its failed runs in 30 days. */
  const failsOf = (d, a) => { const f = d.fails && d.fails.get(a.name); return f && f.top ? f : null; };
  const tierBadge = (t) => h('span', { class: `tier ${t}`, title: TIERS.find((x) => x[0] === t) ? TIERS.find((x) => x[0] === t)[1] : t }, t);
  const limitsText = (l) => (l ? [l.maxTurns ? `${l.maxTurns} turns` : null, l.budgetUsd !== undefined ? `$${l.budgetUsd} a task` : null, l.wallClock || null, l.wip ? `${l.wip} at once` : null].filter(Boolean).join(' · ') : '') || 'defaults';
  /** Which switch an allow list is on a server (core's agent-tools.ts levelOf): read, write (read + write) or custom. */
  const globRe = (g) => new RegExp(`^${g.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`);
  function levelIn(allow, ts) {
    const tools = (ts && ts.spec && ts.spec.tools) || [];
    if (!tools.length) return 'custom';
    const read = tools.filter((t) => t.tier === 'R').map((t) => t.name);
    const write = tools.filter((t) => t.tier === 'W0' || t.tier === 'W1').map((t) => t.name);
    const covers = (a, t) => a === t || globRe(a).test(t);
    if (allow.some((a) => !tools.some((t) => covers(a, t.name)))) return 'custom';
    const picked = new Set(tools.filter((t) => allow.some((a) => covers(a, t.name))).map((t) => t.name));
    const same = (xs) => xs.length === picked.size && xs.every((x) => picked.has(x));
    return read.length && same(read) ? 'read' : write.length && same([...read, ...write]) ? 'write' : 'custom';
  }
  /** "Tools: github-cli (read), cluster (read + write)" for a tile. */
  // a built-in agent's tools are core's own and read-only (the arbiter); a server the page does not know: its name only
  const toolsLine = (d, s, a) => ((s.tools || []).length ? `Tools: ${(s.tools || []).map((t) => (d.tools.has(t.server) ? `${t.server} (${LEVEL_LINE[levelIn(t.allow || [], d.tools.get(t.server))]})` : a && a.builtin ? `${t.server} (read)` : t.server)).join(', ')}` : 'Tools: none');
  const accessText = (s) => [...(s.credentials || []), ...(s.tools || []).map((t) => t.server)].join(', ') || 'no access';

  // ---------------------------------------------------------------- the problem search (like the site's store shelf)
  const STOP = new Set('a an the our my we us i is are be was it its to of in on at for and or with too so not no can just all any this that they me keeps keep'.split(' '));
  const norm = (x) => String(x || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const stem = (w) => (w.length > 4 ? w.replace(/(ing|ed|es|s|e)$/, '') : w);
  const wordsOf = (p) => norm([recipeTitle(p), p.name, ...((p.spec && p.spec.match && p.spec.match.hints) || []), ...((p.spec && p.spec.match && p.spec.match.labels) || [])].join(' ')).split(' ').filter(Boolean);
  /** Does a recipe answer the words: at least half of them start a word of its title, hints or labels (or share its stem). */
  function hits(p, q) {
    const qw = norm(q).split(' ').filter((x) => x && !STOP.has(x));
    if (!qw.length) return false;
    const ws = wordsOf(p);
    const n = qw.filter((x) => ws.some((w) => w.startsWith(x) || (x.length >= 4 && stem(w) === stem(x)))).length;
    return n > 0 && n >= Math.ceil(qw.length / 2);
  }
  const agentHits = (a, rs, q) => rs.filter((p) => hits(p, q)).map((p) => p.name).concat(hits({ name: a.name, spec: { title: titleOf(a) } }, q) ? ['*'] : []);

  // ---------------------------------------------------------------- the shelf
  /** An agent's pictogram on the 24 grid (the Operators tiles' style): a small robot head. */
  const AG_ICON = { t: 'M7.5 8h9A3.5 3.5 0 0 1 20 11.5v5A3.5 3.5 0 0 1 16.5 20h-9A3.5 3.5 0 0 1 4 16.5v-5A3.5 3.5 0 0 1 7.5 8z',
    l: 'M7.5 8h9A3.5 3.5 0 0 1 20 11.5v5A3.5 3.5 0 0 1 16.5 20h-9A3.5 3.5 0 0 1 4 16.5v-5A3.5 3.5 0 0 1 7.5 8zM12 8V4.5M10.5 3.5h3M9.2 13v1.6M14.8 13v1.6M2 12.5v3M22 12.5v3' };
  const OPEN_GLYPH = { l: 'M5 12h13M13 6.5l5.5 5.5-5.5 5.5' };
  const ROLE = { task: 'task agent', coordinator: 'coordinator', chat: 'chat agent', arbiter: 'arbiter' };
  const roleWhy = (role) => `The ${role} role: ${role === 'coordinator' ? 'reads tickets and hands them out' : role === 'chat' ? 'answers questions in Chat' : role === 'arbiter' ? 'a third opinion when the second opinion disagrees with a knowledge decision; it only reads and never applies anything' : 'one kind of job'}`;
  /** Its state on the tile (the Operators tiles' dot and word): needs a fix, working now, failing runs, in use, idle. */
  function stateOf(d, a, r) {
    if (!a.spec || (a.errors && a.errors.length)) return { key: 'errors', cls: 'bad', dot: 'bad', word: 'Needs a fix', why: (a.errors || []).join('\n') || 'Its resource does not read' };
    if (d.working[a.name]) return { key: 'working', cls: 'ok', dot: '', word: 'Working', why: `${many(d.working[a.name], 'ticket')} of its recipes being worked on now` };
    if (r.failed && r.success !== null && r.success < 50) return { key: 'failing', cls: 'you', dot: 'warn', word: 'Failing runs', why: `${r.success}% of its finished runs in 30 days ended well` };
    if (r.runs) return { key: 'in-use', cls: 'ok', dot: '', word: 'In use', why: `${many(r.runs, 'run')} in 30 days` };
    return { key: 'idle', cls: '', dot: '', word: 'Idle', why: a.builtin ? 'Runs on demand' : 'No run in 30 days' };
  }
  function card(d, a) {
    const rs = d.of.get(a.name) || [];
    const s = a.spec || {};
    const r = runsOf(d, rs);
    const etas = rs.map((p) => etaOf(d, p)).filter(Boolean);
    const role = s.role || 'task';
    const state = stateOf(d, a, r);
    const title = titleOf(a);
    const href = agentHref(a.name);
    // a built-in agent has no resource to edit: its gear opens the settings it runs under
    const set = a.builtin ? ['#settings/knowledge', `Settings of ${title}`, 'Settings'] : [editHref(a), `Edit ${title}`, 'Edit'];
    const tools = (s.tools || []).length, creds = (s.credentials || []).length;
    const facts = [
      h('span', { 'data-agent-tools-count': String(tools), title: (s.tools || []).map((t) => t.server).join(', ') || 'No tool server' }, h('b', {}, String(tools)), tools === 1 ? ' tool server' : ' tool servers'),
      creds ? h('span', { 'data-agent-creds': String(creds), title: (s.credentials || []).join(', ') }, h('b', {}, String(creds)), creds === 1 ? ' credential' : ' credentials') : null,
      h('span', { 'data-agent-playbooks': String(rs.length) }, h('b', {}, String(rs.length)), rs.length === 1 ? ' playbook' : ' playbooks'),
      r.last ? h('span', { 'data-agent-last': '', title: `Last run: ${new Date(r.last).toLocaleString()}` }, `last run ${ago(r.last)}`) : null,
      d.working[a.name] ? h('span', { 'data-agent-working': String(d.working[a.name]) }, h('b', {}, String(d.working[a.name])), ' working now') : null,
      r.today ? h('span', { 'data-agent-today': r.today.toFixed(2), title: 'What the tickets of its recipes that moved today have spent' }, h('b', {}, `$${r.today.toFixed(2)}`), ' today') : null,
      etas.length === 1 ? h('span', { 'data-eta': '' }, etas[0]) : null,
      state.key === 'failing' && failsOf(d, a) ? h('a', { href: '#tasks/failures', 'data-agent-fails': failsOf(d, a).top, title: Object.entries(failsOf(d, a).categories).map(([k, n]) => `${FAIL_WORD[k] || k}: ${n}`).join(', ') }, 'fails: mostly ', h('b', {}, FAIL_WORD[failsOf(d, a).top] || failsOf(d, a).top)) : null].filter(Boolean);
    const open = h('a', { class: 'opt-n', href, 'data-agent-open': a.name, 'aria-label': `${title}, ${ROLE[role] || role}: ${state.word}. Open` }, h('b', {}, title));
    const el = h('div', { class: 'optile ag-tile', 'data-agent-card': a.name, 'data-k': `ag-${ROLE[role] ? role : 'task'}`, 'data-agent-role': role, 'data-agent-state': state.key, ...(fromStore(a) ? { 'data-from-store': '' } : {}) },
      h('div', { class: 'opt-h' },
        h('a', { class: 'opt-ic', href, 'data-agent-icon': a.name, 'data-agent-dot': state.dot || null, 'aria-label': `Open ${title}`, title: `${title}: open` },
          h('span', { class: 'ob xl', 'data-k': `ag-${ROLE[role] ? role : 'task'}`, 'aria-hidden': 'true' }, ico24(AG_ICON, 26))),
        h('span', { class: 'opt-t' }, open,
          h('span', { class: 'opt-st' }, h('span', { class: `opt-s ${state.cls}`, 'data-agent-status': state.key, title: state.why }, h('i', { 'aria-hidden': 'true' }), state.word),
            h('small', { 'data-agent-kind': role }, ROLE[role] === a.name || role === a.name ? ROLE[role] || role : `${ROLE[role] || role} · ${a.name}`)))),
      h('div', { class: 'opt-m' },
        h('span', { class: `opt-v${s.model ? '' : ' none'}`, 'data-agent-model': s.model || '', title: s.model ? `Runs on the model config ${s.model}` : 'Runs on the profile\'s default model' }, s.model || 'default model'),
        fromStore(a) ? h('span', { class: 'ag-store', title: 'Installed from the Hyperhands store' }, 'from the store') : null,
        a.builtin ? h('span', { class: 'ag-store', 'data-builtin': '' }, 'built in') : null,
        d.duty.has(a.name) && window.dopSchedule ? window.dopSchedule.badge(d.duty.get(a.name), true) : null,
        state.key === 'errors' && a.errors && a.errors.length ? h('span', { class: 'pill bad', title: a.errors.join('\n') }, 'needs a fix') : null,
        h('span', { class: 'opt-c', 'data-access-line': '', title: `Access: ${accessText(s)} · limits: ${limitsText(s.limits)}` }, limitsText(s.limits))),
      h('p', { class: 'opt-why', 'data-solves': '', title: rs.length ? rs.map(recipeTitle).join(' · ') : null }, rs.length ? `Solves: ${rs.map(recipeTitle).join(' · ')}` : s.role && s.role !== 'task' ? roleWhy(s.role) : 'No problem assigned yet'),
      h('p', { class: 'opt-tl', 'data-agent-tools-line': '', title: (s.tools || []).map((t) => `${t.server}: ${(t.allow || []).join(', ')}`).join('\n') || 'No tool server: it only thinks and writes' }, toolsLine(d, s, a)),
      rs.length ? h('div', { class: 'ag-chips' }, rs.map((p, i) => h('span', { class: 'ag-chip', 'data-recipe-chip': p.name, hidden: i >= CHIPS ? '' : null, title: recipeTitle(p) }, h('span', { class: 'agct' }, recipeTitle(p)), tierBadge(maxTier(p.spec && p.spec.steps)))),
        rs.length > CHIPS ? h('span', { class: 'ag-chip more', 'data-chips-more': String(rs.length - CHIPS) }, `+${rs.length - CHIPS}`) : null) : null,
      h('div', { class: 'opt-f' }, facts),
      // the bottom lines up on every tile (the Operators tiles): its runs, then Open and the gear
      h('div', { class: 'opt-bot' },
        h('span', { class: 'aghl', 'data-health': '', 'data-week': String(r.week) }, healthLine(r)),
        h('div', { class: 'opt-ft' },
          h('a', { class: 'opt-gb dash', href, 'data-agent-openbtn': a.name, 'aria-label': `Open ${title}` }, ico24(OPEN_GLYPH, 15, 2.2), h('span', { class: 'opt-bl' }, 'Open')),
          h('a', { class: 'opt-gb set', href: set[0], 'data-agent-editbtn': a.name, 'aria-label': set[1] }, ico24(GLYPH.gear, 16, 1.9), h('span', { class: 'opt-tip', 'aria-hidden': 'true' }, set[2])))));
    // like an operator tile: a click anywhere on it (not on a link, not while selecting text) opens the agent
    el.addEventListener('click', (e) => { if (e.target.closest('a,button')) return; if (String(getSelection()).length) return; location.hash = href; });
    return el;
  }

  async function shelf() {
    style();
    const d = await load();
    const cards = d.agents.map((a) => card(d, a));
    const none = h('div', { class: 'empty ag-none', hidden: '', 'data-agent-none': '' }, 'No agent solves that yet. ', h('a', { href: '#config/new/blank/Playbook' }, 'Describe it as a new problem'), ' and give it to an agent.');
    const count = h('span', { class: 'muted', 'data-agent-count': '' });
    const filter = () => {
      const q = st.q.trim();
      let n = 0;
      for (const c of cards) {
        const a = d.agents.find((x) => x.name === c.dataset.agentCard);
        const hit = q ? agentHits(a, d.of.get(a.name) || [], q) : [];
        const show = !q || hit.length > 0;
        c.hidden = !show;
        if (show) n++;
        const chips = [...c.querySelectorAll('[data-recipe-chip]')];
        chips.forEach((chip, i) => { const on = hit.includes(chip.dataset.recipeChip); chip.classList.toggle('hit', on); chip.hidden = i >= CHIPS && !on; });
        const more = c.querySelector('[data-chips-more]'); if (more) { const n = chips.filter((x) => x.hidden).length; more.hidden = !n; more.textContent = `+${n}`; }
      }
      none.hidden = n > 0;
      count.textContent = q ? `${many(n, 'agent')} for “${q}”` : `${many(d.agents.length, 'agent')} · ${many(d.recipes.length - d.unassigned.length, 'problem')} they solve`;
    };
    const q = h('input', { type: 'search', placeholder: 'Describe the problem: certificate expires, red CI, disk full…', 'aria-label': 'Describe the problem', 'data-agent-search': '', value: st.q, autocomplete: 'off', spellcheck: 'false' });
    q.addEventListener('input', () => { st.q = q.value; filter(); });
    q.addEventListener('keydown', (e) => { if (e.key === 'Escape' && q.value) { e.preventDefault(); e.stopPropagation(); q.value = st.q = ''; filter(); } else if (e.key === 'Enter') { const f = cards.find((c) => !c.hidden); if (f) { e.preventDefault(); location.hash = agentHref(f.dataset.agentCard); } } });
    filter();
    shell([settingsTabs('ai/agents'),
      h('p', { class: 'sub' }, 'Each agent is a role and the problems it solves: its recipes (step by step, each step with how much it may do), the model it runs on, the access it holds and its limits. Open one to see and change it.'),
      h('div', { class: 'ag-q' }, q, count),
      h('div', { class: 'opgrid ag-shelf', 'data-agent-shelf': '' }, cards), none,
      d.unassigned.length ? unassignedBlock(d) : null,
      h('div', { class: 'row', style: 'margin-top:14px' }, h('a', { class: 'btn', href: '#settings/ai/models' }, 'Models →'))]);
  }

  /** Recipes whose agent is not there: each with a fix, give it to one of the agents (a normal save). */
  function unassignedBlock(d) {
    const tasky = d.agents.filter((a) => a.spec && (a.spec.role || 'task') !== 'coordinator');
    return blk('unassigned', 'rose', `Unassigned problems (${d.unassigned.length})`,
      h('p', { class: 'sub' }, 'Recipes whose agent does not exist (or does not read): no ticket can use them until an agent has them.'),
      h('ul', { class: 'ag-un', 'data-unassigned': '' }, d.unassigned.map((p) => {
        const sel = h('select', { 'aria-label': `Agent for ${p.name}`, 'data-unassigned-agent': p.name }, h('option', { value: '' }, 'Give it to…'), tasky.map((a) => h('option', { value: a.name }, titleOf(a))));
        const fix = h('button', { class: 'btn small', 'data-unassigned-fix': p.name }, 'Assign');
        fix.addEventListener('click', () => { if (!sel.value) { toast('Pick an agent first'); return; } saveDoc(fix, 'Playbook', p, (doc) => { doc.spec.agent = sel.value; }, `assigned to ${sel.value}`); });
        return h('li', { 'data-unassigned-item': p.name }, h('b', {}, recipeTitle(p)), h('span', { class: 'muted' }, p.spec ? `names agent “${p.spec.agent}”, which is not there` : 'does not read'), p.spec ? [sel, fix] : null, h('a', { href: editHref(p) }, 'Edit'));
      })));
  }

  /** Change a resource through the normal config save: what gives more access is proposed and waits for Approve. */
  async function saveDoc(btn, kind, e, change, why) {
    btn.disabled = true;
    const t0 = Date.now(); // what is typed from here on stays on the page this save draws
    try {
      const res = await api('GET', `/api/config/resources/${kind}/${encodeURIComponent(e.name)}${e.workspace ? `?workspace=${encodeURIComponent(me.workspace)}` : ''}`);
      if (!res.doc) throw new Error(`${kind} ${e.name} does not read: open it in YAML`);
      const doc = structuredClone(res.doc);
      change(doc);
      const r = await api('POST', '/api/config/save', { doc, why });
      toast(r.status === 'proposed' ? `Proposal #${r.id} waits for approval (more access needs a second person)` : `saved: v${r.version} is in force`);
      cache = null;
      refresh(undefined, t0);
    } catch (err) { failed(err); } finally { btn.disabled = false; }
  }

  // ---------------------------------------------------------------- one agent
  async function page(path, q) {
    style();
    const [name, tabName] = String(path).split('/');
    const d = await load();
    const a = d.agents.find((x) => x.name === name);
    if (!a) { shell([settingsTabs('ai/agents'), h('div', { class: 'empty', 'data-agent-missing': name }, `No agent “${name}” in this profile. `, h('a', { href: '#settings/ai/agents' }, 'All agents'))]); return; }
    const want = new URLSearchParams((q || '').replace(/^\?/, '')).get('recipe');
    if (want) st.open.add(`${name}/${want}`);
    const s = a.spec || {};
    if (a.builtin) return builtinPage(a);
    // the agent's tabs (owner 2026-12-28): Overview, and Schedule (when it is on duty, who it pages, its night report)
    const tabs = h('div', { class: 'fbar sc-tabs', role: 'tablist', 'data-agent-tabs': tabName || 'overview' },
      h('a', { class: 'chip', role: 'tab', href: agentHref(name), 'aria-pressed': String(tabName !== 'schedule'), 'aria-selected': String(tabName !== 'schedule'), 'data-agent-tab': 'overview' }, 'Overview'),
      h('a', { class: 'chip', role: 'tab', href: agentHref(name, '/schedule'), 'aria-pressed': String(tabName === 'schedule'), 'aria-selected': String(tabName === 'schedule'), 'data-agent-tab': 'schedule' }, 'Schedule',
        d.duty.has(name) ? h('span', { class: 'muted', style: 'margin-left:6px', 'data-agent-tab-duty': d.duty.get(name).duty.on ? 'on' : 'off' }, d.duty.get(name).duty.on ? '· on duty' : '· off duty') : null));
    const head = () => [h('div', { class: 'ag-head', 'data-agent-page': name }, h('h1', {}, titleOf(a)), h('span', { class: 'agk muted' }, name), fromStore(a) ? h('span', { class: 'ag-store' }, 'from the store') : null,
      d.duty.has(name) && window.dopSchedule ? window.dopSchedule.badge(d.duty.get(name)) : null,
      a.errors && a.errors.length ? h('span', { class: 'pill bad', title: a.errors.join('\n') }, 'needs a fix') : null), tabs];
    if (tabName === 'schedule') {
      const body = window.dopSchedule ? await window.dopSchedule.tab(a) : h('div', { class: 'empty' }, 'Not in this install.');
      shell([settingsTabs('ai/agents'), ...head(), body]);
      return;
    }
    const rs = d.of.get(name) || [];
    const r = runsOf(d, rs);
    // what is read from the server first, then the parts that hold the person's state (an open card, a pick) drawn at once:
    // a live redraw that started before a click cannot draw the page as it was before it
    const [ins, stats, tools] = await Promise.all([instructionsBlock(a), statsBlock(a), api('GET', `/api/agents/${encodeURIComponent(name)}/tools`).then((x) => x.rows).catch((e) => { if (e.message === 'sign in') throw e; return []; })]);
    shell([settingsTabs('ai/agents'), ...head(),
      h('dl', { class: 'ag-kv', 'data-agent-head': '' },
        h('dt', {}, 'Role'), h('dd', {}, s.role || 'task'),
        h('dt', {}, 'Model'), h('dd', {}, s.model ? h('a', { href: `#config/ModelConfig/${encodeURIComponent(s.model)}` }, s.model) : 'the profile\'s default'),
        h('dt', {}, 'Limits'), h('dd', {}, limitsText(s.limits)),
        h('dt', {}, 'Runs'), h('dd', { 'data-agent-health': '' }, healthLine(r)),
        h('dt', {}, 'Resource'), h('dd', {}, h('a', { href: editHref(a), 'data-agent-edit': '' }, 'Edit the agent (form or YAML)'), a.workspace ? ' · this profile' : ' · shared with every profile')),
      accessBlock(d, a, tools), problemsBlock(d, a, rs), sourcesBlock(d, a, rs), ins, stats]);
  }

  /** A built-in agent (the knowledge arbiter): what it is, its read-only tools, and how its verdicts fared. */
  async function builtinPage(a) {
    const s = a.spec || {};
    const ar = await api('GET', '/api/knowledge/quick/arbiter').catch(() => null);
    const st = ar && ar.stats;
    const kpi = (k, v, label) => h('div', { class: 'ag-kpi', 'data-stat': k }, h('b', {}, v), h('span', {}, label));
    const about = String(s.instructions || '').replace(/^\(built in\) /, '');
    shell([settingsTabs('ai/agents'),
      h('div', { class: 'ag-head', 'data-agent-page': a.name }, h('h1', {}, titleOf(a)), h('span', { class: 'agk muted' }, a.name), h('span', { class: 'ag-store', 'data-agent-builtin': '' }, 'built in')),
      about ? h('p', { class: 'sub' }, about.charAt(0).toUpperCase() + about.slice(1), '.') : null,
      h('dl', { class: 'ag-kv', 'data-agent-head': '' },
        h('dt', {}, 'Role'), h('dd', {}, s.role),
        h('dt', {}, 'Model'), h('dd', {}, s.model || 'the learn step\'s model'),
        h('dt', {}, 'Limits'), h('dd', {}, `${s.limits && s.limits.budgetUsd !== undefined ? `$${Number(s.limits.budgetUsd).toFixed(2)} a disagreement · ` : ''}at most $${ar ? ar.runCapUsd.toFixed(2) : '0.20'} a run · within the second opinion's daily budget`),
        h('dt', {}, 'Tools'), h('dd', { 'data-agent-tools': '' }, (s.tools || []).flatMap((t) => t.allow).map((v) => h('span', { class: 'tier R', style: 'margin-right:6px' }, v)), h('span', { class: 'muted small' }, ' read only: no write tools')),
        h('dt', {}, 'When'), h('dd', {}, ar && ar.after ? 'on demand, and after each second-opinion run' : 'on demand (Ask the arbiter); after each second-opinion run: off', ' · ', h('a', { href: '#settings/knowledge' }, 'Settings → Knowledge'))),
      st ? blk('stats', 'teal', 'How its verdicts fared (30 days)',
        h('div', { class: 'ag-kpis', 'data-arbiter-stats': `${st.agreed}/${st.decided}` },
          kpi('agree', st.rate === null ? '–' : `${st.rate}%`, `your final choice went its way (${st.agreed} of ${st.decided})`),
          kpi('judged', String(st.judged), 'disagreements judged'),
          kpi('unsure', String(st.unsure), 'unsure: left to you'),
          kpi('spend', `$${st.spentUsd.toFixed(4)}`, 'spent')),
        ar.waiting ? h('p', { class: 'small' }, `${ar.waiting} ${ar.waiting === 1 ? 'disagreement waits' : 'disagreements wait'} · `, h('a', { href: '#knowledge/review' }, 'To review →')) : null)
        : h('p', { class: 'muted' }, 'The arbiter is not set up in this install.')]);
  }

  /** "Read" / "Read + write" / "Off" of a level, for buttons and lines. */
  const LEVEL = { off: 'Off', read: 'Read', write: 'Read + write', custom: 'Custom' };
  const LEVEL_LINE = { read: 'read', write: 'read + write', custom: 'custom' };

  /** One switch: the Agent change through the core's Tools path (the normal config save; more access is a proposal). */
  async function setTool(btn, a, server, level, repositories) {
    const box = btn.closest('[data-tool-row]');
    for (const b of box ? box.querySelectorAll('button') : [btn]) b.disabled = true;
    const t0 = Date.now();
    try {
      const r = await api('POST', `/api/agents/${encodeURIComponent(a.name)}/tools`, { server, level, ...(repositories !== undefined ? { repositories } : {}) });
      toast(r.status === 'proposed' ? `Proposal #${r.id} waits for approval${r.step === 'server' ? ` (first ${server} itself is added)` : ' (more access needs a second person)'}` : level === 'off' ? `${server}: off, at once` : `saved: v${r.version} is in force`);
      cache = null;
      refresh(undefined, t0);
    } catch (err) { failed(err); for (const b of box ? box.querySelectorAll('button') : [btn]) b.disabled = false; }
  }

  /** A row of Tools: what the server gives, the switch, the note on writes, the sign-in it needs, the repositories. */
  function toolRow(d, a, r) {
    const sw = h('div', { class: 'ag-sw', role: 'group', 'aria-label': `${r.title}: access`, 'data-tool-switch': r.server },
      ['off', 'read', 'write'].map((lv) => {
        const none = lv === 'read' ? !r.read.length : lv === 'write' ? !r.write.length : false;
        const b = h('button', { type: 'button', 'data-tool-level': lv, 'aria-pressed': String(r.level === lv), disabled: none || (r.pending && lv !== 'off') ? '' : null, title: none ? `${r.server} has no ${lv === 'read' ? 'read-only' : 'write'} tools` : lv === 'off' ? 'Take it away (at once)' : lv === 'read' ? `Read: ${r.read.join(', ')}` : `Read + write: also ${r.write.map((w) => `${w.name} (${w.tier})`).join(', ')}` }, LEVEL[lv]);
        b.addEventListener('click', () => { if (r.level === lv) return; setTool(b, a, r.server, lv); });
        return b;
      }));
    const w1 = r.level === 'write' || (r.pending && r.pending.level === 'write');
    const writes = r.write.length ? h('div', { class: 'muted small', 'data-tool-w1': w1 ? 'on' : 'off', hidden: w1 ? null : '' },
      'Writes still go through approval steps: ', r.write.map((w) => h('span', { class: `tier ${w.tier}`, style: 'margin-right:4px' }, `${w.name} ${w.tier}`)), ' W1 waits for a person; W0 runs as your policy says.') : null;
    // no access is made here (owner 2026-12-28: Connections → Agents): a missing sign-in is the Connect a system flow,
    // for this system and this agent
    const sys = CN_SYS[r.signIn ? r.signIn.kind : ''] || CN_SYS[r.type] || null;
    const sign = r.signIn && r.signIn.state !== 'ok' ? h('div', { class: 'ag-signin', 'data-tool-signin': r.signIn.state },
      h('span', {}, r.signIn.state === 'failing' ? `The ${r.signIn.label} sign-in fails${r.signIn.reason ? `: ${r.signIn.reason}` : ''} → ` : `Needs a ${r.signIn.label} sign-in → `),
      h('a', { class: 'btn small', href: `#connect${sys ? `/${sys}` : ''}?agent=${encodeURIComponent(a.name)}`, 'data-tool-signin-connect': r.server }, sys ? `Connect ${r.signIn.label}` : 'Connect a system')) : null;
    const custom = r.level === 'custom' ? h('div', { class: 'small', 'data-tool-custom': '' }, 'Picked tools: ', h('span', { class: 'tchips' }, r.allow.map((v) => h('span', { class: 'tier' }, v))), ' · Read or Read + write replaces them; ', h('a', { href: editHref(a) }, 'or edit them')) : null;
    const pending = r.pending ? h('div', { class: 'ag-pend', 'data-tool-pending': String(r.pending.id) }, `Proposed — waits for approval (#${r.pending.id}${r.pending.level !== 'off' || !r.builtin ? `: ${LEVEL[r.pending.level]}` : `: add ${r.server}`}). `, h('a', { href: '#inbox/config', 'data-tool-pending-link': '' }, 'Open it in the Inbox →')) : null;
    let scope = null;
    if (r.scope && r.level !== 'off' && r.level !== 'custom') {
      const key = `${a.name}/${r.server}`;
      const picked = new Set(st.scope.has(key) ? st.scope.get(key) : r.scope.only || []);
      const changed = () => { const was = new Set(r.scope.only || []); return picked.size !== was.size || [...picked].some((x) => !was.has(x)); };
      const save = h('button', { class: 'btn small pri', 'data-scope-save': r.server, hidden: changed() ? null : '' }, 'Save');
      const note = h('span', { class: 'muted small', 'data-scope-note': '' });
      const say = () => { note.textContent = picked.size ? `only these ${many(picked.size, 'repository')}` : `none picked: every repository ${r.scope.credential} allows (${r.scope.allows.join(', ')})`; save.hidden = !changed(); };
      const chips = r.scope.choices.map((x) => h('button', { type: 'button', class: 'chip', 'data-scope-repo': x, 'aria-pressed': String(picked.has(x)), onclick: (e) => { if (picked.has(x)) picked.delete(x); else picked.add(x); e.currentTarget.setAttribute('aria-pressed', String(picked.has(x))); st.scope.set(key, [...picked]); say(); } }, x));
      save.addEventListener('click', () => { st.scope.delete(key); setTool(save, a, r.server, r.level, picked.size ? [...picked].sort() : null); });
      say();
      scope = h('div', { class: 'ag-scope', 'data-tool-scope': r.server }, h('span', { class: 'small' }, 'Only these repositories: '), chips.length ? chips : h('span', { class: 'muted small' }, 'no repository to pick'), note, save);
    }
    return h('div', { class: 'ag-tool', 'data-tool-row': r.server, 'data-level': r.level, 'data-type': r.type, ...(r.builtin ? { 'data-builtin': '' } : {}) },
      h('div', { class: 'ag-th' },
        h('span', { class: `ag-tdot ${r.level === 'off' ? '' : 'on'}`, 'aria-hidden': 'true' }),
        h('div', { class: 'sp' }, h('div', { class: 'ag-tn' }, h('b', {}, r.title), h('span', { class: 'ag-sn' }, r.server), r.builtin ? h('span', { class: 'ag-store', title: 'dop\'s own: switching it on adds it to this profile' }, 'built in') : null),
          h('div', { class: 'small', 'data-tool-line': '' }, r.line, sys && !r.builtin ? [' · ', h('a', { href: `#connections/${sys}`, 'data-tool-connection': sys, title: 'Its sign-ins, what dop reads from it and every agent with its tools' }, 'in Connections →')] : null)),
        sw),
      writes, custom, sign, scope, pending);
  }

  /**
   * Tools and access: every tool server of the profile (and dop's built-in ones) as a row with a switch Off / Read /
   * Read + write, the credentials the agent holds, and Advanced: the fine-grained form (single tools, a new access).
   */
  function accessBlock(d, a, rows) {
    const s = a.spec || {};
    const state = (kind, n) => d.items.find((i) => i.kind === kind && i.name === n);
    const test = (c) => {
      const out = h('span', { class: 'muted small', 'data-agent-test-out': '' });
      const b = h('button', { class: 'btn', 'data-agent-test': c.name }, 'Test connection');
      b.addEventListener('click', async () => { b.disabled = true; out.textContent = 'testing…'; try { const x = await api('POST', '/api/connections/test', { name: c.name }); out.textContent = x.ok ? `works: ${x.note}` : `fails: ${x.note}`; } catch (e) { out.textContent = e.message; } finally { b.disabled = false; } });
      return [b, out];
    };
    const remove = (what, label, change) => {
      const b = h('button', { class: 'btn', 'data-agent-remove': what }, 'Remove');
      b.addEventListener('click', () => { if (confirm(`Take ${label} away from ${a.name}? It takes effect at once.`)) saveDoc(b, 'Agent', a, change, `${label} taken away from ${a.name}`); });
      return b;
    };
    const row = (kind, n, body, extra) => {
      const i = state(kind, n);
      const stv = i ? i.state : 'unset';
      return h('div', { class: 'ag-ai', 'data-agent-access': `${kind}/${n}`, 'data-state': stv }, sdot(SVC_STATE[stv] ? stv : 'unknown'),
        h('div', { class: 'sp' }, h('div', {}, h('span', { class: 'kd' }, kind === 'Credential' ? 'Credential' : 'Tools'), ' ', h('b', {}, n)),
          h('div', { class: 'muted small' }, i ? `${SVC_STATE[stv] ? SVC_STATE[stv][1] : stv}${i.reason && (!SVC_STATE[stv] || i.reason.toLowerCase() !== SVC_STATE[stv][1].toLowerCase()) ? ` · ${i.reason}` : ''}${i.at ? ` · checked ${ago(i.at)}` : ''}` : 'not connected: nothing reads it yet'), body),
        extra, h('a', { class: 'btn', href: editHref(a), 'data-agent-change': `${kind}/${n}` }, 'Change'));
    };
    const creds = (s.credentials || []).map((n) => { const i = state('Credential', n); return row('Credential', n, null, [i && i.connection && i.connection.testable && i.connection.stored ? test(i.connection) : null, remove(`Credential/${n}`, `credential ${n}`, (doc) => { doc.spec.credentials = (doc.spec.credentials || []).filter((x) => x !== n); if (!doc.spec.credentials.length) delete doc.spec.credentials; })]); });
    // Advanced (the form before the switches, nothing taken away): pick single tools of a server, or a new access
    const opts = [...d.creds.filter((c) => !(s.credentials || []).includes(c.name)).map((c) => [`Credential/${c.name}`, `Credential ${c.name}`]),
      ...d.servers.filter((t) => !(s.tools || []).some((x) => x.server === t.name)).map((t) => [`ToolServer/${t.name}`, `Tools of ${t.name}`])];
    const pick = h('select', { 'aria-label': 'Connect', 'data-agent-connect-pick': '' }, h('option', { value: '' }, 'Pick a credential or tool server…'), opts.map(([v, l]) => h('option', { value: v }, l)));
    const verbs = h('input', { type: 'text', placeholder: 'tools, e.g. get, list, logs', 'aria-label': 'Tools it may use', 'data-agent-connect-verbs': '', hidden: '' });
    pick.addEventListener('change', () => { verbs.hidden = !pick.value.startsWith('ToolServer/'); });
    const connect = h('button', { class: 'btn', 'data-agent-connect': '' }, 'Connect');
    connect.addEventListener('click', () => {
      const [kind, n] = pick.value.split('/');
      if (!n) { toast('Pick what to connect'); return; }
      const allow = verbs.value.split(',').map((x) => x.trim()).filter(Boolean);
      if (kind === 'ToolServer' && !allow.length) { toast('Name the tools it may use'); verbs.focus(); return; }
      saveDoc(connect, 'Agent', a, (doc) => { if (kind === 'Credential') doc.spec.credentials = [...(doc.spec.credentials || []), n]; else doc.spec.tools = [...(doc.spec.tools || []), { server: n, allow }]; }, `${kind === 'Credential' ? `credential ${n}` : `${allow.join(', ')} on ${n}`} for ${a.name}`);
    });
    const panel = h('div', { class: 'ag-connect', 'data-agent-connect-panel': '' },
      opts.length ? h('div', { class: 'ag-add' }, h('span', { class: 'muted small' }, 'Single tools, or a credential:'), pick, verbs, connect) : null,
      h('p', { class: 'small', 'data-agent-new-connect': '' }, 'Access to something dop has no tool for yet: ', h('a', { href: `#connect?agent=${encodeURIComponent(a.name)}` }, 'Connect a system →')));
    const adv = h('details', { class: 'ag-adv', 'data-agent-advanced': '', open: st.connect.has(a.name) ? '' : null, ontoggle: (e) => { if (e.target.open) st.connect.add(a.name); else st.connect.delete(a.name); } },
      h('summary', { 'data-agent-connect-open': '' }, 'Advanced: pick single tools or a credential'), panel);
    const on = rows.filter((r) => r.level !== 'off').length;
    return blk('access', 'slate', `Tools and access (${on} on${creds.length ? ` · ${many(creds.length, 'credential')}` : ''})`,
      h('p', { class: 'sub' }, 'The tools of what is connected (', h('a', { href: '#connections', 'data-agent-connections': '' }, 'Connections'), '), one switch each: Read gives its read-only tools, Read + write adds the ones that change things (they still wait for approval as their tier says). Taking something away is at once; giving more waits for Approve.'),
      h('div', { class: 'ag-tools', 'data-agent-tools-list': '' }, rows.length ? rows.map((r) => toolRow(d, a, r)) : h('div', { class: 'empty' }, 'No tool server in this profile yet.')),
      h('p', { class: 'small', 'data-agent-connect-system': '' }, 'Something not listed (GitLab, a cluster, servers over SSH, AWS…)? ', h('a', { href: `#connect?agent=${encodeURIComponent(a.name)}` }, 'Connect a system →'), ' its sign-in and its tools for this agent in one save.'),
      creds.length ? [h('h3', { class: 'ag-h3' }, 'Credentials it holds'), h('div', { class: 'ag-acc', 'data-agent-access-list': '' }, creds)] : h('div', { class: 'ag-acc', 'data-agent-access-list': '' }),
      adv);
  }

  /** Sources: the intakes and the auto-filing rule whose ticket labels reach this agent's recipes; route or unroute here. */
  function sourcesBlock(d, a, rs) {
    const labelsOf = (p) => (p.spec && p.spec.match && p.spec.match.labels) || [];
    const routes = [];
    for (const i of d.intakes) if (i.spec) routes.push({ id: `Intake/${i.name}`, e: i, what: `${i.spec.type} intake ${i.name}`, labels: i.spec.labels || [], how: i.spec.type === 'jira' ? `JQL: ${i.spec.jql || '–'}` : i.spec.repository || (i.spec.channels ? 'Slack channels' : '') });
    for (const p of d.policies) { const af = p.spec && p.spec.improve && p.spec.improve.autoFile; if (af) routes.push({ id: `Policy/${p.name}`, e: p, href: '#settings/ai/findings-tickets', what: `findings → tickets (Policy ${p.name}) through ${af.tracker}`, labels: af.labels || [], how: `findings: ${af.kinds.join(', ')}` }); }
    const rows = routes.map((x) => {
      const via = rs.filter((p) => x.labels.some((l) => labelsOf(p).includes(l)));
      const sel = h('select', { 'aria-label': `Recipe for ${x.what}`, 'data-route-recipe': x.id }, rs.map((p) => h('option', { value: p.name }, recipeTitle(p))));
      const add = h('button', { class: 'btn', 'data-route-add': x.id, disabled: !x.labels.length || !rs.length ? '' : null, title: x.labels.length ? `adds the labels ${x.labels.join(', ')} to the recipe's match` : 'it has no labels to match by' }, 'Route here');
      add.addEventListener('click', () => { const p = rs.find((y) => y.name === sel.value); if (p) saveDoc(add, 'Playbook', p, (doc) => { doc.spec.match = { ...(doc.spec.match || {}), labels: [...new Set([...(doc.spec.match && doc.spec.match.labels || []), ...x.labels])] }; }, `route ${x.what} to ${p.name}`); });
      const del = via.map((p) => { const b = h('button', { class: 'btn', 'data-route-remove': `${x.id}>${p.name}` }, `Unroute from ${recipeTitle(p)}`); b.addEventListener('click', () => saveDoc(b, 'Playbook', p, (doc) => { const ls = (doc.spec.match && doc.spec.match.labels || []).filter((l) => !x.labels.includes(l)); doc.spec.match = { ...(doc.spec.match || {}), labels: ls }; if (!ls.length) delete doc.spec.match.labels; if (!Object.keys(doc.spec.match).length) delete doc.spec.match; }, `unroute ${x.what} from ${p.name}`)); return b; });
      return h('div', { class: 'ag-ai', 'data-agent-source': x.id, 'data-routed': via.length ? 'yes' : 'no' }, sdot(via.length ? 'ok' : 'unset'),
        h('div', { class: 'sp' }, h('div', {}, h('a', { href: x.href || cfgHref(x.e) }, x.what)), h('div', { class: 'muted small' }, `${x.labels.length ? `labels ${x.labels.join(', ')}` : 'no labels'}${x.how ? ` · ${x.how}` : ''}`),
          h('div', { class: 'small' }, via.length ? `Routes to ${via.map(recipeTitle).join(', ')}` : 'Not routed here by labels (triage may still pick a recipe by its hints)')),
        via.length ? del : rs.length ? [sel, add] : null);
    });
    return blk('sources', 'teal', `Sources (${rows.filter((x) => x.dataset.routed === 'yes').length} routed)`,
      h('p', { class: 'sub' }, 'Where its work comes from: tickets of an intake or of auto-filing reach a recipe when their labels are in its match (triage also reads each recipe\'s hints). Route changes the recipe\'s match through the normal save.'),
      h('div', { class: 'ag-acc', 'data-agent-sources': '' }, rows.length ? rows : h('div', { class: 'empty' }, 'No intake or auto-filing rule yet. ', h('a', { href: '#connections/reads' }, 'What dop reads →'))));
  }

  /** Problems it solves: its recipes as rows that open to their match, steps with tiers, verify and rollback. */
  function problemsBlock(d, a, rs) {
    const rows = rs.map((p) => {
      const s = p.spec || {};
      const key = `${a.name}/${p.name}`;
      const r = runsOf(d, [p]);
      const eta = etaOf(d, p);
      const m = s.match || {};
      return h('details', { class: 'ag-row', 'data-recipe': p.name, open: st.open.has(key) ? '' : null, ontoggle: (e) => { if (e.target.open) st.open.add(key); else st.open.delete(key); } },
        h('summary', {}, h('b', {}, recipeTitle(p)), tierBadge(maxTier(s.steps)), h('span', { class: 'muted small' }, `${many((s.steps || []).length, 'step')} · ${healthLine(r)}${eta ? ` · ${eta}` : ''}${s.manualMinutes ? ` · ${s.manualMinutes} min by hand` : ''}`),
          p.errors && p.errors.length ? h('span', { class: 'pill bad', title: p.errors.join('\n') }, 'needs a fix') : null),
        h('div', { class: 'agb' },
          h('div', { 'data-recipe-match': '' }, h('b', {}, 'When: '), [m.labels && m.labels.length ? `labels ${m.labels.join(', ')}` : null, m.hints && m.hints.length ? `words like ${m.hints.map((x) => `“${x}”`).join(', ')}` : null, m.jql ? `JQL ${m.jql}` : null].filter(Boolean).join(' · ') || 'any ticket triage gives it'),
          h('ol', { 'data-recipe-steps': '' }, (s.steps || []).map((x) => h('li', {}, tierBadge(x.tier || 'R'), x.do, x.output ? h('span', { class: 'muted small' }, ` · core writes the ${x.output.kind}`) : null, x.run ? h('span', { class: 'muted small' }, ` · core runs ${many(x.run.commands.length, 'command')}`) : null))),
          s.verify && s.verify.length ? h('div', { 'data-recipe-verify': '' }, h('b', {}, 'Checks afterwards: '), s.verify.join(' · ')) : null,
          s.rollback ? h('div', { 'data-recipe-rollback': '' }, h('b', {}, 'Undo: '), s.rollback) : null,
          h('div', { class: 'row', style: 'margin-top:8px' }, h('a', { class: 'btn', href: editHref(p), 'data-recipe-edit': p.name }, 'Edit (form or YAML)'))));
    });
    return blk('problems', 'indigo', `Problems it solves (${rs.length})`,
      h('p', { class: 'sub' }, 'Its recipes: a known kind of ticket and the steps for it. R only reads; W0 makes small changes; W1 waits for a person when it runs.'),
      h('div', { class: 'ag-rows', 'data-agent-problems': '' }, rows.length ? rows : h('div', { class: 'empty' }, 'No problem yet.')),
      h('div', { class: 'row', style: 'margin-top:10px' }, h('a', { class: 'btn pri', href: `#config/new/blank/Playbook?agent=${encodeURIComponent(a.name)}`, 'data-add-problem': a.name }, '+ Add a problem')));
  }

  /** A version's why without a local file path ("imported from /tmp/…/agents/x.yaml" → "imported from the resource folder"). */
  const noPath = (t) => String(t).replace(/(imported )?from (~|\/)[^\s,;]*/g, (m, imp) => `${imp || ''}from the resource folder`).replace(/(~|\/)[\w.-]+(\/[\w.-]+)+/g, 'a file of the resource folder');

  /** Instructions: the text the agent works by, its versions, an edit that saves like any change (with its diff in the check). */
  async function instructionsBlock(a) {
    let res = null;
    try { res = await api('GET', `/api/config/resources/Agent/${encodeURIComponent(a.name)}${a.workspace ? `?workspace=${encodeURIComponent(me.workspace)}` : ''}`); } catch (e) { if (e.message === 'sign in') throw e; }
    const spec = (res && res.doc && res.doc.spec) || a.spec || {};
    const file = spec.instructions && !spec.instructions.includes('\n') ? spec.instructions : null;
    const text = (res && typeof res.instructions === 'string' ? res.instructions : file ? null : spec.instructions) || '';
    const box = h('div', { class: 'ag-ins', 'data-agent-instructions': '' });
    const view = () => box.replaceChildren(
      h('div', { class: 'muted small' }, file ? `From the file ${file} of the resource folder.` : 'Written in the agent itself.'),
      text ? h('pre', { 'data-instructions-text': '' }, text) : h('div', { class: 'empty' }, 'The text cannot be read from here.'),
      h('div', { class: 'row' }, editBtn));
    const editBtn = h('button', { class: 'btn', 'data-instructions-edit': '' }, 'Edit instructions');
    editBtn.addEventListener('click', () => {
      const ta = h('textarea', { 'data-instructions-area': '', 'data-unsaved': '', spellcheck: 'false', 'aria-label': 'Instructions' });
      ta.value = text;
      const why = h('input', { type: 'text', placeholder: 'Why? (kept in the history)', 'aria-label': 'Why', style: 'min-width:260px' });
      const save = h('button', { class: 'btn pri', 'data-instructions-save': '' }, 'Save');
      const cancel = h('button', { class: 'btn', onclick: view }, 'Cancel');
      save.addEventListener('click', () => { if (!ta.value.trim()) { toast('Instructions cannot be empty'); return; } saveDoc(save, 'Agent', a, (doc) => { doc.spec.instructions = `${ta.value.replace(/\s+$/, '')}\n`; }, why.value || `instructions of ${a.name} changed`); });
      box.replaceChildren(h('p', { class: 'muted small' }, file ? `Saving writes the text into the agent itself (in place of the file ${file}); the version before stays in the history.` : 'Saving makes a new version; the one before stays in the history.'), ta, h('div', { class: 'row savebar' }, save, why, cancel));
      ta.focus();
    });
    view();
    const hist = res && res.history && res.history.length ? h('ul', { 'data-instructions-history': '' }, res.history.slice().reverse().slice(0, 8).map((v) => h('li', { class: 'small' }, h('b', {}, `v${v.version}`), ` ${v.status} · ${v.by} · ${ago(v.at)}${v.why ? ` · ${noPath(v.why)}` : ''}`))) : h('p', { class: 'muted small' }, 'No version saved here yet: the first save starts the history.');
    return blk('instructions', 'slate', 'Instructions', box, h('h3', { style: 'margin:12px 0 4px;font-size:13px' }, 'Versions'), hist,
      h('p', { class: 'muted small' }, 'Each version with its diff and Revert: ', h('a', { href: editHref(a) }, 'in the editor'), '.'));
  }

  /**
   * Stats (plain code over the task history, $0): runs and how they ended, verify, rework, people's rejections and
   * asks, spend and time, per recipe and per version of the agent (a change of its instructions shows as before/after),
   * and findings: weak spots by rules, each with a link that opens the change for a person to make (never applied here).
   */
  async function statsBlock(a) {
    let s;
    try { s = await api('GET', `/api/agents/${encodeURIComponent(a.name)}/stats?days=${st.days}`); } catch (e) { if (e.message === 'sign in') throw e; return blk('stats', 'teal', 'Stats', h('div', { class: 'empty' }, e.message)); }
    const pc = (x) => (x === null || x === undefined ? '–' : `${x}%`);
    const usd = (x) => (x === null || x === undefined ? '–' : `$${x.toFixed(2)}`);
    const mins = (ms) => (ms === null || ms === undefined ? '–' : dur(ms));
    const kpi = (k, v, label) => h('div', { class: 'ag-kpi', 'data-stat': k }, h('b', {}, v), h('span', {}, label));
    const days = h('select', { 'aria-label': 'Window', 'data-stats-days': '', onchange: (e) => { st.days = Number(e.target.value); refresh(); } }, [7, 30, 90].map((n) => h('option', { value: n, selected: n === st.days ? '' : null }, `last ${n} days`)));
    const SEV = { high: 'bad', medium: 'you', low: '' };
    const worst = (r) => r.steps.slice().sort((x, y) => (y.failed + y.rejected + y.retried) - (x.failed + x.rejected + x.retried))[0];
    const worstText = (w) => (w && w.failed + w.rejected + w.retried ? `${w.step}: ${[w.failed ? `${w.failed} blocked` : '', w.rejected ? `${w.rejected} rejected` : '', w.retried ? `${w.retried} retried` : ''].filter(Boolean).join(', ')}` : '–');
    return blk('stats', 'teal', `Stats (${many(s.runs, 'run')})`,
      h('div', { class: 'row', style: 'margin-top:0' }, h('span', { class: 'muted small' }, 'From the task history, plain code, no model.'), days),
      h('div', { class: 'ag-kpis', 'data-agent-stats': '' },
        kpi('runs', String(s.runs), `${s.done} done · ${s.failed} failed · ${s.cancelled} stopped${s.open ? ` · ${s.open} open` : ''}`),
        kpi('success', pc(s.success), 'success'),
        kpi('verify', s.verify.runs ? `${Math.round((100 * s.verify.pass) / s.verify.runs)}%` : '–', 'verify passed'),
        kpi('rework', String(s.rework), 'retried or replanned'),
        kpi('rejected', String(s.rejected), 'steps rejected by people'),
        kpi('asks', String(s.asks), 'asked a person'),
        kpi('spend', usd(s.perRun), `a run · ${kilo(s.runs ? Math.round(s.tokens / s.runs) : 0)} tokens`),
        kpi('time', mins(s.medianMs), 'median run')),
      s.findings.length ? h('ul', { class: 'ag-finds', 'data-agent-findings': '' }, s.findings.map((f) => h('li', { 'data-finding': f.id }, h('span', { class: `pill ${SEV[f.severity]}` }, f.severity), ' ', f.text, ' ', h('a', { class: 'btn small', href: f.action.href, 'data-finding-act': f.id }, f.action.label))))
        : h('p', { class: 'muted small', 'data-agent-findings-none': '' }, s.runs ? 'No weak spot found by the rules.' : 'No runs yet: nothing to judge.'),
      s.recipes.length ? h('table', { class: 't', 'data-stats-recipes': '' }, h('tr', {}, ['Recipe', 'Runs', 'Success', 'Verify', 'A run', 'Median', 'Weakest step'].map((x) => h('th', {}, x))),
        s.recipes.map((r) => h('tr', { 'data-stats-recipe': r.recipe }, h('td', {}, r.title), h('td', {}, String(r.runs)), h('td', {}, pc(r.success)), h('td', {}, r.verify.runs ? `${r.verify.pass}/${r.verify.runs}` : '–'), h('td', {}, usd(r.perRun)), h('td', {}, mins(r.medianMs)),
          h('td', { class: 'muted' }, worstText(worst(r)))))) : null,
      s.versions.length > 1 ? [h('h3', { style: 'margin:12px 0 4px;font-size:13px' }, 'By version of the agent (its instructions included)'),
        h('table', { class: 't', 'data-stats-versions': '' }, h('tr', {}, ['Version', 'Runs from', 'Runs', 'Success', 'A run', 'Median'].map((x) => h('th', {}, x))),
          s.versions.map((v) => h('tr', { 'data-stats-version': v.version }, h('td', { class: 'key' }, v.version), h('td', { class: 'muted' }, ago(v.first)), h('td', {}, String(v.runs)), h('td', {}, pc(v.success)), h('td', {}, usd(v.perRun)), h('td', {}, mins(v.medianMs)))))] : null);
  }

  /** "Agent: Cert Sentinel · recipe: renew certificate" for a job, from its playbook (null when it has none). */
  async function jobLine(playbook) {
    if (!playbook) return null;
    let d;
    try { d = await load(); } catch (e) { if (e.message === 'sign in') throw e; return null; }
    const p = d.recipes.find((x) => x.name === playbook);
    const a = p && p.spec && d.agents.find((x) => x.name === p.spec.agent);
    return { agent: a ? a.name : null, agentTitle: a ? titleOf(a) : null, recipe: p ? recipeTitle(p) : playbook, recipeName: playbook };
  }
  /** Where an old resource page of an Agent or a Playbook lands now; null: the editor (a proposal, a missing one). */
  async function landing(kind, name) {
    const d = await load(true);
    if (kind === 'Agent') return d.agents.some((a) => a.name === name) ? agentHref(name) : null;
    const p = d.recipes.find((x) => x.name === name);
    if (!p) return null;
    return d.unassigned.includes(p) ? '#settings/ai/agents' : agentHref(p.spec.agent, `?recipe=${encodeURIComponent(name)}`);
  }

  window.dopAgents = { shelf, page, jobLine, landing, titleOf, reset: () => { cache = null; } };
})();
