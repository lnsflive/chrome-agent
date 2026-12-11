<script setup lang="ts">
import { ref } from 'vue'
import { keys, removeMcpServer, saveKey, saveSettings, settings } from '../lib/settings'
import { forget, probe, type McpServer } from '../lib/mcp'

// One MCP server: a Streamable HTTP URL and an optional bearer token, stored like provider keys.
const props = defineProps<{ server?: McpServer }>()
const emit = defineEmits<{ done: [] }>()
const toast = useToast()
const testing = ref(false)
const showKey = ref(false)

const id = props.server?.id ?? ''
const name = ref(props.server?.name ?? '')
const url = ref(props.server?.url ?? '')
const token = ref(props.server ? keys.value[props.server.id] ?? '' : '')
const remember = ref(props.server?.remember ?? true)
const enabled = props.server?.enabled ?? true

async function testServer() {
  testing.value = true
  try {
    const info = await probe(url.value.trim(), token.value)
    // Some servers (webbot) answer a wrong token with an empty list instead of 401.
    if (!info.tools) toast.add({ title: 'Connected, but no tools', description: 'The server offers no tools. Check the token.', color: 'warning', icon: 'i-lucide-triangle-alert' })
    else toast.add({ title: 'Connected', description: `${info.name ?? 'Server'}: ${info.tools} tools`, color: 'success', icon: 'i-lucide-check' })
    return info
  } catch (e) {
    toast.add({ title: 'Connection failed', description: String((e as Error).message), color: 'error', icon: 'i-lucide-circle-x' })
    return null
  } finally {
    testing.value = false
  }
}

async function saveServer() {
  const info = await testServer()
  if (!info) return
  const server: McpServer = {
    id: id || crypto.randomUUID(),
    name: name.value.trim() || info.name || new URL(url.value).host,
    url: url.value.trim(),
    enabled: enabled,
    remember: remember.value
  }
  settings.value.mcpServers = [...(settings.value.mcpServers ?? []).filter(s => s.id !== server.id), server]
  forget(server.id)
  await saveKey(server, token.value)
  await saveSettings()
  emit('done')
}

async function removeServer() {
  await removeMcpServer(id)
  emit('done')
}
</script>

<template>
  <form class="p-4 space-y-4 overflow-y-auto" @submit.prevent="saveServer">
    <UFormField label="Name">
      <UInput v-model="name" placeholder="My server" class="w-full" />
    </UFormField>
    <UFormField label="URL" required hint="Streamable HTTP">
      <UInput v-model="url" placeholder="https://example.com/mcp" class="w-full" required />
    </UFormField>
    <UFormField label="Bearer token">
      <UInput v-model="token" :type="showKey ? 'text' : 'password'" placeholder="Optional" class="w-full" autocomplete="off" :ui="{ trailing: 'pe-1' }">
        <template #trailing>
          <UButton :icon="showKey ? 'i-lucide-eye-off' : 'i-lucide-eye'" color="neutral" variant="link" size="sm" :aria-label="showKey ? 'Hide token' : 'Show token'" @click="showKey = !showKey" />
        </template>
      </UInput>
    </UFormField>
    <USwitch v-model="remember" label="Remember token on this device" :description="remember ? 'Stored in this Chrome profile until you remove it.' : 'Kept until Chrome closes.'" />
    <div class="flex gap-2 pt-2">
      <UButton type="submit" label="Save" :loading="testing" />
      <UButton label="Test connection" color="neutral" variant="outline" :loading="testing" @click="testServer" />
      <UButton v-if="props.server" label="Remove" color="error" variant="ghost" class="ms-auto" @click="removeServer" />
    </div>
  </form>
</template>
