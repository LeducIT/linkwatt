const params = new URLSearchParams(location.search);
const demo = location.pathname.startsWith("/demo") || params.get("mode") === "demo" || (params.get("mode") !== "app" && !location.pathname.startsWith("/app"));
const state = { view: "week", date: yesterday() };

function yesterday() {
  const d = new Date();
  d.setDate(d.getDate() - 1);
  return d.toISOString().slice(0, 10);
}

function kwh(wh) {
  return `${(wh / 1000).toFixed(1)} kWh`;
}

function eur(value) {
  return `${value.toFixed(2)} €`;
}

function pct(value) {
  if (value === null || value === undefined) return "—";
  return `${(value * 100).toFixed(0)} %`;
}

async function ensureAuth() {
  if (demo) return;
  const session = await fetch("/api/session").then((r) => r.json());
  if (!session.passwordConfigured) {
    location.href = "/setup";
    return;
  }
  if (!session.authenticated) {
    location.href = "/login";
  }
}

function drawLine(canvas, points, color) {
  const ctx = canvas.getContext("2d");
  const w = (canvas.width = canvas.clientWidth * devicePixelRatio);
  const h = (canvas.height = canvas.clientHeight * devicePixelRatio);
  ctx.clearRect(0, 0, w, h);
  if (!points.length) return;
  const max = Math.max(...points, 1);
  ctx.strokeStyle = color;
  ctx.lineWidth = 2 * devicePixelRatio;
  ctx.beginPath();
  points.forEach((value, i) => {
    const x = (i / Math.max(points.length - 1, 1)) * (w - 8) + 4;
    const y = h - 8 - (value / max) * (h - 16);
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.stroke();
}

function drawBars(canvas, values, color) {
  const ctx = canvas.getContext("2d");
  const w = (canvas.width = canvas.clientWidth * devicePixelRatio);
  const h = (canvas.height = canvas.clientHeight * devicePixelRatio);
  ctx.clearRect(0, 0, w, h);
  if (!values.length) return;
  const max = Math.max(...values, 1);
  const gap = 2 * devicePixelRatio;
  const bw = Math.min(28 * devicePixelRatio, Math.max(2, (w - gap * values.length) / values.length));
  ctx.fillStyle = color;
  values.forEach((value, i) => {
    const bh = (value / max) * (h - 12);
    ctx.fillRect(i * (bw + gap), h - bh, bw, bh);
  });
}

function drawSplit(canvas, hp, hc) {
  const ctx = canvas.getContext("2d");
  const w = (canvas.width = canvas.clientWidth * devicePixelRatio);
  const h = (canvas.height = canvas.clientHeight * devicePixelRatio);
  ctx.clearRect(0, 0, w, h);
  const total = hp + hc || 1;
  const cx = w / 2;
  const cy = h / 2;
  const r = Math.min(w, h) * 0.32;
  let angle = -Math.PI / 2;
  for (const [value, color] of [[hp, "#e08a62"], [hc, "#7ddecf"]]) {
    const slice = (value / total) * Math.PI * 2;
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.fillStyle = color;
    ctx.arc(cx, cy, r, angle, angle + slice);
    ctx.closePath();
    ctx.fill();
    angle += slice;
  }
}

function heatColor(wh, max) {
  const t = max ? wh / max : 0;
  const alpha = 0.15 + t * 0.85;
  return `rgba(228, 177, 90, ${alpha.toFixed(3)})`;
}

function renderHeat(cells) {
  const root = document.getElementById("heat");
  root.innerHTML = "";
  const dates = [...new Set(cells.map((c) => c.date))];
  const max = Math.max(...cells.map((c) => c.wh), 1);
  const byKey = new Map(cells.map((c) => [`${c.date}|${c.hour}`, c.wh]));
  for (const date of dates.slice(-31)) {
    const row = document.createElement("div");
    row.className = "heat-row";
    const label = document.createElement("span");
    label.className = "muted";
    label.textContent = date.slice(5);
    row.appendChild(label);
    for (let hour = 0; hour < 24; hour++) {
      const cell = document.createElement("i");
      const wh = byKey.get(`${date}|${hour}`) || 0;
      cell.style.background = heatColor(wh, max);
      cell.title = `${date} ${String(hour).padStart(2, "0")}h · ${wh} Wh`;
      row.appendChild(cell);
    }
    root.appendChild(row);
  }
}

function kpi(label, value, hint) {
  return `<article class="card kpi"><div class="label">${label}</div><div class="value">${value}</div><div class="hint">${hint || ""}</div></article>`;
}

async function load() {
  const endpoint = demo ? "/api/demo/dashboard" : "/api/dashboard";
  const res = await fetch(`${endpoint}?view=${state.view}&date=${state.date}`);
  if (res.status === 401) {
    location.href = "/login";
    return;
  }
  const data = await res.json();
  const banner = document.getElementById("banner");
  if (data.demo) {
    banner.hidden = false;
    banner.textContent = "Mode démo : données entièrement fictives, sans compteur réel.";
  } else if (data.sync?.last_detail) {
    banner.hidden = false;
    banner.textContent = data.sync.last_detail;
  }

  const delta = data.comparison.deltaRatio;
  document.getElementById("kpis").innerHTML = [
    kpi("Consommation", kwh(data.stats.totalWh), `${data.stats.days} jour(s)`),
    kpi("Coût estimé", eur(data.cost.totalEur), "énergie + abonnement au prorata"),
    kpi("Projection du mois", eur(data.month.forecast.projectedEur), `${data.month.observedDays} jour(s) observé(s)`),
    kpi("Vs période précédente", delta === null ? "—" : pct(delta), kwh(data.comparison.previousWh)),
    kpi("Talon 2h–5h", data.baseloadW === null ? "—" : `${data.baseloadW} W`, "veille nocturne"),
    kpi("Pic de puissance", data.power.peakVa === null ? "—" : `${data.power.peakVa} VA`, `souscrit ${data.power.subscribedVa} VA`),
    kpi("Part chauffage", pct(data.heating.share), data.weather.length === 0 ? "météo non configurée" : data.heating.correlation === null ? "période trop courte" : `corrélation ${data.heating.correlation.toFixed(2)}`),
    kpi("Granularité", data.granularity === "hourly" ? "Horaire" : data.granularity === "half-hour" ? "30 min" : data.granularity, "courbe de charge"),
  ].join("");

  document.getElementById("granularity").textContent =
    data.granularity === "hourly"
      ? "Pas horaire détecté."
      : data.granularity === "half-hour"
        ? "Pas de 30 minutes détecté."
        : "Pas de courbe disponible pour cette période.";

  drawLine(document.getElementById("curve"), data.curve.map((p) => p.watts), "#7ddecf");
  drawSplit(document.getElementById("split"), data.split.hpWh, data.split.hcWh);
  document.getElementById("splitText").textContent = `HP ${kwh(data.split.hpWh)} · HC ${kwh(data.split.hcWh)}`;
  drawBars(document.getElementById("daily"), data.daily.map((d) => d.wh), "#e4b15a");
  drawLine(document.getElementById("weather"), data.weather.map((d) => d.tmean ?? 0), "#7aa7e0");
  document.getElementById("heatText").textContent =
    data.weather.length === 0
      ? "Ajoutez une latitude et une longitude pour estimer la part chauffage."
      : data.heating.share === null
        ? "Pas assez de jours pour estimer la part chauffage."
        : `Environ ${kwh(data.heating.heatingWh)} au-dessus du talon des jours doux.`;
  renderHeat(data.heatmap);

  document.getElementById("anomalies").innerHTML = data.anomalies.length
    ? data.anomalies.map((a) => `<li>${a.date} — ${a.detail}</li>`).join("")
    : "<li>Aucun jour atypique sur cette période.</li>";
  document.getElementById("recs").innerHTML = data.recommendations.map((r) => `<li><strong>${r.title}</strong> — ${r.detail}</li>`).join("");

  const exportLink = document.getElementById("export");
  if (demo) {
    exportLink.hidden = true;
  } else {
    exportLink.hidden = false;
    exportLink.href = `/api/export.csv?from=${data.range.start}&to=${data.range.endExclusive}`;
  }
  document.getElementById("sync").hidden = demo;
  document.getElementById("logout").hidden = demo;
  document.getElementById("settingsLink").hidden = demo;
}

function markView() {
  document.querySelectorAll("[data-view]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.view === state.view);
  });
}

document.querySelectorAll("[data-view]").forEach((btn) => {
  btn.addEventListener("click", () => {
    state.view = btn.dataset.view;
    markView();
    load();
  });
});
markView();
document.getElementById("anchor").value = state.date;
document.getElementById("anchor").addEventListener("change", (event) => {
  state.date = event.target.value;
  load();
});
document.getElementById("sync").addEventListener("click", async () => {
  await fetch("/api/sync", { method: "POST" });
  await fetch("/api/sync?mode=backfill", { method: "POST" });
  load();
});
document.getElementById("logout").addEventListener("click", async () => {
  await fetch("/api/logout", { method: "POST" });
  location.href = "/";
});

ensureAuth().then(load);
