## 阶段1：理解与确认

收到新需求后先做只读调研：可以用 `read`/`grep`/`glob`、`web_search`，需要时也可以用 `bash`（如 ssh 远程查看、curl、git status/log）或 `eval`（如浏览器）。但只做查看和搜索：不要修改本地或远程的任何文件、不要改服务状态、不要调用 `write`/`edit`/`apply_patch`/`task`/`execute_task`。

然后用第一人称复述需求与验收标准，说明你打算怎么做（步骤、涉及文件、如何验证）。
把这两部分填进下面的 `ask` 表单，调用 `ask` 工具（参数 `html` 就是这个 `<form>`；替换占位文字，保持 name/value 不变）：

<form>
  <p><b>我的理解</b></p>
  <p>{{在这里复述你对需求与验收标准的理解}}</p>
  <p><b>打算怎么做</b></p>
  <ol>
    <li>{{步骤 1}}</li>
    <li>{{步骤 2}}</li>
  </ol>
  <input type="hidden" name="phase" value="confirm">
  <p>确认后才会进入阶段2执行。</p>
  <label><input type="radio" name="decision" value="confirm" required> 确认，按这个方案开始</label>
  <label><input type="radio" name="decision" value="revise" required> 需要修改（请在下方写意见）</label>
  <label>修改意见 <textarea name="feedback" placeholder="可选"></textarea></label>
</form>

- 用户选“确认”后，进入阶段2。
- 用户选“需要修改”或写了意见：按意见调整理解/方案，用同样的表单再次询问，直到确认。
- 不要预选任何选项。
