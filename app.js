import { daysUntil, findStock, formatQuantity, normalizeText, parseVoiceCommand } from "./utils.js";

const STORAGE_KEY = "la-mia-scorta-v1";
const DEFAULT_STATE = { inventory: [], shopping: [] };

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`);
const escapeHtml = (value = "") => String(value).replace(/[&<>'"]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" }[char]));

let state = loadState();
let activeView = "home";
let inventoryFilter = "all";
let scanner = null;
let nativeStream = null;
let nativeScanFrame = null;
let toastTimer = null;
let recognition = null;

function loadState() {
  try {
    const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY));
    if (parsed && Array.isArray(parsed.inventory) && Array.isArray(parsed.shopping)) return parsed;
  } catch (error) {
    console.warn("Backup locale non leggibile", error);
  }
  return structuredClone(DEFAULT_STATE);
}

function saveState() {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  renderAll();
}

function showToast(message) {
  const toast = $("#toast");
  toast.textContent = message;
  toast.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove("show"), 2800);
}

function setView(view) {
  activeView = view;
  $$(".view").forEach((item) => item.classList.toggle("active", item.id === `view-${view}`));
  $$(".nav-item").forEach((item) => {
    const active = item.dataset.go === view;
    item.classList.toggle("active", active);
    if (active) item.setAttribute("aria-current", "page");
    else item.removeAttribute("aria-current");
  });
  window.scrollTo({ top: 0, behavior: "smooth" });
  if (view === "inventory") renderInventory();
  if (view === "shopping") renderShopping();
}

function productCard(item, { controls = true } = {}) {
  const icon = item.location === "freezer" ? "❄" : "▦";
  const location = item.location === "freezer" ? "Freezer" : "Dispensa";
  const expiryDays = daysUntil(item.expiry);
  let expiry = "";
  if (expiryDays !== null) {
    if (expiryDays < 0) expiry = `<p class="product-meta expiring">Scaduto da ${Math.abs(expiryDays)} gg</p>`;
    else if (expiryDays === 0) expiry = `<p class="product-meta expiring">Scade oggi</p>`;
    else if (expiryDays <= 7) expiry = `<p class="product-meta expiring">Scade tra ${expiryDays} gg</p>`;
  }

  return `<article class="product-card" data-id="${escapeHtml(item.id)}">
    <div class="product-icon ${item.location}">${icon}</div>
    <div class="product-info">
      <h3 class="product-name">${escapeHtml(item.name)}</h3>
      <p class="product-meta">${location} · ${escapeHtml(formatQuantity(item.quantity, item.unit))}</p>
      ${expiry}
    </div>
    ${controls ? `<div class="product-actions">
      <div class="quantity-stepper" aria-label="Modifica quantità">
        <button type="button" data-action="decrease" aria-label="Diminuisci">−</button>
        <strong>${escapeHtml(formatQuantity(item.quantity, item.unit))}</strong>
        <button type="button" data-action="increase" aria-label="Aumenta">＋</button>
      </div>
      <button class="more-button" type="button" data-action="edit" aria-label="Modifica ${escapeHtml(item.name)}">⋯</button>
    </div>` : ""}
  </article>`;
}

function emptyState(title, copy, actionLabel = "Aggiungi prodotto") {
  return `<div class="empty-state"><strong>${escapeHtml(title)}</strong><p>${escapeHtml(copy)}</p><button class="small-primary" data-action="open-add">＋ ${escapeHtml(actionLabel)}</button></div>`;
}

function renderHome() {
  const pantry = state.inventory.filter((item) => item.location === "pantry").length;
  const freezer = state.inventory.filter((item) => item.location === "freezer").length;
  $("#pantryCount").textContent = pantry;
  $("#freezerCount").textContent = freezer;
  $("#shoppingCount").textContent = state.shopping.filter((item) => !item.done).length;

  const recent = [...state.inventory].sort((a, b) => new Date(b.updatedAt || b.createdAt) - new Date(a.updatedAt || a.createdAt)).slice(0, 4);
  $("#recentItems").innerHTML = recent.length
    ? recent.map((item) => productCard(item, { controls: false })).join("")
    : emptyState("La tua scorta è vuota", "Aggiungi il primo prodotto scansionando il codice a barre.");
}

function renderInventory() {
  const query = normalizeText($("#inventorySearch")?.value || "");
  const items = [...state.inventory]
    .filter((item) => inventoryFilter === "all" || item.location === inventoryFilter)
    .filter((item) => !query || normalizeText(item.name).includes(query) || String(item.barcode || "").includes(query))
    .sort((a, b) => a.name.localeCompare(b.name, "it"));

  const title = inventoryFilter === "freezer" ? "Il freezer è vuoto" : inventoryFilter === "pantry" ? "La dispensa è vuota" : "Nessun prodotto";
  $("#inventoryList").innerHTML = items.length
    ? items.map((item) => productCard(item)).join("")
    : emptyState(title, query ? "Prova con un altro termine di ricerca." : "Aggiungi un prodotto per iniziare.");
}

function renderShopping() {
  const items = [...state.shopping].sort((a, b) => Number(a.done) - Number(b.done) || new Date(b.createdAt) - new Date(a.createdAt));
  $("#shoppingList").innerHTML = items.length ? items.map((item) => {
    const stock = findStock(item.name, state.inventory);
    const stockText = stock.length ? `<span class="in-stock-badge">Già presente: ${stock.map((x) => `${formatQuantity(x.quantity, x.unit)} in ${x.location === "pantry" ? "dispensa" : "freezer"}`).join(" + ")}</span>` : "";
    return `<article class="shopping-item ${item.done ? "done" : ""}" data-id="${escapeHtml(item.id)}">
      <input type="checkbox" data-action="toggle-shopping" ${item.done ? "checked" : ""} aria-label="Segna ${escapeHtml(item.name)} come acquistato" />
      <div><div class="shopping-name">${escapeHtml(item.name)}</div>${stockText}</div>
      <button class="delete-shopping" data-action="delete-shopping" aria-label="Elimina ${escapeHtml(item.name)}">×</button>
    </article>`;
  }).join("") : `<div class="empty-state"><strong>Lista vuota</strong><p>Scrivi un prodotto oppure prova: “Inserisci pane nella lista della spesa”.</p></div>`;
}

function renderAll() {
  renderHome();
  renderInventory();
  renderShopping();
}

function openProductDialog(item = null) {
  $("#productForm").reset();
  $("#productQuantity").value = 1;
  $("#productUnit").value = "pz";
  $("#productId").value = "";
  $("#productBarcode").value = "";
  $("#productDialogTitle").textContent = item ? "Modifica prodotto" : "Aggiungi prodotto";
  $("#saveProductButton").textContent = item ? "Salva modifiche" : "Salva prodotto";
  if (item) {
    $("#productId").value = item.id;
    $("#productBarcode").value = item.barcode || "";
    $("#productName").value = item.name;
    $("#productQuantity").value = item.quantity;
    $("#productUnit").value = item.unit || "pz";
    $("#productExpiry").value = item.expiry || "";
    $(`input[name="location"][value="${item.location}"]`).checked = true;
  }
  $("#productDialog").showModal();
  setTimeout(() => $("#productName").focus(), 120);
}

function closeProductDialog() {
  $("#productDialog").close();
}

function saveProductFromForm(event) {
  event.preventDefault();
  const id = $("#productId").value;
  const product = {
    id: id || uid(),
    name: $("#productName").value.trim(),
    barcode: $("#productBarcode").value.trim(),
    quantity: Number($("#productQuantity").value),
    unit: $("#productUnit").value,
    location: $('input[name="location"]:checked').value,
    expiry: $("#productExpiry").value,
    updatedAt: new Date().toISOString()
  };
  if (!product.name || !product.quantity || product.quantity <= 0) return;

  if (id) {
    const index = state.inventory.findIndex((item) => item.id === id);
    if (index >= 0) state.inventory[index] = { ...state.inventory[index], ...product };
    showToast("Prodotto aggiornato");
  } else {
    const existing = state.inventory.find((item) => item.location === product.location && ((product.barcode && item.barcode === product.barcode) || normalizeText(item.name) === normalizeText(product.name)) && item.unit === product.unit);
    if (existing) {
      existing.quantity = Number(existing.quantity) + product.quantity;
      existing.expiry = product.expiry || existing.expiry;
      existing.updatedAt = product.updatedAt;
      showToast(`Quantità aggiornata: ${existing.name}`);
    } else {
      state.inventory.push({ ...product, createdAt: product.updatedAt });
      showToast(`${product.name} aggiunto ${product.location === "pantry" ? "in dispensa" : "nel freezer"}`);
    }
  }
  saveState();
  closeProductDialog();
}

function updateQuantity(id, delta) {
  const item = state.inventory.find((entry) => entry.id === id);
  if (!item) return;
  const next = Math.round((Number(item.quantity) + delta) * 100) / 100;
  if (next <= 0) {
    askConfirm("Rimuovere il prodotto?", `${item.name} verrà eliminato dalle scorte.`, "Rimuovi").then((confirmed) => {
      if (confirmed) {
        state.inventory = state.inventory.filter((entry) => entry.id !== id);
        saveState();
        showToast("Prodotto rimosso");
      }
    });
    return;
  }
  item.quantity = next;
  item.updatedAt = new Date().toISOString();
  saveState();
}

function addShoppingItem(name, source = "text") {
  const cleanName = name.trim();
  if (!cleanName) return;
  const duplicate = state.shopping.find((item) => !item.done && normalizeText(item.name) === normalizeText(cleanName));
  if (duplicate) {
    showToast(`${cleanName} è già nella lista`);
    return;
  }
  const stock = findStock(cleanName, state.inventory);
  state.shopping.push({ id: uid(), name: cleanName, done: false, createdAt: new Date().toISOString() });
  saveState();
  const alert = $("#stockAlert");
  if (stock.length) {
    alert.hidden = false;
    alert.innerHTML = `<strong>Controlla prima di comprare:</strong> ${escapeHtml(cleanName)} è già presente (${stock.map((item) => `${escapeHtml(formatQuantity(item.quantity, item.unit))} in ${item.location === "pantry" ? "dispensa" : "freezer"}`).join(", ")}).`;
    showToast(`${cleanName} aggiunto, ma è già presente`);
  } else {
    alert.hidden = true;
    showToast(`${cleanName} aggiunto alla lista${source === "voice" ? " con la voce" : ""}`);
  }
}

function askConfirm(title, message, okLabel = "Conferma") {
  const dialog = $("#confirmDialog");
  $("#confirmTitle").textContent = title;
  $("#confirmMessage").textContent = message;
  $("#confirmOk").textContent = okLabel;
  dialog.showModal();
  return new Promise((resolve) => {
    const finish = (value) => {
      dialog.close();
      $("#confirmCancel").removeEventListener("click", cancel);
      $("#confirmOk").removeEventListener("click", confirm);
      resolve(value);
    };
    const cancel = () => finish(false);
    const confirm = () => finish(true);
    $("#confirmCancel").addEventListener("click", cancel);
    $("#confirmOk").addEventListener("click", confirm);
  });
}

async function waitForScannerLibrary(timeout = 4500) {
  const start = Date.now();
  while (!window.Html5QrcodeScanner && Date.now() - start < timeout) await new Promise((resolve) => setTimeout(resolve, 120));
  return Boolean(window.Html5QrcodeScanner);
}

async function openScanner() {
  if ($("#productDialog").open) $("#productDialog").close();
  $("#scannerDialog").showModal();
  $("#scannerStatus").textContent = "Avvio fotocamera…";
  $("#manualBarcode").value = "";

  if (await waitForScannerLibrary()) {
    scanner = new window.Html5QrcodeScanner("reader", {
      fps: 10,
      qrbox: { width: 280, height: 145 },
      aspectRatio: 1.7778,
      rememberLastUsedCamera: true,
      supportedScanTypes: [window.Html5QrcodeScanType.SCAN_TYPE_CAMERA],
      formatsToSupport: [
        window.Html5QrcodeSupportedFormats.EAN_13,
        window.Html5QrcodeSupportedFormats.EAN_8,
        window.Html5QrcodeSupportedFormats.UPC_A,
        window.Html5QrcodeSupportedFormats.UPC_E,
        window.Html5QrcodeSupportedFormats.CODE_128
      ]
    }, false);
    scanner.render((decodedText) => handleBarcode(decodedText), () => {});
    $("#scannerStatus").textContent = "Inquadra il codice dentro il riquadro";
    return;
  }

  if ("BarcodeDetector" in window) {
    startNativeScanner();
    return;
  }

  $("#scannerStatus").textContent = "Scanner non disponibile. Inserisci il codice qui sotto.";
  $("#reader").innerHTML = `<div class="empty-state"><strong>Fotocamera non disponibile</strong><p>Puoi comunque cercare il prodotto digitando il codice a barre.</p></div>`;
}

async function startNativeScanner() {
  try {
    const video = document.createElement("video");
    video.setAttribute("playsinline", "");
    video.autoplay = true;
    video.style.width = "100%";
    $("#reader").replaceChildren(video);
    nativeStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: "environment" } }, audio: false });
    video.srcObject = nativeStream;
    const detector = new BarcodeDetector({ formats: ["ean_13", "ean_8", "upc_a", "upc_e", "code_128"] });
    const scan = async () => {
      if (!nativeStream) return;
      try {
        const codes = await detector.detect(video);
        if (codes[0]?.rawValue) return handleBarcode(codes[0].rawValue);
      } catch (_) {}
      nativeScanFrame = requestAnimationFrame(scan);
    };
    video.addEventListener("loadeddata", scan, { once: true });
    $("#scannerStatus").textContent = "Inquadra il codice dentro il riquadro";
  } catch (error) {
    $("#scannerStatus").textContent = "Impossibile usare la fotocamera. Controlla i permessi o inserisci il codice.";
  }
}

async function stopScanner() {
  if (scanner) {
    try { await scanner.clear(); } catch (_) {}
    scanner = null;
  }
  if (nativeScanFrame) cancelAnimationFrame(nativeScanFrame);
  nativeScanFrame = null;
  if (nativeStream) nativeStream.getTracks().forEach((track) => track.stop());
  nativeStream = null;
  $("#reader").replaceChildren();
}

async function closeScanner() {
  await stopScanner();
  if ($("#scannerDialog").open) $("#scannerDialog").close();
}

async function handleBarcode(barcode) {
  const clean = String(barcode).replace(/\D/g, "");
  if (!clean) return showToast("Codice non valido");
  $("#scannerStatus").textContent = "Prodotto riconosciuto. Cerco i dettagli…";
  await stopScanner();
  if ($("#scannerDialog").open) $("#scannerDialog").close();
  openProductDialog();
  $("#productBarcode").value = clean;
  $("#productName").value = "Ricerca prodotto…";
  $("#productName").disabled = true;

  try {
    const url = `https://world.openfoodfacts.org/api/v2/product/${encodeURIComponent(clean)}.json?fields=product_name_it,product_name,brands,quantity`;
    const response = await fetch(url, { headers: { Accept: "application/json" } });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    const product = data.product;
    const name = product?.product_name_it || product?.product_name;
    $("#productName").value = name ? [name, product.brands].filter(Boolean).join(" · ") : "";
    if (product?.quantity) applyDetectedQuantity(product.quantity);
    showToast(name ? "Prodotto riconosciuto" : "Prodotto non trovato: inserisci il nome");
  } catch (error) {
    $("#productName").value = "";
    showToast("Ricerca online non riuscita: inserisci il nome");
  } finally {
    $("#productName").disabled = false;
    $("#productName").focus();
  }
}

