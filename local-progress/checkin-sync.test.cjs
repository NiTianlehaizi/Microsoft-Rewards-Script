'use strict'
const test=require('node:test'),assert=require('node:assert/strict'),m=require('./model.cjs'),work=require('./retry-work.cjs')
function snapshot(){const date=m.day(),observedAt=new Date().toISOString();return {date,accounts:[{id:'abcdef12345678901234',sources:{
 appAndroid:{observedAt,checkIn:{status:'complete',updatedAt:observedAt,evidenceScope:'app-checkin-only'}},
 flyout:{observedAt,streaks:[{id:'sapphire',title:'必应应用签到',current:1,max:7,complete:false}]},
 earn:{catalog:{readStatus:'fresh'},quests:[]}
}}]}}
test('same-day App confirmation resolves stale flyout without inventing streak days',()=>{
 const data=snapshot(),v=m.compactView(data.accounts[0],data.date)
 assert.equal(v.streaks[0].complete,true);assert.equal(v.streaks[0].current,1)
 assert.equal(work.evidence(data.accounts[0],data.date).checkin.status,'verified')
 assert.match(m.summary(data),/签到接口已确认；面板天数待同步/)
 assert.equal(work.evaluate(data).accounts[data.accounts[0].id].tasks.includes('checkin'),false)
})
test('yesterday confirmations and today unknown do not override incomplete flyout',()=>{
 const data=snapshot(),a=data.accounts[0]
 a.sources.appAndroid.checkIn.updatedAt='2026-01-01T00:00:00Z'
 assert.equal(m.compactView(a,data.date).streaks[0].complete,false)
 a.sources.appAndroid.checkIn={status:'unknown',updatedAt:new Date().toISOString()}
 assert.equal(m.compactView(a,data.date).streaks[0].complete,false)
})
test('daily-set timestamp cannot serve as App checkin evidence',()=>{
 const value=m.normalizeApp({response:{promotions:[{name:'Gamification_Streak_Counter_Promotion',attributes:{last_updated:new Date().toISOString()}}]}})
 assert.equal(value.checkIn.status,'unknown')
})
test('dedicated checkin record can confirm today while old hidden checkin cannot',()=>{
 const promotion={name:'Gamification_Sapphire_DailyCheckIn_Promotion',attributes:{offerid:'Gamification_Sapphire_DailyCheckIn',complete:'True',last_updated:new Date().toISOString(),hidden:'True'}}
 assert.equal(m.normalizeApp({response:{promotions:[promotion]}}).checkIn.status,'complete')
 promotion.attributes.complete='False';promotion.attributes.last_updated='2026-08-23T05:03:48Z'
 assert.equal(m.normalizeApp({response:{promotions:[promotion,{name:'Gamification_Streak_Counter_Promotion',attributes:{last_updated:new Date().toISOString()}}]}}).checkIn.status,'unknown')
})
test('no-progress with confirmed pending Rewards task cannot exit zero',async()=>{
 const data=snapshot(),lines=[];delete data.accounts[0].sources.appAndroid
 data.accounts[0].execution={tasks:{checkin:{status:'pending'}}}
 const code=await require('./run-complete.cjs').main(['--web-only'],{
 release:()=>{},readProgress:()=>data,reconcileWork:()=>work.evaluate(data),pause:async()=>{},
 journal:{file:'fixture.log',write:l=>lines.push(l)},monitoredRun:async()=>0})
 assert.equal(code,1);assert.ok(lines.some(l=>l.includes('连续两轮没有进展')))
})
