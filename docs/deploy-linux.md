# Linux 部署说明

本文说明如何把本项目部署到 **Linux 服务器**。同事通过网页登录席位，远程查看和操作服务器上的同一个 Chrome。无桌面的 Linux 服务器可以直接部署：程序会自动使用无头模式，远程投屏、点击、输入仍然可用。

## 1. 服务器需要具备什么

### 硬件（3 个席位）

| 项目 | 最低 | 建议 |
|------|------|------|
| CPU | 2 核 | 4 核 |
| 内存 | 8 GB | 16 GB |
| 磁盘 | 剩余 20 GB+ | 另准备数据盘放配置目录 |
| 显卡 | 不需要 | 无头模式用软件渲染 |
| 网络 | 能访问目标网站；有固定内网 IP | 仅内网或 VPN 可达 |

### 系统

建议 **Debian 12 / Ubuntu 22.04+**，x86_64。官方 Chrome 依赖 glibc，Alpine 这类 musl 系统不适合直接跑。

必须安装：

1. **Node.js 22 LTS**
2. **Chrome 或 Chromium**
3. Chrome 运行所需系统库
4. 中文字体（否则中文页面容易变成方框）

Debian / Ubuntu 示例：

```bash
sudo apt-get update
sudo apt-get install -y \
  ca-certificates curl gnupg unzip tar \
  fonts-liberation fonts-noto-cjk \
  libnss3 libnspr4 libatk1.0-0 libatk-bridge2.0-0 libatspi2.0-0 \
  libcups2 libdbus-1-3 libdrm2 libgbm1 libxkbcommon0 \
  libxcomposite1 libxdamage1 libxfixes3 libxrandr2 libasound2 \
  libpango-1.0-0 libcairo2 libgtk-3-0 libglib2.0-0

# Node.js 22
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs
node -v   # 应为 v22.x

# Chromium（也可用 Google Chrome）
sudo apt-get install -y chromium-browser || sudo apt-get install -y chromium
```

如果系统没有预装 Chrome，程序也可以自动下载一份。Linux 上下载的 Chrome 仍然依赖上面这些系统库。

## 2. 目录规划

建议固定如下路径：

```
/opt/browser-remote/                 程序代码
/opt/browser-remote/chrome-profile/  Chrome 用户数据（Cookie、登录）
/opt/browser-remote/app-data/        用户账号、管理员密码、上传的插件
```

`chrome-profile` 和 `app-data` 都比代码更重要：丢了就要重新扫码、重新配用户和插件。请纳入备份。

首次启动会在 `app-data/config.json` 写入默认账号（**上线前请在管理后台改密码**）：

| 角色 | 账号 | 密码 | 入口 |
|------|------|------|------|
| 管理员 | admin | admin | `http://<IP>:3000/admin/login` |
| 席位 | user1 / user2 / user3 | 与用户名相同 | `http://<IP>:3000/` |

## 3. 安装并启动

```bash
sudo mkdir -p /opt/browser-remote
sudo chown "$USER":"$USER" /opt/browser-remote
# 把代码放到 /opt/browser-remote 后：
cd /opt/browser-remote
chmod +x scripts/start-linux.sh
./scripts/start-linux.sh
```

也可以手动启动：

```bash
cd /opt/browser-remote
npm ci --omit=dev
export PORT=3000
export CHROME_USER_DATA_DIR=/opt/browser-remote/chrome-profile
export CHROME_BIN=/usr/bin/chromium   # 按实际路径修改
npm start
```

看到类似输出即成功：

```
Chrome 无头模式（Linux 未检测到 DISPLAY/WAYLAND_DISPLAY）。远程网页访问仍然可用。
Chrome CDP prêt.
browser-remote listening on http://0.0.0.0:3000
```

本机或同事浏览器打开：

- 席位登录：`http://<服务器IP>:3000/`
- 管理员：`http://<服务器IP>:3000/admin/login`

## 4. 无头模式和有界面模式

| 场景 | 行为 |
|------|------|
| Linux 无桌面，未设置 `CHROME_HEADLESS` | 自动无头 |
| Docker | 默认 `CHROME_HEADLESS=1` |
| 设置 `CHROME_HEADLESS=1` | 强制无头 |
| 设置 `CHROME_HEADLESS=0` 且有桌面 / xvfb | 有界面 |
| Linux 有 `DISPLAY` 或 `WAYLAND_DISPLAY` | 有界面 |

