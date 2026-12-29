import { bladeTracks, spray } from "./winter-ice";
import { head, INK, OUTFITS, type Outfit, skate, sleeve } from "./winter-people";
import { type ActFrame, type WinterFrame, winterTheme } from "./winter-renderer";
import {
  arrive,
  type Ctx,
  ease,
  edge,
  facet,
  glint,
  lerp,
  line,
  oval,
  type Point,
  rect,
  rimMargin,
  shadow,
  snap,
  TAU,
} from "./winter-shared";

const INTRO = 3.8;
const SET_DOWN = 1.75;
const LIFT = 0.55;
const HUDDLE = 1.35;
const LEAVE = 1.9;
const COAST = 1.6;
const OUTRO = COAST + HUDDLE + LIFT + LEAVE;
const PERIOD = 8;
const FIRST_PASS = 1.25;
const RETURN_PASS = 3.36;
const SHOT = 5.25;
const CONTACT = 5.72;
const WHITE = "#fff7dd";
const TEAMS: Outfit[] = [
  { ...OUTFITS[0], coat: ["#ffb18a", "#e84a40", "#aa2739", "#61263b"] },
  { ...OUTFITS[3], coat: ["#64cbd1", "#146a78", "#114759", "#182d48"] },
];

function crease(ctx: Ctx, x: number, y: number, side: number, dark: boolean, size: number): void {
  if (!size) return;
  ctx.save();
  ctx.translate(Math.round(x), Math.round(y));
  ctx.scale(side * size, size);
  oval(ctx, dark ? "#459ed54a" : "#479acc38", 5, 0, 20, 12);
  ctx.strokeStyle = "#eb68678c";
  ctx.lineWidth = 0.8;
  ctx.beginPath();
  ctx.ellipse(0, 0, 25, 13, 0, -Math.PI / 2, Math.PI / 2);
  ctx.stroke();
  ctx.restore();
}

function goal(ctx: Ctx, x: number, y: number, side: number, dark: boolean, lift: number): void {
  ctx.save();
  ctx.translate(Math.round(x), Math.round(y));
  ctx.scale(side, 1);
  facet(ctx, dark ? "#09203c91" : "#4679a05c", -13, -10, 0, -11, 10, 13, -11, 10);
  ctx.translate(0, -lift);
  // Two planes of netting, with the top rail catching the light.
  facet(ctx, "#2c527690", -12, -20, 0, -26, 0, 10, -12, 10);
  facet(ctx, "#12335277", -12, -5, 0, -8, 0, 10, -12, 10);
  for (let i = 0; i <= 5; i++) {
    const u = i / 5;
    line(ctx, "#ebfdffce", 0.65, -12 + u * 12, -20 - 6 * u, -12 + u * 12, 10);
  }
  for (let i = 0; i < 12; i++) {
    line(ctx, "#ffffffcc", 0.65, -12, 10 - 2.5 * i, 0, 10 - 3 * i);
  }
  for (const [ax, ay, bx, by] of [
    [-12, -20, -12, 10],
    [-12, -20, 0, -26],
    [-12, 10, 0, 10],
    [0, -26, 0, 10],
    [-12, -5, 0, -8],
  ]) {
    line(ctx, "#742638", 2.9, ax, ay, bx, by);
    line(ctx, "#f54136", 1.9, ax, ay - 0.3, bx, by - 0.3);
    line(ctx, dark ? "#ffd7b7" : "#ffab83", 0.6, ax - 0.5, ay - 0.8, bx - 0.5, by - 0.8);
  }
  rect(ctx, WHITE, -10, -22, 4, 1);
  rect(ctx, "#bce4fb", -12, 10, 13, 1);
  ctx.restore();
}

