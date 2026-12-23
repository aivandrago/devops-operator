#!/usr/bin/env python3
"""Writes the parity fixtures (pollers/testdata/parity/*.json): what core assigns, what the services answer, and
(after `PARITY_REGEN=1 npx vitest run packages/core/test/poller-parity.test.ts`) what the TypeScript pollers pushed.
Run it from anywhere: python3 make.py. Regenerate `expected` with the TypeScript test afterwards."""
import json, os, random

HERE = os.path.dirname(os.path.abspath(__file__))
NOW = 1797933600000  # 2026-12-22T10:00:00Z
R = random.Random(7)
GT = 'gtk_' + 'a1b2c3d4e5f6' * 3  # a Gitea token
GITEA = 'https://git.example.com'
LOREM = ('The deploy of the api failed on the migration step. Logs show a lock wait timeout on the orders table; '
         'the job retried three times. Please look at the database and propose a fix as a pull request. ')


def iso(ms):
    import datetime
    return datetime.datetime.fromtimestamp(ms / 1000, datetime.timezone.utc).strftime('%Y-%m-%dT%H:%M:%S') + '+00:00'


def svc(method, url, status=200, json_=None, text=None, match=None, headers=None, times=None, error=None):
    e = {'method': method, 'url': url, 'status': status}
    if json_ is not None: e['json'] = json_
    if text is not None: e['text'] = text
    if match: e['match'] = match
    if headers: e['headers'] = headers
    if times: e['times'] = times
    if error: e['error'] = error
    return e


def assignment(intakes=(), sources=(), checks=(), egress=None):
    a = {'pod': 'dop-pollers-test-0', 'heartbeatMs': 15000, 'missed': 3, 'intakes': list(intakes), 'sources': list(sources), 'checks': list(checks)}
    if egress: a['egress'] = egress
    return a


def write(name, about, groups, assignments, services, cycles=1, step=60000, dns=None, kube=True):
    f = {'name': name, 'about': about, 'now': NOW, 'step': step, 'cycles': cycles, 'groups': groups,
         'assignments': assignments, 'services': services, 'dns': dns or {}, 'kube': kube, 'expected': None}
    p = os.path.join(HERE, f'{name}.json')
    if os.path.exists(p):
        f['expected'] = json.load(open(p)).get('expected')
    json.dump(f, open(p, 'w'), indent=1, sort_keys=False)
    open(p, 'a').write('\n')


# ------------------------------------------------------------------ gitea
def issue(repo, n, labels, body=True, pr=False, user='anna'):
    return {'id': 1000 + n, 'url': f'{GITEA}/api/v1/repos/{repo}/issues/{n}', 'html_url': f'{GITEA}/{repo}/issues/{n}', 'number': n,
            'user': {'id': 3, 'login': user, 'full_name': user.title(), 'email': f'{user}@example.com'}, 'original_author': '',
            'title': f'Issue {n}: {R.choice(["Deploy failed", "Disk 91% on node-2", "Rotate the cert", "Bump the provider"])}',
            'body': (LOREM * R.randint(1, 4)) if body else '', 'ref': '', 'assets': [],
            'labels': [{'id': i + 1, 'name': l, 'exclusive': False, 'is_archived': False, 'color': 'e11d21', 'description': '', 'url': ''} for i, l in enumerate(labels)],
            'milestone': None, 'assignee': None, 'assignees': None, 'state': 'open', 'is_locked': False, 'comments': R.randint(0, 9),
            'created_at': iso(NOW - 86400000 * n), 'updated_at': iso(NOW - 3600000), 'closed_at': None, 'due_date': None,
            'pull_request': {'merged': False, 'merged_at': None, 'draft': False, 'html_url': ''} if pr else None,
            'repository': {'id': 9, 'name': repo.split('/')[1], 'owner': repo.split('/')[0], 'full_name': repo}, 'pin_order': 0}


def gcomment(repo, cid, n, body, created, updated=None, user='boris'):
    return {'id': cid, 'html_url': f'{GITEA}/{repo}/issues/{n}#issuecomment-{cid}', 'pull_request_url': '',
            'issue_url': f'{GITEA}/{repo}/issues/{n}', 'user': {'id': 4, 'login': user}, 'original_author': '', 'original_author_id': 0,
            'body': body, 'assets': [], 'created_at': iso(created), 'updated_at': iso(updated or created)}


def gitea_intake(source, repo, labels, every=60000, comments=None, auth=None):
    x = {'id': f'intake:{source}', 'source': source, 'intake': source.split(':', 1)[1],
         'spec': {'type': 'gitea', 'repository': repo, 'labels': labels, 'connection': 'gitea-dop', 'everyMs': every},
         'auth': auth or json.dumps({'url': GITEA, 'token': GT}), 'everyMs': every}
    if comments: x['comments'] = comments
    return x


