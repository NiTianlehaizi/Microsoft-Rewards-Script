'use strict'
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path')
const {state}=require('./auto-retry.cjs'),{createLog,redact}=require('./run-log.cjs'),{summary}=require('./model.cjs')
const pc={id:'WW_Moreactivities_RewardsApp_offer_20260907_1',complete:true,current:10,max:10}
const data=(extra={},more=[pc])=>({date:'2026-09-07',accounts:[{id:'test',label:'test',sources:{web:{requestLanguage:'zh-CN',more,...extra}}}]})

test('upstream budget accommodates long configured waits and a timed-out upstream does not skip PC',async t=>{
 const {timeoutMs}=require('./stage-budget.cjs'),{execute}=require('./run-complete.cjs')
 assert.equal(timeoutMs(['cli.cjs','run-collect']),360*60000)
 assert.equal(timeoutMs(['cli.cjs','refresh']),5*60000)
 assert.equal(timeoutMs(['C:\\tools\\addon\\cli.cjs','run']),5*60000)
 const calls=[]
 const code=await execute([],async args=>{calls.push(args[0]);return args[1]==='run-collect'?124:0},()=>{})
 assert.equal(code,124)
 assert.deepEqual(calls,['cli.cjs','windows-rewards/cli.cjs','cli.cjs'])
})

test('locks recover a confirmed exited owner while preserving live owners',t=>{
 const {lockFile}=require('./windows-rewards/lifecycle.cjs'),{spawnSync}=require('node:child_process')
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'rewards-lock-'))
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
 const file=path.join(dir,'run.lock'),dead=spawnSync(process.execPath,['-e','']).pid
 assert.throws(()=>process.kill(dead,0),e=>e.code==='ESRCH')
 fs.writeFileSync(file,String(dead))
 const release=lockFile(file)
 assert.equal(fs.readFileSync(file,'utf8'),String(process.pid))
 assert.throws(()=>lockFile(file),/ALREADY_RUNNING/)
 release();assert.equal(fs.existsSync(file),false)
})

test('original card mode permits only its official App windows; other browsers retain isolation',()=>{
 const {allowAppWindows,shouldStop}=require('./desktop-policy.cjs')
 assert.equal(allowAppWindows(['windows-rewards/cli.cjs','run']),true)
 assert.equal(allowAppWindows(['windows-rewards-hidden-target/cli.cjs','run']),false)
 const sample={visibleOwned:1,foregroundOwned:true,foregroundOwnedPid:3,windows:[{pid:3,visible:true}],processes:[{id:2,parent:1,name:'microsoft-rewards-desktop.exe'},{id:3,parent:2,name:'msedgewebview2.exe'}]}
 assert.equal(shouldStop(sample,true),false)
 assert.equal(shouldStop(sample,false),true)
 assert.equal(shouldStop({...sample,processes:[{id:3,parent:1,name:'chrome.exe'}]},true),true)
 assert.equal(shouldStop({...sample,windows:[]},true),true)
 assert.equal(shouldStop({...sample,foregroundOwnedPid:99},true),true)
})

test('piped upstream Chalk retains terminal colors while persisted logs remain plain',()=>{
 const {colorEnvironment}=require('./terminal.cjs')
 const {spawnSync}=require('node:child_process')
 for(const enabled of [true,false]){
  const env={...process.env}; delete env.FORCE_COLOR; delete env.NO_COLOR; delete env.REWARDS_COLOR
  const child=spawnSync(process.execPath,['--input-type=module','-e',"import chalk from 'chalk'; process.stdout.write(chalk.green('completed'))"],{cwd:path.join(__dirname,'..'),env:colorEnvironment(env,enabled),encoding:'utf8'})
  assert.equal(child.status,0,child.stderr)
  assert.equal(child.stdout.includes('\x1b['),enabled)
  assert.equal(redact(child.stdout),'completed')
 }
 assert.equal(colorEnvironment({NO_COLOR:''},true).FORCE_COLOR,'0')
 assert.equal(colorEnvironment({FORCE_COLOR:'0'},true).REWARDS_COLOR,'0')
 assert.equal(colorEnvironment({FORCE_COLOR:'3'},false).FORCE_COLOR,'3')
 assert.equal(colorEnvironment({REWARDS_COLOR:'1'},false).FORCE_COLOR,'1')
})

