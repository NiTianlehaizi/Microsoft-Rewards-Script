'use strict'
const fs = require('node:fs'), path = require('node:path')
const { AsyncLocalStorage } = require('node:async_hooks')
const m = require('./model.cjs')
const DIRECTORY = path.join(__dirname, 'run-state')
const WORKERS = { daily: 'doDailySet', more: 'doMorePromotions', reading: 'doReadToEarn',
    checkin: 'doDailyCheckIn', desktopSearch: 'doDesktopSearch', mobileSearch: 'doMobileSearch',
    appPromotions: 'doAppPromotions', claimBonus: 'doClaimBonusPoints', searchPerk: 'doActivateSearchPerk',
    visualSearch: 'doVisualSearch', bonusSearch: 'doBonusSearches' }
const LABELS = { daily: '每日任务', more: '更多活动', reading: 'App 阅读', checkin: 'App 签到',
    desktopSearch: 'PC / Edge 搜索', mobileSearch: '移动搜索', edge: 'Edge 浏览',
    appPromotions: 'App 活动', claimBonus: '奖励积分领取', searchPerk: '搜索权益激活',
    streakProtection: '连续打卡保护', visualSearch: '视觉搜索', bonusSearch: '额外搜索' }
function location(id, date, directory) {
    if (!/^[a-f0-9]{20}$/.test(id) || !m.validDate(date)) throw Error('INVALID_WORK_RECORD')
    return path.join(directory, `${date}-${id}.json`)
}
function read(id, date = m.day(), directory = DIRECTORY) {
    if(!/^[a-f0-9]{20}$/.test(id) || !m.validDate(date))return null
    try {
        const value = JSON.parse(fs.readFileSync(location(id, date, directory), 'utf8'))
        if(value.schemaVersion !== 1 || value.id !== id || value.date !== date || !value.tasks)throw Error('INVALID_WORK_RECORD')
        return value
    } catch(error) {
        if(error.code==='ENOENT')return null
        return {schemaVersion:1,id,date,tasks:{ledger:{title:'执行记录',status:'unknown',errorCode:'WORK_RECORD_UNREADABLE'}}}
    }
}
function save(value, directory = DIRECTORY) {
    fs.mkdirSync(directory, { recursive: true })
    const file = location(value.id, value.date, directory), temp = file + '.' + process.pid + '.tmp'
    const stored={...value,tasks:Object.fromEntries(Object.entries(value.tasks).map(([key,t])=>[key,{title:LABELS[key]||t.title||key,...t}]))}
    fs.writeFileSync(temp, JSON.stringify(stored, null, 2), { mode: 0o600 })
    fs.renameSync(temp, file)
}
const completeQuota = q => q?.complete === true || (Number.isFinite(q?.current) && q.max > 0 && q.current >= q.max)
function evidence(account, date) {
    const v = m.compactView(account, date), result = {}
    const quota = (key, q) => {
        if (completeQuota(q)) result[key] = { status: 'verified', evidence: 'official-quota' }
        else if (Number.isFinite(q?.current) && q.max > 0 && q.current < q.max) result[key] = { status: 'pending', evidence: 'official-quota' }
    }
    quota('desktopSearch', v.search); quota('mobileSearch', v.mobile); quota('reading', v.reading)
    for (const key of ['daily', 'more']) {
        const items = v[key].items.filter(p => !p.locked)
        if(v[key].emptyConfirmed){result[key]={status:'verified',errorCode:null,evidence:'official-no-executable-items',itemIds:[]};continue}
        if((v[key].readStatus && v[key].readStatus!=='fresh') || (!items.length && account.sources?.earn?.[key+'ReadStatus'])) {
            result[key]={status:'unknown',evidence:'official-read-incomplete',errorCode:'TASK_STATE_UNVERIFIED',itemIds:[]}
            continue
        }
        if (items.length && items.every(p => typeof p.complete === 'boolean')) result[key] = {
            status: items.every(p => p.complete) ? 'verified' : 'pending', evidence: 'official-items',
            itemIds: items.filter(p => !p.complete).map(p => p.id) }
    }
    for (const [key, id] of [['checkin', 'sapphire'], ['edge', 'edge'], ['streakProtection', 'dset']]) {
        const streak = v.streaks.find(s => s.id === id)
        if (typeof streak?.complete === 'boolean') result[key] = { status: streak.complete ? 'verified' : 'pending', evidence: 'official-streak' }
    }
    return result
}
function evaluate(data) {
    const accounts = {}, pending = [], unknown = [], recovered = []
    if(!data.accounts.length)unknown.push('未取得账户快照，无法确认待执行项；不启动完整流程')
    for (const a of data.accounts) {
        const record = a.execution || {}, facts = evidence(a, data.date), tasks = { ...(record.tasks || {}) }
        for (const [key, fact] of Object.entries(facts)) tasks[key] = { ...tasks[key], ...fact }
        const selected = [], itemIds = {}
        for (const [key, task] of Object.entries(tasks)) {
            if (task.status === 'pending') { selected.push(key); pending.push(`${a.label || a.id} ${LABELS[key] || key}`); if(task.itemIds)itemIds[key]=task.itemIds }
            if (['unknown','failed','running'].includes(task.status)) unknown.push(`${a.label || a.id} ${LABELS[key] || key}：${task.errorCode || '结果待核验'}`)
        }
        if (record.lastRun?.status === 'failed' && record.lastRun.phase !== 'worker')
            unknown.push(`${a.label || a.id} 上游流程：${record.lastRun.errorCode || '失败位置未确定'}`)
        if (record.lastRun?.status === 'recovered') recovered.push(a.id)
        accounts[a.id] = { tasks: selected.sort(), itemIds, statuses: Object.fromEntries(Object.entries(tasks).map(([k,t])=>[k,t.status])) }
    }
    return { date: data.date, accounts, pending, unknown, recovered,
        executable: Object.values(accounts).some(a => a.tasks.length > 0),
        fingerprint: JSON.stringify(Object.entries(accounts).map(([id,a]) => [id,a.statuses,a.itemIds])) }
}
function reconcile(data, directory = DIRECTORY) {
    for (const account of data.accounts) {
        const prior = account.execution || read(account.id, data.date, directory)
        if (!prior) continue
        const facts = evidence(account, data.date)
        const value = { ...prior, tasks: { ...prior.tasks } }
        for (const [key, fact] of Object.entries(facts)) value.tasks[key] = { ...value.tasks[key], ...fact, verifiedAt: new Date().toISOString() }
        // A later successful official balance query repairs only the balance observation.
        // Uncertain reward submissions keep their own independent unknown state.
        const balanceSource = Object.values(account.sources).filter(s => Number.isFinite(s.balance))
            .sort((a,b)=>Date.parse(b.observedAt)-Date.parse(a.observedAt))[0]
        if (prior.lastRun?.phase === 'final-balance' && balanceSource &&
            Date.parse(balanceSource.observedAt) >= Date.parse(prior.lastRun.observedAt))
            value.lastRun = { ...prior.lastRun, status: 'recovered', recovery: 'official-read', recoveredAt: new Date().toISOString() }
        save(value, directory)
        account.execution = value
    }
    return evaluate(data)
}
function retryPlan(raw, id, date) {
    if (!raw) return null
    let value
    try { value = typeof raw === 'string' ? JSON.parse(raw) : raw } catch { throw Error('INVALID_RETRY_PLAN') }
    if (value.date !== date || !value.accounts || !Object.hasOwn(value.accounts,id)) throw Error('RETRY_PLAN_ACCOUNT_OR_DATE_MISMATCH')
    const entry = value.accounts[id]
    if (!Array.isArray(entry.tasks) || entry.tasks.some(k => !Object.hasOwn(LABELS,k))) throw Error('INVALID_RETRY_PLAN')
    return entry
}
function isPreConnectError(error) {
    const name = String(error?.name || '')
    const text = `${name} ${error?.message || ''} ${error?.stack || ''}`
    if (/TimeoutError|timed out|request timeout/i.test(text)) return false
    return (
        name === 'ConnectError' ||
        /Failed to connect to the server/i.test(text) ||
        /hyper_util::client::legacy::Error\(\s*Connect\b/i.test(text) ||
        /\b(?:ECONNREFUSED|ENOTFOUND|EAI_AGAIN)\b/.test(text)
    )
}
function install(bot, account, { directory = DIRECTORY, date = m.day(), plan = process.env.REWARDS_RETRY_PLAN, connectRetryDelayMs = 2000 } = {}) {
    const id = m.idFor(account.email), selected = retryPlan(plan, id, date), scope = new AsyncLocalStorage()
    let record = read(id, date, directory) || { schemaVersion:1, id, date, label:m.labelFor(account.email), tasks:{} }
    record.lastRun = { status:'running', observedAt:new Date().toISOString() }
    const methods = [], originalConfig = bot.config, enabled = key => !selected || selected.tasks.includes(key)
    const restoreSessionRecovery=require('./session-recovery.cjs').install(bot,account)
    const restoreCheckIn=require('./checkin-state.cjs').install()
    let startedSteps = 0
    const persist = () => { if(m.day()!==date)throw Error('DATE_CHANGED'); save(record,directory) }
    const set = (key, value) => {
        if(key==='claimBonus' && record.tasks[key]?.evidence==='official-acknowledgement' && value.status==='unknown')
            value={observationError:value.errorCode}
        if(key==='claimBonus' && record.tasks[key]?.evidence==='pre-connect-failure' && value.status==='unknown' && value.errorCode==='WORKER_REPORTED_ERROR')
            return
        record.tasks[key] = { ...record.tasks[key], ...value, observedAt:new Date().toISOString() }; persist()
    }
    if (selected) {
        const workers = { ...originalConfig.workers }
        for (const [key, flag] of Object.entries(WORKERS)) workers[flag] = originalConfig.workers[flag] === true && enabled(key)
        workers.doPunchCards = false
        bot.config = { ...originalConfig, workers, ensureStreakProtection:originalConfig.ensureStreakProtection && enabled('streakProtection'),
            experimental:{...originalConfig.experimental,edgeBrowsing:originalConfig.experimental?.edgeBrowsing && enabled('edge')} }
    }
    function wrap(target, name, handler) {
        if (typeof target?.[name] !== 'function') return
        const original = target[name]
        target[name] = function(...args) { return handler.call(this, original.bind(this), args) }
        methods.push(()=>{target[name]=original})
    }
    function filterData(key, args) {
        const wanted = selected?.itemIds?.[key]
        if (!wanted || !args[0]?.dashboard) return args
        const data = structuredClone(args[0]), dashboard = data.dashboard, ids = new Set(wanted)
        const keep = list => (list || []).filter(p => ids.has(p.offerId) && !p.complete)
        if (key === 'daily') for (const d of Object.keys(dashboard.dailySetPromotions || {})) dashboard.dailySetPromotions[d] = keep(dashboard.dailySetPromotions[d])
        if (key === 'more') for(const field of ['morePromotions','morePromotionsWithoutPromotionalItems']) dashboard[field]=keep(dashboard[field])
        const originals=key==='daily'?Object.values(args[0].dashboard.dailySetPromotions||{}).flat():[...(args[0].dashboard.morePromotions||[]),...(args[0].dashboard.morePromotionsWithoutPromotionalItems||[])]
        const records=originals.filter(p=>ids.has(p.offerId))
        if(wanted.some(id=>!records.some(p=>p.offerId===id)))throw Error('RETRY_ITEMS_UNVERIFIED')
        if(wanted.some(id=>new Set(records.filter(p=>p.offerId===id).map(p=>p.complete)).size>1))throw Error('RETRY_ITEMS_UNVERIFIED')
        const pending=records.filter(p=>p.complete===false)
        if(records.some(p=>typeof p.complete!=='boolean'))throw Error('RETRY_ITEMS_UNVERIFIED')
        if(!pending.length)return null
        return [data,...args.slice(1)]
    }
    // Search-only retries still pass through upstream login bootstrap. New Rewards pages no
    // longer contain section#dailyset; accept only parsed official data plus a live quota read.
    if(selected && selected.tasks.length && selected.tasks.every(k=>['desktopSearch','mobileSearch'].includes(k))) {
        wrap(bot.browser?.func,'getDashboardData',async(original,args)=>{
            for(let attempt=0;attempt<3;attempt++) {
                try{return await original(...args)}catch(error){
                    if(attempt===2 || !/missing Rewards account data|timeout|timed out|fetch failed/i.test(error.message))throw error
                    await new Promise(r=>setTimeout(r,1000))
                }
            }
        })
        wrap(bot.browser?.func,'bootstrap',async(original,args)=>{
            try{return await original(...args)}catch(error){
                if(!/no section#dailyset/.test(error.message))throw error
                const snapshot=bot.reactSnapshot, url=new URL(args[0].url())
                if(url.protocol!=='https:' || !['rewards.bing.com','rewards.microsoft.com'].includes(url.hostname) || !snapshot?.offers?.length || !Number.isFinite(snapshot?.account?.availablePoints))throw error
                const data=await bot.browser.func.getDashboardData()
                const counters=data?.dashboard?.userStatus?.counters
                const quotas=selected.tasks.flatMap(k=>counters?.[k==='desktopSearch'?'pcSearch':'mobileSearch']||[])
                if(!quotas.length || quotas.some(q=>!Number.isFinite(q.pointProgress)||!Number.isFinite(q.pointProgressMax)))throw error
                console.log('[单项重跑] 已通过新版官方页面数据和实时搜索配额核验；旧 dailyset 标记缺失不再阻断搜索。')
            }
        })
    }
    const steps = { doDailySet:'daily', doMorePromotions:'more', doReadToEarn:'reading', doDailyCheckIn:'checkin',
        doEdgeBrowsing:'edge',doClaimBonusPoints:'claimBonus',doAppPromotions:'appPromotions',
        doActivateSearchPerk:'searchPerk',doEnsureStreakProtection:'streakProtection',doBonusSearches:'bonusSearch',doVisualSearch:'visualSearch' }
    for(const [method,key] of Object.entries(steps)) wrap(bot.activities,method,async (original,args)=>{
        if(!enabled(key))return
        return scope.run(key,async()=>{
            startedSteps++
            set(key,{status:'running',errorCode:null,evidence:null})
            try {
                const filtered=filterData(key,args)
                if(filtered===null){set(key,{status:'verified',evidence:'official-execution-precheck',itemIds:[]});return}
                const result=await original(...filtered);
                if(record.tasks[key].status==='running')set(key,{status:'executed',evidence:'worker-return'})
                return result
            } catch(error) { set(key,{status:'unknown',errorCode:'WORKER_FAILED'});throw error }
        })
    })
    for(const [method,key] of [['searchMobile','mobileSearch'],['searchDesktop','desktopSearch']]) wrap(bot.searchManager,method,async(original,args)=>{
        if(!enabled(key))return 0
        return scope.run(key,async()=>{startedSteps++;set(key,{status:'running',errorCode:null});try{const result=await original(...args);if(record.tasks[key].status==='running')set(key,{status:'executed',evidence:'worker-return'});return result}catch(error){set(key,{status:'unknown',errorCode:'SEARCH_FAILED'});throw error}})
    })
    wrap(bot.searchManager,'getSearchPoints',async(original,args)=>{
        if(selected && !enabled('desktopSearch') && !enabled('mobileSearch'))return {doMobile:false,doDesktop:false,mobileMissing:0,desktopMissing:0}
        return original(...args)
    })
    wrap(bot.logger,'error',(original,args)=>{const key=scope.getStore();if(key)set(key,{status:'unknown',errorCode:require('./session-recovery.cjs').isProxyFailure({message:String(args[2]||'')})?'LOCAL_PROXY_UNAVAILABLE':'WORKER_REPORTED_ERROR'});return original(...args)})
    wrap(bot.browser?.func,'reportServerAction',async(original,args)=>{
        const isClaim=scope.getStore()==='claimBonus'
        const isProxy=err=>require('./session-recovery.cjs').isProxyFailure(err)
        const recordAck=result=>{if(isClaim && result?.acknowledged===true)set('claimBonus',{status:'verified',evidence:'official-acknowledgement'});return result}
        try{return recordAck(await original(...args))}catch(error){
            if(isClaim && !isProxy(error) && isPreConnectError(error)){
                if(connectRetryDelayMs>0)await new Promise(r=>setTimeout(r,connectRetryDelayMs))
                try{return recordAck(await original(...args))}catch(retryError){
                    if(!isProxy(retryError) && isPreConnectError(retryError))
                        set('claimBonus',{status:'pending',errorCode:'CONNECT_ERROR',evidence:'pre-connect-failure'})
                    throw retryError
                }
            }
            throw error
        }
    })
    wrap(bot.browser?.func,'getCurrentPoints',async(original,args)=>{
        try{return await original(...args)}catch(error){
            if(!scope.getStore())record.lastRun={status:'failed',phase:startedSteps?'final-balance':'initial-balance',errorCode:'BALANCE_QUERY_FAILED',observedAt:new Date().toISOString()}
            persist();throw error
        }
    })
    persist()
    return {
        finish(failed){if(!(failed&&record.lastRun.status==='failed'&&record.lastRun.phase))record.lastRun={status:failed?'failed':'finished',phase:failed?'worker':'complete',observedAt:new Date().toISOString()};persist()},
        cleanup(){for(const restore of methods.reverse())restore();restoreCheckIn();restoreSessionRecovery();bot.config=originalConfig},
        record:()=>structuredClone(record)
    }
}
function importLegacy(log, data, directory = DIRECTORY) {
    if(data.accounts.length!==1)throw Error('LEGACY_ACCOUNT_AMBIGUOUS')
    const failedLine=String(log).split('\n').find(l=>/title=FLOW.*流程失败/.test(l))
    const failedAt=failedLine?.match(/^\[([^\]]+)\]/)?.[1]
    if(!failedAt || m.day(new Date(failedAt))!==data.date)throw Error('LEGACY_FAILURE_DATE_UNAVAILABLE')
    for (const a of data.accounts) {
        if(read(a.id,data.date,directory))continue
        const tasks=evidence(a,data.date)
        if(/CLAIM-BONUS-POINTS.*(?:出错|timeout)/i.test(log))tasks.claimBonus={status:'unknown',errorCode:'LEGACY_CLAIM_TIMEOUT'}
        const value={schemaVersion:1,id:a.id,date:data.date,label:a.label,tasks,
            lastRun:{status:'failed',phase:'final-balance',errorCode:'BALANCE_QUERY_FAILED',observedAt:failedAt}}
        save(value,directory)
    }
}
module.exports={WORKERS,LABELS,DIRECTORY,read,save,evidence,evaluate,reconcile,retryPlan,install,importLegacy,isPreConnectError}
