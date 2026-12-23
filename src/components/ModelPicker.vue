<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { loadModels, models, saveSettings, settings } from '../lib/settings'
import { track } from '../lib/saves'

const toast = useToast()
const open = ref(false)
const refreshing = ref(false)

async function discover(refresh = false) {
  refreshing.value = refresh
  for (const p of settings.value.providers) {
    try {
      await loadModels(p, refresh)
    } catch (e) {
      if ((e as { cache?: boolean }).cache) track(`models:${p.id}`, { kind: 'models', label: `${p.name} model list` }, () => loadModels(p, true).then(() => {}))
      else if (refresh) toast.add({ title: `${p.name}: could not list models`, description: (e as Error).message, color: 'error' })
    }
  }
  refreshing.value = false
}

watch(() => settings.value.providers.map(p => p.id).join(), () => discover(), { immediate: true })

const groups = computed(() => settings.value.providers.map(p => ({
  id: p.id,
  label: p.name,
  items: (models.value[p.id] ?? []).map(m => ({
    label: m.id,
    suffix: m.contextWindow ? `${Math.round(m.contextWindow / 1000)}K` : undefined,
    value: `${p.id}::${m.id}`
  }))
})))

const current = computed(() => {
  const p = settings.value.providers.find(p => p.id === settings.value.providerId)
  return p && settings.value.model ? { provider: p.name, model: settings.value.model } : null
})

function select(item: { value?: unknown } | object) {
  if (!('value' in item)) return
  if (typeof item.value !== 'string') return
  const [providerId, ...rest] = item.value.split('::')
  settings.value.providerId = providerId!
  settings.value.model = rest.join('::')
  track('model', { kind: 'settings', label: 'Chosen model' }, saveSettings)
  open.value = false
}
</script>

<template>
  <UPopover v-model:open="open" :content="{ side: 'top', align: 'start' }">
    <UButton
      color="neutral"
      variant="ghost"
      size="sm"
      trailing-icon="i-lucide-chevron-down"
      class="min-w-0 max-w-48"
      :ui="{ label: 'truncate' }"
      :label="current?.model ?? 'Choose model'"
    />
    <template #content>
      <UCommandPalette
        :groups="groups"
        placeholder="Search models…"
        class="w-80 max-h-96"
        :fuse="{ resultLimit: 200 }"
        @update:model-value="select"
      >
        <template #footer>
          <div class="flex items-center justify-between text-xs text-muted">
            <span>{{ groups.reduce((n, g) => n + g.items.length, 0) }} models discovered</span>
            <UButton icon="i-lucide-refresh-cw" label="Refresh" size="xs" color="neutral" variant="ghost" :loading="refreshing" @click="discover(true)" />
          </div>
        </template>
      </UCommandPalette>
    </template>
  </UPopover>
</template>
