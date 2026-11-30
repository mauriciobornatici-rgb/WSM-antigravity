# Tarea actual — WSM SportsERP

## Reanudación — 2026-11-17

Rama local del PR 13. El usuario delegó las decisiones de compras y dejó las vinculaciones ARCA y Tiendanube para el final. Ver [criterios de compras](../../docs/execution/CRITERIOS_COMPRAS_NOTAS_PROVEEDOR.md) y [ensayo de restauración](../../docs/execution/STATE.md).

- Ensayo histórico aislado con MySQL 8.0.46 y colación utf8mb4_unicode_ci. Tres contraasientos de ensayo (dos necesitan respaldo documental en producción); valuación simulada con las tres diferencias en cero. Un artículo sin costo. Roundtrip del exportador nuevo: 72 tablas, 1.233 filas y seis triggers iguales.
- Arranque local y simulación con identificación del proceso, guardas de destino y disponibilidad. Windows PowerShell 5.1: 11 casos. Simulación operativa anterior a 071: 171/171. Preflight QA detectó tres huérfanos y un proveedor discordante en fixtures; salida limpia después de retirarlos.
- IVA por tasa, aviso en pagos y nota asociada: prueba dirigida MySQL 5/5 antes del bloque de correcciones. El usuario autorizó aplicar 071 solo en wsm_qa; bootstrap completado. En verificación: correcciones internas y reintegros bancarios; registrar resultados finales aquí.
- Producción queda separada del ensayo: verificar versión y respaldo reciente, costos, documentos y reparaciones previas antes del CHECK de inventario 070. Para homologación aún faltan habilitaciones de prueba.

## Plan integral — 2026-11-29 (propuesto, sin empezar; sin cambios de código)

Objetivos del usuario: devoluciones trazadas (no hace falta seguir cada unidad vendida), envíos trazados con transportista, y una aplicación confiable para ventas, depósito, envíos y contabilidad (la lleva su esposa). Análisis de lectura: no se corrieron gates ni se revisaron en detalle los 46 archivos sin commitear.

**Plan, hallazgos con evidencia y decisiones: [PLAN_INTEGRAL_2026-11-29](../../docs/execution/PLAN_INTEGRAL_2026-11-29.md).** Leelo antes de seguir.

- Etapas: 0 poner a salvo, 1 base de operación, 2 envíos, 3 devoluciones, 4 contabilidad de uso diario, 5 salida a producción, 6 mantenimiento continuo.
- **Avance 2026-11-29** (detalle en la sección "Avance" del plan, ADR-030 a ADR-036 y AUD-019 a AUD-021):
  - En `main` (`dfb2be7`): PR #13 y #16 a #21, con el CI en verde.
  - Migraciones: 071 a 078 en QA y en las dos bases locales; 079 solo en QA.
  - Rama `feat/apertura-de-caja-y-pruebas`: tope de la diferencia de caja fijado al abrir cada turno (ADR-036, migración 079), apertura a ciegas con confirmación de la diferencia (AUD-021) y pruebas de cliente del control diario y del reintegro.
  - El usuario respondió AUD-021 (ADR-037). Hecho en esta rama: traspasos con Caja 2 declarados al abrir, tope acumulado por día, tope a egresos sueltos, motivo escrito, gerente con permiso de caja, caja nueva desde cero.
  - ADR-037, punto 2, hecho (AUD-022): todo cobro en efectivo entra a una caja abierta y queda en su turno; "Cuenta corriente" dejó de ser un medio de cobro (una venta a cuenta con factura se asentaba como efectivo cobrado). Evidencia: validate 0 (1133 + 137); coverage 95,89/90,44/93,24 (medida antes del último ajuste de bloqueos); integración 193/193 ×2; RBAC OK; E2E 6/6; simulación OK. Sin probar en el navegador (falta la 079 en las bases locales).
  - Probado en el navegador: reintegro por transferencia, pantalla "Control diario", abrir y cerrar caja con diferencia. Sin probar: la baja del envío extraviado, el reclamo al transportista y la apertura a ciegas con el tope.
- Próxima acción: 2.5 (Tiendanube en envíos) y 3.5 (cambio por otro producto). Antes, probar en el navegador los cobros en efectivo si el usuario autoriza la 079 en las bases locales.
- Esperando al usuario: merge del PR #22; aplicar la 079 en las bases locales; lo "sin decidir" de AUD-020, AUD-021 y AUD-022; hosting (1.1); transportistas (2.8); mover las credenciales de producción (0.3).
- Regla de trabajo: mirar el resultado de `gh pr checks` antes de mergear, nunca en el mismo comando.

