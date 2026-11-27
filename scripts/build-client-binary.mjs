import { execFileSync } from 'node:child_process';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { isBuiltin } from 'node:module';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { build } from 'esbuild';
import { tsImport } from 'tsx/esm/api';

const root = fileURLToPath(new URL('../', import.meta.url));
const output = resolve(root, 'dist');
const bundle = join(output, 'postbox-client.mjs');
const forbidden = /(?:^|[/\\])(?:better-sqlite3|fastify|pino)(?:[/\\]|$)|\.node$/;

const { values } = parseArgs({
  options: { compile: { type: 'boolean' }, target: { type: 'string' } },
});
const target =
  values.target ??
  `bun-${process.platform === 'win32' ? 'windows' : process.platform}-${process.arch}`;
if (
  (values.target && !values.compile) ||
  (values.compile && !/^bun-(?:(?:darwin|linux)-(?:x64|arm64)|windows-x64)$/.test(target))
)
  throw new Error(
    'Use --compile [--target bun-darwin-arm64|bun-darwin-x64|bun-linux-arm64|bun-linux-x64|bun-windows-x64]',
  );

const { readShippedSkills } = await tsImport('../src/cli/postbox-files.ts', import.meta.url);
const skills = await readShippedSkills(root);
const result = await build({
  absWorkingDir: root,
  entryPoints: ['src/cli/postbox.ts'],
  outfile: bundle,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  metafile: true,
  write: false,
  define: { POSTBOX_EMBEDDED_SKILLS: JSON.stringify(skills) },
  banner: {
    js: 'import { createRequire as postboxCreateRequire } from "node:module"; const require = postboxCreateRequire(import.meta.url);',
  },
  plugins: [
    {
      name: 'postbox-client-dependencies',
      setup(api) {
        api.onResolve({ filter: forbidden }, ({ path }) => ({
          errors: [{ text: `Server or native dependency in client bundle: ${path}` }],
        }));
      },
    },
  ],
});
for (const name of Object.keys(result.metafile.inputs))
  if (forbidden.test(name))
    throw new Error(`Server or native dependency in client bundle: ${name}`);
for (const file of Object.values(result.metafile.outputs))
  for (const dependency of file.imports)
    if (dependency.external && !isBuiltin(dependency.path))
      throw new Error(`Unbundled client dependency: ${dependency.path}`);

await mkdir(output, { recursive: true });
await writeFile(bundle, result.outputFiles[0].contents, { mode: 0o755 });
await chmod(bundle, 0o755);
process.stdout.write(`Built ${bundle}\n`);
if (values.compile) {
  const basename = target.replace(/^bun-/, 'postbox-');
  const binary = join(output, basename + (target.includes('windows') ? '.exe' : ''));
  try {
    execFileSync('bun', ['build', '--compile', `--target=${target}`, bundle, '--outfile', binary], {
      stdio: 'inherit',
      shell: false,
    });
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('Install Bun to use --compile');
    throw error;
  }
}
