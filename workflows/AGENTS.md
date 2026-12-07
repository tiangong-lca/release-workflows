---
title: Release Workflows Shared Contract
docType: contract
scope: workflows
status: active
authoritative: true
owner: release
language: zh-CN
whenToUse:
  - 当 Agent 在 workflows 下设计、实现或运行任一 Workflow 时
whenToUpdate:
  - 当所有 Workflow 共享的证据、权限、恢复或文档规则变化时
checkPaths:
  - workflows/**
lastReviewedAt: 2026-12-07
lastReviewedCommit: 0c20196100425d34081bb0d4021c569a5ff07c10
lastReviewedNote: "Release #173: reviewed cross-platform background job runner and cancel-race fix, unified NFC canonical JSON/hashJson across all four workflows, dead-code removal, and cross-workflow parity/golden tests; shared workflow evidence, authorization, and recovery invariants remain unchanged."
related:
  - ../AGENTS.md
  - ../README.md
---

# Workflows 共享契约

Workflow 拥有完整工作包：目标、输入输出、用户决定、确定性证据、外部能力、恢复以及其实现和测试。共享规则在此维护；具体命令、默认值和 recipe 由各目录契约拥有。

## 执行与恢复

- 先 inspect 精确资源和已有证据，再选择动作；不默认从第一步重跑。
- 远程系统拥有远程状态。本地只保存观察、引用和证据，不用旧摘要替代新查询。
- 证据只有在覆盖范围、依赖、hash 与有效期匹配时才能复用；失败不自动使无依赖节点失效。
- 重试停留在同一可恢复节点，或基于新信息创建新节点；不将不确定的远程结果当作可安全重试。
- 本节点完成、生成 handoff、接收端支持和用户授权是四件事。进入后继前读取其输入契约；缺能力则报告 blocker，不修改产物类型以绕过检查。
- stdout 只返回有界摘要与引用；产物写文件或对象存储。CLI 指定的回复模板用于表达，不能覆盖真实状态。

## 用户决定与授权

创建/采用业务对象、耗时计算或远程副作用、Transformation 语义和权重、Candidate 内容及发布动作须有对应用户决定；不能把推荐、默认值、导航或先前不相关授权当作本次决定。

Candidate 成功冻结后不可原地修改。Publication 可规划引用完整的子集；内容变化应生成绑定父 Candidate 的新产物。精确审批及独立回读按 [Publication 契约](publication/AGENTS.md) 执行；Candidate dataset 与 Portal LCIA 是独立 recipe，不混用授权。

## 外部能力与数据面

- 不修改其他仓库或导入其内部源码；控制面调用公开 actor-scoped API/CLI。
- 所属 Workflow 可通过受控 adapter 使用 ignored `.env` 数据库/S3 配置；SQL 参数化、有界并声明读写模式。canonical 写入须同时具备 Workflow 契约和用户明确授权；批量写入采用 staging、验证及原子提升边界。
- 不输出或持久化用户凭据，不以解码 claims 判定权限；不把数据库/S3/Supabase secret 放入命令参数、日志或证据。signed URL 不持久化。
- 外部能力不足时报告明确 blocker；transport success 不证明 domain validity 或发布完成。

## 维护与验证

所有 JavaScript/MJS Workflow 共用根 pnpm workspace 和唯一 pnpm lockfile；仅从仓库根 frozen install。业务代码、schema、fixture 和测试留在所属 Workflow；根 `test/` 只负责仓库工具链/跨 Workflow 自动化契约。

各 Workflow 的精确 Node engine 必须与根 `.node-version`、根 manifest 和 CI 选择一致。依赖包的 `engines` 声明不作为安装硬门禁；运行时或依赖更新仍须通过所选 Node 上的 frozen install 与完整 `prepush:gate`，不降低业务验证。

每个 Workflow 的 AGENTS 维护执行红线及触发式阅读入口，README 维护当前操作与限制。源码、schema、配置和测试解释当前可执行行为；文档与实现冲突时应显式修正，不能擅自改变授权或业务语义。任务进度、历史验收和临时 workaround 不累计为常驻规则。

## 共享环境准备

Environment 拥有配置加载、能力检查和配置引导。独立 CLI 默认读取固定仓库 `.env`，
`--config-env` 可覆盖；纯加载器不修改输入，CLI 仅应用当前动作白名单到自身进程。
非空进程值与文件冲突拒绝，配置路径随后继命令传递；不扫描其他目录或自动发现凭据。
离线处理不消费数据库/用户配置；actor-only 不消费数据面配置。默认只读核验不登录；显式 actor 核验可用 `--remote --bootstrap-session` 获取进程内用户会话，
不会运行业务计算或发布动作，执行时的动态权限和输入检查继续由所属 Workflow 实施。

## 最终结果查询编码

Candidate 内的最终 Result 投影和原生 HDF5 编码器拥有生成逻辑，Worker 查询服务继续拥有读取。编码只消费冻结标准内容及精确依赖，不从父 Bundle 替换加工后数值；本地 encoding receipt 不等于配对 Candidate 或发布批准。既有 Calculation v1 bridge 在消费者迁移前保留其原契约。

最终 Result v3 的非公开对象上传、完整 GET 回读及 Database v2 存储登记属于
Publication 的独立数据面 adapter；它只消费冻结 Candidate，不移动生成器、不
重算内容、不写 state 120，也不取得 actor 批准或 current 激活权限。具体边界与
恢复规则由 `publication/AGENTS.md` 维护。

最终 Result 的私有 reader 验证由 Publication 消费冻结 final input 和 Candidate，
与存储登记、后继数据库 readiness seal/actor approval 分开。单个 Result probe 成功
不等于发布范围全部合格，也不自动授权激活；精确调用边界见 Publication 契约。

Publication 的 storage/readiness 复用 Environment 共享配置加载和数据库连接准备。storage 的
`preflight` 只读检查数据库，`execute` 在上传/登记前自动执行同样预检；readiness
继续由 `inspect` 只读观察、`verify` 登记完整文件与 reader 数值证据。
默认配置和显式覆盖遵循 Environment；会话 bootstrap 由最终 Publication/readiness 显式启用，不扩展 actor
批准/激活的凭据契约。通用运行代码纳入 Publication，`.release/` 只保留本机文件和证据。
