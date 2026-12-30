<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { canRead, listTabs, type TabInfo } from '../lib/tabs'

const attached = defineModel<TabInfo[]>({ required: true })
const open = ref(false)
const tabs = ref<TabInfo[]>([])

watch(open, async (isOpen) => {
  if (isOpen) tabs.value = (await listTabs()).filter(t => canRead(t.url))
})

const items = computed(() => tabs.value.map(t => ({
  label: t.title || t.url,
  suffix: new URL(t.url).host,
  avatar: t.favIconUrl ? { src: t.favIconUrl, size: '2xs' as const } : undefined,
  icon: t.favIconUrl ? undefined : 'i-lucide-globe',
  value: t.id,
  tab: t
})))

const selected = computed({
  get: () => items.value.filter(i => attached.value.some(t => t.id === i.value)),
  set: (value) => { attached.value = value.map(i => i.tab) }
})
</script>

<template>
  <UPopover v-model:open="open" :content="{ side: 'top', align: 'start' }">
    <UTooltip text="Attach tabs">
      <UButton icon="i-lucide-at-sign" color="neutral" variant="ghost" size="sm" aria-label="Attach tabs" />
    </UTooltip>
    <template #content>
      <UCommandPalette
        :model-value="selected"
        @update:model-value="value => { if (Array.isArray(value)) selected = value }"
        multiple
        by="value"
        :groups="[{ id: 'tabs', label: 'Open tabs', items }]"
        placeholder="Search tabs…"
        class="w-80 max-h-80"
        :ui="{ itemLabel: 'truncate', itemLabelSuffix: 'truncate' }"
      />
    </template>
  </UPopover>
</template>
