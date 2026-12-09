'use strict'
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path')
const m=require('./model.cjs'),w=require('./retry-work.cjs'),q=require('./quest-policy.cjs')
const email='retry@example.test',id=m.idFor(email),date=m.day()
function fixture(t){const directory=fs.mkdtempSync(path.join(os.tmpdir(),'rewards-work-'));t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));return directory}
function snapshot(){return {date,accounts:[{id,label:'re***@example.test',sources:{
    web:{requestLanguage:'zh-CN',daily:[{id:'daily',complete:true,current:10,max:10}],more:[{id:'more',complete:true,current:5,max:5}]},
    app:{reading:{current:30,max:30,complete:true}},
    flyout:{observedAt:new Date().toISOString(),balance:100,search:{current:60,max:60},streaks:[{id:'sapphire',complete:true},{id:'edge',complete:true},{id:'dset',complete:true}]},
    earn:{quests:[{id:'done',source:'app',readStatus:'fresh',progress:{current:1,max:1}}],more:[],questSource:'app',catalog:{readStatus:'fresh'},windowsRun:{status:'success'}}
}}]}}
function bot(){const calls=[];return {calls,config:{workers:Object.fromEntries(Object.values(w.WORKERS).map(k=>[k,true])),experimental:{edgeBrowsing:true},ensureStreakProtection:true},
    logger:{error(){}},activities:{async doReadToEarn(){calls.push('reading')},async doEdgeBrowsing(){calls.push('edge')},async doDailySet(data){calls.push(data)},async doClaimBonusPoints(){calls.push('claim')}},
    searchManager:{async searchDesktop(){calls.push('desktop')},async searchMobile(){calls.push('mobile')},async getSearchPoints(){throw Error('UNNEEDED_SEARCH_QUERY')}},
    browser:{func:{async getCurrentPoints(){return 100},async reportServerAction(){return {acknowledged:true}}}}}}

