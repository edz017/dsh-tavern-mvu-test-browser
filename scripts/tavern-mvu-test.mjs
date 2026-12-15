#!/usr/bin/env node
/**
 * 酒馆 MVU 卡自动测试器（C 方案：真浏览器 + 真页面 + 真结算）
 *
 * 为什么需要它：tavern_test_response 用 mode:'story' 建纯 API 会话，
 * 判定 hasTavernScriptRuntime 为真（卡里有 <initvar>）就返回 unsupported。
 * 而 MVU 的变量是页面里算的，没有页面就没有结算。这个脚本直接开真实浏览器页面，
 * 走完整游玩链路：开局 -> 发输入 -> 等正文 -> 等变量结算 -> 读变量差量。
 *
 * 用法：
 *   node tavern-mvu-test.mjs --list
 *   node tavern-mvu-test.mjs --card "示例卡" --input "第一轮" "第二轮"
 *   node tavern-mvu-test.mjs --card "示例卡" --steps steps.json --out result.json
 *
 * 清理（默认只读，必须显式加一次才真删）：
 *   node tavern-mvu-test.mjs --purge-tests --dry-run            看会删哪些（账本内的）
 *   node tavern-mvu-test.mjs --purge-tests                      只删账本登记过的
 *   node tavern-mvu-test.mjs --adopt-orphans id1,id2            把确认过的账本外会话收编进账本
 *   node tavern-mvu-test.mjs --purge-ids id1,id2                逐个点名删（不看账本）
 *
 * 删除规则只有一条：**账本里没有的 sessionId 永远不删**。
 * 看起来像测试残留但不在账本的，只会上报，等你点名。
 *
 * 退出码：0 全部轮次成功；1 有失败或报错。
 */
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import {
  selectDeletable,
  selectSuspects,
} from './lib/purge-policy.mjs'
const require_ = createRequire(import.meta.url)

const HOME = process.env.USERPROFILE || process.env.HOME || ''
const DSH_HOME = process.env.DSH_HOME || path.join(HOME, '.dsh')
const TAVERN_LOG = process.env.TAVERN_LOG || path.join(DSH_HOME, 'logs', 'tavern.log')
const DEFAULT_ORIGIN = process.env.TAVERN_ORIGIN || 'http://127.0.0.1:3082'

/**
 * 测试会话账本。
 *
 * 为什么需要它：清理判据原先只认真实输入文本里硬编码的几个"测试语"特征，
 * 一旦换了输入文案（任何人自定义 --input 都会），测试会话就再也删不掉，
 * 而 dry-run 会报"命中 0"，看起来像"没有残留"，其实是认不出来。
 *
 * 现在工具在建会话那一刻就把 sessionId 记进这个账本，清理时优先按 id 删；
 * 账本外的 id 一律不碰，所以不可能误删真实游玩记录。
 */
const LEDGER_PATH = path.join(DSH_HOME, 'tavern-mvu-test-sessions.json')

/** Playwright 解析：环境变量 → 常规安装 → 逐级向上 → 常见目录，任一命中即可。 */
function loadPlaywright() {
  const candidates = [
    process.env.PLAYWRIGHT_PATH,
    'playwright',
    'playwright-core',
  ].filter(Boolean)
  const extra = (process.env.PLAYWRIGHT_HOME || '')
  if (extra) candidates.push(extra.replace(/\\/g, '/').replace(/\/$/, '') + '/node_modules/playwright/index.js')
  // 从脚本目录逐级向上找 node_modules/playwright
  let dir = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
  for (let i = 0; i < 5; i++) {
    candidates.push(path.join(dir, 'node_modules/playwright/index.js').replace(/\\/g, '/'))
    const up = path.dirname(dir)
    if (up === dir) break
    dir = up
  }
  // 再试用户目录下的常见安装位置
  if (HOME) candidates.push(path.join(HOME, 'Playwright/node_modules/playwright/index.js').replace(/\\/g, '/'))
  for (const candidate of candidates) {
    try { return require_(candidate) } catch (e) { /* 下一个 */ }
  }
  throw new Error('找不到 playwright。请先 npm i playwright，或设置 PLAYWRIGHT_PATH / PLAYWRIGHT_HOME')
}
const { chromium } = loadPlaywright()


function parseArgs(argv) {
  const out = { inputs: [], keep: false, timeoutSec: 180, headless: true }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--card') out.card = argv[++i]
    else if (a === '--input') { while (argv[i + 1] && !argv[i + 1].startsWith('--')) out.inputs.push(argv[++i]) }
    else if (a === '--steps') out.stepsFile = argv[++i]
    else if (a === '--out') out.out = argv[++i]
    else if (a === '--timeout') out.timeoutSec = Number(argv[++i]) || 180
    else if (a === '--keep') out.keep = true
    else if (a === '--headed') out.headless = false
    else if (a === '--list') out.list = true
    else if (a === '--origin') out.origin = argv[++i]
    else if (a === '--purge-tests') out.purgeTests = true
    else if (a === '--dry-run') out.dryRun = true
    else if (a === '--since-hours') out.sinceHours = Number(argv[++i]) || 24
    else if (a === '--adopt-orphans') out.adoptOrphans = String(argv[++i] || '').split(',').map(x => x.trim()).filter(Boolean)
    else if (a === '--purge-ids') out.purgeIds = String(argv[++i] || '').split(',').map(x => x.trim()).filter(Boolean)
    else if (a === '--card-file') out.cardFile = argv[++i]
    else if (a === '--card-index') out.cardIndex = Number(argv[++i])
    else if (a === '--allow-plain') out.allowPlain = true
    else if (a === '--shot') out.shot = argv[++i]
    else if (a === '--shot-full') out.shotFull = true
    else if (a === '--warmup') out.warmupMs = Number(argv[++i]) || 0
  }
  return out
}

function tokenUrls(origin) {
  const log = fs.readFileSync(TAVERN_LOG, 'utf8')
  const prefix = 'dsh web: ' + origin + '/?token='
  const urls = []
  for (const line of log.split(/\r?\n/)) {
    const at = line.indexOf(prefix)
    if (at < 0) continue
    const url = line.slice(at + 9).trim()
    if (/^http:\/\/127\.0\.0\.1:\d+\/\?token=[A-Za-z0-9_-]+$/.test(url)) urls.push(url)
  }
  return [...new Set(urls)].reverse()
}

async function login(page, origin) {
  const candidates = tokenUrls(origin)
  if (!candidates.length) throw new Error('tavern.log 里没找到 ' + origin + ' 的带 token 地址；酒馆没在跑？')
  for (const url of candidates.slice(0, 8)) {
    try {
      const resp = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 25000 })
      const text = await page.evaluate(() => (document.body ? document.body.innerText.slice(0, 200) : ''))
      if (resp && resp.status() === 200 && !/authentication required/.test(text)) return url
    } catch (e) { /* 换下一个 token */ }
  }
  throw new Error('所有 token 都失效，请重启酒馆或重开 web 界面')
}