## Objetivo

Endurecer la app (seguridad, confiabilidad, mantenibilidad, UX) con la capa Claude
adaptada de `C:\Dev\Base claude` (ADR-007; la plantilla fuente también se mejoró a
v2.1 por pedido del usuario). Decisiones de negocio en ADR-008 (precios de catálogo NETOS).

## Hecho — 2026-09-25 (rama codex/hardening-100, sin push)

- [x] `4221d26` línea base · `b201f2e` Ola A (seguridad, a11y, Node 24, capa `.claude/`) · `f51fe90` ErrorBoundary por ruta.
- [x] `0f62d53` C1: venta POS de mostrador descuenta stock + movimiento (`domains/inventory/StockLedger.js`).
- [x] `fd18df2` scripts `diagnose-stock-drift` / `repair-stock-drift` + runbook `docs/execution/RUNBOOK_REPARACION_STOCK_C1.md`.
- [x] `d221b12` NC con toma atómica, compras asentadas una vez, transferencias sin borrar filas.
- [x] `971626e` ARCA: importes = lo cobrado (antes −17 %), alícuotas, Factura C, apagado ordenado.
- [x] `405373b` permiso `ORDERS_PRICE_OVERRIDE` (admin, manager) + auditoría.
- [x] `d925dfa` transiciones con efecto de stock, sin clamps; Tiendanube vía transiciones.
- [x] `ba8391e` checkout POS atómico `POST /api/pos/checkout`; devoluciones con precio vendido e IVA.
- [x] Auditorías AUD-001 + guardián (ver `AUDIT.md`) → `de9ab70` correcciones + excepciones POS + scripts de asientos duplicados.
- [x] `988572a` venta offline sin stock con faltante auditado · `f8a47df` pantalla Excepciones POS (ADR-010).
- [x] Evidencia: unit 476/476, cliente 69 tests + lint/tipos/build, `qa:integration` 40/40.

- [x] AUD-002 re-auditoría del delta: 5 hallazgos corregidos (ver `AUDIT.md`).

## Sesión 2026-10-12

- [x] `98451fd` npm audit 12 → 0 (proxy-addr crítica, axios, undici); nodemon → `node --watch`.
- [x] `05e149a` devolución a proveedor espeja la compra (ADR-011) · `8967a7e` contador de excepciones POS en el menú.
- [x] CI: `qa:integration` en el job mysql-qa; smoke RBAC con 5 casos de POS/excepciones (17/17).
- [x] Evidencia: unit 477/477, cliente 69, `qa:integration` 44/44, preflight + smokes RBAC/integridad OK.
- [x] Push + PR https://github.com/mauriciobornatici-rgb/WSM-antigravity/pull/1 (vinculado a la sesión). CI: falla solo el job de cobertura (H-02, conocido).
- [x] `8cc348b` / `70ce507` E2E Playwright: checkout POS (1 llamada, rechazo de precio restaura) y Excepciones POS (gerente/cajero). E2E 6/6.

## Ola C — gate de cobertura (hecho)

- [x] `1ff2122` 312 tests nuevos (4 implementadores sonnet, revisados): cobertura backend 99,25 / 91,92 / 98,93 % (antes 81,4 / 89,1 / 74,9). Gate 90 % en verde.
- [x] Hallazgos de los implementadores verificados y corregidos: X-Request-Id antes de parsers/limitador; `status` del error siempre texto; `updateUser` protege al último admin activo y no edita borrados; código muerto en procurementController; supplier_id faltante → 400.
- [x] Descartados con evidencia: NC por $0 (Zod exige `amount` positivo); tipo de movimiento de caja (Zod restringe a income/expense).
- Evidencia: validate 0 (791 + 69), coverage 0, qa:integration 44/44, RBAC 17/17.

## Lint y CI (hecho)

- [x] ESLint del servidor (`packages/server/eslint.config.js`): 29 problemas → 0; en `npm run lint`, `validate` y CI. Ningún hallazgo era bug (imports/variables sobrantes).

- [x] `d39aaed` test del cargador de entorno portable (único fallo del CI Linux; verificado en node:24-alpine).

