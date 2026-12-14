# oxlint-no-source-inspection

An Oxlint JS plugin that prevents tests from reading source files directly via `fs` or `?raw` imports, with SHA-256 signature-pinned exceptions and stale-exception detection.

## The Problem

Tests that call `readFileSync('../src/handler.ts')` or `import source from '../src/page.astro?raw'` and assert on substrings or regular expressions create fragile, low-signal test suites:

- **Brittle refactors and false failures:** Renaming a variable, extracting a helper, reformatting whitespace, or switching import aliases breaks regex-based source tests even when runtime behavior is completely unchanged.
- **False confidence:** Asserting that a source file contains a string (`expect(source).toContain('validate(')`) cannot verify control flow, error handling, comments, or whether the code is even reachable.
- **Unbounded scope creep in exception files:** Even when a file legitimately needs to read a generated bundle or inline template script (for example, to execute it in a sandbox), blanket `oxlint-disable` comments allow future commits to silently add new source reads or regex assertions to that file without review.

Structural invariants belong in real AST lint rules; runtime guarantees belong in behavioral tests. Where source inspection is genuinely indispensable, this rule hashes every source read, helper call, and string/regex assertion in the file into a SHA-256 signature so any added read or assertion invalidates the exception and requires re-review—and removing the read flags the exception as stale.

## Problematic Code

The rule detects direct and indirect source-file reads across `.js`, `.jsx`, `.ts`, `.tsx`, `.mjs`, `.mts`, `.cjs`, `.cts`, `.astro`, `.css`, `.scss`, and non-data paths under `src/`:

```ts
// 1. Direct fs reads (readFile, readFileSync, createReadStream)
import { readFileSync } from 'node:fs';
const code = readFileSync(new URL('../src/handler.ts', import.meta.url), 'utf8');
expect(code).toContain('Cache-Control');

// 2. Aliased imports, CommonJS destructuring, and local variable aliases
import { readFile as read } from 'node:fs/promises';
await read('../src/app.tsx');

const { readFileSync: loadSync } = require('node:fs');
loadSync('route.astro');

const reader = fs.readFileSync;
reader('../src/styles.scss');

// 3. Helper wrappers, template URLs, bound paths, and directory loops
const load = (file: string) => readFile(file);
load('widget.tsx');

await readFile(new URL(`../../src/${page}`, import.meta.url));

for (const file of await listFiles('../../src')) {
  await readFile(file);
}

// 4. Static and dynamic ?raw source imports
import routeSource from '../src/route.ts?raw';
const templateSource = await import('../src/template.astro?raw');
```

## Safe Alternatives

Import modules normally and assert on observable runtime behavior, or enforce syntax and architecture constraints with Oxlint rules:

```ts
import assert from 'node:assert/strict';
import { handler } from '../src/route.ts';

const response = await handler(new Request('https://example.com/'));
assert.equal(response.headers.get('cache-control'), 'public, max-age=300');
```

Reading data fixtures and non-source assets (`.json`, `.jsonl`, `.jsonc`, `.sql`, `.svg`, `.png`, `.jpg`, `.jpeg`, `.md`, `.txt`, `.csv`, `.bin`, `.ttf`, `.woff`, `.woff2`) remains allowed:

```ts
import { readFile } from 'node:fs/promises';
import examplePayload from '../src/examples/search.json?raw';

const migration = await readFile(new URL(`../../queries/src/${name}.sql`, import.meta.url), 'utf8');
const fixture = await readFile(join('src', 'fixtures', 'case.json'), 'utf8');
const surface = await readFile(new URL('../../src/lib/maps/surface.bin', import.meta.url));
```

## Usage

Install the plugin alongside Oxlint:

```sh
npm install -D oxlint oxlint-no-source-inspection
```

Configure `.oxlintrc.json` to run the rule on test files and test helpers:

```json
{
  "jsPlugins": ["oxlint-no-source-inspection"],
  "overrides": [
    {
      "files": ["**/*.{test,spec}.{js,jsx,ts,tsx,mjs,mts,cjs,cts}", "test/helpers/**"],
      "rules": {
        "oxlint-no-source-inspection/no-source-inspection": "error"
      }
    }
  ]
}
```

### Configuring reviewed exceptions (`exceptions`)

When a test genuinely must read a source or generated file (for instance, extracting an inline script to execute in a VM or checking a formatter fixture), run Oxlint once to get the file's SHA-256 signature from the error message, then record the relative POSIX path, `signature`, and non-empty `reason` under `exceptions`:

```json
{
  "jsPlugins": ["oxlint-no-source-inspection"],
  "overrides": [
    {
      "files": ["**/*.{test,spec}.{js,jsx,ts,tsx,mjs,mts,cjs,cts}"],
      "rules": {
        "oxlint-no-source-inspection/no-source-inspection": [
          "error",
          {
            "exceptions": {
              "test/inline-script.test.ts": {
                "signature": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
                "reason": "Extracts the inline bootstrap script from Base.astro to execute in a VM."
              }
            }
          }
        ]
      }
    }
  ]
}
```

#### Options

- **`exceptions`** (`Record<string, { signature: string; reason: string }>`, optional, default `{}`):
  - Keys are file paths relative to the Oxlint working directory using `/` separators.
  - **`signature`**: Exact 64-character hex SHA-256 digest printed by the rule for that file's source reads, wrapper calls, and string/regex checks (`.match`, `.matchAll`, `.doesNotMatch`, `.includes`, `.indexOf`, `.test`, `.toMatch`, `.toContain`, `.startsWith`, `.endsWith`). Any new source read or assertion changes the signature and fails lint until re-reviewed.
  - **`reason`**: Non-empty explanation of why source inspection is required.
  - If an exempted file no longer performs source inspection, the rule reports `Remove the stale source inspection exception.`.

### Programmatic usage

```js
import { rule as noSourceInspection } from 'oxlint-no-source-inspection';

export default {
  meta: { name: 'custom' },
  rules: {
    'no-source-inspection': noSourceInspection,
  },
};
```

## Development

```sh
npm install
npm test
```

## License

MIT © Brendan Irvine-Broque — see [LICENSE](LICENSE).