async function waitTavern(page, ms) {
  await page.waitForTimeout(ms || 9000)
  const ok = await page.evaluate(() => window.__dshTavernLoaded === true)
  if (!ok) await page.waitForTimeout(6000)
}

async function listCards(page) {
  return await page.evaluate(async () => {
    const r = await fetch('/api/dsh-tavern/listCards', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
    const j = await r.json()
    return (j.cards || []).map(c => ({ path: c.path, name: c.name }))
  })
}

async function openGame(page, cardName, cardFile, cardIndex, allowPlain, warmupMs) {
  // targetKey：文件名（若给了 --card-file）否则用显示名。文件名才能区分同名卡。
  const targetKey = cardFile || cardName
  // 先记下已有会话，点完卡片后只认新增的那个，避免复用旧局导致轮次错乱
  const before = await page.evaluate(async () => {
    const r = await fetch('/api/dsh-tavern/listSessions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
    const j = await r.json()
    return (j.sessions || []).map(s => s.sessionId)
  })
  // 打开选择器 → 等网格 → 选卡。每一步都必须等实际渲染完，
  // 而不是靠固定 sleep：弹窗先出现、网格后渲染，中间那段是空的（实测 itemCount=0）。
  // 一次性打开弹窗，等网格，然后精确点击。不在循环里反复开关弹窗：
  // 反复开关会让已渲染的网格被销毁重建，点击必然落空（实测 4 次全失败）。
  const openPicker = async () => {
    const already = await page.evaluate(() => {
      const dlg = document.querySelector('[role="dialog"]')
      return !!(dlg && dlg.offsetHeight > 0)
    })
    if (already) return
    await page.evaluate(() => {
      const btn = document.querySelector('.dsh-tavern-side-new')
      if (btn) btn.click()
    })
  }
  await openPicker()

  // 同名卡（两张显示名完全相同的卡）不靠写死索引：卡片排序一变就点错。
  // 这里用卡片清单的顺序现场推导索引，索引只用来收窄范围，最终仍以文件名校验为准。
  let candidateIdx = null
  if (Number.isInteger(cardIndex)) candidateIdx = new Set([cardIndex])
  else if (cardFile) {
    try {
      const cards = await listCards(page)
      const norm = value => String(value || '').replace(/^cards\//, '').replace(/\.(json|png)$/i, '')
      const found = cards.findIndex(c => norm(c.path) === cardFile)
      if (found >= 0) candidateIdx = new Set([found])
    } catch (e) { /* 拿不到清单就退回按名字点，校验仍会兜住 */ }
  }

  let names = []
  for (let wait = 0; wait < 50; wait++) {
    await page.waitForTimeout(400)
    names = await page.evaluate(() => [...document.querySelectorAll('.dsh-tavern-card-grid-name')].map(e => e.textContent.trim()))
    if (names.length) break
  }
  if (!names.length) throw new Error('卡片选择器没有加载出任何卡片')
  if (!names.includes(cardName)) {
    throw new Error('卡片选择器里没有「' + cardName + '」；现有卡片：' + names.join('、'))
  }

  // 用 Playwright 原生点击，逐项比对名字
  const items = page.locator('.dsh-tavern-card-grid-item')
  const total = await items.count()
  let clickedIndex = -1
  for (let idx = 0; idx < total; idx++) {
    const nameNode = items.nth(idx).locator('.dsh-tavern-card-grid-name')
    if (await nameNode.count() === 0) continue
    const text = (await nameNode.first().innerText()).trim()
    if (text !== cardName) continue
    // 同名卡（如两张显示名相同的卡）用索引消歧：--card-index 指定第几个
    if (candidateIdx && !candidateIdx.has(idx)) continue
    const btn = items.nth(idx).locator('.dsh-tavern-card-grid-open')
    const target = (await btn.count()) ? btn.first() : items.nth(idx)

    // 滚动必须作用在"弹窗内部的滚动容器"上，而不是 window。
    // 实测末尾的卡（索引 18）会被 picker overlay 裁掉：元素在 DOM 里、
    // getBoundingClientRect 也在视口内，但 elementFromPoint 命中的是遮罩层，
    // 点击因此落到遮罩上，弹窗不关、也不报错。
    await page.evaluate((name) => {
      const items = [...document.querySelectorAll('.dsh-tavern-card-grid-item')]
      const target = items.find(it => {
        const n = it.querySelector('.dsh-tavern-card-grid-name')
        return n && n.textContent.trim() === name
      })
      if (!target) return
      // 逐级向上寻找可滚动容器并滚到底
      let node = target.parentElement
      while (node) {
        const style = window.getComputedStyle(node)
        const scrollable = /(auto|scroll)/.test(style.overflowY) && node.scrollHeight > node.clientHeight
        if (scrollable) { node.scrollTop = node.scrollHeight; break }
        node = node.parentElement
      }
      target.scrollIntoView({ block: 'center', inline: 'nearest' })
    }, cardName)
    await page.waitForTimeout(500)

    // 确认点击位置真的落在卡片上，而不是遮罩
    const hitOk = await page.evaluate((name) => {
      const items = [...document.querySelectorAll('.dsh-tavern-card-grid-item')]
      const target = items.find(it => {
        const n = it.querySelector('.dsh-tavern-card-grid-name')
        return n && n.textContent.trim() === name
      })
      if (!target) return false
      const r = target.getBoundingClientRect()
      const el = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)
      return el ? target.contains(el) : false
    }, cardName)
    if (!hitOk) continue

    await target.click({ timeout: 10000 })
    clickedIndex = idx
    break
  }
  if (clickedIndex < 0) throw new Error('未能在列表中点击「' + cardName + '」')

  // 等弹窗关闭
  let closed = false
  for (let wait = 0; wait < 30; wait++) {
    await page.waitForTimeout(400)
    closed = await page.evaluate(() => {
      const dlg = document.querySelector('[role="dialog"]')
      return !dlg || dlg.offsetHeight === 0
    })
    if (closed) break
  }
  const picked = { ok: closed, why: closed ? '' : 'dialog-still-open' }

  if (!picked.ok) throw new Error('选卡失败（' + (picked.why || 'unknown') + '）：' + cardName)

  for (let i = 0; i < 20; i++) {
    await page.waitForTimeout(2000)
    const state = await page.evaluate(async (seen) => {
      const r = await fetch('/api/dsh-tavern/listSessions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
      const j = await r.json()
      const sessions = j.sessions || []
      const fresh = sessions.filter(s => !seen.includes(s.sessionId))
      // 就绪判据：出现新会话 + 正文输入框可用。
      // 不要用 iframe/Mvu 判断——非 MVU 卡永远没有 iframe，会白等满 40 秒，
      // 而那时 DSH 会话的 agent 上下文可能还没激活，发消息会报
      // cannot get required service "llm" in inactive context。
      const editor = document.querySelector('[contenteditable="true"]')
      const ready = fresh.length > 0 && !!editor && editor.offsetHeight > 0
      return {
        fresh: fresh.map(s => ({ id: s.sessionId, card: s.cardPath, turns: (s.preview && s.preview.turnCount) || 0 })),
        selected: window.__dshTavernSelectedSessionId,
        ready,
      }
    }, before)
    if (state.ready) {
      // 校验：新会话必须属于目标卡。用文件名比对，不用显示名——
      // 同名卡（如两张显示名相同的卡）靠显示名无法区分，文件名才唯一。
      // 校验策略：
      //  - 给了 cardFile（文件名）→ 按文件名校验，最严格
      //  - 只给了 cardIndex → 已按索引点中，无法用名字反查，接受唯一新会话
      //  - 都没有 → 按显示名对应的文件校验
      const fileOf = value => String(value || '').replace(/^cards\//, '').replace(/\.(json|png)$/i, '')
      let wanted = null
      if (cardFile) wanted = state.fresh.find(s => fileOf(s.card) === cardFile)
      else if (Number.isInteger(cardIndex)) wanted = state.fresh.length === 1 ? state.fresh[0] : null
      else wanted = state.fresh.find(s => fileOf(s.card) === fileOf(cardName) || fileOf(s.card) === cardName)
      if (!wanted) {
        throw new Error('点开的是别的卡：期望「' + (cardFile || cardName) + '」，实际新建了 ' + state.fresh.map(s => s.card).join('、'))
      }
      // 关键预热：开场正文此刻往往还在流式生成（侧栏"仅开场 生成中…"、正文区"思考中…"）。
      // 这时发消息，会话的 llm service 尚未就位，实测直接报
      //   cannot get required service "llm" in inactive context
      // 该轮正文为空，而 settleStatus 仍是 done、activity 仍是 idle——
      // 只看这两项会在第一秒就放行，等于没等。
      // 可靠判据：正文长度连续稳定 + 发送按钮回到 Send 态。
      let warmed = false
      let warmWaitedMs = 0
      let lastLen = -1
      let stable = 0
      let lastAria = ""
      for (let i = 0; i < 240; i++) {
        const st = await page.evaluate(async (sid) => {
          try {
            const [a, b] = await Promise.all([
              fetch('/api/dsh-tavern/getSessionActivity', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: sid }) }),
              fetch('/api/dsh-tavern/getSession', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: sid }) }),
            ])
            const aj = await a.json(); const bj = await b.json()
            const act = aj.activity || (aj.view && aj.view.activity) || null
            const view = bj.view || bj
            const projs = Array.isArray(view.replyProjections) ? view.replyProjections : []
            const lastProj = projs[projs.length - 1]
            const btn = document.querySelector('button.GRgSLq_primary')
            return {
              settle: String(view.settleStatus || ''),
              turn: Number(view.latestAssistantTurn) || 0,
              busy: act ? act.busy === true : false,
              // 与 readRendered 保持同一套取值顺序：html/rich 模式下正文在 displayText，text 是空串。
      // 两处取不同字段会造出"页面有正文、判定却超时"的假象。
      projLen: (() => {
        if (!lastProj) return 0
        const keys = ['displayText', 'text', 'html', 'body', 'content', 'rendered', 'markdown', 'display']
        let best = 0
        for (const k of keys) { const val = lastProj[k]; if (typeof val === 'string' && val.length > best) best = val.length }
        if (!best) { for (const val of Object.values(lastProj)) { if (typeof val === 'string' && val.length > 40 && val.length > best) best = val.length } }
        return best
      })(),
              projCount: projs.length,
              aria: btn ? String(btn.getAttribute('aria-label') || '') : '',
      ariaBusy: btn ? /stop|停止|generating/i.test(String(btn.getAttribute('aria-label') || '')) && !/continue/i.test(String(btn.getAttribute('aria-label') || '')) : false,
            }
          } catch (e) { return { settle: '', turn: 0, busy: true, projLen: 0, projCount: 0, aria: 'probe-failed' } }
        }, wanted.id)
        if (st.projLen > 0 && st.projLen === lastLen) stable++
        else stable = 0
        lastLen = st.projLen
        lastAria = st.aria
        const ariaIdle = /^Send message$/i.test(st.aria)
        if (stable >= 4 && !st.busy && st.settle === 'done' && ariaIdle) { warmed = true; break }
        await page.waitForTimeout(1000)
        warmWaitedMs += 1000
      }
      // 落地后再静置一会儿：context 的 service 注册与首帧渲染不在同一 tick 上。
      await page.waitForTimeout(warmupMs)
      warmWaitedMs += warmupMs

      return { sessionId: wanted.id, plain: false, cardPath: wanted.card, warmed, warmWaitedMs, warmLastProjLen: lastLen, warmLastAria: lastAria }
    }
  }
  // 没就绪时给出准确原因，而不是笼统报"可能不是 MVU 卡"
  const diag = await page.evaluate(async () => {
    const sid = window.__dshTavernSelectedSessionId
    if (!sid) return { reason: 'no-session' }
    try {
      const r = await fetch('/api/dsh-tavern/getSession', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: sid }),
      })
      const j = await r.json()
      const v = j.view || j
      return {
        reason: 'inspected',
        sessionId: sid,
        hasMvuRuntime: !!v.tavernMvuRuntime,
        cardPath: v.card && v.card.path,
        iframes: document.querySelectorAll('iframe').length,
        mvuGlobal: typeof window.Mvu,
      }
    } catch (e) { return { reason: 'probe-failed', error: String((e && e.message) || e) } }
  })
  if (diag && diag.hasMvuRuntime === false) {
    // 非 MVU 卡：仍然可以测正文与渲染，只是没有变量结算可读。
    // 不报错，交给调用方决定是否接受纯正文模式。
    if (allowPlain) {
      return { sessionId: diag.sessionId || (await page.evaluate(() => window.__dshTavernSelectedSessionId)), plain: true, cardPath: diag.cardPath }
    }
    throw new Error('不是 MVU 卡：' + (diag.cardPath || cardName) + ' 没有 MVU 运行时；加 --allow-plain 可只测正文与渲染')
  }
  throw new Error('脚本沙箱未就绪（已开 ' + cardName + '，iframe=' + (diag && diag.iframes) + '，Mvu=' + (diag && diag.mvuGlobal) + '）')
}