## En curso — rama `codex/sql-out-of-controllers` (apilada sobre `codex/hardening-100`)

Decisión del coordinador (el usuario delegó la elección): el PR #1 queda congelado para revisión; el refactor va en rama/PR propio que se re-apunta a `main` tras el merge del #1.
- [x] `151c5d1` 125 consultas SQL en 10 controladores → 0 (servicios de dominio), sin cambiar SQL, transacciones, cuerpos ni códigos HTTP. Errores de negocio unificados en `utils/businessError.js` (catchAsync + middleware); se eliminaron 4 helpers locales y 25 try/catch. 791 tests sin editar, lint 0, coverage 99,25/91,82/99,00, integración 44/44, RBAC OK.
- [x] CI del PR #1: **verde completo** (`d39aaed`).
- [x] Revisión independiente (opus): seguridad sin hallazgos explotables; integridad sin regresiones (comparó todos los literales SQL antes/después).
- [x] Endurecimientos aplicados: clase `BusinessError` (solo 4xx propios se responden; nunca cuerpos de librerías), `headersSent`, rollback único e incondicional en `user.service`, Tiendanube con `this.db`; NC manual audita dentro de la transacción; el GET del turno no pisa el saldo de un turno ya cerrado. 5 tests nuevos.
- [x] Evidencia: validate 0 (796 + 69), coverage 99,26/91,78/99,00, qa:integration 44/44, RBAC OK.
- [x] PR #2 abierto (base `codex/hardening-100`; re-apuntar a `main` tras el merge del #1).
- [x] ADR-012 (decisión del usuario): OC solo avanza (`received`/`cancelled` finales, cancelar solo desde `draft`/`sent`; transición con `FOR UPDATE` y 409 `invalid_transition`); NC manual con `idempotency_key` (migración 045, aplicada solo en QA; replay devuelve la NC existente; reintento único ante duplicado/deadlock). Guardián (AUD-003): 5 hallazgos verificados y corregidos (recepción contra OC anulada o recibida; clave de NC reusada → 409; reintentos acotados; no-op sin auditoría). Evidencia: validate 0 (810 + 69), coverage 99,27/91,81/99,01, qa:integration 52/52 ×3, RBAC OK.

- [x] Bajos anotados resueltos (2026-10-13): borrado de proveedor con lock (y factura de compra a proveedor eliminado → 404), renombre de ubicación atómico, 404 de cliente con mensaje, CUIT de proveedor serializado con lock por nombre (sin CUIT no se controla). Remitos facturables solo con control de calidad aprobado.

## Simulación operativa y contabilidad completa — rama `codex/simulacion-operativa` (local, sin push)

- [x] `ec8dfcd` simulación de punta a punta (`packages/server/scripts/simulation/simulacion-operativa.mjs`), D1 devolución con cliente (500), D2 estado de garantía (500), D3 transferencia sin stock (409).
- [x] ADR-013: C1–C6, U1 y U2. La simulación da 116/116 y el mayor concilia con los submayores. El guardián encontró 7 puntos técnicos, todos corregidos. Migración 046 (cuentas) aplicada en la base local y en QA.
- Evidencia: validate 0 (821 + 69), coverage 99,05/91,57/99,03, qa:integration 58/58 ×2, RBAC OK.
- [x] ADR-014 (puntos 1-4 aprobados por el usuario): NC fiscal vinculada a factura, con CbtesAsoc en ARCA (defecto fiscal previo); efectivo a proveedores desde la caja; recorrido de la unidad defectuosa de garantía; acreditación de tarjetas. Migraciones 047 y 048, aplicadas en local y QA; el CHECK de inventario pasa a 051. El guardián encontró 2 altos y varios medios, todos los técnicos corregidos. Simulación 137/137; validate 0 (837 + 69); coverage 98,22/91,08/97,85; integración 65/65 ×3; RBAC y E2E OK.
- Pendiente de decisión del usuario:
  1. IVA de la comisión de tarjeta (¿crédito fiscal aparte?) y retenciones del procesador.
  2. Pagos en efectivo de tesorería fuera de un turno de POS.
  3. Idempotencia del pago a proveedor (doble clic). Ya existía; ahora también movería la caja.
  4. Prioridad de ubicación del POS (U3).
  5. Probar en homologación de ARCA una NC con comprobante asociado antes de producción.

