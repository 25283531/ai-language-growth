# 发音评测预热（服务端）

日期：2026-11-29

## 问题

魔搭 Voice Studio 的发音评测模型存在明显冷启动。2026-11-29 在生产容器内用同一段公开课程音频连续调用两次 `/assess`：

| 调用 | 耗时 | 结果 |
| --- | --- | --- |
| 冷启动第一次 | 32,650 ms | score 96 |
| 紧接着第二次 | 1,755 ms | score 96 |

首句延迟主要来自远端模型冷启动，不是网络或接口协议问题。

## 触发方式

不新增 Android 版本，也不新增公开接口。服务端把现有请求当作启动信号：

- App 冷启动后的 `GET /api/v1/user/dashboard`：`app_launch`
- 开课时的 `POST /api/v1/lessons/start`：`lesson_start`

两个请求都必须带 `Authorization` 或 `Cookie` 才会触发，未认证的公网探测不调用供应商。触发是 fire-and-forget，不等待、不阻塞原请求。

## 预热内容与边界

- 只从 `curriculum_audio_clips` 读取 `kind=sentence`、`status=ready`、`speedTier=normal` 的公开课程音频，从最近生成的一批中挑文本最短的一条。生产数据里 `durationMs` 可能全部为空，不能用于过滤或排序。
- 绝不读取 `uploads/` 或其他儿童录音；预热不携带任何学习者身份。
- 不写 `learning_evidence`，不写用户 usage ledger。预热是平台运维动作，不是孩子的学习调用。
- Router 返回 `L0`（预算熔断）或 Mock 时跳过，不调用付费供应商。
- 进程内 5 分钟冷却；预热进行中合并重复触发。失败只写 warn 日志，不影响 dashboard / 开课。
- 多副本部署时各进程各自冷却；远端模型通常共享热度，重复预热成本有限，但不做跨进程分布式锁。

## 代码位置

- `services/backend/src/speech/pronunciation-warmup.service.ts`
- `services/backend/src/ai-gateway/ai-gateway.service.ts` 的 `warmPronunciation`
- `services/backend/src/main.ts` 的启动信号中间件
- `packages/ai-provider-sdk/src/vendor-modelscope.ts` 的 `supportsWarmup`

## 验证

离线回归：

```bash
npx tsx --tsconfig services/backend/tsconfig.json \
  --test services/backend/test/pronunciation-warmup.test.ts
```

生产验证时，带认证请求 dashboard 后等待预热完成，再观察第一句跟读耗时。2026-11-29
部署后实测：触发 dashboard 后首句评测 2,335 ms，紧接着第二次 1,948 ms；修复前未预热时
为 22,359 ms。成功日志为 `发音评测预热完成（app_launch）`，但生产 logger 默认只输出
warn/error，看不到成功日志时以实际首句耗时和供应商调用记录为准。

## 局限

- “启动 App”只能由 dashboard 请求推断，不是操作系统级进程启动事件；如果 App 启动后不走 dashboard，就不会触发。
- 如果模型在 5 分钟内被供应商回收，下一次启动可能仍会遇到冷启动；当前按“一次启动一次预热”控制成本优先。
- 多副本、供应商侧实例调度和模型驻留策略都会影响效果，需以生产实测为准。
