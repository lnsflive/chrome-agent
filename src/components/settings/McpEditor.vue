<script setup lang="ts">
import UnlockForm from '../UnlockForm.vue'
import { lockState } from '../../lib/unlock'
import { watch, computed, onUnmounted, ref } from 'vue'
import { keys, removeMcpServer, saveMcpServer, settings, lockedKeys, unreadableKeys } from '../../lib/settings'
import { forget, track } from '../../lib/saves'
import { listMcpTools, type McpServer } from '../../lib/mcp'
import { toolCounts } from './state'

// Add or edit one MCP server: a Streamable HTTP URL and an optional bearer token, kept like a
// provider key. Same draft rules as the provider editor.
const props = defineProps<{ server?: McpServer }>()
// done carries the saved record's id (a save stores it under a new one), or nothing after removal.
const emit = defineEmits<{ done: [id?: string], cancel: [] }>()
const toast = useToast()

const blank = { id: '', name: '', url: '', token: '', remember: true, allowAll: false }
const initial = props.server ? { ...blank, ...props.server, allowAll: !!props.server.allowAll, token: keys.value[props.server.id] ?? '' } : blank
const form = ref({ ...initial })
const snapshot = ref(JSON.stringify(initial))
const dirty = computed(() => JSON.stringify(form.value) !== snapshot.value)

const showToken = ref(false)
const testing = ref(false)
const saving = ref(false)
defineExpose({ dirty, saving })
const error = ref('')
// Its stored token is protected and this session is locked: it cannot be tested or saved without it.
// Its saved token is protected and locked, or damaged: Test and Save stay off until the token is
// entered again or, when locked, until it is unlocked (the field then fills in).
const keyLocked = computed(() => !!props.server && lockedKeys.value.has(props.server.id) && !form.value.token)
const keyDamaged = computed(() => !!props.server && unreadableKeys.value.has(props.server.id) && !form.value.token)
// While locked, a remembered token cannot be stored (it would need sealing) or used.
const lockedNow = computed(() => lockState.value === 'locked' && form.value.remember)
const keyBlocked = computed(() => keyLocked.value || keyDamaged.value || lockedNow.value)
// Locked in this or another window while open: the token is cleared from the form and from the
// snapshot, and hidden; other edits (name, address, options) stay.
watch(lockState, st => {
  if (st !== 'locked' || !form.value.remember) return
  form.value.token = ''
  showToken.value = false
  snapshot.value = JSON.stringify({ ...JSON.parse(snapshot.value), token: '' })
  error.value = 'Locked: the token was cleared from this form. Unlock to use or save it.'
})
watch([keyLocked, keyDamaged], ([locked, damaged]) => {
  if (locked) error.value = 'The saved token is protected by your passphrase. Unlock below, or enter it again.'
  else if (damaged) error.value = 'The saved token could not be read. Enter it again.'
}, { immediate: true })
// Unlocked in this or another window while open: the token becomes available, unless edited.
watch(() => props.server && keys.value[props.server.id], k => {
  if (k && !form.value.token && props.server && !lockedKeys.value.has(props.server.id)) { form.value.token = k; snapshot.value = JSON.stringify({ ...JSON.parse(snapshot.value), token: k }); error.value = '' }
})
const saveId = `mcp:${initial.id || 'new'}`

const fromForm = (): McpServer => ({
  id: form.value.id || crypto.randomUUID(),
  name: form.value.name.trim() || new URL(form.value.url.trim()).host,
  url: form.value.url.trim(),
  remember: form.value.remember,
  allowAll: form.value.allowAll
})

async function test(server = fromForm(), quiet = false) {
  testing.value = true
  error.value = ''
  try {
    const tools = await listMcpTools(server, form.value.token, true)
    if (!tools.length) throw new Error('The server lists no tools. Check the token.')
    toolCounts.value = { ...toolCounts.value, [server.id]: tools.length }
    if (!quiet) toast.add({ title: 'Connected', description: `${tools.length} tools available`, color: 'success', icon: 'i-lucide-check' })
    return true
  } catch (e) {
    error.value = `Connection failed: ${(e as Error).message}`
    return false
  } finally {
    testing.value = false
  }
}