- [x] ADR-015 (pedido del usuario): precios finales con IVA en pantalla y netos de 4 decimales en la base. Incluye:
  - IVA de la comisión de tarjeta como crédito fiscal;
  - Caja 2 (tesorería) con traspasos y pagos a proveedor;
  - idempotencia de pagos y traspasos;
  - el mostrador vende primero del salón y el pedido sale primero del depósito.
  - Migraciones 049 y 050, aplicadas en local y QA.
  - AUD-004: los hallazgos técnicos del guardián y los 13 puntos de UX quedaron corregidos.
  - Evidencia: validate 0 (853 + 77); coverage 98,30/90,88/97,33; integración 69/69 ×3; RBAC OK; E2E 6/6; simulación 147/147.
- Pendiente de decisión del usuario (ADR-015):
  - quién carga el saldo inicial de Caja 2;
  - traspasos sin control de saldo bancario;
  - el gerente no ve Caja 2;
  - IVA de la comisión siempre 21 % (retenciones y monotributo);
  - envío y descuentos de Tiendanube;
  - corrección de datos previos;
  - centavos en devoluciones parciales.

- [x] ADR-016 (decisiones del usuario sobre lo pendiente de ADR-015). Guardián AUD-005: corregido (ver `AUDIT.md`).
  - Saldo inicial de Caja 2 solo para el administrador.
  - Banco con saldo, movimientos y débitos (sueltos o dentro del movimiento).
  - El gerente ve Caja 2.
  - Alícuotas editables, con el IVA asentado por alícuota.
  - Envío y descuentos de Tiendanube en la factura.
  - Migración 052 (totales previos) y script `repair-tiendanube-prices.js`.
  - Devoluciones parciales exactas al centavo.
  - Migraciones 051 y 052 aplicadas en local y QA; el CHECK de inventario pasa a 060.
  - Evidencia: validate 0 (873 + 83); coverage 98,03/90,48/95,97; integración 74/74 en 4 de 5 corridas (en 1 falló completo `purchase-order-lifecycle`, sin aserción: a investigar); RBAC OK; E2E 6/6; simulación 153/153.
- Regla del usuario: todo texto visible de la app va en español.
- [x] ADR-017 (AUD-006 corregido):
  - envío cobrado o absorbido por pedido (IVA 21 %, editable);
  - bonificación del envío en devoluciones;
  - compras con varias alícuotas y de tipo flete o gasto;
  - origen de productos y script de precios sin adivinar;
  - alícuota de producto editable;
  - stock inicial con asiento.
  - Migración 053 aplicada en local y QA; el CHECK de inventario pasa a 060.
  - Evidencia: validate 0 (878 + 84); coverage 96,88/90,17/94,75; integración 81/81 ×3; RBAC OK; E2E 6/6; simulación 153/153.


- [x] ADR-018: stock inicial con costo obligatorio y cuenta de ajuste 3.1.03.01 (migración 055); envío bonificado o editado solo con gerente o administrador; NC anulada libera el envío. Evidencia: validate 0 (881 + 84); coverage 96,88/90,32/94,66; integración 82/82 ×3; RBAC OK; E2E 6/6; simulación 153/153.
- [x] ADR-019 (AUD-007 corregido): varios remitos por factura de compra; stock único con Tiendanube (disponible menos lo que deben los pedidos online, conciliación cada 20 s, completa cada hora, forzada diaria, stock de seguridad opcional por check); pedidos online sin stock registrados y reservados al entrar mercadería. Migraciones 056 y 057; el CHECK de inventario pasa a 060. Evidencia: validate 0 (890 + 87); coverage 96,81/90,29/94,24; integración 88/88 ×3; RBAC OK; E2E 6/6; simulación 153/153.

## Merge a main (2026-10-14, autorización única del usuario)

- [x] PR #3 (`codex/simulacion-operativa` → `main`) mergeado: `fb2a6be`. Los PR #1 y #2 ya estaban en `main`. El CI no despliega (solo pruebas).
- [x] Entorno local listo para probar sobre `main`: API en 3001 con `.env.local` y migraciones 046-062 aplicadas en la base local; Vite en 5173; QA al día.
- [x] Al cambiar a `main`, la API no arrancaba: la 054 tenía registrado el hash de un archivo de trabajo con otros finales de línea y comentarios. Se verificó que las 4 sentencias aplicadas eran idénticas y se actualizó el hash solo en local y QA.
- [x] PR #4 (`fix/migraciones-fin-de-linea`) mergeado con autorización del usuario: `95c3ab5`.