test('desktop stop is reported after the final progress refresh and never reported as success',async()=>{
 const {execute}=require('./run-complete.cjs'), events=[]
 const code=await execute(['--windows-only'],async args=>{events.push(args[1]);return args[1]==='run'?125:0},text=>events.push(redact(text)))
 assert.equal(code,125)
 assert.ok(events.indexOf('refresh')<events.findIndex(x=>x.startsWith('本轮已中止：桌面隔离')))
 assert.match(events.at(-1),/不自动重跑/)
})
test('red missing App is always shown; before 16 it does not trigger a futile restart',()=>{
 assert.match(summary(data({},[]),{color:true}),/\x1b\[91mWindows Rewards App 任务：未查询到（每日 16:00 更新）\x1b\[0m/)
 assert.deepEqual(state(data({},[]),new Date('2026-09-07T15:59:00')).reasons,[])
 assert.equal(state(data({},[]),new Date('2026-09-07T16:00:00')).reasons.length,1)
})
test('retries follow incomplete tasks, not unknown data, partial streak days or white puzzle info',()=>{
 assert.equal(state(data({search:{current:30,max:60}}),new Date('2026-09-07T12:00:00')).reasons.length,1)
 assert.equal(state(data({search:{current:30,max:60}}),new Date('2026-09-07T12:00:00'),true).reasons.length,0)
 assert.equal(state(data(),new Date('2026-09-07T17:00:00')).reasons.length,0)
 const a=data();a.accounts[0].sources.flyout={puzzle:{current:3,max:12},streaks:[{current:2,max:7,complete:true}]}
 assert.equal(state(a,new Date('2026-09-07T17:00:00')).reasons.length,0)
 a.accounts[0].sources.flyout.streaks[0].complete=false
 assert.equal(state(a,new Date('2026-09-07T17:00:00')).reasons.length,1)
})
test('logs keep newest ten owned files, preserve unrelated files and strip credentials',t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'rewards-log-test-'))
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
 fs.writeFileSync(path.join(dir,'other.log'),'keep')
 for(let i=0;i<12;i++)createLog(dir).write('test')
 assert.equal(fs.readdirSync(dir).filter(n=>n.startsWith('run-')).length,10)
 assert.equal(fs.readFileSync(path.join(dir,'other.log'),'utf8'),'keep')
 const clean=redact('alpha@example.com https://example.com/api?token=SECRET Authorization: Bearer PRIVATE')
 assert.ok(!clean.includes('SECRET')&&!clean.includes('PRIVATE')&&!clean.includes('alpha@'))
})
test('background guard rejects explicit visible launch before starting a browser',async()=>{
 require('./background-guard.cjs')
 const {chromium}=require('patchright')
 await assert.rejects(chromium.launch({headless:false}),/VISIBLE_BROWSER_BLOCKED/)
 await assert.rejects(chromium.launchPersistentContext('unused',{headless:false}),/VISIBLE_BROWSER_BLOCKED/)
})
test('HTTP diagnostic wrapper preserves successes and errors exactly',async()=>{
 const {instrumentHttp}=require('./diagnostics.cjs'),result={status:200,data:{dashboard:{}}},failure=Error('test')
 const http={async request(){return result}}
 instrumentHttp(http);assert.equal(await http.request({url:'https://example.com/getuserinfo'}),result)
 const bad={async request(){throw failure}}
 instrumentHttp(bad);await assert.rejects(bad.request({url:'https://example.com/api'}),e=>e===failure)
})

test('retry decision caps attempts and stops on desktop interference, timeout, cancellation, date rollover and no progress',()=>{
 const {decision}=require('./auto-retry.cjs')
 const base={round:1,code:0,aborted:false,sameDay:true,next:{reasons:['unfinished'],fingerprint:'a'},previous:null}
 assert.equal(decision(base),'retry')
 assert.equal(decision({...base,round:3}),'limit')
 assert.equal(decision({...base,previous:'a'}),'no-progress')
 for(const code of [124,125,130])assert.equal(decision({...base,code}),'stopped')
 assert.equal(decision({...base,aborted:true}),'stopped')
 assert.equal(decision({...base,sameDay:false}),'stopped')
 assert.equal(decision({...base,next:{reasons:[],fingerprint:'b'}}),'complete')
})

