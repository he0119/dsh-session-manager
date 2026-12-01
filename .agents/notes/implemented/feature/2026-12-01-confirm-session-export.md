# Agent Note: 导出会话前确认

Status: implemented

## Problem

会话包会包含会话内容及关联附件。开始下载前，用户需要核对这次选了几条以及会带走哪些内容。

## Decision

「导出」打开确认弹窗，显示所选条数，并说明子智能体及附件会随包导出。用户确认后才请求打包。

## Alternatives considered

- 第一次点击就请求打包。用户没有机会在下载前核对所选条数。

## Consequences

取消后保留勾选，用户可以调整范围后再导出。