## Entorno de simulación y mejoras (2026-10-14, rama `codex/simulacion-y-mejoras`)

- [x] `scripts/simulacion.ps1`: base aparte `wsm_simulacion` en el MySQL local (con `-Reiniciar` arranca de cero). Carga por API:
  - empresa;
  - 4 usuarios, uno por rol;
  - 19 productos con stock valuado;
  - 6 clientes;
  - 2 proveedores;
  - una OC enviada.
  Guía en `docs/execution/GUIA_SIMULACION.md`. `dev-local.ps1` cierra la simulación al volver.
- [x] La simulación automática acepta `SIM_DB_NAME` (solo las dos bases locales). Dio 153/153 sobre la base nueva.
- [x] AUD-012: revisión de seguridad y de UX, todo lo técnico corregido.
- [x] PR #5 mergeado (`7fdc352`).

## Correcciones al simular (2026-10-14, rama `fix/textos-y-datos-simulacion`)

- [x] **Símbolos raros en pantalla:** había texto con doble codificación en 4 archivos del cliente (punto de venta, acreditaciones, débitos bancarios, etiquetas) y un comentario del servidor. Venía de ediciones de ADR-015/016. Se reparó, y una prueba nueva (`sourceEncoding.test.ts`) falla si vuelve a aparecer.
- [x] **Error de permisos:** el rol Depósito no podía empezar ni terminar el picking (`PUT /orders/:id/status` exigía el permiso de venta). Ahora `picking` y `packed` aceptan el permiso de picking o el de venta. Las demás transiciones siguen pidiendo el de venta. Se agregaron 2 casos al smoke RBAC.
- [x] **Simulación con movimientos iniciales:** caja abierta, 5 ventas de mostrador (A, B, cuenta corriente, sin factura), un pedido pendiente de picking y uno listo para retirar. `-SinMovimientos` arranca solo con los maestros. Los scripts muestran los acentos bien en la consola (UTF-8).
- [x] PR #6 mergeado con autorización del usuario (`bae5e2e`, 2026-10-16). CI verde.

## Riesgos bajos anotados (2026-10-16, rama `fix/riesgos-bajos`, pedido del usuario: "punto 3")

- [x] AUD-013 (ver `AUDIT.md`). Resuelto:
  - CUIT repetido con lock y comparación normalizada (clientes y proveedores);
  - edición simultánea de cliente con `expected` (409 `client_changed`);
  - cheque que sigue a la reemisión;
  - año argentino en la numeración;
  - reintento de la reemisión ante interbloqueo (409 `busy`);
  - corrección de letra en la cola offline vieja;
  - test intermitente de OC (causa: carrera anulación/aprobación).
  Guardián y seguridad: todo lo técnico corregido.
- Evidencia: validate 0 (986 + 103); coverage 96,73/90,78/94,12; integración 122/122 ×2; RBAC OK; E2E 6/6; simulación 153/153.
- [x] PR #7 mergeado con autorización del usuario (`5922e19`, 2026-10-16).

## Decisiones del usuario sobre AUD-008 y AUD-013 (2026-10-16, rama `feat/indices-y-decisiones`)

- [x] ADR-025:
  - conflicto con ARCA: queda trabado con aviso y lo resuelve el administrador (`docs/execution/RUNBOOK_CONFLICTO_ARCA.md`);
  - cambio de punto de venta: permitido;
  - fecha impresa: la de emisión;
  - cheques al reemitir: se confirma lo implementado.
- [x] Migración 063 (aprobada): índices `customer_check_allocations(invoice_id)` y `transactions(reference_id, type)`. Aplicada solo en QA y en las bases locales. El CHECK de inventario pasa a 064.

- [x] PR #8 mergeado con autorización del usuario (`53c892e`).
- Rama `feat/simulacion-en-red` (opción `-Red` para abrir la simulación en la red wifi): subida, sin PR ni merge.

## Importador desde planillas (2026-10-17, rama `feat/importador`, pedido del usuario)

- [x] ADR-026 / AUD-014: importar productos, clientes y proveedores desde Excel o CSV. Incluye:
  - plantillas descargables;
  - vista previa por fila;
  - importación en tandas de 50 filas;
  - mismas reglas que la carga manual;
  - idempotencia al reimportar.
  Guía: `docs/execution/GUIA_IMPORTACION.md`. Revisado por guardián, seguridad y UX; todo lo técnico corregido.
