"""Espelha pedidos do e-commerce no PostgreSQL Omega a cada duas horas."""

from __future__ import annotations

from datetime import timedelta
import os
import subprocess
import sys

import pendulum
from airflow import DAG
from airflow.exceptions import AirflowException
from airflow.providers.standard.operators.python import PythonOperator
from airflow.sdk.bases.hook import BaseHook


API_CONN_ID = "ecommerce_orders_export"
LOCAL_DB_CONN_ID = "omega_ecommerce_report_db"
SCRIPT = os.getenv(
    "ECOMMERCE_ORDERS_SYNC_SCRIPT",
    "/mnt/c/Repos/e-commerce/airflow/scripts/sync_ecommerce_orders.py",
)
LOCAL_TZ = pendulum.timezone("America/Sao_Paulo")


def synchronize_orders() -> None:
    api = BaseHook.get_connection(API_CONN_ID)
    database = BaseHook.get_connection(LOCAL_DB_CONN_ID)
    if not api.host or not api.password or not database.host or not database.schema or not database.login or not database.password:
        raise AirflowException("Conexões de exportação de pedidos incompletas.")
    environment = os.environ.copy()
    environment.update({
        "ECOMMERCE_API_URL": api.host.rstrip("/"),
        "ECOMMERCE_ORDER_EXPORT_TOKEN": api.password,
        "OMEGA_REPORT_DB_HOST": database.host,
        "OMEGA_REPORT_DB_PORT": str(database.port or 5432),
        "OMEGA_REPORT_DB_NAME": database.schema,
        "OMEGA_REPORT_DB_USER": database.login,
        "OMEGA_REPORT_DB_PASSWORD": database.password,
        "PYTHONUNBUFFERED": "1",
    })
    result = subprocess.run(
        [sys.executable, SCRIPT],
        env=environment,
        capture_output=True,
        text=True,
        timeout=10 * 60,
        check=False,
    )
    if result.stdout.strip():
        print(result.stdout.strip())
    if result.stderr.strip():
        print(result.stderr.strip())
    if result.returncode:
        raise AirflowException(f"Carga de pedidos falhou (código {result.returncode}).")


with DAG(
    dag_id="ecommerce_pedidos_omega",
    description="Atualiza filial.pedidos_ecommerce a partir da API de leitura do e-commerce.",
    default_args={
        "owner": "omega",
        "retries": 1,
        "retry_delay": timedelta(minutes=10),
    },
    start_date=pendulum.datetime(2026, 1, 1, tz=LOCAL_TZ),
    schedule="0 */2 * * *",
    catchup=False,
    max_active_runs=1,
    dagrun_timeout=timedelta(minutes=15),
    is_paused_upon_creation=True,
    tags=["omega", "ecommerce", "pedidos", "powerbi"],
) as dag:
    PythonOperator(
        task_id="sincronizar_pedidos",
        python_callable=synchronize_orders,
        execution_timeout=timedelta(minutes=12),
    )
