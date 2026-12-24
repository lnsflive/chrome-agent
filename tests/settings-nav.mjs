// Getting around Settings in the browser suites and the screenshot script. Settings opens from the
// foot of the chat sidebar onto an index of sections; Back goes editor → section → index → chat.

const screenOf = page => page.locator('[data-settings]').getAttribute('data-settings-screen', { timeout: 2000 }).catch(() => null)

// Open Settings from the sidebar, then a section of it if one is named
// ('providers', 'mcp', 'permissions', 'instructions').
export async function openSettings(page, section) {
  if (!(await page.locator('[data-settings]').count())) {
    await page.getByRole('button', { name: 'Toggle sidebar' }).click()
    await page.locator('[data-sidebar-settings]').click()
  }
  await page.locator('[data-settings]').waitFor()
  if (section) await settingsSection(page, section)
}

// From anywhere in Settings: back to the index, then into the named section.
export async function settingsSection(page, section) {
  for (let i = 0; i < 4 && (await screenOf(page)) !== 'index'; i++) await page.getByRole('button', { name: 'Back' }).click()
  await page.locator(`[data-settings-row="${section}"]`).click()
  await page.locator(`[data-settings-screen="${section}"]`).waitFor()
}

// Back out of Settings to the chat, one screen at a time.
export async function closeSettings(page) {
  for (let i = 0; i < 4 && (await page.locator('[data-settings]').count()); i++) await page.getByRole('button', { name: 'Back' }).click()
  await page.locator('[data-settings]').waitFor({ state: 'detached' })
}
