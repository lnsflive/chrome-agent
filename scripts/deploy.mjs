// Build, test, then copy dist/ to BUILD_OUTPUT (from the environment or an ignored .env).
// BUILD_OUTPUT is host-specific and never committed; see .env.example.
import { execSync } from 'node:child_process'
import { cpSync, existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')
const env = existsSync(join(root, '.env'))
  ? Object.fromEntries(readFileSync(join(root, '.env'), 'utf8').split('\n')
      .map(l => l.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$/)).filter(Boolean).map(m => [m[1], m[2].replace(/^["']|["']$/g, '')]))
  : {}
const target = process.env.BUILD_OUTPUT || env.BUILD_OUTPUT
if (!target) {
  console.error('BUILD_OUTPUT is not set. Copy .env.example to .env and set it to the folder Chrome loads the extension from.')
  process.exit(1)
}

// The target's contents are replaced, so only accept a folder that is empty or already holds this extension.
const out = resolve(target)
const ownManifest = () => {
  try { return JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8')).name === 'Chrome Agent' } catch { return false }
}
if (out === root || root.startsWith(out + '/') || basename(out) !== 'chrome-agent') {
  console.error(`Refusing to deploy to ${out}: the folder must be named chrome-agent and sit outside the repository.`)
  process.exit(1)
}
if (existsSync(out) && readdirSync(out).length && !ownManifest()) {
  console.error(`Refusing to deploy to ${out}: it is not empty and does not contain a Chrome Agent build.`)
  process.exit(1)
}

// Re-use the package manager that started this script (pnpm, or `npx pnpm@…` where pnpm isn't installed).
// npm_execpath is a JS entry point for npm/npx-run pnpm, but a native binary for an installed pnpm 12.
const execPath = process.env.npm_execpath
const pm = !execPath ? 'pnpm' : /\.[cm]?js$/.test(execPath) ? `"${process.execPath}" "${execPath}"` : `"${execPath}"`
const run = script => execSync(`${pm} run ${script}`, { cwd: root, stdio: 'inherit' })
run('build')
run('test')

for (const entry of existsSync(out) ? readdirSync(out) : []) rmSync(join(out, entry), { recursive: true, force: true })
cpSync(join(root, 'dist'), out, { recursive: true })

const files = []
const walk = d => readdirSync(d).forEach(f => statSync(join(d, f)).isDirectory() ? walk(join(d, f)) : files.push(join(d, f)))
walk(out)
const version = JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8')).version
console.log(`Deployed Chrome Agent ${version} (${files.length} files) to ${out}`)
console.log('Reload it on chrome://extensions to pick up the new build.')
