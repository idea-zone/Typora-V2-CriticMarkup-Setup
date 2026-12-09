# Typora beta4 官方审阅页只读批注原型

适用 Windows `2.0.0-beta4+3ea25aa3ed78831494b43167379d5c8d94a333f5`。构建脚本先验证 Typora 可执行文件和原生 JS／CSS 的 SHA-256，再生成新的本地副本。原型只扩展内置「审阅」页的两处批注展示，复用 V2 的 Markdown 索引与线程解析。官方定位、解决和批量操作沿用原来的回调与范围。回复折叠和对应的原生回复行同时可见，以保留每行的原生操作。

## 构建与启动

项目根目录运行以下命令，输出路径中包含 `Launch.wsb`。打开该文件即可在 Windows Sandbox 内启动合成夹具。应用与夹具目录为只读映射，另有一个仅供客体写检查结果的目录。Windows Sandbox 中的 Typora 使用独立 Windows 用户环境。

```powershell
node .\src\experiments\native-review\prepare.mjs 'D:\P04Archive\aSoft\TyporaV2'
```

等待窗口打开。首次启动若出现欢迎页或许可提示，可用 Typora 自带的「Close」或「Not Now」关闭提示，再选择右侧详情栏的「审阅」。如果需要启用 CriticMarkup，点击官方页面内的启用按钮。检查独立批注、锚定批注、两条有相同正文的独立批注、替换的附评和无元数据的普通批注。关闭 Sandbox 即结束本次试验。

[验收文档](review-fixture.md) · [样式](prototype.css) · [批注投影](native-review.mjs)

## 自动化检查

```powershell
$env:TYPORA_PROTOTYPE_TEST_RENDERER = 'D:\P04Archive\aSoft\TyporaV2\Renderer\assets\index-qpuCYRhC.js'
node --test --test-isolation=none tests/native-review-prototype.test.mjs
```

自动化单元与集成测试覆盖源码精确匹配、同文批注、过期行、重复线程、将作者等字段作为文本显示及保留原生操作目标。隔离客体中的 [Check-Guest.ps1](Check-Guest.ps1) 使用 Windows 无障碍控件检查实际界面的作者、日期、类型与折叠入口。它只识别由本项目在 Sandbox 内创建的可执行文件和文档。
