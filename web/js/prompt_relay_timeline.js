const { app } = window.comfyAPI.app;

const PALETTE = [
  "#4f8edc", "#e07b3a", "#5cb85c", "#d9534f", "#9b6cd6",
  "#a07060", "#e377c2", "#7f7f7f", "#c4c447", "#3fbac4",
];

const RULER_HEIGHT = 22;
const BLOCK_HEIGHT = 64;
const CANVAS_HEIGHT = RULER_HEIGHT + BLOCK_HEIGHT;
const HANDLE_HIT_PX = 6;
const REORDER_THRESHOLD_PX = 6;
const MIN_SEGMENT_SECONDS = 1;
const MAX_SEGMENT_SECONDS = 15;

function clamp(v, min, max) { return Math.max(min, Math.min(max, v)); }

function pickColor(existingColors) {
  for (const c of PALETTE) if (!existingColors.has(c)) return c;
  const idx = existingColors.size;
  const hue = (idx * 137.508) % 360;
  return `hsl(${hue.toFixed(0)}, 55%, 55%)`;
}

function parseJsonToTimeline(jsonStr) {
  if (!jsonStr) {
    return [{ seconds: 5, prompt: "", color: PALETTE[0] }, { seconds: 5, prompt: "", color: PALETTE[1] }];
  }
  try {
    const arr = JSON.parse(jsonStr);
    if (Array.isArray(arr) && arr.length > 0) {
      return arr.map((s, i) => ({
        seconds: Math.max(MIN_SEGMENT_SECONDS, parseInt(s.seconds, 10) || MIN_SEGMENT_SECONDS),
        prompt: typeof s.prompt === "string" ? s.prompt : "",
        color: s.color || PALETTE[i % PALETTE.length],
      }));
    }
  } catch (_) {}
  return [{ seconds: 5, prompt: "", color: PALETTE[0] }, { seconds: 5, prompt: "", color: PALETTE[1] }];
}

function timelineToJson(segments) {
  return JSON.stringify(segments.map(s => ({ seconds: s.seconds, prompt: s.prompt, color: s.color })));
}

class TimelineEditor {
  constructor(node, container) {
    this.node = node;
    this.container = container;
    this.totalSecondsWidget = node.widgets.find(w => w.name === "total_seconds");
    this.jsonWidget = node.widgets.find(w => w.name === "json_input");

    this.segments = parseJsonToTimeline(this.jsonWidget?.value);
    this.selectedIndex = 0;
    this.hoverIndex = -1;
    this.hoverHandle = -1;
    this.dragHandle = -1;
    this.dragStart = null;
    this.reorder = null;
    this._settling = false;
    this._inputBaseline = null;
    this._textCommitTimer = null;
    this._displayedX = new Map();
    this._targetX = new Map();
    this._animRaf = null;

    this.buildDOM();
    this.bindEvents();
    this.updateUIFromSelection();
    this.render();
  }

  getTotalSeconds() {
    return this.totalSecondsWidget?.value || this.segments.reduce((a, s) => a + s.seconds, 0);
  }

