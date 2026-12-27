# Android 补充规则

只列与通用流程不同的部分。没有 Android 应用的项目可删除本文件，并去掉 SKILL.md 中的引用。

## 规格

- 冻结前逐项确认并写成 AC/INV，不适用的在 `proposal.md` 的排除项中写明原因：弱网与超时重试、连续点击与旋转、进程被回收后恢复、权限被拒、旧版本覆盖升级、新旧 App 与后端的兼容、最低与目标系统版本。
- 依赖厂商系统、性能或硬件的条目注明“仅真机有效”，不接受模拟器证据。
- **App 与后端分属两个仓库**时拆成两个需求。契约以后端仓库的 `design.md` 为准；App 仓库用 `backend.version` 锁定后端完整提交号，审验后改动它会使证据失效。后端先合入。

## 设备

每个 Worktree 独占一台设备，模拟器或真机均可，命令相同。写入 Brief：

```bash
node scripts/android-device.mjs start        # 加 --device emulator、physical 或已登记的序列号可指定设备
node scripts/android-device.mjs exec -- ./gradlew installDebug
node scripts/android-device.mjs exec --app <applicationId> -- maestro --device {ANDROID_SERIAL} test tests/acceptance/android
node scripts/android-device.mjs stop         # 测试结束立即释放
```

- 禁止绕过 `exec` 直接使用 `adb`、`gradlew install*` 或 `gradlew connected*`。
- 不得修改 `~/.sdd/android/devices.txt`。没有空闲设备时通知人，不要改用未登记的手机。
- 截图与日志输出到 `.sdd-tmp/evidence/`；写进工作区会使 `--app` 拒绝执行。
- 同时推进的 Android 需求初期不超过 2 个。

## 审验与证据

- 受保护的验收测试有两处：`tests/acceptance/`，以及 `src/androidTest/` 下名为 `acceptance` 的包。实现者不得修改，审验者只能修改这两处。填写 Brief 时把两处都写上。
- 每次设备测试附：命令与退出码、设备类型、型号与系统版本、安装包 `versionName`、测试期间无崩溃与 ANR 的日志。报告中不写真机序列号。
- 涉及资金、库存、券等状态时，在真实后端与数据库上断言最终状态，不能只看界面。
- 交付报告写明测试包的产物名 `android-acceptance` 与安装方式。相机、推送、蓝牙与厂商差异须由人在真机上走一遍，未做的列入“未执行项”。

## 红线

不接触发布签名与商店账号，只构建 debug 包。签名、上传商店或内测平台、调整灰度比例都须由人授权。
