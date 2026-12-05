# dsh-voice-deepseek-asr

给 `@deepseek-ai/dsh-experimental-voice-input-bundle` 补上 **DeepSeek 云端语音识别** 的本地插件（backport / stopgap）。

> ## ⚠️ 这只是权宜之计
>
> 这个仓库只服务于一种情况：**机器被操作系统卡住，只能停在 Node 22，升不到 dsh `0.2.3-alpha.3+`**（典型是 macOS 12 的 Mac）。
>
> 如果你的机器能跑 Node 24，**请不要用这个**。上游已经在 `0.2.3-alpha.3` 里原生实现了 `speech-to-text-deepseek`；等它进入 rc、正式发布后用官方的即可。这里调用的是未公开的 `/v1/tools/asr` 接口，随时可能失效。
>
> **Stopgap, not a general solution.** This adds DeepSeek cloud speech recognition to dsh's experimental Voice Input for installs that cannot upgrade to dsh `0.2.3-alpha.3+` because their OS caps Node at 22 (macOS 12 and similar). If your machine can run Node 24, don't use this — wait for the official `speech-to-text-deepseek` to reach the rc line. It targets an undocumented endpoint and may break without notice.

## 它做什么

- 向现有的 `speechToText` 服务注册一个 `cloud` 识别器，名称显示为 **DeepSeek Cloud**。
- 每次录音完整上传到 `POST https://api.deepseek.com/v1/tools/asr`（multipart，字段名 `file`）。
- 认证顺序与上游一致：
  1. 已登录的 DeepSeek 账号（`ctx.deepseekAccount.resolveToken`，请求头 `x-dsh-auth-token`）；
  2. 没有账号时退回 `DEEPSEEK_API_KEY` 凭据（`Authorization: Bearer`）。
- 录音在内存里校验（16 kHz / 单声道 / PCM16 WAV、≤120 秒、≤8 MiB），不落盘。
- 不导入任何 dsh 内部模块，因此不依赖 `0.2.1-rc.5` 的具体包结构。

## 为什么会有这个仓库

上游的云端识别在 `0.2.3-alpha.3` 落地（`packages/experimental/speech-to-text-deepseek`），但该版本的 `engines` 是 `^24.22.3 || >=26.13.1`。macOS 12 最高只能到 Node 22，因此这类机器被挡在门外。

这个包把同一套能力做成一个独立 provider，挂到旧版 `speechToText` 服务上，不改 dsh 本体。它**不是**上游实现的分支，也不会跟随上游更新。

## 兼容性

- 实测：dsh `0.2.1-rc.5`、Node `22.23.4`、macOS 12。
- 需要 `@deepseek-ai/dsh-experimental-voice-input-bundle` 提供 `speechToText`、Remote 接口和麦克风 UI。
- 在更高版本的 dsh 上大概率也能加载，但没有必要——直接用官方实现。

## 安装

### 方式 A：插件管理器（推荐）

1. 把本仓库装进当前 DSH profile：`plugin_manager` 的 `install_bundle`，目标填本目录的绝对路径。
2. 启用 **Voice Input**（`@deepseek-ai/dsh-experimental-voice-input-bundle`）。它提供语音服务、Remote 接口和麦克风 UI。
3. 本包的 patch 会把 `speech-to-text` 的默认识别器改成 `deepseek-asr`；也可以在 Voice Input 详情里手动把 **Recognizer** 选成 **DeepSeek Cloud**。
4. **刷新一次浏览器页面**：麦克风按钮是客户端插件，启用后要重新加载页面才会出现。

### 方式 B：手工挂载

在 profile 的 `cordis.patch.yml` 里加一行：

```yaml
- insert:
    - id: voice-deepseek-asr
      name: 'dsh-voice-deepseek-asr'
```

并确保 `@deepseek-ai/dsh-experimental-voice-input-bundle` 也在 profile 的 bundles 列表里。

## 配置

所有字段都有默认值，通常不用写：

```yaml
- id: voice-deepseek-asr
  name: 'dsh-voice-deepseek-asr'
  config:
    providerId: deepseek-asr
    endpoint: https://api.deepseek.com/v1/tools/asr
    apiKeyEnv: DEEPSEEK_API_KEY
    timeoutMs: 60000
    maxRequestBytes: 8388608
    maxDurationSeconds: 120
```

## 已验证

在 macOS 12 / Node 22.23.4 / dsh 0.2.1-rc.5 上用真实账号跑通：

- 账号 token → 16 kHz WAV → `text: "Hello, this is a voice input test."`
- API key → 同一段录音，结果一致
- 错误 token → 明确提示重新登录
- 非 WAV 输入 → 在本地被拒绝，不会发请求

## 限制

- 云端接口是实验性内部接口（`/v1/tools/asr`），上游随时可能改路径、字段或鉴权头；改了只需要改 `index.js` 顶部的常量。
- 账号 token 只会发给 `https://api.deepseek.com`（dsh 的 `resolveToken` 按 origin 放行）。如果把 `endpoint` 改到别的域，账号路径会失效，只能走 API key。
- 服务端限制 8 MiB / 120 秒；超过会在本地先拦下。
- 一次只用一个识别器。`0.2.1-rc.5` 的 `speechToText` 没有上游 `auto` / `autoOrder` 的自动回退，云端失败时不会自动切到本地 SenseVoice；需要手动在 Recognizer 里切换。
- 只补 Host 端识别器，不改上游 UI。上游 0.2.3 的“未登录”引导没有移植；未登录时录音会直接报错提示登录。

## 隐私

录音会完整上传到 DeepSeek 的云端接口。不录音、不点麦克风时不会发送任何数据。账号 token 只在 Host 进程内使用，并且只发往 `https://api.deepseek.com`。

## License

[MIT](LICENSE)