async function sessionState(page, sessionId) {
  return await page.evaluate(async (sid) => {
    const r = await fetch('/api/dsh-tavern/getSession', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: sid }) })
    const j = await r.json()
    const v = j.view || j
    const projs = Array.isArray(v.replyProjections) ? v.replyProjections : []
    const lastProj = projs[projs.length - 1]
    const btn = document.querySelector('button.GRgSLq_primary')
    return {
      turns: Number(v.latestAssistantTurn) || 0,
      settle: v.settleStatus || '',
      mvu: v.tavernMvuRuntime || null,
      error: v.foregroundError || null,
      errorAt: v.foregroundError && typeof v.foregroundError === 'object' ? (Number(v.foregroundError.at) || 0) : 0,
      projLen: lastProj ? String(lastProj.text || '').length : 0,
      projTurn: lastProj ? Number(lastProj.turn) || 0 : 0,
      aria: btn ? String(btn.getAttribute('aria-label') || '') : '',
      bodyHasError: /cannot get required service/.test(document.body ? document.body.innerText : ''),
    }
  }, sessionId)
}

/**
 * 读取本轮变量变化的权威来源：会话视图里的 mvuReceipts。
 *
 * 为什么不用页面的 Mvu.getCurrentMvuData()：
 * 那是前端缓存，实测有三个不可修复的坑——读不存在的楼层会 clamp 成旧值、
 * 生成后十几秒返回空、'latest' 会滞后一层。用它算出的 delta 与服务端回执对不上。
 *
 * mvuReceipts 是服务端按 turn 记录的回执，每行形如：
 *   { turn: 2, receipt: { status: 'updated', changes: [{ operation, path, before, after }] } }
 * status 四态：updated / unchanged / pending / error。只有 updated 且 changes 非空才代表变量真的变了。
 */
