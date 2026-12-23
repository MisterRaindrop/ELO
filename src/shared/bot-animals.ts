/**
 * The animal pictures a Bot can wear (avatarKind "animal", avatar = the id). The pictures were
 * drawn for Moshi with an image model (Codex image generation) and ship with the app under
 * src/renderer/src/bot/animals/<id>.jpg. The phone draws no pictures yet, so it is sent the
 * matching emoji.
 */
export const botAnimals = [
  { id: "fox", emoji: "🦊", label: "狐狸" },
  { id: "cat", emoji: "🐱", label: "猫" },
  { id: "shiba", emoji: "🐶", label: "柴犬" },
  { id: "panda", emoji: "🐼", label: "熊猫" },
  { id: "owl", emoji: "🦉", label: "猫头鹰" },
  { id: "turtle", emoji: "🐢", label: "海龟" },
  { id: "whale", emoji: "🐳", label: "鲸" },
  { id: "penguin", emoji: "🐧", label: "企鹅" },
  { id: "bear", emoji: "🐻", label: "熊" },
  { id: "rabbit", emoji: "🐰", label: "兔子" },
  { id: "koala", emoji: "🐨", label: "考拉" },
  { id: "lion", emoji: "🦁", label: "狮子" },
  { id: "tiger", emoji: "🐯", label: "老虎" },
  { id: "raccoon", emoji: "🦝", label: "浣熊" },
  { id: "hedgehog", emoji: "🦔", label: "刺猬" },
  { id: "otter", emoji: "🦦", label: "水獭" },
  { id: "hamster", emoji: "🐹", label: "仓鼠" },
  { id: "frog", emoji: "🐸", label: "青蛙" },
  { id: "monkey", emoji: "🐵", label: "猴子" },
  { id: "elephant", emoji: "🐘", label: "大象" },
  { id: "octopus", emoji: "🐙", label: "章鱼" },
  { id: "seal", emoji: "🦭", label: "海豹" },
  { id: "clownfish", emoji: "🐠", label: "小丑鱼" },
  { id: "redpanda", emoji: "🐾", label: "小熊猫" },
] as const;

export type BotAnimalId = (typeof botAnimals)[number]["id"];

const byId = new Map<string, (typeof botAnimals)[number]>(botAnimals.map((animal) => [animal.id, animal]));

export function isBotAnimal(value: unknown): value is BotAnimalId {
  return typeof value === "string" && byId.has(value);
}

/** The emoji the phone shows for an animal picture. */
export function botAnimalEmoji(id: string): string | undefined {
  return byId.get(id)?.emoji;
}

export function botAnimalLabel(id: string): string | undefined {
  return byId.get(id)?.label;
}

/**
 * The animal a Bot gets from its id (or any other stable text): always the same one for the same
 * text, and, given the animals `taken` by other Bots, one nobody wears yet while any are left.
 */
export function botAnimalFor(seed: string, taken: ReadonlySet<string> = new Set()): BotAnimalId {
  let hash = 2166136261;
  for (const char of seed) hash = Math.imul(hash ^ char.codePointAt(0)!, 16777619) >>> 0;
  const start = hash % botAnimals.length;
  for (let step = 0; step < botAnimals.length; step += 1) {
    const animal = botAnimals[(start + step) % botAnimals.length];
    if (!taken.has(animal.id)) return animal.id;
  }
  return botAnimals[start].id;
}
