# MVU 卡自动测试（浏览器版）

给 DSH 酒馆的改卡助手做**整卡**验证：正文生成对不对、变量有没有真的按 `[mvu_update]` 走、状态栏绑定填没填上。

做法是开一个无头浏览器，走和真人完全一样的游玩链路——点卡、发消息、等生成——然后从**服务端回执**读变量。

---

## 这东西解决什么问题

目前 DSH 酒馆的改卡助手**测不了 MVU 卡**：内置的自动测试工具碰到带 `<initvar>` 的卡会直接报错打回，而且没有开关能绕过去。

结果就是写卡、改卡、测卡这条路断在最后一步。每次改完都得手动开一局，玩几轮看看变量到底生不生效，费时又费神。

**这个工具把最后一步接上了。** 写卡、测卡、改卡一气呵成，全部交给改卡助手，不用再费劲手动开局看生不生效。

---

## 适合谁

**大批量通过资料写卡的人**
用一堆设定资料让助手批量生成人物卡。以前每张卡生成完只能靠肉眼扫，现在可以一次全测完，哪张的变量规则有问题立刻知道。

**从老酒馆迁移过来的人**
把 SillyTavern 的卡批量搬到 DSH 酒馆。搬完之后要给老卡补 MVU 结构，补得对不对，用这个工具验一遍。

**想调 MVU 数值的人**
觉得好感涨太快、太慢，或者某个阶段的转换时机不对。改完 `[mvu_update]` 规则，几十秒就能看到效果。

**要做 MVU 卡模板或规范的人**
手上有十几张卡要统一结构，想确认每张的 `<initvar>`、schema、状态栏绑定都合规。

---

## 不适合谁

**只想测正文文笔的**
工具把正文原样放进报告，写得好不好得你自己看，它不做评价。

**只关心变量数值、追求速度的**
用纯 Node 版。那个不用酒馆开着、不用浏览器，一轮 2 秒。本工具一轮 20–60 秒。

**要测配色、字体、间距这类视觉样式的人**
只有截图供人眼判断，工具不做断言。

**没装 Playwright / Chromium 的人**
这是硬前提。装不了就用纯 Node 版。

**期待"跑一次就得到确定结论"的人**
同样的卡、同样的输入，模型两次判断可能不同。`unchanged` 不等于卡坏了。

---

## 它能干什么

| 能力 | 说明 |
|---|---|
| 变量结算验证 | 读服务端 `mvuReceipts`，四态 `updated` / `unchanged` / `pending` / `error`；`pending` 不给结论 |
| 正文渲染验证 | 区分 markdown / html；html 卡正文在 `displayText` 而非 `text`，工具会自动取对 |
| 状态栏验证 | 统计绑定数量、模板残留、实际填充率（`filledBindings` / `emptyBindings`） |
| 非 MVU 卡 | 加 `--allow-plain` 走纯正文模式，`verdict` 标 `no-mvu` |
| 批量 | `tavern-parallel.mjs` 读清单逐张跑并汇总 |
| 截图 | 每轮留证，`--shot-full` 截整页 |
| 安全清理 | 会话账本 + 时间窗 + 轮次上限三重保护，先 `--dry-run` |

---

## 为什么能测（而不是绕闸门）

内置工具的判据是「这张卡需要浏览器脚本运行时」。本工具不绕这个判据，而是**真的提供一个浏览器**。

关键的一条：**变量只读服务端回执**，不读页面缓存。页面读数有三个机制性陷阱，用它算出的差量与真值对不上：

| 陷阱 | 表现 |
|---|---|
| clamp | 读不存在的楼层不返回空，而是回退到最近一次有效快照 |
| 空值窗口 | 结算后十几秒内读到的是空 |
| latest 滞后 | 生成刚完成时，`latest` 还指向前一层 |

服务端回执是按轮记录的账本：

```json
{ "turn": 2, "receipt": { "status": "updated",
    "changes": [{ "operation": "replace", "path": "/stat_data/好感", "before": "10", "after": "13" }] } }
```

---

## 安装

