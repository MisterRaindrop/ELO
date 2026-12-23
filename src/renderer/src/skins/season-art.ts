import type { SeasonArt } from "../../../shared/skins";

type Random = () => number;
const W = 1440, H = 900;
const skies: Record<SeasonArt, string[]> = {
  spring: ["#65536f", "#dba8b1", "#f4d1b5"],
  summer: ["#061e2b", "#1b5457", "#62907b"],
  autumn: ["#513b50", "#c47e62", "#f2cd8d"],
  winter: ["#233b5c", "#7295b9", "#c4dae8"],
};

function disc(ctx: CanvasRenderingContext2D, x: number, y: number, radius: number, color: string): void {
  ctx.fillStyle = color; ctx.beginPath(); ctx.arc(x, y, radius, 0, Math.PI * 2); ctx.fill();
}
function halo(ctx: CanvasRenderingContext2D, x: number, y: number, radius: number, color: string): void {
  const glow = ctx.createRadialGradient(x, y, 0, x, y, radius);
  glow.addColorStop(0, `${color}70`); glow.addColorStop(.38, `${color}20`); glow.addColorStop(1, `${color}00`);
  ctx.fillStyle = glow; ctx.fillRect(0, 0, W, H);
}
function ridge(ctx: CanvasRenderingContext2D, y: number, amplitude: number, phase: number, color: string): void {
  ctx.beginPath(); ctx.moveTo(-20, H + 10);
  for (let x = -20; x <= W + 20; x += 12) ctx.lineTo(x, y + Math.sin(x / 230 + phase) * amplitude + Math.sin(x / 99 + phase) * amplitude * .14);
  ctx.lineTo(W + 20, H + 10); ctx.closePath(); ctx.fillStyle = color; ctx.fill();
}
function tree(ctx: CanvasRenderingContext2D, x: number, y: number, scale: number, colors: string[], random: Random): void {
  ctx.save(); ctx.translate(x, y); ctx.scale(scale, scale); ctx.lineCap = "round";
  ctx.strokeStyle = colors[0];
  const limbs = [
    [0, 0, -20, -190, 24, -300, 18, -490],
    [0, -100, -5, -250, -100, -285, -150, -410],
    [5, -170, 130, -265, 90, -330, 160, -455],
    [14, -290, -45, -345, -35, -420, -74, -508],
    [70, -253, 165, -290, 218, -302, 238, -355],
    [-55, -286, -143, -306, -210, -305, -243, -350],
  ];
  limbs.forEach((points, index) => {
    ctx.lineWidth = index === 0 ? 21 : 11 - index;
    ctx.beginPath(); ctx.moveTo(points[0], points[1]); ctx.bezierCurveTo(points[2], points[3], points[4], points[5], points[6], points[7]); ctx.stroke();
  });
  // Overlapping translucent clusters give each canopy a soft, irregular edge.
  [[18, -490, 110], [-150, -410, 105], [160, -455, 112], [-74, -508, 85], [238, -355, 78], [-243, -350, 72]].forEach(([cx, cy, radius]) => {
    for (let i = 0; i < 65; i++) {
      const angle = random() * Math.PI * 2, distance = Math.sqrt(random()) * radius;
      ctx.fillStyle = colors[1 + Math.floor(random() * (colors.length - 1))];
      ctx.beginPath(); ctx.ellipse(cx + Math.cos(angle) * distance, cy + Math.sin(angle) * distance * .56, 8 + random() * 24, 4 + random() * 13, random(), 0, Math.PI * 2); ctx.fill();
    }
  });
  ctx.restore();
}
function pine(ctx: CanvasRenderingContext2D, x: number, y: number, height: number, color: string, snowy = false): void {
  ctx.fillStyle = color; ctx.fillRect(x - height * .012, y - height, height * .024, height);
  for (let tier = 0; tier < 7; tier++) {
    const top = y - height + tier * height * .1, half = height * (.06 + tier * .035), bottom = top + height * .26;
    ctx.fillStyle = color; ctx.beginPath(); ctx.moveTo(x, top); ctx.lineTo(x + half, bottom - height * .018); ctx.lineTo(x, bottom); ctx.lineTo(x - half, bottom - height * .018); ctx.closePath(); ctx.fill();
    if (snowy) {
      ctx.fillStyle = "#d6e8edbb"; ctx.beginPath(); ctx.moveTo(x, top + height * .015); ctx.lineTo(x + half * .84, bottom - height * .043); ctx.lineTo(x + half * .18, bottom - height * .075); ctx.lineTo(x - half * .8, bottom - height * .042); ctx.closePath(); ctx.fill();
    }
  }
}
function grasses(ctx: CanvasRenderingContext2D, color: string, random: Random, count: number): void {
  ctx.strokeStyle = color; ctx.lineWidth = 1.5;
  for (let i = 0; i < count; i++) {
    const x = random() * W, y = 805 + random() * 95, length = 20 + random() * 75;
    ctx.beginPath(); ctx.moveTo(x, y); ctx.quadraticCurveTo(x - 8, y - length * .7, x + (random() - .5) * 30, y - length); ctx.stroke();
  }
}

