# Plan integral: confiabilidad, envíos y devoluciones

Fecha: 2026-11-29. Pedido por el usuario. Estado: **en curso** (ver "Avance" al final).
Continuidad: [TASKS](../../.agents/context/TASKS.md).

## 1. Qué se busca

Objetivos que fijó el usuario el 29 de noviembre de 2026:

1. **Devoluciones trazadas.** De qué venta salió cada devolución, por qué, quién la recibió, a dónde fue la unidad y qué se le dio al cliente.
2. **Envíos trazados.** Transportista, quién pide, quién recibe, a dónde va, cuándo sale, cuándo debería llegar y cuándo llegó.
3. **Una aplicación confiable** para vender, almacenar, enviar y llevar la contabilidad. La contabilidad la va a llevar la esposa del usuario.

Queda fuera, por decisión del usuario: seguir cada unidad vendida por número de serie.

## 2. Diagnóstico

El análisis es de lectura de código y métricas. No se corrieron los gates ni se revisaron en detalle los 46 archivos sin commitear.

- **Ventas.** El mostrador es sólido: cobro en una sola operación, sin duplicados ante reintentos, y cola sin conexión guardada en el equipo. Falta la pantalla para devolver dinero y el cambio de un producto. El límite de peticiones por dirección IP puede bloquear a todo el local.
- **Depósito.** Reservas por ubicación, armado con control de versión, conteo ciego y transferencias están bien resueltos. Los controles de integridad existen, pero son scripts que alguien tiene que acordarse de correr.
- **Envíos.** Es el área más floja frente al objetivo. El envío son unas columnas del pedido: no hay transportista, ni historial, ni estados de excepción. Tiendanube tiene un modelo aparte y más completo.
- **Devoluciones.** La parte de dinero y stock está bien hecha. Falta la parte de seguimiento: quién la recibió, por qué volvió cada producto, cómo se resolvió con el cliente y qué pasó después con la unidad.
- **Contabilidad.** Los asientos son confiables. Faltan las herramientas de uso diario: cierre de mes, libros de IVA completos, mayor por cuenta y un rol propio para quien la lleva.
- **Operación.** Es el riesgo mayor: scripts que pueden borrar la base, credenciales de producción en la máquina de desarrollo, sin respaldos programados, sin alertas y con un hosting que no sirve para esta aplicación.

## 3. Hallazgos

Cada hallazgo se verificó en el código, salvo donde se indica.

### Operación y seguridad

| ID | Hallazgo | Evidencia | Etapa |
|---|---|---|---|
| OP1 | `reset_db.js` borra todas las tablas de la base configurada, sin control de destino. `seed-bulk.js`, `run-migrations.js` y `set-admin-password.js` tampoco lo tienen. | `packages/server/tools/reset_db.js`; el control solo vive en `config/initDb.js:96` y en 4 scripts de reparación | 0 |
| OP2 | El entorno por defecto de la máquina de desarrollo apunta a producción. Ya causó una lectura accidental (AUD-018). | `CLAUDE.md`, "Peligro operativo" | 0 |
| OP3 | Límite de 500 peticiones cada 15 minutos por dirección IP, por defecto en producción. Todos los equipos del local salen por la misma IP. El valor real de producción no se verificó. | `packages/server/config/env.js`; `index.js:137-147` | 0 |
| OP4 | PR #13 abierto desde el 22/10 con CI verde, y 46 archivos sin commitear encima, incluida la migración 071. | `git status`; PR #13 | 0 |
| OP5 | Los seis procesos periódicos (Tiendanube, ARCA) corren dentro del servidor web. Las imágenes se guardan en el disco del servidor. | `index.js:260-309`; `/uploads` | 1 |
| OP6 | Sin alertas: los errores solo van a la consola. | `middleware/errorMiddleware.js` | 1 |
| OP7 | Hay script y runbook de respaldo, pero ninguna programación automática. | `scripts/backup-database.js`; `RUNBOOK_RESTAURACION_BACKUP.md` | 1 |
| OP8 | La imagen Docker incluye pruebas y scripts, entre ellos `reset_db.js`. | `Dockerfile` (`COPY packages/server`) | 0 |
| OP9 | Las migraciones corren solas al arrancar el servidor. | `index.js:250` | 0 |

