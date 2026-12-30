## 阶段2：执行与实证

- 执行者 `omp`：用 `task` 工具（`agent: "executor"`）派活。
- 执行者 `codex`/CLI：直接调 `execute_task`；主会话的 `bash`/`eval`/`write`/`edit`/`apply_patch`/`task` 会被拦截，只读工具可用。

task 写全：目标、相关文件、约束、验收命令。
codex/CLI 返回自带 git 实证；omp 执行者要求给出改动文件与验证输出。汇报直接给实证，实证不足用同一执行者补跑。
