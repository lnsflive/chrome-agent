<script setup lang="ts">
import { reactive, ref } from 'vue'
import { keys, listModels, loadModels, normalizeBaseUrl, removeProvider, saveKey, saveSettings, settings, type Provider } from '../lib/settings'
import type { McpServer } from '../lib/mcp'
import McpServerForm from './McpServerForm.vue'

const emit = defineEmits<{ close: [] }>()
const toast = useToast()

const PRESETS = [
  { label: 'OpenAI', name: 'OpenAI', baseUrl: 'https://api.openai.com/v1' },
  { label: 'Custom / gateway', name: '', baseUrl: '' }
]

const blank = () => ({ id: '', name: '', baseUrl: '', key: '', remember: true })
const pform = reactive(blank())
const editing = ref(false)
const testing = ref(false)
const showKey = ref(false)

function startNew(preset = PRESETS[1]!) {
  Object.assign(pform, blank(), { name: preset.name, baseUrl: preset.baseUrl })
  editing.value = true
}

function edit(p: Provider) {
  Object.assign(pform, { ...p, key: keys.value[p.id] ?? '' })
  editing.value = true
}

async function test() {
  testing.value = true
  try {
    const models = await listModels(pform.baseUrl, pform.key)
    toast.add({ title: 'Connected', description: `${models.length} models available`, color: 'success', icon: 'i-lucide-check' })
    return true
  } catch (e) {
    toast.add({ title: 'Connection failed', description: String((e as Error).message), color: 'error', icon: 'i-lucide-circle-x' })
    return false
  } finally {
    testing.value = false
  }
}

async function save() {
  if (!(await test())) return
  const provider: Provider = {
    id: pform.id || crypto.randomUUID(),
    name: pform.name.trim() || new URL(normalizeBaseUrl(pform.baseUrl)).host,
    baseUrl: normalizeBaseUrl(pform.baseUrl),
    remember: pform.remember
  }
  const list = settings.value.providers.filter(p => p.id !== provider.id)
  settings.value.providers = [...list, provider]
  if (!settings.value.providerId) settings.value.providerId = provider.id
  await saveKey(provider, pform.key)
  await saveSettings()
  await loadModels(provider, true)
  editing.value = false
}

async function remove(p: Provider) {
  await removeProvider(p.id)
  editing.value = false
}

// MCP servers are edited in McpServerForm.
const editingServer = ref(false)
const serverToEdit = ref<McpServer>()
function editServer(s?: McpServer) {
  serverToEdit.value = s
  editingServer.value = true
}

async function toggleServer(s: McpServer, enabled: boolean) {
  s.enabled = enabled
  await saveSettings()
}
</script>

