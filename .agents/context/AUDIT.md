# Evidencia de revisión — WSM SportsERP

## AUD-022 — 2026-11-29 — ADR-037, punto 2 (cobros en efectivo dentro del turno): `planificador`, `guardian-integridad`, `revisor-ux`

Rama `feat/apertura-de-caja-y-pruebas`. No se corrieron seguridad ni el auditor externo sobre este incremento.

**Defecto previo encontrado y corregido:** una venta de mostrador a cuenta corriente con factura se asentaba como cobrada en efectivo. Debitaba Caja, dejaba la factura pagada y al cliente sin la deuda. Venía de antes. La app no está en producción: solo afectó datos de prueba.

**Corregido de la primera versión del cambio**
- Dos pagos en efectivo en un pedido: solo entraba el primero al turno. Ahora se suma el efectivo de la operación y se registra una vez.
- Cuenta corriente y medios desconocidos contaban como efectivo.
- Retiro de pedido sin detallar pagos: la factura asentaba los previstos y el turno no recibía nada.
- Facturar un pedido con dos cajas abiertas: no se podía indicar la caja.
- Interbloqueos nuevos (guardián, verificado leyendo): cobro o factura contra venta de mostrador, retiro, reintegro y cobranza de varias. Ahora todos toman el turno primero. La prueba con operaciones simultáneas pasa también sin el arreglo: no lo demuestra.
- Una segunda parte en efectivo del mismo pedido en el mismo turno suma a su línea y devuelve esa línea. Los demás movimientos conservan su fila propia.
- Pantallas (UX): estado mientras se consultan las cajas, aviso si no se pueden ver, motivo del botón bloqueado, nombre de la caja, textos y nombres accesibles.

**Sin decidir (usuario)**
1. Facturar un pedido con efectivo previsto registra ese efectivo en la caja en ese momento. En un envío el dinero entra después: ¿debe contarse recién al entregar?
2. Retiro de un pedido ya facturado y con saldo: hoy se cobra en Cobranzas y se entrega sin pagos. El punto de venta solo ofrece pedidos sin facturar.
3. Cola sin conexión vieja (venta guardada sin turno): con ninguna caja abierta o con más de una, la venta queda reintentando.
4. Venta de mostrador facturada después con menos efectivo del que se cobró: el turno conserva lo cobrado y la contabilidad asienta lo facturado, sin aviso.

**Pendiente técnico anotado**
- Los cobros no tienen clave de idempotencia: un reintento por corte de red duplica el cobro (contabilidad y turno, coherentes entre sí). Solo lo frena el total de la factura. Ya existía.
- Una venta de mostrador sin factura deja el efectivo en el turno sin asiento hasta que se factura. Ya existía.
- `POST /cash-shifts/:id/payments` con tipo `sale` suma al turno sin asiento. Lo usa la cola sin conexión vieja, por eso no se cerró.
- `createInvoice` controla por separado los pagos y los anticipos contra el total, nunca la suma. Ya existía.
- `POST /collections` sigue sin esquema de validación.
- Al retirar con turno, un medio que el pedido ya tiene registrado en algún turno se saltea entero.
- Un interbloqueo de la base responde 500 fuera del punto de venta (que reintenta una vez).
- La caja elegida queda seleccionada para el cobro siguiente.

## AUD-021 — 2026-11-29 — ADR-035 y ADR-036 (reglas de caja y reclamo al transportista): `guardian-integridad`

Revisión de lo mergeado en el PR #21 (`af95a12..dfb2be7`) y de la rama `feat/apertura-de-caja-y-pruebas`. Solo integridad: no se corrieron seguridad, UX ni el auditor externo sobre este incremento.

**Verificado sano:** aperturas simultáneas de la misma caja, cierre y apertura cruzados, el tope en los dos puntos, y que la diferencia guardada y el asiento usan el mismo importe en la misma transacción. El reclamo no toca stock ni contabilidad.

**Corregido**
- Apertura precargada con el último cierre (M6): el cajero confirmaba sin contar. Ahora el conteo es a ciegas y una diferencia se muestra y se confirma antes de asentarse.
- Importe inicial redondeado a centavos una sola vez y con máximo en el esquema.
- El reclamo al transportista se abre solo si el envío tenía transportista.

**Decisiones del usuario (2026-11-29, ADR-037)**
1. Efectivo que se mueve con la caja cerrada: se declara al abrir como traspaso con Caja 2. Implementado.
2. Cobros en efectivo dentro del turno: implementado (AUD-022).
3. Tope esquivable con un egreso suelto y tope no acumulado: resuelto según buenas prácticas (acumulado por día, egresos sueltos con tope, motivo escrito).
4. El gerente opera la caja y aprueba diferencias. Implementado.
5. Fondo de una caja nueva: arranca en cero y el primer fondo viene de Caja 2. Implementado ("puede ser").

**Sin decidir**
- Venta sin conexión sincronizada después del cierre: deja un sobrante en un turno y un faltante en el siguiente.
- Reclamo al transportista: tope del importe recuperado y cruce con el ingreso real.

**Pendiente técnico anotado**
- El último cierre y el tope vigente se eligen por fecha con precisión de segundo: dos turnos en el mismo segundo no se distinguen (solo pasa en pruebas).
- `createCashTransaction` y `closeShift` bloquean caja y turno en orden cruzado (ya existía).
- El control diario corta en 10 filas y cuenta sobre esas.
- Un envío extraviado dado de baja antes de la migración 078 no puede tener reclamo.
- Control sugerido: comparar el saldo contable de Caja con la suma de los últimos conteos.

## AUD-020 — 2026-11-29 — ADR-032 a ADR-034 (envío extraviado, reintegro, control diario, cierre de caja, respaldos): `guardian-integridad`, `revisor-seguridad` y `revisor-ux`

