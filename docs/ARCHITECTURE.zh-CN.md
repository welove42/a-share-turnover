# 源码结构与开发

## 从哪里开始看

`src/app/extension.ts` 是唯一扩展入口，只负责创建功能、注册命令和回收资源。业务按功能放在 `features`；浏览器页面代码放在 `webviews`。

```text
src/
  app/                    扩展装配、旧版本提示、老板键
  core/
    network/              HTTP 请求、超时、取消和字符解码
    ui/                   老板键下的输入窗口管理
  features/
    ai/                   AI 请求、行情上下文、会话和本地历史
    turnover/             沪深成交额、同刻比较、风险和提醒
    watchlist/            自选、搜索、分组、拖拽、配色和涨跌提醒
      overseas/           港美股及美股盘前盘后
    charts/               图表数据源、标签页控制和 HTML 模板
    global-indices/       全球指数
    funds/                基金净值、估算及持仓收益
    commodities/          商品行情
    futures/              独立期货栏目及旧自选迁移，复用商品行情数据层
    sectors/              板块涨跌榜
    news/                 财经快讯
    reminders/            大事提醒、在线和内置日历
    temperature/          市场温度计算、当日记录和图表
    settings/             设置模型、校验、保存和页面模板
  shared/                 行情类型、技术指标、温度图计算
  webviews/
    ai-analysis/          右侧 AI 对话、历史和输入交互
    chart/                内置图表绘制和鼠标悬停
    settings/             设置页面交互
    temperature-chart/    温度走势图
    shared/               DOM 元素查找和浏览器公共工具
media/                    样式、图标和展示图片
scripts/                  构建与真实接口检查（TypeScript .cts）
test/                     离线回归测试和 VS Code 模拟环境（.cts）
dist/                     自动生成的 JavaScript，不提交 Git
```

每个功能里，`controller.ts` 管生命周期和交互，`data.ts` 或 `provider.ts` 管数据源，`view.ts` 生成页面或展示模型。简单模块不为分层而额外拆空文件。

## 两个运行环境

扩展主进程可访问 VS Code API、网络和安全存储。esbuild 将主入口及其依赖打包为 `dist/extension.js`，由扩展清单的 `main` 加载。开发时保留 source map 供 F5 调试。`tsc` 同时生成 `dist/app`、`dist/features` 等目录，供单元测试和接口检查使用。

Webview 只能使用浏览器 API，通过消息与主进程通信。esbuild 把六个页面及各自依赖分别打包到 `dist/webviews`。HTML 模板留在对应功能的 `view.ts`，CSS 留在 `media`。VSIX 只收录主进程入口和各页面的运行脚本。修改页面需要重新构建。

`shared` 不引用 VS Code 或 DOM，两端共用计算规则。金额统一以元计算、展示时转换为亿元；图表成交量统一为手；缺失数值使用 `null`，避免把无数据当作 0。

## 主要数据流

