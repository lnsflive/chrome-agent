<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { keys, lockedKeys, settings, type Provider } from '../lib/settings'
import { lockState } from '../lib/unlock'
import PassphraseSection from './settings/PassphraseSection.vue'
import type { McpServer } from '../lib/mcp'
import { MODES, currentMode } from '../lib/modes'
import SettingsRow from './settings/SettingsRow.vue'
import ProviderEditor from './settings/ProviderEditor.vue'
import McpEditor from './settings/McpEditor.vue'
import PermissionsSection from './settings/PermissionsSection.vue'
import InstructionsSection from './settings/InstructionsSection.vue'
import VaultSection from './settings/VaultSection.vue'
import VaultEditor from './settings/VaultEditor.vue'
import { entries as vault, loadVault, type VaultEntry } from '../lib/vault'
import { toolCounts } from './settings/state'

// Settings is a stack of screens: the index, a section, an editor. Back (and Escape, once no menu or
// dialog is open) goes one step up, and from the index back to the chat. Going back puts focus and
// scroll where they were, on the row that opened the screen.
type Screen =
  | { name: 'index' }
  | { name: 'providers' }
  | { name: 'mcp' }
  | { name: 'permissions' }
  | { name: 'instructions' }
  | { name: 'vault' }
  | { name: 'passphrase' }
  | { name: 'vault-entry', id?: string }
  | { name: 'provider', id?: string, preset?: { name: string, baseUrl: string } }
  | { name: 'mcp-server', id?: string }

const props = defineProps<{ start?: 'index' | 'providers' }>()
const emit = defineEmits<{ close: [] }>()

const PRESETS = [
  { label: 'OpenAI', name: 'OpenAI', baseUrl: 'https://api.openai.com/v1' },
  { label: 'Custom / gateway', name: '', baseUrl: '' }
]

// Each entry remembers the row that opened the next screen and how far its body was scrolled.
const stack = ref<Array<{ screen: Screen, row?: string, scroll?: number }>>(
  props.start === 'providers' ? [{ screen: { name: 'index' }, row: 'providers' }, { screen: { name: 'providers' } }] : [{ screen: { name: 'index' } }]
)
const screen = computed(() => stack.value.at(-1)!.screen)
const body = ref<HTMLElement | null>(null)
const backButton = ref<{ $el: HTMLElement } | null>(null)
// A new screen focuses its heading, so a screen reader announces it and no tooltip pops up.
const heading = ref<HTMLElement | null>(null)
// The open editor or section with unsaved edits exposes `dirty`.
const page = ref<{ dirty?: boolean, saving?: boolean } | null>(null)

function open(next: Screen, row?: string) {
  const top = stack.value.at(-1)!
  top.row = row
  top.scroll = body.value?.scrollTop ?? 0
  stack.value.push({ screen: next })
  nextTick(() => {
    body.value?.scrollTo(0, 0)
    heading.value?.focus()
  })
}

// `focusRow` overrides the row to return to: after a save, the saved record's row (new id).
function pop(focusRow?: string) {
  if (stack.value.length === 1) return emit('close')
  stack.value.pop()
  const top = stack.value.at(-1)!
  if (focusRow) top.row = focusRow
  const screenNow = top.screen
  // A saved record's row can render a moment later: the list updates when storage reports the
  // write. Wait briefly for it, unless the user has moved on, then fall back to Back.
  const restore = (tries: number) => {
    if (stack.value.at(-1)?.screen !== screenNow) return
    const row = top.row && body.value?.querySelector<HTMLElement>(`[data-settings-row="${top.row}"]`)
    if (row) {
      row.focus({ preventScroll: true })
      row.scrollIntoView({ block: 'nearest' })
    } else if (focusRow && tries > 0) setTimeout(() => restore(tries - 1), 50)
    else backButton.value?.$el.focus()
  }
  nextTick(() => {
    if (body.value) body.value.scrollTop = top.scroll ?? 0
    restore(40)
  })
}
// A save returns to the list on the saved row; a removal or Cancel on the row that opened it.
const saved = (prefix: string) => (id?: string) => pop(id ? `${prefix}:${id}` : undefined)

// Back on an editor with unsaved edits asks first. Cancel in an editor discards without asking.
const confirmDiscard = ref(false)
function back() {
  if (page.value?.dirty) confirmDiscard.value = true
  else pop()
}
// Leave once the dialog has closed: closing hands focus back to Back, which would undo the restore.
let leaving = false
function discard() {
  leaving = true
  confirmDiscard.value = false
}
function afterDialog() {
  if (leaving) { leaving = false; pop() }
}