  buildDOM() {
    this.container.innerHTML = "";
    this.container.style.cssText = `
      display: flex; flex-direction: column; gap: 6px;
      padding: 6px 8px; box-sizing: border-box;
      font-family: sans-serif; font-size: 11px; color: #ddd;
      width: 100%; height: 100%;
    `;

    this.canvas = document.createElement("canvas");
    this.canvas.style.cssText = `
      width: 100%; height: ${CANVAS_HEIGHT}px;
      display: block; background: #1a1a1a; border-radius: 4px;
      cursor: default;
    `;
    this.container.appendChild(this.canvas);
    this.ctx = this.canvas.getContext("2d");

    this.textarea = document.createElement("textarea");
    this.textarea.placeholder = "Click a segment above to edit its prompt...";
    this.textarea.style.cssText = `
      width: 100%; min-height: 60px; flex: 1 1 auto;
      box-sizing: border-box; resize: none;
      background: #2a2a2a; color: #eee; border: 1px solid #444;
      border-radius: 4px; padding: 6px; font-family: inherit; font-size: 12px;
    `;
    this.container.appendChild(this.textarea);

    const row = document.createElement("div");
    row.style.cssText = "display: flex; gap: 6px; align-items: center;";

    const lengthLabel = document.createElement("label");
    lengthLabel.style.cssText = "display: flex; align-items: center; gap: 4px;";
    lengthLabel.textContent = "Seconds:";
    this.lengthInput = document.createElement("input");
    this.lengthInput.type = "number";
    this.lengthInput.step = "1";
    this.lengthInput.min = MIN_SEGMENT_SECONDS;
    this.lengthInput.max = MAX_SEGMENT_SECONDS;
    this.lengthInput.style.cssText = `
      width: 70px; background: #2a2a2a; color: #eee;
      border: 1px solid #444; border-radius: 3px; padding: 2px 4px;
    `;
    lengthLabel.appendChild(this.lengthInput);
    row.appendChild(lengthLabel);

    this.totalLabel = document.createElement("span");
    this.totalLabel.style.cssText = "color: #888; margin-left: 4px;";
    row.appendChild(this.totalLabel);

    const spacer = document.createElement("div");
    spacer.style.flex = "1";
    row.appendChild(spacer);

    this.addBtn = this.makeButton("Add");
    this.equalizeBtn = this.makeButton("Equalize");
    this.deleteBtn = this.makeButton("Delete");
    row.appendChild(this.addBtn);
    row.appendChild(this.equalizeBtn);
    row.appendChild(this.deleteBtn);

    // Bind button events after DOM is appended
    setTimeout(() => {
      this.addBtn?.addEventListener("click", () => { console.log("[PromptRelay] Add clicked"); this.addSegment(); });
      this.equalizeBtn?.addEventListener("click", () => { console.log("[PromptRelay] Equalize clicked"); this.equalize(); });
      this.deleteBtn?.addEventListener("click", () => { console.log("[PromptRelay] Delete clicked"); this.deleteSelected(); });
    }, 100);

    this.container.appendChild(row);
  }

  makeButton(label, tooltip) {
    const b = document.createElement("button");
    b.textContent = label;
    if (tooltip) b.title = tooltip;
    b.style.cssText = `
      background: #3a3a3a; color: #eee; border: 1px solid #555;
      border-radius: 3px; padding: 3px 10px; cursor: pointer; font-size: 11px;
    `;
    b.addEventListener("mouseenter", () => b.style.background = "#4a4a4a");
    b.addEventListener("mouseleave", () => b.style.background = "#3a3a3a");
    return b;
  }

