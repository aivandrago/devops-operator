// dop · Knowledge review as one list (owner 2026-12-29, "D · E · F"; core knowledge-desk.ts).
// D: Knowledge → To review: the auto mode with its threshold and estimate, the week's chart, the waiting items by
//    where they came from (one group per task, then the learn step, proposed facts, duplicates, vacuum, second
//    opinion), each one line with dop's answer preselected; Accept all recommended; what dop accepted by itself, folded.
// E: Inbox → Needs you: a task's knowledge items on that task's card; a task with only knowledge is one row; what has
//    no task is one dashed row to To review.
// F: the task page's Knowledge tab: what the task taught dop, what dop accepted from it, the facts it used, where it lands.
// One decision is decided once: every answer goes through /api/knowledge/quick/answer (or accept-all), so it is gone
// everywhere. Only a person signed in here answers: the server refuses API and MCP tokens.
// Uses the page's helpers (h, api, toast, refresh, many, ago, shell, knowledgeTabs, reviewModes, rvHref, nrow, failed).
(() => {
  'use strict';
  const css = `
.kd-head{display:flex;align-items:flex-end;justify-content:space-between;gap:14px;flex-wrap:wrap;margin:0 0 14px}
.kd-head h2{margin:0;font-size:22px;display:flex;align-items:center;gap:10px}
.kd-n{display:inline-block;min-width:28px;text-align:center;border-radius:999px;padding:1px 10px;font-size:15px;background:var(--youbg);color:var(--yout);font-weight:700}
.kd-auto{display:flex;align-items:center;gap:10px;flex-wrap:wrap;background:var(--panel);border:1px solid var(--cardline);border-radius:12px;padding:7px 10px 7px 14px;font-size:14px}
.kd-auto .muted{font-size:13px}
.kd-sw{width:46px;height:26px;border-radius:999px;border:1px solid var(--line);background:var(--sunk);position:relative;cursor:pointer;flex:none;padding:0}
.kd-sw::after{content:"";position:absolute;top:3px;left:3px;width:18px;height:18px;border-radius:50%;background:var(--mute);transition:left .15s}
.kd-sw[aria-checked=true]{background:var(--pri);border-color:var(--pri)}
.kd-sw[aria-checked=true]::after{left:23px;background:var(--prit)}
.kd-sw:focus-visible{outline:2px solid var(--focus);outline-offset:2px}
.kd-min{font:inherit;font-weight:600;padding:5px 8px;border-radius:8px;border:1px solid var(--line);background:var(--panel);color:var(--ink)}
.kd-week{display:flex;gap:26px;align-items:flex-end;background:var(--panel);border:1px solid var(--cardline);border-radius:14px;padding:14px 20px;margin:0 0 14px}
.kd-leg{display:flex;flex-direction:column;gap:5px;min-width:200px;font-size:13px}
.kd-leg b{font-size:15px}
.kd-sq{display:inline-block;width:11px;height:11px;border-radius:3px;margin-right:7px;vertical-align:-1px}
.kd-c-auto{background:color-mix(in srgb,var(--pri) 30%,var(--panel))}
.kd-c-person{background:var(--pri)}
.kd-c-wait{background:repeating-linear-gradient(135deg,var(--you) 0 3px,color-mix(in srgb,var(--you) 55%,var(--panel)) 3px 6px)}
.kd-bars{flex:1;min-width:0;display:flex;flex-direction:column;gap:5px}
.kd-plot{display:flex;align-items:flex-end;gap:14px;height:104px;border-bottom:1px solid var(--line)}
.kd-day{flex:1;display:flex;flex-direction:column-reverse;height:100%;min-width:0}
.kd-day i{display:block;width:100%}
.kd-day i:last-child{border-radius:4px 4px 0 0}
.kd-days{display:flex;gap:14px;font-size:12px;color:var(--mute)}.kd-days span{flex:1;text-align:center;font-variant-numeric:tabular-nums}
.kd-bar{display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;margin:0 0 10px;font-size:14px;color:var(--mute)}
.kd-g{background:var(--panel);border:1px solid var(--cardline);border-radius:14px;padding:12px 18px;margin:0 0 10px}
.kd-gh{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.kd-gt{flex:1;min-width:200px;display:flex;flex-direction:column;gap:1px}
.kd-gt b{font-size:15.5px;overflow-wrap:anywhere}
.kd-gt span{font-size:13px;color:var(--mute)}
.kd-list{display:flex;flex-direction:column;border-top:1px solid var(--line2);margin-top:10px;padding-top:4px}
.kd-i{display:grid;grid-template-columns:118px minmax(0,1fr) auto;gap:4px 12px;align-items:center;padding:6px 4px;border-radius:8px;font-size:14px}
.kd-i:focus,.kd-i.kfocus{outline:2px solid var(--focus);outline-offset:1px}
.kd-i+.kd-i{border-top:1px solid var(--line2)}
.kd-rec{font-weight:600;color:var(--okt);font-size:13px;overflow-wrap:anywhere}
.kd-rec.drop{color:var(--badt)}
.kd-you{font-weight:600;color:var(--yout);font-size:13px}
.kd-l{min-width:0;display:flex;flex-direction:column}
.kd-t{overflow-wrap:anywhere}
.kd-m{font-size:12px;color:var(--mute)}
.kd-acts{display:flex;gap:6px;flex-wrap:wrap;justify-content:flex-end;align-items:center}
.kd-a{font:inherit;font-size:13px;border:1px solid var(--line);background:var(--panel);color:var(--ink);border-radius:8px;padding:4px 10px;cursor:pointer;text-decoration:none;max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kd-a:hover{background:var(--hov)}
.kd-a.on{border:2px solid var(--ok);background:var(--okbg);padding:3px 9px;font-weight:600}
.kd-a kbd{font:600 11px/1 var(--mono);color:var(--mute);margin-right:5px}
.kd-m{display:flex;flex-wrap:wrap;gap:0 10px;align-items:baseline}
.kd-det{font-size:12px;color:var(--mute)}
.kd-det[open]{flex-basis:100%}
.kd-det summary{cursor:pointer;width:max-content}
.kd-det p{margin:4px 0;font-size:12.5px}
.kd-more{font-size:13px;margin-top:6px;background:none;border:0;color:var(--pri);cursor:pointer;padding:2px 0;font:inherit;text-decoration:underline;text-underline-offset:2px}
.kd-fold{background:var(--panel);border:1px solid var(--cardline);border-radius:12px;padding:12px 18px;margin:10px 0}
.kd-fold summary{font-weight:600;cursor:pointer}.kd-fold summary span{font-weight:400;color:var(--mute)}
.kd-fold ul{list-style:none;margin:8px 0 0;padding:0;display:grid;gap:4px;font-size:13px}
.kd-fold li{display:flex;gap:10px;align-items:center}.kd-fold li .sp{flex:1;min-width:0;overflow-wrap:anywhere}
.kd-keys{margin-top:10px;font-size:12px;color:var(--mute)}
.kd-keys kbd{display:inline-block;min-width:16px;padding:0 4px;border:1px solid var(--line);border-radius:4px;text-align:center;background:var(--panel);font-family:var(--mono)}
.kd-empty{background:var(--panel);border:1px solid var(--cardline);border-radius:14px;padding:26px;text-align:center}
.kd-tk{border:1px solid var(--cardline);border-radius:12px;background:var(--panel);margin:0 0 8px;padding:4px 0}
.kd-tkh{display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding:8px 14px 4px}
.kd-tkh b{flex:1;min-width:180px;font-size:14.5px;overflow-wrap:anywhere}
.kd-tkh .muted{font-size:12.5px}
.kd-tk>.nrow{border-radius:0;margin:0;box-shadow:none;border-left:0;border-right:0}
.kd-kn{padding:8px 14px 10px;border-top:1px solid var(--line2)}
.kd-knh{display:flex;align-items:center;gap:10px;flex-wrap:wrap;font-size:11.5px;font-weight:700;letter-spacing:.04em;text-transform:uppercase;color:var(--mute)}
.kd-knh span{flex:1}
.kd-kn .kd-i{grid-template-columns:minmax(0,1fr) auto}
.nrow.kd-loose{border:1px dashed var(--line);background:transparent;box-shadow:none}
.kd-tabs{display:flex;gap:4px;border-bottom:1px solid var(--line);margin:6px 0 14px}
.kd-tabs a{padding:7px 14px;text-decoration:none;color:var(--mute);border-bottom:2px solid transparent;margin-bottom:-1px;font-size:14px}
.kd-tabs a[aria-selected=true]{color:var(--ink);border-color:var(--pri);font-weight:600}
.kd-tabs a .kd-n{font-size:12px;padding:0 7px;margin-left:6px;min-width:0}
.kd-task{display:grid;grid-template-columns:minmax(0,1fr) 300px;gap:16px;align-items:start}
.kd-side{display:flex;flex-direction:column;gap:12px}
.kd-side .kd-g{margin:0}
.kd-side .kd-g b{font-size:14.5px}
.kd-side p{margin:4px 0;font-size:13px}
.kd-pill{display:inline-block;padding:0 8px;border-radius:999px;font-size:12px;font-weight:600}
.kd-pill.ok{background:var(--okbg);color:var(--okt)}.kd-pill.warn{background:var(--youbg);color:var(--yout)}
@media (max-width:760px){
  .kd-week{flex-direction:column;align-items:stretch;gap:12px}
  .kd-leg{min-width:0;flex-direction:row;flex-wrap:wrap;gap:4px 14px}
  .kd-plot,.kd-days{gap:6px}
  .kd-i{grid-template-columns:minmax(0,1fr);gap:4px}
  .kd-acts{justify-content:flex-start}
  .kd-task{grid-template-columns:minmax(0,1fr)}
  .kd-a{max-width:100%}
}`;
  let styled = false;
  const style = () => { if (styled) return; styled = true; document.head.append(h('style', { 'data-desk-css': '' }, css)); };
  const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
  const taskHref = (k, tab) => `#task/${encodeURIComponent(k)}${tab ? `?tab=${tab}` : ''}`;
  // the label of an answer on its button: short, its meaning kept
  const SHORT = { accept: 'Yes', reject: 'Drop', merge: 'Merge', distinct: 'Keep both', archive: 'Archive', none: 'Keep it', 'keep-decision': 'Keep decision', correct: 'Correct' };
  const short = (a) => (a.action === 'keep' ? `Keep: ${clip(a.label, 34)}` : SHORT[a.action] || clip(a.label, 30));
  const recWord = (a) => ({ accept: 'Yes', reject: 'Drop', merge: 'Merge', distinct: 'Keep both', keep: 'Keep one', archive: 'Archive', correct: 'Correct', 'keep-decision': 'Keep' }[a.action] || clip(a.label, 20));
  const tz = () => new Date().getTimezoneOffset();
  /** What this person did last here: Undo (u) takes it back. */
  let lastUndo = null;

  // ---------------------------------------------------------------- one decision, decided once (the same API everywhere)
  const undoBatch = (batch) => async () => { try { await api('POST', '/api/knowledge/quick/undo', { batch }); toast('Undone: it waits again'); } catch (e) { toast(e.message); } done(); };
  function done() { if (window.dopAuto && window.dopAuto.forget) window.dopAuto.forget(); kcStale(); refresh(); }
  async function decide(btn, it, a) {
    if (btn) btn.disabled = true;
    try {
      const r = await api('POST', '/api/knowledge/quick/answer', { id: it.id, answer: a.id, stamp: it.stamp });
      lastUndo = r && r.batch ? undoBatch(r.batch) : null;
      toast(`${short(a)}: ${clip(it.line, 60)}`, lastUndo || undefined);
      const row = btn && btn.closest('[data-desk-item]');
      if (row) row.remove();
      done();
    } catch (e) { if (btn) btn.disabled = false; failed(e); }
  }
  async function acceptRec(btn, items, what) {
    if (!items.length) { toast('Nothing is recommended here'); return; }
    btn.disabled = true;
    try {
      const b = await api('POST', '/api/knowledge/quick/accept-all', { items });
      lastUndo = b.decisions.length ? undoBatch(b.id) : null;
      toast(`${what}: ${many(b.decisions.length, 'answer')} as dop recommends${b.skipped.length ? `, ${b.skipped.length} skipped (changed since)` : ''}`, lastUndo || undefined);
      done();
    } catch (e) { btn.disabled = false; failed(e); }
  }
  const recOf = (items) => items.filter((x) => x.rec).map((x) => ({ id: x.id, stamp: x.stamp }));

  /** One item, one line: dop's answer (or "You decide"), what it is, the answers; Details unfolds the why. */
  function itemRow(it, o = {}) {
    const ans = it.answers.slice(0, 4).map((a, i) => {
      const on = !!(it.rec && it.rec.id === a.id);
      const b = h('button', { type: 'button', class: `kd-a${on ? ' on' : ''}`, 'data-desk-answer': a.id, 'data-action': a.action, 'aria-pressed': String(on), title: `${a.label}${on ? ' (recommended)' : ''}` }, o.keys ? h('kbd', {}, String(i + 1)) : null, short(a));
      b.addEventListener('click', () => decide(b, it, a));
      return b;
    });
    const fill = it.fill ? h('a', { class: 'kd-a', href: rvHref(it.id), 'data-desk-fill': it.id }, 'Fill in…') : null;
    const lead = it.rec ? h('span', { class: `kd-rec${it.rec.action === 'reject' || it.rec.action === 'archive' ? ' drop' : ''}`, 'data-desk-rec': it.rec.id, title: `dop recommends: ${it.rec.label}` }, recWord(it.rec)) : h('span', { class: 'kd-you', 'data-desk-you': '' }, 'You decide');
    const sure = it.confidence !== null && it.confidence !== undefined ? `${Math.round(it.confidence * 100)}% sure` : '';
    const stepLink = it.step && it.origin && it.origin.kind === 'task' ? h('a', { href: taskHref(it.origin.ref), 'data-desk-step': it.step }, `step ${it.step}`) : null;
    const meta = [o.showTask && it.origin && it.origin.kind === 'task' ? `${it.origin.ref} · ` : '', stepLink ? ['from ', stepLink, ' · '] : '', it.where ? `${it.where}` : '', sure ? ` · ${sure}` : ''];
    const det = h('details', { class: 'kd-det', 'data-desk-detail': it.id },
      h('summary', {}, 'Details'),
      it.line !== it.text ? h('p', {}, it.text) : null,
      it.why ? h('p', {}, `Why: ${it.why}`) : null,
      h('p', {}, h('a', { href: rvHref(it.id), 'data-desk-open': it.id }, 'Open in Details →')));
    const row = h('div', { class: 'kd-i', role: 'listitem', tabindex: '-1', 'data-desk-item': it.id, 'data-kind': it.kind, ...(it.rec ? { 'data-rec': it.rec.id } : {}) },
      o.noLead ? null : lead,
      h('div', { class: 'kd-l' }, h('span', { class: 'kd-t' }, o.noLead ? [lead, ' '] : null, it.line), h('div', { class: 'kd-m' }, h('span', {}, meta), det)),
      h('div', { class: 'kd-acts', role: 'group', 'aria-label': `Answer ${it.id}` }, ans, fill));
    return row;
  }
  /** A list of items, the first `n` shown, "+ N more" for the rest (kept open while the page redraws). */
  const opened = new Set();
  function itemList(key, items, n, o) {
    const open = opened.has(key);
    const shown = open ? items : items.slice(0, n);
    const more = items.length > shown.length ? h('button', { type: 'button', class: 'kd-more', 'data-desk-more': key, onclick: () => { opened.add(key); refresh(); } }, `+ ${items.length - shown.length} more`) : null;
    return [h('div', { class: 'kd-list', role: 'list' }, shown.map((it) => itemRow(it, o))), more];
  }

  // ---------------------------------------------------------------- D: Knowledge → To review
  function autoBox(v, st) {
    const on = !!v.auto.on;
    const sw = h('button', { type: 'button', role: 'switch', class: 'kd-sw', 'aria-checked': String(on), 'aria-label': 'Auto mode', 'data-desk-auto': on ? 'on' : 'off',
      title: on ? `On (switched on by ${v.auto.by}): what dop recommends most surely is accepted at once, at most ${v.auto.perDay} a day; Undo under Accepted by dop` : 'Off: when on, what dop recommends most surely is accepted at once as your answer (the kill switch and dry-run stop it)' });
    sw.addEventListener('click', async () => {
      sw.disabled = true;
      try { await api('POST', '/api/knowledge/quick/policy', { recommended: !on }); toast(!on ? 'Auto mode on: what dop is surest of is accepted at once, with Undo' : 'Auto mode off: everything waits for you'); done(); }
      catch (e) { sw.disabled = false; failed(e); }
    });
    const opts = (st && st.estimate.options) || [];
    const min = v.learn.min;
    const list = opts.some((x) => Math.abs(x.min - min) < 1e-9) ? opts : [...opts, { min, perWeek: st ? st.estimate.perWeek : null }].sort((a, b) => a.min - b.min);
    const est = h('span', { class: 'muted', 'data-desk-estimate': st ? String(st.estimate.perWeek) : '' }, st ? `≈ ${st.estimate.perWeek} a week to you` : '');
    const sel = h('select', { 'aria-label': 'Auto-accept from confidence', 'data-desk-min': String(min), title: 'What the learn step takes in at once: at this confidence or more. Below it, an item waits here.' },
      list.map((x) => h('option', { value: String(x.min), ...(x.perWeek !== null && x.perWeek !== undefined ? { 'data-hint': `≈ ${x.perWeek} a week to you` } : {}), ...(Math.abs(x.min - min) < 1e-9 ? { selected: '' } : {}) }, x.min.toFixed(2))));
    sel.addEventListener('change', async () => {
      const t = Number(sel.value);
      const o = list.find((x) => x.min === t);
      if (o && o.perWeek !== null) { est.textContent = `≈ ${o.perWeek} a week to you`; est.dataset.deskEstimate = String(o.perWeek); }
      const pol = v.learn.policy;
      if (!pol) { toast('No Policy to keep the threshold in'); return; }
      sel.disabled = true;
      try {
        const res = await api('GET', `/api/config/resources/Policy/${encodeURIComponent(pol.name)}${pol.workspace ? `?workspace=${encodeURIComponent(pol.workspace)}` : ''}`);
        const doc = JSON.parse(JSON.stringify(res.doc));
        doc.spec = { ...doc.spec, context: { ...((doc.spec && doc.spec.context) || {}), learning: { ...(((doc.spec && doc.spec.context) || {}).learning || {}), minConfidence: t } } };
        const r = await api('POST', '/api/config/save', { doc, why: `knowledge: auto-accept from confidence ${t.toFixed(2)}`, ...(pol.workspace ? {} : { shared: true }) });
        toast(r && r.status === 'proposed' ? `Auto-accept from ${t.toFixed(2)} saved as a change: it waits for an approval (Inbox → Needs you)` : `Auto-accept from ${t.toFixed(2)}: in force for the next things dop learns`);
        refresh();
      } catch (e) { sel.disabled = false; failed(e); }
    });
    return h('div', { class: 'kd-auto', 'data-desk-autobox': '' }, h('span', {}, 'Auto mode'), sw, h('span', { class: 'muted' }, 'from confidence'), sel, est,
      on && v.auto.blocked ? h('span', { class: 'muted', 'data-desk-auto-blocked': '' }, `· paused: ${v.auto.blocked}`) : null);
  }
  const dayWord = (iso, first) => { const [, m, d] = iso.split('-').map(Number); return first || d === 1 ? `${d} ${MON[m - 1]}` : String(d); };
  /** The week: per day, decided by dop automatically, by a person, still waiting (stacked; also in words for a screen reader). */
  function weekChart(st) {
    const t = st.totals;
    const max = Math.max(1, ...st.days.map((d) => d.auto + d.person + d.waiting));
    const words = st.days.map((d, i) => `${dayWord(d.day, i === 0)}: ${d.auto} by dop, ${d.person} by a person, ${d.waiting} waiting`).join('; ');
    const label = `This week: ${t.auto} decided by dop automatically, ${t.person} by a person, ${t.waiting} still waiting${st.older ? ` (${st.older} of them from before the week)` : ''}. ${words}.`;
    const seg = (n, cls) => (n ? h('i', { class: cls, style: `height:${(n / max) * 100}%` }) : null);
    return h('div', { class: 'kd-week', 'data-desk-week': `${t.auto}/${t.person}/${t.waiting}` },
      h('div', { class: 'kd-leg' }, h('b', {}, 'This week'),
        h('span', { 'data-desk-leg': 'auto' }, h('span', { class: 'kd-sq kd-c-auto', 'aria-hidden': 'true' }), `${t.auto} dop, automatically`),
        h('span', { 'data-desk-leg': 'person' }, h('span', { class: 'kd-sq kd-c-person', 'aria-hidden': 'true' }), `${t.person} a person`),
        h('span', { 'data-desk-leg': 'waiting' }, h('span', { class: 'kd-sq kd-c-wait', 'aria-hidden': 'true' }), h('b', {}, `${t.waiting} waiting`), st.older ? h('span', { class: 'muted' }, ` · ${st.older} from before`) : null)),
      h('div', { class: 'kd-bars' },
        h('div', { class: 'kd-plot', role: 'img', 'aria-label': label, 'data-desk-chart': '' }, st.days.map((d) => h('div', { class: 'kd-day', 'data-day': d.day, title: `${d.day}: ${d.auto} by dop, ${d.person} by a person, ${d.waiting} waiting` },
          seg(d.auto, 'kd-c-auto'), seg(d.person, 'kd-c-person'), seg(d.waiting, 'kd-c-wait')))),
        h('div', { class: 'kd-days', 'aria-hidden': 'true' }, st.days.map((d, i) => h('span', {}, dayWord(d.day, i === 0))))));
  }
  function groupTitle(g) { return g.kind === 'task' ? `Task ${g.ref} · ${g.title}` : g.title; }
  function groupCard(g, items) {
    const rec = recOf(items);
    const acc = rec.length ? h('button', { type: 'button', class: 'btn pri', 'data-desk-group-accept': g.key, title: 'Each preselected answer of this group, in one batch (Undo takes it back)' }, `Accept ${rec.length}`) : null;
    if (acc) acc.addEventListener('click', () => acceptRec(acc, rec, groupTitle(g)));
    const open = g.kind === 'task' ? h('a', { class: 'btn', href: taskHref(g.ref, 'knowledge'), 'data-desk-open-task': g.ref }, 'Open task')
      : h('a', { class: 'btn', href: rvHref(items[0].id), 'data-desk-open-group': g.key }, 'Open');
    const meta = [`${g.n}${g.rec ? ` · ${g.rec} recommended` : ' · you decide each'}`, g.kind === 'task' && g.state ? ` · ${g.state}` : ''];
    return h('section', { class: 'kd-g', 'data-desk-group': g.key, 'data-kind': g.kind, 'data-n': String(g.n), 'aria-label': groupTitle(g) },
      h('div', { class: 'kd-gh' }, h('div', { class: 'kd-gt' }, h('b', {}, groupTitle(g)), h('span', {}, meta)), acc, open),
      itemList(`g:${g.key}`, items, 5, { keys: true }));
  }
  function acceptedFold(list, title) {
    if (!list.length) return null;
    const row = (x) => {
      const u = h('button', { type: 'button', class: 'btn small', 'data-desk-undo': x.ref }, 'Undo');
      u.addEventListener('click', async () => { u.disabled = true; try { await api('POST', '/api/knowledge/quick/undo-auto', x.undo); toast(`Undone: ${clip(x.text, 50)}`); done(); } catch (e) { u.disabled = false; failed(e); } });
      return h('li', { 'data-desk-accepted-item': x.ref }, h('span', { class: 'sp' }, x.text, h('span', { class: 'muted' }, ` · ${x.by === 'auto' ? 'auto mode' : 'learn step'}${x.confidence !== null ? `, ${Math.round(x.confidence * 100)}%` : ''} · ${ago(x.at)}`)), u);
    };
    const f = h('details', { class: 'kd-fold', 'data-desk-accepted': String(list.length), ...(opened.has('accepted') ? { open: '' } : {}) },
      h('summary', {}, `${title} (${list.length}) `, h('span', {}, '· nothing to do · undo any')), h('ul', {}, list.slice(0, 200).map(row)));
    f.addEventListener('toggle', () => { if (f.open) opened.add('accepted'); else opened.delete('accepted'); });
    return f;
  }
  let prepared = false, rechecked = false;
  async function view() {
    style();
    const [v, st] = await Promise.all([api('GET', '/api/knowledge/desk'), api('GET', `/api/knowledge/review/stats?days=7&tz=${tz()}`).catch((e) => { if (e.message === 'sign in') throw e; return null; })]);
    // the one number: the list's, everywhere (the tab, the menu, the tile)
    knowledgeCount = v.total; kcAt = Date.now();
    const head = h('div', { class: 'kd-head' }, h('h2', {}, 'To review ', h('span', { class: 'kd-n', 'data-desk-total': String(v.total) }, String(v.total))), autoBox(v, st));
    const all = v.recommended ? h('button', { type: 'button', class: 'btn pri', 'data-desk-accept-all': String(v.recommended), title: 'Every preselected answer on this page, in one batch (Undo takes it back)' }, `Accept all recommended (${v.recommended})`) : null;
    if (all) all.addEventListener('click', () => acceptRec(all, recOf(v.items), 'All recommended'));
    const byGroup = new Map(v.groups.map((g) => [g.key, []]));
    for (const it of v.items) byGroup.get(it.group).push(it);
    const body = v.total
      ? [h('div', { class: 'kd-bar' }, h('span', { 'data-desk-says': '' }, `${v.total} waiting, by where they came from.${v.recommended ? ' Recommended answers are preselected.' : ''}`), all),
        ...v.groups.map((g) => groupCard(g, byGroup.get(g.key))),
        h('div', { class: 'kd-keys', 'data-desk-keys': '' }, h('kbd', {}, 'j'), ' ', h('kbd', {}, 'k'), ' move · ', h('kbd', {}, '1'), '–', h('kbd', {}, '4'), ' answer · ', h('kbd', {}, 'a'), ' the recommended one · ', h('kbd', {}, 's'), ' skip · ', h('kbd', {}, 'e'), ' edit · ', h('kbd', {}, 'u'), ' undo')]
      : [h('div', { class: 'kd-empty', 'data-desk-empty': '' }, h('h3', {}, 'Nothing waits for you.'), h('p', { class: 'muted' }, 'New items come when dop learns something below the threshold, an agent proposes a fact, or the clean-up finds a duplicate.'))];
    shell([knowledgeTabs('review', v.total), reviewModes('list'), head, st ? weekChart(st) : null, afterSlot(), ...body,
      v.snoozed ? h('p', { class: 'muted small', 'data-desk-snoozed': String(v.snoozed) }, `${many(v.snoozed, 'item')} skipped for now (back in 7 days).`) : null,
      acceptedFold(v.accepted || [], 'Accepted by dop this week')]);
    bindKeys();
    // before asking (SPEC §5.6.19): dop looks once a visit whether docs, sources or the cluster already answer one;
    // and words the questions in plain words (the model, within the learn budget)
    if (v.wording.on && v.total && !rechecked) {
      rechecked = true;
      api('POST', '/api/knowledge/quick/recheck', {}).then((r) => { if (r && (r.same || r.different) && location.hash === '#knowledge/review') { toast(`dop checked ${many(r.checked, 'fact')} first: ${r.same} the same (not asked)${r.different ? ` · ${r.different} different (a correction to review)` : ''}`); refresh(); } }).catch(() => null);
    }
    if (v.wording.on && v.wording.unworded && !(v.wording.run && v.wording.run.running) && !prepared) { prepared = true; api('POST', '/api/knowledge/quick/prepare', {}).then(() => poll()).catch(() => null); }
    else if (v.wording.run && v.wording.run.running) poll();
  }
  function poll() { setTimeout(() => { if (location.hash === '#knowledge/review') refresh(true); }, 3000); }

  // the keys: j/k (↓/↑) move, 1–4 answer, a the recommended answer, s skip, e edit (Details), u undo
  let keys = null;
  function bindKeys() {
    if (keys) return;
    keys = (e) => {
      if (location.hash !== '#knowledge/review') { document.removeEventListener('keydown', keys); keys = null; return; }
      if (e.ctrlKey || e.metaKey || e.altKey || /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement && document.activeElement.tagName) || document.activeElement?.isContentEditable) return;
      const rows = [...document.querySelectorAll('main [data-desk-item]')];
      const cur = document.activeElement && document.activeElement.closest ? document.activeElement.closest('[data-desk-item]') : null;
      const i = cur ? rows.indexOf(cur) : -1;
      const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
      const go = (n) => { const r = rows[Math.max(0, Math.min(rows.length - 1, n))]; if (r) { e.preventDefault(); r.focus(); r.scrollIntoView({ block: 'nearest' }); } };
      if (k === 'j' || k === 'ArrowDown') return go(i + 1);
      if (k === 'k' || k === 'ArrowUp') return go(i < 0 ? 0 : i - 1);
      if (k === 'u') { if (lastUndo) { e.preventDefault(); const f = lastUndo; lastUndo = null; f(); } return; }
      const row = cur || rows[0];
      if (!row) return;
      let b = null;
      if (/^[1-9]$/.test(k)) b = row.querySelectorAll('[data-desk-answer]')[Number(k) - 1];
      else if (k === 'a' || k === 'Enter') b = row.querySelector('[data-desk-answer][aria-pressed=true]');
      else if (k === 's') {
        e.preventDefault();
        const id = row.dataset.deskItem;
        if (id.startsWith('S:')) { toast('A correction is not skipped: keep the decision or correct it'); return; }
        api('POST', '/api/knowledge/quick/answer', { id, answer: 'skip' }).then(() => { toast(`${id}: skipped for 7 days`); done(); }).catch(failed);
        return;
      } else if (k === 'e') { e.preventDefault(); location.hash = rvHref(row.dataset.deskItem); return; }
      if (b) { e.preventDefault(); const next = rows[rows.indexOf(row) + 1]; b.click(); if (next) setTimeout(() => next.isConnected && next.focus(), 0); }
    };
    document.addEventListener('keydown', keys);
  }

  // ---------------------------------------------------------------- E: Inbox → Needs you
  /** The section of a task's card: "Knowledge from this task · N · M recommended", Accept M, the first rows. */
  function knowledgeSection(t) {
    const acc = t.rec ? h('button', { type: 'button', class: 'btn pri small', 'data-desk-task-accept': t.task }, `Accept ${t.rec} recommended`) : null;
    if (acc) acc.addEventListener('click', () => acceptRec(acc, t.recItems, t.task));
    const more = t.more || t.auto ? h('a', { class: 'small', href: taskHref(t.task, 'knowledge'), 'data-desk-task-more': t.task }, [t.more ? `+ ${t.more} more` : '', t.more && t.auto ? ' · ' : '', t.auto ? `${t.auto} accepted by dop automatically` : ''].join('')) : null;
    return h('div', { class: 'kd-kn', 'data-desk-task-kn': t.task, 'data-n': String(t.n) },
      h('div', { class: 'kd-knh' }, h('span', {}, `Knowledge from this task · ${t.n}${t.rec ? ` · ${t.rec} recommended` : ''}`), acc),
      h('div', { class: 'kd-list', role: 'list' }, t.items.map((it) => itemRow(it, { noLead: true }))), more);
  }
  /** The tasks that have another row in Needs you (an approval, a question, a block…): their knowledge goes on that card. */
  const rowTasks = (ib) => new Set([...(ib.approvals || []).map((x) => x.task), ...(ib.questions || []).map((x) => x.task), ...(ib.waitingQuestions || []).map((x) => x.task),
    ...(ib.needsPlaybook || []).map((x) => x.task), ...(ib.blocked || []).map((x) => x.task), ...(ib.failures || []).map((x) => x.task), ...(ib.outbox || []).map((x) => x.task)].filter(Boolean));
  /**
   * How many rows knowledge adds to Needs you: one a task whose only open thing is knowledge, one for all that has no
   * task; a task with another row adds none (its knowledge is on that row's card). Never an item twice.
   */
  function inboxCount(ib) {
    const d = ib.knowledgeDesk;
    if (!d) return ib.knowledgeQuick ? 1 : 0;
    const busy = rowTasks(ib);
    return d.tasks.filter((t) => !busy.has(t.task)).length + (d.other.n ? 1 : 0);
  }
  /**
   * Needs you with the knowledge on its tasks (owner 2026-12-29, "E"): the rows of a task with knowledge go into one
   * card with the task's header, its approvals first, then its questions, then the rest, then "Knowledge from this
   * task"; the card stands where its first row stood (Approve above Answer, core's order). A task with only knowledge
   * is one row (in the knowledge group, last); what has no task is one dashed row to Knowledge → To review.
   */
  function inboxRows(ib, top) {
    style();
    const d = ib.knowledgeDesk;
    if (!d) return top;
    const byTask = new Map(d.tasks.map((t) => [t.task, t]));
    const out = [];
    const cards = new Map();
    const RANK = { approve: 0, answer: 1, other: 2 };
    for (const x of top) {
      const job = x.el.querySelector('[data-job-link]')?.getAttribute('data-job-link') || null;
      const t = job && byTask.get(job);
      if (!t) { out.push(x); continue; }
      let c = cards.get(job);
      if (!c) {
        c = { rows: [], t, x: { ...x, n: 0 } };
        cards.set(job, c);
        out.push(c.x);
      }
      c.rows.push(x);
      c.x.n += x.n;
    }
    for (const [job, c] of cards) {
      c.rows.sort((a, b) => (RANK[a.el.dataset.needGroup] ?? 2) - (RANK[b.el.dataset.needGroup] ?? 2));
      c.x.el = h('div', { class: 'kd-tk', 'data-desk-task': job, 'data-sec': 'task', 'data-n': String(c.x.n), 'data-need-group': c.rows[0].el.dataset.needGroup || 'other', role: 'listitem' },
        h('div', { class: 'kd-tkh' }, h('b', {}, `${job} · ${c.t.title}`), c.t.state ? h('span', { class: 'muted' }, c.t.state) : null, h('a', { class: 'btn small', href: taskHref(job) }, 'Open task')),
        c.rows.map((r) => r.el), knowledgeSection(c.t));
    }
    // a task with only knowledge open: one row, its knowledge under it
    for (const t of d.tasks) {
      if (cards.has(t.task)) continue;
      const acc = t.rec ? h('button', { type: 'button', class: 'btn pri small', 'data-desk-task-accept': t.task }, `Accept ${t.rec}`) : null;
      if (acc) acc.addEventListener('click', () => acceptRec(acc, t.recItems, t.task));
      const el = nrow({ key: `kt:${t.task}`, chip: 'Knowledge', title: `${t.task} · ${t.title}`, job: t.task, card: knowledgeSection(t),
        meta: `${t.state ? `${t.state} · ` : ''}only knowledge left: ${many(t.n, 'item')} to check`, actions: [acc, h('button', { type: 'button', class: 'btn small', 'data-row-open': '' }, 'Open')], attrs: { 'data-desk-task-row': t.task } });
      el.setAttribute('data-sec', 'knowledge'); el.setAttribute('data-n', '1'); el.setAttribute('data-need-group', 'knowledge');
      out.push({ sec: 'knowledge', rank: 3, at: 0, el, n: 1 });
    }
    if (d.other.n) {
      const P = { learn: 'from the learn step', proposed: 'proposed facts', cleanup: 'possible duplicates', vacuum: 'archive suggestions', second: 'second-opinion corrections' };
      const parts = Object.entries(d.other.parts).map(([k, n]) => `${n} ${P[k] || k}`).join(', ');
      const el = nrow({ key: 'knowledge', chip: 'Knowledge', title: `Not from a task: ${parts}`, attrs: { 'data-desk-loose': String(d.other.n) },
        actions: [h('a', { class: 'btn small', href: '#knowledge/review', 'data-inbox-knowledge': String(d.other.n) }, 'Knowledge › To review')] });
      el.classList.add('kd-loose');
      el.setAttribute('data-sec', 'knowledge'); el.setAttribute('data-n', '1'); el.setAttribute('data-need-group', 'knowledge');
      out.push({ sec: 'knowledge', rank: 3, at: 0, el, n: 1 });
    }
    return out;
  }

  // ---------------------------------------------------------------- F: the task page's Knowledge tab
  async function taskData(key) {
    return api('GET', `/api/knowledge/desk?task=${encodeURIComponent(key)}`).catch((e) => { if (e.message === 'sign in') throw e; return null; });
  }
  /** Steps · Knowledge (its waiting count) · the tabs of a task page; `cur`: steps or knowledge. */
  function taskTabs(key, cur, n) {
    style();
    const tab = (id, label, badge) => h('a', { role: 'tab', href: taskHref(key, id === 'steps' ? '' : id), 'aria-selected': String(cur === id), 'data-task-tab': id }, label, badge ? h('span', { class: 'kd-n', 'data-task-kn': String(badge) }, String(badge)) : null);
    return h('div', { class: 'kd-tabs', role: 'tablist', 'aria-label': 'Task' }, tab('steps', 'Steps'), tab('knowledge', 'Knowledge', n));
  }
  /** What this task taught dop; what dop accepted from it by itself; the facts it used (the check after it); where it lands. */
  function taskKnowledgeTab(key, kd, learned, after) {
    style();
    const items = kd ? kd.items : [];
    const acc = kd ? kd.accepted : [];
    const rec = recOf(items);
    const all = rec.length ? h('button', { type: 'button', class: 'btn pri', 'data-desk-task-accept': key }, `Accept ${rec.length} recommended`) : null;
    if (all) all.addEventListener('click', () => acceptRec(all, rec, key));
    const total = learned ? learned.items.length : items.length + acc.length;
    const summary = [`${many(total, 'item')}`, acc.length ? `${acc.length} accepted automatically` : '', items.length ? `${items.length} ${items.length === 1 ? 'waits' : 'wait'} for you` : 'nothing waits', rec.length ? `${rec.length} have a recommendation` : ''].filter(Boolean).join(' · ');
    const main = h('div', { class: 'kd-g', 'data-task-taught': String(items.length) },
      h('div', { class: 'kd-gh' }, h('div', { class: 'kd-gt' }, h('b', {}, 'What this task taught dop'), h('span', {}, summary)), all),
      items.length ? itemList(`t:${key}`, items, 8, { keys: false }) : h('p', { class: 'muted', 'data-task-taught-none': '' }, learned && learned.runs.length ? 'Nothing waits: what it found is in the knowledge, or was known already.' : 'The learn step has not read this task yet: it does when the task ends.'),
      acceptedFold(acc, 'Accepted automatically'));
    // the facts it used: the last check after the task (verified, changed)
    const run = after && after.runs && after.runs.find((r) => !r.undone && !r.skipped);
    const facts = run ? run.items.filter((i) => i.fact && (i.verdict === 'verified' || i.verdict === 'outdated' || i.verdict === 'unsure')) : [];
    const fline = (i) => h('p', { 'data-task-used-fact': `F${i.fact}`, 'data-verdict': i.verdict },
      h('span', { class: `kd-pill ${i.verdict === 'verified' ? 'ok' : 'warn'}` }, i.verdict === 'verified' ? 'still true' : i.verdict === 'outdated' ? 'changed' : 'unsure'), ' ',
      i.factText || `F${i.fact}`, i.verdict === 'outdated' && i.href ? [' · ', h('a', { href: i.href }, 'the new wording waits')] : null);
    const used = h('section', { class: 'kd-g', 'data-task-used': run ? String(run.facts) : '0' }, h('b', {}, 'Facts it used'),
      run ? [h('p', { class: 'muted' }, `${many(run.facts, 'fact')} from the tree went into its steps${run.cited ? ` (${run.cited} cited)` : ''}; checked ${ago(run.at)}, after ${run.trigger === 'merge' ? 'the merge' : 'the change'}: ${run.counts.verified} still true, ${run.counts.outdated} changed`),
        facts.slice(0, 12).map(fline), facts.length > 12 ? h('p', { class: 'muted' }, `+ ${facts.length - 12} more below`) : null]
        : h('p', { class: 'muted' }, after && after.state && !after.state.on ? `Not checked: ${after.state.why}.` : 'Not checked yet: dop checks the facts a task used once it changed something, and when its pull request is merged.'));
    const lands = kd && kd.lands.length ? kd.lands : [];
    const where = h('section', { class: 'kd-g', 'data-task-lands': String(lands.length) }, h('b', {}, 'Where it lands in the tree'),
      lands.length ? lands.map((w) => h('p', {}, w)) : h('p', { class: 'muted' }, 'Nowhere yet.'), h('p', {}, h('a', { href: '#knowledge/tree' }, 'Show in Knowledge › Tree')));
    return h('div', { class: 'kd-task', 'data-task-knowledge': key }, h('div', {}, main), h('aside', { class: 'kd-side', 'aria-label': 'What it used and where it lands' }, used, where));
  }

  window.dopDesk = { view, inboxRows, inboxCount, taskTabs, taskKnowledgeTab, taskData, itemRow };
})();