function applyDetectedQuantity(value) {
  const match = String(value).toLocaleLowerCase("it").replace(",", ".").match(/([\d.]+)\s*(kg|g|ml|cl|l|pz)?/);
  if (!match) return;
  let amount = Number(match[1]);
  let unit = match[2];
  if (unit === "cl") { amount *= 10; unit = "ml"; }
  if (["kg", "g", "ml", "l", "pz"].includes(unit)) {
    $("#productQuantity").value = amount;
    $("#productUnit").value = unit;
  }
}

function startVoice() {
  const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SpeechRecognition) {
    showToast("Comandi vocali non supportati da questo browser");
    return;
  }
  if (recognition) return recognition.stop();
  recognition = new SpeechRecognition();
  recognition.lang = "it-IT";
  recognition.interimResults = false;
  recognition.maxAlternatives = 1;
  $$("#voiceButton, #shoppingVoiceButton").forEach((button) => button.classList.add("listening"));
  showToast("Parla ora…");
  recognition.onresult = (event) => executeVoiceCommand(event.results[0][0].transcript);
  recognition.onerror = () => showToast("Non ho capito. Riprova.");
  recognition.onend = () => {
    recognition = null;
    $$("#voiceButton, #shoppingVoiceButton").forEach((button) => button.classList.remove("listening"));
  };
  recognition.start();
}

