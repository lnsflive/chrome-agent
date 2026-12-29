// The permission modes, shared by the composer picker and Settings → Permissions so both describe
// and change the same setting. Auto (the default) runs actions on its own and pauses on anything
// that sends, deletes, pays and the like. Manual asks before every action that can change a page or
// a service. Full access never asks.
import { saveSettings, settings, type Settings } from './settings.ts'
import { track } from './saves.ts'

export type Mode = Settings['permissionMode']

export const MODES: Record<Mode, { label: string, icon: string, description: string }> = {
  manual: { label: 'Manual', icon: 'i-lucide-hand', description: 'Asks before every click, type, page action or tool that can change something.' },
  auto: { label: 'Auto', icon: 'i-lucide-fast-forward', description: 'Runs on its own and pauses to ask if anything looks unsafe, like sending, deleting or paying.' },
  full: { label: 'Full access', icon: 'i-lucide-shield-off', description: 'Runs everything without asking, including sending and deleting. Password fields take only vault secrets; payment and one-time-code fields are still refused.' }
}
export const MODE_ORDER: Mode[] = ['manual', 'auto', 'full']

export const currentMode = (): Mode => settings.value.permissionMode ?? 'auto'

export async function chooseMode(m: Mode) {
  settings.value.permissionMode = m
  await track('permission-mode', { kind: 'settings', label: 'Permission mode' }, saveSettings)
}
