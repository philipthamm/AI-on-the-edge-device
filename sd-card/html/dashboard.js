"use strict";

const byId = id => document.getElementById(id);
const tools = {
  verlauf: ["Verlaufsdiagramm", "/graph.html"],
  tabelle: ["Messprotokoll", "/data.html"],
  erkennung: ["Erkennungsdetails", "/value?full"],
  export: ["Datenexport", "/data_export.html"],
  messdateien: ["Messdateien", "/fileserver/log/data/"],
  konfiguration: ["Konfiguration", "/edit_config.html"],
  referenz: ["Referenzbild und Kamera", "/edit_reference.html"],
  ausrichtung: ["Ausrichtungsmarken", "/edit_alignment.html"],
  ziffern: ["Digitale Ziffern", "/edit_digits.html"],
  zeiger: ["Analoge Zeiger", "/edit_analog.html"],
  vorwert: ["Letzten Wert setzen", "/prevalue_set.html"],
  info: ["Geräteinformationen", "/info.html"],
  backup: ["Sichern und wiederherstellen", "/backup.html"],
  update: ["Firmware-Update", "/ota_page.html"],
  protokoll: ["Systemprotokoll", "/log.html"],
  dateien: ["Dateiverwaltung", "/fileserver/"],
  neustart: ["Neustart", "/reboot_page.html"]
};
const formatter = new Intl.NumberFormat("de-DE", { maximumFractionDigits: 1 });
const number = value => String(value ?? "").trim() !== "" && Number.isFinite(Number(value));
let dashboardOpen = true;
let refreshPending = false;
let refreshTimer;
let historyKey = "";
let historyLoadedAt = 0;
let points = [];
let snapshotKey = "";
let measurementPending = false;
let measurementRequestedAt = 0;

async function request(path) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 9000);
  try {
    const response = await fetch(path, { cache: "no-store", signal: controller.signal });
    if (!response.ok) throw new Error("HTTP " + response.status);
    return path === "/json" ? await response.json() : await response.text();
  } finally {
    clearTimeout(timeout);
  }
}

function toggleMenu(open) {
  document.querySelector(".sidebar").dataset.open = String(open);
  byId("menu-button").setAttribute("aria-expanded", String(open));
}

function showRoute(focus = false) {
  const route = location.hash.slice(1);
  const tool = Object.hasOwn(tools, route) ? tools[route] : null;
  dashboardOpen = !tool;
  byId("dashboard").hidden = !dashboardOpen;
  byId("tool").hidden = dashboardOpen;
  byId("page-title").textContent = tool ? tool[0] : "Übersicht";
  document.querySelectorAll('nav a[href^="#"]').forEach(link => {
    const active = link.hash === (tool ? location.hash : "#uebersicht");
    if (active) {
      link.setAttribute("aria-current", "page");
      const details = link.closest("details");
      if (details) details.open = true;
    } else {
      link.removeAttribute("aria-current");
    }
  });
  const frame = byId("maincontent");
  if (tool) {
    const url = new URL(tool[1], location.origin);
    url.searchParams.set("v", "$COMMIT_HASH");
    byId("open-tool").href = url.href;
    frame.contentWindow.location.replace(url.href);
    frame.title = tool[0];
    byId("connection").hidden = true;
    clearTimeout(refreshTimer);
  } else {
    frame.contentWindow.location.replace("about:blank");
    byId("connection").hidden = false;
    scheduleRefresh(0);
  }
  toggleMenu(false);
  if (focus) {
    window.scrollTo(0, 0);
    byId("page-title").focus({ preventScroll: true });
  }
}

function scheduleRefresh(delay) {
  clearTimeout(refreshTimer);
  if (dashboardOpen && !document.hidden) refreshTimer = setTimeout(() => refresh(), delay);
}

function showConnection(text, state) {
  const badge = byId("connection");
  badge.textContent = text;
  badge.dataset.state = state;
}

function readTime(timestamp) {
  return String(timestamp || "").match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})/);
}

function deviceDate(timestamp) {
  const zone = String(timestamp || "").match(/([+-])(\d{2}):?(\d{2})$/);
  if (zone) {
    const offset = (zone[1] === "-" ? -1 : 1) * (Number(zone[2]) * 60 + Number(zone[3]));
    return new Date(Date.now() + offset * 60000).toISOString().slice(0, 10);
  }
  const now = new Date();
  const local = new Date(now.getTime() - now.getTimezoneOffset() * 60000);
  return local.toISOString().slice(0, 10);
}

