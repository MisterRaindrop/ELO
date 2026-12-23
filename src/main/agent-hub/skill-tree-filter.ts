// Use the same portable regular expression in JS, the isolated Python reader and POSIX awk.
// Match individual components so an excluded directory is never traversed for an inventory.
export const excludedSkillComponent = /(^[.]|^node_modules$|[.](pem|key|p12|pfx|jks)$|^id_(rsa|ed25519)|credentials|secret)/iu;

export function isIgnoredSkillPath(path: string): boolean {
  return path.split("/").some(part => excludedSkillComponent.test(part));
}