test('Chinese and English cross-day instructions preserve 1/5 days and the 24-hour wait',()=>{
    for(const text of ['在您的桌面上搜索 10 天中的 5 天。（每次搜索必须间隔至少 24 小时。）(1/5 天已完成)',
        'Search on your desktop for 5 out of 10 days. Searches must be at least 24 hours apart. (1/5 days complete)']){
        const parsed=q.crossDayInstructions(text)
        assert.deepEqual(parsed.dayProgress,{current:1,max:5});assert.equal(parsed.intervalHours,24)
        assert.match(parsed.manualReason,/进行中：1\/5 天，需间隔至少 24 小时/)
        assert.equal(m.questClickable({href:'https://www.bing.com/search',...parsed}),false)
    }
    assert.equal(q.crossDayInstructions('通过下载 Halloween 壁纸，为你的日常浏览增添风格。'),null)
    assert.equal(q.crossDayInstructions('探索能让想象更具魔力的 AI 工具。'),null)
})
test('only the two verified click-only destinations join the supported search target',()=>{
    for(const href of ['https://www.bing.com/apps/wallpaper/themes/halloween?form=abc','https://www.bing.com/tools/ai/halloween'])assert.equal(m.questClickable({href,kind:'urlreward'}),true)
    for(const href of ['https://evil.example/tools/ai/halloween','https://www.bing.com/apps/wallpaper/install','https://www.bing.com/tools/ai/other','https://user@www.bing.com/tools/ai/halloween'])assert.equal(m.questClickable({href}),false)
})
test('a full parent is not invented for a deferred cross-day child and today excludes the wait',()=>{
    const child={id:'search-days',questId:'campaign',complete:false,locked:false,href:'https://www.bing.com/search',...q.crossDayInstructions('1/5 天已完成，搜索必须间隔至少 24 小时')}
    const group=m.questGroups([child],[{id:'campaign',source:'app',progress:{current:5,max:6},progressBaseline:{current:1,max:6}}])[0]
    const stats=m.questStats(group);assert.deepEqual(stats.progress,{current:5,max:6});assert.equal(stats.pending.length,0);assert.equal(stats.deferred.length,1);assert.equal(stats.today.done,stats.today.unlocked)
})
test('complete quotas never erase an independent uncertain reward claim or schedule a full retry',t=>{
    const data=snapshot();data.accounts[0].execution={tasks:{claimBonus:{status:'unknown',errorCode:'CLAIM_TIMEOUT'}}}
    const result=w.evaluate(data);assert.equal(result.executable,false);assert.match(result.unknown.join(''),/奖励积分领取/)
    const next=require('./auto-retry.cjs').state(data,new Date(),false,null,{web:{code:1,retryable:true}})
    assert.equal(next.channels.web,false);assert.match(next.blocked.join(''),/奖励积分领取/)
})
test('only unfinished reading generates executable retry work',()=>{
    const data=snapshot();data.accounts[0].sources.app.reading={current:20,max:30,complete:false}
    const result=w.evaluate(data);assert.deepEqual(result.accounts[id].tasks,['reading']);assert.equal(result.unknown.length,0)
})
test('a final balance query failure is recovered by a later balance source, not by a newer unrelated App read',t=>{
    const directory=fixture(t),data=snapshot(),failedAt=new Date(Date.now()-2000).toISOString()
    data.accounts[0].execution={schemaVersion:1,id,date,tasks:{reading:{status:'verified'}},lastRun:{status:'failed',phase:'final-balance',observedAt:failedAt}}
    data.accounts[0].sources.flyout.observedAt=new Date(Date.now()-4000).toISOString()
    data.accounts[0].sources.earn.observedAt=new Date().toISOString()
    assert.equal(w.reconcile(data,directory).recovered.length,0)
    data.accounts[0].sources.flyout.observedAt=new Date().toISOString()
    const result=w.reconcile(data,directory);assert.equal(result.executable,false);assert.deepEqual(result.recovered,[id]);assert.equal(result.unknown.length,0)
})
test('retry adapter suppresses every completed worker, search query and browse timer and restores configuration',async t=>{
    const b=bot(),original=b.config,tracking=w.install(b,{email},{directory:fixture(t),plan:{date,accounts:{[id]:{tasks:['reading']}}}})
    try{assert.equal(b.config.experimental.edgeBrowsing,false);assert.equal(b.config.workers.doClaimBonusPoints,false)
        await b.activities.doReadToEarn();await b.activities.doEdgeBrowsing();await b.activities.doClaimBonusPoints();await b.searchManager.searchDesktop();await b.searchManager.searchMobile()
        assert.equal((await b.searchManager.getSearchPoints()).doDesktop,false);assert.deepEqual(b.calls,['reading'])
        tracking.finish(false)
    }finally{tracking.cleanup()}
    assert.equal(b.config,original)
})
test('daily retry passes only selected unfinished offer IDs without changing the original dashboard',async t=>{
    const b=bot(),tracking=w.install(b,{email},{directory:fixture(t),plan:{date,accounts:{[id]:{tasks:['daily'],itemIds:{daily:['need']}}}}})
    const data={dashboard:{dailySetPromotions:{today:[{offerId:'done',complete:true},{offerId:'need',complete:false},{offerId:'other',complete:false}]}}}
    try{await b.activities.doDailySet(data);assert.deepEqual(b.calls[0].dashboard.dailySetPromotions.today.map(p=>p.offerId),['need']);assert.equal(data.dashboard.dailySetPromotions.today.length,3)}finally{tracking.cleanup()}
})
test('swallowed claim errors persist as unknown across a process restart',async t=>{
    const directory=fixture(t),b=bot();b.activities.doClaimBonusPoints=async()=>{b.logger.error(true,'CLAIM-BONUS-POINTS','timeout')}
    const tracking=w.install(b,{email},{directory})
    try{await b.activities.doClaimBonusPoints();tracking.finish(false)}finally{tracking.cleanup()}
    assert.equal(w.read(id,date,directory).tasks.claimBonus.status,'unknown')
    const result=require('node:child_process').spawnSync(process.execPath,['-e',"process.stdout.write(require(process.argv[1]).read(process.argv[2],process.argv[3],process.argv[4]).tasks.claimBonus.status)",path.join(__dirname,'retry-work.cjs'),id,date,directory],{encoding:'utf8'})
    assert.equal(result.status,0,result.stderr);assert.equal(result.stdout,'unknown')
})
test('an acknowledged claim remains verified when its later balance observation fails',async t=>{
    const b=bot();b.browser.func.getCurrentPoints=async()=>{throw Error('TIMEOUT')}
    b.activities.doClaimBonusPoints=async()=>{await b.browser.func.reportServerAction();try{await b.browser.func.getCurrentPoints()}catch{b.logger.error(true,'CLAIM-BONUS-POINTS','timeout')}}
    const tracking=w.install(b,{email},{directory:fixture(t)})
    try{await b.activities.doClaimBonusPoints();assert.equal(tracking.record().tasks.claimBonus.status,'verified')}finally{tracking.cleanup()}
})
test('corrupt result records remain unknown rather than falling back to execute everything',t=>{
    const directory=fixture(t);fs.writeFileSync(path.join(directory,`${date}-${id}.json`),'{broken')
    const data=snapshot();data.accounts[0].execution=w.read(id,date,directory)
    const result=w.evaluate(data);assert.equal(result.executable,false);assert.match(result.unknown.join(''),/WORK_RECORD_UNREADABLE/)
})
test('a retry cannot use another account or a previous day selection',()=>{
    assert.throws(()=>w.retryPlan({date:'2000-01-01',accounts:{[id]:{tasks:['reading']}}},id,date),/DATE_MISMATCH/)
    assert.throws(()=>w.retryPlan({date,accounts:{}},id,date),/ACCOUNT_OR_DATE/)
})
test('a directed retry prints a full report even when all work was already done',async t=>{
    const data=snapshot(),calls=[],lines=[]
    const result=await require('./run-complete.cjs').main(['--web-only'],{release:()=>{},pause:async()=>{},readProgress:()=>data,
        journal:{file:path.join(fixture(t),'fixture.log'),write:l=>lines.push(l)},monitoredRun:async(args)=>{calls.push(args);return 0}})
    assert.equal(result,0);assert.equal(calls.some(a=>a[1]==='run-collect'),false)
    assert.ok(lines.some(l=>l.includes('本轮完整汇报')));assert.ok(lines.some(l=>l.includes('PC / Edge 搜索：60/60 分')))
})

