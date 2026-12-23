import type { VoiceService } from "../voice/voice-service";

/** Shares the desktop preferences without exposing credential management. */
export function registerMobileVoiceSettings(commands: Map<string, (input: unknown) => unknown>, service: VoiceService): void {
  commands.set("voice:config", (value) => service.config((value as { provider?: unknown })?.provider));
  commands.set("voice:set-provider", (value) => service.setProvider((value as { provider?: unknown })?.provider));
  commands.set("voice:set-voice", (value) => {
    const input = value as { voice?: unknown; provider?: unknown };
    return service.setVoice(input?.voice, input?.provider);
  });
}
