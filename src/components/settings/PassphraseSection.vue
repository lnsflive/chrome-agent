<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from 'vue'
import { lockState, lockNow, refreshLock, unlock } from '../../lib/unlock'
import { createConfig, unlockWith, WrongPassphrase } from '../../lib/lock'
import { CONFIG, convert, readConfig, setChatEncryption } from '../../lib/protect'
import { loadSettings } from '../../lib/settings'
import { loadVault } from '../../lib/vault'

// Passphrase protection: Off shows Set; Locked shows Unlock; Unlocked shows Lock now, Change and
// Remove. One form at a time; every field is cleared when it closes. A passphrase is never shown,
// stored or put in an error.
type Form = 'set' | 'unlock' | 'change' | 'remove' | null
const form = ref<Form>(null)
const current = ref(''), next = ref(''), confirm = ref('')
const error = ref('')
const busy = ref(false)
const progress = ref('')
const dirty = computed(() => !!(current.value || next.value || confirm.value))
defineExpose({ dirty, saving: busy })

const MIN = 8
const clear = () => { current.value = ''; next.value = ''; confirm.value = ''; error.value = '' }
function show(f: Form) { clear(); form.value = f }
function close() { clear(); form.value = null }
onUnmounted(clear)
// Whether chat history is sealed too: an option, off unless turned on.
const chats = ref(false)
const readChats = async () => { chats.value = !!(await readConfig().catch(() => ({ config: null }))).config?.chats }
refreshLock().then(readChats).catch(() => {})
watch(lockState, () => { readChats() })
// Turned on or off in another window: this screen's switch follows at once.
const onConfig = (changes: Record<string, unknown>, area: string) => { if (area === 'local' && CONFIG in changes) readChats() }
if (typeof chrome !== 'undefined' && chrome.storage?.onChanged) chrome.storage.onChanged.addListener(onConfig)
onUnmounted(() => chrome.storage?.onChanged?.removeListener?.(onConfig))
const chatsBusy = ref(false)
const chatsError = ref('')
async function toggleChats(on: boolean) {
  if (chatsBusy.value) return
  chatsBusy.value = true
  chatsError.value = ''
  try {
    const u = (await refreshLock()).unlocked
    if (!u) throw new Error('Unlock first.')
    await setChatEncryption(u, on)
  } catch (e) {
    chatsError.value = (e as Error).message
  } finally {
    await readChats()
    chatsBusy.value = false
  }
}

function checkNew() {
  if (next.value.length < MIN) return `Use at least ${MIN} characters.`
  if (next.value !== confirm.value) return 'The two passphrases do not match.'
  return ''
}

async function run(work: () => Promise<void>) {
  if (busy.value) return
  busy.value = true
  error.value = ''
  try {
    await work()
    // Credentials and entries are read again in their new form.
    await Promise.all([loadSettings(), loadVault()]).catch(() => {})
    close()
  } catch (e) {
    error.value = e instanceof WrongPassphrase ? 'That passphrase is not right.' : (e as Error).message
    current.value = ''
  } finally {
    busy.value = false
    progress.value = ''
  }
}

const set = () => run(async () => {
  const bad = checkNew(); if (bad) throw new Error(bad)
  progress.value = 'Protecting saved keys and secrets…'
  const { last } = await readConfig()
  await convert(null, await createConfig(next.value, last))
})
const doUnlock = () => run(async () => {
  if (!current.value) throw new Error('Enter your passphrase.')
  await unlock(current.value)
})
const change = () => run(async () => {
  const { config, last } = await readConfig()
  if (!config) throw new Error('Passphrase protection is off.')
  const from = await unlockWith(current.value, config)
  const bad = checkNew(); if (bad) throw new Error(bad)
  progress.value = 'Protecting with the new passphrase…'
  // The chat-history choice in force when it commits carries over (protect.ts reads it then).
  await convert(from, await createConfig(next.value, last))
})
const remove = () => run(async () => {
  const { config } = await readConfig()
  if (!config) return
  const from = await unlockWith(current.value, config)
  progress.value = 'Removing protection…'
  await convert(from, null)
})

