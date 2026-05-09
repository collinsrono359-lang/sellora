import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import { createHmac } from 'https://deno.land/std@0.208.0/crypto/crypto.ts'

const BOOST_DURATION_DAYS: Record<string, number> = {
  boost_bronze: 3,
  boost_silver: 7,
  boost_gold: 14,
}

interface OrderRow {
  id: string
  user_id: string
  status: string
  purpose: string
  metadata: Record<string, unknown> | null
}

interface VerifyResponse {
  status: boolean
  message: string
  data?: {
    id: number
    status: string
    reference: string
    amount: number
    currency: string
    channel: string
    paid_at: string | null
    created_at: string
    metadata: Record<string, unknown> | null
    gateway_response: string
    authorization?: {
      authorization_code: string
      card_type: string
      last4: string
      bank: string
    }
  }
}

function mapPaystackStatus(
  status: string
): 'pending' | 'completed' | 'failed' | 'cancelled' | 'reversed' {
  switch (status) {
    case 'success':
      return 'completed'
    case 'failed':
      return 'failed'
    case 'abandoned':
      return 'cancelled'
    case 'reversed':
      return 'reversed'
    default:
      return 'pending'
  }
}

async function verifyTransaction(reference: string): Promise<VerifyResponse> {
  const secretKey = Deno.env.get('PAYSTACK_SECRET_KEY')
  if (!secretKey) throw new Error('Missing PAYSTACK_SECRET_KEY')

  const res = await fetch(`https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`, {
    headers: {
      Authorization: `Bearer ${secretKey}`,
    },
  })
  return await res.json() as VerifyResponse
}

async function fulfillBenefits(reference: string, supabaseAdmin: any) {
  const { data: row } = await supabaseAdmin
    .from('payment_orders')
    .select('id,user_id,status,purpose,metadata')
    .eq('merchant_reference', reference)
    .maybeSingle()

  const order = row as OrderRow | null
  if (!order || order.status !== 'completed') return

  const meta = (order.metadata ?? {}) as Record<string, unknown>
  const tierId = typeof meta.tier_id === 'string' ? meta.tier_id : null

  if (order.purpose === 'boost_product') {
    const productId = typeof meta.product_id === 'string' ? meta.product_id : null
    if (!productId || !tierId) return
    const days = BOOST_DURATION_DAYS[tierId] ?? 7
    const expires = new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString()
    await supabaseAdmin
      .from('products')
      .update({ boosted: true, boost_tier: tierId, boost_expires_at: expires })
      .eq('id', productId)
      .eq('seller_id', order.user_id)
    await supabaseAdmin.from('notifications').insert([{
      user_id: order.user_id,
      category: 'promotions',
      title: 'Boost activated 🚀',
      body: `Your product is now boosted for ${days} days.`,
      link: `/product/${productId}`,
    }])
    return
  }

  if (order.purpose === 'verification') {
    await supabaseAdmin
      .from('profiles')
      .update({ verified: true, verified_tier: tierId, verified_at: new Date().toISOString() })
      .eq('user_id', order.user_id)
    await supabaseAdmin.from('notifications').insert([{
      user_id: order.user_id,
      category: 'account',
      title: 'Verification active ✅',
      body: 'Your account is now verified. Enjoy the perks!',
      link: '/dashboard',
    }])
  }
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') {
    return new Response('Method not allowed', { status: 405 })
  }

  const secret = Deno.env.get('PAYSTACK_SECRET_KEY')
  if (!secret) {
    console.error('PAYSTACK_SECRET_KEY not set')
    return new Response('Server misconfigured', { status: 500 })
  }

  const body = await req.text()
  const signature = req.headers.get('x-paystack-signature')

  // Create HMAC for signature verification
  const encoder = new TextEncoder()
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-512' },
    false,
    ['sign']
  )
  const signatureBytes = await crypto.subtle.sign('HMAC', key, encoder.encode(body))
  const hash = Array.from(new Uint8Array(signatureBytes))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('')

  if (signature !== hash) {
    return new Response('Invalid signature', { status: 401 })
  }

  let event: { event: string; data: { reference?: string; status?: string } }
  try {
    event = JSON.parse(body)
  } catch {
    return new Response('Invalid JSON', { status: 400 })
  }

  if (event.event === 'charge.success' && event.data.reference) {
    const reference = event.data.reference

    const supabaseAdmin = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''
    )

    try {
      // Always verify server-side
      const result = await verifyTransaction(reference)
      if (result.data) {
        const mapped = mapPaystackStatus(result.data.status)
        await supabaseAdmin
          .from('payment_orders')
          .update({
            status: mapped,
            payment_method: result.data.channel ?? null,
            confirmation_code: result.data.authorization?.authorization_code ?? null,
            raw_status_response: result as never,
          })
          .eq('merchant_reference', reference)

        if (mapped === 'completed') {
          await fulfillBenefits(reference, supabaseAdmin).catch((e) => console.error('fulfillBenefits error:', e))
        }
      }
    } catch (err) {
      console.error('Webhook verify error:', err)
    }
  }

  return new Response('ok', { status: 200 })
})