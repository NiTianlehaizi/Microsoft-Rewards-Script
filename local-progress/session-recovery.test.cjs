'use strict'
const test=require('node:test'),assert=require('node:assert/strict'),r=require('./session-recovery.cjs'),m=require('./model.cjs'),w=require('./retry-work.cjs')
function fixture(mode='fallback'){
 let phase=mode==='current'?'valid':'expired',passwords=0,saved=0,bingRedirects=0,clears=0
 const ctx={async storageState(){return {cookies:[{name:'initial'}]}},async addCookies(c){phase=c[0]?.name==='desktop'?'valid':'expired'},async clearCookies(){clears++}}
 const page={context:()=>ctx,async goto(){if(mode==='proxy')throw Error('net::ERR_PROXY_CONNECTION_FAILED')}}
 const bot={isMobile:mode!=='desktop',config:{},reactSnapshot:{offers:[{}]},browser:{func:{async bootstrap(){throw Error('no section#dailyset')}}},login:{
  async login(p,a){passwords++;phase='valid';await bot.login.finalizeLogin(p,a)},async finalizeLogin(p,a){await bot.login.verifyBingSession(p,a);await bot.browser.func.bootstrap(p);saved++},async verifyBingSession(){bingRedirects++}}}
 const restore=r.install(bot,{email:'fixture@example.test'},{desktop:()=>mode==='password'?null:{cookies:[{name:'desktop',expires:-1}]},
  verify:async()=>{if(mode==='mismatch')throw Error('ACCOUNT_MISMATCH');if(phase!=='valid')throw Error('APP_SIGNED_OUT')},flyout:async()=>({balance:100})})
 return {bot,page,restore,state:()=>({passwords,saved,bingRedirects,clears})}
}
test('valid existing sessions avoid password submission and forced Bing reauthentication',async()=>{const f=fixture('current');try{await f.bot.login.login(f.page,{email:'fixture@example.test'});assert.deepEqual(f.state(),{passwords:0,saved:1,bingRedirects:0,clears:0})}finally{f.restore()}})
test('expired mobile cookies can recover from same-account saved desktop cookies',async()=>{const f=fixture();try{await f.bot.login.login(f.page,{email:'fixture@example.test'});assert.equal(f.state().passwords,0);assert.equal(f.state().saved,1)}finally{f.restore()}})
test('expired desktop cookies recover from the same-account mobile session without password replay',async()=>{const f=fixture('desktop');try{await f.bot.login.login(f.page,{email:'fixture@example.test'});assert.equal(f.state().passwords,0);assert.equal(f.state().saved,1);assert.equal(f.state().bingRedirects,0)}finally{f.restore()}})
test('when all saved sessions expire the original account/password login remains available',async()=>{const f=fixture('password');try{await f.bot.login.login(f.page,{email:'fixture@example.test'});assert.equal(f.state().passwords,1);assert.equal(f.state().saved,1);assert.equal(f.state().bingRedirects,0)}finally{f.restore()}})
test('identity mismatch and proxy failure cannot cause password replay or save an unverified session',async()=>{for(const mode of ['mismatch','proxy']){const f=fixture(mode);try{await assert.rejects(f.bot.login.login(f.page,{email:'fixture@example.test'}),new RegExp(mode==='mismatch'?'ACCOUNT_MISMATCH':'NETWORK_UNAVAILABLE'));assert.equal(f.state().passwords,0);assert.equal(f.state().saved,0)}finally{f.restore()}}})
test('local proxy connection refusal is classified separately from an identity failure',()=>{assert.equal(r.isProxyFailure(Error('ConnectError 127.0.0.1:7890 10061 ConnectionRefused')),true);assert.equal(r.isProxyFailure(Error('ACCOUNT_MISMATCH')),false)})
test('a complete official catalog with only zero-point promotions is not an unknown task list',()=>{
 const date=m.day(),stamp=date.replaceAll('-',''),push=x=>'<script>self.__next_f.push([1,'+JSON.stringify('4:'+JSON.stringify(x))+'])</script>'
 const parsed=m.normalizeEarn(push({activityCards:[{offerId:'banner',points:0,isCompleted:false}],daily:[{offerId:'Gamification_DailySet_ZHCN_'+stamp+'_Child1',title:'daily',points:10,isCompleted:true}]}),date)
 const value={date,accounts:[{id:'fixture',sources:{earn:{...parsed,observedAt:new Date().toISOString()}}}]}
 assert.equal(m.compactView(value.accounts[0],date).more.emptyConfirmed,true)
 assert.equal(w.evidence(value.accounts[0],date).more.status,'verified')
 assert.match(m.summary(value),/更多活动：今日无可执行项/)
})
