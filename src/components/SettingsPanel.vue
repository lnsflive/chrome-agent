<script setup lang="ts">
import { reactive, ref } from 'vue'
import { keys, listModels, loadModels, normalizeBaseUrl, removeMcpServer, removeProvider, saveKey, saveMcpServer, saveSettings, settings, type Provider } from '../lib/settings'
import { listMcpTools, type McpServer } from '../lib/mcp'
import { describeKey, revoke } from '../lib/permissions'

const emit = defineEmits<{ close: [] }>()
const toast = useToast()

const PRESETS = [
  { label: 'OpenAI', name: 'OpenAI', baseUrl: 'https://api.openai.com/v1' },
  { label: 'Custom / gateway', name: '', baseUrl: '' }
]

const blank = () => ({ id: '', name: '', baseUrl: '', key: '', remember: true })
const form = reactive(blank())
const editing = ref(false)
const testing = ref(false)
const showKey = ref(false)

function startNew(preset = PRESETS[1]!) {
  Object.assign(form, blank(), { name: preset.name, baseUrl: preset.baseUrl })
  editing.value = true
}

function edit(p: Provider) {
  Object.assign(form, { ...p, key: keys.value[p.id] ?? '' })
  editing.value = true
}

async function test() {
  testing.value = true
  try {
    const models = await listModels(form.baseUrl, form.key)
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
    id: form.id || crypto.randomUUID(),
    name: form.name.trim() || new URL(normalizeBaseUrl(form.baseUrl)).host,
    baseUrl: normalizeBaseUrl(form.baseUrl),
    remember: form.remember
  }
  const list = settings.value.providers.filter(p => p.id !== provider.id)
  settings.value.providers = [...list, provider]
  if (!settings.value.providerId) settings.value.providerId = provider.id
  await saveKey(provider, form.key)
  await saveSettings()
  await loadModels(provider, true)
  editing.value = false
}

async function remove(p: Provider) {
  await removeProvider(p.id)
  editing.value = false
}

// MCP servers: a Streamable HTTP URL and an optional bearer token, kept like a provider key.
const blankMcp = () => ({ id: '', name: '', url: '', token: '', remember: true, allowAll: false })
const mcpForm = ref(blankMcp())
const mcpEditing = ref(false)
const toolCounts = ref<Record<string, number>>({})

function editMcp(s?: McpServer) {
  mcpForm.value = Object.assign(blankMcp(), s ? { ...s, token: keys.value[s.id] ?? '' } : {})
  mcpEditing.value = true
}

const mcpFromForm = (): McpServer => ({
  id: mcpForm.value.id || crypto.randomUUID(),
  name: mcpForm.value.name.trim() || new URL(mcpForm.value.url.trim()).host,
  url: mcpForm.value.url.trim(),
  remember: mcpForm.value.remember,
  allowAll: mcpForm.value.allowAll
})

async function testMcp(server = mcpFromForm()) {
  testing.value = true
  try {
    const tools = await listMcpTools(server, mcpForm.value.token, true)
    if (!tools.length) throw new Error('The server lists no tools. Check the token.')
    toolCounts.value = { ...toolCounts.value, [server.id]: tools.length }
    toast.add({ title: 'Connected', description: `${tools.length} tools available`, color: 'success', icon: 'i-lucide-check' })
    return true
  } catch (e) {
    toast.add({ title: 'Connection failed', description: String((e as Error).message), color: 'error', icon: 'i-lucide-circle-x' })
    return false
  } finally {
    testing.value = false
  }
}

async function saveMcp() {
  const server = mcpFromForm()
  if (settings.value.mcpServers.some(s => s.name === server.name && s.id !== server.id)) {
    toast.add({ title: 'Name in use', description: 'Each MCP server needs its own name: the model calls it by name.', color: 'error', icon: 'i-lucide-circle-x' })
    return
  }
  if (!(await testMcp(server))) return
  await saveMcpServer(server, mcpForm.value.token)
  mcpEditing.value = false
}

async function removeMcp() {
  await removeMcpServer(mcpForm.value.id)
  mcpEditing.value = false
}

function back() {
  if (editing.value) editing.value = false
  else if (mcpEditing.value) mcpEditing.value = false
  else emit('close')
}
</script>

