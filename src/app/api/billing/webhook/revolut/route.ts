import crypto from 'crypto';
import { query } from '@/lib/db';
import { resolveSecretKey } from '@/lib/config/secret';
import { NextResponse } from 'next/server';

// Verify the webhook signature header against the raw request body using
// the shared webhook secret (NEXUS_SECRET_KEY, resolved through the
// project's fail-closed secret resolver). Fails closed: a missing, blank,
// or placeholder secret makes resolveSecretKey throw, and a missing or
// mismatched signature header is rejected.
function verifySignature(rawBody: string, signatureHeader: string | null): boolean {
  if (!signatureHeader) return false;
  const secret = resolveSecretKey();
  const expected = crypto
    .createHmac('sha256', secret)
    .update(rawBody)
    .digest('hex');
  const provided = signatureHeader.trim().replace(/^sha256=/i, '').toLowerCase();
  if (!/^[0-9a-f]+$/.test(provided) || provided.length !== expected.length) {
    return false;
  }
  return crypto.timingSafeEqual(
    Buffer.from(provided, 'hex'),
    Buffer.from(expected, 'hex')
  );
}

// POST /api/billing/webhook/revolut - Handle Revolut webhook
export async function POST(request: Request) {
  try {
    // Verify the signature against the raw body before parsing or acting
    // on it, so an unauthenticated caller cannot forge payment events.
    const rawBody = await request.text();
    if (!verifySignature(rawBody, request.headers.get('revolut-signature'))) {
      return NextResponse.json(
        { error: 'Invalid webhook signature' },
        { status: 401 }
      );
    }

    const body = JSON.parse(rawBody);
    
    // Handle different event types
    const eventType = body.event;
    const eventData = body.data || body;
    
    switch (eventType) {
      case 'payment_completed':
      case 'order_completed':
        // Update payment status
        await query(
          `UPDATE payments 
           SET status = 'completed', 
               revolut_payment_id = $1,
               updated_at = NOW()
           WHERE revolut_order_id = $2`,
          [eventData.payment_id || eventData.id, eventData.order_id]
        );
        
        // Get payment details with metadata
        const paymentResult = await query(
          `SELECT * FROM payments WHERE revolut_order_id = $1`,
          [eventData.order_id]
        );
        
        const payment = paymentResult.rows[0];
        
        if (payment?.metadata) {
          let metadata = payment.metadata;
          // Handle metadata as either JSON object or string
          if (typeof metadata === 'string') {
            try {
              metadata = JSON.parse(metadata);
            } catch {
              metadata = {};
            }
          }
          
          if (metadata.package_id) {
            // Derive the credit amount from the server-side package
            // record instead of trusting the value carried in the
            // payment metadata, and only grant a positive finite number.
            const packageResult = await query(
              `SELECT credits_amount FROM credit_packages WHERE id = $1`,
              [metadata.package_id]
            );
            const credits = Number(packageResult.rows[0]?.credits_amount);

            if (Number.isFinite(credits) && credits > 0) {
              // Add credits to user balance
              await query(
                `INSERT INTO user_credits (user_id, credits_balance, total_earned, updated_at)
                 VALUES ($1, $2, $2, NOW())
                 ON CONFLICT (user_id) 
                 DO UPDATE SET 
                   credits_balance = user_credits.credits_balance + $2,
                   total_earned = user_credits.total_earned + $2,
                   updated_at = NOW()`,
                [payment.user_id, credits]
              );
            } else {
              console.warn(
                'Webhook: skipping credit grant for package',
                metadata.package_id,
                'with invalid credits_amount:',
                packageResult.rows[0]?.credits_amount
              );
            }
          }
        }
        break;
        
      case 'payment_failed':
      case 'order_failed':
        // Update payment status to failed
        await query(
          `UPDATE payments 
           SET status = 'failed', updated_at = NOW()
           WHERE revolut_order_id = $1`,
          [eventData.order_id]
        );
        break;
        
      default:
        console.log('Unhandled webhook event:', eventType);
    }
    
    return NextResponse.json({ received: true });
  } catch (error) {
    console.error('Webhook error:', error);
    return NextResponse.json({ error: 'Webhook processing failed' }, { status: 500 });
  }
}
