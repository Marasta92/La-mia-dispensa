import assert from "node:assert/strict";
import { daysUntil, findStock, formatQuantity, namesMatch, normalizeText, parseVoiceCommand } from "./utils.js";

assert.equal(normalizeText("  Caffè d'Orzo! "), "caffe d orzo");
assert.equal(namesMatch("pomodori", "Pomodoro pelato"), true);
assert.equal(namesMatch("pane", "latte"), false);
assert.equal(findStock("pane", [{ name: "Pane integrale", quantity: 2 }]).length, 1);
assert.equal(findStock("pane", [{ name: "Pane", quantity: 0 }]).length, 0);
assert.deepEqual(parseVoiceCommand("Inserisci pane nella lista della spesa"), { type: "shopping", name: "pane" });
assert.deepEqual(parseVoiceCommand("Metti piselli nel freezer"), { type: "inventory", name: "piselli", location: "freezer" });
assert.deepEqual(parseVoiceCommand("Cosa c'è in dispensa"), { type: "read", location: "pantry" });
assert.equal(formatQuantity(1.5, "kg"), "1,5 kg");
assert.equal(daysUntil("2026-12-12", new Date("2026-12-11T10:00:00")), 1);
console.log("✓ 10 test superati");
