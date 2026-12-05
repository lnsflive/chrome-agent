// Export the editable SVG master at the sizes already declared by the extension.
import { readFile, writeFile, mkdir, copyFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { resolve } from 'node:path'
import { chromium } from 'playwright-core'

const root = resolve(import.meta.dirname, '..')
const master = resolve(root, 'scripts/icon.svg')
const svg = await readFile(master, 'utf8')
const manifest = JSON.parse(await readFile(resolve(root, 'public/manifest.json'), 'utf8'))
const targets = new Map([
  ...Object.entries(manifest.icons),
  ...Object.entries(manifest.action.default_icon)
].map(([size, path]) => [path, Number(size)]))
const output = resolve(root, 'public/icons')
await mkdir(output, { recursive: true })
await copyFile(master, resolve(output, 'icon.svg'))
const executablePath = process.env.CA_CHROME ?? `${homedir()}/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome`
const browser = await chromium.launch({ executablePath, headless: true })
try {
  const page = await browser.newPage({ viewport: { width: 512, height: 512 }, deviceScaleFactor: 1 })
  for (const [path, size] of targets) {
    await page.setContent(`<style>html,body{margin:0;background:transparent}img{display:block;width:${size}px;height:${size}px}</style><img alt="Chrome Agent" src="data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}">`)
    await page.locator('img').evaluate(img => img.decode())
    await page.screenshot({ path: resolve(root, 'public', path), clip: { x: 0, y: 0, width: size, height: size }, omitBackground: true })
  }
} finally {
  await browser.close()
}
console.log(`Exported ${targets.size} PNG icons and icons/icon.svg from scripts/icon.svg`)
