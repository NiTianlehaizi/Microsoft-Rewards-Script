'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { spawn } = require('node:child_process')
const { ROOT, day, readProgress, summary } = require('./model.cjs')
const { refresh } = require('./collector.cjs')
const colorOn = () => process.stdout.isTTY === true || process.env.REWARDS_COLOR === '1'
function upstreamEnv(command, env = process.env) {
    return { ...env, REWARDS_PROGRESS_CAPTURE: '1',
        ...(command === 'run-collect' ? { REWARDS_WINDOWS_QUEST_OWNER: 'app' } : {}) }
}
function extraStreaks() {
    return []
}
function view(date) {
    return summary(readProgress(date), { color: colorOn(), extraStreaks: extraStreaks(date) })
}
async function main() {
    const [command = 'summary', date = day()] = process.argv.slice(2)
    if (command === 'summary') {
        console.log(view(date))
        return
    }
    if (command === 'refresh') {
        for (const r of await refresh())
            console.log(`${r.account || ''} ${r.source || ''}：${r.ok ? '已更新' : r.code}`)
        require('./retry-work.cjs').reconcile(readProgress())
        if(process.env.REWARDS_SUMMARY_OWNER !== 'runner')console.log(view(day()))
        return
    }
    if (command === 'run' || command === 'run-collect') {
        const printSummary = command === 'run'
        const entry = path.join(ROOT, 'dist', 'index.js')
        if (!fs.existsSync(entry)) throw new Error('找不到 dist/index.js，请先按上游说明完成构建。')
        console.log(printSummary
            ? '运行原脚本；每个账户结束后只读查询进度，最后输出汇总。'
            : '运行原脚本并采集进度；完整汇总将在 PC 应用任务结束后输出。')
        const child = spawn(
            process.execPath,
            ['--require', path.join(__dirname, 'capture.cjs'), entry, ...process.argv.slice(3)],
            { cwd: ROOT, stdio: 'inherit', env: upstreamEnv(command) }
        )
        const result = await new Promise((resolve, reject) => {
            child.once('error', reject)
            child.once('exit', (code, signal) => resolve({ code, signal }))
        })
        try {
            if (printSummary) console.log(view(day()))
        } catch {
            console.error('读取进度失败；原脚本退出状态保持不变。')
        }
        process.exitCode = result.code ?? (result.signal === 'SIGINT' ? 130 : 1)
        return
    }
    throw new Error('用法：node local-progress/cli.cjs summary [YYYY-MM-DD] | refresh | run | run-collect')
}
if (require.main === module)
    main().catch(e => {
        console.error(e.message)
        process.exitCode = 1
    })
module.exports = { main, upstreamEnv, extraStreaks }