### Ventas y depósito

| ID | Hallazgo | Evidencia | Etapa |
|---|---|---|---|
| VE1 | Devolver dinero no tiene pantalla y no se puede cambiar un producto (ver DV7). | `services/warranties.service.js` | 3 |
| VE2 | Las pruebas de punta a punta usan una API simulada y son 3 archivos. La simulación de 171 controles no corre en el CI. | `QUALITY.md`; `.github/workflows/ci.yml` | 0 |
| VE3 | Despachar o entregar un pedido inexistente responde un error 500 en inglés. | `domains/sales/DispatchOrderUseCase.js:18`; `DeliverOrderUseCase.js:19` | 0 |
| DE1 | El control de base "stock nunca negativo" sigue pendiente (migración 070). Espera la reparación en producción. | `TASKS.md` | 5 |
| DE2 | Los controles de integridad son scripts manuales. Nadie los corre a diario ni avisa si fallan. | `scripts/diagnose-stock-drift.js`; `scripts/inventory-valuation/valuation.js` | 1 |

### Envíos

| ID | Hallazgo | Evidencia | Etapa |
|---|---|---|---|
| EN1 | El envío son columnas del pedido. No existe el transportista. El método es solo "envío" o "retiro". | tabla `orders`; `packages/common/src/schemas/erp.ts:32-39` | 2 |
| EN2 | Sin historial de eventos en los envíos propios. Un solo envío por pedido. Sin estados de excepción (intento fallido, demorado, devuelto al remitente). | `services/sales.service.js:113-122` | 2 |
| EN3 | Quién despachó y quién entregó queda en la auditoría general, no en el envío. | `DispatchOrderUseCase.js`; `DeliverOrderUseCase.js` | 2 |
| EN4 | Todos los datos del despacho son opcionales: se puede despachar sin código, dirección ni fecha estimada. | `components/orders/DispatchDialog.tsx` | 2 |
| EN5 | Tiendanube guarda sus envíos en otra tabla, con eventos. Son dos modelos y no hay un tablero único. | tabla `tiendanube_fulfillments` | 2 |
| EN6 | Sin aviso de envíos demorados. Sin aviso al cliente en los envíos propios (no hay servicio de correo). | `packages/server/package.json` | 2 |
| EN7 | La dirección es un texto libre, sin localidad, provincia ni código postal separados. | `orders.shipping_address` | 2 |

### Devoluciones

Lo que ya funciona bien y se conserva: valida las cantidades contra lo vendido y facturado, usa el precio de la venta, reingresa a la ubicación de origen, revierte el costo, emite la nota de crédito vinculada a la factura y cuida los centavos.

| ID | Hallazgo | Evidencia | Etapa |
|---|---|---|---|
| DV1 | No queda quién recibió la devolución. Crearla no registra usuario ni auditoría; solo la aprobación lo hace. | `warranties.service.js:527-570` | 3 |
| DV2 | No queda cómo volvió (mostrador o correo) ni los datos del envío de vuelta. | tabla `client_returns` | 3 |
| DV3 | Un solo motivo en texto libre para toda la devolución. Sin motivo por producto ni lista de motivos. | `components/returns/ReturnsTab.tsx:266-273` | 3 |
| DV4 | El "estado" del producto mezcla condición y destino (reingreso, pérdida, a proveedor, rechazado). | `ReturnsTab.tsx:350-353` | 3 |
| DV5 | No se puede rechazar ni anular una devolución: solo existen crear y aprobar. | `routes/warrantiesRoutes.js` | 3 |
| DV6 | El cajero puede registrar y aprobar con el mismo permiso. Aprobar emite la nota de crédito y reingresa stock. | `permissions.ts` (`warranties.manage`) | 3 |
| DV7 | La devolución termina en una nota de crédito a la cuenta del cliente. El reintegro en efectivo existe en el servidor (pago de turno de tipo reintegro), pero no tiene pantalla. No hay reintegro por transferencia ni cambio por otro producto. Si es un consumidor final sin ficha, el crédito queda en la cuenta Clientes sin titular. | `warranties.service.js:929-987`; `POST /api/cash-shifts/:id/payments` | 3 |
| DV8 | La API acepta devoluciones sin pedido y cuatro estados que el servidor no trata (`damaged`, `used`, `open_box`, `other`): los registra como pérdida sin motivo. La pantalla no los ofrece. | `schemas/erp.ts` (`clientReturnCreateSchema`); `warranties.service.js:283-359` | 3 |
| DV9 | Aprobar una devolución no cambia el estado del pedido. | `warranties.service.js:779-1022` | 3 |
| DV10 | La unidad devuelta "a proveedor" no queda enlazada con la devolución al proveedor que se haga después. | tablas `client_return_items` y `supplier_return_items` | 3 |
| DV11 | La garantía es un reclamo aparte, sin vínculo con la venta ni con la devolución. | tabla `warranty_claims` | 3 |
| DV12 | La venta se elige de una lista desplegable con todos los pedidos. Sin búsqueda por factura, cliente o DNI. | `ReturnsTab.tsx:45-47` y `241` | 3 |

