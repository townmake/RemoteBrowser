# Windows Server 2019 部署说明

本文说明如何把本项目部署到 **Windows Server 2019**（不必安装 Linux、Docker、RDS 桌面）。同事通过网页登录席位，共用服务器上 **同一个有界面 Chrome**（一份登录态、多个席位）。

## 1. 服务器需要具备什么

### 硬件（3 个席位）

| 项目 | 最低 | 建议 |
|------|------|------|
| CPU | 2 核 | 4 核 |
| 内存 | 8 GB | 16 GB |
| 磁盘 | 系统盘剩余 20 GB+ | 另准备数据盘放配置目录 |
| 显卡 | 不需要独立显卡 | — |
| 网络 | 能访问目标网站；有固定内网 IP | 仅内网或 VPN 可达 |

无头模式已关闭，Chrome 会在服务器桌面上弹出真实窗口（能看到插件图标）。三个席位同时开复杂页面时，8 GB 可能偏紧。

服务启动时**不会**为每个账号预开窗口；用户登录席位后才创建对应 Chrome 窗口。退出登录，或 **30 分钟无操作**（可用环境变量 `SEAT_IDLE_MS` 调整，单位毫秒）会关闭该席位窗口并回收资源。任务栏里可能仍有一个最小化的空白窗口，用来防止 Chrome 在最后一个业务窗口关掉后自行退出。

**重要：** 有界面 Chrome 需要一个已登录的桌面会话。请保持一个远程桌面用户登录（可以断开连接，不要注销）。不要用 Session 0 里的 Windows 服务硬跑有界面 Chrome；若必须开机自启，用「用户登录时」的任务计划程序。

### 必须安装的软件

Server 2019 默认 **没有** 这些环境，需要自行安装：

1. **Google Chrome**（稳定版）  
   从 Google 官网下载企业版或普通安装包，装到默认路径：  
   `C:\Program Files\Google\Chrome\Application\chrome.exe`

2. **Node.js 22 LTS**  
   从 https://nodejs.org 下载 **Windows 64-bit MSI（LTS）**。  
   安装时勾选「Add to PATH」。  
   安装后新开命令提示符，执行：

   ```bat
   node -v
   npm -v
   ```

   应能看到 `v22.x.x`。

3. **本项目源码**  
   把整个 `browser-remote` 目录拷到服务器，例如：  
   `D:\apps\browser-remote`

**不需要：** Linux、Docker、Python、Visual Studio、远程桌面会话主机（RDS）。  
RDS 可以装在同一台机器上，但本服务是后台进程，不要靠某个用户的远程桌面窗口来「养」它。

### 建议再装

- **NSSM**（把 Node 注册成 Windows 服务）：https://nssm.cc/download  
- 内网访问即可，不必公网 IP、域名、证书。

---

## 2. 目录与账号规划

建议固定如下路径（可改，后文命令需一并修改）：

```
D:\apps\browser-remote\                 程序代码
D:\apps\browser-remote\chrome-profile\  Chrome 用户数据（Cookie、登录）
D:\apps\browser-remote\app-data\        用户账号、管理员密码、上传的插件
```

`chrome-profile` 和 `app-data` 都比代码更重要：丢了就要重新扫码、重新配用户和插件。请纳入备份。

首次启动会在 `app-data\config.json` 写入默认账号（**上线前请在管理后台改密码**）：

| 角色 | 账号 | 密码 | 入口 |
|------|------|------|------|
| 管理员 | admin | admin | `http://<IP>:3000/admin/login` |
| 席位 | user1 / user2 / user3 | 与用户名相同 | `http://<IP>:3000/` |

---

## 3. 安装依赖并试跑

在服务器上打开 **命令提示符（管理员不必需）**：

```bat
cd /d D:\apps\browser-remote
npm ci --omit=dev
```

先手工启动一次，确认 Chrome 能拉起：

```bat
set CHROME_USER_DATA_DIR=D:\apps\browser-remote\chrome-profile
set PORT=3000
npm start
```