<template>
  <div class="flex flex-col h-full">
    <header class="flex items-center gap-2 px-3 h-12 border-b border-default shrink-0">
      <UButton icon="i-lucide-arrow-left" color="neutral" variant="ghost" size="sm" aria-label="Back" @click="editing ? editing = false : editingServer ? editingServer = false : emit('close')" />
      <h1 class="font-semibold text-sm">{{ editing ? (pform.id ? 'Edit provider' : 'Add provider') : editingServer ? (serverToEdit ? 'Edit MCP server' : 'Add MCP server') : 'Settings' }}</h1>
    </header>

    <div v-if="!editing && !editingServer" class="p-4 space-y-6 overflow-y-auto">
      <section class="space-y-2">
        <div class="flex items-center justify-between">
          <h2 class="text-sm font-medium">Providers</h2>
          <UDropdownMenu :items="PRESETS.map(p => ({ label: p.label, onSelect: () => startNew(p) }))">
            <UButton icon="i-lucide-plus" label="Add" size="xs" variant="soft" />
          </UDropdownMenu>
        </div>
        <p v-if="!settings.providers.length" class="text-sm text-muted">
          Add any OpenAI-compatible endpoint: a model gateway, api.openai.com, or a local server.
        </p>
        <UCard v-for="p in settings.providers" :key="p.id" :ui="{ body: 'p-3 sm:p-3' }">
          <div class="flex items-center gap-3">
            <UIcon name="i-lucide-server" class="size-4 text-muted shrink-0" />
            <div class="min-w-0 flex-1">
              <p class="text-sm font-medium truncate">{{ p.name }}</p>
              <p class="text-xs text-muted truncate">{{ p.baseUrl }}</p>
            </div>
            <UBadge v-if="!keys[p.id]" label="No key" color="warning" variant="subtle" size="sm" />
            <UBadge v-else-if="!p.remember" label="Session" color="neutral" variant="subtle" size="sm" />
            <UButton icon="i-lucide-pencil" color="neutral" variant="ghost" size="xs" aria-label="Edit" @click="edit(p)" />
          </div>
        </UCard>
      </section>

      <section class="space-y-2">
        <div class="flex items-center justify-between">
          <h2 class="text-sm font-medium">MCP servers</h2>
          <UButton icon="i-lucide-plus" label="Add server" size="xs" variant="soft" @click="editServer()" />
        </div>
        <p v-if="!settings.mcpServers?.length" class="text-sm text-muted">
          Connect remote MCP servers over HTTP. Their tools work from any tab; tools that change things ask first.
        </p>
        <UCard v-for="s in settings.mcpServers" :key="s.id" :ui="{ body: 'p-3 sm:p-3' }">
          <div class="flex items-center gap-3">
            <UIcon name="i-lucide-plug" class="size-4 text-muted shrink-0" />
            <div class="min-w-0 flex-1">
              <p class="text-sm font-medium truncate">{{ s.name }}</p>
              <p class="text-xs text-muted truncate">{{ s.url }}</p>
            </div>
            <USwitch :model-value="s.enabled" size="sm" :aria-label="`Use ${s.name}`" @update:model-value="toggleServer(s, $event)" />
            <UButton icon="i-lucide-pencil" color="neutral" variant="ghost" size="xs" aria-label="Edit server" @click="editServer(s)" />
          </div>
        </UCard>
      </section>

      <section class="space-y-2">
        <h2 class="text-sm font-medium">Custom instructions</h2>
        <UTextarea v-model="settings.systemPrompt" :rows="4" autoresize class="w-full" placeholder="Added to every conversation, e.g. “Answer in Spanish.”" @blur="saveSettings()" />
      </section>
    </div>

    <McpServerForm v-else-if="editingServer" :server="serverToEdit" @done="editingServer = false" />

    <form v-else class="p-4 space-y-4 overflow-y-auto" @submit.prevent="save">
      <UFormField label="Name">
        <UInput v-model="pform.name" placeholder="My gateway" class="w-full" />
      </UFormField>
      <UFormField label="Base URL" required hint="…/v1">
        <UInput v-model="pform.baseUrl" placeholder="https://api.openai.com/v1" class="w-full" required type="url" />
      </UFormField>
      <UFormField label="API key">
        <UInput v-model="pform.key" :type="showKey ? 'text' : 'password'" placeholder="sk-…" class="w-full" autocomplete="off" :ui="{ trailing: 'pe-1' }">
          <template #trailing>
            <UButton :icon="showKey ? 'i-lucide-eye-off' : 'i-lucide-eye'" color="neutral" variant="link" size="sm" :aria-label="showKey ? 'Hide key' : 'Show key'" @click="showKey = !showKey" />
          </template>
        </UInput>
      </UFormField>
      <USwitch v-model="pform.remember" label="Remember key on this device" :description="pform.remember ? 'Stored in this Chrome profile until you remove it.' : 'Kept until Chrome closes.'" />
      <div class="flex gap-2 pt-2">
        <UButton type="submit" label="Save" :loading="testing" />
        <UButton label="Test connection" color="neutral" variant="outline" :loading="testing" @click="test" />
        <UButton v-if="pform.id" label="Remove" color="error" variant="ghost" class="ms-auto" @click="remove(pform as Provider)" />
      </div>
    </form>
  </div>
</template>