test('the standalone single-item entry prints the complete report after success and failure without clearing the action exit',async t=>{
    for(const actionCode of [0,1]){
        const data=snapshot(),calls=[],lines=[]
        const result=await require('./single-run.cjs').main(['pc'],{readProgress:()=>data,
            journal:{file:path.join(fixture(t),'single.log'),write:l=>lines.push(l)},
            monitoredRun:async args=>{calls.push(args);return args[1]==='run'?actionCode:0}})
        assert.equal(result,actionCode);assert.deepEqual(calls.map(a=>a[1]),['run','refresh'])
        assert.ok(lines.some(l=>l.includes('本次单项执行后的完整汇报')));assert.ok(lines.some(l=>l.includes('App 阅读：30/30 分')))
    }
})

test('a final-balance-only failure triggers official verification and a full report without restarting upstream workers',async t=>{
    const directory=fixture(t),data=snapshot(),calls=[],lines=[]
    data.accounts[0].execution={schemaVersion:1,id,date,tasks:{},lastRun:{status:'failed',phase:'final-balance',observedAt:new Date(Date.now()-2000).toISOString()}}
    const code=await require('./run-complete.cjs').main(['--web-only'],{release:()=>{},readProgress:()=>data,reconcileWork:d=>w.reconcile(d,directory),pause:async()=>{},
        journal:{file:path.join(directory,'fixture.log'),write:l=>lines.push(l)},monitoredRun:async args=>{calls.push(args);return 0}})
    assert.equal(code,0);assert.equal(calls.some(a=>a[1]==='run-collect'),false)
    assert.equal(data.accounts[0].execution.lastRun.status,'recovered');assert.ok(lines.some(l=>l.includes('本轮完整汇报')))
})

