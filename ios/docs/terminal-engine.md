# iOS 终端唯一实现：Ghostty + Metal

2026-10-20：用户真机体验接受 Dev2，停止维护 Dev1 渲染路径。build 22 将同一套实现用于 Debug、Dev2、Release。

## 边界

```
Mac 终端服务 → 固定证书的 HTTPS → LiveTerminalModel
                                       ↓ 字节
                              InMemoryTerminalSession
                                       ↓
                              Ghostty + Metal + UIKit
```

Ghostty 负责终端格子、ANSI 样式、中文宽度、输入法预编辑、光标、选择、滚动与绘制。App 负责现有连接、输入确认、尺寸同步、草稿和页面导航。手机不创建本地 shell，不把终端截图或文本重绘成另一个实时终端。

删除旧 SwiftTerm 依赖、手工光标、整屏去重历史缓存和覆盖层；保留菜单中的只读 tmux 历史。普通终端滚动由 Ghostty 管理，全屏应用如何响应滚动仍取决于远端程序的鼠标模式。

## 固定依赖

- Swift wrapper：`Lakr233/libghostty-spm`，commit `cbceb79685f0c4ba50fa4864de61ecde4ba2c36c`，源码保存在 `Packages/Ghostty`，采用其 `Package.local.swift`。
- 实际二进制：Ghostty `1.3.2-HEAD+1e9e14af5`，release `upstream.1e9e14af5df1-3`。
- SHA-256：`0bf7e5e13f8e42ffca040a6cef7e985fc30bcaa81ff513bd2a93eb097398c6d8`。
- wrapper 的 `Ghostty.ref` 与这个预编译包不同，不能把 wrapper 的 ref 误作实际二进制来源。升级时应一起验证头文件、wrapper 和二进制。
- DisplayLink 3.0.1，revision `41bea2661e04bebcb1c4f15fc0b6197850100fdd`；保留 Xcode 的 `Package.resolved`。
- 授权文本随 App 的 `Ghostty-LICENSE.txt` 分发。

二进制不进入 Git。首次构建：

```sh
python3 scripts/prepare-ghostty.py
xcodegen generate
```

也可用 `--archive /absolute/path/GhosttyKit.xcframework.zip`，脚本始终验证固定 SHA-256，已安装但内容不同会拒绝覆盖。下载中断后再运行会接着下；脚本自己装过的同一版本不再下载，换了版本会自动替换。

## 所有构建使用同一引擎

| Configuration | Bundle ID | 名称 |
|---|---|---|
| Debug | com.misterraindrop.moshi.ios.dev | ELO Dev |
| Dev2 | com.misterraindrop.moshi.ios.dev2 | ELO Dev2 |
| Release | com.misterraindrop.moshi.ios | ELO |

Dev2 配置仅用于原地更新已配对的试用 App。不存在运行时引擎开关。Release 配置构建成功不代表已发布、已上传 TestFlight 或已替换手机正式版。

## 验证入口

- `MoshiTests/GhosttyRendererTests.swift`：真实 Metal 表面的 dim、字号、分段中文擦除与完整重绘对比。
- `MoshiTests/LiveTerminalModelTests.swift`：输入法提交、删除、输入与尺寸顺序、断线不重放、迟到回包隔离。
- `MoshiUITests/TerminalComparisonUITests.swift`：临时回环 HTTPS 服务下中文输入、删除替换、反复键盘收放、只读历史、重连和退出重入。
- `Packages/MoshiCore`：配对、证书固定、网络等待状态、传输与同步测试。

过往只测试 Dev1 覆盖层的 `TerminalHistoryUITests` 已移出活动测试；对应历史原文件保存在迁移前源码备份中。实际 Ghostty 交互由上述专项覆盖。