def gitea_cases():
    repo = 'acme/devops-operator'
    api = f'{GITEA}/api/v1/repos/{repo}'
    q = 'type=issues&state=open&labels=dop%2Cops'
    page1 = [issue(repo, n, ['dop'] if n % 3 else ['ops', 'later']) for n in range(1, 51)]
    page1[4] = issue(repo, 5, ['dop'], pr=True)          # a pull request: never a ticket
    page1[6] = issue(repo, 7, ['wontfix'])                 # a label Gitea dropped from the filter
    page1[8] = issue(repo, 9, ['DOP'], body=False)         # case ignored; no body
    page2 = [issue(repo, n, ['dop']) for n in range(51, 54)]
    since = NOW - 600000
    services = [
        svc('GET', f'{api}/issues?{q}&limit=50&page=1', json_=page1),
        svc('GET', f'{api}/issues?{q}&limit=50&page=2', json_=page2),
        # first look: each issue by itself
        svc('GET', f'{api}/issues/1/comments', json_=[
            gcomment(repo, 11, 1, 'Looks like the lock again.', NOW - 7200000),
            gcomment(repo, 12, 1, 'On it.\n\n<!-- devops-operator once=task-1-q1 -->', NOW - 7000000, user='dop-bot'),
            gcomment(repo, 13, 1, '  Edited later  ', NOW - 6000000, NOW - 1000000)]),
        svc('GET', f'{api}/issues/2/comments', status=404, json_={'message': 'issue does not exist'}),
        # known: one question for the repository since the cursor
        svc('GET', f'{api}/issues/comments?since=' + iso(since).replace('+00:00', '.000Z').replace(':', '%3A') + '&limit=50&page=1', json_=[
            gcomment(repo, 21, 4, 'Approved, go ahead', NOW - 300000),
            gcomment(repo, 22, 99, 'on an issue core does not ask about', NOW - 200000),
            gcomment(repo, 23, 6, 'old one, edited before the cursor', NOW - 900000, NOW - 700000),
            gcomment(repo, 24, 6, 'Second answer', NOW - 100000)]),
    ]
    other = 'acme/site'
    oapi = f'{GITEA}/api/v1/repos/{other}'
    services += [
        svc('GET', f'{oapi}/issues?type=issues&state=open&labels=dop&limit=50&page=1', status=500, text='<html>busy</html>', times=1),
        svc('GET', f'{oapi}/issues?type=issues&state=open&labels=dop&limit=50&page=1', json_=[issue(other, 3, ['dop'])]),
        svc('GET', f'{oapi}/issues/comments?since=2026-12-22T09%3A00%3A00.000Z&limit=50&page=1', json_=[]),
    ]
    write('gitea-intakes', 'two Gitea intakes: two pages, a pull request and an unlabelled issue skipped, first-look and since comments, a 5xx retried',
          ['intakes'], [assignment([
              gitea_intake('gitea:dop-devops-operator', repo, ['dop', 'ops'], comments={'firstLook': ['acme/devops-operator#1', 'acme/devops-operator#2', 'other/repo#1'], 'known': ['acme/devops-operator#4', 'ACME/devops-operator#6', 'acme/devops-operator#7'], 'since': since, 'at': NOW}),
              gitea_intake('gitea:dop-site', other, ['dop'], every=120000, comments={'firstLook': [], 'known': ['acme/site#3'], 'since': NOW - 3600000, 'at': NOW}),
          ])], services)

    e = 'acme/errors'
    eapi = f'{GITEA}/api/v1/repos/{e}'
    write('gitea-errors', 'Gitea answers that are not tickets: refused token, redirect, not JSON, a message with the token in it, no labels, no sign-in',
          ['intakes'], [assignment([
              gitea_intake('gitea:refused', e + '1', ['dop'], comments={'firstLook': ['acme/errors1#1'], 'known': [], 'since': 0, 'at': NOW}),
              gitea_intake('gitea:moved', e + '2', ['dop']),
              gitea_intake('gitea:html', e + '3', ['dop']),
              gitea_intake('gitea:leak', e + '4', ['dop']),
              gitea_intake('gitea:forbidden', e + '5', ['dop']),
              gitea_intake('gitea:nolabels', e + '6', []),
              gitea_intake('gitea:nosignin', e + '7', ['dop'], auth='not json'),
              gitea_intake('gitea:empty', e + '8', ['dop'], comments={'firstLook': [], 'known': ['acme/errors8#1'], 'since': NOW - 60000, 'at': NOW}),
          ])], [
              svc('GET', f'{eapi}1/issues?type=issues&state=open&labels=dop&limit=50&page=1', status=401, json_={'message': 'token is required'}),
              svc('GET', f'{eapi}1/issues/1/comments', status=401, json_={'message': 'token is required'}),
              svc('GET', f'{eapi}2/issues?type=issues&state=open&labels=dop&limit=50&page=1', status=301, text='', headers={'location': 'https://elsewhere.example.com/'}),
              svc('GET', f'{eapi}3/issues?type=issues&state=open&labels=dop&limit=50&page=1', text='<!DOCTYPE html><html><body>Sign in</body></html>'),
              svc('GET', f'{eapi}4/issues?type=issues&state=open&labels=dop&limit=50&page=1', status=422, json_={'message': f'invalid token {GT} for user'}),
              svc('GET', f'{eapi}5/issues?type=issues&state=open&labels=dop&limit=50&page=1', status=403, json_={'message': 'forbidden'}),
              svc('GET', f'{eapi}8/issues?type=issues&state=open&labels=dop&limit=50&page=1', text=''),
              svc('GET', f'{eapi}8/issues/comments?since=2026-12-22T09%3A59%3A00.000Z&limit=50&page=1', json_=[]),
          ])
    write('gitea-bad-repo', 'an intake whose repository is not owner/name: the TypeScript throws before it polls, so the whole round fails',
          ['intakes'], [assignment([gitea_intake('gitea:bad', 'acme/../x', ['dop'])])], [])