  bindEvents() {
    this.canvas.addEventListener("pointerdown", e => { e.stopPropagation(); this.onPointerDown(e); });
    this.canvas.addEventListener("pointermove", e => { e.stopPropagation(); this.onPointerMove(e); });
    this.canvas.addEventListener("pointerup", e => { e.stopPropagation(); this.onPointerUp(e); });
    this.canvas.addEventListener("contextmenu", e => { e.preventDefault(); e.stopPropagation(); });
    this.canvas.addEventListener("wheel", e => e.stopPropagation(), { passive: true });
    this.canvas.addEventListener("pointerleave", () => {
      if (this.dragHandle < 0) {
        this.hoverIndex = -1;
        this.hoverHandle = -1;
        this.canvas.style.cursor = "default";
        this.render();
      }
    });
    this.textarea.addEventListener("wheel", e => e.stopPropagation(), { passive: true });
    this.textarea.addEventListener("pointerdown", e => e.stopPropagation());
    this.lengthInput.addEventListener("pointerdown", e => e.stopPropagation());
    this.lengthInput.addEventListener("wheel", e => e.stopPropagation(), { passive: true });

    this.textarea.addEventListener("input", () => {
      const seg = this.segments[this.selectedIndex];
      if (!seg) return;
      seg.prompt = this.textarea.value;
      this.commit();
      this.render();
      if (this._textCommitTimer) clearTimeout(this._textCommitTimer);
      this._textCommitTimer = setTimeout(() => { this._textCommitTimer = null; this.commit(); }, 120);
    });
    this.textarea.addEventListener("blur", () => {
      if (this._textCommitTimer) { clearTimeout(this._textCommitTimer); this._textCommitTimer = null; this.commit(); }
    });
    this.lengthInput.addEventListener("focus", () => { this._inputBaseline = null; });
    this.lengthInput.addEventListener("blur", () => { this._inputBaseline = null; });
    this.lengthInput.addEventListener("input", () => {
      const seg = this.segments[this.selectedIndex];
      if (!seg) return;
      const raw = parseFloat(this.lengthInput.value);
      if (!Number.isFinite(raw)) return;
      const seconds = Math.max(MIN_SEGMENT_SECONDS, Math.min(MAX_SEGMENT_SECONDS, raw));
      if (!this._inputBaseline) this._inputBaseline = this.segments.map(s => s.seconds);
      this._setLengthShifting(this.selectedIndex, seconds, this._inputBaseline);
      this.commit();
      this.render();
      this.updateTotalLabel();
    });

    this.resizeObserver = new ResizeObserver(() => this.resizeCanvas());
    this.resizeObserver.observe(this.container);
    this.resizeCanvas();
  }

  resizeCanvas() {
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(50, Math.floor(this.canvas.offsetWidth));
    this.canvas.width = w * dpr;
    this.canvas.height = CANVAS_HEIGHT * dpr;
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this._cssWidth = w;
    this.render();
  }

  pxPerSecond() {
    const total = this.getTotalSeconds();
    return total > 0 ? this._cssWidth / total : 1;
  }

  segmentRects(order) {
    const ord = order ?? this._getEffectiveOrder();
    const pps = this.pxPerSecond();
    const rects = [];
    let cursor = 0;
    for (let visualPos = 0; visualPos < ord.length; visualPos++) {
      const idx = ord[visualPos];
      const len = this.segments[idx].seconds;
      rects.push({ index: idx, visualPos, x: cursor * pps, w: len * pps, secStart: cursor, secEnd: cursor + len });
      cursor += len;
    }
    return rects;
  }

  _getEffectiveOrder() {
    const n = this.segments.length;
    const natural = Array.from({ length: n }, (_, i) => i);
    if (!this.reorder?.active || this.reorder.targetIdx === this.reorder.sourceIdx) return natural;
    const order = natural.filter(i => i !== this.reorder.sourceIdx);
    order.splice(this.reorder.targetIdx, 0, this.reorder.sourceIdx);
    return order;
  }

  _computeReorderTarget() {
    const pps = this.pxPerSecond();
    const sourceIdx = this.reorder.sourceIdx;
    const sourceLen = this.segments[sourceIdx].seconds;
    const blockCenterSec = (this.reorder.cursorX - this.reorder.dragOffsetPx) / pps + sourceLen / 2;

    const others = [];
    for (let i = 0; i < this.segments.length; i++) {
      if (i !== sourceIdx) others.push(this.segments[i].seconds);
    }

    let bestTarget = 0;
    let bestDist = Infinity;
    let cum = 0;
    for (let target = 0; target <= others.length; target++) {
      const sourceCenter = cum + sourceLen / 2;
      const dist = Math.abs(blockCenterSec - sourceCenter);
      if (dist < bestDist) { bestDist = dist; bestTarget = target; }
      if (target < others.length) cum += others[target];
    }
    return bestTarget;
  }

  hitBoundary(mx) {
    const rects = this.segmentRects();
    for (let i = 0; i < rects.length; i++) {
      const right = rects[i].x + rects[i].w;
      if (Math.abs(mx - right) <= HANDLE_HIT_PX) return i;
    }
    return -1;
  }