test('the orchestrator passes only unfinished reading to the child and reports the updated quota afterward',async t=>{
    const directory=fixture(t),data=snapshot(),lines=[];let children=0
    data.accounts[0].sources.app.reading={current:20,max:30,complete:false}
    const code=await require('./run-complete.cjs').main(['--web-only'],{release:()=>{},readProgress:()=>data,reconcileWork:d=>w.reconcile(d,directory),pause:async()=>{},
        journal:{file:path.join(directory,'fixture.log'),write:l=>lines.push(l)},monitoredRun:async(args,_journal,options)=>{
            if(args[1]==='run-collect'){children++;const plan=JSON.parse(options.env.REWARDS_RETRY_PLAN);assert.deepEqual(plan.accounts[id].tasks,['reading']);data.accounts[0].sources.app.reading={current:30,max:30,complete:true}}return 0}})
    assert.equal(code,0);assert.equal(children,1);assert.ok(lines.some(l=>l.includes('App 阅读：30/30 分')))
})

test('an uncertain reward claim produces a nonzero final report and no repeated web or mobile execution',async t=>{
    const directory=fixture(t),data=snapshot(),calls=[],lines=[]
    data.accounts[0].execution={schemaVersion:1,id,date,tasks:{claimBonus:{status:'unknown',errorCode:'CLAIM_TIMEOUT'}},lastRun:{status:'finished',phase:'complete'}}
    const code=await require('./run-complete.cjs').main(['--web-only'],{release:()=>{},readProgress:()=>data,reconcileWork:d=>w.reconcile(d,directory),pause:async()=>{},
        journal:{file:path.join(directory,'fixture.log'),write:l=>lines.push(l)},monitoredRun:async args=>{calls.push(args);return 0}})
    assert.equal(code,1);assert.equal(calls.some(a=>a[1]==='run-collect'),false)
    assert.ok(lines.some(l=>l.includes('网页/移动端待核验：奖励积分领取')));assert.ok(lines.some(l=>l.includes('本轮完整汇报')))
})

test('missing account snapshots remain unknown and still produce a report without falling back to a full run',async t=>{
    const calls=[],lines=[],data={date,accounts:[]}
    const code=await require('./run-complete.cjs').main(['--web-only'],{release:()=>{},readProgress:()=>data,pause:async()=>{},
        journal:{file:path.join(fixture(t),'fixture.log'),write:l=>lines.push(l)},monitoredRun:async args=>{calls.push(args);return 0}})
    assert.equal(code,1);assert.equal(calls.some(a=>a[1]==='run-collect'),false)
    assert.ok(lines.some(l=>l.includes('本轮完整汇报')));assert.ok(lines.some(l=>l.includes('未查询到账户进度')))
})

test('unknown reading is authenticated and verified before selecting a worker',async t=>{
    const directory=fixture(t),data=snapshot(),calls=[],lines=[]
    data.accounts[0].execution={schemaVersion:1,id,date,tasks:{reading:{status:'unknown',errorCode:'WORKER_REPORTED_ERROR'}}}
    const code=await require('./run-complete.cjs').main(['--web-only'],{release:()=>{},readProgress:()=>data,reconcileWork:d=>w.reconcile(d,directory),pause:async()=>{},
        journal:{file:path.join(directory,'fixture.log'),write:l=>lines.push(l)},monitoredRun:async args=>{calls.push(args);return 0}})
    assert.equal(code,0);assert.ok(calls.some(a=>a[0]==='auth-refresh.cjs'));assert.equal(calls.some(a=>a[1]==='run-collect'),false)
    assert.ok(lines.some(l=>l.includes('本轮完整汇报')))
})

test('failed auth recovery preserves unknown reading without replaying workers',async t=>{
    const directory=fixture(t),data=snapshot(),calls=[],lines=[]
    data.accounts[0].sources.app.reading=null
    data.accounts[0].execution={schemaVersion:1,id,date,tasks:{reading:{status:'unknown',errorCode:'WORKER_REPORTED_ERROR'}}}
    const code=await require('./run-complete.cjs').main(['--web-only'],{release:()=>{},readProgress:()=>data,reconcileWork:d=>w.reconcile(d,directory),pause:async()=>{},
        journal:{file:path.join(directory,'fixture.log'),write:l=>lines.push(l)},monitoredRun:async args=>{calls.push(args);return args[0]==='auth-refresh.cjs'?1:0}})
    assert.equal(code,1);assert.equal(calls.some(a=>a[1]==='run-collect'),false);assert.equal(data.accounts[0].execution.tasks.reading.status,'unknown')
    assert.ok(lines.some(l=>l.includes('本轮完整汇报')))
})

