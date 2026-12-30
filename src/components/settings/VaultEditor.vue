<script setup lang="ts">
import { lockState } from '../../lib/unlock'
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { entries, envValue, MIN_SECRET, placeholder, saveEntry, validate, type VaultEntry, type VaultKind } from '../../lib/vault'
import { forget, track } from '../../lib/saves'

// Add or edit one vault entry. A new entry defaults to Secret, kept for this session only. A secret's
// value is never loaded into the form: an existing one shows a fixed mask and a separate Replace.
// Saving name or Remember alone keeps the stored value. Env values are shown and edited in the open.
const props = defineProps<{ entry?: VaultEntry }>()
const emit = defineEmits<{ done: [id?: string], cancel: [] }>()

const existing = props.entry
const adding = computed(() => !existing)
const was = existing ? { name: existing.name, kind: existing.kind } : null
const name = ref(existing?.name ?? '')
const kind = ref<VaultKind>(existing?.kind ?? 'secret')
const remember = ref(existing?.remember ?? false)
const secretText = ref('')
// Existing secret: the value field is closed until Replace.
const replacing = ref(!existing || existing.kind === 'env')
const loadedEnv = ref('')

onMounted(async () => {
  if (existing?.kind === 'env') {
    loadedEnv.value = (await envValue(existing.id)) ?? ''
    secretText.value = loadedEnv.value
  }
})

// Switching kind before the first save clears the value: a secret is never shown, and an Env value
// typed as a secret would be revealed.
watch(kind, () => { if (!existing) secretText.value = '' })

const dirty = computed(() =>
  name.value !== (existing?.name ?? '') || remember.value !== (existing?.remember ?? false) ||
  (!existing ? kind.value !== 'secret' || !!secretText.value : existing.kind === 'env' ? secretText.value !== loadedEnv.value : replacing.value && !!secretText.value))
const saving = ref(false)
defineExpose({ dirty, saving })

const error = ref('')
const token = computed(() => placeholder({ name: name.value || 'NAME', kind: kind.value }))
const renamed = computed(() => !!existing && name.value !== existing.name)
const saveId = `vault:${existing?.id ?? 'new'}`

function check() {
  const sendsValue = !existing || existing.kind === 'env' || replacing.value
  return validate({ id: existing?.id, name: name.value, kind: kind.value, value: sendsValue ? secretText.value : undefined })
}

async function save() {
  if (saving.value) return
  error.value = check() ?? ''
  if (error.value) return
  saving.value = true
  try {
    const sendsValue = !existing || existing.kind === 'env' || replacing.value
    let saved: VaultEntry | undefined
    let reason = ''
    const ok = await track(saveId, { kind: 'settings', label: `Vault entry ${name.value}`, editor: true }, async () => {
      try {
        saved = await saveEntry({ id: existing?.id, name: name.value, kind: kind.value, remember: remember.value, value: sendsValue ? secretText.value : undefined })
      } catch (e) { reason = (e as Error).message; throw e }
    })
    // A refusal the store explains (still remembered, removed elsewhere) is shown as it is.
    if (!ok || !saved) { error.value = /still remembered|removed in another window|keeps its kind|missing/.test(reason) ? reason : 'Not saved. What you entered is still here: try Save again.'; return }
    secretText.value = ''
    emit('done', saved.id)
  } catch (e) {
    error.value = (e as Error).message
  } finally {
    saving.value = false
  }
}

// What was typed is dropped when the editor closes.
onUnmounted(() => { secretText.value = ''; forget(saveId) })

const kinds = [
  { value: 'env' as const, label: 'Env', description: 'Readable. Shown here and can appear in chats and exports.' },
  { value: 'secret' as const, label: 'Secret', description: 'Write-only. Never shown again and never sent to the model.' }
]
const otherNames = computed(() => entries.value.filter(e => e.id !== existing?.id).map(e => e.name))
</script>

<template>
  <form class="min-h-full flex flex-col" novalidate autocomplete="off" @submit.prevent="save">
    <div class="flex-1 p-4 space-y-4">
      <UFormField label="Name" :hint="otherNames.includes(name) ? 'In use' : undefined">
        <UInput v-model="name" placeholder="LOGIN_PASSWORD" class="w-full font-mono" autocomplete="off" spellcheck="false" />
        <template #help>
          <span v-if="renamed" class="text-warning" data-vault-rename>Placeholders that use {{ was?.name }} stop working.</span>
          <span v-else>Letters, digits and underscores.</span>
        </template>
      </UFormField>

      <UFormField label="Kind">
        <URadioGroup v-if="adding" v-model="kind" :items="kinds" variant="card" orientation="horizontal" class="w-full" :ui="{ fieldset: 'gap-2 grid grid-cols-2', description: 'text-muted' }" data-vault-kind />
        <p v-else class="text-sm text-highlighted" data-vault-kind>{{ was?.kind === 'secret' ? 'Secret' : 'Env' }} <span class="text-muted">· an entry keeps its kind</span></p>
      </UFormField>

      <UFormField v-if="kind === 'env'" label="Value" description="Env values can appear in chats and exports.">
        <UTextarea v-model="secretText" :rows="2" autoresize :maxrows="8" class="w-full font-mono" spellcheck="false" placeholder="https://example.test" />
      </UFormField>
      <UFormField v-else label="Value">
        <div v-if="!replacing" class="flex items-center gap-2" data-vault-mask>
          <UInput model-value="••••••••" disabled class="flex-1" aria-label="Stored secret, hidden" />
          <UButton label="Replace" color="neutral" variant="outline" @click="replacing = true" />
        </div>
        <UInput v-else v-model="secretText" type="password" class="w-full" autocomplete="new-password" placeholder="Enter the secret" :aria-label="adding ? 'Value' : 'New value'" data-vault-secret-input />
        <template #help>
          <span v-if="replacing && !adding">Enter the new value. The old one stops being used when you save.</span>
          <span v-else-if="replacing">At least {{ MIN_SECRET }} characters. It cannot be shown again after saving.</span>
        </template>
      </UFormField>

      <USwitch
        v-model="remember"
        label="Remember on this device"
        :description="remember ? (lockState === 'off' ? 'Saved unencrypted in this Chrome profile.' : kind === 'secret' ? 'Saved encrypted with your passphrase.' : 'Saved in this Chrome profile. Env values are not encrypted.') : 'Only available this session.'"
      />

      <div class="flex items-center gap-2 text-sm">
        <span class="text-muted">Preview</span>
        <code class="px-1.5 py-0.5 rounded bg-elevated text-highlighted break-all" data-vault-preview>{{ token }}</code>
      </div>

      <p v-if="error" role="alert" class="text-sm text-error break-words" data-editor-error>{{ error }}</p>
    </div>
    <div class="sticky bottom-0 flex items-center justify-end gap-2 px-4 py-3 border-t border-default bg-default">
      <UButton label="Cancel" color="neutral" variant="ghost" @click="emit('cancel')" />
      <UButton type="submit" label="Save" :loading="saving" :disabled="saving" />
    </div>
  </form>
</template>
