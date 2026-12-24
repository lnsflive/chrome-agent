<script setup lang="ts">
import { computed } from 'vue'
import { MODES, MODE_ORDER, chooseMode, currentMode } from '../lib/modes'

const mode = computed(currentMode)

const items = computed(() => [
  [{ type: 'label' as const, label: 'Permission mode' }],
  MODE_ORDER.map(m => ({
    label: MODES[m].label,
    description: MODES[m].description,
    type: 'checkbox' as const,
    checked: mode.value === m,
    onUpdateChecked: () => chooseMode(m),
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
