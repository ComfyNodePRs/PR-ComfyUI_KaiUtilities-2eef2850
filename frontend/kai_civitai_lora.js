import { app } from "../../scripts/app.js";
import { ComfyWidgets } from "../../scripts/widgets.js";

const EXTENSION_NAME = "ComfyUI.KaiCivitaiLoRA";
const API_BASE = "/kai/civitai";

// UI constants
const PREVIEW_HEIGHT = 200;
const ARROW_WIDTH = 30;

// LRU image cache with max 50 entries
const MAX_IMAGE_CACHE = 50;
const _imageCacheKeys = [];
const _imageCache = {};

app.registerExtension({
    name: EXTENSION_NAME,

    async beforeRegisterNodeDef(nodeType, nodeData, app) {
        if (nodeData.name !== "KaiCivitaiLoRALoader") return;

        const onNodeCreated = nodeType.prototype.onNodeCreated;
        nodeType.prototype.onNodeCreated = function() {
            onNodeCreated?.apply(this, arguments);
            addCivitaiWidgets(this);
        };

        const onDrawForeground = nodeType.prototype.onDrawForeground;
        nodeType.prototype.onDrawForeground = function(ctx) {
            onDrawForeground?.apply(this, arguments);
            drawImagePreview(this, ctx);
        };

        // Handle clicks on the node for pagination and NSFW toggle
        const onMouseDown = nodeType.prototype.onMouseDown;
        nodeType.prototype.onMouseDown = function(e, pos, canvas) {
            const handled = handleNodeClick(this, e, pos);
            if (handled) return handled;
            return onMouseDown?.apply(this, arguments);
        };

        // Serialize/deserialize civitai state
        const onSerialize = nodeType.prototype.onSerialize;
        nodeType.prototype.onSerialize = function(o) {
            onSerialize?.apply(this, arguments);
            o.civitai_cache = this.civitai_cache;
            o.civitai_image_index = this.civitai_image_index;
        };

        const onConfigure = nodeType.prototype.onConfigure;
        nodeType.prototype.onConfigure = function(o) {
            onConfigure?.apply(this, arguments);
            this.civitai_cache = o.civitai_cache || null;
            this.civitai_image_index = o.civitai_image_index || 0;
            this.civitai_nsfw_unblurred = {};
            updateButtonLabel(this);
            updateUI(this);
        };

        const onRemoved = nodeType.prototype.onRemoved;
        nodeType.prototype.onRemoved = function() {
            if (this.civitai_abortController) {
                this.civitai_abortController.abort();
            }
            // Clear image cache entries for this node's hash
            if (this.civitai_cache?.hash) {
                const hash = this.civitai_cache.hash;
                for (let i = _imageCacheKeys.length - 1; i >= 0; i--) {
                    if (_imageCacheKeys[i].startsWith(hash + "_")) {
                        const key = _imageCacheKeys.splice(i, 1)[0];
                        delete _imageCache[key];
                    }
                }
            }
            return onRemoved?.apply(this, arguments);
        };
    },
});

function addCivitaiWidgets(node) {
    // State
    node.civitai_cache = null;
    node.civitai_image_index = 0;
    node.civitai_loading = false;
    node.civitai_nsfw_unblurred = {};

    // Button widget
    node.civitai_button = node.addWidget("button", "fetch", "Fetch Civitai Info", (w) => {
        const force = node.civitai_cache !== null;
        doFetch(node, force);
    });

    // Trigger words text widget (read-only display)
    // Use ComfyWidgets.STRING for proper multiline <textarea> rendering
    const triggerWidget = ComfyWidgets["STRING"](node, "triggers", ["STRING", { multiline: true }], app);
    node.civitai_triggers = triggerWidget.widget;
    node.civitai_triggers.inputEl.readOnly = true;
    node.civitai_triggers.inputEl.style.border = "none";
    node.civitai_triggers.inputEl.style.backgroundColor = "transparent";

    // Track last lora_name to detect changes and reset state
    const loraWidget = node.widgets.find(w => w.name === "lora_name");
    if (loraWidget) {
        const origCallback = loraWidget.callback;
        loraWidget.callback = function(value) {
            if (origCallback) origCallback.apply(this, arguments);
            if (node.civitai_lastLora !== value) {
                node.civitai_lastLora = value;
                node.civitai_cache = null;
                node.civitai_image_index = 0;
                node.civitai_nsfw_unblurred = {};
                if (node.civitai_triggers) node.civitai_triggers.value = "";
                updateButtonLabel(node);
                node.setDirtyCanvas(true, true);
            }
        };
    }

    // Adjust node size to accommodate preview area
    // Minimum: widgets (~30+30+70=130) + min preview (80) + margins (~40)
    node.size[1] = Math.max(node.size[1], 300);
}