Revisión de lo mergeado después de `c481d25` (PR #18 y #19) y de la rama `feat/cierre-de-caja-y-respaldos` (PR #20). No se corrió el auditor externo. Cada hallazgo se verificó en el código antes de corregirlo.

**Error de proceso:** el PR #19 se mergeó con un job del CI en rojo (el merge quedó encadenado al chequeo sin frenar ante el resultado). La prueba que fallaba era del control de diferencias de arqueo; el arreglo está en el PR #20. Regla desde ahora: mirar el resultado de los checks antes de mergear, nunca en el mismo comando.

**Corregido**
- **Baja del envío extraviado sin factura** (guardián A1 y A2): acreditaba plata que nunca entró o revertía una venta nunca asentada. Ahora exige que el pedido esté facturado, y toma las unidades facturadas (guardián M1: con faltante de picking fallaba o acreditaba de más).
- **Baja serializada con un lock por nombre** (guardián M2, seguridad 3): el lock de fila se cruzaba con las rutas que toman pedido y después envío. Una devolución pendiente frena la baja. Se controla que el pedido haya quedado "devuelto" antes de registrar la baja.
- **Tiendanube no puede marcar "entregado" un pedido con el envío extraviado** (guardián M3), y el control de extraviados sin dar de baja ya no se apaga si el pedido cambia de estado.
- **Reintegro suelto desde la caja** (guardián M5): `POST /cash-shifts/:id/payments` ya no acepta `refund`. El dinero vuelve al cliente solo por una devolución, con sus topes.
- **Cierre de caja** (seguridad 1): un cajero cierra solo el turno que abrió; el importe contado tiene máximo.
- **Control diario** (seguridad 2; guardián M7 y M8; UX A1 a A3, M1 a M6):
  - la corrida manual reutiliza la de los últimos 3 minutos;
  - diferencias de arqueo con ventana fija de 26 horas (antes "desde el control anterior": correrlo dos veces la ocultaba);
  - avisos de Tiendanube: cuentan los reintentos vencidos y los fallidos del último mes;
  - los controles en rojo se muestran una vez, con su grupo; aviso si el control quedó viejo; anuncio para lector de pantalla; textos sin jerga.
- **Reintegro** (UX M10 a M12): importe con coma, importe en el botón y lo que queda a favor.
- **Respaldo:** su antigüedad se mide con una columna que no depende de la zona horaria de la sesión.

**Decisiones del usuario (2026-11-29, ADR-035)**
1. El gerente sigue viendo todo el control diario.
2. Tope para la diferencia de caja: implementado (por defecto $ 5.000, a confirmar el importe).
3. Cuentas propias de faltante y sobrante de caja: implementado.
4. Apertura con otro saldo que el último cierre: se asienta la diferencia al abrir (interpretación a confirmar).
5. Extravío: merma, con reclamo al transportista en seguimiento: implementado.

**Sin decidir**
- Factura que ya tiene otra nota de crédito: la baja del extraviado se frena.
- Reintegro de pedidos cobrados con tarjeta o MercadoPago: hoy solo efectivo o transferencia.
- Turnos cerrados con diferencia antes de ADR-034: no tienen asiento.
- El usuario de la base que corre el respaldo necesita permiso de escritura en `backup_runs`.

**Pendiente técnico anotado**
- Reintegro sin cliente: el tope es el total de la devolución, no lo cobrado del pedido (guardián M4). Devolución de un pedido sin facturar: el asiento revierte una venta no registrada (ya existía en `approveReturn`).
- Sin pruebas de cliente para Control diario, Envíos y Reintegro. Intermitente en `qa:integration`: un archivo entero falla sin aserción visible (`imports.integration.js` una vez, `shipments.integration.js` otra) y no se reproduce en 10 corridas seguidas. La cobertura falló una vez por una prueba intermitente.
- Tablas de Envíos y Devoluciones en pantalla angosta; foco después de dar de baja un envío; "visto" por control.

## AUD-019 — 2026-11-29 — ADR-030 y ADR-031 (envíos, devoluciones, etapa 0): `guardian-integridad`, `revisor-seguridad`, `revisor-ux` y `auditor-externo`

Revisión del incremento ya mergeado (`2ec598c..1fdf711`, PR #13 y #16). Veredicto del auditor: **con reservas**. Seguridad: nada explotable alto. Cada hallazgo se verificó en el código antes de corregirlo; las correcciones van en la rama `feat/reintegros-y-envios-tiendanube`.

**Corregido**
- **El envío no seguía al pedido** (guardián medio 3, auditor H1): un cambio de estado a mano o informado por Tiendanube despachaba, entregaba o anulaba sin tocar el envío.
  - `transitionOrderStatus` ahora llama a `ShipmentService.syncWithOrderStatus`: crea el envío si el canal informa el despacho, lo cierra como entregado o lo cierra como anulado (estado nuevo `cancelled`).
  - Un pedido con envío ya no se puede pasar a "despachado" con un cambio de estado común (409 `dispatch_requires_shipment`): va por "Despachar", con transportista y destino.
  - Retirar en el local un pedido con envío en curso se rechaza.
- **Envío extraviado o devuelto** (guardián alto 1, auditor H2): registrar la entrega responde 409; con el envío extraviado no se puede volver a despachar ni anular el pedido (devolvería al stock mercadería que no está). Un envío que volvió al local sí puede salir de nuevo.
- **Devolución sin control del pedido** (guardián alto 2 y medio 6, seguridad M-1):
  - solo se devuelve mercadería de un pedido despachado, entregado o completado, al cargar y al aprobar;
  - el cliente de la devolución es el de la venta (409 `return_client_mismatch`);
  - un pedido con una devolución cargada no se puede anular (409 `order_has_returns`);
  - la devolución sin venta se niega salvo que quien llama la habilite (antes se permitía por defecto).
- **Carga inicial de envíos** (guardián medio 4 y bajo 8, auditor H3): migración 075. Los envíos de pedidos ya terminados se cierran, los de pedidos anulados quedan anulados, los pedidos despachados sin fecha de despacho reciben su envío y la dirección se corta al tamaño de la columna.
- **Defecto encontrado por las pruebas nuevas:** despachar sin repetir la dirección borraba la dirección del pedido. Ahora se conserva.
- **Fechas** (guardián bajo 9, auditor H7 y H9, UX A7 y M13): fecha estimada y fecha de la novedad validadas; una novedad no admite fecha futura; "demorado" cuenta desde el día siguiente al estimado; la pantalla muestra fechas en hora argentina con año completo.
- **Enlace de seguimiento** (seguridad E-1, auditor H8, UX M8): solo `http(s)`, en el esquema y al armar el enlace.
- **Novedades que cierran el envío** (UX A5, auditor 2.4): "intento fallido", "devuelto" y "extraviado" exigen el detalle; las dos últimas piden confirmación.
- **Pantalla de devoluciones** (UX A1, A3, A4, M1 a M6; auditor H4): se ve quién recibió, por dónde volvió, por qué volvió cada producto y el motivo de rechazo o anulación. Aprobar pide confirmación. Motivo y estado del producto son obligatorios. Un producto dañado o con falla no puede volver al stock. Campos con etiqueta, cantidad acotada, el pedido se elige por cliente, fecha e importe.
- **Infraestructura** (seguridad E-3 y E-4): `.dockerignore` excluye cualquier `.env`; el CI declara permisos de solo lectura. El CI se fijó en Ubuntu 24.04 (Playwright no soporta 26.04) y se actualizaron dependencias con avisos (`qs`, `undici`, `zod`).
- Pruebas con MySQL real que faltaban (guardián, auditor H10): `integration/shipments.integration.js` (8 casos) y `integration/return-refunds.integration.js` (7 casos).

**Decisiones del usuario (2026-11-29, ADR-032)**
1. Envío extraviado: pérdida y nota de crédito al cliente. Implementado ("Dar de baja y acreditar al cliente" en Envíos).
2. Un gerente puede aprobar la devolución que cargó él mismo.
3. Rol contable: la misma persona puede cargar y pagar. Riesgo aceptado.
4. Devoluciones pendientes con destinos viejos: se rechazan y se cargan de nuevo.
**Pendiente técnico anotado**
- Tablero de envíos: paginación y tarjetas en pantalla angosta (auditor H5, UX A6). La búsqueda, el filtro por fecha y el envío visible desde el pedido ya están.
- Exportaciones: período en el nombre del archivo (UX M14). La coma decimal ya está.
- Despacho: "Nuevo transportista" dentro del diálogo y precarga de localidad y teléfono (UX M11).
- Analíticas de devoluciones por `reason_code`; "quién preparó" en el envío.
- Antes de producción: comparar la colación por defecto de la base con la de `orders.id` y medir `MAX(CHAR_LENGTH(shipping_address))` en el ensayo de restauración.
- Zona horaria del proceso y de MySQL sin configurar: se define con el hosting (1.1).
- La guarda de base solo actúa con `NODE_ENV=development`: confirmar qué declara el `.env` de producción.

## AUD-018 — 2026-10-22 — ADR-029 (rama `feat/nc-a-recibir`): `guardian-integridad`, `revisor-seguridad`, `revisor-ux` y `auditor-externo`

Veredicto del auditor: **con reservas** (huecos operativos que decide el usuario, abajo).
- Guardián: ninguna violación alta; asientos balanceados, sin stock tocado y 2.1.01.02 y 1.1.06.01 conciliadas.
- Seguridad: nada explotable sin permiso; un abuso interno medio.

Cada hallazgo se verificó en el código antes de corregirlo.

**Incidente (auditor):** para revisar, corrió una prueba unitaria (`test/e2eCycle.test.js`) con `node --test`, fuera de `qa-runner`.
- Al cargar el `.env`, una sincronización de stock con Tiendanube en segundo plano hizo **una lectura (SELECT) en la base de producción**.
- La consulta falló por una tabla inexistente; no hubo escrituras.
- Se cerró de dos formas:
  - la prueba ya no dispara esa sincronización;
  - el pool de MySQL se niega a conectar a un host no local desde cualquier proceso de pruebas (`NODE_TEST_CONTEXT` / `--test`), con su prueba.

**Corregido:**
- **Nota sin tope** (seguridad E1, guardián M2, auditor H2):
  - las notas de una factura no pueden superar su total (409 `credit_note_exceeds_invoice`);
  - lo que excede lo esperado se registra como mejor precio solo si el usuario lo confirma (`accept_excess`, 409 `credit_note_exceeds_expected`); la pantalla muestra la diferencia y pide la confirmación.
- **Pago de varias facturas con una foto vieja** (guardián M1): el pago bloquea todas sus facturas, en orden, antes de leer pagos y notas. Una prueba con MySQL real reproduce el caso; falla sin el arreglo.
- **IVA** (seguridad H1, guardián B3, auditor H5):
  - con una sola alícuota, el IVA se controla contra el neto, como por línea;
  - la nota con IVA exige su alícuota: ya no se supone un 21 %.
- **Número de la nota** (seguridad H4): "1-123" y "0001-00000123" son la misma nota.
- **Doble clic** (guardián B4): el duplicado se controla antes que lo pendiente y responde "ya registrada".
- **Proveedor con notas a recibir** (guardián B1): no se puede eliminar.
- **Costo de líneas que solo cobran de más** (guardián B2, auditor H4):
  - no dejan `product_cost`;
  - no cuentan en el crédito sugerido de una devolución.
- **Conciliación** (guardián B5): el control de valuación (`after.ok`) concilia también 1.1.06.01. Las precondiciones de la transición exigen la 069.
- **Migración 069** (guardián B6): sin FK, como la 060 y la 067 (collation de la base de producción); con CHECK `0 ≤ applied_amount ≤ total_amount`.
  - Se alineó en `wsm_sports_erp` y `wsm_simulacion` (se quitaron las FK y se registró el checksum nuevo); QA se rehízo desde cero.
- **Esquemas** (seguridad H2, H3): topes de importe en factura y nota (400 en lugar de 500); fecha de la nota como AAAA-MM-DD real.
- **Libro IVA Compras exportado** (seguridad E2): el CSV se arma con `exportUtils` (celdas entre comillas y sin fórmulas).
- **Listado de notas** (seguridad H5): columnas explícitas.
- **Pantalla:**
  - "Cargar NC" solo para quien es de compras (auditor H6);
  - la casilla de unidades de más está arriba de los remitos (UX A2):
    - avisa cuando cambia la lista y cuando quita remitos marcados;
    - con la casilla marcada, el texto de lista vacía cambia.
  - en la nota:
    - errores junto a cada campo, "Neto (sin IVA)" o "Importe" según la letra, y aviso ámbar del excedente (UX A1, M2, M3);
    - en una B, la alícuota divide el mismo total.
  - "NC" se explica, el nombre accesible contiene el texto visible y se ve "NC recibida" (UX M4, B8);
  - fecha de hoy en hora argentina en la nota, la factura, el pago, la orden de compra y la contabilidad (UX M5, auditor H5);
  - en la cuenta corriente:
    - lo pendiente muestra las notas de crédito y el progreso las incluye (UX A3);
    - avisa si no se pudieron cargar las notas (UX M6);
    - las devoluciones sin ajuste valen 0 (UX M1).
- **Docs** (auditor H3): runbook de valuación (remitos facturados con la OC y `after.ok`); TASKS y DECISIONS al día.

**Decisiones del usuario o la contadora (pendientes):**
1. Nota menor a lo esperado: ¿se da por perdido el resto (contra resultado) y con qué permiso?
2. Unidades que llegan después en otro remito: ¿se cruza ese remito con la nota a recibir de la factura, o se indica no usar la marca en ese caso?
3. Nota cargada con error: procedimiento de anulación (contra-asiento y estado de la factura).
4. Pagar antes de recibir la nota: ¿limitar el pago a total − crédito pendiente, o solo avisar?
5. Saldo a favor del proveedor (pagado de más): imputación a otras facturas o reintegro.
6. Nota mayor a lo esperado: hoy va a 4.2.02.01 confirmada por el usuario; ¿la contadora prefiere corregir costo?
- Permiso: cargar notas y la marca ya son solo de gerente y administrador (`procurement.manage`).

**Residuales (sin cambio):** la reversión de una NC con varias alícuotas confía en las líneas que trae; no se controla contra el IVA que tomó la factura.

## AUD-017 — 2026-10-21 — ADR-028 (rama `feat/factura-parcial-y-area`): `guardian-integridad`, `revisor-seguridad`, `revisor-ux` y `auditor-externo`

Veredicto del auditor: **con reservas**. El mayor queda consistente en todos los caminos revisados. Seguridad: nada explotable. Cada hallazgo se verificó en el código antes de corregirlo.

**Corregido:**
- **Endpoint de costos sugeridos** (seguridad 1, auditor H1): respondía 500 siempre por HTTP. En Express 5, `req.query` se vuelve a leer de la URL y perdía la lista ya convertida. Ahora se lee `req.validatedQuery`, con una prueba de la consulta como texto.
- **Factura en partes** (guardián 4, auditor H3): solo la primera parte corregía el costo. Ahora cada parte lo corrige mientras el producto tenga el costo del remito o el que dejó una factura anterior de esa línea. Para eso se agregó `supplier_invoice_items.product_cost` (migración 068). Un costo cambiado a mano en el medio no se pisa.
- **Crédito del borrador** (guardián 1, auditor H5): si compras no lo cambió (`cost_overridden`, migración 068), la aprobación toma el último costo facturado de ese momento. Si no hay costo facturado, queda el del borrador.
- **Foto vieja** (guardián 2): la aprobación de la devolución bloquea al proveedor antes de la primera lectura simple, y el asiento `goods_received` se lee con `FOR SHARE` en la factura y en la devolución.
- **Precios con más de 2 decimales** (guardián 3): el importe de la línea se redondea una vez, con el precio tal como lo imprime la factura (servidor y pantalla, hasta 4 decimales).
- **Libro IVA Compras** (guardián 5): las devoluciones salen de su asiento (crédito al proveedor e IVA revertido). Lo no facturado queda afuera.
- **Transición** (guardián 6, 8 y 5 de decisiones; auditor H6):
  - abre el puente por unidades pendientes, así que un remito facturado en parte abre lo que le queda;
  - `--inicio-ejercicio` en hora argentina, obligatorio para aplicar.
- **Dos líneas del mismo producto** en un remito (guardián 7): la devolución recorre todas, primero lo no facturado, con tope por la suma de las líneas.
- **Remitos facturados con la OC** (auditor H2): se pueden facturar desde la pantalla, con aviso.
- **Factura grande** (seguridad 4, auditor H4): `POST /api/supplier-invoices` acepta 64 kB, que alcanzan para las 500 líneas del esquema. El resto de las rutas sigue en 10 kB.
- **Seguridad, otros:**
  - `items` sin remitos devuelve 400;
  - la auditoría guarda el costo aplicado, el sugerido y si se cambió;
  - las sugerencias traen una fila por producto (`ROW_NUMBER`), no todo el historial.
- **UX:**
  - el costo de la devolución no muestra $0 mientras carga, si falla o sin remito: dice "Calculando…", "Reintentar" o "Elegí el remito";
  - para quien no es de compras se muestra como texto;
  - vaciarlo vuelve al último facturado;
  - en la tabla de líneas, cada error se explica en texto junto al campo, y el foco va al primero;
  - las etiquetas nombran el remito y la línea con costo distinto lo dice;
  - hay resumen de unidades, botones "Todo lo pendiente" y "Ninguna", y un pie con el neto;
  - los importes calculados usan formato es-AR;
  - el IVA editado se conserva mientras no cambie el neto de esa alícuota;
  - al cambiar de proveedor se limpian los remitos;
  - controles de 44 px en tablet, voseo, y etiquetas asociadas a sus campos.
- **Docs** (auditor H7): ADR-027 y el plan dicen 3.1.02.02 para D4; el CHECK de inventario pasa a la 069.

**Residuales anotados (sin cambio):**
- `supplier_invoice_items.unit_cost` tiene 2 decimales: 3 u por $100 guardan $33,33 y devolverlas acredita $99,99.
- La reversión de IVA de una devolución usa la proporción de la última factura del proveedor, no la de la factura que cobró esas unidades (ADR-011).
- El patrón `req.query` de Express 5 afecta a otros controladores que dependieran de valores convertidos por Zod (no hay ninguno conocido con efecto).
- UX:
  - el formulario de factura supera las 500 líneas de código (conviene partirlo);
  - no hay confirmación antes de registrar una factura con diferencias.

**Pendiente del usuario o de la contadora:**
1. **Factura por más unidades de las que quedan en el remito** (el proveedor cobra unidades devueltas y manda la NC después): hoy no se puede cargar. ¿Se habilita una cuenta "NC a recibir"?
2. **Devolución sin remito** de un producto que ese proveedor nunca entregó: se permite, al costo del producto. ¿Se exige una compra previa a ese proveedor?
3. **Contadora:**
   - ¿Todo el ajuste final de la transición va a 3.1.02.02, aunque una parte venga de hechos del año?
   - ¿Las diferencias de precio del año en remitos anteriores a ADR-027 van a 3.1.02.02 o a resultado?

## AUD-016 — 2026-10-18 — ADR-027 completo (rama `feat/revaluacion-stock`): `guardian-integridad`, `revisor-seguridad`, `auditor-externo` y `revisor-ux`

Veredicto del auditor: **con reservas**. El núcleo es correcto (asientos balanceados, orden de bloqueos, CMV sin duplicar, D1-D9). Hubo tres agujeros que rompían el invariante 1 después de la transición, uno de ellos inducido por el runbook. Cada hallazgo se verificó en el código antes de corregirlo.

**Corregido (técnico):**
- **Remitos anteriores a la transición** (auditor H1/H2/H4, guardián A1):
  - su factura va contra 3.1.03.01 y no suma inventario otra vez;
  - la rama del puente se decide por "hay remitos puenteados", así que un remito devuelto completo antes de facturar ya no debita inventario;
  - un remito cuya OC se facturó sin nombrar remitos cuenta como facturado (`receptionInvoicing.js`, un solo criterio para transición, devolución y listados). La devolución contra él baja la deuda; en pantalla figura "facturado con la orden de compra".
  - Runbook corregido.
- **Seguridad E1 (media-alta):** Depósito ya no cambia el costo con un remito sin OC.
  - Un costo distinto al del producto exige `PRODUCTS_COST_EDIT` (403). El producto sin costo toma el tipeado (D6).
  - En pantalla el costo queda de solo lectura.
  - El alta de producto con costo fijo también exige el permiso.
- **Seguridad E2:** cantidades enteras en las devoluciones a proveedor (esquema, aprobación y pantalla).
- **Remitos:**
  - sin OC no aceptan `po_item_id`;
  - con OC el proveedor tiene que ser el de la OC;
  - `unit_cost` con máximo.
- **Auditor H3:** una línea de OC sin costo ya no traba el remito. Toma el costo del producto, y si tampoco tiene, el mensaje dice quién lo carga y dónde.
- **Reingreso de mercadería que salió sin costo** (anulación y devolución de cliente): entra contra 3.1.03.01 (guardián M3).
- **Transición:**
  - excluye los pedidos anulados del CMV histórico;
  - guarda en el movimiento el costo usado;
  - normaliza estados;
  - lista los remitos abiertos con devoluciones previas sin remito;
  - avisa en la simulación;
  - el runbook pide aplicar las migraciones sin arrancar el servidor (workers) y simular sobre una copia.
- **Reversión manual:** un asiento con líneas de 1.1.04.01 o 2.1.01.02, o con movimientos vinculados, ya no se revierte a mano (409). Se exceptúan las compras duplicadas `reception` del runbook.
- **Ubicaciones:** se comparan sin mayúsculas ni acentos, como MySQL (transferencias, conteos, Mermas, stock inicial).
- **Bloqueos:**
  - 409 `busy` en venta, cambio de estado de pedido, garantía y ajuste de conteo;
  - la recepción escribe el stock antes de los asientos de revaluación;
  - la garantía solo bloquea stock si el estado puede moverlo.
- **Costo 0 con stock valuado:** bloqueado (409). Sin esto, el costo siguiente volvía como ajuste de apertura.
- **Limpieza:**
  - se quitaron la ruta rota `POST /products/tiendanube/bulk-update` (siempre 500) y el esquema muerto de movimientos libres;
  - la simulación del script de transición avisa que bloquea productos.

**Residuales anotados (bajos, sin cambio):**
- Al anular un pedido armado con faltante offline, no se revierte la parte del faltante. El mayor de Inventario no se afecta.
- La reemisión de facturas anteriores deja los movimientos apuntando al asiento revertido. El importe es correcto.
- En un pedido con productos de costo 0 y otros con costo, la devolución revierte el CMV del de costo 0 al costo de hoy.

**Pendiente del usuario o del contador:**
1. **Devolución a proveedor de mercadería ya facturada:** el crédito contra Proveedores sale del costo que tipea quien carga la devolución (Depósito incluido, ya era así desde ADR-011). ¿Lo deja así, toma el último costo facturado, o solo gerente o administrador puede cambiarlo?
2. **Factura por menos unidades que el remito:** hoy la diferencia baja el costo (D1). ¿Las facturas parciales deberían saldar solo lo facturado?
3. **Contador:**
   - CMV histórico de la transición, en el período del corte o contra 3.1.03.01 (va con D4);
   - IVA de facturas B/C al costo (con costo fijo termina en 4.2.02.01).

**Evidencia:**
- validate 0 (servidor 1032 + cliente 113, lint, tipos, build);
- cobertura 96,79/90,76/94,72;
- `qa:integration` 152/152 (pruebas nuevas: factura de remito anterior, remito devuelto completo, reingreso sin costo, devolución contra remito facturado por la OC, 403 de costo);
- RBAC OK;
- E2E 6/6;
- simulación 161/161 (mayor = stock valuado);
- transición simulada en `wsm_sports_erp` con `after.ok` true (70 remitos para revisar, todos con una factura de la OC que no nombra remitos).

## AUD-015 — 2026-10-17 — `guardian-integridad` sobre la revaluación del stock (ADR-027, rama local `feat/revaluacion-stock`)

**No se mergea: falta definir el método de valuación.** El código está bien armado: es atómico, balanceado, no duplica en los reintentos y respeta el orden de locks. El problema es la premisa.
- **A2, alta, verificado:** el mayor de 1.1.04.01 **no es** stock × `purchase_price`.
  - Las compras entran al costo de la factura.
  - La recepción entra stock sin asiento hasta que llega la factura.
  - La devolución a proveedor y las garantías salen a costos históricos; las devoluciones de clientes reingresan al costo vendido.
  - En cambio, las ventas y el armado de pedidos descuentan a `purchase_price`.
  - Es una inconsistencia **anterior** al importador. Revaluar todo el stock duplica valor cuando se compra más caro y después se sube el costo, o cuando el costo era 0.
- **A1, alta:** varias salidas (venta de mostrador, retiro, armado del pedido, garantías) leen el costo de una foto tomada antes de bloquear el stock. Si el costo cambia en el medio, el CMV sale al costo viejo.
- **Media:**
  - **M1:** ciclos de interbloqueo nuevos con pedidos no de mostrador, recepciones y conteos, que bloquean el producto antes que el stock.
  - **M2:** hay dos reglas de costo (`purchase_price || cost_price` en el CMV contra `purchase_price` en la revaluación).
  - **M3:** un pedido facturado antes del picking asienta el CMV y sus unidades reservadas se revaluarían.
- **Baja:**
  - la importación bloquea el stock de todos los productos actualizables;
  - el aviso de la vista previa sale de la foto;
  - un centavo en el stock inicial de Tiendanube;
  - las pruebas no cubren concurrencia;
  - `INSERT IGNORE` de la cuenta.
- **Pendiente del usuario:** elegir el método de valuación.
  - **(a) Costo de última compra (reposición):** el costo se actualiza solo con cada factura de compra y revalúa el stock anterior. Coincide con RT 17/41 y con el criterio impositivo.
  - **(b) Promedio ponderado.**
  - **(c) Costo estándar** con cuenta de diferencia de precio.
  - Cualquiera de las tres exige ordenar compras, recepciones, devoluciones y salidas.

Lo que sigue en `main`: la importación avisa que el valor contable del stock no se ajusta solo (es correcto para el estado actual).

## AUD-014 — 2026-10-17 — importador (ADR-026): `guardian-integridad`, `revisor-seguridad` y `revisor-ux`

**Guardián.** El stock, los movimientos y los asientos quedaron consistentes y el reintento de productos es idempotente. Corregido:
- [x] **Alta: clientes y proveedores sin CUIT se duplicaban al reimportar.** Ahora se reconocen por nombre exacto, con lock por nombre durante la importación. Dos iguales en un archivo son error y varios iguales en la base piden el CUIT.
- [x] **Media:**
  - un costo con más de 2 decimales dejaba el asiento un centavo distinto del movimiento: el costo se redondea a centavos, también en el alta manual;
  - con importaciones concurrentes, las lecturas del catálogo y de familias veían una foto vieja (TypeError o FK): ahora son lecturas con lock, también en `resolveProductFamily`;
  - `"0.125"` se leía como 125: un grupo de miles nunca sigue a un 0. La vista previa muestra precio, costo y stock leídos de los primeros productos.
- [x] **Baja:**
  - interbloqueo o espera de lock → 409 `busy` y la pantalla reintenta la tanda;
  - `FOR UPDATE` solo si se actualiza;
  - SKU comparado sin acentos, como la colación;
  - valores de catálogo creados con auditoría y aviso si están inactivos (`ON DUPLICATE KEY` en vez de `IGNORE`);
  - topes de importes y cantidades;
  - sin stock inicial en Cuarentena, Mermas ni Devoluciones a Proveedores.
- **Queda anotado (preexistente):** código de barras único sin lock (igual que el alta manual).

**Seguridad.** Sin hallazgos explotables: permiso antes de leer el cuerpo, SQL con columnas fijas, sin prototype pollution ni escalada. Corregido:
- [x] CSV injection en las descargas: `convertToCSV` muestra como texto lo que empieza con `=`, `+`, `-`, `@`. Vale para todas las exportaciones de la app.
- [x] El lock por CUIT se calcula con el valor ya normalizado.
- [x] El `.xlsx` se lee sin Web Workers (`read-excel-file/web-worker`): la CSP de helmet bloquearía los `blob:` en producción.
- [x] `authenticateToken` consultaba la sesión hasta 9 veces por petición (una por router montado en `/api`): ahora una sola vez.
- **Verificado:** las dependencias nuevas (`read-excel-file`, `write-excel-file`, `unzipper-esm`, `worker-f`) son del mismo autor, sin scripts de instalación, con `npm audit signatures` OK y 0 vulnerabilidades.
- **Queda para el despliegue:** el límite de 500 peticiones cada 15 minutos por IP puede cortar un archivo grande (unas 100 tandas). Subir `API_RATE_LIMIT_MAX` o importar en archivos más chicos.

**UX.** Corregido:
- [x] **Foco:** sigue a cada paso y vuelve al botón al cerrar (`DialogTrigger`).
- [x] **Vista previa:** marcar "Actualizar los que ya existen" ya no la reinicia.
- [x] **Archivo:** se puede volver a elegir el mismo archivo después de corregirlo.
- [x] **Cierre a mitad de la importación:** sin X, con aviso y con `beforeunload`. Las respuestas viejas se descartan.
- [x] **Accesibilidad:**
  - barra de progreso con su valor accesible (componente compartido);
  - una sola región en vivo, que anuncia cada 25 %;
  - contraste AA de las etiquetas en modo claro y oscuro;
  - errores y avisos con ícono y texto, no solo color.
- [x] **Celulares:** filas en tarjetas, un único scroll y pie fijo.
- [x] **Mensajes:**
  - del corte, con cuántas filas faltan y "Importar otro archivo";
  - de archivo dañado o `.xls` viejo, en castellano.
- [x] **Plantilla:** la fila de ejemplo se descarta; leyenda de columnas obligatorias.
- [x] **Formularios y textos:**
  - formularios de proveedor con etiquetas asociadas; en la edición el CUIT no es obligatorio;
  - "Categoría" unificada;
  - voseo en el formulario de producto;
  - descarga del listado con `;` y nombre en castellano;
  - "Importar N productos";
  - pasos numerados.

**Decisiones pendientes del usuario:**
1. Si cambiar el costo de un producto que ya tiene stock debe generar un asiento de revaluación. Hoy la importación lo avisa y la edición manual no lo hace.
2. El cajero puede importar clientes, porque ya puede darlos de alta a mano. ¿Se mantiene?

Evidencia: validate 0 (998 + 110); coverage 96,79/90,78/94,42; integración 127/127 (5 de importación con base real, incluida una carrera de CUIT); RBAC OK (5 casos nuevos); E2E 6/6; simulación 153/153. Prueba en la app: plantilla generada y releída en el navegador, vista previa y una importación real en la base de simulación (productos, stock y asiento verificados).

## AUD-013 — 2026-10-16 — riesgos bajos anotados (rama `fix/riesgos-bajos`), `guardian-integridad` y `revisor-seguridad`

**Lo que se resolvió** (los riesgos bajos anotados en AUD-009 a AUD-012):
- **CUIT repetido de clientes (AUD-012):** alta, edición y condición IVA con lock por CUIT (`utils/namedLock.js`), igual que proveedores. El CUIT se compara sin guiones, puntos, espacios ni barras, y se limpia lo que trae un pegado (guiones largos, dígitos de ancho completo, caracteres invisibles). Un CUIT vacío se guarda NULL; antes daba un falso "ya existe". Solo se controla si el CUIT cambia, así que un duplicado viejo sigue siendo editable. Proveedores usan el mismo criterio.
- **Ediciones simultáneas de un cliente (AUD-009):** la ficha manda lo que cargó (`expected`). Si otro guardó otro valor mientras tanto, responde 409 `client_changed` en vez de pisarlo. Un saldo o puntos movidos por una venta no cuentan. La baja bloquea la fila: una edición y una baja simultáneas terminan en 404.
- **Cheque en la reemisión (AUD-010):** el cheque pasa al cliente nuevo. Queda a nombre del anterior si también pagó otras facturas o si la factura pasa a Consumidor Final (alguien a quien reclamarle). Su historial registra la reemisión y la auditoría lista los cheques.
- **Año de numeración (AUD-011):** NCI, NC, OC, recepciones y devoluciones a proveedor usan el año argentino (`utils/businessDate.js`), cualquiera sea la zona del servidor.
- **Reemisión que choca con otra operación (AUD-010):** se reintenta (hasta 3 veces) ante un interbloqueo o una reversión del mismo asiento. Una espera de lock agotada, o un choque que persiste, responde 409 `busy` en vez de 500. La lectura final queda fuera del reintento.
- **Cola offline vieja (AUD-009):** al facturar por `POST /api/invoices` un pedido de mostrador hecho sin conexión, la letra se corrige en vez de dar 422 en cada reintento. Queda auditado (`invoice_type_requested`, `offline_replay`, `offline_captured_at`).
- **Test intermitente (AUD-005):** la anulación de una OC que compite con la aprobación de una recepción daba un 409 distinto según cuál llegara primero. Ahora el control de mercadería va antes que el de transición: siempre "ya tiene mercadería recibida", que también es mejor mensaje para una OC parcial o recibida. 15 corridas aisladas y 4 completas, sin fallas.
- **Pantalla:** el diálogo de baja de cliente tenía textos sin acentos y decía "permanentemente". Ahora explica que se conserva el historial y no deja eliminar un cliente con saldo (el servidor ya lo impedía).

**Guardián (AUD-013):** sin violaciones de invariantes. Lo técnico quedó corregido:
- [x] **Media:** el conteo de imputaciones del cheque leía la foto vieja de la transacción. Ahora es una lectura con lock (`FOR SHARE`).
- [x] **Media:** orden de locks. Los cheques se bloquean por la factura vieja antes de tocar imputaciones y cobros, en el mismo orden que una cobranza.
- [x] **Media:** una reversión manual simultánea del asiento se resolvía por clave duplicada. `reverseDocumentEntries` ahora bloquea los asientos y lee "no revertido" con lock. Hay prueba con base real de la carrera: se revierte una sola vez y la reemisión termina.
- [x] **Baja:** la lectura posterior al commit quedó fuera del reintento; la conexión que no pudo soltar un lock se descarta; se audita la letra pedida aunque no venga (B por defecto); tope de `expected.address` según la columna.
- **Queda anotado (bajo, preexistente):**
  - una baja de cliente simultánea con una venta que le carga deuda puede confirmar con saldo 0. Bloquear el cliente en la factura invertiría el orden de locks con la numeración;
  - los reintentos y rollbacks dejan huecos en `entry_number` (AUTO_INCREMENT);
  - el plazo de 5 días usa `CURDATE()` de MySQL;
  - los nombres de `GET_LOCK` valen para toda la instancia (solo serializan de más);
  - ante `client_changed` el diálogo se cierra y se pierde lo tipeado.

**Seguridad:** sin hallazgos explotables. Endurecido:
- [x] liberación del lock fallida → conexión descartada;
- [x] normalización Unicode del CUIT;
- [x] `tax_id` con tope de 50 caracteres (clientes y proveedores);
- [x] espera de lock de 3 s;
- [x] `offline_captured_at` solo vale para pedidos de mostrador y queda auditado.
- **Anotado:** el control de duplicados recorre la tabla (sin índice para el CUIT normalizado). Hoy es chica; si crece, conviene una columna generada con índice.

**Decisiones pendientes del usuario:**
1. Migración nueva con índices en `customer_check_allocations(invoice_id)` y `transactions(reference_id, type)`. Hoy la reemisión, y cualquier consulta de cobros por factura, recorre y bloquea esas tablas completas.
2. Los cheques ya depositados, rechazados o endosados también cambian de cliente al reemitir. ¿Se mantiene?
3. Un cheque que pagó varias facturas queda en el cliente anterior, mientras el cobro de la factura reemitida pasa al nuevo. ¿Se acepta?

Evidencia: validate 0 (986 + 103); coverage 96,73/90,78/94,12; integración 122/122 ×2 (nuevas: carrera de CUIT, edición vieja, cheque movido y compartido, reversión manual concurrente); RBAC OK; E2E 6/6; simulación 153/153.

## AUD-012 — 2026-10-14 — `revisor-seguridad` y `revisor-ux` sobre lo mergeado en el ciclo ADR-020 a ADR-024

**Seguridad.** No hay hallazgos explotables altos ni medios. Revisado sin problemas: RBAC, CSRF, validación, SQL dinámico y bloqueo de CAE de las notas internas.
- [x] **Baja:** la ventana de 5 días se podía eludir encadenando más de 20 reemisiones. Ahora el tope es 50 y, si la cadena no llega a la factura original, se trata como vencida (solo administrador).
- [x] **Endurecimientos:**
  - `PUT /clients/:id` valida el CUIT del Responsable Inscripto contra la condición efectiva.
  - El 503 `arca_unreachable` ya no devuelve el texto del SDK (va al log).
  - El runner vuelve a fallar si un CHECK ya existe, en lugar de darlo por aplicado.
  - Antes de crear un CHECK se exige MySQL 8.0.16 o posterior.
  - La reemisión bloquea el pedido antes de mirar si tiene devoluciones en curso.
- **Queda anotado (bajo):** carrera de CUIT duplicado entre dos altas simultáneas, porque no hay índice único (el mismo patrón ya existente).
- **Decisión ya tomada (ADR-023):** cualquiera con facturación reemite, también cambiando el cliente con saldo o pasando A/B a ticket. Se informó al usuario.

**UX y accesibilidad.** 3 altos, 10 medios y varios bajos, todos corregidos por un implementador y revisados por el coordinador.
- **Altos:**
  - cliente Responsable Inscripto sin CUIT en el cobro: el aviso permite cargarlo y hay un botón "Emitir factura B";
  - foco y resumen del paso de confirmación en la reemisión.
- **Medios:**
  - aviso de condición: sin condición preseleccionada, con Enter y Escape, foco, error del CUIT bajo el campo y `role="group"`;
  - facturación de pedidos y manual: factura A sin CUIT bloqueada en pantalla;
  - tarjeta de alertas: motivo completo y enlace a Facturación;
  - enlace de las alertas a la nota de crédito, que queda resaltada;
  - pestaña de la URL validada y sincronizada;
  - motivo de las notas internas visible;
  - contraste de las insignias.
- **Bajos:** etiquetas accesibles, alta rápida dentro de un formulario, textos unificados y lector de pantalla del contador del menú.

Evidencia: validate 0 (972 + 101); coverage 96,67/90,60/94,00; integración 115/115 ×2; RBAC OK; E2E 6/6; simulación 153/153 sobre la base de simulación recién creada.

## AUD-011 — 2026-10-14 — `guardian-integridad` sobre ADR-024 (nota de crédito interna)

- **Verificado sano:** ningún camino lleva una nota interna a ARCA. Se revisaron:
  - el endpoint de autorización, el servicio y el adaptador;
  - el worker de recuperación y las escrituras internas de ARCA;
  - los otros dos lugares que crean notas (devolución y manual).
  La nota no se cuenta dos veces en cuenta corriente, caja, asientos ni topes de NC.
- [x] **Media:**
  - **La 061 se había editado después de aplicarse.** Volvió a la versión del commit, y el CHECK pasó a una migración 062 nueva. El reset de local y QA quedó documentado.
  - **La nota decía "error de ARCA" aunque ARCA no hubiera intervenido** (ticket, o factura nunca enviada). Ahora el texto y el `reference_type` dependen del caso real.
- [x] **Baja:**
  - **CHECK:** quedó estricto en las dos direcciones y no deja pasar valores vacíos.
  - **Notas internas:** se reconocen por estado o por tipo, en todos lados.
  - **Migraciones:** el runner tolera un CHECK ya creado.
  - **Numeración NCI:** concilia contra el máximo existente.
  - **Reemisión:** se rechaza si hay un número de ARCA pendiente.
  - **Plazo de 5 días:** se cuenta desde la venta original.
  - **Notas anónimas:** se muestra el nombre del comprador.
- **Queda anotado (bajo):** el año de la NCI sale de la hora del servidor, igual que en las NC. El CHECK requiere MySQL 8.0.16 o posterior, igual que la 044.
- **Decisiones confirmadas por el usuario (2026-10-14):**
  - [x] `arca_configured_at` se fija una sola vez y no se reinicia al pasar de homologación a producción;
  - [x] una nota interna no se puede anular, por diseño.
- **Pruebas:** también falló la integración por datos acumulados en QA (más de 100 alertas de corridas anteriores). Ahora el archivo de pruebas ARCA limpia al empezar sus propios puntos de venta de prueba (≥ 9000).

Evidencia: validate 0 (969 + 101); coverage 96,68/90,61/93,97; integración 115/115 ×2 (5 escenarios de reemisión y nota interna con base real, incluido el CHECK); RBAC OK; E2E 6/6; simulación 153/153. Prueba manual en la app local: la nota NCI-2026-0001 se creó con su texto, la autorización respondió 409 y la nota no aparece en la cuenta del cliente.

## AUD-010 — 2026-10-14 — `guardian-integridad` sobre ADR-022 (reemisión, alerta de 24 h, condición en el momento)

- [x] **Alta: la deuda desaparecía si se reemitía a Consumidor Final.** El mayor dejaba de conciliar con la cuenta corriente. Ahora responde 409 `outstanding_requires_client`.
- [x] **Media:**
  - Cambios de letra entre familias (A/B ↔ C/ticket) cambiaban el IVA asentado. Ahora: A↔B, ticket→A/B, C→C; nunca electrónica→ticket (422 `reissue_letter_not_allowed`).
  - Pedido y devoluciones con el cliente viejo: el pedido sigue siempre al cliente de la factura y una devolución en curso bloquea la reemisión.
  - Costo recalculado distinto del revertido: ahora se copian las líneas del asiento de costo.
  - Rótulo incoherente de la anulada si ARCA mueve su número provisorio: se guarda `annulled_label` (migración 061, reaplicada en local y QA).
- [x] **Baja:**
  - Saldo guardado con piso en cero.
  - Líneas en cero de asientos viejos se omiten al revertir.
  - Alerta de 24 h solo sin intentos y solo NC de facturas electrónicas.
  - No se reemite a un cliente dado de baja.
  - Mismo cliente y letra: se permite si cambiaron CUIT o condición.
  - TASKS ya dice 062.
- **Queda anotado (bajo):**
  - el cheque conserva al cliente viejo como emisor;
  - una reversión manual simultánea del mismo asiento o un interbloqueo con el retiro responde 500 sin corrupción (sin reintento);
  - la carrera reemisión/toma ARCA y reemisión/cobro solo tienen prueba con mock.
- **Decisiones de negocio (usuario, 2026-10-14, ADR-023):**
  1. [x] Cualquiera con permiso de facturación puede reemitir.
  2. [x] Se permite A/B → ticket.
  3. [x] 5 días corridos ("lo que se estile": plazo de ARCA para bienes); después solo el administrador, auditado.
  4. [x] El usuario entendió "reversión" como si correspondiera una nota de crédito. Se le explicó que la factura sin CAE no existe para ARCA y no admite NC fiscal. Eligió la nota de crédito interna (ADR-024).
  5. [x] La alerta de 24 h solo cuenta lo emitido después de configurar ARCA (`arca_configured_at`).
  Evidencia: validate 0 (967 + 101); coverage 96,67/90,60/93,97; integración 114/114 ×2; RBAC OK; E2E 6/6; simulación 153/153.

Evidencia: validate 0 (965 + 100); coverage 96,67/90,71/93,97; integración 114/114 ×2 (20 escenarios ARCA y 4 de reemisión con base real); RBAC OK (4 casos nuevos); E2E 6/6; simulación 153/153. El primer `validate` se cayó al cerrar Node por una aserción de libuv en Windows después de compilar bien; la segunda corrida dio 0.

## AUD-009 — 2026-10-13 — `guardian-integridad` sobre ADR-021 (condición IVA del cliente y alertas ARCA)

- [x] **Alta: la letra A quedaba pegada en el POS** y el servidor aceptaba una Factura A sin cliente o sin CUIT. Era una factura que nunca se iba a poder autorizar ni anular.
  - Ahora toda Factura A exige un cliente con CUIT de 11 dígitos (422 `invoice_cuit_required`). El control se hace antes de numerar, y también cuando la condición no está cargada.
  - El POS vuelve a B al limpiar o cambiar el cliente si no hay sugerencia.
- [x] **Media:**
  - Responsable Inscripto o Monotributista con DNI: el esquema y los formularios exigen CUIT de 11 dígitos para esas condiciones.
  - Venta offline reproducida: ya no se emite con una letra que ARCA rechaza. La letra se corrige (el número sigue siendo provisorio) y el cambio queda en la auditoría de `POS_CHECKOUT` (`invoice_type_requested` / `invoice_type_issued`).
  - Las alertas ahora incluyen los rechazados (pendientes sin CAE y con motivo). Los contadores son exactos, los conflictos van primero y se muestra el número pedido a ARCA.
  - Migración 060 sin FK a `tax_conditions`: en producción los ids o la intercalación podrían ser otros, y la migración corre al arrancar. Los nombres salen de la lista compartida `CLIENT_TAX_CONDITIONS`. La 060 solo estaba en local y QA: se deshizo y se volvió a aplicar.
- [x] **Baja:**
  - Los errores de red se muestran en español en la tarjeta.
  - La facturación de pedidos considera la condición de la empresa, igual que el POS.
  - TASKS ya dice 061 para el CHECK de inventario.
- **Queda anotado (bajo):**
  - La cola offline vieja (ventas sin turno) pasa por `POST /api/invoices` con el control estricto: una letra incorrecta da 422 en cada reintento.
  - La edición de cliente no usa lock: dos ediciones simultáneas se pisan, aunque queda auditado.
  - `offline_captured_at` declarado por el cliente evita el control estricto (se corrige la letra en vez de rechazar). Es el mismo riesgo aceptado en ADR-011.
- **Decisiones de negocio pendientes:**
  1. Camino para anular una factura emitida que no se puede autorizar (hoy no existe).
  2. ¿Las alertas deben incluir facturas sin CAE después de X horas, sin ningún intento?
  3. Cargar la condición de los clientes existentes. Sin ella, a un Inscripto se le sigue facturando B sin control.
  4. ¿Hace falta un permiso para cambiar la condición? Hoy la puede cargar el cajero en el alta rápida.
  5. ¿La factura debe imprimir "Sin especificar" en vez de "Consumidor Final" cuando la condición es desconocida?
  6. Confirmar en homologación que el Monotributista recibe A (RG 5616).
- **Antes de desplegar en producción:** nada, porque la 060 ya no depende de `tax_conditions`. Reversión: `ALTER TABLE clients DROP COLUMN tax_condition_id`.

Evidencia: validate 0 (955 + 99); coverage 96,62/90,87/94,10; integración 108/108 ×2 (18 escenarios ARCA con base real); RBAC OK; E2E 6/6; simulación 153/153.

## AUD-008 — 2026-10-13 — `guardian-integridad` sobre ADR-020 (autorización ARCA)

El guardián encontró 3 caminos altos a doble CAE en la primera versión y varios medios. Se rediseñó el flujo:
- [x] **Alta:**
  - Al vencer el lock se borraba el número pedido de un documento que podía estar en curso. Ahora "ocupado" responde 409 sin tocar el documento, y el estado ARCA solo lo modifica quien tiene el lock.
  - Ante una falta de respuesta se liberaba en el acto. Ahora el documento nunca se libera sin que ARCA confirme que el número no existe y sin pasar 2 minutos de enfriamiento.
  - Los rechazos se clasificaban sin verificar. Ahora también se verifica antes de liberar: si el comprobante se emitió igual, se adopta.
- [x] **Media:**
  - Todo el trabajo de base bajo el lock usa la misma conexión, así el pool no puede trabarse.
  - El documento pasa a 'authorizing' solo cuando su número queda guardado.
  - El worker no se superpone consigo mismo, no espera el lock y nunca crea comprobantes.
  - `_finish` no repite la autorización ni la auditoría.
  - Un conflicto de numeración después de emitido el CAE deja el documento en estado terminal 'arca_conflict', con el CAE guardado, y nunca pide otro.
  - Se guardan el punto de venta y el tipo pedidos (migración 059) y se verifica contra ellos.
  - Si no se puede consultar a ARCA antes de pedir, nada cambia (503 `arca_unreachable`).
- [x] **Baja:**
  - Una respuesta sin CAE se trata como incierta y se verifica.
  - La pantalla distingue "en verificación" (informativo) de "no se pudo consultar" (error) y del conflicto.
- **Verificado en el SDK 1.2.3:** `getVoucherInfo` devuelve null ante el código 602 (no existe) y lanza los demás errores; los rechazos son `AfipWebServiceError` con el código de ARCA.
- **Solo verificable en homologación de ARCA:** la NC con `CbtesAsoc`; Factura C y NC C sin `Iva`; `CondicionIVAReceptorId` (RG 5616), que ahora se envía desde la condición guardada en la factura (A va a Responsable Inscripto salvo que diga Monotributo); un pedido que llega tarde después de un timeout.
- **Decisiones de negocio pendientes:**
  - procedimiento manual ante 'arca_conflict';
  - si se permite cambiar el punto de venta con comprobantes en verificación (el sistema verifica igual en el punto de venta original);
  - si la fecha impresa debe ser la de autorización.

Evidencia: validate 0 (946 + 91); coverage 96,63/90,85/94,13; integración 104/104 ×3 (14 escenarios ARCA con base real); RBAC OK; E2E 6/6.

## AUD-007 — 2026-10-13 — `guardian-integridad` sobre ADR-018/019 (delta sin commitear)

El coordinador verificó y corrigió cada hallazgo técnico:
- [x] **Alta:**
  - Un pedido online sin asignaciones caía en la rama "legacy" y, al cancelarse, liberaba reservas de otros pedidos. Ahora los pedidos que se reservan por asignaciones se marcan (`orders.allocation_tracked`, migración 057) y nunca usan esa rama. Hay test MySQL.
  - Las unidades pickeadas por encima de lo reservado no se descontaban al empacar. Ahora salen del disponible, sin quedar negativo. Hay test MySQL.
  - Republicar el producto mandaba otro número y no actualizaba el estado. Ahora usa el mismo disponible y lo registra, y una variante re-vinculada se vuelve a publicar.
- [x] **Media:**
  - Backoff por producto (de 30 s a 1 h) y `failed_syncs` ya no reinicia los intentos.
  - La corrida se corta tras 5 fallos seguidos.
  - Se publica un producto a la vez, leyendo el valor justo antes de enviar.
  - Una corrida completa pedida durante otra no se pierde.
  - La ventana incremental usa el reloj de la base, con índice en `inventory.updated_at`.
  - Un aumento (o una primera publicación) espera mientras hay pedidos online sin importar de los últimos 30 minutos.
  - Lo que deben los pedidos online se descuenta de lo publicado y se reserva solo cuando entra stock, empezando por el pedido más viejo. Hay test MySQL.
  - Un producto borrado se publica con 0.
  - Dos facturas simultáneas sobre un remito: la segunda recibe 409, no 500.
- [x] **Baja:**
  - La lista de ubicaciones no vendibles se toma de `StockLedger`.
  - Publicación forzada diaria, que corrige ediciones hechas a mano en el panel de Tiendanube.
- **Pendiente / decisión:**
  - [x] Facturar remitos con control de calidad pendiente: bloqueado por decisión del usuario (409 `reception_not_approved`).
  - Varias instancias del servidor duplicarían las corridas: hoy hay una sola.

Evidencia: validate 0 (890 + 87); coverage 96,81/90,29/94,24; integración 88/88 ×3; RBAC OK; E2E 6/6; simulación 153/153.

## AUD-006 — 2026-10-12 — `guardian-integridad` sobre ADR-017 (delta sin commitear de `codex/simulacion-operativa`)

Todos los hallazgos técnicos fueron verificados y corregidos:
- [x] Alta: dos aprobaciones simultáneas devolvían el envío dos veces. La lectura de REPEATABLE READ fijaba la foto antes del lock del pedido. Ahora el pedido se bloquea antes de cualquier lectura sin lock. Hay test MySQL con `Promise.all`.
- [x] Alta: el script de precios podía bajar un 17 % el precio de un producto creado en el ERP y vinculado después por SKU. Ahora se clasifica como del ERP si tiene alta auditada o si existía antes de vincularse.
- [x] Media:
  - No se puede cambiar el envío si el pedido tiene cobros en cuenta corriente o devoluciones.
  - La alícuota queda guardada en cada línea del pedido (migración 054): cambiar la del producto ya no cambia lo que factura un pedido abierto.
  - La importación de Tiendanube es atómica por producto.
  - El descuento sobre el envío no se prorratea en una entrega parcial (el envío se cobra completo), igual en el servidor y en la pantalla.
- [x] Baja:
  - El IVA de cada alícuota de compra se valida contra su neto.
  - Los totales del comprobante tienen que ser la suma de sus alícuotas, y el neto debe ser mayor a 0.
  - La línea "Envío y otros cargos" de facturas viejas no se bonifica como envío.
  - Se agregó un índice en `client_returns.order_id`.
  - El retiro en mostrador usa el precio de catálogo con 4 decimales.
- Pendiente o decisión: el producto se crea fuera de la transacción de su stock inicial (patrón previo); una NC de devolución anulada sigue contando el envío como devuelto.

Evidencia: validate 0 (878 + 84); coverage 96,88/90,17/94,75; integración 81/81 ×3; RBAC OK; E2E 6/6; simulación 153/153.

## AUD-005 — 2026-10-12 — `guardian-integridad` sobre ADR-016 (delta sin commitear de `codex/simulacion-operativa`)

El coordinador verificó y corrigió cada hallazgo técnico:
- [x] **Alta:** con un cupón repartido en varios productos, las devoluciones podían sumar 1 centavo más que la factura, y la última daba 409.
  - Ahora el descuento de cada alícuota se reparte por mayor resto (`allocateCents`), así que los productos suman exactamente lo cobrado.
  - La última unidad devuelve lo que queda de lo cobrado menos lo ya devuelto.
  - Hay test unitario y uno MySQL (3 productos con cupón, devueltos de a uno, suman la factura).
- [x] **Media:**
  - La NC a ARCA toma la alícuota de la línea de factura, no la del producto hoy.
  - Picking parcial: el descuento conserva su porcentaje sobre lo preparado, con auditoría, y la pantalla calcula igual que el servidor.
  - Una línea sin preparar ya no se factura completa.
  - Una devolución no supera lo facturado (409 `return_exceeds_invoiced`).
  - La devolución a proveedor revierte el crédito fiscal en la cuenta que usó el asiento de esa compra.
  - El total de una compra se compara con sus partes en centavos exactos.
  - Una compra con IVA y alícuota 0 % se rechaza.
  - El asiento exige Debe = Haber al centavo; antes toleraba 1 centavo.
  - La migración 052 guarda los totales anteriores en `orders_total_backup_052`, con la reversión documentada, y cubre pedidos con factura borrada.
  - Los pedidos de Tiendanube anteriores a la 051 facturan la diferencia con lo cobrado.
- [x] **Baja:**
  - Un débito muy chico queda entero en el gasto (antes daba error).
  - El reintento de una acreditación se resuelve antes de validar las alícuotas.
  - Un descuento mayor que los productos pasa a ser descuento sobre el envío.
  - Un nombre de alícuota duplicado responde 409.
  - El script de precios excluye las altas del ERP con stock y avisa que hay que republicar.
  - El IVA del descuento se calcula con una sola fórmula (`grossLineAmounts`).
- **Descartado:** "producto repetido en el script por variantes": `tiendanube_catalog_variants.product_id` es único.
- **Observación:** en 1 de 5 corridas, el archivo `purchase-order-lifecycle.integration.js` falló completo al inicio (unos 200 ms), sin ninguna aserción fallida. Las otras 4 corridas dieron 74/74. No toca código de ADR-016; queda a investigar.
- **Decisiones de negocio pendientes:**
  - el IVA del envío y del recargo (hoy 21 %);
  - si el envío se devuelve al devolver todo;
  - envío y descuento en un picking parcial;
  - facturas de compra con varias alícuotas.

Evidencia: validate 0 (873 + 83); coverage 98,03/90,48/95,97; integración 74/74 en 4 de 5 corridas (ver la observación); RBAC OK; E2E 6/6; simulación 153/153.

## AUD-004 — 2026-10-12 — `guardian-integridad` y `revisor-ux` sobre ADR-015 (delta sin commitear de `codex/simulacion-operativa`)

El coordinador verificó cada hallazgo en el código antes de corregirlo:
- [x] Alta: la NC de una devolución mandaba a ARCA ítems sin `total_line`/`vat_amount`. Ahora salen de `lineAmounts`.
- [x] Alta: el saldo de Caja 2 se leía de una foto vieja de la transacción (REPEATABLE READ), lo que permitía dos gastos concurrentes por encima del saldo. Ahora se toma el lock de la cuenta y la suma se hace `FOR SHARE`. Hay test MySQL concurrente.
- [x] Media: el saldo del cajón al sacar efectivo tenía el mismo problema; ahora se calcula con lock.
- [x] Media: el precio vendido promedio de una devolución se redondeaba a 2 decimales; ahora a 4.
- [x] Media: una venta offline encolada antes del cambio quedaba trabada por centavos. Ahora el último pago absorbe hasta 1 centavo por línea, con auditoría, y la caja y la factura usan el mismo monto.
- [x] Baja: el precio pedido igual al del catálogo redondeado pierde los 4 decimales. Ahora se usa el del catálogo.
- [x] Baja: orden de locks (Caja 2 antes que el turno), replay `FOR SHARE`, validación de la clave y clave obligatoria en traspasos.
- [x] Baja: rótulos de `transfer_in`/`transfer_out` en el reporte Z. No hace falta cambio: el reporte solo muestra entradas y salidas totales, que ya los incluyen.
- [x] UX (13 puntos):
  - montos con `formatMoney`, "Total a pagar" con neto + IVA, y botones del carrito de 44 px con nombre;
  - estados de carga y error, y confirmación, en Caja 2 y Tarjetas;
  - saldo de Caja 2 en el pago a proveedor;
  - las etiquetas de código de barras nunca imprimen el costo;
  - Ley 27.743: "IVA contenido" en la factura B y el ticket, la A discriminada y la C sin IVA;
  - factura manual validada.

## AUD-003 — 2026-10-12 — `guardian-integridad` sobre ADR-012 (delta sin commitear de `codex/sql-out-of-controllers`)

El guardián (opus) informó 5 hallazgos. El coordinador verificó cada uno en el código antes de corregir:

- [x] Media-alta: aprobar una recepción pisaba el estado de la OC sin bloquearla. Una OC anulada se reabría a `partial`/`received` y entraba stock; una `received` retrocedía. Corregido así:
  - la aprobación bloquea la OC antes que sus ítems (además saca el posible deadlock con `createReception`);
  - responde 409 si la OC está anulada y nunca hace retroceder una `received`;
  - una OC con mercadería recibida o en control de calidad no se puede anular.

  Hay 4 tests MySQL, incluida una carrera real entre anular y aprobar.
- [x] Media: una clave de NC reusada con otro cuerpo devolvía la NC anterior como éxito. Ahora responde 409 `idempotency_key_reused` con el número ya emitido, y el formulario rota la clave y avisa cuando la respuesta es un replay. 1 test MySQL y 4 unitarios.
- [x] Baja: un `dist` desactualizado de `@wsm/common` descartaría la clave en silencio. Lo cubren el Dockerfile (compila common) y un test de contrato del schema dentro de `validate`.
- [x] Baja: un solo reintento ante colisión. Ahora son hasta 3 intentos con clave, y sin clave no se reintenta. Hay test.
- [x] Informativo: la transición al mismo estado escribía y auditaba ruido. Ahora no escribe nada.

Evidencia: validate 0 (810 + 69), coverage 99,27 / 91,81 / 99,01, `qa:integration` 52/52 en tres corridas, RBAC OK.

## AUD-002 — 2026-09-26 — re-auditoría de integridad `d925dfa..f8a47df`

`guardian-integridad` (opus): los cierres de AUD-001 se verificaron con sus gemelos; 5 hallazgos nuevos
sobre el código agregado, verificados por el coordinador y corregidos:

- [x] F1 alta — replay offline tras cerrar el turno duplicaba el cobro en caja (búsqueda por turno) — ahora por pedido en cualquier turno; test MySQL del escenario completo.
- [x] F2 media — venta offline con faltante total aparecía como pendiente de reparación C1 — excluida del diagnóstico; test MySQL.
- [x] F3 media — retiro de pedido sin red se encolaba como venta nueva (duplicado) — bloqueado con aviso al cajero.
- [x] F4 baja — criterio offline distinto para reasignar turno — unificado en `isOfflineReplay`.
- [x] F5 baja — unidades rechazadas consumían cupo de devolución — excluidas.
- [x] Decisión abierta: `offline_captured_at` declarado por el cliente — **aceptado** por el usuario (ADR-011): revisión obligatoria en Excepciones POS + contador de pendientes en el menú (2026-10-12).
- [x] Devolución a proveedor — corregido (ADR-011, `05e149a`): espeja la compra con IVA CF según la última factura asentada, sin recorte de saldo, transacción `adjustment`.

Evidencia: unit 476/476, `qa:integration` 42/42, `validate` exit 0.

## AUD-001 y revisión de integridad — 2026-09-25 — `4221d26..d925dfa` (Ola A + Ola B parcial)

Dos revisiones independientes en paralelo, sin contexto de la sesión: `auditor-externo`
(opus) — veredicto **con reservas**, 5 de 10 criterios del plan verificados — y
`guardian-integridad` (opus), 12 hallazgos. Cada hallazgo fue verificado en código por el
coordinador antes de actuar. Resolución (commits posteriores a `d925dfa`):

- [x] Estado de pedido escrito directo en `tiendanube.updateFulfillment` (gemelo de C1) — corregido: pasa por `applyExternalStatus` (acepta `dispatched`).
- [x] Cobranza multi-documento completaba pedidos no entregados (gemelo) — corregido: solo `delivered → completed`.
- [x] `createManualInvoice` con `order_id` tomaba ítems/precios/IVA del cliente — corregido: delega en `createInvoice(orderId)`.
- [x] IVA del pedido tomado del cliente; total POS por heurística — corregido: IVA del catálogo, total POS = neto + IVA.
- [x] Turno cerrado en ventas offline / reintento no idempotente — corregido por el checkout atómico `POST /api/pos/checkout` (`ba8391e`).
- [x] NC: monto sin IVA con precio del cliente; ARCA recibía ítems rechazados — corregido: precio vendido, bruto, asiento con IVA DF, ítems rechazados excluidos.
- [x] Extras del retiro en mostrador con `GREATEST` y bloqueo en orden de payload — corregido: `StockLedger`, orden estable, total bruto.
- [x] `applyRemoteStatus` tragaba errores; regla "entregado sin picking" sin test — corregido: propaga (cola durable de webhooks reintenta); 2 tests MySQL.
- [x] Script de reparación: clase B por pedido, B quedaba `pending`, carrera diagnóstico/reparación, "pagado" incompleto, liberaba reservas de asignaciones ajenas — corregidos los cinco, con 5 tests MySQL nuevos.
- [x] TASKS/plan desactualizados; ediciones en `C:\Dev\Base claude` sin registro — actualizados (ADR-007 las registra: pedidas por el usuario).
- [x] **Decisión del usuario:** excepción de precio offline — aceptada con revisión obligatoria (ADR-010/011).
- [x] 409 `PRICE_OVERRIDE_NOT_ALLOWED` en vez del 403 del plan — aceptado (ADR-010): el caso típico es catálogo desactualizado en pantalla (conflicto de estado), el mensaje guía al cajero.
- [x] NC en `authorizing` si el proceso cae tras aprobar ARCA — resuelto en ADR-020: el worker `recoverPending` (cada 2 min) recupera facturas y notas de crédito consultando el número pedido.
- [x] Cobertura ≥ 90 % — gate global en verde desde `1ff2122` (Ola C); 2026-10-12: 99,13 / 91,78 / 98,88 %, y corre en CI (`test:coverage:isolated`).

## Actualización: correcciones autorizadas y QA local

2026-09-06. Implementación por dos Luna max; lectura, planificación, revisión y
verificación por el coordinador. Se dio feedback y se revisaron las correcciones.
No hubo un subagente revisor. El diagnóstico inicial conservado debajo es histórico.

| Comprobación final | Resultado |
|---|---|
| npm run validate | exit0: 7 guards,431 backend,62 cliente; lint sin warnings, tipos/build correctos |
| npm run test:coverage | exit1: 81,23/88,82/73,98 %, con431 tests aprobados; gate90 conservado |
| Bootstrap MySQL8.0.46 limpio/repetido | exit0,42 migraciones y4 usuarios; reanudación también comprobada |
| qa:preflight:integrity | exit0,40 relaciones, sin huérfanos/duplicados reportados |
| qa:smoke:rbac | exit0,12/12 HTTP sobre aplicación efímera y MySQL QA |
| qa:smoke:integrity | exit0,4/4 básicos;3 circuitos opcionales omitidos |
| Playwright Chromium | exit0,2/2 login con API simulada |
| Numeración y catálogo MySQL | Valores consecutivos y agrupación/hash coherentes; datos ficticios con rollback |

H-01 corregido con17 tests dirigidos; H-06 mitigado por wrappers/QA. H-03 implementado
en workflow, todavía sin ejecución remota. H-02 sigue abierto: no todos los gates
están verdes. Se corrigieron también compatibilidades de migraciones y pruebas
dependientes del entorno. Los42 SQL históricos conservaron sus hashes.

El build normal final tiene chunk inicial492,33kB (149,94kB gzip). La medición
anterior721,76kB provenía de validate con NODE_ENV=development global: no se presenta
esta diferencia como una optimización de rendimiento de la aplicación.

La revisión automática exigió permiso explícito para migrar. El usuario lo concedió
solo para wsm_qa en127.0.0.1:33308. No se ejecutaron mutaciones en base remota.

Logs: logs/qa-hardening-2026-09-06/. [Informe completo](../../docs/execution/MEJORAS_QA_2026-09-06.md).

## Diagnóstico inicial (antes de las correcciones)

Fecha: 2026-09-06. Adaptado de Base Codex `template/.ai/AUDIT.md`.

## Alcance

Análisis estructural y revisión selectiva de código; adaptación documental y
perfiles de revisión. Se preservaron los cambios funcionales previos.
Coordinador: Codex, aplicando criterios de arquitectura, QA, seguridad y mantenimiento.
Auditoría independiente: `not_run`. No se ejecutaron subagentes.

## Verificaciones

Entorno: Windows/PowerShell, Node v24.15.0, npm 11.12.1 instalados.
El CI declara Node 20; esta revisión no reproduce ese runtime.

| Verificación | Resultado | Evidencia / límite |
|---|---|---|
| npm run typecheck | pass, exit 0 | common + cliente |
| npm run validate | pass, exit 0 | Aislado de MySQL remoto; 392 backend + 61 cliente (16 archivos) |
| ESLint dentro de validate | pass con warning | POS.tsx:246, dependencia loadData en useEffect |
| Build Vite dentro de validate | pass con warning | Chunk inicial 721,76 kB, 210,56 kB gzip; umbral de aviso 500 kB |
| npm run preflight:integrity | pass, exit 0 | Solo SELECT: 40 relaciones sin huérfanos; sin duplicados reportados |
| npm run test:coverage | fail, exit 1 | 79,38 % líneas / 89,82 % ramas / 72,34 % funciones; umbral 90 % |
| npm run smoke:rbac | blocked, exit 1 | En entorno aislado, /api/health devuelve 503; no llega a los 12 casos |
| npm -w @wsm/client run test:e2e -- --reporter=line | blocked, exit 1 | Dos pruebas sin iniciar navegador: falta Chromium headless shell |
| Test-CodexTemplate.ps1 sobre el original | pass, exit 0 | 13 rutas esenciales y 5 perfiles; solo estructura de plantilla |
| Reproducción H-01 con dependencias simuladas | fail del criterio funcional | Pedido delivery aceptado por el caso de uso pickup; commit simulado |

Logs locales: `logs/base-codex-2026-09-06/` (ignorados por Git).
Resumen reproducible y alcance de aislamiento en [QUALITY](QUALITY.md).
El reporte de cobertura incluye archivos instrumentados por el runner; no se
presenta como cobertura exclusiva de código productivo ni de todo el repositorio.

## Hallazgos

| ID | Severidad | Archivo/símbolo | Evidencia e impacto | Recomendación | Estado |
|---|---|---|---|---|---|
| H-01 | high | domains/sales/PickupOrderCheckoutUseCase.js:execute | Solo valida estado; acepta shipping_method=delivery y registra entrega | Guard sobre el pedido bloqueado, antes de mutaciones; test negativo delivery + positivo pickup | Corregido (2026-09-06; guard `shipping_method !== 'pickup'`) |
| H-02 | high | server/package.json:test:coverage | Los tres porcentajes están por debajo de 90 %; validate no ejecuta este gate | Cubrir escenarios de negocio faltantes y añadir cobertura a CI tras resolver el fallo | Corregido (`1ff2122`; gate en CI) |
| H-03 | medium | .github/workflows/ci.yml | No hay jobs de cobertura, E2E, RBAC o MySQL | Añadir pruebas con datos efímeros y evidencia publicable | Corregido (cobertura, E2E, RBAC e integración MySQL en CI; verde en PR #1) |
| H-04 | medium | .agents/context/PROJECT.md y QUALITY.md anteriores | Backend descrito como TS y lint backend inexistente; ruta de migraciones incorrecta | Alinear documentación con scripts y rutas reales | Corregido documentalmente |
| H-05 | medium | .ai/TASKS.md y docs/execution/STATE.md anteriores | Copia desactualizada, 89 KB de estado y afirmación 100/100 sin gate completo | Fuente canónica, enlaces y archivo histórico | Mitigado documentalmente |
| H-06 | medium | Entorno de tests/smokes | Desarrollo usa DB remota; smoke necesita fixtures reales | Diseñar MySQL de pruebas y guard de aislamiento antes de integrar smokes | Mitigado (`wsm_qa` + comandos `qa:*`; el servidor rechaza host remoto en desarrollo sin `ALLOW_REMOTE_DB`) |

H-01 es una reproducción del caso de uso con mocks, no una explotación de la API
ni una operación sobre datos reales. La ruta requiere canSell: el fallo se
refiere a elegibilidad del pedido, no demuestra omisión de autenticación.

## Contrapruebas

- Contrastar “TypeScript completo” con los scripts: no hay check estático del servidor.
- Contrastar “100/100” con cobertura: gate rojo aunque validate esté verde.
- Entregar al caso de uso un pedido packed + delivery: acepta y hace commit simulado.
- Revisar conteo ciego: el controlador elimina cantidades esperadas/desvíos;
  no atribuir un fallo a getSession sin revisar esa capa de salida.

## Límites y decisión

Análisis entregable con hallazgos; cierre integral de calidad de la app pendiente.
No se certificó producción, seguridad exhaustiva, rendimiento de usuarios,
impresión/hardware, integraciones reales ni aislamiento de MySQL concurrente.
No se instalaron navegadores ni dependencias; no se ejecutaron migraciones.

La revisión automática rechazó el primer validate contra el entorno remoto.
Se resolvió esa limitación ejecutándolo con variables y credenciales ficticias
de aislamiento. El preflight SELECT se revisó y autorizó por separado.
RBAC remoto/mutante no se ejecutó; se deja para una base de pruebas controlada.

Ver [informe completo](../../docs/execution/ANALISIS_APP_Y_BASE_CODEX_2026-09-06.md)
y [riesgos](RISKS.md).


## Verificación de la adaptación documental

- 25 documentos Markdown comprobados: 0 enlaces locales rotos.
- 6 archivos TOML parseados: cinco roles de solo lectura, sin modelo/esfuerzo fijos.
- Hashes de 51 archivos preexistentes fuera de los dos snapshots: preservados.
- TASKS reducido de 18,3 KB a aproximadamente 2,2 KB; STATE de 89,1 KB a 1,4 KB.
- Se conservaron copias del historial antes de resumir. No se midió ahorro real de tokens.
