<script setup lang="ts">
import UnlockForm from '../UnlockForm.vue'
import { lockState } from '../../lib/unlock'
import { watch, computed, onUnmounted, ref } from 'vue'
import { keys, listModels, loadModels, normalizeBaseUrl, removeProvider, saveProvider, type Provider, lockedKeys, unreadableKeys } from '../../lib/settings'
import { forget, track } from '../../lib/saves'

// Add or edit one provider. The form is a local draft: Cancel and leaving discard it, a failed save
// keeps it open with what was typed, and the editor's own Save is the retry (the banner lists the
// failure but never replays this edit later).
const props = defineProps<{ provider?: Provider, preset?: { name: string, baseUrl: string } }>()
// done carries the saved record's id (a save stores it under a new one), or nothing after removal.
const emit = defineEmits<{ done: [id?: string], cancel: [] }>()
const toast = useToast()

const initial = props.provider
  ? { id: props.provider.id, name: props.provider.name, baseUrl: props.provider.baseUrl, key: keys.value[props.provider.id] ?? '', remember: props.provider.remember }
  : { id: '', name: props.preset?.name ?? '', baseUrl: props.preset?.baseUrl ?? '', key: '', remember: true }
const form = ref({ ...initial })
const snapshot = ref(JSON.stringify(initial))
const dirty = computed(() => JSON.stringify(form.value) !== snapshot.value)

const showKey = ref(false)
const testing = ref(false)
const saving = ref(false)
defineExpose({ dirty, saving })
const error = ref('')
// Its stored key is protected and this session is locked: it cannot be tested or saved without it.
// Its saved key is protected and locked, or damaged: Test and Save stay off until the key is
// entered again or, when locked, until it is unlocked (the field then fills in).
const keyLocked = computed(() => !!props.provider && lockedKeys.value.has(props.provider.id) && !form.value.key)
const keyDamaged = computed(() => !!props.provider && unreadableKeys.value.has(props.provider.id) && !form.value.key)
// While locked, a remembered key cannot be stored (it would need sealing) or used.
const lockedNow = computed(() => lockState.value === 'locked' && form.value.remember)
const keyBlocked = computed(() => keyLocked.value || keyDamaged.value || lockedNow.value)
// Locked in this or another window while open: the key is cleared from the form and from the
// snapshot, and hidden; other edits (name, address, options) stay.
watch(lockState, st => {
  if (st !== 'locked' || !form.value.remember) return
  form.value.key = ''
  showKey.value = false
  snapshot.value = JSON.stringify({ ...JSON.parse(snapshot.value), key: '' })
  error.value = 'Locked: the key was cleared from this form. Unlock to use or save it.'
})
watch([keyLocked, keyDamaged], ([locked, damaged]) => {
  if (locked) error.value = 'The saved key is protected by your passphrase. Unlock below, or enter it again.'
  else if (damaged) error.value = 'The saved key could not be read. Enter it again.'
}, { immediate: true })
// Unlocked in this or another window while open: the key becomes available, unless edited.
watch(() => props.provider && keys.value[props.provider.id], k => {
  if (k && !form.value.key && props.provider && !lockedKeys.value.has(props.provider.id)) { form.value.key = k; snapshot.value = JSON.stringify({ ...JSON.parse(snapshot.value), key: k }); error.value = '' }
})
const saveId = `provider:${initial.id || 'new'}`