### Contabilidad

| ID | Hallazgo | Evidencia | Etapa |
|---|---|---|---|
| CO1 | Solo el rol administrador puede usar la contabilidad. Para llevarla hace falta un usuario con todos los permisos. | `packages/common/src/permissions.ts` | 4 |
| CO2 | No hay cierre de períodos: se puede asentar con cualquier fecha, también en un mes ya presentado. | sin coincidencias en el servidor | 4 |
| CO3 | El Libro IVA Ventas se arma en el navegador con las facturas que estén en pantalla. Sin notas de crédito, sin desglose por alícuota y sin período. | `pages/Invoices.tsx:180-251` | 4 |
| CO4 | El Libro IVA Compras no filtra por período: trae toda la historia. | `SupplierInvoiceService.getPurchasesVatBook` | 4 |
| CO5 | No hay mayor por cuenta. El libro diario no pagina. | `services/accounting.service.js:237-270` | 4 |
| CO6 | La cuenta corriente del proveedor se calcula en el navegador. Ya tuvo dos errores (pagos duplicados, devoluciones sin importe). | `pages/CurrentAccounts.tsx` | 4 |
| CO7 | Las exportaciones de diario, balance e IVA Ventas se arman a mano: aceptan fórmulas de Excel y fechan en UTC. | `pages/Accounting.tsx`; `pages/Invoices.tsx` | 4 |
| CO8 | Manual de usuario de agosto: no cubre lo hecho desde entonces. | `manual_usuario.html` | 4 |
| CO9 | Las decisiones contables pendientes están repartidas entre `TASKS.md` y `AUDIT.md`. | — | 4 |

### Técnica

| ID | Hallazgo | Evidencia | Etapa |
|---|---|---|---|
| TE1 | Cuatro servicios de más de mil líneas: Tiendanube (2.124), ventas (2.054), garantías (1.269), finanzas (1.177). | `packages/server/services/` | 6 |
| TE2 | El servidor es JavaScript sin control de tipos. Los tipos de respuesta se copian a mano en el cliente (`api.ts`, 1.058 líneas). | — | 6 |
| TE3 | Dos formas de devolver errores, y algunos mensajes en inglés. | `utils/businessError.js` frente a `errorCode` en `finance.service.js` | 6 |
| TE4 | Muchas pruebas unitarias verifican el texto del SQL y la posición de los parámetros. | `packages/server/test/` | 6 |
| TE5 | Poca cobertura en el cliente: 29 archivos de prueba para 247. | `packages/client/src/` | 6 |
| TE6 | `TASKS.md` carga siempre más de 200 líneas de historia. Cuatro capas de configuración de agentes. | `.agents/`, `.ai/`, `.claude/`, `.codex/` | 6 |
| TE7 | Componentes de más de 800 líneas, tono mezclado en los textos y 649 colores fijos. | `ProductForm.tsx`, `SupplierInvoiceForm.tsx` | 6 |

