/** The examples (workspace acme) plus some documents, loaded as one catalogue: for the tests of credentials by reference. */
import { cpSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { API_VERSION, loadCatalogue, toYaml } from '@devops-operator/resources';

export function loadCatalogueFromDocs(docs: Record<string, unknown>[]) {
  const dir = mkdtempSync(join(tmpdir(), 'dop-cli-cat-'));
  cpSync(join(import.meta.dirname, '../../../examples/agents'), dir, { recursive: true });
  writeFileSync(join(dir, 'zz-cli-creds.yaml'), docs.map((d) => toYaml({ apiVersion: API_VERSION, ...d })).join('---\n'));
  return loadCatalogue(dir);
}