function helmet(ctx: Ctx, team: Outfit, goalie: boolean): void {
  const [light, mid, shade, deep] = team.coat;
  rect(ctx, INK, -7, -23, 14, 5);
  rect(ctx, INK, -5, -25, 10, 3);
  rect(ctx, deep, -6, -22, 12, 4);
  rect(ctx, mid, -5, -24, 10, 4);
  rect(ctx, light, -4, -24, 7, 1);
  rect(ctx, WHITE, -6, -22, 12, 1);
  rect(ctx, shade, -6, -21, 4, 5);
  rect(ctx, mid, -5, -20, 2, 3);
  rect(ctx, INK, -4, -19, 1, 1);
  rect(ctx, "#fffbee", 0, -25, 2, 5);
  rect(ctx, INK, 2, -20, 6, 1);
  rect(ctx, "#a6efff99", 0, -19, 7, 1);
  rect(ctx, "#e3f9ff", -2, -16, 2, 1);
  if (goalie) {
    for (let i = 0; i < 3; i++) {
      rect(ctx, "#344658", 1 + i * 2, -19, 0.8, 5);
      rect(ctx, "#d5edfb", -1, -18 + 2 * i, 8, 0.7);
    }
  }
}

function pads(ctx: Ctx, shade: string, block: number): void {
  for (const side of [-1, 1]) {
    const x = side * (4 + Math.round(2 * block));
    rect(ctx, INK, x - 3, -8, 7, 8);
    rect(ctx, "#abc2d4", x - 2, -8, 5, 7);
    rect(ctx, WHITE, x - 1, -8, 4, 6);
    rect(ctx, shade, x - 2, -6, 5, 1);
    rect(ctx, shade, x - 2, -3, 5, 1);
    rect(ctx, "#ffffff", x, -7, 1, 5);
  }
}

interface PlayerPose extends Point {
  team: number;
  phase: number;
  cheer?: number;
  swing?: number;
  goalie?: boolean;
  block?: number;
  facing?: number;
  grip?: number;
  lift?: number;
}

function player(ctx: Ctx, frame: WinterFrame, pos: PlayerPose): void {
  const { team, phase, cheer = 0, swing = 0, goalie = false, block = 0 } = pos;
  const { dark, dpr, time } = frame;
  const outfit = TEAMS[team];
  const [light, mid, shade, deep] = outfit.coat;
  const stride = goalie ? 0 : Math.sin(time * 6.4 + phase);
  const grip = pos.grip ?? 0;
  const lean = goalie ? Math.round(block * 1.5) : Math.round((2 + stride - 2 * cheer) * (1 - grip));
  const drop = Math.round(goalie ? 1 + 3 * block : 1 + Math.abs(stride) - cheer + 2 * grip * (1 - (pos.lift ?? 0)));
  ctx.save();
  ctx.translate(snap(pos.x, dpr), snap(pos.y, dpr));
  shadow(ctx, dark, cheer);
  ctx.scale(pos.facing ?? (team === 0 ? 1 : -1), 1);
  ctx.translate(0, -Math.round(cheer * 4));
  const stance = 4 + Math.round(2 * (goalie ? block : stride));
  skate(ctx, stance, -1, 2, drop - 5);
  skate(ctx, -stance, -Math.round(Math.max(0, 2 * stride)), -2, drop - 5);
  ctx.save();
  ctx.translate(lean, drop);
  sleeve(ctx, outfit, 3, 7, -9 - 8 * cheer);
  // Broad padded shoulders, striped sweater and a stitched crest.
  rect(ctx, INK, -6, -14, 12, 10);
  rect(ctx, INK, -7, -13, 14, 5);
  rect(ctx, deep, -5, -13, 10, 8);
  rect(ctx, mid, -3, -13, 8, 8);
  rect(ctx, light, -5, -13, 10, 1);
  rect(ctx, WHITE, -5, -7, 10, 1);
  rect(ctx, WHITE, 0, -11, 4, 2);
  rect(ctx, WHITE, 1, -12, 2, 4);
  rect(ctx, shade, 1, -11, 2, 2);
  head(ctx, outfit, cheer ? "cheer" : "idle", time + phase);
  helmet(ctx, outfit, goalie);
  const handX = goalie ? -7 - block * 3 : lerp(3 - 9 * cheer + swing * 0.35, -9 - lean, grip);
  const handY = goalie ? -10 - block * 3 : lerp(-7 - 9 * cheer, -5 - 4 * (pos.lift ?? 0) - drop, grip);
  sleeve(ctx, outfit, -4, Math.round(handX), Math.round(handY));
  rect(ctx, WHITE, handX - 1, handY - 1, 3, 1);
  ctx.restore();
  if (goalie) {
    pads(ctx, shade, block);
    const gloveX = Math.round(lean + handX) - 3;
    const gloveY = Math.round(drop + handY) - 2;
    rect(ctx, INK, gloveX, gloveY, 7, 6);
    rect(ctx, WHITE, gloveX + 1, gloveY, 5, 5);
    rect(ctx, shade, gloveX + 1, gloveY + 2, 5, 1);
  }
  // The pass and shot both start at the moving blade.
  const ax = 6 + lean + 2 * cheer + swing * 0.25;
  const bx = 12 + swing;
  const ay = -12 - 6 * cheer;
  const by = -1 - 25 * cheer;
  line(ctx, INK, 2.2, ax, ay, bx, by);
  line(ctx, "#db995c", 0.9, ax + 0.3, ay, bx, by);
  if (dark) rect(ctx, "#acd7ec", bx - 1, by + 1, 7, 1);
  rect(ctx, INK, bx - 1, by - 1, 7, 2.5);
  rect(ctx, INK, bx + 4, by - 2, 2, 2);
  rect(ctx, "#c6d4de", bx + 2, by - 1, 1, 2);
  ctx.restore();
}

