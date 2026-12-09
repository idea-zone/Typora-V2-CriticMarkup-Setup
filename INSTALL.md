# CriticMarkup 1.2.0 安装与复现

适用环境为 **Typora 2.0.0-beta4，Windows x64**。内置「审阅」的本地适配对应 `2.0.0-beta4+3ea25aa3ed78831494b43167379d5c8d94a333f5` 及下列原厂文件指纹。请先完整解压 ZIP，从包含本说明的目录执行命令。PowerShell 命令中的安装目录是示例，需填入测试机上原厂 Typora 的实际目录。

| 内容 | 位置 |
|---|---|
| 可在 Typora 安装的扩展 | [bug320.criticmarkup-1.2.0.typora-extension](install/bug320.criticmarkup-1.2.0.typora-extension) |
| 扩展、探针、正文样式、宿主适配及打包源码 | [src](source/src/) |
| 自动化用例和合成夹具 | [tests](source/tests/) |
| 审阅演示文档 | [Review-demo.md](examples/Review-demo.md) |
| 附件内文件的校验清单 | [SHA256SUMS.txt](SHA256SUMS.txt) |

## 使用原厂 Typora 查看独立「审批」

1. 启动原厂 Typora，从「设置 → 扩展 → 从文件安装」选择 [CriticMarkup 1.2.0](install/bug320.criticmarkup-1.2.0.typora-extension)。按提示启用扩展。若要试写，从扩展权限界面授予文档写入权限，在 CriticMarkup 配置中启用「实验性选区写入」，再重新加载扩展。
2. 在 Markdown 语法设置中启用 Review Marks。试用高亮脚注时同时检查高亮和脚注语法已启用。打开 [演示文档](examples/Review-demo.md) 的一份副本，从详情侧栏选择扩展的「审批」。可查看搜索、五档筛选、按消息定位、行内表单和性能诊断。直接打开内置「审阅」可查看原厂页面，作为演示对照。
3. 若安装对话框不可用，可将安装包当作 ZIP 解开，将其包内文件放入 Typora 用户配置的 `Extensions\bug320.criticmarkup\`，使扩展清单位于该目录根部。Windows beta4 的默认扩展根目录是 `%USERPROFILE%\.config\Typora\Extensions\`。已有同名扩展时先用 Typora 的扩展管理入口停用并处理旧版本。随后重启 Typora，在扩展设置核对版本和权限。

## 查看内置「审阅」的增强效果

这一部分用于在专用测试副本中复现早期内置页方案。适配源码会读取测试机上的原厂资源，按指纹校验并生成两份替换文件。运行此步骤需要 Node.js 24 和对测试副本目录的写权限。请先保存演示文档并退出该 Typora 实例。建议使用独立用户配置或测试机器，便于同时观察两条路线。

| 原厂文件相对于安装目录的路径 | SHA-256 |
|---|---|
| `Typora.exe` | `7F463A8C4F762B61C276CDA71F3FB87C4871D1753B417A83744D98DE5F8E7672` |
| `Renderer\assets\index-qpuCYRhC.js` | `146EF532A2405CEB99A90A4F616CFB74DE84949B6787B9758389DE5267D48E7D` |
| `Renderer\assets\win-CFJDRlQX.css` | `FBE51B64C3F99EB036C1A093E992CC49731169BF15F6AD45A6357A078C5C9E4A` |

首先查询状态。`original` 表示安装资源匹配原厂输入。`switchable` 表示已经使用本附件源码生成的适配。其他结果请先核对是否选中了同构建的原厂副本。

```powershell
$typoraDir = 'C:\Typora-beta4-review\Typora'
node .\source\src\experiments\native-review\manage.mjs status $typoraDir
```

状态为 `original` 时应用适配，然后查询结果。脚本备份原厂 JS 和 CSS 至测试副本下的 `CriticMarkup-native-review-original-beta4\`，随后替换上述 JS 与 CSS，成功时返回 `switchable`。

```powershell
node .\source\src\experiments\native-review\manage.mjs enable $typoraDir
node .\source\src\experiments\native-review\manage.mjs status $typoraDir
```

启动测试副本，启用扩展及配置中的「增强官方审阅页」，打开演示文档的内置「审阅」。可对照固定工具栏、卡片、搜索、分类、回复树及修改／标记模式。在内置页可编辑原批注和追加回复。逐条编辑回复与「刷新审阅面板」命令由独立「审批」提供。关闭「增强官方审阅页」即可在当前适配中使用原生组件。

要恢复原厂资源，退出测试副本后运行以下命令。恢复成功后状态应为 `original`，两份渲染资源应匹配上表指纹。

```powershell
node .\source\src\experiments\native-review\manage.mjs disable $typoraDir
node .\source\src\experiments\native-review\manage.mjs status $typoraDir
```

## 查看正文编号、底色与气泡

正文外观使用 Typora 的用户样式目录。先在扩展设置中启用「渲染增强」，需要看高亮脚注气泡时再启用「识别高亮脚注为批注」。在用于试用的 Windows 用户下运行一次样式同步，然后切回编辑器。

```powershell
& .\source\src\Sync-ReviewStyle.ps1 -RefreshEditorStyle
```

同步程序在用户样式中维护 CriticMarkup 的专用区段。调整开关后可再同步一次，关闭渲染增强后按同样方式应用设置。如需持续联动，可查看 [Windows 样式同步安装脚本](source/src/Install-ReviewStyleSync.ps1)，它会为该用户创建登录启动快捷方式。脚注跳转、正文选择及编辑继续通过 Typora 自带机制运行。

## 演示检查清单

- 在独立「审批」和增强「审阅」中查看新增、删除、替换、高亮、批注五类项目。正文样式启用后查看连续编号、背景色、批注气泡及高亮附评的共享编号。
- 用「延期」或「预算」检索并切换五档筛选，检查匹配的章节、折叠回复、批注类型与已处理记录。批量范围按全文待处理修订计算。
- 逐条点选回复、在独立页修改某条回复，检查相邻消息和引用。打开高亮脚注的只读卡片并定位，高亮后的脚注仍可通过原生入口跳转。
- 在表格单元格中试输入 `左|右` 批注，检查源码中的 `\|` 和保存重开后的分列。对演示副本试做接受／拒绝，检查修改和标记两种结果，以及撤销／重做。

## 从附件源码构建和运行测试

在 PowerShell 中进入解压后的 `source`，用随附的 [打包脚本](source/src/package.ps1) 构建。测试时将环境变量指向原厂 beta4 的渲染器文件，也可以使用适配脚本保留的同名原厂备份。

```powershell
Set-Location .\source
& .\src\package.ps1 -OutDir .\dist
$stockTyporaDir = 'C:\Typora-beta4-stock\Typora'
$env:TYPORA_PROTOTYPE_TEST_RENDERER = Join-Path $stockTyporaDir 'Renderer\assets\index-qpuCYRhC.js'
node --test --test-isolation=none --test-reporter=tap 'tests/*.test.mjs'
```

[扩展包](install/bug320.criticmarkup-1.2.0.typora-extension) 的 SHA-256 为 `AFAE8E945C1F87F42FB5639FCC8FEBF714D9DD3FAA57B6A1A350D617001F5608`。发行包及源码均保留 [MIT 许可](source/src/extension/LICENSE)、[第三方声明](source/src/extension/THIRD_PARTY_NOTICES.md) 和 [图标许可](source/src/extension/views/icons/LICENSE.txt)。`source/tests/` 的历史桌面辅助脚本带有原开发环境路径，使用上面的安装与验证步骤即可复现。`source/scripts/` 中的 SDD 规约检查器以完整项目的测试规约作为输入。