# ------------------------------------------------------------------ jira
JT = 'ATATT3xFfGF0' + 'Zk9' * 10


def adf(*paras):
    return {'type': 'doc', 'version': 1, 'content': [{'type': 'paragraph', 'content': [{'type': 'text', 'text': p}, {'type': 'hardBreak'}, {'type': 'mention', 'attrs': {'id': 'x', 'text': '@Anna'}}]} for p in paras]}


def jira_cases():
    site = 'https://acme.atlassian.net'
    jissue = lambda k, desc=True, rep=True: {'id': k, 'key': k, 'self': f'{site}/rest/api/3/issue/{k}', 'fields': {
        'summary': f'{k} the pipeline is red', 'description': adf('Build 812 failed.', 'See the log.') if desc else None,
        **({'reporter': {'accountId': '5b10ac8d82e05b22cc7d4ef5', 'displayName': 'Anna'}} if rep else {}),
        'status': {'name': 'To Do', 'statusCategory': {'key': 'new'}}, 'updated': '2026-12-22T09:30:00.000+0000', 'labels': ['dop']}}
    jc = lambda cid, body, created, updated=None, own=False: {'id': str(cid), 'author': {'accountId': 'acc-1', 'displayName': 'Boris'}, 'body': adf(body),
                                                             'created': created, 'updated': updated or created, **({'properties': [{'key': 'devops-operator', 'value': {'once': 'x'}}]} if own else {})}
    x = {'id': 'intake:jira:platform', 'source': 'jira:platform', 'intake': 'platform', 'spec': {'type': 'jira', 'site': site, 'jql': 'project = PLAT AND labels = dop', 'connection': 'jira'},
         'auth': f'ops@example.com:{JT}', 'everyMs': 60000,
         'comments': {'firstLook': ['PLAT-1'], 'known': ['PLAT-2', 'PLAT-3', 'bad key'], 'since': NOW - 600000, 'at': NOW}}
    services = [
        svc('POST', f'{site}/rest/api/3/search/jql', match='"project = PLAT AND labels = dop"', json_={'issues': [jissue('PLAT-1'), jissue('PLAT-2', desc=False)], 'nextPageToken': 'tok-2', 'isLast': False}, times=1),
        svc('POST', f'{site}/rest/api/3/search/jql', match='"tok-2"', json_={'issues': [jissue('PLAT-3', rep=False)], 'isLast': True}),
        svc('GET', f'{site}/rest/api/3/issue/PLAT-1/comment?orderBy=-created&maxResults=50&expand=properties', json_={'comments': [
            jc(101, 'first', '2026-12-22T08:00:00.000+0000'), jc(102, 'ours', '2026-12-22T08:10:00.000+0000', own=True), jc(103, 'edited', '2026-12-22T08:20:00.000+0000', '2026-12-22T09:55:00.000+0000')], 'total': 3}),
        svc('POST', f'{site}/rest/api/3/search/jql', match='updated >=', status=400, json_={'errorMessages': ["An issue with key 'PLAT-3' does not exist for field 'key'."]}),
        svc('GET', f'{site}/rest/api/3/issue/PLAT-2/comment?orderBy=-created&maxResults=50&expand=properties', json_={'comments': [jc(201, 'new answer', '2026-12-22T09:58:00.000Z'), jc(202, 'old', '2026-12-21T09:58:00.000Z')]}),
        svc('GET', f'{site}/rest/api/3/issue/PLAT-3/comment?orderBy=-created&maxResults=50&expand=properties', status=404, json_={'errorMessages': ['Issue does not exist']}),
    ]
    bad = dict(x, id='intake:jira:refused', source='jira:refused', comments=None)
    bad['spec'] = dict(x['spec'], site='https://refused.atlassian.net')
    del bad['comments']
    html = dict(bad, id='intake:jira:html', source='jira:html')
    html['spec'] = dict(x['spec'], site='https://html.atlassian.net')
    services += [
        svc('POST', 'https://refused.atlassian.net/rest/api/3/search/jql', status=401, json_={'errorMessages': ['You are not authorized'], 'errors': {'jql': 'bad'}}),
        svc('POST', 'https://html.atlassian.net/rest/api/3/search/jql', text='<html><body>Atlassian maintenance in progress</body></html>'),
    ]
    write('jira-intake', 'a Jira intake: two pages by nextPageToken, ADF to text, comments with the changed-issues search refused (400) and an issue gone; a 401 and an HTML answer',
          ['intakes'], [assignment([x, bad, html])], services)


