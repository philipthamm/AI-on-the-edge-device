"use strict";

const root = "/fileserver/log/diagnostics/";
const get = id => document.getElementById(id);
const captureId = /^\d{8}-\d{6}$/;
const regionFile = /^(digit|analog)-\d+-\d+(-input)?\.jpg$/;
const frames = [["raw.jpg", "Original"], ["aligned.jpg", "Aligned"], ["overlay.jpg", "Recognition regions"]];
let active;
let revision = 0;

async function fetchFile(url) {
  const response = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(12000) });
  if (!response.ok) throw new Error("HTTP " + response.status);
  return response;
}

function element(tag, text, parent) {
  const item = document.createElement(tag);
  if (text) item.textContent = text;
  parent.append(item);
  return item;
}

function formatTime(id) {
  return id.replace(/^(\d{4})(\d\d)(\d\d)-(\d\d)(\d\d)(\d\d)$/, "$1-$2-$3 $4:$5:$6");
}

function readingCards(record, next) {
  const container = get("readings");
  container.replaceChildren();
  function add(label, readings, field) {
    const card = element("article", "", container);
    card.className = "card";
    element("h2", label, card);
    for (const [name, reading] of Object.entries(readings || {})) {
      element("p", name + " · " + (reading[field] || "—") + (reading.timestamp ? " · " + reading.timestamp : ""), card);
      if (field === "raw") element("p", reading.error, card);
    }
    return card;
  }
  const rejected = add("Rejected round", record.readings, "raw");
  element("p", formatTime(record.round), rejected);
  const previous = record.previous || Object.fromEntries(Object.entries(record.readings || {}).map(([name, value]) => [name, {
    value: value.pre, timestamp: value.timestamp
  }]));
  add("Previous accepted reading", previous, "value");
  const following = add("Next accepted reading", next?.readings, "value");
  if (!next) element("p", "No subsequent accepted reading is available yet.", following);
}

function showFrames(base) {
  const container = get("frames");
  container.replaceChildren();
  for (const [file, name] of frames) {
    const figure = element("figure", "", container);
    figure.className = "card";
    element("figcaption", name, figure);
    const image = element("img", "", figure);
    image.alt = name + " camera image";
    image.onerror = () => {
      image.remove();
      element("p", "Image unavailable", figure);
    };
    image.loading = "lazy";
    image.src = base + file;
  }
}

function showRegions(id, base, regions) {
  const container = get("regions");
  container.replaceChildren();
  const entries = [];
  for (const region of regions || []) {
    if (!regionFile.test(region.image || "")) continue;
    const card = element("article", "", container);
    card.className = "card";
    element("h2", region.group + " · " + region.name, card);
    const prediction = region.prediction;
    element("p", "Model prediction: " + (prediction == null || prediction < 0 || region.model_rejected ? "unreadable" : prediction), card);
    const image = element("img", "", card);
    image.alt = region.kind + " crop for " + region.name;
    image.loading = "lazy";
    image.src = base + region.image;
    const label = element("label", "Verified label", card);
    const input = element("input", "", label);
    input.type = "number";
    input.min = "0";
    input.max = region.kind === "digit" ? "9" : "9.99";
    input.step = region.kind === "digit" ? "1" : "0.01";
    input.inputMode = region.kind === "digit" ? "numeric" : "decimal";
    const key = "reading-diagnostics/" + id + "/" + region.image;
    try {
      input.value = localStorage.getItem(key) || "";
    } catch {
      get("status").textContent = "Browser storage is unavailable. Download your labels before leaving.";
    }
    input.addEventListener("input", () => {
      try {
        if (input.value && input.validity.valid) localStorage.setItem(key, input.value);
        else localStorage.removeItem(key);
      } catch {
        get("status").textContent = "Browser storage is unavailable. Download your labels before leaving.";
      }
      get("export").disabled = !entries.some(entry => entry.input.value && entry.input.validity.valid);
    });
    entries.push({ region, input });
  }
  get("export").disabled = !entries.some(entry => entry.input.value && entry.input.validity.valid);
  return entries;
}

