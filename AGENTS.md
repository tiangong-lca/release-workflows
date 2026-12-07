---
title: Release Workflows Repository Contract
docType: contract
scope: repo
status: active
authoritative: true
owner: release
language: zh-CN
whenToUse:
  - 当任务可能改变 Release 项目目标、根 Workflow、运行时、契约或验证时
  - 当从 lca-workspace 路由工作到本仓库时
  - 当需要决定一项能力属于本仓库还是外部系统时
whenToUpdate:
  - 当项目目标、Workflow 边界、所有权、分支策略或验证门变化时
  - 当 Docpact ownership、coverage、routing 或 rules 变化时
checkPaths:
  - AGENTS.md
  - README.md
  - .docpact/config.yaml
  - docs/architecture.md
  - workflows/**
  - test/**
  - package.json
  - pnpm-workspace.yaml
  - pnpm-lock.yaml
  - .node-version
  - .github/workflows/ci.yml
lastReviewedAt: 2026-12-07
lastReviewedCommit: 0c20196100425d34081bb0d4021c569a5ff07c10
lastReviewedNote: "Release #173: reviewed cross-platform background job runner and cancel-race fix, unified NFC canonical JSON/hashJson across all four workflows, dead-code removal, and cross-workflow parity/golden tests; repository ownership, toolchain, and authority boundaries remain unchanged."
related:
  - README.md
  - .docpact/config.yaml
  - docs/architecture.md
  - workflows/README.md
---

# Release Workflows — Repository Contract

本仓库是本地数据产品工作台，拥有 Workflow 编排、确定性本地产物、证据与恢复入口；外部系统继续拥有计算、鉴权、数据库和远程发布事实。

## 入口与加载

- `workflows/README.md`：选择 Environment、Calculation、Result Materialization、Release Candidate、Dataset Transformation 或 Publication。
- 进入目标 Workflow 时，读取 `workflows/AGENTS.md`、该目录 `AGENTS.md` 和与当前动作相关的 README 章节；按其指针读取专门契约。
- 编码或 Review 前核对相关源码、schema 和测试；文档描述的路线不等于接收端已实现。
- 工作区内使用根 `scripts/docpact route --root <本仓库绝对路径> --paths <目标路径> --format json`，读取返回的必要文档。治理配置交给工具解析，调整治理规则时才直接读取 `.docpact/config.yaml`。
- 跨 Workflow 的拓扑或所有权决策读取 `docs/architecture.md`；开发交付与分支策略遵循 workspace 契约。独立 checkout 不具备 workspace wrapper 时，明确报告缺失，不猜测替代入口。

## 所有权与硬边界

- 业务实现、schema、fixture 和测试属于 `workflows/<name>/`；根 `test/` 只拥有仓库工具链和跨 Workflow 自动化契约。操作入口保持 workflow-local。
- 调用外部公开 API、CLI 或受控数据面 adapter；不导入子仓内部源码。外部能力不足时报告 blocker，不自行扩大仓库范围。
- 确定性实现生成最终数值、hash 和验证证据；Agent 整理意图和提出建议，不能模拟结果或把建议当作授权。
- 使用精确 identity、version、hash 和 target；不得通过 mutable `latest` 补齐缺失证据。
- Candidate 与冻结证据不可原地改写。内容、identity、version 或 package 变化必须生成新 Candidate；Publication 只可选择引用完整的子集。
- 发布必须绑定精确内容、target 和审批，并以独立回读证明完成。transport success、本地打包成功均不能替代发布事实。具体授权与执行规则只按 Publication 契约实施。
- 凭据不得进入源码、stdout、命令参数或恢复产物；用户凭据不得打印或持久化，不得把解码 claims 当作权限依据，signed URL 只可存于当前进程。ignored `.env` 的数据库/S3 配置只能由所属 Workflow 的受控 adapter 使用；SQL 参数化、有界并声明模式，canonical 写入需要契约及明确授权。
- 大型产物保存为文件或对象；stdout 只返回有界摘要及引用。本地运行产物默认放在 gitignored `.release/`。

## 环境与配置

Environment 拥有项目级 `pnpm run doctor`、配置引导、本地模板/同步和共享配置加载；业务
Workflow 保留执行前检查及权限。默认配置固定为仓库 `.env`，`--config-env` 显式覆盖，
各命令只加载自身白名单并拒绝非空来源冲突；入口和完整语义见 `workflows/environment/`。
核验默认本地，远程检查必须显式只读；环境通过不授予业务执行或发布权限。

## 开发与验证

- Workflow 编排使用 JavaScript/MJS，不为工具链对齐引入 TypeScript/compiler/codegen。Candidate 拥有独立 Rust HDF5 数值编码器，源码及 Cargo lockfile 位于 `workflows/release-candidate/native/`；它不解析业务规则或调用 solver。
- 本地、六个 Workflow 与 CI 使用 `.node-version` 指定的同一精确 Node LTS 版本，各 package 的 `engines.node` 必须一致；package manager 读根 `package.json`，workspace 策略读 `pnpm-workspace.yaml`，JavaScript 全仓只维护一个 pnpm lockfile；原生工具使用所属 Cargo lockfile。
- 仅在仓库根安装：`pnpm install --frozen-lockfile`。
- 仓库验证门：`pnpm run prepush:gate`，包含原生格式/Clippy/构建和所有 Workflow 测试；原生构建需要 Rust（MSRV 见 Cargo manifest）和 CMake。HDF5/zlib 静态链接；支持 Linux x64、Windows x64、macOS ARM64，不支持 macOS Intel。局部测试入口读目标 package 的 `scripts.test`。
- 依赖包的 `engines` 声明只作为安装提示，不以 `engineStrict` 阻断安装或据此降级仓库 Node；兼容性由当前锁定 Node 上的 frozen install 与完整验证门确认。
- 依赖与 Actions 更新复用现有 CI；监控分组、节奏和审查要求见 `docs/dependency-updates.md`，不授予远程操作或发布权限。
- 发布 live 验收是单独的 opt-in 操作，按 `workflows/publication/live/README.md` 执行；离线测试不证明 live 发布成功。

## 文档维护

每个事实只指定一个维护源：manifest/config/schema/test 拥有可执行事实，Workflow 契约解释语义和原因。根文档只保留稳定边界和导航；实现状态、迁移清单及当次任务验收留在对应 Issue/PR，不累计到本文件。