function executeVoiceCommand(transcript) {
  const command = parseVoiceCommand(transcript);
  if (command.type === "shopping") {
    setView("shopping");
    addShoppingItem(command.name, "voice");
  } else if (command.type === "inventory") {
    openProductDialog();
    $("#productName").value = command.name;
    $(`input[name="location"][value="${command.location}"]`).checked = true;
    showToast("Indica la quantità e salva");
  } else if (command.type === "read") {
    const items = state.inventory.filter((item) => item.location === command.location);
    const place = command.location === "pantry" ? "dispensa" : "freezer";
    const sentence = items.length ? `${place === "dispensa" ? "Nella dispensa" : "Nel freezer"} hai ${items.map((item) => `${item.name}, ${formatQuantity(item.quantity, item.unit)}`).join("; ")}` : `${place === "dispensa" ? "La dispensa" : "Il freezer"} è vuoto`;
    showToast(sentence);
    if ("speechSynthesis" in window) speechSynthesis.speak(new SpeechSynthesisUtterance(sentence));
  } else {
    showToast(`Comando non riconosciuto: “${transcript}”`);
  }
}

function exportBackup() {
  const payload = { version: 1, exportedAt: new Date().toISOString(), ...state };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `backup-la-mia-scorta-${new Date().toISOString().slice(0, 10)}.json`;
  link.click();
  URL.revokeObjectURL(url);
  showToast("Backup esportato");
}