  hitBlock(mx, my) {
    if (my < RULER_HEIGHT) return -1;
    const rects = this.segmentRects();
    for (const r of rects) {
      if (mx >= r.x && mx < r.x + r.w) return r.index;
    }
    return -1;
  }

  onPointerDown(e) {
    const { x, y } = this.localPos(e);
    this._settling = false;
    const handle = this.hitBoundary(x);
    if (handle >= 0) {
      this.dragHandle = handle;
      this.dragStart = { x, initialSeconds: this.segments.map(s => s.seconds) };
      this.canvas.setPointerCapture(e.pointerId);
      return;
    }
    const block = this.hitBlock(x, y);
    if (block >= 0) {
      this.selectedIndex = block;
      this.updateUIFromSelection();
      this.render();
      const sourceX = this._displayedX.get(block) ?? 0;
      this.reorder = {
        sourceIdx: block, targetIdx: block,
        startX: x, startY: y, cursorX: x,
        dragOffsetPx: x - sourceX, active: false,
      };
      try { this.canvas.setPointerCapture(e.pointerId); } catch (_) {}
    }
  }

  onPointerMove(e) {
    const { x, y } = this.localPos(e);
    if (this.dragHandle >= 0) {
      const pps = this.pxPerSecond();
      const dxSec = (x - this.dragStart.x) / pps;
      const handle = this.dragHandle;
      const initial = this.dragStart.initialSeconds;
      this._setLengthShifting(handle, initial[handle] + dxSec, initial);
      this.commit();
      if (this.segments[this.selectedIndex]) this.lengthInput.value = this.segments[this.selectedIndex].seconds.toFixed(2);
      this.updateTotalLabel();
      this.render();
      return;
    }

    if (this.reorder) {
      const dx = x - this.reorder.startX;
      const dy = y - this.reorder.startY;
      if (!this.reorder.active && Math.hypot(dx, dy) > REORDER_THRESHOLD_PX) {
        this.reorder.active = true;
        this.canvas.style.cursor = "grabbing";
      }
      if (this.reorder.active) {
        this.reorder.cursorX = x;
        this.reorder.targetIdx = this._computeReorderTarget();
        this.render();
        return;
      }
    }

    const handle = this.hitBoundary(x);
    const block = handle >= 0 ? -1 : this.hitBlock(x, y);
    if (handle !== this.hoverHandle || block !== this.hoverIndex) {
      this.hoverHandle = handle;
      this.hoverIndex = block;
      this.canvas.style.cursor = handle >= 0 ? "ew-resize" : (block >= 0 ? "pointer" : "default");
      this.render();
    }
  }

  onPointerUp(e) {
    if (this.dragHandle >= 0) {
      try { this.canvas.releasePointerCapture(e.pointerId); } catch (_) {}
      this.dragHandle = -1;
      this.dragStart = null;
    }
    if (this.reorder) {
      try { this.canvas.releasePointerCapture(e.pointerId); } catch (_) {}
      if (this.reorder.active) {
        this.canvas.style.cursor = "default";
        const { sourceIdx, targetIdx } = this.reorder;
        if (sourceIdx !== targetIdx) {
          const effective = this._getEffectiveOrder();
          const oldDisplayed = new Map(this._displayedX);
          const seg = this.segments.splice(sourceIdx, 1)[0];
          this.segments.splice(targetIdx, 0, seg);
          this._displayedX = new Map();
          for (let newIdx = 0; newIdx < effective.length; newIdx++) {
            const oldIdx = effective[newIdx];
            if (oldDisplayed.has(oldIdx)) this._displayedX.set(newIdx, oldDisplayed.get(oldIdx));
          }
          this.selectedIndex = targetIdx;
          this.commit();
          this.updateUIFromSelection();
          this._settling = true;
        }
      }
      this.reorder = null;
      this.render();
    }
  }

  localPos(e) {
    const rect = this.canvas.getBoundingClientRect();
    const sx = (rect.width / this.canvas.offsetWidth) || 1;
    const sy = (rect.height / this.canvas.offsetHeight) || 1;
    return { x: (e.clientX - rect.left) / sx, y: (e.clientY - rect.top) / sy };
  }