test('claimBonus retries once on a pre-connect ConnectError and verifies on recovery',async t=>{
    const directory=fixture(t),b=bot();let attempts=0
    b.browser.func.reportServerAction=async()=>{
        attempts++
        if(attempts===1){const err=new Error('Failed to connect to the server.\nReason: hyper_util::client::legacy::Error(Connect, Os { code: 10054, kind: ConnectionReset })');err.name='ConnectError';throw err}
        return {status:200,acknowledged:true}
    }
    b.activities.doClaimBonusPoints=async()=>{
        try{await b.browser.func.reportServerAction('act',[])}catch(e){b.logger.error(true,'CLAIM-BONUS-POINTS',e.message)}
    }
    const tracking=w.install(b,{email},{directory,connectRetryDelayMs:0})
    try{await b.activities.doClaimBonusPoints();tracking.finish(false)}finally{tracking.cleanup()}
    assert.equal(attempts,2);assert.equal(w.read(id,date,directory).tasks.claimBonus.status,'verified')
})

test('repeated pre-connect ConnectError on claimBonus persists as pending CONNECT_ERROR for targeted claimBonus-only retry',async t=>{
    const directory=fixture(t),b=bot();let attempts=0
    b.browser.func.reportServerAction=async()=>{
        attempts++
        const err=new Error('Failed to connect to the server.\nReason: hyper_util::client::legacy::Error(Connect, Os { code: 10054, kind: ConnectionReset })')
        err.name='ConnectError';throw err
    }
    b.activities.doClaimBonusPoints=async()=>{
        try{await b.browser.func.reportServerAction('act',[])}catch(e){b.logger.error(true,'CLAIM-BONUS-POINTS',`claimBonusPoints 出错 | message=${e.message}`)}
    }
    const tracking=w.install(b,{email},{directory,connectRetryDelayMs:0})
    try{await b.activities.doClaimBonusPoints();tracking.finish(false)}finally{tracking.cleanup()}
    assert.equal(attempts,2)
    const saved=w.read(id,date,directory)
    assert.equal(saved.tasks.claimBonus.status,'pending')
    assert.equal(saved.tasks.claimBonus.errorCode,'CONNECT_ERROR')
    const data=snapshot();data.accounts[0].execution=saved
    const plan=w.evaluate(data)
    assert.equal(plan.executable,true);assert.deepEqual(plan.accounts[id].tasks,['claimBonus']);assert.equal(plan.unknown.length,0)
})

test('claimBonus never retries on TimeoutError or local proxy failure and keeps unknown status',async t=>{
    for(const [name,msg,expectedCode] of [
        ['TimeoutError','Request timeout (20000 ms) exceeded.','WORKER_REPORTED_ERROR'],
        ['ConnectError','Failed to connect to 127.0.0.1:7890 ConnectionRefused 10061','LOCAL_PROXY_UNAVAILABLE']
    ]){
        const directory=fixture(t),b=bot();let attempts=0
        b.browser.func.reportServerAction=async()=>{attempts++;const err=new Error(msg);err.name=name;throw err}
        b.activities.doClaimBonusPoints=async()=>{
            try{await b.browser.func.reportServerAction('act',[])}catch(e){b.logger.error(true,'CLAIM-BONUS-POINTS',e.message)}
        }
        const tracking=w.install(b,{email},{directory,connectRetryDelayMs:0})
        try{await b.activities.doClaimBonusPoints();tracking.finish(false)}finally{tracking.cleanup()}
        assert.equal(attempts,1)
        const task=w.read(id,date,directory).tasks.claimBonus
        assert.equal(task.status,'unknown');assert.equal(task.errorCode,expectedCode)
    }
})