## 4. Plan por etapas

Tamaño de cada tarea: **C** es un incremento, **M** son dos a cuatro, **G** son más de cuatro y conviene partirla. Un incremento es una vuelta completa del ciclo del proyecto (plan, cambio, verificación, auditoría).

### Etapa 0: poner a salvo lo que hay

Sin funciones nuevas. Tiene que cerrarse antes que cualquier otra cosa.

| ID | Tarea | Tam. | Criterio de aceptación |
|---|---|---|---|
| 0.1 | Integrar el trabajo pendiente: mergear el PR #13 y subir los 46 archivos en PR chicos. | M | Árbol de trabajo limpio. Todo en `main` con gates verdes. Necesita autorización de merge. |
| 0.2 | Quitar `tools/`, `scratch/` y `scripts/legacy/`. Llevar el control de destino a `config/db.js`: ningún proceso conecta a un host no local sin `ALLOW_REMOTE_DB=true`. Los scripts que escriben piden además el nombre de la base. | C | Una prueba corre cada script contra un host remoto simulado y exige el rechazo. |
| 0.3 | Entorno local por defecto. Las credenciales de producción quedan solo en el servidor. | C | `npm run server` en una máquina limpia arranca contra la base local. `CLAUDE.md` actualizado. |
| 0.4 | Límite de peticiones por usuario autenticado. Por IP solo en el login y las rutas públicas. | C | Prueba: 2.000 peticiones autenticadas desde una IP en 15 minutos no se bloquean. El login sigue limitado. |
| 0.5 | Imagen Docker sin pruebas ni scripts. Migraciones como paso propio del despliegue. | C | El CI construye la imagen. En producción el servidor no migra al arrancar y se niega a iniciar si faltan migraciones. |
| 0.6 | Sumar la simulación operativa al CI. | C | El CI falla si falla uno de sus controles. |
| 0.7 | Errores de despacho y entrega en español y con el código correcto. | C | Pedido inexistente responde 404 con mensaje claro. |

### Etapa 1: base de operación

| ID | Tarea | Tam. | Criterio de aceptación |
|---|---|---|---|
| 1.1 | Hosting definitivo: un VPS con Docker Compose (aplicación, procesos periódicos, HTTPS). | M | Entorno de prueba accesible por HTTPS. Runbook de despliegue y de vuelta atrás. |
| 1.2 | Proceso aparte para Tiendanube y ARCA, con candado en la base. | M | Dos servidores web más un proceso periódico no duplican tareas (prueba con MySQL real). |
| 1.3 | Respaldo diario automático, con copia fuera del servidor y prueba de restauración mensual. | C | El respaldo de ayer se restaura en una base vacía con un comando. Aviso si el respaldo falla. |
| 1.4 | Alertas: seguimiento de errores, chequeo de salud cada minuto y latido de cada proceso periódico. | C | Apagar el proceso periódico dispara un aviso en menos de 10 minutos. |
| 1.5 | **Control diario**: tarea programada y pantalla con los controles de la lista de abajo, en verde o rojo, con historial. | M | Cada control tiene su prueba. Un desvío sembrado en QA aparece en rojo y avisa. |
| 1.6 | Imágenes de productos en almacenamiento que sobreviva a un redespliegue. | C | Redesplegar no pierde imágenes. |

Controles del control diario (la mayoría ya existe como script):

1. Inventario contable igual a stock por costo.
2. Mercadería recibida a facturar igual a lo pendiente de los remitos.
3. Notas de crédito a recibir iguales a lo pendiente de las facturas.
4. Ningún asiento desbalanceado.
5. Ningún stock negativo; stock igual a la suma de sus movimientos.
6. Reservas iguales a las asignaciones abiertas.
7. Cuenta Clientes igual a la suma de saldos de clientes; lo mismo con Proveedores.
8. Cajas: turnos abiertos hace más de un día y diferencias de arqueo.
9. ARCA: facturas sin CAE por más de 24 horas y conflictos.
10. Tiendanube: avisos fallidos o pendientes y última publicación de stock.
11. Envíos despachados con la fecha estimada vencida.
12. Último respaldo de menos de 24 horas.

