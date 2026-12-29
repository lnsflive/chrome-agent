<script setup lang="ts">
import { computed, onUnmounted, ref } from 'vue'
import { lockState, lockNow, refreshLock, unlock } from '../../lib/unlock'
import { createConfig, unlockWith, WrongPassphrase } from '../../lib/lock'
import { convert, readConfig } from '../../lib/protect'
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
refreshLock().catch(() => {})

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
  locked: 'Locked. Remembered keys, tokens and vault secrets cannot be used until you unlock.',
  unlocked: 'On and unlocked until Chrome closes or you lock it.'
})[lockState.value])
</script>

<template>
  <div class="p-4 space-y-4" data-passphrase :data-lock-state="lockState">
    <div class="space-y-2">
      <p class="text-sm text-highlighted" data-lock-status>{{ stateText }}</p>
      <p class="text-sm text-muted">
        A passphrase encrypts remembered provider keys, MCP tokens and vault secrets on this device.
        Env values, entry names, settings and chats stay readable. Unlocking lasts until Chrome closes.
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

    <form v-else class="space-y-3" :data-lock-form="form" @submit.prevent="form === 'set' ? set() : form === 'unlock' ? doUnlock() : form === 'change' ? change() : remove()">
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
      <p v-if="form === 'remove'" class="text-sm text-muted">Remembered keys, tokens and vault secrets become readable in this Chrome profile again.</p>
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