async function readReceipts(page, sessionId) {
  return await page.evaluate(async (sid) => {
    const r = await fetch('/api/dsh-tavern/getSession', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: sid })
    })
    const j = await r.json()
    const v = j.view || j
    const rows = Array.isArray(v.mvuReceipts) ? v.mvuReceipts : []
    return rows.map(row => ({
      turn: Number(row && row.turn) || 0,
      status: row && row.receipt ? String(row.receipt.status || '') : '',
      changes: row && row.receipt && Array.isArray(row.receipt.changes) ? row.receipt.changes : [],
      failures: row && row.receipt && Array.isArray(row.receipt.failures) ? row.receipt.failures : [],
      summary: row && row.receipt ? String(row.receipt.summary || '') : '',
    }))
  }, sessionId)
}

/**
 * 主动把挂起的结算重新投递。
 *
 * pending 的成因是 deferred：执行器未就绪、执行器忙、或投递超时。
 * 服务端保存了可重投的 submission，retrySettlement 会复用它与既有后台任务重新投递，
 * 不会重置变量、也不会重新向模型要一遍计划。这是唯一能主动推进 pending 的手段。
 */
async function retryPendingSettlement(page, sessionId, turn) {
  return await page.evaluate(async ({ sid, t }) => {
    try {
      // 先探一次后台状态，忙就别打接口（会被拒，且留下无意义的失败日志）
      const st = await fetch('/api/dsh-tavern/getSessionActivity', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: sid }),
      })
      const sj = await st.json()
      const act = sj.activity || (sj.view && sj.view.activity) || null
      if (act && act.busy) return { ok: false, error: 'busy:' + String(act.role || '') + '/' + String(act.phase || '') }
      const r = await fetch('/api/dsh-tavern/retrySettlement', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: sid, turn: t }),
      })
      const j = await r.json()
      return { ok: j.ok !== false, error: j.ok === false ? String(j.error || '') : '' }
    } catch (e) { return { ok: false, error: String((e && e.message) || e) } }
  }, { sid: sessionId, t: turn })
}

/** 读后台任务状态：settlement 是否仍在跑。 */
async function readActivity(page, sessionId) {
  return await page.evaluate(async (sid) => {
    try {
      const r = await fetch('/api/dsh-tavern/getSessionActivity', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: sid }),
      })
      const j = await r.json()
      const a = j.activity || (j.view && j.view.activity) || null
      return a ? { busy: a.busy === true, role: String(a.role || ''), phase: String(a.phase || '') } : { busy: false, role: '', phase: '' }
    } catch (e) { return { busy: false, role: '', phase: 'unknown', error: String((e && e.message) || e) } }
  }, sessionId)
}

/** 等到该 turn 的回执不再是 pending。pending 表示结算尚未落地，此时不能下结论。 */
async function waitReceipt(page, sessionId, turn, timeoutSec) {
  const deadline = Date.now() + timeoutSec * 1000
  // 重投只在后台真的空闲时才有意义：正文生成中调用必然被拒（实测三次全拒）。
  // 因此先耐心等自然落地，过了大部分预算仍 pending 才尝试重投。
  const retryAt = Date.now() + Math.min(90000, timeoutSec * 1000 * 0.6)
  let retried = false
  let retryResult = null
  let retryAttempts = []
  let wasPendingBeforeRetry = false
  const idleSeen = new Set()
  let last = null
  // 空回执早退：非 MVU 卡（或脚本没挂上）永远不会有该 turn 的回执。
  // 这里等 45 秒仍无任何行就下结论，避免上游判错时白等满 timeout。
  let emptySince = 0
  while (Date.now() < deadline) {

    const rows = await readReceipts(page, sessionId)
    const row = rows.find(item => item.turn === turn)
    if (!row) {
      if (!emptySince) emptySince = Date.now()
      else if (Date.now() - emptySince > 45000) {
        const act = await readActivity(page, sessionId)
        return { ok: true, receipt: null, retried: false, retryAttempts: [], landedBy: 'no-mvu',
          reason: '该会话 45 秒内没有任何 MVU 回执，判定为非 MVU 卡（跳过变量层）', activityAtLanding: act }
      }
    } else {
      emptySince = 0
    }
    if (row && row.status === 'pending') {
      // pending 有两种：结算仍在跑（正常，继续等），或已无活动却仍 pending（真卡住）
      const act = await readActivity(page, sessionId)
      const stillWorking = act.busy || (act.role === 'settlement' && /pending|running/.test(act.phase))
      if (!stillWorking && !idleSeen.has(turn)) {
        idleSeen.add(turn)
        // 空闲却 pending：这时重投才有意义
        if (Array.isArray(retryAttempts)) {
          const res = await retryPendingSettlement(page, sessionId, turn)
          retryAttempts.push({ attempt: retryAttempts.length + 1, reason: 'idle-but-pending', ...res })
          retryResult = res
          retried = true
        }
      }
    }
    if (row) {
      last = row
      if (row.status && row.status !== 'pending') {
        const retryAccepted = Array.isArray(retryAttempts) && retryAttempts.some(a => a.ok === true)
        const act = await readActivity(page, sessionId)
        return { ok: row.status !== 'error', receipt: row, retried, retryResult, retryAttempts, activityAtLanding: act,
          landedBy: retryAccepted ? 'retry' : retried ? 'natural-after-retry' : 'natural' }
      }
    }
    await page.waitForTimeout(3000)
  }
  const finalAct = await readActivity(page, sessionId)
  return { ok: false, receipt: last, retried, retryResult, retryAttempts, landedBy: 'still-pending', activityAtLanding: finalAct,
    reason: last
      ? '回执超时仍为 pending；后台状态=' + finalAct.role + '/' + finalAct.phase + (finalAct.busy ? '（仍在运行，属于正常慢，不是卡死）' : '（已空闲，疑似真卡住）')
      : '未产生回执' }
}

/** 从回执的 changes 里抽出 stat_data 的变化，before/after 直接取自服务端记录。 */
function deltaFromReceipt(receipt) {
  if (!receipt || !Array.isArray(receipt.changes)) return null
  const out = {}
  for (const change of receipt.changes) {
    const path = String((change && change.path) || '')
    if (!path.startsWith('/stat_data/')) continue
    out[path.slice('/stat_data/'.length)] = { from: change.before, to: change.after }
  }
  return out
}

