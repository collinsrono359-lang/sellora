import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'

interface InitiateBody {
  amount: number
  currency?: string
  description: string
  purpose?: 'boost_product' | 'verification' | 'subscription' | 'other'
  metadata?: Record<string, unknown>
  phone?: string
  email?: string
  first_name?: string
  last_name?: string
}

interface InitializeResponse {
  status: boolean
  message: string
  data?: {
    authorization_url: string
    access_code: string
    reference: string
  }
}

async function initializeTransaction(params: {
  email: string
  amount: number // in kobo (smallest currency unit)
  currency?: string
  reference: string
  callback_url: string
  metadata?: Record<string, unknown>
}): Promise<InitializeResponse> {
  const secretKey = Deno.env.get('PAYSTACK_SECRET_KEY')
  if (!secretKey) throw new Error('Missing PAYSTACK_SECRET_KEY')

  const res = await fetch('https://api.paystack.co/transaction/initialize', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${secretKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      email: params.email,
      amount: params.amount,
      currency: params.currency || 'KES',
      reference: params.reference,
      callback_url: params.callback_url,
      metadata: params.metadata || {},
    }),
  })
  return await res.json() as InitializeResponse
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') {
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

    const body = await req.json() as InitiateBody
    if (!body.amount || body.amount <= 0 || !body.description) {
      return Response.json({ error: 'Invalid amount or description' }, { status: 400 })
    }
    if (body.amount > 1_000_000) {
      return Response.json({ error: 'Amount too large' }, { status: 400 })
    }

    const { data: prof } = await supabaseAdmin
      .from('profiles')
      .select('display_name,country')
      .eq('user_id', userId)
      .maybeSingle()
    if (!prof?.display_name || !prof?.country) {
      return Response.json(
        { error: 'Please complete your profile (name and verified location) before paying.' },
        { status: 400 }
      )
    }

    const origin = new URL(req.url).origin
    const callbackUrl = `${origin}/payment/return`
    const merchantReference = `SLR-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`

    // Paystack amount is in smallest currency unit (cents/kobo)
    const amountInSmallestUnit = Math.round(body.amount * 100)

    const { error: insertErr } = await supabaseAdmin.from('payment_orders').insert({
      user_id: userId,
      merchant_reference: merchantReference,
      amount: body.amount,
      currency: body.currency || 'KES',
      description: body.description.slice(0, 200),
      purpose: body.purpose || 'other',
      metadata: (body.metadata || {}) as never,
      status: 'pending',
    })
    if (insertErr) {
      console.error('payment_orders insert error:', insertErr)
      return Response.json({ error: 'Failed to create order' }, { status: 500 })
    }

    const email = body.email || user.email || 'customer@sellora.app'

    const result = await initializeTransaction({
      email,
      amount: amountInSmallestUnit,
      currency: body.currency || 'KES',
      reference: merchantReference,
      callback_url: callbackUrl,
      metadata: {
        user_id: userId,
        purpose: body.purpose || 'other',
        ...(body.metadata || {}),
      },
    })

    if (!result.status || !result.data) {
      await supabaseAdmin
        .from('payment_orders')
        .update({ status: 'failed', raw_status_response: result as never })
        .eq('merchant_reference', merchantReference)
      console.error('Paystack initialize failed:', result)
      return Response.json({ error: result.message || 'Paystack rejected the order.' }, { status: 502 })
    }

    await supabaseAdmin
      .from('payment_orders')
      .update({
        paystack_reference: result.data.reference,
        redirect_url: result.data.authorization_url,
      })
      .eq('merchant_reference', merchantReference)

    return Response.json({
      authorization_url: result.data.authorization_url,
      reference: result.data.reference,
    })
  } catch (err) {
    console.error('Paystack initiate error:', err)
    return Response.json({ error: 'Server error' }, { status: 500 })
  }
})