async function save() {
  if (keyBlocked.value) return
  if (saving.value) return
  error.value = ''
  let server: McpServer
  try { server = fromForm() } catch { error.value = 'Enter the server’s URL, like https://example.com/mcp.'; return }
  if (settings.value.mcpServers.some(s => s.name === server.name && s.id !== server.id)) {
    error.value = 'Name in use: each MCP server needs its own name, because the model calls it by name.'
    return
  }
  saving.value = true
  try {
    if (!(await test(server, true))) return
    const token = form.value.token
    let savedId: string | undefined
    const ok = await track(saveId, { kind: 'credentials', label: server.name, editor: true }, async () => {
      const saved = await saveMcpServer(server, token)
      savedId = saved.id
      toolCounts.value = { ...toolCounts.value, [saved.id]: toolCounts.value[server.id] ?? 0 }
    })
    if (ok) emit('done', savedId)
  } finally {
    saving.value = false
  }
}

const confirmRemove = ref(false)
async function remove() {
  confirmRemove.value = false
  const { id, name } = props.server!
  if (await track(`mcp-remove:${id}`, { kind: 'settings', label: `Removing ${name}` }, () => removeMcpServer(id))) emit('done')
}

onUnmounted(() => forget(saveId))
</script>

<template>
  <form class="min-h-full flex flex-col" novalidate @submit.prevent="save">
    <div class="flex-1 p-4 space-y-4">
      <UFormField label="Name" hint="The model calls it by this name">
        <UInput v-model="form.name" placeholder="my-service" class="w-full" />
      </UFormField>
      <UFormField label="URL" required>
        <UInput v-model="form.url" placeholder="https://example.com/mcp" class="w-full" required type="url" />
      </UFormField>
      <UFormField label="Bearer token">
        <UInput v-model="form.token" :disabled="lockedNow" :type="showToken && !lockedNow ? 'text' : 'password'" placeholder="Optional" class="w-full" autocomplete="off" :ui="{ trailing: 'pe-1' }">
          <template #trailing>
            <UButton :icon="showToken ? 'i-lucide-eye-off' : 'i-lucide-eye'" color="neutral" variant="link" size="sm" :aria-label="showToken ? 'Hide token' : 'Show token'" :disabled="lockedNow" @click="showToken = !showToken" />
          </template>
        </UInput>
      </UFormField>
      <USwitch v-model="form.remember" label="Remember token on this device" :description="form.remember ? (lockState === 'off' ? 'Stored unencrypted in this Chrome profile until you remove it.' : 'Stored encrypted with your passphrase until you remove it.') : 'Kept until Chrome closes.'" />
      <USwitch
        v-model="form.allowAll"
        label="Run all tools without asking"
        :description="form.allowAll ? 'Every tool on this server runs straight away, including ones that create, change or delete things. Only use this for a server you trust.' : 'Tools follow your permission mode. You can also allow individual tools from their confirmation card.'"
      />
      <p v-if="error" role="alert" class="text-sm text-error break-words" data-editor-error>{{ error }}</p>
      <UnlockForm v-if="lockState === 'locked' && (keyLocked || lockedNow)" />
      <div v-if="server" class="pt-4 border-t border-default">
        <UButton label="Remove server" icon="i-lucide-trash-2" color="error" variant="ghost" @click="confirmRemove = true" />
      </div>
    </div>
    <div class="sticky bottom-0 flex flex-wrap items-center gap-2 px-4 py-3 border-t border-default bg-default">
      <UButton label="Test connection" color="neutral" variant="outline" :loading="testing && !saving" :disabled="saving || keyBlocked" @click="test()" />
      <UButton label="Cancel" color="neutral" variant="ghost" class="ms-auto" @click="emit('cancel')" />
      <UButton type="submit" label="Save" :loading="saving" :disabled="saving || keyBlocked" />
    </div>
    <UModal v-model:open="confirmRemove" :title="`Remove “${server?.name}”?`" description="Its token is removed from this device and the assistant loses its tools.">
      <template #footer>
        <div class="flex justify-end gap-2 w-full">
          <UButton label="Cancel" color="neutral" variant="outline" @click="confirmRemove = false" />
          <UButton label="Remove" color="error" data-confirm-remove @click="remove" />
        </div>
      </template>
    </UModal>
  </form>
</template>
