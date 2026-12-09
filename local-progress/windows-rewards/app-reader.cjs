'use strict'
const m = require('../model.cjs')
const driver = require('./driver.cjs')
const { pause } = require('./lifecycle.cjs')

const codeOf = error => error?.name === 'TimeoutError' || /timeout|timed out/i.test(error?.message || '')
    ? 'TIMEOUT' : /^[A-Z_]+$/.test(error?.message || '') ? error.message : 'APP_READ_FAILED'
const retryable = code => !/^(ACCOUNT_MISMATCH|APP_SIGNED_OUT|ACCOUNT_ID_UNAVAILABLE|AUTO_LOGIN_.*|NO_SAVED_CREDENTIALS|SESSION_SELECTION_REQUIRED|LOGIN_REQUIRED|BACKGROUND_.*|APP_PUBLISHER_MISMATCH|APP_NOT_INSTALLED|EXISTING_WEBVIEW_ENV|WINDOWS_REQUIRED|CANCELLED|DATE_CHANGED)$/.test(code)
const critical = error => /^(ACCOUNT_|APP_SIGNED_OUT|AUTO_LOGIN_|NO_SAVED_CREDENTIALS|CANCELLED|DATE_CHANGED)/.test(error?.message || '')

function idFromUrl(url) {
    if (!driver.trustedPage(url)) return null
    return new URL(url).pathname.match(/^\/earn\/quest\/([A-Za-z0-9_-]+)\/?$/)?.[1] || null
}

function catalogFromCards(elements, parents = []) {
    const cards = [], unresolved = [], seen = new Set()
    for (const element of elements) {
        let id = idFromUrl(element.destination)
        const matches = m.appQuestCardInfo([element], parents)
        if (!id && matches.length === 1) id = matches[0].id
        const info = id ? m.appQuestCardInfo([element], [{ id }])[0] : null
        const title = info?.title || matches[0]?.title || String(element.titles?.[0] || '未识别卡片')
            .split(/\r?\n/).find(t => t.trim() && !/到期日期|expires?/i.test(t))?.trim() || '未识别卡片'
        if (!id) { unresolved.push({ title, errorCode: 'APP_CARD_ID_UNAVAILABLE' }); continue }
        if (seen.has(id)) continue
        seen.add(id)
        cards.push({ id, title, titleSource: 'app', kind: m.questKind(id), source: 'app',
            url: element.destination || `https://rewards.bing.com/earn/quest/${id}`,
            progress: info?.progress ?? null })
    }
    return { cards, unresolved }
}

function cardObservation(base, card, children, progress, title, at = new Date().toISOString()) {
    const previous = (base.quests || []).find(q => q.id === card.id)
    const prior = previous?.progressBaseline
    const validBaseline = prior && Number.isInteger(prior.current) && Number.isInteger(prior.max) &&
        prior.current >= 0 && prior.max === progress.max && prior.current <= prior.max
    const meta = { id: card.id, title: title || card.title || previous?.title || card.id, titleSource: 'app',
        kind: m.questKind(card.id), source: 'app', children: children.length, progress,
        progressSource: 'app', progressBaseline: validBaseline ? prior : { ...progress, observedAt: at },
        readStatus: 'fresh', readError: null, observedAt: at, lastAttemptAt: at }
    const owned = p => m.isQuestChild(p) && (p.questId || m.questIdForChild(p.id, base.quests)) === card.id
    const quests = (base.quests || []).map(q => q.id === card.id ? meta : q)
    if (!quests.some(q => q.id === card.id)) quests.push(meta)
    // Keep the legacy quest block synchronized: otherwise completed children can be resurrected.
    const value = { ...base, quests, more: [...(base.more || []).filter(p => !owned(p)), ...children], questSource: 'app' }
    const weekly = quests.find(q => q.kind === 'weekly')
    if (weekly) value.quest = { id: weekly.id, title: weekly.title, progress: weekly.progress,
        children: value.more.filter(p => p.questId === weekly.id) }
    else delete value.quest
    return value
}

function cardFailure(base, card, error, at = new Date().toISOString()) {
    const prior = (base.quests || []).find(q => q.id === card.id) || card
    const meta = { ...prior, readStatus: 'failed', readError: codeOf(error), lastAttemptAt: at,
        progressSource: prior.progress ? 'app-stale' : null }
    return { ...base, quests: [...(base.quests || []).filter(q => q.id !== card.id), meta] }
}

