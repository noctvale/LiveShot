# LiveShot Docker 版（v4.32）

把 LiveShot 跑在 Docker 里，与 `liveshot.sh` + pm2 的部署方式二选一。
应用本体与 pm2 版一致（v4.32），只改了部署相关的配置方式。

## 文件

| 文件 | 说明 |
| --- | --- |
| `Dockerfile` | node:22-bookworm-slim + 系统 Chromium，Puppeteer 不下载自带 Chromium |
| `docker-compose.yml` | 单服务 liveshot，restart unless-stopped，只绑 127.0.0.1:6000 |
| `package.json` | express 4.21.2 + puppeteer 24 |
| `index.js` | 应用本体 |
| `buffering.jpg` | 直播冷启动占位图 |

## 配置

只改 `docker-compose.yml` 里的两项：

- `PERMANENT_TARGET`：常驻截图目标，改成你要截的面板地址
  （默认 `https://your-dashboard.example.com/`，记得换成你自己的）。
- Token 二选一：
  - 在 `environment` 里加一行 `LIVESHOT_TOKEN: "你的token"`；
  - 或在 `data/` 下放一个 `config.json`，内容 `{"token": "你的token"}`。

`data/` 卷放 `last-frame.jpg`（断线重连秒开用的最后一帧）、Chrome profile
和 `config.json`，容器重建不丢。

## 部署

```bash
docker compose up -d --build

# 验证（把 TOKEN 换成你的 token）
curl -o /tmp/shot.jpg "http://127.0.0.1:6000/gh-shot?url=https://your-dashboard.example.com/&token=$TOKEN"
file /tmp/shot.jpg   # 应为 JPEG image data
docker compose logs -f liveshot
```

服务只监听容器内的 `0.0.0.0:6000`，compose 把它映射到宿主机
`127.0.0.1:6000`；对外请走 nginx 反代（见主 README 的 nginx 配置）。

接口要带 `url` 参数（要截的目标地址），只传 token 会返回
`Invalid URL`。`/gh-shot` 返回 JPEG，`/gh-live` 返回 MJPEG 直播流
（连续观看超 2 分钟自动断开，刷新可再看）。
