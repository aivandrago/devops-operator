import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
// @ts-expect-error a plain .mjs script in hack/, no types
import { command, loadRepo, plan } from '../../../hack/affected-tests.mjs';

const ROOT = join(import.meta.dirname, '../../..');
const SCRIPT = join(ROOT, 'hack/affected-tests.mjs');

// a small copy of the real graph: resources ← policy ← core ← cli, state ← core
const repo = {
  packages: [
    { dir: 'packages/resources', name: '@x/resources', deps: [] },
    { dir: 'packages/state', name: '@x/state', deps: [] },
    { dir: 'packages/policy', name: '@x/policy', deps: ['@x/resources'] },
    { dir: 'packages/core', name: '@x/core', deps: ['@x/policy', '@x/resources', '@x/state'] },
    { dir: 'packages/cli', name: '@x/cli', deps: ['@x/core', '@x/policy', '@x/resources', '@x/state'] },
  ],
  tests: {
    'packages/resources/test/kinds.test.ts': '',
    'packages/state/test/contract.ts': "export const c = 1;",
    'packages/state/test/sqlite.test.ts': "import { c } from './contract.js';",
    'packages/state/test/memory.test.ts': "import { c } from './contract.js';",
    'packages/state/test/other.test.ts': '',
    'packages/policy/test/policy.test.ts': '',
    'packages/core/test/api.test.ts': '',
    'packages/core/test/discover-fixture.ts': 'export const f = 1;',
    'packages/core/test/discover.test.ts': "import { f } from './discover-fixture.js';",
    'packages/cli/test/serve.test.ts': "const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');",
    'packages/cli/test/install-files.test.ts': "const ROOT = join(import.meta.dirname, '../../..'); readdirSync(join(ROOT, 'docs'))",
    'packages/cli/test/connect-cmd.test.ts': "readFileSync(join(import.meta.dirname, '../../../docs/cli-credentials.md'))",
    'packages/cli/test/tui-world.ts': "const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');",
    'packages/cli/test/tui.test.ts': "import { world } from './tui-world.js';",
    'packages/cli/test/discover-api.test.ts': "import { f } from '../../core/test/discover-fixture.js';",
    'packages/cli/test/dd.ts': "type Page = import('playwright-core').Page;",
    'packages/cli/test/world-b.ts': 'export const w = 1;',
    'packages/cli/test/ui.browser.test.ts': "import { dd } from './dd.js'; const d = join(ROOT, 'docs');",
    'packages/cli/test/ui.inbox.browser.test.ts': "import { dd } from './dd.js'; import { w } from './world-b.js';",
    'packages/cli/test/ui.agents.browser.test.ts': "import { w } from './world-b.js'; '../../../examples/agents'",
    'packages/cli/test/__snapshots__/tui/inbox.txt': '',
    'packages/cli/test/fixtures/claude-transcript.jsonl': '',
    'packages/core/test/knowledge.test.ts': "files: [{ path: 'docs/a.md' }, { path: 'README.md' }]", // no repo-root path: not a reader
    'packages/cli/test/claude.test.ts': "readFileSync(join(import.meta.dirname, 'fixtures/claude-transcript.jsonl'))",
  },
};
const run = (changed: string[]) => command(plan(changed, repo));
const T = 'npx tsc -b';
const NB = "--exclude packages/cli/test/ui.browser.test.ts --exclude '**/*.browser.test.ts' --maxWorkers=4";
const groups = [
  "npx vitest run packages/cli/test/ui.browser.test.ts -t 'ui files|sign in' &",
  "npx vitest run packages/cli/test/ui.browser.test.ts -t 'connect a service' &",
  'npx vitest run packages/cli/test/ui.browser.test.ts -t chat: &',
  "npx vitest run packages/cli/test/ui.browser.test.ts -t 'two profiles' &",
].join(' ');
const par = (runs: string) => `${T} && { ${runs} r=0; for j in $(jobs -p); do wait $j || r=1; done; exit $r; }`;

