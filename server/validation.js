import { z } from 'zod'

export function digits(value, maxLength = 14) {
  return String(value ?? '').replace(/\D/g, '').slice(0, maxLength)
}

export function isValidCpf(value) {
  const cpf = digits(value, 11)
  if (cpf.length !== 11 || /^(\d)\1{10}$/.test(cpf)) return false
  const calculate = (length) => {
    let sum = 0
    for (let index = 0; index < length; index += 1) sum += Number(cpf[index]) * (length + 1 - index)
    const remainder = (sum * 10) % 11
    return remainder === 10 ? 0 : remainder
  }
  return calculate(9) === Number(cpf[9]) && calculate(10) === Number(cpf[10])
}

export function isValidCnpj(value) {
  const cnpj = digits(value, 14)
  if (cnpj.length !== 14 || /^(\d)\1{13}$/.test(cnpj)) return false
  const calculate = (base) => {
    let factor = base.length - 7
    let sum = 0
    for (const char of base) {
      sum += Number(char) * factor--
      if (factor < 2) factor = 9
    }
    const remainder = sum % 11
    return remainder < 2 ? 0 : 11 - remainder
  }
  const first = calculate(cnpj.slice(0, 12))
  const second = calculate(`${cnpj.slice(0, 12)}${first}`)
  return cnpj.endsWith(`${first}${second}`)
}

export function isValidDocument(value) {
  const normalized = digits(value)
  return normalized.length === 11 ? isValidCpf(normalized) : normalized.length === 14 && isValidCnpj(normalized)
}

export const customerProfileSchema = z.object({
  document: z.string().transform((value) => digits(value)).refine(isValidDocument, 'CPF ou CNPJ inválido'),
  legalName: z.string().trim().min(3, 'Informe o nome ou razão social').max(160),
  tradeName: z.string().trim().max(160).optional().default(''),
  phone: z.string().transform((value) => digits(value, 11)).refine((value) => value.length === 10 || value.length === 11, 'Telefone inválido'),
  email: z.string().trim().email('E-mail inválido').max(180),
  postalCode: z.string().transform((value) => digits(value, 8)).refine((value) => value.length === 8, 'Informe um CEP válido'),
  addressLine: z.string().trim().min(3, 'Informe o endereço').max(180),
  addressNumber: z.string().trim().regex(/^\d+$/, 'Informe somente números no número do endereço').max(20),
  addressComplement: z.string().trim().max(100).optional().default(''),
  neighborhood: z.string().trim().min(2, 'Informe o bairro').max(100),
  city: z.string().trim().min(2, 'Informe a cidade').max(100),
  state: z.string().trim().toUpperCase().regex(/^[A-Z]{2}$/, 'Informe uma UF válida')
    .refine((value) => value === 'CE', 'No momento, atendemos exclusivamente o estado do Ceará'),
})

export const customerUpdateSchema = customerProfileSchema.omit({ document: true, email: true })

// Cadastro feito pela gestão: telefone e CEP podem ficar para o cliente completar depois.
export const staffCustomerCreateSchema = customerProfileSchema.extend({
  phone: z.string().optional().default('').transform((value) => digits(value, 11))
    .refine((value) => value === '' || value.length === 10 || value.length === 11, 'Telefone inválido'),
  postalCode: z.string().optional().default('').transform((value) => digits(value, 8))
    .refine((value) => value === '' || value.length === 8, 'Informe um CEP válido'),
  email: z.string().trim().email('E-mail inválido').max(180).transform((value) => value.toLowerCase()),
  password: z.string().min(8, 'A senha precisa ter pelo menos 8 caracteres').max(72)
    .regex(/[A-Z]/, 'Inclua uma letra maiúscula na senha')
    .regex(/[a-z]/, 'Inclua uma letra minúscula na senha')
    .regex(/\d/, 'Inclua um número na senha'),
})

export const staffPasswordSchema = z.object({
  currentPassword: z.string().min(1, 'Informe a senha atual').max(72),
  newPassword: z.string().min(8, 'A nova senha precisa ter pelo menos 8 caracteres').max(72)
    .regex(/[A-Z]/, 'Inclua uma letra maiúscula na nova senha')
    .regex(/[a-z]/, 'Inclua uma letra minúscula na nova senha')
    .regex(/\d/, 'Inclua um número na nova senha'),
})

export const loginSchema = z.object({
  email: z.string().trim().email('E-mail inválido').max(180).transform((value) => value.toLocaleLowerCase('pt-BR')),
  password: z.string().min(1, 'Informe sua senha').max(72),
})

