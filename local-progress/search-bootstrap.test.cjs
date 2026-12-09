'use strict'
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),m=require('./model.cjs'),w=require('./retry-work.cjs')
test('search-only bootstrap accepts current official schema but rejects missing identity-bearing page data',async t=>{
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'search-bootstrap-'));t.after(()=>fs.rmSync(directory,{recursive:true,force:true}))
 const email='test@example.test',id=m.idFor(email),date=m.day();let calls=0
 const bot={config:{workers:{}},reactSnapshot:{offers:[{}],account:{availablePoints:100}},browser:{func:{async bootstrap(){throw Error('no section#dailyset')},async getDashboardData(){if(++calls===1)throw Error('Flyout response is missing Rewards account data');return {dashboard:{userStatus:{counters:{pcSearch:[{pointProgress:24,pointProgressMax:60}]}}}}}}}}
 const tracker=w.install(bot,{email},{directory,plan:{date,accounts:{[id]:{tasks:['desktopSearch']}}}})
 await bot.browser.func.bootstrap({url:()=> 'https://rewards.bing.com/earn'});assert.equal(calls,2)
 bot.reactSnapshot.account.availablePoints=null
 await assert.rejects(bot.browser.func.bootstrap({url:()=> 'https://rewards.bing.com/earn'}),/no section/)
 bot.reactSnapshot.account.availablePoints=100
 await assert.rejects(bot.browser.func.bootstrap({url:()=> 'https://example.test/earn'}),/no section/)
 tracker.cleanup()
})