  addSegment() {
    const newSeg = { seconds: 1, prompt: "", color: pickColor(new Set(this.segments.map(s => s.color))) };
    this.segments.push(newSeg);
    this.selectedIndex = this.segments.length - 1;
    this.commit();
    this.updateUIFromSelection();
    this.updateTotalLabel();
    this.render();
  }

  _setLengthShifting(idx, newSec, baseline) {
    for (let i = 0; i < this.segments.length; i++) this.segments[i].seconds = baseline[i];
    this.segments[idx].seconds = Math.max(MIN_SEGMENT_SECONDS, Math.min(MAX_SEGMENT_SECONDS, newSec));
  }

  deleteSelected() {
    if (this.segments.length <= 1) return;
    this.segments.splice(this.selectedIndex, 1);
    this.selectedIndex = clamp(this.selectedIndex, 0, this.segments.length - 1);
    // Scale remaining to fit total
    const total = this.getTotalSeconds();
    const sum = this.segments.reduce((a, s) => a + s.seconds, 0);
    if (sum > 0) {
      const scale = total / sum;
      for (let i = 0; i < this.segments.length; i++) {
        this.segments[i].seconds = Math.max(MIN_SEGMENT_SECONDS, parseFloat((this.segments[i].seconds * scale).toFixed(2)));
      }
    }
    this.commit();
    this.updateUIFromSelection();
    this.updateTotalLabel();
    this.render();
  }

  equalize() {
    const total = this.getTotalSeconds();
    const n = this.segments.length;
    if (n === 0) return;
    const base = Math.floor(total / n);
    for (let i = 0; i < n; i++) {
      this.segments[i].seconds = base;
    }
    // Adjust first segment to absorb rounding error
    const sum = this.segments.reduce((a, s) => a + s.seconds, 0);
    this.segments[0].seconds += total - sum;
    this.commit();
    this.updateUIFromSelection();
    this.updateTotalLabel();
    this.render();
  }

  commit() {
    this.syncWidgetFromTimeline();
    this.node.graph?.setDirtyCanvas?.(true, true);
  }

  syncWidgetFromTimeline() {
    if (this.jsonWidget) this.jsonWidget.value = timelineToJson(this.segments);
  }

  updateUIFromSelection() {
    const seg = this.segments[this.selectedIndex];
    if (!seg) {
      this.textarea.value = "";
      this.lengthInput.value = "";
    } else {
      if (this.textarea.value !== seg.prompt) this.textarea.value = seg.prompt;
      this.lengthInput.value = seg.seconds;
    }
    this._inputBaseline = null;
    this.updateTotalLabel();
  }

  updateTotalLabel() {
    const total = this.getTotalSeconds();
    this.totalLabel.textContent = `Total: ${Math.round(total)}s`;
  }

  render() {
    const rects = this.segmentRects();
    this._targetX = new Map();
    for (const r of rects) this._targetX.set(r.index, r.x);

    if (this.reorder?.active) {
      const sourceIdx = this.reorder.sourceIdx;
      const sourcePos = this.reorder.cursorX - this.reorder.dragOffsetPx;
      this._targetX.set(sourceIdx, sourcePos);
      this._displayedX.set(sourceIdx, sourcePos);
      this._kickAnim();
    } else if (this._settling) {
      this._kickAnim();
    } else {
      for (const [idx, target] of this._targetX) this._displayedX.set(idx, target);
      this._draw();
    }
  }

  _kickAnim() {
    if (this._animRaf) return;
    this._animRaf = requestAnimationFrame(() => this._tick());
  }

