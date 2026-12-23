/**
 * Topic tags of conversations (SPEC §5.10.8): what a chat is about, in a fixed vocabulary, so the Inbox can show and
 * filter them. One place for the vocabulary: the chat, its list and the tag cloud on Improve read it from here.
 *
 * Where a conversation's tags come from, cheapest first; no extra model call:
 *  1. its context: a task's triage themes, its playbook and title; a finding's or alert's kind, labels and severity;
 *  2. keyword rules (English and Russian) over what the person wrote;
 *  3. only when nothing above hit: the model names them at the end of its first answer (same call), kept.
 * A person's own choice (added or removed) wins over all of them. At most three per conversation.
 */

export interface Topic {
  slug: string;
  label: string;
  /** One line: what belongs under it. */
  meaning: string;
  /** The hue of its chip (0–360): the colour is fixed per topic, light and dark come from it. */
  hue: number;
}

/** The vocabulary, in the order the filter row shows it. */
export const TOPICS: readonly Topic[] = [
  { slug: 'k8s', label: 'Kubernetes', meaning: 'clusters, nodes, pods, workloads, namespaces, Helm', hue: 215 },
  { slug: 'cicd', label: 'CI/CD', meaning: 'pipelines, builds, runners, workflows, deploy jobs, flaky tests', hue: 265 },
  { slug: 'cloud', label: 'Cloud', meaning: 'cloud accounts, VMs, storage, capacity, infrastructure as code', hue: 195 },
  { slug: 'network', label: 'Network', meaning: 'connectivity, VPN, load balancers, ingress, firewalls, subnets', hue: 175 },
  { slug: 'dns-tls', label: 'DNS & TLS', meaning: 'domains, DNS records, certificates and their expiry', hue: 150 },
  { slug: 'security', label: 'Security', meaning: 'secrets, vulnerabilities, rotation, audits, hardening', hue: 0 },
  { slug: 'database', label: 'Database', meaning: 'databases, queries, migrations, backups and restores', hue: 30 },
  { slug: 'observability', label: 'Observability', meaning: 'alerts, metrics, logs, dashboards, tracing', hue: 45 },
  { slug: 'cost', label: 'Cost', meaning: 'spend, bills, rightsizing, waste', hue: 95 },
  { slug: 'access', label: 'Access', meaning: 'accounts, permissions, roles, on- and offboarding', hue: 290 },
  { slug: 'release', label: 'Release', meaning: 'versions, rollouts, rollbacks, dependency upgrades', hue: 240 },
  { slug: 'incident', label: 'Incident', meaning: 'something is down or broken now: outages, urgent alerts', hue: 345 },
  { slug: 'docs', label: 'Docs', meaning: 'runbooks, documentation, how-tos', hue: 60 },
  { slug: 'management', label: 'Management', meaning: 'planning, priorities, people, process, vendors, budgets', hue: 320 },
  { slug: 'other', label: 'Other', meaning: 'a question that fits none of the above', hue: 220 },
];
export const TOPIC_SLUGS: readonly string[] = TOPICS.map((t) => t.slug);
export const MAX_TOPICS = 3;
export const isTopic = (s: unknown): s is string => typeof s === 'string' && TOPIC_SLUGS.includes(s);

/**
 * Keyword rules: a keyword is a word start, so a Russian stem matches its endings ("кластер" → "кластере"); a keyword
 * ending in `$` must be the whole word (short English ones: "ci$" is not "city"). Lower case. The Russian "под" (a pod)
 * is left out on purpose: it is also the word "under"; its other forms (поды, подов…) are in.
 */