describe('affected tests: FULL', () => {
  it.each([
    ['package.json'],
    ['package-lock.json'],
    ['tsconfig.json'],
    ['tsconfig.base.json'],
    ['vitest.config.ts'],
    ['.github/workflows/ci.yml'],
    ['.gitea/workflows/cluster-agent.yml'],
    ['hack/store-module.json'],
    ['hack/fetch-store-module.mjs'],
  ])('%s → FULL', (f) => {
    expect(run(['packages/core/src/api.ts', f])).toBe('FULL');
    expect(plan([f], repo).why.at(-1)).toMatch(/^FULL: /);
  });
  it('a folder under packages/ that is no workspace → FULL (graph unknown)', () => {
    expect(run(['packages/newpkg/src/a.ts'])).toBe('FULL');
  });
  it('a dependency on a package the graph does not know → FULL', () => {
    const bad = { ...repo, packages: [...repo.packages, { dir: 'packages/x', name: '@x/x', deps: ['@x/gone'] }] };
    expect(command(plan(['docs/a.md'], bad))).toBe('FULL');
  });
});

describe('affected tests: packages and dependents', () => {
  it('nothing changed → tsc only', () => {
    expect(run([])).toBe(T);
  });
  it('core source → core + cli, no browser files', () => {
    expect(run(['packages/core/src/api.ts'])).toBe(`${T} && npx vitest run packages/core/test/ packages/cli/test/ ${NB}`);
  });
  it('resources source → every package that depends on it, transitively', () => {
    expect(run(['packages/resources/templates/index.yaml'])).toBe(
      `${T} && npx vitest run packages/resources/test/ packages/policy/test/ packages/core/test/ packages/cli/test/ ${NB}`,
    );
  });
  it('state source → state, core, cli (not policy, not resources)', () => {
    expect(run(['packages/state/src/store.ts'])).toBe(`${T} && npx vitest run packages/state/test/ packages/core/test/ packages/cli/test/ ${NB}`);
  });
  it('cli UI code → cli with its browser files and the ui.browser.test.ts groups', () => {
    expect(run(['packages/cli/ui/index.html'])).toBe(
      par(`npx vitest run packages/cli/test/ --exclude packages/cli/test/ui.browser.test.ts --maxWorkers=4 & ${groups}`),
    );
    // the dashboard's TypeScript (built into ui/) is UI code too
    expect(run(['packages/cli/ui-src/space.ts'])).toBe(run(['packages/cli/ui/index.html']));
  });
  it('core source + cli UI → core and cli, browser files of cli', () => {
    const p = plan(['packages/core/src/api.ts', 'packages/cli/ui/agents.js'], repo);
    expect(p.dirs).toEqual(['packages/core', 'packages/cli']);
    expect(p.browserDirs).toEqual(['packages/cli']);
    expect(p.groups).toBe(true);
  });
  it('a Playwright config counts as browser code', () => {
    expect(plan(['packages/cli/src/serve.ts', 'packages/cli/playwright.config.ts'], repo).browserDirs).toEqual(['packages/cli']);
  });
});