export const lookupSchema = z.object({
  document: z.string().transform((value) => digits(value)).refine(isValidDocument, 'CPF ou CNPJ inválido'),
  personType: z.enum(['CPF', 'CNPJ']),
}).refine((value) => (value.personType === 'CPF' ? value.document.length === 11 : value.document.length === 14), {
  message: 'O documento não corresponde ao tipo de pessoa selecionado.', path: ['document'],
})

export const staffCustomerApproveSchema = z.object({
  externalId: z.coerce.number().int().positive('Informe um código de cliente válido'),
})

export const orderSchema = z.object({
  customerId: z.coerce.number().int().positive(),
  paymentPlan: z.string().trim().min(1, 'Selecione um plano de pagamento').max(30),
  notes: z.string().trim().max(1000).optional().default(''),
  couponCode: z.string().trim().toUpperCase().max(40).optional().default(''),
  referralCode: z.string().trim().toUpperCase().max(20).optional().default(''),
  expectedCampaignCodes: z.array(z.coerce.number().int().positive()).max(200).default([]),
  cashbackAmount: z.coerce.number().nonnegative().max(999999999).default(0),
  expectedCashbackEarning: z.coerce.number().nonnegative().max(999999999).default(0),
  expectedCashbackCampaigns: z.array(z.object({ campaignId: z.coerce.number().int().positive(), version: z.coerce.number().int().positive() })).max(100).default([]),
  items: z.array(z.object({
    productId: z.coerce.number().int().positive(),
    quantity: z.coerce.number().int().positive().max(100000),
  })).min(1, 'O pedido precisa ter ao menos um item').max(200),
})

export const orderQuoteSchema = z.object({
  paymentPlan: z.string().trim().min(1).max(30).optional(),
  couponCode: z.string().trim().toUpperCase().max(40).optional().default(''),
  items: z.array(z.object({
    productId: z.coerce.number().int().positive(),
    quantity: z.coerce.number().int().positive().max(100000),
  })).min(1, 'O carrinho está vazio').max(200),
})

export const stockCheckSchema = z.object({
  productId: z.coerce.number().int().positive(),
  quantity: z.coerce.number().int().positive().max(100000),
})

export const cartQuantitySchema = z.object({
  quantity: z.coerce.number().int().positive().max(100000),
})

export const couponSchema = z.object({
  code: z.string().trim().toUpperCase().min(3, 'Informe um código com ao menos 3 caracteres').max(40).regex(/^[A-Z0-9_-]+$/, 'Use apenas letras, números, hífen ou sublinhado'),
  description: z.string().trim().min(1, 'Informe uma descrição').max(180),
  discountType: z.enum(['fixed', 'percent']),
  discountValue: z.coerce.number().positive('Informe um desconto maior que zero').max(999999999),
  scopeType: z.enum(['order', 'products', 'suppliers', 'sections']),
  targetValues: z.array(z.coerce.number().int().positive()).max(5000).default([]),
  active: z.boolean().default(true),
  maxUses: z.number().int().positive().max(100000000).nullable().default(null),
  maxUsesPerCustomer: z.number().int().positive().max(100000000).nullable().default(1),
  firstOrderOnly: z.boolean().default(false),
  excludeNetworkCustomers: z.boolean().default(true),
  startsAt: z.string().datetime({ offset: true }).nullable().optional(),
  endsAt: z.string().datetime({ offset: true }).nullable().optional(),
}).superRefine((value, context) => {
  if (value.discountType === 'percent' && value.discountValue > 100) context.addIssue({ code: 'custom', path: ['discountValue'], message: 'O desconto percentual não pode ultrapassar 100%.' })
  if (value.scopeType !== 'order' && value.targetValues.length === 0) context.addIssue({ code: 'custom', path: ['targetValues'], message: 'Selecione ao menos um item para este cupom.' })
  if (value.startsAt && value.endsAt && new Date(value.endsAt) <= new Date(value.startsAt)) context.addIssue({ code: 'custom', path: ['endsAt'], message: 'O encerramento deve ser posterior ao início.' })
})

