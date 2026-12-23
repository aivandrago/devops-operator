import { describe, expect, it } from 'vitest';
import { mergeTopics, pickTopics, takeTopics, topicOfTheme, topicsByKeywords, topicsOfFinding, TOPICS, TOPIC_SLUGS } from '../src/index.js';
import { DEFAULT_THEMES } from '../src/themes.js';

describe('the topic vocabulary', () => {
  it('is one fixed list of unique short slugs, each with a label, a meaning and a hue', () => {
    expect(TOPIC_SLUGS).toEqual(['k8s', 'cicd', 'cloud', 'network', 'dns-tls', 'security', 'database', 'observability', 'cost', 'access', 'release', 'incident', 'docs', 'management', 'other']);
    for (const t of TOPICS) {
      expect(t.slug).toMatch(/^[a-z0-9-]{2,16}$/);
      expect(t.label.length).toBeGreaterThan(1);
      expect(t.meaning.length).toBeGreaterThan(5);
      expect(t.hue).toBeGreaterThanOrEqual(0);
      expect(t.hue).toBeLessThan(360);
    }
  });
  it('every default triage theme lands on a topic', () => {
    for (const th of DEFAULT_THEMES) expect(TOPIC_SLUGS).toContain(topicOfTheme(th));
    expect(topicOfTheme('kubernetes workloads')).toBe('k8s');
    expect(topicOfTheme('red ci')).toBe('cicd');
    expect(topicOfTheme('certificates')).toBe('dns-tls');
    // a workspace's own theme goes through the keywords
    expect(topicOfTheme('helm charts')).toBe('k8s');
    expect(topicOfTheme('zzz')).toBeUndefined();
  });
});

describe('keyword rules', () => {
  it('English', () => {
    expect(topicsByKeywords('kubectl says the pod in namespace shop restarts')).toEqual(['k8s']);
    expect(topicsByKeywords('the pipeline is red, the runner died')).toEqual(['cicd']);
    expect(topicsByKeywords('the certificate of the domain expires')).toEqual(['dns-tls']);
    expect(topicsByKeywords('what are our priorities for the next quarter? roadmap meeting with the team')).toEqual(['management']);
    // short words are whole words: "city" is not CI, "pods" is not "podcast"
    expect(topicsByKeywords('which city has the best podcast')).toEqual([]);
  });
  it('Russian, with their endings', () => {
    expect(topicsByKeywords('почему падают поды в кластере?')).toEqual(['k8s']);
    expect(topicsByKeywords('сборка упала, раннер не отвечает')).toContain('cicd');
    expect(topicsByKeywords('какие сроки и приоритет, нужна встреча, обсудим бюджет и договор')).toEqual(['management']);
    expect(topicsByKeywords('Нужен доступ к репозиторию, права на запись')).toEqual(['access']);
    expect(topicsByKeywords('истекает сертификат домена')).toEqual(['dns-tls']);
    // "под" alone is "under", not a pod
    expect(topicsByKeywords('под нагрузкой всё хорошо')).toEqual([]);
  });
  it('at most three, the most hits first', () => {
    const t = topicsByKeywords('kubectl pod namespace helm; pipeline runner; dns; postgres backup; grafana alert; budget');
    expect(t).toHaveLength(3);
    expect(t[0]).toBe('k8s');
  });
});

describe('a finding or alert', () => {
  it('k8s from pod or namespace labels and Kube* names; incident for high and critical; TLS from cert alerts', () => {
    expect(topicsOfFinding({ kind: 'alert', key: 'f1', title: 'KubePodCrashLooping on web', data: { alert: 'KubePodCrashLooping', severity: 'critical', labels: { namespace: 'shop', pod: 'web-1' } } }, 'high'))
      .toEqual(['incident', 'k8s', 'observability']);
    expect(topicsOfFinding({ kind: 'alert', key: 'f2', title: 'CertificateExpiringSoon', data: { alert: 'CertificateExpiringSoon', severity: 'warning', labels: {} } }, 'medium'))
      .toEqual(['dns-tls', 'observability']);
    expect(topicsOfFinding({ kind: 'alert', key: 'f3', title: 'CI jobs fail', data: { alert: 'JobsFailing', severity: 'info', labels: { job_name: 'build' } } }, 'low')).toContain('cicd');
    expect(topicsOfFinding({ kind: 'bottleneck', key: 'approval-wait', title: 'Approvals wait 9 h', data: {} }, 'high')).toEqual(['incident', 'management']);
  });
});

describe('merging and the model line', () => {
  it('a person wins: added first, removed never; three at most; other only alone', () => {
    expect(mergeTopics(['k8s', 'cicd'], { added: ['management'], removed: ['cicd'] })).toEqual(['management', 'k8s']);
    expect(mergeTopics(['k8s', 'cicd', 'cloud'], { added: ['docs'], removed: [] })).toEqual(['docs', 'k8s', 'cicd']);
    expect(pickTopics([['other', 'k8s']])).toEqual(['k8s']);
    expect(pickTopics([['other', 'nope']])).toEqual(['other']);
  });
  it('takes the Topics line off an answer, only words of the vocabulary', () => {
    expect(takeTopics('All fine.\n\nTopics: management, docs, bogus')).toEqual({ text: 'All fine.', topics: ['management', 'docs'] });
    expect(takeTopics('No line here.')).toEqual({ text: 'No line here.', topics: [] });
  });
});
