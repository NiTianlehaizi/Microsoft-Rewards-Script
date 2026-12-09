'use strict'
// Authenticated GET-only recovery. Never starts Main or any reward worker.
const path=require('node:path'),fs=require('node:fs'),m=require('./model.cjs')
async function main(){
 const root=m.ROOT
 if(!/if\s*\(require\.main\s*===\s*module\)/.test(fs.readFileSync(path.join(root,'dist/index.js'),'utf8')))throw Error('UPSTREAM_ENTRY_GUARD_UNAVAILABLE')
 const {MicrosoftRewardsBot}=require('../dist/index.js'),{loadAccounts}=require('../dist/util/Load.js'),{resolveAccountLocale}=require('../dist/util/Locale.js'),Http=require('../dist/util/Http.js').default
 const account=loadAccounts()[0];if(!account)throw Error('NO_SAVED_ACCOUNT')
 const bot=new MicrosoftRewardsBot();Object.defineProperty(bot,'isMobile',{value:true})
 bot.accountLocale=resolveAccountLocale(account);bot.userData.geoLocale=bot.accountLocale.country||'CN';bot.userData.langCode=bot.accountLocale.language
 bot.http=new Http(account.proxy,{'Accept-Language':bot.accountLocale.acceptLanguage})
 const restore=require('./session-recovery.cjs').install(bot,account)
 const session=await bot.browserFactory.createBrowser(account)
 try{
  const page=await session.context.newPage();bot.mainMobilePage=page;bot.fingerprintMobile=session.fingerprint
  await bot.login.login(page,account)
  bot.cookies.mobile=await session.context.cookies()
  const token=await bot.login.getAppAccessToken(page,account.email)
  if(!token)throw Error('APP_TOKEN_UNAVAILABLE')
  const results=await require('./collector.cjs').collectAccount({email:account.email,cookies:bot.cookies.mobile,token,country:bot.userData.geoLocale,acceptLanguage:bot.accountLocale.acceptLanguage},{sources:['app','appAndroid','flyout','earn']})
  for(const result of results)console.log('只读核验 '+result.source+'：'+(result.ok?'已更新':result.code))
  if(!results.some(r=>r.ok&&['app','appAndroid'].includes(r.source)))throw Error('APP_READING_STATE_UNVERIFIED')
  require('./retry-work.cjs').reconcile(m.readProgress())
  console.log('AUTH_REFRESH_OK：仅恢复登录、获取官方令牌和读取进度，任务点击/奖励提交=0。')
 }finally{restore();await session.context.browser()?.close()}
}
if(require.main===module)main().catch(e=>{console.error(require('./run-log.cjs').redact(e.message));process.exitCode=1})
module.exports={main}
