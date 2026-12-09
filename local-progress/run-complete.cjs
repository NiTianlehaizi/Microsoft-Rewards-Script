'use strict'
const path = require('node:path')
const { spawn } = require('node:child_process')

function plan(args) {
    if (args.includes('--windows-only') && args.includes('--web-only')) throw Error('INVALID_ARGUMENT')
    if (args.some(arg => !['--windows-only', '--web-only', '--hidden-target'].includes(arg) && !/^--(?:account=[1-9]\d*|limit=[1-5])$/.test(arg))) throw Error('INVALID_ARGUMENT')
    const pc = args.includes('--hidden-target') ? 'windows-rewards-hidden-target' : 'windows-rewards'
    return [
        ...(!args.includes('--windows-only') ? [{ label: '原项目网页及移动端任务', args: ['cli.cjs', 'run-collect'] }] : []),
        ...(!args.includes('--web-only') ? [{ label: args.includes('--hidden-target') ? 'PC 专属任务（隐藏目标页版）' : 'PC 专属任务', args: [pc + '/cli.cjs', 'run', '--limit=5', ...args.filter(arg => /^--(account|limit)=/.test(arg))] }] : [])
    ]
}
function run(args) {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [path.join(__dirname, args[0]), ...args.slice(1)], {
            cwd: path.join(__dirname, '..'), stdio: 'inherit', windowsHide: true
        })
        child.once('error', reject)
        child.once('exit', (code, signal) => resolve(code ?? (signal === 'SIGINT' ? 130 : 1)))
    })
}
async function execute(args, launch = run, log = console.log) {
    const steps = plan(args)
    let exitCode = 0
    try {
        for (const step of steps) {
            log(`\n开始：${step.label}`)
            const code = await launch(step.args)
            if (code && !exitCode) exitCode = code
            if ([125,130].includes(code)) { exitCode = code; log('运行已中止，停止后续领取；仍刷新完整进度。'); break }
            if (code === 124) { log('此阶段超过时间上限；继续下一个独立任务通道，避免 Windows App 任务被跳过。'); continue }
            if (code) log('此阶段未成功；保留失败状态，继续下一个独立任务通道。')
        }
    } catch { exitCode = 1; log('执行阶段启动失败；仍尝试刷新完整进度。') }
    finally {
        log('\n刷新全部进度（只读）')
        try { const refreshCode = await launch(['cli.cjs', 'refresh']); if (!exitCode) exitCode = refreshCode }
        catch { if (!exitCode) exitCode = 1; log('完整进度刷新失败，请运行 show-progress.bat。') }
    }
    const message = require('./terminal.cjs').stopMessage(exitCode)
    if (message) log(require('./terminal.cjs').failureText(message))
    return exitCode
}
// 把一轮的参数归成通道名，用于日志与提示。
function scopeLabel(args) {
    const parts = []
    if (args.includes('--windows-only')) parts.push('windows')
    if (args.includes('--web-only')) parts.push('web')
    return parts.length ? parts.join('+') : 'full'
}
function scopeText(scope) {
    return (
        {
            windows: 'PC 专属任务',
            web: '网页及移动端任务',
            full: '全部通道'
        }[scope] || scope
    )
}
async function main(args = process.argv.slice(2), options = {}) {
    plan(args)
    const journal = options.journal || require('./run-log.cjs').createLog()
    const { day, readProgress: readStoredProgress } = require('./model.cjs')
    const readProgress = options.readProgress || readStoredProgress
    const { state, decision, rerunScope } = require('./auto-retry.cjs')
    const { lockFile, pause } = require('./windows-rewards/lifecycle.cjs')
    let release
    try { release = options.release || lockFile(path.join(__dirname, 'complete.lock')) }
    catch (error) { journal.write(`RUN_BLOCKED ${error.stack}`); require('./run-log.cjs').announce(journal); throw error }
    const abort = new AbortController(), cancel = () => abort.abort()
    process.on('SIGINT', cancel)
    const say = text => { console.log(text); journal.write(text) }
    const date = day()
    let previous = null, code = 0, roundArgs = args, reported = false
    const channelResults = {}
    try {
        journal.write(`RUN_START date=${date} args=${args.join(' ')} retryLimit=2`)
        journal.write(`ENV node=${process.version} platform=${process.platform} arch=${process.arch} timezone=${Intl.DateTimeFormat().resolvedOptions().timeZone} cwd=${process.cwd()} pid=${process.pid}`)
        const needsAppReadingVerify = account => {
            const status = account.execution?.tasks?.reading?.status
            if (['unknown', 'failed', 'running'].includes(status)) return true
            return status === 'executed' && require('./model.cjs').compactView(account, date).reading === null
        }
        const windowsAlreadyComplete = snap => {
            if (!snap.accounts.length) return false
            const st = state(snap, new Date(), true, null, {})
            if (st.channels.windows) return false
            return snap.accounts.every(a => {
                const w = require('./model.cjs').compactView(a, date).windows
                return w.run?.status === 'success' && w.catalog?.readStatus === 'fresh' && w.quests.every(q => q.readStatus === 'fresh')
            })
        }
        const webAlreadyComplete = snap => {
            if (!snap.accounts.length) return false
            if (!snap.accounts.every(a => ['finished', 'recovered'].includes(a.execution?.lastRun?.status))) return false
            if (snap.accounts.some(needsAppReadingVerify)) return false
            const work = require('./retry-work.cjs').evaluate(snap)
            if (work.executable || work.unknown.length) return false
            const st = state(snap, new Date(), false, null, {})
            return !st.channels.web
        }
        for (let round = 1; round <= 3; round++) {
            if (abort.signal.aborted || day() !== date) break
            let authRefreshedThisRound = false
            say(`执行第 ${round} 轮（最多 3 轮）`)
            code = await execute(roundArgs, async stage => {
                if (abort.signal.aborted && stage[1] !== 'refresh') return 130
                const monitor = options.monitoredRun || require('./monitored-run.cjs').monitoredRun
                const work = require('./retry-work.cjs')
                if(stage[0].includes('windows-rewards') && round===1 && !args.includes('--windows-only') && windowsAlreadyComplete(readProgress())) {
                    say('PC 专属任务今日已核验完成，跳过重复执行。')
                    journal.write('STAGE_SKIPPED channel=windows reason=already-complete')
                    return 0
                }
                if(stage[0]==='cli.cjs' && stage[1]==='run-collect' && round===1 && !args.includes('--web-only') && webAlreadyComplete(readProgress())) {
                    say('网页/移动端任务今日已核验完成，跳过重复执行。')
                    journal.write('STAGE_SKIPPED channel=web reason=already-complete')
                    return 0
                }
                let env = stage[1] === 'refresh' ? {REWARDS_SUMMARY_OWNER:'runner'} : {}
                if(stage[0]==='cli.cjs' && stage[1]==='run-collect' &&
                    (round>1 || args.includes('--web-only') || readProgress().accounts.some(a=>a.execution))) {
                    say('重跑前先只读核验，生成具体任务清单。')
                    await monitor(['cli.cjs','refresh'],journal,{env:{REWARDS_SUMMARY_OWNER:'runner'}})
                    if(readProgress().accounts.some(needsAppReadingVerify)) {
                        say('先恢复登录并只读核验 App 官方进度；不会在状态未知时重放阅读。')
                        authRefreshedThisRound = true
                        const authCode=await monitor(['auth-refresh.cjs'],journal)
                        if(authCode){channelResults.web={code:authCode,retryable:false};say('登录或网络恢复未通过，停止本轮任务重放；保留失败和未知状态。');return authCode}
                    }
                    const remaining = (options.reconcileWork || work.reconcile)(readProgress())
                    if(!remaining.executable) {
                        journal.write('WEB_RETRY_SKIP reason=no-confirmed-pending-tasks unknown='+remaining.unknown.join(';'))
                        say('网页/移动端没有确认需要执行的项；跳过完整流程。')
                        const blocked = remaining.unknown.length || channelResults.web?.code
                        channelResults.web={code:blocked?1:0,retryable:false}
                        return blocked?1:0
                    }
                    journal.write('WEB_RETRY_TASKS '+JSON.stringify(remaining.accounts))
                    say('本次仅重跑：'+remaining.pending.join('；'))
                    env.REWARDS_RETRY_PLAN=JSON.stringify({date,accounts:remaining.accounts})
                }
                const result = await monitor(stage, journal, {env})
                const channel = stage[0].includes('windows-rewards') ? 'windows'
                    : stage[0] === 'cli.cjs' && stage[1] === 'run-collect' ? 'web'
                    : stage[0] === 'cli.cjs' && stage[1] === 'refresh' ? 'refresh' : null
                if (channel) {
                    const windows = channel === 'windows' ? readProgress().accounts.map(a => require('./model.cjs').compactView(a,date).windows) : []
                    const retryable = !windows.some(v => v.run?.status === 'failed' && v.run.retryable === false)
                    channelResults[channel] = { code: result, retryable }
                    journal.write(`CHANNEL_RESULT channel=${channel} exit=${result} retryable=${retryable}`)
                }
                return result
            }, say)
            if(!args.includes('--windows-only') && !abort.signal.aborted && !authRefreshedThisRound &&
                readProgress().accounts.some(a=>a.execution?.tasks?.reading?.status==='executed' && require('./model.cjs').compactView(a,date).reading===null)) {
                say('App 阅读已执行但官方快照缺失；执行一次只读登录核验以补齐阅读进度。')
                const authCode = await (options.monitoredRun || require('./monitored-run.cjs').monitoredRun)(['auth-refresh.cjs'], journal)
                if(authCode) journal.write(`POST_RUN_AUTH_REFRESH_FAILED exit=${authCode}`)
            }
            const work = require('./retry-work.cjs')
            const snapshot = readProgress(), remaining = (options.reconcileWork || work.reconcile)(snapshot)
            if(!args.includes('--windows-only') && remaining.unknown.length) {
                channelResults.web={code:1,retryable:remaining.executable}
                if(!code)code=1
            }
            if(channelResults.web?.code && !remaining.executable && !remaining.unknown.length &&
                snapshot.accounts.some(a=>['recovered','finished'].includes(a.execution?.lastRun?.status))) {
                channelResults.web={code:0,retryable:false}
                journal.write('CHANNEL_RECOVERED channel=web evidence=official-task-and-balance-recheck')
                if(code===1)code=0
            }
            say('\n本轮完整汇报（执行、跳过或核验失败后均输出）')
            say(require('./model.cjs').summary(readProgress(), {color:process.stdout.isTTY===true,
                extraStreaks:require('./cli.cjs').extraStreaks(date)}))
            reported=true
            // A successful directed round only clears the channels it actually ran.
            // Never replace a previous Windows failure with the web stage's zero exit code.
            code = [124,125,130].includes(code) ? code : Object.values(channelResults).find(r => r.code)?.code || code
            const next = state(readProgress(), new Date(), args.includes('--windows-only'), null, channelResults)
            journal.write(`ROUND_END round=${round} exit=${code} reasons=${next.reasons.join(',')} blocked=${next.blocked.join(',')}`)
            if (next.blocked.length) say(next.blocked.join('；') + '。')
            journal.write(`PROGRESS_SNAPSHOT ${JSON.stringify(readProgress().accounts.map(a => ({ account:a.label, view:require('./model.cjs').compactView(a,date) })))}`)
            const action = decision({ round, code, aborted: abort.signal.aborted, sameDay: day() === date, next, previous })
            if (action === 'stopped' || action === 'complete') break
            if (action === 'no-progress') { if(next.channels.web || next.channels.windows || next.blocked.length)code=code||1; say('连续两轮没有进展，停止自动重跑。'); break }
            if (action === 'limit') { if(next.channels.web || next.channels.windows || next.blocked.length)code=code||1; say('已达到自动重跑上限，仍未完成的项目保留红色提示。'); break }
            previous = next.fingerprint
            const previousScope = scopeLabel(roundArgs)
            roundArgs = rerunScope(roundArgs, next)
            const scope = scopeLabel(roundArgs)
            journal.write(`ROUND_SCOPE rerun=${scope} args=${roundArgs.join(' ')}`)
            if (scope !== previousScope)
                say(`未完成的项目集中在${scope.split('+').map(scopeText).join('、')}，下一轮只重跑这些通道。`)
            say('仍有未完成项目，60 秒后自动重跑；Ctrl+C 可取消。')
            await (options.pause || pause)(60000, abort.signal)
        }
        return abort.signal.aborted ? 130 : code
    } catch (error) {
        journal.write(`RUN_ERROR ${error.stack}`)
        if (abort.signal.aborted) return 130
        throw error
    } finally {
        if(!reported) {
            try { say('\n本次停止后的完整汇报'); say(require('./model.cjs').summary(readProgress(),{extraStreaks:require('./cli.cjs').extraStreaks(date)})) }
            catch(error) { journal.write('FINAL_REPORT_FAILED '+error.message); console.error('完整汇报读取失败，请运行离线 summary 查看已保存记录。') }
        }
        journal.write('RUN_END')
        process.removeListener('SIGINT', cancel)
        release()
        require('./run-log.cjs').announce(journal)
    }
}
if (require.main === module) main().then(code => { process.exitCode = code }).catch(error => {
    console.error(error.message === 'ALREADY_RUNNING' ? '已有全任务实例运行，请勿重复启动。' : '运行失败，已停止；未自动重复提交任务。')
    process.exitCode = 1
})
module.exports = { plan, execute, main, scopeLabel }
