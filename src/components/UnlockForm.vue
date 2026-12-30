<script setup lang="ts">
import { onUnmounted, ref } from 'vue'
import { unlock } from '../lib/unlock'
import { WrongPassphrase } from '../lib/lock'

// Unlock in place, where something stopped because it is locked (a chat, an editor). The user stays
// on that screen; nothing that was interrupted is sent or saved on its own afterwards.
const emit = defineEmits<{ unlocked: [] }>()
const passphrase = ref('')
const error = ref('')
const busy = ref(false)
onUnmounted(() => { passphrase.value = '' })

async function submit() {
  if (busy.value || !passphrase.value) return
  busy.value = true
  error.value = ''
  try {
    // With protection removed meanwhile there is nothing to unlock: this still returns to the work.
    await unlock(passphrase.value)
    passphrase.value = ''
    emit('unlocked')
  } catch (e) {
    error.value = e instanceof WrongPassphrase ? 'That passphrase is not right.' : (e as Error).message
    passphrase.value = ''
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <form class="space-y-1" data-unlock-inline @submit.prevent="submit">
    <div class="flex gap-2">
      <UInput v-model="passphrase" type="password" autocomplete="current-password" placeholder="Passphrase" aria-label="Passphrase" size="sm" class="flex-1 min-w-0" />
      <UButton type="submit" label="Unlock" icon="i-lucide-lock-open" size="sm" :loading="busy" :disabled="!passphrase" />
    </div>
    <p v-if="error" role="alert" class="text-xs text-error">{{ error }}</p>
  </form>
</template>
