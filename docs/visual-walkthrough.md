# 界面图文安装、配网向导与原始截图

> [中文首页](../README.zh-CN.md) · [CLI 与手动安装](cli-and-setup.md) · [配置字段参考](configuration.md) · [接口与插件兼容](api-and-compatibility.md) · [English](visual-walkthrough.en.md)

## 安装

打开 DSH 左侧「**插件**」→「**+ 添加插件**」，填写 `dsh-zen-remote` 安装、启用并重启 DSH：

<p align="center">
  <img src="images/install-plugin.png" alt="DSH 添加插件弹窗填写 dsh-zen-remote 安装" width="760">
</p>

## 配对向导总览

重启后进入「**插件**」→ **`dsh-zen-remote`**（或直接点击首次安装后桌面侧边栏底部的配置引导入口），即可看到「**远程访问与设备配对**」状态总览卡片：

![插件详情页顶部的「远程访问与设备配对」状态总览卡片](images/wizard-overview.png)

## 官方网关接入（三步 + 动图演示）

| 第 1 步：选择官方远程服务并 OAuth 登录 | 第 2 步：选择网络与低延迟边缘节点 | 第 3 步：三灯全绿并自动择优 |
| --- | --- | --- |
| ![官方接入第 1 步：选择官方远程服务并发起 OAuth 登录](images/wizard-official-step1.png) | ![官方接入第 2 步：选择网络与边缘节点](images/wizard-official-step2.png) | ![官方接入第 3 步：已成功接入网络与多边缘节点择优](images/wizard-step3-verify-pair.png) |

**操作演示（OAuth 登录 + 多边缘择优 + 远程工作区置顶）**

<p align="center">
  <img src="images/peer-mesh-official-demo.gif" alt="官方网关三步接入与远程工作区演示" width="880">
</p>

## 自建网关接入（`zr-net://`，三步 + 动图演示）

| 第 1 步：在自建控制台创建网络并复制链接 | 第 2 步：展开「高级与自建选项」切到节点端 | 第 3 步：粘贴 `zr-net://` 邀请链接并加入 |
| --- | --- | --- |
| <picture><source media="(prefers-color-scheme: dark)" srcset="images/gateway-console-dark.png"><source media="(prefers-color-scheme: light)" srcset="images/gateway-console.png"><img src="images/gateway-console.png" alt="自建接入第 1 步：网关控制台生成 zr-net:// 邀请链接"></picture> | ![自建接入第 2 步：展开高级与自建选项并选择节点端](images/wizard-step1-role-path.png) | ![自建接入第 3 步：粘贴 zr-net:// 邀请链接并加入网络](images/wizard-step2-peer-join.png) |

**操作演示（控制台生成 `zr-net://` + 展开高级选项 + 远程工作区置顶）**

<p align="center">
  <img src="images/peer-mesh-demo.gif" alt="自建网关接入与节点组网演示" width="880">
</p>

## 节点网络设备管理

点击总览卡的「**管理网络设备**」，可查看每台设备的实时连接路径（**局域网直连** / **直连** / **经网关中转** / **离线** / **身份异常**）与延迟（`ms`），逐台切换「**挂载会话**」/「**忽略**」、触发**立即重探**，或在对端身份变更拦截后点击「**信任新身份**」：

![管理网络设备弹窗](images/peer-devices-modal.png)

## 会话远程共享控制

| 从侧边栏开启远程 | 远程已关闭横幅 | 手机会话信息卡（`ⓘ`）开关 |
| --- | --- | --- |
| ![侧边栏开启远程](images/host-share-menu.png) | ![远程已关闭横幅](images/client-remote-closed.png) | ![手机会话信息卡片里的「远程访问」开关](../assets/info.png) |

## 移动端原始界面截图（390×844 视口）

| 手机会话列表 | 手机会话页 | 会话信息卡 | 配对页 |
| --- | --- | --- | --- |
| ![会话列表主屏](../assets/home.png) | ![会话页](../assets/session.png) | ![会话信息卡](../assets/info.png) | ![配对页](../assets/pairing.png) |

> 手机端截图为 390×844 浅色视口；网关控制台、移动端界面与配对页均自适应深浅主题。
