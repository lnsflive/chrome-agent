// Clicking the toolbar icon (or Alt+A) opens the side panel. All model calls run in the panel.
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(console.error)