  _tick() {
    this._animRaf = null;
    let needsMore = false;
    const speed = 0.15;
    for (const [idx, target] of this._targetX) {
      const cur = this._displayedX.get(idx);
      if (cur === undefined) { this._displayedX.set(idx, target); continue; }
      const diff = target - cur;
      if (Math.abs(diff) < 0.3) {
        this._displayedX.set(idx, target);
      } else {
        this._displayedX.set(idx, cur + diff * speed);
        needsMore = true;
      }
    }
    this._draw();
    if (needsMore) {
      this._animRaf = requestAnimationFrame(() => this._tick());
    } else if (!this.reorder?.active) {
      this._settling = false;
    }
  }

  _draw() {
    const ctx = this.ctx;
    const w = this._cssWidth;
    ctx.clearRect(0, 0, w, CANVAS_HEIGHT);
    this.drawRuler(ctx, w);
    this.drawSegments(ctx, w);
  }

  drawRuler(ctx, w) {
    const total = this.getTotalSeconds();
    ctx.fillStyle = "#222";
    ctx.fillRect(0, 0, w, RULER_HEIGHT);

    const pps = this.pxPerSecond();
    const targetSpacing = 60;
    const step = Math.max(0.5, Math.round(targetSpacing / pps * 10) / 10);

    ctx.strokeStyle = "#444";
    ctx.fillStyle = "#aaa";
    ctx.font = "10px sans-serif";
    ctx.textBaseline = "top";
    ctx.lineWidth = 1;

    for (let s = 0; s <= total; s += step) {
      const x = Math.floor(s * pps) + 0.5;
      ctx.beginPath();
      ctx.moveTo(x, RULER_HEIGHT - 6);
      ctx.lineTo(x, RULER_HEIGHT);
      ctx.stroke();
      ctx.fillText(`${Math.round(s)}s`, x + 2, 2);
    }
  }

  drawSegments(ctx, w) {
    const rects = this.segmentRects();
    const blockY = RULER_HEIGHT + 2;
    const blockH = BLOCK_HEIGHT - 4;

    ctx.fillStyle = "#101010";
    ctx.fillRect(0, blockY, w, blockH);

    const dragIdx = this.reorder?.active ? this.reorder.sourceIdx : -1;
    const rendered = [...rects].sort((a, b) => (a.index === dragIdx ? 1 : 0) - (b.index === dragIdx ? 1 : 0));

    for (const r of rendered) {
      const seg = this.segments[r.index];
      const color = seg.color || PALETTE[r.index % PALETTE.length];
      const isSelected = r.index === this.selectedIndex;
      const isHover = r.index === this.hoverIndex;
      const isDragging = r.index === dragIdx;

      const drawX = Math.floor(this._displayedX.get(r.index) ?? r.x);
      const drawW = Math.max(2, Math.floor(r.w));

      ctx.fillStyle = color;
      ctx.globalAlpha = isDragging ? 0.9 : (isSelected ? 1.0 : (isHover ? 0.9 : 0.75));
      ctx.fillRect(drawX, blockY, drawW, blockH);
      ctx.globalAlpha = 1.0;

      ctx.strokeStyle = isDragging ? "#ffd54f" : (isSelected ? "#fff" : "rgba(0,0,0,0.4)");
      ctx.lineWidth = isDragging || isSelected ? 2 : 1;
      ctx.strokeRect(drawX + 0.5, blockY + 0.5, drawW - 1, blockH - 1);

      ctx.fillStyle = "#fff";
      ctx.font = "11px sans-serif";
      ctx.textBaseline = "top";
      const label = seg.prompt || `(segment ${r.index + 1})`;
      const [line1, line2] = this.wrapTwoLines(ctx, label, drawW - 8);
      ctx.fillText(line1, drawX + 4, blockY + 4);
      if (line2) ctx.fillText(line2, drawX + 4, blockY + 18);

      ctx.fillStyle = "rgba(255,255,255,0.75)";
      ctx.font = "10px monospace";
      const range = `${Math.round(seg.seconds)}s`;
      const rangeTrunc = this.truncateText(ctx, range, drawW - 8);
      ctx.fillText(rangeTrunc, drawX + 4, blockY + blockH - 14);
    }

    if (!this.reorder?.active) {
      for (let i = 0; i < rects.length; i++) {
        const r = rects[i];
        const drawX = this._displayedX.get(r.index) ?? r.x;
        const right = Math.floor(drawX + r.w);
        const isHover = i === this.hoverHandle || i === this.dragHandle;
        ctx.fillStyle = isHover ? "#fff" : "rgba(255,255,255,0.4)";
        ctx.fillRect(right - 1, blockY + 4, 2, blockH - 8);
      }
    }
  }

