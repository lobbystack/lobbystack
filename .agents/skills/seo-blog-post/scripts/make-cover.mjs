// Renders a blog cover: the English title in Geist, centered on a cream wall with a soft, out-of-focus shadow.
// The shadow's side, position, angle, spread and strength come from the slug, so each post gets its own
// variation and rendering the same slug again gives the same image.
// Usage (from the repo root):
//   node .agents/skills/seo-blog-post/scripts/make-cover.mjs <slug> "<title>" [--out=<path>]
// Writes apps/admin/public/illustrations/<slug>-hero.webp at 1672x941, the size the comparison tests check.
// A third positional argument (the old label) is ignored.
import { createRequire } from "node:module";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const args = process.argv.slice(2);
const flags = Object.fromEntries(args.filter((a) => a.startsWith("--")).map((a) => a.slice(2).split("=")));
const [slug, title] = args.filter((a) => !a.startsWith("--"));
if (!slug || !title) {
  console.error('usage: make-cover.mjs <slug> "<title>" [--out=<path>]');
  process.exit(1);
}

const root = process.env.REPO_ROOT ?? resolve(import.meta.dirname, "../../../..");
const pnpm = join(root, "node_modules/.pnpm");
const newest = (prefix) => readdirSync(pnpm).filter((d) => d.startsWith(prefix)).sort().at(-1);
const sharp = createRequire(join(root, "apps/admin/package.json"))("sharp");
const { chromium } = createRequire(join(pnpm, newest("playwright@"), "node_modules/playwright/package.json"))("playwright");
const font = readFileSync(join(pnpm, newest("@fontsource-variable+geist@"), "node_modules/@fontsource-variable/geist/files/geist-latin-wght-normal.woff2")).toString("base64");

const W = 1672;
const H = 941;
const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