function updateReading(reading) {
  const valid = reading.error === "no error" && number(reading.value);
  const last = valid ? reading.value : reading.pre;
  byId("reading").textContent = number(last) ? Number(last).toLocaleString("de-DE", {
    minimumFractionDigits: Math.min(7, String(last).split(".")[1]?.length || 0),
    maximumFractionDigits: 7
  }) : "—";
  const time = readTime(reading.timestamp);
  byId("reading-time").textContent = time ? time.slice(4, 7).join(":") : "—";
  byId("reading-date").textContent = time ? time[3] + "." + time[2] + "." + time[1] : "Warte auf Messwert";
  const warn = byId("warning");
  warn.hidden = !reading.error || reading.error === "no error";
  warn.textContent = warn.hidden ? "" : "Messung verworfen · " + reading.error;
}

function updateImage(key) {
  if (key === snapshotKey) return;
  snapshotKey = key;
  const image = byId("snapshot");
  image.onload = () => {
    image.hidden = false;
    byId("camera-empty").hidden = true;
  };
  image.onerror = () => {
    image.hidden = true;
    byId("camera-empty").hidden = false;
    byId("camera-empty").textContent = "Noch kein Kamerabild verfügbar";
    snapshotKey = "";
  };
  image.src = "/img_tmp/alg_roi.jpg?t=" + Date.now();
}

async function updateHistory(group, reading, force) {
  const date = deviceDate(reading.timestamp);
  const key = [date, group, reading.timestamp].join("/");
  if (!force && key === historyKey && Date.now() - historyLoadedAt < 60000) return;
  historyKey = key;
  historyLoadedAt = Date.now();
  let samples = [];
  try {
    const csv = await request("/fileserver/log/data/data_" + date + ".csv");
    samples = csv.split("\n").flatMap(row => {
      const [timestamp, name, , value, , , , status] = row.trim().split(",");
      const time = readTime(timestamp);
      if (name !== group || status !== "no error" || !number(value) || !time || timestamp.slice(0, 10) !== date) return [];
      return [[Number(time[4]) * 60 + Number(time[5]) + Number(time[6]) / 60, Number(value)]];
    });
  } catch {
    // The device can run with data logging disabled or before the first daily entry.
  }
  samples.sort((a, b) => a[0] - b[0]);
  const start = samples[0]?.[1];
  points = samples.map(([minute, value]) => [minute, (value - start) * 1000]);
  byId("today").textContent = points.length > 1 ? formatter.format(points.at(-1)[1]) : "—";
  byId("chart-empty").textContent = "Für heute sind noch nicht genug gültige Messungen im Messprotokoll.";
  drawChart();
}

function drawChart() {
  const canvas = byId("chart");
  canvas.hidden = points.length < 2;
  byId("chart-empty").hidden = !canvas.hidden;
  if (canvas.hidden || !dashboardOpen) return;

  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  const ratio = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = width * ratio;
  canvas.height = height * ratio;
  const ctx = canvas.getContext("2d");
  ctx.scale(ratio, ratio);
  const left = 43, right = width - 18, top = 18, bottom = height - 31;
  const values = points.map(point => point[1]);
  const low = Math.min(0, ...values), high = Math.max(1, ...values);
  const x = minutes => left + minutes / 1440 * (right - left);
  const y = liters => bottom - (liters - low) / (high - low) * (bottom - top);
  ctx.font = "11px system-ui";
  ctx.fillStyle = "#50627a";
  ctx.strokeStyle = "#d5e0ec";
  ctx.textAlign = "right";
  for (let step = 0; step <= 4; step++) {
    const value = low + step / 4 * (high - low);
    const line = y(value);
    ctx.beginPath();
    ctx.moveTo(left, line);
    ctx.lineTo(right, line);
    ctx.stroke();
    ctx.fillText(formatter.format(value), left - 6, line + 4);
  }
  ctx.textAlign = "center";
  for (let hour = 0; hour <= 24; hour += width < 470 ? 6 : 4) {
    ctx.fillText(String(hour).padStart(2, "0"), x(hour * 60), bottom + 19);
  }
  ctx.strokeStyle = "#096cbf";
  ctx.lineWidth = 2.5;
  ctx.lineJoin = "round";
  ctx.beginPath();
  points.forEach(([minute, liters], index) => {
    if (index && minute - points[index - 1][0] <= 20) ctx.lineTo(x(minute), y(liters));
    else ctx.moveTo(x(minute), y(liters));
  });
  ctx.stroke();
  canvas.setAttribute("aria-label", "Verbrauchsverlauf mit " + points.length + " Messungen, heute " + formatter.format(points.at(-1)[1]) + " Liter");
}