- 行情：数据源解析和验证 → 功能控制器更新缓存 → 状态栏、侧栏或图表。请求取消或代次变化后忽略旧结果。
- K线：`charts/kline-feed.ts` 由图表、列表和AI共享；东方财富、腾讯及适用品种的搜狐互为独立来源，最多两路请求，启动间隔750毫秒，前台优先。按来源冷却、按证券和周期缓存，分页锁定来源及复权口径；`live.ts` 用报价重建当前日K，并结合完整日线更新当前周/月K，不反复累加成交量。
- AI：选择对象 → 检查公开行情时效 → 模型按需调用工具 → 精简结果回传 → 流式回答 → 本机保存。历史恢复不调用 API；行情追问刷新基础数据，解释和续写复用对话。
- Agent：`ai/agent.ts` 管三次请求、六次查询、输出预算及超时，不设输入 token 硬上限；`agent-data.ts` 规划关键缺口并提供白名单查询、缓存和取消。自动补查与模型查询共用计数和去重，`get_market` 同时返回指数报价及市场广度。`agent-context.ts` 只去重复界面字段，保留完整证据；`protocol.ts` 处理 Responses 转换和能力降级。工具消息保留配对但仅存在本轮，完整用户对话仍存本机。
- 对话记忆：`conversation-memory.ts` 在旧问答约16,000 tokens或临近保存条数上限时增量摘要，摘要游标通过 SHA-256 绑定原文，近期三轮保留原文；失败保留尚未摘要的完整问答。阈值仅触发整理，不拒绝输入。滚动保存只移除摘要已覆盖的上下文。可见历史仍保留最近120条。
- 用户画像：`interests.ts` 聚合30天主动图表操作，去抖并按7天半衰期加权；`profile.ts` 保存明确偏好、逐股持仓和弱参考观察，提取须有用户原话，持仓等待确认。模型学习与摘要每轮各最多一次，不后台调用。`ai.profile.v1`、`ai.interests.v1`、`ai.interestSectors.v1` 和会话摘要均不注册云同步。
- 全局画像使用 `ai.profile.v1` 的 `schemaVersion: 2`，不含持仓或当前分析对象；股票成本和仓位迁入独立 `ai.positions.v1`，写入成功后才移除旧画像内持仓，均只留本机。`globalSummary` 跨股票聚合自选、浏览和已知板块，`focus` 仍仅描述本次对象，不作为另一份画像保存。
- 外围：`global-timing.ts` 标注纽约/东京/首尔常规时段和实际报价日期；`environment.ts` 每次外围查询更新全球指数、NQ/NK参考报价，失败保留原始时间。`AgentData.prepare` 的行情追问主动刷新全球与板块，解释术语不联网。现货和期货单列，来源更新时间不能冒充交易时间。
- 异动：`watchlist/alerts.ts` 的实际提醒事件交给 `activity.ts`，仅为A股设置未读角标、定位和行内高亮；清理旧港美股标记，保留各市场弹窗。支持本机恢复、跨日清理和老板键隐藏，不改变每日提醒去重规则。
- 多周期：`ai/technical-context.ts` 计算各周期摘要、已完成K线指标和同刻量比，`history-data.ts` 获取行业与全球指数历史。`prompt.ts` 只约束周期分工和输出；发送时去掉 UI 字段及重复日线，历史快照仍兼容旧版。
- 设置：页面发送消息 → 主进程验证 → 写入配置并通知功能。API Key 单独使用 SecretStorage，不写入设置或对话记录。
- 模型列表：`ai/models.ts` 仅向当前 API 前缀的 `/models` 发起带超时的请求；设置页 `model-picker.ts` 提供搜索和手填。获取列表不保存配置，不触发分析，取消或关闭页面后丢弃迟到结果。

## 开发命令

行情缓存通过 `context.globalState` 留在本机：`sharedKlineCacheV1` 保存最近40组K线及原获取时间，`sharedKlineCooldownV1` 保存来源冷却；`stockQuotes` 是自选报价，`stockListHistoryV1` 是列表趋势与均量历史。Windows 默认配置位于 `%APPDATA%/Code/User/globalStorage/state.vscdb`，自定义用户目录或配置文件会使用对应位置。不要直接删除整个数据库，它也包含其他扩展状态。

需要 Node.js 24。构建工具版本记录在 `package-lock.json`。

| 命令 | 用途 |
| --- | --- |
| `npm ci` | 安装锁定依赖 |
| `npm run typecheck` | 检查主进程与浏览器 TypeScript，不输出产物 |
| `npm run build` | 编译主进程并打包四个页面 |
| `npm test` | 先构建，再运行全部离线测试 |
| `npm run format` | 统一源码、脚本和测试格式 |
| `npm run package` | 先构建，再生成当前版本 VSIX |
| `npm run smoke:*` | 检查指定真实行情源，需要联网 |

F5 配置会先构建，再启动开发宿主。测试加载编译后的主进程和页面产物，以便发现导入路径、打包和消息处理问题。

## 修改时的约定

1. 新功能放入对应功能目录，入口只增加装配和命令。
2. 公共行情结构放 `shared/types.ts`，AI 会话和请求类型放 `features/ai/types.ts`。外部接口及动态设置在边界验证，字段缺失不可直接参与计算。
3. 注释解释单位、时区、缓存有效期、取消和并发约束，避免逐句翻译代码。不要把前端事件写进 HTML 模板。
4. 配置键、命令 ID、SecretStorage 和 Memento 键保持兼容；修改存储格式时明确迁移策略。
5. 更新 `CHANGELOG.md` 并通过测试。源码以 Git 管理，不再另存源码 ZIP。
6. **仅用户明确要求时打 Tag**。日常提交与本地打包不发布市场；已有标签不移动、不重打。
