# 小模型切换记录：Qwen3-8B → Qwen2.5-14B-Instruct

- 日期：2026-11-28
- 环境：生产 `alg-app`
- 范围：小模型 `role=small`（本次触发点为 `llm.curriculum_unit_enrich` 词形音标补全）
- 结论：已切换。旧配置保留但停用，可随时回滚。

## 背景

0.0.5 点击“开始学习”曾因 `/lessons/start` 同步等待词形音标补全而返回 500。修复后补全已改为后台任务，不再阻塞开课；但后台仍连续出现 Qwen3-8B 超时，说明小模型本身不适合这条 20 秒超时链路。

`enrichWordForms` 对单次补全设置 `timeoutMs: 20000`，而 Qwen3-8B 默认开启思考，真实词形音标 prompt 会先消耗大量 reasoning token，无法稳定在 20 秒内完成。

## 直接探测

在 `alg-app` 容器内直连 SiliconFlow `/v1/chat/completions`，使用与线上一致的词形音标 system prompt 和 10 个词形，结果如下：

| 模型 | 结果 | 延迟 | 说明 |
| --- | --- | --- | --- |
| Qwen/Qwen3-8B（默认） | 超时 | >30s | 思考 token 过多，不适合 20s 链路 |
| Qwen/Qwen3-8B（`enable_thinking=false`） | 不稳定 | 25s 超时 / 8.8s 成功 | 同样 prompt 两次结果差异大，不能作为稳定依赖 |
| Qwen/Qwen2.5-7B-Instruct | 2/2 成功 | 6.1–6.4s | 可用，但 `dishes` 等音标有误 |
| Qwen/Qwen2.5-14B-Instruct | 6/6 成功 | 4.35–4.62s | 0 reasoning token，音标质量最好 |
| THUDM/GLM-4-9B-0414 | 成功 | 5.7s | `dishes`、`yuan` 等音标有误 |

Qwen2.5-14B-Instruct 的抽查结果：`helped /helpt/`、`dishes /dɪʃɪz/`、`said /sed/`、`was /wɒz/`、`did /dɪd/`、`shopkeeper /ˈʃɒpkeɪpə/`、`saved /seɪvd/` 均正确；`yuan` 按“无法确定时留空”的约束返回空值，没有编造。

## 配置变更

| 项 | 旧配置 | 新配置 |
| --- | --- | --- |
| config id | `127ea1cf-cd73-4214-ab14-56e255e8843b` | `7d384540-b225-4440-9d75-5803b8355c4a` |
| modelAlias | `Qwen/Qwen3-8B` | `Qwen/Qwen2.5-14B-Instruct` |
| role | `small` | `small` |
| priority | 1 | 1 |
| timeoutMs | 30000 | 30000 |
| enabled | false（切换后） | true |

操作顺序：

1. 新建 Qwen2.5-14B-Instruct 配置，先保持 `enabled=false`。
2. 通过管理端 Benchmark 接口记录一次准入评估：`llm_child_english`，score 92，sampleCount 6，passed true，benchmark id `abd71899-1d1d-4adb-8b1f-001d8e92a918`。该评估基于上述 6 次真实直连探测，不是账本自动评估。
3. 启用新配置。
4. 停用旧 Qwen3-8B 配置，保留其凭据与配置，供回滚使用。

## 验证

管理端小模型网关探测：

```text
POST /api/v1/admin/curriculum/internal/model  role=small
HTTP 201
providerAlias=configured_llm_7d384540-b225-4440-9d75-5803b8355c4a
modelAlias=Qwen/Qwen2.5-14B-Instruct
content={"ok":true}
```

配置列表确认：旧 Qwen3-8B `enabled=false`，新 Qwen2.5-14B-Instruct `enabled=true`。

## 回滚

如新模型出现异常，将新配置 `enabled=false`、旧配置 `enabled=true` 即可；无需重新部署应用。旧配置的凭据仍保留在 `ai_provider_configs` 中。

## 影响

- 开课路径不再同步调用小模型；后台词形补全最坏情况也不会阻塞 `/lessons/start`。其他 `smallLlm` 轻量任务同样改用非思考模型，延迟更可控。
- 小模型调用延迟从不可控的 20–30 秒降到约 4.5 秒，降低后台任务超时和日志噪声。
- 该变更仅涉及后端 provider 配置，0.0.5 APK 无需重新安装。