- [x] De paso:
  - la categoría de proveedores se guarda;
  - la búsqueda de proveedores no se rompe con datos vacíos;
  - CSV injection en todas las exportaciones;
  - la sesión se consulta una sola vez por petición;
  - acentos y voseo en el formulario de producto.
- Evidencia: validate 0 (998 + 110); coverage 96,79/90,78/94,42; integración 127/127; RBAC OK; E2E 6/6; simulación 153/153.
- [x] Respuestas del usuario (AUD-014): el cajero puede importar clientes (sí); asiento de revaluación al cambiar el costo (sí, que llevó a ADR-027).
- Hosting del usuario: Vercel gratuito + MySQL de Hostinger, evaluando un VPS. Los workers (ARCA, Tiendanube) y las imágenes subidas necesitan un proceso permanente (el `Dockerfile` ya lo arma).
- [x] PR #9 (importador, `36c563a`) y PR #10 (`-Red`, `c84b638`) mergeados con autorización del usuario.

## Valuación por costo de última compra (ADR-027) — mergeada en `main` (`5691c44`, PR #11, 2026-10-20, autorización del usuario)

**Plan completo y decisiones D1-D9 del usuario: `docs/execution/PLAN_VALUACION_INVENTARIO.md`.** Leelo antes de seguir.
- AUD-015 frenó la primera versión (`c71c41d`): el mayor no era stock × costo. El usuario eligió la opción a (costo de última compra).
- La migración 064 (cuenta 4.2.02.01) ya está aplicada en QA, en la base local y en la de simulación: no tocarla.
- Avance por incrementos I1-I8 (estado en la tabla del plan).
- 2026-10-17: I1-I4 hechos y commiteados (`5aa8a3c`, `8b61dc5`, `cfd9f7e`, `955d247`).
- 2026-10-18: I5 (`a48985e`), I6 (`aa35319`), I7 (`a360432`) e I8 (`8d8d8d3`) hechos; smoke RBAC con 2 casos nuevos (`c1fb816`); ADR-027 reescrito.
  - Migraciones 065 y 066 aplicadas en QA, `wsm_sports_erp` y `wsm_simulacion`.
  - Evidencia: validate 0 (1023 + 113); coverage 96,78/90,69/94,69; `qa:integration` 146/146 + corte 2/2; RBAC OK; E2E 6/6; simulación 161/161.
  - La transición en simulación sobre las bases locales: en `wsm_simulacion` el ajuste dio 0; en `wsm_sports_erp` quedaron 70 remitos facturados por OC para revisar.
- [x] 2026-10-18: AUD-016 (guardián, seguridad, auditor externo y UX) corregido; detalle en `AUDIT.md`.
  - Evidencia: validate 0 (1032 + 113); coverage 96,79/90,76/94,72; `qa:integration` 152/152; RBAC OK; E2E 6/6; simulación 161/161; transición simulada en `wsm_sports_erp` con `after.ok`.
- [x] `431a5ac` subido; PR #11 con CI verde (4/4), mergeado con autorización del usuario: `5691c44`. Este checkpoint queda sin commitear en `main` hasta la próxima rama.
- [x] Pendientes de AUD-016 respondidos por el usuario y la contadora (2026-10-21): pasaron a ADR-028.

## ADR-028: factura por línea, crédito de devoluciones y ejercicios anteriores — mergeada (PR #12, `a405401`, 2026-10-22, autorización del usuario)

- Decisiones del usuario: 1) el crédito de la devolución es el último costo facturado y solo gerente o administrador lo cambia; 2) "lo ideal": la factura cobra unidades y costo por línea de remito, en partes.
- La contadora respondió con las buenas prácticas (RT 17): el ajuste de la transición y el costo de lo vendido de ejercicios cerrados van a 3.1.02.02 (AREA); el IVA de B/C, al costo.
- [x] `c65f2f6`: migración 067 (aplicada en QA, `wsm_sports_erp` y `wsm_simulacion`), servidor, cliente, pruebas, runbook y ADR-028. El CHECK de inventario pasa a la 068.
  - Evidencia: validate 0 (1036 + 115); coverage 96,86/90,83/94,89; `qa:integration` 154/154; RBAC OK; E2E 6/6; simulación 161/161; transición simulada en `wsm_sports_erp` con `--inicio-ejercicio` y `after.ok`.
