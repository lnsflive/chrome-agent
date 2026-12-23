<script setup lang="ts">
import { computed } from 'vue'
import { saveSettings, settings } from '../lib/settings'
import { track } from '../lib/saves'

// Auto (the default) runs actions on its own and pauses on anything that sends, deletes, pays and
// the like. Manual asks before every action that can change a page or a service. Full access never
// asks.
const MODES = {
  manual: { label: 'Manual', icon: 'i-lucide-hand', description: 'Asks before every click, type, page action or tool that can change something.' },
  auto: { label: 'Auto', icon: 'i-lucide-fast-forward', description: 'Runs on its own and pauses to ask if anything looks unsafe, like sending, deleting or paying.' },
  full: { label: 'Full access', icon: 'i-lucide-shield-off', description: 'Runs everything without asking, including sending and deleting. Password and payment fields are still refused.' }
} as const

const mode = computed(() => settings.value.permissionMode ?? 'auto')

async function choose(m: keyof typeof MODES) {
  settings.value.permissionMode = m
  await track('permission-mode', { kind: 'settings', label: 'Permission mode' }, saveSettings)
}

const items = computed(() => [
  [{ type: 'label' as const, label: 'Permission mode' }],
  (Object.keys(MODES) as Array<keyof typeof MODES>).map(m => ({
    label: MODES[m].label,
    description: MODES[m].description,
    type: 'checkbox' as const,
    checked: mode.value === m,
    onUpdateChecked: () => choose(m),
    onSelect: (e: Event) => e.preventDefault()
  }))
])
</script>

<template>
  <UDropdownMenu :items="items" :content="{ side: 'top', align: 'start' }" :ui="{ content: 'w-72', itemDescription: 'whitespace-normal' }">
    <UTooltip text="Permission mode">
      <UButton
        :icon="MODES[mode].icon"
        :label="MODES[mode].label"
        trailing-icon="i-lucide-chevron-down"
        :color="mode === 'full' ? 'warning' : 'neutral'"
        variant="ghost"
        size="sm"
        aria-label="Permission mode"
        :data-permission-mode="mode"
      />
    </UTooltip>
  </UDropdownMenu>
</template>
