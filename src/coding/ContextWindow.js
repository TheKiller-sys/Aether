// src/coding/ContextWindow.js
import { tuning } from '../config/tuning.js';

class ContextWindow {
  constructor() {
    this.entries = new Map();
    this._refreshLimits();
    this.metrics = { sets: 0, evictions: 0, currentChars: 0, peakChars: 0 };
  }
  _refreshLimits() {
    const chars = Number(tuning('coding.maxContextChars', 200000));
    const files = Number(tuning('coding.maxContextFiles', 40));
    this.maxChars = Number.isFinite(chars) && chars >= 20000 ? chars : 200000;
    this.maxFiles = Number.isFinite(files) && files >= 1 ? files : 40;
  }
  set(key, content, kind = 'note') {
    this._refreshLimits();
    if (!key || typeof content !== 'string') return false;
    const prev = this.entries.get(key);
    if (prev) this.metrics.currentChars -= prev.size;
    const entry = { key, content, kind, size: content.length, addedAt: prev?.addedAt || Date.now(), accessedAt: Date.now() };
    this.entries.set(key, entry);
    this.metrics.currentChars += entry.size;
    this.metrics.sets++;
    if (this.metrics.currentChars > this.metrics.peakChars) this.metrics.peakChars = this.metrics.currentChars;
    this._enforceLimits();
    return true;
  }
  get(key) {
    const e = this.entries.get(key);
    if (!e) return null;
    e.accessedAt = Date.now();
    return e.content;
  }
  has(key) { return this.entries.has(key); }
  remove(key) {
    const e = this.entries.get(key);
    if (!e) return false;
    this.metrics.currentChars -= e.size;
    this.entries.delete(key);
    return true;
  }
  snapshot(options = {}) {
    const maxEntries = Number.isFinite(options.maxEntries) ? Math.max(0, Math.floor(options.maxEntries)) : this.maxFiles;
    const maxChars = Number.isFinite(options.maxChars) ? Math.max(0, Math.floor(options.maxChars)) : this.maxChars;
    const sorted = [...this.entries.values()].sort((a, b) => b.accessedAt - a.accessedAt).slice(0, maxEntries);
    const parts = []; let budget = maxChars;
    for (const e of sorted) {
      const header = `── [${e.kind}] ${e.key} ──`;
      const full = header.length + e.content.length + 2;
      if (full <= budget) { parts.push(header, e.content, ''); budget -= full; }
      else if (budget > 200) {
        const avail = Math.max(0, budget - header.length - 30);
        parts.push(header, e.content.substring(0, avail) + '\n…[truncado]', '');
        budget = 0;
      }
      if (budget <= 0) break;
    }
    return parts.join('\n');
  }
  keys() { return [...this.entries.keys()]; }
  _enforceLimits() {
    if (this.entries.size <= this.maxFiles && this.metrics.currentChars <= this.maxChars) return;
    const victims = [...this.entries.values()].sort((a, b) => a.accessedAt - b.accessedAt);
    for (const victim of victims) {
      if (this.entries.size <= this.maxFiles && this.metrics.currentChars <= this.maxChars) break;
      this.metrics.currentChars -= victim.size;
      this.entries.delete(victim.key);
      this.metrics.evictions++;
    }
  }
  clear() { this.entries.clear(); this.metrics.currentChars = 0; }
  getState() { return { entries: this.entries.size, currentChars: this.metrics.currentChars, maxChars: this.maxChars, maxFiles: this.maxFiles, utilPct: Math.round(this.metrics.currentChars / this.maxChars * 100), keys: this.keys().slice(0, 100), metrics: { ...this.metrics } }; }
  update() { return this.getState(); }
  updateSlow() {}
  reset() { this.clear(); this.metrics = { sets: 0, evictions: 0, currentChars: 0, peakChars: 0 }; }
  exportData() { return this.getState(); }
  importData() { return true; }
  applyModulation() { return false; }
  handleSituation() {}
  emergencyProtocol() { this.clear(); }
}
export const contextWindow = new ContextWindow();
