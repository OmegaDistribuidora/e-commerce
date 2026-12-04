import { Fragment, useEffect, useState } from "react";
import { ChevronRight, LoaderCircle, RefreshCw } from "lucide-react";
import { authenticatedFetch } from "./api";
import { formatBrasiliaDateTime, money } from "./data";
import { orderStatusLabel } from "./orderStatus";
import type { Order } from "./types";

type ReferralSeller = { code: number; name: string; total: number; orders: number; lastOrderAt: string | null };

async function getJson<T>(url: string): Promise<T> {
  const response = await authenticatedFetch(url);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.message || "Não foi possível carregar as indicações.");
  return data as T;
}

export default function ReferralManager() {
  const [period, setPeriod] = useState("30");
  const [sellers, setSellers] = useState<ReferralSeller[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [expanded, setExpanded] = useState<number | null>(null);
  const [orders, setOrders] = useState<Record<number, Order[]>>({});
  const [ordersLoading, setOrdersLoading] = useState<number | null>(null);

  async function load() {
    setLoading(true);
    setError("");
    try {
      const data = await getJson<{ sellers: ReferralSeller[] }>(`/api/staff/referrals?period=${period}`);
      setSellers(data.sellers);
      setOrders({});
      setExpanded(null);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Não foi possível carregar as indicações.");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [period]);

  async function toggle(code: number) {
    if (expanded === code) return setExpanded(null);
    setExpanded(code);
    if (orders[code]) return;
    setOrdersLoading(code);
    try {
      const data = await getJson<{ orders: Order[] }>(`/api/staff/referrals/${code}/orders?period=${period}`);
      setOrders((current) => ({ ...current, [code]: data.orders }));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Não foi possível carregar os pedidos.");
    } finally {
      setOrdersLoading(null);
    }
  }

  const totalSales = sellers.reduce((sum, seller) => sum + seller.total, 0);
  const totalOrders = sellers.reduce((sum, seller) => sum + seller.orders, 0);

  return (
    <section className="staff-panel referral-manager">
      <div className="staff-section-heading">
        <div>
          <h2>Vendas por indicação</h2>
          <span>Vendedores com mais vendas pelo código de indicação (OMEGA-código). Pedidos cancelados e bonificações não entram na soma.</span>
        </div>
      </div>
      <div className="staff-toolbar">
        <label className="staff-filter">
          <span>Período</span>
          <select value={period} onChange={(event) => setPeriod(event.target.value)}>
            <option value="30">Últimos 30 dias</option>
            <option value="90">Últimos 90 dias</option>
            <option value="365">Últimos 12 meses</option>
            <option value="all">Todo o período</option>
          </select>
        </label>
        <div className="referral-summary">
          <span><small>Vendas indicadas</small><strong>{money.format(totalSales)}</strong></span>
          <span><small>Pedidos</small><strong>{totalOrders}</strong></span>
        </div>
        <button type="button" className="staff-toolbar-button" onClick={() => void load()} disabled={loading}>
          <RefreshCw aria-hidden="true" /> Atualizar
        </button>
      </div>
      {error && <div className="staff-alert error">{error}</div>}
      {loading ? (
        <div className="staff-empty compact"><LoaderCircle className="spin" /> Carregando indicações...</div>
      ) : !sellers.length ? (
        <div className="staff-empty compact">Nenhuma venda com código de indicação neste período.</div>
      ) : (
        <div className="staff-table referral-table" role="table" aria-label="Vendas por indicação">
          <div className="staff-table-head" role="row">
            <span>#</span>
            <span>Vendedor</span>
            <span className="numeric">Total vendido</span>
            <span className="numeric">Pedidos</span>
            <span>Último pedido</span>
            <span aria-hidden="true" />
          </div>
          {sellers.map((seller, index) => {
            const open = expanded === seller.code;
            return (
              <Fragment key={seller.code}>
                <button type="button" className={`referral-row ${open ? "open" : ""}`} aria-expanded={open} onClick={() => void toggle(seller.code)}>
                  <span className="referral-rank">{index + 1}</span>
                  <span className="staff-cell" data-label="Vendedor">
                    <strong>{seller.code} - {seller.name}</strong>
                    <small>Código OMEGA-{seller.code}</small>
                  </span>
                  <span className="staff-cell numeric order-total-cell" data-label="Total vendido">{money.format(seller.total)}</span>
                  <span className="staff-cell numeric" data-label="Pedidos">{seller.orders} {seller.orders === 1 ? "pedido" : "pedidos"}</span>
                  <span className="staff-cell" data-label="Último pedido">{seller.lastOrderAt ? formatBrasiliaDateTime(seller.lastOrderAt) : "—"}</span>
                  <ChevronRight className="staff-row-chevron" aria-hidden="true" />
                </button>
                {open && (
                  <div className="referral-orders">
                    {ordersLoading === seller.code ? (
                      <div className="staff-empty compact"><LoaderCircle className="spin" /> Carregando pedidos...</div>
                    ) : (orders[seller.code] || []).length ? (
                      <>
                        <h3>Últimos pedidos vinculados</h3>
                        {(orders[seller.code] || []).map((order) => (
                          <div key={order.id} className="referral-order">
                            <span className="staff-cell order-number-cell">
                              <strong>{order.number}</strong>
                              <small>Pedido {order.id} da loja</small>
                            </span>
                            <span className="staff-cell order-customer-cell">
                              <strong>{order.customer.tradeName || order.customer.legalName}</strong>
                              <small>{formatBrasiliaDateTime(order.createdAt)}</small>
                            </span>
                            <span className="staff-cell numeric order-total-cell">{money.format(order.total)}</span>
                            <span className="staff-cell">
                              <b className={`order-status ${order.status}`}>{orderStatusLabel(order.status)}</b>
                            </span>
                            <span className="staff-cell referral-seller-note">{sellerNote(order, seller.code)}</span>
                          </div>
                        ))}
                      </>
                    ) : (
                      <div className="staff-empty compact">Nenhum pedido encontrado.</div>
                    )}
                  </div>
                )}
              </Fragment>
            );
          })}
        </div>
      )}
    </section>
  );
}

function sellerNote(order: Order, referralCode: number) {
  if (order.sellerCode == null) return order.sendStatus === "error" ? "Envio ao WinThor pendente" : "Aguardando envio";
  if (order.sellerCode === referralCode) return `Venda no vendedor ${referralCode}`;
  return `Venda no vendedor ${order.sellerCode} (indicado não aceito)`;
}