// Escape: an open menu or dialog handles it first (they are dismissable layers); otherwise Back.
function onKey(e: KeyboardEvent) {
  if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing) return
  if (document.querySelector('[data-dismissable-layer]')) return
  e.preventDefault()
  back()
}
onMounted(() => {
  loadVault()
  window.addEventListener('keydown', onKey)
  nextTick(() => heading.value?.focus())
})
onUnmounted(() => window.removeEventListener('keydown', onKey))

// An entry removed in another panel closes its editor here. A save in this editor replaces the
// entry under a fresh id (settings.ts), so it is not a removal.
watch(() => [settings.value.providers.map(p => p.id).join(), settings.value.mcpServers.map(m => m.id).join(), vault.value.map(e => e.id).join()], () => {
  const s = screen.value
  if (page.value?.saving) return
  if (s.name === 'vault-entry' && s.id && !vault.value.some(e => e.id === s.id)) pop()
  if (s.name === 'provider' && s.id && !settings.value.providers.some(p => p.id === s.id)) pop()
  if (s.name === 'mcp-server' && s.id && !settings.value.mcpServers.some(m => m.id === s.id)) pop()
})

const titles: Record<Screen['name'], string> = {
  index: 'Settings', providers: 'Providers', mcp: 'MCP servers', permissions: 'Permissions', instructions: 'Instructions', provider: 'Provider', 'mcp-server': 'MCP server', vault: 'Vault', 'vault-entry': 'Vault entry', passphrase: 'Passphrase'
}
const title = computed(() => {
  const s = screen.value
  if (s.name === 'provider') return s.id ? 'Edit provider' : 'Add provider'
  if (s.name === 'mcp-server') return s.id ? 'Edit MCP server' : 'Add MCP server'
  if (s.name === 'vault-entry') return s.id ? 'Edit entry' : 'Add entry'
  return titles[s.name]
})
// An editor works on the entry as it was when opened: saving replaces it under a new id.
const opened = ref<{ provider?: Provider, server?: McpServer, entry?: VaultEntry }>({})
watch(() => stack.value.length, () => {
  const s = screen.value
  opened.value = {
    provider: s.name === 'provider' && s.id ? settings.value.providers.find(p => p.id === s.id) : undefined,
    server: s.name === 'mcp-server' && s.id ? settings.value.mcpServers.find(m => m.id === s.id) : undefined,
    entry: s.name === 'vault-entry' && s.id ? vault.value.find(e => e.id === s.id) : undefined
  }
})

const count = (n: number, one: string, many: string) => n ? `${n} ${n === 1 ? one : many}` : 'None yet'
</script>

