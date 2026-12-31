/**
 * Sample answers for the Inbox chat list (GET /api/chat and one conversation) and an in-page contrast meter, for
 * ui.chat-tone.browser.test.ts, which keeps the chat colours quiet and within WCAG AA.
 */
const NOW = Date.now();
const min = (n: number) => NOW - n * 60_000;
const TOPICS = [
  { slug: 'k8s', label: 'Kubernetes', meaning: 'clusters, nodes, pods', hue: 215 },
  { slug: 'cicd', label: 'CI/CD', meaning: 'pipelines, builds', hue: 265 },
  { slug: 'cloud', label: 'Cloud', meaning: 'cloud accounts, VMs', hue: 195 },
  { slug: 'dns-tls', label: 'DNS & TLS', meaning: 'domains, certificates', hue: 150 },
  { slug: 'security', label: 'Security', meaning: 'secrets, vulnerabilities', hue: 0 },
  { slug: 'database', label: 'Database', meaning: 'databases, backups', hue: 30 },
  { slug: 'observability', label: 'Observability', meaning: 'alerts, metrics, logs', hue: 45 },
  { slug: 'cost', label: 'Cost', meaning: 'spend, bills', hue: 95 },
  { slug: 'access', label: 'Access', meaning: 'accounts, permissions', hue: 290 },
  { slug: 'release', label: 'Release', meaning: 'versions, rollouts', hue: 240 },
  { slug: 'incident', label: 'Incident', meaning: 'something is down now', hue: 345 },
  { slug: 'management', label: 'Management', meaning: 'planning, priorities', hue: 320 },
  { slug: 'other', label: 'Other', meaning: 'none of the above', hue: 220 },
];
type Row = { id: string; context: string; label: string; title: string; href: string | null; at: number; group: string; level?: string; unread?: boolean; waiting?: number; tags: string[] };
const task = (id: string, key: string, name: string, q: string, at: number, level: string, tags: string[], x: Partial<Row> = {}): Row =>
  ({ id, context: `task:${key}`, label: `${key} ${name}`, title: q, href: `#task/${key}`, at, group: 'tasks', level, tags, ...x });
const CHATS: Row[] = [
  task('c-plat14', 'PLAT-14', 'Resize the billing node group', 'What is left on PLAT-14?', min(2), 'high', ['cloud', 'k8s', 'cost'], { unread: true, waiting: 1 }),
  task('c-plat15', 'PLAT-15', 'Rotate the staging certificate', 'Why did the rotation fail?', min(9), 'critical', ['dns-tls', 'security']),
  task('c-plat16', 'PLAT-16', 'Restore the orders replica', 'How far behind is the replica?', min(24), 'medium', ['database', 'k8s'], { unread: true }),
  task('c-plat17', 'PLAT-17', 'Clean up old CI runners', 'Which runners are idle?', min(55), 'medium', ['cicd']),
  task('c-plat18', 'PLAT-18', 'Upgrade ingress-nginx to 1.12', 'Is the rollout done?', min(130), 'done', ['release', 'k8s']),
  { id: 'c-inc1', context: 'finding:f-41', label: 'web-1 restarts: OOMKilled 7 times in 1 h', title: 'Why does web-1 restart?', href: '#inbox/findings/f-41', at: min(5), group: 'incidents', level: 'critical', tags: ['incident', 'k8s'], unread: true },
  { id: 'c-fnd1', context: 'finding:f-52', label: 'Unused load balancer in eu-west-1', title: 'Can we delete it?', href: '#inbox/findings/f-52', at: min(70), group: 'findings', level: 'low', tags: ['cost', 'cloud'] },
  { id: 'c-q1', context: 'question', label: 'Question', title: 'Which pods restart in shop?', href: null, at: min(12), group: 'questions', level: 'info', tags: ['k8s'] },
  { id: 'c-q2', context: 'question', label: 'Question', title: 'Who has admin on the prod account?', href: null, at: min(200), group: 'questions', level: 'info', tags: ['access', 'security'], unread: true },
];
const counts: Record<string, number> = {};
for (const c of CHATS) for (const t of c.tags) counts[t] = (counts[t] ?? 0) + 1;
export const CHAT_FIXTURE = { chats: CHATS, counts, older: { tasks: 3 }, topics: TOPICS };
export const CHAT_ONE = {
  id: 'c-plat14', context: 'task:PLAT-14', label: 'PLAT-14 Resize the billing node group', href: '#task/PLAT-14', tags: ['cloud', 'k8s', 'cost'],
  issues: [{ key: 'OPS-212', url: 'https://example.com/acme/ops/issues/212', task: '#task/PLAT-14' }],
  messages: [
    { id: 'm1', role: 'person', by: 'anna', text: 'What is left on PLAT-14?', at: min(3) },
    { id: 'm2', role: 'agent', text: 'The plan is ready: grow the billing node group from 3 to 5 nodes. It waits for your approval.', at: min(2) },
  ],
};

export interface Measured { name: string; fg: string; bg: string; ratio: number; need: number }
/**
 * Runs in the page: the WCAG contrast of each coloured element of the chat list that is on screen. Backgrounds are
 * composited up the ancestors; colours (color-mix, oklab…) are resolved by drawing them on a canvas.
 */