async function doFetch(node, force = false) {
    if (node.civitai_loading) return;

    const loraWidget = node.widgets.find(w => w.name === "lora_name");
    if (!loraWidget || !loraWidget.value) {
        logMessage(node, "No LoRA selected");
        return;
    }

    // Abort any previous fetch
    if (node.civitai_abortController) {
        node.civitai_abortController.abort();
    }
    node.civitai_abortController = new AbortController();

    node.civitai_loading = true;
    updateButtonLabel(node, "Loading...");
    node.setDirtyCanvas(true, true);

    try {
        const resp = await fetch(`${API_BASE}/fetch`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ lora_name: loraWidget.value, force }),
            signal: node.civitai_abortController.signal,
        });

        if (!resp.ok) {
            const text = await resp.text();
            console.error(`[KaiCivitaiLoRA] HTTP ${resp.status}: ${text}`);
            logMessage(node, `Server error: ${resp.status}`);
            node.civitai_loading = false;
            updateButtonLabel(node);
            node.setDirtyCanvas(true, true);
            return;
        }

        const data = await resp.json();
        console.log("[KaiCivitaiLoRA DIAG] Fetch response:", JSON.stringify(data, null, 2));

        if (!data.success) {
            const msg = data.error || "Unknown error";
            if (resp.status === 404) {
                logMessage(node, "Not found on Civitai");
            } else if (resp.status === 429) {
                logMessage(node, "Rate limited, try again later");
            } else {
                logMessage(node, msg);
            }
            node.civitai_cache = data.data || null;
            updateUI(node);
            return;
        }

        node.civitai_cache = data.data;
        console.log("[KaiCivitaiLoRA DIAG] Set node.civitai_cache:", node.civitai_cache);
        node.civitai_image_index = 0;
        node.civitai_nsfw_unblurred = {};
        updateUI(node);
    } catch (e) {
        if (e.name === "AbortError") {
            logMessage(node, "Fetch cancelled");
        } else {
            logMessage(node, "Network unavailable");
        }
    } finally {
        node.civitai_loading = false;
        node.civitai_abortController = null;
        updateButtonLabel(node);
        node.setDirtyCanvas(true, true);
    }
}

function updateUI(node) {
    const cache = node.civitai_cache;
    console.log("[KaiCivitaiLoRA DIAG] updateUI called. cache=", cache);
    if (!cache) {
        console.log("[KaiCivitaiLoRA DIAG] cache is falsy, clearing triggers");
        node.civitai_triggers.value = "";
        updateButtonLabel(node);
        return;
    }

    const triggers = cache.triggerWords;
    console.log("[KaiCivitaiLoRA DIAG] cache.triggerWords raw=", triggers, "type=", typeof triggers, "isArray=", Array.isArray(triggers));
    const value = Array.isArray(triggers) ? triggers.join(", ") : "";
    console.log("[KaiCivitaiLoRA DIAG] Setting triggers value to:", JSON.stringify(value));
    node.civitai_triggers.value = value;
    console.log("[KaiCivitaiLoRA DIAG] After set, widget.value=", JSON.stringify(node.civitai_triggers.value));

    updateButtonLabel(node);
}

function updateButtonLabel(node, override) {
    if (override) {
        node.civitai_button.name = override;
        return;
    }
    const hasCache = node.civitai_cache !== null;
    node.civitai_button.name = hasCache ? "Refresh" : "Fetch Civitai Info";
}

function logMessage(node, message) {
    console.log(`[KaiCivitaiLoRA] ${message}`);
}

function getPreviewArea(node) {
    // Calculate preview area position relative to node top-left.
    // onDrawForeground draws in local node coordinates, so we must NOT
    // add node.pos (the canvas is already translated to the node origin).
    const margin = 10;
    const x = margin;
    const w = Math.max(0, node.size[0] - margin * 2);

    // Ensure preview area does not overlap with widgets.
    // Approximate widget area height: 5 widgets * ~30px + trigger textarea ~70px
    // plus LiteGraph spacing ~= 240px. We reserve 250px for the widget area.
    const minPreviewY = 250;
    const maxPreviewHeight = Math.max(0, node.size[1] - minPreviewY - margin);

    const minHeight = 80;
    const preferredHeight = node.size[1] * 0.40; // 40% of node height
    const h = Math.max(minHeight, Math.min(maxPreviewHeight, preferredHeight));

    const y = node.size[1] - h - margin;
    return { x, y, w, h };
}

