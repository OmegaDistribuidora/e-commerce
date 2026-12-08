"""Espelha cabeçalhos de pedidos do e-commerce no PostgreSQL Omega local."""

from __future__ import annotations

import argparse
import os
from pathlib import Path

import psycopg2
from psycopg2.extras import Json, execute_values
import requests


ORDER_COLUMNS = (
    "id_pedido_ecommerce", "numero_pedido_winthor", "id_pedido_pai_ecommerce",
    "tipo_venda", "id_cliente_ecommerce", "codigo_cliente_winthor",
    "razao_social", "nome_fantasia", "documento", "email", "telefone",
    "cep", "endereco", "numero_endereco", "complemento", "bairro",
    "cidade", "uf", "status_pedido", "codigo_status_winthor",
    "descricao_status_winthor", "consulta_status_em", "filial_estoque",
    "plano_pagamento_codigo", "plano_pagamento_nome", "cobranca_codigo",
    "cobranca_nome", "valor_total", "observacoes", "criado_em",
    "atualizado_em", "previsao_entrega", "liberado_em", "faturado_em",
    "integrado_winthor_em", "integrado_por_usuario_id", "cancelado_em",
    "cancelado_por", "envio_winthor_status", "envio_winthor_erro",
    "envio_winthor_iniciado_em", "codigo_vendedor_indicacao",
    "nome_vendedor_indicacao", "codigo_vendedor_winthor",
    "motivo_vendedor_winthor", "cupom_codigo", "cupom_descricao",
    "cupom_tipo_desconto", "cupom_valor_desconto", "cupom_base_elegivel",
    "cupom_desconto_aplicado", "dados_pedido",
)

TABLE = "filial.pedidos_ecommerce"
API_PATH = "/api/integrations/reports/orders"


def fetch_orders(api_url: str, token: str) -> list[dict]:
    if not api_url.startswith("https://") or len(token) < 32:
        raise RuntimeError("URL HTTPS ou credencial de exportação ausente.")
    orders: list[dict] = []
    after_id = 0
    snapshot_max_id = None
    with requests.Session() as session:
        session.headers.update({"Authorization": f"Bearer {token}", "Accept": "application/json"})
        while True:
            params = {"afterId": after_id, "limit": 500}
            if snapshot_max_id is not None:
                params["maxId"] = snapshot_max_id
            response = session.get(f"{api_url.rstrip('/')}{API_PATH}", params=params, timeout=40)
            response.raise_for_status()
            payload = response.json()
            page = payload.get("orders")
            returned_max_id = payload.get("snapshotMaxId")
            if not isinstance(page, list) or not isinstance(returned_max_id, int) or returned_max_id < 0:
                raise RuntimeError("Resposta de exportação inválida.")
            if snapshot_max_id is None:
                snapshot_max_id = returned_max_id
            elif snapshot_max_id != returned_max_id:
                raise RuntimeError("O limite do retrato mudou durante a exportação.")
            for order in page:
                if not isinstance(order, dict) or set(ORDER_COLUMNS) - order.keys():
                    raise RuntimeError("Pedido incompleto na exportação.")
                raw_order_id = order["id_pedido_ecommerce"]
                if isinstance(raw_order_id, bool) or not str(raw_order_id).isdigit():
                    raise RuntimeError("Identificador de pedido inválido na exportação.")
                order_id = int(raw_order_id)
                if order_id <= after_id or order_id > snapshot_max_id:
                    raise RuntimeError("Sequência de pedidos inválida na exportação.")
                after_id = order_id
                orders.append(order)
            has_more = payload.get("hasMore")
            if not isinstance(has_more, bool) or (has_more and not page):
                raise RuntimeError("Paginação inválida na exportação.")
            if not has_more:
                break
    return orders


def connect_local():
    required = ("OMEGA_REPORT_DB_HOST", "OMEGA_REPORT_DB_NAME", "OMEGA_REPORT_DB_USER", "OMEGA_REPORT_DB_PASSWORD")
    if any(not os.environ.get(key) for key in required):
        raise RuntimeError("Conexão ao banco Omega incompleta.")
    return psycopg2.connect(
        host=os.environ["OMEGA_REPORT_DB_HOST"],
        port=int(os.getenv("OMEGA_REPORT_DB_PORT", "5432")),
        dbname=os.environ["OMEGA_REPORT_DB_NAME"],
        user=os.environ["OMEGA_REPORT_DB_USER"],
        password=os.environ["OMEGA_REPORT_DB_PASSWORD"],
        connect_timeout=10,
        application_name="ecommerce_orders_report_sync",
    )


def initialize_local_table() -> None:
    schema_path = Path(__file__).resolve().parent.parent / "sql" / "filial_pedidos_ecommerce.sql"
    with connect_local() as connection:
        with connection.cursor() as cursor:
            cursor.execute(schema_path.read_text(encoding="utf-8"))
    print("Tabela filial.pedidos_ecommerce pronta.")


def sync_local(orders: list[dict]) -> None:
    columns = ", ".join(ORDER_COLUMNS)
    updates = ", ".join(f"{name}=EXCLUDED.{name}" for name in ORDER_COLUMNS if name != "id_pedido_ecommerce")
    rows = [tuple(Json(order[name]) if name == "dados_pedido" else order[name] for name in ORDER_COLUMNS) for order in orders]
    with connect_local() as connection:
        with connection.cursor() as cursor:
            cursor.execute("SELECT to_regclass(%s)", (TABLE,))
            if cursor.fetchone()[0] is None:
                raise RuntimeError("Tabela local ausente. Execute --init-only antes da primeira carga.")
            cursor.execute(f"SELECT COUNT(*) FROM {TABLE}")
            existing_count = cursor.fetchone()[0]
            if existing_count and (not orders or len(orders) < existing_count * 0.5):
                raise RuntimeError("Carga interrompida: a origem retornou menos da metade dos pedidos existentes.")
            cursor.execute(f"CREATE TEMP TABLE pedidos_ecommerce_stage (LIKE {TABLE} INCLUDING DEFAULTS) ON COMMIT DROP")
            if rows:
                execute_values(
                    cursor,
                    f"INSERT INTO pedidos_ecommerce_stage ({columns}) VALUES %s",
                    rows,
                    page_size=500,
                )
                cursor.execute(
                    f"INSERT INTO {TABLE} AS destino ({columns}) "
                    f"SELECT {columns} FROM pedidos_ecommerce_stage WHERE TRUE "
                    f"ON CONFLICT (id_pedido_ecommerce) DO UPDATE SET {updates}, sincronizado_em=CURRENT_TIMESTAMP "
                    "WHERE (to_jsonb(destino) - 'sincronizado_em') "
                    "IS DISTINCT FROM (to_jsonb(EXCLUDED) - 'sincronizado_em')"
                )
            cursor.execute(
                f"DELETE FROM {TABLE} AS destino WHERE NOT EXISTS ("
                "SELECT 1 FROM pedidos_ecommerce_stage AS origem "
                "WHERE origem.id_pedido_ecommerce=destino.id_pedido_ecommerce)"
            )
            removed = cursor.rowcount
    print(f"Pedidos sincronizados: {len(orders)}; removidos da origem: {removed}.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--init-only", action="store_true")
    args = parser.parse_args()
    if args.init_only:
        initialize_local_table()
    else:
        sync_local(fetch_orders(
            os.environ.get("ECOMMERCE_API_URL", ""),
            os.environ.get("ECOMMERCE_ORDER_EXPORT_TOKEN", ""),
        ))