无头模式下：

- 同事仍然通过网页远程访问
- 服务器上看不到 Chrome 窗口和插件图标
- 席位页地址栏右侧的插件按钮仍然可用，个别依赖真实工具栏的插件可能不稳定

如果一定要有界面 Chrome，可以：

```bash
sudo apt-get install -y xvfb
export CHROME_HEADLESS=0
xvfb-run -a ./scripts/start-linux.sh
```

## 5. Docker 部署

```bash
cd /opt/browser-remote
docker compose up -d --build
```

`docker-compose.yml` 会：

- 使用无头 Chrome
- 把配置持久化到 `./data`
- 把 `/dev/shm` 调到 1GB，避免 Chrome 因共享内存不足崩溃

访问 `http://<服务器IP>:3000/`。

生产环境不要只用容器内的 `/tmp/chrome-profile`，否则重建容器后登录态会丢。

## 6. systemd 常驻

不要用 root 跑，这样 Chrome 沙箱可以保持开启。先建一个专用用户：

```bash
sudo useradd --system --create-home --shell /usr/sbin/nologin browser-remote
sudo chown -R browser-remote:browser-remote /opt/browser-remote
```

`/etc/systemd/system/browser-remote.service`：

```ini
[Unit]
Description=Browser Remote
After=network.target

[Service]
Type=simple
User=browser-remote
Group=browser-remote
WorkingDirectory=/opt/browser-remote
Environment=PORT=3000
Environment=CHROME_HEADLESS=1
Environment=CHROME_USER_DATA_DIR=/opt/browser-remote/chrome-profile
Environment=CHROME_BIN=/usr/bin/chromium
ExecStart=/usr/bin/node src/server.js
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now browser-remote
sudo systemctl status browser-remote
```

如果沙箱启动失败（容器或加固内核常见），再加：

```ini
Environment=CHROME_NO_SANDBOX=1
```

## 7. 防火墙

1. 入站放行 **TCP 3000**，范围仅限内网或 VPN，不要对公网开放。
2. Chrome 调试端口 **9222** 只监听本机，不要单独放行。
3. 服务器出网需能打开目标网站。

## 8. 插件

投屏页没有 Chrome 自带的应用商店。插件对所有席位共用。

1. 用 admin 登录 `/admin`
2. 打开 **插件**
3. 上传未打包扩展打成的 **zip**（解压后能看到 `manifest.json`），不要上传 `.crx`

Linux 解压优先用 `tar`，没有 `tar` 时再用 `unzip`。

## 9. 常见问题

**Chrome 提示缺少共享库**  
按启动日志安装对应 apt 包，或重新执行第 1 节的库安装命令。

**Chrome 因 sandbox 起不来**  
容器里用 root 跑时程序会自动加 `--no-sandbox`。其他环境可设 `CHROME_NO_SANDBOX=1`。

**提示找不到显示 / cannot open display**  
无桌面服务器请保持自动无头，或显式设置 `CHROME_HEADLESS=1`。若强制有界面，需要桌面或 `xvfb-run`。

**中文变成方框**  
安装 `fonts-noto-cjk` 后重启服务。

**重启后要重新扫码**  
`CHROME_USER_DATA_DIR` 没有指到固定目录，或 Docker 没有挂载 `./data`。

**同事打不开网页**  
检查 3000 是否只对内网放行、服务是否在运行、是否误用了 `https://`。

## 10. 验收清单

- [ ] `node -v` 为 22.x，Chrome / Chromium 可执行
- [ ] 无桌面启动时日志出现“Chrome 无头模式”
- [ ] `http://<IP>:3000/` 能打开席位登录页
- [ ] 登录后能看到远程画面，并能点击、输入
- [ ] 已设置固定的 `CHROME_USER_DATA_DIR`
- [ ] 3000 仅内网可访问，9222 未对网卡放行
- [ ] 已改掉 admin / user1 等默认密码
- [ ] 管理员可上传 zip 插件
- [ ] 重启服务后网站登录态仍在