# ------------------------------------------------------------------ linear
LT = 'lin_api_' + 'Q' * 40


def linear_cases():
    node = lambda k, d=True, c='email': {'identifier': k, 'title': f'{k}: renew the TLS cert', 'description': 'It expires on Friday.' if d else None,
                                         'creator': {'email': 'anna@example.com', 'name': 'Anna'} if c == 'email' else ({'name': 'Anna'} if c == 'name' else None)}
    x = {'id': 'intake:linear:ops', 'source': 'linear:ops', 'intake': 'ops', 'spec': {'type': 'linear', 'teams': ['OPS'], 'labels': ['dop'], 'project': 'OPS', 'connection': 'linear'},
         'auth': f' {LT} ', 'everyMs': 60000, 'comments': {'firstLook': ['OPS-1'], 'known': ['OPS-2', 'ENG-7'], 'since': NOW - 600000, 'at': NOW}}
    api = 'https://api.linear.app/graphql'
    services = [
        svc('POST', api, match='"first":50,"after":null', json_={'data': {'issues': {'nodes': [node('OPS-1'), node('OPS-2', d=False, c='name')], 'pageInfo': {'hasNextPage': True, 'endCursor': 'c2'}}}}, headers={}),
        svc('POST', api, match='"after":"c2"', json_={'data': {'issues': {'nodes': [node('OPS-3', c=None)], 'pageInfo': {'hasNextPage': False, 'endCursor': 'c3'}}}}),
        svc('POST', api, match='query Said', json_={'data': {'comments': {'nodes': [
            {'id': 'c-1', 'body': ' yes ', 'createdAt': '2026-12-22T09:55:00.000Z', 'editedAt': None, 'issue': {'identifier': 'OPS-1'}, 'user': {'name': 'Boris'}, 'externalUser': None, 'botActor': None},
            {'id': 'c-2', 'body': 'from Slack', 'createdAt': '2026-12-22T09:50:00.000Z', 'editedAt': '2026-12-22T09:59:00.000Z', 'issue': {'identifier': 'OPS-2'}, 'user': None, 'externalUser': {'name': 'Slack user'}, 'botActor': None},
            {'id': 'c-3', 'body': 'orphan', 'createdAt': '2026-12-22T09:40:00.000Z', 'issue': None}], 'pageInfo': {'hasNextPage': False, 'endCursor': None}}}}),
    ]
    refused = {'id': 'intake:linear:refused', 'source': 'linear:refused', 'intake': 'refused', 'spec': {'type': 'linear', 'labels': ['dop'], 'assignee': 'me'}, 'auth': 'oauth-token-' + 'z' * 30, 'everyMs': 60000}
    nosel = {'id': 'intake:linear:none', 'source': 'linear:none', 'intake': 'none', 'spec': {'type': 'linear'}, 'auth': LT, 'everyMs': 60000}
    services.insert(0, svc('POST', api, match='"isMe"', status=400, json_={'errors': [{'message': 'Authentication required', 'extensions': {'code': 'AUTHENTICATION_ERROR', 'userPresentableMessage': 'Your key was revoked'}}]}))
    write('linear-intake', 'a Linear intake: two pages, comments of several teams, a revoked key, an intake that selects nothing',
          ['intakes'], [assignment([x, refused, nosel])], services)


# ------------------------------------------------------------------ alertmanager
def alert(fp, name, sev='warning', state='active', extra=None, gen=True):
    a = {'annotations': {'summary': f'{name} on node-{R.randint(1, 3)}', 'description': 'More than 90% used for 15 minutes.', 'runbook_url': 'https://runbooks.example.com/' + name},
         'endsAt': '2026-12-22T10:15:00.000Z', 'fingerprint': fp, 'receivers': [{'name': 'dop'}], 'startsAt': '2026-12-22T09:12:34.567891234Z',
         'status': {'inhibitedBy': [], 'silencedBy': [], 'state': state}, 'updatedAt': '2026-12-22T09:59:00.000Z',
         'labels': {'alertname': name, 'severity': sev, 'instance': '10.0.0.7:9100', 'job': 'node', 'namespace': 'monitoring', 'prometheus': 'monitoring/k8s'}}
    if gen: a['generatorURL'] = 'http://prometheus.example.com/graph?g0.expr=' + 'node_filesystem_avail_bytes%20%2F%20node_filesystem_size_bytes%20%3C%200.1' + '&g0.tab=1'
    if extra: a.update(extra)
    return a