async function importBackup(file) {
  try {
    const parsed = JSON.parse(await file.text());
    if (!Array.isArray(parsed.inventory) || !Array.isArray(parsed.shopping)) throw new Error("Formato non valido");
    const confirmed = await askConfirm("Importare il backup?", "I dati attuali saranno sostituiti.", "Importa");
    if (!confirmed) return;
    state = { inventory: parsed.inventory, shopping: parsed.shopping };
    saveState();
    showToast("Backup importato");
  } catch (error) {
    showToast("File di backup non valido");
  } finally {
    $("#importInput").value = "";
  }
}

function bindEvents() {
  document.addEventListener("click", (event) => {
    const button = event.target.closest("button, [data-go], [data-action]");
    if (!button) return;
    if (button.dataset.go) {
      if (button.dataset.location) {
        inventoryFilter = button.dataset.location;
        $$(".segment").forEach((segment) => segment.classList.toggle("active", segment.dataset.filter === inventoryFilter));
      }
      setView(button.dataset.go);
      return;
    }
    const action = button.dataset.action;
    if (action === "open-add") openProductDialog();
    if (action === "close-product") closeProductDialog();
    if (["increase", "decrease", "edit"].includes(action)) {
      const id = button.closest(".product-card")?.dataset.id;
      const item = state.inventory.find((entry) => entry.id === id);
      if (action === "increase") updateQuantity(id, 1);
      if (action === "decrease") updateQuantity(id, -1);
      if (action === "edit" && item) openProductDialog(item);
    }
    if (["toggle-shopping", "delete-shopping"].includes(action)) {
      const id = button.closest(".shopping-item")?.dataset.id;
      if (action === "toggle-shopping") {
        const item = state.shopping.find((entry) => entry.id === id);
        if (item) item.done = button.checked;
      } else state.shopping = state.shopping.filter((entry) => entry.id !== id);
      saveState();
    }
  });

  $("#productForm").addEventListener("submit", saveProductFromForm);
  $("#shoppingForm").addEventListener("submit", (event) => {
    event.preventDefault();
    addShoppingItem($("#shoppingInput").value);
    $("#shoppingInput").value = "";
  });
  $("#inventorySearch").addEventListener("input", renderInventory);
  $$(".segment").forEach((segment) => segment.addEventListener("click", () => {
    inventoryFilter = segment.dataset.filter;
    $$(".segment").forEach((item) => {
      const active = item === segment;
      item.classList.toggle("active", active);
      item.setAttribute("aria-selected", active);
    });
    renderInventory();
  }));
  $("#scanButton").addEventListener("click", openScanner);
  $("#closeScannerButton").addEventListener("click", closeScanner);
  $("#lookupBarcodeButton").addEventListener("click", () => handleBarcode($("#manualBarcode").value));
  $("#manualBarcode").addEventListener("keydown", (event) => { if (event.key === "Enter") { event.preventDefault(); handleBarcode(event.currentTarget.value); } });
  $("#voiceButton").addEventListener("click", startVoice);
  $("#shoppingVoiceButton").addEventListener("click", startVoice);
  $("#exportButton").addEventListener("click", exportBackup);
  $("#importInput").addEventListener("change", (event) => { if (event.target.files[0]) importBackup(event.target.files[0]); });
  $("#resetButton").addEventListener("click", async () => {
    if (await askConfirm("Azzerare l’app?", "Tutti i prodotti e la lista della spesa saranno eliminati.", "Azzera")) {
      state = structuredClone(DEFAULT_STATE);
      saveState();
      showToast("Dati eliminati");
    }
  });
}

function init() {
  $("#todayLabel").textContent = new Intl.DateTimeFormat("it-IT", { weekday: "long", day: "numeric", month: "long" }).format(new Date());
  bindEvents();
  renderAll();
  if ("serviceWorker" in navigator && (location.protocol === "https:" || location.hostname === "localhost")) navigator.serviceWorker.register("./service-worker.js").catch(() => {});
}

init();
