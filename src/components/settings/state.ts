import { ref } from 'vue'

// Tool counts learned from the last Test or Save of each MCP server, kept while the panel is open
// so the MCP list shows them after its editor closes.
export const toolCounts = ref<Record<string, number>>({})
