'use strict'
const { chromium } = require('patchright')

function allowedTarget(value) {
    try {
        const url = new URL(value)
        return url.protocol === 'https:' && url.hostname === 'www.bing.com' && url.pathname === '/search' && !url.username && !url.password && (!url.port || url.port === '443')
    } catch { return false }
}

async function createContainer() {
    const browser = await chromium.launch({ headless: true, timeout: 15000 })
    try {
        // An ephemeral independent browser: no App cookies, tokens or profile are copied.
        const context = await browser.newContext({ acceptDownloads: false })
        const page = await context.newPage()
        await context.route('**/*', route => {
            const request = route.request()
            if (request.isNavigationRequest()) {
                const url = new URL(request.url())
                if (url.protocol !== 'https:' || !(url.hostname === 'bing.com' || url.hostname.endsWith('.bing.com')))
                    return route.abort()
            }
            return route.continue()
        })
        return {
            async load(url) {
                if (!allowedTarget(url)) throw Error('HIDDEN_TARGET_UNSUPPORTED')
                const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 25000 })
                await page.locator('body').waitFor({ timeout: 8000 })
                await page.waitForLoadState('load', { timeout: 10000 }).catch(() => {})
                await page.locator('#b_results').waitFor({ state: 'attached', timeout: 8000 }).catch(() => {})
                const result = {
                    headless: true,
                    status: response?.status() ?? null,
                    finalHost: new URL(page.url()).hostname,
                    bodyCharacters: (await page.locator('body').innerText()).length,
                    resultContainers: await page.locator('#b_results').count(),
                    resultItems: await page.locator('#b_results .b_algo').count(),
                    firstResultVisible: await page.locator('#b_results .b_algo').first().isVisible(),
                    resultsTextCharacters: (await page.locator('#b_results').textContent().catch(() => '') || '').trim().length,
                    pages: context.pages().length
                }
                if (result.status !== 200 || !result.bodyCharacters) throw Error('HIDDEN_TARGET_LOAD_UNVERIFIED')
                return result
            },
            close: () => browser.close()
        }
    } catch (error) {
        await browser.close()
        throw error
    }
}
module.exports = { allowedTarget, createContainer }