### Etapa 2: envíos trazados

| ID | Tarea | Tam. | Criterio de aceptación |
|---|---|---|---|
| 2.1 | Modelo nuevo: transportistas, envíos y eventos del envío. Una migración crea un envío por cada pedido ya despachado. | M | Migración probada en QA sobre datos reales de ensayo. Ningún pedido despachado queda sin envío. |
| 2.2 | Estados del envío: preparado, despachado, en tránsito, en sucursal o en reparto, entregado. Excepciones: intento fallido, demorado, devuelto al remitente, extraviado. El estado del pedido se deriva del envío. | M | Pruebas de cada transición, válida e inválida. |
| 2.3 | Despacho: transportista obligatorio cuando es envío, código de seguimiento, fecha estimada, dirección con localidad, provincia y código postal, bultos. Queda quién preparó y quién despachó. | M | No se puede despachar un envío sin transportista ni destino. |
| 2.4 | Entrega: fecha y hora, quién recibió (nombre y DNI) y observaciones. Intento fallido y devuelto al remitente, con motivo. | C | La entrega y cada excepción quedan como eventos con usuario y hora. |
| 2.5 | Tiendanube en el mismo modelo: sus envíos y eventos se copian al modelo nuevo. Se mantiene el aviso a Tiendanube. | M | Un pedido de Tiendanube muestra sus eventos en la misma línea de tiempo. |
| 2.6 | Pantalla "Envíos": tablero con filtros por estado, transportista y fecha; demorados resaltados; detalle con línea de tiempo y enlace al seguimiento del transportista. | M | Revisión de UX aprobada. Funciona en el celular del depósito. |
| 2.7 | Avisos internos: fecha estimada vencida y envíos sin novedades en una cantidad de días configurable. | C | Entra en el control diario (control 11). |
| 2.8 | Después, si se decide: seguimiento automático con la API del transportista y aviso al cliente por correo o WhatsApp. | G | Se define cuando se sepa con qué transportistas se trabaja. |

Criterio de la etapa: para cualquier pedido, una sola pantalla responde quién pidió, quién preparó, quién despachó, con qué transportista y código, a dónde, cuándo salió, cuándo debía llegar, cuándo llegó y quién recibió.

### Etapa 3: devoluciones trazadas

| ID | Tarea | Tam. | Criterio de aceptación |
|---|---|---|---|
| 3.1 | Toda devolución va contra una venta. Búsqueda por factura, pedido, cliente o DNI. La API rechaza una devolución sin venta, salvo permiso de gerente con motivo. Se quitan los cuatro estados que el servidor no trata. | M | Prueba: sin venta y sin permiso responde 403. Ningún estado termina en pérdida sin motivo. |
| 3.2 | Cabecera: quién recibió, cuándo y por dónde volvió (mostrador o envío de vuelta, usando el modelo de envíos). | C | Crear una devolución deja usuario, fecha y auditoría. |
| 3.3 | Por producto, tres datos separados: motivo de una lista (talle, falla, no era lo pedido, arrepentimiento, otro), condición (nuevo, usado, dañado) y destino (stock, a proveedor, pérdida). | M | Informe de devoluciones por motivo con datos reales. |
| 3.4 | Estados: recibida, en revisión, aprobada, rechazada, anulada. Registrar puede el cajero; aprobar, gerente o administrador. | M | Prueba de permisos por rol. Rechazar y anular no mueven stock ni dinero. |
| 3.5 | Resolución con el cliente: reintegro por caja, reintegro por transferencia, saldo a favor, o cambio por otro producto (venta nueva enlazada, cobrando o devolviendo la diferencia). | G | Cada resolución tiene su asiento, acordado con quien lleva la contabilidad. El reintegro por caja aparece en el arqueo del turno. |
| 3.6 | Seguimiento de la unidad: enlace entre la línea devuelta, la devolución al proveedor y la nota de crédito del proveedor. | M | Desde una devolución de cliente se llega a la nota de crédito del proveedor. |
| 3.7 | Garantías enlazadas a la venta, con control de vigencia. El reclamo y la devolución comparten historia. | M | Un reclamo fuera de plazo se avisa antes de aceptarlo. |
| 3.8 | El pedido muestra "devuelto en parte" o "devuelto" de forma calculada. | C | Aprobar una devolución lo refleja en el pedido. |
| 3.9 | Pantalla de detalle con línea de tiempo, e informe por motivo, producto y proveedor. | M | Revisión de UX aprobada. |