看到类似输出即成功：

```
Chrome CDP prêt.
Seats bound: { 'seat-1': '...', 'seat-2': '...', 'seat-3': '...' }
browser-remote listening on http://0.0.0.0:3000
```

本机浏览器打开：

- 席位登录：`http://127.0.0.1:3000/`
- 管理员：`http://127.0.0.1:3000/admin/login`（默认 admin / admin）
  - 用户：增删席位账号、改密码
  - 插件：上传 zip，安装到共用 Chrome；失败可删除
  - 远程浏览器：原总控台（全部标签）

用 `Ctrl+C` 停掉后再做服务注册。不要一直开着这个窗口当生产运行。

---

## 4. 防火墙（必做）

1. 入站放行 **TCP 3000**，范围仅限内网或 VPN 网段，**不要对 0.0.0.0/公网开放**。  
2. Chrome 调试端口 **9222** 只监听本机。不要单独放行 9222。  
3. 服务器出网需能打开目标网站（扫码、登录、业务页）。

同事访问地址：`http://<服务器内网IP>:3000/`

---

## 5. 注册为 Windows 服务（开机自启）

用 NSSM 示例（把 nssm.exe 放到 `C:\Windows\System32` 或写全路径）：

```bat
nssm install BrowserRemote "C:\Program Files\nodejs\node.exe" "D:\apps\browser-remote\src\server.js"
nssm set BrowserRemote AppDirectory D:\apps\browser-remote
nssm set BrowserRemote AppEnvironmentExtra CHROME_USER_DATA_DIR=D:\apps\browser-remote\chrome-profile PORT=3000
nssm set BrowserRemote DisplayName "Browser Remote 席位服务"
nssm set BrowserRemote Start SERVICE_AUTO_START
nssm set BrowserRemote AppStdout D:\apps\browser-remote\logs\stdout.log
nssm set BrowserRemote AppStderr D:\apps\browser-remote\logs\stderr.log
nssm set BrowserRemote AppRotateFiles 1
```

先建日志目录：

```bat
mkdir D:\apps\browser-remote\logs
```

启动：

```bat
nssm start BrowserRemote
```

常用命令：

```bat
nssm stop BrowserRemote
nssm restart BrowserRemote
nssm status BrowserRemote
```

**不要**把服务配成「某个管理员登录远程桌面才运行」那种手工窗口；但有界面 Chrome **需要一个已登录的桌面**。推荐：用一个专用 Windows 账号保持登录（远程桌面可以断开，不要注销），把任务计划成「该用户登录时」启动 `npm start`。纯 NSSM（Session 0）下真实 Chrome 窗口经常出不来。

若暂时仍用 NSSM，可设 `CHROME_HEADLESS=1` 回到无头模式（插件图标会看不到）。

---

## 6. 安装全员共用的 Chrome 插件

投屏页没有 Chrome 自带的「应用商店 / 工具栏」，不能在席位页点「添加至 Chrome」。插件对所有席位共用。有界面 Chrome 在服务器桌面上能看到插件图标；席位页地址栏右侧也会出现插件按钮。

### 推荐：管理员页面上传 zip

1. 用 admin 登录 `http://<内网IP>:3000/admin`。
2. 打开 **插件**。
3. 上传「未打包扩展」打成的 **zip**（解压后能看到 `manifest.json`）。不要上传网上应用店的 `.crx`。
4. 系统会解压并重启 Chrome 加载插件，大约 5–15 秒。席位画面可能闪一下。
5. 失败的条目会显示原因，点 **删除** 即可清掉。删除已加载的插件也会重启一次 Chrome。

zip 怎么做：把扩展文件夹（里面有 `manifest.json`）直接压成 zip，不要用 Chrome「打包扩展程序」生成的 `.crx`。

### 备用：有界面 Chrome 装进同一份 profile

仍可用于商店扩展或上述 zip 装不上的情况：