/**
 * 渲染层读取：验证"页面上实际显示成什么样"。
 *
 * 会话数据里只有原始正文；正则美化、状态栏、模板样式都是前端在数据之上渲染出来的。
 * 要验证这些，必须读：
 *   - replyProjections[]：每轮的渲染结果（text 是应用正则后的显示文本，mode 是 markdown/html/rich）
 *   - tavernStatusViews[]：状态栏视图（content 是渲染后的状态面板内容）
 *   - DOM：状态面板组件是否真的挂到了页面上
 */
/**
 * 截图。给每轮留一份视觉证据，用于人工核对排版、正则美化、状态栏位置。
 * fullPage 会拍整页（含侧栏与正文），viewport 只拍可见区。
 */
async function takeShot(page, outPath, fullPage) {
  try {
    const path = require_('node:path')
    const fsmod = require_('node:fs')
    fsmod.mkdirSync(path.dirname(outPath), { recursive: true })
    await page.screenshot({ path: outPath, fullPage: fullPage === true })
    return outPath
  } catch (e) { return null }
}

/** 逐 frame 检查状态面板：状态栏渲染在 iframe 内，主页面查不到。 */
async function readStatusDom(page) {
  const result = { frames: [], filledBindings: 0, emptyBindings: 0, visiblePanels: 0 }
  for (const frame of page.frames()) {
    try {
      const info = await frame.evaluate(() => {
        const selectors = ['.panel', '.mvu-panel', '[class*="mvu-status"]', '[class*="status-panel"]', '[data-mvu]']
        let found = 0, visible = 0, filled = 0, empty = 0
        for (const sel of selectors) {
          const nodes = document.querySelectorAll(sel)
          found += nodes.length
          if (nodes.length && nodes[0].offsetHeight > 0) visible++
        }
        // 数据绑定是否真的被填：<span data-mvu="/x">值</span> 里有没有内容
        for (const node of document.querySelectorAll('[data-mvu]')) {
          if ((node.textContent || '').trim() !== '') filled++
          else empty++
        }
        for (const node of document.querySelectorAll('[data-mvu-width]')) {
          const w = node.style && node.style.width
          if (w && w !== '0%' && w !== '0px') filled++
          else empty++
        }
        return { title: document.title || '', found, visible, filled, empty, bodyLen: document.body ? document.body.innerText.length : 0 }
      })
      if (info.found || info.filled || info.empty) {
        result.frames.push(info)
        result.filledBindings += info.filled
        result.emptyBindings += info.empty
        result.visiblePanels += info.visible
      }
    } catch (e) { /* frame 不可访问 */ }
  }
  return result
}

async function readRendered(page, sessionId) {
  // 渲染层读取：验证"页面上实际显示成什么样"。
  // 关键坑：html 模式（卡片自带渲染模板）的投影里 text 是空串，正文在 html/body 等字段，
  // 只读 text 会得到 displayLength=0 的假阴性（实测某张 html 模式的卡：页面整屏正文，报告写 0）。
  // 因此这里对每个投影做多字段兜底，并在第一次读不到时用 getSession 再取一次。
  return await page.evaluate(async (sid) => {
    const pickText = (proj) => {
      if (!proj) return ""
      const keys = ["displayText", "text", "html", "body", "content", "rendered", "markdown", "display"]
      let best = ""
      for (const k of keys) { const v = proj[k]; if (typeof v === "string" && v.length > best.length) best = v }
      if (!best) {
        for (const v of Object.values(proj)) { if (typeof v === "string" && v.length > 40 && v.length > best.length) best = v }
      }
      return best
    }
    const build = (v, source) => {
      const out = { reply: null, statusViews: [], dom: null, warnings: [], source }
      try {
        const projections = Array.isArray(v.replyProjections) ? v.replyProjections : []
        const last = projections[projections.length - 1]
        if (last) {
          const shown = pickText(last)
          out.reply = {
            turn: Number(last.turn) || 0,
            mode: String(last.mode || ""),
            displayLength: shown.length,
            head: shown.slice(0, 200),
            hasHtml: /<[a-z][\s\S]*?>/i.test(shown),
            warnings: Array.isArray(last.warnings) ? last.warnings : [],
          }
        }
        const views = Array.isArray(v.tavernStatusViews) ? v.tavernStatusViews : []
        out.statusViews = views.map(view => {
          const content = String(view && view.content || "")
          return {
            title: String(view && view.title || ""),
            sourceTurn: Number(view && view.sourceTurn) || 0,
            targetTurn: Number(view && view.targetTurn) || 0,
            contentLength: content.length,
            hasHtml: /<[a-z][\s\S]*?>/i.test(content),
            hasUnresolvedTemplate: /\{\{[\s\S]*?\}\}/.test(content) || /\(undefined\)|>undefined<|\bNaN\b/.test(content),
            templateMatches: (() => {
              const hits = []
              let m
              const re1 = /\{\{[\s\S]{0,60}?\}\}/g
              while ((m = re1.exec(content)) && hits.length < 3) hits.push(m[0].slice(0, 80))
              const re2 = /\(undefined\)|>undefined<|\bNaN\b/g
              while ((m = re2.exec(content)) && hits.length < 3) hits.push(m[0].slice(0, 80))
              return hits
            })(),
            bindingCount: (content.match(/data-mvu="/g) || []).length,
            head: content.slice(0, 300),
          }
        })
      } catch (e) { out.error = String((e && e.message) || e) }
      return out
    }
    let view = null
    try {
      const r = await fetch("/api/dsh-tavern/getStoryTranscript", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionId: sid, storyTranscript: 1 }),
      })
      const j = await r.json(); view = j.view || j
    } catch (e) { /* 下面用 getSession 兜底 */ }
    let out = build(view, "storyTranscript")
    if (!out.reply || out.reply.displayLength === 0) {
      try {
        const r2 = await fetch("/api/dsh-tavern/getSession", {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ sessionId: sid }),
        })
        const j2 = await r2.json(); const v2 = j2.view || j2
        const alt = build(v2, "getSession")
        if (!out.reply || (alt.reply && alt.reply.displayLength > out.reply.displayLength)) out = alt
        if (!out.statusViews.length && alt.statusViews.length) out.statusViews = alt.statusViews
      } catch (e) { out.fallbackError = String((e && e.message) || e) }
    }
    return out
  }, sessionId)
}
async function sendMessage(page, text) {
  // 真正的输入框是 contenteditable（.GRgSLq_input），不是 #send_textarea。
  // #send_textarea 只是隐藏的镜像元素：直接改它的 value 在部分卡上能带动发送按钮，
  // 换一张卡就失效（实测某张卡 120 秒都不解锁）。必须用 Playwright 原生 fill/type，
  // 它触发的是真实输入事件，受控组件才会更新。
  const editor = page.locator('[contenteditable="true"]').first()
  await editor.waitFor({ state: 'visible', timeout: 25000 })
  await editor.click()

  // 清空残留后输入
  try { await editor.fill('') } catch (e) { /* 某些实现不支持 fill 清空 */ }
  try {
    await editor.fill(text, { timeout: 10000 })
  } catch (e) {
    // 兜底：逐字输入
    await editor.type(text, { delay: 5 })
  }
  await page.waitForTimeout(600)

  // 等发送按钮从禁用变为可用。
  // 两个坑：
  //  ① 按钮是条件渲染的——刚进入会话时 composer 还没挂上，querySelector 会返回 null。
  //     原来这里一遇到 no-button 就立刻抛错，纯正文卡必挂（实测三张全报"找不到发送按钮"）。
  //  ② aria-label 可能随版本变，所以副选 GRgSLq_primary（composer 的发送按钮类名）。
  const deadline = Date.now() + 25000
  let lastState = 'no-button'
  while (Date.now() < deadline) {
    const state = await page.evaluate(() => {
      const byAria = [...document.querySelectorAll('button')]
        .find(x => /^(Send message|发送|Send)$/i.test((x.getAttribute('aria-label') || '').trim()))
      const btn = byAria || document.querySelector('button.GRgSLq_primary')
      if (!btn) return 'no-button'
      if (btn.disabled) return 'disabled'
      btn.click()
      return 'clicked'
    })
    if (state === 'clicked') { await page.waitForTimeout(700); return }
    lastState = state
    await page.waitForTimeout(400)
  }
  throw new Error('发送按钮 25 秒内不可用（最后状态 ' + lastState + '）')
}