Criterio de la etapa: para cualquier devolución se ve de qué venta salió, qué producto, por qué, quién la recibió, en qué estado está, a dónde fue la unidad, qué se le dio al cliente y con qué comprobante.

### Etapa 4: contabilidad de uso diario

| ID | Tarea | Tam. | Criterio de aceptación |
|---|---|---|---|
| 4.1 | Rol "Administración contable": contabilidad, tesorería, cobranzas, pagos a proveedores e informes. Sin usuarios, configuración ni integraciones. | C | Prueba de permisos del rol nuevo. |
| 4.2 | Cierre mensual: un mes cerrado no admite asientos. Reabrir solo el administrador, con auditoría. | M | Prueba con MySQL real: toda operación con fecha en un mes cerrado se rechaza con un mensaje claro. |
| 4.3 | Libros IVA Ventas y Compras calculados en el servidor: por período, con notas de crédito y por alícuota. | M | Los totales del libro coinciden con las cuentas de IVA del mayor para el mismo mes. |
| 4.4 | Mayor por cuenta, con saldo acumulado y acceso al comprobante de origen. Libro diario paginado. | M | El saldo final del mayor coincide con el balance de sumas y saldos. |
| 4.5 | Resumen de cuenta de clientes y proveedores calculado en el servidor. | M | El saldo del resumen coincide con el saldo guardado, en todos los casos de la simulación. |
| 4.6 | Todas las exportaciones con la utilidad común: sin fórmulas y con fecha argentina. | C | Prueba con un nombre que empieza con "=". |
| 4.7 | Pantalla "Cierre del mes": lista de control (control diario en verde, facturas sin CAE, remitos sin facturar, notas de crédito a recibir) y botón de cierre. | M | No deja cerrar con un control en rojo sin una confirmación explícita. |
| 4.8 | Manual actualizado de la parte contable y un solo documento con las decisiones contables pendientes. | C | Revisado con quien va a llevar la contabilidad. |

### Etapa 5: salida a producción por pasos

| ID | Tarea | Criterio de aceptación |
|---|---|---|
| 5.1 | Reparaciones en producción (stock, asientos duplicados), transición de valuación y control de stock no negativo (migración 070). | Runbooks ejecutados sobre un respaldo verificado. Control diario en verde. |
| 5.2 | Homologación de ARCA y vinculación de Tiendanube. | Guía de homologación completa. |
| 5.3 | Marcha en paralelo: primero mostrador y stock; después envíos y devoluciones; por último un mes contable cerrado y validado. | Dos semanas seguidas con el control diario en verde. |
| 5.4 | Lista de salida: respaldos, alertas, usuarios y permisos, contraseñas cambiadas. | Firmada por el usuario. |

### Etapa 6: mantenimiento continuo

Se hace de a poco, junto con las otras etapas, cuando se toca cada archivo.

- Partir los servicios grandes por caso de uso (TE1).
- Tipos en el servidor derivados de los esquemas compartidos (TE2).
- Una sola forma de devolver errores, en español (TE3).
- Pruebas de integración en lugar de pruebas atadas al SQL. Pruebas de punta a punta reales para cuatro recorridos: venta de mostrador; pedido, armado, envío y entrega; devolución y reintegro; compra, recepción, factura y pago (TE4, TE5).
- `TASKS.md` solo con el estado actual; la historia va a un registro aparte. Una sola capa de configuración de agentes (TE6).
- Partir los componentes grandes, unificar el tono de los textos y usar los colores del tema (TE7).

## 5. Decisiones del usuario

Con la recomendación de la columna del medio se puede avanzar sin esperar respuesta, salvo en las dos primeras.

