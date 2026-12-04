// Syntax-checks every module in src/ with `node --check` (works on Windows, macOS and Linux).
import { readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';

const src = join(dirname(fileURLToPath(import.meta.url)), '..', 'src');
let failed = 0;
for (const f of readdirSync(src).filter((n) => n.endsWith('.js'))) {
  const r = spawnSync(process.execPath, ['--check', join(src, f)], { encoding: 'utf8' });
  if (r.status !== 0) { failed++; console.error('FAIL', f, '\n' + r.stderr); } else console.log('ok  ', f);
}
process.exit(failed ? 1 : 0);