// The same owned App reader is used by run and probe. A failed detail read is never an empty
// successful read: only a loaded, correctly identified quest with official progress may replace data.
class AppReader {
    constructor({ getPage, entry, base = {}, save = () => {}, log = () => {}, now = m.day, date = m.day() }) {
        Object.assign(this, { getPage, entry, known: base, save, log, now, date })
        this.cards = []
    }
    check() { if (this.now() !== this.date) throw Error('DATE_CHANGED') }
    persist(value) { this.check(); this.known = value; this.save(value); return value }
    async catalog() {
        this.check()
        const page = this.getPage()
        if (page.url() !== this.entry) await page.goto(this.entry, { waitUntil: 'domcontentloaded', timeout: 15000 })
        let elements = [], parents = [], signature = '', stable = false, changedAt = Date.now(), missing = []
        for (let attempt = 0; attempt < 32; attempt++) {
            this.check()
            elements = await driver.questCards(page)
            parents = m.questAnchors(await page.content())
            const next = JSON.stringify([elements.map(e => [e.destination, e.titles]).sort(), parents.map(p => p.id).sort()])
            if (signature !== next) { signature = next; changedAt = Date.now() }
            const represented = new Set(m.appQuestCardInfo(elements, parents).map(q => q.id))
            for (const element of elements) { const id = idFromUrl(element.destination); if (id) represented.add(id) }
            missing = parents.filter(p => !represented.has(p.id))
            if (elements.length && !missing.length && Date.now() - changedAt >= 1000) { stable = true; break }
            await pause(250)
        }
        if (!stable) {
            for (const card of missing) this.log(`页面数据中存在但卡片尚未显示：${card.title || card.id}`)
            throw Error(missing.length ? 'APP_CATALOG_PARTIAL' : 'APP_CATALOG_EMPTY_OR_NOT_READY')
        }
        for (const element of elements) {
            if (idFromUrl(element.destination) || m.appQuestCardInfo([element], parents).length) continue
            try {
                const canonical = await driver.followQuestCard(page, element)
                if (canonical) element.destination = canonical
            } catch (error) { this.log(`任务卡导航读取未成功（${codeOf(error)}），保留为未识别卡片。`) }
            finally {
                if (page.url() !== this.entry) await page.goto(this.entry, { waitUntil: 'domcontentloaded', timeout: 15000 })
            }
        }
        const { cards, unresolved } = catalogFromCards(elements, parents)
        this.cards = cards
        const prior = new Map((this.known.quests || []).map(q => [q.id, q]))
        const ids = new Set(cards.map(q => q.id))
        let offers = []
        try { offers = m.normalizeEarn(await page.content(), this.date).more.filter(p => !m.isQuestChild(p)) } catch {}
        this.persist({ ...this.known,
            more: [...offers, ...(this.known.more || []).filter(p => m.isQuestChild(p) && ids.has(p.questId || m.questIdForChild(p.id, this.known.quests)))],
            quests: cards.map(q => ({ ...prior.get(q.id), ...q, progress: prior.get(q.id)?.progress ?? null,
                children: prior.get(q.id)?.children ?? null, readStatus: 'stale' })),
            questSource: 'app', quest: undefined,
            catalog: { readStatus: unresolved.length ? 'failed' : 'fresh', observedAt: new Date().toISOString(),
                cardIds: cards.map(q => q.id), unresolved, errorCode: unresolved.length ? 'APP_CARD_ID_UNAVAILABLE' : null } })
        this.log(`应用任务目录：${cards.length} 张已识别卡片，${unresolved.length} 张未识别卡片。`)
        for (const issue of unresolved) this.log(`  ${issue.title}：${issue.errorCode}`)
        return this.known
    }
    async readCard(card) {
        this.check()
        const page = this.getPage()
        try {
            const url = card.url || `https://rewards.bing.com/earn/quest/${card.id}`
            if (idFromUrl(url) !== card.id) throw Error('APP_QUEST_ID_MISMATCH')
            // A reload is necessary after the official event handler: the previous flight payload
            // can otherwise still contain the pre-click state despite an updated card counter.
            await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 15000 })
            await page.waitForFunction(() => /\d+\s*\/\s*\d+\s*(?:个?\s*任务|tasks?)/i.test(document.body.innerText), null, { timeout: 8000 })
            if (idFromUrl(page.url()) !== card.id) throw Error('APP_QUEST_ID_MISMATCH')
            const text = await page.locator('body').innerText()
            const progress = m.questProgressFromText(text)
            const title = (await page.locator('h1').allTextContents()).map(t => t.trim()).find(Boolean)
            if (!progress || !title) throw Error('APP_QUEST_SCHEMA_OR_LOGIN')
            const { children } = m.normalizeQuest(await page.content(), card.id)
            // Missing payloads must not masquerade as completion. Finished children may leave,
            // but the remaining incomplete children must still account for the official count.
            if (children.some(p => !p.title || typeof p.complete !== 'boolean' || typeof p.locked !== 'boolean')) throw Error('UNKNOWN_TASK_STATE')
            const incomplete = children.filter(p => p.complete === false).length
            if (incomplete < progress.max - progress.current) throw Error('APP_QUEST_CHILDREN_INCOMPLETE')
            if (incomplete > progress.max - progress.current) throw Error('APP_QUEST_STATE_INCONSISTENT')
            for (const child of children) {
                const descriptions = await page.getByText(child.title, { exact: true }).evaluateAll(nodes => nodes.map(el => {
                    let current = el
                    for (let i = 0; i < 5 && current; i++, current = current.parentElement)
                        if (current.querySelectorAll('a[href]').length === 1) return {text:current.innerText || '',ids:[current,...current.querySelectorAll('[id],[data-offerid],[data-offer-id]')].flatMap(e=>[e.id,e.getAttribute('data-offerid'),e.getAttribute('data-offer-id')]).filter(Boolean),href:current.querySelector('a[href]').href}
                    return null
                }))
                const rows=descriptions.filter(Boolean)
                let matches=rows.filter(r=>r.ids.includes(child.id))
                if(!matches.length)matches=rows.filter(r=>r.href===child.href)
                if(!matches.length && rows.length===1)matches=rows
                if(rows.length>1 && matches.length!==1)throw Error('APP_CHILD_ID_AMBIGUOUS')
                const parsed = matches.map(r=>require('../quest-policy.cjs').crossDayInstructions(r.text)).filter(Boolean)
                if (parsed.length) Object.assign(child, parsed[0])
                if(child.platform)child.title=(child.platform==='desktop'?'桌面端搜索':'移动端搜索')
            }
            this.persist(cardObservation(this.known, card, children, progress, title))
            this.log(`  ${title}：${progress.current}/${progress.max}，读取成功。`)
            return this.known
        } catch (error) {
            this.persist(cardFailure(this.known, card, error))
            this.log(`  ${card.title || card.id}：读取失败（${codeOf(error)}），保留原始观察时间。`)
            throw error
        }
    }
    async readAll() {
        const errors = []
        for (const card of this.cards) {
            try { await this.readCard(card) }
            catch (error) { if (critical(error)) throw error; errors.push(error) }
        }
        return errors
    }
}

async function verifyWithRecovery({ verify, recover, log = () => {} }) {
    const temporary = error => error?.name === 'TimeoutError' ||
        /^(ACCOUNT_PROFILE_NOT_READY|ACCOUNT_PROFILE_AMBIGUOUS|ACCOUNT_EMAIL_NOT_READY|ACCOUNT_PROFILE_CLICK_FAILED|ACCOUNT_DIALOG_OPEN_FAILED|ACCOUNT_DIALOG_CLOSE_FAILED)$/.test(error?.message || '')
    for (let attempt = 0; attempt < 3; attempt++) {
        try { await verify(); return }
        catch (error) {
            if (!temporary(error) || attempt === 2) throw error
            const mode = attempt === 0 ? 'refresh' : 'restart'
            log(`账户界面暂未就绪（${codeOf(error)}），${mode === 'refresh' ? '刷新' : '重启应用'}后重新核对。`)
            await recover(mode)
        }
    }
}

module.exports = { AppReader, catalogFromCards, cardObservation, cardFailure, idFromUrl, codeOf, retryable, critical, verifyWithRecovery }
