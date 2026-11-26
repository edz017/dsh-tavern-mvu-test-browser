#!/usr/bin/env node
/**
 * 批量跑卡：读一份 JSON 清单，逐张调用 tavern-mvu-test.mjs，最后汇总。
 *
 * 为什么要这个：主工具一次只跑一张卡，每次都要重新启动浏览器（约 15 秒）。
 * 三张卡串行手工敲命令既慢又容易漏参数。
 *
 * 并发要注意：同一个酒馆实例对同一会话是互斥的，多个浏览器同时发消息会抬高
 * 上游 TRANSPORT 的概率（实测并行时失败率明显上升）。所以 --parallel 默认 1，
 * 要开请在网络稳定时开，并盯住汇总里的 upstreamFailures。
 *
 * 用法：
 *   node tools/tavern-parallel.mjs --config out/cards-batch.json --parallel 1
 *
 * 清单格式（cards 数组，字段与命令参数同义）：
 *   { "cards": [
 *       { "name": "示例卡A", "file": "example-a", "steps": "out/steps-2.json" },
 *       { "name": "示例卡B", "file": "example-b", "steps": "out/steps-2.json" }
 *   ] }
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'

const argv = process.argv.slice(2)
const get = (flag, dflt) => { const i = argv.indexOf(flag); return i >= 0 ? argv[i + 1] : dflt }
const cfgPath = get('--config')
if (!cfgPath) { console.error('需要 --config <清单.json>'); process.exit(2) }
const parallel = Math.max(1, Math.min(4, Number(get('--parallel', '1')) || 1))
const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'))
const cards = Array.isArray(cfg) ? cfg : (cfg.cards || [])
if (!cards.length) { console.error('清单里没有卡'); process.exit(2) }

const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
const tool = path.join(here, 'tavern-mvu-test.mjs')

function runOne(card) {
  return new Promise(resolve => {
    const out = card.out || ('out/' + String(card.file).replace(/[\\/]/g, '_') + '.json')
    const args = [tool, '--card', card.name, '--card-file', card.file, '--steps', card.steps, '--out', out]
    if (card.index !== undefined && card.index !== null) args.push('--card-index', String(card.index))
    if (card.plain !== false) args.push('--allow-plain')
    if (card.shot !== false) args.push('--shot', card.shot || ('shots/' + String(card.file).replace(/[\\/]/g, '_') + '.png'), '--shot-full')
    args.push('--timeout', String(card.timeout || 180), '--warmup', String(card.warmup || 8000))
    const started = Date.now()
    const child = spawn(process.execPath, args, { stdio: 'inherit', cwd: process.cwd() })
    child.on('exit', code => {
      let summary = null
      try {
        const j = JSON.parse(fs.readFileSync(out, 'utf8'))
        summary = {
          ok: j.ok === true, card: j.card, mode: j.mode, cleaned: j.cleaned === true,
          upstreamFailures: j.upstreamFailures || 0, skippedInputs: j.skippedInputs || [],
          rounds: (j.rounds || []).map(r => ({
            round: r.round, ok: r.ok === true, verdict: r.verdict,
            len: r.rendered && r.rendered.reply ? r.rendered.reply.displayLength : 0,
          })),
        }
      } catch (e) { /* 子进程没产出报告 */ }
      resolve({ file: card.file, name: card.name, exit: code, seconds: Math.round((Date.now() - started) / 1000), out, summary })
    })
  })
}

const results = []
let cursor = 0
const workers = Array.from({ length: Math.min(parallel, cards.length) }, async () => {
  for (;;) {
    const index = cursor++
    if (index >= cards.length) return
    const r = await runOne(cards[index])
    results.push(r)
    const s = r.summary
    console.log('[done] ' + r.name + ' exit=' + r.exit + ' ' + r.seconds + 's' +
      (s ? ' ok=' + s.ok + ' 上游失败=' + s.upstreamFailures + ' 正文=' + s.rounds.map(x => x.len).join('/') : ' 无报告'))
  }
})
await Promise.all(workers)

const summaryPath = get('--summary', 'out/batch-summary.json')
fs.mkdirSync(path.dirname(summaryPath), { recursive: true })
fs.writeFileSync(summaryPath, JSON.stringify({
  at: new Date().toISOString(), parallel, count: results.length, results,
}, null, 2))
console.log('汇总: ' + summaryPath)
const bad = results.filter(r => r.exit !== 0 || !r.summary || !r.summary.ok)
if (bad.length) console.log('未通过: ' + bad.map(r => r.name).join('、'))
