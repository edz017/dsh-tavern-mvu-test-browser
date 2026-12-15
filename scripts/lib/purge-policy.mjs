/**
 * 会话删除判据（唯一来源）
 *
 * 这个模块被 tavern-mvu-test.mjs 和 test-purge-rule.mjs 同时引用，
 * 所以测试验的就是真代码，不存在「测试里对了、实际不一样」的情况。
 *
 * 为什么单独抽出来：删除是唯一不可逆的操作，判据必须只有一个定义。
 */

export const TEST_INPUT_MARKERS = [
  '（我把咖啡放到她手边的桌角上。）',
  '（我在她旁边坐下。）',
  '（我在她对面坐下。）',
  '（第1轮',
  '（第2轮',
  '（第3轮',
  '（第4轮',
  '"示例卡，今天天气不错',
  '今天天气不错，陪我出去走一圈',
  '说实话，我有点在意你',
  '测试消息A',
]

export function looksLikeTestInput(text) {
  const value = String(text || '')
  if (value === '') return false
  return TEST_INPUT_MARKERS.some(marker => value.includes(marker))
}

/**
 * 账本是唯一的删除授权来源。
 *
 * 旧版用三条「特征猜测」判断一个会话是不是测试残留：账本命中 / 完全空白 /
 * 输入文本命中硬编码的测试语。后两条会误判——一个刚建还没输入的真实会话，
 * 长得和「空白测试局」一模一样；而「像测试语」只是文本相似，不是身份。
 *
 * 2026-11 有一次真实事故：清理逻辑把「改卡工作台」当成「没有游玩价值的测试局」，
 * 删掉了一个 110 轮的会话，靠版本链才救回来。教训不是「备份很重要」，
 * 而是「工具属性不能当价值判断，只有身份能」。
 *
 * 现在的规则只有一条：**账本里没有的 sessionId，永远不删。**
 */
export function isTestArtifact(session, { ledgerIds } = {}) {
  if (!ledgerIds || typeof ledgerIds.has !== 'function') return false
  if (!session || !session.sessionId) return false
  return ledgerIds.has(session.sessionId) === true
}

/**
 * 「看起来像测试、但不在账本」的可疑会话——只用来报告，绝不据此删除。
 * 用户看到清单后，逐个决定是否收编。
 */
export function looksLikeOrphanTest(session, sinceMs) {
  const preview = (session && session.preview) || {}
  const turns = Number(preview.turnCount) || 0
  const messages = Number(preview.messageCount) || 0
  const userText = String(preview.userText || '').trim()
  const replyText = String(preview.replyText || '').trim()
  const createdAt = Number(session && session.createdAt) || 0

  if (sinceMs && createdAt < sinceMs) return null
  // 空白局：开场没跑完，或跑完了但零输入零回复
  if (userText === '' && replyText === '' && turns === 0 && messages <= 1) return '空白局'
  // 测试语 + 轮次很少
  if (userText !== '' && looksLikeTestInput(userText) && turns <= 4) return '测试输入'
  return null
}

/** 从一组会话里挑出该删的（账本内）。 */
export function selectDeletable(sessions, ledgerIds) {
  return (Array.isArray(sessions) ? sessions : []).filter(s => isTestArtifact(s, { ledgerIds }))
}

/** 从一组会话里挑出可疑但无授权的（只上报）。 */
export function selectSuspects(sessions, ledgerIds, sinceMs) {
  return (Array.isArray(sessions) ? sessions : [])
    .map(s => ({ session: s, why: looksLikeOrphanTest(s, sinceMs) }))
    .filter(x => x.why && !isTestArtifact(x.session, { ledgerIds }))
    .map(x => ({
      sessionId: x.session.sessionId,
      cardPath: x.session.cardPath,
      why: x.why,
      turns: Number(x.session.preview && x.session.preview.turnCount) || 0,
      firstInput: String((x.session.preview && x.session.preview.userText) || '').slice(0, 40),
    }))
}