export const managedCampaignSchema = z.object({
  name: z.string().trim().min(3).max(160),
  description: z.string().trim().min(3).max(1000),
  ruleType: z.enum(['percent', 'fixed', 'buy_get']),
  scopeType: z.enum(['products', 'sections', 'suppliers']),
  targetValues: z.array(z.coerce.number().int().positive()).min(1).max(5000),
  rewardProductCodes: z.array(z.coerce.number().int().positive()).max(5000).default([]),
  rewardItems: z.array(z.object({ code: z.coerce.number().int().positive(), quantity: z.coerce.number().int().positive().max(100000) })).max(5000).default([]),
  allowRepeat: z.boolean().default(false),
  discountValue: z.coerce.number().nonnegative().max(99999999),
  thresholdBasis: z.enum(['units', 'boxes']).default('units'),
  thresholdQuantity: z.coerce.number().int().positive().max(1000000).default(1),
  customerLimit: z.coerce.number().positive().max(100000000).nullable().default(null),
  customerLimitBasis: z.enum(['units', 'boxes']).default('units'),
  totalLimit: z.coerce.number().positive().max(100000000).nullable().default(null),
  totalLimitBasis: z.enum(['units', 'boxes']).default('units'),
  buyQuantity: z.coerce.number().int().positive().max(1000000).default(1),
  freeQuantity: z.coerce.number().int().positive().max(1000000).default(1),
  allowedCustomerIds: z.array(z.coerce.number().int().positive()).max(100000).default([]),
  allowedCities: z.array(z.string().trim().min(2).max(120)).max(10000).default([]),
  excludeNetworkCustomers: z.boolean().default(true),
  startsOn: z.string().date(),
  endsOn: z.string().date(),
  active: z.boolean().default(true),
}).superRefine((value, context) => {
  if (value.endsOn < value.startsOn) context.addIssue({ code: 'custom', path: ['endsOn'], message: 'O fim deve ser posterior ao início.' })
  if (value.ruleType === 'percent' && (value.discountValue <= 0 || value.discountValue > 100)) context.addIssue({ code: 'custom', path: ['discountValue'], message: 'Informe um percentual entre 0,01 e 100.' })
  if (value.ruleType === 'fixed' && value.discountValue <= 0) context.addIssue({ code: 'custom', path: ['discountValue'], message: 'Informe um valor de desconto.' })
  if (value.ruleType === 'buy_get' && !value.rewardItems.length) context.addIssue({ code: 'custom', path: ['rewardItems'], message: 'Selecione os produtos gratuitos e informe a quantidade de cada um.' })
  if (new Set(value.rewardItems.map((item) => item.code)).size !== value.rewardItems.length) context.addIssue({ code: 'custom', path: ['rewardItems'], message: 'Um produto gratuito foi selecionado mais de uma vez.' })
})

const priceValue = z.coerce.number().nonnegative().max(99999999).nullable()

// Linhas compactas: [região, CODPROD, PTABELA1..PTABELA7].
export const regionPricesSyncSchema = z.object({
  mode: z.enum(['full', 'delta']).optional().default('full'),
  regions: z.array(z.coerce.number().int().nonnegative()).min(1).max(500),
  prices: z.array(z.tuple([
    z.coerce.number().int().nonnegative(), z.coerce.number().int().positive(),
    priceValue, priceValue, priceValue, priceValue, priceValue, priceValue, priceValue,
  ])).max(500000),
})

// Linhas compactas: [CODPROD, CODFILIALNF, UFDESTINO, CODST, PERACRESCISMOPF].
export const productTaxAdjustmentsSyncSchema = z.object({
  mode: z.enum(['full', 'delta']).optional().default('full'),
  branches: z.array(z.coerce.number().int().refine((value) => value === 1 || value === 3)).min(1).max(2),
  states: z.array(z.string().trim().toUpperCase().length(2)).min(1).max(27),
  sourceUpdatedAt: z.string().datetime({ offset: true }),
  adjustments: z.array(z.tuple([
    z.coerce.number().int().positive(),
    z.coerce.number().int().refine((value) => value === 1 || value === 3),
    z.string().trim().toUpperCase().length(2),
    z.coerce.number().int().nonnegative(),
    z.coerce.number().nonnegative().max(1000),
  ])).max(100000),
})

// Linhas compactas: [CODPROD, CODFILIAL, estoque total, reservado, bloqueado].
export const productStocksSyncSchema = z.object({
  sourceUpdatedAt: z.string().datetime({ offset: true }),
  stocks: z.array(z.tuple([
    z.coerce.number().int().positive(),
    z.coerce.number().int().refine((value) => value === 1 || value === 3, 'A filial deve ser 1 ou 3'),
    z.coerce.number().min(-999999999).max(999999999),
    z.coerce.number().min(-999999999).max(999999999),
    z.coerce.number().min(-999999999).max(999999999),
  ])).min(1).max(50000),
})

