<script setup lang="ts">
import { computed } from 'vue'
import { settings } from '../../lib/settings'
import { track } from '../../lib/saves'
import { describeKey, revoke } from '../../lib/permissions'
import { MODES, MODE_ORDER, chooseMode, currentMode, type Mode } from '../../lib/modes'

// The same setting as the composer's mode picker, explained, and the actions allowed for good from
// a confirm card, each with where it applies and a way to be asked again.
const mode = computed({ get: currentMode, set: (m: Mode) => chooseMode(m) })
const items = MODE_ORDER.map(m => ({ value: m, label: MODES[m].label, description: MODES[m].description }))
const allowed = computed(() => (settings.value.allowedTools ?? []).map(k => ({ key: k, ...describeKey(k) })))
</script>

<template>
  <div class="p-4 space-y-6">
    <section class="space-y-2" aria-labelledby="mode-heading">
      <h2 id="mode-heading" class="text-sm font-medium text-highlighted">Mode</h2>
      <URadioGroup v-model="mode" :items="items" variant="card" class="w-full" :ui="{ fieldset: 'gap-2', description: 'text-muted' }" data-settings-mode />
    </section>

    <section class="space-y-2" aria-labelledby="allowed-heading" data-allowed-tools>
      <h2 id="allowed-heading" class="text-sm font-medium text-highlighted">Always allowed</h2>
      <p class="text-xs text-muted">These run without the confirm card. Remove one to be asked again.</p>
      <p v-if="!allowed.length" class="text-sm text-muted py-2" data-allowed-empty>
        Nothing yet. Choose “Always allow” on a confirm card to skip it next time.
      </p>
      <ul v-else class="divide-y divide-default">
        <li v-for="a in allowed" :key="a.key" class="flex items-center gap-2 py-2 min-h-11">
          <UIcon :name="a.kind === 'Page action' ? 'i-lucide-zap' : 'i-lucide-plug'" class="size-4 text-muted shrink-0" />
          <div class="min-w-0 flex-1">
            <p class="text-sm break-words"><code>{{ a.tool }}</code></p>
            <p class="text-xs text-muted break-all">{{ a.kind }} · {{ a.where }}</p>
          </div>
          <UButton icon="i-lucide-x" color="neutral" variant="ghost" size="sm" :aria-label="`Stop allowing ${a.tool}`" @click="track(`revoke:${a.key}`, { kind: 'settings', label: 'Allowed actions' }, () => revoke(a.key))" />
        </li>
      </ul>
    </section>
  </div>
</template>