<template>
  <div class="flex flex-col flex-1 min-h-0" data-settings :data-settings-screen="screen.name">
    <header class="flex items-center gap-1 px-2 h-12 border-b border-default shrink-0">
      <UTooltip :text="stack.length === 1 ? 'Back to chat' : 'Back'">
        <UButton ref="backButton" icon="i-lucide-arrow-left" color="neutral" variant="ghost" size="sm" aria-label="Back" @click="back" />
      </UTooltip>
      <h1 ref="heading" tabindex="-1" class="flex-1 min-w-0 truncate font-semibold text-sm text-highlighted outline-none">{{ title }}</h1>
      <UDropdownMenu v-if="screen.name === 'providers'" :items="PRESETS.map(p => ({ label: p.label, onSelect: () => open({ name: 'provider', preset: p }) }))" :content="{ align: 'end' }">
        <UButton icon="i-lucide-plus" label="Add" size="sm" variant="soft" aria-label="Add provider" />
      </UDropdownMenu>
      <UButton v-else-if="screen.name === 'mcp'" icon="i-lucide-plus" label="Add" size="sm" variant="soft" aria-label="Add MCP server" @click="open({ name: 'mcp-server' })" />
      <UButton v-else-if="screen.name === 'vault'" icon="i-lucide-plus" label="Add" size="sm" variant="soft" aria-label="Add vault entry" @click="open({ name: 'vault-entry' })" />
    </header>

    <div ref="body" class="flex-1 min-h-0 overflow-y-auto overflow-x-hidden">
      <nav v-if="screen.name === 'index'" class="p-2" aria-label="Settings sections">
        <SettingsRow row="providers" icon="i-lucide-server" label="Providers" :detail="count(settings.providers.length, 'provider', 'providers')" @open="open({ name: 'providers' }, 'providers')" />
        <SettingsRow row="mcp" icon="i-lucide-plug" label="MCP servers" :detail="count(settings.mcpServers.length, 'server', 'servers')" @open="open({ name: 'mcp' }, 'mcp')" />
        <SettingsRow row="permissions" icon="i-lucide-shield-check" label="Permissions" :value="MODES[currentMode()].label" @open="open({ name: 'permissions' }, 'permissions')" />
        <SettingsRow row="vault" icon="i-lucide-key-round" label="Vault" :detail="vault.length ? `${vault.length} ${vault.length === 1 ? 'entry' : 'entries'}` : 'None yet'" @open="open({ name: 'vault' }, 'vault')" />
        <SettingsRow row="passphrase" icon="i-lucide-lock" label="Passphrase" :value="{ off: 'Off', locked: 'Locked', unlocked: 'On' }[lockState]" @open="open({ name: 'passphrase' }, 'passphrase')" />
        <SettingsRow row="instructions" icon="i-lucide-message-square-text" label="Instructions" :detail="settings.systemPrompt ? 'On' : 'None'" @open="open({ name: 'instructions' }, 'instructions')" />
      </nav>

      <div v-else-if="screen.name === 'providers'" class="p-2">
        <div v-if="!settings.providers.length" class="px-3 py-6 text-center space-y-1" data-settings-empty>
          <p class="text-sm text-highlighted">No providers yet</p>
          <p class="text-sm text-muted">Add any OpenAI-compatible endpoint: a model gateway, api.openai.com, or a local server.</p>
        </div>
        <SettingsRow
          v-for="p in settings.providers"
          :key="p.id"
          :row="`provider:${p.id}`"
          icon="i-lucide-server"
          :label="p.name"
          :detail="p.baseUrl"
          :name="`Edit ${p.name}`"
          @open="open({ name: 'provider', id: p.id }, `provider:${p.id}`)"
        >
          <template v-if="!keys[p.id] || !p.remember">
            <UBadge v-if="lockedKeys.has(p.id)" label="Locked" color="neutral" variant="subtle" size="sm" />
            <UBadge v-else-if="!keys[p.id]" label="No key" color="warning" variant="subtle" size="sm" />
            <UBadge v-else label="Session" color="neutral" variant="subtle" size="sm" />
          </template>
        </SettingsRow>
      </div>

      <div v-else-if="screen.name === 'mcp'" class="p-2">
        <div v-if="!settings.mcpServers.length" class="px-3 py-6 text-center space-y-1" data-settings-empty>
          <p class="text-sm text-highlighted">No MCP servers yet</p>
          <p class="text-sm text-muted">Give the assistant tools from your own services: any MCP server over Streamable HTTP, with an optional bearer token.</p>
        </div>
        <SettingsRow
          v-for="s in settings.mcpServers"
          :key="s.id"
          :row="`mcp:${s.id}`"
          icon="i-lucide-plug"
          :label="s.name"
          :detail="s.url"
          :name="`Edit ${s.name}`"
          @open="open({ name: 'mcp-server', id: s.id }, `mcp:${s.id}`)"
        >
          <template v-if="toolCounts[s.id] || (keys[s.id] && !s.remember) || s.allowAll || lockedKeys.has(s.id)">
            <UBadge v-if="lockedKeys.has(s.id)" label="Locked" color="neutral" variant="subtle" size="sm" />
            <UBadge v-if="toolCounts[s.id]" :label="`${toolCounts[s.id]} tools`" color="neutral" variant="subtle" size="sm" />
            <UBadge v-if="keys[s.id] && !s.remember" label="Session" color="neutral" variant="subtle" size="sm" />
            <UBadge v-if="s.allowAll" label="Never asks" color="warning" variant="subtle" size="sm" />
          </template>
        </SettingsRow>
      </div>

      <PermissionsSection v-else-if="screen.name === 'permissions'" />
      <InstructionsSection v-else-if="screen.name === 'instructions'" ref="page" />
      <PassphraseSection v-else-if="screen.name === 'passphrase'" ref="page" />
      <VaultSection v-else-if="screen.name === 'vault'" @edit="id => open({ name: 'vault-entry', id }, `vault:${id}`)" />
      <VaultEditor v-else-if="screen.name === 'vault-entry'" ref="page" :key="screen.id ?? 'new'" :entry="opened.entry" @done="saved('vault')($event)" @cancel="pop()" />
      <ProviderEditor v-else-if="screen.name === 'provider'" ref="page" :key="screen.id ?? 'new'" :provider="opened.provider" :preset="screen.preset" @done="saved('provider')($event)" @cancel="pop()" />
      <McpEditor v-else-if="screen.name === 'mcp-server'" ref="page" :key="screen.id ?? 'new'" :server="opened.server" @done="saved('mcp')($event)" @cancel="pop()" />
    </div>

    <UModal v-model:open="confirmDiscard" title="Discard changes?" @after:leave="afterDialog" description="What you changed on this screen is not saved.">
      <template #footer>
        <div class="flex justify-end gap-2 w-full">
          <UButton label="Keep editing" color="neutral" variant="outline" @click="confirmDiscard = false" />
          <UButton label="Discard" color="error" data-confirm-discard @click="discard" />
        </div>
      </template>
    </UModal>
  </div>
</template>