export const staffOrderLinkSchema = z.object({
  winthorOrderNumber: z.coerce.number().int('Informe um NUMPED válido').positive('Informe um NUMPED válido').max(999999999999),
})

export const staffUserSchema = z.object({
  name: z.string().trim().min(3, 'Informe o nome do usuário').max(120),
  email: z.string().trim().email('E-mail inválido').max(180).transform((value) => value.toLowerCase()),
  password: z.string().min(8, 'A senha precisa ter pelo menos 8 caracteres').max(72)
    .regex(/[A-Z]/, 'Inclua uma letra maiúscula na senha')
    .regex(/[a-z]/, 'Inclua uma letra minúscula na senha')
    .regex(/\d/, 'Inclua um número na senha'),
  role: z.enum(['ADMIN', 'COMERCIAL', 'MARKETING', 'TELEVENDAS', 'COBRANCA']),
  televendasCode: z.preprocess(
    (value) => value === '' || value == null ? null : value,
    z.coerce.number().int('Informe um código de televendas válido').positive('Informe um código de televendas válido').nullable(),
  ).optional().default(null),
}).superRefine((value, context) => {
  if (value.role === 'TELEVENDAS' && value.televendasCode == null) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['televendasCode'], message: 'Informe o código principal de televendas' })
  }
})

export const staffTelevendasCodeSchema = z.object({
  televendasCode: z.coerce.number().int('Informe um código de televendas válido').positive('Informe um código de televendas válido'),
})

export const bannerSchema = z.object({
  id: z.coerce.number().int().positive().optional(),
  title: z.string().trim().min(2, 'Informe o título').max(160),
  altText: z.string().trim().min(3, 'Informe o texto alternativo').max(240),
  targetUrl: z.string().trim().max(500).default('#produtos'),
  sectionCode: z.coerce.number().int().positive().nullable().optional().default(null),
  destinationType: z.enum(['navigation', 'sections', 'products', 'suppliers', 'campaigns']).default('navigation'),
  destinationValues: z.array(z.coerce.number().int().positive()).default([]),
  navigationPath: z.enum(['/', '/#produtos', '/?modo=mais-vendidos#produtos', '/#parceiros', '/pedidos', '/conta']).default('/#produtos'),
  position: z.coerce.number().int().min(0).max(1000),
  active: z.boolean(),
  placement: z.enum(['hero', 'catalog']).default('hero'),
  imageDataUrl: z.string().optional().default(''),
  mobileImageDataUrl: z.string().optional().default(''),
  startsAt: z.string().datetime({ offset: true }).nullable().optional(),
  endsAt: z.string().datetime({ offset: true }).nullable().optional(),
}).refine((value) => !value.startsAt || !value.endsAt || new Date(value.endsAt) > new Date(value.startsAt), {
  message: 'O encerramento deve ser posterior ao início.', path: ['endsAt'],
}).refine((value) => !value.active || value.destinationType === 'navigation' || value.destinationValues.length > 0, {
  message: 'Selecione pelo menos um destino para o banner.', path: ['destinationValues'],
}).refine((value) => !value.active || value.destinationType !== 'campaigns' || value.destinationValues.length === 1, {
  message: 'Selecione uma campanha de desconto para o banner.', path: ['destinationValues'],
})

export const bannersBulkSchema = z.object({
  banners: z.array(bannerSchema).max(100),
  deletedIds: z.array(z.coerce.number().int().positive()).max(100).default([]),
})

export const institutionalPageSchema = z.object({
  heroTitle: z.string().trim().min(3, 'Informe o título principal').max(180),
  heroSubtitle: z.string().trim().min(10, 'Informe a apresentação da empresa').max(1200),
  historyTitle: z.string().trim().min(3, 'Informe o título da história').max(180),
  historyText: z.string().trim().min(20, 'Conte um pouco da história da empresa').max(12000),
  valuesTitle: z.string().trim().min(3, 'Informe o título da seção final').max(180),
  valuesText: z.string().trim().min(20, 'Informe o texto da seção final').max(12000),
  heroImageDataUrl: z.string().optional().default(''),
  historyImageDataUrl: z.string().optional().default(''),
  removeHeroImage: z.boolean().optional().default(false),
  removeHistoryImage: z.boolean().optional().default(false),
})