```bash
# 解压后进入目录
cd dsh-tavern-mvu-test-browser

# 装浏览器依赖
npm i playwright
npx playwright install chromium

# 看看能不能跑（需要酒馆开着）
node scripts/tavern-mvu-test.mjs --list
```

Playwright 解析顺序：环境变量 `PLAYWRIGHT_PATH` → 当前目录 `node_modules` → 脚本目录上溯五级 → 用户目录下的 `Playwright/node_modules`。

---

## 配置

### 1. 酒馆地址

默认 `http://127.0.0.1:3082`。换端口用：

```bash
node scripts/tavern-mvu-test.mjs --origin http://127.0.0.1:3083 --list
```

或设环境变量 `TAVERN_ORIGIN`。

### 2. 访问令牌

不用配。工具从 `~/.dsh/logs/tavern.log` 里读 `dsh web: ...?token=` 那一行。令牌随酒馆重启轮换，工具会逐条尝试。

日志路径不同时用 `TAVERN_LOG` 指定。

---

## 三种用法

### 一、列卡：看有哪些卡

```bash
node scripts/tavern-mvu-test.mjs --list
```

输出每张卡的路径与显示名。同名卡会各占一行，靠文件名区分。

### 二、测一张 MVU 卡

```bash
node scripts/tavern-mvu-test.mjs --card "你的卡名" --steps examples/steps/示例-两轮.json \
  --out out/report.json --shot shots/run.png
```

### 三、测非 MVU 卡 / 批量

```bash
# 纯正文模式
node scripts/tavern-mvu-test.mjs --card "你的卡名" --card-file <卡片文件名> --allow-plain \
  --steps examples/steps/示例-两轮.json --out out/report.json

# 批量
node scripts/tavern-parallel.mjs --config examples/cards-batch.json --parallel 1
```

`--parallel` 默认 1。同一酒馆实例并发发消息会抬高上游连接失败的概率。

---

## 怎么读报告

```json
{
  "ok": true,
  "mode": "mvu",
  "upstreamFailures": 0,
  "rounds": [{ "round": 1, "verdict": "updated",
    "delta": { "好感": { "from": "10", "to": "13" } },
    "attempts": [{ "attempt": 1, "ok": true }],
    "rendered": { "reply": { "mode": "markdown", "displayLength": 1002 },
      "statusViews": [{ "contentLength": 4306, "bindingCount": 6, "hasUnresolvedTemplate": false }],
      "statusDom": { "filledBindings": 7, "emptyBindings": 0 } } }],
  "cleaned": true
}
```

### 判读顺序

1. `ok` —— false 看 `reason`
2. `skippedInputs` —— 非空说明后面几轮**没跑**，别当测完了
3. `verdict` —— 见下表
4. `delta` —— 变量变化，前后值直接来自服务端
5. `rendered` —— 正文与状态栏
6. `cleaned` —— false 说明测试会话没删掉

| verdict | 含义 | 能否下结论 |
|---|---|---|
| `updated` | 变量真的变了 | 能 |
| `unchanged` | 本轮确实没变 | 能（合法结果） |
| `pending` | 结算没落地 | **不能** |
| `error` | 结算报错 | 能（是失败） |
| `no-mvu` | 纯正文卡 | 变量层不适用 |

三个容易误读的字段：

- `upstreamFailures` —— 重试过程中上游失败的次数。数字大是链路抖，**不是卡的缺陷**
- `attempts` —— 每轮试了几次。`attempt > 1` 才成功说明那条链路上游不稳
- `statusDom.emptyBindings` —— 状态栏绑定了却没填上值的数量，这条是真问题

---

## 卡有问题时改哪里

| 现象 | 改哪里 |
|---|---|
| 正文人设/口吻不对 | `description` / `first_mes` / `mes_example` / 世界书 |
| 该变没变（`unchanged` 但剧情该触发） | `[mvu_update]` 规则补"在什么剧情事实下怎么变" |
| 变了但值不合理 | `<initvar>` 初值与数值区间 |
| `hasUnresolvedTemplate: true` | 状态栏模板里有没替换的 `{{}}` |
| `emptyBindings > 0` | 绑定路径与初值变量名不一致 |
| `displayLength: 0` | 先看 `attempts` 与 `reason`，多半是上游失败或开场还在生成，不是渲染坏了 |