- [x] AUD-017 (guardián, seguridad, UX y auditor) corregido; detalle en `AUDIT.md`. Migración 068 (`product_cost`, `cost_overridden`) aplicada en QA, `wsm_sports_erp` y `wsm_simulacion`; el CHECK de inventario pasa a la 069.
- [x] `f2c12a4` subido; PR #12 (`feat/factura-parcial-y-area` → `main`) abierto y vinculado. Evidencia: validate 0 (1037 + 115); coverage 96,89/90,69/94,91; `qa:integration` 157/157; RBAC OK; E2E 6/6; simulación 161/161; transición simulada con `after.ok`. Falta la autorización de merge del usuario.
- [x] CI del PR #12: falló la auditoría de dependencias por avisos nuevos (vite, follow-redirects, vitest); `409f94e` npm audit fix (solo lockfile). CI 4/4 verde y merge: `a405401`.
- Respuestas del usuario y la contadora sobre AUD-017 (2026-10-21): pasaron a ADR-029.

## EN CURSO — ADR-029: nota de crédito a recibir de proveedores (rama `feat/nc-a-recibir`, PR #13)

- Usuario: "1- si" (cuenta transitoria para facturas que cobran unidades de más) y "2- no" (la devolución sin remito sigue igual). Contadora: el ajuste de la transición va entero a 3.1.02.02; la diferencia de precio del año en remitos viejos va a 4.2.02.01 (solo el valor del remito, a 3.1.02.02).
- [x] `d2f2439`:
  - migración 069 (aplicada en QA, `wsm_sports_erp` y `wsm_simulacion`): cuenta 1.1.06.01, `excess_quantity`, `credit_expected_amount` y las tablas de notas de crédito;
  - `POST/GET /api/supplier-credit-notes`;
  - en la pantalla, la casilla "El proveedor cobró unidades de más", la columna "NC a recibir" y la cuenta corriente;
  - de paso, en la cuenta corriente del proveedor los pagos ya no salen duplicados y las devoluciones muestran su importe;
  - el CHECK de inventario pasa a la 070.
  - Evidencia: validate 0 (1050 + 117); coverage 96,81/90,52/94,64; `qa:integration` 160/160; RBAC OK (2 casos nuevos); E2E 6/6; simulación 171/171 (paso 16c nuevo); flujo probado en el navegador sobre la base local.
- [x] AUD-018 (guardián, seguridad, UX y auditor externo) corregido; detalle en `AUDIT.md`.
  - Tope de la NC en el total de la factura; excedente solo confirmado.
  - Pago de varias facturas con bloqueo previo (prueba con MySQL real que falla sin el arreglo).
  - IVA controlado y alícuota obligatoria; número normalizado.
  - 069 sin FK y con CHECK, alineada en las bases locales; QA rehecha.
  - Conciliación de 1.1.06.01 en `after.ok`.
  - Libro IVA exportado sin fórmulas.
  - Arreglos de UX, y fecha de hoy en hora argentina en los formularios.
  - **Incidente:** el auditor corrió una prueba fuera de `qa-runner` y una sincronización en segundo plano hizo un SELECT en la base de producción (falló; sin escrituras). Cerrado: la prueba ya no la dispara y el pool rechaza hosts no locales en procesos de prueba.
  - Evidencia: validate 0 (1053 + 119); coverage 96,99/90,62/94,75; `qa:integration` 161/161 ×2 (QA nueva); RBAC OK; E2E 6/6; simulación 171/171; transición simulada en `wsm_sports_erp` con `after.ok` (1.1.06.01 en 0).
- [x] `d2f2439` + `88dbe97` subidos; PR #13 (`feat/nc-a-recibir` → `main`) abierto y vinculado: https://github.com/mauriciobornatici-rgb/WSM-antigravity/pull/13. Falta la autorización de merge del usuario.
- Pendiente del usuario o la contadora (AUD-018):
  1. resto de una NC menor;
  2. remito que llega después;
  3. anulación de una NC;
  4. pagar antes de la NC;
  5. saldo a favor del proveedor;
  6. excedente a resultado o a costo.

## Próximos pasos