def am_cases():
    alerts = [alert(f'{i:016x}', n, s) for i, (n, s) in enumerate([('DiskSpaceHigh', 'warning'), ('KubePodCrashLooping', 'critical'), ('TargetDown', 'warning'), ('Watchdog', 'none')])]
    alerts += [
        alert('not-a-print!', 'Bad'),                                  # fingerprint not alphanumeric: dropped
        alert('abc123', '', extra={'labels': {'severity': 'critical'}}),  # no alertname: dropped
        alert('def456', 'Suppressed', state='suppressed'),             # not active: dropped
        alert('0a0b', 'NoStart', extra={'startsAt': 'yesterday', 'generatorURL': 'not a url'}),
        alert('0c0d', 'Many', extra={'labels': dict({'alertname': 'Many', '1': 'x', 'bad-name': 'y', 'long': 'z' * 400}, **{f'l{i}': str(i) for i in range(70)})}),
        alert('0e0f', 'NoGen', gen=False, extra={'annotations': {'summary': 5, 'ok': 'yes'}}),
        'not an object', None,
    ]
    src = lambda name, url, **auth: {'id': f'source:{name}', 'source': name, 'everyMs': 60000, 'mark': f'{name}-1', 'alertmanager': dict({'url': url}, **auth)}
    AMP = 'am-password-' + 'p' * 20
    services = [
        svc('GET', 'https://am.example.com/api/v2/alerts?active=true&silenced=false&inhibited=false', json_=alerts),
        svc('GET', 'https://am-refused.example.com/api/v2/alerts?active=true&silenced=false&inhibited=false', status=401, text='Unauthorized'),
        svc('GET', 'https://am-moved.example.com/x/api/v2/alerts?active=true&silenced=false&inhibited=false', status=302, text=''),
        svc('GET', 'https://am-404.example.com/api/v2/alerts?active=true&silenced=false&inhibited=false', status=404, text='404 page not found'),
        svc('GET', 'https://am-500.example.com/api/v2/alerts?active=true&silenced=false&inhibited=false', status=503, text='busy'),
        svc('GET', 'https://am-html.example.com/api/v2/alerts?active=true&silenced=false&inhibited=false', text='<html></html>'),
        svc('GET', 'https://am-obj.example.com/api/v2/alerts?active=true&silenced=false&inhibited=false', json_={'status': 'success'}),
        svc('GET', 'https://am-down.example.com/api/v2/alerts?active=true&silenced=false&inhibited=false', error={'code': 'ECONNREFUSED'}),
        svc('GET', 'https://am-slow.example.com/api/v2/alerts?active=true&silenced=false&inhibited=false', error={'timeout': True}),
    ]
    write('alertmanager-sources', 'Alertmanager sources: alerts checked and capped, generator expressions, every kind of failing answer',
          ['sources'], [assignment(sources=[
              src('alerts', 'https://am.example.com/', user='dop', password=AMP),
              src('am-refused', 'https://am-refused.example.com', token='am-bearer-' + 't' * 30),
              src('am-moved', 'https://am-moved.example.com/x'), src('am-404', 'https://am-404.example.com'), src('am-500', 'https://am-500.example.com'),
              src('am-html', 'https://am-html.example.com'), src('am-obj', 'https://am-obj.example.com'), src('am-down', 'https://am-down.example.com'),
              src('am-slow', 'https://am-slow.example.com'),
          ])], services)


# ------------------------------------------------------------------ kube operators
OPS = {
    'alert': ('Alert Operator', 'alerts.hypersurgery.dev', 'v1', ['alertscopes', 'alertrules'], []),
    'skt': ('SKT Operator', 'skt.hypersurgery.dev', 'v1alpha1', ['tuningpolicies', 'tuningexperiments', 'nodetuningstates'], ['nodetuningstates']),
    'finops': ('FinOps Operator', 'finops.hypersurgery.dev', 'v1alpha1', ['costreports', 'pricebooks', 'nodeinventories'], ['pricebooks', 'nodeinventories']),
    'ward': ('Ward Operator', 'ward.hypersurgery.dev', 'v1alpha1', ['securityreports', 'securityfindings'], []),
}


