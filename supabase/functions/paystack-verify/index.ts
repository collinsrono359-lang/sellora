import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'

interface VerifyResponse {
  status: boolean
  message: string
  data?: {
    id: number
    status: string // 'success' | 'failed' | 'abandoned' | 'reversed'
    reference: string
    amount: number
    currency: string
    channel: string // 'card' | 'bank' | 'mobile_money' | etc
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

Deno.serve(async (req) => {
  if (req.method !== 'GET') {
    return new Response('Method not allowed', { status: 405 })
  }

  try {
    const auth = req.headers.get('authorization')
    if (!auth?.startsWith('Bearer ')) {
      return Response.json({ error: 'Unauthorized' }, { status: 401 })
    }
    const token = auth.slice(7)

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_ANON_KEY') ?? '',
      { global: { headers: { Authorization: `Bearer ${token}` } } }
    )

    const { data: { user }, error: authErr } = await supabase.auth.getUser(token)
    if (authErr || !user) {
      return Response.json({ error: 'Invalid token' }, { status: 401 })
    }
    const userId = user.id

    // Create admin client for server operations
    const supabaseAdmin = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''
    )

    const url = new URL(req.url)
    const reference = url.searchParams.get('reference')
    if (!reference) {
      return Response.json({ error: 'Missing reference' }, { status: 400 })
    }

    const { data: order } = await supabaseAdmin
      .from('payment_orders')
      .select('*')
      .eq('user_id', userId)
      .eq('merchant_reference', reference)
      .maybeSingle()

    if (!order) {
      return Response.json({ error: 'Order not found' }, { status: 404 })
    }

    try {
      const result = await verifyTransaction(reference)
      if (!result.data) {
        return Response.json({ status: order.status, order, error: 'Verification failed' }, { status: 502 })
      }

      const mapped = mapPaystackStatus(result.data.status)
      const { data: updated } = await supabaseAdmin
        .from('payment_orders')
        .update({
          status: mapped,
          payment_method: result.data.channel ?? order.payment_method,
          confirmation_code: result.data.authorization?.authorization_code ?? order.confirmation_code,
          raw_status_response: result as never,
        })
        .eq('id', order.id)
        .select('*')
        .maybeSingle()

      return Response.json({ status: mapped, order: updated || order })
    } catch (err) {
      console.error('Paystack verify error:', err)
      return Response.json({ status: order.status, order, error: 'Verification failed' }, { status: 502 })
    }
  } catch (err) {
    console.error('Paystack verify error:', err)
    return Response.json({ error: 'Server error' }, { status: 500 })
  }
})