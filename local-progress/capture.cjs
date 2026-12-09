'use strict'
// Process-local adapter: capture progress and, for the combined runner, delegate quests to the App.
// No upstream files or saved configuration are changed; this adapter submits no activities.
const Module = require('node:module')
const path = require('node:path')
const { ROOT } = require('./model.cjs')
const { collectAccount } = require('./collector.cjs')
const target = path.join(ROOT, 'dist', 'index.js')
const marked = Symbol('local-progress')
function wrapMain(prototype, collect = collectAccount) {
    if (!prototype || typeof prototype.Main !== 'function' || prototype[marked]) return false
    const original = prototype.Main
    prototype.Main = async function (account, ...args) {
        if(process.env.REWARDS_RETRY_PLAN && account?.email) {
            const m=require('./model.cjs'), work=require('./retry-work.cjs')
            const selected=work.retryPlan(process.env.REWARDS_RETRY_PLAN,m.idFor(account.email),m.day())
            if(!selected.tasks.length) {
                console.log('[单项重跑] 此账户没有选中的待执行项，跳过登录和全部 worker。')
                const saved=m.readProgress().accounts.find(a=>a.id===m.idFor(account.email))
                return {initialPoints:saved?m.compactView(saved,m.day()).balance||0:0,collectedPoints:0}
            }
        }
        require('./diagnostics.cjs').instrumentHttp(this.http)
        require('./diagnostics.cjs').instrumentLogger(this.logger)
        // Preserve upstream results and errors; bounded read-only queries run after account work.
        let result,
            failure,
            failed = false,
            tracking
        const originalConfig = this.config
        try {
            if (process.env.REWARDS_WINDOWS_QUEST_OWNER === 'app') {
                if (!originalConfig?.workers) throw Error('UPSTREAM_WINDOWS_TASK_HANDOFF_UNAVAILABLE')
                // The upstream worker reports quest children directly, including activation and
                // download activities. The combined flow must leave every quest to the App reader.
                this.config = { ...originalConfig, workers: { ...originalConfig.workers, doPunchCards: false } }
                console.log('[任务分工] Windows 任务卡交由官方 App 通道；本次网页/移动端不运行上游任务卡 worker。')
                if (account?.email) tracking = require('./retry-work.cjs').install(this, account)
            }
            result = await original.call(this, account, ...args)
        } catch (e) {
            failure = e
            failed = true
        } finally {
            if (process.env.REWARDS_WINDOWS_QUEST_OWNER === 'app') this.config = originalConfig
        }
        try {
            if (account?.email && (this.cookies?.desktop?.length || this.cookies?.mobile?.length)) {
                const results = await collect({
                    email: account.email,
                    cookies: this.cookies.desktop?.length ? this.cookies.desktop : this.cookies.mobile,
                    token: this.accessToken || '',
                    country: this.userData?.geoLocale,
                    language: this.userData?.langCode,
                    acceptLanguage:
                        Object.entries(this.fingerprintDesktop?.headers || this.fingerprintMobile?.headers || {}).find(
                            ([key]) => key.toLowerCase() === 'accept-language'
                        )?.[1] ||
                        this.accountLocale?.locale ||
                        this.userData?.langCode ||
                        'zh-CN'
                })
                if (Array.isArray(results))
                    for (const r of results.filter(r => !r.ok))
                        console.warn(`[当日进度] ${r.source}：${r.code}；保留旧快照，请检查时间。`)
            }
        } catch {
            /* Optional progress collection must never change the bot result. */
        }
        try {
            if(tracking) {
                tracking.finish(failed)
                require('./retry-work.cjs').reconcile(require('./model.cjs').readProgress())
            }
        } finally { tracking?.cleanup(); this.config=originalConfig }
        if (failed) throw failure
        return result
    }
    prototype[marked] = true
    return true
}
function install(targetPath = target, collect = collectAccount) {
    const originalLoad = Module._load
    Module._load = function (request, parent, isMain) {
        const value = originalLoad.apply(this, arguments)
        try {
            if (value?.MicrosoftRewardsBot) {
                const resolved = Module._resolveFilename(request, parent)
                if (path.resolve(resolved) === targetPath) wrapMain(value.MicrosoftRewardsBot.prototype, collect)
            }
        } catch {}
        return value
    }
    return () => {
        Module._load = originalLoad
    }
}
if (process.env.REWARDS_PROGRESS_CAPTURE === '1') install()
module.exports = { wrapMain, install }