def kobj(kind, name, ns='hypersurgery', spec=None, status=None):
    return {'apiVersion': 'x/v1', 'kind': kind, 'metadata': {'name': name, 'namespace': ns, 'uid': f'{R.getrandbits(64):016x}-{R.getrandbits(32):08x}', 'resourceVersion': str(R.randint(10000, 999999)),
            'generation': R.randint(1, 9), 'creationTimestamp': '2026-12-20T10:00:00Z', 'labels': {'app.kubernetes.io/managed-by': 'operator'},
            'managedFields': [{'manager': 'operator', 'operation': 'Update', 'apiVersion': 'x/v1', 'time': '2026-12-22T09:00:00Z', 'fieldsType': 'FieldsV1', 'fieldsV1': {'f:status': {'f:conditions': {}}}}]},
            'spec': spec or {}, 'status': status or {}}


def kube_cases():
    ksrc = lambda t: {'id': f'source:{t}-cluster', 'source': f'{t}-cluster', 'everyMs': 300000, 'mark': f'{t}-cluster-mark-1',
                      'kube': dict(zip(['title', 'group', 'version', 'plurals'], OPS[t][:4]), **({'optional': OPS[t][4]} if OPS[t][4] else {}))}
    lst = lambda items, cont=None: {'apiVersion': 'v1', 'kind': 'List', 'metadata': {'resourceVersion': '123', **({'continue': cont} if cont else {})}, 'items': items}
    rules = [kobj('AlertRule', f'rule-{i}', spec={'expr': f'up{{job="j{i}"}} == 0', 'for': '5m', 'severity': R.choice(['warning', 'critical'])},
                  status={'grade': R.choice(['noise', 'never-fires', 'ok', 'no-owner']), 'fired30d': R.randint(0, 300), 'conditions': [{'type': 'Graded', 'status': 'True', 'lastTransitionTime': '2026-12-22T09:00:00Z', 'reason': 'History', 'message': 'graded on 30 days'}]}) for i in range(620)]
    findings = [kobj('SecurityFinding', f'finding-{i}', spec={'check': f'NET-00{i % 9}', 'severity': R.choice(['low', 'medium', 'high', 'critical']), 'resource': {'kind': 'Deployment', 'namespace': 'hypersurgery', 'name': f'app-{i}'}},
                     status={'reachable': R.choice([True, False]), 'rank': i, 'message': 'Pods of this workload accept traffic from any namespace. ' * 3}) for i in range(47)]
    base = 'kube:'
    g = lambda t, p, q='?limit=500': f'{base}/apis/{OPS[t][1]}/{OPS[t][2]}/{p}{q}'
    services = [
        svc('GET', g('alert', 'alertscopes'), json_=lst([kobj('AlertScope', 'main', spec={'prometheus': {'url': 'http://prometheus-operated.monitoring.svc:9090'}}, status={'rules': 620, 'lastRun': '2026-12-22T09:00:00Z'})])),
        svc('GET', g('alert', 'alertrules'), json_=lst(rules[:500], 'eyJ2IjoibWV0YS5rOHMuaW8vdjEiLCJydiI6MTIzLCJzdGFydCI6InJ1bGUtNDk5XHUwMDAwIn0=')),
        svc('GET', g('alert', 'alertrules', '?limit=500&continue=eyJ2IjoibWV0YS5rOHMuaW8vdjEiLCJydiI6MTIzLCJzdGFydCI6InJ1bGUtNDk5XHUwMDAwIn0%3D'), json_=lst(rules[500:])),
        svc('GET', g('skt', 'tuningpolicies'), json_=lst([kobj('TuningPolicy', 'pool-a', spec={'mode': 'observe', 'nodeSelector': {'pool': 'a'}}, status={'nodes': 3, 'recommendations': [{'sysctl': 'net.core.somaxconn', 'from': 4096, 'to': 32768}]})])),
        svc('GET', g('skt', 'tuningexperiments'), json_=lst([])),
        svc('GET', g('skt', 'nodetuningstates'), status=404, json_={'kind': 'Status', 'status': 'Failure', 'reason': 'NotFound', 'code': 404}),
        svc('GET', g('finops', 'costreports'), json_=lst([kobj('CostReport', 'cluster', spec={'currency': 'EUR', 'window': '30d'}, status={'total': 412.37, 'idle': 98.2, 'byNamespace': {f'ns-{i}': round(R.random() * 50, 2) for i in range(25)}})])),
        svc('GET', g('finops', 'pricebooks'), status=403, json_={'kind': 'Status', 'code': 403}),
        svc('GET', g('finops', 'nodeinventories'), json_=lst([kobj('NodeInventory', f'node-{i}', status={'cpu': 8, 'memoryGi': 32, 'priced': False}) for i in range(3)])),
        svc('GET', g('ward', 'securityreports'), json_=lst([kobj('SecurityReport', 'cluster', status={'score': 72, 'critical': 3, 'high': 4, 'medium': 5, 'low': 28, 'total': 47})])),
        svc('GET', g('ward', 'securityfindings'), json_=lst(findings)),
    ]
    write('kube-operators', 'the four operator sources of a live cluster: hundreds of objects, a continue token, optional kinds absent (404, 403)',
          ['sources'], [assignment(sources=[ksrc('alert'), ksrc('skt'), ksrc('finops'), ksrc('ward')])], services)
    sub = {'id': 'source:subnet-cluster', 'source': 'subnet-cluster', 'everyMs': 300000, 'mark': 'm', 'kube': {'title': 'Subnet Operator', 'group': 'network.hypersurgery.dev', 'version': 'v1', 'plurals': ['networkscopes', 'networks'], 'optional': []}}
    sub2 = dict(sub, id='source:subnet-two', source='subnet-two', kube=dict(sub['kube'], group='other.hypersurgery.dev'))
    sub3 = dict(sub, id='source:subnet-three', source='subnet-three', kube=dict(sub['kube'], group='third.hypersurgery.dev'))
    write('kube-errors', 'operator sources that cannot be read: not installed, no rights, a 500, an API that does not answer',
          ['sources'], [assignment(sources=[sub, sub2, sub3, dict(sub, id='source:down', source='down', kube=dict(sub['kube'], group='down.hypersurgery.dev'))])], [
              svc('GET', f'{base}/apis/network.hypersurgery.dev/v1/networkscopes?limit=500', status=404, json_={'code': 404}),
              svc('GET', f'{base}/apis/other.hypersurgery.dev/v1/networkscopes?limit=500', json_=lst([])),
              svc('GET', f'{base}/apis/other.hypersurgery.dev/v1/networks?limit=500', status=403, json_={'code': 403}),
              svc('GET', f'{base}/apis/third.hypersurgery.dev/v1/networkscopes?limit=500', status=500, json_={'code': 500}),
              svc('GET', f'{base}/apis/down.hypersurgery.dev/v1/networkscopes?limit=500', error={'message': 'the Kubernetes API did not answer in 20 s'}),
          ])
    write('kube-none', 'an operator source given to a pod without a service account token', ['sources'], [assignment(sources=[sub])], [], kube=False)


