import type { SeasonArt } from "../../../shared/skins";
import type { AnimatedEffect } from "./atmosphere";

export const seasonCopy: Record<SeasonArt, { scene: [string, string]; subtitle: [string, string] }> = {
  spring: { scene: ["粉樱 · 溪流 · 春日微风", "Blossoms · A quiet stream"], subtitle: ["SPRING / 风起，花落", "SPRING / A breeze in bloom"] },
  summer: { scene: ["月色 · 池塘 · 林间流萤", "Moonlight · A firefly pond"], subtitle: ["SUMMER / 借一点星光", "SUMMER / Borrow a little starlight"] },
  autumn: { scene: ["枫林 · 暖阳 · 金色落叶", "Maples · A golden woodland"], subtitle: ["AUTUMN / 把秋色收藏", "AUTUMN / Gather the golden hours"] },
  winter: { scene: ["雪山 · 松林 · 轻盈初雪", "Snow peaks · Frosted pines"], subtitle: ["WINTER / 静听雪落", "WINTER / A quieter kind of wonder"] },
};
export const effectCopy: Record<AnimatedEffect, {
  glyph: string; name: [string, string]; density: [string, string];
  pause: [string, string]; play: [string, string]; interaction: [string, string];
}> = {
  sakura: { glyph: "✿", name: ["樱花飘落", "Falling sakura"], density: ["花瓣密度", "Petal density"], pause: ["暂停飘落", "Pause petals"], play: ["播放飘落", "Play petals"], interaction: ["轻移鼠标，花瓣会向两侧散开。", "Move your pointer to gently scatter the petals."] },
  fireflies: { glyph: "✧", name: ["夏夜流萤", "Glowing fireflies"], density: ["流萤密度", "Firefly density"], pause: ["暂停流萤", "Pause fireflies"], play: ["播放流萤", "Play fireflies"], interaction: ["将鼠标停在风景中，附近的流萤会短暂靠近、亮起，再各自散开。", "Rest your pointer in the scene; nearby fireflies briefly approach, glow, then drift apart."] },
  leaves: { glyph: "❧", name: ["秋叶翩跹", "Tumbling leaves"], density: ["落叶密度", "Leaf density"], pause: ["暂停落叶", "Pause leaves"], play: ["播放落叶", "Play leaves"], interaction: ["轻移鼠标，像一阵风拨动枫叶，让它们翻转散开。", "Move your pointer like a breeze to turn and scatter the leaves."] },
  snow: { glyph: "❄", name: ["初雪轻落", "Gentle snowfall"], density: ["雪花密度", "Snowflake density"], pause: ["暂停飘雪", "Pause snow"], play: ["播放飘雪", "Play snow"], interaction: ["轻移鼠标，身边的雪花会旋转着绕开。", "Move your pointer to swirl the snowflakes around it."] },
};