function drawImagePreview(node, ctx) {
    const cache = node.civitai_cache;
    if (!cache) return;

    const images = cache.images || [];
    if (images.length === 0) return;

    const idx = node.civitai_image_index || 0;
    const imgInfo = images[idx % images.length];
    if (!imgInfo) return;

    const area = getPreviewArea(node);

    // Draw placeholder background
    ctx.fillStyle = "#222";
    ctx.fillRect(area.x, area.y, area.w, area.h);

    // Load and draw image
    const img = getOrLoadImage(node, imgInfo);
    if (img && img.complete && img.naturalWidth > 0) {
        const scale = Math.min(area.w / img.naturalWidth, area.h / img.naturalHeight);
        const drawW = img.naturalWidth * scale;
        const drawH = img.naturalHeight * scale;
        const drawX = area.x + (area.w - drawW) / 2;
        const drawY = area.y + (area.h - drawH) / 2;

        // Apply NSFW blur if needed
        const isNsfw = imgInfo.nsfw === true;
        const isUnblurred = node.civitai_nsfw_unblurred[idx];
        if (isNsfw && !isUnblurred) {
            ctx.filter = "blur(10px)";
        }
        ctx.drawImage(img, drawX, drawY, drawW, drawH);
        ctx.filter = "none";

        // NSFW badge
        if (isNsfw && !isUnblurred) {
            ctx.fillStyle = "rgba(255, 0, 0, 0.7)";
            ctx.fillRect(drawX + 5, drawY + 5, 50, 20);
            ctx.fillStyle = "#fff";
            ctx.font = "bold 12px sans-serif";
            ctx.textAlign = "center";
            ctx.textBaseline = "middle";
            ctx.fillText("NSFW", drawX + 30, drawY + 15);
        }
    }

    // Draw pagination indicator
    ctx.fillStyle = "rgba(0, 0, 0, 0.5)";
    ctx.fillRect(area.x + area.w / 2 - 30, area.y + area.h - 25, 60, 20);
    ctx.fillStyle = "#fff";
    ctx.font = "12px sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(`${idx + 1} / ${images.length}`, area.x + area.w / 2, area.y + area.h - 15);

    // Draw arrow zones
    if (images.length > 1) {
        ctx.fillStyle = "rgba(255, 255, 255, 0.1)";
        ctx.fillRect(area.x, area.y, ARROW_WIDTH, area.h);
        ctx.fillRect(area.x + area.w - ARROW_WIDTH, area.y, ARROW_WIDTH, area.h);

        ctx.fillStyle = "#fff";
        ctx.font = "16px sans-serif";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText("<", area.x + ARROW_WIDTH / 2, area.y + area.h / 2);
        ctx.fillText(">", area.x + area.w - ARROW_WIDTH / 2, area.y + area.h / 2);
    }
}

function handleNodeClick(node, e, pos) {
    const cache = node.civitai_cache;
    if (!cache) return false;

    const images = cache.images || [];
    if (images.length === 0) return false;

    const area = getPreviewArea(node);
    const [mx, my] = pos;

    // Check if click is inside preview area
    if (mx < area.x || mx > area.x + area.w || my < area.y || my > area.y + area.h) {
        return false;
    }

    const idx = node.civitai_image_index || 0;

    // Left arrow click
    if (images.length > 1 && mx < area.x + ARROW_WIDTH) {
        node.civitai_image_index = (idx - 1 + images.length) % images.length;
        node.setDirtyCanvas(true, true);
        return true;
    }

    // Right arrow click
    if (images.length > 1 && mx > area.x + area.w - ARROW_WIDTH) {
        node.civitai_image_index = (idx + 1) % images.length;
        node.setDirtyCanvas(true, true);
        return true;
    }

    // NSFW unblur toggle (click anywhere in the image area)
    const imgInfo = images[idx % images.length];
    if (imgInfo && imgInfo.nsfw === true) {
        node.civitai_nsfw_unblurred[idx] = !node.civitai_nsfw_unblurred[idx];
        node.setDirtyCanvas(true, true);
        return true;
    }

    return false;
}

function _setImageCache(key, img) {
    if (!(key in _imageCache)) {
        _imageCacheKeys.push(key);
        if (_imageCacheKeys.length > MAX_IMAGE_CACHE) {
            const oldest = _imageCacheKeys.shift();
            delete _imageCache[oldest];
        }
    }
    _imageCache[key] = img;
}

function getOrLoadImage(node, imgInfo) {
    const hash = node.civitai_cache?.hash;
    if (!hash) return null;

    // Find the index of this image in the cache
    const images = node.civitai_cache.images || [];
    const idx = images.findIndex(img => img.url === imgInfo.url);
    if (idx < 0) return null;

    const cacheKey = `${hash}_${idx}`;
    if (_imageCache[cacheKey]) return _imageCache[cacheKey];

    const img = new Image();
    img.onload = () => { app.canvas.setDirty(true, true); };
    img.src = `${API_BASE}/image/${hash}/${idx}`;
    _setImageCache(cacheKey, img);
    return img;
}
