import type { Language } from "../../../shared/contracts";
import { activeLanguage } from "../locale";

/** Translate only service-owned copy; paths and raw process diagnostics stay intact. */
export function voiceSettingsText(text: string, language?: Language): string {
  if (activeLanguage(language) !== "en") return text;
  const copy: Record<string, string> = {
    "端口 8768 已被已有服务占用，请先停止该服务，或切换为连接已有服务。": "Port 8768 is in use. Stop that service, or connect to the existing service.",
    "端口 8768 已被其他程序占用，当前不是兼容的 Qwen 服务。": "Port 8768 is in use by a service that is not compatible with Qwen.",
    "无效的语音服务模式。": "Invalid voice service mode.", "请先暂停当前部署。": "Pause the current setup first.",
    "端口必须是 1024 到 65535 之间的整数。": "Port must be an integer between 1024 and 65535.",
    "当前一键部署只支持 Apple 芯片 Mac。": "Setup requires a Mac with Apple silicon.",
    "Qwen 部署没有完成。": "Qwen setup is incomplete.", "安装已暂停。再次点击部署可继续下载。": "Installation paused. Resume setup to continue downloading.",
    "请先选择 ELO 部署模式。": "Select Deploy with ELO first.", "请等待部署完成或先暂停部署。": "Wait for setup to finish or pause it first.",
    "语音识别服务没有在 120 秒内就绪，请查看日志：": "Speech recognition was not ready within 120 seconds. See the log: ",
    "语音识别服务已退出，请查看日志：": "Speech recognition exited. See the log: ",
    "退出码 ": "Exit code ",
    "Qwen 语音输出": "Qwen speech output", "语音识别环境": "Speech recognition runtime",
    "Whisper 识别模型": "Whisper recognition model", "本地模型": "Local model", "约 ": "About ",
    "部署已暂停。再次点击部署可从这里继续。": "Setup paused. Resume setup to continue.",
    "部署已暂停。": "Setup paused.", "本地语音已部署。": "Local voice is ready.",
    "本地语音只支持 Apple 芯片 Mac。": "Local voice requires a Mac with Apple silicon.",
    "部署失败，请重试。": "Setup failed. Try again.", "操作失败，请重试。": "Action failed. Try again.",
    "安装失败，请重试。": "Installation failed. Try again.", "请先部署 Qwen 本地语音服务。": "Set up the Qwen voice service first.",
    "端口 8768 已被已有服务占用。请停止已有服务后重试，或切换为连接已有服务。": "Port 8768 is in use. Stop that service and retry, or connect to the existing service.",
    "正在启动 Qwen 本地语音服务…": "Starting the Qwen voice service…", "正在加载 Qwen 音色…": "Loading Qwen voices…",
    "Qwen 本地语音服务已就绪。": "The Qwen voice service is ready.",
    "语音服务已退出，请查看日志：": "The voice service exited. See the log: ",
    "语音服务启动失败，请查看日志：": "The voice service failed to start. See the log: ",
    "Qwen 模型加载失败：": "Qwen model failed to load: ", "未知错误": "Unknown error", "未知状态": "Unknown state",
    "Ollama 安装包校验失败，已删除。请重试。": "Ollama download failed verification and was deleted. Try again.",
    "Ollama 安装包里没有找到 ollama 程序。": "The Ollama download does not contain the ollama program.",
    "Ollama 启动失败，请查看日志：": "Ollama failed to start. See the log: ",
    "LiveKit 服务启动失败，请查看日志：": "LiveKit failed to start. See the log: ",
    "Qwen 本地语音服务管理不可用。": "Qwen voice service management is unavailable.",
  };
  // Longer messages first, so a full sentence wins over a shared fragment.
  let result = text;
  for (const [zh, en] of Object.entries(copy).sort((a, b) => b[0].length - a[0].length)) result = result.replaceAll(zh, en);
  return result.replace(/下载 (.+?) 失败：/gu, "Failed to download $1: ")
    .replace(/(.+?) 没有下载完成：/gu, "$1 download is incomplete: ")
    .replace(/端口 (\d+) 已被已有服务占用，请先停止该服务、修改端口，或切换为连接已有服务。/gu, "Port $1 is in use. Stop that service, change the port, or connect to the existing service.")
    .replace(/端口 (\d+) 已被已有服务占用。请停止已有服务、修改端口后重试，或切换为连接已有服务。/gu, "Port $1 is in use. Stop that service, change the port and retry, or connect to the existing service.")
    .replace(/端口 (\d+) 已被已有服务占用，请先停止该服务，或切换为连接已有服务。/gu, "Port $1 is in use. Stop that service, or connect to the existing service.")
    .replace(/端口 (\d+) 已被已有服务占用。请停止已有服务后重试，或切换为连接已有服务。/gu, "Port $1 is in use. Stop that service and retry, or connect to the existing service.")
    .replace(/端口 (\d+) 已被其他程序占用，当前不是兼容的 Qwen 服务。/gu, "Port $1 is in use by a service that is not compatible with Qwen.")
    .replace(/端口 (\d+) 已被其他程序占用，无法启动 Ollama。/gu, "Port $1 is in use. Cannot start Ollama.")
    .replace(/ 失败：/gu, " failed: ");
}
