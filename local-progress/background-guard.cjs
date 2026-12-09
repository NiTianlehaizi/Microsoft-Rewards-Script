'use strict'
// Loaded only into this add-on's child processes. No upstream files/config are changed.
const chromium = require('patchright').chromium
for (const name of ['launch', 'launchPersistentContext']) {
    const original = chromium[name].bind(chromium)
    chromium[name] = async (...args) => {
        const index = name === 'launch' ? 0 : 1
        const options = args[index] || {}
        if (options.headless === false) throw Error('VISIBLE_BROWSER_BLOCKED')
        args[index] = { ...options, headless: true }
        return original(...args)
    }
}
