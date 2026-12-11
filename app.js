import { createClient } from "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm";
import { SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY } from "./supabase-config.js";
import { daysUntil, findStock, formatQuantity, normalizeText, parseVoiceCommand } from "./utils.js";

const LEGACY_STORAGE_KEY = "la-mia-scorta-v1";
const CLOUD_CACHE_KEY = "la-mia-scorta-cloud-cache-v2";
const IMPORT_MARKER_PREFIX = "la-mia-scorta-local-imported-v2";
const DEFAULT_STATE = { inventory: [], shopping: [] };
const MAX_BACKUP_BYTES = 5 * 1024 * 1024;
const MAX_BACKUP_ITEMS = 5000;

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const escapeHtml = (value = "") => String(value).replace(/[&<>'"]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" }[char]));

let supabase = null;
let session = null;
let familyId = null;
let familyName = "";
let state = structuredClone(DEFAULT_STATE);
let activeView = "home";
let inventoryFilter = "all";
let scanner = null;
let nativeStream = null;
let nativeScanFrame = null;
let toastTimer = null;
let recognition = null;
let realtimeChannel = null;
let refreshTimer = null;
let authRun = 0;

function isConfigured() {
  return /^https:\/\/[a-z0-9-]+\.supabase\.co$/i.test(SUPABASE_URL)
    && SUPABASE_PUBLISHABLE_KEY
    && !SUPABASE_PUBLISHABLE_KEY.includes("YOUR_");
}

function showToast(message) {
  const toast = $("#toast");
  toast.textContent = message;
  toast.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove("show"), 3200);
}

function showAuthMessage(message, isError = false) {
  const element = $("#authMessage");
  element.textContent = message;
  element.classList.toggle("error", isError);
  element.hidden = !message;
}

function setSyncStatus(status, label) {
  const badge = $("#syncStatus");
  if (!badge) return;
  badge.dataset.status = status;
  badge.textContent = label;
  badge.title = label;
}

function setButtonBusy(button, busy, busyLabel = "Attendi…") {
  if (!button) return;
  if (busy) {
    button.dataset.originalLabel = button.textContent;
    button.textContent = busyLabel;
    button.disabled = true;
  } else {
    button.textContent = button.dataset.originalLabel || button.textContent;
    button.disabled = false;
    delete button.dataset.originalLabel;
  }
}

function getCloudCache() {
  try {
    const parsed = JSON.parse(localStorage.getItem(CLOUD_CACHE_KEY));
    if (parsed && Array.isArray(parsed.inventory) && Array.isArray(parsed.shopping)) return parsed;
  } catch (error) {
    console.warn("Cache locale non leggibile", error);
  }
  return null;
}

function saveCloudCache() {
  if (!session?.user?.id || !familyId) return;
  const payload = {
    version: 2,
    userId: session.user.id,
    familyId,
    familyName,
    savedAt: new Date().toISOString(),
    inventory: state.inventory,
    shopping: state.shopping
  };
  localStorage.setItem(CLOUD_CACHE_KEY, JSON.stringify(payload));
}

function getLegacyState() {
  try {
    const parsed = JSON.parse(localStorage.getItem(LEGACY_STORAGE_KEY));
    if (parsed && Array.isArray(parsed.inventory) && Array.isArray(parsed.shopping)) {
      return { inventory: parsed.inventory, shopping: parsed.shopping };
    }
  } catch (error) {
    console.warn("Dati locali precedenti non leggibili", error);
  }
  return structuredClone(DEFAULT_STATE);
}

function hasData(candidate) {
  return Boolean(candidate?.inventory?.length || candidate?.shopping?.length);
}

function importMarkerKey() {
  return `${IMPORT_MARKER_PREFIX}:${session?.user?.id || "unknown"}:${familyId || "unknown"}`;
}

function updateLegacyImportCard() {
  const card = $("#legacyImportCard");
  if (!card) return;
  const legacy = getLegacyState();
  const imported = localStorage.getItem(importMarkerKey()) === "yes";
  card.hidden = !hasData(legacy) || imported;
  if (!card.hidden) {
    $("#legacySummary").textContent = `${legacy.inventory.length} prodotti e ${legacy.shopping.length} voci della spesa trovati su questo iPhone.`;
  }
}

function productFromRow(row) {
  return {
    id: row.id,
    name: row.nome,
    barcode: row.codice_barre || "",
    quantity: Number(row.quantita),
    unit: row.unita || "pz",
    location: row.ambiente === "freezer" ? "freezer" : "pantry",
    expiry: row.scadenza || "",
    createdAt: row.created_at,
    updatedAt: row.updated_at || row.created_at
  };
}

function shoppingFromRow(row) {
  return {
    id: row.id,
    name: row.nome,
    quantity: Number(row.quantita || 1),
    unit: row.unita || "pz",
    done: Boolean(row.acquistato),
    createdAt: row.created_at,
    updatedAt: row.updated_at || row.created_at
  };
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
  if (view === "settings") updateLegacyImportCard();
}

function productCard(item, { controls = true } = {}) {
  const icon = item.location === "freezer" ? "❄" : "▦";
  const location = item.location === "freezer" ? "Freezer" : "Dispensa";
  const expiryDays = daysUntil(item.expiry);
  let expiry = "";
  if (expiryDays !== null) {
    if (expiryDays < 0) expiry = `<p class="product-meta expiring">Scaduto da ${Math.abs(expiryDays)} gg</p>`;
    else if (expiryDays === 0) expiry = '<p class="product-meta expiring">Scade oggi</p>';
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
  }).join("") : '<div class="empty-state"><strong>Lista vuota</strong><p>Scrivi un prodotto oppure prova: “Inserisci pane nella lista della spesa”.</p></div>';
}