async function refresh(force = false) {
  if (!dashboardOpen || refreshPending) return;
  refreshPending = true;
  byId("refresh").disabled = true;
  try {
    const readings = await request("/json");
    const group = Object.hasOwn(readings, "main") ? "main" : Object.keys(readings)[0];
    const reading = readings[group];
    if (!reading) throw new Error("Keine Zählerdaten");
    showConnection("Online", "ok");
    updateReading(reading);
    await refreshFlow(reading, force);
    if (dashboardOpen) await updateHistory(group, reading, force);
  } catch {
    showConnection("Keine Antwort", "error");
    byId("flow").textContent = "Gerät antwortet momentan nicht";
    byId("reading-note").textContent = "Zuletzt empfangener Wert";
  } finally {
    refreshPending = false;
    byId("refresh").disabled = false;
    scheduleRefresh(measurementRequestedAt ? 3000 : 15000);
  }
}

async function refreshFlow(reading, force) {
  byId("reading-note").textContent = "Letzter gültiger Messwert";
  const flow = await request("/statusflow").then(text => text.trim()).catch(() => "");
  const finished = /^Flow finished/i.test(flow);
  const label = Object.entries({
    "Flow finished": "Bereit",
    "Take Image": "Kamera nimmt auf",
    Aligning: "Bild wird ausgerichtet",
    "Digitization of ROIs": "Ziffern und Zeiger werden erkannt",
    "Post-Processing": "Messwert wird geprüft",
    Initializing: "Gerät startet"
  }).find(([prefix]) => flow.startsWith(prefix));
  byId("flow").textContent = label ? label[1] : flow || "Gerät verbunden";
  const elapsed = Date.now() - measurementRequestedAt;
  if (measurementRequestedAt && ((finished && elapsed > 12000) || elapsed > 90000)) {
    measurementRequestedAt = 0;
    byId("measure").disabled = measurementPending;
    byId("feedback").textContent = finished ? "Messrunde abgeschlossen." : "Messrunde läuft möglicherweise noch.";
  }
  if (dashboardOpen && (force || finished || !snapshotKey)) {
    updateImage(force ? String(Date.now()) : flow + reading.raw + reading.timestamp);
  }
}

async function measure() {
  if (measurementPending || measurementRequestedAt) return;
  measurementPending = true;
  byId("measure").disabled = true;
  try {
    await request("/flow_start");
    measurementRequestedAt = Date.now();
    byId("feedback").textContent = "Messrunde angefordert …";
    scheduleRefresh(1400);
  } catch {
    byId("feedback").textContent = "Messrunde konnte nicht gestartet werden. Automatik und Verbindung prüfen.";
  } finally {
    measurementPending = false;
    byId("measure").disabled = Boolean(measurementRequestedAt);
  }
}

async function loadDeviceDetails() {
  for (const [type, field] of [["Hostname", "hostname"], ["FirmwareVersion", "build"]]) {
    const value = await request("/info?type=" + type).catch(() => "");
    if (value) byId(field).textContent = value.trim();
  }
  const config = await request("/fileserver/config/config.ini").catch(() => "");
  const mqtt = config.match(/^\s*\[MQTT\][^\n]*\n([\s\S]*?)(?=^\s*;?\[|(?![\s\S]))/m);
  byId("discovery").hidden = !mqtt || !/^\s*HomeassistantDiscovery\s*=\s*true\b/im.test(mqtt[1]);
}

byId("menu-button").addEventListener("click", () => toggleMenu(byId("menu-button").getAttribute("aria-expanded") !== "true"));
byId("navigation").addEventListener("click", event => {
  if (event.target.closest('a[href^="#"]')) toggleMenu(false);
});
byId("refresh").addEventListener("click", () => refresh(true));
byId("measure").addEventListener("click", measure);
byId("discovery").addEventListener("click", async () => {
  const button = byId("discovery");
  button.disabled = true;
  try {
    await request("/mqtt_publish_discovery");
    button.textContent = "Discovery angefordert";
  } catch {
    button.textContent = "Discovery fehlgeschlagen";
  } finally {
    button.disabled = false;
  }
});
window.addEventListener("hashchange", () => showRoute(true));
document.addEventListener("visibilitychange", () => scheduleRefresh(0));
new ResizeObserver(drawChart).observe(document.querySelector(".chart"));
showRoute();
loadDeviceDetails();