const stateText = computed(() => ({
  off: 'Off. Remembered keys, tokens and vault secrets are stored unencrypted in this Chrome profile.',
  locked: `Locked. Remembered keys, tokens and vault secrets${chats.value ? ', and chat history,' : ''} cannot be used until you unlock.`,
  unlocked: 'On and unlocked until Chrome closes or you lock it.'
})[lockState.value])
</script>

<template>
  <div class="p-4 space-y-4" data-passphrase :data-lock-state="lockState">
    <div class="space-y-2">
      <p class="text-sm text-highlighted" data-lock-status>{{ stateText }}</p>
      <p class="text-sm text-muted">
        A passphrase encrypts remembered provider keys, MCP tokens and vault secrets on this device.
        Env values, entry names and settings stay readable; chats too, unless you encrypt them below.
        Unlocking lasts until Chrome closes.
      </p>
      <p class="text-sm text-muted">There is no recovery: if you forget it, remove the protected items and enter them again.</p>
    </div>

    <div v-if="!form" class="flex flex-wrap gap-2">
      <UButton v-if="lockState === 'off'" label="Set passphrase" icon="i-lucide-lock" @click="show('set')" />
      <UButton v-if="lockState === 'locked'" label="Unlock" icon="i-lucide-lock-open" @click="show('unlock')" />
      <template v-if="lockState === 'unlocked'">
        <UButton label="Lock now" icon="i-lucide-lock" @click="lockNow()" />
        <UButton label="Change passphrase" color="neutral" variant="outline" @click="show('change')" />
        <UButton label="Remove passphrase" color="error" variant="outline" @click="show('remove')" />
      </template>
      <UButton v-if="lockState === 'locked'" label="Remove passphrase" color="error" variant="outline" @click="show('remove')" />
    </div>

    <div v-if="lockState !== 'off' && !form" class="space-y-1 border-t border-default pt-4" data-lock-chats>
      <USwitch
        :model-value="chats"
        :disabled="lockState !== 'unlocked' || chatsBusy"
        :loading="chatsBusy"
        label="Encrypt chat history"
        :description="lockState === 'unlocked'
          ? 'Messages, titles and drafts are encrypted too. While locked, chats are listed as Locked chat and cannot be opened, exported or changed.'
          : 'Unlock to change this.'"
        @update:model-value="toggleChats($event as boolean)"
      />
      <p v-if="chatsError" role="alert" class="text-sm text-error" data-chats-error>{{ chatsError }}</p>
    </div>

    <form v-if="form" class="space-y-3" :data-lock-form="form" @submit.prevent="form === 'set' ? set() : form === 'unlock' ? doUnlock() : form === 'change' ? change() : remove()">
      <UFormField v-if="form !== 'set'" :label="form === 'unlock' ? 'Passphrase' : 'Current passphrase'">
        <UInput v-model="current" type="password" autocomplete="current-password" class="w-full" autofocus data-lock-current />
      </UFormField>
      <template v-if="form === 'set' || form === 'change'">
        <UFormField :label="form === 'set' ? 'Passphrase' : 'New passphrase'" :description="`At least ${MIN} characters.`">
          <UInput v-model="next" type="password" autocomplete="new-password" class="w-full" :autofocus="form === 'set'" data-lock-new />
        </UFormField>
        <UFormField label="Confirm">
          <UInput v-model="confirm" type="password" autocomplete="new-password" class="w-full" data-lock-confirm />
        </UFormField>
      </template>
      <p v-if="form === 'remove'" class="text-sm text-muted">Remembered keys, tokens and vault secrets{{ chats ? ', and chat history,' : '' }} become readable in this Chrome profile again.</p>
      <p v-if="progress" class="text-sm text-muted" role="status" data-lock-progress>{{ progress }}</p>
      <p v-if="error" role="alert" class="text-sm text-error" data-editor-error>{{ error }}</p>
      <div class="flex justify-end gap-2">
        <UButton label="Cancel" color="neutral" variant="ghost" :disabled="busy" @click="close" />
        <UButton
          type="submit"
          :loading="busy"
          :color="form === 'remove' ? 'error' : 'primary'"
          :label="{ set: 'Set passphrase', unlock: 'Unlock', change: 'Change passphrase', remove: 'Remove passphrase' }[form]"
        />
      </div>
    </form>
  </div>
</template>