// Original, deterministic local illustrations. No downloads, executable packs,
// or per-frame landscape redraws; only the light particle layer is animated.
export function drawSeasonArtwork(ctx: CanvasRenderingContext2D, kind: SeasonArt, width: number, height: number, random: Random): void {
  ctx.save(); ctx.scale(width / W, height / H);
  const sky = ctx.createLinearGradient(0, 0, W * .15, H);
  skies[kind].forEach((color, index) => sky.addColorStop(index / 2, color));
  ctx.fillStyle = sky; ctx.fillRect(0, 0, W, H);
  halo(ctx, 1020, 260, 560, kind === "winter" ? "#dcf3ff" : kind === "summer" ? "#cef3c8" : "#ffe1b7");

  if (kind === "spring") {
    disc(ctx, 1040, 245, 48, "#ffe4d3b0");
    ridge(ctx, 545, 44, .4, "#9c8f9e"); ridge(ctx, 601, 28, 2, "#9caba5"); ridge(ctx, 685, 38, .9, "#697d7d");
    // A quiet stream leads the eye into the open center of the landscape.
    ctx.fillStyle = "#d9c7bf"; ctx.beginPath(); ctx.moveTo(790, 630); ctx.bezierCurveTo(490, 723, 1170, 690, 720, 910);
    ctx.lineTo(370, 910); ctx.bezierCurveTo(1220, 711, 370, 723, 790, 630); ctx.fill();
    tree(ctx, 130, 740, 1.15, ["#4c4554", "#e4a3b7b8", "#f9c8d7ba", "#f9d8dfa0", "#c982a4a6"], random);
    tree(ctx, 1390, 700, .9, ["#655063", "#ce8eaba0", "#efb9cba6", "#f8d3d8ba"], random);
    ridge(ctx, 846, 27, 3.6, "#465d60"); grasses(ctx, "#879c8880", random, 170);
    for (let i = 0; i < 135; i++) disc(ctx, random() * W, 801 + random() * 100, 1 + random() * 2.5, "#f2bacb99");
  } else if (kind === "summer") {
    disc(ctx, 1030, 210, 34, "#e3f0d5d9");
    for (let i = 0; i < 100; i++) disc(ctx, random() * W, random() * 440, .4 + random(), "#d5f3e565");
    ridge(ctx, 470, 40, .2, "#3b6c68"); ridge(ctx, 525, 33, 2, "#244c4d");
    for (let i = 0; i < 32; i++) pine(ctx, i * 49 - 35, 578 + Math.sin(i) * 25, 90 + random() * 100, "#173e41");
    const pond = ctx.createLinearGradient(0, 570, 0, H); pond.addColorStop(0, "#538a7d"); pond.addColorStop(.4, "#2f6d68"); pond.addColorStop(1, "#0c333b");
    ctx.fillStyle = pond; ctx.fillRect(0, 575, W, 325);
    ctx.strokeStyle = "#bfddaa24";
    for (let i = 0; i < 100; i++) {
      const y = 580 + random() * 290, x = random() * W;
      ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x + 8 + random() * 95, y); ctx.stroke();
    }
    tree(ctx, 50, 842, 1.45, ["#0b2b32", "#103d39eb", "#1d5046cc", "#32645199"], random);
    tree(ctx, 1470, 812, 1.2, ["#0c3037", "#174b43dd", "#235d49aa", "#467c5666"], random);
    ridge(ctx, 871, 35, 1.7, "#0a2e32"); grasses(ctx, "#518a6680", random, 210);
    for (let i = 0; i < 24; i++) {
      const x = random() * W, y = 630 + random() * 240;
      ctx.fillStyle = "#56896470"; ctx.beginPath(); ctx.ellipse(x, y, 10 + random() * 18, 3 + random() * 5, 0, 0, Math.PI * 1.85); ctx.fill();
    }
  } else if (kind === "autumn") {
    disc(ctx, 980, 290, 57, "#ffdf99b0");
    ridge(ctx, 526, 65, .4, "#ae8574"); ridge(ctx, 612, 44, 2.2, "#946b58"); ridge(ctx, 716, 30, .5, "#614d41");
    ctx.fillStyle = "#d7a674"; ctx.beginPath(); ctx.moveTo(800, 625); ctx.bezierCurveTo(495, 740, 1110, 719, 1060, 900);
    ctx.lineTo(667, 900); ctx.bezierCurveTo(1100, 774, 350, 756, 800, 625); ctx.fill();
    for (let i = 0; i < 5; i++) tree(ctx, 60 + i * 120, 718 - i * 9, .48 - i * .045, ["#6d5044", "#cb815bac", "#daa3668c", "#e6b77688"], random);
    tree(ctx, 100, 808, 1.4, ["#503e37", "#cf734ade", "#e69651cc", "#edbb69aa", "#a94e40aa"], random);
    tree(ctx, 1370, 770, 1.25, ["#57413a", "#c36a40cc", "#d5974ecc", "#e7ac62aa"], random);
    ridge(ctx, 904, 34, 1.6, "#493e35");
    for (let i = 0; i < 240; i++) {
      ctx.fillStyle = ["#dd935a80", "#b7725280", "#e8b47466"][i % 3];
      ctx.beginPath(); ctx.ellipse(random() * W, 752 + random() * 148, 2 + random() * 5, 1 + random() * 2, random() * 3, 0, Math.PI * 2); ctx.fill();
    }
  } else {
    disc(ctx, 1080, 210, 39, "#edf6f7ba");
    for (let i = 0; i < 85; i++) disc(ctx, random() * W, random() * 400, .5 + random() * .8, "#e8f5ff70");
    [[280, 340, 430], [840, 310, 500], [1260, 385, 400]].forEach(([peak, top, spread], index) => {
      ctx.fillStyle = ["#6b87a1", "#64809e", "#7d97af"][index]; ctx.beginPath(); ctx.moveTo(peak - spread, 704); ctx.lineTo(peak, top); ctx.lineTo(peak + spread, 704); ctx.closePath(); ctx.fill();
      ctx.fillStyle = "#c5dce6b8"; ctx.beginPath(); ctx.moveTo(peak, top); ctx.lineTo(peak + spread * .4, top + (704 - top) * .4); ctx.lineTo(peak + 24, top + 85); ctx.lineTo(peak - 18, top + 100); ctx.lineTo(peak - 47, top + 82); ctx.lineTo(peak - spread * .43, top + (704 - top) * .43); ctx.closePath(); ctx.fill();
    });
    ridge(ctx, 650, 24, 1, "#a9c1d2");
    for (let i = 0; i < 25; i++) pine(ctx, i * 70 - 90, 732 + Math.sin(i) * 16, 60 + random() * 93, "#577b90", true);
    ridge(ctx, 768, 32, 2, "#d2e1e8"); ridge(ctx, 856, 34, .3, "#a6bfd3");
    [[95, 878, 482], [245, 797, 313], [8, 784, 390], [1390, 856, 420], [1250, 781, 265]].forEach(([x, y, size]) => pine(ctx, x, y, size, "#32566c", true));
    ridge(ctx, 924, 55, 2, "#bfd4e2");
  }
  // Gentle edge shading keeps the central composition luminous.
  const shade = ctx.createRadialGradient(W * .6, H * .44, 260, W * .6, H * .44, W * .82);
  shade.addColorStop(0, "#08192300"); shade.addColorStop(1, "#08192366"); ctx.fillStyle = shade; ctx.fillRect(0, 0, W, H);
  ctx.restore();
}