async function openCapture() {
  const id = get("captures").value;
  if (!captureId.test(id)) return;
  const version = ++revision;
  const base = root + id + "/";
  get("review").hidden = true;
  get("status").textContent = "Loading capture…";
  try {
    const record = await (await fetchFile(base + "reading.json")).json();
    const next = await fetchFile(base + "next.json").then(response => response.json()).catch(() => null);
    if (version !== revision) return;
    readingCards(record, next);
    showFrames(base);
    get("alignment").querySelector("pre").textContent = JSON.stringify(record.alignment || {}, null, 2);
    get("status").textContent = "";
    get("export-status").textContent = "";
    active = { id, base, record, next, entries: showRegions(id, base, record.regions) };
    get("review").hidden = false;
  } catch {
    if (version === revision) get("status").textContent = "Could not load this capture. Refresh the list and try again.";
  }
}

async function refreshList() {
  ++revision;
  get("reload").disabled = true;
  get("captures").disabled = true;
  get("review").hidden = true;
  get("status").textContent = "Loading rejected readings…";
  const select = get("captures");
  const selected = select.value;
  select.replaceChildren();
  try {
    const html = await (await fetchFile(root)).text();
    const documentList = new DOMParser().parseFromString(html, "text/html");
    const ids = new Set();
    for (const link of documentList.querySelectorAll("a[href]")) {
      const path = new URL(link.getAttribute("href"), location.origin).pathname;
      const id = path.startsWith(root) ? path.slice(root.length).replace(/\/$/, "") : "";
      if (captureId.test(id)) ids.add(id);
    }
    for (const id of [...ids].sort().reverse()) {
      element("option", formatTime(id), select).value = id;
    }
    if (!ids.size) {
      get("status").textContent = "No rejected readings have been captured yet.";
      return;
    }
    if (ids.has(selected)) select.value = selected;
    select.disabled = false;
    await openCapture();
  } catch (error) {
    get("status").textContent = error.message === "HTTP 404"
      ? "No rejected readings have been captured yet." : "Could not load the capture list.";
  } finally {
    get("reload").disabled = false;
  }
}

async function exportTraining() {
  const capture = active;
  const entries = capture.entries.filter(entry => entry.input.value && entry.input.validity.valid);
  if (!entries.length) return;
  const button = get("export");
  button.disabled = true;
  get("export-status").textContent = "Preparing download…";
  try {
    const zip = new JSZip();
    const labels = [];
    for (const { region, input } of entries) {
      const image = await (await fetchFile(capture.base + region.image)).blob();
      zip.file("images/" + region.image, image);
      if (regionFile.test(region.input || "")) {
        const modelInput = await (await fetchFile(capture.base + region.input)).blob();
        zip.file("inputs/" + region.input, modelInput);
      }
      labels.push({ ...region, label: Number(input.value) });
    }
    zip.file("labels.json", JSON.stringify({ round: capture.id, labels }, null, 2));
    zip.file("reading.json", JSON.stringify(capture.record, null, 2));
    if (capture.next) zip.file("next.json", JSON.stringify(capture.next, null, 2));
    const url = URL.createObjectURL(await zip.generateAsync({ type: "blob" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = "training-" + capture.id + ".zip";
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
    if (capture === active) get("export-status").textContent = "Training ZIP ready.";
  } catch {
    if (capture === active) get("export-status").textContent = "Export failed. Check the connection and try again.";
  } finally {
    if (capture === active) button.disabled = !capture.entries.some(entry => entry.input.value && entry.input.validity.valid);
  }
}

get("captures").addEventListener("change", openCapture);
get("reload").addEventListener("click", refreshList);
get("export").addEventListener("click", exportTraining);
refreshList();