test('executed reading with missing official app snapshot triggers read-only auth-refresh without replaying reading',async t=>{
    const directory=fixture(t),data=snapshot(),calls=[],lines=[]
    data.accounts[0].sources.app.reading=null
    data.accounts[0].execution={schemaVersion:1,id,date,tasks:{reading:{status:'executed',evidence:'worker-return'}}}
    const code=await require('./run-complete.cjs').main(['--web-only'],{release:()=>{},readProgress:()=>data,reconcileWork:d=>w.reconcile(d,directory),pause:async()=>{},
        journal:{file:path.join(directory,'fixture.log'),write:l=>lines.push(l)},monitoredRun:async args=>{
            calls.push(args)
            if(args[0]==='auth-refresh.cjs')data.accounts[0].sources.app.reading={current:30,max:30,complete:true}
            return 0
        }})
    assert.equal(code,0);assert.ok(calls.some(a=>a[0]==='auth-refresh.cjs'));assert.equal(calls.some(a=>a[1]==='run-collect'),false)
    assert.ok(lines.some(l=>l.includes('App 阅读：30/30 分')))
})

test('round-1 post-run auth-refresh recovers missing app reading snapshot before printing the report',async t=>{
    const directory=fixture(t),data=snapshot(),calls=[],lines=[]
    data.accounts[0].sources.app.reading=null
    const code=await require('./run-complete.cjs').main([],{release:()=>{},readProgress:()=>data,reconcileWork:d=>w.reconcile(d,directory),pause:async()=>{},
        journal:{file:path.join(directory,'fixture.log'),write:l=>lines.push(l)},monitoredRun:async args=>{
            calls.push(args)
            if(args[1]==='run-collect')data.accounts[0].execution={schemaVersion:1,id,date,tasks:{reading:{status:'executed',evidence:'worker-return'}},lastRun:{status:'finished',phase:'complete'}}
            if(args[0]==='auth-refresh.cjs')data.accounts[0].sources.app.reading={current:30,max:30,complete:true}
            return 0
        }})
    assert.equal(code,0);assert.ok(calls.some(a=>a[1]==='run-collect'));assert.ok(calls.some(a=>a[0]==='auth-refresh.cjs'))
    assert.ok(lines.some(l=>l.includes('App 阅读：30/30 分')))
})

test('collector retries transient ConnectError once and classifies persistent network failure as NETWORK_ERROR',async t=>{
    const directory=fixture(t),collector=require('./collector.cjs')
    let calls=0
    const recovered=await collector.collectAccount({email,token:'tok'},{
        directory,sources:['app'],retryDelayMs:0,
        fetcher:async()=>{
            calls++
            if(calls===1){const e=new Error('Failed to connect to the server');e.name='ConnectError';throw e}
            return {status:200,headers:{get:()=>null},text:async()=>JSON.stringify({response:{balance:100,promotions:[{name:'msnreadearn',attributes:{pointprogress:'30',pointmax:'30'}}]}})}
        }
    })
    assert.equal(calls,2);assert.equal(recovered[0].ok,true)
    const failed=await collector.collectAccount({email,token:'tok'},{
        directory,sources:['app'],retryDelayMs:0,
        fetcher:async()=>{const e=new Error('Failed to connect to the server');e.name='ConnectError';throw e}
    })
    assert.equal(failed[0].ok,false);assert.equal(failed[0].code,'NETWORK_ERROR')
})

test('manual full-entry restart skips verified-complete windows channel and retries only pending claimBonus',async t=>{
    const directory=fixture(t),data=snapshot(),calls=[],lines=[]
    data.accounts[0].execution={schemaVersion:1,id,date,tasks:{claimBonus:{status:'pending',errorCode:'CONNECT_ERROR',evidence:'pre-connect-failure'}},lastRun:{status:'finished',phase:'complete'}}
    const code=await require('./run-complete.cjs').main([],{release:()=>{},readProgress:()=>data,reconcileWork:d=>w.reconcile(d,directory),pause:async()=>{},
        journal:{file:path.join(directory,'fixture.log'),write:l=>lines.push(l)},monitoredRun:async(args,_j,opts)=>{
            calls.push(args)
            if(args[1]==='run-collect'){
                const plan=JSON.parse(opts.env.REWARDS_RETRY_PLAN)
                assert.deepEqual(plan.accounts[id].tasks,['claimBonus'])
                data.accounts[0].execution.tasks.claimBonus={status:'verified',evidence:'official-acknowledgement'}
            }
            return 0
        }})
    assert.equal(code,0)
    assert.equal(calls.some(a=>a[0].includes('windows-rewards')),false)
    assert.ok(lines.includes('STAGE_SKIPPED channel=windows reason=already-complete'))
    assert.ok(calls.some(a=>a[1]==='run-collect'))
})

