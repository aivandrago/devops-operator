// dop · Connect a system (owner 2026-12-28: «упрощение связки tool, source, credential/secrets — это часто придётся
// делать»). One flow instead of four editors: #connect picks the system, #connect/<system> asks for its sign-in (found
// on this machine, a stored token, an app) and what dop does with it (read its tickets or alerts; its tools for the
// agents ticked, Read or Read + write). One save makes the Credential, the Source, the ToolServer and the grants
// together (POST /api/connect); when a part needs approval, the whole bundle is one proposal. Settings → AI →
// Connections (the menu, #connections) shows one card per system; its page has the tabs Sign-in, Reads, Tools, Checks and
// Advanced (owner 2026-12-28: one model, Connections → Agents).
// Uses the page's helpers (h, api, shell, cnHead, sysIcon, toast, failed, refresh, act, many, ago, crumbTrail).
(() => {
  'use strict';
  const css = `
.cn-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(250px,1fr));gap:12px;margin:6px 0 18px}
.cn-sys{display:flex;gap:12px;align-items:flex-start;padding:14px;border-radius:14px;text-decoration:none;color:var(--ink)}
.cn-sys:hover{outline:2px solid var(--acc, #4f46e5)}
.cn-sys b{display:block;font-size:14.5px;margin-bottom:3px}
.cn-sys .muted{font-size:12.5px;line-height:1.45}
.cn-step{margin:0 0 16px;padding:16px 18px;border-radius:14px}
.cn-step>h3{margin:0 0 10px;font-size:14px;display:flex;gap:8px;align-items:center}
.cn-step>h3 .n{display:inline-grid;place-items:center;width:22px;height:22px;border-radius:50%;background:var(--ink);color:var(--bg);font-size:12px}
.cn-opt{display:flex;gap:10px;align-items:flex-start;padding:8px 0;border-top:1px solid var(--line)}
.cn-opt:first-of-type{border-top:0}
.cn-opt input[type=radio],.cn-opt input[type=checkbox]{margin-top:3px}
.cn-opt .muted{font-size:12.5px}
.cn-in{display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:8px 12px;margin:8px 0 0 26px}
.cn-in label{display:flex;flex-direction:column;gap:3px;font-size:12.5px}
.cn-agents{display:flex;flex-wrap:wrap;gap:6px 14px;margin:8px 0 0 26px}
.cn-agents label{display:flex;gap:6px;align-items:center;font-size:13px}
.cn-lv{display:inline-flex;border:1px solid var(--line);border-radius:9px;overflow:hidden;margin:8px 0 0 26px}
.cn-lv button{border:0;background:none;padding:6px 12px;font:inherit;font-size:12.5px;cursor:pointer;color:var(--ink2)}
.cn-lv button[aria-pressed=true]{background:var(--ink);color:var(--bg)}
.cn-note{margin:8px 0 0 26px;font-size:12.5px}
.cn-plan{font-size:13px;line-height:1.6}
.cn-plan ul{margin:6px 0;padding-left:20px}
.cn-cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(330px,1fr));gap:14px;margin-top:8px}
.cn-card{padding:16px;border-radius:14px;display:flex;flex-direction:column;gap:8px}
.cn-card[data-open]{outline:2px solid var(--acc, #4f46e5)}
.cn-card .hd{display:flex;gap:10px;align-items:center}
.cn-card .hd b{font-size:14.5px}
.cn-card .hd .muted{font-size:12px}
.cn-row{display:grid;grid-template-columns:72px 1fr;gap:8px;font-size:13px;line-height:1.5}
.cn-row>span:first-child{color:var(--ink2)}
.cn-ok{color:var(--okt, #15803d)}
.cn-bad{color:var(--badt, #b91c1c)}
.cn-acts{display:flex;gap:8px;flex-wrap:wrap;margin-top:4px}
.cn-rm{border-top:1px solid var(--line);padding-top:8px;font-size:13px}
.cn-rm label{display:flex;gap:6px;align-items:center;padding:2px 0}
.cn-adv{font-size:12.5px}
.cn-have{margin:0 0 10px;padding:10px 12px;border-radius:10px;background:var(--soft, rgba(79,70,229,.08));font-size:13.5px}
.cn-views{margin:2px 0 16px;display:flex;flex-wrap:wrap;gap:6px}
.cn-vt{font-size:15px;margin:0 0 10px}
.cn-scard{align-items:flex-start}
.cn-scard .small{margin:1px 0 3px}
.cn-shd{display:flex;gap:12px;align-items:center;margin:4px 0 12px}
.cn-shd h2{margin:0;font-size:19px}
.cn-tabs{display:flex;gap:4px;border-bottom:1px solid var(--line);margin:0 0 14px;overflow-x:auto}
.cn-tabs a{padding:8px 12px;text-decoration:none;color:var(--ink2);border-bottom:2px solid transparent;white-space:nowrap;font-size:13.5px}
.cn-tabs a.on{color:var(--ink);border-bottom-color:var(--ink);font-weight:600}
.cn-trows{display:flex;flex-direction:column;gap:6px}
.cn-trow{display:flex;gap:12px;align-items:center;justify-content:space-between;font-size:13.5px;border-top:1px solid var(--line);padding-top:6px}
.cn-trow .cn-lv{margin:0}
@media(max-width:760px){.cn-in,.cn-agents,.cn-lv,.cn-note{margin-left:0}.cn-cards{grid-template-columns:1fr}.cn-trow{flex-direction:column;align-items:flex-start}}
`;
  document.head.append(Object.assign(document.createElement('style'), { textContent: css }));

  const ICON = { github: 'github', gitlab: 'git', bitbucket: 'bitbucket', gitea: 'gitea', kubernetes: 'kubernetes', ssh: 'ssh', aws: 'aws', jira: 'jira', linear: 'linear', slack: 'slack', alertmanager: 'alertmanager', prometheus: 'prometheus', other: 'other' };
  const icon = (id, state) => sysIcon(ICON[id] || id, { state: state || 'ok' });
  const HOME = '#connections';
  const LEVEL = { read: 'read', write: 'read + write', custom: 'custom', off: 'off' };
  /** A sign-in in one or two words: "token", "app", "by reference"… */
  const kindWord = (c) => ({ reference: 'by reference', helper: 'a helper', file: 'credentials file', app: 'app', keychain: 'keychain' }[c.how] || (/-app$/.test(c.type) ? 'app' : /token|bot|auth|https/.test(c.type) ? 'token' : /ssh/.test(c.type) ? 'key' : c.type));
  const field = (inp, val, set) => {
    const v = val !== undefined ? val : inp.default !== undefined ? inp.default : '';
    const el = h('input', { type: 'text', value: Array.isArray(v) ? v.join(', ') : String(v), 'data-connect-input': inp.name, placeholder: inp.hint || '' });
    el.addEventListener('input', () => set(inp.type === 'list' ? el.value.split(',').map((x) => x.trim()).filter(Boolean) : el.value));
    set(Array.isArray(v) ? v : inp.type === 'list' ? String(v).split(',').map((x) => x.trim()).filter(Boolean) : v);
    return h('label', {}, inp.label, el, inp.hint ? h('span', { class: 'muted small' }, inp.hint) : null);
  };

  // ---------------------------------------------------------------- the flow
  /** The providers no system card stores a token for (the stored-connection form's): Jenkins, a database, a model, a cloud… */
  const otherProviders = (d, cn) => cn.providers.filter((p) => !d.systems.some((s) => s.canStore && s.provider === p.id));
  /**
   * #connect/other: Something else (owner 2026-12-29: one connect flow). Each system without a card of its own, by what
   * uses it; #connect/other/<provider>[/<name>] is its form (viewConnection), the sign-in stored as a connection.
   */
  async function other(pid, wanted) {
    if (pid) return viewConnection(null, { provider: pid, wanted });
    const [d, cn] = await Promise.all([api('GET', '/api/connect'), api('GET', '/api/connections')]);
    const list = otherProviders(d, cn);
    // short tiles (owner 2026-12-27): three lines of what each is, the whole text on its page and in the tip
    const group = (title, l) => (l.length ? [h('h2', {}, title), h('div', { class: 'conns' }, l.map((p) => h('a', { class: 'card conn', href: `#connect/other/${p.id}`, 'data-provider': p.id, title: p.what }, mono(p.id), h('div', { class: 'body' }, h('div', { class: 'ti' }, p.title), h('div', { class: 'muted clamp3' }, p.what)))))] : null);
    shell([crumbTrail(['Connections', HOME], ['Connect a system', '#connect'], 'Something else'), h('h1', { 'data-connect-other-page': '' }, 'Something else'),
      h('p', { class: 'sub' }, 'Its sign-in is stored as a connection, encrypted; a resource that names it uses it. GitHub, GitLab, Gitea, Jira, Slack and the other systems with a card take their token in ', h('a', { href: '#connect' }, 'Connect a system'), '.'),
      group('Tickets and the model', list.filter((p) => p.usedBy === 'core' && p.group !== 'monitoring')), group('For agents', list.filter((p) => p.usedBy === 'agents')),
      group('Monitoring (read-only, optional)', list.filter((p) => p.group === 'monitoring')),
      group('Stored, not used yet', list.filter((p) => p.usedBy === 'stored'))]);
  }

  async function flow(arg, q) {
    if (arg === 'other' || (arg || '').startsWith('other/')) { const [, pid, wanted] = arg.split('/'); return other(pid, wanted); }
    const qs = new URLSearchParams((q || '').replace(/^\?/, ''));
    const [d, cards, cn] = await Promise.all([api('GET', '/api/connect'), api('GET', '/api/connect/cards').catch(() => ({ cards: [] })), api('GET', '/api/connections').catch((e) => { if (e.message === 'sign in') throw e; return null; })]);
    const back = crumbTrail(['Connections', HOME], 'Connect a system');
    const sys = arg ? d.systems.find((s) => s.id === arg) : null;
    if (!sys) {
      const keep = qs.toString() ? `?${qs}` : '';
      shell([back, h('h1', {}, 'Connect a system'),
        h('p', { class: 'sub' }, 'Pick what to connect. Then its sign-in, and what dop does with it: read its tickets or alerts, give its tools to agents. One save makes it all; what gives more access waits for approval.'),
        h('div', { class: 'cn-grid', 'data-connect-systems': String(d.systems.length) }, d.systems.map((s) => h('a', { class: 'card cn-sys', href: `#connect/${s.id}${keep}`, 'data-connect-system': s.id },
          icon(s.id, s.credentials.length || s.found.length ? 'ok' : 'unset'), h('div', {}, h('b', {}, s.title), h('div', { class: 'muted' }, s.line),
            s.credentials.length ? h('div', { class: 'muted small' }, `${many(s.credentials.length, 'sign-in', 'sign-ins')} here`) : s.found.length ? h('div', { class: 'muted small' }, 'found on this machine') : null)))),
        // every other system (Jenkins, plain Git, a database, a model): its secret stored as a connection, then used by a resource
        h('p', { class: 'muted', 'data-connect-other': '' }, 'Something else, like Jenkins, a database, a cloud or a model provider: ',
          h('a', { href: '#connect/other', 'data-connect-other-link': '' }, 'store its sign-in as a connection →'))]);
      return;
    }
    const edit = qs.get('credential');
    const card = edit ? cards.cards.find((c) => c.credential === edit) : null;
    // a new token, typed here (owner 2026-12-29: the stored-connection form folded into this flow): the provider's fields
    const prov = sys.canStore && sys.provider && cn ? cn.providers.find((p) => p.id === sys.provider) : null;
    const st = {
      signIn: edit ? `cred:${edit}` : prov && qs.get('token') === prov.id ? 'new' : sys.credentials[0] ? `cred:${sys.credentials[0].name}` : sys.found.find((x) => x.credential && !x.cannot) ? `cli:${sys.found.find((x) => x.credential && !x.cannot).id}` : sys.connections[0] ? `conn:${sys.connections[0]}` : sys.noSignIn ? 'none' : '',
      credInputs: {}, newName: '', fresh: { conn: '', cred: '', inputs: {} },
      reads: !!(sys.reads && (card ? card.reads.length : !qs.get('agent'))), readsInputs: {},
      tools: !!(sys.tools && (card ? card.tools.length : true)), level: 'read', toolInputs: {},
      agents: new Set(card ? card.tools.flatMap((t) => t.agents.filter((a) => a.level !== 'off').map((a) => a.name)) : qs.get('agent') ? [qs.get('agent')] : []),
    };
    if (card && card.tools.some((t) => t.agents.some((a) => a.level === 'write'))) st.level = 'write';
    // the plan is asked again on every change, after a short pause; the answer of an older ask is dropped
    let seq = 0;
    let timer;

    // 1 · sign-in
    const signOpts = [];
    const radio = (value, label, note, extra) => {
      const r = h('input', { type: 'radio', name: 'cn-signin', value, checked: st.signIn === value ? '' : null, 'data-connect-signin': value });
      r.addEventListener('change', () => { st.signIn = value; plan(); });
      signOpts.push(h('label', { class: 'cn-opt' }, r, h('div', {}, h('div', {}, label), note ? h('div', { class: 'muted' }, note) : null, extra || null)));
    };
    for (const c of sys.credentials) radio(`cred:${c.name}`, ['Your sign-in ', h('b', {}, c.name)], `${kindWord(c)} · ${c.type} · ${c.state === 'ok' ? 'works' : c.reason}`);
    for (const x of sys.found.filter((f) => !(f.exists && sys.credentials.some((c) => c.name === f.credential)))) radio(`cli:${x.id}`, ['Found on this machine: ', h('b', {}, x.title)], x.cannot ? x.cannot : 'connected by reference: nothing is copied, it is asked for when used');
    if (sys.canStore) {
      // a stored connection a sign-in of this system already uses is that sign-in: it is not offered again as a new one
      for (const c of sys.connections.filter((x) => !sys.credentials.some((cr) => cr.store === x))) {
        const ins = h('div', { class: 'cn-in' }, h('label', {}, 'Name of the credential', (() => { const el = h('input', { type: 'text', placeholder: c, 'data-connect-cred-name': '' }); el.addEventListener('input', () => { st.newName = el.value; plan(); }); return el; })()),
          sys.credentialAsks.map((i) => field(i, undefined, (v) => { st.credInputs[i.name] = v; plan(); })));
        radio(`conn:${c}`, ['The stored connection ', h('b', {}, c)], 'a new Credential that signs in with it', ins);
      }
    }
    const freshFields = [];
    if (prov) {
      const taken = new Set([...(cn.connections || []).map((x) => x.name), ...sys.credentials.map((c) => c.name)]);
      let free = prov.id;
      for (let i = 2; taken.has(free); i++) free = `${prov.id}-${i}`;
      st.fresh.conn = free;
      const conn = h('input', { type: 'text', value: free, spellcheck: 'false', autocomplete: 'off', 'data-connect-token-name': '' });
      conn.addEventListener('input', () => { st.fresh.conn = conn.value.trim(); plan(); });
      const fields = prov.fields.map((f) => {
        const el = h(f.multiline ? 'textarea' : 'input', { type: f.multiline ? null : f.secret ? 'password' : 'text', placeholder: f.placeholder || null, autocomplete: f.secret ? 'new-password' : 'off', spellcheck: 'false', 'data-connect-token-field': f.name });
        freshFields.push([f, el]);
        return h('label', {}, [f.label, f.optional ? ' (optional)' : ''].join(''), el, f.help ? h('span', { class: 'muted small' }, f.help) : null);
      });
      const credName = h('input', { type: 'text', placeholder: free, spellcheck: 'false', autocomplete: 'off', 'data-connect-token-cred': '' });
      credName.addEventListener('input', () => { st.fresh.cred = credName.value.trim(); plan(); });
      const ins = h('div', { class: 'cn-in', 'data-connect-token': prov.id }, h('label', {}, 'Name of the stored connection', conn), fields,
        h('label', {}, 'Name of the credential', credName), sys.credentialAsks.map((i) => field(i, undefined, (v) => { st.fresh.inputs[i.name] = v; plan(); })));
      radio('new', ['A new sign-in: ', h('b', {}, prov.title)], 'typed here, stored encrypted in dop; the secret is never shown again', ins);
    }
    if (sys.noSignIn) radio('none', 'No sign-in', 'servers inside your network that answer without one');
    // what this system has already comes first (owner 2026-12-28): one click uses it, no second sign-in by mistake
    const have = edit ? [] : sys.credentials;
    const existing = have.length ? h('div', { class: 'cn-have', 'data-connect-existing': have.map((c) => c.name).join(',') },
      h('div', {}, `You already have ${have.length === 1 ? `a ${sys.title} sign-in` : `${have.length} ${sys.title} sign-ins`}: `, have.map((c, i) => [i ? ', ' : '', h('b', {}, c.name), ` (${kindWord(c)})`]), `. Use ${have.length === 1 ? 'it' : 'one'}?`),
      h('div', { class: 'row', style: 'gap:8px;margin-top:8px;flex-wrap:wrap' }, have.map((c) => {
        const b = h('button', { type: 'button', class: `btn small${st.signIn === `cred:${c.name}` ? ' pri' : ''}`, 'data-connect-use-existing': c.name }, have.length === 1 ? 'Use it' : `Use ${c.name}`);
        b.addEventListener('click', () => { st.signIn = `cred:${c.name}`; const r = signIn.querySelector(`[data-connect-signin="cred:${CSS.escape(c.name)}"]`); if (r) r.checked = true; for (const x of existing.querySelectorAll('[data-connect-use-existing]')) x.classList.toggle('pri', x === b); plan(); const nx = document.querySelector('[data-connect-step=uses]'); if (nx) nx.scrollIntoView({ block: 'nearest' }); });
        return b;
      }))) : null;
    const signIn = h('section', { class: 'card cn-step', 'data-connect-step': 'signin' }, h('h3', {}, h('span', { class: 'n' }, '1'), 'Sign in'),
      existing,
      signOpts.length ? signOpts : h('p', { class: 'muted', 'data-connect-nosignin': '' }, `No sign-in to ${sys.title} yet.`),
      h('div', { class: 'row small', style: 'margin-top:8px;gap:12px;flex-wrap:wrap' },
        sys.provider && !prov ? h('a', { href: `#connect/other/${sys.provider}`, 'data-connect-add-token': '' }, 'Store a sign-in as a connection →') : null,
        h('a', { href: '#connections/found', 'data-connect-found': '' }, d.helper ? 'Found on this machine →' : 'Sign-ins of this machine: how dop sees them →'),
        sys.id === 'github' ? h('a', { href: '#connect/other/github-app', 'data-connect-github-app': '' }, 'A GitHub App →') : null));

    // 2 · what dop does with it
    const uses = [];
    if (sys.reads) {
      const cb = h('input', { type: 'checkbox', checked: st.reads ? '' : null, 'data-connect-reads': '' });
      const ins = h('div', { class: 'cn-in', hidden: st.reads ? null : '' }, sys.reads.asks.map((i) => field(i, undefined, (v) => { st.readsInputs[i.name] = v; plan(); })));
      cb.addEventListener('change', () => { st.reads = cb.checked; ins.hidden = !cb.checked; plan(); });
      uses.push(h('label', { class: 'cn-opt' }, cb, h('div', { style: 'flex:1' }, h('div', {}, h('b', {}, `Read ${sys.reads.what}`), sys.reads.what === 'tickets' ? ' (tickets and knowledge)' : ''), h('div', { class: 'muted' }, sys.reads.what === 'tickets' ? 'they become tickets in the Inbox; dop only reads' : 'firing alerts in the Inbox; read-only'), ins)));
    }
    let w1;
    if (sys.tools) {
      const cb = h('input', { type: 'checkbox', checked: st.tools ? '' : null, 'data-connect-tools': '' });
      const lv = h('div', { class: 'cn-lv', role: 'group', 'aria-label': 'What the agents may do' });
      w1 = h('p', { class: 'cn-note muted', 'data-connect-w1': '', hidden: st.level === 'write' ? null : '' }, 'Writes still go through approval steps when they run: W1 (merge, apply, a change on a server) waits for a person; W0 runs as your policy says.');
      for (const [k, label] of [['read', 'Read'], ['write', 'Read + write']]) {
        const b = h('button', { type: 'button', 'aria-pressed': String(st.level === k), 'data-connect-level': k }, label);
        b.addEventListener('click', () => { st.level = k; for (const x of lv.children) x.setAttribute('aria-pressed', String(x === b)); w1.hidden = k !== 'write'; plan(); });
        lv.append(b);
      }
      const agents = h('div', { class: 'cn-agents', 'data-connect-agents': '' }, d.agents.filter((a) => a.role !== 'arbiter').map((a) => {
        const x = h('input', { type: 'checkbox', checked: st.agents.has(a.name) ? '' : null, 'data-connect-agent': a.name });
        x.addEventListener('change', () => { if (x.checked) st.agents.add(a.name); else st.agents.delete(a.name); plan(); });
        return h('label', {}, x, a.title || a.name);
      }));
      const ins = h('div', { class: 'cn-in' }, sys.tools.asks.map((i) => field(i, undefined, (v) => { st.toolInputs[i.name] = v; plan(); })));
      const more = h('div', { hidden: st.tools ? null : '' }, lv, w1, h('div', { class: 'cn-note muted' }, 'For these agents:'), agents, ins);
      cb.addEventListener('change', () => { st.tools = cb.checked; more.hidden = !cb.checked; plan(); });
      uses.push(h('label', { class: 'cn-opt' }, cb, h('div', { style: 'flex:1' }, h('div', {}, h('b', {}, 'Tools for agents')), h('div', { class: 'muted' }, `${sys.title}: ${sys.line}`), more)));
    }
    const what = h('section', { class: 'card cn-step', 'data-connect-step': 'uses' }, h('h3', {}, h('span', { class: 'n' }, '2'), 'What dop does with it'), uses);

    // 3 · one save
    const planEl = h('div', { class: 'cn-plan', 'data-connect-plan': '' }, h('span', { class: 'muted' }, 'pick a sign-in'));
    const save = h('button', { class: 'btn pri', 'data-connect-save': '', disabled: '' }, edit ? 'Save' : 'Connect');
    const out = h('div', { 'data-connect-out': '' });
    const body = () => {
      const [k, ...v] = st.signIn.split(':');
      const val = v.join(':');
      return {
        system: sys.id,
        ...(k === 'cred' ? { credential: val } : k === 'cli' ? { cli: val } : k === 'conn' ? { newCredential: { connection: val, ...(st.newName ? { name: st.newName } : {}), inputs: st.credInputs } }
          : k === 'new' ? { newCredential: { connection: st.fresh.conn, ...(st.fresh.cred ? { name: st.fresh.cred } : {}), inputs: st.fresh.inputs } } : {}),
        reads: st.reads && sys.reads ? { inputs: st.readsInputs } : null,
        tools: st.tools && sys.tools ? { level: st.level, agents: [...st.agents], inputs: st.toolInputs, ...(card ? { only: true } : {}) } : null,
      };
    };
    function plan() {
      clearTimeout(timer);
      timer = setTimeout(async () => {
        const n = ++seq;
        if (!st.signIn) { planEl.replaceChildren(h('span', { class: 'muted' }, 'pick a sign-in')); save.disabled = true; return; }
        try {
          const r = await api('POST', '/api/connect', { ...body(), dry: true });
          if (n !== seq) return;
          const live = r.parts.filter((p) => !p.unchanged);
          // replaceChildren writes a null as the text "null": only the parts there are
          planEl.replaceChildren(...[
            live.length ? h('div', {}, h('b', {}, 'One save makes:'), h('ul', {}, live.map((p) => h('li', { 'data-connect-part': `${p.kind}/${p.name}` }, `${p.isNew ? 'new ' : ''}${p.kind} ${p.name}: ${p.what}`, p.tier === 'W1' ? h('span', { class: 'pill you', style: 'margin-left:6px' }, 'needs approval') : null))))
              : h('div', { 'data-connect-nothing': '' }, 'Nothing to change: it is connected like this already.'),
            live.length ? h('div', { class: 'muted', 'data-connect-approval': r.approval ? 'one' : 'none' }, r.approval ? 'It gives more access: the whole of it is ONE proposal; nothing is in force until a person approves it.' : 'In force at once: nothing here needs approval.') : null].filter(Boolean));
          save.disabled = !live.length;
        } catch (e) {
          if (n !== seq) return;
          if (e.message === 'sign in') throw e;
          planEl.replaceChildren(h('span', { class: 'cn-bad', 'data-connect-problem': '' }, e.message));
          save.disabled = true;
        }
      }, 150);
    }
    save.addEventListener('click', async () => {
      save.disabled = true;
      try {
        if (st.signIn === 'new') {
          // the token first, as a stored connection (its own checks); the bundle then signs in with it
          const c = await api('POST', '/api/connections/save', { name: st.fresh.conn, provider: prov.id, fields: Object.fromEntries(freshFields.filter(([, e]) => e.value.trim()).map(([f, e]) => [f.name, e.value])) });
          for (const [f, e] of freshFields) if (f.secret) e.value = '';
          st.fresh.conn = c.name;
          // stored: if the rest fails, the page comes back with it as a stored connection to use, not typed again
          st.signIn = `conn:${c.name}`;
          st.newName = st.fresh.cred; st.credInputs = st.fresh.inputs;
        }
        const r = await api('POST', '/api/connect', body());
        const cred = r.credential || (r.items && r.items[0] && r.items[0].name);
        out.replaceChildren(r.status === 'proposed'
          ? h('div', { class: 'card cn-step', 'data-connect-done': 'proposed' }, h('b', {}, `Proposed: #${r.id}`), ' — waits for approval. Nothing is in force until it is approved. ', h('a', { href: '#inbox/config', 'data-connect-inbox': '' }, 'Open in Inbox →'))
          : h('div', { class: 'card cn-step', 'data-connect-done': r.status }, h('b', {}, r.status === 'unchanged' ? 'Nothing changed.' : 'Connected, in force now.'), ' ', cred ? h('a', { href: `${HOME}/${sys.id}?credential=${encodeURIComponent(cred)}`, 'data-connect-card': cred }, `${sys.title} in Connections →`) : null));
        toast(r.status === 'proposed' ? `${sys.title}: proposed (#${r.id}), waits for approval` : `${sys.title}: connected`);
        if (window.dopAgents) window.dopAgents.reset();
      } catch (e) {
        failed(e); save.disabled = false;
        // the token is stored already: drawn again, it is the stored connection to use (never typed twice)
        if (st.signIn.startsWith('conn:') && freshFields.length && st.fresh.conn === st.signIn.slice(5)) {
          qs.delete('token');
          const to = `#connect/${sys.id}${qs.toString() ? `?${qs}` : ''}`;
          if (location.hash === to) refresh(); else location.replace(to);
        }
      }
    });
    shell([back, h('h1', { 'data-connect-title': sys.id }, icon(sys.id), ' ', edit ? `${sys.title}: ${edit}` : `Connect ${sys.title}`),
      h('p', { class: 'sub' }, sys.line, ' · ', h('a', { href: `#connect${qs.get('agent') ? `?agent=${encodeURIComponent(qs.get('agent'))}` : ''}` }, 'another system')),
      signIn, uses.length ? what : null,
      h('section', { class: 'card cn-step', 'data-connect-step': 'save' }, h('h3', {}, h('span', { class: 'n' }, uses.length ? '3' : '2'), 'One save'), planEl, h('div', { class: 'row', style: 'margin-top:10px' }, save)), out]);
    plan();
  }

  // ---------------------------------------------------------------- Connections: one card per system, its page in tabs
  const stateWord = (st) => (st === 'ok' ? 'works' : st === 'failing' ? 'failing' : st === 'unset' ? 'not set up' : st === 'warning' ? 'needs a look' : 'not checked yet');
  const stateCls = (st) => (st === 'ok' ? 'cn-ok' : st === 'failing' ? 'cn-bad' : '');
  /** A system's state in words: connected without a sign-in when its parts need none (a push receiver, tools without a credential). */
  const groupWord = (g) => (g.noSignIn && g.state === 'ok' ? 'connected, no sign-in needed' : g.noSignIn && g.state === 'warning' ? 'connected, nothing received lately' : stateWord(g.state));
  const ring = (st) => (st === 'ok' ? 'ok' : st === 'failing' ? 'failing' : st === 'unset' ? 'unset' : 'unknown');
  /** The address an Alertmanager posts its webhook to (as Settings → Tokens → Webhooks shows it). */
  const hookUrl = (path) => new URL(path, `${location.origin}${typeof BASE === 'string' ? BASE : ''}/`).toString();
  /** A receiver's last push, or what to check when none came. */
  const pushWord = (rv) => (rv.pushedAt === null ? `nothing received yet: point the Alertmanager's webhook at ${hookUrl(rv.path)}`
    : rv.stale ? `nothing received for ${rv.staleAfter} or more (last alert ${ago(rv.pushedAt)}): check the Alertmanager's webhook to ${hookUrl(rv.path)}` : `last alert received ${ago(rv.pushedAt)}`);
  /** Where a name that is no system's card is: a model's sign-in on Models, one nothing uses in All sign-ins. */
  const elsewhere = (r, id) => (r.models || []).some((x) => x.name === id || x.connection === id) ? '#settings/ai/models'
    : (r.unused || []).some((x) => x.name === id) ? '#connections/sign-ins/unused' : null;
  const HOW = { reference: 'by reference', helper: 'a helper', file: 'credentials file', app: 'an app', stored: 'stored token', keychain: 'keychain', cluster: 'service account', other: '' };
  const TABS = [['sign-in', 'Sign-in'], ['reads', 'Reads'], ['tools', 'Tools'], ['checks', 'Checks'], ['advanced', 'Advanced']];
  const until = (ms) => { const d = Math.round((ms - Date.now()) / 86_400_000); return d < 0 ? 'expired' : d === 0 ? 'expires today' : `expires in ${d} ${d === 1 ? 'day' : 'days'}`; };
  /** The system a ?credential= names: its page (old #settings/ai/connections/<credential> links land here). */
  const groupOf = (list, cred) => list.find((g) => g.signIns.some((c) => c.credential === cred));

  /** #connections: every system, one card each, its state and what goes through it. */
  async function systems(q) {
    const qs = new URLSearchParams((q || '').replace(/^\?/, ''));
    const r = await api('GET', '/api/connect/systems');
    const want = qs.get('credential');
    if (want) {
      const g = groupOf(r.systems, want);
      if (g) { location.replace(`#connections/${encodeURIComponent(g.id)}?credential=${encodeURIComponent(want)}`); return; }
      const to = elsewhere(r, want);
      if (to) { location.replace(to); return; }
    }
    const line = (g) => {
      const agents = new Set(g.tools.flatMap((t) => t.agents.filter((a) => a.level !== 'off').map((a) => a.name)));
      const what = [...new Set(g.reads.map((x) => x.what))];
      return [
        g.noSignIn ? (g.id === 'tools' ? null : 'no sign-in needed') : g.signIns.length ? many(g.signIns.filter((c) => c.credential).length || g.signIns.length, 'sign-in', 'sign-ins') : g.stored.length ? many(g.stored.length, 'stored connection') : 'no sign-in yet',
        what.length ? `reads ${what.join(' and ')}` : null,
        g.tools.length ? (agents.size ? `tools for ${many(agents.size, 'agent')}` : `${many(g.tools.length, 'tool server')}, no agent has them`) : null,
        g.found ? `${g.found} found on this machine` : null,
      ].filter(Boolean).join(' · ');
    };
    const cards = r.systems.map((g) => h('a', { class: 'card cn-sys cn-scard', href: `#connections/${encodeURIComponent(g.id)}`, 'data-cn-card': g.id, 'data-state': g.state },
      icon(ICON[g.id] ? g.id : 'other', ring(g.state)),
      h('div', {}, h('b', {}, g.title), h('div', { class: `small ${stateCls(g.state)}`, 'data-cn-state': g.state }, groupWord(g)), h('div', { class: 'muted', 'data-cn-line': '' }, line(g)),
        g.warning ? h('div', { class: 'muted small', 'data-cn-warning': '' }, g.warning) : null)));
    // not systems: the sign-ins only models use (Models), and the ones nothing uses (All sign-ins)
    const models = r.models || [];
    const unused = r.unused || [];
    const aside = models.length || unused.length ? h('p', { class: 'small muted', 'data-cn-aside': '' },
      models.length ? ['Model sign-ins (', models.map((x) => x.name).join(', '), ') are on ', h('a', { href: '#settings/ai/models', 'data-cn-models-link': String(models.length) }, 'Settings → AI → Models'), '. '] : null,
      unused.length ? [h('a', { href: '#connections/sign-ins/unused', 'data-cn-unused-link': String(unused.length) }, `${many(unused.length, 'unused sign-in')} →`)] : null) : null;
    shell([...cnHead('systems'),
      r.systems.length ? h('div', { class: 'cn-grid', 'data-cn-systems': String(r.systems.length) }, cards)
        : h('div', { class: 'zero', 'data-cn-none': '' }, h('h3', {}, 'Nothing connected yet'), h('p', {}, 'GitHub, Gitea, a cluster, servers over SSH, Jira, Slack…: one form, one save. ', h('a', { href: '#connect' }, 'Connect a system →'))),
      aside]);
  }

  /** The removal of a sign-in: what to remove, ticked; agents lose its tools first; a credential still used is kept. */
  function removePanel(c, key) {
    const rm = h('div', { class: 'cn-rm', hidden: '', 'data-connection-remove-panel': '' });
    const parts = [
      ...c.tools.map((t) => ({ kind: 'ToolServer', name: t.server, label: `ToolServer ${t.server}${t.agents.length ? ` (and its grants to ${t.agents.map((a) => a.name).join(', ')})` : ''}` })),
      ...c.reads.map((r) => ({ kind: r.kind, name: r.name, label: `${r.kind} ${r.name} (reads ${r.what})` })),
      ...(c.credential ? [{ kind: 'Credential', name: c.credential, label: `Credential ${c.credential}${c.elsewhere.length ? `: kept while ${c.elsewhere.join(', ')} ${c.elsewhere.length === 1 ? 'uses' : 'use'} it` : ''}` }] : []),
    ];
    const boxes = parts.map((p) => { const x = h('input', { type: 'checkbox', checked: '', 'data-remove-part': `${p.kind}/${p.name}` }); return { p, x, el: h('label', {}, x, p.label) }; });
    const go = h('button', { class: 'btn small bad', 'data-remove-go': '' }, 'Remove what is ticked');
    go.addEventListener('click', () => act(go, async () => {
      const picked = boxes.filter((b) => b.x.checked).map((b) => ({ kind: b.p.kind, name: b.p.name }));
      if (!picked.length) throw new Error('tick what to remove');
      const r = await api('POST', '/api/connect/remove', { credential: c.credential, ...(c.credential ? {} : { server: (c.tools[0] || {}).server }), parts: picked.length === boxes.length ? 'all' : picked });
      if (r.keep) toast(r.keep);
    }, 'removed'));
    rm.append(h('div', { class: 'muted small' }, 'What to remove? Agents lose these tools first; a credential something else still uses is kept.'), ...boxes.map((b) => b.el), h('div', { class: 'row', style: 'margin-top:6px' }, go));
    const btn = h('button', { class: 'btn small', 'data-connection-remove': key }, 'Remove…');
    btn.addEventListener('click', () => { rm.hidden = !rm.hidden; });
    return [btn, rm];
  }
  const testConn = (name, key) => {
    const out = h('span', { class: 'muted small', 'data-connection-test-out': '' });
    const b = h('button', { class: 'btn small', 'data-connection-test': key }, 'Test');
    b.addEventListener('click', async () => { b.disabled = true; out.textContent = 'testing…'; try { const x = await api('POST', '/api/connections/test', { name }); out.textContent = x.ok ? `works: ${x.note}` : `fails: ${x.note}`; } catch (e) { out.textContent = e.message; } finally { b.disabled = false; } });
    return [b, out];
  };
  /** How a sign-in is rotated: where its value lives. */
  const rotateOf = (c) => {
    const key = c.credential;
    if (c.signIn.connection) return h('a', { class: 'btn small', href: `#connection/${encodeURIComponent(c.signIn.connection)}`, 'data-cn-rotate': key, title: 'Enter the new token: the stored value is replaced, nothing else changes' }, 'Rotate');
    const words = { reference: 'rotates where it lives: sign in again with your CLI (gh auth refresh, glab auth login); dop asks it at use time', helper: 'rotates where it lives: your machine\'s helper is asked at use time', file: 'rotate it in your credentials file: dop connect --export <file> --update, then unlock it again', keychain: 'replace the keychain item; dop reads it at use time', app: 'an app mints short tokens itself: rotate its private key in the app\'s settings' }[c.signIn.how];
    return words ? h('span', { class: 'muted small', 'data-cn-rotate': key }, words) : null;
  };

  function signInTab(g, sys, probes, open) {
    const rows = g.signIns.map((c) => {
      const key = c.credential || `${c.system}:${(c.tools[0] || {}).server || ''}`;
      const p = c.credential ? probes.find((x) => x.credential === c.credential) : null;
      const [rmBtn, rm] = removePanel(c, key);
      return h('section', { class: 'card cn-card', 'data-cn-signin': key, 'data-connection': key, ...(open && open === c.credential ? { 'data-open': '' } : {}), id: `cn-${key}` },
        h('div', { class: 'hd' }, h('div', {}, h('b', {}, c.credential || c.title), h('div', { class: 'muted' }, [HOW[c.signIn.how], c.signIn.from].filter(Boolean).join(': ') || c.signIn.reason))),
        h('div', { class: 'cn-row' }, h('span', {}, 'State'), h('span', { 'data-connection-signin': c.signIn.state, class: stateCls(c.signIn.state) }, stateWord(c.signIn.state), c.signIn.state !== 'ok' && c.signIn.reason !== stateWord(c.signIn.state) ? h('span', { class: 'muted' }, ` · ${c.signIn.reason}`) : null)),
        c.type ? h('div', { class: 'cn-row' }, h('span', {}, 'Type'), h('span', { 'data-cn-type': c.type }, c.type, HOW[c.signIn.how] ? h('span', { class: 'muted' }, ` · ${HOW[c.signIn.how]}`) : null)) : null,
        p && p.expiresAt ? h('div', { class: 'cn-row' }, h('span', {}, 'Expiry'), h('span', { 'data-cn-expiry': String(p.expiresAt) }, until(p.expiresAt))) : null,
        p ? h('div', { class: 'cn-row' }, h('span', {}, 'Checked'), h('span', { class: 'muted' }, `${p.ok ? 'ok' : p.cause || 'failed'} · ${ago(p.at)}`)) : null,
        c.credential && !c.signIn.connection && rotateOf(c) ? h('div', { class: 'cn-row' }, h('span', {}, 'Rotate'), rotateOf(c)) : null,
        h('div', { class: 'cn-acts' },
          c.signIn.connection ? testConn(c.signIn.connection, key) : c.credential ? h('a', { class: 'btn small', href: `#connections/${encodeURIComponent(g.id)}/checks`, 'data-connection-test': key }, 'Test') : null,
          c.credential && c.signIn.connection ? rotateOf(c) : null,
          sys && c.credential ? h('a', { class: 'btn small pri', href: `#connect/${sys.id}?credential=${encodeURIComponent(c.credential)}`, 'data-connection-edit': key }, 'Edit') : null,
          c.credential || c.tools.length ? rmBtn : null),
        rm);
    });
    const stored = g.stored.map((x) => h('div', { class: 'cn-opt', 'data-cn-stored': x.name }, h('div', { style: 'flex:1' }, h('div', {}, 'Stored connection ', h('b', {}, x.name)), h('div', { class: 'muted' }, (x.usedBy || []).length ? `used by ${x.usedBy.join(', ')}; no credential signs in with it` : 'no credential signs in with it yet')),
      h('div', { class: 'cn-acts' }, sys ? h('a', { class: 'btn small pri', href: `#connect/${sys.id}`, 'data-cn-use-stored': x.name }, 'Use it') : null, h('a', { class: 'btn small', href: `#connection/${encodeURIComponent(x.name)}` }, 'Open'))));
    const receives = g.reads.some((x) => x.receive);
    const none = g.noSignIn
      ? h('p', { 'data-cn-nosignin': 'needed' }, h('b', { class: 'cn-ok' }, 'No sign-in needed. '), receives ? `${g.title} pushes to dop's webhook: nothing to sign in to. Its address and the last alert are on `
        : `dop uses ${g.title} without a sign-in: its tools reach it inside your network. They are on `, h('a', { href: `#connections/${encodeURIComponent(g.id)}/${receives ? 'reads' : 'tools'}` }, receives ? 'Reads' : 'Tools'), '.')
      : h('p', { class: 'muted', 'data-cn-nosignin': '' }, `No sign-in to ${g.title} yet.`);
    return [rows.length ? h('div', { class: 'cn-cards', 'data-connection-cards': String(rows.length) }, rows) : none,
      stored.length ? h('div', { class: 'card cn-step', 'data-cn-stored-list': String(stored.length) }, h('h3', {}, 'Stored, no credential yet'), stored) : null,
      g.found ? h('p', { class: 'small', 'data-cn-found': String(g.found) }, `${many(g.found, 'sign-in')} of ${g.title} found on this machine: `, h('a', { href: '#connections/found' }, 'Found on this machine →')) : null,
      sys ? h('p', { class: 'small' }, h('a', { href: `#connect/${sys.id}`, 'data-cn-another': '' }, `Another ${g.title} sign-in →`)) : null];
  }

  function readsTab(g, sys) {
    const rows = g.reads.map((x) => h('div', { class: 'cn-opt', 'data-cn-read': `${x.kind}/${x.name}`, 'data-on': String(x.on), ...(x.state ? { 'data-read-state': x.state } : {}) },
      h('div', { style: 'flex:1' }, h('div', {}, h('span', { class: 'kd' }, x.kind), ' ', h('b', {}, x.name), x.on ? null : h('span', { class: 'pill', style: 'margin-left:6px' }, 'off'),
        x.on && x.state === 'failing' ? h('span', { class: 'pill bad', style: 'margin-left:6px' }, 'failing') : null),
        h('div', { class: 'muted' }, `${x.receive ? `receives ${x.what}: the Alertmanager pushes them, no sign-in needed` : `reads ${x.what}`}${x.credential ? ` · signs in with ${x.credential}` : ''}`),
        x.receive ? h('div', { class: 'small', 'data-cn-receiver': x.name }, 'Webhook to set in the Alertmanager: ', h('code', { 'data-cn-hook': '' }, hookUrl(x.receive.path)), ' · ', h('a', { href: '#settings/access/tokens/webhooks' }, 'its token')) : null,
        x.receive && x.on ? h('div', { class: `small ${x.receive.stale ? '' : 'cn-ok'}`, 'data-cn-push': x.receive.stale ? 'stale' : 'ok' }, pushWord(x.receive)) : null,
        !x.receive && x.on && x.reason && x.state !== 'ok' ? h('div', { class: 'muted small' }, x.reason) : null),
      h('a', { class: 'btn small', href: `#config/${x.kind}/${encodeURIComponent(x.name)}` }, 'Open')));
    return [rows.length ? h('div', { 'data-cn-reads': String(rows.length) }, rows) : h('p', { class: 'muted', 'data-cn-reads': '0' }, `dop reads nothing from ${g.title} yet.`),
      h('p', { class: 'small' }, sys && sys.reads ? [h('a', { href: `#connect/${sys.id}`, 'data-cn-read-add': '' }, `Read its ${sys.reads.what} →`), ' · '] : null, h('a', { href: '#connections/reads' }, 'Everything dop reads →'))];
  }

  function toolsTab(g, sys, agents) {
    const rows = g.tools.map((t) => {
      const lv = new Map(t.agents.map((a) => [a.name, a.level]));
      const sw = (a) => {
        const cur = lv.get(a.name) || 'off';
        const grp = h('div', { class: 'cn-lv', role: 'group', 'aria-label': `${t.server} for ${a.title || a.name}`, 'data-cn-agent-switch': a.name });
        for (const [k, label] of [['off', 'Off'], ['read', 'Read'], ['write', 'Read + write']]) {
          const b = h('button', { type: 'button', 'aria-pressed': String(cur === k), 'data-cn-level': k }, label);
          b.addEventListener('click', async () => {
            if (cur === k) return;
            for (const x of grp.children) x.disabled = true;
            try {
              const r = await api('POST', `/api/agents/${encodeURIComponent(a.name)}/tools`, { server: t.server, level: k });
              toast(r.status === 'proposed' ? `Proposal #${r.id} waits for approval` : k === 'off' ? `${t.server}: off for ${a.name}, at once` : `${t.server} for ${a.name}: in force`);
              if (window.dopAgents) window.dopAgents.reset();
              refresh();
            } catch (e) { failed(e); for (const x of grp.children) x.disabled = false; }
          });
          grp.append(b);
        }
        return h('div', { class: 'cn-trow', 'data-cn-tool-agent': `${t.server}/${a.name}`, 'data-level': cur }, h('span', {}, h('a', { href: `#settings/ai/agents/${encodeURIComponent(a.name)}` }, a.title || a.name), cur === 'custom' ? h('span', { class: 'muted small' }, ' · custom tools') : null), grp);
      };
      return h('section', { class: 'card cn-step', 'data-cn-tool': t.server },
        h('h3', {}, t.title, h('span', { class: 'muted small' }, ` ${t.server}${t.credential ? ` · signs in with ${t.credential}` : ''}`)),
        h('div', { class: 'cn-trows' }, agents.filter((a) => a.role !== 'arbiter').map(sw)),
        h('p', { class: 'muted small', style: 'margin:8px 0 0' }, 'Read gives its read-only tools; Read + write adds the ones that change things, which still wait for approval when they run. Taking away is at once; giving more waits for approval.'));
    });
    return [rows.length ? h('div', { 'data-cn-tools': String(rows.length) }, rows) : h('p', { class: 'muted', 'data-cn-tools': '0' }, `No tools of ${g.title} for agents yet.`),
      sys && sys.tools ? h('p', { class: 'small' }, h('a', { href: `#connect/${sys.id}`, 'data-cn-tools-add': '' }, `Give its tools to agents →`)) : null];
  }

  async function checksTab(g) {
    const names = g.signIns.map((c) => c.credential).filter(Boolean);
    const r = names.length ? await api('GET', `/api/connect/checks?credential=${encodeURIComponent(names.join(','))}`).catch((e) => { if (e.message === 'sign in') throw e; return { checks: {} }; }) : { checks: {} };
    const blocks = g.signIns.map((c) => {
      const key = c.credential || c.title;
      const hist = (c.credential && r.checks[c.credential]) || [];
      return h('section', { class: 'card cn-step', 'data-cn-check': key },
        h('h3', {}, key, h('span', { class: `small ${stateCls(c.signIn.state)}` }, ` ${stateWord(c.signIn.state)}`)),
        h('div', { class: 'cn-acts' }, c.signIn.connection ? testConn(c.signIn.connection, key) : h('span', { class: 'muted small' }, 'checked by itself every 30 minutes')),
        hist.length ? h('table', { class: 't', 'data-cn-history': String(hist.length) }, h('thead', {}, h('tr', {}, ['When', 'Result', 'Checked', 'Detail'].map((x) => h('th', {}, x)))),
          h('tbody', {}, hist.map((p) => h('tr', { 'data-cn-check-row': p.ok ? 'ok' : 'failing' }, h('td', { class: 'muted' }, ago(p.at)), h('td', {}, h('span', { class: `pill ${p.ok ? 'ok' : 'bad'}` }, p.ok ? 'ok' : p.cause || 'failed')), h('td', { class: 'muted' }, p.checked), h('td', {}, p.ok ? p.note || '' : `${p.error || ''}${p.fix ? ` — ${p.fix}` : ''}`)))))
          : h('p', { class: 'muted small', 'data-cn-history': '0' }, c.credential ? 'No check yet: the first runs within 30 minutes.' : c.signIn.reason));
    });
    return [blocks.length ? blocks : h('p', { class: 'muted' }, 'Nothing to check: no sign-in yet.'), h('p', { class: 'small' }, h('a', { href: '#connections/sign-ins/checks' }, 'Every credential check in one table →'))];
  }

  function advancedTab(g, sys) {
    const raw = [...g.signIns.filter((c) => c.credential).map((c) => ['Credential', c.credential]), ...g.tools.map((t) => ['ToolServer', t.server]), ...g.reads.map((x) => [x.kind, x.name])];
    const conns = [...new Set([...g.signIns.map((c) => c.signIn.connection).filter(Boolean), ...g.stored.map((x) => x.name)])];
    return [h('p', { class: 'sub' }, 'Each part in its own editor, as YAML or a form. A change here is the same save as anywhere: what gives more access waits for approval.'),
      h('div', { class: 'cn-adv', 'data-connection-advanced': '' }, raw.length || conns.length ? h('ul', {}, raw.map(([k, n]) => h('li', {}, h('a', { href: `#config/${k}/${encodeURIComponent(n)}`, 'data-connection-raw': `${k}/${n}` }, `${k} ${n}`))),
        conns.map((n) => h('li', {}, h('a', { href: `#connection/${encodeURIComponent(n)}`, 'data-connection-raw': `connection/${n}` }, `Stored connection ${n}`)))) : h('p', { class: 'muted' }, 'No part yet.')),
      sys ? h('p', { class: 'small' }, 'Or all of it in one form: ', h('a', { href: `#connect/${sys.id}` }, 'Connect a system →')) : null];
  }

  /** #connections/<system>[/<tab>]: the system's page, in tabs. */
  async function system(id, tab, q) {
    const qs = new URLSearchParams((q || '').replace(/^\?/, ''));
    const [r, d, probes] = await Promise.all([api('GET', '/api/connect/systems'), api('GET', '/api/connect'), api('GET', '/api/credentials').catch((e) => { if (e.message === 'sign in') throw e; return []; })]);
    const sys = d.systems.find((s) => s.id === id) || null;
    const found = r.systems.find((x) => x.id === id);
    // a model's sign-in (#connections/claude) is on Models; one nothing uses in All sign-ins
    const to = found ? null : elsewhere(r, id);
    if (to) { location.replace(to); return; }
    const g = found || (sys ? { id, title: sys.title, line: sys.line, known: true, state: 'unset', noSignIn: false, signIns: [], stored: [], reads: [], tools: [], found: 0 } : null);
    if (!g) { location.replace('#connections'); return; }
    // nothing to sign in to: the page opens where its parts are
    const cur = TABS.some(([k]) => k === tab) ? tab : g.noSignIn ? (g.reads.length ? 'reads' : 'tools') : 'sign-in';
    const n = { reads: g.reads.length, tools: g.tools.length, 'sign-in': g.signIns.filter((c) => c.credential).length + g.stored.length };
    const tabs = h('div', { class: 'tabs cn-tabs', role: 'tablist', 'aria-label': `${g.title}: parts`, 'data-cn-tabs': '' }, TABS.map(([k, label]) => h('a', { href: `#connections/${encodeURIComponent(id)}${k === 'sign-in' && !g.noSignIn ? '' : `/${k}`}`, role: 'tab', class: cur === k ? 'on' : '', 'aria-selected': String(cur === k), 'data-cn-tab': k }, label, n[k] ? h('span', { class: 'muted' }, ` ${n[k]}`) : null)));
    const body = cur === 'reads' ? readsTab(g, sys) : cur === 'tools' ? toolsTab(g, sys, d.agents) : cur === 'checks' ? await checksTab(g) : cur === 'advanced' ? advancedTab(g, sys) : signInTab(g, sys, probes || [], qs.get('credential'));
    shell([...cnHead(null), crumbTrail(['Connections', '#connections'], g.title),
      h('div', { class: 'cn-shd', 'data-cn-system': id, 'data-state': g.state }, icon(ICON[id] ? id : 'other', ring(g.state)),
        h('div', {}, h('h2', {}, g.title), h('div', { class: 'muted' }, h('span', { class: stateCls(g.state), 'data-cn-state': g.state }, groupWord(g)), g.line ? ` · ${g.line}` : ''),
          g.warning ? h('div', { class: 'small', 'data-cn-warning': '' }, g.warning.replace(/\/(api\/sources\/[a-z0-9-]+\/alertmanager)/, (_, p) => hookUrl(p))) : null)),
      tabs, h('div', { class: 'cn-tab', 'data-cn-panel': cur }, body)]);
    const open = qs.get('credential');
    if (open && cur === 'sign-in') { const el = document.getElementById(`cn-${open}`); if (el) el.scrollIntoView({ block: 'center' }); }
  }
  /** The old Settings → AI → Connections: every system now (a credential's card is on its system's page). */
  async function cards(rest) { location.replace(rest ? `#connections?credential=${encodeURIComponent(rest)}` : '#connections'); }

  window.dopConnect = { flow, cards, systems, system };
})();
