import { expect } from 'chai';
import { afterEach, beforeEach, describe, it } from 'mocha';
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { PROFILE_TIERS, profileTierEmblemSvg } from '../src/xp-profile-tier.js';

const script = fileURLToPath(
  new URL('../scripts/build-dashboard-assets.mjs', import.meta.url),
);
const fixture = {
  'dashboard.html':
    '<link rel="stylesheet" href="/widgets/off-record/off-record.css"><script type="module" src="/scripts/off-record-standalone.js"></script>',
  'scripts/off-record-auth.js':
    "import { APP_PATH } from './off-record-config.js';\nimport ApiError from './off-record-error.js';",
  'scripts/off-record-config.js':
    "export const APP_PATH = '/';\nexport const API_ORIGIN = 'https://api.example.test';",
  'scripts/off-record-core.js':
    "import ko from './off-record-locale.js';\nimport emblems from './off-record-profile-emblems.js';",
  'scripts/off-record-dashboard.js':
    "import { APP_PATH } from './off-record-config.js';\nimport './off-record-core.js';",
  'scripts/off-record-error.js':
    'export default class ApiError extends Error {}',
  'scripts/off-record-locale.js': 'export default {};',
  'scripts/off-record-standalone.js':
    "import './off-record-auth.js';\nimport('./off-record-dashboard.js');",
  'widgets/off-record/off-record.css': '.off-record { display: block; }',
};

describe('Dashboard asset versioning', () => {
  let directory, source, output;
  const build = () =>
    execFileSync(process.execPath, [script, source, output], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  const read = (file) => readFileSync(join(output, file), 'utf8');
  const version = () =>
    read('dashboard.html').match(
      /off-record-standalone\.js\?v=([a-f0-9]{16})/,
    )[1];

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'offrecord-dashboard-assets-'));
    source = join(directory, 'source');
    output = join(directory, 'output');
    for (const [file, content] of Object.entries(fixture)) {
      mkdirSync(dirname(join(source, file)), { recursive: true });
      writeFileSync(join(source, file), content);
    }
    execFileSync(process.execPath, [
      script,
      source,
      output,
      '--generate-profile-emblems',
    ]);
  });
  afterEach(() => rmSync(directory, { recursive: true, force: true }));

  it('versions the complete HTML/module graph together without changing source or packaging private files', () => {
    writeFileSync(join(source, '.env'), 'not-an-asset');
    build();
    const current = version();
    expect(read('dashboard.html')).to.include(
      `/widgets/off-record/off-record.css?v=${current}`,
    );
    for (const [file, content] of Object.entries(fixture)) {
      expect(readFileSync(join(source, file), 'utf8')).to.equal(content);
      if (!file.endsWith('.js')) continue;
      const imports = [
        ...content.matchAll(
          /(?:\bfrom\s+|\bimport\s*(?:\(\s*)?)['"]([^'"]+)['"]/g,
        ),
      ];
      for (const [, reference] of imports)
        expect(read(file)).to.include(`${reference}?v=${current}`);
    }
    expect(read('scripts/off-record-config.js')).to.equal(
      fixture['scripts/off-record-config.js'],
    );
    expect(read('widgets/off-record/off-record.css')).to.equal(
      fixture['widgets/off-record/off-record.css'],
    );
    expect(readdirSync(output, { recursive: true }).sort()).to.deep.equal(
      [
        'scripts',
        'widgets',
        'widgets/off-record',
        ...Object.keys(fixture),
        'scripts/off-record-profile-emblems.js',
      ].sort(),
    );
  });

  it('packages the exact profile SVG for every tier and rejects manually changed generated emblems', async () => {
    build();
    const { default: emblems } = await import(
      join(source, 'scripts/off-record-profile-emblems.js')
    );
    PROFILE_TIERS.forEach(({ id }, index) => {
      expect(emblems[id]).to.equal(profileTierEmblemSvg(index));
    });
    [-1, 6, 1.5, 'length', null].forEach((tier) => {
      expect(() => profileTierEmblemSvg(tier)).to.throw(RangeError);
    });
    const original = read('scripts/off-record-profile-emblems.js');
    expect(
      readFileSync(
        join(source, 'scripts/off-record-profile-emblems.js'),
        'utf8',
      ),
    ).to.equal(original);
    writeFileSync(
      join(source, 'scripts/off-record-profile-emblems.js'),
      'export default {};',
    );
    expect(build).to.throw('Profile emblems are stale');
    expect(read('scripts/off-record-profile-emblems.js')).to.equal(original);
  });

  it('is deterministic and invalidates every module URL when the configured app path changes', () => {
    writeFileSync(
      join(source, 'scripts/off-record-config.js'),
      "export const APP_PATH = '/dashboard';",
    );
    build();
    const first = version();
    build();
    expect(version()).to.equal(first);
    writeFileSync(
      join(source, 'scripts/off-record-config.js'),
      fixture['scripts/off-record-config.js'],
    );
    build();
    const changed = version();
    expect(changed).not.to.equal(first);
    expect(read('scripts/off-record-auth.js')).to.include(
      `./off-record-config.js?v=${changed}`,
    );
    expect(read('scripts/off-record-standalone.js')).to.include(
      `./off-record-auth.js?v=${changed}`,
    );
    expect(read('scripts/off-record-config.js')).to.include("APP_PATH = '/'");
  });

  it('does not rewrite external URLs and rejects unexpected output files before overwriting assets', () => {
    const external = "import 'https://example.test/external.js';";
    writeFileSync(
      join(source, 'scripts/off-record-standalone.js'),
      `${fixture['scripts/off-record-standalone.js']}\n${external}`,
    );
    build();
    expect(read('scripts/off-record-standalone.js')).to.include(external);
    const previous = read('dashboard.html');
    writeFileSync(join(output, 'unexpected.txt'), 'not-allowed');
    expect(build).to.throw('Unexpected dashboard output asset');
    expect(read('dashboard.html')).to.equal(previous);
  });
});