test('manual full-entry restart skips verified-complete web channel when only windows failed',async t=>{
    const directory=fixture(t),data=snapshot(),calls=[],lines=[]
    data.accounts[0].execution={schemaVersion:1,id,date,tasks:{reading:{status:'verified',evidence:'official-quota'}},lastRun:{status:'finished',phase:'complete'}}
    data.accounts[0].sources.earn.windowsRun={status:'failed',errorCode:'APP_LISTENER_OWNERSHIP_FAILED',retryable:true}
    const code=await require('./run-complete.cjs').main([],{release:()=>{},readProgress:()=>data,reconcileWork:d=>w.reconcile(d,directory),pause:async()=>{},
        journal:{file:path.join(directory,'fixture.log'),write:l=>lines.push(l)},monitoredRun:async args=>{
            calls.push(args)
            if(args[0].includes('windows-rewards'))data.accounts[0].sources.earn.windowsRun={status:'success'}
            return 0
        }})
    assert.equal(code,0)
    assert.equal(calls.some(a=>a[1]==='run-collect'),false)
    assert.ok(lines.includes('STAGE_SKIPPED channel=web reason=already-complete'))
    assert.ok(calls.some(a=>a[0].includes('windows-rewards')))
})

test('explicit --windows-only still runs windows channel even when already verified complete today',async t=>{
    const directory=fixture(t),data=snapshot(),calls=[],lines=[]
    const code=await require('./run-complete.cjs').main(['--windows-only'],{release:()=>{},readProgress:()=>data,reconcileWork:d=>w.reconcile(d,directory),pause:async()=>{},
        journal:{file:path.join(directory,'fixture.log'),write:l=>lines.push(l)},monitoredRun:async args=>{calls.push(args);return 0}})
    assert.equal(code,0)
    assert.ok(calls.some(a=>a[0].includes('windows-rewards')))
    assert.equal(lines.includes('STAGE_SKIPPED channel=windows reason=already-complete'),false)
})

test('manual quest items include clickable ms-rewards:// and official direct links in summary',()=>{
    const data=snapshot()
    data.accounts[0].sources.earn={
        quests:[{id:'WW_pcparent_DiscordNitro3M_punchcard',title:'Discord Nitro',source:'app',readStatus:'fresh',progress:{current:3,max:4}}],
        more:[{id:'WW_pcchild4_urlreward_DiscordNitro3M_punchcard',questId:'WW_pcparent_DiscordNitro3M_punchcard',kind:'urlreward',title:'领取您的 Discord Nitro 奖励',href:'https://rewards.bing.com/redeem/sku/000800000199',complete:false,locked:false}],
        questSource:'app',catalog:{readStatus:'fresh'},windowsRun:{status:'success'}
    }
    const plain=m.summary(data,{color:false})
    assert.match(plain,/领取您的 Discord Nitro 奖励：需在应用内手动处理/)
    assert.match(plain,/打开应用：ms-rewards:\/\/ \| 直达链接：https:\/\/rewards\.bing\.com\/redeem\/sku\/000800000199/)
    const colored=m.summary(data,{color:true})
    assert.ok(colored.includes('\x1b]8;;ms-rewards://\x1b\\ms-rewards://\x1b]8;;\x1b\\'))
    assert.ok(colored.includes('\x1b]8;;https://rewards.bing.com/redeem/sku/000800000199\x1b\\https://rewards.bing.com/redeem/sku/000800000199\x1b]8;;\x1b\\'))
})