# ------------------------------------------------------------------ checks
GH = 'ghp_' + 'G' * 36


def checks_cases():
    gh_in = {'base': 'https://api.github.com', 'headers': {'Authorization': f'Bearer {GH}', 'Accept': 'application/vnd.github+json'}}
    jira_in = {'base': 'https://acme.atlassian.net/', 'headers': {'Authorization': 'Basic ' + 'b3BzQGV4YW1wbGUuY29tOnNlY3JldHRva2VuMTIz'}}
    c = lambda n, kind, spec, sign=None: dict({'id': f'watch:{kind}', 'watch': n, 'kind': kind, 'spec': spec, 'deadline': NOW + 3600000}, **({'signIn': sign} if sign else {}))
    run = lambda name, status, concl=None: {'id': R.randint(1, 10**9), 'name': name, 'status': status, 'conclusion': concl, 'head_sha': 'abc1234def'}
    checks = [
        c(1, 'github-checks', {'repo': 'acme/api', 'pr': '812'}, gh_in),
        c(2, 'github-checks', {'repo': 'acme/api', 'sha': 'abc1234def'}, gh_in),
        c(3, 'github-checks', {'repo': 'acme/web', 'sha': 'ffff000'}, gh_in),
        c(4, 'github-checks', {'repo': 'acme/gone', 'pr': '1'}, gh_in),
        c(5, 'github-checks', {'repo': 'acme/empty', 'sha': '1234567'}),
        c(6, 'jira-status', {'key': 'PLAT-101', 'status': 'Done'}, jira_in),
        c(7, 'jira-status', {'key': 'PLAT-102', 'status': 'Done'}, jira_in),
        c(8, 'jira-status', {'key': 'PLAT-103', 'status': 'Done'}, jira_in),
        c(9, 'jira-status', {'key': 'PLAT-104', 'status': 'Done'}),
        c(10, 'http', {'url': 'https://status.example.com/health', 'code': '2xx'}),
        c(11, 'http', {'url': 'https://status.example.com/ready', 'code': '204'}),
        c(12, 'http', {'url': 'https://old.example.com/', 'code': '2xx'}),
        c(13, 'http', {'url': 'https://down.example.com/', 'code': '2xx'}),
        c(14, 'http', {'url': f'https://api.github.com/repos/acme/api?access_token={GH}', 'code': '2xx'}, gh_in),
        c(15, 'dns', {'name': 'status.example.com', 'type': 'CNAME', 'value': 'edge.example.net'}),
        c(16, 'dns', {'name': 'www.example.com', 'type': 'A', 'value': '203.0.113.9'}),
        c(17, 'dns', {'name': 'new.example.com', 'type': 'A', 'value': '203.0.113.10'}),
        c(18, 'until', {'at': '2026-12-22T09:00:00.000Z'}),
        c(19, 'teleport', {'x': 1}),
    ]
    services = [
        svc('GET', 'https://api.github.com/repos/acme/api/pulls/812', json_={'number': 812, 'state': 'open', 'head': {'sha': 'abc1234def', 'ref': 'fix'}}),
        svc('GET', 'https://api.github.com/repos/acme/api/commits/abc1234def/check-runs?per_page=100', json_={'total_count': 3, 'check_runs': [run('lint', 'completed', 'success'), run('test', 'completed', 'success'), run('build', 'completed', 'skipped')]}),
        svc('GET', 'https://api.github.com/repos/acme/web/commits/ffff000/check-runs?per_page=100', json_={'total_count': 3, 'check_runs': [run('lint', 'completed', 'failure'), run('e2e', 'in_progress'), run('test', 'completed', 'timed_out')]}),
        svc('GET', 'https://api.github.com/repos/acme/gone/pulls/1', status=404, json_={'message': 'Not Found'}),
        svc('GET', 'https://api.github.com/repos/acme/empty/commits/1234567/check-runs?per_page=100', json_={'total_count': 0, 'check_runs': []}),
        svc('GET', 'https://acme.atlassian.net/rest/api/3/issue/PLAT-101?fields=status', json_={'fields': {'status': {'name': 'done', 'statusCategory': {'key': 'done'}}}}),
        svc('GET', 'https://acme.atlassian.net/rest/api/3/issue/PLAT-102?fields=status', json_={'fields': {'status': {'name': "Won't do", 'statusCategory': {'key': 'done'}}}}),
        svc('GET', 'https://acme.atlassian.net/rest/api/3/issue/PLAT-103?fields=status', json_={'fields': {'status': {'name': 'In Progress', 'statusCategory': {'key': 'indeterminate'}}}}),
        svc('GET', 'https://status.example.com/health', json_={'ok': True}),
        svc('GET', 'https://status.example.com/ready', status=200, text='ready'),
        svc('GET', 'https://old.example.com/', status=301, text='', headers={'location': 'https://new.example.com/'}),
        svc('GET', 'https://down.example.com/', error={'code': 'ENOTFOUND'}),
        svc('GET', f'https://api.github.com/repos/acme/api?access_token={GH}', status=401, json_={'message': 'Bad credentials'}),
    ]
    dns = {'status.example.com CNAME': ['edge.example.net.'], 'www.example.com A': ['203.0.113.7', '203.0.113.8']}
    write('checks', 'the looks of the waits: CI checks green, red, pending, gone; Jira status reached, ended otherwise, not yet, no site; HTTP; DNS; the clock; an unknown kind; sign-ins only to their own origin',
          ['checks'], [assignment(checks=checks)], services, dns=dns)


