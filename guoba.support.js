import lodash from "lodash";
import path from "path";
import { pluginRoot } from "./model/path.js";
import {
  config,
  configSave,
} from './model/Config.js';

export function supportGuoba() {
  return {
    pluginInfo: {
      name: 'WeChat-OC-Plugin',
      title: '微信个人号适配器',
      author: ['@ethan42nd', '@Misaka20002', '@eggacheb'],
      authorLink: ['https://github.com/ethan42nd', 'https://github.com/Misaka20002', 'https://github.com/eggacheb'],
      link: 'https://github.com/AIGC-Yunzai/TRSS-WeChat-OC-Plugin',
      isV3: true,
      isV2: false,
      showInMenu: true,
      description: '基于 TRSS-Yunzai 的微信个人号适配器插件，基于官方 ilink 协议，直接接入微信 ClawBot 官方接口，实现微信与 Yunzai 生态的合规、稳定消息互通。',
      // 显示图标，此为个性化配置
      // 图标可在 https://icon-sets.iconify.design 这里进行搜索
      icon: 'fluent-emoji-flat:artist-palette',
      // 图标颜色，例：#FF0000 或 rgb(255, 0, 0)
      iconColor: '#000000',
      // 如果想要显示成图片，也可以填写图标路径（绝对路径）
      iconPath: path.join(pluginRoot, 'resources/readme/girl.png'),
    },
    configInfo: {
      schemas: [
        {
          component: "Divider",
          label: "用户相关配置",
          componentProps: {
            orientation: "left",
            plain: true,
          },
        },
        {
          field: "accounts",
          label: "用户设置",
          bottomHelpMessage: "用户设置；可用指令： #微信个人号登录 #微信个人号列表",
          component: "GSubForm",
          componentProps: {
            multiple: true,
            schemas: [
              {
                field: "bot_id",
                label: "Bot UIN",
                component: "Input",
                required: true,
                bottomHelpMessage: "机器人唯一标识，例如：weixin_personal_001",
                rules: [
                  { required: true, message: '不能为空' },
                  { pattern: '^(weixin_personal_)(?!000)\\d{3,}$', message: 'Bot UIN 格式不正确' },
                ],
                componentProps: {
                  placeholder: "weixin_personal_xxx",
                },
              },
              {
                field: "nickname",
                label: "昵称",
                component: "Input",
                required: false,
                bottomHelpMessage: "用户的插件自定义昵称",
              },
              {
                field: "isDisable",
                label: "已失效/禁用",
                component: "Switch",
                required: false,
                bottomHelpMessage: "凭证失效或主动禁用时开启",
              },
              {
                field: "allow_download",
                label: "允许下载文件",
                component: "Switch",
                required: false,
                bottomHelpMessage: "开启后将允许Bot下载用户发送的文件并传递 base64://..",
              },
              {
                component: "Divider",
                label: "↓不推荐修改以下配置↓",
                componentProps: {
                  orientation: "left",
                  plain: true,
                },
              },
              {
                field: "user_id",
                label: "微信 User ID",
                component: "Input",
                required: true,
                bottomHelpMessage: "微信提供的内部 User ID",
              },
              {
                field: "token",
                label: "Token",
                component: "InputPassword",
                required: false,
                bottomHelpMessage: "扫码登录获取的凭证",
              },
              {
                field: "account_id",
                label: "Account ID",
                component: "Input",
                required: false,
                bottomHelpMessage: "iLink 内部 Bot ID",
              },
              {
                field: "base_url",
                label: "API 地址",
                component: "Input",
                required: false,
                bottomHelpMessage: "扫码登录时服务端返回的 baseurl；留空则使用全局 base_url",
              },
            ],
          },
        },
        {
          component: "Divider",
          label: "全局配置",
          componentProps: {
            orientation: "left",
            plain: true,
          },
        },
        {
          field: "typing_ttl_time",
          label: "“正在输入”持续时间",
          helpMessage: '单位：毫秒',
          bottomHelpMessage: "e.send_typing() 的“正在输入”状态持续时间(ms)",
          component: "InputNumber",
          componentProps: {
            min: 1000,
            step: 1,
            placeholder: 180000,
          },
        },
        {
          field: "media_max_size_mb",
          label: "媒体大小上限",
          helpMessage: "单位：MB",
          bottomHelpMessage: "通过本地路径、Base64 或网络地址发送的单个媒体文件大小上限",
          component: "InputNumber",
          componentProps: {
            min: 1,
            max: 1024,
            step: 1,
            placeholder: 100,
          },
        },
        {
          field: "channel_version",
          label: "协议版本 (channel_version)",
          component: "Input",
          bottomHelpMessage: "写入请求体 base_info.channel_version，需为语义化版本号",
          componentProps: {
            placeholder: "2.4.10",
          },
        },
        {
          field: "app_client_version",
          label: "客户端版本 (iLink-App-ClientVersion)",
          component: "Input",
          bottomHelpMessage: "按 0x00MMNNPP 编码后写入 iLink-App-ClientVersion 请求头",
          componentProps: {
            placeholder: "2.4.10",
          },
        },
        {
          field: "bot_agent",
          label: "Bot Agent",
          component: "Input",
          bottomHelpMessage: "写入 base_info.bot_agent，用于服务端区分客户端",
          componentProps: {
            placeholder: "TRSS-Yunzai",
          },
        },
        {
          field: "long_poll_grace_ms",
          label: "长轮询余量",
          helpMessage: "单位：毫秒",
          bottomHelpMessage: "客户端在服务端挂起时长之上额外等待的时间，避免与服务端同时超时",
          component: "InputNumber",
          componentProps: {
            min: 0,
            step: 1000,
            placeholder: 5000,
          },
        },
        {
          field: "api_max_retries",
          label: "幂等接口重试次数",
          component: "InputNumber",
          bottomHelpMessage: "getupdates / getconfig / getuploadurl 等幂等接口的最大重试次数（sendmessage 不重试）",
          componentProps: {
            min: 0,
            max: 5,
            step: 1,
            placeholder: 2,
          },
        },
        {
          field: "api_retry_base_ms",
          label: "重试退避基准",
          helpMessage: "单位：毫秒",
          component: "InputNumber",
          bottomHelpMessage: "指数退避的基准间隔，实际间隔会带抖动",
          componentProps: {
            min: 100,
            step: 100,
            placeholder: 500,
          },
        },
        {
          field: "typing_ticket_ttl",
          label: "输入状态 ticket 有效期",
          helpMessage: "单位：毫秒",
          bottomHelpMessage: "文档标注 typing_ticket 约 24h 有效；失效会在续期时自动重新获取",
          component: "InputNumber",
          componentProps: {
            min: 10000,
            step: 1000,
            placeholder: 86400000,
          },
        },
        {
          field: "login_max_wait",
          label: "扫码登录最长等待",
          helpMessage: "单位：毫秒",
          component: "InputNumber",
          componentProps: {
            min: 30000,
            step: 1000,
            placeholder: 300000,
          },
        },
        {
          field: "verify_send_message_id",
          label: "校验发送回执",
          component: "Switch",
          bottomHelpMessage: "sendmessage 未返回 message_id 时告警（消息可能被静默丢弃）",
        },
        {
          field: "ignore_message_types",
          label: "忽略的入站消息类型",
          component: "Input",
          bottomHelpMessage: "逗号分隔的 message_type 列表，默认忽略 2（Bot 自身消息，避免回声环）",
          componentProps: {
            placeholder: "2",
          },
        },
        {
          field: "voice_send_mode",
          label: "语音发送方式",
          component: "Select",
          bottomHelpMessage: "auto=优先原生语音（失败自动降级为文件）；native=仅原生；file=仅文件（兼容旧行为）",
          componentProps: {
            options: [
              { label: "自动（推荐）", value: "auto" },
              { label: "仅原生语音", value: "native" },
              { label: "仅文件", value: "file" },
            ],
          },
        },
        {
          field: "voice_sample_rate",
          label: "语音采样率",
          helpMessage: "单位：Hz",
          component: "InputNumber",
          bottomHelpMessage: "silk-wasm 支持 8000/12000/16000/24000/32000/44100/48000",
          componentProps: {
            min: 8000,
            max: 48000,
            step: 1000,
            placeholder: 24000,
          },
        },
        {
          field: "voice_ffmpeg_path",
          label: "ffmpeg 路径",
          component: "Input",
          bottomHelpMessage: "非 SILK/WAV 音频（mp3/amr/ogg 等）转码需要 ffmpeg；不可用时自动降级为文件发送",
          componentProps: {
            placeholder: "ffmpeg",
          },
        },
        {
          field: "debug",
          label: "debug 模式",
          component: "Switch",
          bottomHelpMessage: "控制台输出 debug 信息",
        },
      ],
      getConfigData() {
        return config
      },

      setConfigData(data, { Result }) {
        // 根据 带点的路径 对 config 赋值
        for (let [keyPath, value] of Object.entries(data)) {
          lodash.set(config, keyPath, value)
        }

        // 检查重复的 bot_id 和 user_id
        if (config.accounts && Array.isArray(config.accounts)) {
          const botIds = new Set()
          const userIds = new Set()
          for (const account of config.accounts) {
            if (account.bot_id) {
              if (botIds.has(account.bot_id)) return Result.error(`配置错误: 存在重复的 bot_id (${account.bot_id})`)
              botIds.add(account.bot_id)
            }
            if (account.user_id) {
              if (userIds.has(account.user_id)) return Result.error(`配置错误: 存在重复的 user_id (${account.user_id})`)
              userIds.add(account.user_id)
            }
          }
        }

        try {
          configSave()
          return Result.ok({}, '保存成功~')
        } catch (err) {
          return Result.error('保存失败: ' + err.message)
        }
      },
    },
  }
}