describe('affected tests: test files and helpers', () => {
  it('a changed test file runs itself only', () => {
    expect(run(['packages/state/test/other.test.ts'])).toBe(`${T} && npx vitest run packages/state/test/other.test.ts ${NB}`);
  });
  it('a test file inside an affected package is not listed twice', () => {
    expect(run(['packages/core/src/a.ts', 'packages/cli/test/serve.test.ts'])).toBe(`${T} && npx vitest run packages/core/test/ packages/cli/test/ ${NB}`);
  });
  it('a changed browser test runs only that browser file', () => {
    expect(run(['packages/cli/test/ui.inbox.browser.test.ts'])).toBe(`${T} && npx vitest run packages/cli/test/ui.inbox.browser.test.ts --maxWorkers=4`);
  });
  it('a changed ui.browser.test.ts runs its groups', () => {
    expect(run(['packages/cli/test/ui.browser.test.ts'])).toBe(`${T} && { ${groups} r=0; for j in $(jobs -p); do wait $j || r=1; done; exit $r; }`);
  });
  it('a test helper runs the tests that import it, in other packages too', () => {
    expect(plan(['packages/state/test/contract.ts'], repo).files).toEqual(['packages/state/test/sqlite.test.ts', 'packages/state/test/memory.test.ts']);
    expect(plan(['packages/core/test/discover-fixture.ts'], repo).files).toEqual(['packages/core/test/discover.test.ts', 'packages/cli/test/discover-api.test.ts']);
  });
  it('a browser helper (Playwright) runs its browser importers and the groups', () => {
    const p = plan(['packages/cli/test/dd.ts'], repo);
    expect(p.browserFiles).toEqual(['packages/cli/test/ui.inbox.browser.test.ts']);
    expect(p.groups).toBe(true);
    expect(p.files).toEqual([]);
  });
  it('a helper only browser tests import is browser code too', () => {
    expect(plan(['packages/cli/test/world-b.ts'], repo).browserFiles).toEqual(['packages/cli/test/ui.inbox.browser.test.ts', 'packages/cli/test/ui.agents.browser.test.ts']);
  });
  it('a fixture runs the tests that name it', () => {
    expect(plan(['packages/cli/test/fixtures/claude-transcript.jsonl'], repo).files).toEqual(['packages/cli/test/claude.test.ts']);
  });
  it('a snapshot runs its test file', () => {
    expect(plan(['packages/cli/test/__snapshots__/tui/inbox.txt'], repo).files).toEqual(['packages/cli/test/tui.test.ts']);
  });
  it('a helper no test names → its package and dependents', () => {
    expect(plan(['packages/policy/test/unused.ts'], repo).dirs).toEqual(['packages/policy', 'packages/core', 'packages/cli']);
  });
});

describe('affected tests: docs and files outside packages', () => {
  it('docs only → the tests that read docs/ (no browser files) + tsc', () => {
    expect(run(['docs/settings.md', 'CHANGELOG.md'])).toBe(`${T} && npx vitest run packages/cli/test/install-files.test.ts ${NB}`);
    expect(run(['docs/cli-credentials.md'])).toBe(
      `${T} && npx vitest run packages/cli/test/install-files.test.ts packages/cli/test/connect-cmd.test.ts ${NB}`,
    );
  });
  it('a changelog.d entry nobody reads → tsc only', () => {
    expect(run(['changelog.d/123.md'])).toBe(T);
  });
  it('examples/ → the tests that read examples, also through a helper', () => {
    expect(plan(['examples/agents/main.yaml'], repo).files).toEqual(['packages/cli/test/serve.test.ts', 'packages/cli/test/tui.test.ts']);
  });
  it('--explain says why', () => {
    const why = plan(['packages/core/src/api.ts'], repo).why.join('\n');
    expect(why).toContain('packages/core/src/api.ts changed @x/core');
    expect(why).toContain('@x/cli depends on it');
    expect(plan(['docs/a.md'], repo).why.join('\n')).toContain('docs/a.md: the test reads docs');
    expect(plan(['changelog.d/1.md'], repo).why).toEqual(['changelog.d/1.md: no test reads it (tsc only)']);
  });
});

describe('affected tests: the script on this checkout', () => {
  const cli = (input: string, ...args: string[]) =>
    execFileSync(process.execPath, [SCRIPT, '--files', '-', ...args], { input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
  it('reads the real workspace graph', () => {
    const r = loadRepo(ROOT);
    const cliPkg = r.packages.find((p: { dir: string }) => p.dir === 'packages/cli');
    expect(cliPkg.deps).toContain('@devops-operator/core');
    expect(Object.keys(r.tests)).toContain('packages/cli/test/affected-tests.test.ts');
  });
  it('this script changed → this test file', () => {
    expect(cli('hack/affected-tests.mjs\n')).toBe(`${T} && npx vitest run packages/cli/test/affected-tests.test.ts ${NB}`);
  });
  it('the lockfile → FULL; a deleted test file is dropped', () => {
    expect(cli('package-lock.json\n')).toBe('FULL');
    expect(cli('packages/cli/test/gone-long-ago.test.ts\n')).toBe(T);
  });
});