  truncateText(ctx, text, maxWidth) {
    if (ctx.measureText(text).width <= maxWidth) return text;
    let lo = 0, hi = text.length;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (ctx.measureText(text.slice(0, mid) + "...").width <= maxWidth) lo = mid;
      else hi = mid - 1;
    }
    return lo > 0 ? text.slice(0, lo) + "..." : "";
  }

  wrapTwoLines(ctx, text, maxWidth) {
    if (ctx.measureText(text).width <= maxWidth) return [text, ""];
    const tokens = text.split(/(\s+)/);
    let line1 = "";
    let consumed = 0;
    for (let i = 0; i < tokens.length; i++) {
      const candidate = line1 + tokens[i];
      if (ctx.measureText(candidate).width > maxWidth) break;
      line1 = candidate;
      consumed = i + 1;
    }
    if (!line1.trim()) return [this.truncateText(ctx, text, maxWidth), ""];
    let line2 = tokens.slice(consumed).join("").trim();
    if (!line2) return [line1.trimEnd(), ""];
    if (ctx.measureText(line2).width > maxWidth) line2 = this.truncateText(ctx, line2, maxWidth);
    return [line1.trimEnd(), line2];
  }

  destroy() {
    this.resizeObserver?.disconnect();
    if (this._animRaf) cancelAnimationFrame(this._animRaf);
    if (this._textCommitTimer) { clearTimeout(this._textCommitTimer); this.commit(); }
  }
}

app.registerExtension({
  name: "PromptRelay.Timeline",

  async beforeRegisterNodeDef(nodeType, nodeData) {
    if (nodeData?.name !== "PromptRelayEncodeTimeline") return;
    console.log("[PromptRelay] Registering PromptRelayEncodeTimeline");

    const onNodeCreated = nodeType.prototype.onNodeCreated;
    nodeType.prototype.onNodeCreated = function () {
      const r = onNodeCreated?.apply(this, arguments);

      const jsonInputWidget = this.widgets?.find(w => w.name === "json_input");
      if (jsonInputWidget) {
        jsonInputWidget.type = "hidden";
        jsonInputWidget.hidden = true;
        jsonInputWidget.computeSize = () => [0, -4];
      }

      const container = document.createElement("div");
      this._timelineWidget = this.addDOMWidget("prompt_relay_timeline", "PromptRelayTimeline", container, {
        serialize: false,
        hideOnZoom: false,
        getMinHeight: () => 220,
        getHeight: () => 220,
      });

      setTimeout(() => {
        try {
          this._timelineEditor = new TimelineEditor(this, container);
        } catch (err) {
          console.error("[PromptRelay] timeline editor init failed:", err);
        }
      }, 0);

      const onRemoved = this.onRemoved;
      this.onRemoved = function () {
        this._timelineEditor?.destroy();
        return onRemoved?.apply(this, arguments);
      };

      const onConfigure = this.onConfigure;
      this.onConfigure = function (info) {
        const out = onConfigure?.apply(this, arguments);
        setTimeout(() => {
          if (this._timelineEditor) {
            this._timelineEditor.segments = parseJsonToTimeline(this._timelineEditor.jsonWidget?.value);
            this._timelineEditor.selectedIndex = clamp(0, this._timelineEditor.selectedIndex, this._timelineEditor.segments.length - 1);
            this._timelineEditor.updateUIFromSelection();
            this._timelineEditor.render();
          }
        }, 10);
        return out;
      };

      return r;
    };
  },
});