export function normalizeText(value = "") {
  return value
    .toLocaleLowerCase("it-IT")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function namesMatch(a, b) {
  const left = normalizeText(a);
  const right = normalizeText(b);
  if (!left || !right) return false;
  if (left === right) return true;

  if (left.includes(right) || right.includes(left)) return true;
  const stem = (word) => word.length > 3 ? word.replace(/[aeio]$/i, "") : word;
  const lWords = left.split(" ");
  const rWords = right.split(" ");
  return lWords.some((l) => rWords.some((r) => l === r || (stem(l).length >= 3 && stem(l) === stem(r))));
}

export function findStock(query, inventory = []) {
  return inventory.filter((item) => namesMatch(query, item.name) && Number(item.quantity) > 0);
}

export function parseVoiceCommand(transcript = "") {
  const text = normalizeText(transcript);
  if (!text) return { type: "unknown" };

  const shoppingPatterns = [
    /^(?:inserisci|aggiungi|metti)\s+(.+?)\s+(?:nella|in)\s+lista(?:\s+della\s+spesa)?$/,
    /^(?:inserisci|aggiungi|metti)\s+(.+?)\s+alla\s+lista(?:\s+della\s+spesa)?$/,
    /^(?:compra|acquista)\s+(.+)$/
  ];
  for (const pattern of shoppingPatterns) {
    const match = text.match(pattern);
    if (match?.[1]) return { type: "shopping", name: match[1].trim() };
  }

  const inventoryMatch = text.match(/^(?:inserisci|aggiungi|metti)\s+(.+?)\s+(?:nella|in|nel)\s+(dispensa|freezer|congelatore)$/);
  if (inventoryMatch) {
    return {
      type: "inventory",
      name: inventoryMatch[1].trim(),
      location: inventoryMatch[2] === "dispensa" ? "pantry" : "freezer"
    };
  }

  const listMatch = text.match(/^(?:cosa|che cosa)\s+(?:c e|ce|ho)\s+(?:nella|in|nel)\s+(dispensa|freezer|congelatore)$/);
  if (listMatch) return { type: "read", location: listMatch[1] === "dispensa" ? "pantry" : "freezer" };

  return { type: "unknown", transcript: text };
}

export function formatQuantity(quantity, unit) {
  const numeric = Number(quantity);
  const formatted = Number.isInteger(numeric) ? String(numeric) : numeric.toLocaleString("it-IT", { maximumFractionDigits: 2 });
  const labels = { pz: "pz", conf: "conf.", g: "g", kg: "kg", ml: "ml", l: "l" };
  return `${formatted} ${labels[unit] || unit || "pz"}`;
}

export function daysUntil(dateString, now = new Date()) {
  if (!dateString) return null;
  const target = new Date(`${dateString}T12:00:00`);
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 12);
  return Math.ceil((target - today) / 86400000);
}
