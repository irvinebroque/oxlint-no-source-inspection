import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';

const root = resolve(import.meta.dirname, '..');
const pluginPath = join(root, 'src', 'index.mjs');
const oxlintBin =
  process.env.OXLINT_BIN ??
  (existsSync(join(root, 'node_modules/.bin/oxlint'))
    ? join(root, 'node_modules/.bin/oxlint')
    : 'oxlint');

function runOxlint(t, fixtures, options) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'oxlint-no-source-inspection-')));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));

  const configPath = join(cwd, '.oxlintrc.json');
  const ruleEntry = options === undefined ? 'error' : ['error', options];
  writeFileSync(
    configPath,
    JSON.stringify({
      categories: { correctness: 'off' },
      jsPlugins: [pluginPath],
      rules: {
        'oxlint-no-source-inspection/no-source-inspection': ruleEntry,
      },
    }),
  );

  for (const [file, source] of Object.entries(fixtures)) {
    const fullPath = join(cwd, file);
    mkdirSync(dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, source);
  }

  const result = spawnSync(oxlintBin, ['-c', configPath, '-f', 'json', ...Object.keys(fixtures)], {
    cwd,
    encoding: 'utf8',
  });
  assert.ifError(result.error);
  assert.ok([0, 1].includes(result.status), result.stderr || result.stdout);
  return JSON.parse(result.stdout).diagnostics;
}

test('flags source reads via aliases, helpers, loops, streams, and ?raw imports while allowing data fixtures and normal imports', (t) => {
  const rejected = {
    'test/alias.test.ts':
      "import { readFile as read } from 'node:fs/promises'; read(new URL('../../src/code.ts', import.meta.url));",
    'test/namespace.test.ts': "const file = join('..', 'src', 'app.tsx'); fs.readFileSync(file);",
    'test/bound.test.ts': "const { readFileSync: read } = require('node:fs'); read('route.astro');",
    'test/stream.test.ts': "createReadStream('../src/styles.scss');",
    'test/var-alias.test.ts': "const read = fs.readFileSync; read('../src/main.css');",
    'test/dynamic.test.ts': 'readFile(new URL(`../../src/${page}`, import.meta.url));',
    'test/mutable.test.ts':
      "function load(file) { let path = 'data.json'; path = file; readFile(path); } load('widget.tsx');",
    'test/shadowed.test.ts':
      "const path = 'report.json'; function load(path) { readFile(path); } load('widget.tsx');",
    'test/mixed.test.ts':
      "function load(file) { readFile('metadata.json'); readFile(file); } load('widget.tsx');",
    'test/helper.test.ts': "const load = (file) => readFile(file); load('widget.tsx');",
    'test/list.test.ts': "for (const file of await files('../../src')) readFile(file);",
    'test/raw.test.ts': "import route from '../src/route.ts?raw';",
    'test/import.test.ts': "import('../src/template.astro?raw');",
  };
  const accepted = {
    'test/report.test.ts':
      "function collect(files) { const path = resolve(dir, 'phases.jsonl'); readFile(path); } collect(['widget.tsx']);",
    'test/normal.test.ts':
      "import { handler } from '../src/route.ts'; assert.match(await handler(), /output/);",
    'test/sql.test.ts':
      "const base = new URL('../../src/', import.meta.url); readFile(new URL(`${variant}.sql`, base));",
    'test/binary.test.ts':
      "const path = new URL('../../src/lib/maps/surface.bin', import.meta.url); await readFile(path);",
    'test/fixtures.test.ts':
      "readFile(new URL(`../../queries/src/${file}.sql`, import.meta.url)); readFile('../../src/logo.svg'); readFile('package.json'); readFile(join('src', 'fixtures', 'case.json'));",
    'test/output.test.ts':
      "import records from '../src/examples/search.json?raw'; readFile('public/api/openapi.json');",
  };

  const diagnostics = runOxlint(t, { ...rejected, ...accepted });
  assert.deepEqual(new Set(diagnostics.map((d) => d.filename)), new Set(Object.keys(rejected)));
  for (const diagnostic of diagnostics) {
    assert.equal(diagnostic.code, 'oxlint-no-source-inspection(no-source-inspection)');
    assert.match(
      diagnostic.message,
      /^Test observable behavior or enforce syntax in Oxlint\. For indispensable source inspection, configure a reviewed exception with signature [a-f0-9]{64}\.$/u,
    );
  }
});

test('verifies SHA-256 exception signatures, rejects mutations and blank reasons, and flags stale exceptions', (t) => {
  const file = 'test/inline-script.test.ts';
  const original = `
    import assert from 'node:assert/strict';
    import { readFileSync } from 'node:fs';
    const source = readFileSync(new URL('../src/base.astro', import.meta.url), 'utf8');
    const match = source.match(/<script>([\\s\\S]+)<\\/script>/u);
    assert.ok(match);
  `;

  // 1. Without an exception, rule reports the exact SHA-256 signature.
  const initial = runOxlint(t, { [file]: original });
  assert.equal(initial.length, 1);
  const signatureMatch = /signature ([a-f0-9]{64})\.$/u.exec(initial[0].message);
  assert.ok(signatureMatch, initial[0].message);
  const signature = signatureMatch[1];

  // 2. With a matching signature and non-empty reason, the file passes.
  const approvedOptions = {
    exceptions: {
      [file]: {
        signature,
        reason: 'Extracts the inline browser bootstrap script to execute in a VM.',
      },
    },
  };
  assert.deepEqual(runOxlint(t, { [file]: original }, approvedOptions), []);

  // 3. Whitespace-only reason is rejected even with a matching signature.
  const blankReason = runOxlint(
    t,
    { [file]: original },
    { exceptions: { [file]: { signature, reason: '   ' } } },
  );
  assert.equal(blankReason.length, 1);
  assert.match(blankReason[0].message, /Test observable behavior/u);

  // 4. Adding a second source read invalidates the pinned signature.
  const extraRead =
    original + "\nreadFileSync(new URL('../src/other.ts', import.meta.url), 'utf8');";
  const extraReadDiagnostics = runOxlint(t, { [file]: extraRead }, approvedOptions);
  assert.equal(extraReadDiagnostics.length, 1);
  assert.match(extraReadDiagnostics[0].message, /Test observable behavior/u);
  assert.ok(!extraReadDiagnostics[0].message.includes(signature));

  // 5. Adding a new string/regex assertion invalidates the pinned signature.
  const extraAssertion = original.replace(
    'assert.ok(match);',
    'assert.match(source, /newContract/); assert.ok(match);',
  );
  const extraAssertionDiagnostics = runOxlint(t, { [file]: extraAssertion }, approvedOptions);
  assert.equal(extraAssertionDiagnostics.length, 1);
  assert.match(extraAssertionDiagnostics[0].message, /Test observable behavior/u);
  assert.ok(!extraAssertionDiagnostics[0].message.includes(signature));

  // 6. Removing the source read without removing the exception reports a stale exception.
  const staleDiagnostics = runOxlint(t, { [file]: 'export {};' }, approvedOptions);
  assert.equal(staleDiagnostics.length, 1);
  assert.equal(staleDiagnostics[0].message, 'Remove the stale source inspection exception.');
});
