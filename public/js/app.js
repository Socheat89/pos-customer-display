/**
 * app.js — POS Customer Display Client Logic
 * -------------------------------------------
 * State machine: IDLE ➜ PENDING ➜ SUCCESS ➜ IDLE
 *
 * - Polls /api/status every POLL_INTERVAL_MS (3 s) using recursive setTimeout.
 *   setTimeout fires AFTER each fetch completes, so the gap between requests is
 *   always exactly 3 s regardless of server response time.  The old setInterval
 *   approach combined with an isPolling guard caused 5 s / 7 s gaps whenever a
 *   fetch took longer than the interval.
 * - Renders KHQR QR code via qrcode.js
 * - Handles state transitions without UI glitches or memory leaks
 */

(function () {
  "use strict";

  // ── Polling Cadence Constants ───────────────────────────────
  // Customer Display sync interval (1000ms).
  // ABA PayWay check-transaction-2 cadence (strict 3000ms) is driven directly by the Node.js backend.
  const POLL_INTERVAL_MS         = 1000;
  const SUCCESS_RESET_MS         = 4000;

  // Read ?store= (and optional &register=) from URL — each display screen is strictly isolated.
  // Example: https://display.vvc.asia?store=pos_18
  // Example: https://display.vvc.asia?store=pos_18&register=reg_1
  const urlParams   = new URLSearchParams(window.location.search);
  const STORE_ID    = urlParams.get("store") || "";
  const REGISTER_ID = urlParams.get("register") || urlParams.get("register_id") || "";

  const STORE_QUERY = `store=${encodeURIComponent(STORE_ID)}${REGISTER_ID ? `&register=${encodeURIComponent(REGISTER_ID)}` : ""}`;
  // Customer display is strictly read-only — it only polls /api/status.
  const STATUS_ENDPOINT = `/api/status?${STORE_QUERY}`;


  // ── State ───────────────────────────────────────────────────
  let currentState          = "IDLE";  // 'IDLE' | 'PENDING' | 'SUCCESS' | 'EXPIRED'
  let pollTimer             = null;    // setTimeout handle for next scheduled poll
  let successTimer          = null;
  let isTransitioning       = false;
  let lastRenderedJson      = "";
  let lastRenderedItemsJson = "";
  let lastRenderedQr        = "";
  let lastHandledSuccessRef = "";

  // ── Polling State ──────────────────────────────────────────────
  let reqSeq                = 0;
  let latestHandledSeq      = 0;
  let isPollInFlight        = false;
  let activeAbortController = null;
  let isPollingActive       = false;
  let isPaymentModeActive   = false;
  let paymentCheckCount     = 0;

  // ── Inline Web Worker Ticker (Prevents Chrome background tab throttling) ──
  let workerTimer = null;
  try {
    const workerBlob = new Blob([`
      let t = null;
      self.onmessage = function(e) {
        if (e.data === 'start') {
          if (t) clearInterval(t);
          t = setInterval(function() { self.postMessage('tick'); }, 1000);
        } else if (e.data === 'stop') {
          if (t) clearInterval(t);
          t = null;
        }
      };
    `], { type: 'application/javascript' });
    workerTimer = new Worker(URL.createObjectURL(workerBlob));
    workerTimer.onmessage = function() {
      if (isPollingActive && !isPollInFlight) {
        poll();
      }
    };
  } catch (_) {
    workerTimer = null;
  }

  // ── DOM References ──────────────────────────────────────────
  const screens = {
    idle:    document.getElementById("screen-idle"),
    pending: document.getElementById("screen-pending"),
    success: document.getElementById("screen-success"),
    expired: document.getElementById("screen-expired"),
  };

  const els = {
    // Left panel
    orderRefChip:   document.getElementById("order-ref-chip"),
    itemsList:      document.getElementById("items-list"),
    totalAmount:    document.getElementById("total-amount"),
    totalCurrency:  document.getElementById("total-currency"),

    // Right panel (KHQR)
    qrContainer:    document.getElementById("qr-container"),
    amountValue:    document.getElementById("amount-value"),
    amountCurrency: document.getElementById("amount-currency-tag"),
    orderRefBadge:  document.getElementById("order-ref-badge-text"),

    // Success
    countdownText:  document.getElementById("countdown-text"),
  };

  // ── Helpers ─────────────────────────────────────────────────

  /**
   * Formats a numeric amount to locale string with 2 decimal places.
   * @param {number} amount
   * @returns {string}
   */
  function formatAmount(amount) {
    return Number(amount).toLocaleString("en-US", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
  }

  /**
   * Returns currency symbol for display.
   * @param {string} currency  e.g. 'USD', 'KHR', 'EUR'
   * @returns {string}  e.g. '$', '៛', '€'
   */
  function currencySymbol(currency) {
    const map = { USD: '$', KHR: '៛', EUR: '€', THB: '฿', SGD: 'S$', GBP: '£' };
    return map[(currency || 'USD').toUpperCase()] || '$';
  }

  /**
   * Shows one screen, hides others. Uses CSS opacity + pointer-events.
   * Guards against null elements (e.g. screen-expired missing from HTML)
   * so the app never crashes on init with a TypeError.
   * @param {'idle'|'pending'|'success'|'expired'} name
   */
  function showScreen(name) {
    Object.keys(screens).forEach((key) => {
      if (!screens[key]) return; // guard: element may not exist in HTML
      if (key === name) {
        screens[key].classList.remove("hidden");
      } else {
        screens[key].classList.add("hidden");
      }
    });
  }

  // ── EMVCo / KHQR Parser ─────────────────────────────────────

  /**
   * Parses EMVCo / KHQR TLV (Tag-Length-Value) string into a dictionary.
   * Format: ID(2 chars) + Length(2 chars) + Value(len chars)
   * @param {string|null} str
   * @returns {Record<string, string>}
   */
  function parseEMVCo(str) {
    const tags = {};
    if (!str || typeof str !== "string") return tags;
    let i = 0;
    while (i < str.length - 4) {
      const id = str.substring(i, i + 2);
      const len = parseInt(str.substring(i + 2, i + 4), 10);
      if (isNaN(len) || i + 4 + len > str.length) break;
      tags[id] = str.substring(i + 4, i + 4 + len);
      i += 4 + len;
    }
    return tags;
  }

  // ── QR Code Rendering ────────────────────────────────────────

  /**
   * Renders a KHQR QR code into #qr-container.
   * Clears any previous QR before rendering.
   * @param {string|null} qrString
   */
  function renderQRCode(qrString) {
    const container = els.qrContainer;
    const centerBadge = document.getElementById("qr-center-badge");

    // Clear previous contents
    container.innerHTML = "";

    if (!qrString) {
      if (centerBadge) centerBadge.style.display = "none";
      container.innerHTML = `
        <div class="qr-placeholder">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
            <rect x="3" y="3" width="7" height="7" rx="1"/>
            <rect x="14" y="3" width="7" height="7" rx="1"/>
            <rect x="3" y="14" width="7" height="7" rx="1"/>
            <path d="M14 14h2v2h-2zM18 14h2v2h-2zM14 18h2v2h-2zM18 18h2v2h-2z"/>
          </svg>
          <p>QR code will<br>appear here</p>
        </div>`;
      return;
    }

    // Direct Base64 Image support (e.g. ABA PayWay official qrImage)
    if (typeof qrString === "string" && (qrString.startsWith("data:image/") || qrString.startsWith("http://") || qrString.startsWith("https://"))) {
      if (centerBadge) centerBadge.style.display = "none";
      const img = document.createElement("img");
      img.src = qrString;
      img.alt = "ABA KHQR Payment Code";
      img.className = "pw-khqr-qr-image";
      img.style.width = "154px";
      img.style.height = "154px";
      img.onerror = () => {
        container.innerHTML = `<div class="qr-placeholder"><p>QR unavailable</p></div>`;
      };
      container.appendChild(img);
      return;
    }

    // Show center badge for dynamic QR
    if (centerBadge) centerBadge.style.display = "block";

    // 1. Primary: Use qrcode-generator (robust, supports all QR versions up to 40, zero overflow)
    if (typeof qrcode === "function") {
      try {
        const qr = qrcode(0, "M");
        qr.addData(qrString);
        qr.make();
        const cell = 154 / qr.getModuleCount();
        const svgTag = qr.createSvgTag(cell, 0);
        container.innerHTML = svgTag;
        const svgEl = container.querySelector("svg");
        if (svgEl) {
          svgEl.setAttribute("width", "154");
          svgEl.setAttribute("height", "154");
          svgEl.style.width = "154px";
          svgEl.style.height = "154px";
          svgEl.style.display = "block";
        }
        return;
      } catch (errQ) {
        console.warn("[QR] qrcode-generator error:", errQ);
      }
    }

    // 2. Secondary: Try qrcode.js with CorrectLevel.M or Level L
    if (typeof QRCode === "function") {
      try {
        new QRCode(container, {
          text:           qrString,
          width:          154,
          height:         154,
          colorDark:      "#000000",
          colorLight:     "#ffffff",
          correctLevel:   QRCode.CorrectLevel.M,
        });
        return;
      } catch (err) {
        console.warn("[QR] qrcode.js overflow with level M, trying Level L:", err);
        container.innerHTML = "";
        try {
          new QRCode(container, {
            text:           qrString,
            width:          154,
            height:         154,
            colorDark:      "#000000",
            colorLight:     "#ffffff",
            correctLevel:   QRCode.CorrectLevel.L,
          });
          return;
        } catch (err2) {
          console.warn("[QR] qrcode.js fallback error:", err2);
        }
      }
    }

    // 3. Fallback: High-reliability QR Image endpoint
    const img = document.createElement("img");
    img.src = `https://api.qrserver.com/v1/create-qr-code/?size=154x154&data=${encodeURIComponent(qrString)}`;
    img.alt = "ABA KHQR Payment Code";
    img.className = "pw-khqr-qr-image";
    img.style.width = "154px";
    img.style.height = "154px";
    img.onerror = () => {
      container.innerHTML = `<div class="qr-placeholder"><p>QR unavailable</p></div>`;
    };
    container.appendChild(img);
  }

  // ── Item List Rendering ───────────────────────────────────────

  /**
   * Cleans item name by stripping leading quantity digits and newlines (e.g. "2\n150-បូ..." -> "150-បូ...")
   * @param {string} name
   * @returns {string}
   */
  function cleanItemName(name) {
    if (!name) return "—";
    let s = String(name).replace(/^\d+\s*[\r\n]+/, "").trim();
    if (/^\d(\d{3}-.*)/.test(s)) {
      s = s.replace(/^\d(\d{3}-.*)/, "$1");
    }
    if (/^1([A-Z]\s+.*)/.test(s)) {
      s = s.replace(/^1([A-Z]\s+.*)/, "$1");
    }
    return s;
  }

  /**
   * Renders the items list into the left panel.
   * @param {Array<{name: string, qty: number, price: number}>} items
   * @param {string} currency
   */
  function renderItems(items, currency) {
    const list = els.itemsList;
    list.innerHTML = "";

    if (!items || items.length === 0) {
      list.innerHTML = `
        <div style="padding: 24px 12px; text-align: center; color: #6C757D; font-size: 0.9rem;">
          No items in this order.
        </div>`;
      return;
    }

    const fragment = document.createDocumentFragment();
    const sym = currencySymbol(currency);

    items.forEach((item) => {
      const row = document.createElement("div");
      const isComboChild = Boolean(item.is_combo_child);
      row.className = isComboChild ? "item-row item-row-combo-child" : "item-row";

      const cleanName = cleanItemName(item.name);
      const itemQty   = Number(item.qty || 1);
      const itemPrice = Number(item.price || 0);
      const lineTotal = isComboChild
        ? 0
        : ((item.line_total !== undefined && item.line_total !== null) ? Number(item.line_total) : itemPrice);
      const unitLabel = item.uom || item.unit || item.uom_name || item.product_uom || 'ដើម';
      const unitPrice = itemQty > 0 ? (lineTotal / itemQty) : lineTotal;
      const itemImg   = item.image || item.image_url || item.img || null;

      if (isComboChild) {
        row.innerHTML = `
          <div class="combo-child-indent" aria-hidden="true">↳</div>
          <div class="item-main-info">
            <div class="item-combo-child-text" title="${escapeHtml(cleanName)}">
              <span class="item-qty-badge item-qty-badge-sub">${itemQty}</span>
              <span class="item-combo-child-name">${escapeHtml(cleanName)}</span>
            </div>
          </div>
          <div class="item-combo-included">រួមបញ្ចូល</div>
        `;
        fragment.appendChild(row);
        return;
      }

      const placeholderSvg = `<svg class="item-placeholder-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M6 2L3 6v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6l-3-4z"/><line x1="3" y1="6" x2="21" y2="6"/><path d="M16 10a4 4 0 0 1-8 0"/></svg>`;

      const imageHtml = itemImg
        ? `<div class="item-thumb-wrapper">
             <img src="${escapeHtml(itemImg)}" alt="${escapeHtml(cleanName)}" class="item-thumb-img" />
           </div>`
        : `<div class="item-thumb-wrapper item-thumb-empty">
             ${placeholderSvg}
           </div>`;

      const priceDisplay = lineTotal === 0
        ? `<span class="item-free-badge">FREE</span>`
        : `${sym} ${formatAmount(lineTotal)}`;

      row.innerHTML = `
        ${imageHtml}
        <div class="item-main-info">
          <div class="item-name" title="${escapeHtml(cleanName)}">${escapeHtml(cleanName)}</div>
          <div class="item-sub-detail">
            <span class="item-qty-badge">${itemQty}</span> × ${sym} ${formatAmount(unitPrice)} / ${escapeHtml(unitLabel)}
          </div>
        </div>
        <div class="item-line-total">${priceDisplay}</div>
      `;

      if (itemImg) {
        const imgEl = row.querySelector('.item-thumb-img');
        if (imgEl) {
          imgEl.addEventListener('error', function() {
            const parent = this.parentElement;
            if (parent) {
              parent.classList.add('item-thumb-empty');
              parent.innerHTML = placeholderSvg;
            }
          });
        }
      }

      fragment.appendChild(row);
    });

    list.appendChild(fragment);
  }

  /**
   * Minimal HTML escaping to prevent XSS from Odoo payload.
   * @param {string} str
   * @returns {string}
   */
  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  // ── State Transitions ─────────────────────────────────────────

  /**
   * Transition to IDLE — Welcome screen.
   */
  function toIdle() {
    console.log("[app] → IDLE");
    currentState      = "IDLE";
    lastRenderedJson  = "";
    lastRenderedItemsJson = "";
    lastRenderedQr    = "";
    isTransitioning   = false;
    clearTimeout(successTimer);

    // Hide ABA KHQR modal overlay
    const khqrModal = document.getElementById("khqr-modal-overlay");
    if (khqrModal) {
      khqrModal.classList.add("hidden-modal");
    }
    const officialImg = document.getElementById("t3-official-image");
    if (officialImg) {
      officialImg.src = "";
      officialImg.classList.add("hidden");
    }

    // Reset order items and totals
    if (els.itemsList) {
      els.itemsList.innerHTML = "";
    }
    if (els.totalAmount) {
      els.totalAmount.textContent = "$ 0.00";
    }
    if (els.orderRefChip) {
      els.orderRefChip.textContent = "—";
    }

    showScreen("idle");

    // Resume quiet background display sync if it was stopped
    if (!isPollingActive) {
      startPolling();
    }
  }

  /**
   * Transition to PENDING — split screen with order + KHQR.
   * @param {object} data  API /status response
   */
  function toPending(data) {
    console.log("[app] → PENDING", data.reference, "items:", (data.items || []).length, "total:", data.amount_total, "show_qr:", data.show_qr);
    currentState = "PENDING";
    lastHandledSuccessRef = "";

    // Update left panel
    if (els.orderRefChip) {
      els.orderRefChip.textContent = data.reference || "—";
    }
    const pendingRefEl = document.getElementById("pending-ref-val");
    if (pendingRefEl) {
      pendingRefEl.textContent = data.reference || "—";
    }
    const pendingTranEl = document.getElementById("pending-tran-val");
    if (pendingTranEl) {
      pendingTranEl.textContent = data.tran_id || "—";
    }

    // Render items only if item list, content, or actual image signature changed
    const itemsJson = JSON.stringify((data.items || []).map(i => [
      i.name,
      i.qty,
      i.price,
      i.line_total,
      Boolean(i.is_combo_child),
      i.image ? `${i.image.length}:${String(i.image).slice(-12)}` : '0'
    ]));
    if (itemsJson !== lastRenderedItemsJson) {
      lastRenderedItemsJson = itemsJson;
      renderItems(data.items || [], data.currency);
    }

    // Update total bar (with gentle pop animation when total changes)
    const sym = currencySymbol(data.currency);
    if (els.totalAmount) {
      const nextTotalText = `${sym} ${formatAmount(data.amount_total || 0)}`;
      if (els.totalAmount.textContent !== nextTotalText) {
        els.totalAmount.textContent = nextTotalText;
        els.totalAmount.classList.remove("total-pop");
        void els.totalAmount.offsetWidth;
        els.totalAmount.classList.add("total-pop");
      }
    }
    if (els.totalCurrency) {
      els.totalCurrency.textContent = '';
    }

    // Parse EMVCo / KHQR payload tags if available
    const emvTags = data.qr_string ? parseEMVCo(data.qr_string) : {};

    // Determine currency: data.currency or Tag 53 ('116'=KHR, '840'=USD)
    const rawCurrency = data.currency || (emvTags["53"] === "116" ? "KHR" : "USD");
    const isKHR = rawCurrency.toUpperCase() === "KHR";

    // Determine amount for KHQR ticket: data.qr_amount (specific payment method amount) or fallback to data.amount_total / Tag 54
    const qrAmtVal = (data.qr_amount !== undefined && data.qr_amount !== null && Number(data.qr_amount) > 0)
      ? Number(data.qr_amount)
      : (emvTags["54"] ? Number(emvTags["54"]) : Number(data.amount_total || 0));

    const formattedKhqrAmt = isKHR
      ? qrAmtVal.toLocaleString("en-US", { minimumFractionDigits: 0, maximumFractionDigits: 0 })
      : formatAmount(qrAmtVal);

    const khqrAmountEl = document.getElementById("khqr_amount") || els.amountValue;
    if (khqrAmountEl) {
      if (isKHR) {
        khqrAmountEl.textContent = `៛ ${formattedKhqrAmt}`;
      } else {
        khqrAmountEl.innerHTML = `${formattedKhqrAmt} <span style="font-size: 0.65em; font-weight: 600; color: #4B5563; margin-left: 2px;">USD</span>`;
      }
    }
    if (els.amountCurrency) {
      els.amountCurrency.textContent = rawCurrency.toUpperCase();
    }

    // Extract merchant name (prioritize data.merchant_name, data.outlet, EMVCo Tag 59, or store fallback)
    const storeFallback = STORE_ID === "pos_18"
      ? "SK KS2"
      : (STORE_ID === "pos_1"
        ? "SK NR3"
        : (STORE_ID.toLowerCase().includes("ckd") ? "SK CKD" : "SK STORE"));
    const merchantName = data.merchant_name || data.outlet || emvTags["59"] || storeFallback;
    const merchantEl = document.getElementById("khqr_merchant_name") || document.getElementById("khqr-ticket-merchant");
    if (merchantEl) {
      merchantEl.textContent = merchantName;
    }

    // Toggle ABA KHQR Modal Overlay visibility based on show_qr flag or QR availability
    const khqrModal    = document.getElementById("khqr-modal-overlay");
    const modalWrapper = document.querySelector(".t3-modal-wrapper");
    const officialImg  = document.getElementById("t3-official-image");
    const brandHeader  = document.querySelector(".t3-brand-header");
    const t3Card       = document.querySelector(".t3-card");
    const t3Caption    = document.querySelector(".t3-caption");

    const showQR = Boolean(data.show_qr);

    if (khqrModal) {
      if (showQR && (data.qr_image || data.qr_string)) {
        // Prioritize official Base64 pre-rendered image from ABA PayWay (/api/status?store=)
        const rawImg = data.qr_image || data.qrImage;
        if (rawImg) {
          const base64Src = rawImg.startsWith("data:") || rawImg.startsWith("http")
            ? rawImg
            : `data:image/png;base64,${rawImg}`;

          if (modalWrapper) modalWrapper.classList.add("t3-wrapper-raw-image");
          if (officialImg) {
            officialImg.src = base64Src;
            officialImg.classList.remove("hidden");
          }
          if (brandHeader) brandHeader.style.display = "none";
          if (t3Card)      t3Card.style.display = "none";
          if (t3Caption)   t3Caption.style.display = "none";
        } else if (data.qr_string) {
          const qrPayload = data.qr_string;
          if (modalWrapper) modalWrapper.classList.remove("t3-wrapper-raw-image");
          if (officialImg)  officialImg.classList.add("hidden");
          if (brandHeader)  brandHeader.style.display = "flex";
          if (t3Card)       t3Card.style.display = "flex";
          if (t3Caption)    t3Caption.style.display = "block";

          if (qrPayload !== lastRenderedQr) {
            lastRenderedQr = qrPayload;
            renderQRCode(qrPayload);
          }
        }
        khqrModal.classList.remove("hidden-modal");
      } else {
        khqrModal.classList.add("hidden-modal");
      }
    }

    showScreen("pending");
  }

  /**
   * Transition to SUCCESS — full-screen confirmation overlay.
   * Auto-resets to IDLE after SUCCESS_RESET_MS.
   */
  /**
   * Transition to SUCCESS — luxury boutique confirmation overlay.
   * Auto-resets to IDLE after SUCCESS_RESET_MS.
   */
  function toSuccess(data = {}) {
    if (isTransitioning) return;
    isTransitioning = true;
    console.log("[app] → SUCCESS (Payment Confirmed)");
    currentState      = "SUCCESS";
    lastRenderedJson  = "";
    lastRenderedItemsJson = "";
    lastRenderedQr    = "";
    isPaymentModeActive = false;
    paymentCheckCount = 0;

    // Requirement: Stop polling immediately as final SUCCESS status is reached!
    stopPolling();

    const khqrModal = document.getElementById("khqr-modal-overlay");
    if (khqrModal) {
      khqrModal.classList.add("hidden-modal");
    }

    // Populate boutique success card dynamic elements
    const sym = currencySymbol(data.currency);
    const amtEl = document.getElementById("success-amount-val");
    if (amtEl) {
      amtEl.innerHTML = `${sym} ${formatAmount(data.amount_total || 0)} <span class="currency-label">${(data.currency || 'USD').toUpperCase()}</span>`;
    }
    const tranEl = document.getElementById("success-tran-id");
    if (tranEl) {
      tranEl.textContent = data.paid_tran_id || data.tran_id || data.reference || '—';
    }

    showScreen("success");

    // Countdown display
    let secondsLeft = Math.ceil(SUCCESS_RESET_MS / 1000);
    const countdownEl = document.getElementById("countdown-text");
    if (countdownEl) {
      countdownEl.textContent = `Returning in ${secondsLeft}s…`;
    }

    const countdownInterval = setInterval(() => {
      secondsLeft--;
      if (countdownEl) {
        countdownEl.textContent =
          secondsLeft > 0 ? `Returning in ${secondsLeft}s…` : "Returning…";
      }
    }, 1000);

    successTimer = setTimeout(() => {
      clearInterval(countdownInterval);
      // Customer Display stays strictly read-only (no write credentials in browser).
      // Server-side SUCCESS TTL and POS cashier actions clear the backend session.
      toIdle();
    }, SUCCESS_RESET_MS);
  }

  /**
   * Transition to EXPIRED — QR session timed out overlay.
   */
  function toExpired(data = {}) {
    console.log("[app] → EXPIRED (Session Timed Out)");
    currentState      = "EXPIRED";
    lastRenderedJson  = "";
    lastRenderedQr    = "";
    isPaymentModeActive = false;
    paymentCheckCount = 0;
    clearTimeout(successTimer);

    // Requirement: Stop polling immediately as final EXPIRED status is reached!
    stopPolling();

    const khqrModal = document.getElementById("khqr-modal-overlay");
    if (khqrModal) {
      khqrModal.classList.add("hidden-modal");
    }

    // Populate boutique expired card dynamic elements
    const sym = currencySymbol(data.currency);
    const amtEl = document.getElementById("expired-amount-val");
    if (amtEl) {
      amtEl.innerHTML = `${sym} ${formatAmount(data.amount_total || 0)} <span class="currency-label">${(data.currency || 'USD').toUpperCase()}</span>`;
    }
    const tranEl = document.getElementById("expired-tran-id");
    if (tranEl) {
      tranEl.textContent = data.tran_id || data.reference || '—';
    }

    showScreen("expired");
  }

  // ── Robust Self-Scheduling Poller ─────────────────────────────
  //
  // DESIGN:
  //   • Customer Display polls /api/status every 1000ms using Web Worker (to bypass Chrome background tab throttling).
  //   • ABA PayWay check-transaction-2 API is polled directly by the Node.js backend server every 3000ms.
  //   • isPollInFlight prevents parallel connection pileup.
  //   • latestHandledSeq ignores any stale response.

  async function poll() {
    if (!isPollingActive) return;
    if (isPollInFlight) return; // Prevent concurrent socket exhaustion
    isPollInFlight = true;

    const mySeq = ++reqSeq;

    try {
      activeAbortController = new AbortController();
      const timeoutId = setTimeout(() => {
        try { activeAbortController.abort(); } catch (_) {}
      }, 5000);

      const url = `${STATUS_ENDPOINT}&_t=${Date.now()}&seq=${mySeq}`;
      const res = await fetch(url, {
        cache: "no-store",
        headers: { "Cache-Control": "no-cache", "Pragma": "no-cache" },
        signal: activeAbortController.signal,
      });
      clearTimeout(timeoutId);

      if (res.ok) {
        const data = await res.json();
        // Discard only if a newer response has already been handled
        if (mySeq >= latestHandledSeq) {
          latestHandledSeq = mySeq;
          handleStatusResponse(data);
        }
      }
    } catch (err) {
      if (err.name !== 'AbortError') {
        console.warn(`[app] Poll seq=${mySeq} error:`, err.message);
      }
    } finally {
      isPollInFlight = false;
      // If Web Worker is not active, fallback to setTimeout
      if (isPollingActive && !workerTimer) {
        if (pollTimer) clearTimeout(pollTimer);
        pollTimer = setTimeout(poll, POLL_INTERVAL_MS);
      }
    }
  }

  function handleStatusResponse(data) {
    const incoming = (data.status || "IDLE").toUpperCase();

    switch (incoming) {
      case "IDLE":
        isPaymentModeActive = false;
        paymentCheckCount = 0;
        if (currentState !== "IDLE" || !screens.pending.classList.contains("hidden")) {
          toIdle();
        }
        break;

      case "ACTIVE":
      case "PENDING": {
        const itemsList = data.items || [];
        const totalAmt  = Number(data.amount_total || 0);

        // If session has no items AND total is 0, display must be in IDLE welcome state!
        if (itemsList.length === 0 && totalAmt === 0) {
          isPaymentModeActive = false;
          paymentCheckCount = 0;
          if (currentState !== "IDLE") toIdle();
          break;
        }

        const hasQrData = Boolean(data.qr_image || data.qr_string);
        const showQR = Boolean(data.show_qr) && hasQrData;
        isPaymentModeActive = showQR;

        const currentJson = JSON.stringify({
          status: incoming,
          ref: data.reference || '',
          total: totalAmt,
          qr_amount: Number(data.qr_amount || 0),
          items: itemsList.map(i => [i.name, i.qty, i.price, i.line_total, Boolean(i.is_combo_child)]),
          show_qr: showQR,
          qr: data.qr_string || '',
          qr_img: data.qr_image ? data.qr_image.slice(0, 50) : ''
        });

        if (currentState !== "PENDING" || currentJson !== lastRenderedJson) {
          lastRenderedJson = currentJson;
          toPending(data);
        }
        break;
      }

      case "SUCCESS":
      case "PAID": {
        const successKey = data.paid_tran_id || data.tran_id || data.reference || "SUCCESS";
        if (currentState !== "SUCCESS" && lastHandledSuccessRef !== successKey) {
          lastHandledSuccessRef = successKey;
          toSuccess(data);
        }
        break;
      }

      case "EXPIRED":
      case "TIMEOUT":
        if (currentState !== "EXPIRED") {
          toExpired(data);
        }
        break;

      default:
        console.warn("[poll] Unknown status:", incoming, data);
    }
  }

  // ── Bootstrap ─────────────────────────────────────────────────

  function startPolling() {
    if (isPollingActive) return;
    isPollingActive = true;
    reqSeq = 0;
    latestHandledSeq = 0;
    if (workerTimer) {
      workerTimer.postMessage('start');
    }
    poll();
  }

  function stopPolling() {
    isPollingActive = false;
    isPollInFlight = false;
    latestHandledSeq = reqSeq + 1000;
    if (workerTimer) {
      workerTimer.postMessage('stop');
    }
    if (activeAbortController) {
      try { activeAbortController.abort(); } catch (_) {}
      activeAbortController = null;
    }
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
  }

  function init() {
    // All screens start hidden except idle
    showScreen("idle");
    currentState = "IDLE";

    // Active store indicator (hidden completely per user request)
    const storeEl = document.getElementById("idle-store-indicator");
    if (storeEl) {
      storeEl.style.display = "none";
    }

    // Setup close button on KHQR modal
    const closeBtn = document.getElementById("khqr-modal-close");
    if (closeBtn) {
      closeBtn.addEventListener("click", () => {
        const modal = document.getElementById("khqr-modal-overlay");
        if (modal) modal.classList.add("hidden-modal");
      });
    }

    if (!STORE_ID) {
      console.warn("[app] Missing ?store= query parameter. Open with e.g. ?store=pos_18 or ?store=pos_1");
      return;
    }

    startPolling();
    startPromotionsSync();
    console.log(`[app] Initialised — store=${STORE_ID}${REGISTER_ID ? ` register=${REGISTER_ID}` : ""} | endpoint=${STATUS_ENDPOINT}`);
  }

  // ── Promotion Posters Slideshow Sync ─────────────────────────
  const PROMO_POLL_INTERVAL_MS = 15000;
  let lastPromoVersion = null;
  let promoPollTimer = null;

  function createSlideshowController(stageId, slidesId, dotsId, fallbackId) {
    let list = [];
    let index = 0;
    let timer = null;
    let leaveTimer = null;

    function stop() {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (leaveTimer) {
        clearTimeout(leaveTimer);
        leaveTimer = null;
      }
    }

    function showSlide(nextIdx, prevIdx = -1) {
      const slidesEl = document.getElementById(slidesId);
      const dotsEl = document.getElementById(dotsId);
      if (!slidesEl) return;

      const durationSec = Math.max(2, Number(list[nextIdx]?.duration_sec || 6));
      const slides = slidesEl.querySelectorAll('.promo-slide');
      const dots = dotsEl ? dotsEl.querySelectorAll('.promo-dot') : [];

      slides.forEach((s, idx) => {
        if (idx === nextIdx) {
          s.style.setProperty('--slide-duration', `${durationSec}s`);
          s.classList.remove('leaving', 'active');
          void s.offsetWidth; // restart Ken Burns animation cleanly
          s.classList.add('active');
        } else if (idx === prevIdx) {
          s.classList.remove('active');
          s.classList.add('leaving');
        } else {
          s.classList.remove('active', 'leaving');
        }
      });

      if (prevIdx >= 0 && prevIdx !== nextIdx) {
        clearTimeout(leaveTimer);
        leaveTimer = setTimeout(() => {
          slides[prevIdx]?.classList.remove('leaving');
        }, 1200);
      }

      dots.forEach((d, idx) => {
        if (idx === nextIdx) {
          d.style.setProperty('--slide-duration', `${durationSec}s`);
          d.classList.remove('active');
          void d.offsetWidth; // restart live progress bar fill
          d.classList.add('active');
        } else {
          d.classList.remove('active');
        }
      });
    }

    function scheduleNext() {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (list.length <= 1) return;
      const durationMs = Math.max(2, Number(list[index]?.duration_sec || 6)) * 1000;
      timer = setTimeout(() => {
        const prev = index;
        index = (index + 1) % list.length;
        showSlide(index, prev);
        scheduleNext();
      }, durationMs);
    }

    function goTo(targetIdx) {
      if (!list.length || targetIdx === index || targetIdx < 0 || targetIdx >= list.length) return;
      const prev = index;
      index = targetIdx;
      showSlide(index, prev);
      scheduleNext();
    }

    function update(items) {
      const stageEl = document.getElementById(stageId);
      const slidesEl = document.getElementById(slidesId);
      const dotsEl = document.getElementById(dotsId);
      const fallbackEl = document.getElementById(fallbackId);
      if (!stageEl || !slidesEl) return;

      stop();
      list = Array.isArray(items) ? items : [];
      index = 0;

      if (list.length === 0) {
        stageEl.classList.add('hidden');
        slidesEl.innerHTML = '';
        if (dotsEl) dotsEl.innerHTML = '';
        if (fallbackEl) fallbackEl.style.display = '';
        return;
      }

      if (fallbackEl) fallbackEl.style.display = 'none';
      stageEl.classList.remove('hidden');

      const isSingle = list.length === 1;
      slidesEl.innerHTML = list.map((p, idx) => {
        const safeUrl = escapeHtml(p.url);
        const safeTitle = escapeHtml(p.title || '');
        const kbClass = isSingle ? 'single-poster' : `kb-${idx % 3}`;
        const durSec = Math.max(2, Number(p.duration_sec || 6));
        const captionHtml = safeTitle ? `<div class="promo-caption">${safeTitle}</div>` : '';
        return `<div class="promo-slide ${kbClass}" style="--slide-duration:${durSec}s">
          <div class="promo-slide-bg" style="background-image:url('${safeUrl}')"></div>
          <img class="promo-slide-img" src="${safeUrl}" alt="${safeTitle || 'Promotion'}" referrerpolicy="no-referrer" />
          ${captionHtml}
        </div>`;
      }).join('');

      if (dotsEl) {
        dotsEl.innerHTML = list.length > 1
          ? list.map((_, idx) => `<button type="button" class="promo-dot" data-idx="${idx}" aria-label="Slide ${idx + 1}"></button>`).join('')
          : '';
        dotsEl.querySelectorAll('.promo-dot').forEach((btn) => {
          btn.addEventListener('click', () => goTo(Number(btn.dataset.idx)));
        });
      }

      showSlide(0, -1);
      scheduleNext();
    }

    return { update, stop };
  }

  const idleSlideshow = createSlideshowController('idle-promo-stage', 'idle-promo-slides', 'idle-promo-dots', 'idle-default-card');
  const pendingSlideshow = createSlideshowController('pending-promo-stage', 'pending-promo-slides', 'pending-promo-dots', 'pending-default-brand');

  async function fetchPromotions() {
    try {
      const url = `/api/promotions?store=${encodeURIComponent(STORE_ID)}&_t=${Date.now()}`;
      const res = await fetch(url, { cache: 'no-store' });
      if (!res.ok) return;
      const data = await res.json();
      if (!data || !Array.isArray(data.promotions)) return;
      if (data.version === lastPromoVersion) return;
      lastPromoVersion = data.version;

      const idleItems = data.promotions.filter(p => p.placement === 'idle' || p.placement === 'both');
      const pendingItems = data.promotions.filter(p => p.placement === 'pending' || p.placement === 'both');
      idleSlideshow.update(idleItems);
      pendingSlideshow.update(pendingItems);
    } catch (_) {
      // Non-critical: keep current display / logo visible
    }
  }

  function startPromotionsSync() {
    fetchPromotions();
    if (promoPollTimer) clearInterval(promoPollTimer);
    promoPollTimer = setInterval(fetchPromotions, PROMO_POLL_INTERVAL_MS);
  }

  // DOM ready guard
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }

  // Cleanup on page unload (prevents memory leaks in kiosk/embedded tabs)
  window.addEventListener("beforeunload", () => {
    stopPolling();
    clearTimeout(successTimer);
    if (promoPollTimer) clearInterval(promoPollTimer);
    idleSlideshow.stop();
    pendingSlideshow.stop();
  });
})();
