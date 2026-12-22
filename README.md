# TRSS-WeChat-OC-Plugin

<img decoding="async" align=right src="resources/readme/girl.png" width="35%">

这是 TRSS-Yunzai 的微信个人号适配器插件，基于官方 ilink 协议，直接接入[微信 ClawBot 官方接口](https://cloud.tencent.cn/developer/article/2643772)，实现微信与 Yunzai 生态的合规、稳定消息互通。

## 功能

| 功能               | 状态 | 注释                                |
| ------------------ | ---- | ----------------------------------- |
| 扫码登录           | ✅    | 完整状态机：已扫码提示 / 验证码 / 已绑定 / 取消 / 过期 |
| 多账号管理         | ✅    | 每个账号独立保存服务端返回的 `baseurl` |
| 私聊收发文本       | ✅    |                                     |
| 私聊收发图片       | ✅    |                                     |
| 私聊收发视频       | ✅    |                                     |
| 私聊收发文件       | ✅    |                                     |
| 私聊接收语音       | ⚠️    | Bot 接收后转文字                    |
| 私聊发送语音       | ✅    | 原生语音（SILK，`media_type=4` + `voice_item`）；转码失败自动降级为文件 |
| 合并转发消息       | ⚠️    | 降级为多条消息发送                  |
| 接收引用消息多媒体 | ⚠️    | 多媒体为 `base64://` 数组[^1]       |
| 接收消息多媒体     | ⚠️    | `e.img` 为 `base64://` 数组[^1]     |
| Bot“正在输入”状态  | ⚠️    | `e.send_typing` `e.stop_typing`[^2] |
| 会话过期自愈       | ✅    | `errcode -14` 自动清理游标与 `context_token`、标记失效并通知主人 |
| 幂等接口重试       | ✅    | `getupdates` / `getconfig` / `getuploadurl` 指数退避；`sendmessage` 不重试 |
| 发送回执校验       | ✅    | `sendmessage` 未返回 `message_id` 时告警，避免静默丢消息 |

[^1]: 需要插件兼容 Base64 数据 URL: 可参考 [parseSourceImg(), url2Base64()](https://github.com/AIGC-Yunzai/siliconflow-plugin/blob/main/utils/getImg.js)
[^2]: 需要插件兼容 `e.send_typing` `e.stop_typing`: 插件中仅需要在发送消息前插入 `if (e.send_typing) e.send_typing();` ，适配器将自动在你的插件发送消息后移除“正在输入”状态或在3分钟后自动结束状态，可参考或直接用 [misaka20002/chatgpt-plugin v2](https://github.com/misaka20002/chatgpt-plugin/commit/ff96a763618eb5a938e568e0b746346e7ea036de)

## 安装

<img decoding="async" align=right src="https://github.com/user-attachments/assets/917d43f5-be69-4303-9539-eb270b40643d" width="30%">

#### 1. 克隆仓库

```
# 进入云崽根目录后
git clone https://github.com/AIGC-Yunzai/TRSS-WeChat-OC-Plugin.git ./plugins/TRSS-WeChat-OC-Plugin
```

> [!NOTE]
> 如果你的网络环境较差，无法连接到 Github，可以使用 [GitHub Proxy](https://ghproxy.link/) 提供的文件代理加速下载服务：
>
> ```bash
> git clone https://ghfast.top/https://github.com/AIGC-Yunzai/TRSS-WeChat-OC-Plugin.git ./plugins/TRSS-WeChat-OC-Plugin
> ```
> 如果已经下载过本插件需要修改代理加速下载服务地址，在插件根目录使用：
> ```bash
> git remote set-url origin https://ghfast.top/https://github.com/AIGC-Yunzai/TRSS-WeChat-OC-Plugin.git
> ```

#### 2. 安装依赖

```
pnpm install -C plugins/TRSS-WeChat-OC-Plugin
```

> [!NOTE]
> `silk-wasm` 为可选依赖（`optionalDependencies`），用于把音频编码成微信语音 SILK。未安装或转码失败时，语音会自动降级为文件发送，不影响插件其它功能。

## 指令

| 指令                     | 说明               |
| ------------------------ | ------------------ |
| `#微信个人号登录`        | 扫码登录新账号     |
| `#微信个人号列表`        | 查看已登录账号     |
| `#微信个人号删除`        | 删除指定账号       |
| `#微信个人号[禁用/启用]` | 禁用/启用指定账号  |
| `#微信个人号设置昵称`    | 设置插件中你的昵称 |
| `#设置主人`              | 在微信中设置主人   |
| `#设置主人验证码`        | 其他主人查看验证码 |
| `#微信个人号插件更新`    | 更新插件           |

## 配置项

配置文件：`config/WeixinOC.yaml`（也可在锅巴面板修改）。

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `base_url` | `https://ilinkai.weixin.qq.com` | iLink API 基座地址；账号登录后会被服务端返回的 `baseurl` 覆盖 |
| `cdn_base_url` | `https://novac2c.cdn.weixin.qq.com/c2c` | 媒体 CDN |
| `bot_type` | `3` | 二维码 `bot_type` |
| `channel_version` | `2.4.10` | 写入请求体 `base_info.channel_version`（需语义化版本） |
| `app_client_version` | `2.4.10` | 按 `0x00MMNNPP` 编码写入 `iLink-App-ClientVersion` 头 |
| `bot_agent` | `TRSS-Yunzai` | 写入 `base_info.bot_agent` |
| `qr_poll_interval` | `2000` | 二维码轮询间隔(ms) |
| `long_poll_timeout` | `35000` | 服务端长轮询挂起时长(ms) |
| `long_poll_grace_ms` | `5000` | 客户端额外等待余量(ms)，避免与服务端同时超时造成假错误 |
| `api_timeout` | `15000` | 普通 API 超时(ms) |
| `api_max_retries` | `2` | 幂等接口最大重试次数（`sendmessage` / `sendtyping` 不重试） |
| `api_retry_base_ms` | `500` | 指数退避基准间隔(ms)，实际带抖动 |
| `media_max_size_mb` | `100` | 单个出站媒体大小上限(MB) |
| `typing_keepalive_interval` | `5000` | “正在输入”续期间隔(ms) |
| `typing_ticket_ttl` | `86400000` | `typing_ticket` 缓存有效期(ms)，文档标注约 24h；失效会在续期时自动重取 |
| `typing_ttl_time` | `180000` | “正在输入”最长持续时间(ms) |
| `login_max_wait` | `300000` | 扫码登录最长等待(ms) |
| `verify_send_message_id` | `true` | `sendmessage` 未返回 `message_id` 时告警 |
| `ignore_message_types` | `[]` | 忽略的入站 `message_type` 列表；需要防回声环时可填 `[2]`（Bot 自身消息）。默认不过滤，避免误丢正常消息 |
| `voice_send_mode` | `auto` | 语音发送方式：`auto`=优先原生语音（失败自动降级为文件）、`native`=仅原生、`file`=仅文件（兼容旧行为） |
| `voice_sample_rate` | `24000` | 语音转码采样率（silk-wasm 支持 8000/12000/16000/24000/32000/44100/48000） |
| `voice_ffmpeg_path` | `ffmpeg` | 非 SILK/WAV 音频（mp3/amr/ogg 等）转码用的 ffmpeg 可执行文件 |
| `debug` | `false` | 调试日志 |

账号级字段（`accounts[]`）：`bot_id`、`token`、`account_id`、`user_id`、`nickname`、`base_url`、`isDisable`、`allow_download`。

## 协议对齐说明

- **请求头**：业务接口带 `Content-Type`、`AuthorizationType: ilink_bot_token`、`Authorization: Bearer <token>`、每次重新生成的 `X-WECHAT-UIN`（base64 十进制 uint32），以及 `iLink-App-Id: bot` / `iLink-App-ClientVersion`；扫码状态轮询只带 App 头。
- **请求体**：所有业务请求带 `base_info = { channel_version, bot_agent }`。
- **登录**：`get_bot_qrcode` 优先用带 `local_token_list` 的 POST（便于识别“已绑定”），服务端不支持时自动回退 GET；`get_qrcode_status` 支持 `redirect_host` 与 `verify_code`。
- **消息**：`getupdates` 的 `get_updates_buf` 作为不透明游标，全部消息处理成功后才提交；`sendmessage` 必须回传入站 `context_token`。
- **媒体**：出站 AES-ECB + PKCS7 加密后上传 CDN（返回 `x-encrypted-param`）；入站支持裸 hex / base64(原始字节) / base64(hex 字符串) 三种 `aes_key` 编码。
- **错误分类**：异常统一为 `WeixinApiError`，带 `ret` / `errcode` / `httpStatus` / `kind`：

| 情形 | kind | 处理 |
| --- | --- | --- |
| `errcode`/`ret` = -14 | `session_expired` | 清空游标与 `context_token`、标记账号失效、通知主人 |
| HTTP 401/403、`ret=100` | `token_invalid` | 同上 |
| `ret` = -2 / -1、HTTP 400/404 | `param` | 发送场景视为 `context_token` 失效并清理 |
| `ret` = -22 | `permission` | 直接报错 |
| HTTP 429 | `rate_limited` | 退避重试 |
| HTTP 5xx / 网络异常 / 超时 | `server` / `network` / `timeout` | 幂等接口退避重试，长轮询超时直接续订 |

## 登录状态机

| 服务端状态 | 适配器行为 |
| --- | --- |
| `wait` / `scaned` | 继续轮询；首次 `scaned` 提示“已扫码，请在手机上确认登录” |
| `scaned_but_redirect` | 校验 `redirect_host` 必须为 `*.weixin.qq.com` / `*.wechat.com`，随后改用该主机轮询 |
| `need_verifycode` / `confirmed_but_need_verifycode` | 向发起登录的会话索要验证码并带 `verify_code` 继续轮询 |
| `verify_code_blocked` | 提示验证码错误次数过多并结束 |
| `binded_redirect` | 提示账号已绑定其它 Bot 并结束 |
| `cancel` / `denied` | 提示已取消登录 |
| `expired` | 提示二维码过期 |
| `confirmed` | 保存 `token` / `ilink_bot_id` / `ilink_user_id` / `baseurl`，清理旧会话状态后上线 |

## 测试

```bash
# 插件根目录
node --test        # 或 pnpm test
```

覆盖 `model/Protocol.js`（协议常量、错误分类、登录状态机）、`model/Aes.js`（含 FIPS-197 标准向量）、`model/Client.js`（请求头、重试、CDN 加解密、登录回退）、`model/Media.js`、`model/Voice.js`（SILK/WAV 识别与编码）、`model/StateStore.js`、`model/UpdateProcessor.js`。测试不依赖云崽运行时；未安装 `silk-wasm` 时语音编码相关用例会自动跳过。

## 语音发送（v1.2.0）

协议依据（官方 `openclaw-weixin` 的 `api/types.ts`）：上传 `media_type=4`（`UploadMediaType.VOICE`），消息项 `type=3`（`MessageItemType.VOICE`）：

```json
{
  "type": 3,
  "voice_item": {
    "media": { "encrypt_query_param": "...", "aes_key": "...", "encrypt_type": 1 },
    "encode_type": 6,
    "bits_per_sample": 16,
    "sample_rate": 24000,
    "playtime": 1000
  }
}
```

处理链路：

1. 输入已是 SILK（`\x02#!SILK_V3` / `#!SILK_V3`）→ 直接上传发送；
2. 单声道 16bit WAV → `silk-wasm` 直接编码；
3. 其它格式（mp3 / amr / ogg / 多声道 WAV）→ `ffmpeg` 转 `pcm_s16le` 单声道后再编码；
4. 任一步失败（缺 `silk-wasm`、缺 `ffmpeg`、编码报错、上传报错）→ 按 `voice_send_mode` 决定降级为文件发送（`auto`）或直接报错（`native`）。

`encode_type` 固定为 `6`（silk），`bits_per_sample=16`，`sample_rate` 取实际编码采样率，`playtime` 为毫秒时长（无法解析时省略该字段）。

## 升级须知

- 云崽 `makeConfig` 以已存在的 `config/WeixinOC.yaml` 为准，**新增字段会取默认值，但已存在字段的旧值不会被覆盖**。从旧版本升级时建议手动确认：`long_poll_grace_ms`（建议 5000）、`typing_ticket_ttl`（建议 86400000）。
- `channel_version` 默认改为语义化版本 `2.4.10`；若要回退旧行为可显式设为 `yunzai`。
- 适配器版本 `v1.2.0`：新增原生语音发送（`voice_send_mode` / `voice_sample_rate` / `voice_ffmpeg_path`），默认 `auto`（优先原生、失败降级为文件），与旧行为兼容；新增可选依赖 `silk-wasm`。
- 适配器版本 `v1.1.0`：协议客户端已抽到 `model/Client.js`，AES 工具抽到 `model/Aes.js`，插件不再在 `index.js` 内联请求实现。

## 支持与贡献

如果你喜欢这个项目，请不妨点个 Star🌟，这是对开发者最大的动力。

有意见或者建议也欢迎提交 [Issues](https://github.com/AIGC-Yunzai/siliconflow-plugin/issues) 和 [Pull requests](https://github.com/AIGC-Yunzai/siliconflow-plugin/pulls)。

## 致谢

- 协议参考：[AstrBot](https://github.com/AstrBotDevs/AstrBot/tree/master/astrbot/core/platform/sources/weixin_oc)
- 架构参考：[Yunzai-KOOK-Plugin](https://github.com/TimeRainStarSky/Yunzai-KOOK-Plugin)
- 协议文档：[微信 iLink Bot API 协议](https://www.wechatbot.dev/zh/protocol)、[微信 iLink Bot API 开发文档](https://github.com/XTmai/WeChat-iLinkBot)

## License

本项目使用 [MIT](/LICENSE) 作为开源许可证。