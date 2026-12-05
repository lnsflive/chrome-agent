import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import { DirectChatTransport, ToolLoopAgent, isStepCount, jsonSchema, tool, type UIMessage } from 'ai'
import { activeTab, listTabs, readTab, screenshotTab, type TabInfo } from './tabs.ts'
import { normalizeBaseUrl, type Provider } from './settings.ts'

const tabIdSchema = jsonSchema<{ tabId?: number }>({
  type: 'object',
  properties: { tabId: { type: 'number', description: 'Tab id from list_tabs. Omit for the active tab.' } }
})

async function resolveTab(tabId?: number) {
  if (tabId !== undefined) return tabId
  const tab = await activeTab()
  if (!tab) throw new Error('There is no active tab')
  return tab.id
}

export const tools = {
  list_tabs: tool({
    description: 'List every open tab in every window, with id, title, url and whether it is the active tab.',
    inputSchema: jsonSchema<Record<string, never>>({ type: 'object', properties: {} }),
    execute: async () => (await listTabs()).map(({ favIconUrl: _, ...t }) => t)
  }),
  read_tab: tool({
    description: 'Read the text content, selected text and main links of a tab. Use this to answer questions about what a page says.',
    inputSchema: tabIdSchema,
    execute: async ({ tabId }) => readTab(await resolveTab(tabId))
  }),
  screenshot_tab: tool({
    description: 'Take a screenshot of the visible part of a tab. Use it when layout, images or visual state matter. Other tabs are briefly brought to the front.',
    inputSchema: tabIdSchema,
    execute: async ({ tabId }) => screenshotTab(await resolveTab(tabId)),
    toModelOutput: ({ output }) => ({
      type: 'content',
      value: [
        { type: 'text', text: `Screenshot of "${output.title}" (${output.url})` },
        { type: 'file', mediaType: 'image/jpeg', data: { type: 'data', data: output.dataUrl.split(',')[1]! } }
      ]
    })
  })
}

export interface AgentConfig {
  provider: Provider
  apiKey: string
  model: string
  systemPrompt: string
  attachedTabs: () => TabInfo[]
}

const describe = (t: TabInfo) => `- [${t.id}] ${t.title} — ${t.url}`

export async function buildInstructions(custom: string, attached: TabInfo[]) {
  const active = await activeTab()
  return [
    'You are an assistant inside the user\'s Chrome side panel. You can see their browser through tools:',
    'list_tabs, read_tab and screenshot_tab. Read a page before answering questions about it; do not guess its content.',
    'Answer concisely in Markdown. Cite the tab title when you use one.',
    '',
    active ? `The active tab is:\n${describe(active)}` : 'No tab is active.',
    attached.length ? `The user attached these tabs to their latest message, so read them:\n${attached.map(describe).join('\n')}` : '',
    custom.trim()
  ].filter(Boolean).join('\n')
}

// Attached tabs are shown as chips in the UI (message metadata). The model gets them as a
// short note on the message they were attached to, so later turns can still refer to them.
export function withTabNotes<M extends UIMessage>(messages: M[]): M[] {
  return messages.map(m => {
    const tabs = (m.metadata as { tabs?: TabInfo[] } | undefined)?.tabs
    if (m.role !== 'user' || !tabs?.length) return m
    const note = `\n\n[Attached tabs:\n${tabs.map(describe).join('\n')}]`
    return { ...m, parts: [...m.parts, { type: 'text', text: note }] }
  })
}

export function createTransport(config: () => AgentConfig) {
  const { provider, apiKey, model } = config()
  const client = createOpenAICompatible({
    name: provider.name || 'provider',
    baseURL: normalizeBaseUrl(provider.baseUrl),
    apiKey: apiKey || undefined,
    includeUsage: true,
    supportsMultiPartToolContent: true
  })
  const agent = new ToolLoopAgent({
    model: client.chatModel(model),
    tools,
    stopWhen: isStepCount(25),
    prepareCall: async (options) => {
      const { systemPrompt, attachedTabs } = config()
      return { ...options, instructions: await buildInstructions(systemPrompt, attachedTabs()) }
    }
  })
  const transport = new DirectChatTransport({ agent, sendReasoning: true })
  return {
    sendMessages: (options: Parameters<typeof transport.sendMessages>[0]) =>
      transport.sendMessages({ ...options, messages: withTabNotes(options.messages) }),
    reconnectToStream: async () => null
  }
}
