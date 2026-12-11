import { confirmDialog, messageDialog } from "./ConfirmDialog"
import { useEffect, useState } from "react";
import {
  BadgePercent,
  Coins,
  ChevronDown,
  CircleX,
  Heart,
  ImageOff,
  Search,
  KeyRound,
  LoaderCircle,
  MapPinHouse,
  PackageCheck,
  Save,
  Settings,
  ShoppingBag,
  Trash2,
  UserRound,
} from "lucide-react";
import { authenticatedFetch } from "./api";
import { formatBrasiliaDateTime, money, unitMoney } from "./data";
import OrderProgress from "./OrderProgress";
import PublicSiteHeader from "./PublicSiteHeader";
import { formatDeliveryDate, orderStatusLabel } from "./orderStatus";
import { supabase } from "./supabase";
import { ContentSkeleton } from "./Skeleton";
import type { Customer, Order, Product } from "./types";
import { formatDocument, formatPhone, formatPostalCode } from "./validation";

type CustomerTab = "orders" | "favorites" | "profile" | "security" | "cashback";
type Wallet = {
  available: number; pending: number; expiringSoon: number;
  groups: Array<{ spendScope: string; spendValues: string[]; amount: number; awardId: number; label: string }>;
  awards: Array<{ id: number; orderId: number; productCode: number; title: string; planned: number; confirmed: number; remaining: number; reversed: number; spent: number; status: string; availableAt: string | null; expiresAt: string | null; createdAt: string; spendScope: string; spendValues: string[]; reviewReason?: string | null }>;
  redemptions: Array<{ orderId: number; amount: number; status: string; createdAt: string; campaign: string }>;
}
const tabTitle = (tab: CustomerTab) => ({ orders: 'Meus pedidos', favorites: 'Favoritos', profile: 'Dados e endereço', security: 'Segurança', cashback: 'Cashback' })[tab];

function paymentLabel(value: string) {
  return (
    (
      {
        avista: "À vista",
        "7_dias": "7 dias",
        "14_dias": "14 dias",
        "28_dias": "28 dias",
        "4_14_dias": "4/14 dias",
        "14_28_dias": "14/28 dias",
      } as Record<string, string>
    )[value] || value
  );
}

