# Importar costos por SKU del Product Factory viejo

Herramienta `ml_importar_costos_pf2` (módulo `src/importar_pf2.js`). Lee los costos por SKU del PF2 viejo (app Python en `ProductFactory`) y los carga en el cerebro del MCP (`cerebro.json`, sección `skus`).

## Dónde vive el costo en el PF2

Base: `factory-data/factory.sqlite3` (unos 2 GB, en modo WAL, la usa la app mientras corre).

| Tabla | Qué guarda |
| --- | --- |
| `finance_sku_costs (sku, recorded_at, body)` | **Costo por SKU.** El historial es de solo agregar: el PF2 suma una fila solo si un valor cambia. El costo vigente es la **última fila** de cada SKU (`ORDER BY recorded_at, rowid`), igual que `SkuCosts.current()` en `src/factory/finance/costs.py`. |
| `factory_skus_v1 (code, …)` | Catálogo de SKU del producto. |
| `kits (sku, …)` + `kit_components` + `catalog_components` | Kits y su composición. Para el costo manda `finance_sku_costs`: el kit tiene su propio costo por SKU, a veces desglosado en `parts`. |
| `sku_norm_units (body.current_sku)` | SKU actual de cada publicación de Morfea y Nuvela, según la normalización de SKU. |

`body` es JSON: `purchase_cost` (texto decimal), `invoice` (`A`, `BC` o `NONE`), `cost_includes_vat`, `purchase_vat_percent`, `other_costs`, `supplier`, `cost_date`, `notes`, `source`, `recorded_at` y, en los kits, `parts` (`[{label, amount, invoice, cost_includes_vat}]`).

### Con IVA o sin IVA

El PF2 guarda **el precio de compra tal como lo factura el proveedor** y cada cuenta deriva su costo por unidad según su régimen (`fiscal.unit_cost`, ver `docs/COSTOS_E_IMPUESTOS.md` del PF2):

- **Responsable inscripto (Nuvela)**: Factura A + IVA → el precio; Factura A con IVA incluido → precio ÷ (1 + IVA); sin factura (o B/C) → lo pagado.
- **Monotributo (Morfea)**: lo pagado. En Factura A + IVA suma el IVA solo si la cuenta lo tiene activado (Morfea hoy no, por decisión del dueño).
- Kits con `parts`: cada parte con su comprobante y su tratamiento, más `other_costs`.

El cerebro guarda **los dos** por SKU: `costo` (lo pagado, para monotributo; con `sumar_iva_compra=true` suma el IVA de las compras + IVA) y `costo_ri` (sin el IVA recuperable, para responsable inscripto). Cada cuenta usa el que corresponde a su régimen, que se carga una vez con `ml_cerebro guardar cuenta=<user_id> regimen=…`. Si falta `costo_ri` se usa lo pagado y los números del mes lo avisan.

Los SKU corregidos después con una planilla (`de: "planilla"`) no se pisan, salvo que el PF2 tenga un registro más nuevo.

## SKU canónico

Antes de comparar, cada SKU del PF2 se lleva al canónico, con las mismas reglas que `sku_normalization.py`:

- NFKC, mayúsculas, espacios colapsados (y la normalización del cerebro).
- Se quita el prefijo de marca `NUV-`.
- Los combos usan `KIT-`: `COMBO-X` pasa a `KIT-X`.
- Si dos SKU del PF2 caen en el mismo canónico (por ejemplo `COMBO-NEB-POWERBANK` y `KIT-NEB-POWERBANK`), queda el que ya era canónico y la vista previa lo avisa.

En el cerebro se anota el SKU original del PF2 (`skus[SKU].pf2.sku_original`), el costo de compra, el comprobante y la fecha del registro. `de` queda en `"PF2"`.

## Cómo se usa

1. `ml_importar_costos_pf2`: **vista previa**. Muestra los SKU nuevos para el cerebro, los que tienen costo distinto (cerebro → PF2) y los que el PF2 conoce (catálogo, kits o publicaciones) pero no tienen costo usable. No escribe nada.
2. `ml_importar_costos_pf2 confirmar=true`: copia `cerebro.json` a `cerebro.respaldo-<fecha>.json` en la misma carpeta y después escribe los nuevos y los distintos. Si no hay nada que escribir, no hace respaldo.

Ruta de la base: parámetro `ruta`, si no la variable `PF2_DB` (archivo `factory.sqlite3` o su carpeta), si no `~/ProductFactory/factory-data`.

## Solo lectura

La base se abre con `node:sqlite` en `readOnly: true`, se leen las tablas en una pasada y se cierra enseguida. No se escribe, migra ni bloquea. Como la base está en modo WAL, SQLite puede crear (o reusar) `factory.sqlite3-shm` y `-wal` aunque la conexión sea de solo lectura: es parte del protocolo de lectura en WAL y no cambia `factory.sqlite3`. La app del PF2 también los crea cuando corre.

## Lo que dio contra la base real (2026-12-15, vista previa)

- 613 registros de costo en `finance_sku_costs`, de 362 SKU, que quedan en **358 SKU canónicos con costo usable**. 4 estaban dos veces (`COMBO-NEB-*` y `KIT-NEB-*`, con el mismo costo) y 6 `COMBO-UNAS-C0xx` pasan a `KIT-UNAS-C0xx`. Ningún costo tenía `NUV-`.
- **36 SKU sin costo**: 11 `KIT-PERROS` de kits, 6 `KIT-LIP-MELY-*` y otros de publicaciones o del catálogo.
- El cerebro de esta máquina estaba vacío: los 358 aparecen como nuevos. No se aplicó (`confirmar=true` queda para el dueño).
