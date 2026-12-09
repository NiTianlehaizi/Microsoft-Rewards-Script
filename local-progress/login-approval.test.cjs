'use strict'
const test=require('node:test'),assert=require('node:assert/strict'),{chromium}=require('patchright')
const {PasswordlessLogin}=require('../dist/browser/auth/methods/PasswordlessLogin.js')
test('approval requires a visible signed-in control on a trusted page; empty pages and hidden nodes cannot approve',async t=>{
 const browser=await chromium.launch({headless:true});t.after(()=>browser.close());const page=await browser.newPage()
 await page.route('**/*',route=>route.fulfill({contentType:'text/html',body:'<html><body></body></html>'}))
 const logs=[],bot={utils:{wait:async()=>{}},logger:{info:(_p,_t,message)=>logs.push(message),debug(){},warn(){},error(){}}},current=new PasswordlessLogin(bot)
 await page.goto('https://login.live.com/');assert.equal(await current.getApprovalState(page),'PENDING')
 await page.setContent('<button data-testid="tile">Use password</button>');assert.equal(await current.getApprovalState(page),'RETURNED_TO_LOGIN')
 current.logApprovalNumber=async()=>{}
 await assert.rejects(current.handle(page),/AUTHENTICATION_UNVERIFIED_RETURNED_TO_LOGIN/)
 assert.ok(!logs.some(s=>/检测到批准|登录批准成功/.test(s)))
 await page.setContent('<span hidden data-testid="displaySign">12</span><span data-testid="displaySign">12</span>');assert.equal(await current.getApprovalState(page),'PENDING')
 await page.setContent('<span hidden data-testid="displaySign">12</span><button data-testid="signInTile">email</button>');assert.equal(await current.getApprovalState(page),'RETURNED_TO_LOGIN')
 await page.setContent('<span data-testid="kmsiVideo">Stay signed in?</span>');assert.equal(await current.handle(page),false)
 await page.goto('https://example.test/');await page.setContent('<button aria-label="User。123分。查看个人资料">User</button>');assert.equal(await current.getApprovalState(page),'PENDING')
 await page.goto('https://rewards.bing.com/earn');await page.setContent('<button hidden aria-label="查看个人资料">User</button>');assert.equal(await current.getApprovalState(page),'PENDING')
 await page.setContent('<button aria-label="User。123分。查看个人资料">User</button>');assert.equal(await current.getApprovalState(page),'APPROVED')
 await page.goto('https://www.bing.com/');await page.setContent('<span id="id_n">Sign in</span>');assert.equal(await current.getApprovalState(page),'PENDING')
})
test('password remains preferred; an available email fallback cannot silently choose Authenticator',async()=>{
 const logs=[],bot={utils:{wait:async()=>{}},logger:{info:(_p,_t,s)=>logs.push(s),debug(){},warn(){},error(){}}}
 const {Login}=require('../dist/browser/auth/Login.js'),login=new Login(bot)
 const methods=['PASSWORD','EMAIL','AUTHENTICATOR'].map(type=>({index:0,selector:type,label:type,signature:type}))
 login.getSignInMethodOptions=async()=>methods;login.classifySignInMethod=o=>o.signature
 login.checkSelector=async()=>false;login.waitForIdle=async()=>{};let clicked=[]
 login.clickSignInMethodOption=async(_p,o)=>{clicked.push(o.signature);return true}
 assert.equal(await login.handleState('SIGN_IN_METHOD_PICKER',{}, {password:'fixture'}),true)
 assert.deepEqual(clicked,['PASSWORD']);clicked=[]
 login.getSignInMethodOptions=async()=>methods.slice(1)
 await login.handleState('SIGN_IN_METHOD_PICKER',{}, {})
 assert.ok(!clicked.includes('AUTHENTICATOR'));assert.ok(!logs.some(s=>s==='选择Microsoft Authenticator登录'))
})