function renderAll() {
  renderHome();
  renderInventory();
  renderShopping();
  $("#familyLabel").textContent = familyName || "Famiglia";
  $("#accountEmail").textContent = session?.user?.email || "";
  $("#accountFamily").textContent = familyName || "";
}

async function loadCloudData({ silent = false } = {}) {
  if (!familyId) return;
  if (!silent) setSyncStatus("syncing", "Sincronizzazione…");
  const [productsResult, shoppingResult] = await Promise.all([
    supabase.from("prodotti").select("*").eq("famiglia_id", familyId).order("created_at", { ascending: false }),
    supabase.from("lista_spesa").select("*").eq("famiglia_id", familyId).order("created_at", { ascending: false })
  ]);

  const error = productsResult.error || shoppingResult.error;
  if (error) {
    const cache = getCloudCache();
    if (cache?.userId === session?.user?.id && cache?.familyId === familyId) {
      state = { inventory: cache.inventory, shopping: cache.shopping };
      renderAll();
      setSyncStatus("offline", "Offline: copia locale");
      if (!silent) showToast("Connessione assente: mostro l’ultima copia sincronizzata");
      return;
    }
    setSyncStatus("error", "Errore di sincronizzazione");
    throw error;
  }

  state = {
    inventory: productsResult.data.map(productFromRow),
    shopping: shoppingResult.data.map(shoppingFromRow)
  };
  saveCloudCache();
  renderAll();
  updateLegacyImportCard();
  setSyncStatus("online", "Sincronizzato");
}

function scheduleCloudRefresh() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => loadCloudData({ silent: true }).catch((error) => console.warn("Aggiornamento realtime non riuscito", error)), 250);
}

async function subscribeRealtime() {
  if (realtimeChannel) await supabase.removeChannel(realtimeChannel);
  realtimeChannel = supabase
    .channel(`scorta-${familyId}-${session.user.id}`)
    .on("postgres_changes", { event: "*", schema: "public", table: "prodotti", filter: `famiglia_id=eq.${familyId}` }, scheduleCloudRefresh)
    .on("postgres_changes", { event: "*", schema: "public", table: "lista_spesa", filter: `famiglia_id=eq.${familyId}` }, scheduleCloudRefresh)
    .subscribe((status) => {
      if (status === "SUBSCRIBED") setSyncStatus("online", "Sincronizzato");
      if (["CHANNEL_ERROR", "TIMED_OUT"].includes(status)) setSyncStatus("offline", "Riconnessione…");
    });
}

