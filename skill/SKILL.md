# SKILL · MVU 卡自动测试（浏览器版）

> 给卡片工作台里的改卡助手：改完卡之后，用它自己验证"这卡能不能跑、正文对不对、变量有没有真的变"。

## 什么时候用

**用**：
- 卡里有 MVU 结构（开场含 `<initvar>`，或世界书含 `[initvar]` / `[mvu_update]`），改完规则要验证
- 需要确认状态栏绑定没坏（`data-mvu` 填不上值就会显示空白）
- 需要看正文人设/口吻，但不想自己开一局

**不用**：
- 只想测文笔好坏——工具给正文，好坏要人看
- 只验证 `[mvu_update]` 规则本身、且追求速度——用不需要浏览器的纯 Node 路线，一轮 2 秒

## 前置检查

```bash
node <TOOL> --list
```

能列出卡片说明酒馆在跑、令牌可用。列不出来先让用户启动酒馆。

## 调用

```bash
# MVU 卡
node <TOOL> --card "<卡名>" --steps <步骤文件> --out <报告> [--shot <截图>]

# 非 MVU 卡（纯正文模式）
node <TOOL> --card "<卡名>" --card-file <文件名> --allow-plain --steps <步骤文件> --out <报告>

# 同名卡：给文件名，不要给索引
node <TOOL> --card "<卡名>" --card-file <文件名> --steps <步骤文件>
```

**步骤文件**按真实玩家操作写，不要写成指令：

```json
[
  "（我推门进来，把外套搭在椅背上。）\"我来了。\"",
  "（我在对面坐下，抬眼看向她。）\"今天怎么样？\""
]
```

2–4 轮为宜。`--timeout` 给 150–180 就够，有重试兜底，给太大只会在真卡住时白等。

## 怎么读结果

按顺序，不要跳步：

1. `ok` —— false 就看 `reason`
2. `skippedInputs` —— **有值说明后面的轮次根本没跑**，别当测完了
3. `verdict` —— 每轮的结论类型
4. `delta` —— 变量变化，前后值来自服务端
5. `rendered` —— 正文长度/模式、状态栏绑定、模板残留
6. `cleaned` —— false 说明测试会话没删掉，要提醒用户

| verdict | 含义 | 能否下结论 |
|---|---|---|
| `updated` | 变量真的变了 | 能 |
| `unchanged` | 本轮确实没变 | 能（合法） |
| `pending` | 结算没落地 | **不能** |
| `error` | 结算报错 | 能（是失败） |
| `no-mvu` | 纯正文卡 | 变量层不适用 |

辅助字段：`upstreamFailures` > 0 是链路抖，**不要写成卡的缺陷**；`attempts` 里 `attempt > 1` 才成功同样说明上游不稳；`statusDom.emptyBindings > 0` 才是真问题。

## 拿到结果之后改哪层

| 现象 | 改哪里 |
|---|---|
| 正文人设/口吻不对 | `description` / `first_mes` / `mes_example` / 世界书 |
| 该变没变（`unchanged` 但剧情该触发） | `[mvu_update]` 规则太模糊，补"什么剧情事实下怎么变" |
| 变了但值不合理 | `<initvar>` 初值与数值区间 |
| `hasUnresolvedTemplate: true` | 状态栏模板里有没替换的 `{{}}` |
| `emptyBindings > 0` | 绑定路径与初值变量名不一致 |
| `displayLength: 0` | 先看 `attempts` 与 `reason`：多半是上游失败或开场还在生成，不是渲染坏了 |

## 不要做的事

- **不要**把 `pending` 当通过
- **不要**用 `delta: {}` 反推"变量系统正常"，先确认是 `unchanged` 还是 `pending`
- **不要**在 `cleaned: false` 时不提醒用户
- **不要**凭截图断言"正文没问题"——截图只给视觉证据，正文质量要读 `rendered.reply.head`
- **不要**把 PNG 卡直接复制进卡目录，必须走导入接口
- **不要**猜清理接口名：是 `deleteChat` + `chatId`

## 清理

```bash
node <TOOL> --purge-tests --dry-run   # 先看会删哪些（只认账本）
node <TOOL> --purge-tests             # 确认后执行
node <TOOL> --purge-ids <id,id>       # 点名删（不看账本）
node <TOOL> --adopt-orphans <id,id>   # 收编账本外会话
```

**永远先 `--dry-run`。**

## 故障排查

| 报错 | 原因 | 处理 |
|---|---|---|
| 找不到带 token 地址 | 酒馆没运行 | 让用户启动酒馆 |
| 所有 token 失效 | 酒馆重启过 | 重试一次；仍失败让用户重开 |
| 不是 MVU 卡 | 该卡无 MVU 运行时 | 加 `--allow-plain` 只测正文 |
| 选卡失败 | 同名卡或弹窗未就绪 | 用 `--card-file` 指定文件名 |
| 发送按钮 25 秒内不可用 | composer 没挂上 | 重试；持续失败说明页面异常 |
| 回执超时仍 pending | 结算排队或真卡住 | 加大 `--timeout` 重跑；报告会写"仍在运行"还是"已空闲" |
| `cannot get required service "llm"` | 开场还在生成就发了消息 | 工具已内置预热；仍出现就加大 `--warmup` |