const syncProductSchema = z.object({
  externalId: z.coerce.number().int().positive(),
  supplierId: z.coerce.number().int().nonnegative().default(0),
  brand: z.string().trim().max(200).default(''),
  name: z.string().trim().min(1).max(300),
  package: z.string().trim().max(100).default(''),
  masterPackage: z.string().trim().max(100).default(''),
  unitsPerBox: z.coerce.number().int().positive().max(100000).default(1),
  salesMultiple: z.coerce.number().int().positive().max(100000).default(1),
  salesMultipleBranch1: z.coerce.number().int().min(0).max(100000).nullable().optional().default(null),
  salesMultipleBranch3: z.coerce.number().int().min(0).max(100000).nullable().optional().default(null),
  minBoxes: z.coerce.number().int().positive().max(10000).default(1),
  retailUnitPrice: z.coerce.number().nonnegative().max(999999999),
  networkUnitPrice: z.coerce.number().nonnegative().max(999999999),
  departmentCode: z.coerce.number().int().nonnegative().default(0),
  department: z.string().trim().max(200).default(''),
  sectionCode: z.coerce.number().int().nonnegative().default(0),
  section: z.string().trim().max(200).default(''),
  ean: z.string().trim().max(40).default(''),
  manufacturerCode: z.string().trim().max(100).default(''),
  ncm: z.string().trim().max(40).default(''),
  priceDate: z.string().trim().max(30).nullable().optional(),
  ordersLast30Days: z.coerce.number().int().nonnegative().max(100000000).default(0),
})

export const productSyncSchema = z.object({
  source: z.literal('WinThor'),
  mode: z.enum(['full', 'delta']).optional().default('full'),
  products: z.array(syncProductSchema).min(1).max(20000),
})

const paymentPlanSyncSchema = z.object({
  code: z.coerce.string().trim().min(1).max(30),
  label: z.string().trim().min(1).max(160),
  priceTable: z.coerce.number().int().min(1).max(7).optional(),
  // Prazo medio do plano: 0 = a vista (Dinheiro); acima de 0 = a prazo (Boleto).
  days: z.coerce.number().int().min(0).max(9999).optional(),
  // Pedido minimo do plano no WinThor (PCPLPAG.VLMINPEDIDO). Ausente: vale o minimo padrao da loja.
  minOrder: z.coerce.number().min(0).max(10000000).nullable().optional(),
})

export const customerConditionsSyncSchema = z.object({
  customers: z.array(z.object({
    externalId: z.coerce.number().int().positive(),
    document: z.string().transform((value) => digits(value)).refine(isValidDocument, 'CPF ou CNPJ inválido'),
    personType: z.enum(['CPF', 'CNPJ']),
    legalName: z.string().trim().min(1).max(160),
    tradeName: z.string().trim().max(160).default(''),
    phone: z.string().transform((value) => digits(value, 11)).default(''),
    email: z.string().trim().email().max(180).or(z.literal('')).transform((value) => value.toLowerCase()),
    postalCode: z.string().transform((value) => digits(value, 8)).default(''),
    addressLine: z.string().trim().max(180).default(''),
    addressNumber: z.string().trim().max(20).default(''),
    addressComplement: z.string().trim().max(100).default(''),
    neighborhood: z.string().trim().max(100).default(''),
    city: z.string().trim().max(100).default(''),
    state: z.string().trim().toUpperCase().max(2).default(''),
    salesChannel: z.string().trim().max(80).default('Varejo'),
    creditLimit: z.coerce.number().nonnegative().max(999999999999),
    openTitlesAmount: z.coerce.number().nonnegative().max(999999999999).default(0),
    openOrdersAmount: z.coerce.number().nonnegative().max(999999999999).default(0),
    priceRegion: z.coerce.number().int().nonnegative().nullable().optional(),
    stockBranch: z.coerce.number().int().refine((value) => value === 1 || value === 3).nullable().optional(),
    invoiceBranch: z.coerce.number().int().refine((value) => value === 1 || value === 3).nullable().optional(),
    isBlocked: z.boolean().default(false),
    isContributionExempt: z.boolean().default(false),
    allowSalesMultiple: z.boolean().default(true),
    restrictedSupplierIds: z.array(z.coerce.number().int().positive()).max(10000).default([]),
    paymentPlans: z.array(paymentPlanSyncSchema).max(100),
    sourceUpdatedAt: z.string().datetime({ offset: true }).nullable().optional(),
  })).max(50000),
})