async function test(quiet = false) {
  testing.value = true
  error.value = ''
  try {
    const models = await listModels(form.value.baseUrl, form.value.key)
    if (!quiet) toast.add({ title: 'Connected', description: `${models.length} models available`, color: 'success', icon: 'i-lucide-check' })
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
  saving.value = true
  try {
    if (!(await test(true))) return
    const provider: Provider = {
      id: form.value.id || crypto.randomUUID(),
      name: form.value.name.trim() || new URL(normalizeBaseUrl(form.value.baseUrl)).host,
      baseUrl: normalizeBaseUrl(form.value.baseUrl),
      remember: form.value.remember
    }
    let saved: Provider | undefined
    const ok = await track(saveId, { kind: 'credentials', label: provider.name, editor: true }, async () => {
      saved = await saveProvider(provider, form.value.key)
    })
    if (!ok || !saved) return
    const done = saved
    emit('done', done.id)
    await loadModels(done, true).catch(e => {
      if ((e as { cache?: boolean }).cache) track(`models:${done.id}`, { kind: 'models', label: `${done.name} model list` }, () => loadModels(done, true).then(() => {}))
      else toast.add({ title: `${done.name}: could not list models`, description: 'Refresh the model list from the picker.', color: 'warning' })
    })
  } finally {
    saving.value = false
  }
}

const confirmRemove = ref(false)
async function remove() {
  confirmRemove.value = false
  const p = props.provider!
  if (await track(`provider-remove:${p.id}`, { kind: 'settings', label: `Removing ${p.name}` }, () => removeProvider(p.id))) emit('done')
}

// Leaving the editor drops its unsaved edit, and with it the failure notice for that edit.
onUnmounted(() => forget(saveId))
</script>

<template>
  <form class="min-h-full flex flex-col" novalidate @submit.prevent="save">
    <div class="flex-1 p-4 space-y-4">
      <UFormField label="Name">
        <UInput v-model="form.name" placeholder="My gateway" class="w-full" />
      </UFormField>
      <UFormField label="Base URL" required hint="…/v1">
        <UInput v-model="form.baseUrl" placeholder="https://api.openai.com/v1" class="w-full" required type="url" />
      </UFormField>
      <UFormField label="API key">
        <UInput v-model="form.key" :disabled="lockedNow" :type="showKey && !lockedNow ? 'text' : 'password'" placeholder="sk-…" class="w-full" autocomplete="off" :ui="{ trailing: 'pe-1' }">
          <template #trailing>
            <UButton :icon="showKey ? 'i-lucide-eye-off' : 'i-lucide-eye'" color="neutral" variant="link" size="sm" :aria-label="showKey ? 'Hide key' : 'Show key'" :disabled="lockedNow" @click="showKey = !showKey" />
          </template>
        </UInput>
      </UFormField>
      <USwitch v-model="form.remember" label="Remember key on this device" :description="form.remember ? (lockState === 'off' ? 'Stored unencrypted in this Chrome profile until you remove it.' : 'Stored encrypted with your passphrase until you remove it.') : 'Kept until Chrome closes.'" />
      <p v-if="error" role="alert" class="text-sm text-error break-words" data-editor-error>{{ error }}</p>
      <UnlockForm v-if="lockState === 'locked' && (keyLocked || lockedNow)" />
      <div v-if="provider" class="pt-4 border-t border-default">
        <UButton label="Remove provider" icon="i-lucide-trash-2" color="error" variant="ghost" @click="confirmRemove = true" />
      </div>
    </div>
    <div class="sticky bottom-0 flex flex-wrap items-center gap-2 px-4 py-3 border-t border-default bg-default">
      <UButton label="Test connection" color="neutral" variant="outline" :loading="testing && !saving" :disabled="saving || keyBlocked" @click="test()" />
      <UButton label="Cancel" color="neutral" variant="ghost" class="ms-auto" @click="emit('cancel')" />
      <UButton type="submit" label="Save" :loading="saving" :disabled="saving || keyBlocked" />
    </div>
    <UModal v-model:open="confirmRemove" :title="`Remove “${provider?.name}”?`" description="Its key and model list are removed from this device.">
      <template #footer>
        <div class="flex justify-end gap-2 w-full">
          <UButton label="Cancel" color="neutral" variant="outline" @click="confirmRemove = false" />
          <UButton label="Remove" color="error" data-confirm-remove @click="remove" />
        </div>
      </template>
    </UModal>
  </form>
</template>