| Decisión | Recomendación | Bloquea |
|---|---|---|
| Autorizar el merge del PR #13. | Sí: tiene CI verde hace cinco semanas. | 0.1 |
| Hosting. | VPS con Docker Compose. Vercel gratuito no puede correr los procesos periódicos. | 1.1 |
| Con qué transportistas se trabaja. | Empezar con una lista editable y seguimiento manual. | 2.8 |
| Devolución sin comprobante. | Solo gerente o administrador, con motivo. | 3.1 |
| Quién aprueba una devolución. | Registra el cajero; aprueba gerente o administrador. | 3.4 |
| Formas de reintegro. | Caja, transferencia, saldo a favor y cambio por otro producto. | 3.5 |
| Plazos de cambio, arrepentimiento y garantía. | Configurables. Confirmar con un asesor los mínimos legales de defensa del consumidor. | 3.7 |
| Qué informes necesita la contabilidad cada mes y en qué formato. | Libros IVA por período y cierre mensual. | 4.3 |

## 6. Orden y dependencias

1. La etapa 0 va primero y completa.
2. La etapa 1 puede avanzar en paralelo con el diseño de la etapa 2.
3. La etapa 3 usa el modelo de envíos de la etapa 2 para el envío de vuelta.
4. La etapa 4 usa el control diario de la etapa 1.
5. La etapa 5 necesita las etapas 0 a 4.

Mientras tanto, no conviene sumar funciones contables nuevas en compras. La excepción es terminar el trabajo ya empezado de la migración 071.

## 7. Verificación de cada etapa

- Gates del proyecto: `npm run validate`, cobertura, `npm run qa:integration`, smoke de permisos, pruebas de punta a punta y simulación operativa.
- Revisiones independientes según `CLAUDE.md`: integridad para stock y dinero, seguridad para rutas y permisos, UX para pantallas, y auditoría externa antes de cerrar.
- Las migraciones nuevas se aplican solo en QA y en las bases locales, con autorización.

## 8. Qué no conviene tocar

- Cobro del mostrador en una sola operación y cola sin conexión.
- Reservas, armado, conteo ciego y transferencias.
- Asientos inmutables y valuación por costo de última compra.
- Autorización de ARCA sin doble CAE.
- Autenticación por cookie y permisos por rol.
- Pruebas de integración con MySQL real.

## 9. Avance

Actualizado el 2026-11-29. PR #13 y PR #16 mergeados en `main` (`1fdf711`) con autorización del usuario; los PR #14 y #15 quedaron incluidos en el #16. Las correcciones de AUD-019 y el reintegro entraron con el PR #17 (`c481d25`). La baja del envío extraviado y el tablero entraron con el PR #18 (`d233cbc`). El control diario entró con el PR #19 (`386d4ee`). El asiento del arqueo, el registro de respaldos y las correcciones de AUD-020 entraron con el PR #20 (`af95a12`). Las decisiones de caja y el reclamo al transportista (ADR-035, migración 078, solo en QA) van en `feat/decisiones-caja-y-reclamos`. Estados revisados después de la auditoría externa.

