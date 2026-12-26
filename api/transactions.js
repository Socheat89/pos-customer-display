/**
 * api/transactions.js
 * -------------------
 * Authenticated API endpoint to investigate, query, export, and manually verify transactions.
 * Protected by ADMIN_API_KEY / API_SECRET_KEY (or store-scoped DEVICE_TOKEN_<STORE>).
 */

import {
  getTransaction,
  searchTransactions,
  recordTransactionEvent
} from './transactionLogger.js';
import { checkPaywayTransaction } from './paywayPoller.js';
import {
  csvEscape,
  isAdminAuthorized,
  redactSecrets,
  resolveCanonicalStoreId
} from './security.js';

export default async function handler(req, res) {
  if (req.method === 'OPTIONS') return res.status(204).end();

  // Require authentication for transaction audit data & CSV export
  const auth = isAdminAuthorized(req);
  if (!auth.ok) {
    return res.status(auth.status).json({ success: false, error: auth.error });
  }

  // POST: Action handlers (e.g. manual verification against ABA PayWay)
  if (req.method === 'POST') {
    try {
      const payload = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
      const action = payload.action || 'verify';

      if (action === 'verify') {
        const tranId = String(payload.tran_id || payload.tranId || '').trim();
        const storeId = payload.store_id || payload.store ? resolveCanonicalStoreId(payload.store_id || payload.store) : null;

        if (!tranId) {
          return res.status(400).json({ error: 'Missing tran_id to verify' });
        }

        console.log(`[transactions:verify] Manual verify requested for tran_id=${tranId}`);
        const isPaid = await checkPaywayTransaction(tranId, storeId);

        await recordTransactionEvent({
          tranId,
          event: 'MANUAL_VERIFY',
          status: isPaid ? 'SUCCESS' : null,
          message: isPaid
            ? 'Manual check with ABA confirmed payment as SUCCESS / APPROVED'
            : 'Manual check with ABA returned not yet paid / pending',
          details: { verified_at: new Date().toISOString(), is_paid: isPaid }
        });

        const updatedTx = await getTransaction(tranId);

        return res.status(200).json({
          success: true,
          is_paid: isPaid,
          status: isPaid ? 'SUCCESS' : (updatedTx?.status || 'PENDING'),
          transaction: redactSecrets(updatedTx)
        });
      }

      return res.status(400).json({ error: `Unknown action: ${action}` });
    } catch (err) {
      console.error('[transactions:error] POST error:', err.message);
      return res.status(500).json({ error: 'Internal Server Error' });
    }
  }

  // GET: Query transactions
  if (req.method === 'GET') {
    try {
      const {
        tran_id,
        tranId,
        ref,
        reference,
        q,
        query,
        store,
        store_id,
        status,
        limit,
        offset,
        export: exportType
      } = req.query || {};

      const requestedStore = store || store_id || '';
      const canonicalStore = requestedStore ? resolveCanonicalStoreId(requestedStore) : '';
      if (requestedStore && !canonicalStore) {
        return res.status(400).json({ success: false, error: 'Invalid store filter.' });
      }

      const searchParams = {
        tranId: String(tran_id || tranId || '').trim(),
        reference: String(ref || reference || '').trim(),
        query: String(q || query || '').trim(),
        storeId: canonicalStore || '',
        status: String(status || '').trim(),
        limit: Math.min(Math.max(Number(limit || 50), 1), 200),
        offset: Math.max(Number(offset || 0), 0)
      };

      if (searchParams.tranId && !searchParams.reference && !searchParams.query) {
        const tx = await getTransaction(searchParams.tranId);
        if (!tx) {
          return res.status(404).json({
            success: false,
            message: `Transaction not found for tran_id: ${searchParams.tranId}`,
            tran_id: searchParams.tranId
          });
        }
        return res.status(200).json({
          success: true,
          transaction: redactSecrets(tx)
        });
      }

      const results = await searchTransactions(searchParams);

      if (exportType === 'csv') {
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', 'attachment; filename="payway-transactions.csv"');

        const headers = ['Created At', 'Tran ID', 'Reference', 'Store', 'Outlet', 'Amount', 'Currency', 'Status', 'Paid At', 'Merchant ID'];
        const rows = (results.results || []).map(t => [
          csvEscape(t.created_at || ''),
          csvEscape(t.tran_id || ''),
          csvEscape(t.reference || ''),
          csvEscape(t.store_id || ''),
          csvEscape(t.outlet || ''),
          csvEscape(t.amount || 0),
          csvEscape(t.currency || 'USD'),
          csvEscape(t.status || 'PENDING'),
          csvEscape(t.paid_at || ''),
          csvEscape(t.merchant_id || '')
        ]);

        const csvContent = [headers.join(','), ...rows.map(r => r.join(','))].join('\n');
        return res.status(200).send(csvContent);
      }

      return res.status(200).json({
        success: true,
        total: results.total,
        offset: results.offset,
        limit: results.limit,
        results: redactSecrets(results.results || [])
      });
    } catch (err) {
      console.error('[transactions:error] GET error:', err.message);
      return res.status(500).json({ error: 'Internal Server Error' });
    }
  }

  res.setHeader('Allow', 'GET, POST, OPTIONS');
  return res.status(405).json({ error: 'Method Not Allowed' });
}