const RULES: Record<string, string[]> = {
  k8s: ['kubectl', 'kubernetes', 'k8s', 'kube', 'pod$', 'pods$', 'namespace', 'deployment', 'statefulset', 'daemonset', 'helm', 'node pool', 'nodepool', 'crashloop', 'oomkilled', 'container', 'replica',
    'кластер', 'кубер', 'поды$', 'пода$', 'подов$', 'подах$', 'подами$', 'неймспейс', 'деплоймент', 'контейнер', 'реплик', 'нода', 'ноды$', 'нод$'],
  cicd: ['pipeline', 'ci$', 'ci/cd', 'cicd', 'build', 'workflow', 'runner', 'github actions', 'gitlab ci', 'jenkins', 'flaky', 'red ci', 'artifact',
    'пайплайн', 'сборк', 'собрат', 'раннер', 'ранер', 'воркфлоу', 'тесты падают', 'билд'],
  cloud: ['aws', 'gcp', 'azure', 'terraform', 'ec2', 's3$', 'bucket', 'vm$', 'vms$', 'virtual machine', 'capacity', 'disk full', 'instance type', 'cloud',
    'облак', 'виртуалк', 'виртуальн', 'терраформ', 'диск$', 'диска$', 'диске$', 'диски$', 'дисков$', 'сервер'],
  network: ['network', 'vpn', 'ingress', 'load balancer', 'loadbalancer', 'firewall', 'subnet', 'latency', 'timeout', 'proxy', 'egress', 'cidr', 'routing',
    'сеть', 'сети$', 'сетев', 'впн', 'балансировщик', 'файрвол', 'фаервол', 'подсет', 'задержк', 'таймаут', 'прокси'],
  'dns-tls': ['dns', 'domain', 'certificate', 'cert$', 'certs$', 'tls', 'ssl', 'https', 'cert-manager', "let's encrypt", 'letsencrypt',
    'домен', 'сертификат', 'днс'],
  security: ['security', 'secret', 'vulnerab', 'cve', 'rotate', 'rotation', 'leak', 'audit log', 'hardening', 'malware', 'phishing',
    'безопасн', 'секрет', 'уязвим', 'ротаци', 'утечк'],
  database: ['database', 'postgres', 'mysql', 'redis', 'mongo', 'sql', 'backup', 'restore', 'migration', 'replication',
    'база данных', 'базы данных', 'базе данных', 'бд$', 'бэкап', 'бекап', 'резервн', 'миграци', 'репликац'],
  observability: ['alert', 'metric', 'prometheus', 'grafana', 'dashboard', 'logs$', 'log$', 'logging', 'tracing', 'monitoring', 'alertmanager', 'loki',
    'алерт', 'метрик', 'дашборд', 'логи$', 'логах$', 'логов$', 'мониторинг', 'оповещени'],
  cost: ['cost', 'spend', 'bill', 'invoice', 'pricing', 'budget overrun', 'rightsiz', 'waste', 'expensive',
    'стоимост', 'расход', 'счёт', 'счет за', 'дорого', 'затрат'],
  access: ['access', 'permission', 'rbac', 'role$', 'roles$', 'account', 'onboarding', 'offboarding', 'sso', 'login', 'password', 'iam$',
    'доступ', 'права$', 'прав$', 'учётк', 'учетк', 'аккаунт', 'роль', 'пароль'],
  release: ['release', 'rollout', 'rollback', 'roll back', 'version', 'upgrade', 'deploy$', 'deploys$', 'deploying$', 'deployed$', 'changelog', 'hotfix',
    'релиз', 'выкат', 'откат', 'верси', 'обновлени', 'деплой$', 'деплоя$', 'деплоить', 'задеплои', 'выклад'],
  incident: ['incident', 'outage', 'is down', 'went down', 'goes down', 'broken', 'urgent', 'p1$', 'sev1', 'not working', 'unavailable', '500$', '502$', '503$',
    'инцидент', 'упал', 'лежит', 'не работает', 'срочно', 'авари', 'недоступ'],
  docs: ['docs$', 'documentation', 'runbook', 'readme', 'how-to', 'howto', 'wiki', 'guide',
    'документаци', 'инструкци', 'регламент', 'вики'],
  management: ['deadline', 'priority', 'priorit', 'planning', 'plan for', 'roadmap', 'meeting', 'team', 'hiring', 'budget', 'contract', 'vendor', 'estimate', 'sprint', 'quarter', 'okr', 'headcount',
    'сроки', 'срок$', 'приоритет', 'планирован', 'команда$', 'команде$', 'команды$', 'командой$', 'бюджет', 'договор', 'роадмап', 'дорожн', 'встреч', 'созвон', 'найм', 'поставщик', 'подрядчик', 'оценк', 'спринт', 'квартал'],
};

const WORD = '[\\p{L}\\p{N}_]';
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const MATCHERS: [string, RegExp[]][] = Object.entries(RULES).map(([slug, kws]) => [slug, kws.map((k) => {
  const whole = k.endsWith('$');
  const w = escape((whole ? k.slice(0, -1) : k).replace(/ё/g, 'е'));
  return new RegExp(`(?<!${WORD})${w}${whole ? `(?!${WORD})` : ''}`, 'iu');
})]);

/** Topics by the keyword rules, the most hits first (ties: vocabulary order); at most `max`. */
export function topicsByKeywords(text: string, max = MAX_TOPICS): string[] {
  const t = text.toLowerCase().replace(/ё/g, 'е').slice(0, 20_000);
  if (!t.trim()) return [];
  const hits = MATCHERS.map(([slug, rs]) => [slug, rs.filter((r) => r.test(t)).length] as const).filter(([, n]) => n > 0);
  return hits.sort((a, b) => b[1] - a[1] || TOPIC_SLUGS.indexOf(a[0]) - TOPIC_SLUGS.indexOf(b[0])).slice(0, max).map(([s]) => s);
}