1. Usuario: simular todos los procesos con `scripts/simulacion.ps1` según `docs/execution/GUIA_SIMULACION.md`, y hacer la homologación de ARCA con credenciales de prueba.
2. Usuario: antes de desplegar, confirmar que producción usa MySQL 8.0.16 o posterior (lo exige la 062; el runner lo controla). Después, correr en producción los runbooks (`docs/execution/RUNBOOK_REPARACION_STOCK_C1.md`, `RUNBOOK_ASIENTOS_COMPRA_DUPLICADOS.md`) y aplicar las migraciones con el despliegue.
3. I8: migración 070 (CHECK de inventario; las 063-069 son índices, la valuación de ADR-025/027, la factura por línea de ADR-028 y la NC a recibir de ADR-029) — solo después de la reparación en producción (AP2).
- [x] ADR-021 (AUD-009 corregido): condición IVA del cliente (migración 060, sin FK; Inscripto/Monotributista con CUIT), letra controlada antes de numerar (A siempre con CUIT; offline se corrige y audita), sugerencia de letra en POS y pedidos; alertas ARCA (conflicto, verificación > 10 min, rechazados) en el panel y contador en "Facturación". Evidencia: validate 0 (955 + 99); coverage 96,62/90,87/94,10; integración 108/108 ×2; RBAC OK; E2E 6/6; simulación 153/153. Decisiones pendientes del usuario en AUD-009 (anular factura no autorizable, alerta de facturas sin CAE por horas, carga de condiciones existentes, permiso, impresión "Sin especificar").
- [x] ADR-022 (decisiones del usuario sobre AUD-009; AUD-010 corregido): anular y volver a emitir una factura no autorizada (migración 061), alerta de facturas sin CAE a las 24 h, condición IVA cargada en el momento (POS, pedidos, factura manual) y filtro en Clientes, Monotributista recibe B. Evidencia: validate 0 (965 + 100); coverage 96,67/90,71/93,97; integración 114/114 ×2; RBAC OK; E2E 6/6; simulación 153/153. Decisiones pendientes del usuario en AUD-010 (quién reemite, ticket, antigüedad, fecha al cruzar mes, alerta al configurar ARCA).
- [x] ADR-023 (decisiones del usuario sobre AUD-010): cualquiera con facturación reemite; A/B → ticket permitido; reemisión hasta 5 días corridos (después solo administrador, auditado); alerta de 24 h solo desde `arca_configured_at` (migración 061 reaplicada en local y QA). Evidencia: validate 0 (967 + 101); coverage 96,67/90,60/93,97; integración 114/114 ×2; RBAC OK; E2E 6/6; simulación 153/153. El punto 4 quedó resuelto en ADR-024 (nota de crédito interna).
- [x] ADR-024 (usuario, opción b; AUD-011 corregido): la anulación deja una nota de crédito interna NCI, no fiscal. Su texto dice el motivo real. Nunca obtiene CAE: la bloquean el servicio, el adaptador y un CHECK de la migración 062. No entra en la cuenta corriente. El plazo de 5 días se cuenta desde la venta original. El CHECK de inventario pasa a 063. Evidencia: validate 0 (969 + 101); coverage 96,68/90,61/93,97; integración 115/115 ×2; RBAC OK; E2E 6/6; simulación 153/153.
4. [x] Fase H2 (ADR-020, AUD-008): autorización ARCA sin doble CAE ni CAE perdido (número guardado antes de pedir, verificación del número exacto, enfriamiento de 2 min, worker cada 2 min, conflicto terminal), NC con número de ARCA, RG 5616 (condición IVA del receptor). Migraciones 058 y 059; el CHECK de inventario pasa a 060. Evidencia: validate 0 (947 + 91); coverage 96,57/90,67/94,13; integración 104/104 ×3 (14 escenarios ARCA con base real); RBAC OK; E2E 6/6; simulación 153/153. Pendiente del usuario: probar en homologación (NC con CbtesAsoc, Factura/NC C, RG 5616).
5. Riesgos bajos: resueltos en AUD-013. Quedan los preexistentes anotados ahí.

## Límites

Sin mutaciones en la DB remota (`.env` apunta a producción). Migraciones nuevas solo en
QA (`wsm_qa` 127.0.0.1:33308, `docker compose -f docker-compose.test.yml up -d`). Push solo
a las ramas de los PR; sin merge sin aprobación ni despliegue. Flaky conocido: `health-and-correlation.test.js` bajo carga.
Verificación: `npm run validate`, `npm run qa:integration`, `node scripts/qa-runner.js coverage`.
