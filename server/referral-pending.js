// Resolve uma indicação aceita durante indisponibilidade da API antes de enviar o pedido.
export async function captureReferralForCheckout(code, lookupReferralSeller) {
  try {
    return { seller: await lookupReferralSeller(String(code)), pendingCode: null }
  } catch (error) {
    if (error?.status === 503) return { seller: null, pendingCode: code }
    throw error
  }
}

export async function resolvePendingOrderReferral(orderId, pool, lookupReferralSeller) {
  const result = await pool.query('SELECT referral_pending_code FROM orders WHERE id=$1', [orderId])
  const code = result.rows[0]?.referral_pending_code
  if (code == null) return
  let seller = null
  try {
    seller = await lookupReferralSeller(String(code))
  } catch (error) {
    if (error?.code !== 'INVALID_REFERRAL') throw error
  }
  // Sem indicação válida, a API usa o CODUSUR1 do cliente quando preferredSeller não é enviado.
  await pool.query(
    `UPDATE orders SET referral_pending_code=NULL, referral_seller_code=$2, referral_seller_name=$3
     WHERE id=$1 AND referral_pending_code=$4`,
    [orderId, seller?.code ?? null, seller?.rawName ?? null, code],
  )
}