test('state reports which stage bucket still has work, query failures excluded',t=>{
 const {rerunScope}=require('./auto-retry.cjs'),{plan}=require('./run-complete.cjs')
 const t0=new Date('2026-09-07T17:00:00')
 assert.deepEqual(state(data(),t0).channels,{web:false,windows:false})
 assert.deepEqual(state(data({search:{current:30,max:60}}),t0).channels,{web:true,windows:false})
 assert.deepEqual(state(data({},[{...pc,complete:false,current:5}]),t0).channels,{web:false,windows:true})
 assert.deepEqual(state(data({},[]),new Date('2026-09-07T15:59:00')).channels,{web:false,windows:false})
 assert.deepEqual(state(data({},[]),t0).channels,{web:false,windows:true})
 const unreadable=state({date:'2026-09-07',accounts:[{id:'test',label:'test',sources:{}}]},t0)
 assert.deepEqual(unreadable.channels,{web:false,windows:false})
 assert.equal(unreadable.blocked.length,1)
 assert.deepEqual(rerunScope(['--hidden-target','--account=2'],{channels:{web:false,windows:true}}),['--hidden-target','--account=2','--windows-only'])
 assert.deepEqual(rerunScope([],{channels:{web:true,windows:false}}),['--web-only'])
 assert.deepEqual(rerunScope([],{channels:{web:true,windows:true}}),[])
 assert.deepEqual(rerunScope(['--windows-only'],{channels:{web:true,windows:true}}),['--windows-only'])
 assert.deepEqual(rerunScope(['--web-only'],{channels:{web:false,windows:true}}),['--windows-only'])
 assert.deepEqual(rerunScope(['--web-only'],{channels:{web:false,windows:false}}),[])
 assert.deepEqual(plan(['--web-only']),[{label:'原项目网页及移动端任务',args:['cli.cjs','run-collect']}])
 assert.deepEqual(plan(['--windows-only']),[{label:'PC 专属任务',args:['windows-rewards/cli.cjs','run','--limit=5']}])
 assert.throws(()=>plan(['--windows-only','--web-only']),/INVALID_ARGUMENT/)
 assert.throws(()=>plan(['--bogus']),/INVALID_ARGUMENT/)
})

test('logon schedule is once per local date after 16:00 and never runs earlier',()=>{
 const {eligibility}=require('./scheduled-run.cjs')
 assert.equal(eligibility(new Date('2026-09-07T15:59:59'),null),'BEFORE_16')
 assert.equal(eligibility(new Date('2026-09-07T16:00:00'),null),'RUN')
 assert.equal(eligibility(new Date('2026-09-07T20:00:00'),{date:'2026-09-07',status:'started'}),'ALREADY_STARTED_TODAY')
 assert.equal(eligibility(new Date('2026-09-08T16:00:00'),{date:'2026-09-07'}),'RUN')
})
test('terminal log hyperlinks encode paths and do not leak control codes into persisted logs',()=>{
 const {link,redact}=require('./run-log.cjs')
 const target=path.resolve('folder with spaces','日志.log')
 const linked=link(target,'打开日志',true)
 assert.ok(linked.startsWith('\x1b]8;;file:'))
 assert.ok(linked.includes('%20'))
 assert.equal(redact(linked),'打开日志')
 assert.equal(link(target,target,false),target)
})

test('weekly quest children drive windows rerun by app-side unlock state, not web-rendered locks',()=>{
 const {rerunScope}=require('./auto-retry.cjs')
 const t0=new Date('2026-09-27T18:40:00')
 const child=(n,extra={})=>({id:`WW_pcchild${n}_urlreward_Sunday_RewardsApp_weekly_Exclusive_Septw4_2026_punchcard`,title:`quest${n}`,href:'https://www.bing.com/search?q=test',complete:false,locked:true,...extra})
 // web 渲染全部锁定：不算未完成，也不触发重跑
 const webView=state(data({},[child(1),child(2)]),t0)
 assert.deepEqual(webView.channels,{web:false,windows:false})
 assert.equal(webView.reasons.length,0)
 // 应用侧读取：今日解锁项未完成 → windows 通道需要重跑
 const appPending=state(data({},[child(1,{locked:false}),child(2)]),t0)
 assert.equal(appPending.channels.windows,true)
 assert.ok(appPending.reasons.includes('任务积分未满'))
 assert.deepEqual(rerunScope([],appPending),['--windows-only'])
 // 解锁项完成、其余锁定 → 当日完成
 const appDone=state(data({},[child(1,{locked:false,complete:true}),child(2)]),t0)
 assert.deepEqual(appDone.channels,{web:false,windows:false})
 assert.equal(appDone.reasons.length,0)
})

test('directed rerun flags build the expected stage plans and scope labels',()=>{
 const {plan,scopeLabel}=require('./run-complete.cjs')
 const labels=args=>plan(args).map(step=>step.label)
 assert.deepEqual(labels(['--windows-only']),['PC 专属任务'])
 assert.deepEqual(labels(['--web-only']),['原项目网页及移动端任务'])
 assert.deepEqual(labels([]),['原项目网页及移动端任务','PC 专属任务'])
 assert.throws(()=>plan(['--windows-only','--web-only']),/INVALID_ARGUMENT/)
 assert.throws(()=>plan(['--bogus']),/INVALID_ARGUMENT/)
 assert.equal(scopeLabel(['--windows-only']),'windows')
 assert.equal(scopeLabel(['--web-only']),'web')
 assert.equal(scopeLabel([]),'full')
})
