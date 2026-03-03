import express from "express";
import pg from "pg";
import Redis from "ioredis";
import { S3Client, PutObjectCommand, ListObjectsV2Command, GetObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

const app = express();
app.use(express.json({ limit: "2mb" }));

// --- Config ---

const CANVAS_W = parseInt(process.env.CANVAS_WIDTH || "1200", 10);
const CANVAS_H = parseInt(process.env.CANVAS_HEIGHT || "800", 10);
const WALL_NAME = process.env.WALL_NAME || "Graffiti Wall";
const SNAPSHOT_INTERVAL = parseInt(process.env.SNAPSHOT_INTERVAL_SECONDS || "300", 10);

// --- Clients ---

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const redis = new Redis(process.env.REDIS_URL);

const s3 = process.env.S3_ENDPOINT
  ? new S3Client({
      endpoint: process.env.S3_ENDPOINT,
      region: "us-east-1",
      credentials: { accessKeyId: process.env.S3_ACCESS_KEY, secretAccessKey: process.env.S3_SECRET_KEY },
      forcePathStyle: true,
    })
  : null;
const S3_BUCKET = process.env.S3_BUCKET;

// --- DB bootstrap ---

async function migrate() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS strokes (
      id          SERIAL PRIMARY KEY,
      points      JSONB NOT NULL,
      color       TEXT NOT NULL DEFAULT '#ffffff',
      width       REAL NOT NULL DEFAULT 3,
      tool        TEXT NOT NULL DEFAULT 'pen',
      created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS snapshots (
      id          SERIAL PRIMARY KEY,
      s3_key      TEXT NOT NULL,
      stroke_count INTEGER NOT NULL DEFAULT 0,
      created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_strokes_created ON strokes (created_at);
  `);
  console.log("migration done");
}

// --- Helpers ---

function escapeHtml(str) {
  return str.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// --- Routes ---

app.get("/", (_req, res) => res.type("html").send(renderCanvas()));
app.get("/gallery", async (_req, res) => {
  const { rows } = await pool.query("SELECT * FROM snapshots ORDER BY created_at DESC LIMIT 50");
  const snapshots = [];
  if (s3) {
    for (const row of rows) {
      try {
        const url = await getSignedUrl(s3, new GetObjectCommand({ Bucket: S3_BUCKET, Key: row.s3_key }), { expiresIn: 3600 });
        snapshots.push({ ...row, url });
      } catch {}
    }
  }
  res.type("html").send(renderGallery(snapshots));
});

app.get("/health", async (_req, res) => {
  const checks = { postgres: false, redis: false };
  try { await pool.query("SELECT 1"); checks.postgres = true; } catch {}
  try { await redis.ping(); checks.redis = true; } catch {}
  if (s3) {
    try { await s3.send(new ListObjectsV2Command({ Bucket: S3_BUCKET, MaxKeys: 1 })); checks.s3 = true; } catch { checks.s3 = false; }
  }
  const ok = checks.postgres && checks.redis;
  res.json({ status: ok ? "healthy" : "degraded", checks });
});

app.get("/api/stats", async (_req, res) => {
  const checks = { postgres: false, redis: false };
  try { await pool.query("SELECT 1"); checks.postgres = true; } catch {}
  try { await redis.ping(); checks.redis = true; } catch {}
  if (s3) {
    try { await s3.send(new ListObjectsV2Command({ Bucket: S3_BUCKET, MaxKeys: 1 })); checks.s3 = true; } catch { checks.s3 = false; }
  }
  let strokeCount = 0, snapshotCount = 0;
  try {
    const cached = await redis.get("stats:stroke_count");
    if (cached) { strokeCount = +cached; }
    else {
      const r = await pool.query("SELECT COUNT(*) FROM strokes");
      strokeCount = +r.rows[0].count;
      await redis.set("stats:stroke_count", strokeCount, "EX", 10);
    }
    const r2 = await pool.query("SELECT COUNT(*) FROM snapshots");
    snapshotCount = +r2.rows[0].count;
  } catch {}
  res.json({ strokeCount, snapshotCount, checks });
});

app.get("/api/strokes", async (_req, res) => {
  const cached = await redis.get("canvas:strokes");
  if (cached) return res.json(JSON.parse(cached));
  const { rows } = await pool.query("SELECT id, points, color, width, tool FROM strokes ORDER BY id");
  await redis.set("canvas:strokes", JSON.stringify(rows), "EX", 10);
  res.json(rows);
});

app.post("/api/strokes", async (req, res) => {
  const { points, color, width, tool } = req.body;
  if (!points || !Array.isArray(points) || points.length < 2) return res.status(400).json({ error: "need points" });
  const safeColor = /^#[0-9a-fA-F]{3,8}$/.test(color) ? color : "#ffffff";
  const safeTool = ["pen", "spray", "eraser"].includes(tool) ? tool : "pen";
  const safeWidth = Math.max(1, Math.min(40, Number(width) || 3));

  const { rows } = await pool.query(
    "INSERT INTO strokes (points, color, width, tool) VALUES ($1, $2, $3, $4) RETURNING id",
    [JSON.stringify(points), safeColor, safeWidth, safeTool]
  );
  await redis.del("canvas:strokes", "stats:stroke_count");
  res.status(201).json({ id: rows[0].id });
});

app.delete("/api/strokes/:id", async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (isNaN(id)) return res.status(400).json({ error: "invalid id" });
  await pool.query("DELETE FROM strokes WHERE id = $1", [id]);
  await redis.del("canvas:strokes", "stats:stroke_count");
  res.json({ ok: true });
});

app.delete("/api/strokes", async (_req, res) => {
  await pool.query("DELETE FROM strokes");
  await redis.del("canvas:strokes", "stats:stroke_count");
  res.json({ ok: true });
});

app.get("/debug/env", (_req, res) => {
  const injected = Object.keys(process.env)
    .filter((k) => ["DATABASE_URL", "REDIS_URL", "S3_ENDPOINT", "S3_ACCESS_KEY", "S3_SECRET_KEY", "S3_BUCKET", "PORT"].includes(k))
    .map((k) => ({ key: k, value: "(set)" }));
  const custom = ["WALL_NAME", "CANVAS_WIDTH", "CANVAS_HEIGHT", "SNAPSHOT_INTERVAL_SECONDS"]
    .map((k) => ({ key: k, value: process.env[k] || "(not set)" }));
  res.json({ injected, custom });
});

// --- Snapshot timer ---

async function takeSnapshot() {
  if (!s3) return;
  try {
    const { rows: countRows } = await pool.query("SELECT COUNT(*) FROM strokes");
    const strokeCount = +countRows[0].count;
    if (strokeCount === 0) return;

    const { rows } = await pool.query("SELECT points, color, width, tool FROM strokes ORDER BY id");
    let paths = "";
    for (const s of rows) {
      if (s.tool === "eraser") continue;
      const pts = s.points;
      if (!pts || pts.length < 2) continue;
      let d = `M${pts[0].x} ${pts[0].y}`;
      for (let i = 1; i < pts.length; i++) d += ` L${pts[i].x} ${pts[i].y}`;
      paths += `<path d="${escapeHtml(d)}" stroke="${escapeHtml(s.color)}" stroke-width="${Number(s.width)}" fill="none" stroke-linecap="round" stroke-linejoin="round"/>`;
    }

    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${CANVAS_W}" height="${CANVAS_H}" viewBox="0 0 ${CANVAS_W} ${CANVAS_H}"><rect width="100%" height="100%" fill="#0f172a"/>${paths}</svg>`;
    const key = `snapshots/${Date.now()}.svg`;
    await s3.send(new PutObjectCommand({ Bucket: S3_BUCKET, Key: key, Body: Buffer.from(svg), ContentType: "image/svg+xml" }));
    await pool.query("INSERT INTO snapshots (s3_key, stroke_count) VALUES ($1, $2)", [key, strokeCount]);
    console.log(`snapshot saved: ${key} (${strokeCount} strokes)`);
  } catch (err) {
    console.error("snapshot failed:", err.message);
  }
}

// --- HTML renderers ---

function renderCanvas() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(WALL_NAME)}</title>
<style>
  *{margin:0;padding:0;box-sizing:border-box}
  body{background:#111;color:#e2e8f0;font-family:system-ui,sans-serif;display:flex;flex-direction:column;align-items:center;min-height:100vh}
  header{padding:1rem;text-align:center}
  h1{font-size:1.6rem;margin-bottom:.25rem}
  .sub{color:#64748b;font-size:.85rem}
  .toolbar{display:flex;gap:.5rem;padding:.75rem;background:#1e293b;border-radius:.5rem;margin-bottom:1rem;align-items:center;flex-wrap:wrap}
  .toolbar label{font-size:.8rem;color:#94a3b8}
  .toolbar input[type=color]{width:32px;height:32px;border:none;background:none;cursor:pointer}
  .toolbar input[type=range]{width:80px;accent-color:#6366f1}
  .toolbar button{padding:.4rem .8rem;border-radius:.4rem;border:1px solid #334155;background:#0f172a;color:#e2e8f0;cursor:pointer;font-size:.8rem}
  .toolbar button.active{background:#6366f1;border-color:#6366f1}
  .toolbar button:hover{border-color:#6366f1}
  canvas{border:1px solid #334155;border-radius:.25rem;cursor:crosshair;background:#0f172a;touch-action:none}
  .stats{display:flex;gap:1.5rem;padding:.75rem;font-size:.8rem;color:#64748b}
  .health{display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:4px}
  .up{background:#34d399}.down{background:#f87171}
  nav{display:flex;gap:1rem;margin-top:.5rem;font-size:.85rem}
  nav a{color:#818cf8;text-decoration:none}
</style>
</head>
<body>
<header>
  <h1>${escapeHtml(WALL_NAME)}</h1>
  <p class="sub">Draw anything. Everyone shares this wall.</p>
  <nav><a href="/">Canvas</a><a href="/gallery">Timelapse</a><a href="/health">Health</a><a href="/debug/env">Env</a></nav>
</header>
<div class="toolbar">
  <label>Color</label><input type="color" id="color" value="#f472b6">
  <label>Size</label><input type="range" id="size" min="1" max="40" value="4">
  <button class="active" data-tool="pen">Pen</button>
  <button data-tool="spray">Spray</button>
  <button data-tool="eraser">Eraser</button>
  <button id="undoBtn">Undo</button>
  <button id="clearBtn" style="color:#f87171">Clear All</button>
</div>
<canvas id="canvas" width="${CANVAS_W}" height="${CANVAS_H}"></canvas>
<div class="stats" id="stats"></div>
<script>
const W=${CANVAS_W},H=${CANVAS_H},canvas=document.getElementById("canvas"),ctx=canvas.getContext("2d");
let tool="pen",color="#f472b6",lineWidth=4,drawing=false,currentStroke=[],myStrokeIds=[];

document.querySelectorAll("[data-tool]").forEach(b=>{b.addEventListener("click",()=>{document.querySelectorAll("[data-tool]").forEach(x=>x.classList.remove("active"));b.classList.add("active");tool=b.dataset.tool})});
document.getElementById("color").addEventListener("input",e=>color=e.target.value);
document.getElementById("size").addEventListener("input",e=>lineWidth=+e.target.value);

function getPos(e){const r=canvas.getBoundingClientRect(),t=e.touches?e.touches[0]:e;return{x:t.clientX-r.left,y:t.clientY-r.top}}

function drawStroke(s){
  if(!s.points||s.points.length<2)return;
  ctx.save();
  if(s.tool==="eraser")ctx.globalCompositeOperation="destination-out";
  if(s.tool==="spray"){
    for(const p of s.points){for(let i=0;i<8;i++){const ox=(Math.random()-.5)*s.width*3,oy=(Math.random()-.5)*s.width*3;ctx.fillStyle=s.color;ctx.globalAlpha=.4+Math.random()*.4;ctx.fillRect(p.x+ox,p.y+oy,1.5,1.5)}}
  }else{
    ctx.strokeStyle=s.tool==="eraser"?"#000":(s.color||"#fff");ctx.lineWidth=s.width||3;ctx.lineCap="round";ctx.lineJoin="round";
    ctx.beginPath();ctx.moveTo(s.points[0].x,s.points[0].y);
    for(let i=1;i<s.points.length;i++)ctx.lineTo(s.points[i].x,s.points[i].y);
    ctx.stroke();
  }
  ctx.restore();
}

canvas.addEventListener("pointerdown",e=>{drawing=true;currentStroke=[getPos(e)]});
canvas.addEventListener("pointermove",e=>{
  if(!drawing)return;currentStroke.push(getPos(e));
  if(currentStroke.length>1){const l=currentStroke.length-1;drawStroke({points:[currentStroke[l-1],currentStroke[l]],color,width:lineWidth,tool})}
});
canvas.addEventListener("pointerup",()=>finish());
canvas.addEventListener("pointerleave",()=>{if(drawing)finish()});

async function finish(){
  drawing=false;if(currentStroke.length<2)return;
  try{const r=await fetch("/api/strokes",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({points:currentStroke,color,width:lineWidth,tool})});const d=await r.json();if(d.id)myStrokeIds.push(d.id)}catch{}
  currentStroke=[];loadStats();
}

document.getElementById("undoBtn").addEventListener("click",async()=>{
  if(!myStrokeIds.length)return;const id=myStrokeIds.pop();await fetch("/api/strokes/"+id,{method:"DELETE"});loadCanvas();
});
document.getElementById("clearBtn").addEventListener("click",async()=>{
  if(!confirm("Clear the entire wall?"))return;await fetch("/api/strokes",{method:"DELETE"});ctx.clearRect(0,0,W,H);myStrokeIds=[];loadStats();
});

async function loadCanvas(){
  ctx.clearRect(0,0,W,H);
  try{const r=await fetch("/api/strokes");const strokes=await r.json();for(const s of strokes)drawStroke(s)}catch{}
  loadStats();
}

async function loadStats(){
  try{
    const r=await fetch("/api/stats");const d=await r.json();const el=document.getElementById("stats");
    el.textContent="";
    const items=[
      ["Postgres",d.checks.postgres],["Redis",d.checks.redis],
      ...(d.checks.s3!==undefined?[["S3",d.checks.s3]]:[]),
    ];
    for(const[name,ok] of items){
      const span=document.createElement("span");
      const dot=document.createElement("span");dot.className="health "+(ok?"up":"down");
      span.appendChild(dot);span.appendChild(document.createTextNode(name));el.appendChild(span);
    }
    const sc=document.createElement("span");sc.textContent="Strokes: "+d.strokeCount;el.appendChild(sc);
    const sn=document.createElement("span");sn.textContent="Snapshots: "+d.snapshotCount;el.appendChild(sn);
  }catch{}
}

setInterval(loadCanvas,5000);loadCanvas();
</script>
</body></html>`;
}

function renderGallery(snapshots) {
  const cards = snapshots.map(s => {
    const date = new Date(s.created_at).toLocaleString();
    return `<div><a href="${escapeHtml(s.url)}" target="_blank"><img src="${escapeHtml(s.url)}" alt="snapshot"></a><p class="gallery-meta">${escapeHtml(date)} — ${Number(s.stroke_count)} strokes</p></div>`;
  }).join("");

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Gallery — ${escapeHtml(WALL_NAME)}</title>
<style>
  *{margin:0;padding:0;box-sizing:border-box}
  body{background:#111;color:#e2e8f0;font-family:system-ui,sans-serif;display:flex;flex-direction:column;align-items:center;min-height:100vh;padding:2rem 1rem}
  h1{font-size:1.4rem;margin-bottom:.25rem}
  .sub{color:#64748b;font-size:.85rem;margin-bottom:1rem}
  nav{display:flex;gap:1rem;margin-bottom:1.5rem;font-size:.85rem}
  nav a{color:#818cf8;text-decoration:none}
  .gallery{display:grid;grid-template-columns:repeat(auto-fill,minmax(280px,1fr));gap:1rem;max-width:1200px;width:100%}
  .gallery img{width:100%;border-radius:.5rem;border:1px solid #334155}
  .gallery-meta{font-size:.75rem;color:#64748b;margin-top:.25rem}
</style>
</head>
<body>
  <h1>Timelapse Gallery</h1>
  <p class="sub">Snapshots saved every ${SNAPSHOT_INTERVAL}s</p>
  <nav><a href="/">Canvas</a><a href="/gallery">Gallery</a></nav>
  <div class="gallery">${cards || '<p style="color:#64748b">No snapshots yet.</p>'}</div>
</body></html>`;
}

// --- Start ---

const PORT = process.env.PORT || 3000;

migrate().then(() => {
  app.listen(PORT, "0.0.0.0", () => {
    console.log(`${WALL_NAME} listening on :${PORT}`);
    if (s3 && SNAPSHOT_INTERVAL > 0) {
      setInterval(takeSnapshot, SNAPSHOT_INTERVAL * 1000);
      console.log(`snapshots every ${SNAPSHOT_INTERVAL}s`);
    }
  });
}).catch((err) => {
  console.error("startup failed", err);
  process.exit(1);
});