# ------------------------------------------------------------------ rounds, marks, egress
def rounds_cases():
    repo = 'acme/ops'
    api = f'{GITEA}/api/v1/repos/{repo}'
    i = gitea_intake('gitea:gitea-ops', repo, ['dop'], every=120000)
    s1 = {'id': 'source:ward-cluster', 'source': 'ward-cluster', 'everyMs': 300000, 'mark': 'ward-1', 'kube': {'title': 'Ward Operator', 'group': 'ward.hypersurgery.dev', 'version': 'v1alpha1', 'plurals': ['securityreports']}}
    s2 = dict(s1, mark='ward-2')
    eg = {'url': 'http://dop-egress.example.svc:3128', 'user': 'poller-dop-pollers-test-0', 'token': 'egress-token-' + 'e' * 30}
    write('rounds', 'four rounds a minute apart through the egress proxy: an intake polled every 2 min, a source read again at once when its settings (mark) change, a poller that leaves and comes back',
          ['intakes', 'sources'], [
              assignment([i], [s1], egress=eg),
              assignment([i], [s1], egress=eg),
              assignment([i], [s2], egress=eg),
              assignment([], [s2], egress=eg),
              assignment([i], [s2], egress=eg),
          ], [
              svc('GET', f'{api}/issues?type=issues&state=open&labels=dop&limit=50&page=1', json_=[issue(repo, 1, ['dop'])]),
              svc('GET', 'kube:/apis/ward.hypersurgery.dev/v1alpha1/securityreports?limit=500', json_={'items': [kobj('SecurityReport', 'cluster', status={'score': 72})], 'metadata': {}}),
          ], cycles=5)


if __name__ == '__main__':
    gitea_cases(); jira_cases(); linear_cases(); am_cases(); kube_cases(); checks_cases(); rounds_cases()
    print('written to', HERE)
