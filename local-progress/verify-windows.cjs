'use strict'
// 桌面端（Windows Rewards App）通道专项验收：
//   1) 只跑桌面端通道（不跑网页/移动端阶段）；
//   2) 输出**完整**结束摘要；
//   3) 只检查「Windows Rewards App 任务：」这几行是否符合预期：总完成数、今日可做 x/y、
//      待解锁数量、颜色，以及完成数是否读到了。
//
// 用法：
//   node local-progress/verify-windows.cjs               # 真跑桌面端通道（会点击今天的可做项）
//   node local-progress/verify-windows.cjs --read-only    # 应用内 probe，不点击任何任务
//   node local-progress/verify-windows.cjs --allow-unknown # 允许「完成数未读取」（仅排查用）
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const ROOT = path.resolve(__dirname, '..')
const model = require('./model.cjs')
const readOnly = process.argv.includes('--read-only')
const allowUnknown = process.argv.includes('--allow-unknown')
const failures = []
const fail = message => failures.push(message)

function runNode(args, { capture = false, env = process.env } = {}) {
    const result = spawnSync(process.execPath, args, {
        cwd: ROOT,
        stdio: capture ? ['ignore', 'pipe', 'inherit'] : 'inherit',
        encoding: 'utf8',
        env
    })
    if (result.error) throw result.error
    return { code: result.status ?? 1, out: result.stdout || '' }
}

console.log(`桌面端通道验收：${readOnly ? '应用内只读 probe（不点击任务）' : 'run（会点击今天的可做项）'}`)
const stage = readOnly
    ? runNode([path.join('local-progress', 'windows-rewards', 'cli.cjs'), 'probe'], { capture: true })
    : runNode([path.join('local-progress', 'windows-rewards', 'cli.cjs'), 'run', '--limit=5'], { capture: true })
process.stdout.write(stage.out)
if (stage.code !== 0) fail(`桌面端通道退出码 ${stage.code}`)

console.log('\n========== 结束摘要（全文） ==========')
const summary = runNode([path.join('local-progress', 'cli.cjs'), 'summary'], {
    capture: true,
    env: { ...process.env, REWARDS_COLOR: '1' }
})
process.stdout.write(summary.out)
if (summary.code !== 0) fail(`摘要命令退出码 ${summary.code}`)

const date = model.day()
const progress = model.readProgress(date)
const cards = progress.accounts.flatMap(account =>
    (account.view.windows?.quests || []).map(quest => ({ account: account.label, ...quest }))
)
const lines = summary.out
    .split(/\r?\n/)
    .filter(line => line.includes('Windows Rewards App 任务：'))
    .filter(line => line.includes('今日可做') || line.includes('完成数未读取'))
const text = line => line.replace(/\x1b\[[0-9;]*m/g, '')
const tone = line => (line.match(/\x1b\[(\d+)m/) || [])[1] || 'none'
const TONE = { red: '91', green: '92', yellow: '93' }

if (!cards.length) fail('当天 earn 快照里没有任何任务卡（quests 为空）')
const catalogLines = stage.out.split(/\r?\n/).filter(line => line.startsWith('APP_CATALOG_IDS='))
let actualIds = null
try { actualIds = JSON.parse(catalogLines.at(-1)?.slice('APP_CATALOG_IDS='.length)) } catch {}
if (!Array.isArray(actualIds)) fail('未取得应用实际目录，不能仅凭快照判定通过')
else if (JSON.stringify([...new Set(cards.map(q => q.id))].sort()) !== JSON.stringify([...actualIds].sort()))
    fail('应用实际任务目录与快照卡片 ID 不一致')
for (const account of progress.accounts) {
    const windows = account.view.windows
    if (windows?.catalog?.readStatus !== 'fresh' || windows.catalog.unresolved?.length) fail('应用目录未完整读取')
    if (windows?.run?.status !== 'success') fail('Windows 通道尚未成功')
}
if (cards.length !== lines.length)
    fail(`摘要任务卡行数 ${lines.length} 与快照卡片数 ${cards.length} 不一致：\n  ${lines.map(text).join('\n  ')}`)

for (const card of cards) {
    const label = card.kind === 'weekly' ? '每周任务' : card.title || card.id
    const found = lines.filter(line => text(line).includes(`：${label} `))
    if (found.length !== 1) {
        fail(`卡片「${label}」在摘要中出现 ${found.length} 次`)
        continue
    }
    const line = found[0]
    const plain = text(line)
    const expectedTone = !card.counted
        ? TONE.yellow
        : ['failed', 'stale'].includes(card.readStatus) ? TONE.yellow
        : card.today.unlocked - card.today.done > 0
          ? TONE.red
          : TONE.green
    if (tone(line) !== expectedTone)
        fail(`卡片「${label}」颜色为 ${tone(line)}，期望 ${expectedTone}（${plain}）`)
    if (card.readStatus !== 'fresh' && !allowUnknown) fail(`卡片「${label}」未成功读取当前应用状态`)
    const today = plain.match(/今日可做 (\d+)\/(\d+) 项/)
    if (!today) fail(`卡片「${label}」缺少「今日可做 x/y 项」：${plain}`)
    else if (Number(today[1]) !== card.today.done || Number(today[2]) !== card.today.unlocked)
        fail(
            `卡片「${label}」今日可做 ${today[1]}/${today[2]} 与快照 ${card.today.done}/${card.today.unlocked} 不一致（basis=${card.today.basis}）`
        )
    if (card.locked.length && !plain.includes(`待解锁 ${card.locked.length} 项`))
        fail(`卡片「${label}」缺少待解锁 ${card.locked.length} 项：${plain}`)
    if (!card.locked.length && plain.includes('待解锁')) fail(`卡片「${label}」多报待解锁：${plain}`)
    if (card.counted) {
        if (!plain.includes(`${card.done}/${card.total} 项`))
            fail(`卡片「${label}」总完成数不是 ${card.done}/${card.total}：${plain}`)
        if (plain.includes('完成数未读取')) fail(`卡片「${label}」同时给出完成数与未读取：${plain}`)
    } else {
        if (!plain.includes('完成数未读取')) fail(`卡片「${label}」未标注完成数未读取：${plain}`)
        if (!readOnly && !allowUnknown)
            fail(`卡片「${label}」完成数未读取（原因见上方运行输出）；真实运行下不该出现`)
    }
}

console.log('\n========== 桌面端任务卡验收 ==========')
for (const card of cards) {
    const label = card.kind === 'weekly' ? '每周任务' : card.title || card.id
    const today = card.today
    console.log(
        `  ${label}：总 ${card.counted ? `${card.done}/${card.total}` : '完成数未读取'}` +
            `；今日可做 ${today.done}/${today.unlocked}（${today.basis}）；待解锁 ${card.locked.length}` +
            `；来源 ${card.source}${card.progressSource ? `/${card.progressSource}` : ''}`
    )
}
if (failures.length) {
    console.log(`\n验收结果：FAIL（${failures.length} 项）`)
    for (const message of failures) console.log(`  - ${message}`)
} else {
    console.log('\n验收结果：PASS')
}
process.exitCode = failures.length ? 1 : 0