<template>
  <div class="flex flex-col h-full">
    <header class="flex items-center gap-2 px-3 h-12 border-b border-default shrink-0">
      <UButton icon="i-lucide-arrow-left" color="neutral" variant="ghost" size="sm" aria-label="Back" @click="back" />
      <h1 class="font-semibold text-sm">{{ editing ? (form.id ? 'Edit provider' : 'Add provider') : mcpEditing ? (mcpForm.id ? 'Edit MCP server' : 'Add MCP server') : 'Settings' }}</h1>
    </header>

    <div v-if="!editing && !mcpEditing" class="p-4 space-y-6 overflow-y-auto">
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
          <UButton icon="i-lucide-plus" label="Add" size="xs" variant="soft" aria-label="Add MCP server" @click="editMcp()" />
        </div>
        <p v-if="!settings.mcpServers.length" class="text-sm text-muted">
          Give the assistant tools from your own services: any MCP server over Streamable HTTP, with an optional bearer token.
        </p>
        <UCard v-for="s in settings.mcpServers" :key="s.id" :ui="{ body: 'p-3 sm:p-3' }">
          <div class="flex items-center gap-3">
            <UIcon name="i-lucide-plug" class="size-4 text-muted shrink-0" />
            <div class="min-w-0 flex-1">
              <p class="text-sm font-medium truncate">{{ s.name }}</p>
              <p class="text-xs text-muted truncate">{{ s.url }}</p>
            </div>
            <UBadge v-if="toolCounts[s.id]" :label="`${toolCounts[s.id]} tools`" color="neutral" variant="subtle" size="sm" />
            <UBadge v-if="keys[s.id] && !s.remember" label="Session" color="neutral" variant="subtle" size="sm" />
            <UBadge v-if="s.allowAll" label="Never asks" color="warning" variant="subtle" size="sm" />
            <UButton icon="i-lucide-pencil" color="neutral" variant="ghost" size="xs" aria-label="Edit" @click="editMcp(s)" />
          </div>
        </UCard>
      </section>

      <section v-if="settings.allowedTools?.length" class="space-y-2" data-allowed-tools>
        <h2 class="text-sm font-medium">Always allowed</h2>
        <p class="text-xs text-muted">These run without the confirm card. Remove one to be asked again.</p>
        <div v-for="k in settings.allowedTools" :key="k" class="flex items-center gap-2 text-sm">
          <UIcon :name="describeKey(k).kind === 'Page action' ? 'i-lucide-zap' : 'i-lucide-plug'" class="size-4 text-muted shrink-0" />
          <div class="min-w-0 flex-1">
            <p class="truncate"><code>{{ describeKey(k).tool }}</code></p>
            <p class="text-xs text-muted truncate">{{ describeKey(k).kind }} · {{ describeKey(k).where }}</p>
          </div>
          <UButton icon="i-lucide-x" color="neutral" variant="ghost" size="xs" :aria-label="`Stop allowing ${describeKey(k).tool}`" @click="revoke(k)" />
        </div>
      </section>

      <section class="space-y-2">
        <h2 class="text-sm font-medium">Custom instructions</h2>
        <UTextarea v-model="settings.systemPrompt" :rows="4" autoresize class="w-full" placeholder="Added to every conversation, e.g. “Answer in Spanish.”" @blur="saveSettings()" />
      </section>
    </div>

    <form v-else-if="editing" class="p-4 space-y-4 overflow-y-auto" @submit.prevent="save">
      <UFormField label="Name">
        <UInput v-model="form.name" placeholder="My gateway" class="w-full" />
      </UFormField>
      <UFormField label="Base URL" required hint="…/v1">
        <UInput v-model="form.baseUrl" placeholder="https://api.openai.com/v1" class="w-full" required type="url" />
      </UFormField>
      <UFormField label="API key">
        <UInput v-model="form.key" :type="showKey ? 'text' : 'password'" placeholder="sk-…" class="w-full" autocomplete="off" :ui="{ trailing: 'pe-1' }">
          <template #trailing>
            <UButton :icon="showKey ? 'i-lucide-eye-off' : 'i-lucide-eye'" color="neutral" variant="link" size="sm" :aria-label="showKey ? 'Hide key' : 'Show key'" @click="showKey = !showKey" />
          </template>
        </UInput>
      </UFormField>
      <USwitch v-model="form.remember" label="Remember key on this device" :description="form.remember ? 'Stored in this Chrome profile until you remove it.' : 'Kept until Chrome closes.'" />
      <div class="flex gap-2 pt-2">
        <UButton type="submit" label="Save" :loading="testing" />
        <UButton label="Test connection" color="neutral" variant="outline" :loading="testing" @click="test" />
        <UButton v-if="form.id" label="Remove" color="error" variant="ghost" class="ms-auto" @click="remove(form as Provider)" />
      </div>
    </form>

    <form v-else-if="mcpEditing" class="p-4 space-y-4 overflow-y-auto" @submit.prevent="saveMcp">
      <UFormField label="Name" hint="The model calls it by this name">
        <UInput v-model="mcpForm.name" placeholder="my-service" class="w-full" />
      </UFormField>
      <UFormField label="URL" required>
        <UInput v-model="mcpForm.url" placeholder="https://example.com/mcp" class="w-full" required type="url" />
      </UFormField>
      <UFormField label="Bearer token">
        <UInput v-model="mcpForm.token" :type="showKey ? 'text' : 'password'" placeholder="Optional" class="w-full" autocomplete="off" :ui="{ trailing: 'pe-1' }">
          <template #trailing>
            <UButton :icon="showKey ? 'i-lucide-eye-off' : 'i-lucide-eye'" color="neutral" variant="link" size="sm" :aria-label="showKey ? 'Hide token' : 'Show token'" @click="showKey = !showKey" />
          </template>
        </UInput>
      </UFormField>
      <USwitch v-model="mcpForm.remember" label="Remember token on this device" :description="mcpForm.remember ? 'Stored in this Chrome profile until you remove it.' : 'Kept until Chrome closes.'" />
      <USwitch
        v-model="mcpForm.allowAll"
        label="Run all tools without asking"
        :description="mcpForm.allowAll ? 'Every tool on this server runs straight away, including ones that create, change or delete things. Only use this for a server you trust.' : 'Tools that are not read-only show a confirm card first. You can also allow single tools from the card.'"
      />
      <div class="flex gap-2 pt-2">
        <UButton type="submit" label="Save" :loading="testing" />
        <UButton label="Test connection" color="neutral" variant="outline" :loading="testing" @click="testMcp()" />
        <UButton v-if="mcpForm.id" label="Remove" color="error" variant="ghost" class="ms-auto" @click="removeMcp" />
      </div>
    </form>
  </div>
</template>
