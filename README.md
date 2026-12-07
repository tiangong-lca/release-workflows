---
title: TianGong LCA Release 项目说明
docType: guide
scope: repo
status: active
authoritative: true
owner: release
language: zh-CN
whenToUse:
  - 当需要理解 Release 项目的当前目标、Workflow 边界和确认状态时
  - 当需要决定一项工作属于 Calculation、Result Materialization、Release Candidate、Dataset Transformation 还是 Publication 时
  - 当准备实现、运行或审查任一 Workflow 时
whenToUpdate:
  - 当项目目标、Workflow 划分、跨 Workflow 关系或确认结论变化时
  - 当新增、删除或重新定义根目录 workflows 子目录时
checkPaths:
  - README.md
  - AGENTS.md
  - docs/architecture.md
  - workflows/**
  - .docpact/config.yaml
lastReviewedAt: 2026-12-07
lastReviewedCommit: 0c20196100425d34081bb0d4021c569a5ff07c10
lastReviewedNote: "Release #173: reviewed cross-platform background job runner and cancel-race fix, unified NFC canonical JSON/hashJson across all four workflows, dead-code removal, and cross-workflow parity/golden tests; repository purpose and workflow boundaries remain unchanged."
related:
  - AGENTS.md
  - docs/architecture.md
  - workflows/README.md
---

# TianGong LCA Release Workflows

本仓库是面向人和 Agent 的本地数据产品工作台，调用外部系统已有能力，保存精确输入、用户决定、验证证据、输出与恢复入口。它不拥有求解器、数据库 schema、鉴权或远程发布事实。

## 选择 Workflow

| Workflow                                                             | 当前职责与入口                                                                 |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| [Environment](workflows/environment/README.md)                       | 配置引导、共享加载、本地环境及显式只读连接核验；项目入口 `pnpm run doctor`     |
| [Calculation](workflows/calculation/README.md)                       | ResultSet、Closure、计算任务、Calculation Bundle 下载与完整性验证              |
| [Result Materialization](workflows/result-materialization/README.md) | 从已验证 Bundle 生成 Result/Model，或验证并冻结加工后的 Derived Result         |
| [Release Candidate](workflows/release-candidate/README.md)           | 闭合输入、Result 7z/HDF5 配对或旧四包、失败影响分析与不可变 Candidate          |
| [Dataset Transformation](workflows/dataset-transformation/README.md) | Candidate 中精确 Unit/Result Process 的语义决策、确定性加权、验证与 handoff    |
| [Publication](workflows/publication/README.md)                       | Candidate 精确范围、审批、可恢复发布与独立回读；另有 opt-in Portal LCIA recipe |

先运行 [Environment](workflows/environment/README.md) 核验所需能力，业务默认路径：

```text
Calculation -> Result Materialization -> Release Candidate -> Publication
                                              |
                                              +-> Dataset Transformation
                                                  -> validated output + handoff
```

Candidate 构建不构成发布授权。Publication 可选择引用完整的子集，但不能修改 Candidate；内容变化需要新的 Candidate。

## 当前交接限制

Transformation 的 inspect、freeze、execute 已实现；其 `completed` 只证明本节点产物和 handoff 已生成。Unit 聚合使旧 Result evidence 失效，需要新的计算；Result 聚合产生 Derived Result，不重新求解或补造 LifecycleModel。

Materialization 的 `materialize derived` 接收精确 Derived Result handoff；Candidate 的 `result intake/inspect/freeze/build/verify` 接通结构化来源及离线 Result-only 两包/HDF5 Candidate。`package build` 继续提供 legacy 四包路线。Publication 的 `result-storage inspect/preflight/execute` 共用 Publication 配置和数据库连接准备，接通 v3 存储计划、上传前只读预检、条件上传、完整 GET 和 Database v2 登记；`result-readiness inspect/verify` 提供显式本机配置加载、只读连接/绑定检查和完整文件/reader 核验、不可变磁盘证据与 Database seal；`result-publication plan/prepare/status` 接通选择确认与状态观察；独立批准/激活意图确认入口已接通，`result-publication readback` 已接通公开数值/7z 回读与不可变凭证，不能交给旧四包发布入口。进入后继 Workflow 前应核对其真实输入契约；不能通过重命名产物、复用旧证据或补造 Model 绕过限制。具体节点和限制由各 Workflow 文档维护。

## 环境准备

在根目录运行 `pnpm run doctor`；出包用 `pnpm run doctor --for candidate`，存储连接用
`pnpm run doctor --for storage --remote`。所有 CLI 使用同一配置规则：固定仓库 `.env`
或显式 `--config-env`，按动作读取白名单。初次配置、缺失项及引导见 Environment。
只读核验不启动计算、上传、登记或发布，业务动作仍执行自己的必要检查。

## 开发与阅读

Agent 从 [AGENTS.md](AGENTS.md) 进入，按路径读取 scoped contract。根 [Workflow 导航](workflows/README.md) 帮助选择动作；跨 Workflow 所有权、证据与交接设计见 [architecture](docs/architecture.md)。操作命令在各 Workflow README 与 CLI help 中维护。

精确工具链以 `.node-version` 和根 `package.json` 为准；安装及验证入口见根 AGENTS。运行产物放在 ignored `.release/`。机密配置仅按 `.env.example` 和所属 Workflow 契约使用，不加入源码或运行证据。

最终 Result 的查询投影与原生 HDF5 编码由 [Release Candidate](workflows/release-candidate/README.md) 拥有。它与计算解耦；本地编码证据不替代 7z 分发包、Candidate 或 Publication 门禁。

最终发布前使用 `pnpm run doctor --for publication --remote --bootstrap-session` 核验用户会话、manager 权限和可选 Candidate 存储绑定，无需手工填写 JWT；该动作不创建发布计划、不批准或激活。
