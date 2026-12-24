<script setup lang="ts">
// One row of a Settings list: a real button, at least 44 px tall, with an icon, the entry's name,
// optional detail and value text, and a trailing chevron. Long names and addresses wrap.
defineProps<{ icon: string, label: string, detail?: string, value?: string, name?: string, row: string }>()
defineEmits<{ open: [] }>()
</script>

<template>
  <button
    type="button"
    class="w-full min-h-11 flex items-center gap-3 px-3 py-2 text-start rounded-md hover:bg-elevated/60 focus-visible:outline-2 focus-visible:outline-primary focus-visible:-outline-offset-2"
    :aria-label="name"
    :data-settings-row="row"
    @click="$emit('open')"
  >
    <UIcon :name="icon" class="size-4 text-muted shrink-0" />
    <span class="min-w-0 flex-1">
      <span class="block text-sm text-highlighted break-words">{{ label }}</span>
      <span v-if="detail" class="block text-xs text-muted break-all">{{ detail }}</span>
      <span v-if="$slots.default" class="flex flex-wrap gap-1 mt-1"><slot /></span>
    </span>
    <span v-if="value" class="text-sm text-muted shrink-0">{{ value }}</span>
    <UIcon name="i-lucide-chevron-right" class="size-4 text-dimmed shrink-0" />
  </button>
</template>
