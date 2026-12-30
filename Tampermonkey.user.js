// ==UserScript==
// @name         Odoo POS Dynamic Store Extractor & Popup KHQR Sync
// @namespace    http://tampermonkey.net/
// @version      15.02
// @description  Auto-detect POS Store/Register ID and sync securely to SK Cosmetic Customer Display (Coolify / Docker) with Popup KHQR on Payment
// @author       Doem Socheat
// @match        *://skco-test-saas19-0917.odoo.com/*
// @match        *://*.odoo.com/pos/*
// @match        *://*.odoo.com/*
// @match        *://*/*pos*
// @match        *://*/*point-of-sale*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @grant        unsafeWindow
// @connect      display.vvc.asia
// @connect      staging-display.vvc.asia
// @connect      display.skcosmetic.com
// @connect      staging-display.skcosmetic.com
// @connect      skcosmetic.com
// @connect      localhost
// @connect      *
// @run-at       document-idle
// ==/UserScript==

(function () {
    'use strict';

    // ── Configurable Connection Settings (stored locally in Tampermonkey — NO secrets in code) ──
    const win = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
    const DEFAULT_SERVER_BASE = 'https://display.vvc.asia';
    const SERVER_BASE = String(
        (typeof GM_getValue === 'function' ? GM_getValue('sk_display_server_base', DEFAULT_SERVER_BASE) : DEFAULT_SERVER_BASE) || DEFAULT_SERVER_BASE
    ).trim().replace(/\/+$/, '');
    const REGISTER_ID = String(
        (typeof GM_getValue === 'function' ? GM_getValue('sk_display_register_id', '') : '') || ''
    ).trim();
    const SERVER_API = `${SERVER_BASE}/api/order`;

    // Helper: attaches per-store device token from local Tampermonkey storage (never hardcoded)
    function buildAuthHeaders(extra = {}) {
        const token = String(
            (typeof GM_getValue === 'function' ? GM_getValue('sk_display_device_token', '') : '') || ''
        ).trim();
        return token ? { ...extra, 'X-Device-Token': token } : { ...extra };
    }

    // Helper: append optional register_id query parameter
    function buildResetUrl(storeId) {
        const params = new URLSearchParams({ store: storeId });
        if (REGISTER_ID) params.set('register', REGISTER_ID);
        return `${SERVER_BASE}/api/reset?${params.toString()}`;
    }

    // Admin menu commands inside Tampermonkey extension icon
    if (typeof GM_registerMenuCommand === 'function') {
        GM_registerMenuCommand('Configure Customer Display URL', () => {
            const next = prompt('Enter Customer Display Base URL (e.g. https://display.vvc.asia or https://staging-display.vvc.asia):', SERVER_BASE);
            if (next !== null && next.trim()) {
                GM_setValue('sk_display_server_base', next.trim().replace(/\/+$/, ''));
                alert('Saved Server URL. Reload this POS tab to apply.');
            }
        });
        GM_registerMenuCommand('Configure Optional Register ID', () => {
            const next = prompt('Enter Register ID for multi-register stores (leave blank for single display):', REGISTER_ID);
            if (next !== null) {
                GM_setValue('sk_display_register_id', next.trim());
                alert('Saved Register ID. Reload this POS tab to apply.');
            }
        });
        GM_registerMenuCommand('Set Store Device Token (Local Only)', () => {
            const next = prompt('Enter per-store DEVICE_TOKEN from Coolify (stored ONLY in this browser, never in script):', '');
            if (next !== null) {
                GM_setValue('sk_display_device_token', next.trim());
                alert(next.trim() ? 'Device token saved locally.' : 'Device token cleared.');
            }
        });
    }

    console.log('%c[Customer Display Sync v15.02] ACTIVE', 'background:#0284c7;color:#fff;font-weight:bold;font-size:12px;padding:4px 8px;border-radius:4px;');
    console.log('Server:', SERVER_BASE, '| Register:', REGISTER_ID || '(default)', '| POS URL:', window.location.href);

    // ── Guard: Prevent running on Customer Display / API / Coolify Admin pages ──
    const _hostname = window.location.hostname.toLowerCase();
    const _pathname = window.location.pathname.toLowerCase();
    const isDisplayOrAdminHost =
        _hostname === 'display.vvc.asia' ||
        _hostname === 'staging-display.vvc.asia' ||
        _hostname === 'panel.vvc.asia' ||
        _hostname === 'display.skcosmetic.com' ||
        _hostname === 'staging-display.skcosmetic.com' ||
        _hostname === 'panel.skcosmetic.com' ||
        (_hostname === 'skcosmetic.com' && !_pathname.startsWith('/pos'));
    const isApiPath = _pathname.startsWith('/api/') || _pathname.startsWith('/transactions') || _pathname.startsWith('/logs');
    if (isDisplayOrAdminHost || isApiPath) {
        console.log('%c[Customer Display Sync] Skipped — Display/API/Admin page, not a POS terminal.', 'color:#ef4444;font-weight:bold;');
        return;
    }

    // ── Persistent Cache across screen switches ────────────────
    let lastKey = '';
    let lastScreenState = '';
    let cachedItems = [];
    let cachedTotal = 0;
    let cachedRef = '';
    let heartbeatTick = 0;

    /**
     * Badge សញ្ញាសម្គាល់ស្ថានភាពត្រូវបានដកចេញ (Clean POS Interface)
     */
    function updateStatusBadge(text, color = '#22c55e') {
        const badge = document.getElementById('pos-sync-status-badge');
        if (badge) {
            badge.remove();
        }
    }

    /**
     * ផ្ទៀងផ្ទាត់ថា Object គឺពិតជា Odoo POS Service
     */
    function isValidPos(p) {
        if (!p) return false;
        return typeof p.get_order === 'function' ||
            typeof p.getOrder === 'function' ||
            p.selectedOrder !== undefined ||
            p.currentOrder !== undefined ||
            p.config !== undefined ||
            p.data !== undefined ||
            p.models !== undefined;
    }

    /**
     * ស្វែងរក Object pos របស់ Odoo POS (OWL Framework & Legacy)
     */
    function getOdooPos() {
        try {
            // 1. Direct globals
            if (win.posmodel && isValidPos(win.posmodel)) return win.posmodel;
            if (win.pos && isValidPos(win.pos)) return win.pos;

            // 2. Odoo OWL Debug Services
            if (win.__WOWL_DEBUG__?.root?.env?.services?.pos && isValidPos(win.__WOWL_DEBUG__.root.env.services.pos)) {
                return win.__WOWL_DEBUG__.root.env.services.pos;
            }
            if (win.odoo?.__WOWL_DEBUG__?.root?.env?.services?.pos && isValidPos(win.odoo.__WOWL_DEBUG__.root.env.services.pos)) {
                return win.odoo.__WOWL_DEBUG__.root.env.services.pos;
            }
            if (win.odoo?.__DEBUG__?.services?.pos && isValidPos(win.odoo.__DEBUG__.services.pos)) {
                return win.odoo.__DEBUG__.services.pos;
            }
        } catch (_) { }

        // 3. Scan DOM elements for OWL Component instance
        const candidateSelectors = [
            '.pos', '.point-of-sale', '.pos-content',
            '.payment-screen', '.product-screen', '#pos-app',
            '.pos-topheader', '.order-widget', '.pos-receipt-container',
            'body'
        ];

        for (const sel of candidateSelectors) {
            const el = document.querySelector(sel);
            if (!el) continue;

            try {
                if (win.owl?.Component?.getComponent) {
                    const comp = win.owl.Component.getComponent(el);
                    const p = comp?.pos || comp?.env?.services?.pos || comp?.env?.pos;
                    if (isValidPos(p)) return p;
                }
            } catch (_) { }

            try {
                if (el.__owl__?.component) {
                    const comp = el.__owl__.component;
                    const p = comp?.pos || comp?.env?.services?.pos || comp?.env?.pos;
                    if (isValidPos(p)) return p;
                }
            } catch (_) { }
        }
        return null;
    }

    /**
     * អនុគមន៍ចាប់យកលេខសម្គាល់ POS (ឧ. pos_18, pos_48002)
     */
    function getStoreId() {
        const pos = getOdooPos();
        if (pos && pos.config) {
            if (pos.config.id) return 'pos_' + pos.config.id;
            const cfgName = (pos.config.name || '').toLowerCase();
            if (cfgName.includes('ks2')) return 'pos_18';
            if (cfgName.includes('nr3')) return 'pos_1';
            if (cfgName.includes('ckd')) return 'sk_ckd';
        }

        const urlMatch = window.location.pathname.match(/\/pos\/(?:ui|web)?\/?(\d+)/i) ||
            window.location.href.match(/pos[-_]?session[-_]?(\d+)/i) ||
            window.location.href.match(/point-of-sale-(\d+)/i) ||
            window.location.href.match(/[?&#]config_id=(\d+)/i);
        if (urlMatch) {
            return 'pos_' + urlMatch[1];
        }

        // Search text in header/title for branch indicators (KS2 or NR3)
        const headerText = (document.title + ' ' + (document.querySelector('.pos-topheader, header, .pos-branding')?.innerText || '')).toLowerCase();
        if (headerText.includes('ks2')) return 'pos_18';
        if (headerText.includes('nr3')) return 'pos_1';
        if (headerText.includes('ckd')) return 'sk_ckd';

        const headerElements = document.querySelectorAll('.pos-topheader *, button, header div, .pos-branding *, .pos-rightheader *');
        for (let el of headerElements) {
            const txt = (el.innerText || '').trim();
            if (/^\d{1,6}$/.test(txt)) {
                return 'pos_' + txt;
            }
        }

        return 'pos_18';
    }

    /**
     * ត្រួតពិនិត្យថា Cashier ស្ថិតលើផ្ទាំង Payment ឬអត់
     */
    function isPaymentScreenActive() {
        // 0. Odoo 17/18 URL Router Check (/pos/ui/<id>/payment/<uuid>) - លឿន និងត្រឹមត្រូវ 100%
        try {
            const loc = (window.location.href || '').toLowerCase();
            if (loc.includes('/payment') || loc.includes('#payment')) {
                return true;
            }
        } catch (_) { }

        // 1. Odoo POS JS Model (most accurate)
        try {
            const pos = getOdooPos();
            if (pos) {
                const screen = pos.mainScreen?.component?.name || pos.mainScreen?.name;
                if (screen === 'PaymentScreen') return true;
                if (screen === 'ReceiptScreen') return false;

                const currentOrder = pos.get_order?.() || pos.selectedOrder;
                if (currentOrder) {
                    const screenData = currentOrder.get_screen_data?.() || currentOrder.screen_data;
                    if (screenData?.name === 'PaymentScreen') return true;
                    if (screenData?.name === 'ReceiptScreen') return false;

                    // ប្រសិនបើ Order មាន Payment Lines ហើយមិនទាន់ Finalized គឺកំពុងទូទាត់លើ PaymentScreen!
                    const paymentLines = currentOrder.get_paymentlines?.() || currentOrder.payment_lines || currentOrder.paymentlines || currentOrder.payment_ids || [];
                    if (paymentLines.length > 0 && !currentOrder.finalized) {
                        return true;
                    }
                }
            }
        } catch (_) { }

        // 2. Odoo OWL Payment Screen container selectors (ពិនិត្យផ្ទាល់លើ DOM)
        const owlPaySelectors = [
            '.payment-screen',
            '.screen.payment',
            '[class*="payment-screen"]',
            '[class*="PaymentScreen"]',
            '.pos-payment',
            '.paymentlines',
            '.payment-lines',
            '.paymentlines-container',
            '.paymentmethods',
            '.payment-methods-list',
            '.payment-method-list'
        ];
        for (const sel of owlPaySelectors) {
            const el = document.querySelector(sel);
            if (el && (el.offsetParent !== null || el.clientHeight > 0 || getComputedStyle(el).display !== 'none')) return true;
        }

        // 3. Validate button visible (មានតែលើ Payment Screen ប៉ុណ្ណោះ មិនមានលើ ProductScreen ទេ)
        const validateBtn = document.querySelector('button.validate, .button.validate, button.validation, [class*="validate"]');
        if (validateBtn) {
            const vTxt = (validateBtn.innerText || validateBtn.textContent || '').toLowerCase();
            if (vTxt.includes('validate') || vTxt === '') return true;
        }

        // 4. Payment method buttons visible (ABA KS2, Cash, etc.)
        const payMethodBtn = document.querySelector('.paymentmethod, .payment-method, .paymentmethods .button');
        if (payMethodBtn) return true;

        // 5. បើគ្មាន Payment indicator ខាងលើទេ ទើបពិនិត្យ ProductScreen
        const prodScreen = document.querySelector('.product-screen, [class*="product-screen"]');
        if (prodScreen && (prodScreen.offsetParent !== null || prodScreen.clientHeight > 0)) return false;

        return false;
    }

    /**
     * ត្រួតពិនិត្យថា Cashier ស្ថិតលើផ្ទាំង Receipt (ទូទាត់រួចរាល់) ឬអត់
     */
    function isReceiptScreenActive() {
        if ((window.location.href || '').toLowerCase().includes('/payment')) return false;
        // បើផ្ទាំង ProductScreen ឬ PaymentScreen កំពុងបង្ហាញ មានន័យថាមិនមែន ReceiptScreen ទេ!
        const prodScreen = document.querySelector(
            '.product-screen, [class*="product-screen"], .products-widget'
        );
        if (prodScreen && prodScreen.offsetParent !== null) return false;

        const payScreen = document.querySelector(
            '.payment-screen, [class*="payment-screen"], [class*="PaymentScreen"]'
        );
        if (payScreen && payScreen.offsetParent !== null) return false;

        try {
            const pos = getOdooPos();
            if (pos) {
                const screen = pos.mainScreen?.component?.name || pos.mainScreen?.name;
                if (screen === 'ReceiptScreen') return true;
                if (screen === 'ProductScreen' || screen === 'PaymentScreen') return false;

                const currentOrder = pos.get_order?.() || pos.selectedOrder;
                if (currentOrder) {
                    const screenData = currentOrder.get_screen_data?.() || currentOrder.screen_data;
                    if (screenData?.name === 'ReceiptScreen') return true;
                    if (screenData?.name === 'ProductScreen' || screenData?.name === 'PaymentScreen') return false;
                }
            }
        } catch (_) { }

        return Boolean(document.querySelector(
            '.receipt-screen, [class*="ReceiptScreen"], .pos-receipt-container, .pos-receipt, .receipt-content'
        ));
    }

    /**
     * ស្រង់តម្លៃសរុបផ្លូវការពី Odoo POS JS Model (null ប្រសិនបើរកមិនឃើញ)
     */
    function getModelOrderTotal(pos) {
        if (!pos) return null;
        try {
            const order = pos.get_order?.() || pos.getOrder?.() || pos.selectedOrder || pos.currentOrder;
            if (order) {
                const candidates = [
                    typeof order.get_total_with_tax === 'function' ? order.get_total_with_tax() : undefined,
                    typeof order.getTotalWithTax === 'function' ? order.getTotalWithTax() : undefined,
                    typeof order.get_total === 'function' ? order.get_total() : undefined,
                    typeof order.getTotal === 'function' ? order.getTotal() : undefined,
                    order.amount_total,
                    order.total
                ];
                for (const val of candidates) {
                    if (typeof val === 'number' && Number.isFinite(val) && val >= 0) {
                        return Math.round(val * 100) / 100;
                    }
                }
            }
        } catch (_) { }
        return null;
    }

    /**
     * ស្រង់តម្លៃសរុប (Total Amount)
     */
    function extractTotal(pos) {
        // ១. ស្រង់ពី Odoo POS Object (Authoritative — រួមបញ្ចូល Combo, Discount, Loyalty, Tax)
        const modelTotal = getModelOrderTotal(pos);
        if (modelTotal !== null) return modelTotal;

        // ២. ស្វែងរក Total Element ក្នុង Odoo POS (Product Screen & Payment Screen)
        const totalSelectors = [
            '.order-summary .total',
            '.order-summary .amount',
            '.order-summary .value',
            '.order-summary',
            '.pads .subentry .value',
            '.payment-screen .total',
            '.paymentlines-container .total',
            '.pay-circle',
            'button.pay',
            '.btn-switchpane.pay-button',
            '.pay-button',
            '.summary-total'
        ];
        for (const sel of totalSelectors) {
            const els = document.querySelectorAll(sel);
            for (const el of els) {
                const txt = el.innerText || el.textContent || '';
                const m = txt.match(/\$?\s*([\d,]+\.?\d+)/);
                if (m) {
                    const val = parseFloat(m[1].replace(/,/g, ''));
                    if (!isNaN(val) && val > 0) return val;
                }
            }
        }

        return 0;
    }

    const imageCache = {};

    function fetchImageAsBase64(url, callback) {
        if (!url || typeof GM_xmlhttpRequest === 'undefined') return;
        if (url.startsWith('data:')) {
            if (callback) callback(url);
            return;
        }
        GM_xmlhttpRequest({
            method: 'GET',
            url: url,
            responseType: 'blob',
            onload: function (res) {
                if (res.response) {
                    const reader = new FileReader();
                    reader.onloadend = function () {
                        if (reader.result && callback) {
                            callback(reader.result);
                        }
                    };
                    reader.readAsDataURL(res.response);
                }
            }
        });
    }

    function getBase64FromImg(img) {
        if (!img) return null;
        if (img.src && img.src.startsWith('data:')) return img.src;
        if (!img.complete || img.naturalWidth === 0) return null;
        try {
            const canvas = document.createElement('canvas');
            canvas.width = Math.min(img.naturalWidth, 128);
            canvas.height = Math.min(img.naturalHeight, 128);
            const ctx = canvas.getContext('2d');
            ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
            return canvas.toDataURL('image/jpeg', 0.85);
        } catch (_) {
            return null;
        }
    }

    function cleanProductName(name, qty) {
        if (!name) return '';
        let s = String(name).trim();
        // Remove leading quantity followed by whitespace or newline
        s = s.replace(/^\d+[\s\r\n]+/, '').trim();
        // Remove attached quantity prefix, e.g. "1002-..." when qty=1 -> "002-..."
        if (qty && s.startsWith(String(qty)) && /^\d{4,}/.test(s)) {
            const stripped = s.slice(String(qty).length);
            if (/^\d{3}-/.test(stripped) || /^[A-Za-z]/.test(stripped)) {
                s = stripped;
            }
        }
        if (s.startsWith('1') && /^1[A-Z]\s+/.test(s)) {
            s = s.slice(1).trim();
        }
        return s;
    }

    function normalizeMatchName(str) {
        return String(str || '')
            .replace(/\s+/g, ' ')
            .trim()
            .toLowerCase();
    }

    /**
     * Resolve exact numeric Odoo product.product ID from a catalog card element.
     */
    function getCardProductId(card) {
        if (!card) return null;
        const raw =
            card.dataset?.productId ||
            card.getAttribute?.('data-product-id') ||
            card.__owl__?.component?.props?.product?.id ||
            card.__owl__?.component?.props?.productId ||
            card.__owl__?.component?.product?.id ||
            null;
        const num = Number(raw);
        return Number.isFinite(num) && num > 0 ? num : null;
    }

    /**
     * Read exact product name element from a catalog card (ignores prices/badges).
     */
    function getCardProductName(card) {
        if (!card) return '';
        const nameEl = card.querySelector?.('.product-name, .product-title, .name');
        if (!nameEl) return '';
        return normalizeMatchName(nameEl.innerText || nameEl.textContent || '');
    }

    /**
     * Strictly resolves a product's image.
     * NEVER uses loose substring `.includes()` matching (which matched hairpins/accessories
     * to unrelated shampoo/lotion items). Priority: exact productId -> exact full name.
     */
    function findProductImage(productId, productName, qty, productTmplId = null) {
        const cleanName = cleanProductName(productName, qty);
        const lowerName = normalizeMatchName(cleanName);
        const numId = Number(productId);
        const validId = Number.isFinite(numId) && numId > 0 ? numId : null;
        const numTmplId = Number(productTmplId);
        const validTmplId = Number.isFinite(numTmplId) && numTmplId > 0 ? numTmplId : null;

        // Strict ID cache first (never let a name collision overwrite an ID-matched image)
        if (validId && imageCache[`id:${validId}`]) {
            return imageCache[`id:${validId}`];
        }
        if (!validId && lowerName && lowerName.length >= 3 && imageCache[`exact:${lowerName}`]) {
            return imageCache[`exact:${lowerName}`];
        }

        // 1. Odoo POS in-memory DB & OWL Models (exact ID first, exact full name only as fallback)
        try {
            const pos = getOdooPos();
            if (pos) {
                let matchedProd = null;
                if (validId) {
                    matchedProd =
                        pos.db?.get_product_by_id?.(validId) ||
                        pos.db?.product_by_id?.[validId] ||
                        pos.models?.['product.product']?.get?.(validId) ||
                        null;
                }

                if (!matchedProd && !validId && lowerName && lowerName.length >= 3 && lowerName !== 'item') {
                    const allProds =
                        pos.models?.['product.product']?.getAll?.() ||
                        (pos.models?.['product.product']?.records ? Object.values(pos.models['product.product'].records) : null) ||
                        (pos.db?.product_by_id ? Object.values(pos.db.product_by_id) : []);
                    for (const p of allProds) {
                        const dName = normalizeMatchName(p.display_name);
                        const pName = normalizeMatchName(p.name);
                        if ((dName && dName === lowerName) || (pName && pName === lowerName)) {
                            matchedProd = p;
                            break;
                        }
                    }
                }

                if (matchedProd) {
                    const imgData = matchedProd.image_128 || matchedProd.image_256 || matchedProd.image_512;
                    if (typeof imgData === 'string' && imgData.length > 30) {
                        const src = imgData.startsWith('data:') ? imgData : `data:image/png;base64,${imgData}`;
                        const resolvedId = Number(matchedProd.id) || validId;
                        if (resolvedId) imageCache[`id:${resolvedId}`] = src;
                        else if (lowerName.length >= 3) imageCache[`exact:${lowerName}`] = src;
                        return src;
                    }
                    if (!validId && Number(matchedProd.id) > 0) {
                        return findProductImage(matchedProd.id, productName, qty, matchedProd.product_tmpl_id?.id || matchedProd.product_tmpl_id);
                    }
                }
            }
        } catch (_) { }

        // 2. Scan Catalog Cards in DOM — strict two-pass search (Pass 1: exact productId, Pass 2: exact name)
        const cards = Array.from(document.querySelectorAll('.product, .product-card, article.product, [data-product-id]'));
        let matchedCard = null;
        if (validId) {
            matchedCard = cards.find(c => getCardProductId(c) === validId) || null;
        }
        if (!matchedCard && !validId && lowerName && lowerName.length >= 3 && lowerName !== 'item') {
            matchedCard = cards.find(c => {
                const cName = getCardProductName(c);
                return cName && cName === lowerName;
            }) || null;
        }

        if (matchedCard) {
            const img = matchedCard.querySelector('img');
            let imgUrl = img?.getAttribute('src') || img?.src || '';
            if (imgUrl && !imgUrl.startsWith('data:') && !imgUrl.startsWith('http')) {
                try { imgUrl = new URL(imgUrl, window.location.origin).href; } catch (_) { }
            }
            if (!imgUrl) {
                const bgEl = matchedCard.querySelector('.product-img, [style*="background-image"]');
                const m = (bgEl?.style?.backgroundImage || '').match(/url\(['"]?(.*?)['"]?\)/);
                if (m) imgUrl = m[1];
            }

            if (imgUrl && !imgUrl.includes('placeholder')) {
                const b64 = img ? getBase64FromImg(img) : null;
                if (b64) {
                    if (validId) imageCache[`id:${validId}`] = b64;
                    else if (lowerName.length >= 3) imageCache[`exact:${lowerName}`] = b64;
                    return b64;
                }
                const storeKey = validId ? `id:${validId}` : (lowerName.length >= 3 ? `exact:${lowerName}` : null);
                if (storeKey && !imageCache[`fetching:${storeKey}`]) {
                    imageCache[`fetching:${storeKey}`] = true;
                    fetchImageAsBase64(imgUrl, (resB64) => {
                        if (resB64) {
                            imageCache[storeKey] = resB64;
                            lastKey = ''; // Force re-sync with verified Base64 image
                        }
                    });
                }
                if (storeKey) imageCache[storeKey] = imgUrl;
                return imgUrl;
            }
        }

        // 3. Direct Odoo /web/image endpoint by exact numeric product.product ID (or product.template ID)
        if (validId || validTmplId) {
            const model = validId ? 'product.product' : 'product.template';
            const idToUse = validId || validTmplId;
            const url = `${window.location.origin}/web/image?model=${model}&id=${idToUse}&field=image_128`;
            const storeKey = validId ? `id:${validId}` : `tmpl:${validTmplId}`;
            if (!imageCache[`fetching:${storeKey}`]) {
                imageCache[`fetching:${storeKey}`] = true;
                fetchImageAsBase64(url, (resB64) => {
                    if (resB64) {
                        imageCache[storeKey] = resB64;
                        if (validId) imageCache[`id:${validId}`] = resB64;
                        lastKey = ''; // Force re-sync once real Odoo image finishes loading
                    }
                });
            }
            if (validId) imageCache[`id:${validId}`] = url;
            return url;
        }

        return null;
    }

    /**
     * បម្លែងតម្លៃទៅជា number ត្រឹមត្រូវ (រក្សា 0 ជាតម្លៃត្រឹមត្រូវ មិនច្រឡំជា null)
     */
    function toValidNum(v) {
        if (v === null || v === undefined || v === '' || typeof v === 'boolean') return null;
        const n = Number(v);
        return Number.isFinite(n) ? n : null;
    }

    /**
     * ទាញ Unique keys ទាំងអស់របស់ Orderline (សម្រាប់ផ្គូផ្គង Combo Parent ↔ Child ក្នុង Odoo 17/18/19
     * ទោះបីជា combo_line_ids ផ្ទុក numeric ID [2,3], string UUID, tuple [id,name], ឬ object ក៏ដោយ)
     */
    function getOrderlineKeys(l) {
        if (l === null || l === undefined) return [];
        if (typeof l === 'number') return [`id:${l}`, `raw:${l}`];
        if (typeof l === 'string') {
            const s = l.trim();
            if (!s) return [];
            if (/^\d+$/.test(s)) return [`id:${s}`, `raw:${s}`];
            if (s.startsWith('uuid:') || s.startsWith('cid:') || s.startsWith('id:')) return [s];
            return [`uuid:${s}`, `raw:${s}`];
        }
        if (Array.isArray(l) && l.length > 0) return getOrderlineKeys(l[0]);
        const keys = [];
        if (l.uuid) keys.push(`uuid:${l.uuid}`);
        if (l.cid) keys.push(`cid:${l.cid}`);
        if (l.id !== undefined && l.id !== null) keys.push(`id:${l.id}`);
        return keys;
    }

    function getOrderlineKey(l) {
        const keys = getOrderlineKeys(l);
        return keys.length > 0 ? keys[0] : null;
    }

    /**
     * ស្រង់បញ្ជី Combo Child keys ពី Parent line (គាំទ្រ Array / Set / Odoo OWL relation)
     */
    function getComboChildRefs(l) {
        if (!l) return [];
        const raw = l.combo_line_ids || l.comboLines || (typeof l.getComboLineIds === 'function' ? l.getComboLineIds() : null);
        if (!raw) return [];
        try {
            if (Array.isArray(raw)) return raw;
            if (typeof raw.values === 'function' && raw instanceof Set) return Array.from(raw);
            if (typeof raw.length === 'number') return Array.from(raw);
        } catch (_) { }
        return [];
    }

    /**
     * ពិនិត្យថា DOM Orderline គឺជា Combo Child line (Indented / Nested / គ្មានតម្លៃ) ឬអត់
     */
    function isDomComboChild(el) {
        if (!el) return false;
        // Nested .orderline inside another .orderline
        if (el.parentElement && el.parentElement.closest('.orderline')) return true;
        const cls = String(el.className || '').toLowerCase();
        if (cls.includes('combo-line') || cls.includes('combo-child') || cls.includes('combo-item') || cls.includes('combo_line')) {
            return true;
        }
        // Odoo 18/19 indented combo subline (e.g. ps-4 / ms-3 / fst-italic) with no price displayed
        const hasIndent = /\b(ps-[345]|ms-[345]|pl-[345]|ml-[345])\b/.test(cls);
        const hasPriceEl = Boolean(el.querySelector('.price, .product-price, [class*="price"]'));
        const txt = el.innerText || el.textContent || '';
        const hasDollar = /\$\s*\d/.test(txt);
        if (hasIndent && !hasPriceEl && !hasDollar) return true;
        return false;
    }

    /**
     * ស្រង់ទិន្នន័យពី Orderline នីមួយៗ (គាំទ្រទាំង Odoo 16/17/18/19 Combo, Discount, និង DOM fallback)
     */
    function extractLineDetails(l, el, pos, idx, opts = {}) {
        const comboChildMap = opts.comboChildMap || null;
        const lineKeys = getOrderlineKeys(l);
        const lineKey = lineKeys[0] || null;

        // ០. ពិនិត្យថាជា Combo Parent ឬ Combo Child (ឧ. Buy 1 Get 1 Combo)
        const childRefs = getComboChildRefs(l);
        let isComboParent = childRefs.length > 0;
        if (!isComboParent && typeof l?.isCombo === 'function') {
            try { isComboParent = Boolean(l.isCombo()); } catch (_) { }
        }

        let parentRef = l?.combo_parent_id || l?.comboParent || null;
        if (!parentRef && typeof l?.get_parent_orderline === 'function') {
            try { parentRef = l.get_parent_orderline(); } catch (_) { }
        }
        let isPartOfComboFn = false;
        if (typeof l?.isPartOfCombo === 'function') {
            try { isPartOfComboFn = Boolean(l.isPartOfCombo()); } catch (_) { }
        }
        let parentKey = getOrderlineKey(parentRef);
        let matchedChildFromMap = false;
        if (comboChildMap) {
            for (const lk of lineKeys) {
                if (comboChildMap.has(lk)) {
                    matchedChildFromMap = true;
                    if (!parentKey) parentKey = comboChildMap.get(lk);
                    break;
                }
            }
        }
        const isComboChild = Boolean(
            parentRef ||
            l?.combo_item_id ||
            isPartOfComboFn ||
            matchedChildFromMap ||
            (!l && isDomComboChild(el))
        );

        // ១. ស្វែងរក Product Record និង Product ID
        let prod = null;
        if (typeof l?.get_product === 'function') {
            try { prod = l.get_product(); } catch (_) { }
        }
        if (!prod && typeof l?.product === 'object' && l?.product !== null) {
            prod = l.product;
        }
        if (!prod && typeof l?.product_id === 'object' && l?.product_id !== null) {
            prod = l.product_id;
        }

        let prodId = null;
        if (prod && typeof prod.id === 'number') {
            prodId = prod.id;
        } else if (typeof l?.product_id === 'number') {
            prodId = l.product_id;
        } else if (typeof l?.product === 'number') {
            prodId = l.product;
        } else if (Array.isArray(l?.product_id)) {
            prodId = l.product_id[0];
        } else if (Array.isArray(l?.product)) {
            prodId = l.product[0];
        } else if (el) {
            const dId = el.dataset?.productId || el.getAttribute?.('data-product-id');
            if (dId && !isNaN(Number(dId))) prodId = Number(dId);
        }

        // ប្រសិនបើស្គាល់ prodId អាចទាញ Product Record ពី pos model / db បន្ថែម
        if (prodId && pos) {
            try {
                const dbProd = (pos.db?.get_product_by_id?.(prodId)) ||
                    (pos.db?.product_by_id?.[prodId]) ||
                    (pos.models?.['product.product']?.get?.(prodId));
                if (dbProd) {
                    if (!prod) prod = dbProd;
                    else prod = Object.assign({}, dbProd, prod);
                }
            } catch (_) { }
        }

        // ២. ស្រង់ឈ្មោះទំនិញ (Product Name)
        let name = '';
        if (typeof l?.get_full_product_name === 'function') {
            try { name = l.get_full_product_name(); } catch (_) { }
        }
        if (!name && typeof l?.full_product_name === 'string') name = l.full_product_name;
        if (!name && typeof l?.get_product_name === 'function') {
            try { name = l.get_product_name(); } catch (_) { }
        }
        if (!name && l?.product_name) name = l.product_name;
        if (!name && prod?.display_name) name = prod.display_name;
        if (!name && prod?.name) name = prod.name;
        if (!name && l?.product_id?.display_name) name = l.product_id.display_name;
        if (!name && l?.product_id?.name) name = l.product_id.name;
        if (!name && l?.display_name) name = l.display_name;
        if (!name && l?.name && l.name !== '/' && l.name !== '-' && !l.name.toLowerCase().startsWith('order')) {
            name = l.name;
        }

        // DOM Fallback សម្រាប់ Product Name
        if ((!name || name.toLowerCase() === 'item') && el) {
            const nameEl = el.querySelector?.('.product-name, .name, .product-title, .product-content, [class*="product_name"]');
            if (nameEl) {
                name = (nameEl.innerText || nameEl.textContent || '').trim();
            } else {
                const textNodes = Array.from(el.querySelectorAll('span, div')).filter(
                    node => !node.innerText.includes('$') && node.children.length === 0 && node.innerText.trim().length > 1
                );
                if (textNodes.length > 0) {
                    name = textNodes[0].innerText.trim();
                }
            }
        }

        // ៣. ស្រង់ចំនួន (Quantity)
        let qty = null;
        if (typeof l?.get_quantity === 'function') {
            try { qty = toValidNum(l.get_quantity()); } catch (_) { }
        }
        if (qty === null && l?.quantity !== undefined) qty = toValidNum(l.quantity);
        if (qty === null && l?.qty !== undefined) qty = toValidNum(l.qty);

        if (qty === null && el) {
            const qtyEl = el.querySelector?.('.qty, .quantity, em');
            if (qtyEl) {
                const m = (qtyEl.innerText || '').match(/([0-9]+(?:\.[0-9]+)?)/);
                if (m) qty = parseFloat(m[1]);
            }
            if (qty === null) {
                const m = (el.innerText || '').match(/^([0-9]+)\s+/);
                if (m) qty = parseFloat(m[1]);
            }
        }
        if (qty === null || qty <= 0) qty = 1;

        // ៤. ស្រង់ Discount % និងតម្លៃ (ប្រើ null check ដើម្បីកុំឱ្យ $0.00 Free / 100% Discount ច្រឡំជា missing)
        let discount = null;
        if (typeof l?.get_discount === 'function') {
            try { discount = toValidNum(l.get_discount()); } catch (_) { }
        }
        if (discount === null) discount = toValidNum(l?.discount) ?? 0;

        let lineTotal = null;
        let price = null;

        // 4a. អាទិភាពខ្ពស់បំផុត៖ តម្លៃសរុបប្រចាំជួរដែលគណនា Discount & Tax រួចរាល់ពី Odoo
        if (typeof l?.get_price_with_tax === 'function') {
            try { lineTotal = toValidNum(l.get_price_with_tax()); } catch (_) { }
        }
        if (lineTotal === null && typeof l?.get_display_price === 'function') {
            try { lineTotal = toValidNum(l.get_display_price()); } catch (_) { }
        }
        if (lineTotal === null) lineTotal = toValidNum(l?.price_subtotal_incl);
        if (lineTotal === null && typeof l?.get_price_without_tax === 'function') {
            try { lineTotal = toValidNum(l.get_price_without_tax()); } catch (_) { }
        }
        if (lineTotal === null) lineTotal = toValidNum(l?.price_subtotal);

        // 4b. Unit price (គិត discount ពេល fallback)
        if (typeof l?.get_unit_display_price === 'function') {
            try { price = toValidNum(l.get_unit_display_price()); } catch (_) { }
        }
        if (price === null && typeof l?.get_unit_price === 'function') {
            try { price = toValidNum(l.get_unit_price()); } catch (_) { }
        }
        if (price === null) price = toValidNum(l?.price_unit);
        if (price === null) price = toValidNum(l?.unit_price);
        if (price === null) price = toValidNum(l?.price);

        // Fallback ទៅ catalog lst_price លុះត្រាតែគ្មានតម្លៃណាមួយទាល់តែសោះ (null ទាំង ២) និងមិនមែន Combo Child
        if (lineTotal === null && price === null && !isComboChild) {
            price = toValidNum(prod?.lst_price) ?? toValidNum(prod?.price);
        }

        // DOM Fallback សម្រាប់តម្លៃ (រំលងប្រសិនបើជា Combo Child)
        if (lineTotal === null && price === null && !isComboChild && el) {
            const priceEl = el.querySelector?.('.price, .product-price, .price-per-unit, [class*="price"]');
            if (priceEl) {
                const m = (priceEl.innerText || '').match(/\$\s*([\d,]+\.?\d*)/);
                if (m) lineTotal = parseFloat(m[1].replace(/,/g, ''));
            }
            if (lineTotal === null) {
                const matches = [...(el.innerText || '').matchAll(/\$\s*([\d,]+\.?\d*)/g)];
                if (matches.length > 0) {
                    lineTotal = parseFloat(matches[matches.length - 1][1].replace(/,/g, ''));
                }
            }
        }

        if (lineTotal === null && price !== null) {
            const factor = Math.max(0, 1 - (discount / 100));
            lineTotal = Math.round(price * qty * factor * 100) / 100;
        }
        if (lineTotal === null) lineTotal = 0;
        if (price === null) price = qty > 0 ? (lineTotal / qty) : lineTotal;

        // រក្សាទុក raw total ផ្ទៃក្នុង (សម្រាប់ករណី Odoo ដាក់ parent=$0 តែ children មានតម្លៃ)
        const rawLineTotal = Math.round(Math.max(0, Number(lineTotal) || 0) * 100) / 100;

        // សម្រាប់ Combo Child: តម្លៃត្រូវបានរួមបញ្ចូលក្នុង Parent line រួចហើយ -> ដាក់ 0 ដើម្បីកុំឱ្យបូកជាន់គ្នា!
        let finalLineTotal = isComboChild ? 0 : rawLineTotal;
        let finalPrice = isComboChild ? 0 : (qty > 0 ? Math.round((finalLineTotal / qty) * 10000) / 10000 : finalLineTotal);

        name = cleanProductName(name, qty);
        if (!name) name = 'Item';

        // ៥. ស្រង់រូបភាព (Product Image — strict exact ID first, never fuzzy match)
        const prodTmplId =
            (typeof prod?.product_tmpl_id === 'number' ? prod.product_tmpl_id : null) ||
            (Array.isArray(prod?.product_tmpl_id) ? prod.product_tmpl_id[0] : null) ||
            (typeof prod?.product_tmpl_id?.id === 'number' ? prod.product_tmpl_id.id : null) ||
            null;

        let img = null;
        // Direct Base64 from exact product record in memory
        const rawImg = prod?.image_128 || prod?.image_256 || prod?.image_512 || l?.product_id?.image_128;
        if (typeof rawImg === 'string' && rawImg.length > 30) {
            img = rawImg.startsWith('data:') ? rawImg : `data:image/png;base64,${rawImg}`;
        }

        // Strict ID / exact-name resolver (preferred over DOM order row guessing)
        if (!img) {
            img = findProductImage(prodId, name, qty, prodTmplId);
        }

        // Only inspect DOM orderline <img> when no productId was available
        if (!img && !prodId && el) {
            const domImg = el.querySelector('img');
            if (domImg && domImg.src && !domImg.src.includes('placeholder')) {
                img = getBase64FromImg(domImg) || domImg.src;
            }
        }

        const uom = prod?.uom_id?.[1] || prod?.uom_id?.name || l?.product_uom_id?.name || l?.uom_name || '';

        return {
            name,
            price: finalPrice,
            qty,
            line_total: finalLineTotal,
            image: img || null,
            uom: uom || undefined,
            is_combo_parent: isComboParent || undefined,
            is_combo_child: isComboChild || undefined,
            discount: discount > 0 ? discount : undefined,
            _lineKey: lineKey,
            _lineKeys: lineKeys,
            _parentKey: parentKey,
            _parentKeys: getOrderlineKeys(parentRef),
            _rawTotal: rawLineTotal
        };
    }

    /**
     * បូកផ្ទៀងផ្ទាត់ Combo Parent/Child៖
     * - បើ Parent មានតម្លៃ > 0 រួចហើយ (ដូច Odoo 18/19 Buy1 Free1) → រក្សា Parent ហើយ Child ដាក់ 0
     * - បើ Parent មានតម្លៃ == 0 តែ Child មានតម្លៃ (Odoo variant ផ្សេង) → យកផលបូក Child មកដាក់លើ Parent
     * រួចសម្អាត internal fields (_lineKey, _parentKey, _rawTotal) មុនបញ្ជូនទៅ Server
     */
    function finalizeExtractedLines(items) {
        if (!Array.isArray(items) || items.length === 0) return [];

        const childRawSumsByParent = new Map();
        for (const it of items) {
            if (it.is_combo_child) {
                const pKeys = (it._parentKeys && it._parentKeys.length > 0)
                    ? it._parentKeys
                    : (it._parentKey ? [it._parentKey] : []);
                for (const pk of pKeys) {
                    const prev = childRawSumsByParent.get(pk) || 0;
                    childRawSumsByParent.set(pk, prev + (Number(it._rawTotal) || 0));
                }
            }
        }

        // Case: DOM fallback where child has no _parentKey — attach to nearest preceding parent
        let activeDomParent = null;
        const domChildSums = new WeakMap();
        for (const it of items) {
            if (!it.is_combo_child) {
                activeDomParent = it;
            } else if (!it._parentKey && activeDomParent && (Number(it._rawTotal) || 0) > 0) {
                domChildSums.set(activeDomParent, (domChildSums.get(activeDomParent) || 0) + (Number(it._rawTotal) || 0));
            }
        }

        return items.map(it => {
            let lineTotal = Number(it.line_total) || 0;
            let price = Number(it.price) || 0;
            if (!it.is_combo_child && lineTotal === 0) {
                let rolledUp = 0;
                const lKeys = it._lineKeys || (it._lineKey ? [it._lineKey] : []);
                for (const lk of lKeys) {
                    if (childRawSumsByParent.has(lk)) {
                        rolledUp = childRawSumsByParent.get(lk);
                        break;
                    }
                }
                if (!rolledUp) rolledUp = domChildSums.get(it) || 0;
                if (rolledUp > 0) {
                    lineTotal = Math.round(rolledUp * 100) / 100;
                    price = it.qty > 0 ? Math.round((lineTotal / it.qty) * 10000) / 10000 : lineTotal;
                }
            }

            const clean = {
                name: it.name,
                price,
                qty: it.qty,
                line_total: lineTotal,
                image: it.image,
                uom: it.uom
            };
            if (it.is_combo_parent) clean.is_combo_parent = true;
            if (it.is_combo_child) clean.is_combo_child = true;
            if (it.discount) clean.discount = it.discount;
            return clean;
        });
    }

    /**
     * ស្រង់ទំនិញក្នុងកន្ត្រក (Orderlines)
     */
    function extractItems(pos) {
        // ស្រង់ DOM lines ក្នុង Left Pane (Cart)
        const domLines = Array.from(document.querySelectorAll(
            '.pos-leftpane .orderline, .order-widget .orderline, .orderlines .orderline, ul.orderlines li.orderline, .order-container .orderline, li.orderline'
        )).filter(l => !l.closest('.products-widget') && !l.closest('.product-list') && !l.closest('.product-screen .rightpane'));

        // ១. ស្រង់ពី Odoo POS Object (OWL Framework & Legacy)
        if (pos) {
            const order = pos.get_order?.() || pos.selectedOrder;
            if (order) {
                const rawLines = order.get_orderlines?.() || order.orderlines || order.lines || (typeof order.get_lines === 'function' ? order.get_lines() : null);
                if (Array.isArray(rawLines) || (rawLines && typeof rawLines.length === 'number')) {
                    const lines = Array.from(rawLines);
                    // ប្រសិនបើកន្ត្រក Odoo គ្មានទំនិញ (0 lines) ត្រូវប្រគល់ [] ភ្លាម
                    if (lines.length === 0) {
                        return [];
                    }

                    // Build Combo Child -> Parent lookup map across all lines in the order
                    const comboChildMap = new Map();
                    for (const l of lines) {
                        const pKey = getOrderlineKey(l);
                        if (!pKey) continue;
                        const childRefs = getComboChildRefs(l);
                        for (const cRef of childRefs) {
                            const cKeys = getOrderlineKeys(cRef);
                            for (const cKey of cKeys) {
                                comboChildMap.set(cKey, pKey);
                            }
                        }
                    }

                    const rawExtracted = lines.map((l, idx) => {
                        const matchingDomEl = domLines[idx] || null;
                        return extractLineDetails(l, matchingDomEl, pos, idx, { comboChildMap });
                    });
                    const extracted = finalizeExtractedLines(rawExtracted);

                    // ប្រសិនបើទាញបានទំនិញដែលមានឈ្មោះ និងតម្លៃត្រឹមត្រូវ ត្រឡប់វាភ្លាម
                    const validCount = extracted.filter(i => i.name && i.name !== 'Item' && (i.price > 0 || i.line_total >= 0)).length;
                    if (validCount > 0 || domLines.length === 0) {
                        return extracted;
                    }
                }
            }
        }

        // ២. Fallback: ស្រង់ពី DOM lines ផ្ទាល់
        if (domLines.length > 0) {
            const rawDom = domLines.map((el, idx) => {
                let compLine = null;
                try {
                    const comp = el.__owl__?.component;
                    compLine = comp?.props?.line || comp?.line || null;
                } catch (_) { }
                return extractLineDetails(compLine, el, pos, idx);
            });
            return finalizeExtractedLines(rawDom);
        }

        return [];
    }

    /**
     * ត្រួតពិនិត្យ និង Sync ទិន្នន័យពី Odoo POS ទៅ Production Server
     */
    function checkPOS() {
        try {
            const STORE_ID = getStoreId();
            const RESET_API = buildResetUrl(STORE_ID);

            const pos = getOdooPos();

            // ──────────────────────────────────────────────────────────
            // A. ស្រង់ Screen Name ពី Odoo JS model (ត្រឹមត្រូវបំផុត)
            // ──────────────────────────────────────────────────────────
            let screenName = '';
            try {
                if (pos) {
                    // Odoo 17/18 OWL: mainScreen is a reactive object
                    if (pos.mainScreen?.component?.name) {
                        screenName = pos.mainScreen.component.name;
                    } else if (typeof pos.mainScreen?.name === 'string') {
                        screenName = pos.mainScreen.name;
                    }
                    // Fallback: screen_data on current order
                    if (!screenName) {
                        const ord = pos.get_order?.();
                        const sd = ord?.get_screen_data?.() ?? ord?.screen_data;
                        if (sd?.name) screenName = sd.name;
                    }
                }
            } catch (_) { }

            // ──────────────────────────────────────────────────────────
            // B. DOM fallback flags (ប្រើបន្ថែម មិនលើកឡើង)
            // ──────────────────────────────────────────────────────────
            const domHasReceipt = Boolean(document.querySelector('.receipt-screen, .pos-receipt-container'));
            const domHasPayment = Boolean(document.querySelector(
                '.payment-screen, .paymentlines, .paymentmethods, .payment-methods'
            ));
            // Validate button exists AND a payment method button exists (narrow check)
            const hasValidateBtn = Boolean(document.querySelector(
                'button.validate, .button.validate, button.validation'
            ));
            const hasPaymentMethodBtn = Boolean(document.querySelector(
                '.paymentmethod, .payment-method, [data-method], .paymentmethods .button'
            ));
            const domPaymentStrict = domHasPayment || (hasValidateBtn && hasPaymentMethodBtn);

            // ──────────────────────────────────────────────────────────
            // C. ចាត់ប្រភេទ Screen (ផ្សំ JS Model + DOM Selectors)
            // ──────────────────────────────────────────────────────────
            const isPayment = screenName === 'PaymentScreen' || isPaymentScreenActive();
            const isReceipt = (screenName === 'ReceiptScreen' || (!isPayment && isReceiptScreenActive())) && !isPayment;
            const effectiveScreen = screenName || (isPayment ? 'PaymentScreen' : (isReceipt ? 'ReceiptScreen' : 'ProductScreen'));
            const stateKey = `${effectiveScreen}|${isPayment}|${isReceipt}`;
            if (stateKey !== lastScreenState) {
                lastScreenState = stateKey;
                console.log(`[POS Sync] store=${STORE_ID} screen="${effectiveScreen}" isPayment=${isPayment} isReceipt=${isReceipt}`);
            }

            // ──────────────────────────────────────────────────────────
            // D. ស្រង់ Currency ពី Odoo POS
            // ──────────────────────────────────────────────────────────
            let currency = 'USD';
            try {
                if (pos) {
                    currency = pos.currency?.name || pos.company_currency?.name || (pos.currency_id === 143 ? 'KHR' : 'USD');
                }
            } catch (_) { }

            // ──────────────────────────────────────────────────────────
            // ស្រង់ Order Reference / Tab ID (ឧ. 68002, 68003, POS-xxx)
            // ──────────────────────────────────────────────────────────
            function extractOrderRef(posObj) {
                // 1. Odoo 17/18 URL Router UUID check (/pos/ui/<id>/payment/<uuid>)
                try {
                    const path = window.location.pathname || '';
                    const uuidMatch = path.match(/\/(?:payment|order|receipt)\/([a-f0-9-]{8,})/i) ||
                                      path.match(/\/([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})/i);
                    if (uuidMatch && uuidMatch[1]) {
                        const clean = uuidMatch[1].replace(/[^a-zA-Z0-9]/g, '');
                        if (clean.length >= 6) {
                            return 'POS-' + clean.slice(0, 8);
                        }
                    }
                } catch (_) { }

                if (posObj) {
                    try {
                        const ord = posObj.get_order?.() || posObj.selectedOrder;
                        if (ord) {
                            const candidates = [
                                ord.tracking_number,
                                ord.sequence_number,
                                ord.get_name?.(),
                                ord.name,
                                ord.pos_reference,
                                ord.uid
                            ];
                            for (const c of candidates) {
                                if (c) {
                                    const s = String(c).trim();
                                    if (s && s !== '/' && s !== '-' && s !== 'false' && s !== 'undefined' && s.toLowerCase() !== 'order' && s.toLowerCase() !== 'payment') {
                                        return s;
                                    }
                                }
                            }
                        }
                    } catch (_) { }
                }
                // 2. ស្រង់ពី DOM Tab Bar ខាងលើ (ឧ. Tab "120003", "68003", "68002")
                const activeTab = document.querySelector(
                    '.order-button.selected, .select-order.selected, .order-selector .selected, .ticket-button.active, .ticket-button.highlight, .pos-rightheader .order-button'
                );
                if (activeTab) {
                    const txt = (activeTab.innerText || activeTab.textContent || '').trim();
                    if (txt && !txt.includes('+') && !txt.toLowerCase().includes('order') && txt !== '/' && txt !== '-') {
                        return txt;
                    }
                }
                const tabButtons = document.querySelectorAll('.pos-topheader button, .pos-rightheader button, .navbar button, header button, .pos-top-left button');
                for (const btn of tabButtons) {
                    const txt = (btn.innerText || btn.textContent || '').trim();
                    if (/^\d{4,}$/.test(txt)) {
                        return txt;
                    }
                }
                return '';
            }

            // ──────────────────────────────────────────────────────────
            // បាញ់ SUCCESS ទៅ Server ពេល Payment រួចរាល់
            // ──────────────────────────────────────────────────────────
            function sendPaymentSuccess(ref, totalVal, itemsList, curr) {
                if (lastKey === 'SUCCESS_SENT') return;
                lastKey = 'SUCCESS_SENT';
                console.log(`🎉 [POS Sync] Payment SUCCESS for ${ref || 'ORDER'} ($${totalVal}) → syncing to Customer Display`);

                GM_xmlhttpRequest({
                    method: 'POST',
                    url: SERVER_API,
                    headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
                    data: JSON.stringify({
                        store_id: STORE_ID,
                        register_id: REGISTER_ID || undefined,
                        name: ref || 'POS-ORDER',
                        reference: ref || 'POS-ORDER',
                        amount_total: Number(totalVal) || 0,
                        currency: curr || 'USD',
                        items: Array.isArray(itemsList) ? itemsList : [],
                        show_qr: false,
                        status: 'SUCCESS'
                    }),
                    onload: function (res) {
                        console.log('✅ [POS Sync] SUCCESS sent successfully (HTTP ' + res.status + ')');
                    },
                    onerror: function (err) {
                        console.error('❌ [POS Sync] Failed to send SUCCESS:', err);
                    }
                });

                // សម្អាត Cache ចោលទាំងអស់ដើម្បីកុំឱ្យ Order ចាស់មកវិញ
                cachedItems = [];
                cachedTotal = 0;
                cachedRef = '';
            }

            // ──────────────────────────────────────────────────────────
            // E. ពិនិត្យថា Order ស្ថិតលើ ReceiptScreen (ទូទាត់រួច)
            // ──────────────────────────────────────────────────────────
            const currentOrder = pos?.get_order?.();
            const isFinalized = Boolean(currentOrder?.finalized);
            if (isReceipt || isFinalized) {
                // 🔒 បើកំពុងរង់ចាំ QR Payment (ABA/KHQR) មិនត្រូវ reset display ទេ!
                // ទុកឱ្យ Customer display នៅតែបង្ហាញ QR → រង់ចាំ PayWay callback
                if (waitingForQRPayment) {
                    console.log('[POS Sync] ReceiptScreen active BUT still waiting for QR payment → NOT resetting display');
                    updateStatusBadge(`⏳ Waiting for QR scan...`, '#eab308');
                    return;
                }

                cachedItems = [];
                cachedTotal = 0;
                cachedRef = '';
                if (lastKey !== 'RESET_IDLE') {
                    lastKey = 'RESET_IDLE';
                    console.log('[POS Sync] ReceiptScreen / Order finalized active → resetting display to IDLE');
                    GM_xmlhttpRequest({ method: 'POST', url: RESET_API, headers: buildAuthHeaders() });
                }
                return;
            }

            // ──────────────────────────────────────────────────────────
            // F. ស្រង់ Items, Total & Order Ref
            // ──────────────────────────────────────────────────────────
            let total = extractTotal(pos);
            let items = extractItems(pos);
            const currentRef = extractOrderRef(pos);

            // ប្រសិនបើដូរ Order Tab (ឧ. ពី 68003 ទៅ 68004) -> សម្អាត Cache ចាស់ចោលភ្លាម
            if (currentRef && cachedRef && currentRef !== cachedRef) {
                console.log(`[POS Sync] New order detected: ${currentRef} (was ${cachedRef}) -> clearing cache`);
                waitingForQRPayment = false;
                cachedItems = [];
                cachedTotal = 0;
                cachedRef = currentRef;
                lastKey = '';
            }
            if (currentRef) cachedRef = currentRef;

            // ──────────────────────────────────────────────────────────
            // G. Cart Empty handling (ផ្ទាំង Register / ProductScreen)
            // ──────────────────────────────────────────────────────────
            if (!isPayment && items.length === 0) {
                // Cart ទទេលើ ProductScreen (ឧ. Order ថ្មី 68004 ឬ Cancelled)
                waitingForQRPayment = false;
                cachedItems = [];
                cachedTotal = 0;
                total = 0;

                if (lastKey !== 'RESET_IDLE') {
                    lastKey = 'RESET_IDLE';
                    console.log('[POS Sync] ProductScreen cart is empty → calling RESET to IDLE');
                    GM_xmlhttpRequest({
                        method: 'POST',
                        url: RESET_API,
                        headers: buildAuthHeaders(),
                        onload: function () {
                            console.log('✅ [POS Sync] Display reset to Welcome screen (IDLE)');
                        }
                    });
                }
                return;
            }

            // ប្រសិនបើនៅលើ PaymentScreen តែ Odoo លាក់ lines ក្នុង DOM -> ប្រើ Cache
            if (isPayment && items.length === 0) {
                if (cachedItems.length > 0) {
                    items = cachedItems;
                    if (total === 0) total = cachedTotal;
                } else {
                    return;
                }
            }

            if (items.length > 0) {
                cachedItems = items;
            }

            const modelTotal = getModelOrderTotal(pos);
            const itemsSum = items
                .filter(i => !i.is_combo_child)
                .reduce((sum, i) => sum + (Number(i.line_total) || 0), 0);

            // ប្រើតម្លៃសរុបផ្លូវការពី Odoo POS ជាអាទិភាព (កុំឱ្យ Combo/Discount បូកជាន់គ្នា)
            if (modelTotal !== null && modelTotal >= 0) {
                total = modelTotal;
            } else if (itemsSum > 0 && total === 0) {
                total = Math.round(itemsSum * 100) / 100;
            }
            if (total > 0) cachedTotal = total;

            // បើគ្មានទំនិញទាំងស្រុង ត្រូវ Reset ត្រឡប់ទៅ IDLE ភ្លាម
            if (items.length === 0) {
                cachedItems = [];
                cachedTotal = 0;
                if (lastKey !== 'RESET_IDLE') {
                    lastKey = 'RESET_IDLE';
                    console.log('🔄 [POS Sync] No items → calling RESET');
                    updateStatusBadge(`POS: ${STORE_ID} (Idle)`, '#94a3b8');
                    GM_xmlhttpRequest({ method: 'POST', url: RESET_API, headers: buildAuthHeaders() });
                }
                return;
            }

            // ──────────────────────────────────────────────────────────
            // H. ស្រង់ Payment Methods & ចំនួនទឹកប្រាក់ QR (Split Payment Support)
            // ──────────────────────────────────────────────────────────
            const paymentInfo = isPayment ? extractPaymentInfo(pos, total) : { hasQRPayment: false, qrAmount: 0, totalPaid: 0, lines: [] };
            // បង្ហាញ QR លុះត្រាតែ Cashier ស្ថិតលើ PaymentScreen ហើយបានជ្រើសរើស ABA/KHQR Payment Method ជាមួយចំនួនទឹកប្រាក់ > 0
            const showQR = isPayment && paymentInfo.hasQRPayment && paymentInfo.qrAmount > 0;
            const qrAmount = showQR ? paymentInfo.qrAmount : 0;

            if (!cachedRef && currentRef && currentRef !== '/' && currentRef !== '-') {
                cachedRef = currentRef;
            }
            if (!cachedRef) {
                cachedRef = 'POS-' + Math.floor(1000 + Math.random() * 9000);
            }
            const orderRef = currentRef || cachedRef;
            const itemsKey = items.map(i => {
                const imgSig = i.image ? `${i.image.length}:${i.image.slice(-12)}` : '0';
                const roleSig = i.is_combo_child ? 'c' : (i.is_combo_parent ? 'p' : 'n');
                return `${i.name}_${i.qty}_${i.price}_${i.line_total}_${roleSig}_${imgSig}`;
            }).join('|');
            const key = `${STORE_ID}|${total}|${qrAmount}|${showQR}|${itemsKey}|${orderRef}|${currency}`;

            if (items.length > 0 && key !== lastKey) {
                lastKey = key;

                const payload = {
                    store_id: STORE_ID,
                    register_id: REGISTER_ID || undefined,
                    name: orderRef,
                    reference: orderRef,
                    amount_total: total,
                    qr_amount: qrAmount,
                    currency: currency,
                    items: items,
                    show_qr: showQR,
                    status: 'ACTIVE'
                };

                console.log(`⚡ [POS Sync] store=${STORE_ID} showQR=${showQR} total=$${total} qrAmount=$${qrAmount} items=${items.length} curr=${currency} ref=${orderRef}`);
                updateStatusBadge(`Syncing $${total.toFixed(2)}${showQR ? ` (QR: $${qrAmount.toFixed(2)})` : ''}...`, '#eab308');

                GM_xmlhttpRequest({
                    method: 'POST',
                    url: SERVER_API,
                    headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
                    data: JSON.stringify(payload),
                    onload: function (res) {
                        if (res.status >= 400) {
                            console.error('❌ [POS Sync] HTTP ' + res.status + ':', res.responseText);
                            updateStatusBadge(`Sync Error (HTTP ${res.status})`, '#ef4444');
                            lastKey = ''; // Reset so it retries automatically on next interval
                        } else {
                            let resData = null;
                            try { resData = JSON.parse(res.responseText); } catch (_) { }
                            const tranId = resData?.tran_id || '';
                            if (tranId) {
                                console.log(`%c💳 [ABA Tran ID] ${tranId} | Ref: ${payload.reference || 'Order'}`, 'background:#005a9c;color:#fff;font-weight:bold;padding:2px 8px;border-radius:3px;');
                            }
                            console.log('✅ [POS Sync] Synced successfully to Server (HTTP ' + res.status + ')');
                            updateStatusBadge(`🟢 ${STORE_ID} | $${total.toFixed(2)}${showQR ? ` (QR: $${qrAmount.toFixed(2)})` : ''}`, '#22c55e');
                        }
                    },
                    onerror: function (err) {
                        console.error('❌ [POS Sync] Sync failed:', err);
                        updateStatusBadge('Sync Connection Failed', '#ef4444');
                        lastKey = ''; // Reset so it retries automatically on next interval
                    }
                });
            }
        } catch (err) {
            console.error('[POS Sync Error]', err);
        }
    }

    /**
     * ត្រួតពិនិត្យឈ្មោះ Payment Method ថាជា ABA / KHQR / PayWay ឬអត់
     * បញ្ជាក់៖ មិនរាប់បញ្ចូល Cash និង ACLEDA ដាច់ខាត!
     */
    function isQRPaymentMethodName(name) {
        if (!name) return false;
        const s = String(name).toLowerCase().trim();
        if (s.includes('cash') || s.includes('acleda')) return false;
        return s.includes('aba') || s.includes('khqr') || s.includes('payway') || s.includes('bakong');
    }

    /**
     * ស្រង់ឈ្មោះ Payment Method ពី Odoo Paymentline ឱ្យបានត្រឹមត្រូវគ្រប់ករណី
     */
    function extractPaymentMethodName(pl) {
        if (!pl) return '';
        // 1. pl.payment_method object
        const m = pl.payment_method || (typeof pl.get_payment_method === 'function' ? pl.get_payment_method() : null);
        if (m) {
            const name = m.name || m.display_name || m.title;
            if (name) return String(name);
        }
        // 2. Direct string name on line
        if (pl.name && typeof pl.name === 'string' && pl.name.toLowerCase() !== 'paymentline') {
            return pl.name;
        }
        // 3. Many2one array tuple [id, name]
        if (Array.isArray(pl.payment_method_id) && pl.payment_method_id[1]) {
            return String(pl.payment_method_id[1]);
        }
        if (pl.payment_method_id && typeof pl.payment_method_id === 'object') {
            const name = pl.payment_method_id.name || pl.payment_method_id.display_name;
            if (name) return String(name);
        }
        // 4. Lookup integer ID in pos.payment_methods
        try {
            const pos = getOdooPos();
            const id = typeof pl.payment_method_id === 'number' ? pl.payment_method_id : (m?.id);
            if (pos && id) {
                const found = pos.payment_methods?.find?.(item => item.id === id) ||
                    pos.models?.['pos.payment.method']?.get?.(id);
                if (found?.name) return String(found.name);
            }
        } catch (_) { }
        return '';
    }

    /**
     * ស្រង់ទិន្នន័យពី Payment Lines ទាំងអស់ (គាំទ្រ Split Payment: Cash + ABA, ACLEDA + ABA, etc.)
     * ត្រឡប់ { hasQRPayment, qrAmount, totalPaid, lines }
     */
    function extractPaymentInfo(pos, orderTotal = 0) {
        let hasQRPayment = false;
        let qrAmount = 0;
        let totalPaid = 0;
        const allLines = [];

        // ១. ស្កេនពី DOM Payment Lines (ស្វែងរកជួរ Line ក្នុង DOM គ្រប់ Version Odoo)
        try {
            const candidateLines = document.querySelectorAll(
                '.paymentlines > .paymentline, .paymentlines .paymentline, ' +
                '.payment-lines > .payment-line, .payment-lines .payment-line, ' +
                '.paymentlines > div, .payment-lines > div, ' +
                '.paymentlines-container > div, .paymentlines-container .paymentline, ' +
                '[class*="paymentline"], [class*="payment-line"]'
            );

            for (const el of candidateLines) {
                // ការពារកុំឱ្យចាប់យក Parent Container (.paymentlines)
                if (el.querySelector('.paymentline, .payment-line')) continue;
                if (el.classList.contains('paymentlines') || el.classList.contains('paymentlines-container')) continue;
                // មិនចាប់ប៊ូតុងខាងឆ្វេង
                if (el.closest('.paymentmethods, .payment-methods, .payment-methods-list')) continue;

                const lineText = (el.innerText || el.textContent || '').trim();
                if (!lineText) continue;

                // ពិនិត្យប្រភេទ Method
                const lower = lineText.toLowerCase();
                const isCash = lower.includes('cash') || lower.includes('លុយសុទ្ធ');
                const isAcleda = lower.includes('acleda');
                const isQR = !isCash && !isAcleda && (lower.includes('aba') || lower.includes('khqr') || lower.includes('payway') || lower.includes('bakong'));

                // ស្រង់តម្លៃពី DOM Line
                let amt = 0;
                const inputEl = el.querySelector('input');
                if (inputEl && inputEl.value) {
                    const valNum = parseFloat(inputEl.value.replace(/,/g, ''));
                    if (!isNaN(valNum) && valNum > 0) amt = valNum;
                }
                if (!amt) {
                    const amtEl = el.querySelector('.payment-amount, .amount, .col-amount, .value');
                    if (amtEl) {
                        const m = (amtEl.innerText || '').match(/\$\s*([\d,]+\.?\d*)/) || (amtEl.innerText || '').match(/([\d,]+\.\d{2})/);
                        if (m) amt = parseFloat((m[1] || m[0]).replace(/,/g, ''));
                    }
                }
                if (!amt) {
                    const m = lineText.match(/\$\s*([\d,]+\.?\d*)/) || lineText.match(/([\d,]+\.\d{2})/);
                    if (m) amt = parseFloat((m[1] || m[0]).replace(/,/g, ''));
                }

                amt = Number(amt) || 0;
                if (amt > 0 || isQR) {
                    allLines.push({ text: lineText.split('\n')[0], amount: amt, isQR });
                    totalPaid += amt;
                    if (isQR && (amt > 0 || orderTotal > 0)) {
                        hasQRPayment = true;
                        qrAmount += (amt > 0 ? amt : orderTotal);
                    }
                }
            }
        } catch (err) {
            console.warn('[POS Sync] Error reading paymentlines from DOM:', err);
        }

        // ២. ផ្សំជាមួយ Odoo POS JS Object (Model) ប្រសិនបើ DOM រកមិនឃើញ
        if (!hasQRPayment && pos) {
            try {
                const order = pos.get_order?.() || pos.getOrder?.() || pos.selectedOrder || pos.currentOrder;
                if (order) {
                    const rawLines = order.get_paymentlines?.() || order.payment_lines || order.paymentlines || order.paymentLines || order.payment_ids || [];
                    const lines = Array.isArray(rawLines) ? rawLines : (rawLines && typeof rawLines.length === 'number' ? Array.from(rawLines) : []);

                    for (const pl of lines) {
                        const name = extractPaymentMethodName(pl);
                        let amt = 0;
                        if (typeof pl.get_amount === 'function') {
                            try { amt = pl.get_amount(); } catch (_) { }
                        }
                        if (!amt && pl.amount !== undefined) {
                            amt = Number(pl.amount);
                        }
                        amt = Number(amt) || 0;

                        const isQR = isQRPaymentMethodName(name);
                        if (amt > 0 || isQR) {
                            allLines.push({ text: name, amount: amt, isQR });
                            totalPaid += amt;
                            if (isQR && (amt > 0 || orderTotal > 0)) {
                                hasQRPayment = true;
                                qrAmount += (amt > 0 ? amt : orderTotal);
                            }
                        }
                    }
                }
            } catch (err) {
                console.warn('[POS Sync] Error reading paymentlines from POS JS model:', err);
            }
        }

        // ៣. Direct Visual Fallback សម្រាប់ Odoo 18 (ស្កេន text លើ Payment Area ទាំងមូល)
        if (!hasQRPayment) {
            try {
                const payArea = document.querySelector('.paymentlines, .payment-lines, .paymentlines-container, .payment-screen, [class*="payment-screen"]') || document.body;
                const payElements = payArea.querySelectorAll('div, li, tr, span, p');
                for (const el of payElements) {
                    if (el.children.length > 4) continue;
                    if (el.closest('.paymentmethods, .payment-methods, .payment-methods-list')) continue;

                    const t = (el.innerText || el.textContent || '').trim();
                    if (!t) continue;
                    const lower = t.toLowerCase();
                    if ((lower.includes('aba') || lower.includes('khqr') || lower.includes('payway')) && !lower.includes('acleda') && !lower.includes('cash')) {
                        hasQRPayment = true;
                        let lineAmt = 0;
                        const m = t.match(/\$\s*([\d,]+\.?\d*)/) || t.match(/([\d,]+\.\d{2})/);
                        if (m) lineAmt = parseFloat((m[1] || m[0]).replace(/,/g, ''));
                        if (!lineAmt || lineAmt <= 0) lineAmt = orderTotal;
                        qrAmount = lineAmt;
                        allLines.push({ text: t.split('\n')[0], amount: qrAmount, isQR: true });
                        break;
                    }
                }
            } catch (_) { }
        }

        // ៤. ពិនិត្យប៊ូតុង Payment Method ណាដែលកំពុង Active / Selected
        if (!hasQRPayment) {
            try {
                const activeMethodBtn = document.querySelector(
                    '.paymentmethod.selected, .payment-method.selected, ' +
                    '.paymentmethod.active, .payment-method.active, ' +
                    '.paymentmethods .button.active, .paymentmethods .button.selected, ' +
                    '.paymentmethods .highlight, .payment-method.highlight'
                );
                if (activeMethodBtn) {
                    const btnTxt = (activeMethodBtn.innerText || activeMethodBtn.textContent || '').toLowerCase();
                    if ((btnTxt.includes('aba') || btnTxt.includes('khqr')) && !btnTxt.includes('acleda') && !btnTxt.includes('cash')) {
                        hasQRPayment = true;
                        qrAmount = orderTotal;
                    }
                }
            } catch (_) { }
        }

        // ៥. ពិនិត្យ Text លើ Body ទាំងមូលស្វែងរកបន្ទាត់ Payment Line របស់ Odoo 18 (ឧ. "ABA KHQR (KS2) $ 0.68 x")
        if (!hasQRPayment) {
            try {
                const bodyText = document.body.innerText || '';
                const m = bodyText.match(/ABA\s*KHQR[^\n]*?(?:[\$៛]|KHR|USD)\s*([\d,]+\.?\d*)/i);
                if (m && m[1]) {
                    hasQRPayment = true;
                    let lineAmt = parseFloat((m[1] || '').replace(/,/g, ''));
                    if (!lineAmt || lineAmt <= 0) lineAmt = orderTotal;
                    qrAmount = lineAmt;
                    allLines.push({ text: m[0], amount: qrAmount, isQR: true });
                }
            } catch (_) { }
        }

        // ៥. ប្រសិនបើមានតែ ABA មួយគត់ (គ្មាន Cash, គ្មាន ACLEDA) គឺត្រូវគិតថ្លៃសរុបនៃ Order ទាំងមូល
        const nonQRLines = allLines.filter(l => !l.isQR && l.amount > 0);
        if (hasQRPayment && nonQRLines.length === 0 && orderTotal > 0) {
            qrAmount = orderTotal;
        }

        // ៦. Safety Guard: ចំនួនទឹកប្រាក់ QR មិនអាចធំជាង Order Total ជាដាច់ខាត!
        if (orderTotal > 0 && qrAmount > orderTotal) {
            console.warn(`[POS Sync] Clamping qrAmount ($${qrAmount}) to order total ($${orderTotal})`);
            qrAmount = orderTotal;
        }

        qrAmount = Math.round(qrAmount * 100) / 100;
        totalPaid = Math.round(totalPaid * 100) / 100;

        return {
            hasQRPayment,
            qrAmount,
            totalPaid,
            lines: allLines
        };
    }

    /**
     * ត្រួតពិនិត្យថា Payment Method ដែលកំពុងជ្រើសរើសជា ABA/KHQR ឬអត់
     */
    function isActivePaymentMethodQR() {
        const info = extractPaymentInfo(getOdooPos(), cachedTotal || 0);
        return Boolean(info.hasQRPayment && info.qrAmount > 0);
    }

    // Track if we're waiting for QR payment confirmation (block reset until PayWay confirms)
    let waitingForQRPayment = false;

    // ពិនិត្យរៀងរាល់ 250ms
    setInterval(checkPOS, 250);

    // ចាប់ Event Click ដើម្បី Sync ភ្លាមៗ (ចុច Payment, Validate, Numpad, New Order, etc.)
    document.addEventListener('click', function (e) {
        const target = e.target;
        const txt = (target?.innerText || target?.textContent || '').trim().toLowerCase();

        // ត្រូវពិនិត្យថាពិតជាប៊ូតុង Validate លើ Payment Screen (មិនចាប់ប៊ូតុង Payment លើ ProductScreen ទេ!)
        const validateBtn = target?.closest?.('.payment-screen button.validate, .payment-screen .button.validate, .payment-screen button.validation, button.validate, .button.validate');
        const isValidateClick = Boolean(validateBtn) || (isPaymentScreenActive() && (txt === 'validate' || txt.includes('validate')));

        // ប្រសិនបើចុចលើប៊ូតុង Validate
        if (isValidateClick) {
            const isQRPayment = isActivePaymentMethodQR();

            if (isQRPayment) {
                // 🔒 Payment method មាន ABA/KHQR → មិនត្រូវ reset display ទេ!
                // ត្រូវរង់ចាំអតិថិជនស្កេន QR សិន → PayWay callback ផ្ញើ SUCCESS មក
                console.log('🖱️ [POS Sync] Validate clicked BUT payment includes ABA/KHQR → keeping QR displayed, waiting for PayWay callback...');
                waitingForQRPayment = true;
                updateStatusBadge(`⏳ Waiting for QR scan...`, '#eab308');
            } else {
                // 💵 Payment method គ្មាន ABA (Cash ឬ ACLEDA 100%) → Reset display ភ្លាម
                console.log('🖱️ [POS Sync] Validate button clicked (Non-QR payment) → resetting display to IDLE');
                waitingForQRPayment = false;
                try {
                    cachedItems = [];
                    cachedTotal = 0;
                    cachedRef = '';
                    lastKey = 'RESET_IDLE';
                    updateStatusBadge(`Payment Complete (Idle)`, '#94a3b8');

                    // Call authenticated POST reset immediately so Customer Display returns to IDLE
                    GM_xmlhttpRequest({
                        method: 'POST',
                        url: buildResetUrl(getStoreId()),
                        headers: buildAuthHeaders()
                    });
                } catch (_) { }
            }
        }

        // ចុចលើប៊ូតុង New Order (+) ឬដូរ Order Tab
        const newOrderBtn = target?.closest?.('.new-order, .order-button, .ticket-button, button.next');
        if (newOrderBtn || txt.includes('new order') || txt === '+') {
            waitingForQRPayment = false;
            cachedItems = [];
            cachedTotal = 0;
            cachedRef = '';
            lastKey = '';
        }

        // ត្រួតពិនិត្យភ្លាមៗពេលចុចលើ Payment Method, Numpad, Pad, ឬប៊ូតុងផ្សេងៗ
        setTimeout(checkPOS, 50);
        setTimeout(checkPOS, 200);
        setTimeout(checkPOS, 450);
    });

    // ចាប់ Event Keyup / Input ពេល Cashier វាយលេខលើ Numpad / Keyboard
    document.addEventListener('keyup', function () {
        if (isPaymentScreenActive()) {
            setTimeout(checkPOS, 100);
            setTimeout(checkPOS, 350);
        }
    });

})();