1. `nssm stop BrowserRemote`，确认没有残留的、带 `chrome-profile` 的 `chrome.exe`。
2. 用有界面 Chrome 打开同一配置目录：

   ```bat
   "C:\Program Files\Google\Chrome\Application\chrome.exe" --user-data-dir="D:\apps\browser-remote\chrome-profile"
   ```

3. 在这个窗口里安装插件后彻底退出 Chrome，再 `nssm start BrowserRemote`。

### 注意

- 后台上传的插件在 `app-data\extensions`；profile 里手动装的在 `chrome-profile`。备份这两处。  
- 投屏里 **不会出现** 右上角插件图标，这是正常的。看页面是否已被插件改写。  
- 少数扩展仍可能不工作；以页面是否被改写、席位页插件按钮能否打开弹窗为准。

---

## 7. 正式扫码 / 登录目标网站

必须在 **这台服务器的 Chrome 配置** 里登录，不要在自己电脑的 Chrome 里登同一个号（可能互踢）。

推荐：

1. 服务已启动。  
2. 管理员打开 `http://<内网IP>:3000/admin/login` 登录后，进入「远程浏览器」。  
3. 给席位窗口打开目标站，在其中一个完成扫码。  
4. 同事用各自账号登录 `http://<内网IP>:3000/` 进入席位。

或先用某一个席位账号登录后扫码，再让其他人进入（同一份 Cookie，通常各席位都会处于已登录状态，以实际站点为准）。

---

## 8. 日常运维

| 事项 | 做法 |
|------|------|
| 备份 | 定期复制 `chrome-profile` 和 `app-data` |
| 更新代码 | `nssm stop` → 覆盖代码 → `npm ci --omit=dev` → `nssm start`（不要删 profile / app-data） |
| 改用户或管理员密码 | 打开 `/admin`，不要改源码 |
| 内存 | 三个席位同时投屏时，Node 应稳定在数百 MB。静止画面不重复发送；约 10 分钟无操作会暂停投屏（点「恢复连接」即可）。可用环境变量 `SCREENCAST_IDLE_MS` 调整，`0` 表示不自动断开 |

---

## 9. 常见问题

**`node` 不是内部或外部命令**  
Node 没进 PATH，或安装后未重新打开命令行。用 `C:\Program Files\nodejs\node.exe` 全路径。

**提示找不到 Chrome**  
确认 `chrome.exe` 在 `C:\Program Files\Google\Chrome\Application\`。也可设置环境变量：  
`CHROME_BIN=C:\Program Files\Google\Chrome\Application\chrome.exe`

**启动报 profile 被占用 / 打不开调试端口 9222**  
还有旧的 Chrome 没退出。任务管理器结束相关 `chrome.exe` 后再启动服务。

**重启后要重新扫码**  
`CHROME_USER_DATA_DIR` 没指到固定磁盘目录，或服务账号与手工启动不是同一个用户导致写了另一份 profile。服务的环境变量必须和装插件时用的 `--user-data-dir` 完全一致。

**同事打不开网页**  
检查防火墙是否只放行了内网、服务是否在运行、是否误用了 `https://`。

**`/admin` 打不开或总控台空白**  
需要先访问 `/admin/login`。改完默认密码后请记在安全的地方。不要把 3000 映射到公网。

---

## 10. 验收清单

- [ ] `node -v` 为 22.x，Chrome 可单独打开  
- [ ] `npm start` 能绑定席位并监听 3000  
- [ ] 已设置 `CHROME_USER_DATA_DIR` 到 `D:\apps\browser-remote\chrome-profile`  
- [ ] NSSM 服务开机自启，注销远程桌面后服务仍在  
- [ ] 3000 仅内网可访问，9222 未对网卡放行  
- [ ] 已改掉 admin / user1 等默认密码  
- [ ] 管理员可在 `/admin` 增删用户、上传 zip 插件（失败可删除）  
- [ ] 在本机配置里完成扫码，重启服务后无需重新扫码  
- [ ] 多名用户可同时进入且互不抢同一画面  