| Tarea | Estado | Nota |
|---|---|---|
| 0.1 | Hecho | Todo commiteado, subido y mergeado en `main`. |
| 0.2 | En parte | Falta que cada script que escribe pida el nombre de la base, con su prueba. Se quitaron `tools/`, `scratch/` y `scripts/legacy/`. El pool se niega a conectar a un host remoto desde desarrollo. |
| 0.3 | Pendiente | Lo hace el usuario: mover las credenciales de producción fuera de la máquina. |
| 0.4 | En parte | Falta la prueba integrada de muchas peticiones seguidas. Límite por usuario con sesión (6.000 cada 15 minutos, configurable); por IP para el resto. |
| 0.5 | En parte | La imagen ya no lleva pruebas ni archivos `.env`. En producción el servidor no migra al arrancar y se niega a iniciar con migraciones pendientes. Falta construir la imagen en el CI. |
| 0.6 | Hecho | `npm run qa:simulation` y paso en el CI, después de las pruebas de integración. El CI ahora corre en todos los PR, también los apilados. |
| 0.7 | Hecho | Pedido inexistente responde 404 en español. |
| 1.5 | Hecho | Control diario con 17 controles, historial (migración 076), corrida diaria, pantalla y contador en el menú (ADR-033). El respaldo deja registro (migración 077). Falta el aviso fuera de la app (correo o mensaje) y la identidad exacta de la cuenta Clientes. |
| 2.1 | Hecho | Migración 072: `carriers`, `shipments` y `shipment_events`. Migración 075: cada pedido despachado tiene su envío y los envíos de pedidos terminados o anulados quedan cerrados. Falta correrlas sobre el ensayo de restauración. |
| 2.2 | En parte | Estados del envío y cierre (entregado, devuelto al remitente, extraviado, anulado). El envío sigue al pedido por todos los caminos. El envío extraviado se da de baja como pérdida con nota de crédito al cliente (ADR-032) y abre un reclamo al transportista que se sigue hasta cerrarlo (ADR-035). |
| 2.3 | En parte | Despachar un envío exige transportista y dirección, también si se intenta por cambio de estado; guarda localidad, provincia, código postal, bultos y quién despachó. Falta "quién preparó". |
| 2.4 | Hecho | La entrega cierra el envío con quién recibió. Novedades con usuario, lugar y hora; intento fallido, devuelto y extraviado exigen el detalle. |
| 2.5 | En parte | El despacho, la entrega y la anulación que informa Tiendanube ya crean y cierran el envío. Falta traer transportista, código y novedades de Tiendanube. |
| 2.6 | Hecho | Pantalla "Envíos": tablero con filtros, demorados resaltados, seguimiento con historial, enlace al transportista y alta de transportistas. Búsqueda, filtro por fecha de salida y envío visible desde el pedido. Falta: paginación y vista en pantalla angosta. |
| 2.7 | En parte | El filtro "Demorados" existe y el control diario marca los envíos con la fecha vencida y los extraviados sin dar de baja. Falta el aviso de envíos sin novedades en varios días. |
| 3.1 | En parte | Solo se devuelve de un pedido que ya salió y el cliente es el de la venta. La API rechaza una devolución sin venta salvo gerente o administrador, con motivo. Se quitaron los cuatro destinos no tratados. Falta la búsqueda por factura, cliente o DNI. |
| 3.2 | Hecho | Migración 073: quién recibió, cuándo y por dónde volvió, visible en la pantalla. Falta enlazar el envío de vuelta. |
| 3.3 | En parte | Motivo y condición por producto, obligatorios en la pantalla y visibles en la lista. Falta el informe por motivo. |
| 3.4 | En parte | Permiso `returns.approve` (gerente y administrador). Rechazar y anular, con motivo guardado. Falta el estado "en revisión". |
| 3.5 | En parte | Migración 074: reintegro en efectivo de una caja abierta o por transferencia, con tope y asiento; lo no reintegrado queda como saldo a favor. Asiento confirmado por el usuario. Probado en el navegador. Falta el cambio por otro producto. |
| 4.1 | Hecho | Rol "Administración contable". |
| 4.6 | Hecho | Libro IVA Ventas, libro diario y balance se exportan con la utilidad común. |

Migraciones 071, 072 y 073: aplicadas en QA y en las bases locales (`wsm_sports_erp`, `wsm_simulacion`) con autorización del usuario. Migraciones 074 y 075: aplicadas en QA y en las bases locales con autorización del usuario. Migración 076: en QA y en las bases locales. Migración 077: en QA y en `wsm_sports_erp` (se aplicó al levantar el servidor local).

Evidencia de `feat/envios-y-devoluciones`: validate 0 (1078 + 122); cobertura 96,37 / 90,28 / 94,41; `qa:integration` 162/162; smoke de permisos OK; E2E 6/6; simulación 175/175 corrida después de las pruebas de integración.

Revisiones independientes hechas (AUD-019 en `.agents/context/AUDIT.md`): lo técnico se corrigió en `feat/reintegros-y-envios-tiendanube`; las decisiones que quedan para el usuario están listadas ahí.
