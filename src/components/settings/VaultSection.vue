<script setup lang="ts">
import { lockState } from '../../lib/unlock'
import { onMounted, ref, watch } from 'vue'
import { duplicates, entries, envValue, loadVault, placeholder, removeEntry, type VaultEntry } from '../../lib/vault'
import { track } from '../../lib/saves'
import SettingsRow from './SettingsRow.vue'

// The vault list: every entry with its kind and where it is kept, a menu per row, and the notice that
// any site can read what is typed into it. No site list, no per-entry permissions.
const emit = defineEmits<{ edit: [id: string] }>()
const toast = useToast()

onMounted(() => loadVault())

// Env values are readable, so the list shows them; secrets never are. Read from storage while this
// screen is open, and again when entries change in any panel.
const envShown = ref<Record<string, string>>({})
watch(entries, async list => {
  const next: Record<string, string> = {}
  for (const e of list) if (e.kind === 'env') next[e.id] = (await envValue(e.id)) ?? ''
  envShown.value = next
}, { immediate: true, deep: true })
const detail = (e: VaultEntry) => {
  const kept = e.remember ? (e.kind === 'secret' && lockState.value !== 'off' ? (lockState.value === 'locked' ? 'Encrypted · Locked' : 'Encrypted') : 'Remembered') : e.lingering ? 'Session, an older copy is still on this device: save again' : 'Session'
  if (duplicates().has(e.name)) return `Duplicate name: rename or remove one · ${e.kind === 'env' ? 'Env' : 'Secret'} · ${kept}`
  return e.kind === 'env' ? `Env · ${kept} · ${envShown.value[e.id] ?? ''}` : `Secret · ${kept} · ••••••••`
}

async function copy(e: VaultEntry) {
  await navigator.clipboard.writeText(placeholder(e))
  toast.add({ title: 'Placeholder copied', description: placeholder(e), icon: 'i-lucide-copy-check', color: 'success' })
}

const removing = ref<VaultEntry | null>(null)
async function remove() {
  const e = removing.value
  removing.value = null
  if (e) await track(`vault-remove:${e.id}`, { kind: 'settings', label: `Removing ${e.name}` }, () => removeEntry(e.id))
}

const menu = (e: VaultEntry) => [
  [
    { label: 'Copy placeholder', icon: 'i-lucide-copy', onSelect: () => copy(e) },
    { label: 'Edit', icon: 'i-lucide-pencil', onSelect: () => emit('edit', e.id) }
  ],
  [{ label: 'Remove', icon: 'i-lucide-trash-2', color: 'error' as const, onSelect: () => { removing.value = e } }]
]
</script>

<template>
  <div class="p-2">
    <p class="px-3 pt-2 pb-3 text-sm text-muted" data-vault-notice>
      Available on any site. Sites can read values filled into a field.
    </p>

    <div v-if="!entries.length" class="px-3 py-6 space-y-3" data-settings-empty>
      <p class="text-sm text-highlighted text-center">No vault entries yet</p>
      <p class="text-sm text-muted">Values the assistant can type for you on any site, by name. It sees the name, not a secret.</p>
      <ul class="text-sm space-y-2">
        <li class="flex items-start gap-2"><UBadge label="Env" color="neutral" variant="subtle" size="sm" class="shrink-0 w-14 justify-center mt-0.5" /><span class="text-muted">Readable, like <code class="text-highlighted">BASE_URL</code> = https://example.test. Typed with <code class="text-highlighted">&#123;&#123;env:BASE_URL&#125;&#125;</code>.</span></li>
        <li class="flex items-start gap-2"><UBadge label="Secret" color="neutral" variant="subtle" size="sm" class="shrink-0 w-14 justify-center mt-0.5" /><span class="text-muted">Write-only, like <code class="text-highlighted">LOGIN_PASSWORD</code>. Typed with <code class="text-highlighted">&#123;&#123;vault:LOGIN_PASSWORD&#125;&#125;</code>, the only thing a password field accepts.</span></li>
      </ul>
    </div>

    <ul v-else>
      <li v-for="e in entries" :key="e.id" class="flex items-center">
        <SettingsRow
          class="flex-1 min-w-0"
          :row="`vault:${e.id}`"
          :icon="e.kind === 'secret' ? 'i-lucide-key-round' : 'i-lucide-variable'"
          :label="e.name"
          :detail="detail(e)"
          :name="`Edit ${e.name}`"
          @open="emit('edit', e.id)"
        />
        <UDropdownMenu :items="menu(e)" :content="{ align: 'end' }">
          <UButton icon="i-lucide-ellipsis" color="neutral" variant="ghost" size="sm" :aria-label="`Actions for ${e.name}`" />
        </UDropdownMenu>
      </li>
    </ul>

    <UModal :open="!!removing" :title="`Remove ${removing?.name}?`" description="Placeholders that use it stop working. This cannot be undone." @update:open="v => { if (!v) removing = null }">
      <template #footer>
        <div class="flex justify-end gap-2 w-full">
          <UButton label="Cancel" color="neutral" variant="outline" @click="removing = null" />
          <UButton label="Remove" color="error" data-confirm-remove @click="remove" />
        </div>
      </template>
    </UModal>
  </div>
</template>
