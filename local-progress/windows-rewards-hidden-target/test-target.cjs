'use strict'
const path = require('node:path')
const driver = require('./driver.cjs')
const collector = require('../collector.cjs')
const { day } = require('../model.cjs')
const { tasks, selectCard } = require('./core.cjs')
const { preflight, assertIdentity } = require('./cli.cjs')
const { lockFile } = require('./lifecycle.cjs')
const { createContainer } = require('./hidden-target.cjs')

async function main() {
    const sessions = collector.loadSessions()
    if (sessions.length !== 1) throw Error('SESSION_SELECTION_REQUIRED')
    const date = day(), session = sessions[0]
    const before = await preflight(session, date)
    const task = tasks(before.snapshot, date)[0]
    if (!task) throw Error('NO_WINDOWS_TASK_DATA')
    const release = lockFile(path.join(__dirname, '../windows-rewards/run.lock'))
    const abort = new AbortController()
    const cancel = () => abort.abort()
    const deadline = setTimeout(cancel, 90000)
    process.once('SIGINT', cancel)
    let app, container
    try {
        console.log('独立测试：读取真实任务链接，不点击任务卡片。')
        app = await driver.launch({ signal: abort.signal })
        await driver.verifyAccount(app.page, session.email)
        await driver.earnPage(app.page)
        await app.page.getByText(task.title, { exact: false }).first().waitFor({ state: 'visible' })
        const index = selectCard(await driver.cards(app.page), task, { allowCompleted: true })
        const destination = await app.page.locator('a,button,[role="link"],[role="button"]').nth(index).getAttribute('href')
        await app.cleanup()
        app = null
        if (abort.signal.aborted) throw Error('CANCELLED')
        container = await createContainer()
        const result = await container.load(destination)
        await container.close()
        container = null
        const after = await preflight(session, date)
        assertIdentity(before.identity, after.identity)
        console.log(JSON.stringify({ ...result, balanceBefore: before.snapshot.balance, balanceAfter: after.snapshot.balance, taskClicked: false }))
    } finally {
        try {
            if (container) await container.close()
            if (app) await app.cleanup()
        } finally {
            clearTimeout(deadline)
            process.removeListener('SIGINT', cancel)
            release()
        }
    }
}
if (require.main === module) main().catch(error => {
    console.error(/^[A-Z_]+$/.test(error.message) ? error.message : 'HIDDEN_TARGET_TEST_FAILED')
    process.exitCode = 1
})