export default function OrdersPage() {
  const [customer, setCustomer] = useState<Customer | null>(null);
  const [orders, setOrders] = useState<Order[]>([]);
  const [historyLoading, setHistoryLoading] = useState(true);
  const [historyError, setHistoryError] = useState('');
  const [historyOffset, setHistoryOffset] = useState(0);
  const [historyHasMore, setHistoryHasMore] = useState(false);
  const [favorites, setFavorites] = useState<Product[]>([]);
  const [tab, setTab] = useState<CustomerTab>("orders");
  const [wallet, setWallet] = useState<Wallet | null>(null);
  const [walletLoading, setWalletLoading] = useState(false);
  const [orderSearch, setOrderSearch] = useState("");
  const [orderStatusFilter, setOrderStatusFilter] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  useEffect(() => { if (notice) void messageDialog(notice).then(() => setNotice("")); }, [notice]);

  useEffect(() => {
    Promise.all([
      authenticatedFetch("/api/auth/me"),
      authenticatedFetch("/api/orders"),
      authenticatedFetch("/api/customer/favorites"),
    ])
      .then(async ([authResponse, ordersResponse, favoritesResponse]) => {
        const auth = await authResponse.json();
        if (!authResponse.ok || auth.accountType !== "customer")
          throw new Error(auth.message || "Entre para consultar sua conta.");
        const orderData = await ordersResponse.json();
        if (!ordersResponse.ok) throw new Error(orderData.message);
        const favoriteData = await favoritesResponse.json();
        if (!favoritesResponse.ok) throw new Error(favoriteData.message);
        setCustomer(auth.customer);
        setOrders(orderData.orders);
        setFavorites(favoriteData.favorites || []);
        void loadHistory(0);
      })
      .catch((requestError) => setError(requestError.message))
      .finally(() => setLoading(false));
  }, []);

  async function loadHistory(offset: number) {
    setHistoryLoading(true);
    setHistoryError('');
    try {
      const response = await authenticatedFetch(`/api/orders/history?offset=${offset}`);
      const data = await response.json();
      if (!response.ok) throw new Error(data.message || 'Não foi possível consultar o histórico.');
      setOrders((current) => {
        const existing = new Set(current.map((order) => order.winthorOrderNumber).filter(Boolean));
        return [...current, ...data.orders.filter((order: Order) => !existing.has(order.winthorOrderNumber))]
          .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
      });
      setHistoryOffset(data.nextOffset);
      setHistoryHasMore(Boolean(data.hasMore));
    } catch (reason) {
      setHistoryError(reason instanceof Error ? reason.message : 'Não foi possível consultar o histórico.');
    } finally { setHistoryLoading(false); }
  }

  async function cancelOrder(order: Order) {
    if (
      !(await confirmDialog({
        title: `Cancelar o pedido ${order.number}?`,
        message: "Esta ação não pode ser desfeita. Se precisar dos produtos, será necessário fazer um novo pedido.",
        confirmLabel: "Cancelar pedido",
        cancelLabel: "Manter pedido",
        icon: "cancel",
      }))
    )
      return;
    setSaving(true);
    setError("");
    setNotice("");
    try {
      const response = await authenticatedFetch(
        `/api/orders/${order.id}/cancel`,
        { method: "POST" },
      );
      const data = await response.json();
      if (!response.ok) throw new Error(data.message);
      setOrders((current) =>
        current.map((item) => (item.id === order.id ? data.order : item)),
      );
      setNotice(`Pedido ${order.number} cancelado.`);
    } catch (requestError) {
      setError(
        requestError instanceof Error
          ? requestError.message
          : "Não foi possível cancelar o pedido.",
      );
    } finally {
      setSaving(false);
    }
  }

  function changeTab(nextTab: CustomerTab) {
    setTab(nextTab);
    setError("");
    setNotice("");
    if (nextTab === 'cashback') {
      setWalletLoading(true);
      authenticatedFetch('/api/customer/cashback', { cache: 'no-store' })
        .then(async (response) => { const data = await response.json(); if (!response.ok) throw new Error(data.message); setWallet(data) })
        .catch((reason) => setError(reason instanceof Error ? reason.message : 'Não foi possível carregar a carteira.'))
        .finally(() => setWalletLoading(false));
    }
  }

  async function removeFavorite(product: Product) {
    setSaving(true);
    setError("");
    setNotice("");
    try {
      const response = await authenticatedFetch(
        `/api/customer/favorites/${product.id}`,
        { method: "DELETE" },
      );
      if (!response.ok) {
        const data = await response.json();
        throw new Error(data.message);
      }
      setFavorites((current) =>
        current.filter((item) => item.id !== product.id),
      );
      setNotice(`${product.name} removido dos favoritos.`);
    } catch (requestError) {
      setError(
        requestError instanceof Error
          ? requestError.message
          : "Não foi possível remover o favorito.",
      );
    } finally {
      setSaving(false);
    }
  }

  async function saveProfile(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSaving(true);
    setError("");
    setNotice("");
    const form = new FormData(event.currentTarget);
    try {
      const response = await authenticatedFetch("/api/customer/profile", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          legalName: form.get("legalName"),
          tradeName: form.get("tradeName"),
          phone: form.get("phone"),
          postalCode: form.get("postalCode"),
          addressLine: form.get("addressLine"),
          addressNumber: form.get("addressNumber"),
          addressComplement: form.get("addressComplement"),
          neighborhood: form.get("neighborhood"),
          city: form.get("city"),
          state: form.get("state"),
        }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.message);
      setCustomer(data.customer);
      setNotice("Dados atualizados com sucesso.");
    } catch (requestError) {
      setError(
        requestError instanceof Error
          ? requestError.message
          : "Não foi possível atualizar os dados.",
      );
    } finally {
      setSaving(false);
    }
  }

  async function changePassword(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSaving(true);
    setError("");
    setNotice("");
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    const password = String(form.get("password"));
    if (password !== String(form.get("confirmPassword"))) {
      setError("A confirmação da senha não confere.");
      setSaving(false);
      return;
    }
    if (!/^(?=.*[a-z])(?=.*[A-Z])(?=.*\d).{8,}$/.test(password)) {
      setError("Use ao menos 8 caracteres, com maiúscula, minúscula e número.");
      setSaving(false);
      return;
    }
    try {
      const { error: updateError } = await supabase.auth.updateUser({
        password,
      });
      if (updateError) throw updateError;
      formElement.reset();
      setNotice("Senha alterada com sucesso.");
    } catch (requestError) {
      setError(
        requestError instanceof Error
          ? requestError.message
          : "Não foi possível alterar a senha.",
      );
    } finally {
      setSaving(false);
    }
  }

  const walletLedger = wallet ? [
    ...wallet.awards.map((award) => ({ kind: 'award' as const, createdAt: award.createdAt, award })),
    ...wallet.redemptions.map((redemption) => ({ kind: 'redemption' as const, createdAt: redemption.createdAt, redemption })),
  ].sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()) : [];

  return (
    <main className="customer-orders-page">
      <PublicSiteHeader />
      <section className="container customer-orders-content">
        <div className="customer-breadcrumb"><a href="/">Início</a><span>›</span><span>Minha conta</span><span>›</span><strong>{tabTitle(tab)}</strong></div>
        <div className="customer-account-layout">
        <aside className="customer-account-sidebar">
          <h1>Minha conta</h1>
        <nav className="customer-account-tabs" aria-label="Minha conta">
          <button type="button" className={tab === "orders" ? "active" : ""} onClick={() => changeTab("orders")}><ShoppingBag /> Meus pedidos</button>
          <button type="button" className={tab === "cashback" ? "active" : ""} onClick={() => changeTab("cashback")}><Coins /> Cashback</button>
          <button type="button" className={tab === "favorites" ? "active" : ""} onClick={() => changeTab("favorites")}><Heart /> Favoritos {favorites.length > 0 && <b>{favorites.length}</b>}</button>
          <button type="button" className={tab === "profile" ? "active" : ""} onClick={() => changeTab("profile")}><Settings /> Dados e endereço</button>
          <button type="button" className={tab === "security" ? "active" : ""} onClick={() => changeTab("security")}><KeyRound /> Segurança</button>
        </nav>
        </aside>
        <div className="customer-account-main">
        <div className="customer-area-heading">
          <h2>{tabTitle(tab)}</h2>
          {customer && !customer.canOrder && (
            <div className="registration-chip pending">
              <LoaderCircle />
              <span>
                <small>Status do cadastro</small>
                <strong>
                  {customer.commercialBlocked ? "Bloqueado" : "Em análise"}
                </strong>
              </span>
            </div>
          )}
        </div>
        {tab === "orders" && <div className="customer-order-filters"><label><Search size={20} /><input value={orderSearch} onChange={(event) => setOrderSearch(event.target.value)} placeholder="Buscar por número do pedido" aria-label="Buscar por número do pedido" /></label><select value={orderStatusFilter} onChange={(event) => setOrderStatusFilter(event.target.value)} aria-label="Filtrar por status"><option value="">Todos os status</option>{[...new Set(orders.map((order) => order.status))].map((status) => <option key={status} value={status}>{orderStatusLabel(status)}</option>)}</select></div>}
        {customer && !customer.canOrder && (
          <div className="pending-registration-notice">
            <LoaderCircle />
            <div>
              <strong>
                {customer.commercialBlocked
                  ? "Seu cadastro está bloqueado para compras"
                  : "Seu cadastro está em análise"}
              </strong>
              <p>
                {customer.commercialBlocked
                  ? "Entre em contato com a equipe Ômega para verificar a situação do seu cadastro."
                  : "Você já pode navegar pelo catálogo. Preços e pedidos são liberados após a aprovação do seu cadastro."}
              </p>
            </div>
          </div>
        )}
        {error && <div className="staff-alert error">{error}</div>}
        {loading ? (
          <ContentSkeleton cards={3} />
        ) : (
          customer && (
            <>
              {tab === "orders" &&
                (orders.length ? (
                  <div className="customer-order-list">
                    <div className="customer-order-columns"><span>Pedido</span><span>Realizado em</span><span>Total</span><span>Status</span><span /></div>
                    {orders.filter((order) => order.number.toLowerCase().includes(orderSearch.trim().toLowerCase()) && (!orderStatusFilter || order.status === orderStatusFilter)).map((order) => (
                      <details key={order.id} className="customer-order-card">
                        <summary>
                          <div>
                            <span>Pedido</span>
                            <strong>{order.number}</strong>
                          </div>
                          <div>
                            <span>Realizado em</span>
                            <strong>
                              {new Date(order.createdAt).toLocaleString(
                                "pt-BR",
                              )}
                            </strong>
                          </div>
                          <div>
                            <span>Total</span>
                            <strong>
                              {order.isBonus ? "Grátis" : money.format(order.total)}
                            </strong>
                          </div>
                          <b className={`order-status ${order.status}`}>
                            {orderStatusLabel(order.status)}
                          </b>
                          <ChevronDown className="order-expand-icon" />
                        </summary>
                        <div className="customer-order-details">
                          {order.isBonus && (
                            <p className="order-bonus-note">
                              Bonificação: estes itens são gratuitos e foram
                              ganhos no pedido
                              {order.parentNumber ? ` ${order.parentNumber}` : " feito junto com esta bonificação"}.
                            </p>
                          )}
                          <OrderProgress order={order} />
                          <div className="customer-order-meta">
                            <span>
                              <small>Pagamento</small>
                              <strong>{[order.chargingLabel, paymentLabel(order.paymentPlan)].filter(Boolean).join(" · ")}</strong>
                            </span>
                            <span>
                              <small>Itens</small>
                              <strong>{order.items.length}</strong>
                            </span>
                            {order.deliveryDate &&
                              order.status !== "cancelled" && (
                                <span>
                                  <small>Previsão de entrega</small>
                                  <strong>
                                    {formatDeliveryDate(order.deliveryDate)}
                                  </strong>
                                </span>
                              )}
                          </div>
                          <div className="customer-order-lines">
                            {order.items.map((item) => (
                              <div key={item.id}>
                                <span className="order-product">
                                  <span className="order-product-thumb">
                                    {item.image ? (
                                      <img src={item.image} alt="" />
                                    ) : (
                                      <PackageCheck />
                                    )}
                                  </span>
                                  <span>
                                    {item.name}{item.isGift ? ' · Brinde' : ''}
                                    <small>
                                      Cód. {item.code} · {item.units}{" "}
                                      {item.units === 1
                                        ? "unidade"
                                        : "unidades"}
                                      {' · '}{unitMoney.format(item.unitPrice)} por unidade
                                    </small>
                                  </span>
                                </span>
                                <strong>{money.format(item.lineTotal)}</strong>
                              </div>
                            ))}
                          </div>
                          {order.notes && (
                            <p>
                              <b>Observações:</b> {order.notes}
                            </p>
                          )}
                          {order.status === "cancelled" && (
                            <p className="order-cancelled-note">
                              {order.cancelledAt
                                ? `Cancelado em ${formatBrasiliaDateTime(order.cancelledAt)}`
                                : "Cancelado"}
                              .
                            </p>
                          )}
                          {order.coupon && <p className="order-coupon-summary"><BadgePercent size={17} /><span>Cupom <strong>{order.coupon.code}</strong> · {order.coupon.description}</span><b>- {money.format(order.coupon.discountAmount)}</b></p>}
                          {Boolean(order.cashbackUsed) && <p className="order-cashback-note">Você usou {money.format(order.cashbackUsed || 0)} de cashback neste pedido.</p>}
                          {Boolean(order.cashbackEarned) && <p className="order-cashback-note">{order.cashbackPending ? 'Você pode ganhar' : 'Você ganhou'} {money.format(order.cashbackEarned || 0)} de cashback neste pedido. Consulte a carteira para ver quando ficará disponível.</p>}
                          {Boolean(order.cashbackAdjusted) && <p className="order-cashback-note">O cashback foi ajustado em {money.format(order.cashbackAdjusted || 0)} porque houve diferença entre os itens pedidos e os efetivamente faturados ou uma devolução.</p>}
                          <footer>
                            <span>Total do pedido</span>
                            <strong>{money.format(order.total)}</strong>
                          </footer>
                          {order.canCancel && (
                            <button
                              type="button"
                              className="order-cancel-button"
                              disabled={saving}
                              onClick={() => cancelOrder(order)}
                            >
                              {saving ? (
                                <LoaderCircle className="spin" />
                              ) : (
                                <>
                                  <CircleX /> Cancelar pedido
                                </>
                              )}
                            </button>
                          )}
                        </div>
                      </details>
                    ))}
                  </div>
                ) : (
                  <div className="empty-results">
                    <PackageCheck />
                    <h2>Você ainda não fez pedidos</h2>
                    <p>
                      Quando seu primeiro pedido for enviado, ele aparecerá
                      aqui.
                    </p>
                    {customer.canOrder && (
                      <a className="primary-button" href="/#produtos">
                        Explorar produtos
                      </a>
                    )}
                  </div>
                ))}
              {tab === 'orders' && <div className="customer-history-actions">
                {historyLoading && <ContentSkeleton cards={1} />}
                {historyError && <div className="staff-alert error">{historyError} <button type="button" onClick={() => void loadHistory(historyOffset)}>Tentar novamente</button></div>}
                {historyHasMore && !historyLoading && <button type="button" className="secondary-button" onClick={() => void loadHistory(historyOffset)}>Ver pedidos anteriores</button>}
              </div>}
              {tab === 'cashback' && (walletLoading ? <ContentSkeleton cards={2} /> : wallet ? <section className="customer-wallet">
                <p>Seu cashback para usar na loja é liberado após a confirmação do faturamento e o prazo da oferta.</p>
                <div className="customer-wallet-totals"><article><small>Saldo disponível</small><strong>{money.format(wallet.available)}</strong></article><article><small>Saldo pendente</small><strong>{money.format(wallet.pending)}</strong></article><article><small>A vencer nos próximos 30 dias</small><strong>{money.format(wallet.expiringSoon)}</strong></article></div>
                {wallet.groups.length > 0 && <><h3>Onde você pode usar</h3><div className="customer-wallet-groups">{wallet.groups.map((group, index) => <article key={`${group.spendScope}-${index}`}><strong>{money.format(group.amount)}</strong><span>Para usar em {group.spendScope === 'all' ? 'toda a loja' : group.label}</span><a href={`/?cashback=${group.awardId}`}>Ver produtos participantes</a></article>)}</div></>}
                <h3>Extrato</h3>{walletLedger.length === 0 ? <div className="staff-empty">Você ainda não tem lançamentos de cashback.</div> : <div className="customer-wallet-ledger">{walletLedger.map((entry, index) => entry.kind === 'award' ? <article key={`a-${entry.award.id}`}><div><strong>{entry.award.title}</strong><small>Pedido #{entry.award.orderId} · produto {entry.award.productCode} · {formatBrasiliaDateTime(entry.award.createdAt)}</small><small>{entry.award.status === 'pending' ? 'Pendente de confirmação ou prazo' : entry.award.status === 'available' ? `Disponível até ${entry.award.expiresAt ? formatBrasiliaDateTime(entry.award.expiresAt) : 'confirmação da validade'}` : entry.award.status === 'expired' ? 'Expirado' : entry.award.status === 'review' ? 'Ajuste em análise' : entry.award.status === 'adjusted' ? 'Ajustado após devolução' : 'Cancelado'}</small>{entry.award.reviewReason && <small>{entry.award.reviewReason}</small>}</div><b>+ {money.format(entry.award.status === 'pending' ? entry.award.planned - entry.award.reversed : entry.award.confirmed)}</b></article> : <article key={`r-${index}`}><div><strong>Cashback usado no pedido #{entry.redemption.orderId}</strong><small>{entry.redemption.campaign} · {formatBrasiliaDateTime(entry.redemption.createdAt)}</small></div><b>- {money.format(entry.redemption.amount)}</b></article>)}</div>}
              </section> : <div className="staff-empty">Não foi possível carregar a carteira.</div>)}
              {tab === "favorites" &&
                (favorites.length ? (
                  <div className="customer-favorites-grid">
                    {favorites.map((product) => (
                      <article
                        key={product.id}
                        className="customer-favorite-card"
                      >
                        <a
                          className="customer-favorite-image"
                          href={`/produto/${product.code}`}
                        >
                          {product.image ? (
                            <img src={product.image} alt={product.name} />
                          ) : (
                            <span>
                              <ImageOff />
                              <small>Produto sem foto</small>
                            </span>
                          )}
                        </a>
                        <div>
                          <small>
                            {product.brand} · cód. {product.code}
                          </small>
                          <h2>
                            <a href={`/produto/${product.code}`}>
                              {product.name}
                            </a>
                          </h2>
                          {product.unitPrice !== null && (
                            <strong>
                              {unitMoney.format(product.unitPrice)}{" "}
                              <small>por unidade</small>
                            </strong>
                          )}
                        </div>
                        <button
                          type="button"
                          onClick={() => removeFavorite(product)}
                          disabled={saving}
                          aria-label={`Remover ${product.name} dos favoritos`}
                        >
                          <Trash2 /> Remover
                        </button>
                      </article>
                    ))}
                  </div>
                ) : (
                  <div className="empty-results">
                    <Heart />
                    <h2>Você ainda não tem favoritos</h2>
                    <p>
                      Toque no coração de um produto para salvá-lo aqui.
                    </p>
                    <a className="primary-button" href="/#produtos">
                      Explorar produtos
                    </a>
                  </div>
                ))}
              {tab === "profile" && (
                <form className="customer-settings-card" onSubmit={saveProfile}>
                  <header>
                    <UserRound />
                    <div>
                      <h2>Dados cadastrais e contato</h2>
                      <p>
                        {customer.registrationStatus === "approved"
                          ? "Estes são os dados do seu cadastro na Ômega. Para alterar, fale com nossa equipe."
                          : "Estes são os dados que você enviou. Seu cadastro está em análise."}
                      </p>
                    </div>
                  </header>
                  <fieldset
                    disabled={customer.registrationStatus === "approved"}
                    className="official-customer-data"
                  >
                    <div className="settings-grid">
                      <label>
                        CPF ou CNPJ
                        <input
                          value={formatDocument(customer.document)}
                          disabled
                        />
                      </label>
                      <label>
                        E-mail de acesso
                        <input value={customer.email} disabled />
                      </label>
                      <label className="wide">
                        {customer.personType === "CNPJ"
                          ? "Razão social"
                          : "Nome completo"}
                        <input
                          name="legalName"
                          defaultValue={customer.legalName}
                          required
                          minLength={3}
                        />
                      </label>
                      {customer.personType === "CNPJ" && (
                        <label className="wide">
                          Nome fantasia
                          <input
                            name="tradeName"
                            defaultValue={customer.tradeName}
                          />
                        </label>
                      )}
                      <label>
                        Telefone
                        <input
                          name="phone"
                          inputMode="numeric"
                          defaultValue={formatPhone(customer.phone)}
                          onChange={(event) => {
                            event.currentTarget.value = formatPhone(
                              event.currentTarget.value,
                            );
                          }}
                          required
                        />
                      </label>
                    </div>
                    <header className="settings-section-title">
                      <MapPinHouse />
                      <div>
                        <h2>Endereço</h2>
                        <p>Endereço principal utilizado no cadastro.</p>
                      </div>
                    </header>
                    <div className="settings-grid address">
                      <label>
                        CEP
                        <input
                          name="postalCode"
                          inputMode="numeric"
                          defaultValue={formatPostalCode(customer.postalCode)}
                          onChange={(event) => {
                            event.currentTarget.value = formatPostalCode(
                              event.currentTarget.value,
                            );
                          }}
                          required
                        />
                      </label>
                      <label className="wide">
                        Endereço
                        <input
                          name="addressLine"
                          defaultValue={customer.addressLine}
                          required
                        />
                      </label>
                      <label>
                        Número
                        <input
                          name="addressNumber"
                          defaultValue={customer.addressNumber}
                          required
                        />
                      </label>
                      <label>
                        Complemento
                        <input
                          name="addressComplement"
                          defaultValue={customer.addressComplement}
                        />
                      </label>
                      <label>
                        Bairro
                        <input
                          name="neighborhood"
                          defaultValue={customer.neighborhood}
                          required
                        />
                      </label>
                      <label>
                        Cidade
                        <input
                          name="city"
                          defaultValue={customer.city}
                          required
                        />
                      </label>
                      <label>
                        UF
                        <input
                          name="state"
                          defaultValue={customer.state}
                          maxLength={2}
                          onChange={(event) => {
                            event.currentTarget.value =
                              event.currentTarget.value
                                .replace(/[^a-z]/gi, "")
                                .toUpperCase();
                          }}
                          required
                        />
                      </label>
                    </div>
                  </fieldset>
                  {customer.registrationStatus !== "approved" && (
                    <button
                      className="primary-button settings-save"
                      disabled={saving}
                    >
                      {saving ? (
                        <LoaderCircle className="spin" />
                      ) : (
                        <>
                          <Save /> Salvar alterações
                        </>
                      )}
                    </button>
                  )}
                </form>
              )}
              {tab === "security" && (
                <form
                  className="customer-settings-card security-card"
                  onSubmit={changePassword}
                >
                  <header>
                    <KeyRound />
                    <div>
                      <h2>Alterar senha</h2>
                      <p>A nova senha será atualizada no seu acesso seguro.</p>
                    </div>
                  </header>
                  <label>
                    Nova senha
                    <input
                      name="password"
                      type="password"
                      autoComplete="new-password"
                      minLength={8}
                      required
                    />
                  </label>
                  <label>
                    Confirmar nova senha
                    <input
                      name="confirmPassword"
                      type="password"
                      autoComplete="new-password"
                      minLength={8}
                      required
                    />
                  </label>
                  <small>
                    Use ao menos 8 caracteres, com maiúscula, minúscula e
                    número.
                  </small>
                  <button
                    className="primary-button settings-save"
                    disabled={saving}
                  >
                    {saving ? (
                      <LoaderCircle className="spin" />
                    ) : (
                      <>
                        <KeyRound /> Alterar senha
                      </>
                    )}
                  </button>
                </form>
              )}
            </>
          )
        )}
        </div>
        </div>
      </section>
    </main>
  );
}
