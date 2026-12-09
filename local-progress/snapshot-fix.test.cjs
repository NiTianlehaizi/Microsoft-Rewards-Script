'use strict'
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path')
const m=require('./model.cjs'),w=require('./retry-work.cjs'),d=require('./windows-rewards/driver.cjs'),{AppReader,verifyWithRecovery}=require('./windows-rewards/app-reader.cjs')
const date=m.day(),email='fixture@example.test',id=m.idFor(email),stamp=date.replaceAll('-','')
const push=x=>'<script>self.__next_f.push([1,'+JSON.stringify('7:'+JSON.stringify(x))+'])</script>'
const daily=n=>'Gamification_DailySet_ZHCN_'+stamp+'_Child'+n
const raw=(id,done=true)=>({offerId:id,title:id,points:10,isCompleted:done,isLocked:false})
function data(earn){return {date,accounts:[{id,label:'fixture',sources:{earn:{observedAt:'2026-11-10T13:00:00Z',...earn},app:{observedAt:'2026-11-10T12:00:00Z',activities:[{id:daily(1),kind:'urlreward',title:'old',complete:false,current:0,max:10}]}}}]}}
function temp(t){const dir=fs.mkdtempSync(path.join(os.tmpdir(),'rewards-snapshot-fix-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));return dir}
test('current earn daily and more supersede old App tasks by ID and exclude other dates',async t=>{
 const html=push({daily:[raw(daily(1)),raw(daily(2)),raw(daily(3)),raw('Gamification_DailySet_ZHCN_19990101_Child1')],activityCards:[raw('ZHstar_Rewards_DailyGlobalOffer_Evergreen_Tuesday')]})
 const normalized=m.normalizeEarn(html,date),progress=data(normalized),view=m.compactView(progress.accounts[0],date)
 assert.equal(view.daily.count.current,3);assert.equal(view.daily.source,'earn');assert.equal(view.more.count.current,1)
 assert.equal(w.evaluate(progress).executable,false)
 const dir=temp(t),result=await require('./collector.cjs').collectAccount({email},{directory:dir,sources:['earn'],fetcher:async()=>new Response(html)})
 assert.equal(result[0].ok,true);assert.equal(m.readObservation(email,'earn',dir).daily.length,3)
})
test('conflicting or missing current daily states stay unknown and cannot select an old retry',()=>{
 for(const normalized of [m.normalizeEarn(push({daily:[raw(daily(1)),raw(daily(1),false)],activityCards:[raw('other')]}),date),
    {...m.normalizeEarn(push({activityCards:[raw('other')]}),date)}]){
  const progress=data(normalized);progress.accounts[0].execution={tasks:{daily:{status:'pending',itemIds:[daily(1)]}}}
  const result=w.evaluate(progress);assert.equal(result.executable,false);assert.match(result.unknown.join(''),/每日任务/)
  if(!normalized.daily.length){delete progress.accounts[0].sources.app;const missing=w.evaluate(progress);assert.equal(missing.executable,false);assert.match(missing.unknown.join(''),/每日任务/)}
 }
})
test('retry execution precheck skips confirmed completed IDs and treats missing IDs as unknown',async t=>{
 for(const missing of [false,true]){
  let calls=0
  const bot={config:{workers:{doDailySet:true}},activities:{async doDailySet(){calls++}}}
  const tracking=w.install(bot,{email},{directory:temp(t),plan:{date,accounts:{[id]:{tasks:['daily'],itemIds:{daily:['wanted']}}}}})
  const args={dashboard:{dailySetPromotions:{today:missing?[]:[{offerId:'wanted',complete:true}]}}}
  if(missing)await assert.rejects(bot.activities.doDailySet(args),/RETRY_ITEMS_UNVERIFIED/)
  else await bot.activities.doDailySet(args)
  assert.equal(calls,0);assert.equal(tracking.record().tasks.daily.status,missing?'unknown':'verified');tracking.cleanup()
 }
})
test('newer incomplete results conflicting with older official completion block replay',()=>{
 const progress=data({daily:[{id:daily(1),complete:false,current:0,max:10}]})
 progress.accounts[0].sources.app.activities[0].complete=true
 const result=w.evaluate(progress)
 assert.equal(result.executable,false);assert.match(result.unknown.join(''),/每日任务/)
 assert.equal(m.compactView(progress.accounts[0],date).daily.items[0].readError,'OFFICIAL_SOURCE_CONFLICT')
})
async function browser(t){const b=await require('patchright').chromium.launch({headless:true});t.after(()=>b.close());return b}
test('hidden profile duplicates are ignored; visible duplicates and delayed missing email are recoverable',async t=>{
 const b=await browser(t),page=await b.newPage()
 await page.route('https://rewards.bing.com/**',route=>route.fulfill({contentType:'text/html',body:'<meta charset="utf-8">'}))
 await page.goto('https://rewards.bing.com/earn')
 await page.setContent('<button hidden aria-label="查看个人资料">hidden</button><button aria-label="Example User。100分。查看个人资料" onclick="document.querySelector(\'dialog\').showModal()">open</button><dialog>fixture@example.test</dialog>')
 await d.verifyAccount(page,email,{timeout:700})
 await page.setContent('<button aria-label="查看个人资料">a</button><button aria-label="查看个人资料">b</button>')
 await assert.rejects(d.verifyAccount(page,email,{timeout:450}),/ACCOUNT_PROFILE_AMBIGUOUS/)
 for(const error of ['ACCOUNT_PROFILE_AMBIGUOUS','ACCOUNT_EMAIL_NOT_READY']){
  let attempts=0,recoveries=0
  await assert.rejects(verifyWithRecovery({verify:async()=>{attempts++;throw Error(error)},recover:async()=>recoveries++}),new RegExp(error))
  assert.equal(attempts,3);assert.equal(recoveries,2)
 }
 await page.setContent('<button aria-label="查看个人资料" onclick="document.querySelector(\'dialog\').showModal()">open</button><dialog>loading</dialog>')
 await assert.rejects(d.verifyAccount(page,email,{timeout:450}),/ACCOUNT_EMAIL_NOT_READY/)
})
test('same-title quest rows bind by their full official links and cannot share the first counter',async t=>{
 const b=await browser(t),page=await b.newPage(),base='https://rewards.bing.com/earn',quest=base+'/quest/sea'
 for(const ambiguous of [false,true]){
  const links=['https://www.bing.com/search?form=desktop','https://www.bing.com/search?form='+(ambiguous?'desktop':'mobile')]
  const children=links.map((href,i)=>({offerId:'child'+i,ariaLabel:'奖励, 搜索以完成',href,isCompleted:false,isLocked:false}))
  await page.route('https://rewards.bing.com/**',route=>route.fulfill({contentType:'text/html',body:'<meta charset="utf-8">'+(route.request().url()===base?'<h1>任务</h1><a href="'+quest+'"><h2>海盗</h2>0/2 个任务</a>':
   '<h1>海盗</h1><p>0/2 个任务</p>'+children.map((p,i)=>'<section><h3>搜索以完成</h3><p>在'+(i?'移动设备':'桌面端')+'使用必应搜索（0/'+(i?7:5)+'天完成），必须等待24小时或更长时间。</p><a href="'+p.href+'">开始搜索</a></section>').join('')+push({children}))}))
  await page.goto(base);const reader=new AppReader({getPage:()=>page,entry:base})
  await reader.catalog();const errors=await reader.readAll()
  if(ambiguous){assert.equal(errors[0].message,'APP_CHILD_ID_AMBIGUOUS');assert.equal(reader.known.quests[0].readStatus,'failed')}
  else {assert.equal(errors.length,0);assert.deepEqual(reader.known.more.map(p=>[p.title,p.dayProgress.max,p.intervalHours]),[['桌面端搜索',5,24],['移动端搜索',7,24]])}
  await page.unroute('https://rewards.bing.com/**')
 }
})
test('failed App detail reads display last observation rather than an immediately actionable item',()=>{
 const snapshot=data({quests:[{id:'q',source:'app',readStatus:'failed',progress:{current:3,max:8}}],more:[{id:'p',questId:'q',title:'纯素炒河粉',complete:false,locked:false,href:'https://www.bing.com/search'}]})
 assert.match(m.summary(snapshot),/纯素炒河粉：上次未完成，本次待核验/);assert.doesNotMatch(m.summary(snapshot),/纯素炒河粉：今日可做/)
})
