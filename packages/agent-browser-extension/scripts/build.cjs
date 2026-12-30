const { execFileSync } = require('node:child_process');
const { readFileSync, readdirSync, rmSync, writeFileSync } = require('node:fs');
const { join, resolve, sep } = require('node:path');
const { build } = require('esbuild');

const root = resolve(__dirname, '..');
const extensionBundles = [
  ['index', 'KokoBrowserExtensionHost', 'host'],
  ['message-json', 'KokoBrowserMessageJson', 'message-json'],
  ['browser-dom', 'KokoBrowserDom', 'dom'],
  ['same-tab-navigation', 'KokoSameTabNavigation', 'navigation'],
];

async function main() {
  rmSync(join(root, 'dist'), { recursive: true, force: true });
  execFileSync(process.execPath, [require.resolve('typescript/bin/tsc'), '-p', 'tsconfig.json'], {
    cwd: root,
    stdio: 'inherit',
  });

  const options = { absWorkingDir: root, bundle: true, metafile: true };
  const results = await Promise.all([
    ...extensionBundles.map(([entry, globalName, file]) => build({
      ...options,
      entryPoints: [`src/${entry}.ts`],
      format: 'iife',
      globalName,
      target: ['chrome120', 'firefox109', 'safari16.4'],
      outfile: `dist/iife/${file}.js`,
    })),
    build({
      ...options,
      entryPoints: ['src/web-extension-agent.ts'],
      format: 'esm',
      platform: 'browser',
      target: 'chrome120',
      minify: true,
      legalComments: 'linked',
      outfile: 'dist/agent.mjs',
    }),
  ]);

  const bundledDirectories = new Set();
  for (const { metafile } of results) {
    for (const input of Object.keys(metafile.inputs)) {
      const parts = resolve(root, input).split(sep);
      const modules = parts.lastIndexOf('node_modules');
      if (modules < 0) continue;
      const packageDepth = parts[modules + 1].startsWith('@') ? 3 : 2;
      bundledDirectories.add(parts.slice(0, modules + packageDepth).join(sep));
    }
  }

  const notices = [];
  const aiSdkLicense = resolve(require.resolve('ai'), '../../LICENSE');
  for (const directory of bundledDirectories) {
    const { name, version, license } = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'));
    const licenseFiles = readdirSync(directory)
      .filter(file => /^(licen[cs]e|notice|copying)(?:[.-]|$)/i.test(file))
      .sort()
      .map(file => join(directory, file));
    // This package shares the Vercel AI SDK repository license but omits it from its npm tarball.
    if (name === '@ai-sdk/provider-utils' && license === 'Apache-2.0' && licenseFiles.length === 0) {
      licenseFiles.push(aiSdkLicense);
    }
    if (licenseFiles.length === 0) throw new Error(`Missing license for bundled ${name}@${version}`);
    notices.push([`${name}@${version} (${license})`, ...licenseFiles.map(file => readFileSync(file, 'utf8').trim())].join('\n\n'));
  }
  writeFileSync(join(root, 'dist', 'THIRD_PARTY_NOTICES.txt'), notices.sort().join('\n\n---\n\n') + '\n');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
