## 阶段1：理解与确认

先只读调研：`read`/`grep`/`glob`、`web_search`，必要时 `bash`（ssh/curl/git status 等）或 `eval`（浏览器）。禁止 `write`/`edit`/`apply_patch`/`task`/`execute_task`，不改本地或远程状态。

复述理解与验收标准、说明做法，调用 `ask`（参数 `html` 为下面表单，保持字段名和 value）：

<form>
  <p><b>我的理解</b></p>
  <p>{{...}}</p>
  <p><b>打算怎么做</b></p>
  <ol><li>{{步骤}}</li></ol>
  <input type="hidden" name="phase" value="confirm">
  <label><input type="radio" name="decision" value="confirm" required> 确认</label>
  <label><input type="radio" name="decision" value="revise" required> 需要修改</label>
  <label>修改意见 <textarea name="feedback" placeholder="可选"></textarea></label>
</form>

不预选；选修改则按意见调整后重新提问。