// FNV-1a hash of the slug seeds a mulberry32 generator.
let seed = 0x811c9dc5;
for (const ch of slug) seed = Math.imul(seed ^ ch.charCodeAt(0), 0x01000193) >>> 0;
const rand = () => {
  seed = (seed + 0x6d2b79f5) >>> 0;
  let t = seed;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const between = (min, max) => min + rand() * (max - min);
const pick = (items) => items[Math.floor(rand() * items.length)];

// Shadow shapes, drawn for light coming from the right so the shadow falls on the left edge and top-left
// corner. Each is [cx, cy, rx, ry, rotation, opacity]. "wash" shapes get a heavier blur than "streak" shapes.
const layouts = {
  leftAndCorner: {
    wash: [[120, 60, 340, 150, 25, 0.7], [-40, 470, 110, 520, 0, 0.7]],
    streak: [[300, 70, 55, 230, 52, 0.8], [470, 20, 45, 170, 58, 0.6], [70, 300, 55, 240, 38, 0.8], [80, 610, 50, 220, 42, 0.7], [40, 860, 50, 190, 45, 0.6]],
  },
  left: {
    wash: [[-60, 470, 130, 560, 0, 0.75]],
    streak: [[60, 160, 55, 230, 36, 0.75], [80, 420, 55, 250, 40, 0.8], [70, 680, 50, 230, 42, 0.7], [30, 900, 50, 190, 45, 0.6]],
  },
  corner: {
    wash: [[140, 40, 400, 170, 28, 0.75]],
    streak: [[260, 60, 55, 240, 50, 0.8], [450, 10, 45, 190, 57, 0.65], [60, 230, 55, 220, 40, 0.75]],
  },
  top: {
    wash: [[836, -70, 900, 140, 0, 0.7]],
    streak: [[380, 20, 50, 220, 60, 0.7], [820, 0, 55, 240, 62, 0.75], [1260, 20, 50, 220, 60, 0.7]],
  },
};
const placement = pick(["leftAndCorner", "leftAndCorner", "left", "corner", "mirrored", "top"]);
const mirrored = placement === "mirrored";
const layout = layouts[mirrored ? "leftAndCorner" : placement];
const tilt = between(-12, 12);
const spread = between(0.85, 1.15);
const strength = 0.26 * between(0.85, 1.15);
const offset = placement === "top" ? [between(-120, 120), 0] : [between(-20, 20), between(-60, 60)];
const grainSeed = Math.floor(rand() * 1000);
const lightX = (mirrored ? 38 : 62) + between(-4, 4);

const ellipse = ([cx, cy, rx, ry, rotation, opacity]) => {
  const x = cx + offset[0];
  const y = cy + offset[1];
  const angle = rotation + tilt + between(-3, 3);
  return `<ellipse cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" rx="${(rx * spread).toFixed(1)}" ry="${(ry * spread).toFixed(1)}" transform="rotate(${angle.toFixed(1)} ${x.toFixed(1)} ${y.toFixed(1)})" opacity="${opacity}"/>`;
};

const shadow = `<svg class="shadow" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}">
  <defs>
    <filter id="wash" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="80"/></filter>
    <filter id="streak" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="38"/></filter>
    <filter id="soft" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="60"/></filter>
    <mask id="clear" maskUnits="userSpaceOnUse" x="0" y="0" width="${W}" height="${H}">
      <rect width="${W}" height="${H}" fill="#fff"/>
      <rect id="title-zone" fill="#000" filter="url(#soft)"/>
    </mask>
  </defs>
  <g mask="url(#clear)" fill="#7d6c5c">
    <g ${mirrored ? `transform="translate(${W} 0) scale(-1 1)"` : ""}>
      <g filter="url(#wash)">${layout.wash.map(ellipse).join("")}</g>
      <g filter="url(#streak)">${layout.streak.map(ellipse).join("")}</g>
    </g>
  </g>
</svg>`;

const grain = `<svg class="grain" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}">
  <filter id="noise"><feTurbulence type="fractalNoise" baseFrequency=".85" numOctaves="3" seed="${grainSeed}" stitchTiles="stitch"/><feColorMatrix values="0 0 0 0 .4  0 0 0 0 .36  0 0 0 0 .32  0 0 0 1 0"/></filter>
  <rect width="100%" height="100%" filter="url(#noise)"/>
</svg>`;

const html = `<!doctype html><html><head><meta charset="utf-8"><style>
@font-face { font-family: Geist; src: url(data:font/woff2;base64,${font}) format("woff2"); font-weight: 100 900; }
* { margin: 0; box-sizing: border-box; }
body { width: ${W}px; height: ${H}px; font-family: Geist, sans-serif; position: relative; overflow: hidden; }
.wall, .shadow, .grain, .vignette { position: absolute; inset: 0; }
.wall { background: radial-gradient(ellipse 80% 75% at ${lightX.toFixed(1)}% 40%, #f9f6f1 0%, #f5f0e9 55%, #eee7de 100%); }
.shadow { mix-blend-mode: multiply; opacity: ${strength.toFixed(3)}; }
.grain { opacity: .06; mix-blend-mode: multiply; }
.vignette { background: radial-gradient(ellipse 90% 90% at 50% 45%, rgba(120,104,90,0) 62%, rgba(120,104,90,.06) 100%); }
main { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; padding: 0 200px; }
h1 { font-weight: 600; letter-spacing: -0.035em; line-height: 1.08; color: #36302a; text-align: center; text-wrap: balance; max-width: 1272px; }
</style></head><body><div class="wall"></div>${shadow}${grain}<div class="vignette"></div><main><h1 id="t">${esc(title)}</h1></main></body></html>`;

const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: W, height: H }, deviceScaleFactor: 1 });
  await page.setContent(html);
  await page.evaluate(() => document.fonts.ready);
  await page.evaluate(() => {
    // Largest size that keeps the title within three lines.
    const t = document.getElementById("t");
    for (let size = 104; size >= 60; size -= 2) {
      t.style.fontSize = `${size}px`;
      if (t.getBoundingClientRect().height <= size * 1.08 * 3 + 2) break;
    }
    // Keep the shadow off the title: mask out a padded, blurred box around the text.
    const r = document.createRange();
    r.selectNodeContents(t);
    const box = r.getBoundingClientRect();
    const zone = document.getElementById("title-zone");
    const pad = 110;
    zone.setAttribute("x", box.left - pad);
    zone.setAttribute("y", box.top - pad);
    zone.setAttribute("width", box.width + pad * 2);
    zone.setAttribute("height", box.height + pad * 2);
    zone.setAttribute("rx", pad);
  });
  const png = await page.screenshot({ type: "png" });
  const out = flags.out ?? join(root, "apps/admin/public/illustrations", `${slug}-hero.webp`);
  await sharp(png).webp({ quality: 90 }).toFile(out);
  const meta = await sharp(out).metadata();
  if (meta.width !== W || meta.height !== H) throw new Error(`cover is ${meta.width}x${meta.height}, expected ${W}x${H}`);
  console.log(`${out} (${placement})`);
} finally {
  await browser.close();
}
