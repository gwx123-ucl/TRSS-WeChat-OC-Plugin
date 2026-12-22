import makeConfig from "../../../lib/plugins/config.js"

export const { config, configSave } = await makeConfig("WeixinOC", {
    tips: "",
    // 微信 ilink API 配置
    base_url: "https://ilinkai.weixin.qq.com",
    cdn_base_url: "https://novac2c.cdn.weixin.qq.com/c2c",
    bot_type: "3",  // 机器人类型
    // 协议版本：base_info.channel_version 与 iLink-App-ClientVersion 头都取自这里
    channel_version: "2.4.10",
    app_client_version: "2.4.10",
    bot_agent: "TRSS-Yunzai",
    qr_poll_interval: 2000,  // 二维码轮询间隔(ms)
    long_poll_timeout: 35000,  // 服务端长轮询挂起时长(ms)
    long_poll_grace_ms: 5000,  // 客户端在挂起时长之上额外等待的余量(ms)，避免与服务端同时超时
    api_timeout: 15000,  // API 超时(ms)
    api_max_retries: 2,  // 幂等接口最大重试次数
    api_retry_base_ms: 500,  // 指数退避基准间隔(ms)
    media_max_size_mb: 100,  // 单个出站媒体最大大小(MB)
    typing_keepalive_interval: 5000, // e.send_typing() 重复续期“正在输入”间隔(ms)
    typing_ticket_ttl: 86400000,       // ticket 有效期(ms)，文档标注约 24h；失效会在续期时自动重取
    typing_ttl_time: 180000,        // e.send_typing() 的“正在输入”状态持续时间(ms)
    login_max_wait: 300000,  // 扫码登录最长等待(ms)
    verify_send_message_id: true,  // sendmessage 未返回 message_id 时告警（消息可能被静默丢弃）
    ignore_message_types: [],  // 忽略的入站 message_type 列表；需要防回声环时填 [2]（Bot 自己发出的消息）
    // 语音发送：auto=优先原生语音（失败自动降级为文件） / native=仅原生 / file=仅文件
    voice_send_mode: "auto",
    voice_sample_rate: 24000,  // 语音转码采样率（silk-wasm 支持 8000/12000/16000/24000/32000/44100/48000）
    voice_ffmpeg_path: "ffmpeg",  // 非 SILK/WAV 音频（mp3/amr/ogg 等）转码用的 ffmpeg
    // 账号配置 (扫码登录后会自动保存)
    accounts: [],  // { bot_id, token, account_id, user_id, nickname, base_url }
    debug: false,
}, {
    tips: [
        "欢迎使用 TRSS-Yunzai 微信个人号适配器插件!",
        "使用 #微信个人号登录 进行扫码登录",
        "主页: https://github.com/AIGC-Yunzai/TRSS-WeChat-OC-Plugin",
    ],
})