export function contrastOf(scope: string): Measured[] {
  const cv = document.createElement('canvas'); cv.width = cv.height = 1;
  const g = cv.getContext('2d', { willReadFrequently: true })!;
  const rgba = (s: string): [number, number, number, number] => {
    g.clearRect(0, 0, 1, 1); g.fillStyle = '#000'; g.fillStyle = s; g.fillRect(0, 0, 1, 1);
    const d = g.getImageData(0, 0, 1, 1).data; return [d[0]!, d[1]!, d[2]!, d[3]! / 255];
  };
  const over = (top: [number, number, number, number], under: [number, number, number]): [number, number, number] =>
    [0, 1, 2].map((i) => top[i]! * top[3] + under[i]! * (1 - top[3])) as [number, number, number];
  const bgOf = (el: Element | null): [number, number, number] => {
    const chain: Element[] = [];
    for (let e = el; e; e = e.parentElement) chain.push(e);
    let c: [number, number, number] = [255, 255, 255];
    for (const e of chain.reverse()) { const b = rgba(getComputedStyle(e).backgroundColor); if (b[3] > 0) c = over(b, c); }
    return c;
  };
  const lum = (c: number[]) => { const f = (v: number) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(c[0]!) + 0.7152 * f(c[1]!) + 0.0722 * f(c[2]!); };
  const ratio = (a: number[], b: number[]) => { const x = lum(a), y = lum(b); return Math.round(((Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05)) * 100) / 100; };
  const hex = (c: number[]) => `#${c.slice(0, 3).map((v) => Math.round(v).toString(16).padStart(2, '0')).join('')}`;
  const first = (s: string) => (/(rgba?\([^)]*\)|color\([^)]*\)|oklab\([^)]*\)|oklch\([^)]*\)|lab\([^)]*\)|lch\([^)]*\)|#[0-9a-f]{3,8})/i.exec(s) || [])[1];
  const out: Measured[] = [];
  const add = (name: string, fg: string | undefined, el: Element | null, need: number, under?: [number, number, number]) => {
    if (!fg || !el) return;
    const back = under ?? bgOf(el);
    const f = over(rgba(fg), back);
    out.push({ name, fg: hex(f), bg: hex(back), ratio: ratio(f, back), need });
  };
  const q = (s: string) => document.querySelector(s);
  const text = (name: string, s: string) => { const el = q(s); if (el) add(`${name}: text`, getComputedStyle(el).color, el, 4.5); };
  /** a shape against what is around it (the parent's background) */
  const shape = (name: string, s: string, prop: (cs: CSSStyleDeclaration) => string | undefined, need = 3) => {
    const el = q(s); if (!el) return;
    add(name, prop(getComputedStyle(el)), el, need, bgOf(el.parentElement));
  };
  const fill = (cs: CSSStyleDeclaration) => cs.backgroundColor;
  const ring = (cs: CSSStyleDeclaration) => (cs.boxShadow && cs.boxShadow !== 'none' ? first(cs.boxShadow) : cs.borderTopColor);
  if (scope === 'rows') {
    text('group header', '[data-chatlist] [data-chatgroup=tasks] .lbl');
    for (const l of ['critical', 'high', 'medium', 'low', 'done']) {
      text(`row ${l}`, `[data-chatlist] a[data-level=${l}] > span`);
      shape(`row ${l}: fill vs list (info)`, `[data-chatlist] a[data-level=${l}]`, fill, 0);
      shape(`row ${l}: bar`, `[data-chatlist] a[data-level=${l}]`, (cs) => (cs.borderLeftWidth !== '0px' && cs.borderLeftStyle !== 'none' ? cs.borderLeftColor : undefined), 0);
    }
    for (const l of ['critical', 'high', 'wait']) {
      text(`badge ${l}`, `[data-chatlist] .lvl.${l}`);
      shape(`badge ${l}: fill vs row (info)`, `[data-chatlist] .lvl.${l}`, fill, 0);
    }
    shape('unread dot', '[data-chatlist] .udot', fill);
    text('row tag', '[data-chatlist] .tline .ttag');
    shape('row tag: fill vs row (info)', '[data-chatlist] .tline .ttag', fill, 0);
    text('older · Show', '[data-chatlist] [data-chat-older-show]');
  }
  if (scope === 'chips') {
    text('filter chip idle', '[data-tagfilter] [aria-pressed=false]:not(:hover)');
    shape('filter chip idle: fill vs list (info)', '[data-tagfilter] [aria-pressed=false]:not(:hover)', fill, 0);
    text('filter chip hover', '[data-tagfilter] [aria-pressed=false]:hover');
    text('filter chip active', '[data-tagfilter] [aria-pressed=true]');
    text('filter chip active: count', '[data-tagfilter] [aria-pressed=true] b');
    shape('filter chip active: fill vs list (info)', '[data-tagfilter] [aria-pressed=true]', fill, 0);
    shape('filter chip active: edge', '[data-tagfilter] [aria-pressed=true]', ring);
  }
  if (scope === 'rail') {
    text('rail header', '[data-chist-list] .lbl');
    text('rail selected', '[data-chist-list] a[aria-current=true] > span');
    shape('rail selected: fill vs rail (info)', '[data-chist-list] a[aria-current=true]', fill, 0);
    shape('rail selected: edge', '[data-chist-list] a[aria-current=true]', ring);
    shape('rail unread dot', '[data-chist-list] .udot', fill);
    text('issue link', '[data-chatissues] a');
    text('conversation tag', '.ttags .ttag:not(.add)');
  }
  return out;
}

/** contrastOf in the page, as a string (a bundler's name helpers stay out of it). */
export function measure(p: import('playwright-core').Page, scope: string): Promise<Measured[]> {
  return p.evaluate(`(() => { const __name = (f) => f; return (${contrastOf.toString()})(${JSON.stringify(scope)}); })()`) as Promise<Measured[]>;
}
