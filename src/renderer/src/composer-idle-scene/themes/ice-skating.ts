import { bladeTracks, spray } from "./winter-ice";
import { drawChild } from "./winter-people";
import { type ActFrame, winterTheme } from "./winter-renderer";
import { arrive, clamp, type Ctx, ease, edge, lerp, rimMargin, TAU } from "./winter-shared";

const INTRO = 2.25;
const OUTRO = 2.3;
const TRACK_SECONDS = 2.95;

// Stagger the crossings in depth. Sample the whole route, including both
// runs through the rim, so the blades never carve a future piece of a loop.
function skating(ctx: Ctx, frame: ActFrame): void {
  const { width, height, exit, play } = frame;
  if (exit >= OUTRO + TRACK_SECONDS) return;
  const time = play + exit;
  const compact = width < 420;
  const phases = compact ? [0, Math.PI, 0] : [0.35, 3.62, -0.52, 2.75];
  const styles = [0, 3, 1, 4];
  const span = Math.max(0, width - 52);
  const depth = Math.max(0, (height - 46) / 2);
  const speed = TAU / Math.min(14, 7.8 + width * 0.006);

  const skaters = phases.map((phase, i) => {
    const center = 0.22 + (0.56 * i) / (phases.length - 1);
    const radius = Math.min(center, 1 - center);
    const loops = i > 0 && i < phases.length - 1 ? 2 : 1;
    const sign = i === 0 ? -1 : 1;
    const entry = Math.cos(phase) > 0 ? -1 : 1;
    const delay = loops === 2 ? 0 : 0.28;
    const leave = Math.cos(phase + play * speed) > 0 ? 1 : -1;
    const lane = 36 + depth * (0.35 + (i * 1.3) / (phases.length - 1));
    const path = (t: number) => {
      const a = phase + t * speed;
      const x = 26 + span * (center + radius * Math.sin(a));
      const y = 36 + depth * (1 + sign * (loops === 2 ? Math.sin(2 * a) : Math.cos(a)));
      if (t >= 0 && t <= play) return { x, y };
      const entering = t < 0;
      const duration = (entering ? INTRO : OUTRO - 0.08) - delay;
      const remaining = duration + (entering ? t : play - t);
      const u = clamp(remaining / duration, 0, 1);
      const rim = edge(width, entering ? entry : leave, rimMargin(remaining));
      // Match the tangent of the loop at the join, including when the
      // departure cue lands near the tip of an eight.
      const join = phase + (entering ? 0 : play * speed);
      const anchor = 26 + span * (center + radius * Math.sin(join));
      const tangent = span * radius * speed * Math.cos(join) * duration;
      return {
        x: lerp(rim, anchor, arrive(u)) + (entering ? -1 : 1) * tangent * u * u * (1 - u),
        y: lerp(lane, y, arrive(u)),
      };
    };
    bladeTracks(ctx, path, time, TRACK_SECONDS, frame);
    return { ...path(time), i, phase, path, sign };
  });
  if (frame.phase === "done") return;

  skaters.sort((a, b) => a.y - b.y);
  for (const { x, y, i, phase, path, sign } of skaters) {
    const angle = phase + time * speed;
    // A full extra turn at the end of one glide per lap. Foreshorten
    // the arms and show the back of the hat on each revolution.
    const right = i === 0 || i === 3;
    const delta = (((angle + (right ? 0.25 : 0.75) * TAU) % TAU) - Math.PI) / speed;
    const progress = ease((delta + 0.84) / 1.68);
    const spin = Math.sin(Math.PI * progress) * ease(1 + time / 0.6) * ease(1 - exit / 0.6);
    const yaw = progress * 3 * Math.PI;
    const direction = x >= path(time - 0.02).x ? 1 : -1;
    const facing = spin > 0.001 ? (right ? 1 : -1) * (Math.cos(yaw) > 0 ? 1 : -1) : direction;
    const glide = Math.abs(Math.cos(angle));
    const stride = Math.sin(time * 4.9 + i * 2);
    const reach = (1 - 0.7 * Math.abs(Math.sin(yaw))) * (9 + spin * 2);
    const push = (1 - spin) * stride * (0.55 + glide * 0.45);
    drawChild(ctx, frame, {
      style: styles[i],
      x,
      y,
      facing,
      skating: true,
      lean: (1 - spin) * (1.1 - 2.5 * Math.sin(angle) * facing),
      drop: Math.abs(push) - 1,
      stride: 1 + 2 * push - 2 * spin,
      lift: 2 * push - 4 * spin,
      jump: 2.5 * spin,
      near: [-reach, -10 - 6 * spin + stride],
      far: [reach, -11 - 5 * spin - stride],
      smile: spin > 0.2,
      back: spin > 0.1 && Math.sin(yaw) * sign > 0.35,
      wind: (1 - spin) * (1.5 + glide * 4 + 0.45 * stride),
    });
    const age = delta + 0.56;
    if (time >= age && exit <= age && age >= 0 && age < 0.65) {
      const pivot = path(time - age);
      spray(ctx, pivot.x, pivot.y, age, right ? 1 : -1);
    }
  }
}

export const iceSkatingTheme = winterTheme(
  "ice-skating",
  { "zh-CN": "冰上滑冰", en: "Ice Skating" },
  {
    "zh-CN": "小小滑冰手在冰上绕出八字，转身时扬起细碎冰晶。",
    en: "Skaters trace figure eights and spin through a spray of ice.",
  },
  { enter: INTRO, exit: OUTRO },
  skating,
);