async function waitTurn(page, sessionId, prevTurns, timeoutSec, sendAt) {
  // 等"真正的正文落地"，不能只等 turns/settle。
  // 判据：turns 增加 + settle=done + 正文非空 + 正文长度连续两轮不变。
  // 失败只认"发送之后新产生的" foregroundError：页面与会话里常残留上一轮的旧错误，
  // 按时间戳过滤，否则旧错误会把后面每一轮都判死（实测某会话残留上一轮的 TRANSPORT）。
  const deadline = Date.now() + timeoutSec * 1000
  const since = Number(sendAt) || 0
  let last = null
  let lastLen = -1
  let stable = 0
  while (Date.now() < deadline) {
    await page.waitForTimeout(2500)
    const st = await sessionState(page, sessionId)
    last = st
    const errAt = Number(st.errorAt) || 0
    if (st.error && errAt >= since) return Object.assign({}, st, { ok: false, reason: "foregroundError: " + JSON.stringify(st.error) })
    if (st.settle === 'error') return Object.assign({}, st, { ok: false, reason: '结算失败' })
    if (st.projLen > 0 && st.projLen === lastLen) stable++
    else stable = 0
    lastLen = st.projLen
    const grew = st.turns > prevTurns
    // 三道闸门：轮次前进 / 正文非空且连续三次读数不变 / 按钮不在"停止生成"态。
    // 只看长度会误判：模型思考停顿 7 秒以上时长度不变，但正文其实还没写完。
    if (grew && st.settle === 'done' && st.projLen > 0 && stable >= 3 && !st.ariaBusy) return Object.assign({}, st, { ok: true })
  }
  return Object.assign({}, last || {}, { ok: false, reason: '超时 ' + timeoutSec + 's（正文未落地）' })
}
function diffVars(before, after) {
  if (!before || !after) return null
  const flat = (o, p, out) => {
    const pref = p || ''
    if (!o || typeof o !== 'object' || Array.isArray(o)) { out[pref] = o; return out }
    const keys = Object.keys(o).filter(k => k.charAt(0) !== '$')
    if (!keys.length) { out[pref] = o; return out }
    for (const k of keys) flat(o[k], pref ? pref + '/' + k : k, out)
    return out
  }
  const a = flat(before.stat_data || {}, '', {})
  const b = flat(after.stat_data || {}, '', {})
  const delta = {}
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (JSON.stringify(a[k]) !== JSON.stringify(b[k])) delta[k] = { from: a[k], to: b[k] }
  }
  return delta
}

/**
 * 测试会话清理。
 *
 * 安全原则：绝不碰用户的游玩记录。
 * 判定"这是我的测试产物"必须同时满足：
 *   1) 没有任何玩家输入（preview.userText 为空）
 *   2) 只有开场楼层（turns === 0 或 messageCount <= 1）
 *   3) 创建时间在指定时间之后（默认最近 24 小时）
 * 只要有一条不满足就不删——宁可留下垃圾，也不能误删存档。
 */
// 工具自己写入的测试输入特征。只有首条输入命中这些特征，才可能是测试产物。
/**
 * 删除判据全部来自 lib/purge-policy.mjs（唯一来源，测试也验同一份代码）。
 * 规则只有一条：**账本里没有的 sessionId，永远不删。**
 *
 * 旧版用三条「特征猜测」（账本命中 / 完全空白 / 输入命中硬编码测试语），
 * 后两条会误判——刚建还没输入的真实会话和「空白测试局」长得一样。
 * 2026-11 有一次真实事故：把 110 轮的改卡工作台当「没有游玩价值的测试局」删了，
 * 靠版本链才救回来。教训不是「备份很重要」，是「工具属性不能当价值判断，只有身份能」。
 */

function readLedger() {
  try {
    const j = JSON.parse(fs.readFileSync(LEDGER_PATH, 'utf8'))
    return Array.isArray(j && j.sessions) ? j.sessions : []
  } catch (e) { return [] }
}

function writeLedger(list) {
  try {
    fs.mkdirSync(path.dirname(LEDGER_PATH), { recursive: true })
    fs.writeFileSync(LEDGER_PATH, JSON.stringify({ version: 1, sessions: list.slice(-300) }, null, 2))
    return true
  } catch (e) { return false }
}

function recordTestSession(entry) {
  if (!entry || !entry.sessionId) return
  const list = readLedger().filter(x => x && x.sessionId !== entry.sessionId)
  list.push({ sessionId: entry.sessionId, cardPath: entry.cardPath || '', at: Date.now() })
  // 记账失败会直接导致这次会话以后删不掉（账本外一律不碰），
  // 所以失败必须让用户知道，不能静默。
  if (!writeLedger(list)) console.error('[警告] 测试会话账本写入失败，这个会话将留在账本外，以后不会被自动清理：' + entry.sessionId)
}

function forgetTestSession(sessionId) {
  const list = readLedger().filter(x => x && x.sessionId !== sessionId)
  writeLedger(list)
}

/** 把人工确认过的账本外会话收编进账本（--adopt-orphans 用）。 */
function adoptOrphans(entries) {
  const list = readLedger()
  const have = new Set(list.map(x => x && x.sessionId).filter(Boolean))
  let added = 0
  for (const e of entries || []) {
    if (!e || !e.sessionId || have.has(e.sessionId)) continue
    list.push({ sessionId: e.sessionId, cardPath: e.cardPath || '', at: Date.now(), adopted: true })
    have.add(e.sessionId); added += 1
  }
  writeLedger(list)
  return added
}

/**
 * 删除会话。只有两种来路能走到这里：
 *   1. --purge-tests  ：账本内的 id
 *   2. --purge-ids    ：用户逐个点名的 id
 * 两者以外没有第三条路。dry-run 只报告，不动手。
 */
