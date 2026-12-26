# Agent Note: 补标签的工作流也管 fork 来的 PR

Status: implemented

## Problem

Release 日志按标签分节，标签由工作流按 PR 标题补上。外部贡献者从 fork 开的 PR，GitHub 在
`pull_request` 事件里只给只读权限，补标签那一步必然失败：PR 上挂着一个与代码无关的红色检查，
合并之后那条改动还会落进 Release 日志的「其它改动」。

## Decision

`.github/workflows/autolabeler.yml` 用 `pull_request_target` 触发。这个事件对 fork 来的 PR 也给
写权限，跑的是目标分支上的工作流文件，PR 改不了它要执行的内容。

写权限带来一条硬约束：这个工作流不许取出或执行 PR 里的代码。它只有一步，交给 autolabeler 读标题与
分支名去匹配正则；权限也只开 `contents: read` 与 `pull-requests: write`。以后要加需要 PR 代码的
步骤，放进 `ci.yml`（那里是 `pull_request`，对 fork 只读），不放这里。

## Alternatives considered

- 保持 `pull_request`，由维护者手动给 fork 的 PR 打标签。红色检查还在，而且漏打一次，Release 日志就
  分错一节。
- 同时挂 `pull_request` 与 `pull_request_target`。同仓库的 PR 会跑两遍，fork 的那一半照旧失败。
- 给工作流配一枚有写权限的个人令牌。fork 触发的 `pull_request` 读不到仓库密钥，配了也用不上。

## Consequences

fork 与同仓库的 PR 走同一条路。改这个工作流时，改动要合进 main 之后才生效，在 PR 里看不到新版本的
运行结果。