async function runMutation(operation, successMessage) {
  if (!navigator.onLine) throw new Error("Sei offline: riconnettiti prima di modificare i dati condivisi.");
  setSyncStatus("syncing", "Salvataggio…");
  const result = await operation();
  if (result?.error) throw result.error;
  await loadCloudData({ silent: true });
  if (successMessage) showToast(successMessage);
  return result?.data;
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

async function saveProductFromForm(event) {
  event.preventDefault();
  const button = $("#saveProductButton");
  const id = $("#productId").value;
  const product = {
    name: $("#productName").value.trim(),
    barcode: $("#productBarcode").value.trim(),
    quantity: Number($("#productQuantity").value),
    unit: $("#productUnit").value,
    location: $('input[name="location"]:checked').value,
    expiry: $("#productExpiry").value || null
  };
  if (!product.name || !Number.isFinite(product.quantity) || product.quantity <= 0) return;
  setButtonBusy(button, true, "Salvataggio…");

  try {
    if (id) {
      const payload = {
        nome: product.name,
        codice_barre: product.barcode || null,
        quantita: product.quantity,
        unita: product.unit,
        ambiente: product.location === "freezer" ? "freezer" : "dispensa",
        scadenza: product.expiry
      };
      await runMutation(() => supabase.from("prodotti").update(payload).eq("id", id).eq("famiglia_id", familyId), "Prodotto aggiornato");
    } else {
      const existing = state.inventory.find((item) => item.location === product.location
        && ((product.barcode && item.barcode === product.barcode) || normalizeText(item.name) === normalizeText(product.name))
        && item.unit === product.unit);
      if (existing) {
        const nextQuantity = Number(existing.quantity) + product.quantity;
        await runMutation(() => supabase.from("prodotti").update({ quantita: nextQuantity, scadenza: product.expiry || existing.expiry || null }).eq("id", existing.id).eq("famiglia_id", familyId), `Quantità aggiornata: ${existing.name}`);
      } else {
        const payload = {
          famiglia_id: familyId,
          nome: product.name,
          codice_barre: product.barcode || null,
          quantita: product.quantity,
          unita: product.unit,
          ambiente: product.location === "freezer" ? "freezer" : "dispensa",
          scadenza: product.expiry
        };
        await runMutation(() => supabase.from("prodotti").insert(payload), `${product.name} aggiunto ${product.location === "pantry" ? "in dispensa" : "nel freezer"}`);
      }
    }
    closeProductDialog();
  } catch (error) {
    console.error(error);
    showToast(error.message?.startsWith("Sei offline") ? error.message : "Salvataggio non riuscito. Riprova.");
    setSyncStatus("error", "Salvataggio non riuscito");
  } finally {
    setButtonBusy(button, false);
  }
}

async function updateQuantity(id, delta) {
  const item = state.inventory.find((entry) => entry.id === id);
  if (!item) return;
  const next = Math.round((Number(item.quantity) + delta) * 100) / 100;
  try {
    if (next <= 0) {
      const confirmed = await askConfirm("Rimuovere il prodotto?", `${item.name} verrà eliminato dalle scorte condivise.`, "Rimuovi");
      if (!confirmed) return;
      await runMutation(() => supabase.from("prodotti").delete().eq("id", id).eq("famiglia_id", familyId), "Prodotto rimosso");
      return;
    }
    await runMutation(() => supabase.from("prodotti").update({ quantita: next }).eq("id", id).eq("famiglia_id", familyId));
  } catch (error) {
    console.error(error);
    showToast(error.message?.startsWith("Sei offline") ? error.message : "Quantità non aggiornata. Riprova.");
  }
}

async function addShoppingItem(name, source = "text") {
  const cleanName = name.trim();
  if (!cleanName) return;
  const duplicate = state.shopping.find((item) => !item.done && normalizeText(item.name) === normalizeText(cleanName));
  if (duplicate) {
    showToast(`${cleanName} è già nella lista`);
    return;
  }
  const stock = findStock(cleanName, state.inventory);
  try {
    await runMutation(() => supabase.from("lista_spesa").insert({ famiglia_id: familyId, nome: cleanName, quantita: 1, unita: "pz", acquistato: false }));
    const alert = $("#stockAlert");
    if (stock.length) {
      alert.hidden = false;
      alert.innerHTML = `<strong>Controlla prima di comprare:</strong> ${escapeHtml(cleanName)} è già presente (${stock.map((item) => `${escapeHtml(formatQuantity(item.quantity, item.unit))} in ${item.location === "pantry" ? "dispensa" : "freezer"}`).join(", ")}).`;
      showToast(`${cleanName} aggiunto, ma è già presente`);
    } else {
      alert.hidden = true;
      showToast(`${cleanName} aggiunto alla lista${source === "voice" ? " con la voce" : ""}`);
    }
  } catch (error) {
    console.error(error);
    showToast(error.message?.startsWith("Sei offline") ? error.message : "Voce non aggiunta. Riprova.");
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
  $("#reader").innerHTML = '<div class="empty-state"><strong>Fotocamera non disponibile</strong><p>Puoi comunque cercare il prodotto digitando il codice a barre.</p></div>';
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

function downloadState(payload, prefix = "backup-la-mia-scorta") {
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `${prefix}-${new Date().toISOString().slice(0, 10)}.json`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function exportBackup() {
  downloadState({ version: 2, source: "supabase", familyName, exportedAt: new Date().toISOString(), ...state });
  showToast("Backup condiviso esportato");
}

function exportLegacyBackup() {
  const legacy = getLegacyState();
  downloadState({ version: 1, source: "localStorage", exportedAt: new Date().toISOString(), ...legacy }, "backup-locale-la-mia-scorta");
  showToast("Copia dei dati locali esportata");
}

function sanitizeBackup(parsed) {
  if (!parsed || !Array.isArray(parsed.inventory) || !Array.isArray(parsed.shopping)) throw new Error("Formato non valido");
  if (parsed.inventory.length > MAX_BACKUP_ITEMS || parsed.shopping.length > MAX_BACKUP_ITEMS) throw new Error("Backup troppo grande");
  const inventory = parsed.inventory.map((item) => ({
    name: String(item?.name || "").trim().slice(0, 200),
    barcode: String(item?.barcode || "").replace(/\D/g, "").slice(0, 32),
    quantity: Number(item?.quantity),
    unit: ["pz", "conf", "g", "kg", "ml", "l"].includes(item?.unit) ? item.unit : "pz",
    location: item?.location === "freezer" ? "freezer" : "pantry",
    expiry: /^\d{4}-\d{2}-\d{2}$/.test(item?.expiry || "") ? item.expiry : null
  })).filter((item) => item.name && Number.isFinite(item.quantity) && item.quantity > 0);
  const shopping = parsed.shopping.map((item) => ({
    name: String(item?.name || "").trim().slice(0, 200),
    quantity: Number.isFinite(Number(item?.quantity)) && Number(item.quantity) > 0 ? Number(item.quantity) : 1,
    unit: ["pz", "conf", "g", "kg", "ml", "l"].includes(item?.unit) ? item.unit : "pz",
    done: Boolean(item?.done)
  })).filter((item) => item.name);
  return { inventory, shopping };
}

async function importStateToCloud(candidate, sourceLabel = "backup") {
  const clean = sanitizeBackup(candidate);
  const total = clean.inventory.length + clean.shopping.length;
  if (!total) throw new Error("Il backup non contiene dati validi");
  const confirmed = await askConfirm("Importare nel database condiviso?", `${clean.inventory.length} prodotti e ${clean.shopping.length} voci saranno uniti ai dati di ${familyName}. I dati esistenti non verranno cancellati.`, "Importa e unisci");
  if (!confirmed) return false;
  const { error } = await supabase.rpc("importa_backup", {
    p_famiglia_id: familyId,
    p_inventory: clean.inventory,
    p_shopping: clean.shopping
  });
  if (error) throw error;
  await loadCloudData({ silent: true });
  showToast(`${sourceLabel} importato nel database condiviso`);
  return true;
}

async function importBackup(file) {
  try {
    if (file.size > MAX_BACKUP_BYTES) throw new Error("Il file supera 5 MB");
    const parsed = JSON.parse(await file.text());
    await importStateToCloud(parsed, "Backup");
  } catch (error) {
    console.error(error);
    showToast(error.message === "Il file supera 5 MB" ? error.message : "Importazione non riuscita: controlla il file e la configurazione SQL");
  } finally {
    $("#importInput").value = "";
  }
}

async function importLegacyData() {
  const button = $("#importLegacyButton");
  setButtonBusy(button, true, "Importazione…");
  try {
    const imported = await importStateToCloud(getLegacyState(), "Dati locali");
    if (imported) {
      localStorage.setItem(importMarkerKey(), "yes");
      updateLegacyImportCard();
    }
  } catch (error) {
    console.error(error);
    showToast("Importazione locale non riuscita. I dati originali sono ancora conservati su questo iPhone.");
  } finally {
    setButtonBusy(button, false);
  }
}

async function signIn(event) {
  event.preventDefault();
  const button = $("#loginButton");
  const email = $("#loginEmail").value.trim();
  const password = $("#loginPassword").value;
  showAuthMessage("");
  setButtonBusy(button, true, "Accesso…");
  try {
    const { error } = await supabase.auth.signInWithPassword({ email, password });
    if (error) throw error;
  } catch (error) {
    console.error(error);
    showAuthMessage("Accesso non riuscito. Controlla email, password e connessione.", true);
  } finally {
    setButtonBusy(button, false);
  }
}

async function sendPasswordReset() {
  const email = $("#loginEmail").value.trim();
  if (!email) return showAuthMessage("Inserisci prima la tua email.", true);
  const { error } = await supabase.auth.resetPasswordForEmail(email, { redirectTo: `${location.origin}${location.pathname}` });
  showAuthMessage(error ? "Invio non riuscito. Controlla la configurazione Auth." : "Email di recupero inviata, se l’indirizzo è registrato.", Boolean(error));
}

async function signOut() {
  if (realtimeChannel) await supabase.removeChannel(realtimeChannel);
  realtimeChannel = null;
  await supabase.auth.signOut();
  localStorage.removeItem(CLOUD_CACHE_KEY);
}

function showLogin() {
  $("#authScreen").hidden = false;
  $("#noFamilyScreen").hidden = true;
  $("#appShell").hidden = true;
  state = structuredClone(DEFAULT_STATE);
  familyId = null;
  familyName = "";
  session = null;
  showAuthMessage("");
}

function showNoFamily() {
  $("#authScreen").hidden = true;
  $("#noFamilyScreen").hidden = false;
  $("#appShell").hidden = true;
  $("#noFamilyEmail").textContent = session?.user?.email || "";
}

async function loadFamily() {
  const { data, error } = await supabase
    .from("membri_famiglia")
    .select("famiglia_id, famiglie(id, nome)")
    .eq("utente_id", session.user.id)
    .limit(1)
    .maybeSingle();
  if (error) {
    const cache = getCloudCache();
    if (cache?.userId === session.user.id && cache.familyId) {
      return { id: cache.familyId, nome: cache.familyName || "Famiglia" };
    }
    throw error;
  }
  if (!data) return null;
  return { id: data.famiglia_id, nome: data.famiglie?.nome || "Famiglia" };
}

async function handleSession(nextSession) {
  const run = ++authRun;
  if (!nextSession) {
    showLogin();
    return;
  }
  session = nextSession;
  $("#authScreen").hidden = true;
  $("#noFamilyScreen").hidden = true;
  $("#appShell").hidden = true;
  try {
    const family = await loadFamily();
    if (run !== authRun) return;
    if (!family) {
      showNoFamily();
      return;
    }
    familyId = family.id;
    familyName = family.nome;
    $("#appShell").hidden = false;
    await loadCloudData();
    await subscribeRealtime();
  } catch (error) {
    console.error(error);
    showLogin();
    showAuthMessage("Impossibile caricare la famiglia. Controlla connessione, configurazione e regole RLS.", true);
  }
}

function bindEvents() {
  document.addEventListener("click", async (event) => {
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
      if (action === "increase") await updateQuantity(id, 1);
      if (action === "decrease") await updateQuantity(id, -1);
      if (action === "edit" && item) openProductDialog(item);
    }
    if (["toggle-shopping", "delete-shopping"].includes(action)) {
      const id = button.closest(".shopping-item")?.dataset.id;
      try {
        if (action === "toggle-shopping") {
          await runMutation(() => supabase.from("lista_spesa").update({ acquistato: button.checked }).eq("id", id).eq("famiglia_id", familyId));
        } else {
          await runMutation(() => supabase.from("lista_spesa").delete().eq("id", id).eq("famiglia_id", familyId), "Voce eliminata");
        }
      } catch (error) {
        console.error(error);
        showToast("Modifica non salvata. Riprova.");
        await loadCloudData({ silent: true }).catch(() => {});
      }
    }
  });

  $("#loginForm").addEventListener("submit", signIn);
  $("#forgotPasswordButton").addEventListener("click", sendPasswordReset);
  $("#noFamilyLogoutButton").addEventListener("click", signOut);
  $("#logoutButton").addEventListener("click", signOut);
  $("#refreshButton").addEventListener("click", () => loadCloudData().then(() => showToast("Dati aggiornati")).catch(() => showToast("Aggiornamento non riuscito")));
  $("#productForm").addEventListener("submit", saveProductFromForm);
  $("#shoppingForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const input = $("#shoppingInput");
    const value = input.value;
    input.value = "";
    await addShoppingItem(value);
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
  $("#exportLegacyButton").addEventListener("click", exportLegacyBackup);
  $("#importLegacyButton").addEventListener("click", importLegacyData);
  $("#importInput").addEventListener("change", (event) => { if (event.target.files[0]) importBackup(event.target.files[0]); });
  $("#resetButton").addEventListener("click", async () => {
    const confirmed = await askConfirm("Azzerare i dati condivisi?", `Tutti i prodotti e la lista della spesa di ${familyName} saranno eliminati per ogni dispositivo.`, "Azzera tutto");
    if (!confirmed) return;
    try {
      await runMutation(async () => {
        const productDelete = await supabase.from("prodotti").delete().eq("famiglia_id", familyId);
        if (productDelete.error) return productDelete;
        return supabase.from("lista_spesa").delete().eq("famiglia_id", familyId);
      }, "Dati condivisi eliminati");
    } catch (error) {
      console.error(error);
      showToast("Eliminazione non riuscita. Riprova.");
    }
  });
  window.addEventListener("online", () => loadCloudData().catch(() => {}));
  window.addEventListener("offline", () => setSyncStatus("offline", "Offline"));
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && familyId && navigator.onLine) loadCloudData({ silent: true }).catch(() => {});
  });
}

async function init() {
  $("#todayLabel").textContent = new Intl.DateTimeFormat("it-IT", { weekday: "long", day: "numeric", month: "long" }).format(new Date());
  bindEvents();
  renderAll();

  if ("serviceWorker" in navigator && (location.protocol === "https:" || location.hostname === "localhost")) {
    navigator.serviceWorker.register("./service-worker.js").catch((error) => console.warn("Service worker non registrato", error));
  }

  if (!isConfigured()) {
    $("#loginForm").hidden = true;
    $("#configHelp").hidden = false;
    showAuthMessage("Configura supabase-config.js prima di usare l’app.", true);
    return;
  }

  supabase = createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
    auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true }
  });
  supabase.auth.onAuthStateChange((_event, nextSession) => {
    setTimeout(() => handleSession(nextSession), 0);
  });
  const { data, error } = await supabase.auth.getSession();
  if (error) showAuthMessage("Sessione non disponibile. Ricarica la pagina.", true);
  await handleSession(data?.session || null);
}

init();