/** The default theme vocabulary of triage (themes.ts) onto topics; a theme of a workspace's own goes through the keywords. */
const THEME_TOPIC: Record<string, string> = {
  'access request': 'access', permissions: 'access', onboarding: 'access', offboarding: 'access',
  'red ci': 'cicd', 'flaky tests': 'cicd', 'build and deploy': 'cicd', rollback: 'release',
  'secret rotation': 'security', certificates: 'dns-tls', dns: 'dns-tls', 'vpn issues': 'network', networking: 'network',
  capacity: 'cloud', 'disk full': 'cloud', 'node pool resize': 'k8s', 'kubernetes workloads': 'k8s',
  database: 'database', backups: 'database', 'monitoring and alerts': 'observability', 'noisy alerts': 'observability', incident: 'incident',
  cost: 'cost', 'terraform change': 'cloud', 'dependency upgrade': 'release', other: 'other',
};
export function topicOfTheme(theme: string): string | undefined {
  const t = theme.toLowerCase().trim();
  return THEME_TOPIC[t] ?? (isTopic(t) ? t : topicsByKeywords(t, 1)[0]);
}

/** Up to `max` distinct topics, in order; `other` only when nothing else is there. */
export function pickTopics(lists: (string | undefined)[][], max = MAX_TOPICS): string[] {
  const out: string[] = [];
  for (const l of lists) for (const s of l) if (s && isTopic(s) && !out.includes(s)) out.push(s);
  const real = out.filter((s) => s !== 'other');
  return (real.length ? real : out).slice(0, max);
}

/** What a finding or alert is about: its kind, its labels and alert name, its severity (high or critical → incident). */
export function topicsOfFinding(f: { kind: string; key: string; title: string; data: Record<string, unknown> }, severity: string): string[] {
  const labels = (f.data.labels && typeof f.data.labels === 'object' ? f.data.labels : {}) as Record<string, unknown>;
  const lists: string[][] = [];
  if (severity === 'high' || severity === 'critical' || String(f.data.severity ?? '').toLowerCase() === 'critical') lists.push(['incident']);
  const keys = Object.keys(labels);
  if (keys.some((k) => /^(namespace|pod|container|deployment|statefulset|daemonset|node|kubernetes_|k8s_|cluster$)/.test(k))) lists.push(['k8s']);
  if (keys.some((k) => /^(job_name|pipeline|workflow|runner)$/.test(k))) lists.push(['cicd']);
  const name = String(f.data.alert ?? '');
  // an alert name is CamelCase: KubePodCrashLooping, CertificateExpiringSoon
  const words = name.replace(/([a-z0-9])([A-Z])/g, '$1 $2');
  if (/\b(cert|certificate|ssl|tls)/i.test(words)) lists.push(['dns-tls']);
  if (/^kube/i.test(name)) lists.push(['k8s']);
  if (f.kind === 'bottleneck') lists.push(['management']);
  if (f.kind === 'source') {
    const op = f.key.split(':')[1] ?? '';
    lists.push(/subnet|net/.test(op) ? ['network', 'k8s'] : /cost/.test(op) ? ['cost'] : /vpa/.test(op) ? ['k8s', 'cost'] : ['k8s']);
  }
  if (f.kind === 'theme') { const th = topicOfTheme(String(f.data.tag ?? f.data.theme ?? f.title)); if (th) lists.push([th]); }
  lists.push(topicsByKeywords(`${words} ${f.title}`));
  if (f.kind === 'alert') lists.push(['observability']);
  return pickTopics(lists);
}

/** The instruction added to the first answer's system prompt when no rule found a topic. */
export function topicAsk(): string {
  return `# Topic of this conversation\n\nAfter your answer, on its own last line, write \`Topics: \` and 1 to ${MAX_TOPICS} of these, comma separated, most fitting first: ${TOPICS.map((t) => `${t.slug} (${t.meaning})`).join('; ')}. Nothing after that line.`;
}

/** The model's `Topics:` line off its answer: the answer without it, and the topics it named in the vocabulary. */
export function takeTopics(text: string): { text: string; topics: string[] } {
  const m = /\n*[ \t]*\**topics\**:[ \t]*([^\n]*)\s*$/i.exec(text);
  if (!m) return { text, topics: [] };
  const topics = pickTopics([m[1]!.split(/[,;\s]+/).map((s) => s.toLowerCase().replace(/[^a-z0-9-]/g, ''))]);
  return { text: text.slice(0, m.index).trimEnd(), topics };
}

/** A person's own choice over the automatic topics: added ones first, removed ones never; at most three. */
export function mergeTopics(auto: string[], own: { added: string[]; removed: string[] }): string[] {
  const out = own.added.filter(isTopic);
  for (const s of pickTopics([auto.filter((x) => !own.removed.includes(x))])) if (!out.includes(s)) out.push(s);
  return out.slice(0, MAX_TOPICS);
}