async function purgeTestSessions(page, { dryRun, ids = [], sinceMs = 0 } = {}) {
  const list = await page.evaluate(async () => {
    const r = await fetch('/api/dsh-tavern/listSessions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
    const j = await r.json()
    return (j.sessions || []).map(s => ({
      sessionId: s.sessionId, chatId: s.chatId, cardPath: s.cardPath,
      createdAt: s.createdAt, preview: s.preview || {},
    }))
  })
  const ledgerIds = new Set(readLedger().map(x => x && x.sessionId).filter(Boolean))
  const explicitIds = new Set((ids || []).filter(Boolean))

  // 账本外的「看起来像测试」的会话：只上报，不删。
  const suspects = explicitIds.size ? [] : selectSuspects(list, ledgerIds, sinceMs)

  const targets = explicitIds.size
    ? list.filter(s => explicitIds.has(s.sessionId))
    : selectDeletable(list, ledgerIds)

  const removed = []
  for (const target of targets) {
    const turns = Number(target.preview && target.preview.turnCount) || 0
    if (dryRun) {
      removed.push({ sessionId: target.sessionId, cardPath: target.cardPath,
        firstInput: String(target.preview.userText || '').slice(0, 40), turns, dryRun: true })
      continue
    }
    const res = await page.evaluate(async (chatId) => {
      try {
        const r = await fetch('/api/dsh-tavern/deleteChat', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chatId }) })
        const j = await r.json()
        return j && j.ok === false ? { ok: false, why: String(j.error || '') } : { ok: true }
      } catch (e) { return { ok: false, why: String((e && e.message) || e) } }
    }, target.chatId)
    // 删成功才销账；删失败保留记账，下次还能重试。
    if (res.ok) forgetTestSession(target.sessionId)
    removed.push({ sessionId: target.sessionId, cardPath: target.cardPath,
      firstInput: String(target.preview.userText || '').slice(0, 40), turns, ok: res.ok, why: res.why })
  }
  return {
    total: list.length,
    ledgerCount: ledgerIds.size,
    matched: targets.length,
    kept: list.length - targets.length,
    removed,
    suspects,
    suspectsNotice: suspects.length
      ? '以下会话看起来像测试残留，但不在账本里，没有删除。确认要删请用 --purge-ids 点名，或 --adopt-orphans 先收编。'
      : null,
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const origin = (args.origin || DEFAULT_ORIGIN).replace(/\/$/, '')
  if (args.stepsFile) args.inputs = JSON.parse(fs.readFileSync(args.stepsFile, 'utf8'))
  if (!args.list && !args.card && !args.purgeTests && !(args.adoptOrphans && args.adoptOrphans.length)) throw new Error('需要 --card "卡名"、--list、--purge-tests 或 --adopt-orphans')
  if (!args.list && !args.purgeTests && !(args.adoptOrphans && args.adoptOrphans.length) && !args.inputs.length) throw new Error('需要至少一条 --input')

  const browser = await chromium.launch({ headless: args.headless })
  const ctx = await browser.newContext({ viewport: { width: 1600, height: 1100 } })
  const page = await ctx.newPage()
  const report = { origin, card: args.card, startedAt: new Date().toISOString(), rounds: [] }

  try {
    await login(page, origin)
    await waitTavern(page)
    if (args.purgeTests) {
      const sinceMs = Date.now() - (args.sinceHours || 24) * 3600 * 1000
      report.purge = await purgeTestSessions(page, { sinceMs, dryRun: args.dryRun === true, ids: args.purgeIds || [] })
    }
    else if (args.adoptOrphans && args.adoptOrphans.length) {
      // 收编：把用户逐个确认过的账本外会话记进账本，之后才可能被 --purge-tests 认到。
      // 就算现在认不到也没关系——收编本身不做任何删除。
      const list = await page.evaluate(async () => {
        const r = await fetch('/api/dsh-tavern/listSessions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
        const j = await r.json()
        return (j.sessions || []).map(s => ({ sessionId: s.sessionId, cardPath: s.cardPath }))
      })
      const wanted = new Set(args.adoptOrphans)
      const picked = list.filter(s => wanted.has(s.sessionId))
      const missing = [...wanted].filter(id => !list.some(s => s.sessionId === id))
      report.adopt = { requested: args.adoptOrphans.length, adopted: adoptOrphans(picked), missing }
    }
    else if (args.list) { report.cards = await listCards(page) }
    else {
      const opened = await openGame(page, args.card, args.cardFile, args.cardIndex, args.allowPlain === true, Number.isFinite(args.warmupMs) ? args.warmupMs : 12000)
      const sessionId = opened.sessionId
      report.sessionId = sessionId
      recordTestSession({ sessionId, cardPath: opened.cardPath })
      report.warmup = { warmed: opened.warmed, waitedMs: opened.warmWaitedMs, projLen: opened.warmLastProjLen, aria: opened.warmLastAria }
      // 用会话实际的 MVU 运行时判定，而不是只看降级标记
      const probeMvu = await page.evaluate(async (sid) => {
        try {
          const r = await fetch('/api/dsh-tavern/getSession', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: sid }) })
          const j = await r.json(); const v = j.view || j
          return !!(v && v.tavernMvuRuntime)
        } catch (e) { return false }
      }, sessionId)
      report.mode = probeMvu ? 'mvu' : 'plain'
      const init = await sessionState(page, sessionId)
      report.mvu = init.mvu
      const openReceipts = await readReceipts(page, sessionId)
      // 开场也要留渲染记录：它是最容易掉格式、最能看出人设的一屏。
      const openingRendered = Object.assign(await readRendered(page, sessionId), { statusDom: await readStatusDom(page) })
      report.rounds.push({ round: 0, kind: 'opening', turns: init.turns, receipts: openReceipts, rendered: openingRendered,
        shot: args.shot ? await takeShot(page, args.shot.replace(/\.png$/i, '') + '-r0.png', args.shotFull) : null })
      let prevTurns = init.turns
      let prevTurn = init.turns
      for (let i = 0; i < args.inputs.length; i++) {
        // 单轮重试：上游偶发失败（TRANSPORT 连接错误、MALFORMED tool-call JSON）重发同一条输入通常能过。
        // 03:58 那批"三张卡正文全空"的真实原因就是 TRANSPORT: Connection error，
        // 之前被误当成"卡太慢"。
        let st = null
        const attemptLog = []
        for (let attempt = 1; attempt <= 3; attempt++) {
          const sendAt = Date.now()
          await sendMessage(page, args.inputs[i])
          st = await waitTurn(page, sessionId, prevTurns, args.timeoutSec, sendAt)
          attemptLog.push({ attempt, ok: st.ok === true, reason: st.reason || '', turns: st.turns, projLen: st.projLen })
          if (st.ok) break
          // 退避：4s → 8s。上游抖动往往需要几秒才恢复，固定间隔容易连着撞。
          if (attempt < 3) await page.waitForTimeout(4000 * attempt)
        }
        if (!st || !st.ok) {
          report.rounds.push({ round: i + 1, input: args.inputs[i], ok: false, reason: (st && st.reason) || '发送失败', turns: st && st.turns, attempts: attemptLog })
          // 断链后续轮次不再发送，但必须写清楚"哪几轮没跑"，否则报告看起来像全部跑完
          report.skippedInputs = args.inputs.slice(i + 1)
          report.abortedAt = i + 1
          break
        }
        // 上一轮的 pending 可能在本轮才落地：把迟到的回执补进对应轮次
        const pendingRounds = report.rounds.filter(r => r.verdict === 'pending' && r.turn)
        if (pendingRounds.length) {
          const all = await readReceipts(page, sessionId)
          for (const old of pendingRounds) {
            const late = all.find(x => x.turn === old.turn)
            if (late && late.status !== 'pending') {
              Object.assign(old, {
                receiptStatus: late.status,
                verdict: late.status === 'updated' && late.changes.length ? 'updated' : late.status,
                delta: deltaFromReceipt(late),
                changes: late.changes,
                ok: late.status !== 'error',
                reason: late.status === 'error' ? '结算报错：' + (late.summary || '') : undefined,
                lateLanded: true,
              })
            }
          }
        }
        // 纯正文卡没有 MVU 回执，跳过变量环节。
        // 判据必须用探针结果（report.mode），不能用 openGame 的 plain 标志：
        // openGame 的就绪分支只认"新会话 + 输入框可见"，那时探针还没跑，plain 恒为 false，
        // 于是非 MVU 卡会掉进 waitReceipt 白等满整个 timeout（实测某张卡单轮空等 600 秒）。
        let waited
        if (opened.plain || report.mode === 'plain') {
          waited = { ok: true, receipt: null, landedBy: 'no-mvu', retryAttempts: [] }
        } else {
          waited = await waitReceipt(page, sessionId, st.turns, Math.max(60, args.timeoutSec))
        }
        const receipt = waited.receipt
        const delta = deltaFromReceipt(receipt)
        const status = receipt ? receipt.status : ''
        report.rounds.push({
          round: i + 1,
          input: args.inputs[i],
          // pending 是中间态而非失败：标 ok 但明确 verdict，且后续轮次会尝试补正
          ok: waited.ok || (receipt && receipt.status === 'pending'),
          reason: waited.reason || (status === 'error' ? '结算报错：' + (receipt.summary || '') : '' ),
          turn: st.turns,
          turns: st.turns,
          receiptStatus: status,
          retriedForPending: waited.retried === true,
          retryResult: waited.retryResult || null,
          retryAttempts: waited.retryAttempts || [],
          landedBy: waited.landedBy || null,
          activityAtLanding: waited.activityAtLanding || null,
          // 三态区分：updated=真变了；unchanged=本轮真没变；pending=没结算完
          verdict: report.mode === 'plain' ? 'no-mvu'
            : status === 'updated' && delta && Object.keys(delta).length ? 'updated'
            : status === 'unchanged' ? 'unchanged'
            : status === 'pending' ? 'pending'
            : status === 'error' ? 'error'
            : status === 'stale' ? 'stale'
            : 'unknown',
          delta,
          changes: receipt ? receipt.changes : [],
          failures: receipt ? receipt.failures : [],
          rendered: Object.assign(await readRendered(page, sessionId), { statusDom: await readStatusDom(page) }),
          shot: args.shot ? await takeShot(page, args.shot.replace(/\.png$/i, '') + '-r' + (i + 1) + '.png', args.shotFull) : null,
        })
        report.rounds[report.rounds.length - 1].attempts = attemptLog
        prevTurns = st.turns
        prevTurn = st.turns
      }
      // 收尾复查：pending 可能只是排队长，最后统一再等一轮
      const stillPending = report.rounds.filter(r => r.verdict === 'pending' && r.turn)
      if (stillPending.length) {
        // 收尾阶段再主动重投一次，然后复查
        for (const old of stillPending) await retryPendingSettlement(page, sessionId, old.turn)
        for (let k = 0; k < 20; k++) {
          await page.waitForTimeout(6000)
          const all = await readReceipts(page, sessionId)
          let done = true
          for (const old of stillPending) {
            const late = all.find(x => x.turn === old.turn)
            if (late && late.status !== 'pending') {
              Object.assign(old, {
                receiptStatus: late.status,
                verdict: late.status === 'updated' && late.changes.length ? 'updated' : late.status,
                delta: deltaFromReceipt(late),
                changes: late.changes,
                ok: late.status !== 'error',
                reason: late.status === 'error' ? '结算报错：' + (late.summary || '') : undefined,
                lateLanded: true,
              })
            } else done = false
          }
          if (done) break
        }
      }
      report.finishedAt = new Date().toISOString()
      const graded = report.rounds.filter(r => r.round > 0)
      report.ok = graded.every(r => r.ok)
      // 上游抖动统计：attempts 里失败的次数。数字偏大说明 provider 链路不稳，不是卡的问题。
  report.upstreamFailures = report.rounds.reduce((n, r) => n + (Array.isArray(r.attempts) ? r.attempts.filter(a => a && a.ok === false).length : 0), 0)
  report.pendingTurns = graded.filter(r => r.verdict === 'pending').map(r => r.round)
      report.plainTurns = graded.filter(r => r.verdict === 'no-mvu').map(r => r.round)
      report.updatedTurns = graded.filter(r => r.verdict === 'updated').map(r => r.round)
      report.unchangedTurns = graded.filter(r => r.verdict === 'unchanged').map(r => r.round)
      if (!args.keep) {
        // 正确的删除接口是 deleteChat + chatId；deleteSession 不存在，早期版本用它导致会话堆积。
        // 这里必须核对返回值，只有真的删掉才写 cleaned: true。
        const cleanup = await page.evaluate(async (sid) => {
          try {
            const list = await fetch('/api/dsh-tavern/listSessions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
            const j = await list.json()
            const target = (j.sessions || []).find(s => s.sessionId === sid)
            if (!target || !target.chatId) return { removed: false, why: '找不到该会话的 chatId' }
            const r = await fetch('/api/dsh-tavern/deleteChat', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chatId: target.chatId }) })
            const out = await r.json()
            if (out && out.ok === false) return { removed: false, why: String(out.error || '接口拒绝') }
            return { removed: true, chatId: target.chatId }
          } catch (e) { return { removed: false, why: String((e && e.message) || e) } }
        }, sessionId)
        report.cleaned = cleanup.removed === true
        if (report.cleaned) forgetTestSession(sessionId)
        else report.cleanupError = cleanup.why || '清理未确认'
      }
    }
  } catch (e) {
    report.error = String((e && e.message) || e)
  } finally {
    await browser.close()
  }

  const json = JSON.stringify(report, null, 2)
  if (args.out) { fs.writeFileSync(args.out, json, 'utf8'); console.log('报告: ' + args.out) }
  else console.log(json)
  process.exit(report.error || report.ok === false ? 1 : 0)
}

main().catch(e => { console.error('FAILED: ' + ((e && e.message) || e)); process.exit(1) })