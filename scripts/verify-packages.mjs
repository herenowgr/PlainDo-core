// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const npm = process.env.npm_execpath;
assert.ok(npm, 'Run this check with npm run test:pack.');
const lock = JSON.parse(await readFile(join(root, 'package-lock.json'), 'utf8'));
const [output] = process.argv.slice(2);
const parent = await realpath(tmpdir());
const directory = await realpath(await mkdtemp(join(parent, 'plaindo-core-pack-')));
assert.equal(dirname(directory), parent);

function runNpm(args, cwd = root, json = false) {
  return execFileSync(process.execPath, [npm, ...args], { cwd, encoding: 'utf8', stdio: json ? 'pipe' : 'inherit' });
}

async function install(consumer, packages) {
  const dependencies = {};
  const entries = {};
  for (const { name, version, filename, integrity } of packages) {
    const tarball = `file:${relative(consumer, join(directory, filename)).replaceAll('\\', '/')}`;
    dependencies[name] = tarball;
    const source = lock.packages[lock.packages[`node_modules/${name}`].resolved];
    entries[`node_modules/${name}`] = { version, resolved: tarball, integrity, dependencies: source.dependencies };
  }
  const external = Object.fromEntries(Object.entries(lock.packages).filter(([path, entry]) =>
    path.startsWith('node_modules/') && !entry.link && !entry.dev));
  await writeFile(join(consumer, 'package.json'), JSON.stringify({ private: true, dependencies }));
  await writeFile(join(consumer, 'package-lock.json'), JSON.stringify({
    lockfileVersion: lock.lockfileVersion, requires: true,
    packages: { '': { dependencies }, ...external, ...entries },
  }));
  runNpm(['ci', '--ignore-scripts', '--no-audit', '--no-fund'], consumer);
}

// Exercise the installed declarations without inheriting the workspace's skipLibCheck.
async function checkTypes(consumer, packages) {
  const imports = [];
  for (const { name } of packages) {
    const manifest = JSON.parse(await readFile(join(consumer, 'node_modules', name, 'package.json'), 'utf8'));
    for (const key of Object.keys(manifest.exports)) {
      imports.push(`import * as p${imports.length} from '${name}${key.slice(1)}';`);
    }
  }
  await writeFile(join(consumer, 'consumer.mts'), [
    ...imports,
    "import { calendarOccurrences, calendarInstant, parseCalendar } from '@plaindo/dav-core';",
    "const root = parseCalendar('');",
    "const instant: Date = calendarInstant('2027-01-01', '09:00', 'UTC', root);",
    "const occurrence: Date | undefined = calendarOccurrences({ calendar: '', url: '', data: '' }, '', '')[0].recurrence?.toJSDate();",
  ].join('\n'));
  execFileSync(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '--target', 'ES2022',
    '--module', 'NodeNext', '--strict', '--noEmit', 'consumer.mts'], { cwd: consumer, stdio: 'inherit' });
  console.log(`Verified ${imports.length} public entry points with strict NodeNext types.`);
}

try {
  const packages = JSON.parse(runNpm(['pack', '--workspaces', '--ignore-scripts', '--json', '--pack-destination', directory], root, true));
  assert.equal(new Set(packages.map(({ version }) => version)).size, 1, 'Release packages must share one version.');
  for (const { name, files } of packages) {
    assert.ok(files.some(({ path }) => path === 'LICENSE'), `${name} must ship its license`);
    assert.ok(files.some(({ path }) => path === 'dist/index.d.ts'), `${name} must ship declarations`);
  }
  const davConsumer = await mkdtemp(join(directory, 'dav-only-'));
  const davPackages = packages.filter(({ name }) => name === '@plaindo/dav-core');
  await install(davConsumer, davPackages);
  await checkTypes(davConsumer, davPackages);
  const davTests = [
    'dav.test.mjs', 'calendar-recurrence.test.mjs', 'dav-discovery-equivalence.test.mjs',
    'dav-multistatus-equivalence.test.mjs', 'dav-webdav-equivalence.test.mjs',
    'dav-safeguards.test.mjs', 'dav-write-contract.test.mjs',
  ];
  await Promise.all([...davTests, 'fixtures'].map((entry) =>
    cp(join(root, 'test', entry), join(davConsumer, entry), { recursive: entry === 'fixtures' })));
  execFileSync(process.execPath, ['--test', ...davTests], { cwd: davConsumer, stdio: 'inherit' });

  const plaindoConsumer = await mkdtemp(join(directory, 'all-packages-'));
  await install(plaindoConsumer, packages);
  await checkTypes(plaindoConsumer, packages);
  const projectLicense = await readFile(join(root, 'LICENSE'));
  for (const { name, version } of packages) {
    const packageRoot = join(plaindoConsumer, 'node_modules', name);
    const manifest = JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8'));
    assert.equal(manifest.name, name);
    assert.equal(manifest.version, version);
    assert.equal(manifest.license, 'MIT', `${name} must declare the MIT license`);
    assert.deepEqual(await readFile(join(packageRoot, 'LICENSE')), projectLicense, `${name} must ship the project license`);
  }
  const saxesNotice = join('licenses', 'saxes-6.0.0.txt');
  assert.deepEqual(
    await readFile(join(plaindoConsumer, 'node_modules', '@plaindo/dav-core', saxesNotice)),
    await readFile(join(root, 'packages', 'dav-core', saxesNotice)),
  );
  const coreTests = [
    'transfers.test.mjs', 'protocol.test.mjs', 'archive-source.test.mjs',
    'checklists-contexts.test.mjs', 'leading-zero-metadata.test.mjs',
    'available-filter.test.mjs', 'completion-review.test.mjs', 'record-deletion-parent.test.mjs',
    'save-record-bom.test.mjs', 'record-prefixes.test.mjs', 'weekly-review-interval.test.mjs',
  ];
  await Promise.all(coreTests.map((entry) => cp(join(root, 'test', entry), join(plaindoConsumer, entry))));
  const siblingFixture = join(root, '..', 'GTD.txt Protocol', 'examples', 'collection');
  const fixture = process.env.PLAINDO_PROTOCOL_COLLECTION ?? (existsSync(siblingFixture) ? siblingFixture : undefined);
  execFileSync(process.execPath, ['--test', ...coreTests], {
    cwd: plaindoConsumer,
    stdio: 'inherit',
    env: fixture ? { ...process.env, PLAINDO_PROTOCOL_COLLECTION: fixture } : process.env,
  });

  if (output) {
    await mkdir(output);
    for (const { filename } of packages) {
      await cp(join(directory, filename), join(output, filename));
    }
  }
} finally {
  await rm(directory, { recursive: true, force: true });
}