---

## 关于结果的波动

**同样输入，跑两次可能不同。** 变量变不变是模型按规则判断的，不是工具决定的。

- 单次结果不能当铁证，跑 2–3 轮看趋势
- `unchanged` 不等于卡坏了，可能是这轮剧情没触发
- 换模型可能得到不同结论，差别大说明规则写得太模糊

---

## 常见报错

| 报错 | 原因 | 处理 |
|---|---|---|
| 找不到带 token 地址 | 酒馆没运行 | 启动酒馆 |
| 所有 token 失效 | 酒馆重启过 | 重试；仍失败重开 Web 界面 |
| 不是 MVU 卡 | 该卡无 MVU 运行时 | 加 `--allow-plain` 只测正文 |
| 选卡失败 | 同名卡或弹窗未就绪 | 用 `--card-file` 指定文件名 |
| 卡片选择器没有卡片 | 网格未渲染 | 重试 |
| 发送按钮 25 秒内不可用 | composer 没挂上 | 重试 |
| 回执超时仍 pending | 结算排队或真卡住 | 加大 `--timeout` 重跑 |
| `Card has no identity` | 工作文件缺 `meta.id` | 补一个 `card-<12hex>` |
| `cannot get required service "llm"` | 开场还在生成就发了消息 | 加大 `--warmup` |

---

## 额外的清理工具

测试会话默认会自动删除。中途失败留下的残留：

```bash
node scripts/tavern-mvu-test.mjs --purge-tests --dry-run   # 先看
node scripts/tavern-mvu-test.mjs --purge-tests             # 再删
node scripts/tavern-mvu-test.mjs --purge-ids <id,id>       # 点名删（不看账本）
node scripts/tavern-mvu-test.mjs --adopt-orphans <id,id>   # 把确认过的账本外会话收编
```

判据只有一条：**账本里登记过的 sessionId 才删。** 账本外的一律不碰；看起来像测试残留但不在账本的，只报告，等你点名。

为什么用账本而不是认测试语：认特征会因为换文案失效，而 `--dry-run` 报"命中 0"看起来像没有残留，实际是认不出来。**特征会失效，身份不会。**

---

## 和纯 Node 方案的分工

| | 本工具（浏览器） | 纯 Node 版 |
|---|---|---|
| 变量谁算 | 真 MVU 内核（页面运行时） | 自己算（JSON Patch + schema 校验） |
| 要酒馆开着 | 要 | 不要 |
| 要浏览器 | 要 | 不要 |
| 一轮耗时 | 20–60 秒 | 2–3 秒 |
| 一次测几张卡 | 1 张 | 可批量全跑 |
| 能测正则美化 / 状态栏 / iframe | **能** | 不能 |
| 能测"MVU 内核本身算得对不对" | **能** | 不能（等价于是在测自己的实现） |

**改规则时用纯 Node 版，交付前用本工具。** 两条腿，不是二选一。

---

## 边界

- 只支持单实例串行
- `pending` 无法强制落地，只能等；等不到就明确标注，不给结论
- 视觉样式不做断言，只留截图
- 需要酒馆常驻
- 模型侧偶发畸形 tool-call，靠重试兜底，不是卡的缺陷

---

## 目录结构

```
dsh-tavern-mvu-test-browser/
  README.md
  LICENSE
  .gitignore
  scripts/
    tavern-mvu-test.mjs      主工具：开局 → 发输入 → 读正文/回执/状态栏 → 清理
    tavern-parallel.mjs      批量：读清单，逐张调用并汇总
  skill/
    SKILL.md                 给改卡助手看的技能卡
  examples/
    steps/示例-一轮.json      一轮输入示例
    steps/示例-两轮.json      两轮输入示例
    cards-batch.json         批量清单示例
    reports/示例-报告.json    报告样例
```

---

## 许可

非商业使用许可。个人使用、修改、分发、自用部署全部放开，保留署名即可；商用（出售、打包进付费产品、提供收费服务）需单独授权。详见 `LICENSE`。