// A possession ends with the teams in the exact mirrored starting
// formation. This keeps all four skaters and the puck moving through
// saves, celebrations, and the change of attacking direction.
function hockey(ctx: Ctx, frame: ActFrame): void {
  const { width, height, dark, exit } = frame;
  if (exit >= OUTRO + 1.65) return;
  // Let the last rush reach the keeper before the whistle. Freeze the
  // formation at that exact instant as the two wingers return to the posts.
  const time = Math.max(0, frame.play) + Math.min(exit, COAST);
  const pack = Math.max(0, exit - COAST);
  const clock = frame.play + exit;
  const gather = ease(pack / HUDDLE);
  const lift = 1 - ease((frame.time - SET_DOWN) / LIFT) + ease((pack - HUDDLE) / LIFT);
  const grip = 1 - ease((frame.time - SET_DOWN - LIFT) / 0.38) + ease((pack - HUDDLE + 0.38) / 0.38);
  const center = width / 2;
  const mid = Math.max(38, height * 0.62);
  const depth = Math.max(0, Math.min(mid - 34, height - mid - 9, 34));
  const goalX = Math.max(0, Math.min(center - 20, width * 0.16 + 62, 255));
  const range = Math.max(0, goalX - 46);
  const play = Math.floor(time / PERIOD);
  const t = time % PERIOD;
  const attack = play % 2;
  const dir = attack ? -1 : 1;
  const scored = play % 4 === 1 || play % 4 === 2;
  const target = center + dir * goalX;
  const start = [-0.98, -0.45, 0.28, -0.34];
  const rush = [0.41, 0.04, 0.67, 0.98];

  function position(id: number, clock: number): Point {
    const turn = Math.floor(clock / PERIOD);
    const age = clock - turn * PERIOD;
    const side = turn % 2 === 0 ? 1 : -1;
    const role = side > 0 ? id : (id + 2) % 4;
    const lane = id === 0 || id === 3 ? -1 : 1;
    const push = ease((age - 0.28 * role) / (5.2 - 0.22 * role));
    const retreat = ease((age - 5.7) / 2.3);
    const x = lerp(lerp(start[role], rush[role], push), -start[(role + 2) % 4], retreat);
    const y = lane * (0.69 + 0.29 * Math.sin((clock * TAU) / 4 + id * 2));
    const faceoff = 1 - ease(clock / 1.1);
    const wing = id % 2 === 1;
    const opening = (id < 2 ? -1 : 1) * (wing ? range * 0.78 : 15);
    return {
      x: center + lerp(side * range * x, opening, faceoff),
      y: mid + depth * y * (wing ? 1 : 1 - faceoff),
    };
  }

  function swing(role: number, age: number): number {
    if (role > 1) return 0;
    const release = role === 1 ? RETURN_PASS : age < RETURN_PASS ? FIRST_PASS : SHOT;
    const u = age - release;
    const windup = ease((u + 0.42) / 0.28);
    const strike = ease((u + 0.14) / 0.18);
    return windup * lerp(-5, 4, strike) * ease((0.42 - u) / 0.38);
  }

  function blade(role: number, age: number): Point {
    const pos = position((attack * 2 + role) % 4, play * PERIOD + age);
    return { x: pos.x + (role < 2 ? dir : -dir) * (15 + swing(role, age)), y: pos.y - 1 };
  }

  const shotY = mid + dir * 8;
  const goalieX = target - dir * 15;
  const stop = { x: scored ? target + dir * 3 : goalieX - dir * 3, y: shotY };
  const pass = (a: Point, b: Point, f: number) => ({ x: lerp(a.x, b.x, f), y: lerp(a.y, b.y, f) });
  function puckAt(age: number): Point {
    if (age < FIRST_PASS) return blade(0, age);
    if (age < 1.78) return pass(blade(0, FIRST_PASS), blade(1, 1.78), (age - FIRST_PASS) / (1.78 - FIRST_PASS));
    if (age < RETURN_PASS) return blade(1, age);
    if (age < 3.86) return pass(blade(1, RETURN_PASS), blade(0, 3.86), (age - RETURN_PASS) / (3.86 - RETURN_PASS));
    if (age < SHOT) return blade(0, age);
    if (age < CONTACT) return pass(blade(0, SHOT), stop, (age - SHOT) / (CONTACT - SHOT));
    if (age < 6.65) return stop;
    if (age < 7.38) return pass(stop, blade(2, 7.38), (age - 6.65) / 0.73);
    return blade(2, age);
  }

  function route(id: number, at: number): Point {
    const keeper = id >= 4;
    const carrier = !keeper && id % 2 === 1;
    const team = keeper ? id - 4 : Math.floor(id / 2);
    const inward = team ? -1 : 1;
    const post = center - inward * goalX;
    const age = Math.max(0, at - frame.play - COAST);
    const skateTime = Math.max(0, at - age);
    const lane = mid + (keeper ? 5 : carrier ? -9 : 13);
    const carry = { x: post + inward * 9, y: mid - 9 };
    let pos: Point;
    if (keeper) {
      const local = skateTime % PERIOD;
      const defend = team !== Math.floor(skateTime / PERIOD) % 2;
      const block = defend ? ease((local - SHOT) / 0.43) * ease((7.25 - local) / 0.72) : 0;
      const possession = Math.floor(skateTime / PERIOD) % 4;
      const missed = possession === 1 || possession === 2;
      const follow = Math.sin(skateTime * 2 + team) * 3;
      pos = { x: post + inward * 15, y: mid + lerp(follow, inward * (missed ? 6 : -8), block) };
    } else pos = position(id, skateTime);
    if (at < 0) {
      const elapsed = at + INTRO;
      const delay = keeper ? 0.7 : carrier ? 0 : 0.17;
      const rim = edge(width, -inward, rimMargin(elapsed - delay, 32));
      if (carrier) {
        const travel = arrive(elapsed / SET_DOWN);
        const held = { x: lerp(rim, carry.x, travel), y: carry.y };
        return pass(held, pos, ease((elapsed - SET_DOWN - LIFT) / (INTRO - SET_DOWN - LIFT)));
      }
      const u = arrive((elapsed - delay) / (INTRO - delay - (keeper ? 0.48 : 0.35)));
      return pass({ x: rim, y: lane }, pos, u);
    }
    if (age <= 0) return pos;
    const meet = carrier ? carry : { x: post + inward * (keeper ? 17 : 34), y: lane };
    const wait = keeper ? 0.46 : carrier ? 0 : 0.22;
    const remaining = HUDDLE + LIFT + LEAVE - wait - age;
    const rim = edge(width, -inward, rimMargin(remaining, 32));
    const travel = arrive(remaining / LEAVE);
    return pass({ x: rim, y: lane }, pass(pos, meet, ease(age / HUDDLE)), travel);
  }

  const players = Array.from({ length: 6 }, (_, id) => {
    const path = (at: number) => route(id, at);
    bladeTracks(ctx, path, clock, 1.65, frame);
    return { id, ...path(clock) };
  });
  if (frame.phase === "done") return;
  const block = ease((t - SHOT) / 0.43) * ease((7.25 - t) / 0.72) * (1 - gather);
  for (const team of [0, 1]) {
    const inward = team ? -1 : 1;
    const winger = players[team * 2 + 1];
    const post = center - inward * goalX;
    const x = lift > 0 ? winger.x - inward * 9 : post;
    crease(ctx, post, mid, inward, dark, 1 - lift);
    goal(ctx, x, mid, inward, dark, lift * 10);
  }
  // The centre brings the puck on his blade, drops it at centre ice
  // and scoops it into his glove on the way home.
  const centre = players[0];
  const puck =
    frame.play < 0
      ? { x: centre.x + 15, y: centre.y - 1 - 8 * (1 - ease((frame.play + 0.35) / 0.35)) }
      : pass(puckAt(t), { x: centre.x + 5, y: centre.y - 6 }, gather);
  const impact = t - CONTACT;
  const cheer = scored ? ease(impact / 0.32) * ease((1.29 - impact) / 0.42) * (1 - gather) : 0;
  players.sort((a, b) => a.y - b.y);
  for (const pos of players) {
    const goalie = pos.id >= 4;
    const team = goalie ? pos.id - 4 : Math.floor(pos.id / 2);
    const attacking = !goalie && team === attack;
    const carrier = !goalie && pos.id % 2 === 1;
    player(ctx, frame, {
      ...pos,
      team,
      phase: pos.id * 1.7,
      cheer: attacking ? cheer : 0,
      swing: attacking ? swing(pos.id % 2, t) * (1 - gather) : 0,
      goalie,
      block: goalie && team !== attack ? block : 0,
      grip: carrier ? grip : 0,
      lift,
      facing: (team ? -1 : 1) * (pack > HUDDLE && goalie ? -1 : 1),
    });
    if (attacking && !pack) spray(ctx, pos.x, pos.y, t - SHOT, -dir);
  }
  if (!pack) spray(ctx, goalieX, shotY, impact, -dir);
  if (cheer) {
    // A short fan above the scoring post, timed to the stick salute.
    const burst = ease(impact / 1.18);
    for (let i = -2; i <= 2; i++) {
      const x = target - dir * (i * (3 + 6 * burst) + 4);
      const y = mid - 25 - (9 - 2 * Math.abs(i)) * Math.sin(burst * Math.PI);
      glint(ctx, x, y, 3 * cheer, dark ? "#ffbb50" : "#ff912f");
      glint(ctx, x, y, 2 * cheer, "#fffee3");
    }
  }
  if (!pack && t > SHOT && t < CONTACT + 0.055) {
    const tail = puckAt(Math.max(SHOT, t - 0.055));
    line(ctx, "#ffffffb0", 1.4, tail.x, tail.y, puck.x, puck.y);
  }
  oval(ctx, "#10233b66", puck.x + 1, puck.y + 1, 3.9, 1.8);
  oval(ctx, dark ? "#d8f6ff" : "#f3fdffcc", puck.x, puck.y, 4.1, 3.05);
  oval(ctx, "#071223", puck.x, puck.y, 3.3, 2.35);
  oval(ctx, "#304355", puck.x, puck.y - 0.78, 2.8, 1.35);
  rect(ctx, "#d3edf9", puck.x - 1.7, puck.y - 1.8, 1.65, 0.65);
}

export const iceHockeyTheme = winterTheme(
  "ice-hockey",
  { "zh-CN": "冰面冰球", en: "Ice Hockey" },
  {
    "zh-CN": "两队小球员传球、射门，守门员滑向门前扑救。",
    en: "Two teams trade passes, take shots and celebrate goals on the ice.",
  },
  { enter: INTRO, exit: OUTRO },
  hockey,
);
